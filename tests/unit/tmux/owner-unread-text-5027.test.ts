/**
 * The 409 of every route that refuses another server's session, when tmux did
 * not say whose session it is (Issue #5027).
 *
 * The routes are the product, down to `tmux.ts`; the tmux below them is the
 * guards' stand-in, wrapped here so that it can also not answer. "Did not
 * answer" comes in two shapes at the process boundary: exit 0 with nothing and
 * `child.killed` set, and a rejection by SIGTERM. A fault that is only ever an
 * exception would pass on a product that never looks at `killed`.
 *
 * The fault is on every command, so nothing a route asks before or after the
 * owner gets an answer either. `new-session` fails in every row: no request here
 * may create a session.
 *
 * @vitest-environment node
 */

import { afterEach, beforeAll, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

type Fault = 'exit 0 and killed' | 'SIGTERM';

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
    }
  }

  return {
    subcommandOf,
    failed,
    unanswered,
    /** How tmux does not answer, or null while it does. */
    fault: null as Fault | null,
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
      return rig.failed(1, null, false, 'create session failed');
    }
    if (rig.fault !== null) {
      rig.intercepted.push(subcommand);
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
import { createMessage, upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';
import { AXES, expectedFor, OTHER_SERVER_PATH } from './owner-unread-text-5027.oracle';
import type { Observed, Owner, Route } from './owner-unread-text-5027.oracle';

registerIsolatedAgentHooksDir('owner-unread-text-5027');

vi.setConfig({ testTimeout: 30_000 });

const LOAD_LIMIT_MS = 180_000;

const WORKTREE_ID = 'wt-5027';
const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027';

type IdContext = { params: Promise<{ id: string }> };
type IdHandler = (request: NextRequest, context: IdContext) => Promise<Response>;

let handlers: Record<Route, IdHandler>;
let db: Database.Database;

/** An unanswered question of this worktree's claude, for the route that answers one. */
function pendingQuestion(): string {
  return createMessage(db, {
    worktreeId: WORKTREE_ID,
    cliToolId: 'claude',
    role: 'assistant',
    content: 'Do you want to proceed?',
    messageType: 'prompt',
    promptData: {
      type: 'yes_no',
      question: 'Do you want to proceed?',
      options: ['yes', 'no'],
      status: 'pending',
    },
    timestamp: new Date(),
  }).id;
}

/** The smallest valid body of each route, naming the one claude. */
const BODIES: Record<Route, () => Record<string, unknown>> = {
  send: () => ({ content: 'hello', cliToolId: 'claude' }),
  'special-keys': () => ({ cliToolId: 'claude', keys: ['Enter'] }),
  // The target of a kill is in the query.
  'kill-session': () => ({}),
  interrupt: () => ({ cliToolId: 'claude' }),
  capture: () => ({ cliToolId: 'claude' }),
  terminal: () => ({ cliToolId: 'claude', command: 'ls' }),
  'auto-yes': () => ({ enabled: true, cliToolId: 'claude' }),
  timers: () => ({ cliToolId: 'claude', message: 'hello', delayMs: 300_000 }),
  'direct-input': () => ({ cliToolId: 'claude', events: [{ type: 'key', key: 'Enter' }] }),
  'prompt-response': () => ({ answer: 'yes', cliTool: 'claude' }),
  'prompt-response/strict': () => ({
    expectScreen: 'antigravity-trust',
    observation: 'po1.abc.def',
    answer: 'Yes',
    operationId: 'op-5027-strict',
    cliTool: 'claude',
  }),
  respond: () => ({ messageId: pendingQuestion(), answer: 'yes' }),
  'clear-composer': () => ({ cliToolId: 'claude' }),
};

function call(route: Route): Promise<Response> {
  const query = route === 'kill-session' ? '?cliTool=claude' : '';
  const request = new NextRequest(`http://localhost:3000/api/worktrees/${WORKTREE_ID}/${route}${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(BODIES[route]()),
  });
  return handlers[route](request, { params: Promise.resolve({ id: WORKTREE_ID }) });
}

/** Let fire-and-forget work finish before reading what reached tmux. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Every command tmux was asked, answered or not. */
function asked(): string[] {
  return [...rig.intercepted, ...fakeTmux.all().map((invocation) => invocation.subcommand)];
}

function count(...subcommands: string[]): number {
  return asked().filter((subcommand) => subcommands.includes(subcommand)).length;
}

/** What was done to sessions. */
function done(): Observed['done'] {
  return {
    kills: count('kill-session'),
    keys: count('send-keys', 'paste-buffer', 'load-buffer'),
    creates: count('new-session'),
  };
}

/** A claude under the worktree's session name is running and waiting at its prompt. */
function claudeIsRunning(sessionPath: string): void {
  const name = resolveSessionName('claude', WORKTREE_ID);
  fakeTmux.addSession(name, sessionPath);
  fakeTmux.setPane(name, '❯ ');
}

beforeAll(async () => {
  const send = await import('@/app/api/worktrees/[id]/send/route');
  const specialKeys = await import('@/app/api/worktrees/[id]/special-keys/route');
  const killSession = await import('@/app/api/worktrees/[id]/kill-session/route');
  const interrupt = await import('@/app/api/worktrees/[id]/interrupt/route');
  const capture = await import('@/app/api/worktrees/[id]/capture/route');
  const terminal = await import('@/app/api/worktrees/[id]/terminal/route');
  const autoYes = await import('@/app/api/worktrees/[id]/auto-yes/route');
  const timers = await import('@/app/api/worktrees/[id]/timers/route');
  const directInput = await import('@/app/api/worktrees/[id]/direct-input/route');
  const promptResponse = await import('@/app/api/worktrees/[id]/prompt-response/route');
  const strict = await import('@/app/api/worktrees/[id]/prompt-response/strict/route');
  const respond = await import('@/app/api/worktrees/[id]/respond/route');
  const clearComposer = await import('@/app/api/worktrees/[id]/clear-composer/route');

  handlers = {
    send: send.POST as IdHandler,
    'special-keys': specialKeys.POST as IdHandler,
    'kill-session': killSession.POST as IdHandler,
    interrupt: interrupt.POST as IdHandler,
    capture: capture.POST as IdHandler,
    terminal: terminal.POST as IdHandler,
    'auto-yes': autoYes.POST as IdHandler,
    timers: timers.POST as IdHandler,
    'direct-input': directInput.POST as IdHandler,
    'prompt-response': promptResponse.POST as IdHandler,
    'prompt-response/strict': strict.POST as IdHandler,
    respond: respond.POST as IdHandler,
    'clear-composer': clearComposer.POST as IdHandler,
  };
}, LOAD_LIMIT_MS);

beforeEach(() => {
  rig.fault = null;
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

defineTableTest<Observed>({
  name: 'a refusal names another server only when tmux named one (Issue #5027)',
  axes: AXES,
  oracle: expectedFor,
  run: async (row) => {
    const route = row.route as Route;
    const owner = row.owner as Owner;
    // Where tmux does not answer, the session is this server's own.
    claudeIsRunning(owner === 'another server' ? OTHER_SERVER_PATH : WORKTREE_PATH);
    if (owner !== 'another server') rig.fault = owner;

    const response = await call(route);
    const body = (await response.json()) as Record<string, unknown>;
    await settle();
    if (asked().length === 0) throw new Error('前提: tmux was never asked, so the refusal is not about the owner');

    const { error, code, sessionName, sessionPath, unreadable, ...extra } = body;
    return {
      status: response.status,
      code,
      error,
      sessionName,
      sessionPath,
      unreadable: 'unreadable' in body ? unreadable : 'absent',
      extra,
      done: done(),
    };
  },
});
