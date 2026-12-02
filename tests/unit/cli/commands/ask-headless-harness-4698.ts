/**
 * Harness for `commandmate ask … --headless` (Issue #4698, design-4698-v4 §1・§4-2).
 *
 * The CLI runs in this process (`createAskCommand().parseAsync`). What is faked:
 *
 *  - the server: `global.fetch` answers through `tests/helpers/agy-headless-fake-server.ts`
 *    (the roster, the list without status, the single worktree, …) and records every
 *    request with its query; any other method is recorded and answered 500, so a write
 *    shows up as `writes` (design §1-2: zero writes to the server), and a read that
 *    observes sessions shows up in `requests` (rca-4698-ab §2 #3);
 *  - agy: the fake of `tests/helpers/agy-headless-fake.ts`, first on `PATH`;
 *  - `process.exit`: throws {@link ExitSignal}, so a run stops where a real one would.
 *
 * Every run carries its own record through AsyncLocalStorage — the exit codes in order,
 * stdout and stderr (console and the streams) — so two runs at the same time are told
 * apart. A write outside any run passes through.
 *
 * `HOME`, `CM_VERIFY_LOCK_ROOT` and the notice's directory are temporary directories;
 * the origin variables `send-origin.ts` reads are cleared, and a test names the caller
 * with {@link setOrigin}.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { keepOffTheRealServer } from '../../../helpers/mock-api';
import { answerFakeRequest, fakeResponse, type FakeRequest } from '../../../helpers/agy-headless-fake-server';
import { headlessHttpSeams, requestOnce } from '../../../../src/lib/antigravity/headless-http';
import {
  killStarted,
  makeTempDir,
  removeMadeDirs,
  setFakeMode,
  writeFakeAgy,
} from '../../../helpers/agy-headless-fake';

/** The worktree id and instance every run names. */
export const WT = 'wt1';
export const INSTANCE = 'agy';

/** The variables `send-origin.ts` reads, plus the declaration. */
const ORIGIN_ENV = [
  'TMUX', 'CLAUDECODE', 'CM_RUN_ORIGIN', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID',
  'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL', 'CM_ANTIGRAVITY_USAGE',
  'CM_PERMISSION_HOOK_URL', 'CM_HOOK_PORT', 'CM_HOOK_URL',
];

export class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

interface RunStore {
  exits: number[];
  stdout: string[];
  stderr: string[];
  /** Make stdout writes throw (the "throw after the child started" case). */
  breakStdout: boolean;
}

const als = new AsyncLocalStorage<RunStore>();

/** What one run left behind. */
export interface RunResult {
  /** The first exit code asked for (`process.exitCode`, else 0, when none was). */
  exit: number;
  exits: number[];
  stdout: string;
  stderrLines: string[];
  /** stderr's first line. */
  head: string | null;
  /** A throw that was not an exit. */
  thrown: unknown;
}

/** The temporary places of the current test. */
export interface HeadlessEnv {
  home: string;
  lockRoot: string;
  bin: string;
  ctrl: string;
  worktree: string;
  /** The PATH the CLI sees (the fake's directory first). */
  path: string;
}

/** What the fake server answers, changeable per test. */
export interface FakeServer {
  /** The tool the roster's row {@link INSTANCE} names. */
  tool: string;
  /** Roster rows besides {@link INSTANCE}. */
  roster: Record<string, string>;
  /** The worktree's default tool (an id not on the roster resolves to it). */
  defaultTool: string;
  /** alias → roster instance id. */
  aliases: Record<string, string>;
  worktreePath: string;
  /** An older server (no `worktreeId` / `worktreePath` on `with=path`). */
  oldServer: boolean;
  /** Earlier worktree ids that answer for {@link WT}. */
  history: string[];
  requests: FakeRequest[];
}

export const env: HeadlessEnv = { home: '', lockRoot: '', bin: '', ctrl: '', worktree: '', path: '' };
export const server: FakeServer = {
  tool: 'antigravity',
  roster: {},
  defaultTool: 'antigravity',
  aliases: {},
  worktreePath: '',
  oldServer: false,
  history: [],
  requests: [],
};

function installServer(): void {
  global.fetch = vi.fn((input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1');
    const method = (init?.method ?? 'GET').toUpperCase();
    server.requests.push({ method, path: url.pathname, search: url.search });
    const config = {
      worktreeId: WT,
      worktreePath: server.worktreePath,
      roster: { ...server.roster, [INSTANCE]: server.tool },
      defaultTool: server.defaultTool,
      aliases: server.aliases,
      oldServer: server.oldServer,
      history: server.history,
    };
    return Promise.resolve(fakeResponse(answerFakeRequest(config, method, url)));
  }) as unknown as typeof fetch;
}

/** The caller, as `send-origin.ts` will read it. */
export function setOrigin(origin: 'terminal' | 'session' | 'agent' | 'unknown' | 'schedule'): void {
  for (const name of ['CLAUDECODE', 'CM_RUN_ORIGIN', 'CM_WORKTREE_ID']) vi.stubEnv(name, '');
  setStdinTTY(undefined);
  if (origin === 'agent') vi.stubEnv('CLAUDECODE', '1');
  if (origin === 'session') vi.stubEnv('CM_WORKTREE_ID', 'wt-caller');
  if (origin === 'schedule') vi.stubEnv('CM_RUN_ORIGIN', 'schedule');
  if (origin === 'terminal') setStdinTTY(true);
}

const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

function setStdinTTY(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true, writable: true });
}

const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);
const originalLog = console.log.bind(console);
const originalError = console.error.bind(console);

function capture(kind: 'stdout' | 'stderr', chunk: unknown): boolean {
  const store = als.getStore();
  if (!store) return false;
  if (kind === 'stdout' && store.breakStdout) throw new Error('stdout is broken (test)');
  store[kind].push(typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
  return true;
}

/**
 * Register the harness for every test of the file it is called in: temporary places,
 * the fake agy first on PATH, the fake server, the captured streams and exit.
 */
export function installHeadlessHarness(): void {
  keepOffTheRealServer();

  beforeEach(() => {
    env.home = makeTempDir('cm-agy-cli-home-4698-');
    env.lockRoot = makeTempDir('cm-agy-cli-locks-4698-');
    env.bin = makeTempDir('cm-agy-cli-bin-4698-');
    env.ctrl = makeTempDir('cm-agy-cli-ctrl-4698-');
    env.worktree = makeTempDir('cm-agy-cli-wt-4698-');
    const notice = makeTempDir('cm-agy-cli-notice-4698-');
    writeFakeAgy(env.bin, env.ctrl);
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok' });
    env.path = `${env.bin}${path.delimiter}${process.env.PATH ?? ''}`;

    vi.stubEnv('HOME', env.home);
    vi.stubEnv('CM_VERIFY_LOCK_ROOT', env.lockRoot);
    vi.stubEnv('CM_ANTIGRAVITY_NOTICE_DIR', notice);
    vi.stubEnv('CM_PORT', '3999');
    vi.stubEnv('PATH', env.path);
    for (const name of ORIGIN_ENV) vi.stubEnv(name, '');
    setOrigin('agent');

    server.tool = 'antigravity';
    server.roster = {};
    server.defaultTool = 'antigravity';
    server.aliases = {};
    server.worktreePath = env.worktree;
    server.oldServer = false;
    server.history = [];
    server.requests = [];
    installServer();
    // t7: the headless read is node:http (getOnce); while a test stands a stub in for `fetch`, the one
    // request goes to that stub instead (the bound and the read of the body stay the product's). A test
    // that restores the real fetch reaches its server through node:http itself.
    headlessHttpSeams.transport = (url, init) => (vi.isMockFunction(global.fetch) ? global.fetch(url, init) : requestOnce(url, init));

    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      const resolved = typeof code === 'number' ? code : 0;
      als.getStore()?.exits.push(resolved);
      throw new ExitSignal(resolved);
    }) as never);
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      if (!capture('stdout', `${args.map(String).join(' ')}\n`)) originalLog(...args);
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (!capture('stderr', `${args.map(String).join(' ')}\n`)) originalError(...args);
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      if (capture('stdout', chunk)) return true;
      return (originalStdoutWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      if (capture('stderr', chunk)) return true;
      return (originalStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
  });

  afterEach(() => {
    delete headlessHttpSeams.transport;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    process.exitCode = undefined;
    killStarted([env.ctrl]);
    removeMadeDirs();
  });
}

/** The arguments of a plain headless ask: `<wt> <message> --instance agy --headless …extra`. */
export function headlessArgs(message: string, extra: readonly string[] = []): string[] {
  return [WT, message, '--instance', INSTANCE, '--headless', ...extra];
}

/** Run `ask` with `args` (after `ask`) in this process and collect what it left. */
export async function runAsk(args: readonly string[], options: { breakStdout?: boolean } = {}): Promise<RunResult> {
  const store: RunStore = { exits: [], stdout: [], stderr: [], breakStdout: options.breakStdout === true };
  let thrown: unknown = null;
  await als.run(store, async () => {
    const { createAskCommand } = await import('../../../../src/cli/commands/ask');
    try {
      await createAskCommand().parseAsync(['node', 'ask', ...args]);
    } catch (error) {
      if (!(error instanceof ExitSignal)) thrown = error;
    }
  });
  const stderrLines = store.stderr.join('').split('\n').filter((line) => line !== '');
  const fallback = typeof process.exitCode === 'number' ? process.exitCode : 0;
  process.exitCode = undefined;
  return {
    exit: store.exits[0] ?? fallback,
    exits: store.exits,
    stdout: store.stdout.join(''),
    stderrLines,
    head: stderrLines[0] ?? null,
    thrown,
  };
}

/** The code in `Error [CODE]: …`, `Error:` for a plain error line, else the line. */
export function headCode(line: string | null): string | null {
  if (line === null) return null;
  const coded = /^Error \[([A-Z_]+)\]:/.exec(line);
  if (coded) return coded[1];
  if (line.startsWith('Error: ')) return 'Error:';
  return line;
}

/** Requests that were not GETs. */
export function writes(): FakeRequest[] {
  return server.requests.filter((request) => request.method !== 'GET');
}

/** The listeners added to `event` since `before` was taken. */
export function addedListeners(event: string, before: readonly unknown[]): ((...args: unknown[]) => unknown)[] {
  return (process.listeners(event as NodeJS.Signals) as unknown[]).filter((listener) => !before.includes(listener)) as ((
    ...args: unknown[]
  ) => unknown)[];
}

