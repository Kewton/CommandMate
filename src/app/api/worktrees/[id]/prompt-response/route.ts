/**
 * API Route: POST /api/worktrees/[id]/prompt-response
 * Send response to CLI tool prompt detected from terminal output
 * This is a lightweight endpoint that doesn't require a database message ID
 *
 * Issue #3171: the stages live in this directory's modules — the request's
 * validation (`request-validation`), the structured decision
 * (`structured-decision`), the re-verification of the screen
 * (`frame-verification`), the answer's resolution (`answer-resolution`) and the
 * send with what follows it (`answer-delivery`). This file only runs them in
 * order; a route module may export nothing but its HTTP methods (#1946).
 *
 * Issue #3820: every response once the session is known to be running goes
 * through `ledger-record`, which writes it to the Auto-Yes confirmation ledger
 * and returns it unchanged.
 *
 * Issue #3821: the browser no longer answers for Auto-Yes. A request carrying
 * its `origin` (`auto-yes-browser`) — a tab loaded before this release — is
 * refused with 409 before any side effect (`reason: browser-auto-yes-retired`).
 * One sent by a tab loaded before #3820 added the `origin` carries none and
 * cannot be told from a person's; reloading the tab ends it. A person's answer
 * stops a poller tick under way and holds the poller off the instance for a
 * moment (`auto-yes-manual-answer`), and drops Auto-Yes's decision about the
 * prompt (`autoYesDecision`).
 *
 * Issue #4437: the body's `origin` is also who started the answer, as the CLI
 * reads it. The tool policy is asked as soon as the tool is resolved, before the
 * session's ownership, the structured decision and any key: a refusal is 409
 * `TOOL_POLICY_DENIED`. Absent is a person, as before; a non-string is 400.
 *
 * Issue #4684 PR2: the body's optional `operationKey` (#4673's key, one per press) is taken right
 * after the body and the worktree are checked, before the policy and everything after it, with no
 * `await` between. The same key again is answered with the first one's answer (`replayed: true`;
 * a 2xx as 200) — kept even when the first sent nothing — or 409 `SEND_OPERATION_IN_PROGRESS`
 * past the wait. Another body (or another route) under the key is 409 `SEND_OPERATION_KEY_CONFLICT`.
 * A body with no key is answered as before.
 */

import { NextRequest, NextResponse } from 'next/server';
import { readJsonObjectBody } from '@/lib/api/read-json-body';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById } from '@/lib/db';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { isCliToolType, type CLIToolType } from '@/lib/cli-tools/types';
import { isValidWorktreeId } from '@/lib/security/path-validator';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { logger, type PromptResponseContext } from './context';
import { validatePromptResponseRequest, type PromptResponseRequest } from './request-validation';
import { answerViaStructuredDecision } from './structured-decision';
import { verifyPromptOnScreen } from './frame-verification';
import { resolveAnswerToSend } from './answer-resolution';
import { finishAnsweredPrompt, sendResolvedAnswer } from './answer-delivery';
import { notePromptResponseInLedger } from './ledger-record';
import type { ValidatedPromptResponse } from './request-validation';
import { buildCompositeKey } from '@/lib/auto-yes-state';
import { noteManualAnswerStarted, settleManualAnswer } from '@/lib/polling/auto-yes-manual-answer';
import { AUTO_YES_BROWSER_ORIGIN } from '@/lib/prompt-response-body-builder';
import { findToolPolicyDenial, readBodyOrigin, toolPolicyDeniedResponse } from '../send/send-tool-policy';
import { claimSendOperation } from '@/lib/session/send-operation-keys';
import {
  answerClaimedOperation,
  answerWithRouteOperation,
  readOperationKeyField,
  routeOperationFingerprint,
  withoutOperationKey,
  type KeyRouteOperationState,
} from '@/lib/session/send-operation-route';

/** Issue #3821: the `reason` of the 409 a browser Auto-Yes answer is refused with. */
const BROWSER_AUTO_YES_RETIRED_REASON = 'browser-auto-yes-retired';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  // Issue #4684 PR2: the key this request takes (below) is finished with its final answer by the
  // shared mouth, in its own `finally` — also when making the answer threw.
  const operation: KeyRouteOperationState = { first: null };
  return answerWithRouteOperation(operation, async () => {
    // Issue #3820: set once the session is known to be running, so the catch-all
    // records its 500 too.
    let ledger: { ctx: PromptResponseContext; request: ValidatedPromptResponse } | null = null;
    try {
      const { id: requestedWorktreeId } = await params;
      const id = canonicalWorktreeId(requestedWorktreeId);
      if (!isValidWorktreeId(id)) {
        return NextResponse.json(
          { error: 'Invalid worktree ID format' },
          { status: 400 }
        );
      }

      const parsed = await readJsonObjectBody<PromptResponseRequest>(req);
      if (!parsed.ok) return parsed.response;
      const body = parsed.body;
      const validated = validatePromptResponseRequest(body);
      if ('response' in validated) return validated.response;
      const request = validated.value;
      // Issue #3821: before the first side effect — read so far are only the
      // id's alias (`canonicalWorktreeId`) and the body; no worktree row, no
      // session, no structured decision, no keys, no ledger record.
      if (request.origin === AUTO_YES_BROWSER_ORIGIN) {
        return NextResponse.json(
          {
            error: 'Auto-Yes no longer answers from the browser; reload the page.',
            reason: BROWSER_AUTO_YES_RETIRED_REASON,
          },
          { status: 409 },
        );
      }
      // Issue #4437: who started the answer (the last body-only check).
      const sendOrigin = readBodyOrigin(body.origin);
      if (!sendOrigin.ok) return NextResponse.json({ error: sendOrigin.error }, { status: 400 });
      // Issue #4684 PR2: the key's shape (the body is the one the route reads; no field is rewritten).
      const fields = body as unknown as Record<string, unknown>;
      const operationKey = readOperationKeyField(fields);
      if (!operationKey.ok) return operationKey.response;
      const { cliToolParam, instanceId } = request;

      const db = getDbInstance();

      // Get worktree to verify it exists
      const worktree = getWorktreeById(db, id);
      if (!worktree) {
        return NextResponse.json(
          { error: `Worktree '${id}' not found` },
          { status: 404 }
        );
      }

      // Issue #4684 PR2 (design §3-1): the key — after the body and the worktree, before the policy,
      // the session's ownership, `isRunning`, the ledger, Auto-Yes's hold and the screen's check,
      // with no `await` between the look and the take. The same key again touches none of them.
      if (operationKey.operationKey !== undefined) {
        const claim = claimSendOperation(
          { worktreeId: id, operationKey: operationKey.operationKey },
          routeOperationFingerprint('prompt-response', withoutOperationKey(fields)),
          { keepWhenNotSent: true },
        );
        if (claim.kind === 'first') operation.first = claim;
        else if (claim.kind !== 'untracked') return answerClaimedOperation(claim);
      }

      // Determine CLI tool ID
      const cliToolId: CLIToolType = (cliToolParam && isCliToolType(cliToolParam))
        ? cliToolParam
        : (worktree.cliToolId || 'claude');

      // Issue #4437 (design §1.3): the tool is known; nothing is read or typed yet.
      const toolPolicyDenial = findToolPolicyDenial({
        tool: cliToolId,
        operation: 'respond',
        origin: sendOrigin.origin,
        originEvidence: body.originEvidence,
        worktreeId: id,
        instanceId,
      });
      if (toolPolicyDenial) return toolPolicyDeniedResponse(toolPolicyDenial);

      // Get CLI tool instance from manager
      const manager = CLIToolManager.getInstance();
      const cliTool = manager.getTool(cliToolId);

      // Issue #2865: a same-named session another CommandMate server created is
      // never answered, on either the structured or the keystroke path below.
      const ownedSessionName = cliTool.getSessionName(id, instanceId);
      const ownership = await checkSessionOwnership(ownedSessionName, worktree.path);
      if (ownership.verdict === 'foreign') {
        return NextResponse.json(foreignSessionErrorBody(ownedSessionName, ownership.sessionPath, ownership.unreadable), { status: 409 });
      }

      // Check if session is running (Issue #868: per-instance)
      const running = await cliTool.isRunning(id, instanceId);
      if (!running) {
        return NextResponse.json(
          { error: `${cliTool.name} session is not running` },
          { status: 400 }
        );
      }

      const ctx: PromptResponseContext = { id, db, cliToolId, instanceId };
      ledger = { ctx, request };
      const noted = (response: NextResponse) => notePromptResponseInLedger(ctx, request, response);

      // Issue #3821: a person is answering. Before the first key or API call: a
      // poller tick already under way sends no further key, the next ticks leave
      // the screen to the person for a moment, and Auto-Yes's decision about the
      // prompt is dropped. Auto-Yes itself stays on.
      // Issue #3880: what an answer Auto-Yes holds becomes is decided by how this
      // one ENDS (`settleManualAnswer`), not by its start.
      const manualAnswer = noteManualAnswerStarted(buildCompositeKey(id, cliToolId, instanceId));

      // Issue #1898: answer the approval the agent is actually holding, before
      // going anywhere near the pane.
      // Issue #3925: a verdict delivered there reports its end on this ticket.
      const structuredResponse = await answerViaStructuredDecision(ctx, request, manualAnswer);
      if (structuredResponse) return noted(structuredResponse);

      // Get session name for the CLI tool (Issue #868: per-instance)
      const sessionName = cliTool.getSessionName(id, instanceId);

      // Issue #161: Re-verify that a prompt is still active before sending keys.
      // Issue #3880: no `settleManualAnswer` for this response — it may be a
      // Command Code plan review answered (or failed) here, keys and all.
      const verification = await verifyPromptOnScreen(ctx, request, sessionName);
      if ('response' in verification) return noted(verification.response);
      const verified = verification.value;

      // Issues #1681 / #1726 / #2522 / #2755: resolve the answer to the input
      // sent, refusing it with nothing sent when it cannot be right.
      const resolution = resolveAnswerToSend(ctx, request, verified);
      if ('response' in resolution) {
        // Issue #3880: refused before any key — nothing of the person's answer is on the pane.
        settleManualAnswer(manualAnswer, 'not-sent');
        return noted(resolution.response);
      }

      const sendFailure = await sendResolvedAnswer(
        ctx,
        request,
        sessionName,
        resolution.value,
        verified.verifiedFrame,
        manualAnswer,
        verified.promptCheck?.isPrompt ? verified.promptCheck.promptData : null,
        verified.readMark,
      );
      if (sendFailure) return noted(sendFailure);

      return noted(finishAnsweredPrompt(ctx, verified.promptCheck, resolution.value, verified.verifiedFrame));
    } catch (error: unknown) {
      logger.error('failed-to-respond-to-prompt:', { error: error instanceof Error ? error.message : String(error) });
      const errorMessage = error instanceof Error ? error.message : 'Internal server error';
      const failure = NextResponse.json(
        { error: errorMessage },
        { status: 500 }
      );
      return ledger ? notePromptResponseInLedger(ledger.ctx, ledger.request, failure) : failure;
    }
  });
}
