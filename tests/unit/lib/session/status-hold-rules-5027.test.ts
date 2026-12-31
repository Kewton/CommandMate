/**
 * When the last confirmed status is kept, and what makes the server forget it
 * (Issue #5027).
 *
 * The table next to this file asks one question of every way tmux can stay
 * silent. Here are the sequences it cannot express: reads that overlap a kill or
 * each other, a cached screen, a clock that goes back, several agents.
 *
 * Only `child_process` is a stand-in. An order of events is made by holding an
 * answer back and letting it go, never by waiting for a while. Only `Date` is
 * frozen; timers are the real ones.
 *
 * Rows marked `[先に赤]` failed before the product was changed; `[対照]` rows
 * held before it and have to go on holding.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 180_000 });

interface TmuxCall {
  subcommand: string;
  argv: string[];
}

/** How the child process ended, in the terms `execFile` reports it. */
type Ending =
  | { how: 'exit0'; stdout: string; killed: boolean }
  | { how: 'failed'; code: string | number | null; signal: string | null; killed: boolean; stderr: string };

type ExecPromise = Promise<{ stdout: string; stderr: string }> & { child: { killed: boolean } };

const rig = vi.hoisted(() => {
  const optionsWithValue = ['-L', '-S', '-f', '-c', '-T'];

  function parse(argv: string[]): TmuxCall {
    let index = 0;
    while (index < argv.length && argv[index].startsWith('-') && argv[index] !== '-V') {
      index += optionsWithValue.includes(argv[index]) ? 2 : 1;
    }
    return { subcommand: argv[index] ?? '', argv };
  }

  function outcome(ending: Ending): Promise<{ stdout: string; stderr: string }> {
    if (ending.how === 'exit0') return Promise.resolve({ stdout: ending.stdout, stderr: '' });
    return Promise.reject(
      Object.assign(new Error(`Command failed\n${ending.stderr}`), {
        code: ending.code,
        signal: ending.signal,
        killed: ending.killed,
        stdout: '',
        stderr: ending.stderr,
      })
    );
  }

  /** `child.killed` is known once the process has ended, as in Node. */
  function toPromise(ending: Ending | Promise<Ending>): ExecPromise {
    if (!(ending instanceof Promise)) {
      return Object.assign(outcome(ending), { child: { killed: ending.killed } });
    }
    const child = { killed: false };
    const promise = ending.then((ended) => {
      child.killed = ended.killed;
      return outcome(ended);
    });
    return Object.assign(promise, { child });
  }

  return {
    parse,
    toPromise,
    /** tmux commands the stand-in does not know. They are failed, never run. */
    unknown: [] as string[],
    /** Set below. `null` = the stand-in does not know this command. */
    respond: (_call: TmuxCall): Ending | Promise<Ending> | null => null,
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  // Every other way to start a process is refused by the shared stand-in.
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  const run = (file: string, argv: string[]): ExecPromise => {
    if (file !== 'tmux' && !file.endsWith('/tmux')) {
      return rig.toPromise({
        how: 'failed',
        code: 'ENOENT',
        signal: null,
        killed: false,
        stderr: `spawn ${file} ENOENT`,
      });
    }
    const call = rig.parse(argv);
    const ending = rig.respond(call);
    if (ending !== null) return rig.toPromise(ending);
    rig.unknown.push(argv.join(' '));
    return rig.toPromise({
      how: 'failed',
      code: 1,
      signal: null,
      killed: false,
      stderr: `unknown command: ${call.subcommand}`,
    });
  };

  const baseExecFile = base.execFile as (...args: unknown[]) => unknown;
  const baseExec = base.exec as (...args: unknown[]) => unknown;
  const execFile = Object.assign((...args: unknown[]) => baseExecFile(...args), {
    [promisify.custom]: (file: unknown, argv: unknown) =>
      run(String(file), Array.isArray(argv) ? argv.map(String) : []),
  });
  const exec = Object.assign((...args: unknown[]) => baseExec(...args), {
    [promisify.custom]: (command: unknown) => {
      const [file = '', ...argv] = String(command).trim().split(/\s+/);
      return run(file, argv);
    },
  });
  return { ...base, execFile, exec, default: { ...base, execFile, exec } };
});

declare module '@/lib/db/db-instance' {
  export function setMockDb(db: Database.Database): void;
}

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database) => {
      mockDb = db;
    },
    closeDbInstance: () => {
      mockDb = null;
    },
  };
});

import { buildCompositeKey } from '@/lib/auto-yes-state';
import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { CLI_TOOL_IDS, type CLIToolType } from '@/lib/cli-tools/types';
import { upsertWorktree } from '@/lib/db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { beginAgentSession } from '@/lib/session/agent-session-lifecycle';
import {
  clearSessionStarting,
  markSessionStarting,
  resetSessionStartingState,
} from '@/lib/session/session-starting-state';
import { clearLastKnownStatuses, peekLastKnownStatus } from '@/lib/session/status-evidence';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { clearWaitingEpisodes, getWaitingEpisode } from '@/lib/session/waiting-episode-state';
import { resetGeometryDelegationState } from '@/lib/tmux/geometry-delegation';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { createSession, killSession, renameSession } from '@/lib/tmux/tmux';
import { invalidateCache, resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';

registerIsolatedAgentHooksDir('status-hold-rules-5027');

function fixture(path: string): string {
  return readFileSync(join(process.cwd(), 'tests/fixtures', path), 'utf8');
}

const CLAUDE_ASKING = fixture('tui-frame-footer-2776/claude-2.1.278-bash-approval.txt');
const CLAUDE_READY = fixture('tool-liveness-2070/claude-ready-21251.txt');
const CLAUDE_EXITED = fixture('tool-liveness-2070/claude-exited-21251.txt');
const CODEX_READY = fixture('tool-liveness-2070/codex-ready-01491.txt');
/** No shell prompt is on it, which is all the other tools' liveness asks. */
const PLAIN_SCREEN = 'Loading the model\n';

const START = Date.UTC(2026, 11, 29, 1, 0, 0);

/** What is wrong when a row cannot even begin, as opposed to a wrong answer. */
function assume(holds: boolean, what: string): void {
  if (!holds) throw new Error(`前提: ${what}`);
}

// -----------------------------------------------------------------------------
// The tmux below the product
// -----------------------------------------------------------------------------

type Shape = 'exit 0 and killed' | 'SIGTERM';
const SHAPES: readonly Shape[] = ['exit 0 and killed', 'SIGTERM'];

interface Session {
  id: string;
  pid: string;
  path: string;
  screen: string;
}

const world = {
  sessions: new Map<string, Session>(),
  /** The list goes unanswered. */
  listFault: null as Shape | null,
  /**
   * The second capture of a request — the screen — goes unanswered for one session,
   * which then may be gone, or another one under the same name. The first one may
   * not be used again, as when a key was sent while it was being taken; without
   * that there would be no second.
   */
  screenFault: null as { name: string; shape: Shape; thenGone: boolean; thenReplacedBy?: Session } | null,
  /** How often `screenFault` came to pass. */
  screenFaultsHit: 0,
  /** `capture-pane` calls per session since the last request began. */
  captures: new Map<string, number>(),
  /** Answers the list in the shape it had before, whatever it is asked for. */
  fourColumns: false,
  /** False = a tmux client outside UTF-8, which prints a tab as `_`. */
  utf8: true,
};

interface Hold {
  subcommand: string;
  arrive: () => void;
  gate: Promise<void>;
}

const holds: Hold[] = [];

/** Keep the answer to the next `subcommand` back. It is made when it is let go. */
function holdNext(subcommand: string): { reached: Promise<void>; release: () => void } {
  let arrive = (): void => undefined;
  let release = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  holds.push({ subcommand, arrive, gate });
  return { reached, release };
}

/** Until `running` is stopped at the hold. Finishing without reaching it is a broken row. */
async function untilHeld(hold: { reached: Promise<void> }, running: Promise<unknown>): Promise<void> {
  await Promise.race([
    hold.reached,
    running.then(() => {
      throw new Error('前提: it finished without asking tmux what the row holds back');
    }),
  ]);
}

function exit0(stdout: string): Ending {
  return { how: 'exit0', stdout, killed: false };
}

function exit1(stderr: string): Ending {
  return { how: 'failed', code: 1, signal: null, killed: false, stderr };
}

function unanswered(shape: Shape): Ending {
  return shape === 'SIGTERM'
    ? { how: 'failed', code: null, signal: 'SIGTERM', killed: true, stderr: '' }
    : { how: 'exit0', stdout: '', killed: true };
}

function print(format: string, name: string | null): string {
  const session = name === null ? undefined : world.sessions.get(name);
  // Measured: an unknown target is not a failure, only empty columns.
  const values: Record<string, string> =
    session === undefined || name === null
      ? { pid: '4242' }
      : {
          session_name: name,
          session_id: session.id,
          pid: session.pid,
          session_path: session.path,
          session_windows: '1',
          session_attached: '0',
          window_width: '200',
          window_height: '1000',
          pane_height: '1000',
        };
  const line = format.replace(/#\{([a-z_]+)\}/g, (_match, key: string) => values[key] ?? '');
  return `${world.utf8 ? line : line.replace(/\t/g, '_')}\n`;
}

function valueOf(argv: string[], option: string): string {
  return argv[argv.indexOf(option) + 1] ?? '';
}

function targetOf(argv: string[]): string {
  return valueOf(argv, '-t').replace(/^=/, '').split(':')[0];
}

const FOUR_COLUMNS = '#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_path}';

/** Commands that change or ask for a setting nothing here depends on. */
const ACCEPTED: readonly string[] = [
  'set-option',
  'show-options',
  'set-hook',
  'set-window-option',
  'resize-window',
  'new-window',
  'list-clients',
];

function answer(call: TmuxCall): Ending | null {
  const { subcommand, argv } = call;
  switch (subcommand) {
    case 'list-sessions': {
      if (world.listFault !== null) return unanswered(world.listFault);
      if (world.sessions.size === 0) return exit1('no sessions');
      const format = world.fourColumns ? FOUR_COLUMNS : valueOf(argv, '-F');
      return exit0([...world.sessions.keys()].map((name) => print(format, name)).join(''));
    }
    case 'has-session':
      return world.sessions.has(targetOf(argv)) ? exit0('') : exit1(`can't find session: ${targetOf(argv)}`);
    case 'capture-pane': {
      const name = targetOf(argv);
      const nth = (world.captures.get(name) ?? 0) + 1;
      world.captures.set(name, nth);
      if (world.screenFault?.name === name && nth === 1) invalidateCache(name);
      if (world.screenFault?.name === name && nth === 2) {
        world.screenFaultsHit += 1;
        const { shape, thenGone, thenReplacedBy } = world.screenFault;
        if (thenGone) world.sessions.delete(name);
        if (thenReplacedBy !== undefined) world.sessions.set(name, thenReplacedBy);
        return unanswered(shape);
      }
      const session = world.sessions.get(name);
      return session === undefined ? exit1(`can't find session: ${name}`) : exit0(session.screen);
    }
    case 'display-message':
      return exit0(print(argv[argv.length - 1] ?? '', argv.includes('-t') ? targetOf(argv) : null));
    case 'show-window-options':
      return exit0('manual\n');
    case 'kill-session':
      return world.sessions.delete(targetOf(argv)) ? exit0('') : exit1(`can't find session: ${targetOf(argv)}`);
    case 'new-session':
      world.sessions.set(valueOf(argv, '-s'), { id: '$9', pid: '4242', path: valueOf(argv, '-c'), screen: '$ \n' });
      return exit0('');
    case 'rename-session': {
      const session = world.sessions.get(targetOf(argv));
      if (session === undefined) return exit1(`can't find session: ${targetOf(argv)}`);
      world.sessions.delete(targetOf(argv));
      world.sessions.set(argv[argv.length - 1], session);
      return exit0('');
    }
    default:
      return ACCEPTED.includes(subcommand) ? exit0('') : null;
  }
}

rig.respond = (call) => {
  const index = holds.findIndex((hold) => hold.subcommand === call.subcommand);
  if (index === -1) return answer(call);
  const [hold] = holds.splice(index, 1);
  hold.arrive();
  return hold.gate.then(() => answer(call) ?? exit1(`unknown command: ${call.subcommand}`));
};

// -----------------------------------------------------------------------------
// The product, and what is read from it
// -----------------------------------------------------------------------------

type DetailHandler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;
type ListHandler = (request: NextRequest) => Promise<Response>;

interface Entry {
  isRunning: boolean;
  isWaitingForResponse: boolean;
  sessionStatusReason?: string;
  startingSince?: number;
}

interface Statuses {
  sessionStatusByCli: Record<string, Entry>;
  sessionStatusByInstance: Record<string, Entry>;
}

interface Seen {
  state: 'running' | 'stopped' | 'exited';
  /** Milliseconds after the start of the row, or `none`. */
  heldSince: unknown;
}

let getDetail: DetailHandler;
let getList: ListHandler;
let getCurrentOutput: DetailHandler;
let db: Database.Database;
let worktreePath: string;
let secondPath: string;
let worktreeId = '';
let secondId = '';
let claudeName = '';
let rowNumber = 0;

async function readDetail(id: string = worktreeId): Promise<Statuses> {
  world.captures.clear();
  const response = await getDetail(new NextRequest(`http://localhost:3000/api/worktrees/${id}`, { method: 'GET' }), {
    params: Promise.resolve({ id }),
  });
  assume(response.status === 200, `the detail answered ${response.status}`);
  return (await response.json()) as Statuses;
}

async function readList(): Promise<Statuses> {
  world.captures.clear();
  const response = await getList(new NextRequest('http://localhost:3000/api/worktrees', { method: 'GET' }));
  assume(response.status === 200, `the list answered ${response.status}`);
  const body = (await response.json()) as { worktrees: Array<Statuses & { id: string }> };
  const row = body.worktrees.find((worktree) => worktree.id === worktreeId);
  if (row === undefined) throw new Error('前提: the branch is not on the list');
  return row;
}

function seen(entry: Entry | undefined): Seen {
  if (entry === undefined) throw new Error('前提: the answer has no entry for the agent');
  const heldSince = 'heldSince' in entry ? entry.heldSince : undefined;
  return {
    state: entry.isRunning ? 'running' : entry.sessionStatusReason === 'exited' ? 'exited' : 'stopped',
    heldSince: heldSince === undefined ? 'none' : typeof heldSince === 'number' ? heldSince - START : heldSince,
  };
}

const claudeIn = (statuses: Statuses): Seen => seen(statuses.sessionStatusByInstance.claude);

const RUNNING: Seen = { state: 'running', heldSince: 'none' };
const STOPPED: Seen = { state: 'stopped', heldSince: 'none' };
const heldFrom = (afterStart: number): Seen => ({ state: 'running', heldSince: afterStart });

function at(afterStart: number): void {
  vi.setSystemTime(START + afterStart);
}

function addSession(name: string, screen: string, path: string = worktreePath): void {
  world.sessions.set(name, { id: `$${world.sessions.size + 1}`, pid: '4242', path, screen });
}

/** The same session, with something else on its screen. */
function show(name: string, screen: string): void {
  const session = world.sessions.get(name);
  if (session === undefined) throw new Error('前提: there is no session');
  session.screen = screen;
}

/** A row about a screen that is not read says nothing when every screen was. */
function assumeScreenFaultHit(): void {
  assume(world.screenFaultsHit === 1, `${world.screenFaultsHit} screens went unanswered instead of one`);
}

/** A read tmux answers in full, and that says claude runs. */
async function confirm(id: string = worktreeId): Promise<Statuses> {
  const statuses = await readDetail(id);
  assume(claudeIn(statuses).state === 'running', 'a read tmux answered did not say that claude runs');
  return statuses;
}

/** A read whose list goes unanswered. */
async function readUnanswered(id: string = worktreeId, shape: Shape = 'exit 0 and killed'): Promise<Statuses> {
  world.listFault = shape;
  try {
    return await readDetail(id);
  } finally {
    world.listFault = null;
  }
}

function addWorktree(id: string, path: string): void {
  upsertWorktree(db, {
    id,
    name: 'develop',
    path,
    repositoryPath: path,
    repositoryName: 'this-server',
    cliToolId: 'claude',
  });
}

beforeAll(async () => {
  worktreePath = makeTempDir('status-hold-rules-5027-');
  secondPath = makeTempDir('status-hold-rules-5027-second-');
  const detail = await import('@/app/api/worktrees/[id]/route');
  const list = await import('@/app/api/worktrees/route');
  const currentOutput = await import('@/app/api/worktrees/[id]/current-output/route');
  getDetail = detail.GET as DetailHandler;
  getList = list.GET as ListHandler;
  getCurrentOutput = currentOutput.GET as DetailHandler;
});

afterAll(() => {
  removeTempDir(worktreePath);
  removeTempDir(secondPath);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  vi.stubEnv('CLAUDE_PATH', '');
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  resetForeignSessionWarningsForTesting();
  resetFenceForTests();
  resetSessionStartingState();
  resetCacheForTesting();
  resetGeometryDelegationState();
  clearWaitingEpisodes();
  clearLastKnownStatuses();

  // What the server confirmed about a session is kept by session name, and has
  // nothing here that clears it. So no two rows share a name.
  rowNumber += 1;
  worktreeId = `wt-rule-${rowNumber}`;
  secondId = `wt-rule-${rowNumber}-second`;
  claudeName = resolveSessionName('claude', worktreeId);
  world.sessions.clear();
  world.captures.clear();
  world.listFault = null;
  world.screenFault = null;
  world.screenFaultsHit = 0;
  world.fourColumns = false;
  world.utf8 = true;
  holds.length = 0;
  rig.unknown.length = 0;

  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setMockDb(db);
  addWorktree(worktreeId, worktreePath);
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  stopAllAutoYesPolling();
  clearAllAutoYesStates();
  closeDbInstance();
  db.close();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  assume(rig.unknown.length === 0, `tmux was asked something the stand-in does not know: ${rig.unknown.join(', ')}`);
});

describe('the time a held status was confirmed (Issue #5027)', () => {
  it.each(SHAPES)('[先に赤] every tool on the list goes on running, with the time (%s)', async (shape) => {
    const screens: Partial<Record<CLIToolType, string>> = { claude: CLAUDE_READY, codex: CODEX_READY };
    for (const tool of CLI_TOOL_IDS) {
      addSession(resolveSessionName(tool, worktreeId), screens[tool] ?? PLAIN_SCREEN);
    }
    const before = await readDetail();
    for (const tool of CLI_TOOL_IDS) {
      assume(seen(before.sessionStatusByCli[tool]).state === 'running', `${tool} was not running to begin with`);
    }

    at(10_000);
    world.listFault = shape;
    const { sessionStatusByCli } = await readList();
    expect(CLI_TOOL_IDS.map((tool) => ({ tool, ...seen(sessionStatusByCli[tool]) }))).toStrictEqual(
      CLI_TOOL_IDS.map((tool) => ({ tool, ...heldFrom(0) }))
    );
  });

  it('[先に赤] the time goes away once tmux answers, and the next hold has the new time', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(10_000);
    const first = claudeIn(await readUnanswered());
    at(20_000);
    const answered = claudeIn(await readDetail());
    at(30_000);
    const second = claudeIn(await readUnanswered());
    expect([first, answered, second]).toStrictEqual([heldFrom(0), RUNNING, heldFrom(20_000)]);
  });

  it('[先に赤] the time stays where it is, however often tmux does not answer', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    const holdsSeen: Seen[] = [];
    for (const moment of [10_000, 20_000, 30_000]) {
      at(moment);
      holdsSeen.push(claudeIn(await readUnanswered()));
    }
    expect(holdsSeen).toStrictEqual([heldFrom(0), heldFrom(0), heldFrom(0)]);
  });

  it('[先に赤] a read that used a cached screen is as old as that screen', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(3_000);
    await confirm();
    assume((world.captures.get(claudeName) ?? 0) === 0, 'the second read took a screen instead of the cached one');
    at(10_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(heldFrom(0));
  });

  it('[対照] nothing is held when the clock has gone back', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(-1_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  it('[先に赤] a clock that went back does not bring the status back once it has caught up', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(-60_000);
    const wentBack = claudeIn(await readUnanswered());
    at(1_000);
    const caughtUp = claudeIn(await readUnanswered());
    expect({ wentBack, caughtUp }).toStrictEqual({ wentBack: STOPPED, caughtUp: STOPPED });
  });

  it.each(SHAPES)('[先に赤] a codex whose screen is not read goes on running, with the time (%s)', async (shape) => {
    const codexName = resolveSessionName('codex', worktreeId);
    addSession(codexName, CODEX_READY);
    const before = seen((await readDetail()).sessionStatusByInstance.codex);
    assume(before.state === 'running', 'codex was not running to begin with');
    at(10_000);
    world.screenFault = { name: codexName, shape, thenGone: false };
    const { codex } = (await readDetail()).sessionStatusByInstance;
    assumeScreenFaultHit();
    expect(seen(codex)).toStrictEqual(heldFrom(0));
  });

  it('[先に赤] two of one tool held from different times: the tool has the older one', async () => {
    const first = resolveSessionName('codex', worktreeId);
    const second = resolveSessionName('codex', worktreeId, 'codex-2');
    setAgentInstances(db, worktreeId, [
      { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 0 },
      { id: 'codex-2', cliTool: 'codex', alias: 'Codex 2', order: 1 },
    ]);
    addSession(first, CODEX_READY);
    addSession(second, CODEX_READY);
    const before = (await readDetail()).sessionStatusByInstance;
    assume(
      seen(before.codex).state === 'running' && seen(before['codex-2']).state === 'running',
      'the two codex were not both running to begin with'
    );

    at(10_000);
    world.screenFault = { name: first, shape: 'exit 0 and killed', thenGone: false };
    const between = (await readDetail()).sessionStatusByInstance;
    assume(seen(between['codex-2']).state === 'running', 'the second codex was not read');
    assumeScreenFaultHit();
    world.screenFault = null;

    at(20_000);
    const { sessionStatusByCli, sessionStatusByInstance } = await readUnanswered();
    expect({
      first: seen(sessionStatusByInstance.codex),
      second: seen(sessionStatusByInstance['codex-2']),
      tool: seen(sessionStatusByCli.codex),
    }).toStrictEqual({ first: heldFrom(0), second: heldFrom(10_000), tool: heldFrom(0) });
  });
});

describe('what the app does to a session makes its status forgotten (Issue #5027)', () => {
  it('[対照] a kill is not undone by reads that began before it', async () => {
    addSession(claudeName, CLAUDE_READY);
    const session = world.sessions.get(claudeName);
    if (session === undefined) throw new Error('前提: there is no session');

    const early = holdNext('list-sessions');
    const earlyRead = readDetail();
    await untilHeld(early, earlyRead);
    const late = holdNext('list-sessions');
    const lateRead = readDetail();
    await untilHeld(late, lateRead);

    const kill = holdNext('kill-session');
    const killed = killSession(claudeName);
    await untilHeld(kill, killed);

    // One of the two ends while the kill is still under way ...
    early.release();
    assume(claudeIn(await earlyRead).state === 'running', 'the first read did not see claude running');
    at(1_000);
    const duringTheKill = claudeIn(await readUnanswered());

    kill.release();
    assume((await killed) && !world.sessions.has(claudeName), 'the session was not killed');

    // ... and the other one after it, with what tmux said before it.
    world.sessions.set(claudeName, session);
    late.release();
    assume(claudeIn(await lateRead).state === 'running', 'the second read did not see claude running');
    world.sessions.delete(claudeName);
    at(2_000);
    const afterTheKill = claudeIn(await readUnanswered());

    expect({ duringTheKill, afterTheKill }).toStrictEqual({ duringTheKill: STOPPED, afterTheKill: STOPPED });
  });

  it('[対照] a kill is not undone by a read that began and ended while it was under way', async () => {
    addSession(claudeName, CLAUDE_READY);
    const kill = holdNext('kill-session');
    const killed = killSession(claudeName);
    await untilHeld(kill, killed);
    await confirm();
    kill.release();
    assume((await killed) && !world.sessions.has(claudeName), 'the session was not killed');
    at(1_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  it('[対照] a session created under the same name does not inherit the status', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    world.sessions.delete(claudeName);
    at(1_000);
    await createSession(claudeName, worktreePath);
    assume(world.sessions.has(claudeName), 'the session was not created');
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  it('[対照] a renamed session leaves no status under either name', async () => {
    addWorktree(secondId, secondPath);
    const secondName = resolveSessionName('claude', secondId);
    addSession(claudeName, CLAUDE_READY);
    addSession(secondName, CLAUDE_READY, secondPath);
    await confirm();
    await confirm(secondId);
    world.sessions.delete(secondName);
    at(1_000);
    assume(await renameSession(claudeName, secondName), 'the session was not renamed');
    expect({
      oldName: claudeIn(await readUnanswered()),
      newName: claudeIn(await readUnanswered(secondId)),
    }).toStrictEqual({ oldName: STOPPED, newName: STOPPED });
  });

  it('[対照] a session that was killed stays stopped', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    assume(await killSession(claudeName), 'the session was not killed');
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  // An agent started again in the pane it had: tmux neither kills nor creates
  // anything, so the session is the same one to every check of its identity.
  const relaunchCodex = (): void => {
    beginAgentSession({ worktreeId, cliToolId: 'codex', instanceId: 'codex' });
    clearSessionStarting(worktreeId, 'codex', 'codex');
  };

  it('[先に赤] an agent started again in the same pane does not inherit the status', async () => {
    addSession(resolveSessionName('codex', worktreeId), CODEX_READY);
    const before = seen((await readDetail()).sessionStatusByInstance.codex);
    assume(before.state === 'running', 'codex was not running to begin with');
    at(1_000);
    relaunchCodex();
    at(2_000);
    expect(seen((await readUnanswered()).sessionStatusByInstance.codex)).toStrictEqual(STOPPED);
  });

  it('[先に赤] a read that began before such a start does not bring the status back', async () => {
    addSession(resolveSessionName('codex', worktreeId), CODEX_READY);
    const early = holdNext('list-sessions');
    const earlyRead = readDetail();
    await untilHeld(early, earlyRead);
    at(1_000);
    relaunchCodex();
    early.release();
    const late = seen((await earlyRead).sessionStatusByInstance.codex);
    assume(late.state === 'running', 'the read that was held back did not see codex running');
    at(2_000);
    expect(seen((await readUnanswered()).sessionStatusByInstance.codex)).toStrictEqual(STOPPED);
  });
});

describe('of two reads at once, the one that began first does not undo the other (Issue #5027)', () => {
  it('[先に赤] its late "there is no session" does not take the newer status away', async () => {
    addSession(claudeName, CLAUDE_READY);
    const older = holdNext('list-sessions');
    const olderRead = readDetail();
    await untilHeld(older, olderRead);

    at(2_000);
    await confirm();
    world.sessions.clear();
    older.release();
    assume(claudeIn(await olderRead).state === 'stopped', 'the older read was not told that there is no session');

    at(10_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(heldFrom(2_000));
  });

  it('[先に赤] its late answer does not make the status older', async () => {
    addSession(claudeName, CLAUDE_READY);
    const older = holdNext('list-sessions');
    const olderRead = readDetail();
    await untilHeld(older, olderRead);

    at(2_000);
    await confirm();
    at(3_000);
    older.release();
    assume(claudeIn(await olderRead).state === 'running', 'the older read did not see claude running');

    at(10_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(heldFrom(2_000));
  });
});

describe('what tmux says about a session makes its status forgotten (Issue #5027)', () => {
  it('[対照] a claude seen to have exited does not come back', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(10_000);
    show(claudeName, CLAUDE_EXITED);
    assume(claudeIn(await readDetail()).state === 'exited', 'claude was not seen to have exited');
    at(20_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  it('[対照] a session the list said is not there does not come back', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(10_000);
    world.sessions.clear();
    assume(claudeIn(await readDetail()).state === 'stopped', 'the list did not say that there is no session');
    at(20_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  it('[対照] a session that is gone when its screen cannot be read is not held, and its wait ends', async () => {
    addSession(claudeName, CLAUDE_ASKING);
    await confirm();
    assume(getWaitingEpisode(worktreeId, 'claude', 'claude') !== null, 'the wait is not open');
    at(10_000);
    world.screenFault = { name: claudeName, shape: 'SIGTERM', thenGone: true };
    const { heldSince } = claudeIn(await readDetail());
    assume(!world.sessions.has(claudeName), 'the screen was not asked for');
    assumeScreenFaultHit();
    expect({
      heldSince,
      wait: getWaitingEpisode(worktreeId, 'claude', 'claude') === null ? 'closed' : 'open',
    }).toStrictEqual({ heldSince: 'none', wait: 'closed' });
  });

  it('[対照] a session that is another one when its screen cannot be read is not held, and the wait ends', async () => {
    addSession(claudeName, CLAUDE_ASKING);
    await confirm();
    assume(getWaitingEpisode(worktreeId, 'claude', 'claude') !== null, 'the wait is not open');
    at(10_000);
    const another: Session = { id: '$2', pid: '4242', path: worktreePath, screen: CLAUDE_READY };
    world.screenFault = { name: claudeName, shape: 'SIGTERM', thenGone: false, thenReplacedBy: another };
    const { heldSince } = claudeIn(await readDetail());
    assume(world.sessions.get(claudeName) === another, 'the screen was not asked for');
    assumeScreenFaultHit();
    expect({
      heldSince,
      wait: getWaitingEpisode(worktreeId, 'claude', 'claude') === null ? 'closed' : 'open',
    }).toStrictEqual({ heldSince: 'none', wait: 'closed' });
  });

  it('[対照] a list without session IDs confirms nothing', async () => {
    addSession(claudeName, CLAUDE_READY);
    world.fourColumns = true;
    await confirm();
    at(10_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  it('[対照] a read during a launch confirms nothing', async () => {
    addSession(claudeName, CLAUDE_READY);
    markSessionStarting(worktreeId, 'claude', 'claude');
    const { sessionStatusByInstance } = await confirm();
    assume(typeof sessionStatusByInstance.claude.startingSince === 'number', 'the launch was not under way');
    at(1_000);
    expect(claudeIn(await readUnanswered())).toStrictEqual(STOPPED);
  });

  it('[対照] what was confirmed before a launch is not shown during it', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    markSessionStarting(worktreeId, 'claude', 'claude');
    const statuses = await readUnanswered();
    expect({
      starting: typeof statuses.sessionStatusByInstance.claude.startingSince === 'number',
      shown: claudeIn(statuses),
    }).toStrictEqual({ starting: true, shown: STOPPED });
  });

  it('[対照] a session made anew in another folder while the list was silent inherits nothing', async () => {
    const lastKnown = (): 'kept' | 'dropped' =>
      peekLastKnownStatus(buildCompositeKey(worktreeId, 'claude', 'claude')) === null ? 'dropped' : 'kept';
    const wait = (): 'open' | 'closed' =>
      getWaitingEpisode(worktreeId, 'claude', 'claude') === null ? 'closed' : 'open';

    addSession(claudeName, CLAUDE_ASKING);
    await confirm();
    at(10_000);
    const silent = claudeIn(await readUnanswered());
    assume(silent.state === 'running', 'the status was not held while the list was silent');
    assume(wait() === 'open' && lastKnown() === 'kept', 'there is no wait or no last status to inherit');

    world.sessions.set(claudeName, { id: '$2', pid: '4242', path: secondPath, screen: CLAUDE_READY });
    at(20_000);
    const answered = claudeIn(await readDetail());
    const left = { wait: wait(), lastKnown: lastKnown() };
    at(30_000);
    const silentAgain = claudeIn(await readUnanswered());
    const output = await getCurrentOutput(
      new NextRequest(`http://localhost:3000/api/worktrees/${worktreeId}/current-output?cliTool=claude`, {
        method: 'GET',
      }),
      { params: Promise.resolve({ id: worktreeId }) }
    );
    expect({ answered, ...left, silentAgain, currentOutput: output.status }).toStrictEqual({
      answered: STOPPED,
      wait: 'closed',
      lastKnown: 'dropped',
      silentAgain: STOPPED,
      currentOutput: 409,
    });
  });

  it('[先に赤] a session made anew is not read from the screen of the one before it', async () => {
    addSession(claudeName, CLAUDE_ASKING);
    const before = await confirm();
    assume(before.sessionStatusByInstance.claude.isWaitingForResponse, 'claude was not waiting to begin with');
    at(2_000);
    world.sessions.set(claudeName, { id: '$2', pid: '4242', path: worktreePath, screen: CLAUDE_READY });
    const { claude } = (await readDetail()).sessionStatusByInstance;
    expect({ isRunning: claude.isRunning, isWaitingForResponse: claude.isWaitingForResponse }).toStrictEqual({
      isRunning: true,
      isWaitingForResponse: false,
    });
  });
});

describe('a tmux client outside UTF-8 (Issue #5027)', () => {
  it('[先に赤] the list says that claude runs, although a tab comes back as "_"', async () => {
    addSession(claudeName, CLAUDE_READY);
    world.utf8 = false;
    expect(seen((await readList()).sessionStatusByInstance.claude)).toStrictEqual(RUNNING);
  });
});
