/**
 * Issue #4492 PR1 through the real route: `POST /api/relays` → `openRelay`.
 *
 * PR1 is the observation, not the rule. Through the real route:
 *
 *  - D1's shape: A→B bound and `sent` with its request row in B's history, then
 *    B→C is created (201, hops 1 — unchanged) and one `relay-request-parent`
 *    line says `withRequestParent.code = RELAY_CHAIN_BLOCKED`;
 *  - I-API: the same request with `openedBy` absent, well formed and malformed
 *    gets the same status and body, and writes the same rows. A malformed
 *    `openedBy` is not a 400 — it is read as absent.
 *  - `openedBy` reaches the log and nothing else: the ledger row and the system
 *    line are the same with and without it.
 *
 * The loop guard and the policy are not mocked. The database is a real file
 * under `os.tmpdir()` (removed after each test); the socket and the logger are
 * mocked because opening a relay publishes its line and logs.
 *
 * @vitest-environment node
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({
  entries: [] as Array<{ action: string; data?: Record<string, unknown> }>,
}));

vi.mock('@/lib/logger', () => {
  const makeLogger = (): Record<string, unknown> => ({
    debug: () => undefined,
    info: (action: string, data?: Record<string, unknown>) => {
      logs.entries.push({ action, data });
    },
    warn: () => undefined,
    error: () => undefined,
    withContext: () => makeLogger(),
  });
  return { createLogger: () => makeLogger() };
});

vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (value: Database.Database | null) => {
      mockDb = value;
    },
  };
});

import { runMigrations } from '@/lib/db/db-migrations';
import { createMessage } from '@/lib/db/chat-db';
import {
  createRelay,
  recordRelayInputBoundary,
  reserveRelayBind,
  settleRelaySendState,
} from '@/lib/db/relay-db';

const NOW = Date.parse('2026-11-29T03:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const A = { worktreeId: 'wt-a', instanceId: 'claude' };
const B = { worktreeId: 'wt-b', instanceId: 'codex' };
const C = { worktreeId: 'wt-c', instanceId: 'copilot' };

let tmpDir: string;
let db: Database.Database;

async function setMockDb(value: Database.Database | null): Promise<void> {
  const module = (await import('@/lib/db/db-instance')) as unknown as {
    setMockDb: (value: Database.Database | null) => void;
  };
  module.setMockDb(value);
}

function insertWorktree(id: string, cliToolId: string): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`
  ).run(id, id, path.join(tmpDir, id), cliToolId, NOW);
}

/** A→B, open and bound, `sent`, with its request as an ordinary row in B's history. */
function arrivingRequest(hops = 1): { relayId: string; requestId: string } {
  const request = createMessage(db, {
    worktreeId: B.worktreeId,
    role: 'user',
    content: '[from Claude / wt-a] do the work',
    messageType: 'normal',
    timestamp: new Date(NOW + 1_000),
    cliToolId: 'codex',
    instanceId: 'codex',
  });
  const relay = createRelay(db, {
    from: A,
    to: B,
    hops,
    expiresAt: NOW + DAY_MS,
    now: NOW,
    bindMode: 'bound',
  });
  const attemptId = `att-${relay.id}`;
  reserveRelayBind(db, {
    relayId: relay.id,
    attemptId,
    owner: 'boot-1',
    worktreeId: B.worktreeId,
    instanceId: B.instanceId,
    now: NOW + 1,
  });
  recordRelayInputBoundary(db, {
    relayId: relay.id,
    attemptId,
    at: NOW + 2,
    kind: 'input_start',
    turnOpenAtSend: false,
    obsState: 'valid',
    obsSource: 'boot-1#-',
    replaceDispatch: false,
    now: NOW + 2,
  });
  settleRelaySendState(db, {
    relayId: relay.id,
    attemptId,
    from: ['input_started'],
    to: 'sent',
    inputMessageId: request.id,
    now: NOW + 3,
  });
  return { relayId: relay.id, requestId: request.id };
}

async function postRelay(body: unknown): Promise<Response> {
  const { POST } = await import('@/app/api/relays/route');
  return POST(
    new Request('http://localhost/api/relays', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as unknown as NextRequest
  );
}

function count(table: 'session_relays' | 'chat_messages'): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function requestParentLines(): Array<Record<string, unknown>> {
  return logs.entries
    .filter((entry) => entry.action === 'relay-request-parent')
    .map((entry) => (entry.data ?? {}) as Record<string, unknown>);
}

/**
 * The rows one creation ADDED (review r1 §1-8): the relay FROM B to `to`, and the
 * system line in B's own worktree — the requester's transcript is where the line
 * goes, not the worker's.
 *
 * Keyed by rowid, not by text: two variants write the SAME line text, so "the
 * rows that were not there before" cannot be answered by comparing strings.
 * Both tables have a rowid, and both are read in it.
 */
function addedByCreation(before: RowsSnapshot): string {
  const relays = (
    db
      .prepare(
        `SELECT from_worktree_id AS fw, from_instance_id AS fi, to_worktree_id AS tw, to_instance_id AS ti,
                state, hops, bind_mode, send_state
         FROM session_relays
         WHERE rowid > ? AND from_worktree_id = ? AND from_instance_id = ?`
      )
      .all(before.relayRowId, B.worktreeId, B.instanceId) as Record<string, unknown>[]
  // `tw` is the variant's own direction; every other column must match.
  ).map((row) => JSON.stringify({ ...row, tw: '«endpoint»' }));
  const lines = (
    db
      .prepare(
        `SELECT content, request_id FROM chat_messages
         WHERE rowid > ? AND worktree_id = ? AND request_id LIKE 'relay-sys:%'
         ORDER BY rowid`
      )
      .all(before.chatRowId, B.worktreeId) as Array<{ content: string; request_id: string }>
  ).map((row) => anonymize(JSON.stringify(row)));
  return JSON.stringify({ relays, lines });
}

/** The highest rowid in each table: where the next creation's rows begin. */
interface RowsSnapshot {
  relayRowId: number;
  chatRowId: number;
}

function snapshotRows(): RowsSnapshot {
  const relay = db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS rowId FROM session_relays`).get() as {
    rowId: number;
  };
  const chat = db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS rowId FROM chat_messages`).get() as {
    rowId: number;
  };
  return { relayRowId: relay.rowId, chatRowId: chat.rowId };
}

/** Every minted id and expiry turned into one token, so runs are comparable. */
function anonymize(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '«id»')
    .replace(/"(expiresAt|createdAt|updatedAt|boundaryAt|at)":\d+/g, '"$1":«at»')
    .replace(/"expires_at":\d+/g, '"expires_at":«at»');
}

/**
 * A creation answer with its relay's minted fields anonymized (review r1 §1-8).
 *
 * Walked as data, not string-replaced: a time becomes a token and an id becomes
 * a token, and both stay JSON values, so the comparison is of shapes rather than
 * of regular expressions.
 */
function anonymizeAnswer(body: Record<string, unknown>): unknown {
  return anonymizeValue(body);
}

function anonymizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(anonymizeValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => {
        if (key === 'id' || key.endsWith('Id')) {
          // A null id (a relay nothing has happened to yet) stays null.
          return [key, entry === null ? null : '«id»'];
        }
        if (key.endsWith('At')) return [key, entry === null ? null : '«at»'];
        return [key, anonymizeValue(entry)];
      })
    );
  }
  return value;
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-request-parent-4492-'));
  db = new Database(path.join(tmpDir, 'db.sqlite'));
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  insertWorktree('wt-a', 'claude');
  insertWorktree('wt-b', 'codex');
  insertWorktree('wt-c', 'copilot');
  logs.entries.length = 0;
  await setMockDb(db);
});

afterEach(async () => {
  await setMockDb(null);
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('D1 through the route: the observation is logged, the answer is unchanged (#4492)', () => {
  it('creates B→C at hops 1 as today, and the line says the chain rule would refuse it', async () => {
    const arriving = arrivingRequest(1);

    const response = await postRelay({ from: B, to: C });

    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown> & {
      relay: Record<string, unknown> & { hops: number; bindMode: string };
    };
    // Review r1 §1-8: the answer's shape is the one it always was. The observation
    // adds no key to it — not `withRequestParent`, not `openedBy`.
    expect(Object.keys(body).sort()).toEqual(['bindMode', 'relay']);
    expect(Object.keys(body.relay).sort()).toEqual([
      'bindMode',
      'boundaryKind',
      'createdAt',
      'deliveredAt',
      'deliveryHold',
      'expiresAt',
      'from',
      'holdReason',
      'hops',
      'id',
      'inputBoundaryAt',
      'obsState',
      'overlap',
      'pendingKind',
      'sendState',
      'sentRequestId',
      'state',
      'to',
      'turnOpenAtSend',
      'updatedAt',
    ]);
    expect(body.relay.hops).toBe(1);
    expect(body.relay.bindMode).toBe('legacy');
    const lines = requestParentLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      from: `${B.worktreeId}/${B.instanceId}`,
      to: `${C.worktreeId}/${C.instanceId}`,
      parentRelayId: arriving.relayId,
      openedBy: null,
      error: null,
      current: { code: null, hops: 1 },
      withRequestParent: { code: 'RELAY_CHAIN_BLOCKED', hops: null, reason: 'chain' },
    });
  });

  it('a refused request still gets the one line, naming the current refusal', async () => {
    arrivingRequest(1);

    // The first one is allowed; the second distinguishes the two readings: the
    // present rules refuse it for the duplicate direction, and the reading with
    // the receiving-side parent refuses it earlier, for the chain.
    const first = await postRelay({ from: B, to: C });
    expect(first.status).toBe(201);
    const again = await postRelay({ from: B, to: C });
    expect(again.status).toBe(409);
    const body = (await again.json()) as { code: string };
    expect(body.code).toBe('RELAY_DUPLICATE_PENDING');
    const lines = requestParentLines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({
      current: { code: 'RELAY_DUPLICATE_PENDING', hops: null },
      withRequestParent: { code: 'RELAY_CHAIN_BLOCKED', hops: null, reason: 'chain' },
    });
  });
});

describe('I-API: openedBy is optional, and a malformed one is not an error (#4492)', () => {
  it('absent, well formed and malformed all answer the same and write the same rows', async () => {
    arrivingRequest(1);
    const variants: unknown[] = [
      undefined,
      { worktreeId: B.worktreeId, instanceId: B.instanceId },
      { worktreeId: 42, instanceId: null },
      'not an object',
      { worktreeId: '', instanceId: '' },
    ];
    const answers: Array<{ status: number; body: unknown }> = [];
    const rows: string[] = [];

    // Each variant creates its own direction, so the duplicate rule does not answer for them.
    // (wt-c is the `to` of the later rows; these five are directions of their own.)
    const targets = ['wt-t1', 'wt-t2', 'wt-t3', 'wt-t4', 'wt-t5'].map((worktreeId) => ({
      worktreeId,
      instanceId: 'copilot',
    }));
    for (const [index, openedBy] of variants.entries()) {
      const target = targets[index];
      db.prepare(
        `INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`
      ).run(target.worktreeId, target.worktreeId, path.join(tmpDir, `path-${target.worktreeId}`), 'copilot', NOW);

      const before = snapshotRows();
      const response = await postRelay({ from: B, to: target, ...(openedBy === undefined ? {} : { openedBy }) });
      const body = (await response.json()) as Record<string, unknown>;
      // The same request, answered the same way: the ANSWERS equal each other, ids
      // and times aside — not merely "each says hops 1". The relay each carries
      // differs only in `to`, which is the variant's own target.
      answers.push({
        status: response.status,
        // `to` is the variant's own direction, so it is the one field normalized
        // to a token — everything else must match the other variants exactly.
        body: anonymizeAnswer({
          ...body,
          relay: { ...(body.relay as Record<string, unknown>), to: '«endpoint»' },
        }),
      });
      rows.push(addedByCreation(before));
    }

    for (const answer of answers) {
      expect(answer.status).toBe(201);
    }
    for (const answer of answers.slice(1)) {
      expect(answer).toEqual(answers[0]);
    }
    // Every variant wrote the same row of the same shape, in B's own transcript.
    for (const row of rows.slice(1)) {
      expect(row).toBe(rows[0]);
    }
    expect(JSON.parse(rows[0])).toMatchObject({ relays: [expect.anything()], lines: [expect.anything()] });

    // The log is the one place `openedBy` lands: the well formed variant names it, the rest say null.
    const lines = requestParentLines();
    expect(lines).toHaveLength(5);
    expect(lines[0].openedBy).toBeNull();
    expect(lines[1].openedBy).toBe(`${B.worktreeId}/${B.instanceId}`);
    expect(lines[2].openedBy).toBeNull();
    expect(lines[3].openedBy).toBeNull();
    expect(lines[4].openedBy).toBeNull();
  });

  it('openedBy is a note, not the relay\'s `from`: a different session there changes nothing (review r1 N3/O7)', async () => {
    const arriving = arrivingRequest(1);

    // The opener names a session that is NOT the requester. If the route ever read
    // `openedBy` as `from` (O7), the ledger row, the direction and the observation
    // would all change; it must do none of them.
    const response = await postRelay({
      from: B,
      to: C,
      openedBy: { worktreeId: A.worktreeId, instanceId: A.instanceId },
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as { relay: { from: { worktreeId: string; instanceId: string } } };
    expect(body.relay.from).toEqual(B);
    const row = db
      .prepare(
        `SELECT from_worktree_id, from_instance_id FROM session_relays
         WHERE to_worktree_id = ? AND to_instance_id = ?`
      )
      .get(C.worktreeId, C.instanceId) as { from_worktree_id: string; from_instance_id: string };
    expect(row).toEqual({ from_worktree_id: B.worktreeId, from_instance_id: B.instanceId });
    const lines = requestParentLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      from: `${B.worktreeId}/${B.instanceId}`,
      to: `${C.worktreeId}/${C.instanceId}`,
      // The receiving side read B's history, and B is answering: parent found.
      parentRelayId: arriving.relayId,
      openedBy: `${A.worktreeId}/${A.instanceId}`,
    });
  });

  it('a refused request answers 409 whatever openedBy it carried', async () => {
    arrivingRequest(1);
    const first = await postRelay({ from: B, to: C });
    expect(first.status).toBe(201);

    const bodies: unknown[] = [];
    for (const openedBy of [
      undefined,
      { worktreeId: B.worktreeId, instanceId: B.instanceId },
      { worktreeId: 1 },
    ]) {
      const response = await postRelay({ from: B, to: C, ...(openedBy === undefined ? {} : { openedBy }) });
      expect(response.status).toBe(409);
      bodies.push(await response.json());
    }

    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    // Review b P3: the refusal's body is the shape it always was — the code and the
    // sentence, nothing of the observation (no parent, no openedBy).
    expect(Object.keys(bodies[0] as Record<string, unknown>).sort()).toEqual(['code', 'error']);
  });

  it('an openedBy with one well-formed id and one malformed is absent, either way round (review b P2-4 / MG)', async () => {
    arrivingRequest(1);
    const variants: Array<{ label: string; openedBy: unknown; logged: string | null }> = [
      { label: 'both well formed', openedBy: { worktreeId: 'wt-a', instanceId: 'claude' }, logged: 'wt-a/claude' },
      { label: 'a malformed instance id', openedBy: { worktreeId: 'wt-a', instanceId: 'not an id!' }, logged: null },
      { label: 'a malformed worktree id', openedBy: { worktreeId: '../etc', instanceId: 'claude' }, logged: null },
    ];
    const targets = ['wt-u1', 'wt-u2', 'wt-u3'];
    for (const [index, variant] of variants.entries()) {
      const target = { worktreeId: targets[index], instanceId: 'copilot' };
      db.prepare(
        `INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`
      ).run(target.worktreeId, target.worktreeId, path.join(tmpDir, `path-${target.worktreeId}`), 'copilot', NOW);

      const response = await postRelay({ from: B, to: target, openedBy: variant.openedBy });

      expect(response.status, variant.label).toBe(201);
    }
    expect(requestParentLines().map((line) => line.openedBy)).toEqual(variants.map((variant) => variant.logged));
  });

  it('the ledger and the system line do not carry openedBy', async () => {
    arrivingRequest(1);
    const before = count('chat_messages');

    const response = await postRelay({
      from: B,
      to: C,
      openedBy: { worktreeId: 'wt-a', instanceId: 'claude' },
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as { relay: Record<string, unknown> };
    expect(body.relay).not.toHaveProperty('openedBy');
    // One relay row and one system line, as without it.
    expect(count('session_relays')).toBe(2);
    expect(count('chat_messages')).toBe(before + 1);
  });
});
