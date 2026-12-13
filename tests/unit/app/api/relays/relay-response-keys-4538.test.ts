/**
 * Issue #4538: the relay routes answer a relay with the keys they always had.
 *
 * `SessionRelay.requesterTool` is the delivery's own record; no HTTP answer
 * carries it. `toRelayResponse` drops that key and nothing else, and the routes
 * pass every relay they return through it — checked here on a relay whose
 * requester resolved from its roster row at the open (so the record is
 * `'codex'`, not null), through create, read, list and cancel.
 *
 * The database is a file under `os.tmpdir()`, removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => {
  const makeLogger = (): Record<string, unknown> => ({
    debug: () => undefined,
    info: () => undefined,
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
import { getRelayById } from '@/lib/db/relay-db';
import { toRelayResponse, toRelayResponses } from '@/lib/relay/relay-response';
import { LEGACY_RELAY_BINDING_FIELDS, type SessionRelay } from '@/lib/relay/types';

const NOW = Date.now();
const REG = { worktreeId: 'wt-c', instanceId: 'reg-9' };
const WORKER = { worktreeId: 'wt-b', instanceId: 'codex' };

let tmpDir: string;
let db: Database.Database;

async function setMockDb(value: Database.Database | null): Promise<void> {
  const module = (await import('@/lib/db/db-instance')) as unknown as {
    setMockDb: (value: Database.Database | null) => void;
  };
  module.setMockDb(value);
}

function insertWorktree(id: string, cliToolId: string): void {
  db.prepare(`INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
    id,
    id,
    path.join(tmpDir, id),
    cliToolId,
    NOW
  );
}

function sampleRelay(): SessionRelay {
  return {
    id: 'r-1',
    from: REG,
    to: WORKER,
    state: 'pending',
    hops: 0,
    sentRequestId: null,
    pendingKind: null,
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: NOW + 1000,
    deliveredAt: null,
    ...LEGACY_RELAY_BINDING_FIELDS,
    requesterTool: 'codex',
    lastDeliveryBlock: null,
  };
}

const params = (relayId: string) => ({ params: Promise.resolve({ relayId }) });

/** The keys the routes answer: the stored relay's keys, without `requesterTool`. */
function storedKeysWithoutRecord(relayId: string, extra: string[] = []): string[] {
  const stored = getRelayById(db, relayId);
  expect(stored?.requesterTool).toBe('codex');
  return [...Object.keys(stored as SessionRelay).filter((key) => key !== 'requesterTool'), ...extra].sort();
}

async function createThroughRoute(): Promise<Record<string, unknown>> {
  const { POST } = await import('@/app/api/relays/route');
  const response = await POST(
    new Request('http://localhost/api/relays', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: REG, to: WORKER }),
    }) as unknown as NextRequest
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { relay: Record<string, unknown> }).relay;
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-response-keys-4538-'));
  db = new Database(path.join(tmpDir, 'db.sqlite'));
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  insertWorktree('wt-c', 'claude');
  insertWorktree('wt-b', 'codex');
  db.prepare(
    `INSERT INTO agent_instances (worktree_id, instance_id, cli_tool_id, alias, sort_order, created_at) VALUES (?, ?, ?, '', 0, ?)`
  ).run(REG.worktreeId, REG.instanceId, 'codex', NOW);
  await setMockDb(db);
});

afterEach(async () => {
  await setMockDb(null);
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Issue #4538: toRelayResponse', () => {
  it('drops requesterTool and keeps every other key, value and order', () => {
    const relay = sampleRelay();
    const response = toRelayResponse(relay) as Record<string, unknown>;

    expect('requesterTool' in response).toBe(false);
    const { requesterTool, ...rest } = relay;
    expect(requesterTool).toBe('codex');
    expect(Object.keys(response)).toEqual(Object.keys(rest));
    expect(response).toEqual(rest);
    // The relay itself is not changed.
    expect(relay.requesterTool).toBe('codex');
  });

  it('drops requesterTool from every relay of a list', () => {
    const responses = toRelayResponses([sampleRelay(), { ...sampleRelay(), id: 'r-2', requesterTool: null }]);
    expect(responses.map((relay) => 'requesterTool' in relay)).toEqual([false, false]);
  });
});

describe('Issue #4538: the relay routes answer no requesterTool', () => {
  it('POST /api/relays: the created relay has the stored keys but requesterTool', async () => {
    const relay = await createThroughRoute();
    expect('requesterTool' in relay).toBe(false);
    expect(Object.keys(relay).sort()).toEqual(storedKeysWithoutRecord(relay.id as string));
  });

  it('GET /api/relays/:id: no requesterTool, lastDeliveryBlock as before', async () => {
    const created = await createThroughRoute();
    const { GET } = await import('@/app/api/relays/[relayId]/route');
    const response = await GET(new Request('http://localhost') as unknown as NextRequest, params(created.id as string));
    expect(response.status).toBe(200);
    const relay = ((await response.json()) as { relay: Record<string, unknown> }).relay;
    expect('requesterTool' in relay).toBe(false);
    expect(Object.keys(relay).sort()).toEqual(storedKeysWithoutRecord(created.id as string, ['lastDeliveryBlock']));
  });

  it('GET /api/relays: no relay of the list carries requesterTool', async () => {
    const created = await createThroughRoute();
    const { GET } = await import('@/app/api/relays/route');
    const response = await GET(
      new Request('http://localhost/api/relays?worktree=wt-c&instance=reg-9') as unknown as NextRequest
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, Array<Record<string, unknown>>>;
    const listed = [...body.owed, ...body.awaiting, ...body.open, ...body.held, ...body.closedBlocked];
    expect(listed.map((relay) => relay.id)).toContain(created.id);
    for (const relay of listed) expect('requesterTool' in relay).toBe(false);
  });

  it('POST /api/relays/:id/cancel: the cancelled relay has no requesterTool', async () => {
    const created = await createThroughRoute();
    const { POST } = await import('@/app/api/relays/[relayId]/cancel/route');
    const response = await POST(new Request('http://localhost') as unknown as NextRequest, params(created.id as string));
    expect(response.status).toBe(200);
    const relay = ((await response.json()) as { relay: Record<string, unknown> }).relay;
    expect(relay.state).toBe('cancelled');
    expect('requesterTool' in relay).toBe(false);
    expect(Object.keys(relay).sort()).toEqual(storedKeysWithoutRecord(created.id as string));
  });
});
