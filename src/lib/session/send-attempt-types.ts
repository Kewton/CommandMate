/**
 * What the last send to an instance did to its pane (Issue #3759): types only.
 *
 * Kept free of imports so the CLI can read the payload's shape through
 * `lib/prompt-observation/types` without pulling the server graph in (the same
 * rule `polling/auto-yes-suppression-reason` follows).
 *
 * @module lib/session/send-attempt-types
 */

/**
 * - `not-sent`: it failed before any key of the message body was typed (the
 *   input prompt never came back, a dialog was open, the session was another
 *   server's). The message is not on the pane.
 * - `sent`: the body was typed and its submit was confirmed.
 * - `indeterminate`: it failed after part of the body may have been typed, or
 *   its outcome could not be read back. The message may be in the composer, or
 *   may even have been submitted.
 *
 * Nothing is resent automatically in any state. A `not-sent` message is the
 * sender's to resend; an `indeterminate` one must not be resent before the pane
 * has been looked at (`capture --pane`), or it can arrive twice.
 */
export type SendAttemptState = 'not-sent' | 'sent' | 'indeterminate';

export type SendAttemptReason =
  /** `sent`: the submit was confirmed. */
  | 'submitted'
  /** `not-sent`: the input prompt did not appear within the wait (#3746). */
  | 'prompt-not-ready'
  /** `not-sent`: the session was launched and is still coming up. */
  | 'session-starting'
  /** `not-sent`: the session could not be started. */
  | 'session-start-failed'
  /** `not-sent`: a prompt dialog was open (#1708), or opened while the send waited for the composer (#3945). */
  | 'prompt-waiting'
  /** `not-sent`: the tmux session belongs to another server (#2865). */
  | 'foreign-session'
  /** `not-sent`: copilot's `/model` switch failed before the body. */
  | 'model-switch-failed'
  /** `not-sent`: the composer held text that could not be cleared (#1880). */
  | 'composer-not-empty'
  /** `not-sent`: a Command Code plan review overlay refused the send before the body (#3125/#3772). */
  | 'plan-review'
  /** `not-sent`: another send held the instance's composer past the input lock's wait (#3945). */
  | 'input-lock-timeout'
  /** `not-sent`: the session was killed or recreated while the send waited for its composer (#3945). */
  | 'session-replaced'
  /** `not-sent`: the composer was handed to another writer before the body was typed (#3945). */
  | 'input-lock-lost'
  /**
   * `not-sent`: the bound relay the send was going in under was no longer its
   * own right before the first key (cancelled, expired or taken), so the
   * input-boundary hook refused it and nothing was typed or dispatched (#3957/#3992).
   */
  | 'relay-reservation-lost'
  /** `not-sent`: the role this launch resolved cannot be applied, so nothing was started or typed (#4115). */
  | 'role-launch-refused'
  /** `not-sent`: the role this send was conditional on does not hold right before the body (#4115). */
  | 'role-condition-failed'
  /** `not-sent`: the pane could not be re-read under the input lock, so nothing was typed (#3945). */
  | 'recheck-failed'
  /**
   * `not-sent`: the agent is not in the pane's foreground — its shell is
   * (`pane_current_command` is a shell and `tpgid == pane_pid`), so nothing
   * was typed (#4300). The agent exited; the body would have run as a command.
   */
  | 'agent-not-in-foreground'
  /**
   * `not-sent`: the first send to an OpenCode V2 pane its own launch started
   * found the composer's model row still changing (or coming and going) until
   * the wait's limit, so nothing was typed (#4775). The TUI swaps its fallback
   * model for the user's default a moment after it draws the composer.
   */
  | 'opencode-v2-model-unconfirmed'
  /**
   * `not-sent`: an open contract task with an env-clean baseline owns this
   * worktree and the destination was a different, stopped session (#4863).
   */
  | 'extra-session-refused'
  /**
   * `not-sent`: a `--model` launch of OpenCode V2 could not open its TUI on a
   * conversation the server created with that model (the model was not listed
   * in time, the one `POST /api/session` failed or answered another model or an
   * unexpected shape, the launch had no server of its own, or the TUI was
   * already up), so nothing was typed (#4775). The TUI was not opened with the
   * default model instead.
   */
  | 'opencode-v2-model-launch-refused'
  /**
   * `not-sent`: right before the first key, the conversation a `--model` launch
   * created did not read the requested model (`GET /api/session/{id}`), or the
   * composer's model row was missing or read `(unavailable)`, so nothing was
   * typed (#4775).
   */
  | 'opencode-v2-session-model-unconfirmed'
  /**
   * `not-sent`: a body sent as one paste could not be loaded into the tmux
   * buffer (`load-buffer` failed), so `paste-buffer` never ran and nothing of
   * the body reached the pane (#4011/#4031).
   */
  | 'paste-not-started'
  /**
   * `not-sent`: the tool policy refused the send before anything was started or
   * typed — antigravity from an agent, a session, a Schedule run or an unknown
   * origin with no API-key / enterprise use declared (Google Antigravity terms §6, #4437).
   */
  | 'tool-policy-denied'
  /**
   * `not-sent` or `indeterminate`: the send's target (the worktree, the
   * instance's tool, OpenCode's dispatch target) changed — or could not be
   * confirmed — while it was being sent, so the fence stopped it before the
   * next change (#4534). `not-sent` only when neither the body nor a dispatch
   * had started; otherwise the message may be on the pane.
   */
  | 'target-changed'
  /** The send's fence was used wrongly (a bug of CommandMate, not of the target; #4534); the state as for `target-changed`. */
  | 'fence-misuse'
  /** `indeterminate`: the body was typed, did not land intact, and was taken back out best-effort (#2464/#3366). */
  | 'body-not-landed'
  /** `indeterminate`: an autocompletion replaced the body; the line was cleared best-effort (#1501). */
  | 'replaced-by-completion'
  /** `indeterminate`: the body was typed and Enter sent, but the submit was never confirmed (#1471). */
  | 'submit-unconfirmed'
  /** `indeterminate`: a read of the composer after the failure still shows the body. */
  | 'composer-residue'
  /**
   * `indeterminate`: the composer did not show the body after Enter, but the
   * agent did not report the session's first prompt either (#4035).
   */
  | 'prompt-unreported'
  /**
   * `indeterminate`: a send reported `sent`, and the next send found that body
   * still in the composer before typing its own (#4035).
   */
  | 'found-in-composer'
  /**
   * `indeterminate`: opencode's server dispatch of the send ended `unknown`
   * (no answer, a 5xx / 3xx / unexpected 2xx, a read-back that did not
   * settle), so the sender typed nothing and posted nothing again — the
   * message may be there (#4535).
   */
  | 'dispatch-unknown'
  /**
   * `indeterminate`: the body went into a `--model` launch's conversation, and
   * the conversation's model read after it was not the requested one (or could
   * not be read), so the send is not reported `sent` (#4775).
   */
  | 'opencode-v2-session-model-after-send'
  /**
   * Any other failure: one whose wording gives no reason, or gives one that
   * contradicts the state. `not-sent` when neither the body nor a dispatch that
   * may have arrived had started (#4950), else `indeterminate`.
   */
  | 'send-error';

/** The last send attempt as `prompt --json` publishes it (`lastSend`). */
export interface LastSendAttempt {
  /** Epoch ms the attempt ended. */
  at: number;
  state: SendAttemptState;
  /** As recorded. A server newer than the reader may name a reason the reader does not know. */
  reason: SendAttemptReason | string;
}

/**
 * `code` on the error a tool throws when a plan review overlay refuses the
 * send before any body is typed (Issue #3772). Matched by code, never by wording.
 */
export const PLAN_REVIEW_SEND_REFUSED_CODE = 'PLAN_REVIEW_SEND_REFUSED';

/**
 * `code` on the error a long body's paste throws when `load-buffer` failed
 * (Issue #4031): `paste-buffer` never ran, so none of the body reached the
 * pane. The tools wrap the error (`Failed to send message to <tool>: …`) with
 * it as `cause`, and the send's outcome is read off that chain by code — the
 * wording is shared with nothing, but a `paste-buffer` failure's is
 * (`Failed to paste message into tmux session`) and that one is not known safe.
 */
export const PASTE_NOT_STARTED_CODE = 'PASTE_NOT_STARTED';

/**
 * `code` on the errors the input re-check throws before any key
 * (`recheckComposerBeforeInput`, Issue #3952): a dialog was open, or the pane
 * could not be read. Carried by copilot's `/model` switch, whose caller records
 * the reason by code rather than by the wording around it.
 */
export const INPUT_RECHECK_PROMPT_WAITING_CODE = 'INPUT_RECHECK_PROMPT_WAITING';
export const INPUT_RECHECK_FAILED_CODE = 'INPUT_RECHECK_FAILED';

/**
 * `code` on the error the input re-check throws when the pane's foreground is
 * its own shell, not the agent (`recheckComposerBeforeInput`, Issue #4300).
 * Read by `classifySendFailure` by code, never by wording.
 */
export const AGENT_NOT_IN_FOREGROUND_CODE = 'AGENT_NOT_IN_FOREGROUND';

/**
 * `code` on the error OpenCode V2's driver throws when the model row of a pane
 * its own launch started did not read the same for long enough before the
 * wait's limit (Issue #4775): nothing was typed. Read by `classifySendFailure`
 * by code, never by wording.
 */
export const OPENCODE_V2_MODEL_UNCONFIRMED_CODE = 'OPENCODE_V2_MODEL_UNCONFIRMED';

/**
 * `code` on the error OpenCode V2's driver throws when a `--model` launch is
 * refused before its TUI opened on the requested model (Issue #4775 PR2):
 * nothing was typed. Also the route's answer `code` (500). Read by code.
 */
export const OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE = 'OPENCODE_V2_MODEL_LAUNCH_REFUSED';

/**
 * `code` on the error OpenCode V2's driver throws when, right before the first
 * key, a `--model` launch's conversation or model row does not confirm the
 * model (Issue #4775 PR2): nothing was typed. Read by code.
 */
export const OPENCODE_V2_SESSION_MODEL_UNCONFIRMED_CODE = 'OPENCODE_V2_SESSION_MODEL_UNCONFIRMED';

/**
 * `code` on the error OpenCode V2's driver throws when the body was typed but
 * the conversation's model read after it is not the requested one
 * (Issue #4775 PR2). Read by code; `indeterminate`.
 */
export const OPENCODE_V2_SESSION_MODEL_AFTER_SEND_CODE = 'OPENCODE_V2_SESSION_MODEL_AFTER_SEND';

/**
 * `code` on the error OpenCode's sender throws when it stops after a server
 * dispatch whose outcome is unknown (Issue #4535): nothing was typed and
 * nothing posted again, but the message may be there. `classifySendFailure`
 * reads the send as `indeterminate` (`dispatch-unknown`), never as safe to resend.
 */
export const OPENCODE_DISPATCH_UNKNOWN_CODE = 'OPENCODE_DISPATCH_UNKNOWN';
