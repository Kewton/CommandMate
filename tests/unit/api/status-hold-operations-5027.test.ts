/**
 * An operation does not go by a held status (Issue #5027).
 *
 * The list may go on showing that claude runs while tmux does not answer. A send,
 * a key and a kill still have to be refused: whose session it is cannot be asked.
 * Here a list was read in full, the next one was not answered, and only then the
 * operation comes.
 *
 * The routes are the product, down to `tmux.ts`; the tmux below them is the
 * guards' stand-in, wrapped so that it can also not answer: exit 0 with nothing
 * and `child.killed` set. `new-session` fails always, so that a request that
 * tries to create one does not go on to wait for claude to come up.
 *
 * Rows marked `[対照]` held before the product was changed and have to go on
 * holding.
 *
 * @vitest-environment node
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 180_000 });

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

  return {
    subcommandOf,
    /** True while tmux does not answer. */
    silent: false,
    /** Commands answered here, which the stand-in below therefore never saw. */
    intercepted: [] as string[],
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

  /** The answer given here, or null to let the stand-in answer. */
  const intercept = (file: string, argv: string[]): ExecPromise | null => {
    if (file !== 'tmux' && !file.endsWith('/tmux')) return null;
    const subcommand = rig.subcommandOf(argv);
    if (subcommand === 'new-session') {
      rig.intercepted.push(subcommand);
      const stderr = 'create session failed';
      const failed: Promise<{ stdout: string; stderr: string }> = Promise.reject(
        Object.assign(new Error(`Command failed\n${stderr}`), { code: 1, signal: null, killed: false, stdout: '', stderr })
      );
      return Object.assign(failed, { child: { killed: false } });
    }
    if (rig.silent) {
      rig.intercepted.push(subcommand);
      return Object.assign(Promise.resolve({ stdout: '', stderr: '' }), { child: { killed: true } });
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

import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';

registerIsolatedAgentHooksDir('status-hold-operations-5027');

const WORKTREE_ID = 'wt-5027-operation';
const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027-operation';

type IdHandler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;
type Operation = 'send' | 'special-keys' | 'kill-session';

let readList: () => Promise<Response>;
let operations: Record<Operation, () => Promise<Response>>;
let db: Database.Database;

function post(handler: IdHandler, path: string, body: unknown): Promise<Response> {
  return handler(
    new NextRequest(`http://localhost:3000/api/worktrees/${WORKTREE_ID}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: WORKTREE_ID }) }
  );
}

/** Let fire-and-forget work finish before reading what reached tmux. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** How often tmux was asked for one of `subcommands`, answered or not. */
function count(...subcommands: string[]): number {
  const asked = [...rig.intercepted, ...fakeTmux.all().map((invocation) => invocation.subcommand)];
  return asked.filter((subcommand) => subcommands.includes(subcommand)).length;
}

/** What was done to sessions. */
function done(): { kills: number; keys: number; creates: number } {
  return {
    kills: count('kill-session'),
    keys: count('send-keys', 'paste-buffer', 'load-buffer'),
    creates: count('new-session'),
  };
}

beforeAll(async () => {
  const list = await import('@/app/api/worktrees/route');
  const send = await import('@/app/api/worktrees/[id]/send/route');
  const specialKeys = await import('@/app/api/worktrees/[id]/special-keys/route');
  const killSession = await import('@/app/api/worktrees/[id]/kill-session/route');

  readList = () =>
    (list.GET as (request: NextRequest) => Promise<Response>)(
      new NextRequest('http://localhost:3000/api/worktrees', { method: 'GET' })
    );
  operations = {
    send: () => post(send.POST as IdHandler, 'send', { content: 'hello', cliToolId: 'claude' }),
    'special-keys': () =>
      post(specialKeys.POST as IdHandler, 'special-keys', { cliToolId: 'claude', keys: ['Enter'] }),
    'kill-session': () => post(killSession.POST as IdHandler, 'kill-session?cliTool=claude', {}),
  };
});

beforeEach(() => {
  rig.silent = false;
  rig.intercepted.length = 0;
  fakeTmux.reset();
  vi.stubEnv('CLAUDE_PATH', '');
  clearCachedClaudePath();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  resetForeignSessionWarningsForTesting();
  clearSendAttempts();
  resetSessionLaunchFlightsForTest();
  resetFenceForTests();
  resetCacheForTesting();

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

afterEach(async () => {
  await settle();
  stopAllAutoYesPolling();
  clearAllAutoYesStates();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  clearCachedClaudePath();
  closeDbInstance();
  db.close();
  vi.unstubAllEnvs();
});

describe('an operation is refused although the list goes on showing the session (Issue #5027)', () => {
  it.each(['send', 'special-keys', 'kill-session'] as const)(
    '[対照] %s is 409 and does nothing after a list that was not answered',
    async (operation) => {
      const name = resolveSessionName('claude', WORKTREE_ID);
      fakeTmux.addSession(name, WORKTREE_PATH);
      fakeTmux.setPane(name, '❯ ');

      const answered = await readList();
      const body = (await answered.json()) as {
        worktrees: Array<{ id: string; sessionStatusByInstance?: Record<string, { isRunning: boolean }> }>;
      };
      const claude = body.worktrees.find(({ id }) => id === WORKTREE_ID)?.sessionStatusByInstance?.claude;
      if (claude?.isRunning !== true) throw new Error('前提: the list tmux answered does not say that claude runs');

      rig.silent = true;
      const unanswered = await readList();
      if (unanswered.status !== 200 || !rig.intercepted.includes('list-sessions')) {
        throw new Error('前提: the second list was not served, or tmux was not asked for it');
      }
      await settle();
      rig.intercepted.length = 0;
      fakeTmux.reset();

      const response = await operations[operation]();
      await settle();
      expect({ status: response.status, ...done() }).toStrictEqual({ status: 409, kills: 0, keys: 0, creates: 0 });
    }
  );
});
