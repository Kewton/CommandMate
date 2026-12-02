/**
 * Issue #4698 (c') lite: `commandmate ask <wt> "<msg>" --instance <agy> --headless`
 * runs `agy -p <msg> --output-format json [--mode m] [--conversation id]` once, in the
 * worktree's directory, without writing to the server (design-4698-lite.md §1–§5).
 *
 * No real agy is ever started: every test puts a fake `agy` (`#!/bin/sh`, behaviour by
 * `FAKE_AGY_MODE`) first on `PATH`, and the fake appends one record per launch (argv,
 * cwd, pid / pgid, CM_RUN_ORIGIN, TMUX, CM_WORKTREE_ID, CM_HOOK_* names) to a log in a
 * private temp dir. `HOME` and `CM_VERIFY_LOCK_ROOT` are temp dirs too, and `fetch`
 * answers only `capabilities`, `resolve-target` and `GET /api/worktrees?includeStatus=0`.
 *
 * Cases (design §5): #1 success / #2 --json / #3 non-zero / #4 not JSON / #5 timeout
 * kills the group / #6 a second ask at once is exit 35 / #7 argv of --mode and
 * --conversation / #8 argument errors are exit 2 / #9 no `--dangerously-skip-permissions`
 * / #10 fence refuses schedule and unknown (33) / #11 fence allows session, agent and
 * terminal / #14 a non-agy target is exit 2 / #15 the child's env / #9 #16 static checks
 * of the two new source files. #12 is in tests/unit/lib/tool-policy/policy-ask-headless-4698.test.ts;
 * #13 and #16 are the existing tool-policy-cli-4437 and no-agy-credentials-4439, unchanged.
 *
 * Seam assumed for #5 (design §4 does not name one): `agyHeadlessRunSeams.killGraceMs`
 * exported by src/cli/utils/agy-headless-run.ts — the grace between the group's TERM and
 * its KILL (5000 in production), shortened here.
 *
 * @vitest-environment node
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepOffTheRealServer, restoreFetch } from '../../../helpers/mock-api';
import { acquireMachineLockSync } from '../../../../src/lib/verification/machine-lock-sync-core.generated';

keepOffTheRealServer();

const REPO = path.resolve(__dirname, '../../../..');
/** The two new source files of the design (§3). Read only; not imported here. */
const NEW_SOURCES = ['src/cli/commands/ask-headless.ts', 'src/cli/utils/agy-headless-run.ts'];
/**
 * Absolute path held in a `string` so typecheck does not resolve a module that does not
 * exist yet; vitest gives it the same module instance ask.ts imports.
 */
const RUN_MODULE: string = path.join(REPO, 'src/cli/utils/agy-headless-run.ts');

const LOCK_NAME = 'agy-headless';
const WT = 'wt-g';
const CONVERSATION = '6f1c2a9e-1b7d-4c3a-9e1f-0a2b3c4d5e6f';
const RESPONSE = 'hello from the fake agy';

// ---------------------------------------------------------------------------
// process.exit / stdout / stderr, attributed per run (two asks can run at once, #6)
// ---------------------------------------------------------------------------

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

interface RunStore {
  code?: number;
}
const runContext = new AsyncLocalStorage<RunStore>();

const mockExit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
  const resolved = typeof code === 'number' ? code : 0;
  const store = runContext.getStore();
  if (store && store.code === undefined) store.code = resolved;
  throw new ExitSignal(resolved);
}) as never);
const mockLog = vi.spyOn(console, 'log').mockImplementation(() => {});
const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
const mockWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
const mockStdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
const mockStderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

function stdoutText(): string {
  return [
    ...mockLog.mock.calls.map((c) => `${c.map(String).join(' ')}\n`),
    ...mockStdoutWrite.mock.calls.map((c) => String(c[0])),
  ].join('');
}
function stderrLines(): string[] {
  return [
    ...mockError.mock.calls.map((c) => c.map(String).join(' ')),
    ...mockWarn.mock.calls.map((c) => c.map(String).join(' ')),
    ...mockStderrWrite.mock.calls.map((c) => String(c[0])),
  ]
    .join('\n')
    .split('\n');
}

/** Run `ask` as the CLI would; the first exit code (0 when it returned without one). */
async function runAsk(argv: string[]): Promise<number> {
  const store: RunStore = {};
  await runContext.run(store, async () => {
    try {
      const { createAskCommand } = await import('../../../../src/cli/commands/ask');
      await createAskCommand().parseAsync(['node', 'ask', ...argv]);
    } catch (error) {
      if (!(error instanceof ExitSignal)) throw error;
    }
  });
  return store.code ?? 0;
}

// ---------------------------------------------------------------------------
// Sandbox: fake agy, HOME, lock root, worktree dir
// ---------------------------------------------------------------------------

interface Launch {
  pid: number;
  pgid: number;
  cwd: string;
  runOrigin: string;
  tmux: string;
  worktreeIdVar: string;
  hookKeys: string[];
  argv: string[];
}

interface Sandbox {
  root: string;
  bin: string;
  home: string;
  lockRoot: string;
  worktreeDir: string;
  logPath: string;
}

let sandbox: Sandbox;

const FS = '\x1e';
const AS = '\x1f';

/**
 * The fake agy. Records one line per launch, then behaves by FAKE_AGY_MODE:
 *   success  prints the JSON agy prints for -p --output-format json, exit 0
 *   fail     prints to stderr, exit 3
 *   notjson  prints text that is not JSON, exit 0
 *   gate     waits for the file `gate` the test creates (no time window), then as success
 *   hang     starts a grandchild that ignores TERM, ignores TERM itself, sleeps 60s
 *   orphan   starts a grandchild that ignores TERM and holds no stdio, sleeps 60s (review K1)
 *   linger   starts a grandchild that ignores TERM and holds stdout, then as success (review K2)
 *   big      prints a success JSON whose response is 1,000,000 "a" (review K3)
 *   flood    as orphan, then writes 17,000,000 bytes to stdout (past the 16 MB limit)
 */
function fakeAgyScript(logPath: string): string {
  return [
    '#!/bin/sh',
    `LOG='${logPath}'`,
    `GATE='${path.join(path.dirname(logPath), 'gate')}'`,
    'pgid=$(ps -o pgid= -p $$ | tr -d " ")',
    'hooks=$(env | grep "^CM_HOOK_" | cut -d= -f1 | tr "\\n" ",")',
    `printf '%s${FS}%s${FS}%s${FS}%s${FS}%s${FS}%s${FS}%s${FS}' "$$" "$pgid" "$(pwd -P)" "\${CM_RUN_ORIGIN-<unset>}" "\${TMUX+set}" "\${CM_WORKTREE_ID+set}" "$hooks" >> "$LOG"`,
    `for a in "$@"; do printf '%s${AS}' "$a" >> "$LOG"; done`,
    `printf '\\n' >> "$LOG"`,
    `OK='{"conversation_id":"${CONVERSATION}","status":"SUCCESS","response":"${RESPONSE}"}'`,
    'case "$FAKE_AGY_MODE" in',
    '  fail) echo "agy failed on purpose" >&2; exit 3 ;;',
    '  notjson) echo "not json at all"; exit 0 ;;',
    '  gate) while [ ! -f "$GATE" ]; do sleep 0.05; done; echo "$OK"; exit 0 ;;',
    '  hang) sh -c \'trap "" TERM; sleep 60\' & trap "" TERM; sleep 60; exit 0 ;;',
    '  orphan) ( trap "" TERM; exec sleep 60 ) </dev/null >/dev/null 2>&1 & sleep 60; exit 0 ;;',
    '  linger) ( trap "" TERM; exec sleep 60 ) & echo "$OK"; exit 0 ;;',
    `  big) printf '{"conversation_id":"${CONVERSATION}","status":"SUCCESS","response":"'; head -c 1000000 /dev/zero | tr '\\000' a; printf '"}\\n'; exit 0 ;;`,
    '  flood) ( trap "" TERM; exec sleep 60 ) </dev/null >/dev/null 2>&1 & head -c 17000000 /dev/zero; sleep 60; exit 0 ;;',
    '  *) echo "$OK"; exit 0 ;;',
    'esac',
    '',
  ].join('\n');
}

function launches(): Launch[] {
  if (!fs.existsSync(sandbox.logPath)) return [];
  return fs
    .readFileSync(sandbox.logPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [pid, pgid, cwd, runOrigin, tmux, worktreeIdVar, hooks, args] = line.split(FS);
      const argv = (args ?? '').split(AS);
      argv.pop();
      return {
        pid: Number(pid),
        pgid: Number(pgid),
        cwd,
        runOrigin,
        tmux,
        worktreeIdVar,
        hookKeys: hooks.split(',').filter(Boolean),
        argv,
      };
    });
}

function lockFiles(): string[] {
  if (!fs.existsSync(sandbox.lockRoot)) return [];
  return fs.readdirSync(sandbox.lockRoot).filter((name) => name.startsWith(LOCK_NAME));
}
function lockHeld(): boolean {
  return fs.existsSync(path.join(sandbox.lockRoot, `${LOCK_NAME}.lock`));
}
/**
 * Tickets still in use (not `done`). The lock core keeps the largest used ticket on
 * purpose (#4559: it is what makes a late ticket withdraw), so a used one is not counted.
 */
function queueTickets(): string[] {
  const dir = path.join(sandbox.lockRoot, `${LOCK_NAME}.queue`);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => (JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { done?: boolean }).done !== true);
}

function groupGone(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

// ---------------------------------------------------------------------------
// fetch: the reads the headless ask makes, recorded
// ---------------------------------------------------------------------------

interface Call {
  url: string;
  method: string;
}
let calls: Call[] = [];

function respond(status: number, data: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  } as unknown as Response;
}

/** A historical id of WT: the list does not hold it, cli-reference turns it into WT (review K6). */
const WT_OLD = 'wt-g-old';

/**
 * `cliToolId` / `resolvedBy` / `instanceId` are what resolve-target answers for
 * `--instance` (any worktree id).
 */
function mockServer(cliToolId = 'antigravity', resolvedBy = 'primary', instanceId: string = cliToolId): void {
  calls = [];
  global.fetch = vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    const { pathname } = new URL(url);
    if (method === 'GET' && pathname === '/api/capabilities') {
      return Promise.resolve(respond(200, { serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] }));
    }
    if (method === 'GET' && /^\/api\/worktrees\/[^/]+\/resolve-target$/.test(pathname)) {
      return Promise.resolve(respond(200, { cliToolId, instanceId, resolvedBy, conflict: null }));
    }
    if (method === 'GET' && pathname === `/api/worktrees/${WT_OLD}/cli-reference`) {
      return Promise.resolve(respond(200, { binary: 'commandmate', worktreeId: WT, portPrefix: null }));
    }
    if (method === 'GET' && pathname === '/api/worktrees') {
      return Promise.resolve(respond(200, {
        worktrees: [
          { id: 'wt-other', name: 'other', path: path.join(sandbox.root, 'not-this-one'), repositoryPath: sandbox.root, repositoryName: 'repo' },
          { id: WT, name: 'g', path: sandbox.worktreeDir, repositoryPath: sandbox.root, repositoryName: 'repo' },
        ],
        repositories: [],
        statusIncluded: false,
      }));
    }
    if (method === 'POST' && pathname === `/api/worktrees/${WT}/send`) {
      // The tmux path (no --headless) for the negative control: the server's refusal.
      return Promise.resolve(respond(409, {
        error: 'Refused by default for antigravity under the Google Antigravity terms §6 (consumer plans). Nothing was typed.',
        code: 'TOOL_POLICY_DENIED',
        policy: {
          tool: 'antigravity', operation: 'ask', origin: 'agent', reason: 'ANTIGRAVITY_CONSUMER_TERMS', declaration: 'personal',
          links: { terms: 'https://antigravity.google/terms', faq: 'https://antigravity.google/docs/faq' },
        },
        sendOutcome: 'not_sent',
      }));
    }
    if (method === 'GET' && pathname === '/api/asks/capabilities') {
      return Promise.resolve(respond(200, { protocol: 1, tools: { antigravity: false } }));
    }
    return Promise.reject(new Error(`unexpected request: ${method} ${url}`));
  }) as unknown as typeof fetch;
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const ORIGIN_ENV = [
  'TMUX', 'CLAUDECODE', 'CM_RUN_ORIGIN', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID',
  'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL', 'CM_ANTIGRAVITY_USAGE',
];

const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
function setStdinTTY(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true, writable: true });
}

/** A caller the fence allows: an AI agent (CLAUDECODE=1). */
function asAgent(): void {
  vi.stubEnv('CLAUDECODE', '1');
}

const startedGroups = new Set<number>();

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4698-lite-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const lockRoot = path.join(root, 'locks');
  const worktreeDir = path.join(root, 'worktree');
  for (const dir of [bin, home, worktreeDir]) fs.mkdirSync(dir);
  const logPath = path.join(root, 'agy-launches.log');
  fs.writeFileSync(path.join(bin, 'agy'), fakeAgyScript(logPath), { mode: 0o755 });
  sandbox = { root, bin, home, lockRoot, worktreeDir, logPath };

  // The fake dir first, always: the real agy is never resolved.
  vi.stubEnv('PATH', `${bin}:/usr/bin:/bin`);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CM_VERIFY_LOCK_ROOT', lockRoot);
  vi.stubEnv('CM_PORT', '3999');
  vi.stubEnv('FAKE_AGY_MODE', 'success');
  for (const name of ORIGIN_ENV) vi.stubEnv(name, undefined);
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('CM_HOOK_')) vi.stubEnv(name, undefined);
  }
  setStdinTTY(undefined);
  mockServer();
});

afterEach(() => {
  for (const launch of launches()) startedGroups.add(launch.pgid);
  for (const pgid of startedGroups) {
    if (!(pgid > 1)) continue;
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // gone already
    }
  }
  startedGroups.clear();
  restoreFetch();
  vi.unstubAllEnvs();
  if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  fs.rmSync(sandbox.root, { recursive: true, force: true });
  mockExit.mockClear();
  mockLog.mockClear();
  mockError.mockClear();
  mockWarn.mockClear();
  mockStdoutWrite.mockClear();
  mockStderrWrite.mockClear();
});

const HEADLESS = [WT, 'hello', '--instance', 'antigravity', '--headless'];

function expectNoDangerousFlag(launch: Launch): void {
  expect(launch.argv.some((arg) => arg.includes('dangerously'))).toBe(false);
}

// ---------------------------------------------------------------------------
// #1–#4 the run and its output
// ---------------------------------------------------------------------------

describe('ask --headless: one agy -p run (Issue #4698 #1–#4)', () => {
  it('#1 success: exit 0, stdout is the response only, stderr names the conversation, one launch in the worktree, lock released, reads only', async () => {
    asAgent();
    const code = await runAsk(HEADLESS);

    expect(code).toBe(0);
    expect(stdoutText().trim()).toBe(RESPONSE);
    expect(stderrLines()).toContain(`conversation: ${CONVERSATION}`);

    const runs = launches();
    expect(runs).toHaveLength(1);
    expect(runs[0].cwd).toBe(fs.realpathSync(sandbox.worktreeDir));
    expect(runs[0].argv).toEqual(['-p', 'hello', '--output-format', 'json']);
    expectNoDangerousFlag(runs[0]);

    expect(lockHeld()).toBe(false);
    expect(queueTickets()).toEqual([]);

    // The server is only read: no POST / PUT / PATCH / DELETE, and the list is the status-free one.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    const lists = calls.filter((c) => new URL(c.url).pathname === '/api/worktrees');
    for (const list of lists) expect(new URL(list.url).searchParams.get('includeStatus')).toBe('0');
  });

  it('#2 --json success: stdout is {response, conversationId, exitCode: 0}', async () => {
    asAgent();
    const code = await runAsk([...HEADLESS, '--json']);

    expect(code).toBe(0);
    expect(JSON.parse(stdoutText())).toEqual({ response: RESPONSE, conversationId: CONVERSATION, exitCode: 0 });
    expect(launches()).toHaveLength(1);
    expect(lockHeld()).toBe(false);
  });

  it('#3 agy exits non-zero: exit 1, --json carries agy exit code 3, lock released', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'fail');
    const code = await runAsk([...HEADLESS, '--json']);

    expect(code).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({ exitCode: 3 });
    expect(launches()).toHaveLength(1);
    expect(lockHeld()).toBe(false);
    expect(queueTickets()).toEqual([]);
  });

  it('#3 agy exits non-zero without --json: exit 1, lock released', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'fail');
    const code = await runAsk(HEADLESS);

    expect(code).toBe(1);
    expect(launches()).toHaveLength(1);
    expect(lockHeld()).toBe(false);
  });

  it('#4 stdout that is not JSON: exit 1, stderr says so with the tail of agy stdout, lock released', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'notjson');
    const code = await runAsk(HEADLESS);

    expect(code).toBe(1);
    expect(stderrLines().join('\n')).toContain('not json at all');
    expect(stdoutText().trim()).not.toBe(RESPONSE);
    expect(launches()).toHaveLength(1);
    expect(lockHeld()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #5 timeout stops the whole group / #6 one at a time
// ---------------------------------------------------------------------------

describe('ask --headless: timeout and the machine lock (Issue #4698 #5, #6)', () => {
  it('#5 timeout: exit 124, the whole group (a grandchild that ignores TERM included) is gone, lock released', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'hang');
    const seams = (await import(/* @vite-ignore */ RUN_MODULE)) as { agyHeadlessRunSeams: { killGraceMs: number } };
    const savedGrace = seams.agyHeadlessRunSeams.killGraceMs;
    seams.agyHeadlessRunSeams.killGraceMs = 300;
    try {
      const code = await runAsk([...HEADLESS, '--timeout', '1']);

      expect(code).toBe(124);
      const runs = launches();
      expect(runs).toHaveLength(1);
      for (const run of runs) startedGroups.add(run.pgid);
      // The fake is the leader of its own group (detached), not in vitest's.
      expect(runs[0].pgid).toBe(runs[0].pid);
      expect(runs[0].pgid).not.toBe(process.pid);
      expect(await waitFor(() => groupGone(runs[0].pgid), 3000)).toBe(true);
      expect(lockHeld()).toBe(false);
      expect(queueTickets()).toEqual([]);
    } finally {
      seams.agyHeadlessRunSeams.killGraceMs = savedGrace;
    }
  });

  it('#6 a second ask while the first runs: exit 35 without waiting, one launch in all, no ticket left', async () => {
    asAgent();
    // The first one waits for a file this test creates, not for a time (review K12).
    vi.stubEnv('FAKE_AGY_MODE', 'gate');
    const first = runAsk(HEADLESS);
    expect(await waitFor(() => launches().length === 1, 10_000)).toBe(true);

    const startedAt = Date.now();
    const second = await runAsk(HEADLESS);
    expect(second).toBe(35);
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(launches()).toHaveLength(1);
    expect(queueTickets()).toEqual([]);

    fs.writeFileSync(path.join(sandbox.root, 'gate'), '');
    expect(await first).toBe(0);
    expect(launches()).toHaveLength(1);
    expect(lockHeld()).toBe(false);
  });

  it('#6 the lock held by someone else (this test): exit 35, nothing launched, the holder keeps it', async () => {
    asAgent();
    const held = acquireMachineLockSync(LOCK_NAME, { root: sandbox.lockRoot, timeoutMs: 0 });
    expect(held.acquired).toBe(true);
    try {
      const code = await runAsk(HEADLESS);
      expect(code).toBe(35);
      expect(launches()).toHaveLength(0);
      expect(lockHeld()).toBe(true);
      expect(queueTickets()).toEqual([]);
    } finally {
      held.release();
    }
    expect(lockHeld()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #7–#9 arguments
// ---------------------------------------------------------------------------

describe('ask --headless: arguments (Issue #4698 #7–#9)', () => {
  it.each([
    [['--mode', 'plan'], ['-p', 'hello', '--output-format', 'json', '--mode', 'plan']],
    [['--mode', 'accept-edits'], ['-p', 'hello', '--output-format', 'json', '--mode', 'accept-edits']],
    [['--conversation', CONVERSATION], ['-p', 'hello', '--output-format', 'json', '--conversation', CONVERSATION]],
    [
      ['--mode', 'plan', '--conversation', CONVERSATION],
      ['-p', 'hello', '--output-format', 'json', '--mode', 'plan', '--conversation', CONVERSATION],
    ],
  ])('#7 %j → agy argv %j', async (extra, argv) => {
    asAgent();
    const code = await runAsk([...HEADLESS, ...extra]);

    expect(code).toBe(0);
    const runs = launches();
    expect(runs).toHaveLength(1);
    expect(runs[0].argv).toEqual(argv);
    expectNoDangerousFlag(runs[0]);
  });

  it.each([
    ['--mode auto (not usable on this account)', [...HEADLESS, '--mode', 'auto']],
    ['--mode foo', [...HEADLESS, '--mode', 'foo']],
    ['--conversation starting with -', [...HEADLESS, '--conversation=-x']],
    ['--mode without --headless', [WT, 'hello', '--instance', 'antigravity', '--mode', 'plan']],
    ['--conversation without --headless', [WT, 'hello', '--instance', 'antigravity', '--conversation', CONVERSATION]],
    ['--headless with --async', [...HEADLESS, '--async']],
    ['--headless with --agent', [...HEADLESS, '--agent', 'antigravity']],
    ['--headless with --reply-to', [...HEADLESS, '--reply-to', 'wt-a']],
    ['--headless with --allow-relay-chain', [...HEADLESS, '--allow-relay-chain']],
    ['a body starting with -', [WT, '--instance', 'antigravity', '--headless', '--', '-hello']],
    ['a body over 10,000 characters', [WT, 'x'.repeat(10_001), '--instance', 'antigravity', '--headless']],
  ])('#8 %s: exit 2, nothing launched, no request', async (_name, argv) => {
    asAgent();
    const code = await runAsk(argv);

    expect(code).toBe(2);
    expect(launches()).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(lockFiles()).toEqual([]);
  });

  it('#8 a body of exactly 10,000 characters is accepted (boundary)', async () => {
    asAgent();
    const body = 'y'.repeat(10_000);
    const code = await runAsk([WT, body, '--instance', 'antigravity', '--headless']);

    expect(code).toBe(0);
    expect(launches()).toHaveLength(1);
    expect(launches()[0].argv).toEqual(['-p', body, '--output-format', 'json']);
  });

  it('#9 the body --dangerously-skip-permissions (after --): exit 2, nothing launched', async () => {
    asAgent();
    const code = await runAsk([WT, '--instance', 'antigravity', '--headless', '--', '--dangerously-skip-permissions']);

    expect(code).toBe(2);
    expect(launches()).toHaveLength(0);
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #10, #11 the fence / #14 the target
// ---------------------------------------------------------------------------

describe('ask --headless: the fence (Issue #4698 #10, #11, #14)', () => {
  it.each([
    ['CM_RUN_ORIGIN=schedule', { CM_RUN_ORIGIN: 'schedule' }, 'schedule'],
    ['CM_RUN_ORIGIN=x (unknown)', { CM_RUN_ORIGIN: 'x' }, 'unknown'],
    ['no terminal and no marker (unknown)', {}, 'unknown'],
    // Q1: the declaration is always personal here; the caller's env cannot widen it.
    ['CM_RUN_ORIGIN=schedule with CM_ANTIGRAVITY_USAGE=api-key', { CM_RUN_ORIGIN: 'schedule', CM_ANTIGRAVITY_USAGE: 'api-key' }, 'schedule'],
  ])('#10 %s: exit 33 before any request, nothing launched, no lock file', async (_name, env, origin) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const code = await runAsk(HEADLESS);

    expect(code).toBe(33);
    expect(calls).toEqual([]);
    expect(launches()).toHaveLength(0);
    expect(lockFiles()).toEqual([]);

    const lines = stderrLines();
    expect(lines[0]).toMatch(/^Error \[TOOL_POLICY_DENIED\]: /);
    const all = lines.join('\n');
    expect(all).toContain(`operation=ask-headless origin=${origin}`);
    // The shared "set CM_ANTIGRAVITY_USAGE" way out does not apply to ask --headless.
    expect(all).not.toContain('CM_ANTIGRAVITY_USAGE');
  });

  it.each([
    ['CM_WORKTREE_ID (session)', () => vi.stubEnv('CM_WORKTREE_ID', 'wt-x')],
    ['CLAUDECODE=1 (agent)', () => vi.stubEnv('CLAUDECODE', '1')],
    ['a terminal', () => setStdinTTY(true)],
  ])('#11 %s: allowed, one launch', async (_name, arrange) => {
    arrange();
    const code = await runAsk(HEADLESS);

    expect(code).toBe(0);
    expect(launches()).toHaveLength(1);
    expect(stdoutText().trim()).toBe(RESPONSE);
  });

  it('#14 the target is codex, not agy: exit 2, nothing launched, no lock file', async () => {
    asAgent();
    mockServer('codex');
    const code = await runAsk([WT, 'hello', '--instance', 'codex', '--headless']);

    expect(code).toBe(2);
    expect(launches()).toHaveLength(0);
    expect(lockFiles()).toEqual([]);
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('control: ask without --headless keeps the tmux path (server refusal 33 for an agent) and never launches agy', async () => {
    asAgent();
    const code = await runAsk([WT, 'hello', '--instance', 'antigravity']);

    expect(code).toBe(33);
    expect(launches()).toHaveLength(0);
    expect(lockFiles()).toEqual([]);
    expect(calls.some((c) => c.method === 'POST' && new URL(c.url).pathname === `/api/worktrees/${WT}/send`)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #15 the child's environment
// ---------------------------------------------------------------------------

describe('ask --headless: the child env (Issue #4698 #15)', () => {
  it('#15 CM_RUN_ORIGIN=schedule; no TMUX, CM_WORKTREE_ID or CM_HOOK_* reach agy', async () => {
    // A CommandMate session caller (allowed) that also carries tmux and hook variables.
    vi.stubEnv('CM_WORKTREE_ID', 'wt-x');
    vi.stubEnv('TMUX', '/private/tmp/tmux-fake/default,1,0');
    vi.stubEnv('CM_HOOK_PROBE_4698', '1');
    const code = await runAsk(HEADLESS);

    expect(code).toBe(0);
    const runs = launches();
    expect(runs).toHaveLength(1);
    expect(runs[0].runOrigin).toBe('schedule');
    expect(runs[0].tmux).toBe('');
    expect(runs[0].worktreeIdVar).toBe('');
    expect(runs[0].hookKeys).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// t2 additions: what the cases above let through (found by mutation, Issue #4698 t2)
// ---------------------------------------------------------------------------

describe('ask --headless: bounds the cases above do not pin (Issue #4698 t2)', () => {
  it('#5 bound: past --timeout the run returns within the grace, not when the group ends by itself', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'hang');
    const seams = (await import(/* @vite-ignore */ RUN_MODULE)) as { agyHeadlessRunSeams: { killGraceMs: number } };
    const savedGrace = seams.agyHeadlessRunSeams.killGraceMs;
    seams.agyHeadlessRunSeams.killGraceMs = 300;
    try {
      const startedAt = Date.now();
      const code = await runAsk([...HEADLESS, '--timeout', '1']);
      const elapsed = Date.now() - startedAt;

      expect(code).toBe(124);
      // 1 s of --timeout + 0.3 s of grace; the fake sleeps 60 s if only its leader is stopped.
      expect(elapsed).toBeLessThan(5000);
      for (const run of launches()) startedGroups.add(run.pgid);
    } finally {
      seams.agyHeadlessRunSeams.killGraceMs = savedGrace;
    }
  }, 90_000);
});

// ---------------------------------------------------------------------------
// Review r1 (lead-disposition-4698-lite-r1): K1–K7, K10–K12
// ---------------------------------------------------------------------------

/** The test-only grace, set for one describe. */
async function shortGrace(ms: number): Promise<() => void> {
  const seams = (await import(/* @vite-ignore */ RUN_MODULE)) as { agyHeadlessRunSeams: { killGraceMs: number } };
  const saved = seams.agyHeadlessRunSeams.killGraceMs;
  seams.agyHeadlessRunSeams.killGraceMs = ms;
  return () => {
    seams.agyHeadlessRunSeams.killGraceMs = saved;
  };
}

describe('review K1: the group is ended (TERM, grace, KILL) before the run answers', () => {
  let restoreGrace: () => void = () => {};
  beforeEach(async () => {
    restoreGrace = await shortGrace(300);
  });
  afterEach(() => restoreGrace());

  it.each([
    ['orphan', 'the deadline', 'timedOut'],
    ['flood', 'the output limit', 'overflow'],
  ] as const)('K1 %s past %s: when runAgyHeadless answers, a TERM-ignoring grandchild without stdio is gone (ESRCH)', async (mode, _what, flag) => {
    vi.stubEnv('FAKE_AGY_MODE', mode);
    const { runAgyHeadless } = (await import(/* @vite-ignore */ RUN_MODULE)) as {
      runAgyHeadless: (o: { cwd: string; args: string[]; timeoutMs: number }) => Promise<Record<string, unknown>>;
    };
    const run = await runAgyHeadless({ cwd: sandbox.worktreeDir, args: ['-p', 'hello', '--output-format', 'json'], timeoutMs: 1000 });
    const runs = launches();
    expect(runs).toHaveLength(1);
    // Read at once, no waiting: the KILL must have been sent before the answer.
    const gone = groupGone(runs[0].pgid);
    startedGroups.add(runs[0].pgid);
    expect(run[flag]).toBe(true);
    expect(gone).toBe(true);
  }, 30_000);

  it('K1 through the CLI: exit 124, the group is gone and the lock released when ask returns', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'orphan');
    const code = await runAsk([...HEADLESS, '--timeout', '1']);
    const runs = launches();
    const gone = groupGone(runs[0].pgid);
    startedGroups.add(runs[0].pgid);
    expect(code).toBe(124);
    expect(gone).toBe(true);
    expect(lockHeld()).toBe(false);
  }, 30_000);
});

describe('review K2: agy answered and exited; a TERM-ignoring grandchild holds stdout', () => {
  let restoreGrace: () => void = () => {};
  beforeEach(async () => {
    restoreGrace = await shortGrace(300);
  });
  afterEach(() => restoreGrace());

  it('K2 exit 0 with the response within the grace, not 124 at --timeout; the group is gone', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'linger');
    const startedAt = Date.now();
    const code = await runAsk([...HEADLESS, '--timeout', '20']);
    const elapsed = Date.now() - startedAt;
    const runs = launches();
    const gone = groupGone(runs[0].pgid);
    startedGroups.add(runs[0].pgid);

    expect(code).toBe(0);
    expect(stdoutText().trim()).toBe(RESPONSE);
    expect(elapsed).toBeLessThan(10_000);
    expect(gone).toBe(true);
    expect(lockHeld()).toBe(false);
  }, 60_000);
});

describe('review K3: the answer is written out before the CLI exits (a real process, a slow pipe)', () => {
  /** Runs `ask` in another node process: real process.exit, real stdout pipe, fetch stubbed there. */
  function runCliProcess(argv: string[]): Promise<{ code: number | null; stdout: string }> {
    const runner = path.join(sandbox.root, 'runner.mts');
    fs.writeFileSync(runner, [
      "import path from 'node:path';",
      'const [repo, wt, dir, ...argv] = process.argv.slice(2);',
      'const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });',
      'globalThis.fetch = async (input) => {',
      '  const { pathname } = new URL(String(input));',
      "  if (pathname === '/api/capabilities') return json({ serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] });",
      "  if (pathname.endsWith('/resolve-target')) return json({ cliToolId: 'antigravity', instanceId: 'antigravity', resolvedBy: 'primary', conflict: null });",
      "  if (pathname === '/api/worktrees') return json({ worktrees: [{ id: wt, name: 'g', path: dir }], repositories: [] });",
      "  throw new Error('unexpected request ' + pathname);",
      '};',
      "const { createAskCommand } = await import(path.join(repo, 'src/cli/commands/ask.ts'));",
      "await createAskCommand().parseAsync(['node', 'ask', ...argv]);",
      '',
    ].join('\n'));
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', runner, REPO, WT, sandbox.worktreeDir, ...argv], {
        cwd: REPO,
        env: { ...process.env, CLAUDECODE: '1', FAKE_AGY_MODE: 'big' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      // A slow reader: nothing is read for the first 500 ms, then a chunk every 5 ms.
      child.stdout.pause();
      setTimeout(() => {
        child.stdout.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          child.stdout.pause();
          setTimeout(() => child.stdout.resume(), 5);
        });
        child.stdout.resume();
      }, 500);
      child.stderr.resume();
      child.on('close', (code) => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') }));
    });
  }

  it('K3 text: every byte of a 1,000,000-character response reaches the pipe, exit 0', async () => {
    const { code, stdout } = await runCliProcess(HEADLESS);
    expect(code).toBe(0);
    expect(stdout.length).toBe(1_000_001);
    expect(stdout).toBe(`${'a'.repeat(1_000_000)}\n`);
  }, 60_000);

  it('K3 --json: the whole JSON reaches the pipe and parses, exit 0', async () => {
    const { code, stdout } = await runCliProcess([...HEADLESS, '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ response: 'a'.repeat(1_000_000), conversationId: CONVERSATION, exitCode: 0 });
  }, 60_000);
});

describe('review K4: --timeout has a ceiling, and a used-up --timeout starts nothing', () => {
  it('K4 --timeout 86401: exit 2, nothing launched, no request', async () => {
    asAgent();
    const code = await runAsk([...HEADLESS, '--timeout', '86401']);
    expect(code).toBe(2);
    expect(launches()).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it('K4 --timeout 86400 is accepted (boundary)', async () => {
    asAgent();
    const code = await runAsk([...HEADLESS, '--timeout', '86400']);
    expect(code).toBe(0);
    expect(launches()).toHaveLength(1);
  });

  it('K4 the reads end past --timeout: exit 124, nothing launched, lock released', async () => {
    asAgent();
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    const inner = global.fetch;
    global.fetch = (async (input: unknown, init?: RequestInit) => {
      const response = await inner(input as string, init);
      if (new URL(String(input)).pathname !== '/api/worktrees') return response;
      // The list's body is read in time; only then does the clock pass the 2 s deadline.
      const body = await response.json();
      return { ...response, ok: true, status: 200, headers: response.headers, json: async () => { skew = 5_000; return body; } } as unknown as Response;
    }) as typeof fetch;
    try {
      const code = await runAsk([...HEADLESS, '--timeout', '2']);
      expect(code).toBe(124);
      // A fake killed at once may die before it logs, so the line says whether agy was started.
      expect(stderrLines()).toContain('Timeout: --timeout 2s ran out before agy was started. Nothing was started.');
      expect(launches()).toHaveLength(0);
      expect(lockHeld()).toBe(false);
      expect(queueTickets()).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('review K5: the target must be an antigravity instance the caller named', () => {
  it.each([
    ['the primary antigravity', 'antigravity', 'primary', 'antigravity'],
    ['a roster id', 'agy-2', 'roster', 'agy-2'],
    ['a roster alias', 'Agy 2', 'roster', 'agy-2'],
  ])('K5 %s: one launch', async (_name, selector, resolvedBy, instanceId) => {
    asAgent();
    mockServer('antigravity', resolvedBy, instanceId);
    const code = await runAsk([WT, 'hello', '--instance', selector, '--headless']);
    expect(code).toBe(0);
    expect(launches()).toHaveLength(1);
  });

  it('K5 an id nobody registered, answered by the worktree default antigravity: exit 2, nothing launched, no lock file', async () => {
    asAgent();
    mockServer('antigravity', 'worktree-default', 'nobody-1');
    const code = await runAsk([WT, 'hello', '--instance', 'nobody-1', '--headless']);
    expect(code).toBe(2);
    expect(launches()).toHaveLength(0);
    expect(lockFiles()).toEqual([]);
  });
});

describe('review K6: a historical worktree id runs in the same directory', () => {
  it.each([WT, WT_OLD])('K6 %s: one launch in the worktree directory', async (id) => {
    asAgent();
    const code = await runAsk([id, 'hello', '--instance', 'antigravity', '--headless']);
    expect(code).toBe(0);
    const runs = launches();
    expect(runs).toHaveLength(1);
    expect(runs[0].cwd).toBe(fs.realpathSync(sandbox.worktreeDir));
  });
});

describe('review K7: a lock that cannot be read is not "another run"', () => {
  it('K7 an unreadable lock dir: exit 1 with the reason, not 35; nothing launched', async () => {
    asAgent();
    const lockDir = path.join(sandbox.lockRoot, `${LOCK_NAME}.lock`);
    fs.mkdirSync(lockDir, { recursive: true });
    fs.chmodSync(lockDir, 0o000);
    try {
      const code = await runAsk(HEADLESS);
      expect(code).toBe(1);
      expect(stderrLines().join('\n')).toMatch(/could not be read \(EACCES at /);
      expect(launches()).toHaveLength(0);
    } finally {
      fs.chmodSync(lockDir, 0o700);
    }
  });
});

describe('review K10, K11: the fence from the CLI', () => {
  it('K10 CM_RUN_ORIGIN=x with CM_ANTIGRAVITY_USAGE=enterprise: still 33 (the CLI judges as personal)', async () => {
    vi.stubEnv('CM_RUN_ORIGIN', 'x');
    vi.stubEnv('CM_ANTIGRAVITY_USAGE', 'enterprise');
    const code = await runAsk(HEADLESS);
    expect(code).toBe(33);
    expect(calls).toEqual([]);
    expect(launches()).toHaveLength(0);
  });

  it('K11 the refusal names the AI sessions it allows, not "an AI agent"', async () => {
    vi.stubEnv('CM_RUN_ORIGIN', 'x');
    const code = await runAsk(HEADLESS);
    expect(code).toBe(33);
    const all = stderrLines().join('\n');
    expect(all).toContain('a terminal or an AI session (a CommandMate session, Claude Code)');
    expect(all).not.toContain('or an AI agent');
  });
});

describe('review K12: spawn failure and the output limit through the CLI', () => {
  let restoreGrace: () => void = () => {};
  beforeEach(async () => {
    restoreGrace = await shortGrace(300);
  });
  afterEach(() => restoreGrace());

  it('K12 agy not on PATH: exit 1, "could not be started", lock released', async () => {
    asAgent();
    const empty = path.join(sandbox.root, 'empty-bin');
    fs.mkdirSync(empty);
    vi.stubEnv('PATH', empty);
    const code = await runAsk(HEADLESS);
    expect(code).toBe(1);
    expect(stderrLines().join('\n')).toContain('Error: agy could not be started: spawn agy ENOENT');
    expect(lockHeld()).toBe(false);
    expect(queueTickets()).toEqual([]);
  });

  it('K12 past 16 MB of output: exit 1, the group is gone and the lock released when ask returns', async () => {
    asAgent();
    vi.stubEnv('FAKE_AGY_MODE', 'flood');
    const code = await runAsk(HEADLESS);
    const runs = launches();
    const gone = groupGone(runs[0].pgid);
    startedGroups.add(runs[0].pgid);
    expect(code).toBe(1);
    expect(stderrLines()).toContain("Error: agy wrote more output than ask --headless keeps; its process group was stopped.");
    expect(gone).toBe(true);
    expect(lockHeld()).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #9, #16 static: the two new source files
// ---------------------------------------------------------------------------

/** What the static checks refuse in a source text; empty when clean. */
function staticViolations(source: string): string[] {
  const found: string[] = [];
  if (source.includes('dangerously')) found.push('dangerously');
  if (source.includes('.gemini')) found.push('.gemini');
  if (/\bfrom\s+['"](?:node:)?fs(?:\/promises)?['"]|\brequire\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)|\bimport\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/.test(source)) {
    found.push('fs');
  }
  return found;
}

describe('ask --headless: static checks of the new sources (Issue #4698 #9, #16)', () => {
  let scratch: string | null = null;
  afterEach(() => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    scratch = null;
  });

  it('negative control: the check goes red on a temp file that has each forbidden thing', () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4698-static-'));
    const samples: Array<[string, string[]]> = [
      ["const flag = '--dangerously-skip-permissions';\n", ['dangerously']],
      ["const dir = join(home, '.gemini');\n", ['.gemini']],
      ["import fs from 'fs';\n", ['fs']],
      ["import { readFileSync } from 'node:fs';\n", ['fs']],
      ["import { readFile } from 'fs/promises';\n", ['fs']],
      ["const fs = require('fs');\n", ['fs']],
      ["const spawn = 'ok';\nimport { spawn as s } from 'node:child_process';\n", []],
    ];
    for (const [index, [text, expected]] of samples.entries()) {
      const file = path.join(scratch, `sample-${index}.ts`);
      fs.writeFileSync(file, text);
      expect(staticViolations(fs.readFileSync(file, 'utf8'))).toEqual(expected);
    }
  });

  it.each(NEW_SOURCES)('%s exists, has no "dangerously" or ".gemini", and does not import fs', (relative) => {
    const file = path.join(REPO, relative);
    expect(fs.existsSync(file)).toBe(true);
    expect(staticViolations(fs.readFileSync(file, 'utf8'))).toEqual([]);
  });
});
