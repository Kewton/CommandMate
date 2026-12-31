/**
 * The tmux round trip behind "did the tool exit?" (Issue #2070).
 *
 * Split from `lib/detection/tool-liveness`, which holds the rule and is pure,
 * for the boundary §4 D4 draws: the detection layer never talks to a transport,
 * and `src/lib/cli-tools/**` is one of the two places that may (`.eslintrc.json`
 * `no-restricted-imports`). Putting the probe here is also what lets
 * `BaseCLITool` use it without a cycle — the tool layer owns both the
 * declaration and the reading of its own pane.
 *
 * @module lib/cli-tools/session-liveness
 */

import { capturePane } from '../tmux/tmux';
import { classifyTmuxAnswer } from '../tmux/tmux-answer';
import { judgeToolLiveness } from '../detection/tool-liveness';
import { resolveLivenessSpec } from './liveness-spec';
import type { ToolLivenessSpec, ToolLivenessVerdict } from '../../types/cli-tool-contracts';
import type { CLIToolType } from './types';

/** What became of a capture: what it returned, or what it threw. */
export type LivenessCapture = { readonly output: unknown } | { readonly error: unknown };

/**
 * Decide from one capture whether the tool is still on the pane.
 *
 * Never throws. A capture that failed is handed to the spec as an unreadable
 * frame, which claude has always called unhealthy (`capture error`) and every
 * tool added by this Issue calls alive — see
 * {@link ToolLivenessSpec.unreadableIsExited} for why the two answers differ.
 *
 * Issue #5027: an "exited" that rests on no screen at all carries `unreadable`,
 * so that claude's start does not end a session it only failed to read. Two
 * frames are that: a capture that failed for any reason but the session being
 * gone, and `''`, which is what a timed-out capture leaves. A blank pane is not
 * one of them: tmux prints a newline for each of its rows.
 *
 * @param capture - The capture of the bottom of the pane
 * @param spec - The tool's liveness declaration
 * @returns Whether the tool is there, and — when it is not — why not
 */
export function judgeLivenessCapture(capture: LivenessCapture, spec: ToolLivenessSpec): ToolLivenessVerdict {
  const output = 'output' in capture ? capture.output : undefined;
  // `unknown` and re-checked rather than trusting the declared `Promise<string>`:
  // this function's contract is that it never throws, and a transport that hands
  // back a non-string (a stub, a JavaScript caller) must reach the spec's
  // unreadable branch rather than a TypeError inside `stripAnsi`.
  if (typeof output !== 'string') {
    if (!spec.unreadableIsExited) return { alive: true };
    const sessionIsGone =
      'error' in capture && classifyTmuxAnswer({ ok: false, error: capture.error }) === 'absent';
    return sessionIsGone
      ? { alive: false, reason: 'capture error' }
      : { alive: false, reason: 'capture error', unreadable: true };
  }
  const verdict = judgeToolLiveness(output, spec);
  return output === '' && !verdict.alive ? { ...verdict, unreadable: true } : verdict;
}

/**
 * Capture the bottom of a pane and decide whether the tool is still on it.
 *
 * Never throws ({@link judgeLivenessCapture}). Always a capture of its own: what
 * acts on a session goes by this, and may not go by a screen from the cache.
 *
 * @param sessionName - tmux session name
 * @param spec - The tool's liveness declaration
 * @returns Whether the tool is there, and — when it is not — why not
 */
export async function probeSessionLiveness(
  sessionName: string,
  spec: ToolLivenessSpec
): Promise<ToolLivenessVerdict> {
  let capture: LivenessCapture;
  try {
    capture = { output: await capturePane(sessionName, { startLine: -spec.probeCaptureLines }) };
  } catch (error: unknown) {
    capture = { error };
  }
  return judgeLivenessCapture(capture, spec);
}

/**
 * {@link probeSessionLiveness} for a tool named by id.
 *
 * The entry point for callers that hold a `CLIToolType` and must not
 * instantiate the tool graph to ask one question — `worktree-status-helper`'s
 * status poll is the reason it exists, exactly as `resolveCaptureSpec` is. Since
 * Issue #5027 the poll comes here only when it cannot share a screen.
 *
 * @param sessionName - tmux session name
 * @param cliToolId - CLI tool identifier
 * @returns Whether the tool is there, and — when it is not — why not
 */
export async function probeToolSessionLiveness(
  sessionName: string,
  cliToolId: CLIToolType
): Promise<ToolLivenessVerdict> {
  return probeSessionLiveness(sessionName, resolveLivenessSpec(cliToolId));
}
