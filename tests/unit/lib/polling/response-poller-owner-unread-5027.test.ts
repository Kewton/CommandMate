/**
 * The response poller and the terminal, while the owner of the session cannot be
 * asked (Issue #5027).
 *
 * The poller outlives one tick, so a tick that could not ask waits for the next
 * one; ending the chain would lose the reply of a turn that is still running. A
 * key or a resize has no next time: it is refused, and says that nothing was
 * confirmed rather than that the session is another server's.
 *
 * Driven through `startPolling` and the WebSocket handlers, down to `tmux.ts`,
 * over the guards' stand-in for tmux. The fault is put into `display-message`
 * alone, the one command the ownership check asks.
 *
 * Every row has a worktree of its own: the capture cache and the prompt dedup
 * are keyed by its name and outlive a test.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { WebSocket } from 'ws';

type Fault = 'exit 0 and killed' | 'SIGTERM' | 'refused';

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

  function failed(code: number | null, signal: string | null, killed: boolean, stderr: string): ExecPromise {
    const error = Object.assign(new Error(`Command failed\n${stderr}`), { code, signal, killed, stdout: '', stderr });
    const promise: Promise<{ stdout: string; stderr: string }> = Promise.reject(error);
    return Object.assign(promise, { child: { killed } });
  }

  function unanswered(fault: Fault): ExecPromise {
    switch (fault) {
      case 'exit 0 and killed':
        return Object.assign(Promise.resolve({ stdout: '', stderr: '' }), { child: { killed: true } });
      case 'SIGTERM':
        return failed(null, 'SIGTERM', true, '');
      case 'refused':
        return failed(1, null, false, 'error connecting to /tmp/nonexistent-5027/default (Permission denied)');
    }
  }

  return {
    subcommandOf,
    failed,
    unanswered,
    /** How `display-message` does not answer, or null while it does. */
    fault: null as Fault | null,
    /** How often it did not. */
    unansweredCount: 0,
    /** Run once, after `display-message` was asked and before it does not answer. */
    whileAsking: null as (() => void) | null,
    /** Commands nothing here should send. They are failed, never run. */
    unknown: [] as string[],
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  type Starter = ((...args: unknown[]) => unknown) &
    Record<symbol, (...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>;
  const baseExecFile = base.execFile as Starter;
  const baseExec = base.exec as Starter;

  /** Commands that only read; the stand-in below answers them. */
  const reads = (subcommand: string): boolean =>
    ['-V', 'has-session', 'display-message', 'capture-pane'].includes(subcommand) ||
    subcommand.startsWith('list-') ||
    subcommand.startsWith('show-');

  /** The answer given here, or null to let the stand-in answer. */
  const intercept = (file: string, argv: string[]): ExecPromise | null => {
    if (file !== 'tmux' && !file.endsWith('/tmux')) return null;
    const subcommand = rig.subcommandOf(argv);
    if (!reads(subcommand)) {
      rig.unknown.push(argv.join(' '));
      return rig.failed(1, null, false, `unknown command: ${subcommand}`);
    }
    if (rig.fault !== null && subcommand === 'display-message') {
      rig.unansweredCount += 1;
      const whileAsking = rig.whileAsking;
      rig.whileAsking = null;
      whileAsking?.();
      return rig.unanswered(rig.fault);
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
      const [file = '', ...argv] = String(args[0]).trim().split(/\s+/);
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

// The control-mode transport holds a long-lived `tmux -C` client; what matters
// here is whether a key or a resize is handed to it at all.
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
vi.mock('@/lib/tmux/tmux-control-mode-flags', () => ({
  isTmuxControlModeEnabled: () => true,
}));

import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import * as poller from '@/lib/polling/response-poller-core';
import { broadcastTerminalSnapshot } from '@/lib/realtime/terminal-broadcast';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { __internal } from '@/lib/ws-server';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';

const CLI_TOOL = 'codex' as const;
const SERVER_PATH = '/nonexistent-5027/this-server';
const OTHER_SERVER_PATH = '/nonexistent-5027/other-server';
const TEST_LIMIT_MS = 30_000;

/** Written out: the product has no such text before the fix. */
const NOT_CONFIRMED = 'Could not confirm which CommandMate server the session belongs to';

/** A live codex 0.157 approval dialog: something a tick that reads it saves. */
const APPROVAL = readFileSync(join(__dirname, '../../../fixtures/codex-dialogs-0157/approval.txt'), 'utf-8');

const TIMEOUTS: readonly Fault[] = ['exit 0 and killed', 'SIGTERM'];
const FAULTS: readonly Fault[] = [...TIMEOUTS, 'refused'];

let db: Database.Database;

/** Let fire-and-forget work finish before reading what it did. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A worktree whose codex is running and shows the dialog; returns its session's name. */
function codexIsRunning(worktreeId: string, serverPath: string = SERVER_PATH): string {
  upsertWorktree(db, {
    id: worktreeId,
    name: worktreeId,
    path: `${SERVER_PATH}/${worktreeId}`,
    repositoryPath: SERVER_PATH,
    repositoryName: 'this-server',
    cliToolId: CLI_TOOL,
  });
  const session = resolveSessionName(CLI_TOOL, worktreeId);
  fakeTmux.addSession(session, `${serverPath}/${worktreeId}`);
  fakeTmux.setPane(session, APPROVAL);
  return session;
}

/** What reached a session, whether or not it was let through. */
function touches(): number {
  return fakeTmux.touches().length + rig.unknown.length;
}

function savedRows(worktreeId: string): number {
  return (
    db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE worktree_id = ?').get(worktreeId) as { n: number }
  ).n;
}

function socket(): { ws: WebSocket; sent: () => Array<Record<string, unknown>> } {
  const send = vi.fn();
  const ws = { readyState: 1, send } as unknown as WebSocket;
  return { ws, sent: () => send.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>) };
}

/** A tab watching the worktree; returns how many frames were pushed to it. */
function watchingTab(worktreeId: string): () => number {
  __internal.resetStateForTest();
  const tab = socket();
  __internal.registerClientForTest(tab.ws);
  __internal.handleMessage(tab.ws, { type: 'subscribe', worktreeId });
  return () => tab.sent().filter((event) => event.type === 'broadcast').length;
}

/** Poll `worktreeId` on a fake clock while `body` runs, and stop whatever is left. */
async function whilePolling(
  worktreeId: string,
  toFake: Array<'setTimeout' | 'clearTimeout' | 'Date'>,
  body: () => Promise<void>
): Promise<void> {
  vi.useFakeTimers({ toFake });
  try {
    poller.startPolling(worktreeId, CLI_TOOL);
    await body();
  } finally {
    poller.stopAllPolling();
    vi.useRealTimers();
  }
  await settle();
}

async function nextTick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(poller.POLLING_INTERVAL);
}

beforeEach(() => {
  rig.fault = null;
  rig.unansweredCount = 0;
  rig.whileAsking = null;
  rig.unknown.length = 0;
  fakeTmux.reset();
  resetForeignSessionWarningsForTesting();
  transport.subscribe.mockReset().mockResolvedValue({ unsubscribe: async () => undefined });
  transport.sendInput.mockReset().mockResolvedValue(undefined);
  transport.resize.mockReset().mockResolvedValue(undefined);
  transport.captureSnapshot.mockReset().mockResolvedValue('');

  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setMockDb(db);
});

afterEach(async () => {
  poller.stopAllPolling();
  vi.useRealTimers();
  await settle();
  __internal.resetStateForTest();
  closeDbInstance();
  db.close();
});

describe('the response poller waits for the next tick (Issue #5027)', () => {
  it.each(FAULTS.map((fault, index) => ({ fault, worktreeId: `wt-5027-recovers-${index}` })))(
    'reads nothing while it cannot ask, and saves the screen once it can ($fault)',
    async ({ fault, worktreeId }) => {
      const session = codexIsRunning(worktreeId);
      const pushed = watchingTab(worktreeId);
      rig.fault = fault;

      let unasked: Record<string, unknown> = {};
      await whilePolling(worktreeId, ['setTimeout', 'clearTimeout'], async () => {
        await nextTick();
        unasked = {
          asked: rig.unansweredCount > 0,
          touches: touches(),
          saved: savedRows(worktreeId),
          pushed: pushed(),
          pollers: poller.getActivePollers(),
        };
        rig.fault = null;
        await nextTick();
      });

      expect({
        unasked,
        readTheScreen: fakeTmux
          .touches()
          .some((touch) => touch.subcommand === 'capture-pane' && touch.target === session),
        savedSomething: savedRows(worktreeId) > 0,
      }).toStrictEqual({
        unasked: { asked: true, touches: 0, saved: 0, pushed: 0, pollers: [`${worktreeId}:${CLI_TOOL}`] },
        readTheScreen: true,
        savedSomething: true,
      });
    },
    TEST_LIMIT_MS
  );

  it(
    'but not past the time a turn is polled for',
    async () => {
      const worktreeId = 'wt-5027-expires';
      codexIsRunning(worktreeId);
      rig.fault = 'exit 0 and killed';

      const pollers: string[][] = [];
      await whilePolling(worktreeId, ['setTimeout', 'clearTimeout', 'Date'], async () => {
        await nextTick();
        pollers.push(poller.getActivePollers());
        vi.setSystemTime(Date.now() + poller.MAX_POLLING_DURATION);
        await nextTick();
        pollers.push(poller.getActivePollers());
      });

      expect({
        asked: rig.unansweredCount > 0,
        pollers,
        touches: touches(),
        saved: savedRows(worktreeId),
      }).toStrictEqual({ asked: true, pollers: [[`${worktreeId}:${CLI_TOOL}`], []], touches: 0, saved: 0 });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] and does not start again when it was stopped while it was asking',
    async () => {
      const worktreeId = 'wt-5027-stopped';
      codexIsRunning(worktreeId);
      rig.fault = 'exit 0 and killed';
      rig.whileAsking = () => poller.stopPolling(worktreeId, CLI_TOOL);

      const pollers: string[][] = [];
      await whilePolling(worktreeId, ['setTimeout', 'clearTimeout'], async () => {
        await nextTick();
        pollers.push(poller.getActivePollers());
        await nextTick();
        pollers.push(poller.getActivePollers());
      });

      expect({
        asked: rig.unansweredCount,
        pollers,
        touches: touches(),
        saved: savedRows(worktreeId),
      }).toStrictEqual({ asked: 1, pollers: [[], []], touches: 0, saved: 0 });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] and ends at once for a session that really is another server\'s',
    async () => {
      const worktreeId = 'wt-5027-foreign';
      const session = codexIsRunning(worktreeId, OTHER_SERVER_PATH);

      let pollers: string[] = ['not read'];
      await whilePolling(worktreeId, ['setTimeout', 'clearTimeout'], async () => {
        await nextTick();
        pollers = poller.getActivePollers();
      });

      expect({
        asked: fakeTmux.askedSessionPathOf(session),
        pollers,
        touches: touches(),
        saved: savedRows(worktreeId),
      }).toStrictEqual({ asked: true, pollers: [], touches: 0, saved: 0 });
    },
    TEST_LIMIT_MS
  );
});

describe('a subscribed terminal is refused while the owner cannot be asked (Issue #5027)', () => {
  const writes = {
    terminal_input: (ws: WebSocket) => __internal.handleTerminalInput(ws, { type: 'terminal_input', data: 'ls\r' }),
    terminal_resize: (ws: WebSocket) =>
      __internal.handleTerminalResize(ws, { type: 'terminal_resize', cols: 80, rows: 24 }),
  };
  const cases = (['terminal_input', 'terminal_resize'] as const).flatMap((write) =>
    TIMEOUTS.map((fault, index) => ({ write, fault, worktreeId: `wt-5027-${write.replace('_', '-')}-${index}` }))
  );

  it.each(cases)(
    '$write does nothing and says it could not confirm ($fault)',
    async ({ write, fault, worktreeId }) => {
      codexIsRunning(worktreeId);
      __internal.resetStateForTest();
      const client = socket();
      __internal.registerClientForTest(client.ws);
      await __internal.handleTerminalSubscribe(client.ws, {
        type: 'terminal_subscribe',
        worktreeId,
        cliToolId: CLI_TOOL,
      });
      rig.fault = fault;

      await writes[write](client.ws);

      expect({
        subscribed: transport.subscribe.mock.calls.length,
        asked: rig.unansweredCount > 0,
        inputs: transport.sendInput.mock.calls.length,
        resizes: transport.resize.mock.calls.length,
        errors: client
          .sent()
          .filter((event) => event.type === 'terminal_error')
          .map((event) => event.error),
      }).toStrictEqual({ subscribed: 1, asked: true, inputs: 0, resizes: 0, errors: [NOT_CONFIRMED] });
    },
    TEST_LIMIT_MS
  );
});

describe('the terminal snapshot is not pushed while the owner cannot be asked (Issue #5027)', () => {
  it.each(TIMEOUTS.map((fault, index) => ({ fault, worktreeId: `wt-5027-snapshot-${index}` })))(
    '[対照] the screen is neither read nor pushed ($fault)',
    async ({ fault, worktreeId }) => {
      codexIsRunning(worktreeId);
      const pushed = watchingTab(worktreeId);
      rig.fault = fault;

      await broadcastTerminalSnapshot(worktreeId, CLI_TOOL);
      await settle();

      expect({ asked: rig.unansweredCount > 0, touches: touches(), pushed: pushed() }).toStrictEqual({
        asked: true,
        touches: 0,
        pushed: 0,
      });
    },
    TEST_LIMIT_MS
  );
});
