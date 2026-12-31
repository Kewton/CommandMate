/**
 * respond Command - Respond to an agent's prompt
 * Issue #518: [DR1-08] Factory pattern
 *
 * Uses prompt-response API (not respond API) [DR2-06]
 */

import { Command } from 'commander';
import { ExitCode } from '../types';
import type { RespondOptions } from '../types';
import type {
  CurrentOutputResponse,
  PromptResponseResult,
  StructuredDecisionResult,
} from '../types/api-responses';
import { ApiClient, ApiError, isValidWorktreeId } from '../utils/api-client';
import { SESSION_STATE_UNREADABLE_ERROR_CODE } from '../utils/api-client-errors';
import { TOKEN_WARNING, handleCommandError } from '../utils/command-helpers';
import { isCliToolId, CLI_TOOL_IDS } from '../config/cli-tool-ids';
import { AGENT_OPTION_DESCRIPTION, INSTANCE_OPTION_DESCRIPTION } from '../config/agent-target-options';
import {
  isInstanceSelector,
  INSTANCE_ALIAS_HELP_SUFFIX,
  INSTANCE_SELECTOR_ERROR,
} from './instances';
import { noteAntigravityNotice } from '../utils/antigravity-notice';
import { resolveCommandTarget, type CommandTarget } from './command-target';
import { dialogCaptureCommand, followUpCommand } from '../utils/follow-up-command';
import { serverReportsPromptAnswerReason } from '../utils/server-capabilities';
import { isStrictRespond, runStrictRespond } from './respond-strict';
import { STRICT_RESPOND_KINDS } from '../../lib/prompt-observation/kinds';
import {
  ANTIGRAVITY_GUARD_HELP,
  flushClientWarnings,
  holdClientWarnings,
  isToolPolicyDenied,
  reportToolPolicyDenial,
} from '../utils/tool-policy-failure';
import { installSendOrigin } from '../utils/send-origin';

/**
 * Whether this instance's agent can be answered by naming a decision
 * (Issue #2040).
 *
 * The declared capability, read off the server, never inferred from a tool id —
 * §4 D3 of `docs/design/multi-agent-state-architecture.md` puts every such
 * property on the source so exactly this kind of caller does not have to keep a
 * list. `eventIdentity` non-null means the agent publishes a per-decision id,
 * which is what makes an option number a VERDICT that can be POSTed rather than
 * a key that has to be typed.
 *
 * One extra GET, on a command a human or an orchestrator runs once per dialog —
 * not in a poll loop. It buys the thing the probe is for: `respond` never sends
 * a side-effecting request to the endpoint that cannot serve it.
 *
 * **Fail-open, on every failure but one.** An older daemon (no
 * `structuredEvents`), a server that is not reachable, a worktree that does not
 * exist: all of them answer false, which is the pre-#2040 path, byte for byte.
 * The real request is a step away and will report the same failure properly.
 *
 * The one is the 503 for a session tmux could not be asked about (Issue #5027).
 * It is thrown on, so nothing is sent: for an agent answered by decision id the
 * other endpoint can press on the oldest open approval, which may not be the one
 * the caller means.
 *
 * @param agent - The resolved CLI tool, when the caller named or resolved one
 * @param instance - `--instance`, when the caller gave one
 */
async function addressesDecisionsById(
  client: ApiClient,
  worktreeId: string,
  agent: string | undefined,
  instance: string | undefined,
): Promise<boolean> {
  const query = new URLSearchParams();
  if (agent) query.set('cliTool', agent);
  if (instance) query.set('instance', instance);
  const suffix = query.toString();
  try {
    const output = await client.get<CurrentOutputResponse>(
      `/api/worktrees/${worktreeId}/current-output${suffix ? `?${suffix}` : ''}`,
    );
    return output.structuredEvents?.source?.capabilities?.eventIdentity != null;
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.statusCode === 503 &&
      error.apiCode === SESSION_STATE_UNREADABLE_ERROR_CODE
    ) {
      throw error;
    }
    return false;
  }
}

/**
 * One entry of the 409 body's `decisions` list, as much as is printed.
 *
 * Read defensively out of {@link ApiError.payload} rather than typed on it:
 * `ApiErrorPayload` describes every route's error body and this list belongs to
 * one, so a narrowing here is cheaper than a field five other commands would
 * have to ignore.
 */
interface AmbiguousDecision {
  id: string;
  kind: string;
  toolName: string | null;
}

function readAmbiguousDecisions(payload: unknown): AmbiguousDecision[] {
  const list = (payload as { decisions?: unknown } | undefined)?.decisions;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { id, kind, toolName } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || typeof kind !== 'string') return [];
    return [{ id, kind, toolName: typeof toolName === 'string' ? toolName : null }];
  });
}

/**
 * Answer the one decision this instance is holding (Issue #2040).
 *
 * `POST /api/worktrees/:id/respond` with neither `messageId` nor `decisionId`.
 * Nothing is typed at the pane on this path — the verdict, or the question's
 * chosen label, goes to the agent's own API — which is why every refusal below
 * can say plainly that the terminal is untouched.
 *
 * @returns The server's answer; `'fallback'` when the server says this target
 *   has no addressable decision after all (see below); or null when this
 *   function has already reported a refusal and set the exit code
 */
async function answerSolePendingDecision(
  client: ApiClient,
  worktreeId: string,
  body: Record<string, unknown>,
): Promise<StructuredDecisionResult | 'fallback' | null> {
  try {
    return await client.post<StructuredDecisionResult>(
      `/api/worktrees/${worktreeId}/respond`,
      body,
    );
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;

    if (error.apiCode === 'decision_not_found') {
      console.error(
        'Error: Answer was not sent. Reason: decision_not_found ' +
          '(this agent instance is not waiting on an approval or a question).',
      );
      process.exit(ExitCode.UNEXPECTED_ERROR);
      return null;
    }
    if (error.apiCode === 'multiple_pending_decisions') {
      const decisions = readAmbiguousDecisions(error.payload);
      console.error(
        `Error: Answer was not sent. Reason: multiple_pending_decisions ` +
          `(${decisions.length || 'several'} are open, and an option number names a ` +
          'position in one of them). Answer them in the terminal, or one at a time by id.',
      );
      // The ids are what `{ decisionId, answer }` takes, so the refusal has
      // somewhere to go rather than being a dead end.
      for (const decision of decisions) {
        console.error(`  ${decision.id}  ${decision.kind}${decision.toolName ? `  ${decision.toolName}` : ''}`);
      }
      process.exit(ExitCode.UNEXPECTED_ERROR);
      return null;
    }
    if (error.apiCode === 'decision_source_unaddressable') {
      // The probe and this POST disagreed about which agent the target resolves
      // to — a roster edit between the two requests does it. The server's own
      // instruction for this code is "answer it through /prompt-response", so
      // that is what happens, rather than failing a `respond` over a race.
      return 'fallback';
    }
    if (error.apiCode === 'answer_out_of_range') {
      // Issue #1726's rule, unchanged: a number the agent's own list does not
      // offer is a bad argument, and nothing was sent.
      console.error(
        `Error: Answer was not sent. Reason: answer_out_of_range${error.payload?.error ? ` (${error.payload.error})` : ''}`,
      );
      process.exit(ExitCode.CONFIG_ERROR);
      return null;
    }
    throw error;
  }
}

/** Reason `/prompt-response` gives when no dialog is on screen any more. */
const PROMPT_NO_LONGER_ACTIVE = 'prompt_no_longer_active';

/**
 * Issue #3975: the answer waited for another input and was then not typed —
 * nothing reached the pane. Restated from `src/lib/prompt-answer-errors.ts`
 * (`ANSWER_NOT_DELIVERED_REASON`); a unit test keeps the two equal.
 */
export const ANSWER_NOT_DELIVERED = 'answer_not_delivered';

/**
 * Issue #3975: the answer was stopped part-way — some of its keys may be on
 * the pane. Both routes answer it as a 500 with this `reason` (Issue #3982).
 * Restated from `src/lib/prompt-answer-errors.ts` (`ANSWER_INPUT_LOST_REASON`).
 */
export const ANSWER_INPUT_LOST = 'answer_input_lost';

/**
 * Whether a failed `/prompt-response` request is the answer stopped part-way
 * (Issue #3975).
 *
 * Issue #3982: by `reason` alone on a server that declares
 * `prompt-answer-reason`. The 500's `error` text can quote the answer (a tmux
 * failure does), so a reason code found there is not evidence of anything. Only
 * a server without the token — which put this reason nowhere but that text —
 * is still read the old way. The probe is the memo `resolveCommandTarget`
 * filled for this client; nothing is asked unless the request already failed.
 */
async function isAnswerInputLost(error: unknown, client: ApiClient): Promise<boolean> {
  if (!(error instanceof ApiError) || (error.statusCode ?? 0) < 500) return false;
  const payload = error.payload as { reason?: unknown; error?: unknown } | undefined;
  if (payload?.reason === ANSWER_INPUT_LOST) return true;
  if (typeof payload?.error !== 'string' || !payload.error.includes(ANSWER_INPUT_LOST)) return false;
  return !(await serverReportsPromptAnswerReason(client));
}

/**
 * Reports an answer stopped part-way (Issue #3975) and sets the exit code. The
 * `capture` reads the pane the answer was typed at (review P2-2): the target
 * the answer resolved to, never the worktree default, and `--pane`, since the
 * stored reply is not what was partly typed.
 */
function reportAnswerInputLost(worktreeId: string, target: CommandTarget): void {
  console.error(
    `Warning: The answer may have been only partly typed (reason: ${ANSWER_INPUT_LOST}): the session was ` +
      'replaced part-way, so some of its keys may have reached the agent and the rest did not. ' +
      `Check the screen with \`${dialogCaptureCommand(worktreeId, target)}\` before answering again.`,
  );
  // The exit code `decision_not_delivered` uses (Issue #3975: no new code).
  process.exit(ExitCode.UNEXPECTED_ERROR);
}

/**
 * Issue #3125: what `--plan-review` takes. Restated rather than imported from
 * `src/lib` (the CLI build does not reach it); the server validates the same set.
 */
const PLAN_REVIEW_ACTIONS = ['comment', 'submit', 'approve', 'cancel'] as const;

/** Reasons the server gives for a plan review answer it refused before any key. */
function isPlanReviewRefusal(reason: string): boolean {
  return reason.startsWith('plan_review_');
}

/**
 * `textFollowUp` from a `/prompt-response` success (Issue #3093), read
 * defensively: an older server omits it, and the route's mirror type is not
 * this command's to widen.
 */
function readTextFollowUp(result: unknown): { optionNumber: number; optionLabel: string } | null {
  const value = (result as { textFollowUp?: unknown } | null | undefined)?.textFollowUp;
  if (typeof value !== 'object' || value === null) return null;
  const { optionNumber, optionLabel } = value as Record<string, unknown>;
  if (typeof optionNumber !== 'number' || typeof optionLabel !== 'string') return null;
  return { optionNumber, optionLabel };
}

/** Argument checks; returns whether --default was chosen. A mocked `process.exit` returns, so nothing here stops early. */
function validateRespondArgs(worktreeId: string, answer: string | undefined, options: RespondOptions): boolean {
  // [SEC4-04] Validate worktree ID
  if (!isValidWorktreeId(worktreeId)) {
    console.error('Error: Invalid worktree ID format.');
    process.exit(ExitCode.CONFIG_ERROR);
  }

  // Validate agent if provided
  if (options.agent && !isCliToolId(options.agent)) {
    console.error(`Error: Invalid agent. Must be one of: ${CLI_TOOL_IDS.join(', ')}`);
    process.exit(ExitCode.CONFIG_ERROR);
  }

  // Issue #868 / #2376: an instance id or a roster alias.
  if (options.instance && !isInstanceSelector(options.instance)) {
    console.error(INSTANCE_SELECTOR_ERROR);
    process.exit(ExitCode.CONFIG_ERROR);
  }

  // Issue #1681: exactly one of <answer> / --default
  const useDefault = options.default === true;

  // Issue #3125: Command Code's plan review. `approve` / `cancel` take no text,
  // `comment` needs it, and `submit` takes an optional comment to send first.
  const planReview = options.planReview;
  if (planReview !== undefined) {
    if (!(PLAN_REVIEW_ACTIONS as readonly string[]).includes(planReview)) {
      console.error(`Error: --plan-review must be one of: ${PLAN_REVIEW_ACTIONS.join(', ')}.`);
      process.exit(ExitCode.CONFIG_ERROR);
    }
    if (useDefault) {
      console.error('Error: --plan-review and --default are mutually exclusive.');
      process.exit(ExitCode.CONFIG_ERROR);
    }
    if ((planReview === 'approve' || planReview === 'cancel') && answer !== undefined) {
      console.error(`Error: --plan-review ${planReview} takes no <answer>.`);
      process.exit(ExitCode.CONFIG_ERROR);
    }
    if (planReview === 'comment' && (answer === undefined || !answer.trim())) {
      console.error('Error: --plan-review comment needs the comment text as <answer>.');
      process.exit(ExitCode.CONFIG_ERROR);
    }
    return false;
  }

  if (useDefault && answer !== undefined) {
    console.error('Error: <answer> and --default are mutually exclusive.');
    process.exit(ExitCode.CONFIG_ERROR);
  }
  if (!useDefault && (answer === undefined || !answer.trim())) {
    console.error('Error: Answer cannot be empty. Provide an answer or --default.');
    process.exit(ExitCode.CONFIG_ERROR);
  }
  return useDefault;
}

/** The `/prompt-response` request body. */
function buildPromptResponseBody(
  useDefault: boolean,
  answer: string | undefined,
  agent: string | undefined,
  instanceId: string | undefined,
  planReview?: string,
): Record<string, unknown> {
  // [DR2-06] Use prompt-response API with cliTool (not cliToolId)
  const body: Record<string, unknown> = useDefault ? { useDefault: true } : { answer };
  // Issue #3125: Command Code's plan review action.
  if (planReview !== undefined) {
    body.planReviewAction = planReview;
  }
  if (agent) {
    body.cliTool = agent;
  }
  // Issue #868: target a specific agent instance
  if (instanceId) {
    body.instanceId = instanceId;
  }
  return body;
}

/** Reports a `success: false` result and sets the exit code. */
function reportFailedResponse(
  result: PromptResponseResult | StructuredDecisionResult,
  worktreeId: string,
  answer: string | undefined,
  useDefault: boolean,
  target: CommandTarget,
): void {
  // [DR2-06] Check reason for failure
  const reason = result.reason || 'unknown';
  // Issue #1681 / #1726: these mean the server refused BEFORE sending,
  // so the terminal is untouched — worth saying plainly, because the
  // other reasons leave the answer's fate unknown. Issue #2486 adds
  // `unsupported_dialog_layout`: a picker IS on screen but its layout
  // could not be verified, and the server's message says what to do.
  // Issue #3125 adds the `plan_review_*` refusals: the plan review overlay was
  // read and the request did not fit its current focus, so nothing was typed.
  const refusedBeforeSending =
    reason === 'unresolvable_answer' ||
    reason === 'answer_out_of_range' ||
    reason === 'unsupported_dialog_layout' ||
    isPlanReviewRefusal(reason);
  // Issue #1898: the verdict was addressed to the agent's own API and
  // the POST did not land. Distinct from the two above — the answer was
  // resolved and an attempt was made — and distinct from a keystroke,
  // whose fate is never knowable.
  if (reason === 'decision_not_delivered') {
    console.error(
      `Error: The approval could not be delivered to the agent (reason: ${reason}). ` +
        'The dialog is still open; answer it in the terminal.',
    );
    process.exit(ExitCode.UNEXPECTED_ERROR);
  }
  // Issue #3975: the answer waited for another input on the session and was
  // then not typed. Nothing reached the pane, so — unlike the "may not have
  // been applied" reasons below — trying again is safe.
  if (reason === ANSWER_NOT_DELIVERED) {
    console.error(
      `Error: Answer was not sent. Reason: ${reason}${result.message ? ` (${result.message})` : ''}. ` +
        'Nothing was typed, so it is safe to run respond again.',
    );
    process.exit(ExitCode.UNEXPECTED_ERROR);
    return;
  }
  if (refusedBeforeSending) {
    console.error(`Error: Answer was not sent. Reason: ${reason}${result.message ? ` (${result.message})` : ''}`);
    // Issue #2583: the operator who lands here typed WORDS at a dialog
    // that only takes a choice — a claude / agy Bash approval refused as
    // free text, or #2573's "No, tell … what to do differently" row. The
    // server's sentence ends with "answer with the option number", and
    // this is that command with the ids already filled in, so the next
    // step is a paste rather than a trip to the docs while a dialog sits
    // open. Printed only for the reason that means "this answer could not
    // be mapped onto a choice", and only when the answer was not already
    // a number (where the number itself is what was wrong).
    if (reason === 'unresolvable_answer' && answer !== undefined && !/^\d+$/.test(answer.trim())) {
      // Issue #3982: the resolved target, and the pane — where the numbers are.
      console.error(
        `Hint: answer with the option number — \`${followUpCommand('respond', worktreeId, target, '<number>')}\` ` +
          `(\`${dialogCaptureCommand(worktreeId, target)}\` prints the dialog and its numbers).`,
      );
    }
  } else {
    console.error(`Warning: Response may not have been applied. Reason: ${reason}`);
    // Issue #3093: the usual way here is the second half of a "No, tell
    // … what to do differently" answer — the row closed the dialog and
    // the agent is waiting for the reason in its input box, which
    // `respond` (dialogs only) cannot reach and `send` can.
    if (reason === PROMPT_NO_LONGER_ACTIVE && !useDefault && answer !== undefined && !/^\d+$/.test(answer.trim())) {
      console.error(
        'Hint: no dialog is open, so this text was not delivered. If you just chose an option that asks ' +
          'for text (e.g. "No, tell … what to do differently"), the agent is waiting for it in its input box — ' +
          `send it with \`${followUpCommand('send', worktreeId, target, '"<text>"')}\`.`,
      );
    }
  }
  // Issue #1726: an option number the agent's own payload does not offer
  // is a bad argument, so it exits with the input-error code the rest of
  // this command already uses for a malformed worktree id or agent.
  process.exit(
    reason === 'answer_out_of_range' ? ExitCode.CONFIG_ERROR : ExitCode.UNEXPECTED_ERROR
  );
}

/**
 * What was done on Command Code's plan review (Issue #3125), and the next step:
 * a pinned comment is not delivered to the agent until the review is submitted.
 */
function printPlanReviewOutcome(result: PromptResponseResult, worktreeId: string, target: CommandTarget): void {
  const planReview = result.planReview;
  if (!planReview) return;
  switch (planReview.action) {
    case 'comment':
      console.log(`Plan review: pinned comment "${planReview.comment ?? ''}".`);
      console.error(
        `Next: send the review with \`${followUpCommand('respond', worktreeId, target, '--plan-review submit')}\` ` +
          `(ctrl+r), or approve with \`--plan-review approve\` (comments go along as notes).`,
      );
      break;
    case 'submit':
      console.log(
        planReview.comment
          ? `Plan review: pinned comment "${planReview.comment}" and submitted the review (ctrl+r).`
          : 'Plan review: submitted the review (ctrl+r).',
      );
      break;
    case 'approve':
      if (planReview.phase === 'approve-choice') {
        console.log(
          `Plan review: confirmed the approval (${planReview.approveChoice === 'discard-comments' ? 'discarding' : 'with'} the pending comments).`,
        );
      } else {
        console.log('Plan review: approved the plan (ctrl+a).');
        if (planReview.pendingCommentsBefore > 0) {
          console.error(
            'Note: with pending comments Command Code may ask how to approve — confirm with ' +
              `\`${followUpCommand('respond', worktreeId, target, '--plan-review approve')}\` again, or go back with \`--plan-review cancel\`.`,
          );
        }
      }
      break;
    case 'cancel':
      console.log(
        planReview.phase === 'approve-choice'
          ? 'Plan review: went back from the approval choice (esc).'
          : 'Plan review: cancelled the plan (esc).',
      );
      if (planReview.phase !== 'approve-choice' && planReview.pendingCommentsBefore > 0) {
        console.error(`Note: ${planReview.pendingCommentsBefore} pending comment(s) were discarded with it.`);
      }
      break;
  }
}

/** Audit trail of which option was actually selected. */
function printResolvedAudit(result: PromptResponseResult | StructuredDecisionResult | null, answer: string | undefined): void {
  // Issue #1681: audit trail — print which option was actually selected.
  const resolved = result?.resolved;
  if (resolved) {
    if (resolved.via === 'structured-decision') {
      // Issue #1898: no key was sent. The verdict went to the agent's own
      // API by decision id, which is the only way an opencode approval can
      // be answered at all — worth saying, because "Response sent." on
      // this path would read as "a 1 was typed into the pane".
      console.log(
        `Answered approval ${resolved.decisionId ?? '(unknown id)'} with ` +
          `option ${resolved.optionNumber}: ${resolved.optionLabel}`,
      );
    } else if (resolved.via === 'structured-question') {
      // Issue #2040: a question, answered over `POST /question/:id/reply`.
      // What is printed is what reached the AGENT — the labels — rather
      // than the number that was typed: `respond <id> 2` at a question is
      // a position in the agent's own list, and an operator reconciling
      // what they meant against what was sent needs the other end of that
      // mapping. `freeText` prints the text for the same reason.
      const chosen = resolved.optionLabels ?? [];
      console.log(
        `Answered question ${resolved.decisionId ?? '(unknown id)'} with ` +
          (chosen.length > 0
            ? chosen.map((label, index) => `${resolved.optionNumbers?.[index] ?? '?'}: ${label}`).join(', ')
            : `free text: ${(resolved.answers?.[0] ?? []).join(', ')}`),
      );
    } else if (resolved.via === 'semantic') {
      console.log(`Resolved "${answer}" to option ${resolved.optionNumber}: ${resolved.optionLabel}`);
    } else if (resolved.optionNumber !== undefined) {
      console.log(`Selected default option ${resolved.optionNumber}: ${resolved.optionLabel}`);
    } else {
      console.log(`Selected default answer: ${resolved.optionLabel}`);
    }
  }
}

export function createRespondCommand(): Command {
  const cmd = new Command('respond');
  cmd
    .description("Respond to an agent's prompt (yes/no, number, or text)")
    .argument('<worktree-id>', 'Worktree ID')
    .argument('[answer]', 'Response answer (yes, no, number, or free text)')
    .option('--default', "Select the prompt's default option (mutually exclusive with <answer>)")
    .option(
      '--plan-review <action>',
      'Command Code plan review: comment | submit | approve | cancel ' +
        '(text alone is a comment; submit takes an optional comment; approve/cancel take no <answer>)',
    )
    .option('--instance <id>', `${INSTANCE_OPTION_DESCRIPTION} ${INSTANCE_ALIAS_HELP_SUFFIX}`)
    .option('--agent <agent>', AGENT_OPTION_DESCRIPTION)
    .option('--token <token>', TOKEN_WARNING)
    .option(
      '--expect-screen <kind>',
      `Strict respond (Issue #3756): answer only if the screen is still this kind (${STRICT_RESPOND_KINDS.join(', ')}). ` +
        'Needs --observation; never falls back to the unchecked route',
    )
    .option('--observation <token>', 'Strict respond: the observation token `commandmate prompt` printed for the screen (not the auth --token)')
    .option('--expect-target <folder>', 'Strict respond: the folder a trust screen must name (omit it to be shown the folder; nothing is sent)')
    .option('--operation-id <id>', 'Strict respond: reuse this id to retry without sending twice (default: a new random id)')
    .option('--json', 'Strict respond: print the result object as JSON on stdout')
    .addHelpText(
      'after',
      `
Strict respond (--expect-screen <kind> --observation <token> <label>):
  Run \`commandmate prompt <worktree-id> --instance <id>\` first, then answer with its
  token. The server takes a fresh capture and sends nothing unless the kind, the
  token (same pane, generation, appearance, options and highlight) and, on a
  trust screen, --expect-target all match. Unnumbered screens (antigravity-trust)
  are answered by label only — sent as Up/Down and Enter; a number and --default
  are refused, and so are labels that match two options or no visible one.
  Residual race: a key typed at the pane between the last check and a key is not
  seen. While the instance's Auto-Yes is on, antigravity-permission is refused
  (run auto-yes <worktree-id> --disable first). This is not a way to get auto
  mode's permission for an approval.

  Exit codes: 0 answered / 40 nothing sent (re-observe first) /
  41 keys sent, result not confirmed (do NOT send again) / 2 bad arguments /
  33 refused by the tool policy (below), checked before 40 and 41

${ANTIGRAVITY_GUARD_HELP}
Exit 33 applies to every form of respond (nothing was typed). With the strict
respond's --json, stdout is {worktreeId, instanceId, cliToolId, "sent": false,
"refusal": {code, reason, operation, origin, message, links, unlock}}.`,
    )
    .action(async (worktreeId: string, answer: string | undefined, options: RespondOptions) => {
      // Issue #4437: the target a refusal names, once it is resolved (the strict
      // respond resolves its own; the refused request names it then).
      let refusedTarget: { instanceId?: string; cliToolId?: string } = {};
      try {
        // Issue #4437: this command's requests say who is sending (`send-origin.ts`), and
        // the client's warnings wait until a tool-policy refusal could have been said (I7d).
        installSendOrigin();
        holdClientWarnings();
        // Issue #3756: its own endpoint, and never the unchecked one below.
        if (isStrictRespond(options)) {
          if (!isValidWorktreeId(worktreeId)) {
            console.error('Error: Invalid worktree ID format.');
            process.exit(ExitCode.CONFIG_ERROR);
            return;
          }
          await runStrictRespond(worktreeId, answer, options);
          flushClientWarnings();
          return;
        }
        if (options.json) {
          console.error('Error: --json applies to the strict respond (--expect-screen) only.');
          process.exit(ExitCode.CONFIG_ERROR);
          return;
        }
        const useDefault = validateRespondArgs(worktreeId, answer, options);

        const client = new ApiClient({ token: options.token });

        // Issue #1629: /prompt-response derives the session name from cliTool
        // and falls back to the worktree default, so `--instance codex` alone
        // answered into a session that was never started. Resolve the tool the
        // instance is registered under first.
        const commandTarget = await resolveCommandTarget(client, worktreeId, options.instance, options.agent);
        const { agent, instanceId } = commandTarget;
        refusedTarget = { instanceId, cliToolId: agent };
        // Issue #4438: the usage notice, once per CLI environment, on stderr (after a refusal's lines).
        noteAntigravityNotice(agent);
        // Issue #2376: the resolved id. /prompt-response reads instance ids.
        // Issue #3982: every hint below names `commandTarget`, never `options.instance`.

        const body = buildPromptResponseBody(useDefault, answer, agent, instanceId, options.planReview);

        // Issue #2040: for an agent that publishes per-decision ids (opencode
        // today, and only opencode), a bare `respond <worktree> 3` names the ONE
        // decision that agent is holding, and the number is resolved against
        // THAT decision's own options — the three verdicts for an approval, the
        // published choices for a question. Nothing is typed at the pane, and
        // nothing is sent at all unless the count is exactly one.
        //
        // `--default` deliberately stays on the keystroke route. There is a
        // highlighted option in the TUI and nothing on the wire says which, so
        // the structured path refuses it (`answerStructuredDecision` says so in
        // as many words) — while Enter at a `keys` dialog is a real answer that
        // this command has always been able to give.
        //
        // Issue #3125: a plan review action names no decision, so it skips this.
        const structured =
          !useDefault &&
          options.planReview === undefined &&
          (await addressesDecisionsById(client, worktreeId, agent, instanceId));

        let result: PromptResponseResult | StructuredDecisionResult | null = null;
        if (structured) {
          const outcome = await answerSolePendingDecision(client, worktreeId, body);
          // Null means the refusal has already been reported and the exit code
          // set; a mocked `process.exit` returns, so this is the line that keeps
          // the reporting below from running on nothing.
          if (outcome === null) return;
          if (outcome !== 'fallback') result = outcome;
        }
        if (result === null) {
          try {
            result = await client.post<PromptResponseResult>(
              `/api/worktrees/${worktreeId}/prompt-response`,
              body
            );
          } catch (error) {
            // Issue #3975: stopped part-way is not "the server failed" — some
            // keys may be on the pane, and the operator has to look first.
            if (!(await isAnswerInputLost(error, client))) throw error;
            reportAnswerInputLost(worktreeId, commandTarget);
            return;
          }
        }

        // I7d: past the last request a tool-policy refusal can answer.
        flushClientWarnings();
        if (result && !result.success) {
          reportFailedResponse(result, worktreeId, answer, useDefault, commandTarget);
        }

        printResolvedAudit(result, answer);
        if (result && 'planReview' in result) printPlanReviewOutcome(result, worktreeId, commandTarget);

        console.error('Response sent.');

        // Issue #3093: the option just chosen continues as typed text, which the
        // dialog no longer takes — name the command that does deliver it.
        const followUp = readTextFollowUp(result);
        if (followUp) {
          console.error(
            `Next: option ${followUp.optionNumber} ("${followUp.optionLabel}") asks for your text, and the dialog ` +
              'is closed now, so `respond` cannot deliver it — send it with ' +
              `\`${followUpCommand('send', worktreeId, commandTarget, '"<text>"')}\`.`,
          );
        }
      } catch (error) {
        // Issue #4437: refused by the tool policy, in any form of respond — before the
        // strict respond's 40 / 41, which never see it (it is not an ApiError).
        if (isToolPolicyDenied(error)) {
          reportToolPolicyDenial(error, {
            worktreeId,
            json: options.json === true && isStrictRespond(options),
            target: refusedTarget,
          });
          return;
        }
        flushClientWarnings();
        handleCommandError(error);
      }
    });
  return cmd;
}
