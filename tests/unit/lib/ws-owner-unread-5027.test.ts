/**
 * What a terminal subscription is refused with when tmux did not say whose
 * session it is (Issue #5027).
 *
 * The fault is put in at the process boundary, below `tmux.ts`: "did not answer"
 * comes as exit 0 with nothing and `child.killed` set, or as a rejection by
 * SIGTERM, and any layer above has already folded the two into one.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { WebSocket } from 'ws';

type Fault = 'exit 0 and killed' | 'SIGTERM';

type ExecPromise = Promise<{ stdout: string; stderr: string }> & { child: { killed: boolean } };

const rig = vi.hoisted(() => {
  function unanswered(fault: Fault): ExecPromise {
    switch (fault) {
      case 'exit 0 and killed':
        return Object.assign(Promise.resolve({ stdout: '', stderr: '' }), { child: { killed: true } });
      case 'SIGTERM': {
        const error = Object.assign(new Error('Command failed'), {
          code: null,
          signal: 'SIGTERM',
          killed: true,
          stdout: '',
          stderr: '',
        });
        const promise: Promise<{ stdout: string; stderr: string }> = Promise.reject(error);
        return Object.assign(promise, { child: { killed: true } });
      }
    }
  }

  return {
    unanswered,
    /** How tmux does not answer, or null while it does. */
    fault: null as Fault | null,
    /** How often it did not. */
    unansweredCount: 0,
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  type Starter = ((...args: unknown[]) => unknown) &
    Record<symbol, (...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>;
  const baseExecFile = base.execFile as Starter;

  const execFile = Object.assign((...args: unknown[]) => baseExecFile(...args), {
    [promisify.custom]: (...args: unknown[]): ExecPromise => {
      if (args[0] === 'tmux' && rig.fault !== null) {
        rig.unansweredCount += 1;
        return rig.unanswered(rig.fault);
      }
      return Object.assign(baseExecFile[promisify.custom](...args), { child: { killed: false } });
    },
  });
  return { ...base, execFile, default: { ...base, execFile } };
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

vi.mock('@/lib/tmux/tmux-control-mode-flags', () => ({
  isTmuxControlModeEnabled: () => true,
}));

// The control-mode transport holds a long-lived `tmux -C` client. No test may
// reach it; it is replaced so that none can start one.
const transport = vi.hoisted(() => ({
  subscribe: vi.fn(async () => ({ unsubscribe: async () => undefined })),
  sendInput: vi.fn(),
  resize: vi.fn(),
  getSubscriberCount: () => 0,
  captureSnapshot: vi.fn(async () => ''),
}));
vi.mock('@/lib/tmux/control-mode-tmux-transport', () => ({
  getControlModeTmuxTransport: () => transport,
}));

import { setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { __internal } from '@/lib/ws-server';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';

const TEST_LIMIT_MS = 30_000;

const WORKTREE_ID = 'wt-5027';
const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027';
const OTHER_SERVER_PATH = '/nonexistent-5027/other-server/wt-5027';
const SESSION = 'mcbd-claude-wt-5027';

let db: Database.Database;

/** Ask for the worktree's terminal, and read every message the socket was sent. */
async function subscribe(): Promise<{ sent: unknown[]; subscriptions: number }> {
  const send = vi.fn();
  const ws = { readyState: 1, send } as unknown as WebSocket;
  __internal.registerClientForTest(ws);
  await __internal.handleTerminalSubscribe(ws, {
    type: 'terminal_subscribe',
    worktreeId: WORKTREE_ID,
    cliToolId: 'claude',
  });
  if (rig.unansweredCount === 0 && !fakeTmux.askedSessionPathOf(SESSION)) {
    throw new Error('前提: tmux was never asked whose session it is');
  }
  return {
    sent: send.mock.calls.map((call) => JSON.parse(String(call[0])) as unknown),
    subscriptions: transport.subscribe.mock.calls.length,
  };
}

beforeEach(() => {
  rig.fault = null;
  rig.unansweredCount = 0;
  transport.subscribe.mockClear();
  fakeTmux.reset();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  resetForeignSessionWarningsForTesting();
  __internal.resetStateForTest();

  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setMockDb(db);
  upsertWorktree(db, {
    id: WORKTREE_ID,
    name: 'develop',
    path: WORKTREE_PATH,
    repositoryPath: '/nonexistent-5027/this-server',
    repositoryName: 'this-server',
    cliToolId: 'claude',
  });
});

afterEach(() => {
  __internal.resetStateForTest();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  closeDbInstance();
  db.close();
});

describe('a terminal subscription refused over the owner of the session (Issue #5027)', () => {
  it.each(['exit 0 and killed', 'SIGTERM'] as const)(
    '[先に赤] says that the owner could not be confirmed (%s)',
    async (fault) => {
      fakeTmux.addSession(SESSION, WORKTREE_PATH);
      rig.fault = fault;

      expect(await subscribe()).toStrictEqual({
        sent: [
          {
            type: 'terminal_error',
            error: 'Could not confirm which CommandMate server the session belongs to',
          },
        ],
        subscriptions: 0,
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] still names the other server when tmux named it',
    async () => {
      fakeTmux.addSession(SESSION, OTHER_SERVER_PATH);

      expect(await subscribe()).toStrictEqual({
        sent: [{ type: 'terminal_error', error: 'Session belongs to another CommandMate server' }],
        subscriptions: 0,
      });
    },
    TEST_LIMIT_MS
  );
});
