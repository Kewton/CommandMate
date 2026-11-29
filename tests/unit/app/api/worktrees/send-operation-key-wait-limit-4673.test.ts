/**
 * Issue #4673 T-R5c (design v2 §2-4 E1): the in-flight wait's limit comes from one place, the
 * server's `getSendTimeoutMs()` — the screen's own send deadline. With that function answering a
 * value no other module writes (12 345 ms), a second request of the same key is still waiting
 * 1 ms before it and is 409 `SEND_OPERATION_IN_PROGRESS` (unknown) 1 ms after it. A limit written as
 * a literal (25 000, 95 000) or computed elsewhere misses both points.
 *
 * Through the route (reinstruct t1b: the new module's API is not fixed by the tests).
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

const LIMIT_MS = 12_345;
vi.mock('@/config/api-timeout-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/api-timeout-config')>()),
  getSendTimeoutMs: () => 12_345,
}));

vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: (id: string) => ({
        id,
        name: id,
        command: id,
        isInstalled: async () => true,
        isRunning: async () => true,
        startSession: async () => {},
        sendMessage: async () => {},
        killSession: async () => {},
        getSessionName: (worktreeId: string) => `mcbd-${id}-${worktreeId}`,
      }),
    }),
  },
}));
vi.mock('@/lib/cli-tools/base', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/base')>()),
  probeRunningSessionHookUrl: vi.fn(),
}));
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: vi.fn(async () => ({ verdict: 'absent' })),
}));
vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({ isPaneBackAtShell: vi.fn(async () => false) }));
const sendUserMessage = vi.fn();
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessage(...args),
}));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
}));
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

import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { getSendTimeoutMs } from '@/config/api-timeout-config';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';

const WT = 'wt-4673-limit';
let db: Database.Database;

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function post(body: Record<string, unknown>): Promise<Answer> {
  const request = new Request(`http://localhost:3000/api/worktrees/${WT}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const response = (await sendRoute(request as unknown as NextRequest, { params: Promise.resolve({ id: WT }) })) as unknown as Response;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);
  vi.clearAllMocks();
  clearSendAttempts();
  upsertWorktree(db, {
    id: WT, name: WT, path: `/path/to/${WT}`, repositoryPath: '/path/to/repo', repositoryName: 'repo', cliToolId: 'claude',
  } as Worktree);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(null);
  db.close();
  clearSendAttempts();
});

describe('[#4673 T-R5c] the in-flight wait ends at getSendTimeoutMs()', () => {
  it('the stub is what the route reads (setup check)', () => {
    expect(getSendTimeoutMs()).toBe(LIMIT_MS);
  });

  it('still waiting 1 ms before getSendTimeoutMs(), 409 SEND_OPERATION_IN_PROGRESS 1 ms after it; typed once', async () => {
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    sendUserMessage.mockImplementation(async (_db: unknown, params: { worktreeId: string; content: string }) => {
      enter();
      await gate;
      return { ok: true, message: { id: 'm-limit', worktreeId: params.worktreeId, role: 'user', content: params.content } };
    });
    const key = `op-${randomUUID().replace(/-/g, '')}`;
    const body = { content: 'limit', cliToolId: 'claude', operationKey: key };

    const first = post(body);
    await advance(0);
    await entered;
    let secondDone = false;
    const second = post(body).finally(() => { secondDone = true; });

    await advance(LIMIT_MS - 1);
    expect(secondDone).toBe(false);
    await advance(2);
    expect(secondDone).toBe(true);
    const answer = await second;
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    open();
    await advance(0);
    expect((await first).status).toBe(201);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});
