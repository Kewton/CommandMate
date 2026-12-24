/**
 * Issue #4962: operation keys on send history rows.
 *
 * The send service, the migrated `:memory:` database and the chat DB reads are
 * real. The CLI tool's send, poller, pending-response saver, prompt guard,
 * socket broadcast and (in M2a) `getMessageById` are fake.
 *
 * I1: failed/not-yet-sent sends write no keyed row; I2: `recordUserTurn` adopts
 * a keyed row; I3: retry keys are inherited, deduplicated and scoped by content;
 * I12: no key leaves no field; M2: re-read failures fall back to the earlier
 * read; C1: `createMessage` stores keys only when present.
 * R1: the real send route passes the key through to the real send service.
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { createMessage, getMessages, upsertWorktree } from '@/lib/db';
import { recordUserTurn } from '@/lib/history/user-turn-recorder';
import type { Worktree, ChatMessage } from '@/types/models';

const K1 = 'op4962-first-key-0001';
const K2 = 'op4962-second-key-0002';
const K3 = 'op4962-third-key-00003';
const WT = 'wt-4962-operation-keys';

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
    setMockDb: (db: Database.Database | null) => {
      mockDb = db;
    },
  };
});

const rereadControl = vi.hoisted(() => ({ shouldThrow: false }));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    getMessageById: (...args: Parameters<typeof actual.getMessageById>) => {
      if (rereadControl.shouldThrow) throw new Error('reread failed');
      return actual.getMessageById(...args);
    },
  };
});

import { sendUserMessage } from '@/lib/session/send-user-message';
import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';

async function setMockDb(value: Database.Database | null): Promise<void> {
  const module = (await import('@/lib/db/db-instance')) as unknown as {
    setMockDb: (value: Database.Database | null) => void;
  };
  module.setMockDb(value);
}

interface Row {
  id: string;
  request_id: string | null;
  operation_keys: string | null;
}

function makeWorktree(id: string): Worktree {
  return {
    id,
    name: 'Operation Keys Worktree',
    path: `/test/${id}`,
    repositoryPath: '/test/4962',
    repositoryName: 'TestRepo',
    cliToolId: 'claude',
  };
}

describe('sendUserMessage operation keys (Issue #4962)', () => {
  let db: Database.Database;
  let clock = 1700000000000;

  const rowsIn = (database: Database.Database, worktreeId = WT): Row[] =>
    database
      .prepare(
        'SELECT id, request_id, operation_keys FROM chat_messages WHERE worktree_id = ? ORDER BY timestamp, rowid'
      )
      .all(worktreeId) as Row[];

  const send = (
    database: Database.Database,
    content: string,
    options: { operationKey?: string; worktreeId?: string } = {}
  ) =>
    sendUserMessage(database, {
      worktreeId: options.worktreeId ?? WT,
      content,
      cliToolId: 'claude',
      ...(options.operationKey !== undefined ? { operationKey: options.operationKey } : {}),
    });

  const messagePushes = (): Array<{ worktreeId: string; message: ChatMessage & Record<string, unknown> }> =>
    broadcastMessage.mock.calls
      .filter((call) => call[0] === 'message')
      .map((call) => call[1] as { worktreeId: string; message: ChatMessage & Record<string, unknown> });

  const seedRow = (content: string): ChatMessage =>
    createMessage(db, {
      worktreeId: WT,
      role: 'user',
      content,
      timestamp: new Date(++clock),
      messageType: 'normal',
      cliToolId: 'claude',
      instanceId: 'claude',
    });

  const post = async (
    body: Record<string, unknown>
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const request = new Request(`http://localhost:3000/api/worktrees/${WT}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const response = (await sendRoute(request as unknown as NextRequest, {
      params: Promise.resolve({ id: WT }),
    })) as unknown as Response;
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    sendMessage.mockReset();
    sendMessage.mockResolvedValue(undefined);
    clearSendAttempts();
    rereadControl.shouldThrow = false;
    clock = 1700000000000;
    db = new Database(':memory:');
    runMigrations(db);
    upsertWorktree(db, makeWorktree(WT));
    await setMockDb(db);
  });

  afterEach(async () => {
    rereadControl.shouldThrow = false;
    clearSendAttempts();
    await setMockDb(null);
    db.close();
  });

  it('I1a a failed keyed send writes no row', async () => {
    sendMessage.mockRejectedValueOnce(new Error('x'));

    const result = await send(db, 'hello', { operationKey: K1 });

    expect(result.ok).toBe(false);
    expect(rowsIn(db)).toHaveLength(0);
  });

  it('I1b the keyed row is written only after the tool send succeeds', async () => {
    let rowsDuringSend: Row[] | undefined;
    sendMessage.mockImplementationOnce(async () => {
      rowsDuringSend = rowsIn(db);
    });

    const result = await send(db, 'hello', { operationKey: K1 });

    expect(result.ok).toBe(true);
    expect(rowsDuringSend).toEqual([]);
    expect(rowsIn(db)).toHaveLength(1);
    expect(rowsIn(db)[0].operation_keys).toBe(K1);
  });

  it('I2 recordUserTurn adopts a keyed send row and keeps its key', async () => {
    const content = 'prompt for adoption';
    const result = await send(db, content, { operationKey: K1 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(rowsIn(db)).toHaveLength(1);
    expect(rowsIn(db)[0].request_id).toBeNull();
    expect(rowsIn(db)[0].operation_keys).toBe(K1);

    const recorded = await recordUserTurn(
      { worktreeId: WT, cliToolId: 'claude', instanceId: 'claude' },
      'prompt-4962',
      content,
      result.message.timestamp.getTime()
    );

    expect(recorded.outcome).toBe('adopted');
    expect(rowsIn(db)).toHaveLength(1);
    expect(rowsIn(db)[0].request_id).toBe('prompt-4962');
    expect(rowsIn(db)[0].operation_keys).toBe(K1);
  });

  it('I3a retrying the same content inherits and orders the previous key before deletion', async () => {
    const content = 'retry me';
    const first = await send(db, content, { operationKey: K1 });
    expect(first.ok).toBe(true);

    const second = await send(db, content, { operationKey: K2 });
    expect(second.ok).toBe(true);

    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBe('op4962-second-key-0002 op4962-first-key-0001');

    const pushes = messagePushes();
    expect(pushes).toHaveLength(2);
    expect(pushes[1].message.operationKeys).toEqual([K2, K1]);

    const tail = broadcastMessage.mock.calls.slice(-2);
    expect(tail.map((call) => call[0])).toEqual(['message', 'messages_invalidated']);
  });

  it('I3b a key added to the previous row while typing is inherited', async () => {
    const content = 'keyed while typing';
    const previous = seedRow(content);
    sendMessage.mockImplementationOnce(async () => {
      db.prepare('UPDATE chat_messages SET operation_keys = ? WHERE id = ?').run(K3, previous.id);
    });

    const result = await send(db, content, { operationKey: K2 });
    expect(result.ok).toBe(true);

    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBe('op4962-second-key-0002 op4962-third-key-00003');
  });

  it('I3c the same key twice is kept once', async () => {
    const content = 'same key';
    const first = await send(db, content, { operationKey: K1 });
    expect(first.ok).toBe(true);
    const second = await send(db, content, { operationKey: K1 });
    expect(second.ok).toBe(true);

    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBe('op4962-first-key-0001');
  });

  it('I3d an unkeyed retry keeps the previous key', async () => {
    const content = 'keep old key';
    const first = await send(db, content, { operationKey: K1 });
    expect(first.ok).toBe(true);
    const second = await send(db, content);
    expect(second.ok).toBe(true);

    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBe('op4962-first-key-0001');
  });

  it('I3e different content does not inherit the previous key', async () => {
    const first = await send(db, 'first text', { operationKey: K1 });
    expect(first.ok).toBe(true);
    const second = await send(db, 'second text', { operationKey: K2 });
    expect(second.ok).toBe(true);

    const rows = rowsIn(db);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.operation_keys)).toEqual([K1, K2]);
  });

  it('I12a an unkeyed send has no operationKeys field anywhere', async () => {
    const result = await send(db, 'plain text');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(rowsIn(db)).toHaveLength(1);
    expect(rowsIn(db)[0].operation_keys).toBeNull();
    expect('operationKeys' in result.message).toBe(false);

    const pushes = messagePushes();
    expect(pushes).toHaveLength(1);
    expect('operationKeys' in pushes[0].message).toBe(false);

    const messages = getMessages(db, WT, {
      limit: 10,
      cliToolId: 'claude',
      instanceId: 'claude',
      matchResolvedInstance: true,
    });
    expect(messages).toHaveLength(1);
    expect('operationKeys' in messages[0]).toBe(false);
  });

  it('I12b a keyed send differs from an unkeyed send only by keys and row identity', async () => {
    const content = 'same body';
    const keyed = await send(db, content, { operationKey: K1 });
    expect(keyed.ok).toBe(true);
    if (!keyed.ok) return;
    const keyedPushes = messagePushes();
    const keyedPush = keyedPushes[keyedPushes.length - 1];
    expect(keyedPush).toBeDefined();

    const otherDb = new Database(':memory:');
    try {
      runMigrations(otherDb);
      upsertWorktree(otherDb, makeWorktree(WT));
      broadcastMessage.mockClear();

      const plain = await send(otherDb, content);
      expect(plain.ok).toBe(true);
      if (!plain.ok) return;
      const plainPushes = messagePushes();
      const plainPush = plainPushes[plainPushes.length - 1];
      expect(plainPush).toBeDefined();

      expect(keyed.message.requestId).toBeUndefined();
      expect(plain.message.requestId).toBeUndefined();

      const withoutVolatile = (value: Record<string, unknown>): Record<string, unknown> => {
        const {
          operationKeys: _operationKeys,
          id: _id,
          timestamp: _timestamp,
          ...rest
        } = value;
        return rest;
      };
      expect(
        withoutVolatile(keyed.message as unknown as Record<string, unknown>)
      ).toEqual(withoutVolatile(plain.message as unknown as Record<string, unknown>));
      expect(withoutVolatile(keyedPush?.message as unknown as Record<string, unknown>)).toEqual(
        withoutVolatile(plainPush?.message as unknown as Record<string, unknown>)
      );
      expect(keyedPush?.message.requestId).toBeUndefined();
      expect(plainPush?.message.requestId).toBeUndefined();
    } finally {
      otherDb.close();
    }
  });

  it('M2a a failing re-read falls back to the keys found before the send', async () => {
    const content = 'reread throws';
    const first = await send(db, content, { operationKey: K1 });
    expect(first.ok).toBe(true);

    rereadControl.shouldThrow = true;
    const second = await send(db, content, { operationKey: K2 });
    expect(second.ok).toBe(true);

    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBe('op4962-second-key-0002 op4962-first-key-0001');
  });

  it('M2b a previous row deleted while typing still contributes its keys', async () => {
    const content = 'deleted while typing';
    const first = await send(db, content, { operationKey: K1 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const orphanId = first.message.id;
    sendMessage.mockImplementationOnce(async () => {
      db.prepare('DELETE FROM chat_messages WHERE id = ?').run(orphanId);
    });

    const second = await send(db, content, { operationKey: K2 });
    expect(second.ok).toBe(true);

    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBe('op4962-second-key-0002 op4962-first-key-0001');
  });

  it('C1 createMessage omits missing keys and joins present keys', () => {
    const content = 'direct create';
    const base = {
      worktreeId: WT,
      role: 'user' as const,
      content,
      messageType: 'normal' as const,
      cliToolId: 'claude' as const,
      instanceId: 'claude',
    };

    const undefinedKeys = createMessage(db, {
      ...base,
      timestamp: new Date(++clock),
      operationKeys: undefined,
    });
    expect('operationKeys' in undefinedKeys).toBe(false);
    expect(rowsIn(db).find((row) => row.id === undefinedKeys.id)?.operation_keys).toBeNull();

    const emptyKeys = createMessage(db, {
      ...base,
      timestamp: new Date(++clock),
      operationKeys: [],
    });
    expect('operationKeys' in emptyKeys).toBe(false);
    expect(rowsIn(db).find((row) => row.id === emptyKeys.id)?.operation_keys).toBeNull();

    const withKeys = createMessage(db, {
      ...base,
      timestamp: new Date(++clock),
      operationKeys: [K1, K2],
    });
    expect(withKeys.operationKeys).toEqual([K1, K2]);
    expect(rowsIn(db).find((row) => row.id === withKeys.id)?.operation_keys).toBe(
      'op4962-first-key-0001 op4962-second-key-0002'
    );
  });

  it('C2 a stored word that is not a key is dropped on read, and never fails the row', () => {
    const mixed = seedRow('mixed stored words');
    db.prepare('UPDATE chat_messages SET operation_keys = ? WHERE id = ?').run(
      'short op4962-first-key-0001  bad!key-000000000000',
      mixed.id
    );
    const invalid = seedRow('only invalid stored word');
    db.prepare('UPDATE chat_messages SET operation_keys = ? WHERE id = ?').run('short', invalid.id);

    const messages = getMessages(db, WT, { limit: 10 });
    const mixedRead = messages.find((message) => message.id === mixed.id);
    const invalidRead = messages.find((message) => message.id === invalid.id);
    expect(mixedRead).toBeDefined();
    expect(invalidRead).toBeDefined();
    if (!mixedRead || !invalidRead) return;
    expect(mixedRead.operationKeys).toEqual(['op4962-first-key-0001']);
    expect('operationKeys' in invalidRead).toBe(false);
  });

  it('R1a POST /send with an operation key writes it on the row', async () => {
    const answer = await post({ content: 'route keyed send', operationKey: K1 });

    expect(answer.status).toBe(201);
    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBe('op4962-first-key-0001');
    expect(rows[0].request_id).toBeNull();
  });

  it('R1b POST /send without one writes no key', async () => {
    const answer = await post({ content: 'route plain send' });

    expect(answer.status).toBe(201);
    const rows = rowsIn(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].operation_keys).toBeNull();
    expect('operationKeys' in answer.body).toBe(false);
  });
});
