/**
 * usePendingMessages hook (Issue #1121)
 *
 * Optimistic-UI layer for chat message sending. It merges client-side "pending"
 * messages into the server-fetched message array so a just-sent message renders
 * instantly (< 100ms) as a bubble at the end of the history — before the send
 * API resolves and long before the next poll returns it.
 *
 * Lifecycle of a pending message:
 *   sendOptimistic() → status 'sending' (bubble shown immediately)
 *     → server echo appears in `serverMessages` → reconciled (pending removed,
 *       real message takes over; never double-shown)
 *     → send API rejects OR timeout elapses → status 'error' (retry / discard)
 *     → …unless the app is offline, in which case it is parked as `queued`
 *       and resent when the server answers again (see Connectivity below)
 *
 * Reconciliation matches a pending to a server message by the send's keys, never by text: a user
 * message carrying one of the row's `operationKeys`, or the message id its 201 answered with. An
 * older message of the same text, or another seat's transcript, matches nothing; one server message
 * may end more than one row on screen.
 *
 * The reconcile computation is also applied inside the merge memo so a confirmed
 * message is hidden on the very render its server echo arrives (no flicker /
 * duplicate), independent of the pruning effect that trims hook state afterward.
 *
 * ## Connectivity (Issue #2503)
 *
 * A send that fails because the phone is in a tunnel is not a failed message —
 * it is a message that has not been sent yet. Given a `connectivity` input the
 * hook adds a third resting place between 'sending' and 'error':
 *
 *   offline  → the pending is *parked* (`queued: true`, status stays 'sending',
 *              so it reads as "on its way" rather than "failed") and its
 *              timeout stops counting — 30s of no network is not evidence the
 *              send is lost.
 *   reachable → each parked pending answered "not sent" is resent automatically,
 *              ONCE. A second failure lands on 'error', where the existing manual
 *              retry / discard take over. The budget is per message and is refilled
 *              by an explicit `retry()`, so recovery can never turn into a loop.
 *
 * `POST /send` is not idempotent, so the automatic resend is gated on positive
 * evidence that nothing arrived:
 *
 *   1. `onSent()` (the caller's refetch) is awaited *before* the resend, and the
 *      pending is dropped if the refreshed transcript holds its message (its key or id).
 *   2. Issue #4962: parking and resending are decided on the record of the row's latest attempt
 *      ({@link AttemptRecord}), written the moment its answer comes — not on the rendered row, which does
 *      not know an answer that came after it was drawn. Only an attempt answered "not sent" while offline
 *      goes out again ({@link mayResend}). One answered so just after the connection came back is failed,
 *      and the person retries it.
 *   3. An attempt still unanswered, or answered 201, only gets its clock back and is no longer parked: it
 *      ends as any other send does (its answer, its echo, or the clock).
 *
 * "Back online" is taken from #2501's `useConnectivity`, never from
 * `navigator.onLine === true` — see `isServerConfirmedReachable`.
 *
 * Issue #2535: "back" is a *standing* condition here, not a transition anyone
 * has to be watching at the right moment. The recovery edge below arms itself
 * from the queue as well as from the verdict, because the render in which the
 * connection is visibly down is not guaranteed to be committed — see the two
 * effects under "Issue #2503: connectivity".
 *
 * ## Unknown outcomes (Issue #4503)
 *
 * Given `isOutcomeUnknown` (the production surfaces pass {@link isSendOutcomeUnknown}), a rejection
 * that does not say "not sent" — `sendOutcome: 'unknown'`, a 5xx without `sendOutcome`, a request
 * that never completed — lands on `unknown`, not `error`: it is never parked for the offline
 * recovery and `retry()` sends it only with `{ confirmedResend: true }`. With
 * `holdInFlightOnTimeout` the clock running out while the request is still in flight leaves the
 * row waiting for the answer (`awaitingResponse`) instead of failing it. Omitted, both behave as
 * before #4503.
 *
 * Issue #4962 (with #4950): a row ends by its send's keys — a user message holding one of its
 * `operationKeys`, the message id its 201 answered with, or — for an `unknown` confirmed resend not yet
 * known to have arrived — every one of the first send's keys (`resendOf.operationKeys`). Text, seat and
 * time are not looked at: a message of the same text that was there before, or another seat's transcript,
 * takes nothing. A send the server itself answered `unknown` has its key on no transcript row, so its row
 * stays for the person even if the text arrived. After the server forgets keys (ten minutes, or a restart:
 * no row), resending such an unanswered send types it again — the person confirms it. "Not sent" speaks of
 * the latest attempt only: such a row goes back to `unknown` ({@link afterNotSent}), not to `error`.
 *
 * Issue #4417: every answer is applied only when it answers the row's latest attempt — a late
 * answer to an attempt that was retried leaves the row and its in-flight mark alone.
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { subscribeServerReachability } from '@/hooks/useConnectivity';
import type { ChatMessage, OptimisticSendState, RetryPendingOptions, SendRoleRefusalReason } from '@/types/models';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { SendTargetChangedRefusal } from '@/components/worktree/send-refusal-notice';
import {
  newSendOperationKey,
  SEND_OPERATION_IN_PROGRESS_CODE,
  SEND_OPERATION_KEY_CONFLICT_CODE,
  type SendOperationKey,
} from '@/types/send-operation-key';

/** Default: mark an unconfirmed 'sending' message as errored after this long. */
export const DEFAULT_PENDING_TIMEOUT_MS = 30_000;

/**
 * Issue #2503: how long the recovery pass waits, after the refetch it triggered
 * has resolved, before deciding what still needs sending.
 *
 * This is load-bearing rather than padding. `onSent()` resolving means the
 * caller has *called* setState, not that React has committed the new transcript
 * or run the pruning effect that retires the pendings it confirms — passive
 * effects are flushed on a later task. Deciding inside the promise therefore
 * reads a transcript that predates the answer it just asked for, and resends a
 * message the server already has. Waiting a beat costs nothing (the message has
 * been waiting for the network anyway) and moves the decision onto data that
 * has actually landed.
 */
export const DEFAULT_RESEND_GRACE_MS = 250;

/**
 * Issue #4535 (C12): the codes of the middleware's typed refusals before the route (401 / 403) —
 * nothing reached the send route, so they are not unknown. Spelled here rather than imported:
 * the middleware's home is server-only.
 */
const REFUSED_BEFORE_ROUTE_CODES: ReadonlySet<string> = new Set(['AUTH_REQUIRED', 'IP_DENIED']);

/**
 * Issue #4503: whether a send's rejection leaves its outcome unknown — the screen must not offer a
 * direct retry, because the text may already be in the agent's session (`POST /send` has no dedupe
 * key). Read from the shape `fetchApi` gives its errors (`ApiError`: `kind`, `status`, `data`) —
 * duck-typed, so a test that replaces `@/lib/api-client` does not take this down with it.
 *
 * - `data.sendOutcome === 'unknown'` (the route's answer, `route.ts` `unboundSendOutcome`) → unknown
 * - `data.sendOutcome === 'not_sent'` → not unknown (nothing was typed: retrying is safe)
 * - `kind` `network` / `timeout` / `aborted` (the request may have reached the server) → unknown
 * - an HTTP 5xx without `sendOutcome` (500 included — PM's D4; a proxy's or tunnel's 502 / 504) → unknown.
 *   Issue #4535 (human decision on C10): the session start's 503s too — the route says `not_sent` on
 *   its own refusals (`recordNotSent` / the sender's `settle`), so one without it is not the route's
 * - Issue #4535 (C10): an HTTP 4xx without `sendOutcome` → unknown (a proxy's or tunnel's page: the
 *   route's own refusals say `not_sent`), except the middleware's typed 401 `AUTH_REQUIRED` / 403
 *   `IP_DENIED` (C12, {@link REFUSED_BEFORE_ROUTE_CODES}) → not unknown
 * - `kind: 'offline'` (refused before it was sent), anything that is not an `ApiError` → not unknown
 */
export function isSendOutcomeUnknown(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { kind, status, data } = error as { kind?: unknown; status?: unknown; data?: unknown };
  if (typeof kind !== 'string' || typeof status !== 'number') return false;
  const outcome =
    data !== null && typeof data === 'object' ? (data as { sendOutcome?: unknown }).sendOutcome : undefined;
  if (outcome === 'not_sent') return false;
  // `sent` on a failed answer still means the text was typed: never a direct retry.
  if (outcome === 'unknown' || outcome === 'sent') return true;
  if (kind === 'network' || kind === 'timeout' || kind === 'aborted') return true;
  if (kind !== 'http') return false;
  const code = data !== null && typeof data === 'object' ? (data as { code?: unknown }).code : undefined;
  if (status >= 400 && status < 500) return !(typeof code === 'string' && REFUSED_BEFORE_ROUTE_CODES.has(code));
  return status >= 500 && status < 600;
}

export interface OptimisticSendOptions {
  cliToolId: CLIToolType;
  instanceId?: string;
  imagePath?: string;
  /**
   * Issue #4638 S15 t3 (I-2′): this send is the person's confirmed resend of the one "did it arrive?" item
   * a composer asked about ({its draft key, text, target}). Not sent to the server: the row takes it
   * ({@link PendingMessage.resendOf}) and its delivery hands it to {@link UsePendingMessagesOptions.onDelivered}.
   */
  resendOf?: OptimisticResendOf;
  /**
   * Issue #4962: set on the call of {@link SendFn} only; a row's `options`, and what the callbacks are
   * handed, never carry it.
   */
  operationKey?: SendOperationKey;
}

/** Issue #4638 S15 t3: the item a confirmed resend was asked about (see `ConfirmedSendUnknown`). */
export interface OptimisticResendOf {
  key: string;
  text: string;
  target: string;
  /** Issue #4962: the keys of the send that was asked about, when they are known. */
  operationKeys?: string[];
}

export type SendFn = (
  content: string,
  options: OptimisticSendOptions,
) => Promise<unknown>;

/**
 * Issue #4604＋#4606 r3c: what a {@link SendFn} resolves to when its gate did not send (the caller's
 * hold of the To — no `POST /send` left). Not an error and not an outcome: the row stays, waiting —
 * parked as not sent (`heldNotSent`: drawn with its [retry] / [discard], never resent on its own) —
 * and goes when the person retries after the gate opens. Never returned by a caller with no gate.
 * Issue #4622: a row whose earlier attempt is `unknown` keeps that status instead (still reconciled by that
 * attempt's echo); it is drawn as held all the same.
 */
export interface SendHeldByGate {
  readonly sendNotSent: 'held';
}
export const SEND_HELD_BY_GATE: SendHeldByGate = Object.freeze({ sendNotSent: 'held' as const });
export function isSendHeldByGate(value: unknown): value is SendHeldByGate {
  return typeof value === 'object' && value !== null && (value as { sendNotSent?: unknown }).sendNotSent === 'held';
}

export interface PendingMessage {
  /** Client-generated temporary id (also used as the bubble's message id). */
  tempId: string;
  content: string;
  options: OptimisticSendOptions;
  timestamp: Date;
  status: OptimisticSendState;
  /**
   * Issue #2503: held for connectivity rather than failed — "waiting to send".
   * Always paired with `status: 'sending'` so the bubble reads as in-flight
   * instead of as an error, and no timeout runs while it is set.
   */
  queued: boolean;
  /**
   * Issue #2503: the send API resolved for this message — the server has it and
   * only its echo is outstanding. Kept apart from `queued` because the two
   * answer different questions: `queued` is "no clock is running", `accepted`
   * is "there is nothing left to send". A message can be both, which is exactly
   * the request that completed just as the connection dropped.
   */
  accepted: boolean;
  /**
   * Issue #2503: the one automatic resend for this message has been spent.
   * A later failure goes to 'error' (manual retry / discard) instead of being
   * parked again, which is what keeps recovery from becoming a resend loop.
   * `retry()` clears it — an explicit retry gets its own budget.
   */
  autoResendAttempted: boolean;
  /**
   * Issue #4345 1c 再指示 2 (K1): an automatic resend of this parked message was not sent (the page's
   * gate refused it: the session expired). It stays parked with its resend not spent, but nothing
   * resends it on its own again (no recovery round is armed for it): the person retries once the
   * session is back. `retry()` clears it.
   */
  heldNotSent?: boolean;
  /**
   * Issue #4606 r4: this row's latest attempt was not sent by the caller's gate (`SEND_HELD_BY_GATE`):
   * drawn as `held` ("not sent", with [retry] / [discard]), not as a failure. Cleared by `retry()`.
   * Issue #4622: with `status: 'unknown'` (the earlier attempt's outcome kept) the row stays in reconciliation,
   * and its [retry] needs no second confirmation (the held attempt was the confirmed resend).
   */
  gateHeld?: boolean;
  /**
   * Issue #4385: the last attempt was refused by the server because of the role (409
   * `roleRefusal`, nothing typed) — the reason the failed row shows. Cleared by `retry()`.
   */
  roleRefusal?: SendRoleRefusalReason;
  /**
   * Issue #4385: this message's text was already handed back to the composer by
   * {@link UsePendingMessagesOptions.onRoleRefused} (its first attempt was refused), so
   * `discard()` does not hand it back a second time.
   */
  returnedToComposer?: boolean;
  /**
   * Issue #4535 r5 (review H2): an attempt of this message was stopped by the send fence (409
   * `SEND_TARGET_CHANGED` `not_sent`) — the target it was going to. Its text goes back to a composer
   * on `discard()` only through {@link UsePendingMessagesOptions.onTargetChangedDiscard} (with the
   * tag of that target). Kept across a retry: the row still names the same target.
   */
  targetChanged?: SendTargetChangedRefusal;
  /**
   * Issue #4503: the clock ran out while this attempt's request is still in flight (with
   * `holdInFlightOnTimeout`). Paired with `status: 'sending'`: the row waits for the answer.
   */
  awaitingResponse?: boolean;
  /**
   * Issue #4962: this row is the resend of an attempt whose outcome is `unknown` — the FIRST such
   * attempt's send time, to go back to when a resend was not sent. A later attempt that is unknown too
   * does not replace it.
   */
  unknownBefore?: Pick<PendingMessage, 'timestamp'>;
  /**
   * Issue #4638 S15 t3 (I-2′ 3): the yes this row was sent with (a confirmed resend) — it lives and goes
   * with the row (not sent, failed, discarded, unknown again: never told on), and its delivery tells it.
   */
  resendOf?: OptimisticResendOf;
  /** Issue #4962: every key this row was sent with, the first one first; the last is the one it is sent with next, unless `nextKeyIsNew`. */
  operationKeys: SendOperationKey[];
  /** Issue #4962: the next attempt takes a new key ({@link takesNewKey}: the server itself said so). */
  nextKeyIsNew?: boolean;
  /** Issue #4962: an earlier attempt with the current key may have arrived (a new key clears it). */
  keyMayHaveArrived?: boolean;
  /** Issue #4962: one of this row's own attempts may have arrived, whatever its key. */
  ownMayHaveArrived?: boolean;
  /** Issue #4962: the id of the message the server answered with (201, or a replayed 200). */
  serverMessageId?: string;
}

/**
 * Issue #2503: the connectivity facts this hook acts on, kept as two plain
 * booleans so the layer stays a pure function of its inputs and can be tested
 * without a network, a WebSocket or a `useConnectivity` mock. Call sites derive
 * them from `useConnectivity()` — see `TerminalSplitPaneContent` /
 * `MobileTerminalTab`.
 */
export interface PendingConnectivity {
  /**
   * The device is off the network, or the server has been measured unreachable.
   * A send that fails under this is parked instead of failed.
   */
  offline: boolean;
  /**
   * The server has *positively answered* — a live WebSocket or a completed HTTP
   * exchange (`isServerConfirmedReachable`). `navigator.onLine === true` alone
   * must never set this: #2501's whole point is that the flag can confirm
   * "offline" and never "online".
   */
  reachable: boolean;
}

/**
 * Issue #4962: what a resend found about its earlier send: it had arrived (in the history), it arrived in an
 * earlier session, or the server could not tell either. Told once per event.
 */
export type ResendAnswered = 'arrived' | 'arrived-before-session' | 'still-unknown';

export interface UsePendingMessagesOptions {
  worktreeId: string;
  /** Latest server-fetched messages for this pane (from useSplitMessages). */
  serverMessages: ChatMessage[];
  /** Performs the real send (e.g. worktreeApi.sendMessage bound to the worktree). */
  sendFn: SendFn;
  /**
   * Invoked after a send resolves so the caller can refetch and reconcile
   * promptly. Issue #2503 also awaits it before an automatic resend, which is
   * why the promise a refetch returns is part of the contract now — a caller
   * whose refetch is synchronous is unaffected.
   */
  onSent?: () => void | Promise<void>;
  /** Override the unconfirmed-send timeout (ms). Defaults to DEFAULT_PENDING_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * Issue #2503: connectivity gate. Omitted, the hook behaves exactly as it did
   * before #2503 — nothing is ever parked and nothing is ever resent on its own,
   * which is what every caller without a connectivity source still gets.
   */
  connectivity?: PendingConnectivity;
  /**
   * Issue #2503: override the settle window between the recovery refetch and the
   * automatic resend. Defaults to DEFAULT_RESEND_GRACE_MS.
   */
  resendGraceMs?: number;
  /**
   * Issue #4345 1c 再指示 2 (K1): the send's rejection says it was NOT SENT (the hand-off page's gate
   * refused it) — not a failure. The row goes back to what it was before this attempt: a retried row
   * to its failed state, a parked one to parked with its automatic resend not spent (the person
   * retries after the recovery). A new send leaves no bubble (nothing was sent: no optimistic display
   * is left to look sent) and its text goes to {@link onNotSent}. Omitted: every rejection is a failure.
   */
  isNotSent?: (error: unknown) => boolean;
  /** Issue #4345 1c 再指示 2: a new send not sent — its text, for the composer to keep. */
  onNotSent?: (content: string) => void;
  /**
   * Issue #4385: the role reason of a rejection the server answered with 409 `roleRefusal`
   * (nothing typed), or null. Such a rejection fails the row at once (the server answered, so it
   * is never parked for connectivity) and the row carries the reason. Omitted: no reason is read.
   */
  readRoleRefusal?: (error: unknown) => SendRoleRefusalReason | null;
  /**
   * Issue #4385: a send was refused because of its role — for the screen to say why right away.
   * `firstAttempt` is true for a new send (not a retry): its text is the composer's to keep, as
   * the composer clears only what the server took. Returns whether it handed the text back to the
   * composer (then `discard()` does not hand it back again).
   */
  onRoleRefused?: (content: string, reason: SendRoleRefusalReason, info: { firstAttempt: boolean }) => boolean;
  /**
   * Issue #4535 (段 2 §3): the send fence's refusal (#4534, 409 `SEND_TARGET_CHANGED`), or null.
   * `not_sent` (nothing typed) fails the row at once, as a role refusal does, without a role
   * reason; `unknown` goes on to {@link isOutcomeUnknown} as before. Omitted: not read.
   */
  readTargetChanged?: (error: unknown) => SendTargetChangedRefusal | null;
  /**
   * Issue #4535: the fence stopped a send — for the screen to say why right away (both outcomes).
   * For `not_sent`, returns whether it handed the text back to the composer (only a new send's
   * text, `firstAttempt`); then `discard()` does not hand it back again. `unknown`: never handed back.
   */
  onTargetChanged?: (content: string, refusal: SendTargetChangedRefusal, info: { firstAttempt: boolean }) => boolean;
  /**
   * Issue #4535 r5 (review H2), r7 (INV-V2a): a fence-refused row not handed back yet is discarded —
   * hands its text back to the composer with the tag of its original target (returns whether it
   * did). `discard()` never returns such a text: it goes back by this road or not at all.
   */
  onTargetChangedDiscard?: (content: string, refusal: SendTargetChangedRefusal) => boolean;
  /**
   * Issue #4503: whether a rejection leaves the send's outcome unknown (pass
   * {@link isSendOutcomeUnknown}). Such a row lands on `unknown`: never parked, never resent on its
   * own, and `retry()` sends it only when confirmed. Omitted: every such rejection is a failure.
   */
  isOutcomeUnknown?: (error: unknown) => boolean;
  /**
   * Issue #4503: when the clock runs out while the row's latest attempt is still in flight, the
   * row waits for the answer (`awaitingResponse`) instead of failing; the answer then decides.
   * Omitted: the clock fails the row as before.
   */
  holdInFlightOnTimeout?: boolean;
  /**
   * Issue #4417: a new send's text was handed back to the composer as not sent (`onNotSent`, or
   * `onRoleRefused` returning true) but its attached image could not go with it — for the screen to say so.
   */
  onAttachmentNotReturned?: (imagePath: string) => void;
  /**
   * Issue #4638: the answer of a row's latest attempt says nobody knows whether it arrived
   * ({@link isOutcomeUnknown}) — once per answer, outside the state's updater. Not for the clock's
   * unknown (a 201 whose echo did not come: its answer said it arrived), a not-sent answer, or an older
   * attempt's late answer. Issue #4962: `info.operationKeys` is every key of the row, copied. Omitted:
   * nothing is told.
   */
  onOutcomeUnknown?: (content: string, options: OptimisticSendOptions, info: { operationKeys: string[] }) => void;
  /**
   * Issue #4638: the text arrived — the send resolved (S1・S2), or the echo took a row still `sending` or
   * `unknown`. `liveSame`: another row of the same text to the same target is still live (`sending` —
   * parked included — or `unknown`), so what waits for that text must not be let go yet. Issue #4962:
   * `keysMissing` (present only when true) says the notice of this text and target has keys, and not every
   * one of them has arrived yet. Omitted: nothing is told.
   */
  onDelivered?: (
    content: string,
    options: OptimisticSendOptions,
    info: { liveSame: boolean; resendOf?: OptimisticResendOf; keysMissing?: boolean },
  ) => void;
  /**
   * Issue #4962: the keys of the notice this text and target has (a draft's pane entry), when known. At
   * {@link onDelivered}, a notice with keys stays until every one of them has arrived (`keysMissing`).
   * Omitted: the notice is let go as before.
   */
  waitingKeys?: (content: string, options: OptimisticSendOptions) => readonly string[] | undefined;
  /**
   * Issue #4962: a resend's earlier send was found — it had arrived (in the history), it arrived in an
   * earlier session, or the server could not tell either. Told once per event; omitted, nothing is told.
   */
  onResendAnswered?: (kind: ResendAnswered) => void;
}

/** Issue #4638: the target a row went to (its instance, else its tool) — what "the same send" compares. */
const rowTarget = (options: OptimisticSendOptions): string => options.instanceId ?? options.cliToolId;

/**
 * Issue #4638: whether a row other than `gone` (the rows that arrived) of `content` to `target` is still
 * live — on its way (`sending`, parked included) or `unknown`.
 */
function hasLiveSame(rows: readonly PendingMessage[], content: string, options: OptimisticSendOptions, gone: ReadonlySet<string>): boolean {
  const target = rowTarget(options);
  return rows.some(
    (p) => !gone.has(p.tempId) && p.content === content && rowTarget(p.options) === target && (p.status === 'sending' || p.status === 'unknown'),
  );
}

export interface UsePendingMessagesResult {
  /** serverMessages with unreconciled pending messages merged in. */
  messages: ChatMessage[];
  pending: PendingMessage[];
  sendOptimistic: (content: string, options: OptimisticSendOptions) => void;
  /**
   * Re-sends a pending row. Issue #4503: an `unknown` row is sent again only with
   * `{ confirmedResend: true }` (the person confirmed it); a row waiting for its in-flight answer
   * is not sent again at all.
   */
  retry: (tempId: string, options?: RetryPendingOptions) => void;
  /**
   * Removes the pending and returns its content (for draft restore) — undefined when the text was
   * already handed back to the composer by `onRoleRefused` (Issue #4385).
   */
  discard: (tempId: string) => string | undefined;
}

/** Issue #4962: what ended a row. `first-send`: the keys of the send its confirmed resend was asked about. */
interface ReconcileResult {
  reconciledTempIds: Set<string>;
  /** Of those, the rows the first send's keys ended, and whether every one of those messages is an earlier session's. */
  endedByFirstSend: Map<string, { archived: boolean }>;
}

/**
 * Issue #4962: whether every one of `keys` has arrived. No keys (absent or empty) is not "every".
 */
export function allKeysArrived(
  keys: readonly string[] | undefined,
  arrived: (key: string) => boolean,
): boolean {
  return keys !== undefined && keys.length > 0 && keys.every(arrived);
}

/**
 * Issue #4962: which rows have ended. Text, seat and time are not looked at: an older message of the same text
 * that was there before, or another seat's transcript, ends nothing. A send the server itself answered `unknown`
 * has its key on no transcript row: that row stays for the person to discard. One server row may end more than
 * one row on screen.
 *
 * A row ends, in this order, by any of its `operationKeys` on a user message, by its `serverMessageId` on one, or
 * — when it is `unknown`, not `ownMayHaveArrived`, and is the confirmed resend of a first send — when every key
 * of `resendOf.operationKeys` is on user messages ({@link allKeysArrived}; reported in `endedByFirstSend`,
 * archived only when all of those messages are an earlier session's). A row held by a gate (`sending`) or `error`
 * never ends by the first send's keys.
 */
function computeReconciliation(pending: PendingMessage[], serverMessages: ChatMessage[]): ReconcileResult {
  const reconciledTempIds = new Set<string>();
  const endedByFirstSend = new Map<string, { archived: boolean }>();
  const byKey = new Map<string, { archived: boolean }>();
  const ids = new Set<string>();
  for (const m of serverMessages) {
    if (m.role !== 'user') continue;
    ids.add(m.id);
    for (const key of m.operationKeys ?? []) {
      if (!byKey.has(key)) byKey.set(key, { archived: m.archived });
    }
  }
  for (const p of pending) {
    if (p.operationKeys.some((key) => byKey.has(key))) {
      reconciledTempIds.add(p.tempId);
      continue;
    }
    if (p.serverMessageId !== undefined && ids.has(p.serverMessageId)) {
      reconciledTempIds.add(p.tempId);
      continue;
    }
    if (p.status === 'unknown' && !p.ownMayHaveArrived) {
      const firstKeys = p.resendOf?.operationKeys;
      if (firstKeys !== undefined && allKeysArrived(firstKeys, (key) => byKey.has(key))) {
        reconciledTempIds.add(p.tempId);
        endedByFirstSend.set(p.tempId, { archived: firstKeys.every((key) => byKey.get(key)!.archived) });
      }
    }
  }
  return { reconciledTempIds, endedByFirstSend };
}

/**
 * Issue #4962: what {@link UsePendingMessagesOptions.onDelivered} is told of a row that arrived — the one
 * place both calls assemble it. The arrived keys are the row's own `operationKeys` and the user messages'
 * keys in the history now. `keysMissing` is added only when the notice has keys and not all of them arrived.
 */
function deliveryInfo(
  p: PendingMessage,
  liveSame: boolean,
  serverMessages: ChatMessage[],
  waitingKeys: UsePendingMessagesOptions['waitingKeys'],
): { liveSame: boolean; resendOf?: OptimisticResendOf; keysMissing?: boolean } {
  const keys = waitingKeys?.(p.content, p.options);
  let keysMissing = false;
  if (keys !== undefined && keys.length > 0) {
    const arrived = new Set<string>(p.operationKeys);
    for (const m of serverMessages) {
      if (m.role !== 'user') continue;
      for (const key of m.operationKeys ?? []) arrived.add(key);
    }
    keysMissing = !allKeysArrived(keys, (key) => arrived.has(key));
  }
  return {
    liveSame,
    resendOf: p.resendOf,
    ...(keysMissing ? { keysMissing: true } : {}),
  };
}

/**
 * Render form of a pending. A parked message (#2503) carries `status: 'sending'`
 * deliberately: it is waiting for the network, not failed, and 'sending' is the
 * state the bubble draws as in-flight (spinner, no discard affordance). The
 * parked/not-parked distinction stays on `pending[].queued` for a surface that
 * wants to say "送信待ち" in its own words.
 */
function toChatMessage(p: PendingMessage, worktreeId: string): ChatMessage {
  return {
    id: p.tempId,
    worktreeId,
    role: 'user',
    content: p.content,
    timestamp: p.timestamp,
    messageType: 'normal',
    archived: false,
    cliToolId: p.options.cliToolId,
    instanceId: p.options.instanceId,
    // Issue #4345 1c-2: a parked message whose automatic resend was refused (`heldNotSent`) is
    // drawn as 'error' so the bubble offers retry / discard (both the PC card and the mobile bubble
    // show them for 'error' only). Nothing resends it on its own; retry is the person's.
    // Issue #4606 r4: a row a send gate held back says so (not a failure); its buttons are the failed row's.
    optimisticState: p.gateHeld ? 'held' : p.heldNotSent ? 'error' : p.status,
    ...(p.status === 'error' && p.roleRefusal ? { optimisticRoleRefusal: p.roleRefusal } : {}),
    ...(p.status === 'sending' && p.awaitingResponse && !p.heldNotSent ? { optimisticAwaitingResponse: true } : {}),
  };
}

/**
 * Issue #4962: whether an attempt before the row's latest one may have arrived — the row's own
 * (`unknownBefore`), or the one a composer's confirmed resend was asked about (`resendOf`, a new row).
 * The one place this is decided.
 */
function hasEarlierUnknown(p: PendingMessage): boolean {
  return p.unknownBefore !== undefined || p.resendOf !== undefined;
}

/**
 * Issue #4962: what one attempt was answered.
 * - `waiting`: nothing yet (the clock running out is not an answer)
 * - `unsent`: not sent, and nothing sends it again on its own
 * - `unsent-parked`: not sent, answered while offline: the recovery sends it again, once
 * - `held`: a gate on this side did not let it out
 * - `unknown`: nobody knows whether it arrived
 * - `sent`: 201
 */
export type AttemptAnswer = 'waiting' | 'unsent' | 'unsent-parked' | 'held' | 'unknown' | 'sent';

/** Issue #4962: one attempt (the object `dispatchSend` sent) and its answer. */
interface AttemptRecord {
  readonly attempt: PendingMessage;
  answer: AttemptAnswer;
}

/**
 * Issue #4962: the one place an answer is written. An attempt is answered once: only `waiting` changes, so what
 * goes wrong after a 201 cannot turn it into "not sent". The one exception is `unsent-parked` → `held`: the
 * page's gate refused its automatic resend, and the person sends it. Returns whether it was written.
 * Called when the answer comes, never inside a `setPending` updater (React runs those later).
 */
function recordAnswer(record: AttemptRecord, answer: AttemptAnswer): boolean {
  const open = record.answer === 'waiting' || (record.answer === 'unsent-parked' && answer === 'held');
  if (open) record.answer = answer;
  return open;
}

/** Issue #4962: the answer of an attempt that failed as not sent — whether the recovery may send it again. */
export function answerWhenNotSent(offline: boolean, attempt: PendingMessage): 'unsent' | 'unsent-parked' {
  return offline && !attempt.autoResendAttempted && !hasEarlierUnknown(attempt) ? 'unsent-parked' : 'unsent';
}

/** Issue #4962: whether the recovery may send a row again unasked, from its latest attempt's answer. */
export function mayResend(answer: AttemptAnswer, earlierUnknown: boolean): boolean {
  return answer === 'unsent-parked' && !earlierUnknown;
}

/**
 * Issue #4962: whether going offline parks a row, from its latest attempt: nothing is left to send (`sent`), or
 * it may still turn out not sent and no earlier attempt may have arrived. Never once its resend is spent.
 */
function mayPark({ attempt, answer }: AttemptRecord): boolean {
  if (attempt.autoResendAttempted) return false;
  return answer === 'sent' || ((answer === 'waiting' || answer === 'unsent-parked') && !hasEarlierUnknown(attempt));
}

/**
 * Issue #4962 (with #4950): a row whose latest attempt was not sent — `error` with a direct [retry], unless
 * an earlier attempt may have arrived: then `unknown`, sent again only when confirmed, with the first
 * unknown attempt's time (its own when that attempt was another row's).
 */
function afterNotSent(p: PendingMessage): PendingMessage {
  const settled = { ...p, queued: false, awaitingResponse: false };
  return hasEarlierUnknown(p) ? { ...settled, ...p.unknownBefore, status: 'unknown' } : { ...settled, status: 'error' };
}

/**
 * Issue #4962: whether the next attempt needs a new key — in two cases only. The server itself answered
 * `unknown` (HTTP 400 or more, `sendOutcome: 'unknown'`; not `SEND_OPERATION_IN_PROGRESS`, whose first request is
 * still running): under the same key it would only repeat that answer. Or the key was taken by another send
 * (`SEND_OPERATION_KEY_CONFLICT`). An `unknown` made on this side (no answer, a 2xx that could not be read) keeps
 * the key: that is how the server knows the resend for the same send.
 */
function takesNewKey(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { status, data } = error as { status?: unknown; data?: unknown };
  if (typeof status !== 'number') return false;
  const body = data !== null && typeof data === 'object' ? (data as { code?: unknown; sendOutcome?: unknown }) : undefined;
  if (body?.code === SEND_OPERATION_KEY_CONFLICT_CODE && status === 409) return true;
  return status >= 400 && body?.sendOutcome === 'unknown' && body?.code !== SEND_OPERATION_IN_PROGRESS_CODE;
}

/** Issue #4962: the keys the next attempt of `p` is sent with. */
function keysOfNextAttempt(p: PendingMessage): Pick<PendingMessage, 'operationKeys' | 'nextKeyIsNew' | 'keyMayHaveArrived'> {
  if (p.nextKeyIsNew) {
    return {
      operationKeys: [...p.operationKeys, newSendOperationKey()],
      nextKeyIsNew: false,
      keyMayHaveArrived: false,
    };
  }
  return { operationKeys: p.operationKeys, nextKeyIsNew: false, keyMayHaveArrived: p.keyMayHaveArrived };
}

/** Issue #4962: the server's answer to a send: the message id, and whether it replayed an existing send. */
function readSentAnswer(result: unknown): { messageId?: string; replayed: boolean; archived: boolean } {
  if (result === null || typeof result !== 'object') return { replayed: false, archived: false };
  const body = result as { id?: unknown; replayed?: unknown; archived?: unknown };
  const messageId = typeof body.id === 'string' && body.id !== '' ? body.id : undefined;
  return {
    ...(messageId !== undefined ? { messageId } : {}),
    replayed: body.replayed === true,
    archived: body.archived === true,
  };
}

/** Issue #4962: whether the server answered "still unknown" for this key on a replayed request. */
function stillUnknownReplay(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { status, data } = error as { status?: unknown; data?: unknown };
  if (typeof status !== 'number' || status < 400) return false;
  const body =
    data !== null && typeof data === 'object'
      ? (data as { code?: unknown; sendOutcome?: unknown; replayed?: unknown })
      : undefined;
  return (
    body?.sendOutcome === 'unknown' &&
    body?.replayed === true &&
    body?.code !== SEND_OPERATION_IN_PROGRESS_CODE
  );
}

export function usePendingMessages({
  worktreeId,
  serverMessages,
  sendFn,
  onSent,
  timeoutMs = DEFAULT_PENDING_TIMEOUT_MS,
  connectivity,
  resendGraceMs = DEFAULT_RESEND_GRACE_MS,
  isNotSent,
  onNotSent,
  readRoleRefusal,
  onRoleRefused,
  readTargetChanged,
  onTargetChanged,
  onTargetChangedDiscard,
  isOutcomeUnknown,
  holdInFlightOnTimeout = false,
  onAttachmentNotReturned,
  onOutcomeUnknown,
  onDelivered,
  waitingKeys,
  onResendAnswered,
}: UsePendingMessagesOptions): UsePendingMessagesResult {
  const [pending, setPending] = useState<PendingMessage[]>([]);

  // Issue #2503. Defaults reproduce the pre-#2503 hook exactly: never offline,
  // always reachable — so nothing is parked and the recovery edge never fires.
  const offline = connectivity?.offline ?? false;
  const reachable = connectivity?.reachable ?? true;

  // Latest values mirrored into refs so stable callbacks read current state
  // without re-subscribing on every render.
  const serverMessagesRef = useRef(serverMessages);
  serverMessagesRef.current = serverMessages;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;
  const sendFnRef = useRef(sendFn);
  sendFnRef.current = sendFn;
  const isNotSentRef = useRef(isNotSent);
  isNotSentRef.current = isNotSent;
  const onNotSentRef = useRef(onNotSent);
  onNotSentRef.current = onNotSent;
  const readRoleRefusalRef = useRef(readRoleRefusal);
  readRoleRefusalRef.current = readRoleRefusal;
  const onRoleRefusedRef = useRef(onRoleRefused);
  onRoleRefusedRef.current = onRoleRefused;
  const readTargetChangedRef = useRef(readTargetChanged);
  readTargetChangedRef.current = readTargetChanged;
  const onTargetChangedRef = useRef(onTargetChanged);
  onTargetChangedRef.current = onTargetChanged;
  const onTargetChangedDiscardRef = useRef(onTargetChangedDiscard);
  onTargetChangedDiscardRef.current = onTargetChangedDiscard;
  const isOutcomeUnknownRef = useRef(isOutcomeUnknown);
  isOutcomeUnknownRef.current = isOutcomeUnknown;
  const holdInFlightOnTimeoutRef = useRef(holdInFlightOnTimeout);
  holdInFlightOnTimeoutRef.current = holdInFlightOnTimeout;
  const onAttachmentNotReturnedRef = useRef(onAttachmentNotReturned);
  onAttachmentNotReturnedRef.current = onAttachmentNotReturned;
  const onOutcomeUnknownRef = useRef(onOutcomeUnknown);
  onOutcomeUnknownRef.current = onOutcomeUnknown;
  const onDeliveredRef = useRef(onDelivered);
  onDeliveredRef.current = onDelivered;
  const waitingKeysRef = useRef(waitingKeys);
  waitingKeysRef.current = waitingKeys;
  const onResendAnsweredRef = useRef(onResendAnswered);
  onResendAnsweredRef.current = onResendAnswered;

  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  // Issue #4962: a response is itself the proof the server answers, reported before its send settles — the
  // render that says so may come after. Read here, so a "not sent" decides the same in either order.
  useEffect(
    () => subscribeServerReachability((answered) => {
      if (answered && navigator.onLine !== false) offlineRef.current = false;
    }),
    [],
  );

  const seqRef = useRef(0);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // Issue #2503: tempIds whose send request has not settled. A request in
  // flight has an unknown outcome, and `POST /send` is not idempotent, so these
  // are never resend candidates however long the network has been back.
  // Issue #4385 再指示 2: kept per attempt (the object `dispatchSend` sent), so an older attempt
  // settling — a late answer after a retry — does not clear the in-flight mark of the attempt that
  // is still travelling. A tempId is in flight while any of its attempts is.
  const inFlightRef = useRef<Map<string, Set<PendingMessage>>>(new Map());
  // Issue #2503: every tempId a pruning pass has ended. The recovery pass
  // can land in the same commit as a prune — by then the prune has already
  // recorded it here, so re-deriving the answer from `computeReconciliation`
  // alone would report the pending as unreconciled and resend a message the
  // server demonstrably has. This is the memory of what the prune decided, read
  // rather than recomputed. One short string per ended send, for the life of the mount.
  const reconciledTempIdsRef = useRef<Set<string>>(new Set());
  // Issue #4385 再指示 1: each row's latest attempt, so a late answer is applied only to the attempt
  // it answers. Removed when the row is discarded or confirmed. Issue #4962: with its answer.
  const attemptsRef = useRef<Map<string, AttemptRecord>>(new Map());
  // Issue #4962: rows whose "the earlier send had arrived" sentence was told — once per row, whichever of
  // the answer or the history row came first.
  const resendAnsweredRef = useRef<Set<string>>(new Set());

  const clearTimer = useCallback((tempId: string) => {
    const timer = timersRef.current.get(tempId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timersRef.current.delete(tempId);
    }
  }, []);

  /**
   * The single place a send stops being in-flight without a server echo.
   *
   * Issue #2503 put a fork here: while the app is offline, a rejection (or an
   * expired clock) says nothing about the message, only about the network, so
   * the pending is parked rather than failed. Once its one automatic resend has
   * been spent the fork closes and the next failure is a failure — that is what
   * bounds recovery to a single attempt per message.
   *
   * Issue #4962: `offlineAtEnd` is read once by the caller, when the answer came (or the clock ran out), so the
   * row and its attempt's record are decided on the same value.
   */
  const failPending = useCallback(
    (tempId: string, offlineAtEnd: boolean) => {
      clearTimer(tempId);
      setPending((prev) =>
        prev.map((p) => {
          if (p.tempId !== tempId || p.status !== 'sending') return p;
          // Issue #4962: before the parking below, which would send it again without a confirmation.
          if (hasEarlierUnknown(p) && !p.accepted) return afterNotSent(p);
          if (offlineAtEnd && !p.autoResendAttempted) {
            return p.queued ? p : { ...p, queued: true };
          }
          // Issue #4503 (review 2 P2-2): the server answered 201 — it typed the text — and only the
          // echo is missing. Never error + ［再試行］ (that would send it twice): first it waits for
          // the echo (`awaitingResponse`, one more window), then nobody can say whether it landed.
          if (p.accepted && holdInFlightOnTimeoutRef.current) {
            return p.awaitingResponse
              ? { ...p, status: 'unknown', queued: false, awaitingResponse: false }
              : { ...p, awaitingResponse: true };
          }
          return afterNotSent(p);
        }),
      );
    },
    [clearTimer],
  );

  /**
   * Issue #4503: the attempt `p` answered "nobody knows whether it was sent". The row (its latest
   * attempt — the caller checked) lands on `unknown`: never parked for the offline recovery, which
   * resends only what never left, and never offered a direct retry. A row the clock already failed
   * (pre-#4503 wiring) takes it too, so its retry goes away.
   */
  const settleUnknown = useCallback(
    (tempId: string) => {
      clearTimer(tempId);
      setPending((prev) =>
        prev.map((p) =>
          p.tempId === tempId && (p.status === 'sending' || p.status === 'error')
            ? { ...p, status: 'unknown', queued: false, awaitingResponse: false, heldNotSent: false }
            : p,
        ),
      );
    },
    [clearTimer],
  );

  const startTimer = useCallback(
    (tempId: string) => {
      clearTimer(tempId);
      const timer = setTimeout(() => {
        timersRef.current.delete(tempId);
        // Issue #4503: the clock says nothing about a request still on its way (the send itself
        // may run far longer, `getSendTimeoutMs()`): the row waits for the answer instead.
        if (holdInFlightOnTimeoutRef.current) {
          const latest = attemptsRef.current.get(tempId)?.attempt;
          if (latest && inFlightRef.current.get(tempId)?.has(latest)) {
            setPending((prev) =>
              prev.map((p) =>
                p.tempId === tempId && p.status === 'sending' && !p.awaitingResponse
                  ? { ...p, awaitingResponse: true }
                  : p,
              ),
            );
            return;
          }
        }
        failPending(tempId, offlineRef.current);
      }, timeoutMs);
      timersRef.current.set(tempId, timer);
    },
    [clearTimer, failPending, timeoutMs],
  );

  // Issue #4503 (review 2 P2-2): an accepted row whose clock ran out waits for its echo one more
  // window (`failPending` set `awaitingResponse`); when that one runs out too, it is unknown.
  // Read off the committed rows, so the re-armed clock follows what is on screen.
  useEffect(() => {
    if (!holdInFlightOnTimeout) return;
    for (const p of pending) {
      if (p.status === 'sending' && p.accepted && p.awaitingResponse && !p.queued && !timersRef.current.has(p.tempId)) {
        startTimer(p.tempId);
      }
    }
  }, [pending, startTimer, holdInFlightOnTimeout]);

  /** Issue #4417: a new send's text went back to the composer; its image could not. */
  const noteAttachmentNotReturned = useCallback((p: PendingMessage) => {
    if (p.options.imagePath) onAttachmentNotReturnedRef.current?.(p.options.imagePath);
  }, []);

  /**
   * Issue #4345 1c 再指示 2: the attempt `p` was not sent — the row goes back to `previous` (its state
   * before this attempt), or, for a new send (none), leaves with its text handed back.
   * Issue #4962: `record` is this attempt's, `prior` the one before it.
   */
  const revertNotSent = useCallback(
    (record: AttemptRecord, previous: PendingMessage | undefined, prior: AttemptRecord | undefined) => {
      const p = record.attempt;
      clearTimer(p.tempId);
      if (previous) {
        // Issue #4385 再指示 2: the row goes back, and so does which attempt it belongs to — the one
        // before this attempt (say a timed-out send whose answer is still to come), so its late
        // answer is still applied to the row. Only when this attempt is still the row's latest.
        if (attemptsRef.current.get(p.tempId) === record) {
          if (prior) attemptsRef.current.set(p.tempId, prior);
          else attemptsRef.current.delete(p.tempId);
        }
        // Issue #4962: the automatic resend was refused — left `unsent-parked`, the next recovery would send
        // it unasked. (A person's retry of a held row comes here too: its record is `held` already.)
        if (prior && previous.heldNotSent) recordAnswer(prior, 'held');
        setPending((prev) => prev.map((cur) => (cur.tempId === p.tempId ? previous : cur)));
        return;
      }
      attemptsRef.current.delete(p.tempId);
      setPending((prev) => prev.filter((cur) => cur.tempId !== p.tempId));
      onNotSentRef.current?.(p.content);
      if (onNotSentRef.current) noteAttachmentNotReturned(p);
    },
    [clearTimer, noteAttachmentNotReturned],
  );

  /**
   * Issue #4962: tell once per row that its earlier send had arrived (`arrived` / `arrived-before-session`).
   * The answer and the history row may come in either order; a row the person discarded is not told.
   */
  const tellResendAnswered = useCallback((tempId: string, archived: boolean) => {
    if (resendAnsweredRef.current.has(tempId)) return;
    resendAnsweredRef.current.add(tempId);
    onResendAnsweredRef.current?.(archived ? 'arrived-before-session' : 'arrived');
  }, []);

  /**
   * Issue #4962: the server answered that this send's key had already arrived (`replayed`). Refetch so the
   * history holds it, then end the row. A refetch that fails still ends the row. Tell once if an earlier
   * attempt of this key may have arrived, only when this ended the row or the history's pruning effect already
   * did (a row the person discarded is not told); `onDelivered` was already told when the 201 came.
   */
  const endAfterRefetch = useCallback(
    async (p: PendingMessage, record: AttemptRecord, archived: boolean) => {
      try {
        await onSentRef.current?.();
      } catch {
        // The refetch failed: end the row all the same.
      }
      let ended = false;
      if (attemptsRef.current.get(p.tempId) === record) {
        reconciledTempIdsRef.current.add(p.tempId);
        clearTimer(p.tempId);
        attemptsRef.current.delete(p.tempId);
        setPending((prev) => prev.filter((cur) => cur.tempId !== p.tempId));
        ended = true;
      } else if (reconciledTempIdsRef.current.has(p.tempId)) {
        ended = true;
      }
      if (ended && p.keyMayHaveArrived) tellResendAnswered(p.tempId, archived);
    },
    [clearTimer, tellResendAnswered],
  );

  const dispatchSend = useCallback(
    async (p: PendingMessage, previous?: PendingMessage) => {
      const prior = attemptsRef.current.get(p.tempId);
      const record: AttemptRecord = { attempt: p, answer: 'waiting' };
      attemptsRef.current.set(p.tempId, record);
      startTimer(p.tempId);
      const attemptsInFlight = inFlightRef.current.get(p.tempId) ?? new Set<PendingMessage>();
      attemptsInFlight.add(p);
      inFlightRef.current.set(p.tempId, attemptsInFlight);
      try {
        const result = await sendFnRef.current(p.content, {
          ...p.options,
          operationKey: p.operationKeys[p.operationKeys.length - 1],
        });
        // Issue #4962: before anything else, and also when a newer attempt has taken the row.
        recordAnswer(record, isSendHeldByGate(result) ? 'held' : 'sent');
        // Issue #4604＋#4606 r3c: the caller's gate did not send it — the row stays, waiting (not
        // removed, not failed, not unknown): parked as not sent, until the person retries.
        if (isSendHeldByGate(result)) {
          if (attemptsRef.current.get(p.tempId) !== record) return;
          clearTimer(p.tempId);
          // Issue #4622: a row whose earlier attempt is `unknown` (a confirmed resend) keeps what it was —
          // `unknown`, with that attempt's send time — so its send's message still confirms it (and its [retry]
          // after the gate opens has nothing left to send). An ordinary failure held is `sending`: only its own
          // keys or message id end it, never the first send's key.
          if (previous?.status === 'unknown') {
            setPending((prev) =>
              prev.map((cur) => (cur.tempId === p.tempId ? { ...previous, gateHeld: true } : cur)),
            );
            return;
          }
          setPending((prev) =>
            prev.map((cur) =>
              cur.tempId === p.tempId
                ? { ...cur, status: 'sending', queued: true, heldNotSent: true, gateHeld: true, accepted: false, awaitingResponse: false }
                : cur,
            ),
          );
          return;
        }
        // Issue #4962: the answer's id, when the server gave one.
        const answered = readSentAnswer(result);
        // Issue #4417: an answer to an attempt that is no longer the row's latest (retried,
        // discarded, confirmed) changes nothing on the row. The refetch still runs: its echo is
        // what confirms the row if this older attempt is the one that arrived.
        if (attemptsRef.current.get(p.tempId) !== record) {
          void onSentRef.current?.();
          // Issue #4962: the row already ended by its key; the replayed answer still tells once.
          if (answered.replayed && p.keyMayHaveArrived && reconciledTempIdsRef.current.has(p.tempId)) {
            tellResendAnswered(p.tempId, answered.archived);
          }
          return;
        }
        // Issue #4503: a row that was waiting for this answer (its clock ran out in flight) gets
        // its clock back, as a send answered in time has it: the echo, or the fallback as before.
        const waited = pendingRef.current.some(
          (cur) => cur.tempId === p.tempId && cur.status === 'sending' && cur.awaitingResponse === true && !cur.queued,
        );
        // Issue #2503: the server took it. A request parked by the offline edge
        // while it was still travelling must not survive as a resend candidate
        // once it has been answered — it stays parked (no clock while there is
        // no network) but it is no longer something to send.
        setPending((prev) =>
          prev.map((cur) => {
            if (cur.tempId !== p.tempId) return cur;
            const marked: PendingMessage = {
              ...cur,
              ...(answered.messageId !== undefined ? { serverMessageId: answered.messageId } : {}),
              keyMayHaveArrived: true,
              ownMayHaveArrived: true,
            };
            return !cur.accepted || cur.awaitingResponse
              ? { ...marked, accepted: true, awaitingResponse: false }
              : marked;
          }),
        );
        if (waited) startTimer(p.tempId);
        // Issue #4638: it arrived (S1・S2) — told once, outside the updater (this attempt is the row's latest).
        onDeliveredRef.current?.(
          p.content,
          p.options,
          deliveryInfo(
            p,
            hasLiveSame(pendingRef.current, p.content, p.options, new Set([p.tempId])),
            serverMessagesRef.current,
            waitingKeysRef.current,
          ),
        );
        if (answered.replayed) void endAfterRefetch(p, record, answered.archived);
        else void onSentRef.current?.();
        // Stays 'sending' until the server echo reconciles it (or the timeout
        // fires as a fallback if the echo never arrives).
      } catch (error) {
        // Issue #4962: read what the answer says, and record it, before anything acts on it.
        const offlineAtAnswer = offlineRef.current;
        const notSent = isNotSentRef.current?.(error) === true;
        const roleRefusal = notSent ? null : (readRoleRefusalRef.current?.(error) ?? null);
        const targetChanged = notSent || roleRefusal !== null ? null : (readTargetChangedRef.current?.(error) ?? null);
        const refused = notSent || roleRefusal !== null || targetChanged?.sendOutcome === 'not_sent';
        const outcomeUnknown = !refused && isOutcomeUnknownRef.current?.(error) === true;
        const answer = refused ? 'unsent' : outcomeUnknown ? 'unknown' : answerWhenNotSent(offlineAtAnswer, p);
        // Issue #4962: answered already — a callback threw after the 201. The text arrived: not a failure.
        if (!recordAnswer(record, answer)) return;
        // Issue #4417: a late answer to an older attempt (after a retry or an automatic resend) or
        // to a row that was discarded or confirmed changes nothing — whatever kind it is.
        if (attemptsRef.current.get(p.tempId) !== record) return;
        // Issue #4345 1c 再指示 2 (K1): not sent — not a failure (no error row, no resend spent).
        if (notSent) {
          revertNotSent(record, previous, prior);
          return;
        }
        const marks = {
          ...(takesNewKey(error) ? { nextKeyIsNew: true } : {}),
          ...(outcomeUnknown ? { keyMayHaveArrived: true, ownMayHaveArrived: true } : {}),
        };
        if (Object.keys(marks).length > 0) setPending((prev) => prev.map((cur) => (cur.tempId === p.tempId ? { ...cur, ...marks } : cur)));
        // Issue #4385: refused because of the role (409, nothing typed). The server answered, so
        // the row fails now (never parked) with the reason; a new send's text goes back to the
        // composer, which clears only what the server took. Also when the answer is late — the
        // clock already failed this very attempt (再指示 1): the row still takes the reason and the
        // record that its text went back, so a discard does not hand it back again. Only the row's
        // latest attempt (`attemptsRef`) counts: a late answer to an older attempt (after a retry
        // or an automatic resend) or to a row that was discarded or confirmed changes nothing.
        if (roleRefusal !== null) {
          const sameAttempt = (cur: PendingMessage) =>
            cur.tempId === p.tempId && (cur.status === 'sending' || cur.status === 'error');
          clearTimer(p.tempId);
          const firstAttempt = previous === undefined;
          const handedBack = onRoleRefusedRef.current?.(p.content, roleRefusal, { firstAttempt }) === true;
          if (handedBack) noteAttachmentNotReturned(p);
          setPending((prev) =>
            prev.map((cur) =>
              sameAttempt(cur)
                ? {
                    ...afterNotSent(cur),
                    roleRefusal,
                    returnedToComposer: cur.returnedToComposer || handedBack,
                  }
                : cur,
            ),
          );
          return;
        }
        // Issue #4535 (段 2 §3): the send fence stopped it (409 `SEND_TARGET_CHANGED`). The reason
        // is said either way. `not_sent`: the road of the role refusal above — the row fails now
        // with its text handed back once (a new send's only); `unknown`: never handed back, the
        // row goes on to the unknown outcome below.
        if (targetChanged !== null) {
          const firstAttempt = previous === undefined;
          if (targetChanged.sendOutcome === 'not_sent') {
            const sameAttempt = (cur: PendingMessage) =>
              cur.tempId === p.tempId && (cur.status === 'sending' || cur.status === 'error');
            clearTimer(p.tempId);
            const handedBack = onTargetChangedRef.current?.(p.content, targetChanged, { firstAttempt }) === true;
            if (handedBack) noteAttachmentNotReturned(p);
            setPending((prev) =>
              prev.map((cur) =>
                sameAttempt(cur)
                  ? {
                      ...afterNotSent(cur),
                      returnedToComposer: cur.returnedToComposer || handedBack,
                      targetChanged,
                    }
                  : cur,
              ),
            );
            return;
          }
          onTargetChangedRef.current?.(p.content, targetChanged, { firstAttempt });
        }
        // Issue #4503: nobody knows whether it arrived — not a failure, and nothing to retry.
        if (outcomeUnknown) {
          settleUnknown(p.tempId);
          // Issue #4638: told once, outside the updater (the row's latest attempt: checked above).
          onOutcomeUnknownRef.current?.(p.content, p.options, { operationKeys: [...p.operationKeys] });
          if (p.keyMayHaveArrived && stillUnknownReplay(error)) {
            onResendAnsweredRef.current?.('still-unknown');
          }
          return;
        }
        failPending(p.tempId, offlineAtAnswer);
      } finally {
        // Issue #4385 再指示 2: only this attempt stops being in flight; a newer one may still be.
        const attemptsLeft = inFlightRef.current.get(p.tempId);
        attemptsLeft?.delete(p);
        if (attemptsLeft && attemptsLeft.size === 0) inFlightRef.current.delete(p.tempId);
      }
    },
    [startTimer, failPending, revertNotSent, clearTimer, settleUnknown, noteAttachmentNotReturned, endAfterRefetch, tellResendAnswered],
  );

  const sendOptimistic = useCallback(
    (content: string, sendOptions: OptimisticSendOptions) => {
      const tempId = `pending-${seqRef.current++}`;
      // Issue #4638 S15 t3: the yes goes on the row, not into what is sent.
      const { resendOf, ...options } = sendOptions;
      const p: PendingMessage = {
        tempId,
        content,
        options,
        ...(resendOf ? { resendOf } : {}),
        operationKeys: [newSendOperationKey()],
        timestamp: new Date(),
        status: 'sending',
        queued: false,
        accepted: false,
        autoResendAttempted: false,
      };
      setPending((prev) => [...prev, p]);
      void dispatchSend(p);
    },
    [dispatchSend],
  );

  const retry = useCallback(
    (tempId: string, options?: RetryPendingOptions) => {
      const target = pendingRef.current.find((p) => p.tempId === tempId);
      if (!target) return;
      // Issue #4503: an unknown outcome may already be in the agent's session — sent again only
      // when the person confirmed it (then as a new send of the same text). A row still waiting
      // for its in-flight answer is not sent again at all.
      // Issue #4622: a held `unknown` row was confirmed already (its held attempt sent nothing): its [retry]
      // after the gate opens is that confirmed resend.
      if (target.status === 'unknown' && !target.gateHeld && options?.confirmedResend !== true) return;
      if (target.status === 'sending' && target.awaitingResponse) return;
      const nextKeys = keysOfNextAttempt(target);
      const waiting = attemptsRef.current.get(tempId)?.answer === 'waiting';
      const sameKey =
        nextKeys.operationKeys[nextKeys.operationKeys.length - 1] ===
        target.operationKeys[target.operationKeys.length - 1];
      const revived: PendingMessage = {
        ...target,
        ...nextKeys,
        // Issue #4962: an attempt still waiting may have arrived with the key it was sent with.
        ...(waiting ? { ownMayHaveArrived: true, ...(sameKey ? { keyMayHaveArrived: true } : {}) } : {}),
        status: 'sending',
        timestamp: new Date(),
        // Issue #2503: an explicit retry refills the automatic-resend budget —
        // the user asking again is a new attempt, not a continuation of the one
        // recovery already spent.
        queued: false,
        accepted: false,
        autoResendAttempted: false,
        heldNotSent: false,
        gateHeld: false,
        roleRefusal: undefined,
        awaitingResponse: false,
        // Issue #4962: the first attempt that may have arrived, kept over every later one.
        ...(target.status === 'unknown'
          ? { unknownBefore: target.unknownBefore ?? { timestamp: target.timestamp } }
          : {}),
      };
      setPending((prev) =>
        prev.map((p) => (p.tempId === tempId ? revived : p)),
      );
      // Issue #4345 1c 再指示 2: not sent, the row goes back to `target` (failed, as it was).
      void dispatchSend(revived, target);
    },
    [dispatchSend],
  );

  const discard = useCallback(
    (tempId: string): string | undefined => {
      const target = pendingRef.current.find((p) => p.tempId === tempId);
      clearTimer(tempId);
      inFlightRef.current.delete(tempId);
      attemptsRef.current.delete(tempId);
      setPending((prev) => prev.filter((p) => p.tempId !== tempId));
      // Issue #4385: a text already handed back to the composer is not handed back twice.
      // Issue #4503: nor is an unknown one's — back in the composer, one Enter would send it again
      // without the confirmation its row asks for.
      if (target?.status === 'unknown') return undefined;
      if (!target || target.returnedToComposer) return undefined;
      // Issue #4535 r5 (review H2), r7 (INV-V2a): a text the fence stopped goes back only with the tag
      // of the target it was going to (the composer's To may have changed since) — handed back by
      // that road itself, never returned here as a bare string for a plain insert.
      if (target.targetChanged) {
        onTargetChangedDiscardRef.current?.(target.content, target.targetChanged);
        return undefined;
      }
      return target.content;
    },
    [clearTimer],
  );

  // Prune pending messages whose send has ended, and stop their timers.
  // Side effects (timer clears, reconciled-set update) are kept OUT of the
  // setPending updater so the updater stays pure (React may double-invoke it).
  // Issue #4962: `pending` is a dependency too. A push can bring a history row before the 201 answer, and the
  // first send's key can already be in view when a later "not sent" changes only the row: the history does not
  // move, the row does.
  useEffect(() => {
    const { reconciledTempIds, endedByFirstSend } = computeReconciliation(pending, serverMessages);
    for (const p of pending) {
      if (reconciledTempIds.has(p.tempId) && reconciledTempIdsRef.current.has(p.tempId)) {
        reconciledTempIds.delete(p.tempId);
        endedByFirstSend.delete(p.tempId);
      }
    }
    if (reconciledTempIds.size === 0) return;
    // Issue #4638: a row still `sending` or `unknown` that its echo took — its text arrived. Told outside
    // the updater, once per row (a row ends once).
    for (const p of pending) {
      if (!reconciledTempIds.has(p.tempId) || (p.status !== 'sending' && p.status !== 'unknown')) continue;
      onDeliveredRef.current?.(
        p.content,
        p.options,
        deliveryInfo(
          p,
          hasLiveSame(pending, p.content, p.options, reconciledTempIds),
          serverMessages,
          waitingKeysRef.current,
        ),
      );
    }
    endedByFirstSend.forEach(({ archived }, tempId) => {
      tellResendAnswered(tempId, archived);
    });
    reconciledTempIds.forEach((id) => reconciledTempIdsRef.current.add(id));
    reconciledTempIds.forEach(clearTimer);
    reconciledTempIds.forEach((id) => attemptsRef.current.delete(id));
    setPending((cur) => cur.filter((p) => !reconciledTempIds.has(p.tempId)));
  }, [serverMessages, pending, clearTimer, tellResendAnswered]);

  // ==========================================================================
  // Issue #2503: connectivity
  // ==========================================================================

  /**
   * Going offline parks every message still on its way.
   *
   * This runs on the transition rather than waiting for the send to reject
   * because the interesting case is the one that never rejects: a fetch issued
   * as the signal dies can hang for the whole 30s window, and a message the
   * user posted from a tunnel should read as "waiting", not spend half a minute
   * pretending to send and then claim to have failed. Clearing the timer here
   * is the "オフライン中はカウントしない" half — the clock is restarted from the
   * moment the server answers again, not from the moment the send was made.
   *
   * Messages whose automatic resend is already spent are left alone: they are
   * on their last attempt by design, and parking them again would hand recovery
   * a second budget it is not supposed to have.
   *
   * Issue #4962: so is an unanswered one with an earlier attempt that may have arrived — parked, it would be
   * sent again unasked. Its clock runs on. Once answered 201 it is parked as any other: nothing is left to send.
   * All of it is read from the record of the row's latest attempt ({@link mayPark}): the rows here are the
   * rendered ones, and a row sent again since then keeps its new clock.
   */
  useEffect(() => {
    if (!offline) return;
    const parkable = pending.filter((p) => {
      const record = attemptsRef.current.get(p.tempId);
      return p.status === 'sending' && !p.queued && record !== undefined && mayPark(record);
    });
    if (parkable.length === 0) return;
    const ids = new Set(parkable.map((p) => p.tempId));
    ids.forEach(clearTimer);
    setPending((prev) =>
      prev.map((p) => (ids.has(p.tempId) && p.status === 'sending' && !p.queued ? { ...p, queued: true } : p)),
    );
  }, [offline, pending, clearTimer]);

  /**
   * The recovery edge: the server answered again, so ask it what it already has
   * before sending anything.
   *
   * Split in two (Issue #2535). The first effect decides *that* a round is owed
   * and the second one runs it, because the two need different triggers and the
   * single effect that did both was wrong on each count.
   *
   * **Arming** — what the old version got wrong. It recorded "a round is owed"
   * only while rendering a `reachable === false` state, which made the whole
   * mechanism depend on React committing a render in the gap between the network
   * coming back and the WebSocket reconnecting — 5ms, on the acceptance test's
   * own measurement, and comfortably inside one batch. Miss that render and
   * nothing is ever owed. So the debt is now recorded from a *standing* fact
   * instead: a parked message is itself proof that a round is outstanding,
   * whether or not the transition it was parked by was ever rendered.
   * Issue #4962: `offline` going away with a message still parked owes one more round. The WebSocket can stay
   * up while an HTTP request fails, so "offline" and "reachable" are both true for a while; the round that ran
   * then left the message parked, and neither of the other two facts changes when the next request succeeds.
   * As a dependency it starts a round in both directions: the one as `offline` comes is wasted, and harmless.
   *
   * **Firing** — the refetch is awaited rather than fired and forgotten because
   * it IS the duplicate check: `POST /send` has no dedupe key, so the only thing
   * that can tell a lost request from a lost *response* is whether the message
   * is in the transcript the server hands back. Landing the answer first also
   * gives the pruning effect its chance to drop the pendings that were delivered
   * all along. The request is published as a counter so that round, once begun,
   * is never restarted or torn down by an unrelated dependency moving — least of
   * all by the refetch it issued itself, which changes the very pending list the
   * arming effect watches.
   *
   * The resend is deferred one step further, to the effect below, via a token
   * raised a settle window *after* the refetch resolves — see
   * DEFAULT_RESEND_GRACE_MS for why resolving is not the same as having the
   * answer.
   */
  const recoveryOwedRef = useRef(false);
  const [recoveryRequest, setRecoveryRequest] = useState(0);
  const [recoveryToken, setRecoveryToken] = useState(0);
  // Read through a ref so retuning the window does not re-run the edge effect
  // (and re-arm a recovery that has already been handled).
  const graceRef = useRef(resendGraceMs);
  graceRef.current = resendGraceMs;

  // How many messages are parked for connectivity. A count rather than a
  // boolean so a second message joining the queue is a dependency change too.
  const parkedCount = pending.reduce(
    // Issue #4345 1c 再指示 2: a message held as not sent owes no automatic round.
    (n, p) => (p.queued && p.status === 'sending' && !p.heldNotSent ? n + 1 : n),
    0,
  );

  useEffect(() => {
    // Either fact owes a round: the connection is not confirmed, or something
    // is sitting in the queue waiting for one.
    if (!reachable || parkedCount > 0) recoveryOwedRef.current = true;
    if (!reachable || !recoveryOwedRef.current) return;
    recoveryOwedRef.current = false;
    if (!pendingRef.current.some((p) => p.status === 'sending')) return;
    setRecoveryRequest((n) => n + 1);
  }, [reachable, parkedCount, offline]);

  useEffect(() => {
    if (recoveryRequest === 0) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      try {
        await onSentRef.current?.();
      } catch {
        // A refetch that fails leaves the transcript as it was; the resend pass
        // below still runs, and its reconciliation check simply has older data
        // to work from. Stranding the queue would be the worse answer.
      }
      if (cancelled) return;
      timer = setTimeout(() => setRecoveryToken((n) => n + 1), graceRef.current);
    })();

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [recoveryRequest]);

  /**
   * One automatic resend per parked message, on the transcript the refetch just
   * produced.
   *
   * Issue #4962: decided on the record of the row's latest attempt, not on the rendered row — an answer may
   * have come after that render. The first that holds:
   *   - reconciled → it arrived after all; the pruning effect removes it and nothing is sent.
   *   - no record → discarded or confirmed since the render: nothing.
   *   - `waiting` or `sent` → an unanswered request is not evidence of a lost message (duplicating a prompt
   *     into an agent's session is worse than making the user press 再試行), and a 201 leaves only the echo
   *     to come. The clock is restarted, and the row is no longer parked, so that clock can end it.
   *   - an older attempt is still in flight → the clock only.
   *   - {@link mayResend} → resent, budget spent.
   *   - `held` → nothing: the person sends it.
   *   - else its answer settled the row — unless a callback threw first, which left it `sending`: `unknown` is
   *     settled as such, its clock running or not (it would fail the row, with a direct [retry]); one not sent
   *     gets a clock when it has none.
   */
  useEffect(() => {
    if (recoveryToken === 0) return;
    const current = pendingRef.current;
    const live = current.filter((p) => p.status === 'sending');
    if (live.length === 0) return;

    const { reconciledTempIds } = computeReconciliation(current, serverMessagesRef.current);

    const resend: PendingMessage[] = [];
    const restart: string[] = [];
    const unpark = new Set<string>();
    for (const p of live) {
      if (reconciledTempIds.has(p.tempId) || reconciledTempIdsRef.current.has(p.tempId))
        continue;
      const record = attemptsRef.current.get(p.tempId);
      if (!record) continue;
      if (record.answer === 'waiting' || record.answer === 'sent') {
        restart.push(p.tempId);
        unpark.add(p.tempId);
      } else if (inFlightRef.current.has(p.tempId)) {
        restart.push(p.tempId);
      } else if (mayResend(record.answer, hasEarlierUnknown(record.attempt))) {
        // The answer already carries the budget: `answerWhenNotSent` never says `unsent-parked` for an
        // attempt whose automatic resend is spent.
        resend.push(p);
      } else if (record.answer === 'unknown') {
        // Settled already since the render, it stays as it is; a row its clock failed becomes unknown too.
        settleUnknown(p.tempId);
      } else if (record.answer !== 'held' && !timersRef.current.has(p.tempId)) {
        // Settled since the render, it is not `sending` any more, and neither of these changes it.
        restart.push(p.tempId);
        unpark.add(p.tempId);
      }
    }

    restart.forEach(startTimer);
    // Issue #4962: not while offline — the caller may say "offline" and "reachable" at once (#2535), and the
    // row would be parked again at once, owing another round: a refetch without end.
    if (unpark.size > 0 && !offlineRef.current) {
      setPending((prev) => prev.map((p) => (unpark.has(p.tempId) && p.status === 'sending' && p.queued ? { ...p, queued: false } : p)));
    }
    if (resend.length === 0) return;

    const ids = new Set(resend.map((p) => p.tempId));
    const nextKeys = new Map(resend.map((p) => [p.tempId, keysOfNextAttempt(p)] as const));
    setPending((prev) =>
      prev.map((p) =>
        ids.has(p.tempId) ? { ...p, ...nextKeys.get(p.tempId)!, queued: false, autoResendAttempted: true } : p,
      ),
    );
    // Issue #4962: the key is kept as it was (unless the row needs a new one): the same key
    // tells the server this is the resend of the same send.
    // Issue #4345 1c 再指示 2: not sent (the page's gate refused it), the row stays parked with its
    // automatic resend not spent — the person retries after the recovery.
    resend.forEach((p) => {
      void dispatchSend(
        { ...p, ...nextKeys.get(p.tempId)!, queued: false, autoResendAttempted: true },
        { ...p, queued: true, autoResendAttempted: false, heldNotSent: true },
      );
    });
  }, [recoveryToken, startTimer, dispatchSend, settleUnknown]);

  // Clear all timers on unmount.
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const messages = useMemo(() => {
    if (pending.length === 0) return serverMessages;
    const { reconciledTempIds } = computeReconciliation(pending, serverMessages);
    const extra = pending
      .filter((p) => !reconciledTempIds.has(p.tempId))
      .map((p) => toChatMessage(p, worktreeId));
    return extra.length === 0 ? serverMessages : [...serverMessages, ...extra];
  }, [serverMessages, pending, worktreeId]);

  return { messages, pending, sendOptimistic, retry, discard };
}
