/**
 * The detail of a branch while tmux does not answer: six ways not to answer ×
 * eight things confirmed before (Issue #5027).
 *
 * Only `child_process` is a stand-in; the route, the status helper and `tmux.ts`
 * are the product. "Did not answer" is made in both shapes the process boundary
 * has for a timeout: exit 0 with no output and `child.killed` set, and a
 * rejection by SIGTERM. A suite with only the exception stays green on a product
 * that never looks at `killed`.
 *
 * Every row begins with claude asking for a confirmation: the wait is open, the
 * question is stored unanswered, and the last known status is "waiting". The
 * stand-in fills in whatever `#{…}` format it is asked for, so it does not care
 * which columns the product chooses to list.
 *
 * The axes and the expectations are in `status-hold-5027.oracle.ts`.
 *
 * @vitest-environment node
 */

import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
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

  function toPromise(ending: Ending): ExecPromise {
    if (ending.how === 'exit0') {
      return Object.assign(Promise.resolve({ stdout: ending.stdout, stderr: '' }), {
        child: { killed: ending.killed },
      });
    }
    const error = Object.assign(new Error(`Command failed\n${ending.stderr}`), {
      code: ending.code,
      signal: ending.signal,
      killed: ending.killed,
      stdout: '',
      stderr: ending.stderr,
    });
    const rejected: Promise<{ stdout: string; stderr: string }> = Promise.reject(error);
    return Object.assign(rejected, { child: { killed: ending.killed } });
  }

  return {
    parse,
    toPromise,
    /** tmux commands the stand-in does not know. They are failed, never run. */
    unknown: [] as string[],
    /** Set below. `null` = the stand-in does not know this command. */
    respond: (_call: TmuxCall): Ending | null => null,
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
import { upsertWorktree } from '@/lib/db';
import { createMessage, getMessages } from '@/lib/db/chat-db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { promptWaitingReading } from '@/lib/detection/waiting-screen-reading';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { resetSessionStartingState } from '@/lib/session/session-starting-state';
import { clearLastKnownStatuses, observeStatusEvidence, peekLastKnownStatus } from '@/lib/session/status-evidence';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { observeWaiting, startWaitingObservation } from '@/lib/session/waiting-episode-binding';
import { clearWaitingEpisodes, getWaitingEpisode } from '@/lib/session/waiting-episode-state';
import { resetGeometryDelegationState } from '@/lib/tmux/geometry-delegation';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { killSession } from '@/lib/tmux/tmux';
import { invalidateCache, resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { AXES, EXCLUDE, expectedFor, type Before, type Fault, type Observed } from './status-hold-5027.oracle';

registerIsolatedAgentHooksDir('status-hold-5027');

/** claude asking whether it may run a command, as it was captured. */
const CONFIRMATION = readFileSync(
  join(process.cwd(), 'tests/fixtures/tui-frame-footer-2776/claude-2.1.278-bash-approval.txt'),
  'utf8'
);

const START = Date.UTC(2026, 11, 29, 1, 0, 0);
const LATER_MS = 10_000;

/** What is wrong when a row cannot even begin, as opposed to a wrong answer. */
function assume(holds: boolean, what: string): void {
  if (!holds) throw new Error(`前提: ${what}`);
}

// -----------------------------------------------------------------------------
// The tmux below the product: one claude session
// -----------------------------------------------------------------------------

interface Session {
  name: string;
  id: string;
  pid: string;
  path: string;
}

let session: Session;
/** The read that goes unanswered, or null while tmux answers everything. */
let fault: Fault | null = null;
/** The shape in which `kill-session` runs out of time. The session survives it. */
let killFault: Fault | null = null;
/** `capture-pane` calls since the current request began. */
let captures = 0;
/** Reads that went unanswered. A kill that did is not one of them. */
let faultsHit = 0;

function exit0(stdout: string): Ending {
  return { how: 'exit0', stdout, killed: false };
}

function unanswered(shape: Fault): Ending {
  return shape.endsWith('SIGTERM')
    ? { how: 'failed', code: null, signal: 'SIGTERM', killed: true, stderr: '' }
    : { how: 'exit0', stdout: '', killed: true };
}

function unansweredRead(shape: Fault): Ending {
  faultsHit += 1;
  return unanswered(shape);
}

function fill(format: string): string {
  const values: Record<string, string> = {
    session_name: session.name,
    session_id: session.id,
    pid: session.pid,
    session_path: session.path,
    session_windows: '1',
    session_attached: '0',
    window_width: '200',
    window_height: '1000',
    pane_height: '1000',
  };
  return format.replace(/#\{([a-z_]+)\}/g, (_match, key: string) => values[key] ?? '');
}

/** Commands that change or ask for a setting nothing here depends on. */
const ACCEPTED: readonly string[] = [
  'has-session',
  'set-option',
  'show-options',
  'set-hook',
  'set-window-option',
  'resize-window',
  'list-clients',
];

rig.respond = (call) => {
  switch (call.subcommand) {
    case 'list-sessions':
      if (fault?.startsWith('list, ')) return unansweredRead(fault);
      return exit0(`${fill(call.argv[call.argv.indexOf('-F') + 1] ?? '')}\n`);
    case 'capture-pane': {
      // The first capture of a request asks whether the agent is alive. Its
      // screen is read from a second one only when the first may not be used
      // again, as when a key was sent while it was being taken.
      captures += 1;
      if (captures === 1 && fault?.startsWith('alive, ')) return unansweredRead(fault);
      if (captures === 1 && fault?.startsWith('screen, ')) invalidateCache(session.name);
      if (captures === 2 && fault?.startsWith('screen, ')) return unansweredRead(fault);
      return exit0(CONFIRMATION);
    }
    case 'display-message':
      return exit0(`${fill(call.argv[call.argv.length - 1] ?? '')}\n`);
    case 'show-window-options':
      return exit0('manual\n');
    case 'kill-session':
      return killFault === null ? null : unanswered(killFault);
    default:
      return ACCEPTED.includes(call.subcommand) ? exit0('') : null;
  }
};

// -----------------------------------------------------------------------------
// The product, and what is read from it
// -----------------------------------------------------------------------------

type DetailHandler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;

let getDetail: DetailHandler;
let db: Database.Database;
let folder: string;
let worktreePath: string;
let otherSpelling: string;
let worktreeId = '';
let rowNumber = 0;

interface Entry {
  isRunning: boolean;
  isWaitingForResponse: boolean;
  sessionStatusReason?: string;
}

async function readDetail(): Promise<Entry> {
  captures = 0;
  const response = await getDetail(
    new NextRequest(`http://localhost:3000/api/worktrees/${worktreeId}`, { method: 'GET' }),
    { params: Promise.resolve({ id: worktreeId }) }
  );
  assume(response.status === 200, `the detail answered ${response.status}`);
  const body = (await response.json()) as { sessionStatusByInstance?: Record<string, Entry> };
  const entry = body.sessionStatusByInstance?.claude;
  if (entry === undefined) throw new Error('前提: the detail has no entry for claude');
  return entry;
}

function heldSinceOf(entry: Entry, confirmedAt: number): string {
  if (!('heldSince' in entry) || entry.heldSince === undefined) return 'none';
  if (entry.heldSince === confirmedAt) return 'at-confirm';
  return `other: ${Number(entry.heldSince) - confirmedAt}`;
}

function stateOf(entry: Entry): Observed['state'] {
  if (entry.isRunning) return 'running';
  return entry.sessionStatusReason === 'exited' ? 'exited' : 'stopped';
}

function leftBehind(): Pick<Observed, 'wait' | 'question' | 'lastKnown'> {
  const questions = getMessages(db, worktreeId, { cliToolId: 'claude', instanceId: 'claude' }).filter(
    (message) => message.messageType === 'prompt'
  );
  assume(questions.length === 1, `there are ${questions.length} questions instead of one`);
  return {
    wait: getWaitingEpisode(worktreeId, 'claude', 'claude') === null ? 'closed' : 'open',
    question: questions[0].promptData?.status === 'answered' ? 'answered' : 'pending',
    lastKnown:
      peekLastKnownStatus(buildCompositeKey(worktreeId, 'claude', 'claude'))?.status === 'waiting' ? 'kept' : 'dropped',
  };
}

/** claude is asking, its question is stored, and the server read all of it from tmux. */
async function confirmByReading(): Promise<void> {
  const entry = await readDetail();
  assume(stateOf(entry) === 'running', 'the first read did not say that claude runs');
  assume(entry.isWaitingForResponse, 'the first read did not say that claude is waiting');
}

/** The same state, without any read of tmux that could have been confirmed. */
function confirmWithoutReading(): void {
  observeWaiting({
    worktreeId,
    cliToolId: 'claude',
    instanceId: 'claude',
    observer: 'status-probe',
    start: startWaitingObservation(worktreeId, 'claude', 'claude'),
    reading: promptWaitingReading(null),
    frameCapturedAt: Date.now(),
    frameFetchedAfterStart: true,
  });
  observeStatusEvidence(buildCompositeKey(worktreeId, 'claude', 'claude'), {
    status: 'waiting',
    reason: 'prompt_detected',
    evidence: 'positive',
  });
}

/**
 * A kill that runs out of time in the shape of the row. A SIGTERM is an exception
 * of `killSession`; what it returns for exit 0 is not this table's business.
 */
async function killWithoutAnswer(shape: Fault): Promise<void> {
  killFault = shape;
  let thrown: unknown = null;
  try {
    await killSession(session.name);
  } catch (error: unknown) {
    thrown = error;
  }
  if (shape.endsWith('SIGTERM')) {
    assume(
      thrown instanceof Error && thrown.message.startsWith('Failed to kill tmux session'),
      'a kill ended by SIGTERM did not throw its own error'
    );
  } else if (thrown !== null) {
    throw new Error(`前提: a kill that exited with 0 threw ${String(thrown)}`);
  }
}

/** Bring the row from the confirmation to the moment tmux stops answering. */
async function arrange(before: Before, shape: Fault): Promise<void> {
  if (before === 'never') confirmWithoutReading();
  else await confirmByReading();

  const left = leftBehind();
  assume(left.wait === 'open', 'the wait is not open');
  assume(left.question === 'pending', 'the question is not pending');
  assume(left.lastKnown === 'kept', 'the last known status is not "waiting"');

  switch (before) {
    case '59 s ago':
      vi.setSystemTime(START + 59_000);
      return;
    case 'exactly 60 s ago':
      vi.setSystemTime(START + 60_000);
      return;
    case '60 s and 1 ms ago':
      vi.setSystemTime(START + 60_001);
      return;
    case 'never':
      break;
    case 'before a kill':
      await killWithoutAnswer(shape);
      break;
    case 'under another ID':
      session.id = '$2';
      break;
    case 'under another pid':
      session.pid = '5353';
      break;
    case 'under another path':
      session.path = otherSpelling;
      break;
  }
  vi.setSystemTime(START + LATER_MS);
}

beforeAll(async () => {
  folder = makeTempDir('status-hold-5027-');
  worktreePath = makeTempDir('status-hold-5027-tree-');
  otherSpelling = join(folder, 'tree');
  symlinkSync(worktreePath, otherSpelling);
  const detail = await import('@/app/api/worktrees/[id]/route');
  getDetail = detail.GET as DetailHandler;
});

afterAll(() => {
  removeTempDir(folder);
  removeTempDir(worktreePath);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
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
  worktreeId = `wt-hold-${rowNumber}`;
  session = { name: resolveSessionName('claude', worktreeId), id: '$1', pid: '4242', path: worktreePath };
  fault = null;
  killFault = null;
  captures = 0;
  faultsHit = 0;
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
  createMessage(db, {
    worktreeId,
    role: 'assistant',
    content: 'Do you want to proceed?',
    timestamp: new Date(START),
    messageType: 'prompt',
    promptData: { type: 'yes_no', question: 'Do you want to proceed?', options: ['yes', 'no'], status: 'pending' },
    cliToolId: 'claude',
    instanceId: 'claude',
  });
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
});

defineTableTest<Observed>({
  name: 'the detail while tmux does not answer (Issue #5027)',
  axes: AXES,
  exclude: EXCLUDE,
  oracle: expectedFor,
  run: async (row) => {
    await arrange(row.before as Before, row.fault as Fault);
    fault = row.fault as Fault;
    const entry = await readDetail();
    assume(faultsHit === 1, `${faultsHit} reads went unanswered instead of one`);
    assume(rig.unknown.length === 0, `tmux was asked something the stand-in does not know: ${rig.unknown.join(', ')}`);
    return { state: stateOf(entry), heldSince: heldSinceOf(entry, START), ...leftBehind() };
  },
});
