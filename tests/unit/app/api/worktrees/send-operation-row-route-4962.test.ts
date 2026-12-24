/**
 * Issue #4962 R2a: the send route answers a repeated operation key from the
 * stored history row after the in-memory slot is gone or its first answer was unknown.
 *
 * Real: operation-key slots, send service, SQLite (:memory:) and route logic.
 * Fake: only the CLI tool's sendMessage (plus session side effects around it).
 *
 * Tests:
 * - F1 after a restart the row answers the same key
 * - F2 past the 10 minutes the row answers the same key
 * - F3 an archived row still answers
 * - F4 another body under the key is refused, and the first body still answers
 * - F5 another instance under the key is refused
 * - F6 an answer from the row reaches no pin, no roster mark, no ask and no relay reservation
 * - K1a a key that is part of a stored key is another key
 * - K1b an underscore in a key matches only itself
 * - K1c the same key in another worktree is another send
 * - I3 a row that took over a key answers for both
 * - D1 a key on two rows answers with the newer one
 * - U1 an unknown first turns into the row once it is written
 * - N1 a request with no key never reads the row
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { createMessage, upsertWorktree } from '@/lib/db';

const K1 = 'op4962-first-key-0001';
const K2 = 'op4962-second-key-0002';
const K3 = 'op4962-third-key-00003';
const WT = 'wt-4962-operation-keys';
const WT_OTHER = 'wt-4962-operation-keys-other';

const sendMessage = vi.fn(async () => {});

vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: (id: string) => ({
        id,
        name: 'Stub',
        command: id,
        isInstalled: async () => true,
        isRunning: async () => true,
        startSession: async () => {},
        sendMessage: (...args: unknown[]) => sendMessage(...(args as [])),
        killSession: async () => {},
        getSessionName: (worktreeId: string) => `stub-${worktreeId}`,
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
vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({
  isPaneBackAtShell: vi.fn(async () => false),
}));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
}));

vi.mock('@/lib/ask/ask-send', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ask/ask-send')>();
  return { ...actual, planAskForSend: vi.fn(actual.planAskForSend) };
});
vi.mock('@/app/api/worktrees/[id]/send/send-relay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-relay')>();
  return { ...actual, reserveRelayForSend: vi.fn(actual.reserveRelayForSend) };
});
vi.mock('@/lib/session/session-brief', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/session-brief')>();
  return { ...actual, pinBriefRequest: vi.fn(actual.pinBriefRequest) };
});
vi.mock('@/app/api/worktrees/[id]/send/send-role', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-role')>();
  return { ...actual, readRoleRosterMark: vi.fn(actual.readRoleRosterMark) };
});

vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn() }));
vi.mock('@/lib/assistant-response-saver', () => ({
  savePendingAssistantResponse: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/session/prompt-waiting-guard', () => ({
  isPromptWaiting: vi.fn().mockResolvedValue({ waiting: false }),
  promptWaitingMessage: () => 'prompt waiting',
}));

const broadcastMessage = vi.fn();
vi.mock('@/lib/ws-server', () => ({
  broadcastMessage: (...args: unknown[]) => broadcastMessage(...args),
}));

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database | null) => { mockDb = db; },
  };
});

import { noteInputStart } from '@/lib/session/instance-input-lock';
import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { clearSendOperationKeys } from '@/lib/session/send-operation-keys';
import { planAskForSend } from '@/lib/ask/ask-send';
import { reserveRelayForSend } from '@/app/api/worktrees/[id]/send/send-relay';
import { pinBriefRequest } from '@/lib/session/session-brief';
import { readRoleRosterMark } from '@/app/api/worktrees/[id]/send/send-role';

async function setMockDb(value: Database.Database | null): Promise<void> {
  const module = (await import('@/lib/db/db-instance')) as unknown as {
    setMockDb: (value: Database.Database | null) => void;
  };
  module.setMockDb(value);
}

let db: Database.Database;

interface StoredRow {
  id: string;
  content: string;
  operation_keys: string | null;
  archived: number;
}

function rows(worktreeId: string = WT): StoredRow[] {
  return db
    .prepare(
      'SELECT id, content, operation_keys, archived FROM chat_messages WHERE worktree_id = ? ORDER BY timestamp, rowid'
    )
    .all(worktreeId) as StoredRow[];
}

function messagePushes(): number {
  return broadcastMessage.mock.calls.filter((args: unknown[]) => args[0] === 'message').length;
}

function seedKeyedRow(content: string, keys: string[], timestamp: number) {
  return createMessage(db, {
    worktreeId: WT,
    role: 'user',
    content,
    timestamp: new Date(timestamp),
    messageType: 'normal',
    cliToolId: 'claude',
    instanceId: 'claude',
    operationKeys: keys,
  });
}

async function post(
  body: Record<string, unknown>,
  worktreeId: string = WT
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await sendRoute(
    new Request(`http://localhost:3000/api/worktrees/${worktreeId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    { params: Promise.resolve({ id: worktreeId }) }
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  sendMessage.mockImplementation(async () => {});
  clearSendAttempts();
  clearSendOperationKeys();
  db = new Database(':memory:');
  runMigrations(db);
  await setMockDb(db);
  for (const id of [WT, WT_OTHER]) {
    upsertWorktree(db, {
      id,
      name: id,
      path: `/path/${id}`,
      repositoryPath: '/repo',
      repositoryName: 'Repo',
      cliToolId: 'claude',
    });
  }
});

afterEach(async () => {
  vi.useRealTimers();
  clearSendAttempts();
  clearSendOperationKeys();
  await setMockDb(null);
  db.close();
});

describe('send operation row route (Issue #4962 R2a)', () => {
  it('F1 after a restart the row answers the same key', async () => {
    const content = 'F1 body 4962';
    const first = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(first.status).toBe(201);
    expect(first.body.content).toBe(content);
    const pushesAfterFirst = messagePushes();
    const lastSendAfterFirst = getLastSendAttempt({
      worktreeId: WT,
      cliToolId: 'claude',
      instanceId: 'claude',
    });

    clearSendOperationKeys();
    const second = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.content).toBe(content);

    const third = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(third.status).toBe(200);
    expect(third.body).toEqual(second.body);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(1);
    expect(messagePushes()).toBe(pushesAfterFirst);
    expect(
      getLastSendAttempt({ worktreeId: WT, cliToolId: 'claude', instanceId: 'claude' })
    ).toEqual(lastSendAfterFirst);
  });

  it('F2 past the 10 minutes the row answers the same key', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const content = 'F2 body 4962';
    const first = await post({ content, cliToolId: 'claude', operationKey: K2 });
    expect(first.status).toBe(201);

    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    const second = await post({ content, cliToolId: 'claude', operationKey: K2 });
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.id).toBe(first.body.id);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(1);
  });

  it('F3 an archived row still answers', async () => {
    const content = 'F3 body 4962';
    const first = await post({ content, cliToolId: 'claude', operationKey: K3 });
    expect(first.status).toBe(201);
    db.prepare('UPDATE chat_messages SET archived = 1').run();

    clearSendOperationKeys();
    const second = await post({ content, cliToolId: 'claude', operationKey: K3 });
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.id).toBe(first.body.id);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(1);
  });

  it('F4 another body under the key is refused, and the first body still answers', async () => {
    const contentA = 'F4 body A 4962';
    const contentB = 'F4 body B 4962';
    const first = await post({ content: contentA, cliToolId: 'claude', operationKey: K1 });
    expect(first.status).toBe(201);
    const before = rows();

    clearSendOperationKeys();
    const conflict = await post({ content: contentB, cliToolId: 'claude', operationKey: K1 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('SEND_OPERATION_KEY_CONFLICT');
    expect(conflict.body.sendOutcome).toBe('not_sent');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(before);

    const replay = await post({ content: contentA, cliToolId: 'claude', operationKey: K1 });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.id).toBe(first.body.id);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('F5 another instance under the key is refused', async () => {
    const content = 'F5 body 4962';
    const first = await post({ content, cliToolId: 'claude', operationKey: K2 });
    expect(first.status).toBe(201);
    const before = rows();

    clearSendOperationKeys();
    const conflict = await post({
      content,
      cliToolId: 'claude',
      instanceId: 'claude-2',
      operationKey: K2,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('SEND_OPERATION_KEY_CONFLICT');
    expect(conflict.body.sendOutcome).toBe('not_sent');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(before);

    const replay = await post({ content, cliToolId: 'claude', operationKey: K2 });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.id).toBe(first.body.id);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('F6 an answer from the row reaches no pin, no roster mark, no ask and no relay reservation', async () => {
    const steps = () =>
      [pinBriefRequest, readRoleRosterMark, planAskForSend, reserveRelayForSend].map(
        (step) => vi.mocked(step).mock.calls.length
      );
    const body = { content: 'steps 4962', cliToolId: 'claude', operationKey: K1 };
    expect((await post(body)).status).toBe(201);
    // Control: the first send reaches all four.
    expect(steps()).toEqual([1, 1, 1, 1]);

    clearSendOperationKeys();
    const same = await post(body);
    expect([same.status, same.body.replayed]).toEqual([200, true]);
    expect(steps()).toEqual([1, 1, 1, 1]);

    clearSendOperationKeys();
    const other = await post({ ...body, content: 'other steps 4962' });
    expect([other.status, other.body.code]).toEqual([409, 'SEND_OPERATION_KEY_CONFLICT']);
    expect(steps()).toEqual([1, 1, 1, 1]);
  });

  it('K1a a key that is part of a stored key is another key', async () => {
    const first = await post({
      content: 'K1a body A 4962',
      cliToolId: 'claude',
      operationKey: 'op4962-first-key-0001-tail',
    });
    expect(first.status).toBe(201);

    clearSendOperationKeys();
    const second = await post({
      content: 'K1a body B 4962',
      cliToolId: 'claude',
      operationKey: 'op4962-first-key-0001',
    });
    expect(second.status).toBe(201);
    expect(second.body).not.toHaveProperty('replayed');
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(2);
  });

  it('K1b an underscore in a key matches only itself', async () => {
    const first = await post({
      content: 'K1b body A 4962',
      cliToolId: 'claude',
      operationKey: 'op4962-axb-key-00001',
    });
    expect(first.status).toBe(201);

    clearSendOperationKeys();
    const second = await post({
      content: 'K1b body B 4962',
      cliToolId: 'claude',
      operationKey: 'op4962-a_b-key-00001',
    });
    expect(second.status).toBe(201);
    expect(second.body).not.toHaveProperty('replayed');
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(2);
  });

  it('K1c the same key in another worktree is another send', async () => {
    const content = 'K1c body 4962';
    const first = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(first.status).toBe(201);

    clearSendOperationKeys();
    const second = await post(
      { content, cliToolId: 'claude', operationKey: K1 },
      WT_OTHER
    );
    expect(second.status).toBe(201);
    expect(second.body).not.toHaveProperty('replayed');
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(rows(WT)).toHaveLength(1);
    expect(rows(WT_OTHER)).toHaveLength(1);
  });

  it('I3 a row that took over a key answers for both', async () => {
    const content = 'I3 body 4962';
    const first = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(first.status).toBe(201);
    const second = await post({ content, cliToolId: 'claude', operationKey: K2 });
    expect(second.status).toBe(201);

    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(stored[0].operation_keys).toBe('op4962-second-key-0002 op4962-first-key-0001');
    const rowId = stored[0].id;

    clearSendOperationKeys();
    const byK1 = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(byK1.status).toBe(200);
    expect(byK1.body.replayed).toBe(true);
    expect(byK1.body.id).toBe(rowId);

    clearSendOperationKeys();
    const byK2 = await post({ content, cliToolId: 'claude', operationKey: K2 });
    expect(byK2.status).toBe(200);
    expect(byK2.body.replayed).toBe(true);
    expect(byK2.body.id).toBe(rowId);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('D1 a key on two rows answers with the newer one', async () => {
    const older = seedKeyedRow('twice', [K1], 1700000000000);
    const newer = seedKeyedRow('twice', [K1], 1700000001000);

    const answer = await post({ content: 'twice', cliToolId: 'claude', operationKey: K1 });
    expect(answer.status).toBe(200);
    expect(answer.body.replayed).toBe(true);
    expect(answer.body.id).toBe(newer.id);
    expect(answer.body.id).not.toBe(older.id);
    expect(sendMessage).toHaveBeenCalledTimes(0);
    expect(rows()).toHaveLength(2);
  });

  it('U1 an unknown first turns into the row once it is written', async () => {
    const content = 'U1 body 4962';
    sendMessage.mockImplementationOnce(async () => {
      noteInputStart();
      throw new Error('Enter was not pressed, so nothing was submitted');
    });

    const first = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(first.status).toBe(500);
    expect(first.body.sendOutcome).toBe('unknown');
    expect(rows()).toHaveLength(0);

    const second = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(second.status).toBe(500);
    expect(second.body.sendOutcome).toBe('unknown');
    expect(second.body.replayed).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const row = seedKeyedRow(content, [K1], 1700000000000);
    const third = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(third.status).toBe(200);
    expect(third.body.replayed).toBe(true);
    expect(third.body.id).toBe(row.id);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('N1 a request with no key never reads the row', async () => {
    seedKeyedRow('plain', [K1], 1700000000000);

    const answer = await post({ content: 'other plain', cliToolId: 'claude' });
    expect(answer.status).toBe(201);
    expect(answer.body).not.toHaveProperty('replayed');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
