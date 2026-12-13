/**
 * The vocabulary of a session-to-session relay (Issue #2377).
 *
 * Kept in its own module because both halves of the process read it — the
 * server modules that create, deliver and expire a relay, and the browser hook
 * that draws the badges — and neither may pull the other's graph in. Nothing
 * here touches a database, a socket or a DOM.
 *
 * @module lib/relay/types
 */

import type { CLIToolType } from '@/lib/cli-tools/types';

/**
 * Where a relay row stands.
 *
 *  - `pending`   — B has not finished the turn A is waiting on.
 *  - `prompt`    — B stopped on a confirmation, and a notice to A was QUEUED
 *                  (Issue #4105: the state is set when the notice is stashed,
 *                  not when it reaches A — whether it went out is read from
 *                  `pendingKind` / {@link SessionRelay.lastDeliveryBlock}).
 *                  Still open: answering the prompt lets B finish and the reply
 *                  is delivered from this state.
 *  - `delivered` — B's reply reached A's composer. Terminal.
 *  - `expired`   — the deadline passed with nothing delivered. Terminal.
 *  - `cancelled` — somebody withdrew it (`commandmate relays cancel`). Terminal.
 */
export type RelayState = 'pending' | 'delivered' | 'prompt' | 'expired' | 'cancelled';

/** The states from which a relay can still produce a delivery. */
export const OPEN_RELAY_STATES: readonly RelayState[] = ['pending', 'prompt'];

/** Whether this state can still produce a delivery. */
export function isOpenRelayState(state: RelayState): boolean {
  return OPEN_RELAY_STATES.includes(state);
}

/** One end of a relay: a worktree plus the agent instance inside it. */
export interface RelayEndpoint {
  worktreeId: string;
  /** Resolved instance id. The primary instance's id IS its tool id (#868). */
  instanceId: string;
}

/**
 * What a decided-but-undelivered payload is.
 *
 *  - `reply`   — B's finished answer.
 *  - `prompt`  — B is waiting on a confirmation; the notice describes it.
 *  - `expired` — the one-line notice that the relay ran out of time.
 */
export type RelayPendingKind = 'reply' | 'prompt' | 'expired';

/**
 * How a relay is tied to the send that asked for it (Issue #3957).
 *
 *  - `legacy` — opened by an older CLI or a bare `POST /api/relays`: delivered
 *               from the first reply after `createdAt`, as before.
 *  - `bound`  — opened with `bind: true`; the send API reserves it and records
 *               where the send's input began, and only that send can settle it.
 */
export type RelayBindMode = 'legacy' | 'bound';

/**
 * Where a bound relay's send stands (Issue #3957). Null for a legacy relay.
 *
 *  - `awaiting`      — the relay exists; no key has been typed for it.
 *  - `input_started` — the boundary was recorded; the body is going in.
 *  - `sent`          — the send was confirmed. Only now can a reply be taken.
 *  - `failed`        — the send did not happen; nothing will be delivered.
 *  - `unknown`       — whether it happened cannot be said; held, with a reason.
 */
export type RelaySendState = 'awaiting' | 'input_started' | 'sent' | 'failed' | 'unknown';

/** Where the boundary was taken: right before the first key, or right before an HTTP dispatch. */
export type RelayBoundaryKind = 'input_start' | 'dispatch';

/**
 * Whether the observation made at the boundary still describes the session.
 *
 *  - `valid`        — the boundary and the turn reading both hold.
 *  - `invalid`      — the session (or the server) changed underneath; held.
 *  - `turn_unknown` — the boundary holds, the turn state was never known.
 */
export type RelayObsState = 'valid' | 'invalid' | 'turn_unknown';

/**
 * What the delivery could prove about sharing a turn with another request.
 *
 * A direction is named only when it was DETECTED: `later` = a turn was already
 * open when this request's input began; `earlier` = another input arrived after
 * this one and before the reply; `both`; `none` = neither (and `later` was
 * ruled out); `unknown` = could not be told. Unknown is never shown as none.
 */
export type RelayOverlap = 'none' | 'later' | 'earlier' | 'both' | 'unknown';

/**
 * Where the delivery of the payload in the pending slot stands (Issue #4064).
 * Absent (no hold) while it is queued.
 *
 *  - `attempting` — a delivery took it and is typing it into A's composer. Left
 *                   behind by a server that stopped mid-send, it becomes
 *                   `uncertain` at the next boot.
 *  - `uncertain`  — whether it reached A is not known (`indeterminate`, a throw
 *                   after `sent`, a throw before any state, or a restart
 *                   mid-send). Never sent again automatically: look at A's
 *                   pane first. The relay's later deliveries wait behind it.
 */
export type RelayDeliveryState = 'attempting' | 'uncertain';

/**
 * The `capture` that shows the requester's pane — where a held relay payload
 * went (Issue #4064). The exact instance, so an alias or a worktree default
 * cannot point at another pane.
 */
export function relayRequesterPaneCommand(requester: RelayEndpoint): string {
  return `commandmate capture ${requester.worktreeId} --instance ${requester.instanceId} --pane`;
}

/**
 * What `POST /api/relays/:id/resolve` does to an `uncertain` hold (Issue #4082).
 *
 *  - `confirm` — the payload reached the requester: recorded as delivered.
 *  - `retry`   — it did not: queued again, sent once by the next delivery that
 *                takes it (readiness, ownership and the input lock as usual).
 *  - `discard` — drop it without sending.
 *
 * `confirm` and `discard` type nothing.
 */
export type RelayHoldAction = 'confirm' | 'retry' | 'discard';

/** Every {@link RelayHoldAction}, for validation. */
export const RELAY_HOLD_ACTIONS: readonly RelayHoldAction[] = ['confirm', 'retry', 'discard'];

/** A payload whose delivery was taken and has not been recorded as done (Issue #4064). */
export interface RelayDeliveryHold {
  state: RelayDeliveryState;
  /** The held payload's id. */
  payloadId: string | null;
  /**
   * The delivery attempt that took it (Issue #4082): what a resolve names, so
   * an operation read off an older screen — before a retry made a new attempt
   * — is refused. Not the send binding's `bind_attempt_id`. Null only on a row
   * that never recorded one; such a hold cannot be resolved.
   */
  attemptId: string | null;
  /** What the held payload is; null if the slot was emptied meanwhile. */
  kind: RelayPendingKind | null;
  /** Why it is held (a send-attempt reason, `send-threw`, `server-restarted`, …). */
  reason: string | null;
  /** Epoch ms of the last change. */
  at: number | null;
  /** The requester's exact pane to look at before doing anything else. */
  checkCommand: string;
}

/**
 * Why the last delivery attempt of a payload stopped before typing anything
 * (Issue #4105). The requester A's side only — never B's dialog, which is the
 * relay's `prompt` state.
 *
 *  - `prompt_waiting`  — A's pane showed a confirmation; the send path refused
 *                        to type into it (nothing was typed).
 *  - `generating`      — A was mid-turn.
 *  - `session_stopped` — A's session was not running.
 *  - `foreign_session` — A's session name belongs to another server.
 */
export type RelayDeliveryBlockReason =
  | 'prompt_waiting'
  | 'generating'
  | 'session_stopped'
  | 'foreign_session';

/**
 * What the LAST delivery attempt of the payload now in the slot ran into
 * (Issue #4105). An observation, not a current state: `observedAt` is when the
 * attempt saw it, and a dialog closed since is only reflected by the next
 * attempt (the pump runs every 15 s). Kept in the server process only — never
 * written to the database — so a restart forgets it.
 *
 * Deliberately not called a "hold": `held` / `heldCount` / `holdReason` /
 * `deliveryHold` are the ledger's own axes and this is not added to any of them.
 */
export interface RelayLastDeliveryBlock {
  reason: RelayDeliveryBlockReason;
  /** The payload the attempt was for — the one in the slot now. */
  kind: RelayPendingKind;
  payloadId: string | null;
  /** Epoch ms of the attempt that observed it. */
  observedAt: number;
}

/** A relay ledger row, as every reader sees it. */
export interface SessionRelay {
  id: string;
  /** The session that asked, and is owed the answer. */
  from: RelayEndpoint;
  /** The session that was asked. */
  to: RelayEndpoint;
  state: RelayState;
  /** Chain depth; 1 for a relay nothing relayed into. */
  hops: number;
  /** `relay:<id>` once the reply has been delivered, else null. */
  sentRequestId: string | null;
  /** A payload decided but not yet delivered, or null. */
  pendingKind: RelayPendingKind | null;
  /** Epoch ms. */
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  deliveredAt: number | null;
  /** Issue #3957: `legacy` for every row an older CLI opened. */
  bindMode: RelayBindMode;
  /** Issue #3957: null for a legacy relay. */
  sendState: RelaySendState | null;
  /** Issue #3957: the delivery's lower bound (epoch ms), once recorded. */
  inputBoundaryAt: number | null;
  boundaryKind: RelayBoundaryKind | null;
  /** Issue #3957: whether a turn was open at the boundary; null = not known. */
  turnOpenAtSend: boolean | null;
  obsState: RelayObsState | null;
  /** Issue #3957: why the relay is held (`send_unknown`, `generation_changed`, …). */
  holdReason: string | null;
  /** Issue #3957: the decided reply's overlap, once one was decided. */
  overlap: RelayOverlap | null;
  /** Issue #4064: the payload whose delivery is under way or not known; null when none. */
  deliveryHold: RelayDeliveryHold | null;
  /**
   * Issue #4538: the requester's (`from` end's) tool as its roster row named it
   * when the relay was opened; null when the open did not resolve it from the
   * roster (an ad-hoc id, a failed read) and for every row opened before v74.
   * Written once, never updated. A delivery whose requester no longer resolves
   * from the roster and resolves to another tool is held (`roster-row-gone`).
   * Not in the HTTP answers (`toRelayResponse` in `relay-response.ts`).
   */
  requesterTool: CLIToolType | null;
  /**
   * Issue #4105: only on the relay APIs' answers (`GET /api/relays`,
   * `GET /api/relays/:id`). `null` = this server process has no observation
   * for the payload now in the slot (none attempted yet, attempted and not
   * stopped, restarted, payload replaced, or under a delivery hold) — which
   * is NOT "deliverable". Absent (undefined) = the row was not read through
   * those APIs, or the server is older.
   */
  lastDeliveryBlock?: RelayLastDeliveryBlock | null;
}

/** The v62 fields of a row with no binding, as a legacy relay reads (Issue #3957), no delivery hold (#4064) and no recorded requester tool (#4538). */
export const LEGACY_RELAY_BINDING_FIELDS: Pick<
  SessionRelay,
  | 'bindMode'
  | 'sendState'
  | 'inputBoundaryAt'
  | 'boundaryKind'
  | 'turnOpenAtSend'
  | 'obsState'
  | 'holdReason'
  | 'overlap'
  | 'deliveryHold'
  | 'requesterTool'
> = {
  bindMode: 'legacy',
  sendState: null,
  inputBoundaryAt: null,
  boundaryKind: null,
  turnOpenAtSend: null,
  obsState: null,
  holdReason: null,
  overlap: null,
  deliveryHold: null,
  requesterTool: null,
};

/**
 * The relays that concern one session, as the badges read them.
 *
 * `owed` are relays this session must answer (it is the `to` end); `awaiting`
 * are relays it is waiting on (it is the `from` end). Open states only — a
 * delivered relay is history, not a badge.
 */
export interface SessionRelaySummary {
  owed: SessionRelay[];
  awaiting: SessionRelay[];
}

/** Aggregate counts, for `task show` / `report metrics`. */
export interface RelayCounts {
  pending: number;
  delivered: number;
  prompt: number;
  expired: number;
  cancelled: number;
}

/** An empty {@link RelayCounts}. */
export function emptyRelayCounts(): RelayCounts {
  return { pending: 0, delivered: 0, prompt: 0, expired: 0, cancelled: 0 };
}
