/**
 * Issue #4538 S11: the reply of a relay is typed into the requester the delivery resolves, or held,
 * by the roster at the delivery × what the relay row records × what ran before (a held pump, a server
 * restart). The table is the direct product (defineTableTest; oracle
 * `./relay-requester-table-4538.oracle`, which names the writer of the record).
 *
 * Each row is the real pump → the real delivery → the real ledger (a migrated `:memory:` DB; no file
 * is opened). The record is set on the row with SQL after the open, so every value it may hold is
 * read (a pre-v74 row's NULL included). Fake: the send (`sendUserMessage`), the requester's readiness
 * (`findRelayHoldReason`, held once for the `held` / `restarted` histories), the socket broadcast.
 * A restart is `resetRelayDeliveryState()` (every in-memory state of the delivery forgotten).
 *
 * Red before the fix (the record was in memory): `removed` × `other` × `none` / `restarted` — the
 * reply was typed into the worktree's claude. (Before v74 the column does not exist, so every row's
 * setup fails there.)
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { defineTableTest } from '@tests/helpers/table-test';
import { runMigrations } from '@/lib/db/db-migrations';
import { createRelay, getRelayPendingPayload, stashRelayPayload } from '@/lib/db/relay-db';
import type { RelayEndpoint } from '@/lib/relay/types';
import {
  expectedObservation,
  HISTORIES,
  RECORD_STATES,
  recordedTool,
  REGISTERED_TOOL,
  RETOOLED_TOOL,
  ROSTER_STATES,
  WORKTREE_TOOL,
  type History,
  type Observation,
  type RecordState,
  type RosterState,
  type Tool,
} from './relay-requester-table-4538.oracle';

let db: Database.Database;

const sendUserMessage = vi.fn();
const findRelayHoldReason = vi.fn();

vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessage(...args),
}));
vi.mock('@/lib/relay/relay-readiness', () => ({
  findRelayHoldReason: (...args: unknown[]) => findRelayHoldReason(...args),
}));

const { pumpRelayDeliveries, resetRelayDeliveryState } = await import('@/lib/relay/relay-delivery');

const NOW = Date.now();
const DAY_MS = 24 * 60 * 60 * 1000;
const REQUESTER: RelayEndpoint = { worktreeId: 'wt-c', instanceId: 'reg-9' };
const WORKER: RelayEndpoint = { worktreeId: 'wt-b', instanceId: 'codex' };

function insertWorktree(id: string, cliToolId: string): void {
  db.prepare(`INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
    id, id, `/cm-4538/${id}`, cliToolId, NOW,
  );
}

function addRosterInstance(endpoint: RelayEndpoint, cliToolId: string): void {
  db.prepare(
    `INSERT INTO agent_instances (worktree_id, instance_id, cli_tool_id, alias, sort_order, created_at) VALUES (?, ?, ?, '', 0, ?)`,
  ).run(endpoint.worktreeId, endpoint.instanceId, cliToolId, NOW);
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  insertWorktree('wt-c', WORKTREE_TOOL);
  insertWorktree('wt-b', 'codex');
  resetRelayDeliveryState();
  sendUserMessage.mockReset();
  sendUserMessage.mockResolvedValue({ ok: true, message: { id: 'm1' } });
  findRelayHoldReason.mockReset();
  findRelayHoldReason.mockResolvedValue(null);
  vi.stubEnv('CM_ANTIGRAVITY_USAGE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRelayDeliveryState();
  db.close();
});

async function run(row: Record<string, unknown>): Promise<Observation> {
  const roster = row.roster as RosterState;
  const record = row.record as RecordState;
  const history = row.history as History;

  // The open: a registered requester (codex) unless it is an ad-hoc id.
  if (roster !== 'adhoc') addRosterInstance(REQUESTER, REGISTERED_TOOL);
  const relay = createRelay(db, { from: REQUESTER, to: WORKER, hops: 1, expiresAt: NOW + DAY_MS, now: NOW });
  db.prepare('UPDATE session_relays SET requester_tool = ? WHERE id = ?').run(recordedTool(roster, record), relay.id);
  if (!stashRelayPayload(db, relay.id, 'reply', '[from B] done', NOW)) throw new Error('stash refused');

  // A first pump while the roster is as at the open, held by the requester's readiness.
  if (history !== 'none') {
    findRelayHoldReason.mockResolvedValueOnce('generating');
    await pumpRelayDeliveries();
    if (sendUserMessage.mock.calls.length > 0) throw new Error('the held pump sent');
  }
  if (history === 'restarted') resetRelayDeliveryState();

  // The roster changes.
  if (roster === 'removed') {
    db.prepare('DELETE FROM agent_instances WHERE worktree_id = ? AND instance_id = ?').run(
      REQUESTER.worktreeId, REQUESTER.instanceId,
    );
  } else if (roster === 'retooled') {
    db.prepare('UPDATE agent_instances SET cli_tool_id = ? WHERE worktree_id = ? AND instance_id = ?').run(
      RETOOLED_TOOL, REQUESTER.worktreeId, REQUESTER.instanceId,
    );
  }

  await pumpRelayDeliveries();
  return {
    sent: sendUserMessage.mock.calls.map((call) => (call[1] as { cliToolId: Tool }).cliToolId),
    pending: getRelayPendingPayload(db, relay.id) !== null,
  };
}

defineTableTest<Observation>({
  name: '[#4538 S11] the roster at the delivery × the recorded requester tool × a held pump / a restart before it',
  axes: {
    roster: { values: ROSTER_STATES, neutral: 'kept' },
    record: {
      values: RECORD_STATES,
      neutral: 'null',
      alike: [{ value: 'resolved', reason: 'a record naming the tool resolved now sends exactly as no record does (S9)' }],
    },
    history: {
      values: HISTORIES,
      neutral: 'none',
      alike: [
        { value: 'held', reason: 'the record is on the row: an earlier held pump adds nothing to remember (I6)' },
        { value: 'restarted', reason: 'the record is on the row: a restart forgets nothing it needs (window 1, S6)' },
      ],
    },
  },
  oracle: expectedObservation,
  run: (row) => run(row),
});
