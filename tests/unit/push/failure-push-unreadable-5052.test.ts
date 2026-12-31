/**
 * A session whose screen could not be read must not ring as a failed start
 * (Issue #5052).
 *
 * `startClaudeSession()` throws `SessionStateUnreadableError` when tmux cannot
 * answer `capture-pane`, leaving the running session alone. The notifier's
 * classification used to have no branch for it and fell through to
 * `session-start-failed`, so a live claude produced "Could not start the
 * session" on the phone.
 *
 * Driven against a real in-memory database with only `web-push` stubbed, like
 * the #2000 suite: the property is whether a notification leaves the process,
 * plus the `failure-push-suppressed` reason the log has to carry.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';

let db: Database.Database;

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

vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));

import { upsertPushSubscription } from '@/lib/db';
import { resetNotificationDedup } from '@/lib/push/notification-dedup';
import { notifySessionStartFailurePush } from '@/lib/push/failure-push-notifier';
import {
  SessionStartFailedError,
  SessionStartTimeoutError,
  SessionStartUnavailableError,
} from '@/lib/session/session-start-error';
import { SessionStateUnreadableError } from '@/lib/session/session-state-unreadable';

const WT = 'wt-5052';
const ENDPOINT = 'https://push.example/5052';
const VAPID_ENV = ['CM_VAPID_PUBLIC_KEY', 'CM_VAPID_PRIVATE_KEY', 'CM_VAPID_SUBJECT'] as const;
const T0 = 1_800_000_000_000;

let savedEnv: Record<string, string | undefined>;

function payloads(): Array<{ kind: string; body: string; title: string }> {
  return sendNotification.mock.calls.map(
    ([, payload]) => JSON.parse(payload as string) as { kind: string; body: string; title: string }
  );
}

function loggedReasons(action: string): string[] {
  return [mockLogger.debug, mockLogger.info, mockLogger.warn]
    .flatMap((fn) => fn.mock.calls as Array<[string, Record<string, unknown>?]>)
    .filter(([name]) => name === action)
    .map(([, ctx]) => String(ctx?.reason ?? ''));
}

function startFailure(error: unknown, cliToolId: 'claude' | 'codex' = 'claude') {
  return notifySessionStartFailurePush({
    worktreeId: WT,
    cliToolId,
    toolName: cliToolId === 'claude' ? 'Claude Code' : 'Codex CLI',
    error,
  });
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(WT, 'feature-x', '/tmp/wt-5052', '/tmp/repo', 'repo', T0);
  upsertPushSubscription(db, { endpoint: ENDPOINT, p256dh: 'p', auth: 'a', locale: 'en' });

  savedEnv = {};
  for (const key of VAPID_ENV) savedEnv[key] = process.env[key];
  process.env.CM_VAPID_PUBLIC_KEY = 'test-public-key';
  process.env.CM_VAPID_PRIVATE_KEY = 'test-private-key';

  sendNotification.mockReset();
  sendNotification.mockResolvedValue({ statusCode: 201 });
  mockLogger.debug.mockReset();
  mockLogger.info.mockReset();
  mockLogger.warn.mockReset();
  mockLogger.error.mockReset();

  resetNotificationDedup();
});

afterEach(() => {
  resetNotificationDedup();
  db.close();
  for (const key of VAPID_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('Issue #5052: an unreadable screen is not a failed start', () => {
  it('stays quiet and records session-state-unreadable when the screen cannot be read', async () => {
    await startFailure(new SessionStateUnreadableError());

    expect(payloads()).toHaveLength(0);
    expect(loggedReasons('failure-push-suppressed')).toEqual(['session-state-unreadable']);
  });

  it('does not quote the unreadable error or count it as a failure', async () => {
    await startFailure(new SessionStateUnreadableError("The screen of session 'mcbd-claude-wt-5052' could not be read"));

    expect(sendNotification).not.toHaveBeenCalled();
    expect(loggedReasons('failure-push-raised')).toEqual([]);
  });
});

describe('Issue #5052: the existing verdicts are unchanged', () => {
  it('still notifies once for a terminal start failure', async () => {
    await startFailure(
      new SessionStartFailedError(
        'Claude Code',
        'mcbd-claude-wt-5052',
        'cannot be launched inside another Claude Code session'
      )
    );

    expect(payloads()).toHaveLength(1);
    expect(payloads()[0]).toMatchObject({
      kind: 'failure',
      title: 'feature-x (claude)',
      body:
        'Could not start the session: Claude Code: cannot be launched inside another Claude Code session',
    });
    expect(loggedReasons('failure-push-suppressed')).toEqual([]);
  });

  it('still notifies once when the CLI is not installed', async () => {
    await startFailure(new SessionStartUnavailableError('Claude Code'));

    expect(payloads()).toHaveLength(1);
    expect(payloads()[0]).toMatchObject({
      kind: 'failure',
      title: 'feature-x (claude)',
      body: 'Could not start the session: Claude Code is not installed',
    });
    expect(loggedReasons('failure-push-suppressed')).toEqual([]);
  });

  it('still notifies once for an unclassifiable error', async () => {
    await startFailure(new Error('Failed to start Claude session: /Users/secret/path exploded'));

    expect(payloads()).toHaveLength(1);
    expect(payloads()[0]).toMatchObject({
      kind: 'failure',
      title: 'feature-x (claude)',
      body: 'Could not start the session: Claude Code',
    });
    expect(payloads()[0].body).not.toContain('/Users/secret/path');
  });

  it('stays quiet for a start that is merely slow', async () => {
    await startFailure(new SessionStartTimeoutError('Claude Code', 'mcbd-claude-wt-5052', 60000));

    expect(sendNotification).not.toHaveBeenCalled();
    expect(loggedReasons('failure-push-suppressed')).toEqual(['session-still-starting']);
  });
});
