/**
 * A send through the HTTP route must not ring the phone when the session is
 * merely unreadable (Issue #5052).
 *
 * Same stand-in as `tmux-unanswered-callers-5027.test.ts`: the product down to
 * `tmux.ts`, with the tmux below it wrapped so it can also fail to answer.
 * `new-session` fails in every test so no request here may create a session.
 *
 * Three states are driven from the send route:
 *   - only `capture-pane` does not answer, to a running claude: the screen is
 *     unreadable, the start throws `SessionStateUnreadableError`, and before
 *     the fix the notifier counted it as a failed start (one payload).
 *   - no tmux command answers, to claude and codex: no notification either way.
 *   - no session, and its creation fails: one notification, the control for the zeros above.
 *
 * @vitest-environment node
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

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
        return failed(1, null, false, 'error connecting to /tmp/nonexistent-5052/default (Permission denied)');
    }
  }

  return {
    subcommandOf,
    failed,
    unanswered,
    fault: null as Fault | null,
    only: null as string | null,
    intercepted: [] as string[],
  };
});

const sendNotification = vi.fn();
vi.mock('web-push', () => ({
  default: {
    sendNotification: (...args: unknown[]) => sendNotification(...args),
    setVapidDetails: vi.fn(),
  },
}));

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withContext: vi.fn(),
  },
}));
mockLogger.withContext.mockReturnValue(mockLogger);
vi.mock('@/lib/logger', () => ({
  createLogger: () => mockLogger,
  generateRequestId: () => 'test-request-id',
}));

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  type Starter = ((...args: unknown[]) => unknown) &
    Record<symbol, (...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>;
  const baseExecFile = base.execFile as Starter;
  const baseExec = base.exec as Starter;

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

import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { upsertPushSubscription, upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAllAutoYesStates, stopAllAutoYesPolling } from '@/lib/polling/auto-yes-manager';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { resetNotificationDedup } from '@/lib/push/notification-dedup';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';
// Load the notifier so the fire-and-forget import in start-availability is a
// cache hit and the bounded flush below is not a race with module loading.
import '@/lib/push/failure-push-notifier';

registerIsolatedAgentHooksDir('send-unreadable-push-5052');

const WORKTREE_ID = 'wt-5052';
const LOAD_LIMIT_MS = 180_000;
const TEST_LIMIT_MS = 30_000;

type IdContext = { params: Promise<{ id: string }> };
type IdHandler = (request: NextRequest, context: IdContext) => Promise<Response>;

let worktreePath: string;
let db: Database.Database;
let send: (cliToolId: 'claude' | 'codex') => Promise<Response>;

const context = (): IdContext => ({ params: Promise.resolve({ id: WORKTREE_ID }) });

function post(cliToolId: 'claude' | 'codex'): NextRequest {
  return new NextRequest(`http://localhost:3000/api/worktrees/${WORKTREE_ID}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'hello', cliToolId }),
  });
}

/** Let the fire-and-forget notification finish before counting payloads. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function failurePayloads(): Array<{ kind: string; body: string; title: string }> {
  return sendNotification.mock.calls
    .map(([, payload]) => JSON.parse(payload as string) as { kind: string; body: string; title: string })
    .filter((p) => p.kind === 'failure');
}

function pushDecisions(): string[] {
  return [mockLogger.debug, mockLogger.info, mockLogger.warn]
    .flatMap((fn) => fn.mock.calls as Array<[string, Record<string, unknown>?]>)
    .filter(([name]) => name === 'failure-push-suppressed' || name === 'failure-push-raised')
    .map(([name, ctx]) =>
      `${name}:${String((name === 'failure-push-raised' ? ctx?.failureReason : ctx?.reason) ?? '')}`
    );
}

/** The session exists and (for claude) shows a prompt. */
function sessionIsRunning(cliToolId: 'claude' | 'codex'): void {
  const name = resolveSessionName(cliToolId, WORKTREE_ID);
  fakeTmux.addSession(name, worktreePath);
  if (cliToolId === 'claude') fakeTmux.setPane(name, '❯ ');
}

beforeAll(async () => {
  const route = await import('@/app/api/worktrees/[id]/send/route');
  send = (cliToolId) => (route.POST as IdHandler)(post(cliToolId), context());
}, LOAD_LIMIT_MS);

beforeEach(() => {
  rig.fault = null;
  rig.only = null;
  rig.intercepted.length = 0;
  fakeTmux.reset();
  vi.stubEnv('CLAUDE_PATH', '');
  vi.stubEnv('CM_VAPID_PUBLIC_KEY', 'test-public-key');
  vi.stubEnv('CM_VAPID_PRIVATE_KEY', 'test-private-key');
  clearCachedClaudePath();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  resetForeignSessionWarningsForTesting();
  clearSendAttempts();
  resetSessionLaunchFlightsForTest();
  resetFenceForTests();
  resetNotificationDedup();
  sendNotification.mockReset();
  sendNotification.mockResolvedValue({ statusCode: 201 });
  mockLogger.debug.mockReset();
  mockLogger.info.mockReset();
  mockLogger.warn.mockReset();
  mockLogger.error.mockReset();

  worktreePath = mkdtempSync(join(tmpdir(), 'cm-5052-wt-'));
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setMockDb(db);
  upsertWorktree(db, {
    id: WORKTREE_ID,
    name: 'develop',
    path: worktreePath,
    repositoryPath: join(tmpdir(), 'cm-5052-repo'),
    repositoryName: 'cm-5052-repo',
    cliToolId: 'claude',
  });
  upsertPushSubscription(db, {
    endpoint: 'https://push.example/5052',
    p256dh: 'p',
    auth: 'a',
    locale: 'en',
  });
});

afterEach(async () => {
  await flush();
  stopAllAutoYesPolling();
  clearAllAutoYesStates();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  clearCachedClaudePath();
  closeDbInstance();
  db.close();
  rmSync(worktreePath, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const TIMEOUTS: readonly Fault[] = ['exit 0 and killed', 'SIGTERM'];
const FAULTS: readonly Fault[] = [...TIMEOUTS, 'refused'];

describe('Issue #5052: a send to a claude whose screen cannot be read', () => {
  it.each(TIMEOUTS)(
    'answers 503 and rings nothing (%s)',
    async (fault) => {
      sessionIsRunning('claude');
      rig.fault = fault;
      rig.only = 'capture-pane';

      const response = await send('claude');
      await vi.waitFor(() => expect(pushDecisions()).toHaveLength(1), { timeout: 10_000 });
      await flush();

      expect({ status: response.status, notifications: failurePayloads().length, decisions: pushDecisions() })
        .toStrictEqual({ status: 503, notifications: 0, decisions: ['failure-push-suppressed:session-state-unreadable'] });
    },
    TEST_LIMIT_MS
  );
});

describe('Issue #5052: a start that really failed', () => {
  it('[対照] rings once through the same route', async () => {
    const response = await send('claude'); // no session, and new-session fails
    await vi.waitFor(() => expect(failurePayloads()).toHaveLength(1), { timeout: 10_000 });
    await flush();
    expect({ status: response.status, notifications: failurePayloads().length, created: rig.intercepted.includes('new-session') })
      .toStrictEqual({ status: 500, notifications: 1, created: true });
  }, TEST_LIMIT_MS);
});

describe('Issue #5052: a send while tmux answers nothing', () => {
  const cases = FAULTS.flatMap((fault) =>
    (['claude', 'codex'] as const).map((cliToolId) => ({ cliToolId, fault }))
  );

  it.each(cases)(
    '[対照] $cliToolId rings nothing ($fault)',
    async ({ cliToolId, fault }) => {
      sessionIsRunning(cliToolId);
      rig.fault = fault;

      const response = await send(cliToolId);
      await flush();

      expect({
        status: response.status,
        notifications: failurePayloads().length,
      }).toStrictEqual({ status: 409, notifications: 0 });
    },
    TEST_LIMIT_MS
  );
});
