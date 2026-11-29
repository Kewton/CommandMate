/**
 * Issue #4673 T-S2 (design v2 §2-2・§2-2 上限, I5): the keys the server keeps do not grow without
 * bound — 1000 in all; past it the oldest settled one goes first, an in-flight one is never pushed
 * out, and when every kept key is in flight a new key goes on as a request with no key (the send
 * is never stopped by the memory).
 *
 * Through the route (reinstruct t1b: the new module's API is not fixed by the tests). The memory
 * is the process's, so each case only relies on the keys it made itself.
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
import { clearSendAttempts } from '@/lib/session/send-attempt-state';

const WT = 'wt-4673-memory';
/** Design §7-2 Q5 (PM 11-29): 1000 keys in all. */
const CAPACITY = 1000;
let db: Database.Database;
let seq = 0;

const newKey = (): string => `op-${randomUUID().replace(/-/g, '')}`;

interface Params { worktreeId: string; content: string }

function typed(params: Params) {
  seq += 1;
  return { ok: true, message: { id: `m-mem-${seq}`, worktreeId: params.worktreeId, role: 'user', content: params.content } };
}

async function post(content: string, operationKey: string): Promise<number> {
  const request = new Request(`http://localhost:3000/api/worktrees/${WT}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, cliToolId: 'claude', operationKey }),
  });
  const response = (await sendRoute(request as unknown as NextRequest, { params: Promise.resolve({ id: WT }) })) as unknown as Response;
  await response.json();
  return response.status;
}

const typings = (content: string): number =>
  sendUserMessage.mock.calls.filter((call) => (call[1] as Params).content === content).length;

/** Sends that wait in the service until `releaseAll`; `entered` counts the ones that got there. */
function holdEverySend() {
  const releases: Array<() => void> = [];
  let entered = 0;
  sendUserMessage.mockImplementation(async (_db: unknown, params: Params) => {
    entered += 1;
    await new Promise<void>((resolve) => releases.push(resolve));
    return typed(params);
  });
  return {
    entered: () => entered,
    releaseAll: () => { for (const release of releases.splice(0)) release(); },
  };
}

const ticks = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);
  vi.clearAllMocks();
  clearSendAttempts();
  sendUserMessage.mockImplementation(async (_db: unknown, params: Params) => typed(params));
  upsertWorktree(db, {
    id: WT, name: WT, path: `/path/to/${WT}`, repositoryPath: '/path/to/repo', repositoryName: 'repo', cliToolId: 'claude',
  } as Worktree);
});

afterEach(async () => {
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(null);
  db.close();
  clearSendAttempts();
});

describe('[#4673 T-S2] the kept keys are bounded', () => {
  it(`the ${CAPACITY + 1}th settled key pushes out the oldest settled one only`, async () => {
    const keys = Array.from({ length: CAPACITY + 1 }, () => newKey());
    for (const [i, key] of keys.entries()) expect(await post(`mem-${i}`, key)).toBe(201);
    expect(sendUserMessage).toHaveBeenCalledTimes(CAPACITY + 1);

    // The second oldest is still kept (asked first: asking the oldest again adds a key).
    expect(await post('mem-1', keys[1])).toBe(200);
    expect(typings('mem-1')).toBe(1);
    // The newest is kept.
    expect(await post(`mem-${CAPACITY}`, keys[CAPACITY])).toBe(200);
    expect(typings(`mem-${CAPACITY}`)).toBe(1);
    // The oldest is gone: typed again.
    expect(await post('mem-0', keys[0])).toBe(201);
    expect(typings('mem-0')).toBe(2);
  }, 120_000);

  it(`an in-flight key is never pushed out by ${CAPACITY} settled ones`, async () => {
    let releaseInFlight!: () => void;
    const inFlight = newKey();
    sendUserMessage.mockImplementationOnce(async (_db: unknown, params: Params) => {
      await new Promise<void>((resolve) => { releaseInFlight = resolve; });
      return typed(params);
    });
    const first = post('kept-in-flight', inFlight);
    await ticks();
    for (let i = 0; i < CAPACITY; i += 1) expect(await post(`fill-${i}`, newKey())).toBe(201);

    // The same key again still waits for the first (not typed): it was not pushed out.
    let againDone = false;
    const again = post('kept-in-flight', inFlight).finally(() => { againDone = true; });
    await ticks();
    expect(againDone).toBe(false);
    expect(typings('kept-in-flight')).toBe(1);

    releaseInFlight();
    expect(await first).toBe(201);
    expect(await again).toBe(200);
    expect(typings('kept-in-flight')).toBe(1);
  }, 120_000);

  it(`with ${CAPACITY} keys in flight a new key goes on as a keyless request (sent, and not kept)`, async () => {
    const held = holdEverySend();
    const pending = Array.from({ length: CAPACITY }, (_, i) => post(`busy-${i}`, newKey()));
    for (let i = 0; i < 50 && held.entered() < CAPACITY; i += 1) await ticks();
    expect(held.entered()).toBe(CAPACITY);
    sendUserMessage.mockImplementation(async (_db: unknown, params: Params) => typed(params));

    const overflow = newKey();
    expect(await post('overflow', overflow)).toBe(201);
    // Not kept: the same key again is typed again, as a request with no key would be.
    expect(await post('overflow', overflow)).toBe(201);
    expect(typings('overflow')).toBe(2);

    held.releaseAll();
    expect((await Promise.all(pending)).every((status) => status === 201)).toBe(true);
  }, 120_000);
});
