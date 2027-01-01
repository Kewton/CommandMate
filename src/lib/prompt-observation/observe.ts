/**
 * One prompt observation, assembled (Issue #3755).
 *
 * Pure: the route gathers the inputs (the `current-output` payload of one
 * capture, the session generation, the contract policy) and this module turns
 * them into the {@link PromptObservation} payload. Kept pure so every rule
 * below is pinned by a unit test rather than by a live pane.
 *
 * ## The two Auto-Yes items, kept apart (#3746 Q7)
 *
 * `pollerRecord` is what the poller (or the permission hook) last recorded as
 * withheld, with its age — and with how it relates to THIS screen, which is
 * `unknown` unless it can be shown not to be about it. `contractEvaluation` is
 * the contract's policy evaluated now against the screen. `wait` reads a record
 * under a minute old as "the reason this prompt is unanswered" from its time
 * alone; neither item here says that, and a missing record is published as a
 * missing record — not as "Auto-Yes can answer".
 *
 * ## When a token is issued
 *
 * Only on a decision screen with a measured kind (not `unknown`, which no
 * sender may answer by token) of a session whose generation is known — every
 * field the token binds must be a fact. Otherwise `token` is null and
 * `tokenWithheld` says why.
 *
 * @module lib/prompt-observation/observe
 */

import { isAutoYesUnsupported } from '@/config/auto-yes-support';
import type { CurrentOutputPayload } from '@/lib/session/current-output-types';
import {
  resolveAutoAnswerWithPolicy,
  type AutoYesPolicy,
  type AutoYesQuestionAnswering,
} from '@/lib/polling/auto-yes-resolver';
import {
  isBaseRuleSuppressionReason,
  QUESTION_LEFT_TO_HUMAN_SUPPRESSION_REASON,
  STOPPED_BY_OPERATOR_SUPPRESSION_REASON,
  TOOL_NOT_SUPPORTED_SUPPRESSION_REASON,
} from '@/lib/polling/auto-yes-suppression-reason';
import {
  autoYesQuestionTreatment,
  classifyAutoYesQuestion,
  isAutoYesStoppedByOperator,
} from '@/lib/polling/auto-yes-dialog-gate';
import { detectPromptOnCleanFrame } from '@/lib/polling/response-checker';
import { stripAnsi, stripBoxDrawing } from '@/lib/detection/cli-patterns';
import { DEFAULT_AUTO_YES_ANSWER_MODE, type AutoYesAnswerMode } from '@/types/auto-yes-answer-mode';
import { isCliToolType, type CLIToolType } from '@/lib/cli-tools/types';
import { derivePromptView } from '@/lib/session/prompt-view';
import { isAnswerablePromptData } from '@/types/models';
import { classifyScreen, type ClassifiedScreen } from './classify';
import { isDecisionKind, PROMPT_OBSERVATION_SCHEMA_VERSION } from './kinds';
import { issueObservationToken, observationTokenExpiresAt, type ObservationTokenBinding } from './token';
import { approvalTargetWithoutHighlight, screenFingerprint } from './appearance';
import type { LastSendAttempt } from '@/lib/session/send-attempt-types';
import type {
  PollerRecordScreenCorrelation,
  PromptObservation,
  PromptObservationAnswerVia,
  PromptObservationContract,
  PromptObservationContractEvaluation,
  PromptObservationPollerRecord,
  PromptObservationScreen,
  PromptObservationTokenWithheld,
} from './types';

/** The `current-output` fields an observation reads. */
export type ObservationPayload = Pick<
  CurrentOutputPayload,
  | 'isRunning'
  | 'sessionName'
  | 'sessionStatus'
  | 'sessionStatusReason'
  | 'fullOutput'
  | 'isPromptWaiting'
  | 'promptData'
  | 'promptView'
  | 'isSelectionListActive'
  | 'isPagerActive'
  | 'isDismissablePanelActive'
  | 'isUnclassifiedActive'
  | 'startingSince'
  | 'autoYes'
  | 'serverPollerActive'
  | 'autoYesAnswerMode'
>;

/** Everything one observation is built from. */
export interface ObservationInput {
  worktreeId: string;
  cliToolId: string;
  /** The resolved instance; the primary's is its tool id. */
  instanceId: string;
  resolvedBy: string | null;
  payload: ObservationPayload;
  sessionGeneration: number | null;
  /** The contract governing the instance, as the poller's policy cache reads it. */
  contract: { policy: AutoYesPolicy | null; taskId: string | null };
  /**
   * The instance's screen appearances (`./appearance`), bound to this
   * instance. Exactly one of the two is called per observation: `note` with
   * the fingerprint of a screen a token is issued for (returns when that
   * appearance was first seen), `forget` for anything else.
   */
  appearance: { note: (fingerprint: string) => number; forget: () => void };
  /** The instance's last send attempt (Issue #3759); omitted or null when none is recorded. */
  lastSend?: LastSendAttempt | null;
  now: number;
}

/** The token binding of an observed screen — what #3756 rebuilds to verify a token. */
export function observationTokenBinding(
  input: Pick<ObservationInput, 'worktreeId' | 'cliToolId' | 'instanceId'> & {
    sessionName: string;
    sessionGeneration: number;
    screenAppearedAt: number;
  },
  screen: Pick<ClassifiedScreen, 'kind' | 'question' | 'options' | 'approvalTarget' | 'selectedIndex'>
): ObservationTokenBinding {
  return {
    worktreeId: input.worktreeId,
    cliToolId: input.cliToolId,
    instanceId: input.instanceId,
    sessionName: input.sessionName,
    sessionGeneration: input.sessionGeneration,
    screenAppearedAt: input.screenAppearedAt,
    kind: screen.kind,
    question: screen.question,
    options: screen.options,
    // Without the highlight's `>` (Issue #3812): the highlight is bound once,
    // as `selectedPosition`, so a ↑/↓ moves that field and nothing else.
    approvalTarget: approvalTargetWithoutHighlight(screen.kind, screen.approvalTarget, screen.options),
    selectedPosition: screen.selectedIndex >= 0 ? screen.selectedIndex + 1 : null,
  };
}

/** Why no token is issued for this screen, or null when one is. */
function tokenWithheldFor(
  classified: ClassifiedScreen,
  sessionGeneration: number | null
): PromptObservationTokenWithheld | null {
  if (!isDecisionKind(classified.kind)) return 'no-decision';
  if (classified.kind === 'unknown') return 'unknown-screen';
  if (sessionGeneration === null) return 'no-session-generation';
  return null;
}

/** The token for an observed screen, recording its appearance either way. */
function tokenFor(
  input: ObservationInput,
  classified: ClassifiedScreen | null
): {
  token: string | null;
  tokenWithheld: PromptObservationTokenWithheld | null;
  appearedAt: number | null;
} {
  const tokenWithheld = classified === null ? null : tokenWithheldFor(classified, input.sessionGeneration);
  const sessionGeneration = input.sessionGeneration;
  if (classified === null || tokenWithheld !== null || sessionGeneration === null) {
    // Anything but a tokened screen ends the appearance of the last one.
    input.appearance.forget();
    return { token: null, tokenWithheld, appearedAt: null };
  }
  const sessionName = input.payload.sessionName;
  const screenAppearedAt = input.appearance.note(
    screenFingerprint({ sessionName, sessionGeneration, ...classified })
  );
  const binding = observationTokenBinding(
    { ...input, sessionName, sessionGeneration, screenAppearedAt },
    classified
  );
  return { token: issueObservationToken(binding, input.now), tokenWithheld: null, appearedAt: screenAppearedAt };
}

/**
 * The token binding of a published observation, or null when it carries no
 * token. This is what #3756 rebuilds from a FRESH observation to verify (and
 * consume) the token a sender presents.
 */
export function observationBindingOf(observation: PromptObservation): ObservationTokenBinding | null {
  const { screen, target, session } = observation;
  if (screen === null || screen.token === null || screen.appearedAt === null || session.generation === null) {
    return null;
  }
  return observationTokenBinding(
    {
      worktreeId: target.worktreeId,
      cliToolId: target.cliToolId,
      instanceId: target.instanceId,
      sessionName: target.sessionName,
      sessionGeneration: session.generation,
      screenAppearedAt: screen.appearedAt,
    },
    {
      kind: screen.kind,
      question: screen.question,
      options: screen.options.map(option => option.label),
      approvalTarget: screen.approvalTarget,
      selectedIndex: screen.selectedPosition === null ? -1 : screen.selectedPosition - 1,
    }
  );
}

/** How the screen is answered today; `none` when nothing asks. */
function answerViaFor(classified: ClassifiedScreen, payload: ObservationPayload): PromptObservationAnswerVia {
  if (!isDecisionKind(classified.kind)) return 'none';
  // The trust screen is a selection list with no prompt, but the strict
  // `respond --expect-screen` (Issue #3756) answers it.
  if (classified.kind === 'antigravity-trust') return 'strict';
  // agy's arrow screens are published as selection lists: no prompt, so
  // `respond` has nothing to answer and a human drives them at the pane.
  const view = payload.promptView ?? derivePromptView(payload.promptData ?? null);
  if (view?.kind === 'screen-choices') return 'screen';
  if (view?.kind === 'api-choices') return 'api';
  return 'terminal';
}

function correlate(
  promptType: string,
  classified: ClassifiedScreen,
  payload: ObservationPayload
): PollerRecordScreenCorrelation {
  if (!isDecisionKind(classified.kind)) return 'no-prompt-on-screen';
  if (isAnswerablePromptData(payload.promptData) && payload.promptData.type !== promptType) {
    return 'type-mismatch';
  }
  // Same type, or a screen with no parsed prompt to compare with: the record
  // names no screen, so nothing ties it to this one.
  return 'unknown';
}

function pollerRecordOf(
  payload: ObservationPayload,
  classified: ClassifiedScreen,
  now: number
): PromptObservationPollerRecord | null {
  const record = payload.autoYes?.lastSuppression;
  if (!record) return null;
  return {
    reason: record.reason,
    mode: record.mode,
    promptType: record.promptType,
    ...(record.pattern !== undefined && { pattern: record.pattern }),
    at: record.at,
    // A negative age is clock skew, not a record from the future.
    ageSeconds: Math.max(0, Math.round((now - record.at) / 1000)),
    screenCorrelation: correlate(record.promptType, classified, payload),
  };
}

/**
 * Issue #3863: how the poller's base rules would treat the payload's prompt as
 * a question, under the answer mode in effect (`autoYesAnswerMode`; the
 * default, `recommended`, while Auto-Yes is off — what turning it on starts
 * at). Read with the poller's own classification (`classifyAutoYesQuestion`,
 * with the instance's tool) and its own table (`autoYesQuestionTreatment`),
 * so the two cannot disagree about one screen (Issue #3881, review N3):
 *
 * - `left-to-human` (`question-left-to-human`, the poller's step 3.7): a
 *   question reader's picker under `careful`, and — Issue #3881 — a copilot /
 *   codex list nothing marks as a question or a permission (`unidentified`)
 *   under `careful`;
 * - `answered`: a picker under `recommended`, with its recommended option, so
 *   the resolver is handed what the reader says about each option's title,
 *   read again off the same capture the payload was built from (`fullOutput`)
 *   on the poller's path (`detectPromptOnCleanFrame`) — and withholds
 *   `recommended-option-unidentified` where the poller does.
 *
 * Anything else (an unidentified list under `recommended` among them):
 * undefined — the prompt is read as it always was, its default row.
 */
function questionTreatmentOf(
  payload: ObservationPayload,
  promptData: NonNullable<ObservationPayload['promptData']>,
  cliToolId: CLIToolType | undefined,
): { kind: 'left-to-human' } | { kind: 'answered'; question: AutoYesQuestionAnswering } | undefined {
  if (!isAnswerablePromptData(promptData)) return undefined;
  const answerMode: AutoYesAnswerMode = payload.autoYesAnswerMode ?? DEFAULT_AUTO_YES_ANSWER_MODE;
  const treatment = autoYesQuestionTreatment(classifyAutoYesQuestion(promptData, undefined, cliToolId), answerMode);
  if (treatment === 'left-to-human') return { kind: 'left-to-human' };
  if (treatment === 'base-rules') return undefined;
  return { kind: 'answered', question: { optionRecommendations: recommendationsOn(payload.fullOutput, cliToolId) } };
}

/** What the poller's reading of `frame` says about each option's title (Issue #3863), or undefined. */
function recommendationsOn(
  frame: string | undefined,
  cliToolId: CLIToolType | undefined,
): AutoYesQuestionAnswering['optionRecommendations'] {
  if (!frame || cliToolId === undefined) return undefined;
  const clean = stripBoxDrawing(stripAnsi(frame));
  return detectPromptOnCleanFrame(clean, cliToolId, clean.split('\n'), frame).optionRecommendations;
}

function evaluateContract(
  input: ObservationInput,
  classified: ClassifiedScreen | null
): PromptObservationContractEvaluation {
  const { policy, taskId } = input.contract;
  const contract: PromptObservationContract | null = policy ? { taskId, mode: policy.mode } : null;
  if (classified === null) return { state: 'not-evaluated', because: 'session-not-running', contract };

  const promptData = input.payload.promptData;
  if (!isDecisionKind(classified.kind) || !isAnswerablePromptData(promptData)) {
    return { state: 'not-evaluated', because: 'no-parsed-prompt', contract };
  }
  // Issue #3822: read with the instance's tool, as the poller reads it.
  const cliToolId = isCliToolType(input.cliToolId) ? input.cliToolId : undefined;
  // Issue #3823: before the question below, as in the poller — under `careful` it
  // would answer `question-left-to-human`, which names a mode that changes nothing.
  if (isAutoYesUnsupported(cliToolId)) {
    return { state: 'base-withholds', reason: TOOL_NOT_SUPPORTED_SUPPRESSION_REASON, contract };
  }
  if (isAutoYesStoppedByOperator(cliToolId)) {
    return { state: 'base-withholds', reason: STOPPED_BY_OPERATOR_SUPPRESSION_REASON, contract };
  }
  // Issue #3863: a question, as the poller's base rules treat it under the answer mode.
  const question = questionTreatmentOf(input.payload, promptData, cliToolId);
  if (question?.kind === 'left-to-human') {
    return { state: 'base-withholds', reason: QUESTION_LEFT_TO_HUMAN_SUPPRESSION_REASON, contract };
  }
  const resolution = resolveAutoAnswerWithPolicy(
    promptData,
    policy,
    cliToolId,
    question?.kind === 'answered' ? question.question : undefined,
  );
  // Issue #3822: the base rules' withholding is not the contract's verdict.
  if (resolution.suppressedBy !== null && isBaseRuleSuppressionReason(resolution.suppressedBy)) {
    return { state: 'base-withholds', reason: resolution.suppressedBy, contract };
  }
  if (resolution.suppressedBy !== null) {
    return {
      state: 'policy-withholds',
      reason: resolution.suppressedBy,
      ...(resolution.pattern !== undefined && { pattern: resolution.pattern }),
      contract,
    };
  }
  if (resolution.answer === null) return { state: 'no-base-answer', contract };
  return { state: 'policy-permits', contract };
}

/** Build one observation. */
export function buildPromptObservation(input: ObservationInput): PromptObservation {
  const { payload, now } = input;
  const lastSend = input.lastSend ?? null;
  const target = {
    worktreeId: input.worktreeId,
    cliToolId: input.cliToolId,
    instanceId: input.instanceId,
    sessionName: payload.sessionName,
    resolvedBy: input.resolvedBy,
  };
  const session = {
    running: payload.isRunning,
    starting: typeof payload.startingSince === 'number',
    generation: input.sessionGeneration,
  };

  const classified = payload.isRunning
    ? classifyScreen({
        cliToolId: input.cliToolId,
        fullOutput: payload.fullOutput,
        sessionStatus: payload.sessionStatus,
        isPromptWaiting: payload.isPromptWaiting,
        promptData: payload.promptData,
        isSelectionListActive: payload.isSelectionListActive,
        isPagerActive: payload.isPagerActive,
        isDismissablePanelActive: payload.isDismissablePanelActive,
        isUnclassifiedActive: payload.isUnclassifiedActive,
      })
    : null;

  const { token, tokenWithheld, appearedAt } = tokenFor(input, classified);
  let screen: PromptObservationScreen | null = null;
  if (classified !== null) {
    screen = {
      kind: classified.kind,
      token,
      tokenExpiresAt: token === null ? null : observationTokenExpiresAt(now),
      tokenWithheld,
      appearedAt,
      question: classified.question,
      approvalTarget: classified.approvalTarget,
      options: classified.options.map((label, index) => ({ position: index + 1, label })),
      selectedPosition: classified.selectedIndex >= 0 ? classified.selectedIndex + 1 : null,
      answerVia: answerViaFor(classified, payload),
      sessionStatus: payload.sessionStatus,
      sessionStatusReason: payload.sessionStatusReason,
    };
  }

  const autoYes = payload.autoYes;
  return {
    schemaVersion: PROMPT_OBSERVATION_SCHEMA_VERSION,
    observedAt: now,
    target,
    session,
    status: classified === null ? 'unavailable' : 'observed',
    unavailableReason: classified === null ? 'session-not-running' : null,
    screen,
    autoYes: {
      enabled: autoYes ? autoYes.enabled : null,
      expiresAt: autoYes?.expiresAt ?? null,
      stopReason: autoYes?.stopReason ?? null,
      pollerActive: typeof payload.serverPollerActive === 'boolean' ? payload.serverPollerActive : null,
      pollerRecord: classified === null ? null : pollerRecordOf(payload, classified, now),
      contractEvaluation: evaluateContract(input, classified),
    },
    // Published as at / state / reason only: the record's digest stays on the server.
    lastSend: lastSend === null ? null : { at: lastSend.at, state: lastSend.state, reason: lastSend.reason },
  };
}
