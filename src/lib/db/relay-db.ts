/**
 * The relay ledger's CRUD (Issue #2377, table from migration v60).
 *
 * Every state change a relay can undergo is a statement in this file, and each
 * one that must happen at most once is written as a GUARDED update that reports
 * whether it won. That is not a style choice: the turn's end is judged by two
 * independent producers (the Stop hook and the poller) and the delivery pump can
 * be re-entered by a timer while a first pass is still awaiting a send, so
 * "read, decide, write" would deliver some replies twice. `better-sqlite3` is
 * synchronous, so a single `UPDATE … WHERE <precondition>` plus `changes === 1`
 * is a compare-and-set with no window in it.
 *
 * Shapes come from `@/lib/relay/types`, which knows nothing about SQL — the
 * browser hook reads the same interfaces.
 *
 * @module lib/db/relay-db
 */

import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import type {
  RelayBindMode,
  RelayEndpoint,
  RelaySendState,
  SessionRelay,
  SessionRelaySummary,
} from '@/lib/relay/types';
import { OPEN_RELAY_STATES } from '@/lib/relay/types';
import {
  KEEP_HELD_PAYLOAD_SET,
  mapRelay,
  OPEN_STATE_PLACEHOLDERS,
  RELAY_COLUMNS,
  type SessionRelayRow,
} from '@/lib/db/relay-bind-db';
import { LIVE_RELAY_SQL } from '@/lib/db/relay-bind-db-base';
import { getAgentInstance } from '@/lib/db/agent-instances-db';
import { isCliToolType, type CLIToolType } from '@/lib/cli-tools/types';

// Issue #3995: the send binding and the pending slots live in `relay-bind-db`;
// re-exported so every caller (and every `vi.mock`) keeps this module's surface.
export {
  appendRelayHeldCandidate,
  claimRelayPayloadDelivery,
  clearRelayHeldCandidates,
  clearRelayPending,
  clearRelayPendingReply,
  clearRelayPendingReplyUnlessHeld,
  completeRelayPayloadDelivery,
  countHeldRelays,
  completeRelayPromptDelivery,
  explainRelayBindRefusal,
  failOrphanedRelayBind,
  getRelayBinding,
  getRelayPendingPayload,
  holdRelayPayloadDelivery,
  isCurrentRelayPayloadAttempt,
  listDeliverableRelayPayloads,
  listOpenBoundRelays,
  listRelaysWithDeliveryHold,
  listRelaysWithPendingPayload,
  promoteRelayPendingReply,
  recordRelayInputBoundary,
  recoverInterruptedRelayDeliveries,
  recoverInterruptedRelayDeliveryRefs,
  releaseRelayPayloadDelivery,
  RELAY_DELIVERY_SERVER_RESTARTED,
  replaceRelayPromptWithPendingReply,
  replaceRelayPromptWithReply,
  reserveRelayBind,
  setRelayHold,
  setRelayPendingReply,
  settleRelaySendState,
  stashRelayPayload,
  type ClaimRelayPayloadDeliveryInput,
  type RecordRelayInputBoundaryInput,
  type RelayBinding,
  type RelayBindRefusal,
  type RelayHeldCandidate,
  type RelayPayloadAttemptRef,
  type RelayPendingReply,
  type RelayWithPendingPayload,
  type ReserveRelayBindInput,
  type SettleRelaySendStateInput,
  type StashRelayPayloadOptions,
} from '@/lib/db/relay-bind-db';

// Issue #4096: split out of this file; re-exported so every caller (and every
// `vi.mock`) keeps this module's surface.
export { getRelayById } from '@/lib/db/relay-db-base';
export {
  completeRelayReplyDelivery,
  markRelayDelivered,
  type RelayReplyDeliveryInput,
  type RelayReplyDeliveryResult,
} from '@/lib/db/relay-db-delivery';
export {
  resolveRelayDeliveryHold,
  type RelayHoldRefusal,
  type ResolveRelayDeliveryHoldInput,
  type ResolveRelayDeliveryHoldResult,
} from '@/lib/db/relay-db-hold';
export { countRelays, type RelayCountFilter } from '@/lib/db/relay-db-count';

/** What {@link createRelay} needs. Everything else is derived here. */
export interface CreateRelayInput {
  from: RelayEndpoint;
  to: RelayEndpoint;
  /** Chain depth; the caller computed it from the triggering message. */
  hops: number;
  /** Epoch ms after which the relay is swept. */
  expiresAt: number;
  /** Epoch ms; injectable so a suite does not race the wall clock. */
  now?: number;
  /** Issue #3957: `bound` when the caller will pass the relay id to the send. */
  bindMode?: RelayBindMode;
}

/**
 * Issue #4538: the requester's tool to record on a new relay — its roster row's
 * tool when the shared resolver would name it from the roster (`resolvedBy ===
 * 'roster'`), else null (an ad-hoc id, a failed read, and so the resolver's
 * fallback too). Read from the roster here, never taken from the caller's input.
 *
 * The roster stage is the resolver's first (`resolveSessionTarget`: a row whose
 * tool is a tool ID), so it is read here as that stage reads it rather than
 * through `lib/relay/relay-session-ref`: the ledger module must not reach the
 * relay service (`brief-no-generation-4223`'s import guard).
 */
function rosterRequesterTool(db: Database.Database, from: RelayEndpoint): CLIToolType | null {
  try {
    const row = getAgentInstance(db, from.worktreeId, from.instanceId);
    return row && isCliToolType(row.cliTool) ? row.cliTool : null;
  } catch {
    return null;
  }
}

/**
 * Insert a new `pending` relay and hand it back.
 *
 * Issue #4538: `requester_tool` is written here, once, from the roster as it
 * stands at the open (see {@link rosterRequesterTool}); no statement updates it.
 */
export function createRelay(db: Database.Database, input: CreateRelayInput): SessionRelay {
  const id = randomUUID();
  const now = input.now ?? Date.now();
  const bindMode: RelayBindMode = input.bindMode ?? 'legacy';
  // A legacy row carries no send state at all: NULL, never a pretended `sent`.
  const sendState: RelaySendState | null = bindMode === 'bound' ? 'awaiting' : null;
  const requesterTool = rosterRequesterTool(db, input.from);

  db.prepare(`
    INSERT INTO session_relays
      (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id,
       state, hops, sent_request_id, pending_kind, pending_body, prompt_signature,
       created_at, updated_at, expires_at, delivered_at, bind_mode, send_state,
       requester_tool)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, ?, ?, ?)
  `).run(
    id,
    input.from.worktreeId,
    input.from.instanceId,
    input.to.worktreeId,
    input.to.instanceId,
    input.hops,
    now,
    now,
    input.expiresAt,
    bindMode,
    sendState,
    requesterTool
  );

  return {
    id,
    from: { ...input.from },
    to: { ...input.to },
    state: 'pending',
    hops: input.hops,
    sentRequestId: null,
    pendingKind: null,
    createdAt: now,
    updatedAt: now,
    expiresAt: input.expiresAt,
    deliveredAt: null,
    bindMode,
    sendState,
    inputBoundaryAt: null,
    boundaryKind: null,
    turnOpenAtSend: null,
    obsState: null,
    holdReason: null,
    overlap: null,
    deliveryHold: null,
    requesterTool,
  };
}

/** Every still-open relay this session must answer (it is the `to` end). */
export function listOpenRelaysTo(
  db: Database.Database,
  endpoint: RelayEndpoint
): SessionRelay[] {
  const rows = db
    .prepare(`
      SELECT ${RELAY_COLUMNS} FROM session_relays
      WHERE to_worktree_id = ? AND to_instance_id = ?
        AND state IN (${OPEN_STATE_PLACEHOLDERS}) AND ${LIVE_RELAY_SQL}
      ORDER BY created_at ASC
    `)
    .all(endpoint.worktreeId, endpoint.instanceId, ...OPEN_RELAY_STATES) as SessionRelayRow[];
  return rows.map(mapRelay);
}

/** Every still-open relay this session is waiting on (it is the `from` end). */
export function listOpenRelaysFrom(
  db: Database.Database,
  endpoint: RelayEndpoint
): SessionRelay[] {
  const rows = db
    .prepare(`
      SELECT ${RELAY_COLUMNS} FROM session_relays
      WHERE from_worktree_id = ? AND from_instance_id = ?
        AND state IN (${OPEN_STATE_PLACEHOLDERS}) AND ${LIVE_RELAY_SQL}
      ORDER BY created_at ASC
    `)
    .all(endpoint.worktreeId, endpoint.instanceId, ...OPEN_RELAY_STATES) as SessionRelayRow[];
  return rows.map(mapRelay);
}

/** Both halves of {@link SessionRelaySummary} in one call. */
export function getSessionRelaySummary(
  db: Database.Database,
  endpoint: RelayEndpoint
): SessionRelaySummary {
  return {
    owed: listOpenRelaysTo(db, endpoint),
    awaiting: listOpenRelaysFrom(db, endpoint),
  };
}

/** Every open relay in a worktree, whichever end it belongs to. */
export function listOpenRelaysForWorktree(
  db: Database.Database,
  worktreeId: string
): SessionRelay[] {
  const rows = db
    .prepare(`
      SELECT ${RELAY_COLUMNS} FROM session_relays
      WHERE (from_worktree_id = ? OR to_worktree_id = ?)
        AND state IN (${OPEN_STATE_PLACEHOLDERS}) AND ${LIVE_RELAY_SQL}
      ORDER BY created_at ASC
    `)
    .all(worktreeId, worktreeId, ...OPEN_RELAY_STATES) as SessionRelayRow[];
  return rows.map(mapRelay);
}

/**
 * How many open relays already run from `from` to `to`.
 *
 * The Issue's "a from→to pair must not sit at two pending relays at once": a
 * second standing instruction to the same session says nothing the first one
 * does not, and both would fire on the same finished turn.
 */
export function countOpenRelaysBetween(
  db: Database.Database,
  from: RelayEndpoint,
  to: RelayEndpoint
): number {
  const row = db
    .prepare(`
      SELECT COUNT(*) AS n FROM session_relays
      WHERE from_worktree_id = ? AND from_instance_id = ?
        AND to_worktree_id = ? AND to_instance_id = ?
        AND state IN (${OPEN_STATE_PLACEHOLDERS}) AND ${LIVE_RELAY_SQL}
    `)
    .get(
      from.worktreeId,
      from.instanceId,
      to.worktreeId,
      to.instanceId,
      ...OPEN_RELAY_STATES
    ) as { n: number };
  return row.n;
}

/**
 * Note that A is being told B is waiting on a confirmation.
 *
 * Leaves the relay OPEN — `prompt` is an open state, so answering the dialog
 * lets B finish and the reply is stashed and delivered from here — and leaves
 * any stashed payload alone: this records the DECISION to notify, while
 * `clearRelayPending` records that the notice went out. `prompt_signature` is
 * what stops a twenty-minute wait from producing a notice on every poll.
 */
export function markRelayPromptNotified(
  db: Database.Database,
  id: string,
  signature: string,
  now = Date.now()
): void {
  db.prepare(`
    UPDATE session_relays
    SET state = 'prompt', prompt_signature = ?, updated_at = ?
    WHERE id = ?
  `).run(signature, now, id);
}

/** The confirmation notice already sent for this relay, or null. */
export function getRelayPromptSignature(
  db: Database.Database,
  id: string
): string | null {
  const row = db
    .prepare(`SELECT prompt_signature FROM session_relays WHERE id = ? AND ${LIVE_RELAY_SQL}`)
    .get(id) as { prompt_signature: string | null } | undefined;
  return row?.prompt_signature ?? null;
}

/**
 * Close the relay as expired, exactly once.
 *
 * The once-ness is the point: the Issue asks for ONE line of notice, and the
 * state transition is what the notice is written from.
 *
 * @returns Whether this call is the one that expired it
 */
export function markRelayExpired(
  db: Database.Database,
  id: string,
  now = Date.now()
): boolean {
  const result = db
    .prepare(`
      UPDATE session_relays
      SET state = 'expired', updated_at = ?
      WHERE id = ? AND state IN (${OPEN_STATE_PLACEHOLDERS})
    `)
    .run(now, id, ...OPEN_RELAY_STATES);
  return result.changes === 1;
}

/** Every open relay whose deadline has passed. */
export function listExpiredOpenRelays(
  db: Database.Database,
  now = Date.now()
): SessionRelay[] {
  const rows = db
    .prepare(`
      SELECT ${RELAY_COLUMNS} FROM session_relays
      WHERE state IN (${OPEN_STATE_PLACEHOLDERS}) AND expires_at <= ? AND ${LIVE_RELAY_SQL}
      ORDER BY expires_at ASC
    `)
    .all(...OPEN_RELAY_STATES, now) as SessionRelayRow[];
  return rows.map(mapRelay);
}

/**
 * Closed relays whose payload is still waiting to be typed into the requester
 * (Issue #4193): in practice the expiry notice (`pending_kind = 'expired'`),
 * which outlives the relay it closes. Not under a delivery hold (those are
 * listed by `listRelaysWithDeliveryHold`), oldest first.
 *
 * Scoped by the REQUESTER (`from`) — the payload is going to it: with an
 * endpoint, that session; with a worktree only, that worktree's sessions.
 * Read-only, and not one of the counts.
 */
export function listClosedRelaysWithPendingPayload(
  db: Database.Database,
  scope: { worktreeId?: string; requester?: RelayEndpoint } = {}
): SessionRelay[] {
  const clauses = [
    `state NOT IN (${OPEN_STATE_PLACEHOLDERS})`,
    'pending_kind IS NOT NULL',
    'delivery_state IS NULL',
    LIVE_RELAY_SQL,
  ];
  const params: string[] = [...OPEN_RELAY_STATES];
  if (scope.requester) {
    clauses.push('from_worktree_id = ? AND from_instance_id = ?');
    params.push(scope.requester.worktreeId, scope.requester.instanceId);
  } else if (scope.worktreeId) {
    clauses.push('from_worktree_id = ?');
    params.push(scope.worktreeId);
  }
  const rows = db
    .prepare(`
      SELECT ${RELAY_COLUMNS} FROM session_relays
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at ASC
    `)
    .all(...params) as SessionRelayRow[];
  return rows.map(mapRelay);
}

/**
 * Withdraw a relay. Returns false when it was already closed or absent.
 *
 * Issue #4064: stops later deliveries only. A payload under a delivery hold
 * (it may already be in A's composer) keeps its body, id and reason.
 */
export function cancelRelay(
  db: Database.Database,
  id: string,
  now = Date.now()
): boolean {
  const result = db
    .prepare(`
      UPDATE session_relays
      SET state = 'cancelled', ${KEEP_HELD_PAYLOAD_SET},
          pending_reply = NULL, updated_at = ?
      WHERE id = ? AND state IN (${OPEN_STATE_PLACEHOLDERS})
    `)
    .run(now, id, ...OPEN_RELAY_STATES);
  return result.changes === 1;
}
