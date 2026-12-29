/**
 * POST /api/worktrees/:id/send — starting the session a send needs, and the
 * answers for a start that did not come up (split out of `handleSend` by
 * Issue #4055).
 */

import { NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import { saveInitialBranch, getInitialBranch } from '@/lib/db';
import type { CLIToolType, ICLITool } from '@/lib/cli-tools/types';
import type { SendAttemptReason, SendAttemptState } from '@/lib/session/send-attempt-types';
import {
  buildSessionExitedToShellMessage,
  isSessionStartTimeoutError,
  isSessionStartUnavailableError,
  SESSION_STARTING_CODE,
  SESSION_START_FAILED_CODE,
  SESSION_START_UNAVAILABLE_CODE,
} from '@/lib/session/session-start-error';
import {
  isSessionLaunchInFlight,
  isSessionLaunchModelMismatchError,
  isSessionLaunchRoleMismatchError,
} from '@/lib/session/session-launch-flight';
import { isSessionStateUnreadableError, sessionStateUnreadableBody } from '@/lib/session/session-state-unreadable';
import { readRoleLaunchRefusal, ROLE_LAUNCH_REFUSED_CODE } from '@/lib/agent-roles/launch-errors';
import { recordLaunchBoundaries, type LaunchBoundaryRecord } from '@/lib/session/session-boundary';
import { isPaneBackAtShell } from './pane-shell';
import { getGitStatus } from '@/lib/git/git-utils';
import { createLogger } from '@/lib/logger';
import { AntigravityTool } from '@/lib/cli-tools/antigravity';
import type { ClaudeTool } from '@/lib/cli-tools/claude';
import type { OpenCodeV2Tool } from '@/lib/cli-tools/opencode-v2';
import { OPENCODE_V2_CLI_TOOL_ID } from '@/lib/hooks/sources/opencode-v2/tool-id';
import { OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE } from '@/lib/session/send-attempt-types';
import { describeSendAttemptState } from '@/lib/session/send-attempt-state';
import { broadcastSessionStatus } from '@/lib/realtime/terminal-broadcast';
import {
  classifyOwnSendFenceOutcome,
  reportSendFenceOutcome,
  type SendFenceOutcome,
} from '@/lib/session/send-fence-outcome';
import { answerSendTargetChanged } from './send-target-changed-answer';
import { CLAUDE_MODEL_EXAMPLES, MODEL_REFUSED_CODE, type SendStep } from './send-request';

const logger = createLogger('api/send');

/**
 * Extract error message from unknown error type
 */
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

/**
 * The 400 for a `model` sent to a session that is already running (antigravity
 * and claude fix the model at launch); null when the send may go on.
 */
export function refuseModelOnRunningSession(
  model: string | undefined,
  cliToolId: CLIToolType,
  running: boolean,
): NextResponse | null {
  // Issue #989: Antigravity has no in-session model-switch command (unlike
  // Copilot's /model), so --model can only be honored when starting a new
  // session. Reject rather than silently ignoring the requested model.
  if (model && cliToolId === 'antigravity' && running) {
    return NextResponse.json(
      { error: 'Antigravity model can only be set when starting a new session. Stop the current Antigravity session and resend with --model to switch models.', code: MODEL_REFUSED_CODE },
      { status: 400 }
    );
  }

  // Issue #2771: the same rule for claude, for the same reason. The model is
  // fixed when the process starts; driving `/model` in a live session is not an
  // option, because Enter on that picker rewrites the operator's global default
  // (#1495 / #2297). A 400 here is what stops a caller believing the model
  // changed when nothing did.
  if (model && cliToolId === 'claude' && running) {
    return NextResponse.json(
      { error: `Claude model can only be set when starting a new session. Stop the current Claude session and resend with --model to switch models. ${CLAUDE_MODEL_EXAMPLES}`, code: MODEL_REFUSED_CODE },
      { status: 400 }
    );
  }

  // Issue #4775 (PR2): OpenCode V2's model is picked when a launch creates its
  // conversation; a running conversation's model can be neither set nor checked.
  if (model && cliToolId === OPENCODE_V2_CLI_TOOL_ID && running) {
    return NextResponse.json(
      { error: 'OpenCode V2 model can only be set when starting a new session. Stop the current OpenCode V2 session and resend with --model to start one on that model.', code: MODEL_REFUSED_CODE },
      { status: 400 }
    );
  }
  return null;
}

/** What {@link startSessionForSend} starts, and where it records a refusal (Issue #4055). */
export interface StartSessionForSendInput {
  db: Database.Database;
  cliTool: ICLITool;
  cliToolId: CLIToolType;
  worktreeId: string;
  worktreePath: string;
  instanceId: string | undefined;
  model: string | undefined;
  /** Records this request's attempt as not sent (Issue #3759 / #4011). */
  recordNotSent: (reason: SendAttemptReason) => void;
  /**
   * Issue #4534 (PR-B r2): records this request's attempt in the state the fence
   * gave (`indeterminate` when the body or a dispatch had started). Omitted, an
   * `indeterminate` refusal records nothing rather than a `not-sent` it cannot prove.
   */
  recordAttempt?: (state: SendAttemptState, reason: SendAttemptReason) => void;
}

/**
 * {@link startSessionForSend}'s step. `fence` (Issue #4534 PR-B, internal): the
 * classified refusal of the send's fence when the start threw one; the route
 * answers `response` only. Issue #4610: its value is the launch rows the start
 * opened for the instance (the send's brief reads it; nothing else does).
 */
export type StartSessionStep = SendStep<LaunchBoundaryRecord> & { fence?: SendFenceOutcome };

/**
 * Start the CLI tool session a send needs (it is not running). ok once it is
 * started and broadcast, with the launch rows the start opened (Issue #4610);
 * otherwise the handler's answer.
 */
export async function startSessionForSend(input: StartSessionForSendInput): Promise<StartSessionStep> {
  const { db, cliTool, cliToolId, worktreeId: id, worktreePath, instanceId, model } = input;
  let launched: LaunchBoundaryRecord;
  try {
    // Issue #4610: the rows this start opened for the instance, closed when it returns (a value).
    launched = await recordLaunchBoundaries({ worktreeId: id, instanceId: instanceId ?? cliToolId }, async () => {
      if (cliToolId === 'antigravity' && model) {
        const antigravityTool = cliTool as AntigravityTool;
        await antigravityTool.startSession(id, worktreePath, instanceId, model);
      } else if (cliToolId === 'claude' && model) {
        // Issue #2771: `ICLITool.startSession` has no model parameter; the
        // concrete class does (via `BaseCLITool`), exactly as antigravity's.
        const claudeTool = cliTool as ClaudeTool;
        await claudeTool.startSession(id, worktreePath, instanceId, model);
      } else if (cliToolId === OPENCODE_V2_CLI_TOOL_ID && model) {
        // Issue #4775 (PR2): the conversation is created with the model, or the launch refused.
        const opencodeV2Tool = cliTool as OpenCodeV2Tool;
        await opencodeV2Tool.startSession(id, worktreePath, instanceId, model);
      } else {
        await cliTool.startSession(id, worktreePath, instanceId);
      }
    });

    // Issue #111: Save initial branch at session start
    // Get current branch and save it if not already recorded
    const existingInitialBranch = getInitialBranch(db, id);
    if (existingInitialBranch === null) {
      try {
        const gitStatus = await getGitStatus(worktreePath, null);
        if (gitStatus.currentBranch !== '(unknown)' && gitStatus.currentBranch !== '(detached HEAD)') {
          saveInitialBranch(db, id, gitStatus.currentBranch);
          logger.info('saved-initial-branch-for:');
        }
      } catch (gitError) {
        // Log but don't fail - git status is non-critical
        logger.error('failed-to-getsave-initial-branch:', { error: gitError instanceof Error ? gitError.message : String(gitError) });
      }
    }
  } catch (error: unknown) {
    // Issue #4534 (PR-B): classified under the send's ticket, before it closes.
    const fence = classifyOwnSendFenceOutcome(error);
    const response = answerSessionStartFailure(error, input, fence);
    return fence !== null ? { ok: false, response, fence } : { ok: false, response };
  }

  // Issue #1120: push the running transition so sidebar status dots flip
  // immediately instead of waiting for the next /api/worktrees poll.
  broadcastSessionStatus(id, true, { cliTool: cliToolId, instance: instanceId ?? null });
  return { ok: true, value: launched };
}

/**
 * The answer for a session start that threw (Issue #4055: the start's `catch`).
 * A timeout's answer is returned unawaited, as the handler returned it.
 */
export function answerSessionStartFailure(
  error: unknown,
  input: Pick<StartSessionForSendInput, 'cliTool' | 'worktreeId' | 'instanceId' | 'recordNotSent'> &
    Partial<Pick<StartSessionForSendInput, 'db' | 'cliToolId' | 'recordAttempt'>>,
  fence: SendFenceOutcome | null = classifyOwnSendFenceOutcome(error),
): NextResponse | Promise<NextResponse> {
  const { cliTool, worktreeId: id, instanceId, recordNotSent } = input;
  // Issue #4534 (PR-B, design v2 §3.2): the fence's refusal is classified first
  // (orders 1–3), before the role's and the start's own answers. The target
  // changed: 409 SEND_TARGET_CHANGED (C1), recorded in the fence's state (r2: the
  // route opens the ticket right before the start, so it is `not-sent` today; an
  // `indeterminate` one is never recorded `not-sent`). A misuse: today's answer,
  // reason `fence-misuse` (C8).
  reportSendFenceOutcome('start', fence);
  if (fence?.kind === 'target-changed') {
    if (fence.state === 'not-sent') recordNotSent('target-changed');
    else input.recordAttempt?.(fence.state, 'target-changed');
    return answerSendTargetChanged(fence, { db: input.db, worktreeId: id, instanceId, cliToolId: input.cliToolId ?? cliTool.id });
  }
  // Review P3-2: this start asked for a model, and joined a launch of the
  // session that is starting with another. Nothing was typed; answered as
  // a `--model` to a running session is (#989 / #2771).
  if (isSessionLaunchModelMismatchError(error)) {
    return NextResponse.json({ error: error.message, code: MODEL_REFUSED_CODE }, { status: 400 });
  }
  // Issue #4775 (PR2): a `--model` launch of OpenCode V2 that could not open its
  // TUI on a conversation with that model. Nothing was typed and the TUI was not
  // opened on another model: not-sent, with a stable code.
  if ((error as { code?: unknown } | null)?.code === OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE) {
    const attempt = { state: 'not-sent', reason: 'opencode-v2-model-launch-refused' } as const;
    recordNotSent(attempt.reason);
    return NextResponse.json(
      { error: `${getErrorMessage(error)} ${describeSendAttemptState(attempt)}`, code: OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE },
      { status: 500 }
    );
  }
  // Issue #4115: the role could not be applied, or another start is running with
  // another role. Nothing was typed, and the reason is stable for the caller.
  const roleRefusal = readRoleLaunchRefusal(error);
  if (roleRefusal !== null || isSessionLaunchRoleMismatchError(error)) {
    recordNotSent('role-launch-refused');
    return NextResponse.json(
      {
        error: getErrorMessage(error),
        code: roleRefusal !== null ? ROLE_LAUNCH_REFUSED_CODE : (error as { code: string }).code,
        ...(roleRefusal !== null ? { roleRefusal } : {}),
      },
      { status: 409 }
    );
  }
  logger.error('failed-to-start-session:', { error: error instanceof Error ? error.message : String(error) });
  recordNotSent(
    fence?.kind === 'fence-misuse'
      ? 'fence-misuse'
      : isSessionStartTimeoutError(error) ? 'session-starting' : 'session-start-failed'
  );
  // Issue #1637: a session that is still initializing is not a server
  // fault. The tmux session and the CLI process exist and are coming up,
  // so the honest answer is "temporarily unavailable, retry" — 503 with a
  // stable code — and the message says exactly that. Returning 500 here
  // is what made four separate orchestration runs misdiagnose a slow cold
  // start as a session-creation race.
  if (isSessionStartTimeoutError(error)) {
    return answerSessionStartTimeout(error.message, cliTool, id, instanceId);
  }
  // Issue #2009: the CLI is not installed. Also a 503 — the request was
  // well formed and the server is healthy, the machine is simply missing
  // the binary — and the message is the tool's own, which is authored text
  // (a name plus, for copilot, a fixed install hint), never captured
  // output. `BaseCLITool.startSession` has already reported it.
  if (isSessionStartUnavailableError(error)) {
    return NextResponse.json(
      { error: error.message, code: SESSION_START_UNAVAILABLE_CODE },
      { status: 503 }
    );
  }
  // Issue #5027: the session is there and its screen could not be read, so the
  // start neither used nor replaced it. A 503 for the timeout's reason: nothing
  // is broken, and the same request may go through in a moment.
  if (isSessionStateUnreadableError(error)) {
    return NextResponse.json(sessionStateUnreadableBody(error.message), { status: 503 });
  }
  return NextResponse.json(
    { error: `Failed to start ${cliTool.name} session: ${getErrorMessage(error)}` },
    { status: 500 }
  );
}

/**
 * The 503 for a session that did not reach its input prompt (Issue #1637), with
 * the pane checked first (Issue #3093).
 *
 * The timeout's own message says the process is still running. When the pane's
 * bottom row is a shell prompt, the agent has already exited (a startup dialog
 * answered with exit, a crash) and that sentence sends the reader off to wait
 * for nothing — so the answer becomes SESSION_START_FAILED with a message that
 * says the agent exited. A pane that cannot be read keeps the original answer.
 */
export async function answerSessionStartTimeout(
  message: string,
  cliTool: ICLITool,
  worktreeId: string,
  instanceId: string | undefined
): Promise<NextResponse> {
  // Issue #3981: while another request's launch of this session is still in
  // progress (a send that held the input lock is refused rather than made to
  // wait for it), the pane sits at the shell because the launch line has not
  // gone in yet — that is a start in progress, not an agent that exited.
  const launching = isSessionLaunchInFlight(cliTool.getSessionName(worktreeId, instanceId));
  if (!launching && (await isPaneBackAtShell(cliTool, worktreeId, instanceId))) {
    return NextResponse.json(
      {
        error: buildSessionExitedToShellMessage(cliTool.name, cliTool.getSessionName(worktreeId, instanceId)),
        code: SESSION_START_FAILED_CODE,
      },
      { status: 503 }
    );
  }
  return NextResponse.json({ error: message, code: SESSION_STARTING_CODE }, { status: 503 });
}
