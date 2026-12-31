/**
 * The refusals a single request to a single seat does not reach, when tmux did
 * not say whose session it is (Issue #5027): the send service's own check, the
 * startup path's error, and a stop of several seats at once.
 *
 * The routes and the service are the product, down to `tmux.ts`; the tmux below
 * them is the guards' stand-in, wrapped here so that it can also not answer —
 * for one session, or from the second time it is asked who owns one. "Did not
 * answer" comes in two shapes: exit 0 with nothing and `child.killed` set, and a
 * rejection by SIGTERM.
 *
 * `new-session` fails in every test: no request here may create a session.
 *
 * @vitest-environment node
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import { NextRequest } from 'next/server';
import ts from 'typescript';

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

  /** The session `-t` names, without the exact-match decoration (`=name:`). */
  function sessionOf(argv: string[]): string {
    const flag = argv.indexOf('-t');
    const target = flag === -1 ? '' : (argv[flag + 1] ?? '');
    return target.replace(/^=/, '').split(':')[0];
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
    sessionOf,
    failed,
    unanswered,
    /** Sessions no command about which is answered, and how. */
    silentSessions: new Map<string, Fault>(),
    /** What becomes of the owner from the second time it is asked, or null for no change. */
    ownerLater: null as Fault | 'another server' | null,
    /** How often the owner was asked. */
    ownerReads: 0,
    /** Commands answered here, which the stand-in below therefore never saw. */
    intercepted: [] as string[],
    otherServerPath: '/nonexistent-5027/other-server/wt-5027',
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  const { fakeChildProcess, fakeTmux: server } = await import('@tests/unit/guards/fake-tmux-child-process');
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
    const session = rig.sessionOf(argv);
    const silent = rig.silentSessions.get(session);
    if (silent !== undefined) {
      rig.intercepted.push(subcommand);
      return rig.unanswered(silent);
    }
    if (subcommand === 'display-message' && argv.some((arg) => arg.includes('#{session_path}'))) {
      rig.ownerReads += 1;
      if (rig.ownerReads >= 2 && rig.ownerLater !== null) {
        if (rig.ownerLater === 'another server') {
          server.addSession(session, rig.otherServerPath);
          return null;
        }
        rig.intercepted.push(subcommand);
        return rig.unanswered(rig.ownerLater);
      }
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

import { setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { upsertWorktree } from '@/lib/db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { sendUserMessage } from '@/lib/session/send-user-message';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { assertSessionNotForeign, resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { walkTree } from '@tests/helpers/tolerant-walk';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';

registerIsolatedAgentHooksDir('owner-unread-callers-5027');

const LOAD_LIMIT_MS = 180_000;
const TEST_LIMIT_MS = 30_000;

const WORKTREE_ID = 'wt-5027';
const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027';
const OTHER_SERVER_PATH = '/nonexistent-5027/other-server/wt-5027';

/** The session names, as an operator reads them in the answers. */
const SESSION = 'mcbd-claude-wt-5027';
const SECOND_SEAT = 'mcbd-claude-wt-5027-2';
const THIRD_SEAT = 'mcbd-claude-wt-5027-3';

const CODE = 'session_owned_by_other_server';

const FAULTS: readonly Fault[] = ['exit 0 and killed', 'SIGTERM'];

type Operation = 'send' | 'interrupt' | 'kill-session';
type IdHandler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;

let handlers: Record<Operation, IdHandler>;
let db: Database.Database;

function call(operation: Operation, body: Record<string, unknown>): Promise<Response> {
  const request = new NextRequest(`http://localhost:3000/api/worktrees/${WORKTREE_ID}/${operation}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return handlers[operation](request, { params: Promise.resolve({ id: WORKTREE_ID }) });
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

const NOTHING_DONE = { kills: 0, keys: 0, creates: 0 };

/** A claude is running under `session` and waiting at its prompt. */
function claudeIsRunning(session: string, sessionPath: string = WORKTREE_PATH): void {
  fakeTmux.addSession(session, sessionPath);
  fakeTmux.setPane(session, '❯ ');
}

beforeAll(async () => {
  const send = await import('@/app/api/worktrees/[id]/send/route');
  const interrupt = await import('@/app/api/worktrees/[id]/interrupt/route');
  const killSession = await import('@/app/api/worktrees/[id]/kill-session/route');
  handlers = {
    send: send.POST as IdHandler,
    interrupt: interrupt.POST as IdHandler,
    'kill-session': killSession.POST as IdHandler,
  };
}, LOAD_LIMIT_MS);

beforeEach(() => {
  rig.silentSessions.clear();
  rig.ownerLater = null;
  rig.ownerReads = 0;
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

describe("a send refused by the service's own check of the owner (Issue #5027)", () => {
  /** The route's check is answered; what the service then finds is `later`. */
  async function sendWhileTheOwnerTurns(later: Fault | 'another server'): Promise<unknown> {
    claudeIsRunning(SESSION);
    rig.ownerLater = later;
    const response = await call('send', { content: 'hello', cliToolId: 'claude' });
    const body = (await response.json()) as unknown;
    await settle();
    // The route asks whether claude is running only after its own check passed.
    if (count('has-session') === 0) throw new Error("前提: the route's own check did not pass");
    if (rig.ownerReads < 2) throw new Error('前提: the service never asked for the owner');
    return { status: response.status, body, done: done() };
  }

  it.each(FAULTS)(
    '[先に赤] says that the owner could not be confirmed, and that nothing was sent (%s)',
    async (fault) => {
      expect(await sendWhileTheOwnerTurns(fault)).toStrictEqual({
        status: 409,
        body: {
          error:
            'Could not confirm which CommandMate server session "mcbd-claude-wt-5027" belongs to (no answer from tmux)',
          code: CODE,
          unreadable: true,
          sendOutcome: 'not_sent',
        },
        done: NOTHING_DONE,
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] still names the other server when the session became one of its own',
    async () => {
      expect(await sendWhileTheOwnerTurns('another server')).toStrictEqual({
        status: 409,
        body: {
          error: 'tmux session "mcbd-claude-wt-5027" belongs to another CommandMate server',
          code: CODE,
          sendOutcome: 'not_sent',
        },
        done: NOTHING_DONE,
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] says what it said before when the worktree has no row to vouch for the session',
    async () => {
      const result = await sendUserMessage(db, {
        worktreeId: 'wt-5027-gone',
        content: 'hello',
        cliToolId: 'claude',
      });
      expect({ result, done: done() }).toStrictEqual({
        result: {
          ok: false,
          stage: 'foreign_session',
          error:
            'Worktree \'wt-5027-gone\' not found; cannot confirm tmux session "mcbd-claude-wt-5027-gone" is this server\'s',
        },
        done: NOTHING_DONE,
      });
    },
    TEST_LIMIT_MS
  );
});

describe('the error the startup path throws (Issue #5027)', () => {
  async function thrown(): Promise<{ message: string; code: unknown }> {
    try {
      await assertSessionNotForeign(SESSION, WORKTREE_PATH);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { message: error.message, code: 'code' in error ? error.code : undefined };
    }
    throw new Error('前提: the session was not refused');
  }

  it.each(FAULTS)(
    '[先に赤] says that the owner could not be confirmed, under the same code (%s)',
    async (fault) => {
      claudeIsRunning(SESSION);
      rig.silentSessions.set(SESSION, fault);
      expect(await thrown()).toStrictEqual({
        message:
          'Could not confirm which CommandMate server session "mcbd-claude-wt-5027" belongs to (no answer from tmux)',
        code: CODE,
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] still names the other server, and both directories, when tmux named it',
    async () => {
      claudeIsRunning(SESSION, OTHER_SERVER_PATH);
      expect(await thrown()).toStrictEqual({
        message:
          'tmux session "mcbd-claude-wt-5027" belongs to another server ' +
          '(session_path=/nonexistent-5027/other-server/wt-5027, worktree=/nonexistent-5027/this-server/wt-5027)',
        code: CODE,
      });
    },
    TEST_LIMIT_MS
  );
});

describe('a stop that names no seat, with two seats besides the primary (Issue #5027)', () => {
  beforeEach(() => {
    // Both routes take the primaries first (none is running) and then the roster in this order.
    setAgentInstances(db, WORKTREE_ID, [
      { id: 'claude-2', cliTool: 'claude', alias: 'second', order: 0 },
      { id: 'claude-3', cliTool: 'claude', alias: 'third', order: 1 },
    ]);
  });

  async function stop(operation: 'interrupt' | 'kill-session'): Promise<unknown> {
    const response = await call(operation, {});
    const body = (await response.json()) as unknown;
    await settle();
    if (rig.intercepted.length === 0) throw new Error('前提: the seat that is not answered for was never asked about');
    return { status: response.status, body };
  }

  const OPERATIONS = ['interrupt', 'kill-session'] as const;

  it.each(OPERATIONS)(
    '[先に赤] %s says the owner is not confirmed when that is so of the first seat it skipped',
    async (operation) => {
      claudeIsRunning(SECOND_SEAT);
      rig.silentSessions.set(SECOND_SEAT, 'SIGTERM');
      claudeIsRunning(THIRD_SEAT, OTHER_SERVER_PATH);

      const answer = await stop(operation);

      expect({ answer, done: done() }).toStrictEqual({
        answer: {
          status: 409,
          body: {
            error:
              'Could not confirm which CommandMate server session "mcbd-claude-wt-5027-2" belongs to ' +
              '(no answer from tmux)',
            code: CODE,
            sessionName: SECOND_SEAT,
            sessionPath: null,
            unreadable: true,
            skippedForeignSessions: [SECOND_SEAT, THIRD_SEAT],
          },
        },
        done: NOTHING_DONE,
      });
    },
    TEST_LIMIT_MS
  );

  it.each(OPERATIONS)(
    "[対照] %s still names the other server when the first seat it skipped is that server's",
    async (operation) => {
      claudeIsRunning(SECOND_SEAT, OTHER_SERVER_PATH);
      claudeIsRunning(THIRD_SEAT);
      rig.silentSessions.set(THIRD_SEAT, 'SIGTERM');

      const answer = await stop(operation);

      expect({ answer, done: done() }).toStrictEqual({
        answer: {
          status: 409,
          body: {
            error: 'tmux session "mcbd-claude-wt-5027-2" belongs to another CommandMate server',
            code: CODE,
            sessionName: SECOND_SEAT,
            sessionPath: OTHER_SERVER_PATH,
            skippedForeignSessions: [SECOND_SEAT, THIRD_SEAT],
          },
        },
        done: NOTHING_DONE,
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] kill-session is still 200 when it stopped one seat and could not ask about the other',
    async () => {
      claudeIsRunning(SECOND_SEAT);
      claudeIsRunning(THIRD_SEAT);
      rig.silentSessions.set(THIRD_SEAT, 'SIGTERM');

      const answer = await stop('kill-session');

      expect({ answer, kills: count('kill-session') }).toStrictEqual({
        answer: {
          status: 200,
          body: {
            success: true,
            message: 'All sessions killed successfully: mcbd-claude-wt-5027-2',
            killedSessions: [SECOND_SEAT],
            skippedForeignSessions: [THIRD_SEAT],
            cliTool: null,
            instance: null,
          },
        },
        kills: 1,
      });
    },
    TEST_LIMIT_MS
  );
});

describe('the routes that build the refusal (Issue #5027)', () => {
  const APP_DIR = join(__dirname, '../../../src/app');

  /**
   * Calls that need not pass the mark. `current-output` answers a 503 of its own
   * before it gets there whenever the owner could not be asked, so its 409 is
   * only ever about another server's session.
   */
  const EXEMPT: readonly string[] = ['api/worktrees/[id]/current-output/route.ts'];

  /** Every call of `foreignSessionErrorBody` in `source`: whether its third argument is the mark. */
  function callsIn(file: string, source: string): boolean[] {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const found: boolean[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'foreignSessionErrorBody'
      ) {
        const mark = node.arguments[2];
        found.push(mark !== undefined && /unreadable/i.test(mark.getText(tree)));
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    return found;
  }

  it(
    '[先に赤] all pass on whether the owner could be asked, but for the one that answered earlier',
    () => {
      let calls = 0;
      const withoutMark: string[] = [];
      walkTree(APP_DIR, (full, name, stat) => {
        if (!stat.isFile() || !name.endsWith('.ts')) return;
        const source = readFileSync(full, 'utf-8');
        if (!source.includes('foreignSessionErrorBody')) return;
        const file = relative(APP_DIR, full).split(sep).join('/');
        for (const marked of callsIn(file, source)) {
          calls += 1;
          if (!marked && !EXEMPT.includes(file)) withoutMark.push(file);
        }
      });
      expect({ calls, withoutMark }).toStrictEqual({ calls: 14, withoutMark: [] });
    },
    TEST_LIMIT_MS
  );
});
