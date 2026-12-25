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
 * - S1 each kind of seat (primary, second, another tool) is answered from its row and refused for
 *   another seat or body
 * - F6 an answer from the row reaches no pin, no roster mark, no ask and no relay reservation
 * - K1a a key that is the front, the back or the middle of a stored key is another key
 * - K1b an underscore in a key matches only itself
 * - K1c the same key in another worktree is another send
 * - I3 a row that took over a key answers for both
 * - D1 a key on two rows answers with the newer one
 * - U1 an unknown first turns into the row once it is written
 * - N1 a request with no key never reads the row
 * - E1 a read that throws answers not_sent and frees the key
 *
 * Every answer is compared as a whole body, built from the raw columns of the row.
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

vi.mock('@/lib/db/chat-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/chat-db')>();
  return {
    ...actual,
    findUserMessageByOperationKey: vi.fn(actual.findUserMessageByOperationKey),
  };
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
import { findUserMessageByOperationKey } from '@/lib/db/chat-db';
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
  worktree_id: string;
  role: string;
  content: string;
  timestamp: number;
  message_type: string;
  cli_tool_id: string;
  instance_id: string;
  operation_keys: string | null;
  archived: number;
}

function rows(worktreeId: string = WT): StoredRow[] {
  return db
    .prepare(
      'SELECT id, worktree_id, role, content, timestamp, message_type, cli_tool_id, instance_id, operation_keys, archived FROM chat_messages WHERE worktree_id = ? ORDER BY timestamp, rowid'
    )
    .all(worktreeId) as StoredRow[];
}

/** The whole 201 body of the send that wrote `row`, from its raw columns (no `instanceId`: none was asked for). */
function sentBody(row: StoredRow | undefined): Record<string, unknown> {
  // No row: an expectation no answer matches, so the comparison itself is what fails.
  if (!row) return { missing: 'no row was written' };
  return {
    id: row.id,
    worktreeId: row.worktree_id,
    role: row.role,
    content: row.content,
    timestamp: new Date(row.timestamp).toISOString(),
    messageType: row.message_type,
    cliToolId: row.cli_tool_id,
    archived: false,
    ...(row.operation_keys === null ? {} : { operationKeys: row.operation_keys.split(' ') }),
  };
}

/** The whole 200 body answered from `row`. */
function replayBody(row: StoredRow | undefined): Record<string, unknown> {
  if (!row) return sentBody(row);
  return {
    ...sentBody(row),
    instanceId: row.instance_id,
    archived: row.archived === 1,
    replayed: true,
  };
}

const CONFLICT_BODY = {
  error: 'This operationKey was used for another message or another agent; nothing was sent',
  code: 'SEND_OPERATION_KEY_CONFLICT',
  sendOutcome: 'not_sent',
};

function messagePushes(): number {
  return broadcastMessage.mock.calls.filter((args: unknown[]) => args[0] === 'message').length;
}

function lastSend() {
  return getLastSendAttempt({ worktreeId: WT, cliToolId: 'claude', instanceId: 'claude' });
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
    const body = { content: 'F1 body 4962', cliToolId: 'claude', operationKey: K1 };
    const first = await post(body);
    const stored = rows();
    expect(stored).toHaveLength(1);
    expect(first).toEqual({ status: 201, body: sentBody(stored[0]) });
    const pushesAfterFirst = messagePushes();
    const lastSendAfterFirst = lastSend();

    clearSendOperationKeys();
    expect(await post(body)).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(rows()).toEqual(stored);

    // With the row gone only the slot can answer, so this shows the answer from the row closed it.
    db.prepare('DELETE FROM chat_messages').run();
    expect(await post(body)).toEqual({ status: 200, body: replayBody(stored[0]) });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect([pushesAfterFirst, messagePushes()]).toEqual([1, 1]);
    expect(lastSend()).toEqual(lastSendAfterFirst);
  });

  it('F2 past the 10 minutes the row answers the same key', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const body = { content: 'F2 body 4962', cliToolId: 'claude', operationKey: K2 };
    const first = await post(body);
    const stored = rows();
    expect(first).toEqual({ status: 201, body: sentBody(stored[0]) });

    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    expect(await post(body)).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(stored);
  });

  it('F3 an archived row still answers', async () => {
    const body = { content: 'F3 body 4962', cliToolId: 'claude', operationKey: K3 };
    const first = await post(body);
    expect(first).toEqual({ status: 201, body: sentBody(rows()[0]) });
    db.prepare('UPDATE chat_messages SET archived = 1').run();
    const stored = rows();

    clearSendOperationKeys();
    expect(await post(body)).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(stored);
  });

  it('F4 another body under the key is refused, and the first body still answers', async () => {
    const body = { content: 'F4 body A 4962', cliToolId: 'claude', operationKey: K1 };
    const first = await post(body);
    const stored = rows();
    expect(first).toEqual({ status: 201, body: sentBody(stored[0]) });

    clearSendOperationKeys();
    const conflict = await post({ ...body, content: 'F4 body B 4962' });
    expect(conflict).toEqual({ status: 409, body: CONFLICT_BODY });

    // The refusal freed the key: the first body is answered, not refused by the slot.
    expect(await post(body)).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(stored);
  });

  it('F5 another instance under the key is refused', async () => {
    const body = { content: 'F5 body 4962', cliToolId: 'claude', operationKey: K2 };
    const first = await post(body);
    const stored = rows();
    expect(first).toEqual({ status: 201, body: sentBody(stored[0]) });

    clearSendOperationKeys();
    const conflict = await post({ ...body, instanceId: 'claude-2' });
    expect(conflict).toEqual({ status: 409, body: CONFLICT_BODY });

    expect(await post(body)).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(stored);
  });

  it.each([
    ['the primary claude', { cliToolId: 'claude' }, { cliToolId: 'codex' }],
    ['a second claude', { cliToolId: 'claude', instanceId: 'claude-2' }, { cliToolId: 'claude' }],
    ['codex', { cliToolId: 'codex' }, { cliToolId: 'claude' }],
  ])('S1 the row of %s answers its own seat and refuses another seat or body', async (_who, seat, other) => {
    const content = 'S1 body 4962';
    const body = { content, ...seat, operationKey: K1 };
    const instanceId = 'instanceId' in seat ? seat.instanceId : seat.cliToolId;
    const first = await post(body);
    const stored = rows();
    // The seat is taken from the request, not from the row.
    expect(first).toEqual({ status: 201, body: { ...sentBody(stored[0]), ...seat } });

    clearSendOperationKeys();
    expect(await post(body)).toEqual({
      status: 200,
      body: { ...replayBody(stored[0]), cliToolId: seat.cliToolId, instanceId },
    });

    clearSendOperationKeys();
    const otherSeat = await post({ content, ...other, operationKey: K1 });
    expect(otherSeat).toEqual({ status: 409, body: CONFLICT_BODY });
    const otherBody = await post({ ...body, content: 'S1 other body 4962' });
    expect(otherBody).toEqual({ status: 409, body: CONFLICT_BODY });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(stored);
  });

  it('F6 an answer from the row reaches no pin, no roster mark, no ask and no relay reservation', async () => {
    const steps = () =>
      [pinBriefRequest, readRoleRosterMark, planAskForSend, reserveRelayForSend].map(
        (step) => vi.mocked(step).mock.calls.length
      );
    const body = { content: 'steps 4962', cliToolId: 'claude', operationKey: K1 };
    const first = await post(body);
    const stored = rows();
    expect(first).toEqual({ status: 201, body: sentBody(stored[0]) });
    // Control: the first send reaches all four.
    expect(steps()).toEqual([1, 1, 1, 1]);

    clearSendOperationKeys();
    expect(await post(body)).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(steps()).toEqual([1, 1, 1, 1]);

    clearSendOperationKeys();
    const other = await post({ ...body, content: 'other steps 4962' });
    expect(other).toEqual({ status: 409, body: CONFLICT_BODY });
    expect(steps()).toEqual([1, 1, 1, 1]);
  });

  it.each([
    ['the front', 'op4962-first-key-0001-tail'],
    ['the back', 'head-op4962-first-key-0001'],
    ['the middle', 'head-op4962-first-key-0001-tail'],
  ])('K1a a key that is %s of a stored key is another key', async (_where, storedKey) => {
    const first = await post({ content: 'K1a body A 4962', cliToolId: 'claude', operationKey: storedKey });
    const second = await post({ content: 'K1a body B 4962', cliToolId: 'claude', operationKey: K1 });
    const stored = rows();
    expect(stored.map((row) => row.operation_keys)).toEqual([storedKey, K1]);
    expect(first).toEqual({ status: 201, body: sentBody(stored[0]) });
    expect(second).toEqual({ status: 201, body: sentBody(stored[1]) });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('K1b an underscore in a key matches only itself', async () => {
    const keys = ['op4962-axb-key-00001', 'op4962-a_b-key-00001'];
    const first = await post({ content: 'K1b body A 4962', cliToolId: 'claude', operationKey: keys[0] });
    const second = await post({ content: 'K1b body B 4962', cliToolId: 'claude', operationKey: keys[1] });
    const stored = rows();
    expect(stored.map((row) => row.operation_keys)).toEqual(keys);
    expect(first).toEqual({ status: 201, body: sentBody(stored[0]) });
    expect(second).toEqual({ status: 201, body: sentBody(stored[1]) });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('K1c the same key in another worktree is another send', async () => {
    const body = { content: 'K1c body 4962', cliToolId: 'claude', operationKey: K1 };
    const first = await post(body);
    clearSendOperationKeys();
    const second = await post(body, WT_OTHER);
    const here = rows(WT);
    const there = rows(WT_OTHER);
    expect([here.length, there.length]).toEqual([1, 1]);
    expect(first).toEqual({ status: 201, body: sentBody(here[0]) });
    expect(second).toEqual({ status: 201, body: sentBody(there[0]) });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('I3 a row that took over a key answers for both', async () => {
    const content = 'I3 body 4962';
    const first = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(first).toEqual({ status: 201, body: sentBody(rows()[0]) });
    const second = await post({ content, cliToolId: 'claude', operationKey: K2 });
    const stored = rows();
    expect(stored.map((row) => row.operation_keys)).toEqual([`${K2} ${K1}`]);
    expect(second).toEqual({ status: 201, body: sentBody(stored[0]) });

    clearSendOperationKeys();
    const byK1 = await post({ content, cliToolId: 'claude', operationKey: K1 });
    expect(byK1).toEqual({ status: 200, body: replayBody(stored[0]) });
    const byK2 = await post({ content, cliToolId: 'claude', operationKey: K2 });
    expect(byK2).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('D1 a key on two rows answers with the newer one', async () => {
    seedKeyedRow('twice', [K1], 1700000000000);
    const newer = seedKeyedRow('twice', [K1], 1700000001000);
    const stored = rows();

    const answer = await post({ content: 'twice', cliToolId: 'claude', operationKey: K1 });
    const newerRow = stored.find((row) => row.id === newer.id) as StoredRow;
    expect(answer).toEqual({ status: 200, body: replayBody(newerRow) });
    expect(sendMessage).toHaveBeenCalledTimes(0);
    expect(rows()).toEqual(stored);
  });

  it('U1 an unknown first turns into the row once it is written', async () => {
    const body = { content: 'U1 body 4962', cliToolId: 'claude', operationKey: K1 };
    sendMessage.mockImplementationOnce(async () => {
      noteInputStart();
      throw new Error('Enter was not pressed, so nothing was submitted');
    });

    const first = await post(body);
    expect(first).toEqual({
      status: 500,
      body: { error: expect.stringContaining('Enter was not pressed'), sendOutcome: 'unknown' },
    });
    expect(rows()).toEqual([]);
    expect(await post(body)).toEqual({ status: 500, body: { ...first.body, replayed: true } });

    seedKeyedRow(body.content, [K1], 1700000000000);
    expect(await post(body)).toEqual({ status: 200, body: replayBody(rows()[0]) });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('N1 a request with no key never reads the row', async () => {
    const reads = () => vi.mocked(findUserMessageByOperationKey).mock.calls.length;
    seedKeyedRow('plain', [K1], 1700000000000);

    const answer = await post({ content: 'other plain', cliToolId: 'claude' });
    const stored = rows();
    expect(answer).toEqual({ status: 201, body: sentBody(stored[1]) });
    expect(reads()).toBe(0);

    // Control: the same counter sees the read of a request with a key.
    const keyed = await post({ content: 'plain', cliToolId: 'claude', operationKey: K1 });
    expect(keyed).toEqual({ status: 200, body: replayBody(stored[0]) });
    expect(reads()).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('E1 a read that throws answers not_sent and frees the key', async () => {
    const readFails = () =>
      vi.mocked(findUserMessageByOperationKey).mockImplementationOnce(() => {
        throw new Error('row read failed 4962');
      });
    const refused = { status: 500, body: { error: 'Failed to send message', sendOutcome: 'not_sent' } };

    const fresh = { content: 'E1 fresh 4962', cliToolId: 'claude', operationKey: K1 };
    readFails();
    expect(await post(fresh)).toEqual(refused);
    expect([sendMessage.mock.calls.length, rows().length]).toEqual([0, 0]);
    const sent = await post(fresh);
    expect(sent).toEqual({ status: 201, body: sentBody(rows()[0]) });

    const written = seedKeyedRow('E1 written 4962', [K2], 1700000000000);
    const row = rows().find((candidate) => candidate.id === written.id) as StoredRow;
    const again = { content: 'E1 written 4962', cliToolId: 'claude', operationKey: K2 };
    readFails();
    expect(await post(again)).toEqual(refused);
    expect(await post(again)).toEqual({ status: 200, body: replayBody(row) });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
