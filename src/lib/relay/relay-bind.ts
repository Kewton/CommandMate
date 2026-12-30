/**
 * The send half of a bound relay (Issue #3957).
 *
 * `send --reply-to` / `ask --async` open the relay BEFORE the message goes out
 * (#2377: a session that answers at once must not finish in the gap), so the
 * relay alone cannot say when its question reached the worker. Until this
 * module the delivery took the newest reply after the relay was OPENED — and a
 * send that queued for the input lock (S3) or failed (S5) was answered with
 * somebody else's reply.
 *
 * A relay opened with `bind: true` is instead tied to the one send that names
 * it, in four steps the send route drives:
 *
 *  1. **Reserve** ({@link reserveRelaySend}) — before any side effect, one
 *     conditional UPDATE under a fresh attempt id. A second send, a closed or
 *     expired relay, or one addressed elsewhere is refused and nothing is typed.
 *  2. **Boundary** ({@link RelaySendBinding.hooks}) — the REQUIRED hook the
 *     sender runs right before the first key (or right before opencode's HTTP
 *     dispatch). It writes the lower bound, the turn reading and the
 *     observation source in one UPDATE under the token; when that write fails
 *     the hook throws and the body is never typed.
 *  3. **Dispatch fallback** — opencode's HTTP send says whether a failed
 *     dispatch is known not to have sent (the keyboard's own input start then
 *     replaces the boundary) or cannot be told (the relay is held as
 *     `dispatch_unknown`).
 *  4. **Settle** ({@link RelaySendBinding.finishSettled}) — `sent`, `failed` or
 *     `unknown`, again under the token and the expected state, and the
 *     `sendOutcome` the route hands back to the CLI. A settle that fails does
 *     not change it; the route then says `relaySettled: false` (Issue #4535).
 *
 * Nothing here awaits inside a DB transaction, and nothing here delivers: the
 * delivery reads what this module wrote (`relay-delivery`).
 *
 * @module lib/relay/relay-bind
 */

import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import {
  explainRelayBindRefusal,
  recordRelayInputBoundary,
  reserveRelayBind,
  settleRelaySendState,
  type RelayBindRefusal,
  type SettleRelaySendStateInput,
} from '@/lib/db/relay-db';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type {
  DispatchFailureVerdict,
  InputBoundaryHooks,
  InputBoundaryKind,
} from '@/lib/session/instance-input-lock';
import type { SendAttemptState } from '@/lib/session/send-attempt-types';
import type { NotSentPart } from '@/lib/session/not-sent-settlement';
import { relayObservationSource, relayServerBootId } from '@/lib/relay/relay-boot';
import type { RelayObsState } from '@/lib/relay/types';
import { createLogger } from '@/lib/logger';
import { RelayReservationLostError } from '@/lib/session/send-fence-outcome';
import { getOrInitGlobal } from '../global-state';

const logger = createLogger('relay-bind');

/** crypto.randomUUID() output; anything else was never a relay id. */
const RELAY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the send API tells the CLI about the message, for a bound relay. */
export type RelaySendOutcome = 'sent' | 'not_sent' | 'unknown';

/** Hold reasons this module writes. Published as is. */
export const RELAY_HOLD_REASONS = {
  sendUnknown: 'send_unknown',
  dispatchUnknown: 'dispatch_unknown',
  generationChanged: 'generation_changed',
  noInputBoundary: 'no_input_boundary',
  serverRestarted: 'server_restarted',
  serverRestartedBeforeInput: 'server_restarted_before_input',
} as const;

/** The turn record as the send route reads it at the boundary. */
export interface RelayTurnReading {
  open: boolean;
  generation: number | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __relayObservedTools: Map<string, { attemptId: string; cliToolId: CLIToolType }> | undefined;
}

/**
 * Issue #4498: the tool whose session a bound send's boundary was observed in, by
 * relay id, for the attempt that wrote it. The ledger stores ids only (#2377), and
 * an ad-hoc id sent with `--agent` resolves to the worktree's default without it,
 * so the judgement right after the send would otherwise read another tool's rows
 * and generation. In memory (a restart forgets it; the judgement then resolves as
 * before), on `globalThis` (#1736): the route's bundle writes it, the delivery reads it.
 */
const observedTools = getOrInitGlobal(
  '__relayObservedTools',
  () => new Map<string, { attemptId: string; cliToolId: CLIToolType }>()
);

/**
 * Issue #4498: take the tool the boundary of `relayId`'s attempt `attemptId` was
 * observed in, or null when this process did not record one for that attempt.
 * The entry is removed either way (one judgement per send).
 */
export function takeRelayObservedTool(relayId: string, attemptId: string | null): CLIToolType | null {
  const entry = observedTools.get(relayId);
  observedTools.delete(relayId);
  return entry && attemptId !== null && entry.attemptId === attemptId ? entry.cliToolId : null;
}

/** What a bound send needs to know about its target. */
export interface RelaySendTarget {
  relayId: string;
  worktreeId: string;
  cliToolId: CLIToolType;
  /** The resolved instance; the primary instance's id is its tool id (#868). */
  instanceId: string;
  /** Whether the tool's hooks report both a turn start and its `stop`. */
  hooksReportTurns: boolean;
  /** Read the turn record now (same reading as the route's `turnOpenAtSend`). */
  readTurn: () => RelayTurnReading;
}

/** How the send ended, as the route saw it. */
export type RelaySendResult =
  /** The send service answered ok: the body was submitted and recorded. */
  | { kind: 'sent'; messageId: string; generationAfter: number | null }
  /**
   * Anything else. `attempt` is the send service's own record of this attempt
   * when it reached that far (`sent` there with a throw here means the history
   * write failed after the transport succeeded).
   */
  | { kind: 'failed'; attempt: SendAttemptState | null };

/**
 * Issue #4535 (I4): how a bound send ended, and whether the relay's ledger now
 * says so. `settled: false` (the write threw or moved nothing) never changes `outcome`.
 */
export interface RelaySendSettlement {
  outcome: RelaySendOutcome;
  settled: boolean;
}

/** {@link reserveRelaySend}'s answer. */
export type ReserveRelaySendResult =
  | { ok: true; binding: RelaySendBinding }
  | { ok: false; refusal: RelayBindRefusal | { status: 500; code: 'RELAY_BIND_FAILED'; message: string } };

/**
 * Reserve a bound relay for this send attempt, before any side effect.
 *
 * 400 for an id that is not a relay id, a legacy relay or one addressed to
 * another session; 409 for a closed, expired or already reserved one; 500 when
 * the ledger cannot be written. None of them types anything.
 */
export function reserveRelaySend(
  db: Database.Database,
  target: RelaySendTarget,
  now = Date.now()
): ReserveRelaySendResult {
  if (!RELAY_ID_PATTERN.test(target.relayId)) {
    return {
      ok: false,
      refusal: { status: 400, code: 'RELAY_BIND_INVALID', message: 'relayId must be a relay id' },
    };
  }
  const attemptId = randomUUID();
  try {
    const reserved = reserveRelayBind(db, {
      relayId: target.relayId,
      attemptId,
      owner: relayServerBootId(),
      worktreeId: target.worktreeId,
      instanceId: target.instanceId,
      now,
    });
    if (!reserved) {
      return {
        ok: false,
        refusal: explainRelayBindRefusal(db, target.relayId, target.worktreeId, target.instanceId, now),
      };
    }
  } catch (error) {
    logger.warn('relay-bind-reserve-failed', {
      relayId: target.relayId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      ok: false,
      refusal: { status: 500, code: 'RELAY_BIND_FAILED', message: 'Failed to reserve the relay' },
    };
  }
  logger.info('relay-bind-reserved', { relayId: target.relayId, attemptId });
  return { ok: true, binding: new RelaySendBinding(db, target, attemptId) };
}

/** Where opencode's HTTP dispatch stands, if one was made. */
type DispatchState = 'none' | 'pending' | 'not_sent' | 'unknown';

/**
 * One reserved send attempt. Created by {@link reserveRelaySend}.
 *
 * Every write is keyed on the attempt id, so a write from an attempt that has
 * lost the relay (cancelled, expired, recovered after a restart) changes
 * nothing.
 */
export class RelaySendBinding {
  private generationBefore: number | null = null;
  private boundaryWritten = false;
  private observationInvalid = false;
  private refused = false;
  private dispatch: DispatchState = 'none';
  /** A later HTTP dispatch noted after one ended `unknown`, not (yet) failed. */
  private retryDispatchOpen = false;
  /**
   * Issue #4535 (C6): whether {@link onDispatchFailed}'s hold (`unknown`) reached the
   * ledger. False when its write threw or moved nothing; {@link finishSettled} says it.
   */
  private dispatchHoldSettled = true;
  /**
   * Issue #4961: whether the settlement {@link notSentPart} went into moved the relay's row;
   * null when none was asked for. False until that settlement commits.
   */
  private notSentSettled: boolean | null = null;

  constructor(
    private readonly db: Database.Database,
    readonly target: RelaySendTarget,
    readonly attemptId: string
  ) {}

  get relayId(): string {
    return this.target.relayId;
  }

  /** Remember the session's generation before the send begins. */
  begin(generationBefore: number | null): void {
    this.generationBefore = generationBefore;
  }

  /** The hooks to hand the send service (`sendUserMessage({ inputBoundary })`). */
  hooks(): InputBoundaryHooks {
    return {
      beforeInput: (at, kind) => this.beforeInput(at, kind),
      onDispatchFailed: (verdict) => this.onDispatchFailed(verdict),
    };
  }

  private beforeInput(at: Date, kind: InputBoundaryKind): void {
    // A dispatch that may already have delivered: the keyboard fallback is the
    // operator's message and is typed as before, but it says nothing new about
    // the relay, which stays held. A further HTTP dispatch (opencode's image
    // send falling back to its text send) is remembered: only its delivery may
    // lift the hold.
    if (this.dispatch === 'unknown') {
      if (kind === 'dispatch') this.retryDispatchOpen = true;
      return;
    }

    const reading = this.target.readTurn();
    const sameGeneration = reading.generation === this.generationBefore;
    const obsState: RelayObsState = !sameGeneration
      ? 'invalid'
      : this.target.hooksReportTurns
        ? 'valid'
        : 'turn_unknown';
    const turnOpenAtSend = this.target.hooksReportTurns && sameGeneration ? reading.open : null;

    let written: boolean;
    try {
      written = recordRelayInputBoundary(this.db, {
        relayId: this.target.relayId,
        attemptId: this.attemptId,
        at: at.getTime(),
        kind,
        turnOpenAtSend,
        obsState,
        obsSource: relayObservationSource(this.target.worktreeId, this.target.cliToolId, this.target.instanceId),
        replaceDispatch: this.dispatch === 'not_sent',
      });
    } catch (error) {
      this.refused = true;
      throw error;
    }
    if (!written) {
      this.refused = true;
      // Issue #4534 (PR-B): typed, so the classification reads it as this request's (message unchanged).
      throw new RelayReservationLostError(`relay ${this.target.relayId} is no longer reserved for this send`);
    }
    this.boundaryWritten = true;
    observedTools.set(this.target.relayId, { attemptId: this.attemptId, cliToolId: this.target.cliToolId });
    this.observationInvalid = obsState === 'invalid';
    if (kind === 'dispatch') this.dispatch = 'pending';
  }

  private onDispatchFailed(verdict: DispatchFailureVerdict): void {
    // Issue #3957: once one dispatch of this send may have delivered, a later
    // attempt that did not deliver proves nothing about the first — `unknown`
    // stays, and only a delivered send can change it.
    if (this.dispatch === 'unknown') {
      this.retryDispatchOpen = false;
      return;
    }
    if (verdict === 'not_sent') {
      // The HTTP boundary is discarded: the keyboard's own input start, which
      // comes after the lock wait, replaces it. The HTTP time must not be the
      // lower bound, or a reply that ended while the fallback queued is taken.
      this.dispatch = 'not_sent';
      return;
    }
    this.dispatch = 'unknown';
    // Issue #4535 (C6・INV-S4): the hold is bookkeeping; a write that fails changes no
    // fact (`unknown` stays), and the end of the send says the ledger was not written.
    try {
      this.dispatchHoldSettled = settleRelaySendState(this.db, {
        relayId: this.target.relayId,
        attemptId: this.attemptId,
        from: ['input_started'],
        to: 'unknown',
        holdReason: RELAY_HOLD_REASONS.dispatchUnknown,
      });
    } catch (error) {
      this.dispatchHoldSettled = false;
      logger.warn('relay-bind-settle-failed', {
        relayId: this.target.relayId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Record how the send ended and say what the CLI may do with the relay.
   *
   * `not_sent` only when nothing can have reached the worker: the boundary hook
   * refused, the send service said `not-sent`, or the send stopped before the
   * boundary with no attempt recorded. A failure the service could not place —
   * after the boundary, or recorded `indeterminate` before it — is `unknown`
   * (held, never cancelled by the CLI).
   */
  finish(result: RelaySendResult): RelaySendOutcome {
    return this.finishSettled(result).outcome;
  }

  /**
   * Issue #4535 (I4): {@link finish} with whether the ledger now says it. The
   * outcome is the attempt's fact and does not depend on the write: a settle that
   * throws or moves no row (the relay was closed meanwhile) is `settled: false`.
   * Issue #4961: a `not_sent` whose write went into {@link notSentPart}'s settlement is only
   * reported here — writing it now would settle the relay without the send's other records.
   */
  finishSettled(result: RelaySendResult): RelaySendSettlement {
    // Issue #4498: only a sent attempt is judged (and takes the entry); drop the rest.
    if (result.kind !== 'sent') observedTools.delete(this.target.relayId);
    const { outcome, write } = this.decide(result);
    if (outcome === 'not_sent' && this.notSentSettled !== null) return { outcome, settled: this.notSentSettled };
    // No write of its own: the dispatch's hold, written when it failed, says it.
    if (write === null) return { outcome, settled: this.dispatchHoldSettled };
    try {
      return { outcome, settled: settleRelaySendState(this.db, write) };
    } catch (error) {
      logger.warn('relay-bind-settle-failed', {
        relayId: this.target.relayId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { outcome, settled: false };
    }
  }

  /**
   * Issue #4961: this relay's part of settling a send that was not sent, for a caller that puts
   * it in that settlement at once. Null when the relay does not say `not_sent` of a failure
   * recorded as `attempt` (a dispatch may have delivered): {@link finishSettled} records that alone.
   */
  notSentPart(attempt: SendAttemptState | null): NotSentPart | null {
    const { outcome, write } = this.decide({ kind: 'failed', attempt });
    if (outcome !== 'not_sent' || write === null) return null;
    this.notSentSettled = false;
    return {
      record: 'relay',
      id: this.target.relayId,
      apply: (db) => settleRelaySendState(db, write),
      committed: (changed) => {
        this.notSentSettled = changed;
      },
    };
  }

  /** The outcome of `result`, and the ledger write that records it (null for none). */
  private decide(result: RelaySendResult): { outcome: RelaySendOutcome; write: SettleRelaySendStateInput | null } {
    const base = { relayId: this.target.relayId, attemptId: this.attemptId };
    if (this.dispatch === 'unknown') {
      // A later HTTP dispatch that delivered: the message is in, and the first
      // dispatch's boundary (the earlier one) stays the lower bound.
      if (result.kind === 'sent' && this.retryDispatchOpen) {
        // The same generation check as the ordinary `sent` below: a relaunch
        // keeps the relay held, and says why, rather than reading as cleared.
        const relaunched = this.observationInvalid || result.generationAfter !== this.generationBefore;
        return {
          outcome: 'sent',
          write: {
            ...base,
            from: ['unknown'],
            to: 'sent',
            inputMessageId: result.messageId,
            ...(relaunched
              ? { holdReason: RELAY_HOLD_REASONS.generationChanged, invalidateObservation: true }
              : { clearHoldReason: true }),
          },
        };
      }
      // Already held `unknown` when the dispatch failed (`onDispatchFailed`).
      return { outcome: 'unknown', write: null };
    }

    if (result.kind === 'sent') {
      if (!this.boundaryWritten) {
        // A sender that reported neither an input start nor a dispatch. The
        // reply cannot be bounded, so the relay is held rather than guessed.
        return {
          outcome: 'unknown',
          write: { ...base, from: ['awaiting'], to: 'unknown', holdReason: RELAY_HOLD_REASONS.noInputBoundary },
        };
      }
      const relaunched = this.observationInvalid || result.generationAfter !== this.generationBefore;
      return {
        outcome: 'sent',
        write: {
          ...base,
          from: ['input_started'],
          to: 'sent',
          inputMessageId: result.messageId,
          holdReason: relaunched ? RELAY_HOLD_REASONS.generationChanged : null,
          invalidateObservation: relaunched,
        },
      };
    }

    // The history write failed after the transport confirmed the submit.
    if (result.attempt === 'sent') {
      return {
        outcome: 'unknown',
        write: { ...base, from: ['awaiting', 'input_started'], to: 'unknown', holdReason: RELAY_HOLD_REASONS.sendUnknown },
      };
    }
    // Issue #4535 (P2-2): `failed` only for an attempt that can say nothing was typed —
    // the boundary hook refused, the service recorded `not-sent`, or nothing was
    // recorded before the boundary. One recorded `indeterminate` (a dispatch or a
    // body the fence saw start) is `unknown` even before the boundary.
    const nothingTyped =
      this.refused || result.attempt === 'not-sent' || (!this.boundaryWritten && result.attempt === null);
    if (nothingTyped) {
      return { outcome: 'not_sent', write: { ...base, from: ['awaiting', 'input_started'], to: 'failed' } };
    }
    return {
      outcome: 'unknown',
      write: {
        ...base,
        from: this.boundaryWritten ? ['input_started'] : ['awaiting', 'input_started'],
        to: 'unknown',
        holdReason: RELAY_HOLD_REASONS.sendUnknown,
      },
    };
  }
}
