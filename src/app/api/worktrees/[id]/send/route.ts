/**
 * API Route: POST /api/worktrees/:id/send
 * Sends a user message to a CLI tool (Claude/Codex/Gemini) for a specific worktree
 *
 * Flow:
 * 1. Validate worktree exists
 * 2. Validate request body (content required)
 * 3. Validate CLI tool (defaults to claude)
 * 4. Ensure CLI tool session is running
 * 5. Save pending assistant response (Issue #53)
 * 6. Send message to CLI tool
 * 7. Create user message in database
 * 8. Start polling for response
 *
 * Issue #3957: a body naming `relayId` (a relay opened with `bind: true`)
 * reserves that relay before step 4, records its input boundary right before
 * the first key, and answers `sendOutcome` (`sent` / `not_sent` / `unknown`)
 * on every response after the reservation — see `lib/relay/relay-bind`.
 *
 * Issue #4011: a send with no bound relay answers `sendOutcome` too, on a
 * failure recorded as this request's attempt — by the send service, or by this
 * route before it (another server's session, a start still coming up or
 * failed: `not_sent`) — so the CLI can say whether it may be sent again. Its 201
 * is answered as before.
 *
 * Issue #4535 (C4): a refusal that records no attempt (the body, `--model`, the
 * image path, a relay or ask reservation) is `not_sent` too when the send service
 * was not entered — one rule in the wrapper (`send-preflight-outcome.ts`), no
 * attempt recorded. `RELAY_BIND_CONFLICT` is `unknown`.
 *
 * Issue #4344: a body naming `ask` (a synchronous `commandmate ask`) on a tool the
 * server attributes asks for reserves the ask id before anything is typed, types
 * its envelope in front of the operator's body, and records how the send ended;
 * every answer after the field was read carries `ask` (`lib/ask/ask-send`). A
 * body without `ask` is answered byte for byte as before.
 *
 * Issue #4437: the body's `origin` (who started the send, as the CLI reads it)
 * goes to the tool policy right after the reservations and before anything
 * else — the session's ownership, the role's save, a start, a key. A refusal
 * is 409 `TOOL_POLICY_DENIED`, recorded `not-sent` (`tool-policy-denied`); a
 * bound relay is withdrawn and a reserved ask settled `not_sent`. No `origin`
 * (the web UI, an older CLI) is a person's send, as before.
 */

import { NextRequest, NextResponse } from 'next/server';
import { openSendTicket, type SendTicketHandle } from '@/lib/session/terminal-fence';
import { routeSendTicketInit } from '@/lib/session/send-target-names';
import { readJsonObjectBody } from '@/lib/api/read-json-body';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById } from '@/lib/db';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { probeRunningSessionHookUrl } from '@/lib/cli-tools/base';
import { sendUserMessage } from '@/lib/session/send-user-message';
import { pinBriefRequest, pinBriefWorktree, type BriefReport } from '@/lib/session/session-brief';
import type { LaunchBoundaryRecord } from '@/lib/session/session-boundary';
import { PROMPT_WAITING_CODE } from '@/lib/session/prompt-waiting-guard';
import type { SendAttemptReason, SendAttemptState } from '@/lib/session/send-attempt-types';
import { recordSendAttempt } from '@/lib/session/send-attempt-state';
import { instanceInputGenerationMark } from '@/lib/session/instance-input-lock';
import { isSessionStartTimeoutError } from '@/lib/session/session-start-error';
import { settleSessionLaunch } from '@/lib/session/session-launch-flight';
import { createLogger } from '@/lib/logger';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { currentGeneration } from '@/lib/session/agent-event-turn';
import { buildCompositeKey } from '@/lib/auto-yes-state';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';
import type { RelaySendOutcome } from '@/lib/relay/relay-bind';
import { evaluateRelayAfterSend } from '@/lib/relay/relay-delivery';
import { RELAY_TOOL_POLICY_WITHDRAW_UNCONFIRMED_MESSAGE, withdrawRelay } from '@/lib/relay/relay-service';
import { RELAY_TOOL_POLICY_WITHDRAWN_MESSAGE } from '@/lib/relay/relay-policy';
import { resolveRespondAgent, validateSendRequest, type SendMessageRequest } from './send-request';
import {
  findBoundRelayToolPolicyRefusal,
  judgeTurnOpenAtSend,
  readTurnAtInput,
  reportsTurns,
  reserveRelayForSend,
  type RouteRelayState,
  type SendMessageResponse,
  type TurnAtInput,
} from './send-relay';
import {
  answerSessionStartTimeout,
  refuseModelOnRunningSession,
  startSessionForSend,
} from './send-session-start';
import { resolveSendImagePath } from './send-image-path';
import { answerSendFailure } from './send-failure';
import {
  extraSessionNeedsLaunchWait,
  hasExtraSessionRefusalMark,
  judgeExtraSessionBeforeSend,
  refuseEarlyExtraSession,
  rereadRunningAfterExtraSessionLaunch,
} from './send-extra-session';
import { preflightSendOutcome, weakerSendOutcome, type PreflightSendState } from './send-preflight-outcome';
import { findToolPolicyDenial, toolPolicyDeniedResponse } from './send-tool-policy';
import {
  checkRunningRole,
  chooseNewOpencodeConversation,
  prepareSendRole,
  readRoleRosterMark,
  refuseGonePinnedProcess,
  rereadWorktreeForRole,
  roleConditionBoundary,
  roleSendNotices,
  takeOpencodeResumeNotice,
} from './send-role';
import { getLaunchRoleEvidence } from '@/lib/session/role-launch';
import { notSentAskPart, planAskForSend, settleAskSend } from '@/lib/ask/ask-send';
import {
  retryNotSentSettlement,
  retryNotSentSettlements,
  settleNotSentTogether,
  type NotSentPart,
  type NotSentSeat,
  type NotSentSettlement,
} from '@/lib/session/not-sent-settlement';
import type { AskSendAnswer } from '@/types/ask-correlation';
import type { StoredRoleState } from '@/types/agent-roles';
import {
  claimSendOperation,
  type SendOperationAnswer,
  type SendOperationClaim,
} from '@/lib/session/send-operation-keys';
import {
  answerClaimedOperation,
  answerFromSendOperationRow,
  readAnswer,
  readSendOperationRow,
  routeOperationFingerprint,
  withoutOperationKey,
} from '@/lib/session/send-operation-route';

const logger = createLogger('api/send');

/** Issue #4535 (Q10): the `code` of the 409 for the screen's brief choice (nothing typed). */
const BRIEF_CHOICE_CODE = 'brief_choice';

// Issue #4055: the request's validation (`send-request.ts`), the relay and turn
// reading (`send-relay.ts`), the session start (`send-session-start.ts`), the
// image path (`send-image-path.ts`) and the failed send's answer
// (`send-failure.ts`) live beside this file; this one keeps POST and the order.

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const ask: RouteAskState = { askId: null, answer: null, delivering: false, notTyped: false, turnOpenAtSend: null };
  const operation: RouteOperationState = { first: null, answered: false };
  let response: NextResponse | undefined;
  try {
    response = await answerSend(request, context, ask, operation);
    return response;
  } finally {
    // Issue #4673 (design §2-5): the key this request took is finished with its final answer —
    // kept, or freed when it proves nothing was typed. With none (the wrapper threw), a request
    // that entered the send service is kept as unknown; one that did not is freed.
    // Guarded: finishing the key must never replace this request's own answer or error.
    if (operation.first) {
      try {
        operation.first.finish(response ? await readAnswer(response) : unansweredSendOperation(ask.delivering));
      } catch (error) {
        logger.error('send-operation-finish-failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
}

/** Issue #4673 (design §2-5, E3): what a first request that ended with no answer is kept as. */
function unansweredSendOperation(serviceEntered: boolean): SendOperationAnswer {
  return {
    status: 500,
    body: { error: 'Failed to send message', sendOutcome: serviceEntered ? 'unknown' : 'not_sent' },
  };
}

// Issue #4684: `answerClaimedOperation` and `readAnswer` live in `lib/session/send-operation-route`,
// shared with the key routes.

/** Issue #4673: the key this request took (its first), and whether the key itself answered it. */
interface RouteOperationState {
  first: Extract<SendOperationClaim, { kind: 'first' }> | null;
  /** The answer is the key's (a replay, a conflict, a wait run out): final as it is. */
  answered: boolean;
}

async function answerSend(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
  ask: RouteAskState,
  operation: RouteOperationState,
): Promise<NextResponse> {
  const relay: RouteRelayState = { binding: null, attempt: null, sent: null };
  const role: RouteRoleState = { settings: null };
  const brief: RouteBriefState = { report: null };
  const notSent: RouteNotSentState = { at: null, settlement: null };
  const sendAnswer = await handleSend(request, context, relay, role, brief, ask, operation, notSent);
  // Issue #4673 (design §2-4): a replay is the first one's final answer already. Passed through
  // the wrapper again it would gain a `not_sent` this request has no record for.
  if (operation.answered) return sendAnswer;
  // Issue #4961: before the first await below, so no other request sees one of them settled alone.
  settleRouteNotSent(notSent, relay, ask, brief);
  // Issue #4344: a reserved ask learns how its send ended, and every answer after
  // the field was read says what became of it. No `ask`, nothing added.
  const answered = ask.answer ? await withBody(sendAnswer, { ask: settleRouteAsk(ask, relay, notSent) }) : sendAnswer;
  // Issue #4274: `brief` only when one was attached, a flag asked, or the delivery of
  // a claimed one is unknown — a send with neither answers byte for byte as before.
  const handled = brief.report ? await withBody(answered, { brief: brief.report }) : answered;
  // Issue #4116: whatever refuses a send after its role was saved, the answer says it
  // stayed saved. Nothing saved, nothing added: a send with no role answers as it did.
  const response = role.settings && handled.status >= 400
    ? await withBody(handled, { roleSettings: role.settings })
    : handled;
  const { binding } = relay;
  if (!binding) {
    // Issue #4011: whether it may be sent again does not depend on a relay.
    // A failure recorded as this request's attempt says it from the record.
    if (relay.sent) return response;
    if (relay.attempt !== null) {
      const recorded = unboundSendOutcome(relay.attempt);
      return withBody(response, {}, (body) => ({ sendOutcome: weakerSendOutcome(body.sendOutcome, recorded) }));
    }
    // Issue #4535 (C4): one rule for every refusal made before anything could be typed.
    const preflight = preflightSendOutcome(await readAnswer(response), preflightState(relay, ask));
    return preflight ? withBody(response, { sendOutcome: preflight }) : response;
  }

  // Issue #3957: every answer after the reservation settles the relay and says
  // what the CLI may do with it — withdraw it only on `not_sent`.
  // Issue #4535 (I4・C6): a settle that failed changes no fact; the answer says the
  // ledger was not written (`relaySettled: false`, only then), and its `sendOutcome`
  // is the weaker of the body's own (or the C4 rule's) and the binding's.
  const answer = await readAnswer(response);
  const bodyOutcome = answer.body.sendOutcome ?? preflightSendOutcome(answer, preflightState(relay, ask)) ?? undefined;
  const settledAs = binding.finishSettled(
    relay.sent
      ? { kind: 'sent', ...relay.sent }
      : { kind: 'failed', attempt: relay.attempt }
  );
  const sendOutcome = weakerSendOutcome(bodyOutcome, settledAs.outcome);
  if (settledAs.outcome === 'sent' && settledAs.settled) evaluateRelayAfterSend(binding.relayId);
  const bound = { relayId: binding.relayId, sendOutcome, ...(settledAs.settled ? {} : { relaySettled: false }) };
  if (!relay.withdraw) return withBody(response, bound);
  // Issue #4498: the answer says whether the withdrawal took (`relayWithdrawn`), and
  // never claims "was withdrawn" for one that could not be confirmed.
  const relayWithdrawn = withdrawRefusedRelay(binding.relayId);
  return withBody(response, { ...bound, relayWithdrawn }, (body) =>
    !relayWithdrawn && body.error === RELAY_TOOL_POLICY_WITHDRAWN_MESSAGE
      ? { error: RELAY_TOOL_POLICY_WITHDRAW_UNCONFIRMED_MESSAGE }
      : {}
  );
}

/** Issue #4535 (C4): what the request did before its answer, for {@link preflightSendOutcome}. */
function preflightState(relay: RouteRelayState, ask: RouteAskState): PreflightSendState {
  return { attemptRecorded: relay.attempt !== null, serviceEntered: ask.delivering, stoppedBeforeKeys: ask.notTyped };
}

/**
 * Issue #4437: withdraw a bound relay the tool policy refused the send of. Never throws.
 * Issue #4498: whether it is withdrawn now — this call cancelled it, or it already was
 * cancelled; false for a write that failed, a relay being delivered, or one gone.
 * Issue #4863: also withdraws a bound relay refused for an extra session.
 */
function withdrawRefusedRelay(relayId: string): boolean {
  try {
    const result = withdrawRelay(getDbInstance(), relayId);
    if (!result.ok) logger.warn('relay-tool-policy-withdraw-refused', { relayId, reason: result.reason });
    return result.ok || result.relay?.state === 'cancelled';
  } catch (error) {
    logger.warn('relay-tool-policy-withdraw-failed', {
      relayId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Issue #4344: what this request did with the body's `ask`. */
interface RouteAskState {
  /** The reserved ask id, when the typed text carries its envelope. */
  askId: string | null;
  answer: AskSendAnswer | null;
  /** Whether the send service was entered (the input may have started). */
  delivering: boolean;
  /** The service stopped before any key without recording an attempt (the brief choice). */
  notTyped: boolean;
  turnOpenAtSend: boolean | null;
}

/** Issue #4344: whether the ask's send was not sent — the service not entered, stopped before any key, or recorded `not-sent`. */
function askNotSent(ask: RouteAskState, relay: RouteRelayState): boolean {
  return !relay.sent && (!ask.delivering || ask.notTyped || relay.attempt === 'not-sent');
}

/**
 * Issue #4344: the reserved ask's send outcome, and the `ask` the answer carries. Sent: the
 * row and the turn reading. Not sent (Issue #4961): recorded with the send's other records by
 * {@link settleRouteNotSent}, and only read here — still `reserved` when that is not settled.
 * Anything else is `send_unknown` — never resent.
 */
function settleRouteAsk(ask: RouteAskState, relay: RouteRelayState, notSent: RouteNotSentState): AskSendAnswer {
  const answer = ask.answer as AskSendAnswer;
  if (!ask.askId) return answer;
  const recorded = askNotSent(ask, relay);
  if (recorded && notSent.settlement?.state !== 'settled') return answer;
  const db = getDbInstance();
  const sendState = relay.sent
    ? settleAskSend(db, ask.askId, { sendState: 'sent', sentMessageId: relay.sent.messageId, turnOpenAtSend: ask.turnOpenAtSend })
    : settleAskSend(db, ask.askId, recorded ? null : { sendState: 'send_unknown' });
  return sendState ? { ...answer, sendState } : answer;
}

/** Issue #4961: where this request's records that say "not sent" are settled. */
interface RouteNotSentState {
  /** The destination, once resolved: whose held settlements these join. */
  at: { db: ReturnType<typeof getDbInstance>; seat: NotSentSeat } | null;
  /** The one settlement of this request: the send service's, made under the input lock, or the route's. */
  settlement: NotSentSettlement | null;
}

/** Issue #4961: the relay and the ask of a send that was not sent, those this request has. */
function notSentParts(relayPart: NotSentPart | null | undefined, askId: string | null): NotSentPart[] {
  return [...(relayPart ? [relayPart] : []), ...(askId ? [notSentAskPart(askId)] : [])];
}

/**
 * Issue #4961: settle together what this request has to say "not sent". The send service did it
 * with the brief under the input lock when it had claimed one; if that failed it is tried once
 * more here. Settled after a failure, by this or by another send's entrance, the brief's claim is
 * let go whether or not its row changed, so it is no longer said to be held; one settled at once
 * with no row changed still is. Otherwise the relay and the ask go in one transaction — each only
 * if it says "not sent" itself. What still fails is left to the next send's entrance. Never
 * throws, never awaits.
 */
function settleRouteNotSent(notSent: RouteNotSentState, relay: RouteRelayState, ask: RouteAskState, brief: RouteBriefState): void {
  if (!notSent.at) return;
  const { db, seat } = notSent.at;
  const { settlement } = notSent;
  if (settlement) {
    retryNotSentSettlement(db, settlement);
    if (brief.report?.reason === 'claim_held' && settlement.wasHeld && settlement.state === 'settled') {
      brief.report = { state: brief.report.state, boundaryId: brief.report.boundaryId };
    }
    return;
  }
  const relayPart = relay.sent ? null : relay.binding?.notSentPart(relay.attempt);
  const parts = notSentParts(relayPart, askNotSent(ask, relay) ? ask.askId : null);
  if (parts.length > 0) notSent.settlement = settleNotSentTogether(db, seat, parts);
}

/** Issue #4274: what the send service said about this send's brief. */
interface RouteBriefState {
  report: BriefReport | null;
}

/** What this request saved for the instance, for its answer. */
interface RouteRoleState {
  settings: { saved: true; stored: StoredRoleState } | null;
}

/**
 * Issue #4011: what a failed send with no bound relay says about resending —
 * `not_sent` only when the attempt was recorded as nothing typed; a submit
 * it confirmed whose answer then failed is `unknown`, as for a bound send.
 */
function unboundSendOutcome(attempt: SendAttemptState): RelaySendOutcome {
  return attempt === 'not-sent' ? 'not_sent' : 'unknown';
}

/** The route's answer with `extra` added to its JSON body, status kept. */
async function withBody(
  response: Response,
  extra: Record<string, unknown>,
  revise?: (body: Record<string, unknown>) => Record<string, unknown>
): Promise<NextResponse> {
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    // Every answer of this route is JSON; an unreadable one keeps its status.
  }
  return NextResponse.json({ ...body, ...extra, ...(revise ? revise(body) : {}) }, { status: response.status });
}

async function handleSend(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
  relay: RouteRelayState,
  role: RouteRoleState,
  brief: RouteBriefState,
  ask: RouteAskState,
  operation: RouteOperationState,
  notSent: RouteNotSentState,
): Promise<NextResponse> {
  // Issue #4065: the input generation counter at the request's outermost
  // entry, before the body is read and before every wait below. A refusal of
  // this request — here or in the send service — carries it, so it does not
  // replace the record of a send granted while this one waited.
  const observedInputGeneration = instanceInputGenerationMark();
  // Issue #4534: this request's send ticket — the launch and the body run under
  // it, each in its own `run`; closed when the request is over.
  let ticket: SendTicketHandle | undefined;
  try {
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    const db = getDbInstance();

    // Check if worktree exists
    const worktree = getWorktreeById(db, id);
    // Issue #4224 (D2 design §2.4, step 1): the worktree's lifetime this request is for,
    // fixed in the same stretch it is read in — before the body is parsed or anything waits.
    const briefWorktreePin = worktree ? pinBriefWorktree(db, id) : null;
    if (!worktree || !briefWorktreePin) {
      return NextResponse.json(
        { error: `Worktree '${id}' not found` },
        { status: 404 }
      );
    }

    // Parse request body
    const parsed = await readJsonObjectBody<SendMessageRequest>(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;

    const validated = validateSendRequest(db, id, body);
    if (!validated.ok) return validated.response;
    const { trimmedContent, requestedCliToolId, instanceId, target } = validated.value;
    const cliToolId = target.cliToolId;
    const extraSessionMarked = hasExtraSessionRefusalMark(request);
    // Issue #4673 (design §2-3): the operation key, taken here — after the body and its
    // destination, before the pin, the reservations, the records and every wait. No `await`
    // between the look and the take.
    if (validated.value.operationKey !== undefined) {
      // Issue #4684 (Q3): through the shared fingerprint, with this route's name.
      const fields = withoutOperationKey(body as unknown as Record<string, unknown>);
      const claim = claimSendOperation(
        { worktreeId: id, operationKey: validated.value.operationKey },
        routeOperationFingerprint('send', { ...fields, content: trimmedContent }, {
          cliToolId,
          instanceId: instanceId ?? cliToolId,
        }),
      );
      const operationKey = validated.value.operationKey;
      // Issue #4962: even if the slot forgot the key (10 min, restart, full), a history
      // row still means it was sent. Do not catch a read throw: nothing was typed, so
      // the outer 500 `not_sent` is right and the slot is freed.
      const readRow = () => readSendOperationRow(db, {
        worktreeId: id, operationKey, cliToolId, instanceId: instanceId ?? cliToolId, content: trimmedContent,
      });
      if (claim.kind === 'first') {
        operation.first = claim;
      } else if (claim.kind !== 'untracked') {
        operation.answered = true;
        return answerClaimedOperation(claim, readRow, operationKey);
      }
      const fromRow = answerFromSendOperationRow(readRow());
      if (fromRow) {
        operation.answered = true;
        return fromRow;
      }
    }
    // Issue #4224 (step 2): the instance's lifetime, in the stretch it is resolved in.
    const briefPin = pinBriefRequest(db, briefWorktreePin, instanceId ?? cliToolId);
    // Issue #4116: in the same step as the resolution, before anything waits.
    const roleRosterMark = readRoleRosterMark(db, id, body);

    // Issue #4961: what earlier sends to this destination left unsettled, before this one
    // reserves or plans anything: the same ask again reads its end, and the brief can be carried —
    // but not unasked, when it is back from a choice of the screen (`briefUnasked`).
    const seat: NotSentSeat = { worktreeId: id, instanceId: instanceId ?? cliToolId };
    notSent.at = { db, seat };
    const briefUnasked = retryNotSentSettlements(db, seat);

    // Issue #4344: before any side effect — the reservation, or why there is none.
    const askPlan = await planAskForSend(db, body.ask, {
      worktreeId: id,
      cliToolId,
      instanceId: instanceId ?? cliToolId,
      content: trimmedContent,
    });
    if (askPlan.kind === 'answered') return NextResponse.json(askPlan.body, { status: askPlan.status });
    if (askPlan.kind === 'reserved') ask.askId = askPlan.askId;
    if (askPlan.kind !== 'none') ask.answer = askPlan.answer;

    const reserved = reserveRelayForSend(db, body.relayId, {
      worktreeId: id,
      cliToolId,
      targetInstanceId: target.instanceId,
      instanceId,
    });
    if (!reserved.ok) return reserved.response;
    relay.binding = reserved.value;

    // Issue #3759: the attempts this route refuses before the send service are
    // recorded too, so `lastSend` names the latest one.
    const sendAttemptInstance = { worktreeId: id, cliToolId, instanceId: instanceId ?? cliToolId };
    // Issue #4011: the same record is this request's attempt, so `sendOutcome`
    // answers `not_sent` for it whether or not a relay is bound.
    const recordNotSent = (reason: SendAttemptReason): void => {
      recordSendAttempt(sendAttemptInstance, {
        state: 'not-sent',
        reason,
        content: trimmedContent,
        observedGeneration: observedInputGeneration,
      });
      relay.attempt = 'not-sent';
    };
    // Issue #4534 (PR-B r2): an attempt the fence says may have gone in (the start
    // step's refusal with the body or a dispatch started): not ordered by the
    // observed generation, as the send service's own `indeterminate` records are not.
    const recordAttempt = (state: SendAttemptState, reason: SendAttemptReason): void => {
      if (state === 'not-sent') {
        recordNotSent(reason);
        return;
      }
      recordSendAttempt(sendAttemptInstance, { state, reason, content: trimmedContent });
      relay.attempt = state;
    };

    // Issue #4437 (design §1.3): the tool policy, before the session's ownership,
    // the role's save (a refusal leaves no setting) and any start or key — after
    // the reservations, so a bound relay and a reserved ask close `not_sent`.
    const toolPolicyDenial = findToolPolicyDenial({
      tool: cliToolId,
      operation: body.ask !== undefined ? 'ask' : 'send',
      origin: validated.value.origin,
      originEvidence: body.originEvidence,
      worktreeId: id,
      instanceId: instanceId ?? cliToolId,
    });
    if (toolPolicyDenial) {
      recordNotSent('tool-policy-denied');
      relay.withdraw = true;
      // An ask the tool cannot attribute was never reserved; it says nothing was sent either.
      if (ask.answer && !ask.askId) ask.answer = { ...ask.answer, sendState: 'not_sent' };
      return toolPolicyDeniedResponse(toolPolicyDenial);
    }

    // Issue #4496: the bound relay's rule 0 with the tool this send types into — a relay
    // opened by a CLI that did not name the tool judged an ad-hoc end by the default.
    if (relay.binding) {
      const relayRefusal = findBoundRelayToolPolicyRefusal(db, relay.binding.relayId, cliToolId);
      if (relayRefusal) {
        recordNotSent('tool-policy-denied');
        relay.withdraw = true;
        if (ask.answer && !ask.askId) ask.answer = { ...ask.answer, sendState: 'not_sent' };
        return NextResponse.json(relayRefusal, { status: 409 });
      }
    }

    // Get CLI tool instance from manager
    const manager = CLIToolManager.getInstance();
    const cliTool = manager.getTool(cliToolId);

    // Issue #2009: the install check that used to sit here was a SECOND gate.
    // Every one of the seven tools already refuses to launch when its binary is
    // missing, and this copy ran first — so the tools' own refusals were
    // unreachable from this route, and with them the one seam that reports a
    // failed start to a phone (`BaseCLITool.startSession`). Removing the copy
    // leaves one gate, and it is the one that notifies.
    //
    // The 503 is preserved by mapping SESSION_START_UNAVAILABLE (send-session-start.ts), and the
    // body is now the tool's own wording — which for copilot carries its install
    // hint (#1907) that this route's fixed sentence used to discard.
    //
    // One behaviour deliberately changes: a tool whose binary is not on the
    // server's PATH but whose tmux session is already RUNNING is no longer
    // refused. `isRunning` is positive evidence that the agent is alive, and
    // `which` failing (a server started from a shell without the nvm PATH, say)
    // says nothing about whether it can be typed into.

    // Issue #2865: a same-named session another CommandMate server created (its
    // `#{session_path}` is not this worktree's directory) is neither typed into
    // nor adopted, and no session of our own is started over it.
    const sessionName = cliTool.getSessionName(id, instanceId);
    const ownership = await checkSessionOwnership(sessionName, worktree.path);
    if (ownership.verdict === 'foreign') {
      recordNotSent('foreign-session');
      return NextResponse.json(foreignSessionErrorBody(sessionName, ownership.sessionPath, ownership.unreadable), { status: 409 });
    }

    // Issue #4115: a role this send names is validated and saved here, before the
    // start and outside it, so the launch below resolves what was just saved.
    // Issue #4116: what can refuse this send later is asked first if it can be, so a
    // refusal leaves no setting behind. Only for a send naming a role: for any other
    // the order of its answers stays. The checks below stay too: a process can come up
    // between here and there, and then the answer says the setting stayed saved.
    if (body.role !== undefined) {
      const earlyImage = resolveSendImagePath(body.imagePath, worktree.path);
      if (!earlyImage.ok) return earlyImage.response;
      const earlyModel = body.model
        ? refuseModelOnRunningSession(body.model, cliToolId, await cliTool.isRunning(id, instanceId))
        : null;
      if (earlyModel) return earlyModel;
      if (extraSessionMarked) {
        const earlyExtraSession = await refuseEarlyExtraSession({
          db,
          worktreeId: id,
          sessionName,
          cliTool,
          instanceId,
          recordNotSent,
          relay,
          ask,
        });
        if (earlyExtraSession) return earlyExtraSession;
      }
    }

    // Issue #4116: what the waits above may have moved is read again first.
    const roleTarget = { worktreeId: id, cliToolId, instanceId };
    const roleWorktree = rereadWorktreeForRole(
      db,
      body,
      { worktree, cliToolId, rosterInstanceId: target.instanceId, rosterMark: roleRosterMark },
      recordNotSent,
    );
    if (!roleWorktree.ok) return roleWorktree.response;
    const preparedRole = await prepareSendRole(
      db,
      body,
      {
        worktree: roleWorktree.value,
        cliToolId,
        rosterInstanceId: target.instanceId,
        instanceId,
        onSaved: (settings) => {
          role.settings = settings;
        },
      },
      recordNotSent,
    );
    if (!preparedRole.ok) return preparedRole.response;
    const roleGate = preparedRole.value;

    // Check if CLI tool session is running.
    //
    // Issue #3981 (R4): a launch of this session another request has in
    // progress is waited out first. Its pane exists before its launch line is
    // typed, so `isRunning` read in that window says "running" for seven tools
    // (this send would then type into the shell) and, for claude on a pane that
    // fails the health check, "not running" (this send would start it again and
    // kill the first launch's pane). A launch that began while `isRunning` was
    // being read is waited out and the answer read again. This route never holds
    // the input lock, so the wait is never refused — but it is bounded by the
    // launch's start budget, and a launch that outlives it is answered as the
    // slow start it is: not-sent, 503 SESSION_STARTING (review P3-1).
    let running: boolean;
    try {
      await settleSessionLaunch(sessionName, cliTool.name);
      running = await cliTool.isRunning(id, instanceId);
      if (running && (await settleSessionLaunch(sessionName, cliTool.name))) {
        running = await cliTool.isRunning(id, instanceId);
      }
      if (extraSessionMarked) {
        const extraSessionContext = {
          db,
          worktreeId: id,
          sessionName,
          cliTool,
          instanceId,
          recordNotSent,
          relay,
          ask,
        };
        if (extraSessionNeedsLaunchWait(extraSessionContext, running)) {
          running = await rereadRunningAfterExtraSessionLaunch(extraSessionContext);
        }
        const extraSessionResponse = judgeExtraSessionBeforeSend(extraSessionContext, running);
        if (extraSessionResponse) return extraSessionResponse;
      }
    } catch (error: unknown) {
      if (!isSessionStartTimeoutError(error)) throw error;
      recordNotSent('session-starting');
      return answerSessionStartTimeout(error.message, cliTool, id, instanceId);
    }

    const modelRefusal = refuseModelOnRunningSession(body.model, cliToolId, running);
    if (modelRefusal) return modelRefusal;

    ticket = openSendTicket(
      routeSendTicketInit(db, { worktreeId: id, instanceId, cliToolId, resolvedBy: target.resolvedBy })
    );
    // Issue #4610: the launch rows this request's own start opened (none when it did not start one).
    let launched: LaunchBoundaryRecord | null = null;
    // Start CLI tool session if not running
    if (!running) {
      // Issue #4116: starting one would only make a process this send then refuses.
      const gone = refuseGonePinnedProcess(roleGate, recordNotSent);
      if (gone) return gone;
      // Issue #4115 (§6.4): only OpenCode V1 resumes, and it goes on unless told otherwise.
      if (cliToolId === 'opencode' && body.newConversation === true) {
        chooseNewOpencodeConversation({ worktreeId: id, instanceId });
      }
      const started = await ticket.run(() => startSessionForSend({
        db,
        cliTool,
        cliToolId,
        worktreeId: id,
        worktreePath: worktree.path,
        instanceId,
        model: body.model,
        recordNotSent,
        recordAttempt,
      }));
      if (!started.ok) return started.response;
      launched = started.value;
    } else {
      // Issue #2433: the session is already up, so `startSession()` — and with it
      // #2429's check that the pane's `CM_HOOK_URL` still names THIS server — is
      // skipped. That skip is the whole defect: a pane raised by a server on
      // another port keeps posting its lifecycle events there, `wait` holds for
      // #1975's full 60 s on every turn, and nothing on any surface says why.
      // #2429 hung the check off the adopt path, which for the three tools that
      // carry `CM_HOOK_URL` on the launch line (antigravity / command-code /
      // gemini) requires `hasSession()` to be true and false at once, so it never
      // ran. Here it is reachable, and here is where it matters: this is the
      // branch that keeps typing into the mispointed pane.
      //
      // Not awaited, and it does not gate the send. The session is NOT restarted
      // — it may be mid-turn — so the answer changes nothing about the message
      // below; and after the first send to a given pane the probe is a `Set`
      // lookup, so the per-send `capture-pane` count is unchanged.
      probeRunningSessionHookUrl(cliTool, id, instanceId);
    }

    // Issue #4115: running or just started, this is the process the body would reach.
    const roleRefusal = checkRunningRole(roleGate, roleTarget, recordNotSent);
    if (roleRefusal) return roleRefusal;

    const image = resolveSendImagePath(body.imagePath, worktree.path);
    if (!image.ok) return image.response;
    const absoluteImagePath = image.value;

    // Issue #1028: Delegate the send + history-recording flow to the shared
    // sendUserMessage service so manual sends and Timer-fired sends (executeTimer)
    // record identically in chat_messages / Message History.
    const sendStartedAt = Date.now();
    // Issue #3957: whether a turn was open when the body started going in,
    // read at that moment (`onInputStart` runs inside the sender's
    // `noteInputStart`). A generation change during the send is "not known".
    const generationKey = buildCompositeKey(id, cliToolId, instanceId);
    const generationBefore = currentGeneration(generationKey);
    relay.binding?.begin(generationBefore);
    let turnAtInput: TurnAtInput | null = null;
    // Issue #3945: this request's own attempt, as the service recorded it.
    let ownAttempt: { state: SendAttemptState; reason: string } | null = null;
    const respondAgent = resolveRespondAgent(db, id, requestedCliToolId, instanceId);

    ask.delivering = true;
    const result = await ticket.run(() => sendUserMessage(db, {
      worktreeId: id,
      content: trimmedContent,
      cliToolId,
      instanceId,
      respondAgent,
      absoluteImagePath,
      // Issue #576: copilot /model switch (antigravity model is applied at
      // session start above, not mid-session).
      copilotModel: cliToolId === 'copilot' ? body.model : undefined,
      // Issue #1737: `commandmate send --ignore-structured-prompt`.
      ignoreStructuredPromptGuard: body.ignoreStructuredPromptGuard === true,
      observedInputGeneration,
      // Issue #4274: the screen, `send` and `ask` reach here; relay delivery and the
      // others call the service with its default (`never`).
      brief: body.brief ?? 'auto',
      briefPin,
      // Issue #4227 (S-B): the screen's choice for the boundary its preview showed.
      briefDetail: body.briefDetail,
      briefBoundary: body.briefBoundary,
      // Issue #4610: never from the body — what this request's own start opened.
      briefLaunch: launched,
      briefUnasked,
      onBrief: (report) => {
        brief.report = report;
      },
      onAttempt: (attempt) => {
        ownAttempt = attempt;
        relay.attempt = attempt.state;
      },
      onInputStart: () => {
        turnAtInput = readTurnAtInput(id, cliToolId, instanceId);
      },
      // Issue #3957: the relay's boundary, required — a refusal stops the send.
      // Issue #4115: the role's condition goes first, re-read at the same moment.
      inputBoundary: roleConditionBoundary(roleGate, roleTarget, relay.binding?.hooks()),
      // Issue #4344: the reserved ask's envelope goes on the typed text (M3); none without one.
      askEnvelopeId: ask.askId ?? undefined,
      // Issue #4961: asked for only when nothing was sent, before the attempt is told (`onAttempt`).
      notSentCompanions: {
        parts: () => notSentParts(relay.binding?.notSentPart('not-sent'), ask.askId),
        settledIn: (settlement) => {
          notSent.settlement = settlement;
        },
      },
      operationKey: validated.value.operationKey,
    }));

    if (!result.ok) {
      // Issue #4227 (S-B, design §3.2): the screen's choice stopped before any key. Not a send
      // failure: the screen asks again with a new preview (the body and the image stay).
      if (result.stage === 'brief_choice') {
        ask.notTyped = true;
        // Issue #4535 (Q10): a stable `code` beside `error`, which keeps its value
        // (the screen reads `error`); `sendOutcome: 'not_sent'` comes from the wrapper's rule.
        return NextResponse.json(
          { error: result.code, code: BRIEF_CHOICE_CODE, reason: result.reason, boundary: result.boundary },
          { status: 409 }
        );
      }
      // Issue #1708: the session is sitting on a prompt, so nothing was sent.
      // 409 rather than 500 — the request was well formed and the server is
      // healthy; the session is simply in a state that cannot accept a message.
      // The stable `code` is what the CLI branches on (a bare 409 would be
      // reported as "Unexpected HTTP status: 409", which says nothing).
      if (result.stage === 'prompt_waiting') {
        return NextResponse.json(
          { error: result.error, code: PROMPT_WAITING_CODE },
          { status: 409 }
        );
      }
      return answerSendFailure(result, {
        cliTool,
        db,
        cliToolId,
        worktreeId: id,
        instanceId,
        model: body.model,
        sendAttemptInstance,
        ownAttempt,
        sendStartedAt,
        trimmedContent,
        // Issue #4063: only Command Code shows a plan review. Its primary —
        // no instance, or the tool's own id (#868) — is reached by a bare
        // `respond` only when it is the worktree default; otherwise the
        // sentence names `--agent command-code`, by `respondAgentFor`'s rule.
        planReviewRespondAgent:
          cliToolId === 'command-code'
            ? resolveRespondAgent(db, id, cliToolId, instanceId === cliToolId ? undefined : instanceId)
            : undefined,
      });
    }

    const generationAfter = currentGeneration(generationKey);
    relay.sent = { messageId: result.message.id, generationAfter };
    const turnOpenAtSend = judgeTurnOpenAtSend(
      turnAtInput,
      generationBefore,
      generationAfter,
      reportsTurns(cliToolId),
    );
    ask.turnOpenAtSend = turnOpenAtSend ?? null;
    const sent: SendMessageResponse =
      turnOpenAtSend !== undefined ? { ...result.message, turnOpenAtSend } : result.message;
    return NextResponse.json(
      {
        ...sent,
        ...roleSendNotices({
          cliToolId,
          gate: roleGate,
          evidence: getLaunchRoleEvidence(roleTarget),
          // Here and not at the start: a driver may have relaunched inside the send.
          opencodeResume: cliToolId === 'opencode' ? takeOpencodeResumeNotice({ worktreeId: id, instanceId }) : null,
        }),
      },
      { status: 201 },
    );
  } catch (error: unknown) {
    logger.error('error-sending-message:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: 'Failed to send message' },
      { status: 500 }
    );
  } finally {
    ticket?.close();
  }
}
