/**
 * Issue #4490 PR1 — a relay whose end was deleted is never delivered again
 * (design `design-4490-pr1-v4.md` §4・§4b, invariants I6・I14).
 *
 * For each end (from gone / to gone) × each payload state the relay can be in
 * at the delete, the delivery machinery runs as it does in production — the
 * pump, the maintenance tick, the expiry sweep, the startup recovery — then the
 * worktree is re-created under the same ID and it all runs again. Expected:
 * no send at all, and the relay row is exactly as the delete left it.
 *
 * Negative control per case: the same relay, not deleted, is observably acted
 * on by the same calls (sent, recovered, or listed as held).
 *
 * I6: a delete that lands between the pump's read and its write (inside the
 * send) leaves the row as the delete left it.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { openMigratedFileDb } from '../../helpers/migrated-file-db';
import {
  createRelay,
  listRelaysWithDeliveryHold,
  recoverInterruptedRelayDeliveryRefs,
  stashRelayPayload,
} from '@/lib/db/relay-db';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';
import { resetRelayServerBootId } from '@/lib/relay/relay-boot';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const A = { worktreeId: 'wt-a', instanceId: 'claude' };
const B = { worktreeId: 'wt-b', instanceId: 'codex' };
const TOOL: Record<string, string> = { 'wt-a': 'claude', 'wt-b': 'codex' };

let dir: string;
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

const { pumpRelayDeliveries, resetRelayDeliveryState, runRelayMaintenanceTick, sweepExpiredRelays } = await import(
  '@/lib/relay/relay-delivery'
);

const OK = { ok: true, message: { id: 'm1' } };

function insertWorktree(id: string): void {
  db.prepare(`INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
    id,
    id,
    `/tmp/cm-4490-${id}`,
    TOOL[id],
    NOW
  );
}

/** The payload state a relay is in when its end is deleted. */
const STATES = ['reply', 'prompt', 'expiry-due', 'expired-notice', 'attempting', 'uncertain'] as const;
type RelayCase = (typeof STATES)[number];

function relayIn(state: RelayCase): string {
  if (state === 'expiry-due' || state === 'expired-notice') {
    const relay = createRelay(db, { from: A, to: B, hops: 1, expiresAt: NOW - 1, now: NOW - DAY });
    if (state === 'expired-notice') expect(sweepExpiredRelays(db, NOW)).toBe(1);
    return relay.id;
  }
  const relay = createRelay(db, { from: A, to: B, hops: 1, expiresAt: NOW + DAY, now: NOW });
  expect(stashRelayPayload(db, relay.id, state === 'prompt' ? 'prompt' : 'reply', `[from Codex] ${state}`, NOW)).toBe(true);
  if (state === 'attempting' || state === 'uncertain') {
    db.prepare(
      `UPDATE session_relays
          SET delivery_state = ?, delivery_attempt_id = 'att-1', delivery_owner = 'previous-boot',
              delivery_reason = ?, delivery_at = ?
        WHERE id = ?`
    ).run(state, state === 'uncertain' ? 'send-error' : null, NOW, relay.id);
  }
  return relay.id;
}

function relayImage(): unknown[] {
  return db.prepare('SELECT rowid AS __rowid, * FROM session_relays ORDER BY rowid').all();
}

/** Everything that acts on a relay, in production order. Returns what it observed. */
async function runMachinery(): Promise<{ recovered: number; held: number }> {
  resetRelayDeliveryState();
  resetRelayServerBootId();
  const recovered = recoverInterruptedRelayDeliveryRefs(db, 'this-boot', NOW + 1).length;
  await pumpRelayDeliveries();
  await runRelayMaintenanceTick();
  sweepExpiredRelays(db, NOW + 2 * DAY);
  await pumpRelayDeliveries();
  return { recovered, held: listRelaysWithDeliveryHold(db).length };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4490-relay-'));
  db = openMigratedFileDb(path.join(dir, 'cm.db'), { foreignKeys: true });
  insertWorktree('wt-a');
  insertWorktree('wt-b');
  resetRelayDeliveryState();
  resetRelayServerBootId();
  sendUserMessage.mockReset();
  sendUserMessage.mockResolvedValue(OK);
  findRelayHoldReason.mockReset();
  findRelayHoldReason.mockResolvedValue(null);
});

afterEach(() => {
  resetRelayDeliveryState();
  resetRelayServerBootId();
  if (db.open) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('#4490 I14: a relay with a deleted end is not delivered, recovered or rewritten', () => {
  const cases = (['wt-a', 'wt-b'] as const).flatMap((gone) => STATES.map((state) => [gone, state] as const));

  it.each(cases)('%s gone, payload %s: 0 sends, the row as the delete left it, also after re-create', async (gone, state) => {
    const relayId = relayIn(state);
    deleteWorktreesByIds(db, [gone]);
    const afterDelete = relayImage();
    const row = db.prepare('SELECT state, from_worktree_id, to_worktree_id FROM session_relays WHERE id = ?').get(relayId) as {
      from_worktree_id: string;
      to_worktree_id: string;
    };
    expect(gone === 'wt-a' ? row.from_worktree_id : row.to_worktree_id).toMatch(/^archived:/);

    const first = await runMachinery();
    insertWorktree(gone);
    const second = await runMachinery();

    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(first).toEqual({ recovered: 0, held: 0 });
    expect(second).toEqual({ recovered: 0, held: 0 });
    expect(relayImage()).toEqual(afterDelete);
  });

  it.each(STATES)('negative control: payload %s on live ends is acted on by the same calls', async (state) => {
    relayIn(state);
    const observed = await runMachinery();
    const acted =
      sendUserMessage.mock.calls.length > 0 || observed.recovered > 0 || observed.held > 0;
    expect(acted).toBe(true);
  });
});

describe('#4490 I6: a delete between the pump reading the relay and writing its outcome', () => {
  it.each(['wt-a', 'wt-b'] as const)('%s deleted during the send: the outcome write is not applied', async (gone) => {
    relayIn('reply');
    let afterDelete: unknown[] | null = null;
    sendUserMessage.mockImplementation(async () => {
      deleteWorktreesByIds(db, [gone]);
      afterDelete = relayImage();
      return OK;
    });

    await pumpRelayDeliveries();

    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(afterDelete).not.toBeNull();
    expect(relayImage()).toEqual(afterDelete);
    // and nothing more is sent for it afterwards
    sendUserMessage.mockReset();
    sendUserMessage.mockResolvedValue(OK);
    await runMachinery();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });
});
