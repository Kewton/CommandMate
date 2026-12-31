/**
 * wait Command - what pollWorktree records off each frame before its stages judge it
 * Issue #3966: split out of pollWorktree to bring its complexity under 25.
 */

import type { CurrentOutputResponse } from '../types/api-responses';
import type { PollState, PollWorktreeOptions } from './wait-poll-state';
import {
  adoptTurnStart,
  SELF_RESUME_HOLD_MS,
  standingSelfResumePromise,
  type SelfResumePromise,
} from './wait-turn-boundary';

/** Stall detection and `everRunning` off one frame. */
export function trackPollActivity(state: PollState, data: CurrentOutputResponse): void {
  // Track content changes for stall detection
  if (data.content !== state.lastContent) {
    state.lastContent = data.content;
    state.lastActivityTime = Date.now();
  }

  if (data.isRunning) {
    state.everRunning = true;
  }
}

/** Adopt the turn this frame names and tell the caller's turn callbacks. */
export function adoptAndPublishTurn(
  state: PollState,
  data: CurrentOutputResponse,
  startTime: number,
  options: PollWorktreeOptions,
): void {
  // Issue #1839: done before any exit path so the turn is adopted even on a
  // poll that ends in a prompt — the same turn is still open when the human
  // answers and `--on-prompt human` resumes polling.
  state.turnStartedAt = adoptTurnStart(data, startTime, state.turnStartedAt);
  if (options.onTurnStart) {
    const published = data.structuredEvents;
    const closedAt = published?.openedAt != null && published.openedAt === state.turnStartedAt
      ? published.closedAt ?? null
      : null;
    options.onTurnStart(state.turnStartedAt, closedAt);
  }
  if (options.onTurnRecord) {
    options.onTurnRecord(data.structuredEvents?.openedAt ?? null, data.structuredEvents?.closedAt ?? null);
  }
}

/**
 * Remember the self-resume promise that stands on this frame, and drop a hold
 * that is about another one (Issue #4879). Answers the promise.
 */
export function trackSelfResumePromise(
  worktreeId: string,
  state: PollState,
  data: CurrentOutputResponse,
): SelfResumePromise | null {
  state.selfResumePromise = standingSelfResumePromise(data, state.selfResumePromise);
  releaseMovedSelfResumeHold(worktreeId, state, state.selfResumePromise?.stopAt ?? null);
  return state.selfResumePromise;
}

/** Drop a self-resume hold whose `stop` no longer stands: the agent woke, stopped again or is gone. */
export function releaseMovedSelfResumeHold(
  worktreeId: string,
  state: PollState,
  selfResumeStopAt: number | null,
): void {
  if (state.selfResumeHold !== null && state.selfResumeHold.stopAt !== selfResumeStopAt) {
    const heldMs = Date.now() - state.selfResumeHold.since;
    state.selfResumeHeldMs += heldMs;
    state.selfResumeHold = null;
    console.error(
      `Note: ${worktreeId} has moved past the stop it said it would resume from ` +
        `(held ${Math.round(heldMs / 1000)}s); judging its current state.`,
    );
  }
}

/**
 * Say, beside an exit 10 or 124, that background work was still running
 * (Issue #4879). Only when a `wait` started again cannot find that out: while
 * the payload still shows the promise it would read it there, and past the bound
 * of the hold it would not wait for it anyway.
 */
export function noteUnseenBackgroundWork(
  worktreeId: string,
  promise: SelfResumePromise | null,
  exit: 'prompt' | 'deadline',
): void {
  if (promise === null || promise.published) return;
  if (Date.now() - promise.stopAt >= SELF_RESUME_HOLD_MS) return;
  const startedAgain = exit === 'prompt' ? 'started again after this prompt is answered' : 'started again';
  console.error(
    `Note: ${worktreeId} said at its stop (stoppedAt=${new Date(promise.stopAt).toISOString()}) ` +
      `that background work was still running. A wait ${startedAgain} does not know that, ` +
      'and can report completion before that work is done.',
  );
}

/** Say that the prompt an Auto-Yes hold was waiting on has cleared, and end the hold. */
export function noteAutoYesPromptCleared(worktreeId: string, state: PollState): void {
  if (state.autoYesAnsweringSince !== null) {
    console.error(
      `Prompt on ${worktreeId} cleared after ` +
        `${Math.round((Date.now() - state.autoYesAnsweringSince) / 1000)}s; judging completion as usual.`,
    );
    state.autoYesAnsweringSince = null;
  }
}
