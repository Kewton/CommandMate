/**
 * One screen answers both questions a status read has: is the agent still there,
 * and what does it say (Issue #5027).
 *
 * How often tmux is asked for a screen is counted per session, by the name in the
 * arguments of `capture-pane`. The other half is what must not come of the sharing:
 * an agent called ended because of a screen nobody took just now, the screen of the
 * session that had the name before, an operation that goes by a cached screen.
 *
 * Only `child_process` is a stand-in. Its panes have a height and a history, and
 * `capture-pane -S -N` prints the last N rows of the history and then every row
 * that is visible, blank ones too, as tmux does; so `-S -50` and `-S -10000` have
 * different answers. An order of events is made by holding an answer back and
 * letting it go. Only `Date` is frozen; timers are the real ones.
 *
 * Rows marked `[先に赤]` failed before the product was changed; `[対照]` rows held
 * before it and have to go on holding.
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
    if (file === 'which' && argv[0] === 'claude') {
      // Only the answer: a start asks for it before it looks at the session.
      return rig.toPromise({ how: 'exit0', stdout: '/usr/local/bin/claude\n', killed: false });
    }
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

import { createLsCommand } from '@/cli/commands/ls';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { CLI_TOOL_IDS, type CLIToolType } from '@/lib/cli-tools/types';
import { createMessage, getMessageById, upsertWorktree } from '@/lib/db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { beginAgentSession } from '@/lib/session/agent-session-lifecycle';
import { clearCachedClaudePath, startClaudeSession } from '@/lib/session/claude-session';
import { captureSessionOutput, captureSessionOutputFresh } from '@/lib/session/cli-session';
import { isPromptWaiting } from '@/lib/session/prompt-waiting-guard';
import { clearSessionStarting, resetSessionStartingState } from '@/lib/session/session-starting-state';
import { clearLastKnownStatuses } from '@/lib/session/status-evidence';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { observeWaiting, startWaitingObservation } from '@/lib/session/waiting-episode-binding';
import { clearWaitingEpisodes, getWaitingEpisode } from '@/lib/session/waiting-episode-state';
import { resetGeometryDelegationState } from '@/lib/tmux/geometry-delegation';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { createSession, killSession, listSessions, renameSession } from '@/lib/tmux/tmux';
import { CACHE_MAX_CAPTURE_LINES, getCachedCapture, resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { mockFetchResponse, restoreFetch } from '@tests/helpers/mock-api';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';

registerIsolatedAgentHooksDir('status-probe-reuse-5027');

function fixture(path: string): string {
  return readFileSync(join(process.cwd(), 'tests/fixtures', path), 'utf8');
}

/** claude with all it shows at the top of the pane, and blank rows below. */
const CLAUDE_ASKING = fixture('tui-frame-footer-2776/claude-2.1.278-bash-approval.txt');
const CLAUDE_READY = fixture('tool-liveness-2070/claude-ready-21251.txt');
/** The shell claude left behind; no composer is anywhere on it. */
const CLAUDE_EXITED = fixture('tool-liveness-2070/claude-exited-21251.txt');
const CODEX_READY = fixture('tool-liveness-2070/codex-ready-01491.txt');
/** codex asking whether it may trust the folder: it waits for an answer. */
const CODEX_ASKING = fixture('tool-liveness-2070/codex-trust-dialog-01491.txt');
/** No shell prompt is on it, which is all the other tools' liveness asks. */
const PLAIN_SCREEN = 'Loading the model\n';

const SHELL_PROMPT = 'localuser@EXAMPLEMac-Studio work-cl %';
const PRODUCTION_HEIGHT = 1000;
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

interface Pane {
  /** Rows that have scrolled off the top. */
  history: string[];
  /** As many rows as the pane is high. */
  visible: string[];
}

interface Session extends Pane {
  id: string;
  pid: string;
  path: string;
  /** What the list answers for `#{pane_height}`. */
  listedHeight: string;
  windowHeight: number;
}

const world = {
  sessions: new Map<string, Session>(),
  /** The next capture of this session goes unanswered. */
  captureFault: null as { name: string; shape: Shape } | null,
  /** How often a capture went unanswered. */
  faults: 0,
  /** `capture-pane` calls per session. */
  captures: new Map<string, number>(),
  /** `list-sessions` calls. */
  lists: 0,
  refuseNewSession: false,
  /** What this session shows once its next capture has been answered. */
  drawnNext: null as { name: string; text: string } | null,
  /** That capture was answered, with nothing but blank rows. */
  blankBeforeDrawn: false,
};

interface HeldCapture {
  name: string;
  /** How it ends when it is let go: unanswered in this shape, or null for an answer. */
  shape: Shape | null;
  arrive: () => void;
  gate: Promise<void>;
}

let heldCapture: HeldCapture | null = null;

/** Keep the next capture of `name` back. */
function holdCapture(name: string, shape: Shape | null): { reached: Promise<void>; release: () => void } {
  let arrive = (): void => undefined;
  let release = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  heldCapture = { name, shape, arrive, gate };
  return { reached, release };
}

function exit0(stdout: string): Ending {
  return { how: 'exit0', stdout, killed: false };
}

function exit1(stderr: string): Ending {
  return { how: 'failed', code: 1, signal: null, killed: false, stderr };
}

function unanswered(shape: Shape): Ending {
  world.faults += 1;
  return shape === 'SIGTERM'
    ? { how: 'failed', code: null, signal: 'SIGTERM', killed: true, stderr: '' }
    : { how: 'exit0', stdout: '', killed: true };
}

/** A text as it stands in a pane: what does not fit is history, what is missing is blank. */
function paneOf(text: string, height: number): Pane {
  const rows = text.replace(/\n$/, '').split('\n');
  const scrolled = Math.max(0, rows.length - height);
  const visible = rows.slice(scrolled);
  while (visible.length < height) visible.push('');
  return { history: rows.slice(0, scrolled), visible };
}

/** `capture-pane -S -N`: N rows of the history, and every visible row. */
function capture({ history, visible }: Pane, start: number): string {
  const above = start < 0 ? history.slice(Math.max(0, history.length + start)) : [];
  return `${[...above, ...visible].join('\n')}\n`;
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
          window_height: String(session.windowHeight),
          pane_height: session.listedHeight,
        };
  return `${format.replace(/#\{([a-z_]+)\}/g, (_match, key: string) => values[key] ?? '')}\n`;
}

function valueOf(argv: string[], option: string): string {
  return argv[argv.indexOf(option) + 1] ?? '';
}

function targetOf(argv: string[]): string {
  return valueOf(argv, '-t').replace(/^=/, '').split(':')[0];
}

function answerCapture(name: string, argv: string[]): Ending {
  const session = world.sessions.get(name);
  if (session === undefined) return exit1(`can't find session: ${name}`);
  return exit0(capture(session, Number(valueOf(argv, '-S'))));
}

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

rig.respond = ({ subcommand, argv }) => {
  switch (subcommand) {
    case 'list-sessions':
      world.lists += 1;
      if (world.sessions.size === 0) return exit1('no sessions');
      return exit0([...world.sessions.keys()].map((name) => print(valueOf(argv, '-F'), name)).join(''));
    case 'has-session':
      return world.sessions.has(targetOf(argv)) ? exit0('') : exit1(`can't find session: ${targetOf(argv)}`);
    case 'capture-pane': {
      const name = targetOf(argv);
      world.captures.set(name, (world.captures.get(name) ?? 0) + 1);
      if (heldCapture?.name === name) {
        const { shape, arrive, gate } = heldCapture;
        heldCapture = null;
        arrive();
        return gate.then(() => (shape === null ? answerCapture(name, argv) : unanswered(shape)));
      }
      if (world.captureFault?.name === name) {
        const { shape } = world.captureFault;
        world.captureFault = null;
        return unanswered(shape);
      }
      if (world.drawnNext?.name === name) {
        const { text } = world.drawnNext;
        world.drawnNext = null;
        const before = answerCapture(name, argv);
        world.blankBeforeDrawn = before.how === 'exit0' && /^\n+$/.test(before.stdout);
        show(name, text);
        return before;
      }
      return answerCapture(name, argv);
    }
    case 'display-message':
      return exit0(print(argv[argv.length - 1] ?? '', argv.includes('-t') ? targetOf(argv) : null));
    case 'show-window-options':
      return exit0('manual\n');
    case 'kill-session':
      return world.sessions.delete(targetOf(argv)) ? exit0('') : exit1(`can't find session: ${targetOf(argv)}`);
    case 'new-session': {
      if (world.refuseNewSession) return exit1('create session failed');
      const height = Number(valueOf(argv, '-y'));
      world.sessions.set(valueOf(argv, '-s'), {
        id: '$9',
        pid: '4242',
        path: valueOf(argv, '-c'),
        listedHeight: String(height),
        windowHeight: height,
        ...paneOf(SHELL_PROMPT, height),
      });
      return exit0('');
    }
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
};

// -----------------------------------------------------------------------------
// The product, and what is read from it
// -----------------------------------------------------------------------------

type DetailHandler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;
type ListHandler = (request: NextRequest) => Promise<Response>;

interface Entry {
  isRunning: boolean;
  isWaitingForResponse: boolean;
  isProcessing: boolean;
  isUnclassified?: boolean;
  sessionStatusReason?: string;
  statusEvidence?: string;
}

type Statuses = Record<string, Entry>;

interface Seen {
  state: 'running' | 'stopped' | 'exited';
  /** Milliseconds after the start of the row, or `none`. */
  heldSince: unknown;
}

let getDetail: DetailHandler;
let getList: ListHandler;
let db: Database.Database;
let worktreePath: string;
let worktreeId = '';
let claudeName = '';
let rowNumber = 0;

/** The status of each instance, from the detail. */
async function readDetail(): Promise<Statuses> {
  const response = await getDetail(
    new NextRequest(`http://localhost:3000/api/worktrees/${worktreeId}`, { method: 'GET' }),
    { params: Promise.resolve({ id: worktreeId }) }
  );
  assume(response.status === 200, `the detail answered ${response.status}`);
  return ((await response.json()) as { sessionStatusByInstance: Statuses }).sessionStatusByInstance;
}

/** The status of each instance, from the list. */
async function readList(): Promise<Statuses> {
  const response = await getList(new NextRequest('http://localhost:3000/api/worktrees', { method: 'GET' }));
  assume(response.status === 200, `the list answered ${response.status}`);
  const body = (await response.json()) as {
    worktrees: Array<{ id: string; sessionStatusByInstance: Statuses }>;
  };
  const row = body.worktrees.find(({ id }) => id === worktreeId);
  if (row === undefined) throw new Error('前提: the branch is not on the list');
  return row.sessionStatusByInstance;
}

function seen(entry: Entry | undefined): Seen {
  if (entry === undefined) throw new Error('前提: the answer has no entry for the agent');
  const heldSince = 'heldSince' in entry ? entry.heldSince : undefined;
  return {
    state: entry.isRunning ? 'running' : entry.sessionStatusReason === 'exited' ? 'exited' : 'stopped',
    heldSince: heldSince === undefined ? 'none' : typeof heldSince === 'number' ? heldSince - START : heldSince,
  };
}

const RUNNING: Seen = { state: 'running', heldSince: 'none' };
const STOPPED: Seen = { state: 'stopped', heldSince: 'none' };
const EXITED: Seen = { state: 'exited', heldSince: 'none' };

/** What `work` came to, and how often it had tmux take the screen of `name`. */
async function counting<T>(name: string, work: () => Promise<T>): Promise<{ result: T; captures: number }> {
  const before = world.captures.get(name) ?? 0;
  const result = await work();
  return { result, captures: (world.captures.get(name) ?? 0) - before };
}

/** The detail's answer about one instance, with the screens taken for it. */
async function readCounted(tool: CLIToolType, name: string): Promise<Seen & { captures: number }> {
  const { result, captures } = await counting(name, readDetail);
  return { ...seen(result[tool]), captures };
}

function at(afterStart: number): void {
  vi.setSystemTime(START + afterStart);
}

function addSession(
  name: string,
  text: string,
  { height = PRODUCTION_HEIGHT, ...rest }: { height?: number } & Partial<Omit<Session, keyof Pane>> = {}
): void {
  world.sessions.set(name, {
    id: `$${world.sessions.size + 1}`,
    pid: '4242',
    path: worktreePath,
    listedHeight: String(height),
    windowHeight: height,
    ...rest,
    ...paneOf(text, height),
  });
}

/** The same session, with something else in its pane. */
function show(name: string, text: string, height: number = PRODUCTION_HEIGHT): void {
  const session = world.sessions.get(name);
  if (session === undefined) throw new Error('前提: there is no session');
  Object.assign(session, paneOf(text, height), { listedHeight: String(height), windowHeight: height });
}

/** A read tmux answers in full, and that says the instance runs. */
async function confirm(instance: string = 'claude'): Promise<Entry> {
  const entry = (await readDetail())[instance];
  assume(seen(entry).state === 'running', `a read tmux answered did not say that ${instance} runs`);
  return entry;
}

/** Without a screen left in the cache, a row about not using it says nothing. */
function assumeCached(name: string): void {
  assume(getCachedCapture(name, 1) !== null, `no screen of ${name} is left in the cache`);
}

const waitOf = (): 'open' | 'closed' =>
  getWaitingEpisode(worktreeId, 'claude', 'claude') === null ? 'closed' : 'open';

/** End claude's wait at this very moment, without taking a screen. */
function closeWait(): void {
  assume(waitOf() === 'open', 'the wait is not open');
  observeWaiting({
    worktreeId,
    cliToolId: 'claude',
    instanceId: 'claude',
    observer: 'status-probe',
    start: startWaitingObservation(worktreeId, 'claude', 'claude'),
    reading: { kind: 'gone' },
    frameCapturedAt: 0,
  });
  assume(waitOf() === 'closed', 'the wait did not end');
}

/** Everything that waits for nothing but an answer of the stand-in has gone on. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Until `running` is stopped at the hold. Finishing without reaching it is a broken row. */
async function untilHeld(hold: { reached: Promise<void> }, running: Promise<unknown>): Promise<void> {
  await Promise.race([
    hold.reached,
    running.then(() => {
      throw new Error('前提: it finished without taking the screen the row holds back');
    }),
  ]);
}

/**
 * Begin a read of the list, and come back once it has gone as far as it can. The
 * route gathers requests for some milliseconds first, so what is waited for is
 * that it asks tmux for the sessions, not a time.
 */
async function beginList(): Promise<{ reading: Promise<Statuses>; waits: boolean }> {
  const before = world.lists;
  let finished = false;
  const reading = readList().finally(() => {
    finished = true;
  });
  for (let turn = 0; turn < 200 && world.lists === before; turn += 1) await settle();
  for (let turn = 0; turn < 10; turn += 1) await settle();
  return { reading, waits: world.lists > before && !finished };
}

beforeAll(async () => {
  worktreePath = makeTempDir('status-probe-reuse-5027-');
  const detail = await import('@/app/api/worktrees/[id]/route');
  const list = await import('@/app/api/worktrees/route');
  getDetail = detail.GET as DetailHandler;
  getList = list.GET as ListHandler;
});

afterAll(() => {
  removeTempDir(worktreePath);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  vi.stubEnv('CLAUDE_PATH', '');
  clearCachedClaudePath();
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
  worktreeId = `wt-reuse-${rowNumber}`;
  claudeName = resolveSessionName('claude', worktreeId);
  world.sessions.clear();
  world.captureFault = null;
  world.faults = 0;
  world.captures.clear();
  world.lists = 0;
  world.refuseNewSession = false;
  world.drawnNext = null;
  world.blankBeforeDrawn = false;
  heldCapture = null;
  rig.unknown.length = 0;

  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setMockDb(db);
  upsertWorktree(db, {
    id: worktreeId,
    name: 'develop',
    path: worktreePath,
    repositoryPath: worktreePath,
    repositoryName: 'this-server',
    cliToolId: 'claude',
  });
});

afterEach(async () => {
  await settle();
  stopAllAutoYesPolling();
  clearAllAutoYesStates();
  clearCachedClaudePath();
  closeDbInstance();
  db.close();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  assume(rig.unknown.length === 0, `tmux was asked something the stand-in does not know: ${rig.unknown.join(', ')}`);
});

describe('how often a read takes the screen (Issue #5027)', () => {
  const screens: Partial<Record<CLIToolType, string>> = { claude: CLAUDE_READY, codex: CODEX_READY };

  it.each(CLI_TOOL_IDS)('[先に赤] the first read of %s takes it once', async (tool) => {
    const name = resolveSessionName(tool, worktreeId);
    addSession(name, screens[tool] ?? PLAIN_SCREEN);
    expect(await readCounted(tool, name)).toStrictEqual({ ...RUNNING, captures: 1 });
  });

  it('[先に赤] the list takes it once', async () => {
    addSession(claudeName, CLAUDE_READY);
    const { result, captures } = await counting(claudeName, readList);
    expect({ ...seen(result.claude), captures }).toStrictEqual({ ...RUNNING, captures: 1 });
  });

  it.each(['claude', 'codex'] as const)('[先に赤] a read of %s 3 s later takes none', async (tool) => {
    const name = resolveSessionName(tool, worktreeId);
    addSession(name, screens[tool] ?? PLAIN_SCREEN);
    await confirm(tool);
    at(3_000);
    expect(await readCounted(tool, name)).toStrictEqual({ ...RUNNING, captures: 0 });
  });

  it.each([
    { later: 5_000, captures: 0 },
    { later: 5_001, captures: 1 },
  ])('[先に赤] a read exactly $later ms later takes $captures', async ({ later, captures }) => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(later);
    expect(await readCounted('claude', claudeName)).toStrictEqual({ ...RUNNING, captures });
  });

  it('[先に赤] the list and the detail at once take one between them', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(10_000);
    const { result, captures } = await counting(claudeName, async () => {
      // The detail is at its first screen while the list goes as far as it can.
      const hold = holdCapture(claudeName, null);
      const detail = readDetail();
      await untilHeld(hold, detail);
      const { reading } = await beginList();
      hold.release();
      return { list: await reading, detail: await detail };
    });
    expect({ list: seen(result.list.claude), detail: seen(result.detail.claude), captures }).toStrictEqual({
      list: RUNNING,
      detail: RUNNING,
      captures: 1,
    });
  });
});

describe('how much of the screen tells whether the agent is there (Issue #5027)', () => {
  it('[先に赤] a cached pane of 1000 rows with claude at the top only is read to the top', async () => {
    // The last 50 rows are blank, which is no claude to anyone who reads only those.
    addSession(claudeName, CLAUDE_ASKING);
    await confirm();
    assumeCached(claudeName);
    at(3_000);
    expect(await readCounted('claude', claudeName)).toStrictEqual({ ...RUNNING, captures: 0 });
  });

  it('[先に赤] the list tells the height of the pane, not of the window it shares', async () => {
    // Measured: one of two panes in a window of 44 rows has 21.
    addSession(claudeName, CLAUDE_READY, { height: 21, windowHeight: 44 });
    const [listed] = await listSessions();
    assume(listed?.name === claudeName, 'the session is not on the list');
    expect(new Map<string, unknown>(Object.entries(listed)).get('paneHeight')).toStrictEqual(21);
  });

  it('[対照] claude that ended in a pane of 44 rows is not found again far up in the history', async () => {
    // claude's composer is more than 94 rows (50 and the height) from the bottom.
    // With 1000 for the height it is among the rows that are read, and claude
    // would run. 50 rows alone say "ended" here as 94 do, because the prompt of the
    // shell is in both; the pane of 1000 rows above is what tells those two apart.
    const output = Array.from({ length: 120 }, (_unused, index) => `build step ${index + 1} done`);
    addSession(claudeName, ['❯ Try "refactor <filepath>"', '  ? for shortcuts', ...output, SHELL_PROMPT].join('\n'), {
      height: 44,
    });
    expect(await readCounted('claude', claudeName)).toStrictEqual({ ...EXITED, captures: 1 });
  });

  it('[対照] with no height on the list the two questions are asked apart, as before', async () => {
    addSession(claudeName, CLAUDE_READY, { listedHeight: '' });
    expect(await readCounted('claude', claudeName)).toStrictEqual({ ...RUNNING, captures: 2 });
  });

  it('[対照] a pane that shrank after its screen was cached does not end claude', async () => {
    // 94 rows from the bottom of the cached 1000 there is nothing but blank rows.
    addSession(claudeName, CLAUDE_ASKING);
    await confirm();
    assumeCached(claudeName);
    at(3_000);
    show(claudeName, CLAUDE_ASKING.split('\n').slice(0, 44).join('\n'), 44);
    expect(seen((await readDetail()).claude)).toStrictEqual(RUNNING);
  });

  it('[対照] an empty height adds nothing to what the list says of a session', async () => {
    addSession(claudeName, CLAUDE_READY, { listedHeight: '' });
    expect(await listSessions()).toStrictEqual([
      { name: claudeName, windows: 1, attached: false, path: worktreePath, sessionId: '$1', serverPid: 4242 },
    ]);
  });
});

describe('when an agent has ended (Issue #5027)', () => {
  it('[先に赤] it goes on running for as long as the cached screen lives', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    show(claudeName, CLAUDE_EXITED);
    at(5_000);
    expect(seen((await readDetail()).claude)).toStrictEqual(RUNNING);
  });

  it('[対照] it has ended 1 ms after that, however often the cached screen was used', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    show(claudeName, CLAUDE_EXITED);
    at(3_000);
    await readDetail();
    at(5_001);
    expect(seen((await readDetail()).claude)).toStrictEqual(EXITED);
  });

  it('[対照] a shell another reader left in the cache does not end the claude that is back', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(6_000);
    show(claudeName, CLAUDE_EXITED);
    const cached = await captureSessionOutputFresh(worktreeId, 'claude');
    assume(cached.includes('work-cl %'), 'the other reader did not see the shell');
    assumeCached(claudeName);
    at(7_000);
    show(claudeName, CLAUDE_READY);
    expect(seen((await readDetail()).claude)).toStrictEqual(RUNNING);
  });

  it('[対照] the screen that said so is not left for the next reader', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(6_000);
    show(claudeName, CLAUDE_EXITED);
    assume(seen((await readDetail()).claude).state === 'exited', 'claude was not seen to have ended');
    at(7_000);
    show(claudeName, CLAUDE_READY);
    const { result, captures } = await counting(claudeName, () => captureSessionOutput(worktreeId, 'claude'));
    expect({ composer: /❯\sTry "refactor/.test(result), captures }).toStrictEqual({ composer: true, captures: 1 });
  });

  it('[先に赤] a blank screen does not end the claude that is drawn right after it', async () => {
    addSession(claudeName, '');
    world.drawnNext = { name: claudeName, text: CLAUDE_READY };
    const read = await readCounted('claude', claudeName);
    assume(world.blankBeforeDrawn, 'the first screen was not one of blank rows');
    expect(read).toStrictEqual({ ...RUNNING, captures: 2 });
  });
});

describe('a screen that was turned down is not used for anything else (Issue #5027)', () => {
  const FIRST_ROW = 'the first row of a long conversation';
  /** claude in a pane whose history is far longer than what liveness looks at. */
  const LONG_CLAUDE = [
    FIRST_ROW,
    ...Array.from({ length: 199 }, (_unused, index) => `conversation row ${index + 2}`),
    CLAUDE_READY,
  ].join('\n');

  /** What a capture from `start` would print now, without counting as one. */
  const paneFrom = (start: number): string => {
    const session = world.sessions.get(claudeName);
    if (session === undefined) throw new Error('前提: there is no session');
    return capture(session, start);
  };
  const assumeBlank = (): void =>
    assume(/^\n+$/.test(paneFrom(-CACHE_MAX_CAPTURE_LINES)), 'the pane is not one of blank rows');

  /** The detail, and then a reader that wants all of the history. */
  const readThenAskForAll = async (): Promise<Seen & { hasFirstRow: boolean; moreCaptures: number }> => {
    const { claude } = await readDetail();
    // In reach of a shallow capture, the row would be there however it was taken.
    assume(paneFrom(-CACHE_MAX_CAPTURE_LINES).includes(FIRST_ROW), 'the first row is not in the pane');
    assume(!paneFrom(-50).includes(FIRST_ROW), 'the first row is within 50 rows of the visible ones');
    const { result, captures } = await counting(claudeName, () =>
      captureSessionOutput(worktreeId, 'claude', CACHE_MAX_CAPTURE_LINES)
    );
    return { ...seen(claude), hasFirstRow: result.includes(FIRST_ROW), moreCaptures: captures };
  };

  it('[先に赤] a question drawn right after a blank screen goes on waiting for its answer', async () => {
    addSession(claudeName, CLAUDE_ASKING);
    assume((await confirm()).isWaitingForResponse, 'claude was not waiting to begin with');
    const { id } = createMessage(db, {
      worktreeId,
      role: 'assistant',
      content: 'Do you want to proceed?',
      messageType: 'prompt',
      promptData: { type: 'yes_no', question: 'Do you want to proceed?', status: 'pending', options: ['yes', 'no'] },
      timestamp: new Date(),
      cliToolId: 'claude',
      instanceId: 'claude',
    });
    at(6_000);
    show(claudeName, '');
    world.drawnNext = { name: claudeName, text: CLAUDE_ASKING };
    const { result, captures } = await counting(claudeName, readDetail);
    assume(world.blankBeforeDrawn, 'the first screen was not one of blank rows');
    const since = getWaitingEpisode(worktreeId, 'claude', 'claude')?.since;
    at(7_000);
    // Asked before a message is typed, which must not go into the question.
    const { waiting } = await isPromptWaiting(worktreeId, 'claude');
    expect({
      isWaitingForResponse: result.claude.isWaitingForResponse,
      captures,
      question: getMessageById(db, id)?.promptData?.status,
      waitingSince: since === undefined ? 'none' : since - START,
      refusesMessage: waiting,
    }).toStrictEqual({
      isWaitingForResponse: true,
      captures: 2,
      question: 'pending',
      waitingSince: 0,
      refusesMessage: true,
    });
  });

  it('[先に赤] a claude that is back with a question is not read from the shell another reader cached', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(6_000);
    show(claudeName, CLAUDE_EXITED);
    const cached = await captureSessionOutputFresh(worktreeId, 'claude');
    assume(cached.includes('work-cl %'), 'the other reader did not see the shell');
    assumeCached(claudeName);
    at(7_000);
    show(claudeName, CLAUDE_ASKING);
    const { claude } = await readDetail();
    expect({ ...seen(claude), isWaitingForResponse: claude.isWaitingForResponse }).toStrictEqual({
      ...RUNNING,
      isWaitingForResponse: true,
    });
  });

  it('[先に赤] the screen taken in place of a blank one has all of the history the cache promises', async () => {
    addSession(claudeName, '');
    world.drawnNext = { name: claudeName, text: LONG_CLAUDE };
    const read = await readThenAskForAll();
    assume(world.blankBeforeDrawn, 'the first screen was not one of blank rows');
    expect(read).toStrictEqual({ ...RUNNING, hasFirstRow: true, moreCaptures: 0 });
  });

  it('[対照] so has a screen that was good the first time', async () => {
    addSession(claudeName, LONG_CLAUDE);
    expect(await readThenAskForAll()).toStrictEqual({ ...RUNNING, hasFirstRow: true, moreCaptures: 0 });
  });

  // Before the change one blank screen was enough, so it is the count that failed.
  it('[先に赤] a pane that is still blank the second time has ended, and is not asked a third', async () => {
    addSession(claudeName, '');
    assumeBlank();
    expect(await readCounted('claude', claudeName)).toStrictEqual({ ...EXITED, captures: 2 });
  });

  it.each(SHAPES)('[先に赤] a second screen that does not come leaves what was confirmed (%s)', async (shape) => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(6_000);
    show(claudeName, '');
    // Held back, so that the fault can be set for the capture after this one.
    const hold = holdCapture(claudeName, null);
    const reading = readCounted('claude', claudeName);
    await untilHeld(hold, reading);
    assumeBlank();
    world.captureFault = { name: claudeName, shape };
    hold.release();
    expect(await reading).toStrictEqual({ state: 'running', heldSince: 0, captures: 2 });
    assume(world.faults === 1, `${world.faults} captures went unanswered instead of one`);
  });
});

describe('a session that took the place of another within the 5 s (Issue #5027)', () => {
  it('[先に赤] a codex started again in the same pane is read from a new screen', async () => {
    // tmux neither kills nor creates anything, so only the start itself tells.
    const codexName = resolveSessionName('codex', worktreeId);
    addSession(codexName, CODEX_ASKING);
    assume((await confirm('codex')).isWaitingForResponse, 'codex was not waiting to begin with');
    at(1_000);
    assumeCached(codexName);
    beginAgentSession({ worktreeId, cliToolId: 'codex', instanceId: 'codex' });
    clearSessionStarting(worktreeId, 'codex', 'codex');
    show(codexName, CODEX_READY);
    at(2_000);
    const { result, captures } = await counting(codexName, readDetail);
    expect({
      ...seen(result.codex),
      isWaitingForResponse: result.codex.isWaitingForResponse,
      captures,
    }).toStrictEqual({ ...RUNNING, isWaitingForResponse: false, captures: 1 });
  });

  it('[対照] one that was killed and created again does not run because the old one did', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    assumeCached(claudeName);
    assume(await killSession(claudeName), 'the session was not killed');
    await createSession(claudeName, worktreePath);
    assume(world.sessions.has(claudeName), 'the session was not created');
    at(2_000);
    expect(seen((await readDetail()).claude)).toStrictEqual(EXITED);
  });

  it('[対照] one with another ID, after the list said that there is none, is read anew', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    assumeCached(claudeName);
    world.sessions.clear();
    assume(seen((await readDetail()).claude).state === 'stopped', 'the list did not say that there is no session');
    at(2_000);
    addSession(claudeName, CLAUDE_EXITED, { id: '$2' });
    expect(seen((await readDetail()).claude)).toStrictEqual(EXITED);
  });

  it('[対照] one with the same ID on another tmux server is read anew', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    assumeCached(claudeName);
    addSession(claudeName, CLAUDE_EXITED, { id: '$1', pid: '5353' });
    at(2_000);
    expect(seen((await readDetail()).claude)).toStrictEqual(EXITED);
  });

  it('[対照] one renamed to a name that was in use is not read from what had the name', async () => {
    const secondName = resolveSessionName('claude', worktreeId, 'claude-2');
    setAgentInstances(db, worktreeId, [
      { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
      { id: 'claude-2', cliTool: 'claude', alias: 'Claude 2', order: 1 },
    ]);
    addSession(claudeName, CLAUDE_READY);
    addSession(secondName, CLAUDE_READY);
    await confirm();
    await confirm('claude-2');
    at(1_000);
    assumeCached(claudeName);
    assumeCached(secondName);
    world.sessions.delete(secondName);
    show(claudeName, CLAUDE_EXITED);
    assume(await renameSession(claudeName, secondName), 'the session was not renamed');
    at(2_000);
    const statuses = await readDetail();
    expect({ oldName: seen(statuses.claude), newName: seen(statuses['claude-2']) }).toStrictEqual({
      oldName: STOPPED,
      newName: EXITED,
    });
  });
});

describe('a screen that is not read (Issue #5027)', () => {
  it.each(SHAPES)('[先に赤] the read after a held one takes the screen, once (%s)', async (shape) => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(10_000);
    world.captureFault = { name: claudeName, shape };
    const held = seen((await readDetail()).claude);
    assume(world.faults === 1, `${world.faults} captures went unanswered instead of one`);
    at(11_000);
    const next = await readCounted('claude', claudeName);
    expect({ held, next }).toStrictEqual({
      held: { state: 'running', heldSince: 0 },
      next: { ...RUNNING, captures: 1 },
    });
  });

  it.each(SHAPES)("[先に赤] another reader's capture that fails is not the list's own (%s)", async (shape) => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(10_000);
    const hold = holdCapture(claudeName, shape);
    const other = captureSessionOutput(worktreeId, 'claude').then(
      () => undefined,
      () => undefined
    );
    await untilHeld(hold, other);
    // Nothing else is held back, so a list that is not finished has joined it.
    const { reading, waits } = await beginList();
    hold.release();
    await other;
    const { claude } = await reading;
    assume(waits, 'the list did not wait for the capture of the other reader');
    assume(world.faults === 1, `${world.faults} captures went unanswered instead of one`);
    expect(seen(claude)).toStrictEqual(RUNNING);
  });
});

describe('the next wait after one that has just ended (Issue #5027)', () => {
  it('[対照] a screen the read took itself opens it, in the same millisecond', async () => {
    addSession(claudeName, CLAUDE_ASKING);
    await confirm();
    at(6_000);
    closeWait();
    await confirm();
    const since = getWaitingEpisode(worktreeId, 'claude', 'claude')?.since;
    expect({ wait: waitOf(), since: since === undefined ? 'none' : since - START }).toStrictEqual({
      wait: 'open',
      since: 6_000,
    });
  });

  it('[対照] a screen cached before the end does not open it again', async () => {
    addSession(claudeName, CLAUDE_ASKING);
    await confirm();
    at(3_000);
    assumeCached(claudeName);
    closeWait();
    await confirm();
    expect(waitOf()).toStrictEqual('closed');
  });
});

describe('an operation takes the screen itself (Issue #5027)', () => {
  /** The cache says that claude runs, and the pane is back at the shell. */
  const endBehindTheCache = async (): Promise<void> => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(1_000);
    show(claudeName, CLAUDE_EXITED);
    assumeCached(claudeName);
  };

  it('[対照] claude does not run for what asks before it acts', async () => {
    await endBehindTheCache();
    const tool = CLIToolManager.getInstance().getTool('claude');
    const { result, captures } = await counting(claudeName, () => tool.isRunning(worktreeId));
    expect({ isRunning: result, captures }).toStrictEqual({ isRunning: false, captures: 1 });
  });

  it('[対照] a start does not take the session for one it can use again', async () => {
    await endBehindTheCache();
    // The new one is refused, so that the start ends here and waits for no claude.
    world.refuseNewSession = true;
    const { result, captures } = await counting(claudeName, () =>
      startClaudeSession({ worktreeId, worktreePath }).then(
        () => 'used again',
        () => 'made anew'
      )
    );
    expect({ result, oldSession: world.sessions.has(claudeName) ? 'there' : 'ended', captures }).toStrictEqual({
      result: 'made anew',
      oldSession: 'ended',
      captures: 1,
    });
  });
});

describe('a session that is there, with nothing left to hold (Issue #5027)', () => {
  it.each(SHAPES)('[先に赤] it runs, and what it does is not known (%s)', async (shape) => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(60_001);
    world.captureFault = { name: claudeName, shape };
    const { claude } = await readDetail();
    assume(world.faults === 1, `${world.faults} captures went unanswered instead of one`);
    expect({
      isRunning: claude.isRunning,
      isUnclassified: claude.isUnclassified ?? false,
      isProcessing: claude.isProcessing,
      heldSince: seen(claude).heldSince,
      sessionStatusReason: claude.sessionStatusReason,
      statusEvidence: claude.statusEvidence,
    }).toStrictEqual({
      isRunning: true,
      isUnclassified: true,
      isProcessing: false,
      heldSince: 'none',
      sessionStatusReason: 'default',
      statusEvidence: 'none',
    });
  });

  it('[先に赤] `commandmate ls` says that its `ready` rests on nothing', async () => {
    addSession(claudeName, CLAUDE_READY);
    await confirm();
    at(60_001);
    world.captureFault = { name: claudeName, shape: 'exit 0 and killed' };
    const response = await getList(new NextRequest('http://localhost:3000/api/worktrees', { method: 'GET' }));
    assume(response.status === 200, `the list answered ${response.status}`);
    const body: unknown = await response.json();
    assume(world.faults === 1, `${world.faults} captures went unanswered instead of one`);

    const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let table: string;
    try {
      mockFetchResponse(body);
      await createLsCommand().parseAsync(['node', 'ls']);
      table = printed.mock.calls.map(([text]) => String(text)).join('\n');
    } finally {
      restoreFetch();
      printed.mockRestore();
    }
    const row = table.split('\n').find((line) => line.startsWith(`${worktreeId} `));
    if (row === undefined) throw new Error('前提: the branch is not in the table');
    // Two spaces or more part the columns; the reason has single ones in it.
    const [, , status, reason] = row.split(/ {2,}/);
    expect({ status, reason }).toStrictEqual({ status: 'ready', reason: 'default (no evidence)' });
  });
});
