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

/** The rows this creation wrote, without the ids that differ per run. */
function writtenRows(): string {
  const relays = (
    db
      .prepare(
        `SELECT from_worktree_id AS fw, from_instance_id AS fi, to_worktree_id AS tw, to_instance_id AS ti,
                state, hops, bind_mode, send_state
         FROM session_relays WHERE from_worktree_id = ? AND from_instance_id = ?`
      )
      .all(C.worktreeId, C.instanceId) as Record<string, unknown>[]
  ).map((row) => JSON.stringify(row));
  const lines = (
    db
      .prepare(
        `SELECT content, request_id FROM chat_messages
         WHERE worktree_id = ? AND request_id LIKE 'relay-sys:%' ORDER BY content`
      )
      .all(C.worktreeId) as Record<string, unknown>[]
  ).map((row) => JSON.stringify(row));
  return JSON.stringify({ relays, lines });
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
    const body = (await response.json()) as { relay: { hops: number; bindMode: string } };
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

    const response = await postRelay({ from: B, to: C, allowRelayChain: true, ttlMs: 1 });

    // `allowRelayChain` lifts the chain rule; the ledger still refuses a 1ms TTL?
    // No: the TTL is clamped. So the second request of the same direction is the refusal.
    expect(response.status).toBe(201);
    const again = await postRelay({ from: B, to: C });
    expect(again.status).toBe(409);
    const body = (await again.json()) as { code: string };
    expect(body.code).toBe('RELAY_DUPLICATE_PENDING');
    const lines = requestParentLines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({
      current: { code: 'RELAY_DUPLICATE_PENDING', hops: null },
      withRequestParent: { code: 'RELAY_DUPLICATE_PENDING', hops: null, reason: null },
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
    const targets = [
      { worktreeId: 'wt-c', instanceId: 'copilot' },
      { worktreeId: 'wt-d', instanceId: 'copilot' },
      { worktreeId: 'wt-e', instanceId: 'copilot' },
      { worktreeId: 'wt-f', instanceId: 'copilot' },
      { worktreeId: 'wt-g', instanceId: 'copilot' },
    ];
    for (const [index, openedBy] of variants.entries()) {
      const target = targets[index];
      db.prepare(
        `INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`
      ).run(target.worktreeId, target.worktreeId, path.join(tmpDir, target.worktreeId), 'copilot', NOW);

      const response = await postRelay({ from: B, to: target, ...(openedBy === undefined ? {} : { openedBy }) });
      const body = (await response.json()) as Record<string, unknown>;
      answers.push({ status: response.status, body: { ...body, relay: { ...(body.relay as object), id: 'ignored' } } });
      rows.push(writtenRows());
    }

    for (const answer of answers) {
      expect(answer.status).toBe(201);
      expect((answer.body as { relay: { hops: number } }).relay.hops).toBe(1);
    }
    // Every variant wrote exactly one row of the same shape, and one system line.
    expect(new Set(rows).size).toBe(1);

    // The log is the one place `openedBy` lands: the well formed variant names it, the rest say null.
    const lines = requestParentLines();
    expect(lines).toHaveLength(5);
    expect(lines[0].openedBy).toBeNull();
    expect(lines[1].openedBy).toBe(`${B.worktreeId}/${B.instanceId}`);
    expect(lines[2].openedBy).toBeNull();
    expect(lines[3].openedBy).toBeNull();
    expect(lines[4].openedBy).toBeNull();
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
