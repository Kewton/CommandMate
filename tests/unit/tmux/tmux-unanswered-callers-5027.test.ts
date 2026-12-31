/**
 * What the callers do when tmux does not answer (Issue #5027).
 *
 * The routes and the two startup passes are the product, down to `tmux.ts`; the
 * tmux below them is the guards' stand-in, wrapped here so that it can also not
 * answer. "Did not answer" comes in the shapes the process boundary has for it:
 * exit 0 with nothing and `child.killed` set, a rejection by SIGTERM, and a
 * refused connection. A fault that is only ever an exception would pass on a
 * product that never looks at `killed`.
 *
 * `new-session` fails in every test. No request here may create a session, and
 * one that tries must not go on to wait a minute for claude to come up.
 *
 * @vitest-environment node
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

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
    /** How tmux does not answer, or null while it does. */
    fault: null as Fault | null,
    /** The one command the fault is limited to, or null for all of them. */
    only: null as string | null,
    /** Commands answered here, which the stand-in below therefore never saw. */
    intercepted: [] as string[],
    /** What `listSessions` throws, or null to let the product's own run. */
    listFailure: null as Error | null,
  };
});

// A child that fails only ever makes `listSessions` throw its "no answer" error,
// so a failure of another kind has to be put in here. Everything else is real.
vi.mock('@/lib/tmux/tmux', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tmux/tmux')>();
  return {
    ...actual,
    listSessions: async () => {
      if (rig.listFailure !== null) throw rig.listFailure;
      return actual.listSessions();
    },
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
    if (rig.fault !== null && (rig.only === null || rig.only === subcommand)) {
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

import {
  resolveLegacySessionName,
  resolveNamespacedSessionName,
  resolveSessionName,
  setActiveSessionNamespace,
} from '@/lib/cli-tools/session-name';
import { upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { adoptLegacySessions } from '@/lib/session/adopt-legacy-sessions';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { reconcileWorktreeSessions } from '@/lib/session/worktree-session-reconcile';
import {
  clearLegacyAliasesForTests,
  lookupLegacyAlias,
  registerLegacyAlias,
} from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { isTmuxUnansweredError } from '@/lib/tmux/tmux-answer';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';

registerIsolatedAgentHooksDir('tmux-unanswered-callers-5027');

const WORKTREE_ID = 'wt-5027';
const RENAMED_ID = 'wt-5027-renamed';
const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027';
const OTHER_SERVER_PATH = '/nonexistent-5027/other-server/wt-5027';
const NAMESPACE = '0a1b2c3d';
const NEW_NAME = resolveNamespacedSessionName(NAMESPACE, 'claude', WORKTREE_ID);
const LEGACY_NAME = resolveLegacySessionName('claude', WORKTREE_ID);

const LOAD_LIMIT_MS = 180_000;
const TEST_LIMIT_MS = 30_000;

type IdContext = { params: Promise<{ id: string }> };
type IdHandler = (request: NextRequest, context: IdContext) => Promise<Response>;

type Operation = 'send' | 'special-keys' | 'kill-session';
type Reader = 'the list' | 'the detail';

let readers: Record<Reader, () => Promise<Response>>;
let operations: Record<Operation, () => Promise<Response>>;
let db: Database.Database;

function get(path: string): NextRequest {
  return new NextRequest(`http://localhost:3000/api/worktrees${path}`, { method: 'GET' });
}

function post(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost:3000/api/worktrees/${WORKTREE_ID}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const context = (): IdContext => ({ params: Promise.resolve({ id: WORKTREE_ID }) });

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

const NOTHING_DONE = { kills: 0, keys: 0, creates: 0 };

/** The worktree's claude is running and waiting at its prompt. */
function claudeIsRunning(sessionPath: string = WORKTREE_PATH): void {
  const name = resolveSessionName('claude', WORKTREE_ID);
  fakeTmux.addSession(name, sessionPath);
  fakeTmux.setPane(name, '❯ ');
}

beforeAll(async () => {
  const list = await import('@/app/api/worktrees/route');
  const detail = await import('@/app/api/worktrees/[id]/route');
  const send = await import('@/app/api/worktrees/[id]/send/route');
  const specialKeys = await import('@/app/api/worktrees/[id]/special-keys/route');
  const killSession = await import('@/app/api/worktrees/[id]/kill-session/route');

  readers = {
    'the list': () => (list.GET as (request: NextRequest) => Promise<Response>)(get('')),
    'the detail': () => (detail.GET as IdHandler)(get(`/${WORKTREE_ID}`), context()),
  };
  operations = {
    send: () => (send.POST as IdHandler)(post('send', { content: 'hello', cliToolId: 'claude' }), context()),
    'special-keys': () =>
      (specialKeys.POST as IdHandler)(post('special-keys', { cliToolId: 'claude', keys: ['Enter'] }), context()),
    'kill-session': () => (killSession.POST as IdHandler)(post('kill-session?cliTool=claude', {}), context()),
  };
}, LOAD_LIMIT_MS);

beforeEach(() => {
  rig.fault = null;
  rig.only = null;
  rig.intercepted.length = 0;
  rig.listFailure = null;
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

const TIMEOUTS: readonly Fault[] = ['exit 0 and killed', 'SIGTERM'];
const FAULTS: readonly Fault[] = [...TIMEOUTS, 'refused'];

describe('the two GETs answer as they do with no session (Issue #5027)', () => {
  const cases = (['the list', 'the detail'] as const).flatMap((reader) =>
    TIMEOUTS.map((fault) => ({ reader, fault }))
  );

  it.each(cases)(
    '[対照] $reader is 200 with the same body when tmux does not answer ($fault)',
    async ({ reader, fault }) => {
      const none = await readers[reader]();
      const bodyWithNone: unknown = await none.json();
      expect(none.status).toBe(200);

      // A session is running now, so an answer that did reach tmux would differ.
      claudeIsRunning();
      rig.fault = fault;
      const unanswered = await readers[reader]();
      expect({
        status: unanswered.status,
        body: (await unanswered.json()) as unknown,
        askedForTheList: rig.intercepted.includes('list-sessions'),
      }).toStrictEqual({ status: 200, body: bodyWithNone, askedForTheList: true });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] the detail is still 500 when the list fails in any other way',
    async () => {
      const before = await readers['the detail']();
      const failure = new Error('the list broke');
      rig.listFailure = failure;
      const broken = await readers['the detail']();
      expect({
        before: before.status,
        isNoAnswer: isTmuxUnansweredError(failure),
        broken: broken.status,
      }).toStrictEqual({ before: 200, isNoAnswer: false, broken: 500 });
    },
    TEST_LIMIT_MS
  );
});

describe('the startup passes do not read "no answer" as "no sessions" (Issue #5027)', () => {
  const passes = {
    'adopting legacy sessions': () => adoptLegacySessions(db),
    'following a worktree ID move': () => reconcileWorktreeSessions(db, WORKTREE_ID, RENAMED_ID),
  };
  const cases = (['adopting legacy sessions', 'following a worktree ID move'] as const).flatMap((pass) =>
    TIMEOUTS.map((fault) => ({ pass, fault }))
  );

  it.each(cases)(
    '$pass leaves an error and moves nothing ($fault)',
    async ({ pass, fault }) => {
      setActiveSessionNamespace(NAMESPACE);
      registerLegacyAlias(NEW_NAME, LEGACY_NAME);
      claudeIsRunning();
      rig.fault = fault;

      const { errors } = await passes[pass]();

      expect({
        errors: errors.length,
        alias: lookupLegacyAlias(NEW_NAME),
        name: resolveSessionName('claude', WORKTREE_ID),
        renames: count('rename-session'),
      }).toStrictEqual({ errors: 1, alias: LEGACY_NAME, name: LEGACY_NAME, renames: 0 });
    },
    TEST_LIMIT_MS
  );
});

describe('an operation is refused while the owner cannot be asked (Issue #5027)', () => {
  async function expectRefused(operation: Operation, fault: Fault): Promise<void> {
    claudeIsRunning();
    rig.fault = fault;
    const response = await operations[operation]();
    await settle();
    expect({ status: response.status, ...done() }).toStrictEqual({ status: 409, ...NOTHING_DONE });
  }

  const OPERATIONS: readonly Operation[] = ['send', 'special-keys', 'kill-session'];

  it.each(OPERATIONS)(
    '[対照] %s is 409 and does nothing (exit 0 and killed)',
    async (operation) => {
      await expectRefused(operation, 'exit 0 and killed');
    },
    TEST_LIMIT_MS
  );

  const cases = OPERATIONS.flatMap((operation) =>
    FAULTS.filter((fault) => fault !== 'exit 0 and killed').map((fault) => ({ operation, fault }))
  );

  it.each(cases)(
    '$operation is 409 and does nothing ($fault)',
    async ({ operation, fault }) => {
      await expectRefused(operation, fault);
    },
    TEST_LIMIT_MS
  );
});

describe('a send to a claude whose screen cannot be read (Issue #5027)', () => {
  it.each(TIMEOUTS)(
    'is not sent, and leaves the session alone (%s)',
    async (fault) => {
      claudeIsRunning();
      rig.fault = fault;
      rig.only = 'capture-pane';

      const response = await operations.send();
      const body = (await response.json()) as { sendOutcome?: unknown };
      await settle();

      const record = getLastSendAttempt({ worktreeId: WORKTREE_ID, cliToolId: 'claude', instanceId: 'claude' });
      expect({
        status: response.status,
        sendOutcome: body.sendOutcome,
        record: record?.state,
        ...done(),
      }).toStrictEqual({ status: 503, sendOutcome: 'not_sent', record: 'not-sent', ...NOTHING_DONE });
    },
    TEST_LIMIT_MS
  );
});

describe('a session that really is another server\'s is refused as before (Issue #5027)', () => {
  it.each(['send', 'kill-session'] as const)(
    '[対照] %s is 409 and does nothing',
    async (operation) => {
      claudeIsRunning(OTHER_SERVER_PATH);
      const response = await operations[operation]();
      await settle();
      expect({ status: response.status, ...done() }).toStrictEqual({ status: 409, ...NOTHING_DONE });
    },
    TEST_LIMIT_MS
  );
});
