/**
 * Auto Yes Resolver - Determines automatic answer for prompt data
 *
 * Base rules (unchanged since Issue #479):
 * - Issue #3823: a tool Auto-Yes does not support -> null, before the prompt is
 *   looked at; withheld as `tool-not-supported`. A tool the operator stopped
 *   (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`) likewise, as `stopped-by-operator`
 * - yes/no prompt -> 'y'
 * - multiple_choice with `multiSelect: true`, or option labels that wear a
 *   checkbox (Issue #3397) -> null (Issue #2755: the number ticks a box, the
 *   confirm is a separate row, so a default is half an answer)
 * - multiple_choice with default option -> default option number
 * - multiple_choice without default -> first option number
 * - Issue #3822: a permission dialog (a row reads as one of the effects in
 *   `auto-yes-option-effect`) -> the number of its one "allow this call once"
 *   row, wherever the default is; withheld as `allow-once-unidentified` when
 *   there is no such row or more than one
 * - Issue #3863: a question under the `recommended` answer mode (the caller
 *   passes `question`) -> its recommended option, else its default; withheld
 *   as `recommended-option-unidentified` when that cannot be told
 *   (`auto-yes-question-choice`). A question that reads as a permission
 *   dialog keeps the allow-once rule above.
 * - option requiring text input -> null (skip)
 * - unknown type -> null (skip)
 *
 * Issue #1547: an optional {@link AutoYesPolicy} — the `autoYes` block of an
 * execution contract — can withhold an answer the base rules would have sent.
 * The policy can only ever suppress: it never turns a null into an answer, and
 * omitting it (or passing one that states nothing) reproduces the pre-#1547
 * behaviour exactly, which is what keeps contract-less operation untouched.
 *
 * Server-only since Issue #3823: the operator's setting is read through
 * `auto-yes-dialog-gate`, which reaches the logger. A 'use client' hook
 * (`hooks/useAutoYes.ts`) imported this module until Issue #3821 retired the
 * browser's answers; no client file reaches it now, and the guard
 * `use-auto-yes-client-imports-3748` holds every one of them to it.
 */

import { executeRegexWithTimeout, validateStopPattern } from '@/config/auto-yes-config';
import { isAutoYesUnsupported } from '@/config/auto-yes-support';
import type { PromptData, PromptType } from '@/types/models';
import {
  ALLOW_ONCE_UNIDENTIFIED_SUPPRESSION_REASON,
  POLICY_LOOKUP_FAILED_SUPPRESSION_REASON,
  RECOMMENDED_OPTION_UNIDENTIFIED_SUPPRESSION_REASON,
  STOPPED_BY_OPERATOR_SUPPRESSION_REASON,
  TOOL_NOT_SUPPORTED_SUPPRESSION_REASON,
  type AutoYesSuppressionReason,
} from './auto-yes-suppression-reason';
import { isMultiSelectPrompt } from '@/lib/prompt-answer-semantic';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { isAutoYesStoppedByOperator } from './auto-yes-dialog-gate';
import { selectAllowOnceOption } from './auto-yes-option-effect';
import { chooseRecommendedOption } from './auto-yes-question-choice';
import type { OptionRecommendation } from '@/lib/detection/option-recommendation';

/** Auto-answer policy modes; mirrors AUTO_YES_MODES in lib/tasks/contract-parser. */
export type AutoYesMode = 'off' | 'safe' | 'allow-listed';

/**
 * The `autoYes` block of an execution contract, as the resolver sees it.
 *
 * Declared structurally rather than imported from `lib/tasks/contract-parser`:
 * that module reads from disk, and this one is bundled into the client. The
 * wiring site assigns a `TaskContractAutoYes` to this type, so a drift between
 * the two fails the build.
 */
export interface AutoYesPolicy {
  /** null when the contract states no mode — keep the existing behaviour, unlike 'off'. */
  mode: AutoYesMode | null;
  /** Only consulted under `mode: 'allow-listed'`. */
  allowPromptTypes: PromptType[];
  /** Regex sources that must escalate to a human instead of being auto-answered. */
  denyPatterns: string[];
}

export type { AutoYesSuppressionReason };

/**
 * Issue #3822: the contract governing the instance could not be read (the
 * database lookup failed). Not "no contract": a contract that says `off` or
 * lists deny patterns may be there, so the answering paths treat it as
 * withholding, unlike `null`.
 *
 * A frozen marker rather than a third state on {@link AutoYesPolicy}, so the
 * answering paths keep passing what the lookup returned straight to the
 * resolver. It has no `mode`, so a caller that reads `policy?.mode ?? null`
 * for a record still gets null; {@link policyLookupMode} says so explicitly.
 */
export interface AutoYesPolicyUnknown {
  readonly lookupFailed: true;
  readonly mode?: undefined;
}

/** The one {@link AutoYesPolicyUnknown} value. */
export const AUTO_YES_POLICY_UNKNOWN: AutoYesPolicyUnknown = Object.freeze({ lookupFailed: true as const });

/** What a policy lookup on an answering path yields: a policy, no contract (null), or unknown. */
export type AutoYesPolicyLookup = AutoYesPolicy | AutoYesPolicyUnknown | null;

/** Whether the lookup failed, i.e. the contract is not known (Issue #3822). */
export function isAutoYesPolicyUnknown(
  policy: AutoYesPolicyLookup | undefined
): policy is AutoYesPolicyUnknown {
  return policy !== null && policy !== undefined && 'lookupFailed' in policy && policy.lookupFailed === true;
}

/** The mode a lookup states, for records and log lines; null for no contract or unknown. */
export function policyLookupMode(policy: AutoYesPolicyLookup | undefined): AutoYesMode | null {
  return policy && !isAutoYesPolicyUnknown(policy) ? policy.mode : null;
}

export interface AutoYesResolution {
  /** The answer to send, or null when nothing should be sent. */
  answer: string | null;
  /**
   * Non-null only when an answer was withheld: by the policy, over an answer the
   * base rules produced, or (Issue #3822) by the base rules themselves over a
   * permission dialog with no single "allow this call once" row.
   */
  suppressedBy: AutoYesSuppressionReason | null;
  /** The deny pattern responsible, for the escalation log. */
  pattern?: string;
}

/**
 * Upper bound on a deny pattern, mirroring MAX_PATTERN_LENGTH in
 * lib/tasks/contract-parser (asserted equal by the unit tests). Contracts are
 * validated on load, so this is defence in depth for a contract snapshot that
 * reached the database some other way.
 */
export const MAX_DENY_PATTERN_LENGTH = 200;

/**
 * Upper bound on the text a deny pattern is matched against, per field.
 *
 * A prompt question or option label is a few hundred characters; the bound only
 * exists so a pathological pane cannot make every poll scan megabytes with 32
 * patterns. Matching is over the head of the field, deterministically.
 *
 * Issue #3881: a field cut here was not shown to the patterns whole, exactly
 * like an approval target cut at its 12-row cap, so a miss over its head is
 * not a pass: it withholds as `deny-pattern-unusable` (no pattern named). A
 * match inside the head is still `deny-pattern`.
 */
export const MAX_DENY_MATCH_TEXT_LENGTH = 20_000;

/**
 * Issue #3863: the prompt is a question Auto-Yes answers under the
 * `recommended` answer mode, and what its reader said about each option's
 * title (`PromptDetectionResult.optionRecommendations`; absent reads as
 * unknown).
 */
export interface AutoYesQuestionAnswering {
  optionRecommendations: readonly OptionRecommendation[] | undefined;
}

/** The base rules' verdict: an answer, or null with the reason when one was withheld. */
interface BaseAnswer {
  answer: string | null;
  /** Issue #3822: set only when a permission dialog had no single allow-once row. */
  withheldBy?: AutoYesSuppressionReason;
}

/**
 * The pre-policy resolution: the rules as they were before Issue #1547, with
 * the permission rows read by effect (Issue #3822).
 */
function resolveBaseAnswer(
  promptData: PromptData,
  cliToolId: CLIToolType | undefined,
  question: AutoYesQuestionAnswering | undefined,
): BaseAnswer {
  // Issue #3823: before the prompt's type is looked at, so a prompt the rules
  // below answer with nothing (a checkbox list) is withheld for this reason too.
  if (isAutoYesUnsupported(cliToolId)) {
    return { answer: null, withheldBy: TOOL_NOT_SUPPORTED_SUPPRESSION_REASON };
  }
  // Likewise a tool the operator stopped. With no tool named, `*=stop` still stops it.
  if (isAutoYesStoppedByOperator(cliToolId)) {
    return { answer: null, withheldBy: STOPPED_BY_OPERATOR_SUPPRESSION_REASON };
  }

  if (promptData.type === 'yes_no') {
    return { answer: 'y' };
  }

  if (promptData.type === 'multiple_choice') {
    // Issue #3863: a question answered with its recommended option. Not for a
    // question whose rows read as a permission dialog — a recommendation never
    // picks which permission to grant (#3822's rule below decides that).
    if (question !== undefined && selectAllowOnceOption(promptData.options, cliToolId).kind === 'not-a-permission-dialog') {
      const choice = chooseRecommendedOption(
        promptData.options,
        question.optionRecommendations,
        isMultiSelectPrompt(promptData),
      );
      return choice.kind === 'chosen'
        ? { answer: choice.option.number.toString() }
        : { answer: null, withheldBy: RECOMMENDED_OPTION_UNIDENTIFIED_SUPPRESSION_REASON };
    }


    // Issue #2755: a checkbox question. A number ticks a box and the confirm is
    // a separate row, so "the default option" is not an answer — it is half of
    // one. Auto-Yes refuses the prompt instead of ticking something and stopping.
    // Issue #3397: through the one checkbox reading (`isMultiSelectPrompt`), so
    // a list the parser did not flag but whose labels wear boxes (`[ ]` / `[x]`
    // / `[X]` / `[✔]`) is refused too — the sender answers such a list with
    // Space→Next→Enter, which would tick the default and submit the list.
    if (isMultiSelectPrompt(promptData)) {
      return { answer: null };
    }

    // Issue #3822: on a permission dialog the default row may save a rule,
    // change the mode or deny (agy keeps the cursor where it was left), so the
    // answer is the one row that allows this call once, by its number — never
    // whatever the cursor or row 1 happens to be.
    const selection = selectAllowOnceOption(promptData.options, cliToolId);
    if (selection.kind === 'unidentified') {
      return { answer: null, withheldBy: ALLOW_ONCE_UNIDENTIFIED_SUPPRESSION_REASON };
    }

    const target =
      selection.kind === 'allow-once'
        ? selection.option
        : promptData.options.find(o => o.isDefault) ?? promptData.options[0];

    if (!target) {
      return { answer: null };
    }

    if (target.requiresTextInput) {
      return { answer: null };
    }

    return { answer: target.number.toString() };
  }

  return { answer: null };
}

/**
 * Every piece of prompt text a deny pattern is matched against.
 *
 * `approvalTarget` is included because that is where the dangerous part usually
 * is — Claude's permission prompts put the command being approved in the lines
 * above the question, not in the question itself.
 *
 * Issue #1699: it used to be `instructionText` that was included here, and that
 * was the bug. `instructionText` is a scrollback window sized for a human to
 * read, so a `rm -rf` approved several turns earlier stayed inside it and went
 * on matching — suppressing every later prompt, including edits that had
 * nothing to do with it, until the line scrolled off the pane. `approvalTarget`
 * is the same block bounded at the previous turn, so what is judged here is
 * what *this* prompt is asking for. Prompts detected before the field existed
 * (an old row replayed from the database) simply match on question and options.
 */
function collectDenyMatchTexts(promptData: PromptData): string[] {
  const texts: string[] = [promptData.question];
  if (promptData.approvalTarget) {
    texts.push(promptData.approvalTarget);
  }
  if (promptData.type === 'multiple_choice') {
    for (const option of promptData.options) {
      texts.push(option.label);
    }
  } else {
    texts.push(...promptData.options);
  }
  return texts;
}

interface DenyOutcome {
  outcome: 'no-match' | 'match' | 'unusable';
  pattern?: string;
}

/**
 * Test the prompt against every deny pattern.
 *
 * Patterns are screened by {@link validateStopPattern} (length, safe-regex2
 * catastrophic-backtracking detection, syntax) before execution, which is the
 * same ReDoS defence the stop-pattern path uses. A pattern that fails screening
 * — or whose execution throws — is reported as `unusable`, not skipped. So is
 * a miss when a text was cut at {@link MAX_DENY_MATCH_TEXT_LENGTH} (Issue #3881).
 */
function evaluateDenyPatterns(rawTexts: string[], patterns: string[]): DenyOutcome {
  if (patterns.length === 0) {
    return { outcome: 'no-match' };
  }

  const headCut = rawTexts.some(text => text.length > MAX_DENY_MATCH_TEXT_LENGTH);
  const texts = rawTexts.map(text =>
    text.length > MAX_DENY_MATCH_TEXT_LENGTH ? text.slice(0, MAX_DENY_MATCH_TEXT_LENGTH) : text
  );

  for (const pattern of patterns) {
    if (pattern.length > MAX_DENY_PATTERN_LENGTH || !validateStopPattern(pattern).valid) {
      return { outcome: 'unusable', pattern };
    }

    const regex = new RegExp(pattern);
    for (const text of texts) {
      const matched = executeRegexWithTimeout(regex, text);
      if (matched === null) {
        return { outcome: 'unusable', pattern };
      }
      if (matched) {
        return { outcome: 'match', pattern };
      }
    }
  }

  // Issue #3881: no pattern matched the heads, but a field's tail was never
  // shown to them — evaluated over part of the request, which is no pass.
  return headCut ? { outcome: 'unusable' } : { outcome: 'no-match' };
}

/** A policy denial, or null when the policy permits the answer. */
export interface AutoYesPolicyDenial {
  reason: AutoYesSuppressionReason;
  pattern?: string;
}

/**
 * Decide whether the policy forbids answering, given the prompt type and the
 * exact texts the deny patterns are to be judged against.
 *
 * Split out of {@link evaluatePolicy} for Issue #1724: the `PermissionRequest`
 * hook adjudicates a structured tool call rather than a screen-scraped prompt,
 * so it has no {@link PromptData} to pass — but it must reach *the same verdict*
 * the screen path would. Two implementations of this ordering would be two
 * chances for the hook to be quietly more permissive than the poller, and the
 * hook's verdict is executed without a dialog.
 *
 * Deny patterns are honoured even when `mode` is null: a contract that lists
 * them has stated a policy, and a listed pattern that quietly did nothing is the
 * worst failure a contract can have. `mode` null with no deny patterns — what
 * the parser produces for a contract with no `autoYes` block — reaches none of
 * these branches and leaves behaviour identical.
 *
 * @param promptType - How the prompt would be classified on screen
 * @param denyMatchTexts - The only strings deny patterns are matched against
 * Issue #3822: an unknown policy (the lookup failed) denies before anything
 * else — it is not "no contract", and answering would ignore an `off` or a deny
 * pattern the contract may state.
 *
 * @param policy - Contract policy; null/undefined permits everything
 * @param denySurfaceIncomplete - Issue #3881: the texts are known to be only
 *   part of what the prompt asks about (`approvalTargetCompleteness`), so a
 *   deny miss withholds as `deny-pattern-unusable`. The hook's structured call
 *   is whole and leaves it false.
 */
export function evaluatePolicyAgainstTexts(
  promptType: PromptType,
  denyMatchTexts: string[],
  policy: AutoYesPolicyLookup | undefined,
  denySurfaceIncomplete = false,
): AutoYesPolicyDenial | null {
  if (!policy) return null;
  if (isAutoYesPolicyUnknown(policy)) {
    return { reason: POLICY_LOOKUP_FAILED_SUPPRESSION_REASON };
  }

  if (policy.mode === 'off') {
    return { reason: 'mode-off' };
  }

  const deny = evaluateDenyPatterns(denyMatchTexts, policy.denyPatterns);
  if (deny.outcome === 'match') {
    return { reason: 'deny-pattern', pattern: deny.pattern };
  }
  if (deny.outcome === 'unusable') {
    return { reason: 'deny-pattern-unusable', pattern: deny.pattern };
  }
  // Issue #3881 (H-3): no pattern matched, but the texts are not the whole
  // request — the approval target's upward scan stopped at its line cap with
  // rows above it, or (review P2-1) at the top of a capture that filled its
  // window, and the command may start there. A miss on part of the
  // request is not a pass: the patterns could not be evaluated against what
  // the prompt asks, which is `deny-pattern-unusable`'s fail-closed case.
  // Only when the contract lists patterns; with none there is nothing to miss.
  // (A field cut at MAX_DENY_MATCH_TEXT_LENGTH is the same case, reported by
  // evaluateDenyPatterns as `unusable` above.)
  if (denySurfaceIncomplete && policy.denyPatterns.length > 0) {
    return { reason: 'deny-pattern-unusable' };
  }

  if (policy.mode === 'safe') {
    return promptType === 'yes_no' ? null : { reason: 'type-not-allowed' };
  }

  if (policy.mode === 'allow-listed') {
    return policy.allowPromptTypes.includes(promptType) ? null : { reason: 'type-not-allowed' };
  }

  return null;
}

/** {@link evaluatePolicyAgainstTexts} over a detected on-screen prompt. */
function evaluatePolicy(
  promptData: PromptData,
  policy: AutoYesPolicyLookup | undefined
): AutoYesPolicyDenial | null {
  return evaluatePolicyAgainstTexts(
    promptData.type,
    collectDenyMatchTexts(promptData),
    policy,
    // Issue #3881: cut at the line cap, or at the top of a clipped capture.
    promptData.approvalTargetCompleteness !== undefined,
  );
}

/**
 * Resolve the automatic answer, reporting whether a policy withheld it.
 *
 * `suppressedBy` is set only when an answer was actually withheld, so the
 * escalation log records real suppressions and not prompts the base rules were
 * never going to answer anyway (an empty option list, an option that needs
 * typing). Those still resolve to null, with `suppressedBy` null. Issue #3822:
 * a permission dialog with no single "allow this call once" row is a
 * withholding (`allow-once-unidentified`) — it is a dialog Auto-Yes would have
 * answered before, and the operator must be told why it stopped.
 *
 * @param promptData - Detected prompt
 * @param policy - Contract auto-answer policy; omit for the unconstrained behaviour
 * @param cliToolId - The tool that drew the prompt, whose permission rows are
 *   read (Issue #3822). Omitted, every measured tool's wording is read
 *   (`auto-yes-option-effect`), so a caller that does not know the tool still
 *   never picks a row that saves a rule or changes the mode.
 * @param question - Issue #3863: given when the prompt is a question the
 *   `recommended` answer mode answers; the answer is then its recommended
 *   option (else its default). The contract is evaluated afterwards exactly
 *   as for any answer — on the prompt as read, whichever option was chosen.
 */
export function resolveAutoAnswerWithPolicy(
  promptData: PromptData,
  policy?: AutoYesPolicyLookup,
  cliToolId?: CLIToolType,
  question?: AutoYesQuestionAnswering
): AutoYesResolution {
  const { answer, withheldBy } = resolveBaseAnswer(promptData, cliToolId, question);
  if (withheldBy) {
    return { answer: null, suppressedBy: withheldBy };
  }
  if (answer === null) {
    return { answer: null, suppressedBy: null };
  }

  const denial = evaluatePolicy(promptData, policy);
  if (denial) {
    return { answer: null, suppressedBy: denial.reason, pattern: denial.pattern };
  }

  return { answer, suppressedBy: null };
}

/**
 * Resolve the automatic answer for a given prompt.
 *
 * @param promptData - Detected prompt
 * @param policy - Contract auto-answer policy; omit for the unconstrained behaviour
 * @param cliToolId - The tool that drew the prompt; see {@link resolveAutoAnswerWithPolicy}
 * @returns The answer string to send, or null if auto-answer is not possible
 */
export function resolveAutoAnswer(
  promptData: PromptData,
  policy?: AutoYesPolicyLookup,
  cliToolId?: CLIToolType
): string | null {
  return resolveAutoAnswerWithPolicy(promptData, policy, cliToolId).answer;
}
