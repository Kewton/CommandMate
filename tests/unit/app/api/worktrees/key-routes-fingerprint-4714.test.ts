/**
 * Issue #4714 項目 1 through the routes (invariant (2)・(3)・(4)): `POST /api/worktrees/:id/send`,
 * `/direct-input`, `/special-keys` and `/interrupt` with one `operationKey` and a body that differs only
 * by a field carrying `1e400` (`JSON.parse` gives Infinity) against `null`. Before the fix the two bodies
 * were one fingerprint (`JSON.stringify(Infinity)` is `"null"`) and the second request was answered with
 * the first one's answer (`replayed: true`), not typed — and not refused. After it: 409
 * `SEND_OPERATION_KEY_CONFLICT`, `sendOutcome: "not_sent"`, nothing typed. The same body twice (both
 * `1e400`) is still the first one's answer again.
 *
 * The routes read the body with `request.json()` and hand it, less `operationKey`, to
 * `routeOperationFingerprint`; an extra field is kept, so the field `note` reaches the fingerprint. The
 * harness (mocks) is `key-routes-operation-key-4684.test.ts`'s: only the typing is faked.
 * `/prompt-response` and `/respond` are `prompt-answer-fingerprint-4714.test.ts`.
 *
 * Red before the fix: the conflict rows (4). Green before the fix: the replay rows (4).
 *
 * @vitest-environment node
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import type { Worktree } from '@/types/models';

const isRunning = vi.fn(async (_worktreeId: string, _instanceId?: string): Promise<boolean> => true);
const interrupt = vi.fn(async (_worktreeId: string, _instanceId?: string): Promise<void> => undefined);

vi.mock('@/lib/cli-tools/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/manager')>();
  const real = actual.CLIToolManager.getInstance();
  return {
    CLIToolManager: {
      getInstance: () => ({
        getTool: (id: string) => ({
          id,
          name: id,
          command: id,
          async isInstalled() { return true; },
          isRunning: (worktreeId: string, instanceId?: string) => isRunning(worktreeId, instanceId),
          interrupt: (worktreeId: string, instanceId?: string) => interrupt(worktreeId, instanceId),
          async startSession() {},
          async sendMessage() {},
          async killSession() {},
          navigationKeys: () => real.getTool(id as Parameters<typeof real.getTool>[0]).navigationKeys(),
          getSessionName(worktreeId: string, instanceId?: string) {
            return `mcbd-${id}-${worktreeId}${instanceId && instanceId !== id ? `-${instanceId}` : ''}`;
          },
        }),
      }),
    },
  };
});
vi.mock('@/lib/cli-tools/base', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/base')>()),
  probeRunningSessionHookUrl: vi.fn(),
}));

const checkSessionOwnership = vi.fn(
  async (_sessionName: string, _path: string): Promise<{ verdict: string; sessionPath?: string | null }> =>
    ({ verdict: 'owned', sessionPath: '/path/to/wt' }),
);
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: (sessionName: string, path: string) => checkSessionOwnership(sessionName, path),
}));

const sendDirectInput = vi.fn(async (..._args: unknown[]): Promise<string> => 'sent');
vi.mock('@/lib/cli-tools/direct-input', () => ({
  sendDirectInput: (...args: unknown[]) => sendDirectInput(...args),
}));
const sendSpecialKeysAndInvalidate = vi.fn(async (..._args: unknown[]): Promise<void> => undefined);
vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  hasSession: vi.fn(async () => true),
  sendSpecialKeysAndInvalidate: (...args: unknown[]) => sendSpecialKeysAndInvalidate(...args),
}));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
  broadcastTerminalSnapshotAfterInteraction: vi.fn(async () => undefined),
}));

vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({ isPaneBackAtShell: vi.fn(async () => false) }));
const sendUserMessage = vi.fn();
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessage(...args),
}));
vi.mock('@/lib/relay/relay-delivery', () => ({ evaluateRelayAfterSend: vi.fn() }));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));

declare module '@/lib/db/db-instance' {
  export function setMockDb(db: Database.Database | null): void;
}
vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database | null) => {
      mockDb = db;
    },
  };
});

import { POST as directInputRoute } from '@/app/api/worktrees/[id]/direct-input/route';
import { POST as specialKeysRoute } from '@/app/api/worktrees/[id]/special-keys/route';
import { POST as interruptRoute } from '@/app/api/worktrees/[id]/interrupt/route';
import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { setMockDb } from '@/lib/db/db-instance';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { clearSendOperationKeys } from '@/lib/session/send-operation-keys';
import { setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';

let db: Database.Database;

const WT = 'wt-4714-keys';

/** A key of the agreed shape (`/^[A-Za-z0-9_-]{16,128}$/`), new for every call. */
const newKey = (): string => `op-${randomUUID().replace(/-/g, '')}`;

type Route = 'send' | 'direct-input' | 'special-keys' | 'interrupt';
type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<unknown>;

interface RouteRow {
  handler: Handler;
  /** The body of one press (no key, no `note`). */
  body: Record<string, unknown>;
  typings: () => number;
  /** The status of a first press that typed. */
  typedStatus: number;
  /** Arrange what the first press needs. */
  arrange?: () => void;
}

const ROUTES: Record<Route, RouteRow> = {
  send: {
    handler: sendRoute as unknown as Handler,
    body: { content: 'hello 4714', cliToolId: 'claude' },
    typings: () => sendUserMessage.mock.calls.length,
    typedStatus: 201,
    arrange: () => { checkSessionOwnership.mockResolvedValueOnce({ verdict: 'absent' }); },
  },
  'direct-input': {
    handler: directInputRoute as unknown as Handler,
    body: { cliToolId: 'claude', events: [{ type: 'key', key: 'Enter' }] },
    typings: () => sendDirectInput.mock.calls.length,
    typedStatus: 200,
  },
  'special-keys': {
    handler: specialKeysRoute as unknown as Handler,
    body: { cliToolId: 'claude', keys: ['Escape'] },
    typings: () => sendSpecialKeysAndInvalidate.mock.calls.length,
    typedStatus: 200,
  },
  interrupt: {
    handler: interruptRoute as unknown as Handler,
    body: { cliToolId: 'claude' },
    typings: () => interrupt.mock.calls.length,
    typedStatus: 200,
  },
};
const ROUTE_NAMES = Object.keys(ROUTES) as Route[];

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/**
 * POST the route's body with `note` written as the raw JSON `note` (`1e400` or `null`):
 * `JSON.stringify` cannot write `1e400`, so the text is put together by hand.
 */
async function post(route: Route, operationKey: string, note: '1e400' | 'null'): Promise<Answer> {
  const text = `${JSON.stringify({ ...ROUTES[route].body, operationKey }).slice(0, -1)},"note":${note}}`;
  const req = new Request(`http://localhost:3000/api/worktrees/${WT}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: text,
  });
  const response = (await ROUTES[route].handler(req as unknown as NextRequest, {
    params: Promise.resolve({ id: WT }),
  })) as Response;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

let seq = 0;
function sendTypes(): void {
  sendUserMessage.mockImplementation(async (_db: unknown, params: {
    worktreeId: string; content: string; cliToolId: string; instanceId?: string;
    onAttempt?: (attempt: { state: string; reason: string }) => void;
  }) => {
    seq += 1;
    params.onAttempt?.({ state: 'sent', reason: 'submitted' });
    return {
      ok: true,
      message: {
        id: `m-4714-${seq}`,
        worktreeId: params.worktreeId,
        role: 'user',
        content: params.content,
        cliToolId: params.cliToolId,
        instanceId: params.instanceId ?? params.cliToolId,
      },
    };
  });
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  setMockDb(db);
  vi.clearAllMocks();
  clearSendAttempts();
  clearSendOperationKeys();
  sendDirectInput.mockImplementation(async () => 'sent');
  sendSpecialKeysAndInvalidate.mockImplementation(async () => undefined);
  interrupt.mockImplementation(async () => undefined);
  isRunning.mockImplementation(async () => true);
  checkSessionOwnership.mockImplementation(async () => ({ verdict: 'owned', sessionPath: '/path/to/wt' }));
  sendTypes();
  upsertWorktree(db, {
    id: WT, name: WT, path: `/path/to/${WT}`, repositoryPath: '/path/to/repo', repositoryName: 'repo', cliToolId: 'claude',
  } as Worktree);
});

afterEach(() => {
  vi.unstubAllEnvs();
  setAskVersionProbeForTest(null);
  setMockDb(null);
  db.close();
  clearSendAttempts();
  clearSendOperationKeys();
});

describe('[#4714 項目 1] the key routes: a body with 1e400 is not the body with null', () => {
  it.each(ROUTE_NAMES)('S10: /%s — the same key, note 1e400 then note null: 409 KEY_CONFLICT not_sent, the second not typed', async (route) => {
    const key = newKey();
    ROUTES[route].arrange?.();
    const first = await post(route, key, '1e400');
    expect(first.status).toBe(ROUTES[route].typedStatus);
    expect(ROUTES[route].typings()).toBe(1);

    const second = await post(route, key, 'null');

    expect(second).toEqual({
      status: 409,
      body: { error: expect.any(String), code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' },
    });
    expect(ROUTES[route].typings()).toBe(1);
  });

  it.each(ROUTE_NAMES)('S9: /%s — the same key, note 1e400 twice: the first one\'s answer again (replayed), typed once', async (route) => {
    const key = newKey();
    ROUTES[route].arrange?.();
    const first = await post(route, key, '1e400');
    expect(first.status).toBe(ROUTES[route].typedStatus);

    const second = await post(route, key, '1e400');

    expect(second).toEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect(ROUTES[route].typings()).toBe(1);
  });
});
