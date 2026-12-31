/**
 * The rules around "tmux did not answer" that a table of faults does not show
 * (Issue #5027): what still is a real answer, what else hands a screen out, and
 * what the send and the command line make of it.
 *
 * The routes, the payload builder, the tools, `tmux.ts` and the command line are
 * the product; the tmux below them is the guards' stand-in, wrapped so that it
 * can also not answer. The command line is given what the real route answered,
 * never a body written here: a hand-written one would test only itself.
 *
 * `new-session` fails in every test. No request here may create a session, and
 * one that tries must not go on to wait a minute for claude to come up.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NextRequest } from 'next/server';
import type { WebSocket } from 'ws';

type Fault = 'exit 0 and killed' | 'SIGTERM' | 'not installed';

type ExecPromise = Promise<{ stdout: string; stderr: string }> & { child: { killed: boolean } };

const rig = vi.hoisted(() => {
  const optionsWithValue = ['-L', '-S', '-f', '-c', '-T'];

  function subcommandOf(argv: string[]): string {
    let index = 0;
    while (index < argv.length && argv[index].startsWith('-') && argv[index] !== '-V') {
      index += optionsWithValue.includes(argv[index]) ? 2 : 1;
    }
    return argv[index] ?? '';
  }

  function failed(
    code: number | string | null,
    signal: string | null,
    killed: boolean,
    stderr: string,
    message = `Command failed\n${stderr}`
  ): ExecPromise {
    const error = Object.assign(new Error(message), { code, signal, killed, stdout: '', stderr });
    const promise: Promise<{ stdout: string; stderr: string }> = Promise.reject(error);
    return Object.assign(promise, { child: { killed } });
  }

  function unanswered(fault: Fault): ExecPromise {
    switch (fault) {
      case 'exit 0 and killed':
        return Object.assign(Promise.resolve({ stdout: '', stderr: '' }), { child: { killed: true } });
      case 'SIGTERM':
        return failed(null, 'SIGTERM', true, '');
      case 'not installed':
        return failed('ENOENT', null, false, '', 'spawn tmux ENOENT');
    }
  }

  return {
    subcommandOf,
    failed,
    unanswered,
    /** How tmux does not answer, or null while it does. */
    fault: null as Fault | null,
    /** The one command the fault is limited to, or null for all of them. */
    only: null as string | null,
    /** Answers the next `capture-pane` in place of tmux, once. */
    nextCapture: null as (() => ExecPromise) | null,
    /** Commands answered here, which the stand-in below therefore never saw. */
    intercepted: [] as string[],
    /** Commands the stand-in does not know. They are failed, never run. */
    unknown: [] as string[],
    /** What the product logged at info and error, which still goes where it went. */
    logged: [] as Array<{ level: 'info' | 'error'; module: string; action: string }>,
  };
});

// Loggers are made as the modules load, so they are listened to here. Nothing is
// held back: a row that does not look at the log sees no difference.
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>();
  const listened = (module: string, logger: Logger): Logger => ({
    ...logger,
    info: (action, data) => {
      rig.logged.push({ level: 'info', module, action });
      logger.info(action, data);
    },
    error: (action, data) => {
      rig.logged.push({ level: 'error', module, action });
      logger.error(action, data);
    },
    withContext: (context) => listened(module, logger.withContext(context)),
  });
  return { ...actual, createLogger: (module: string) => listened(module, actual.createLogger(module)) };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  type Starter = ((...args: unknown[]) => unknown) &
    Record<symbol, (...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>;
  const baseExecFile = base.execFile as Starter;
  const baseExec = base.exec as Starter;

  /** Commands the stand-in below answers and records. */
  const known = (subcommand: string): boolean =>
    [
      '-V',
      'has-session',
      'display-message',
      'capture-pane',
      'send-keys',
      'load-buffer',
      'paste-buffer',
      'kill-session',
    ].includes(subcommand) ||
    subcommand.startsWith('list-') ||
    subcommand.startsWith('show-') ||
    subcommand.startsWith('set-');

  /** The answer given here, or null to let the stand-in answer. */
  const intercept = (file: string, argv: string[]): ExecPromise | null => {
    if (file !== 'tmux' && !file.endsWith('/tmux')) return null;
    const subcommand = rig.subcommandOf(argv);
    if (subcommand === 'new-session') {
      rig.intercepted.push(subcommand);
      return rig.failed(1, null, false, 'create session failed');
    }
    if (subcommand === 'capture-pane' && rig.nextCapture !== null) {
      const answer = rig.nextCapture;
      rig.nextCapture = null;
      rig.intercepted.push(subcommand);
      return answer();
    }
    if (rig.fault !== null && (rig.only === null || rig.only === subcommand)) {
      rig.intercepted.push(subcommand);
      return rig.unanswered(rig.fault);
    }
    if (!known(subcommand)) {
      rig.unknown.push(argv.join(' '));
      return rig.failed(1, null, false, `unknown command: ${subcommand}`);
    }
    return null;
  };
  const withChild = (answer: Promise<{ stdout: string; stderr: string }>): ExecPromise =>
    Object.assign(answer, { child: { killed: false } });

  const execFile = Object.assign((...args: unknown[]) => baseExecFile(...args), {
    [promisify.custom]: (...args: unknown[]) =>
      intercept(String(args[0]), Array.isArray(args[1]) ? args[1].map(String) : []) ??
      withChild(baseExecFile[promisify.custom](...args)),
  });
  const exec = Object.assign((...args: unknown[]) => baseExec(...args), {
    [promisify.custom]: (...args: unknown[]) => {
      const command = String(args[0]).trim();
      if (command === 'which claude') {
        return withChild(Promise.resolve({ stdout: '/usr/local/bin/claude\n', stderr: '' }));
      }
      const [file = '', ...argv] = command.split(/\s+/);
      return intercept(file, argv) ?? withChild(baseExec[promisify.custom](...args));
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

// The control-mode transport holds a long-lived `tmux -C` client. No row uses
// it; it is replaced so that none can start one.
const transport = vi.hoisted(() => ({
  subscribe: vi.fn(),
  sendInput: vi.fn(),
  resize: vi.fn(),
  getSubscriberCount: () => 0,
  captureSnapshot: vi.fn(),
}));
vi.mock('@/lib/tmux/control-mode-tmux-transport', () => ({
  getControlModeTmuxTransport: () => transport,
}));

// Asked for by opencode-v2 when its session is there; it would open a
// connection to a server of its own.
vi.mock('@/lib/hooks/sources/opencode-v2/runtime', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeOpencodeV2EventStream: async () => undefined,
}));

import { GET } from '@/app/api/worktrees/[id]/current-output/route';
import { POST as SEND } from '@/app/api/worktrees/[id]/send/route';
import { pollWorktree } from '@/cli/commands/wait';
import { ApiClient } from '@/cli/utils/api-client';
import { handleApiError } from '@/cli/utils/api-client-errors';
import type { ApiErrorPayload } from '@/cli/utils/api-client-errors';
import { buildCompositeKey } from '@/lib/auto-yes-state';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import type { Logger } from '@/lib/logger';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { clearStrictRespondState, respondStrictly } from '@/lib/prompt-observation/strict-respond';
import type { StrictRespondDeps } from '@/lib/prompt-observation/strict-respond';
import type { StrictRespondResult } from '@/lib/prompt-observation/types';
import {
  __resetTerminalBroadcastState,
  broadcastTerminalSnapshot,
  broadcastTerminalSnapshotAfterInteraction,
} from '@/lib/realtime/terminal-broadcast';
import { beginAgentEventGeneration, clearAgentStopEvents } from '@/lib/session/agent-event-state';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import {
  getSessionStartingSince,
  markSessionStarting,
  resetSessionStartingState,
} from '@/lib/session/session-starting-state';
import { clearLastKnownStatuses, observeStatusEvidence, peekLastKnownStatus } from '@/lib/session/status-evidence';
import { createStrictRespondDeps } from '@/lib/session/strict-prompt-answer-io';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { __internal } from '@/lib/ws-server';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { restoreFetch } from '@tests/helpers/mock-api';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';

registerIsolatedAgentHooksDir('current-output-unreadable-rules-5027');

const SERVER_PATH = '/nonexistent-5027/this-server';
const TEST_LIMIT_MS = 30_000;

/** Written out: the product has neither before the fix. */
const UNREADABLE_CODE = 'session_state_unreadable';
const UNREADABLE_SENTENCE =
  'tmux did not answer, so the state of this session is not known right now. The session was not stopped.';

/** A live codex 0.157 approval dialog. */
const CODEX_SCREEN = readFileSync(join(__dirname, '../../fixtures/codex-dialogs-0157/approval.txt'), 'utf-8');
const CLAUDE_SCREEN = '❯ ';
/** What is left on the pane once the agent has exited: its shell. */
const SHELL_SCREEN = 'maenokota@MAENOnoMac-Studio uat-repo-wt2 %';
/** Live agy 1.1.27: a permission dialog on its first option, and the input box. */
const AGY_PERMISSION = readFileSync(
  join(__dirname, '../../fixtures/antigravity-live-2364/dialog-bash-oneline.txt'),
  'utf-8'
);
const AGY_COMPOSER = readFileSync(join(__dirname, '../../fixtures/antigravity-live-2364/boot-idle.txt'), 'utf-8');

const TIMEOUTS: readonly Fault[] = ['exit 0 and killed', 'SIGTERM'];

/** The two ways a session that is there cannot be read: is it there, and what does it show. */
const UNREAD_SESSION: ReadonlyArray<{ fault: Fault; only: string }> = [
  { fault: 'SIGTERM', only: 'has-session' },
  { fault: 'exit 0 and killed', only: 'capture-pane' },
];

type IdHandler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;

interface Read {
  status: number;
  code: string;
  isRunning: boolean | '-';
  lastKnown: 'kept' | 'dropped';
}

const UNREADABLE: Read = { status: 503, code: UNREADABLE_CODE, isRunning: '-', lastKnown: 'kept' };
const RUNNING: Read = { status: 200, code: '-', isRunning: true, lastKnown: 'kept' };
const NOT_RUNNING: Read = { status: 200, code: '-', isRunning: false, lastKnown: 'dropped' };
const FAILED: Read = { status: 500, code: '-', isRunning: '-', lastKnown: 'kept' };

let db: Database.Database;

/** Let fire-and-forget work finish before reading what it did. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function screenOf(tool: CLIToolType): string {
  return tool === 'claude' ? CLAUDE_SCREEN : CODEX_SCREEN;
}

/**
 * A worktree whose session is there and shows `screen`, and whose status was
 * confirmed a moment ago. Returns the session's name.
 */
function sessionIsThere(worktreeId: string, tool: CLIToolType, screen: string = screenOf(tool)): string {
  upsertWorktree(db, {
    id: worktreeId,
    name: worktreeId,
    path: `${SERVER_PATH}/${worktreeId}`,
    repositoryPath: SERVER_PATH,
    repositoryName: 'this-server',
    cliToolId: tool,
  });
  const session = resolveSessionName(tool, worktreeId);
  fakeTmux.addSession(session, `${SERVER_PATH}/${worktreeId}`);
  fakeTmux.setPane(session, screen);

  const key = buildCompositeKey(worktreeId, tool);
  observeStatusEvidence(key, { status: 'ready', reason: 'input_prompt', evidence: 'positive' });
  if (peekLastKnownStatus(key) === null) throw new Error('前提: the last known status was not recorded');
  return session;
}

function lastKnown(worktreeId: string, tool: CLIToolType): 'kept' | 'dropped' {
  return peekLastKnownStatus(buildCompositeKey(worktreeId, tool)) === null ? 'dropped' : 'kept';
}

/** tmux stops answering `only`, or anything at all. */
function tmuxDoesNotAnswer(fault: Fault, only: string | null): void {
  rig.fault = fault;
  rig.only = only;
}

function get(worktreeId: string, tool: CLIToolType, query = ''): Promise<Response> {
  return (GET as IdHandler)(
    new NextRequest(`http://localhost:3000/api/worktrees/${worktreeId}/current-output?cliTool=${tool}${query}`),
    { params: Promise.resolve({ id: worktreeId }) }
  );
}

async function read(worktreeId: string, tool: CLIToolType, query = ''): Promise<Read> {
  const response = await get(worktreeId, tool, query);
  const body = (await response.json()) as { code?: string; isRunning?: boolean };
  return {
    status: response.status,
    code: body.code ?? '-',
    isRunning: body.isRunning ?? '-',
    lastKnown: lastKnown(worktreeId, tool),
  };
}

/**
 * A tab watching the worktree; returns the terminal frames pushed to it.
 * `onFrame` runs as each one arrives, before the push goes on.
 */
function watchingTab(
  worktreeId: string,
  onFrame: () => void = () => {}
): () => Array<{ isRunning: boolean; blank: boolean }> {
  __internal.resetStateForTest();
  const send = vi.fn((message: unknown) => {
    if (String(message).includes('"terminal_snapshot"')) onFrame();
  });
  const ws = { readyState: 1, send } as unknown as WebSocket;
  __internal.registerClientForTest(ws);
  __internal.handleMessage(ws, { type: 'subscribe', worktreeId });
  type Event = { type?: string; data?: { type?: string; isRunning: boolean; output: string } };
  return () =>
    send.mock.calls
      .map((call) => JSON.parse(String(call[0])) as Event)
      .filter((event) => event.type === 'broadcast' && event.data?.type === 'terminal_snapshot')
      .map((event) => ({ isRunning: event.data!.isRunning, blank: event.data!.output === '' }));
}

/** How often tmux was asked for one of `subcommands`, answered or not. */
function count(...subcommands: string[]): number {
  const asked = [...rig.intercepted, ...fakeTmux.all().map((invocation) => invocation.subcommand)];
  return asked.filter((subcommand) => subcommands.includes(subcommand)).length;
}

/** Stop a row whose fault was never met: it would say nothing about the fault. */
function mustHaveGoneUnanswered(subcommand: string): void {
  if (!rig.intercepted.includes(subcommand)) throw new Error(`前提: ${subcommand} was never left unanswered`);
}

/** How often `module` logged `action` (anything, when it is not given) at `level`. */
function logged(level: 'info' | 'error', module: string, action?: string): number {
  return rig.logged.filter(
    (entry) => entry.level === level && entry.module === module && (action === undefined || entry.action === action)
  ).length;
}

beforeEach(() => {
  rig.fault = null;
  rig.only = null;
  rig.nextCapture = null;
  rig.intercepted.length = 0;
  rig.unknown.length = 0;
  rig.logged.length = 0;
  fakeTmux.reset();
  vi.stubEnv('CLAUDE_PATH', '');
  clearCachedClaudePath();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  resetForeignSessionWarningsForTesting();
  resetCacheForTesting();
  clearLastKnownStatuses();
  clearSendAttempts();
  resetSessionStartingState();
  resetSessionLaunchFlightsForTest();
  resetFenceForTests();
  __resetTerminalBroadcastState();

  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setMockDb(db);
});

afterEach(async () => {
  vi.useRealTimers();
  restoreFetch();
  await settle();
  vi.restoreAllMocks();
  stopAllAutoYesPolling();
  clearAllAutoYesStates();
  __internal.resetStateForTest();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  clearCachedClaudePath();
  clearStrictRespondState();
  clearAgentStopEvents();
  resetSessionStartingState();
  closeDbInstance();
  db.close();
  vi.unstubAllEnvs();

  // Last, so that a row that fails here has been cleaned up after all the same.
  expect(rig.unknown).toStrictEqual([]);
});

describe('what is still an answer (Issue #5027)', () => {
  it.each(['claude', 'codex'] as const)(
    '[対照] a session whose screen can be read is running, though has-session ran out of time (%s)',
    async (tool) => {
      const worktreeId = `wt-5027-has-exit0-${tool}`;
      sessionIsThere(worktreeId, tool);
      tmuxDoesNotAnswer('exit 0 and killed', 'has-session');

      expect(await read(worktreeId, tool)).toStrictEqual(RUNNING);
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] a claude that has exited to its shell is not running',
    async () => {
      const worktreeId = 'wt-5027-exited-claude';
      sessionIsThere(worktreeId, 'claude', SHELL_SCREEN);

      expect(await read(worktreeId, 'claude')).toStrictEqual(NOT_RUNNING);
    },
    TEST_LIMIT_MS
  );

  it.each([
    { tool: 'claude' as const, expected: NOT_RUNNING },
    { tool: 'codex' as const, expected: RUNNING },
  ])(
    '[対照] a screen of one empty line was read, and is judged as before ($tool)',
    async ({ tool, expected }) => {
      const worktreeId = `wt-5027-newline-${tool}`;
      sessionIsThere(worktreeId, tool, '\n');

      expect(await read(worktreeId, tool)).toStrictEqual(expected);
    },
    TEST_LIMIT_MS
  );

  it.each(['claude', 'codex'] as const)(
    '[対照] nothing is running where tmux is not installed (%s)',
    async (tool) => {
      const worktreeId = `wt-5027-not-installed-${tool}`;
      sessionIsThere(worktreeId, tool);
      tmuxDoesNotAnswer('not installed', null);

      expect(await read(worktreeId, tool)).toStrictEqual(NOT_RUNNING);
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] a failure that has nothing to do with tmux is still a 500',
    async () => {
      const worktreeId = 'wt-5027-other-failure';
      sessionIsThere(worktreeId, 'codex');
      vi.spyOn(CLIToolManager.getInstance().getTool('codex'), 'isRunning').mockRejectedValue(
        new Error('something else broke')
      );

      expect(await read(worktreeId, 'codex')).toStrictEqual(FAILED);
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] a session that ends while its screen is captured is the same 500 as before',
    async () => {
      const worktreeId = 'wt-5027-ends-meanwhile';
      const session = sessionIsThere(worktreeId, 'codex');
      rig.nextCapture = () => {
        fakeTmux.reset();
        return rig.failed(1, null, false, `can't find session: ${session}`);
      };

      const seen = await read(worktreeId, 'codex');
      if (rig.nextCapture !== null) throw new Error('前提: the screen was never captured');
      expect(seen).toStrictEqual(FAILED);
    },
    TEST_LIMIT_MS
  );
});

describe('what is not known is answered with a 503 of its own (Issue #5027)', () => {
  it(
    '[先に赤] a codex that fell back to its shell is not known to have ended',
    async () => {
      const worktreeId = 'wt-5027-codex-shell';
      sessionIsThere(worktreeId, 'codex', SHELL_SCREEN);
      tmuxDoesNotAnswer('SIGTERM', 'has-session');

      expect(await read(worktreeId, 'codex')).toStrictEqual(UNREADABLE);
    },
    TEST_LIMIT_MS
  );

  it.each(CLI_TOOL_IDS.filter((tool) => tool !== 'claude' && tool !== 'codex'))(
    '[先に赤] every other tool answers alike (%s)',
    async (tool) => {
      const worktreeId = `wt-5027-tool-${tool}`;
      sessionIsThere(worktreeId, tool);
      tmuxDoesNotAnswer('SIGTERM', 'has-session');

      expect(await read(worktreeId, tool)).toStrictEqual(UNREADABLE);
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] a read past the capture cache answers alike',
    async () => {
      const worktreeId = 'wt-5027-fresh';
      sessionIsThere(worktreeId, 'codex');
      await read(worktreeId, 'codex');
      tmuxDoesNotAnswer('exit 0 and killed', 'capture-pane');
      const cached = await read(worktreeId, 'codex');
      if (cached.status !== 200 || rig.intercepted.includes('capture-pane')) {
        throw new Error(`前提: the screen was not in the cache (status=${cached.status})`);
      }

      expect(await read(worktreeId, 'codex', '&fresh=1')).toStrictEqual(UNREADABLE);
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] and it is not logged as an error',
    async () => {
      const worktreeId = 'wt-5027-route-log';
      sessionIsThere(worktreeId, 'codex');
      tmuxDoesNotAnswer('SIGTERM', 'has-session');

      const { status } = await read(worktreeId, 'codex');

      expect({ status, errors: logged('error', 'api/current-output') }).toStrictEqual({ status: 503, errors: 0 });
    },
    TEST_LIMIT_MS
  );
});

describe('the push after a key says nothing it does not know (Issue #5027)', () => {
  it.each([
    { fault: 'SIGTERM' as const, only: 'has-session' },
    { fault: 'exit 0 and killed' as const, only: 'capture-pane' },
  ])(
    '[先に赤] no frame is pushed while $only is not answered ($fault)',
    async ({ fault, only }) => {
      const worktreeId = `wt-5027-after-key-${only}`;
      sessionIsThere(worktreeId, 'codex');
      const frames = watchingTab(worktreeId);
      tmuxDoesNotAnswer(fault, only);

      await broadcastTerminalSnapshotAfterInteraction(worktreeId, 'codex', undefined, [0]);
      await settle();

      expect({ frames: frames(), lastKnown: lastKnown(worktreeId, 'codex') }).toStrictEqual({
        frames: [],
        lastKnown: 'kept',
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[先に赤] and a frame that was read is not followed by an empty one',
    async () => {
      const worktreeId = 'wt-5027-after-key-second';
      sessionIsThere(worktreeId, 'codex');
      // The first frame is read; tmux stops answering as it arrives.
      const frames = watchingTab(worktreeId, () => tmuxDoesNotAnswer('exit 0 and killed', 'capture-pane'));

      await broadcastTerminalSnapshotAfterInteraction(worktreeId, 'codex', undefined, [0]);
      await settle();

      if (!rig.intercepted.includes('capture-pane')) throw new Error('前提: the screen was not read a second time');
      expect(frames()).toStrictEqual([{ isRunning: true, blank: false }]);
    },
    TEST_LIMIT_MS
  );

  it.each([
    {
      sender: 'broadcastTerminalSnapshot',
      push: (worktreeId: string) => broadcastTerminalSnapshot(worktreeId, 'codex'),
    },
    {
      sender: 'broadcastTerminalSnapshotAfterInteraction',
      push: (worktreeId: string) => broadcastTerminalSnapshotAfterInteraction(worktreeId, 'codex', undefined, [0]),
    },
  ])(
    '[対照] a push that could not be read is logged as that, not as an error ($sender)',
    async ({ sender, push }) => {
      const worktreeId = `wt-5027-log-${sender}`;
      sessionIsThere(worktreeId, 'codex');
      watchingTab(worktreeId);
      tmuxDoesNotAnswer('SIGTERM', 'has-session');

      await push(worktreeId);
      await settle();

      mustHaveGoneUnanswered('has-session');
      expect({
        unreadable: logged('info', 'terminal-broadcast', 'terminal-snapshot:unreadable') >= 1,
        errors: logged('error', 'terminal-broadcast'),
      }).toStrictEqual({ unreadable: true, errors: 0 });
    },
    TEST_LIMIT_MS
  );
});

describe('the command line, given what the route answered (Issue #5027)', () => {
  /** What the route answers while the owner of a running codex cannot be asked. */
  async function answerWhileUnasked(worktreeId: string): Promise<{ status: number; body: ApiErrorPayload }> {
    sessionIsThere(worktreeId, 'codex');
    tmuxDoesNotAnswer('exit 0 and killed', 'display-message');
    const response = await get(worktreeId, 'codex');
    const body = (await response.json()) as ApiErrorPayload;
    if (!rig.intercepted.includes('display-message')) throw new Error('前提: the owner was never asked for');
    return { status: response.status, body };
  }

  it(
    '[先に赤] prints the reason, exits 99, and does not blame another server',
    async () => {
      const { status, body } = await answerWhileUnasked('wt-5027-cli-message');

      const { exitCode, message } = handleApiError(null, status, body);

      expect({
        exitCode,
        saysWhy: message.includes(UNREADABLE_SENTENCE),
        blamesAnotherServer: message.includes('another CommandMate server'),
      }).toStrictEqual({ exitCode: 99, saysWhy: true, blamesAnotherServer: false });
    },
    TEST_LIMIT_MS
  );

  it(
    '[先に赤] waits, and completes on the next read',
    async () => {
      const worktreeId = 'wt-5027-cli-wait';
      const unasked = await answerWhileUnasked(worktreeId);
      const ready = {
        isRunning: true,
        isPromptWaiting: false,
        content: 'frame',
        fullOutput: 'frame',
        realtimeSnippet: 'frame',
        lineCount: 1,
        lastCapturedLine: 1,
        promptData: null,
        autoYes: { enabled: false, expiresAt: null },
        thinking: false,
        cliToolId: 'codex',
        isSelectionListActive: false,
        lastServerResponseTimestamp: null,
        serverPollerActive: false,
        sessionStatus: 'ready',
        sessionStatusReason: 'input_prompt',
      };
      const answers: Array<{ status: number; body: unknown }> = [unasked, { status: 200, body: ready }];
      let reads = 0;
      global.fetch = vi.fn(async () => {
        const { status, body } = answers[Math.min(reads, answers.length - 1)];
        reads += 1;
        return {
          ok: status >= 200 && status < 300,
          status,
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => body,
          text: async () => JSON.stringify(body),
        } as unknown as Response;
      }) as unknown as typeof fetch;
      vi.spyOn(console, 'error').mockImplementation(() => {});

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let outcome: number | 'threw' | 'still waiting' = 'still waiting';
      const waiting = pollWorktree(new ApiClient({ baseUrl: 'http://localhost:3000' }), worktreeId, {
        instance: 'codex',
      }).then(
        (result) => {
          outcome = result.exitCode;
        },
        () => {
          outcome = 'threw';
        }
      );
      await vi.advanceTimersByTimeAsync(10_000);
      if (outcome !== 'still waiting') await waiting;

      expect({ outcome, reads }).toStrictEqual({ outcome: 0, reads: 2 });
    },
    TEST_LIMIT_MS
  );
});

describe('an operation that needs the screen (Issue #5027)', () => {
  it.each(TIMEOUTS.map((fault, index) => ({ fault, worktreeId: `wt-5027-send-${index}` })))(
    '[先に赤] a send is not sent, says why with the same code, and leaves the session alone ($fault)',
    async ({ fault, worktreeId }) => {
      sessionIsThere(worktreeId, 'claude');
      tmuxDoesNotAnswer(fault, 'capture-pane');

      const response = await (SEND as IdHandler)(
        new NextRequest(`http://localhost:3000/api/worktrees/${worktreeId}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'hello', cliToolId: 'claude' }),
        }),
        { params: Promise.resolve({ id: worktreeId }) }
      );
      const body = (await response.json()) as { code?: string; sendOutcome?: string };
      await settle();

      expect({
        status: response.status,
        code: body.code ?? '-',
        sendOutcome: body.sendOutcome ?? '-',
        record: getLastSendAttempt({ worktreeId, cliToolId: 'claude', instanceId: 'claude' })?.state ?? '-',
        kills: count('kill-session'),
        creates: count('new-session'),
        keys: count('send-keys', 'paste-buffer', 'load-buffer'),
      }).toStrictEqual({
        status: 503,
        code: UNREADABLE_CODE,
        sendOutcome: 'not_sent',
        record: 'not-sent',
        kills: 0,
        creates: 0,
        keys: 0,
      });
    },
    TEST_LIMIT_MS
  );
});

describe('the strict answer, which reads the screen before and after its key (Issue #5027)', () => {
  type Answered = Pick<StrictRespondResult, 'code' | 'reason' | 'outcome' | 'keysSent'> & {
    /** The keys tmux was given, whatever the result says about them. */
    keysAtTmux: string[];
  };

  function strictDeps(worktreeId: string, tool: CLIToolType, sessionName: string): StrictRespondDeps {
    return createStrictRespondDeps(db, {
      worktreeId,
      cliToolId: tool,
      instanceId: undefined,
      sessionName,
      resolvedBy: null,
    });
  }

  /**
   * Answer "Yes" on agy's permission dialog, where it is highlighted already: one
   * Enter. The token is the one the first read published. The clock is the
   * answer's own, so its three seconds of reading take no time.
   *
   * Another `answer` is reached by its arrows first.
   */
  async function answerYes(
    worktreeId: string,
    when: {
      /** The token is held; nothing has been typed. */
      beforeAnswer?: () => void;
      /** A Down has reached tmux. */
      afterDown?: () => void;
      /** The Enter has reached tmux. */
      afterEnter?: (sessionName: string) => void;
      /** Read number `nth` (from 1) after the Enter is about to be made. */
      beforeReadAfterEnter?: (nth: number) => void;
    },
    answer = 'Yes'
  ): Promise<Answered> {
    const sessionName = sessionIsThere(worktreeId, 'antigravity', AGY_PERMISSION);
    // A token is only given out for a process whose start is known.
    beginAgentEventGeneration(worktreeId, 'antigravity');
    const real = strictDeps(worktreeId, 'antigravity', sessionName);

    const first = await real.read();
    const screen = first.ok ? first.observation.screen : null;
    if (screen?.kind !== 'antigravity-permission' || screen.token === null) {
      throw new Error(`前提: the permission dialog gave no token (kind=${screen?.kind ?? '-'})`);
    }

    let clock = Date.now();
    let entered = false;
    let readsAfterEnter = 0;
    const deps: StrictRespondDeps = {
      ...real,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        // The answer sleeps once before each of these reads.
        if (!entered) return;
        readsAfterEnter += 1;
        when.beforeReadAfterEnter?.(readsAfterEnter);
      },
      sendKey: async (key) => {
        await real.sendKey(key);
        if (key === 'Down') when.afterDown?.();
        if (key !== 'Enter') return;
        entered = true;
        when.afterEnter?.(sessionName);
      },
    };

    when.beforeAnswer?.();
    const result = await respondStrictly(
      {
        worktreeId,
        sessionName,
        expectScreen: 'antigravity-permission',
        observationToken: screen.token,
        answer,
        expectTarget: null,
        operationId: `op-${worktreeId}`,
      },
      deps
    );
    return {
      code: result.code,
      reason: result.reason,
      outcome: result.outcome,
      keysSent: result.keysSent,
      keysAtTmux: fakeTmux
        .all()
        .filter((invocation) => invocation.subcommand === 'send-keys')
        .map((invocation) => invocation.argv[invocation.argv.length - 1]),
    };
  }

  function mustHaveEnteredOnce(answered: Answered): void {
    if (answered.keysAtTmux.join() !== 'Enter') {
      throw new Error(`前提: tmux was given [${answered.keysAtTmux.join()}], not one Enter (${answered.reason ?? '-'})`);
    }
  }

  it.each(UNREAD_SESSION)(
    '[先に赤] it types nothing, and says that the screen was not read, when $only is not answered before the key ($fault)',
    async ({ fault, only }) => {
      const answered = await answerYes(`wt-5027-strict-before-${only}`, {
        beforeAnswer: () => tmuxDoesNotAnswer(fault, only),
      });

      mustHaveGoneUnanswered(only);
      expect(answered).toStrictEqual({
        code: 40,
        reason: 'capture_failed',
        outcome: null,
        keysSent: 0,
        keysAtTmux: [],
      });
    },
    TEST_LIMIT_MS
  );

  async function isNotConfirmedWhileUnread({ fault, only }: { fault: Fault; only: string }): Promise<void> {
    const answered = await answerYes(`wt-5027-strict-after-${only}`, {
      afterEnter: () => tmuxDoesNotAnswer(fault, only),
    });

    mustHaveEnteredOnce(answered);
    mustHaveGoneUnanswered(only);
    expect(answered).toStrictEqual({
      code: 41,
      reason: 'outcome_indeterminate',
      outcome: 'indeterminate',
      keysSent: 1,
      keysAtTmux: ['Enter'],
    });
  }

  it.each(UNREAD_SESSION.filter(({ only }) => only === 'has-session'))(
    '[先に赤] it does not say that the answer went through while $only is not answered after the key ($fault)',
    isNotConfirmedWhileUnread,
    TEST_LIMIT_MS
  );

  it.each(UNREAD_SESSION.filter(({ only }) => only === 'capture-pane'))(
    '[対照] it does not say that the answer went through while $only is not answered after the key ($fault)',
    isNotConfirmedWhileUnread,
    TEST_LIMIT_MS
  );

  // During a launch a screen that nothing can name is not published as
  // unclassified, so an empty one reads as "nothing asks any more".
  it(
    '[先に赤] nor while the session is still starting and its screen is not read after the key',
    async () => {
      const worktreeId = 'wt-5027-strict-starting';
      const isStarting = () => getSessionStartingSince(worktreeId, 'antigravity') !== null;
      // Kept and looked at afterwards: what is thrown while a key is sent is
      // taken for a failed send.
      const starting = { afterFirstRead: false, atEnter: false };
      markSessionStarting(worktreeId, 'antigravity');

      const answered = await answerYes(worktreeId, {
        beforeAnswer: () => {
          starting.afterFirstRead = isStarting();
        },
        afterEnter: () => {
          starting.atEnter = isStarting();
          tmuxDoesNotAnswer('exit 0 and killed', 'capture-pane');
        },
      });

      mustHaveEnteredOnce(answered);
      mustHaveGoneUnanswered('capture-pane');
      if (!starting.afterFirstRead || !starting.atEnter) {
        throw new Error(`前提: the session did not stay starting (${JSON.stringify(starting)})`);
      }
      expect(answered).toStrictEqual({
        code: 41,
        reason: 'outcome_indeterminate',
        outcome: 'indeterminate',
        keysSent: 1,
        keysAtTmux: ['Enter'],
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[先に赤] one read after the key that is not answered, and fails at once, does not decide it: the next one does',
    async () => {
      const answered = await answerYes('wt-5027-strict-once', {
        afterEnter: (sessionName) => {
          fakeTmux.setPane(sessionName, AGY_COMPOSER);
          tmuxDoesNotAnswer('SIGTERM', 'has-session');
        },
        beforeReadAfterEnter: (nth) => {
          if (nth === 2) rig.fault = null;
        },
      });

      mustHaveEnteredOnce(answered);
      mustHaveGoneUnanswered('has-session');
      expect(answered).toStrictEqual({
        code: 0,
        reason: null,
        outcome: 'advanced',
        keysSent: 1,
        keysAtTmux: ['Enter'],
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] an input box read after the key is an answer that went through',
    async () => {
      const answered = await answerYes('wt-5027-strict-read', {
        afterEnter: (sessionName) => fakeTmux.setPane(sessionName, AGY_COMPOSER),
      });

      mustHaveEnteredOnce(answered);
      expect(answered).toStrictEqual({
        code: 0,
        reason: null,
        outcome: 'advanced',
        keysSent: 1,
        keysAtTmux: ['Enter'],
      });
    },
    TEST_LIMIT_MS
  );

  it.each(UNREAD_SESSION)(
    '[対照] it does not type the Enter when $only is not answered after an arrow ($fault)',
    async ({ fault, only }) => {
      const answered = await answerYes(
        `wt-5027-strict-arrow-${only}`,
        { afterDown: () => tmuxDoesNotAnswer(fault, only) },
        // The start of the second option, one Down away; no other option starts so.
        'Yes, and always allow in this conversation'
      );

      // Only the first key is a premise: an Enter after it is what this row is for.
      if (answered.keysAtTmux[0] !== 'Down') {
        throw new Error(`前提: tmux was given [${answered.keysAtTmux.join()}], not a Down first (${answered.reason ?? '-'})`);
      }
      mustHaveGoneUnanswered(only);
      expect(answered).toStrictEqual({
        code: 41,
        reason: 'highlight_not_reached',
        outcome: null,
        keysSent: 1,
        keysAtTmux: ['Down'],
      });
    },
    TEST_LIMIT_MS
  );

  // No screen of claude's is answered this way, so only its read can be looked at.
  it.each(UNREAD_SESSION)(
    '[先に赤] its read of a claude is a failed one while $only is not answered ($fault)',
    async ({ fault, only }) => {
      const worktreeId = `wt-5027-strict-claude-${only}`;
      const sessionName = sessionIsThere(worktreeId, 'claude');
      tmuxDoesNotAnswer(fault, only);

      const seen = await strictDeps(worktreeId, 'claude', sessionName).read();

      mustHaveGoneUnanswered(only);
      expect({ ok: seen.ok, stage: seen.ok ? '-' : seen.stage }).toStrictEqual({ ok: false, stage: 'capture' });
    },
    TEST_LIMIT_MS
  );
});
