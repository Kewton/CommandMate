/**
 * Getting B's answer into A's composer (Issue #2377).
 *
 * ## Two moments, one path
 *
 * Something has to notice that B finished. Two things do, and they are the two
 * `lib/polling/structured-history-gate`'s header describes:
 *
 *  - **Tools with a transcript** (claude, codex, antigravity, command-code, and
 *    opencode over its stream). Their reader answers `true` only for a turn the
 *    agent has CLOSED, which is a stronger statement than any amount of quiet,
 *    so the capture is delivered as soon as it lands. Both triggers of that
 *    capture — the Stop hook and the poller — reach the same function, which is
 *    why this module needs one hook and not two. For these five the transcript
 *    is also the ONLY thing a reply may be read from: the poller's own scrape
 *    of the same turn arrives first and carries junk (Issue #2401), so an
 *    unmarked row is stepped over and the marked one waited for.
 *  - **Tools without one** (copilot, gemini, vibe-local). What a finished turn
 *    leaves behind is the poller's copy of the SCREEN, judged by a string
 *    analysis of a frame that may still be being drawn. The Issue asks for
 *    「完了検知 + 数秒の静穏」, and {@link RELAY_SCRAPE_QUIET_MS} is that quiet:
 *    the newest row is re-read after the delay and only delivered once it has
 *    stopped moving.
 *
 * ## Deciding is not delivering
 *
 * A finished turn produces a STASH, not a send. A is frequently mid-turn when B
 * finishes, and typing into a running composer interrupts it — so the body waits
 * in the ledger (durable, survives a restart) and the pump retries it whenever
 * A is next able to take it. That separation is also what makes the double
 * detection harmless: `stashRelayPayload` is guarded on `pending_kind IS NULL`,
 * so two producers finding one turn cost one delivery.
 *
 * Nothing here throws. Every entry point is called from a poller tick, a hook
 * receiver or a timer, and in all three a failure must cost the relay, never the
 * caller.
 *
 * @module lib/relay/relay-delivery
 */

import { randomUUID } from 'crypto';
import { runWithSendTicket, type SendTicketHandle } from '@/lib/session/terminal-fence';
import {
  classifySendFenceOutcome,
  reportSendFenceOutcome,
  type SendFenceOutcome,
} from '@/lib/session/send-fence-outcome';
import { relaySendTicketInit } from '@/lib/session/send-target-names';
import type Database from 'better-sqlite3';
import { getDbInstance } from '@/lib/db/db-instance';
import {
  claimRelayPayloadDelivery,
  clearRelayHeldCandidates,
  clearRelayPending,
  clearRelayPendingReplyUnlessHeld,
  completeRelayPayloadDelivery,
  completeRelayPromptDelivery,
  completeRelayReplyDelivery,
  getRelayBinding,
  getRelayById,
  getRelayPendingPayload,
  holdRelayPayloadDelivery,
  listDeliverableRelayPayloads,
  listExpiredOpenRelays,
  listOpenRelaysTo,
  markRelayExpired,
  RELAY_DELIVERY_SERVER_RESTARTED,
  recoverInterruptedRelayDeliveryRefs,
  releaseRelayPayloadDelivery,
  replaceRelayPromptWithPendingReply,
  stashRelayPayload,
  type RelayPayloadAttemptRef,
} from '@/lib/db/relay-db';
import { getLatestOpenPromptMessage, relayRequestId } from '@/lib/db/chat-db';
import { LIVE_RELAY_SQL } from '@/lib/db/relay-bind-db-base';
import { resolveReadersLocale } from '@/lib/push/model-change-push-notifier';
import { sendUserMessage } from '@/lib/session/send-user-message';
import type { SendAttemptReason, SendAttemptState } from '@/lib/session/send-attempt-types';
import { buildRelayExpiredMessage } from '@/lib/relay/relay-messages';
import { relayServerBootId } from '@/lib/relay/relay-boot';
import {
  findWorkerCompletions,
  findWorkerReply,
  notifyPromptForRelay,
  observationStillHolds,
  recoverBoundRelays,
  requiresTurnRow,
  senderLabel,
  stashBoundReply,
  stashPromptNotice,
  stashReplyForOpenRelays,
  type RelayWorkerRef,
} from '@/lib/relay/relay-bound-reply';
import { findRelayToolPolicyDenial, RELAY_SCRAPE_QUIET_MS } from '@/lib/relay/relay-policy';
import { withdrawRelay } from '@/lib/relay/relay-service';
import { readUsageDeclaration } from '@/lib/tool-policy/declaration';
import { findRelayHoldReason } from '@/lib/relay/relay-readiness';
import {
  noteRelayDeliveryAttempt,
  pruneRelayDeliveryBlocks,
  resetRelayDeliveryBlocks,
  type RelayDeliveryBlockEntry,
} from '@/lib/relay/relay-delivery-block';
import {
  resolveRelayEndpointTool,
  resolveRelaySession,
  tryResolveRelayDeliveryTarget,
  type RelayDeliveryTarget,
  type ResolvedRelaySession,
} from '@/lib/relay/relay-session-ref';
import { takeRelayObservedTool } from '@/lib/relay/relay-bind';
import { writeRelaySystemLine } from '@/lib/relay/relay-system-line';
import {
  claimRelayDelivery,
  isRelayDeliveryClaimed,
  releaseRelayDelivery,
  resetRelayDeliveryClaims,
} from '@/lib/relay/relay-delivery-claims';
import {
  isOpenRelayState,
  OPEN_RELAY_STATES,
  type RelayPendingKind,
  type SessionRelay,
} from '@/lib/relay/types';
import { createLogger } from '@/lib/logger';
import { getOrInitGlobal } from '../global-state';
import type { CLIToolType } from '@/lib/cli-tools/types';

// Issue #3996: the reply/notice decisions moved; their public names stay here.
export { findWorkerReply, recoverBoundRelays, type RelayWorkerRef };

const logger = createLogger('relay-delivery');

/** How many passes one pump makes when a pass promoted a reply (Issue #3957). */
const PUMP_PASSES_MAX = 3;

/** How many times the scrape path re-reads before it gives up on stability. */
const SCRAPE_STABILITY_ATTEMPTS = 3;

/**
 * How long the scrape path holds out for the transcript row.
 *
 * Issue #2386 measured the gap on codex 0.153.4 at 5.2 s: the scraper writes
 * the pane into the ledger in the millisecond before the send, and the rollout
 * reader writes the real answer about five seconds after the completion was
 * already announced. Three times the measured gap, the same window `ask` holds,
 * and spent only when the ledger has nothing marked yet — a worker whose
 * transcript already landed stashes on the first read.
 *
 * When it does elapse nothing is delivered. That is the safe direction and not
 * a lost answer: the relay is a STANDING instruction, so the transcript
 * reader's own `settled` announcement (or the next completion) still delivers,
 * and if neither ever comes the requester is told by the expiry notice rather
 * than by a footer line dressed up as the reply.
 */
const RELAY_TURN_ROW_GRACE_MS = 15_000;

/** How often the grace above re-reads the ledger. */
const RELAY_TURN_ROW_POLL_MS = 1_000;

/**
 * Relays being delivered right now, by id.
 *
 * On `globalThis` for the reason every shared map in this subsystem is (#1736):
 * under `next dev` the poller's bundle and the hook receiver's bundle would each
 * get a private copy of a module-scoped set, and a lock only one of two bundles
 * can see is not a lock.
 */
declare global {
  // eslint-disable-next-line no-var
  var __relayDeliveryInFlight: Set<string> | undefined;
  // eslint-disable-next-line no-var
  var __relayPumpRunning: boolean | undefined;
  // eslint-disable-next-line no-var
  var __relayRecoveredBootId: string | undefined;
  // eslint-disable-next-line no-var
  var __relayPumpAgain: boolean | undefined;
  // eslint-disable-next-line no-var
  var __relayAttemptsRecoveredBootId: string | undefined;
  // eslint-disable-next-line no-var
  var __relayRosterRequesters: Map<string, CLIToolType> | undefined;
}

const inFlight = getOrInitGlobal('__relayDeliveryInFlight', () => new Set<string>());
/**
 * Issue #4498 r1: the tool a relay's requester was last resolved to from its
 * roster row, per relay id. A later resolution that no longer comes from the
 * roster (the row was removed) and names another tool is held, not typed into:
 * the same instance id under the worktree's default tool is a different
 * session. In memory, so a restart forgets it (the ledger records ids only).
 */
const rosterRequesters = getOrInitGlobal('__relayRosterRequesters', () => new Map<string, CLIToolType>());

/** Forget every in-flight delivery. Test seam. */
export function resetRelayDeliveryState(): void {
  inFlight.clear();
  resetRelayDeliveryClaims();
  // Issue #4105: a restart forgets the last attempts' observations too.
  resetRelayDeliveryBlocks();
  rosterRequesters.clear();
  globalThis.__relayPumpRunning = false;
  globalThis.__relayRecoveredBootId = undefined;
  globalThis.__relayAttemptsRecoveredBootId = undefined;
}

/**
 * The bound send was confirmed: judge what was held for it (Issue #3957).
 *
 * The EARLIEST turn at or after the boundary is taken — not the newest: when
 * two turns ended before the send was confirmed, the first one after the
 * boundary is the one this request started. It is re-read from the boundary
 * (the held candidates are the record of what was seen, ordered by the same
 * key), and the held list is dropped. The worker's open prompt is judged at the same moment: a dialog
 * that appeared after the boundary and is still open is told now (its opening
 * edge fired while the send was unconfirmed and will not fire again); one
 * already answered is not.
 *
 * Issue #4498: the worker is observed as the session the send typed into — the
 * tool its boundary was recorded with ({@link takeRelayObservedTool}), whose
 * generation that boundary holds and whose turns the poller reports — not as
 * the tool the `to` end resolves to without a request. For an ad-hoc id sent
 * with `--agent claude` in a codex worktree those differ, and re-resolving read
 * codex's rows and generation: nothing to take, or a `generation_changed` hold
 * that invalidated the relay so the reply never came back. Without a record
 * (another process, a restart) the end is resolved as before.
 *
 * Never throws; called by the send route right after it settled the send.
 */
export function evaluateRelayAfterSend(relayId: string): void {
  try {
    const db = getDbInstance();
    const binding = getRelayBinding(db, relayId);
    const observedTool = takeRelayObservedTool(relayId, binding?.bindAttemptId ?? null);
    if (!binding) return;
    const { relay } = binding;
    if (relay.sendState !== 'sent' || !isOpenRelayState(relay.state) || relay.inputBoundaryAt === null) return;
    const worker: RelayWorkerRef = {
      worktreeId: relay.to.worktreeId,
      cliToolId: observedTool ?? resolveRelaySession(db, relay.to).cliToolId,
      instanceId: relay.to.instanceId,
    };
    const boundary = relay.inputBoundaryAt;
    const now = Date.now();

    const decided = db.transaction((): boolean => {
      clearRelayHeldCandidates(db, relayId);
      if (!observationStillHolds(db, worker, binding)) return false;
      // Re-read from the boundary rather than trusting what was held: the
      // held list was read from `createdAt` (before the boundary existed) and
      // may have spent the scan's bound on rows before it. The order is the
      // same key either way — each turn's first row.
      const [first] = findWorkerCompletions(db, worker, boundary);
      return first ? stashBoundReply(db, worker, binding, first.row, now) : false;
    })();

    const prompted = decided ? false : notifyPromptForRelay(db, worker, relayId);
    if (decided || prompted) void pumpRelayDeliveries();
  } catch (error) {
    logger.warn('relay-after-send-failed', {
      relayId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}


/**
 * {@link recoverBoundRelays}, once per boot; and the delivery attempts the
 * previous boot left `attempting` are held as `uncertain` (Issue #4064).
 *
 * The second step is marked done only once it succeeded, and is safe to run
 * again (it never touches this boot's own attempts). Until it has run, the
 * rows it would hold are not listed for delivery anyway — `attempting` is
 * already a hold — so a failure here costs a label, never a second send.
 */
function ensureRelayRecovery(db: Database.Database): void {
  const boot = relayServerBootId();
  if (globalThis.__relayAttemptsRecoveredBootId !== boot) {
    try {
      const held = recoverInterruptedRelayDeliveryRefs(db, boot);
      globalThis.__relayAttemptsRecoveredBootId = boot;
      if (held.length > 0) logger.info('relay-interrupted-deliveries-held', { held: held.length });
      // Issue #4082: each attempt this recovery moved to `uncertain` — and
      // only those — is told to its requester, once.
      for (const ref of held) {
        const relay = getRelayById(db, ref.relayId);
        if (!relay) continue;
        noteRelayHeld(db, relay, resolveRelaySession(db, relay.from), ref, relay.deliveryHold?.kind ?? null, RELAY_DELIVERY_SERVER_RESTARTED);
      }
    } catch (error) {
      logger.warn('relay-delivery-recovery-failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (globalThis.__relayRecoveredBootId === boot) return;
  globalThis.__relayRecoveredBootId = boot;
  try {
    recoverBoundRelays(db);
  } catch (error) {
    logger.warn('relay-recovery-failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Sleep, so the scrape path can wait out its quiet window. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Hold out for the transcript row this scrape got ahead of, then stash it.
 *
 * Called for a tool whose answers come out of a transcript, on the completion
 * edge the POLLER raised — which is the edge that fires early. #2386 measured
 * the reader landing about five seconds behind it, so re-reading beats both
 * giving up on the first look and delivering what is there instead.
 *
 * The re-read is {@link stashReplyForOpenRelays} and not
 * {@link findWorkerReply}, because "is there an answer yet" has to be asked per
 * relay against that relay's own `createdAt`: a marked row older than the relay
 * answered somebody else's question and must not end the wait. The stash itself
 * is guarded on `pending_kind IS NULL`, so asking repeatedly costs reads and
 * never a second payload.
 *
 * Returns having delivered nothing when the grace elapses. See
 * {@link RELAY_TURN_ROW_GRACE_MS} for why that is the safe direction.
 */
async function deliverWhenTranscriptCatchesUp(
  db: Database.Database,
  worker: RelayWorkerRef
): Promise<void> {
  const deadline = Date.now() + RELAY_TURN_ROW_GRACE_MS;
  for (;;) {
    if (stashReplyForOpenRelays(db, worker, Date.now()) > 0) {
      void pumpRelayDeliveries();
      return;
    }
    if (Date.now() >= deadline) break;
    await sleep(RELAY_TURN_ROW_POLL_MS);
  }
  logger.info('relay-scrape-row-not-transcript-backed', {
    worktreeId: worker.worktreeId,
    cliToolId: worker.cliToolId,
    instanceId: worker.instanceId,
    graceMs: RELAY_TURN_ROW_GRACE_MS,
  });
}

/**
 * B finished a turn. Deliver it, or arrange to.
 *
 * @param worker - The session that finished
 * @param options.settled - True when the completion came from the agent's own
 *   transcript, i.e. the turn is closed and no quiet window is needed
 */
export async function notifyRelayTurnCompleted(
  worker: RelayWorkerRef,
  options: { settled: boolean }
): Promise<void> {
  try {
    const db = getDbInstance();
    const waiting = listOpenRelaysTo(db, {
      worktreeId: worker.worktreeId,
      instanceId: worker.instanceId,
    });
    if (waiting.length === 0) return;

    if (options.settled) {
      if (stashReplyForOpenRelays(db, worker, Date.now()) > 0) void pumpRelayDeliveries();
      return;
    }

    // The scrape path, and it forks on who is allowed to write this worker's
    // answers. A tool with a transcript has an authoritative record, so the
    // scraped row this announcement is about is not a candidate at all — the
    // relay waits for the marked one instead of watching an unmarked one hold
    // still (Issue #2401).
    if (requiresTurnRow(worker.cliToolId)) {
      await deliverWhenTranscriptCatchesUp(db, worker);
      return;
    }

    // The scrape path. The row that is newest now may be a frame mid-draw, so
    // the delivery waits until the newest row stops changing — bounded, because
    // an agent that keeps writing is an agent whose next completion will trigger
    // this again anyway.
    let previousId: string | null = null;
    for (let attempt = 0; attempt < SCRAPE_STABILITY_ATTEMPTS; attempt += 1) {
      const before = findWorkerReply(db, worker, 0);
      previousId = before?.id ?? null;
      await sleep(RELAY_SCRAPE_QUIET_MS);
      const after = findWorkerReply(db, worker, 0);
      if ((after?.id ?? null) === previousId) {
        if (stashReplyForOpenRelays(db, worker, Date.now()) > 0) void pumpRelayDeliveries();
        return;
      }
    }
    logger.info('relay-scrape-never-settled', {
      worktreeId: worker.worktreeId,
      instanceId: worker.instanceId,
      attempts: SCRAPE_STABILITY_ATTEMPTS,
    });
  } catch (error) {
    logger.warn('relay-turn-completed-failed', {
      worktreeId: worker.worktreeId,
      instanceId: worker.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * B stopped on a confirmation. Tell A, once per distinct dialog.
 *
 * The relay stays OPEN: answering the prompt lets B finish, and the reply is
 * delivered from the `prompt` state. What changes is that A now knows why
 * nothing has arrived, which is the whole difference between a delegation that
 * is slow and one that is stuck.
 */
export function notifyRelayPromptWaiting(worker: RelayWorkerRef): void {
  try {
    const db = getDbInstance();
    const relays = listOpenRelaysTo(db, {
      worktreeId: worker.worktreeId,
      instanceId: worker.instanceId,
    });
    if (relays.length === 0) return;

    const prompt = getLatestOpenPromptMessage(
      db,
      worker.worktreeId,
      worker.cliToolId,
      worker.instanceId
    );
    if (!prompt) return;

    let stashed = 0;
    for (const relay of relays) {
      // Issue #3957: a bound relay is told only about a dialog of its own send.
      if (stashPromptNotice(db, worker, relay, prompt)) stashed += 1;
    }
    if (stashed > 0) void pumpRelayDeliveries();
  } catch (error) {
    logger.warn('relay-prompt-notify-failed', {
      worktreeId: worker.worktreeId,
      instanceId: worker.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Close every relay whose deadline has passed, telling A once.
 *
 * The stash goes in BEFORE the state changes, because `stashRelayPayload` only
 * accepts an open relay — and the once-ness the Issue asks for comes from
 * {@link markRelayExpired} being a guarded update, not from this ordering.
 */
export function sweepExpiredRelays(db: Database.Database, now = Date.now()): number {
  let expired = 0;
  for (const relay of listExpiredOpenRelays(db, now)) {
    // A send already under way for this relay cannot be taken back (#3732).
    // Expiring it now would leave A with both the reply and the expiry notice,
    // and the delivery's own cleanup would then wipe that notice. The next
    // sweep finds it closed (delivered) or, if the send was refused, still
    // open and expires it then.
    if (isRelayDeliveryClaimed(relay.id)) continue;
    try {
      const locale = resolveReadersLocale(db);
      // A payload that never went out is superseded by the expiry notice: A
      // asked for an answer, and what they are getting is the news that there
      // will not be one. Both slots (Issue #3957). Issue #4064: not a payload
      // under a delivery hold — it may have reached A, so it stays readable
      // (`clearRelayPending` refuses it), the expiry notice then finds the
      // slot taken and is not queued, and the relay is closed all the same.
      clearRelayPending(db, relay.id, now);
      // Issue #4082: a reply waiting behind a HELD payload is kept: settling
      // the hold decides it (on a closed relay, it is then discarded and the
      // requester told). Without a hold it is superseded, as before.
      clearRelayPendingReplyUnlessHeld(db, relay.id, now);
      const body = buildRelayExpiredMessage(
        locale,
        senderLabel(db, relay),
        relay.expiresAt - relay.createdAt
      );
      const stashed = stashRelayPayload(db, relay.id, 'expired', body, now);
      if (!markRelayExpired(db, relay.id, now)) {
        if (stashed) clearRelayPending(db, relay.id, now);
        continue;
      }
      expired += 1;
      writeRelaySystemLine(
        db,
        relay.id,
        'expired',
        resolveRelaySession(db, relay.from),
        resolveRelaySession(db, relay.to),
        now
      );
    } catch (error) {
      logger.warn('relay-expire-failed', {
        relayId: relay.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return expired;
}

/**
 * What one delivery attempt did. Exported for the suite.
 *
 * `uncertain` (Issue #4064): whether it reached A is not known, and the
 * payload is held — never sent again automatically.
 */
export type RelayDeliveryOutcome = 'delivered' | 'held' | 'skipped' | 'failed' | 'uncertain';

/** How a send's own attempt ended, as `onAttempt` reported it (Issue #4064). */
type ObservedAttempt = { state: SendAttemptState; reason: SendAttemptReason } | null;

/** The hold reason of a send that threw: what it last reported, if anything. */
function reasonForThrow(attempt: ObservedAttempt): string {
  if (attempt === null) return 'send-threw';
  return attempt.state === 'sent' ? 'threw-after-sent' : attempt.reason;
}

/**
 * Try to put one stashed payload into A's composer.
 *
 * The order — readiness, then claim, then send, then ledger — is deliberate.
 * Marking delivered first would lose the answer whenever the send failed, and
 * the send path has real refusals in it (`prompt_waiting`, a session that went
 * away mid-attempt).
 *
 * Issue #4064: the payload is taken DURABLY before the send
 * ({@link claimRelayPayloadDelivery}: `attempting`, under a fresh attempt id),
 * and only the caller whose write took it sends. How the send ended decides
 * what happens to it, read from the send's OWN attempt (`onAttempt`, not the
 * instance's shared `lastSend`):
 *
 *  - delivered → the slot is emptied (under the attempt id);
 *  - `prompt_waiting`, or `not-sent` → queued again, retried by the next pump;
 *  - anything else — `indeterminate` (`composer-residue` included), a throw
 *    after `sent`, a throw before any state — → held as `uncertain` with the
 *    reason. It is not listed again, it is not replaced, and the relay's later
 *    payloads (the second slot's reply too) wait behind it.
 *
 * A server that stops anywhere in between leaves `attempting`, which is a hold
 * too, and the next boot labels it `uncertain`. The in-flight set and the
 * in-process claim stay — they are what `withdrawRelay` and the expiry sweep
 * read — but they are no longer what prevents a second send.
 *
 * `kind`, `body` and `payloadId` are what the pump's listing saw, and that
 * listing is stale by the time the readiness check returns (#3732): an earlier
 * relay's send, or this one's own capture, may have let a cancel or an expiry
 * sweep run. So the row is read again AFTER the last await before the send,
 * and the send goes ahead only when it still carries the same payload — and,
 * for anything but an expiry notice, is still open. The claims are taken in
 * that same synchronous stretch, so no cancel can slip in between the check
 * and the send; from then on `withdrawRelay` answers `delivering`.
 */
function deliverOne(
  db: Database.Database,
  relayId: string,
  kind: 'reply' | 'prompt' | 'expired',
  body: string,
  listedPayloadId: string | null
): Promise<RelayDeliveryOutcome> {
  // Issue #4105: what this attempt stopped for, recorded (or cleared) once it
  // is over, whichever way it ended. Never touches the ledger. The attempt's
  // own promise is returned as is — the note is a reaction registered before
  // the caller's await, so it lands first and adds no tick to the pump.
  const observed: { block: RelayDeliveryBlockEntry | null } = { block: null };
  const attempt = attemptDelivery(db, relayId, kind, body, listedPayloadId, observed);
  const note = (): void => noteRelayDeliveryAttempt(relayId, observed.block);
  attempt.then(note, note);
  return attempt;
}

/** {@link deliverOne}'s body; `observed.block` is set only for a stop worth showing (Issue #4105). */
async function attemptDelivery(
  db: Database.Database,
  relayId: string,
  kind: 'reply' | 'prompt' | 'expired',
  body: string,
  listedPayloadId: string | null,
  observed: { block: RelayDeliveryBlockEntry | null }
): Promise<RelayDeliveryOutcome> {
  const listed = getRelayById(db, relayId);
  if (!listed) return 'skipped';

  // Issue #4437: before the readiness check, so a refused relay is not waited on.
  // Judged again after the readiness await, on the ends the send goes to (I6a).
  if (closeRelayRefusedByToolPolicy(db, listed, kind, listedPayloadId)) return 'skipped';

  // Issue #4498 (A2): the readiness check is asked about the requester's resolved
  // tool, never the display fallback; an unreadable roster holds the payload.
  const listedRequester = settleRequester(relayId, tryResolveRelayDeliveryTarget(db, listed.from));
  if ('held' in listedRequester) return holdUnresolved(relayId, kind, listedRequester.held);
  const hold = await findRelayHoldReason(
    listedRequester.worktreeId,
    listedRequester.cliToolId,
    listedRequester.instanceId,
    db
  );
  if (hold) {
    logger.debug('relay-delivery-held', { relayId, kind, reason: hold });
    // Issue #4105: the readiness check awaited, and a cancel, an expiry or a
    // replacement may have run meanwhile — only a payload the slot still
    // carries gets the reason (#3732's re-read, without its claim).
    if (stillCarriesPayload(db, relayId, kind, body, listedPayloadId)) {
      observed.block = { reason: hold, kind, payloadId: listedPayloadId, body, observedAt: Date.now() };
    }
    return 'held';
  }

  // Synchronous from here to the send: re-read, then claim.
  const current = rereadDeliverablePayload(db, relayId, kind, body, listedPayloadId);
  if (!current) return 'skipped';
  const relay = current.relay;
  // Issue #4498 (I1, I2, I6): ONE strict resolution decides both rule 0 and the
  // session typed into, with no await and no second read between it and the
  // claim. A failed read holds the payload BEFORE the claim (nothing taken, the
  // next pump tries again) — never the claude the display reading falls back to.
  const resolvedRequester = tryResolveRelayDeliveryTarget(db, relay.from);
  const settled = settleRequester(relayId, resolvedRequester);
  if ('held' in settled) return holdUnresolved(relayId, kind, settled.held);
  const requester = settled;
  // Issue #4534: the send's ticket, from this resolution (before the claim: a
  // name that cannot be resolved claims nothing).
  const ticketInit = relaySendTicketInit(db, relay.from, {
    cliToolId: requester.cliToolId,
    instanceId: requester.instanceId,
    resolvedBy: resolvedRequester?.resolvedBy ?? null,
  });
  // Issue #4437 (I6a): the readiness check awaited, and either end's instance
  // may run another tool now. Judged here, on the ends resolved after that
  // await — the `requester` below is the one typed into — before the claim.
  if (closeRelayRefusedByToolPolicy(db, relay, kind, current.payloadId, requester)) return 'skipped';

  // Issue #4064: take the payload in the ledger before the first key. A write
  // that fails or finds the payload taken means no send.
  const attemptId = randomUUID();
  let payloadId: string | null;
  try {
    payloadId = claimRelayPayloadDelivery(db, {
      relayId,
      payloadId: current.payloadId,
      kind,
      body,
      attemptId,
      owner: relayServerBootId(),
      mintPayloadId: randomUUID(),
    });
  } catch (error) {
    logger.warn('relay-delivery-claim-failed', {
      relayId,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
  if (payloadId === null) {
    logger.info('relay-delivery-taken', { relayId, kind });
    return 'skipped';
  }
  const ref: RelayPayloadAttemptRef = { relayId, payloadId, attemptId };

  claimRelayDelivery(relayId);
  let requeued = false;
  try {
    let attempt: ObservedAttempt = null;
    let result: Awaited<ReturnType<typeof sendUserMessage>>;
    // Issue #4534 (PR-B): the send's ticket, for a throw's classification.
    let ticket: SendTicketHandle | null = null;
    try {
      result = await runWithSendTicket(ticketInit, () => sendUserMessage(db, {
        worktreeId: requester.worktreeId,
        content: body,
        cliToolId: requester.cliToolId,
        instanceId: requester.instanceId,
        messageType: 'relay',
        // The pointer back at the ledger. Also `session_relays.sent_request_id` for
        // a reply, which carries a UNIQUE index — so a second delivery of the same
        // relay cannot be recorded even if one were somehow attempted.
        requestId: kind === 'reply' ? relayRequestId(relay.id) : undefined,
        // Issue #4064: this send's own outcome, not the instance's last one.
        onAttempt: (observed) => {
          attempt = observed;
        },
      }), (opened) => {
        ticket = opened;
      });
    } catch (error) {
      // Issue #4534 (PR-B): classified by the send's own ticket; held as today.
      reportSendFenceOutcome('relay', classifySendFenceOutcome(error, ticket), 'uncertain');
      const reason = reasonForThrow(attempt);
      logger.warn('relay-delivery-uncertain', {
        relayId,
        kind,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      if (holdUncertain(db, ref, reason)) noteRelayHeld(db, relay, requester, ref, kind, reason);
      return 'uncertain';
    }

    if (!result.ok) {
      const settled = settleUnsentResult(
        db,
        ref,
        relay,
        requester,
        kind,
        result.stage,
        attempt as ObservedAttempt,
        'fence' in result ? result.fence : undefined
      );
      reportSendFenceOutcome('relay', 'fence' in result ? result.fence : undefined, settled.outcome);
      requeued = settled.requeued;
      // Issue #4105: A's dialog refused it and the payload is queued again
      // under the same id. A requeue that failed leaves it `attempting` (a
      // hold), which must not read as "waiting for the dialog".
      if (settled.outcome === 'held' && settled.requeued) {
        observed.block = {
          reason: 'prompt_waiting',
          kind,
          payloadId: ref.payloadId,
          body,
          observedAt: Date.now(),
        };
      }
      return settled.outcome;
    }

    const now = Date.now();
    const { completed, promoted } = recordDeliveryCompletion(db, ref, relay, kind, now);
    if (!completed) {
      logger.warn('relay-delivery-result-stale', { relayId, kind, attemptId });
      return 'skipped';
    }
    if (promoted) globalThis.__relayPumpAgain = true;
    writeDeliveredSystemLine(db, relay, requester, kind, now);
    logger.info('relay-delivered', { relayId, kind, to: `${requester.worktreeId}/${requester.instanceId}` });
    return 'delivered';
  } finally {
    // Issue #3957: a prompt notice that did not go out (refused, failed) is
    // back to unclaimed — and a reply that finished while it was being typed
    // waits in the second slot. The reply supersedes the notice exactly as it
    // would have had it arrived a moment later. Issue #4064: only a notice
    // known not to have gone out (queued again); one held as uncertain is
    // kept, and the reply waits behind it (the replacement refuses a held
    // notice in its own condition, too).
    // A failure here must not keep the claim below from being released: a
    // claim left behind refuses every cancel and every expiry of the relay.
    if (requeued && kind === 'prompt') supersedeRequeuedPrompt(db, relay, payloadId);
    // Delivered: a reply is closed now and a prompt notice leaves the relay
    // open on purpose, so either way a later cancel must be judged by the row.
    // Held, failed or uncertain: the relay can be withdrawn again (a cancel
    // stops later deliveries; it never takes back what may be in A's composer).
    releaseRelayDelivery(relayId);
  }
}

type RequesterHoldReason = 'resolve-failed' | 'roster-row-gone';

/**
 * Issue #4498: the requester a delivery may type into, or why it is held.
 *
 * - null (the read failed, or only the resolver's last-resort guess answered):
 *   `resolve-failed`.
 * - r1: resolved from the roster → remembered for this relay. Resolved from
 *   anything else to a tool other than the remembered one → `roster-row-gone`:
 *   the instance was registered as that tool and its row went away, so the
 *   worktree's default under the same id is another session. An ad-hoc id never
 *   on the roster has nothing remembered and goes to the worktree default, as the
 *   shared resolver (and `/send`) resolve it.
 */
function settleRequester(
  relayId: string,
  target: RelayDeliveryTarget | null
): ResolvedRelaySession | { held: RequesterHoldReason } {
  if (!target) return { held: 'resolve-failed' };
  if (target.resolvedBy === 'roster') {
    rosterRequesters.set(relayId, target.session.cliToolId);
    return target.session;
  }
  const registered = rosterRequesters.get(relayId);
  if (registered !== undefined && registered !== target.session.cliToolId) {
    return { held: 'roster-row-gone' };
  }
  return target.session;
}

/**
 * Issue #4498: the requester could not be resolved to a session it is known to
 * run in (see {@link settleRequester}), so neither rule 0 nor the send has a tool
 * to go on. The payload is left as it is — not claimed, not dropped — and the
 * next pump tries again; the expiry sweep and a cancel act on it as on any queued
 * payload. Logged with its own reason; not a `lastDeliveryBlock` (that reason set
 * is the API's, see the commit).
 */
function holdUnresolved(
  relayId: string,
  kind: 'reply' | 'prompt' | 'expired',
  reason: RequesterHoldReason
): RelayDeliveryOutcome {
  logger.info('relay-delivery-held', { relayId, kind, reason });
  return 'held';
}

/**
 * Issue #4437: a relay the tool policy refuses now — antigravity at either end
 * with no API-key / enterprise use declared — is not typed into. One opened
 * before the policy (an older server) or before the declaration was taken back
 * is withdrawn by the cancel path (`cancelled`, its undelivered payload dropped;
 * no new state). An expiry notice of a relay already closed is dropped only when
 * the requester it would be typed into is the refused end.
 *
 * `requester` is the from end as the caller resolved it — the session it would
 * type into — so the judgment and the send read the same resolution (I6a).
 * `kind` null is the pump's sweep of open relays (I6b): no payload is named,
 * so only an open relay is acted on.
 *
 * The declaration is read as stated (no credentials). Never throws: a failure
 * is logged and refuses the delivery (`true`), the safe direction for a send
 * that must not happen. Returns whether the delivery must stop here.
 */
function closeRelayRefusedByToolPolicy(
  db: Database.Database,
  relay: SessionRelay,
  kind: 'reply' | 'prompt' | 'expired' | null,
  payloadId: string | null,
  requester?: ResolvedRelaySession
): boolean {
  try {
    // Issue #4496: the policy reads each end without the display fallback (claude when
    // the roster cannot be read): an unreadable end is null, judged as every tool.
    // Issue #4498 (I2): a delivery passes the requester it will type into, resolved
    // strictly once; that tool is judged as is, not read a second time.
    const denial = findRelayToolPolicyDenial({
      from: requester ? requester.cliToolId : resolveRelayEndpointTool(db, relay.from),
      to: resolveRelayEndpointTool(db, relay.to),
      declaration: readUsageDeclaration(),
    });
    if (!denial) return false;
    const fields = { relayId: relay.id, kind, endpoint: denial.endpoint, tool: denial.decision.tool };
    if (isOpenRelayState(relay.state)) {
      const withdrawn = withdrawRelay(db, relay.id);
      logger.info('relay-tool-policy-cancelled', { ...fields, cancelled: withdrawn.ok });
      return true;
    }
    if (kind === null) return false;
    if (kind === 'expired' && denial.endpoint !== 'from') {
      // The notice goes to the requester, which the policy does not refuse.
      return false;
    }
    clearRelayPending(db, relay.id, Date.now(), payloadId);
    logger.info('relay-tool-policy-payload-dropped', fields);
    return true;
  } catch (error) {
    logger.warn('relay-tool-policy-check-failed', {
      relayId: relay.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * Issue #4437 (I6b): every open relay the tool policy refuses now is withdrawn,
 * payload or not. The pump's listing holds only relays carrying a payload, so
 * a relay still waiting for its worker's turn would otherwise stay open until a
 * reply or its deadline. A separate read of the open relays, so the listing and
 * the delivery of every other relay stay as they were; one the policy allows
 * is not touched. Never throws. Run at the start and at the end of every pump
 * (Issue #4456).
 */
function cancelOpenRelaysRefusedByToolPolicy(db: Database.Database): void {
  let ids: string[];
  try {
    ids = (
      db
        .prepare(
          `SELECT id FROM session_relays WHERE state IN (${OPEN_RELAY_STATES.map(() => '?').join(', ')}) AND ${LIVE_RELAY_SQL} ORDER BY created_at ASC`
        )
        .all(...OPEN_RELAY_STATES) as Array<{ id: string }>
    ).map((row) => row.id);
  } catch (error) {
    logger.warn('relay-tool-policy-sweep-failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  for (const id of ids) {
    if (inFlight.has(id)) continue;
    const relay = getRelayById(db, id);
    if (relay && isOpenRelayState(relay.state)) closeRelayRefusedByToolPolicy(db, relay, null, null);
  }
}

/**
 * The pump's listing re-read after the last await before the send (#3732),
 * or `null` (logged) when the send must not go ahead. Synchronous on purpose:
 * the caller claims in the same stretch.
 */
function rereadDeliverablePayload(
  db: Database.Database,
  relayId: string,
  kind: 'reply' | 'prompt' | 'expired',
  body: string,
  listedPayloadId: string | null
): ReturnType<typeof getRelayPendingPayload> {
  const current = getRelayPendingPayload(db, relayId);
  if (
    !current ||
    current.kind !== kind ||
    current.body !== body ||
    current.payloadId !== listedPayloadId
  ) {
    logger.info('relay-delivery-superseded', { relayId, kind });
    return null;
  }
  // An expiry notice is delivered from a CLOSED relay by design; everything
  // else is only owed while the relay is open.
  if (kind !== 'expired' && !isOpenRelayState(current.relay.state)) {
    logger.info('relay-delivery-closed', { relayId, kind, state: current.relay.state });
    return null;
  }
  return current;
}

/**
 * Whether the slot still carries the listed payload, deliverable (Issue
 * #4105): the same test as {@link rereadDeliverablePayload}, unlogged, plus
 * no delivery hold. Never throws.
 */
function stillCarriesPayload(
  db: Database.Database,
  relayId: string,
  kind: 'reply' | 'prompt' | 'expired',
  body: string,
  listedPayloadId: string | null
): boolean {
  try {
    const current = getRelayPendingPayload(db, relayId);
    if (!current) return false;
    if (current.kind !== kind || current.body !== body || current.payloadId !== listedPayloadId) return false;
    if (current.relay.deliveryHold !== null) return false;
    return kind === 'expired' || isOpenRelayState(current.relay.state);
  } catch {
    return false;
  }
}

/**
 * A send that returned `ok: false`: held as `uncertain`, or queued again when
 * it is known not to have gone out (Issue #4064).
 *
 * Issue #4534 (PR-B, design v2 §3.2): a refusal of the send's fence (`fence`)
 * is settled by its state — `not-sent` as a refusal is (the payload goes back,
 * nothing withdrawn), `indeterminate` held as uncertain. The attempt the send
 * recorded carries that state already, so the settlement is today's.
 */
function settleUnsentResult(
  db: Database.Database,
  ref: RelayPayloadAttemptRef,
  relay: SessionRelay,
  requester: ResolvedRelaySession,
  kind: 'reply' | 'prompt' | 'expired',
  stage: string | undefined,
  observed: ObservedAttempt,
  fence?: SendFenceOutcome
): { outcome: RelayDeliveryOutcome; requeued: boolean } {
  const relayId = ref.relayId;
  // Every failure `sendUserMessage` returns reports its attempt first; one
  // without (a caller's stub) is read as before (#4064 keeps that).
  const notSent = isNotSent(observed, fence);
  if (!notSent) {
    // A fence's `indeterminate` with no reported attempt (a caller's stub) is held as `send-error`.
    const reason = observed?.reason ?? 'send-error';
    logger.info('relay-delivery-uncertain', {
      relayId,
      kind,
      stage,
      reason,
    });
    if (holdUncertain(db, ref, reason)) noteRelayHeld(db, relay, requester, ref, kind, reason);
    return { outcome: 'uncertain', requeued: false };
  }
  logger.info('relay-delivery-refused', { relayId, kind, stage });
  const requeued = requeue(db, ref);
  return { outcome: stage === 'prompt_waiting' ? 'held' : 'failed', requeued };
}

/** Whether an unsent result is known not to have gone out: the fence's state first, else the attempt's. */
function isNotSent(observed: ObservedAttempt, fence: SendFenceOutcome | undefined): boolean {
  if (fence !== undefined) return fence.state === 'not-sent' && (observed === null || observed.state === 'not-sent');
  return observed === null || observed.state === 'not-sent';
}

/** Record a delivered attempt's result, by kind (Issue #4082). */
function recordDeliveryCompletion(
  db: Database.Database,
  ref: RelayPayloadAttemptRef,
  relay: SessionRelay,
  kind: 'reply' | 'prompt' | 'expired',
  now: number
): { completed: boolean; promoted: boolean } {
  // Issue #4082: the attempt's result is recorded FIRST, and only while it
  // is still the attempt in progress. A stale one (held by another boot's
  // recovery, resolved, or replaced by a retry's new attempt) writes
  // nothing — no close, no emptied payload, no promotion, no system line —
  // so the newer attempt and the relay's later reply are left as they are.
  let completed: boolean;
  let promoted = false;
  if (kind === 'reply') {
    // Issue #4064: closing the relay (which empties the payload) and ending
    // the attempt commit together. A throw rolls both back: the row stays
    // `attempting` with its body and payload id — held, never re-sent — and
    // the next boot labels it.
    const result = completeRelayReplyDelivery(db, {
      ...ref,
      sentRequestId: relayRequestId(relay.id),
      now,
    });
    completed = result.completed;
    if (completed && !result.closed) {
      // Somebody closed it underneath us. The message is already in A's
      // composer, which is the outcome that mattered.
      logger.info('relay-already-closed-on-deliver', { relayId: ref.relayId });
    }
  } else if (kind === 'prompt') {
    // Issue #3957: only the payload that was sent. A reply that waits in the
    // second slot survives, and is promoted now that the notice is out —
    // Issue #4082: in the same transaction as the attempt's end.
    // A throw here leaves the row `attempting` — held, never re-sent — and
    // the next boot labels it.
    ({ completed, promoted } = completeRelayPromptDelivery(db, { ...ref, now }));
  } else {
    completed = completeRelayPayloadDelivery(db, { ...ref, now });
  }
  return { completed, promoted };
}

/** The requester's system line for a delivered payload (best-effort). */
function writeDeliveredSystemLine(
  db: Database.Database,
  relay: SessionRelay,
  requester: ResolvedRelaySession,
  kind: 'reply' | 'prompt' | 'expired',
  now: number
): void {
  const relayId = relay.id;
  try {
    if (kind === 'reply') {
      writeRelaySystemLine(
        db,
        relay.id,
        'replied',
        requester,
        resolveRelaySession(db, relay.to),
        now,
        { overlap: relay.overlap, holdReason: relay.holdReason }
      );
    } else if (kind === 'prompt') {
      writeRelaySystemLine(
        db,
        relay.id,
        'waiting',
        requester,
        resolveRelaySession(db, relay.to),
        now
      );
    }
  } catch (error) {
    // Issue #4064: the send went out; a ledger write after it failing must
    // not turn into a second send. The attempt is closed already (above).
    logger.warn('relay-delivery-record-failed', {
      relayId,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Issue #3957: a requeued prompt notice gives way to a reply waiting in the
 * second slot. A failure is logged, never thrown (the claim must be released).
 */
function supersedeRequeuedPrompt(
  db: Database.Database,
  relay: SessionRelay,
  payloadId: string
): void {
  const relayId = relay.id;
  try {
    if (replaceRelayPromptWithPendingReply(db, relay.id, payloadId)) {
      logger.info('relay-prompt-superseded-after-failed-delivery', { relayId });
      globalThis.__relayPumpAgain = true;
    }
  } catch (error) {
    logger.warn('relay-prompt-supersede-failed', {
      relayId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Queue a payload again after a send known not to have happened (Issue #4064). */
function requeue(db: Database.Database, ref: RelayPayloadAttemptRef): boolean {
  try {
    return releaseRelayPayloadDelivery(db, ref);
  } catch (error) {
    // Left `attempting`: held, not re-sent. Safe, if not what was wanted.
    logger.warn('relay-delivery-release-failed', {
      relayId: ref.relayId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Hold a payload whose delivery may have reached A (Issue #4064).
 *
 * @returns Whether THIS call moved the attempt to `uncertain` (Issue #4082):
 *   false for a stale attempt (resolved, retried, held by a recovery) and for
 *   a write that failed — neither may be announced
 */
function holdUncertain(db: Database.Database, ref: RelayPayloadAttemptRef, reason: string): boolean {
  try {
    return holdRelayPayloadDelivery(db, { ...ref, reason });
  } catch (error) {
    // Left `attempting`, which is a hold already; the next boot labels it.
    logger.warn('relay-delivery-hold-failed', {
      relayId: ref.relayId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Tell the requester, in its history, that one delivery attempt was held as
 * `uncertain` (Issue #4082). Called only for an attempt this process just
 * moved there. Keyed on the relay, payload AND attempt, so the same attempt is
 * told once and a retry's new attempt (or another payload) is told again.
 *
 * Best-effort and at most one line: a failed write (or a stop before it) is
 * not retried and never touches the hold; the socket frame goes out only after
 * the row is committed.
 */
function noteRelayHeld(
  db: Database.Database,
  relay: SessionRelay,
  requester: ResolvedRelaySession,
  ref: RelayPayloadAttemptRef,
  kind: RelayPendingKind | null,
  reason: string
): void {
  try {
    writeRelaySystemLine(
      db,
      relay.id,
      'held',
      requester,
      resolveRelaySession(db, relay.to),
      ref.now ?? Date.now(),
      {
        relayId: relay.id,
        payload: `${kind ?? '-'}:${ref.payloadId}`,
        attemptId: ref.attemptId,
        deliveryReason: reason,
      },
      `${ref.payloadId}:${ref.attemptId}`
    );
  } catch (error) {
    logger.warn('relay-held-line-failed', {
      relayId: ref.relayId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}


/**
 * Deliver every stashed payload that can be delivered now.
 *
 * Single-flight: a pump already running is the pump, and a second entry — the
 * timer firing while a first pass awaits a capture — would read the same rows
 * and race its own sends.
 */
export async function pumpRelayDeliveries(): Promise<void> {
  if (globalThis.__relayPumpRunning) return;
  globalThis.__relayPumpRunning = true;
  try {
    const db = getDbInstance();
    ensureRelayRecovery(db);
    // Issue #4437 (I6b): before the listing, so no refused relay is left open.
    cancelOpenRelaysRefusedByToolPolicy(db);
    // Issue #3957: a reply promoted out of the second slot during a pass is
    // delivered by one more pass rather than waiting for the next tick.
    for (let pass = 0; pass < PUMP_PASSES_MAX; pass += 1) {
      globalThis.__relayPumpAgain = false;
      // Issue #4064: a payload under a delivery hold is not listed, so a pass
      // (or the next pump) never types it again; other relays go on.
      const listing = listDeliverableRelayPayloads(db);
      // Issue #4105: an observation of a relay no longer listed (delivered,
      // closed, emptied, held) is dropped.
      const listed = new Set(listing.map((item) => item.relay.id));
      pruneRelayDeliveryBlocks(listed);
      // Issue #4498 r1: a relay no longer listed has no requester left to type into.
      for (const relayId of rosterRequesters.keys()) {
        if (!listed.has(relayId)) rosterRequesters.delete(relayId);
      }
      for (const item of listing) {
        if (inFlight.has(item.relay.id)) continue;
        inFlight.add(item.relay.id);
        try {
          await deliverOne(db, item.relay.id, item.kind, item.body, item.payloadId);
        } catch (error) {
          logger.warn('relay-delivery-failed', {
            relayId: item.relay.id,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          inFlight.delete(item.relay.id);
        }
      }
      if (!globalThis.__relayPumpAgain) break;
    }
    // Issue #4456: and after the last pass, so a relay refused while a delivery
    // awaited (a switched tool, a declaration taken back) is not left open
    // until the next pump. Sends nothing and claims nothing.
    cancelOpenRelaysRefusedByToolPolicy(db);
  } catch (error) {
    logger.warn('relay-pump-failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    globalThis.__relayPumpRunning = false;
  }
}

/**
 * Ask for a delivery pass without waiting for it (Issue #4082): a resolved hold
 * queued a payload again or promoted a reply. A pump already running makes one
 * more pass for it; otherwise one starts. Never sends by itself — the payload
 * goes through {@link deliverOne}'s readiness, claim and input lock like any
 * other — and never throws.
 */
export function requestRelayPump(): void {
  globalThis.__relayPumpAgain = true;
  void pumpRelayDeliveries();
}

/** One tick of the background loop: sweep the deadlines, then deliver. */
export async function runRelayMaintenanceTick(): Promise<void> {
  try {
    ensureRelayRecovery(getDbInstance());
    sweepExpiredRelays(getDbInstance());
  } catch (error) {
    logger.warn('relay-sweep-failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await pumpRelayDeliveries();
}
