/**
 * Claude CLI session management
 * Manages Claude CLI sessions within tmux for each worktree
 */

import {
  hasSession,
  createSession,
  sendKeys,
  sendSpecialKeys,
  capturePane,
  killSession,
  reconcileSessionGeometry,
  getPaneCurrentCommand,
} from '@/lib/tmux/tmux';
import {
  CLAUDE_PROMPT_PATTERN,
  CLAUDE_TRUST_DIALOG_PATTERN,
  isClaudeAutoDefaultNudgeOpen,
  isClaudeTrustDialogOpen,
  isShellPaneCommand,
  resolveClaudeTrustDialogKeys,
  stripAnsi,
} from '@/lib/detection/cli-patterns';
import { findFatalPattern } from '@/lib/detection/tool-liveness';
import { resolveLivenessSpec } from '@/lib/cli-tools/liveness-spec';
import { probeSessionLiveness } from '@/lib/cli-tools/session-liveness';
import {
  waitForPrompt as waitForPromptInternal,
  sendMessageToSession,
  stopSession,
} from '@/lib/session-key-sender';
import { exec } from 'child_process';
import { promisify } from 'util';
import { access, constants } from 'fs/promises';
import { createLogger } from '@/lib/logger';
import { answerClaudeAutoDefaultNudgeBeforeSend } from '@/lib/cli-tools/claude-auto-default-nudge';
import { assertSessionNotForeign } from '@/lib/cli-tools/session-ownership';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { CLAUDE_CLI_TOOL_ID } from '@/lib/hooks/sources';
import { shellQuote } from '@/lib/hooks/hook-settings-generator';
import { validateClaudeModelName } from '@/lib/cmate-cli-tool-parser';
import {
  beginAgentSession,
  buildAgentLaunchCommandLine,
} from '@/lib/session/agent-session-lifecycle';
import { discardAgentEventState } from '@/lib/session/agent-event-state';
import {
  SessionStartFailedError,
  SessionStartTimeoutError,
  SessionStartUnavailableError,
  isSafeSessionStartError,
} from '@/lib/session/session-start-error';
import { SessionStateUnreadableError } from '@/lib/session/session-state-unreadable';
import { withLaunchScreenCleared } from '@/lib/session/launch-screen';
import {
  answerUnderInstanceInputLock,
  type InstanceInputAnswerSkip,
  type InstanceInputAnswerSkipLife,
  instanceInputAnswerSkipLife,
  instanceInputLaunchReadMark,
} from '@/lib/session/instance-input-lock';
import {
  forgetLaunchAnswerSkip,
  newLaunchAnswerSkips,
  noteLaunchAnswerSkipped,
  type LaunchAnswerSkips,
} from '@/lib/cli-tools/launch-answer-skips';
import { settleSessionLaunch } from '@/lib/session/session-launch-flight';
import { typeLaunchLines } from '@/lib/cli-tools/launch-keys';
import { enterSendLayer, fenceGate, isFenceRefusal, rethrowFenceRefusal } from '@/lib/session/terminal-fence';

const logger = createLogger('claude-session');

const execAsync = promisify(exec);

// ----- Helper Functions -----

/**
 * Extract error message from unknown error type
 * Provides consistent error message extraction across the module (DRY)
 *
 * @param error - Unknown error object
 * @returns Error message string
 */
function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ----- Shell Prompt Detection Constants -----

/**
 * Issue #2070: the shell-prompt endings, the 40-character gate and the
 * error-pattern tail this module used to declare privately are now
 * `SHELL_PROMPT_ENDINGS` / `MAX_SHELL_PROMPT_LENGTH` / `FATAL_PATTERN_TAIL_LINES`
 * in `lib/detection/tool-liveness`, and claude's use of them is
 * `resolveLivenessSpec('claude')`.
 *
 * They moved because the rule they describe was never claude-specific — only
 * these values were. A tmux session that outlives its agent looks the same for
 * codex, copilot, opencode and gemini, and every one of them reported `running`
 * for a pane that had fallen back to the shell, because the only check for it
 * sat behind `cliToolId === 'claude'`. The values themselves are unchanged, and
 * `tests/unit/lib/claude-session.test.ts` still pins every verdict this
 * function reaches.
 */

// ----- Timeout and Polling Constants (OCP-001) -----
// These constants are exported to allow configuration and testing.
// Changing these values affects Claude CLI session startup behavior.

/**
 * Claude CLI initialization max wait time (milliseconds)
 *
 * This timeout allows sufficient time for Claude CLI to:
 * - Load and initialize its internal state
 * - Authenticate with Anthropic servers (if needed)
 * - Display the interactive prompt
 *
 * This timeout also covers trust dialog auto-response time (typically <1s).
 * When reducing this value, consider dialog response overhead.
 *
 * Issue #1637: raised from 15s to 60s. Measured on the reporter's machine
 * (macOS, Claude Code v2, private tmux socket, the same detection predicates
 * this module uses — `Yes, I trust this folder` for the dialog and
 * CLAUDE_PROMPT_PATTERN for readiness):
 *
 *   - idle, already-trusted repository worktree : 1443 / 1470 ms
 *   - idle, fresh directory (trust dialog shown): 1885 / 1896 / 1902 ms
 *     (dialog visible at ~940 ms, prompt ~950 ms after it is answered)
 *   - six cold starts launched concurrently     : 2845 / 3450 / 3488 / 4206 /
 *                                                 4215 / 4850 ms
 *
 * So a healthy cold start costs ~2s idle and ~5s at six-way concurrency, and
 * 15s left under 4x headroom over the concurrent case. That is what the six
 * production failures spent: the machine was running an orchestration (several
 * agent sessions plus test suites and builds), and the Issue's own reproduction
 * — re-send ~30s later succeeds — puts the real ready time in that run above
 * 15s and at or below ~45s. 60s covers it with margin and is the same order of
 * magnitude as the window Codex already allows (3s + 30 x 1s polls ≈ 33s).
 *
 * Waiting longer costs nothing on the healthy path (the loop exits as soon as
 * the prompt appears) and a session whose output already shows a terminal error
 * fails immediately rather than consuming the budget — see the error-pattern
 * check in startClaudeSession().
 *
 * This is the *first start* budget only. Sending to a session that already
 * exists is bounded separately by CLAUDE_SEND_PROMPT_WAIT_TIMEOUT (10s), which
 * is unchanged.
 */
export const CLAUDE_INIT_TIMEOUT = 60000;

/**
 * Initialization polling interval (milliseconds)
 *
 * How frequently we check if Claude CLI has finished initializing.
 * 300ms balances responsiveness with avoiding excessive polling overhead.
 */
export const CLAUDE_INIT_POLL_INTERVAL = 300;

/**
 * Stability delay after prompt detection (milliseconds)
 *
 * This delay is necessary because Claude CLI renders its UI progressively:
 * 1. The prompt character (> or U+276F) appears first
 * 2. Additional UI elements (tips, suggestions) may render afterward
 * 3. Sending input too quickly can interrupt this rendering process
 *
 * The 500ms value was empirically determined to provide sufficient buffer
 * for Claude CLI to complete its initialization rendering while maintaining
 * responsive user experience. (DOC-001)
 *
 * @see Issue #152 - First message not being sent after session start
 */
export const CLAUDE_POST_PROMPT_DELAY = 500;

/**
 * Polls (of CLAUDE_INIT_POLL_INTERVAL) a still-open trust dialog is given to
 * close after being answered before it is answered again (Issue #3078). The
 * measured close is ~950 ms (Issue #1637), so 10 polls = 3 s is not a race.
 */
const TRUST_DIALOG_REANSWER_POLLS = 10;

/** Upper bound on trust dialog answers per session start (Issue #3078). */
const TRUST_DIALOG_MAX_ANSWERS = 3;

/**
 * Polls a cursor move is given to show up on screen before the next one is
 * sent (Issue #3089). 3 polls = ~900 ms: a TUI that is not taking keys yet
 * swallows the move, and the next one goes in once the screen still shows the
 * cursor off `Yes`.
 */
const TRUST_DIALOG_MOVE_SETTLE_POLLS = 3;

/**
 * Upper bound on single cursor moves per session start (Issue #3089). 20 moves
 * at TRUST_DIALOG_MOVE_SETTLE_POLLS apart is ~18 s of a TUI that will not move its
 * cursor; past that the start fails without ever pressing Enter.
 */
const TRUST_DIALOG_MAX_MOVES = 20;

/** Reported when the cursor never reached `Yes` (Issue #3089). A fixed string, never captured output. */
export const CLAUDE_TRUST_DIALOG_CURSOR_STUCK = 'trust dialog: cursor did not reach "Yes, I trust this folder"';

/** Reported when Claude Code quit from the trust dialog (Issue #3089). A fixed string, never captured output. */
export const CLAUDE_TRUST_DIALOG_EXITED = 'trust dialog: Claude Code exited to the shell';

/**
 * Why a trust key did not go out (Issue #4149): the input lock's own refusals, tmux
 * refusing the key, or a dialog whose cursor row cannot be read, where nothing is guessed.
 */
type TrustDialogKeySkip = InstanceInputAnswerSkip | 'send-failed' | 'cursor-unreadable';

/** The log event of a trust-dialog key that did not go out (Issue #4149). */
const TRUST_KEY_SKIPPED = 'trust-dialog-key-skipped';

/**
 * The start budget ran out with a startup dialog on the screen (Issue #4149).
 *
 * Nothing about that is slow, so {@link SessionStartTimeoutError}'s sentence would send
 * the reader off to wait. Still that error to everything that reads it (`code`): the
 * session is left alive, nothing was typed, the answer is a 503 and no push is sent. The
 * message follows the module's rule (SEC-SF-002): built only from fixed strings, the
 * session name, a number and {@link TrustDialogKeySkip}, never captured output.
 */
class ClaudeStartupDialogStalledError extends SessionStartTimeoutError {
  /**
   * @param where - Says what the session is stopped on, and what became of the keys
   * @param next - What the reader can do: a send to a running process answers only some dialogs
   */
  constructor(sessionName: string, timeoutMs: number, where: string, next: string) {
    super('Claude Code', sessionName, timeoutMs);
    this.message =
      `Claude Code did not reach its input prompt within ${Math.round(timeoutMs / 1000)}s (initialization timeout): ` +
      `the tmux session '${sessionName}' is stopped on ${where} This is not a slow start, so waiting will not ` +
      `move it. The message was not delivered. ${next}`;
    this.name = 'ClaudeStartupDialogStalledError';
  }
}

/** The start budget ran out and not one screen could be read (Issue #4149 F2, S1). */
class ClaudeStartScreenUnreadError extends SessionStartTimeoutError {
  constructor(sessionName: string, timeoutMs: number, failures: number, polls: number) {
    super('Claude Code', sessionName, timeoutMs);
    this.message =
      `Claude Code did not reach its input prompt within ${Math.round(timeoutMs / 1000)}s (initialization timeout): ` +
      `the screen of the tmux session '${sessionName}' could not be read (${failures} of ${polls} captures failed). ` +
      'The message was not delivered. Run `commandmate capture <worktree-id>` to see it, then send the message again.';
    this.name = 'ClaudeStartScreenUnreadError';
  }
}

/**
 * The error for a start whose budget ran out, by what its last screen shows.
 *
 * @param lastScreen - The last pane output read, or null when none could be
 */
function startTimeoutError(
  sessionName: string,
  lastScreen: string | null,
  trust: TrustDialogState,
  watch: StartWatch
): SessionStartTimeoutError {
  if (lastScreen === null && watch.captureFailures > 0) {
    // Issue #4149 F2 (S1): every read failed. Nothing is known about the screen, so it is
    // neither called stopped nor slow; the sentence says only what is known.
    return new ClaudeStartScreenUnreadError(sessionName, CLAUDE_INIT_TIMEOUT, watch.captureFailures, watch.polls);
  }
  if (lastScreen !== null && isClaudeTrustDialogOpen(lastScreen)) {
    const keys = trust.answers + trust.moves;
    const fate =
      keys === 0
        ? `no key reached it (${trust.lastSkip ?? 'no key was due'})`
        : `it stayed open after ${keys} keys`;
    return new ClaudeStartupDialogStalledError(
      sessionName,
      CLAUDE_INIT_TIMEOUT,
      `the folder-trust dialog, and ${fate}. Enter is never pressed while the cursor is on "No, exit".`,
      // The process stays, and a send to a running one reuses it without answering this dialog.
      'A send on its own does not answer this dialog: run `commandmate capture <worktree-id>` to see it, ' +
        'clear it in a terminal with `commandmate attach <worktree-id>` (each with --instance for a named instance), ' +
        'then send the message again. A retry before that will not get through.'
    );
  }
  if (lastScreen !== null && isClaudeAutoDefaultNudgeOpen(lastScreen)) {
    return new ClaudeStartupDialogStalledError(
      sessionName,
      CLAUDE_INIT_TIMEOUT,
      '"Make auto mode your default permission mode?", which did not take its keys. No keeps the current mode.',
      // A send answers this one first (answerClaudeAutoDefaultNudgeBeforeSend).
      'Send it again, or run `commandmate capture <worktree-id>` to see the dialog.'
    );
  }
  if (lastScreen !== null && trust.answers + trust.moves === 0 && watch.trustOpenPolls === 0 && watch.trustTextPolls > 0 && CLAUDE_TRUST_DIALOG_PATTERN.test(lastScreen)) {
    // Issue #4149 F2 (S2): the trust text is there but was not read as an open dialog.
    return new ClaudeStartupDialogStalledError(
      sessionName,
      CLAUDE_INIT_TIMEOUT,
      `a screen that shows the folder-trust text but was not read as an open dialog (read as one in ${watch.trustOpenPolls} of ${watch.polls} polls; ${trust.answers + trust.moves} keys sent).`,
      'Run `commandmate capture <worktree-id>` to see it, clear it with `commandmate attach <worktree-id>`, then send the message again.'
    );
  }
  return new SessionStartTimeoutError('Claude Code', sessionName, CLAUDE_INIT_TIMEOUT);
}

/**
 * Record a key that did not go out, at warn (Issue #4149: at info an ERROR-only setting
 * hid the only trace of a start that sent nothing). Once per reason in a row: a key that
 * cannot go out is due again on every poll.
 *
 * Issue #4211: the record is the wait's {@link LaunchAnswerSkips} (#4189), which is
 * also the lock's `repeatScope`: a key that went out ends the streak, and a session
 * made again (`invalidateInstanceInput`) is a new one. `startedIn` is the life taken
 * before the key's await, as the nudge and the other tools take it.
 */
function noteTrustKeySkipped(
  sessionName: string,
  state: TrustDialogState,
  key: string | null,
  reason: TrustDialogKeySkip,
  startedIn?: InstanceInputAnswerSkipLife
): void {
  noteLaunchAnswerSkipped(logger, state.skips, TRUST_KEY_SKIPPED, { sessionName, key, reason }, startedIn);
  state.lastSkip = reason;
}

/** What one start's polls saw, for the log and the budget's sentence (Issue #4149 F2). */
interface StartWatch {
  polls: number;
  captureFailures: number;
  /** A capture failure was already warned and no read has succeeded since. */
  failureWarned: boolean;
  /** Polls whose screen carried the trust dialog's text, read as open or not. */
  trustTextPolls: number;
  /** Polls whose screen was read as the open trust dialog. */
  trustOpenPolls: number;
}

/** The trust dialog's progress during one session start (Issue #3078 / #3089). */
interface TrustDialogState {
  /** Polls since Enter was last sent, null = not yet. */
  pollsSinceAnswer: number | null;
  /** Polls since a cursor move was last sent, null = not yet. */
  pollsSinceMove: number | null;
  answers: number;
  moves: number;
  /** Why the last key due did not go out, for the timeout's sentence (Issue #4149). */
  lastSkip: TrustDialogKeySkip | null;
  /**
   * This wait's record of the keys that did not go out, for the log (Issue #4211), and
   * the input lock's `repeatScope`: one per start.
   */
  readonly skips: LaunchAnswerSkips;
  /** The dialog has been on screen, so Claude Code was running. */
  seen: boolean;
  /**
   * The pane's foreground command, sampled while the dialog was on screen, was
   * something other than a shell — so a shell there later means Claude Code
   * exited. False when it could not be told (a wrapper script that did not
   * `exec`, or tmux could not say), which turns the exit probe off.
   */
  shellTellsExit: boolean;
}

/**
 * One poll's answer to the folder-trust dialog (Issue #201 / #3078 / #3089).
 *
 * Enter confirms whichever option the cursor is on, and since 2.1.259 that is
 * `No, exit` by default (which quits Claude Code). So Enter is sent only when
 * THIS screen shows the cursor on `Yes, I trust this folder`. Otherwise one
 * move key goes in, and the screen is read again on a later poll: sending
 * `Down Enter` together lost the `Down` to a TUI that was not taking keys yet
 * and confirmed `No, exit` (Issue #3089). Both are bounded: Enter is repeated
 * TRUST_DIALOG_REANSWER_POLLS apart up to TRUST_DIALOG_MAX_ANSWERS times for a
 * dialog that outlives it, and a cursor that has not reached Yes after
 * TRUST_DIALOG_MAX_MOVES moves fails the start without Enter.
 *
 * Issue #3975: each key goes out as an `exclusive` writer of the instance's
 * input lock ({@link sendTrustDialogKey}), so it never lands inside a send's
 * body or Enter, and a `respond` to the same dialog reads the screen again
 * after it. Only the key: the polls and their sleeps stay outside the lock.
 *
 * @param sessionName - tmux session name
 * @param dialogScreen - ANSI-stripped pane output when the dialog is open, else null
 * @param state - Mutated in place
 * @param readMark - {@link instanceInputLaunchReadMark} taken before `dialogScreen` was captured
 * @param screenLife - {@link instanceInputAnswerSkipLife} taken before `dialogScreen` was captured
 *   (review 4211 P2): a decline judged on that screen alone (`cursor-unreadable`) is
 *   recorded in the life it was read in, not the one after this function's awaits
 * @throws {SessionStartFailedError} When the move budget is spent
 */
async function answerTrustDialog(
  sessionName: string,
  dialogScreen: string | null,
  state: TrustDialogState,
  readMark: number = instanceInputLaunchReadMark(),
  screenLife: InstanceInputAnswerSkipLife = instanceInputAnswerSkipLife(sessionName)
): Promise<void> {
  if (state.pollsSinceAnswer !== null) state.pollsSinceAnswer++;
  if (state.pollsSinceMove !== null) state.pollsSinceMove++;
  if (dialogScreen === null) return;
  if (!state.seen) {
    state.seen = true;
    state.shellTellsExit = await paneCommandIsAgent(sessionName);
  }

  const keys = resolveClaudeTrustDialogKeys(dialogScreen);
  if (keys === null) {
    // Review 4211 P2: the screen's life, taken before `paneCommandIsAgent`'s await. A
    // session made again meanwhile makes this an old life's decline: its warn, no record.
    noteTrustKeySkipped(sessionName, state, null, 'cursor-unreadable', screenLife);
    return;
  }

  if (keys.length === 1) {
    // Cursor on Yes, on this very screen: the Issue #201 Enter.
    const due =
      state.pollsSinceAnswer === null ||
      (state.pollsSinceAnswer >= TRUST_DIALOG_REANSWER_POLLS && state.answers < TRUST_DIALOG_MAX_ANSWERS);
    if (!due) return;
    // Issue #4211: the life the answer starts in, before its await.
    const answerLife = instanceInputAnswerSkipLife(sessionName);
    try {
      const skipped = await sendTrustDialogKey(sessionName, readMark, 'Enter', state.skips);
      if (skipped !== null) {
        noteTrustKeySkipped(sessionName, state, 'Enter', skipped, answerLife);
        return;
      }
      forgetLaunchAnswerSkip(state.skips, TRUST_KEY_SKIPPED);
      state.pollsSinceAnswer = 0;
      state.answers++;
      logger.info('trust-dialog-detected', { keys: 'Enter', attempt: state.answers });
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      // Left unhandled so a later poll answers the dialog again
      noteTrustKeySkipped(sessionName, state, 'Enter', 'send-failed', answerLife);
    }
    return;
  }

  // Cursor off Yes: one move, then look again before anything else.
  if (state.pollsSinceMove !== null && state.pollsSinceMove < TRUST_DIALOG_MOVE_SETTLE_POLLS) return;
  if (state.moves >= TRUST_DIALOG_MAX_MOVES) {
    throw new SessionStartFailedError('Claude Code', sessionName, CLAUDE_TRUST_DIALOG_CURSOR_STUCK);
  }
  // Issue #4211: the life the answer starts in, before its await.
  const answerLife = instanceInputAnswerSkipLife(sessionName);
  try {
    const skipped = await sendTrustDialogKey(sessionName, readMark, keys[0], state.skips);
    if (skipped !== null) {
      noteTrustKeySkipped(sessionName, state, keys[0], skipped, answerLife);
      return;
    }
    forgetLaunchAnswerSkip(state.skips, TRUST_KEY_SKIPPED);
    state.pollsSinceMove = 0;
    state.moves++;
    logger.info('trust-dialog-cursor-move', { key: keys[0], attempt: state.moves });
  } catch (error: unknown) {
    rethrowFenceRefusal(error);
    // Left unhandled so a later poll moves the cursor again
    noteTrustKeySkipped(sessionName, state, keys[0], 'send-failed', answerLife);
  }
}

/**
 * Send one trust-dialog key (Enter, or a cursor move) under the instance's
 * input lock as an `exclusive` writer (Issue #3975). When a send came between
 * the read the key was decided on (`readMark`) and the lock, the dialog is read
 * again and the key goes out only if that screen still calls for it.
 *
 * Issue #4211: `repeatScope` is the wait's record, so the lock's own warn of a
 * decline (`instance-input-answer-*`) is once per streak, as the nudge's is (#4189).
 *
 * @param repeatScope - The wait's {@link LaunchAnswerSkips}
 * @returns null when the key was sent, otherwise why not (the next poll decides again)
 */
async function sendTrustDialogKey(
  sessionName: string,
  readMark: number,
  key: string,
  repeatScope: LaunchAnswerSkips
): Promise<InstanceInputAnswerSkip | null> {
  const outcome = await answerUnderInstanceInputLock(
    sessionName,
    readMark,
    async () => {
      const screen = await getCleanPaneOutput(sessionName);
      if (!isClaudeTrustDialogOpen(screen)) return false;
      const keys = resolveClaudeTrustDialogKeys(screen);
      if (keys === null) return false;
      return key === 'Enter' ? keys.length === 1 : keys.length > 1 && keys[0] === key;
    },
    () => (key === 'Enter' ? sendKeys(sessionName, '', true) : sendSpecialKeys(sessionName, [key])),
    { mode: 'exclusive', repeatScope }
  );
  return outcome.answered ? null : outcome.reason;
}

/**
 * Whether the pane's foreground process is a shell again (Issue #3089). A
 * pane tmux cannot describe is not called exited; the start budget still
 * bounds that case. Only asked when {@link TrustDialogState.shellTellsExit}.
 *
 * @param sessionName - tmux session name
 */
async function hasReturnedToShell(sessionName: string): Promise<boolean> {
  const command = await readPaneCommand(sessionName);
  return command !== null && isShellPaneCommand(command);
}

/** Whether the pane's foreground command is known and is not a shell (Issue #3089). */
async function paneCommandIsAgent(sessionName: string): Promise<boolean> {
  const command = await readPaneCommand(sessionName);
  return command !== null && !isShellPaneCommand(command);
}

/** `#{pane_current_command}`, or null when it cannot be read. */
async function readPaneCommand(sessionName: string): Promise<string | null> {
  try {
    const command = await getPaneCurrentCommand(sessionName);
    return typeof command === 'string' ? command : null;
  } catch {
    return null;
  }
}

/**
 * Prompt wait timeout before message send (milliseconds)
 *
 * When sending a message, we first verify Claude is at a prompt state.
 * This timeout limits how long we wait for Claude to return to prompt
 * if it's still processing a previous request.
 */
export const CLAUDE_PROMPT_WAIT_TIMEOUT = 5000;

/**
 * Prompt wait timeout before message send (milliseconds).
 *
 * Used exclusively by sendMessageToClaude() to limit how long we wait
 * for Claude to return to a prompt state before sending a user message.
 * This is separate from CLAUDE_PROMPT_WAIT_TIMEOUT (5000ms, the default
 * for waitForPrompt()) because sendMessageToClaude() may be called
 * shortly after session initialization, where Claude CLI needs additional
 * time to become ready.
 *
 * Relationship to other timeout constants:
 * - CLAUDE_PROMPT_WAIT_TIMEOUT (5000ms): Default for waitForPrompt()
 * - CLAUDE_SEND_PROMPT_WAIT_TIMEOUT (10000ms): sendMessageToClaude() specific
 * - CLAUDE_INIT_TIMEOUT (60000ms): first-start initialization budget (Issue #1637)
 *
 * @see Issue #187 - Constant unification for sendMessageToClaude timeout
 */
export const CLAUDE_SEND_PROMPT_WAIT_TIMEOUT = 10000;

/**
 * Prompt wait polling interval (milliseconds)
 *
 * How frequently we check for prompt state before sending messages.
 * 200ms provides quick response while minimizing CPU usage.
 */
export const CLAUDE_PROMPT_POLL_INTERVAL = 200;

/**
 * Issue #2070: `MAX_SHELL_PROMPT_LENGTH` and `HEALTH_CHECK_ERROR_TAIL_LINES`
 * moved to `lib/detection/tool-liveness` with the rule that reads them. Their
 * values are unchanged and claude reaches them through
 * `resolveLivenessSpec('claude')`.
 */
const CLAUDE_LIVENESS_SPEC = resolveLivenessSpec('claude');

/**
 * Cached Claude CLI path
 */
let cachedClaudePath: string | null = null;

/**
 * Clear cached Claude CLI path
 * Called when session start fails to allow path re-resolution
 * on next attempt (e.g., after CLI update or path change)
 * @internal Exported for testing purposes only.
 * Follows the same pattern as version-checker.ts resetCacheForTesting().
 * Function name clearCachedClaudePath() is retained (without ForTesting suffix)
 * because it is also called in production code (catch block), not only in tests.
 * (SF-S2-005: Consistent @internal usage with version-checker.ts precedent)
 */
export function clearCachedClaudePath(): void {
  cachedClaudePath = null;
}

/**
 * Validate CLAUDE_PATH environment variable to prevent command injection
 * SEC-MF-001: OWASP A03:2021 - Injection prevention
 *
 * @param claudePath - Value from process.env.CLAUDE_PATH
 * @returns true if the path is safe to use
 */
function isValidClaudePath(claudePath: string): boolean {
  // (1) Whitelist validation: only allow alphanumeric, path separators, dots, hyphens, underscores
  // SEC-MF-001: Rejects shell metacharacters (;, |, &, $, `, newlines, spaces in dangerous positions, etc.)
  const SAFE_PATH_PATTERN = /^[/a-zA-Z0-9._-]+$/;
  if (!SAFE_PATH_PATTERN.test(claudePath)) {
    logger.info('claudepath-contains-invalid-characters-i');
    return false;
  }

  // (2) Path traversal prevention: reject ../ sequences
  // SEC-MF-001: Prevents path traversal attacks
  if (claudePath.includes('..')) {
    logger.info('claudepath-contains-path');
    return false;
  }

  return true;
}

/**
 * Get Claude CLI path dynamically
 * Uses CLAUDE_PATH environment variable if set, otherwise finds via 'which'
 * SEC-MF-001: Validates CLAUDE_PATH before caching
 */
async function getClaudePath(): Promise<string> {
  // Return cached path if available
  if (cachedClaudePath) {
    return cachedClaudePath;
  }

  // Check environment variable first with validation (SEC-MF-001)
  const envClaudePath = process.env.CLAUDE_PATH;
  if (envClaudePath) {
    if (isValidClaudePath(envClaudePath)) {
      try {
        await access(envClaudePath, constants.X_OK);
        cachedClaudePath = envClaudePath;
        return cachedClaudePath;
      } catch {
        logger.info('claude-path-env-not-executable');
        // Fall through to fallback paths
      }
    }
    // If validation fails, ignore CLAUDE_PATH and proceed with fallback resolution
  }

  // Find claude via 'which' command
  try {
    const { stdout } = await execAsync('which claude', { timeout: 5000 });
    cachedClaudePath = stdout.trim();
    return cachedClaudePath;
  } catch {
    // Fallback to common paths
    const fallbackPaths = [
      '/opt/homebrew/bin/claude',  // macOS Homebrew (Apple Silicon)
      '/usr/local/bin/claude',     // macOS Homebrew (Intel) / Linux
      '/usr/bin/claude',           // Linux system install
    ];

    for (const path of fallbackPaths) {
      try {
        await execAsync(`test -x "${path}"`, { timeout: 1000 });
        cachedClaudePath = path;
        return cachedClaudePath;
      } catch {
        // Path not found, try next
      }
    }

    throw new Error('Claude CLI not found. Set CLAUDE_PATH environment variable or install Claude CLI.');
  }
}

// ----- Common Helper Functions (SF-001) -----

/**
 * Capture tmux pane output and strip ANSI escape sequences
 * Consolidates the common capturePane + stripAnsi pattern (SF-001: DRY)
 *
 * @param sessionName - tmux session name
 * @param lines - Number of lines to capture (default: 50, captures from -lines)
 * @returns Clean pane output with ANSI codes removed
 */
async function getCleanPaneOutput(sessionName: string, lines: number = 50): Promise<string> {
  const output = await capturePane(sessionName, { startLine: -lines });
  return stripAnsi(output);
}

/**
 * The terminal error pattern visible in the tail of `cleanOutput`, or null.
 *
 * Extracted from isSessionHealthy() so the initialization loop can apply the
 * same judgement (Issue #1637): with a 60s start budget, a session that has
 * already printed "Claude Code cannot be launched inside another Claude Code
 * session" must not sit there burning the whole budget before saying so.
 *
 * Only the last `FATAL_PATTERN_TAIL_LINES` lines are searched, so a historical
 * error that has scrolled up cannot condemn a session that recovered.
 *
 * Issue #2070: the search itself is `findFatalPattern`, shared with every other
 * tool's liveness probe; claude's patterns ride in its `ToolLivenessSpec`.
 *
 * @param cleanOutput - ANSI-stripped pane output
 * @returns The matched pattern (or regex source) for the log, or null
 */
function findSessionErrorPattern(cleanOutput: string): string | null {
  return findFatalPattern(cleanOutput, CLAUDE_LIVENESS_SPEC);
}

// ----- Health Check Functions (Bug 2) -----

/**
 * @internal Exported for testing purposes only.
 * Enables type-safe reason validation in unit tests.
 */
export interface HealthCheckResult {
  healthy: boolean;
  reason?: string;
  /** Unhealthy only because the screen could not be read (Issue #5027). */
  unreadable?: true;
}

/**
 * Verify that Claude CLI is actually running inside a tmux session
 * Detects broken sessions where tmux exists but Claude failed to start
 *
 * Issue #405: Promoted from @internal to production export.
 * Used by worktrees/route.ts and worktrees/[id]/route.ts for
 * health-aware session status with listSessions() batch optimization.
 *
 * Issue #2070: the algorithm moved to `judgeToolLiveness`, which is the same
 * rule read through claude's `ToolLivenessSpec`. Every branch, every reason
 * string and every ordering decision this function used to spell inline is
 * preserved there — the empty-output verdict, the whole-frame
 * `CLAUDE_PROMPT_PATTERN` check BEFORE the error patterns (so a recovered
 * session is not condemned by scrollback), the 40-character gate, and the
 * `\d+%$` carve-out that keeps `Context left until auto-compact: 7%` from
 * reading as a zsh prompt. What changed is that six other tools can now be
 * asked the same question; see `lib/cli-tools/liveness-spec`.
 *
 * Issue #3191: a `user@host …` prompt of 40 characters or more is now read as
 * the shell too (claude's spec takes `SHELL_PROMPT_LINE_PATTERNS`), so a claude
 * that was `/exit`ed into a long zsh / bash prompt is reported unhealthy and
 * relaunched instead of timing out the next send.
 *
 * @param sessionName - tmux session name
 * @returns HealthCheckResult with healthy status and optional reason
 */
export async function isSessionHealthy(sessionName: string): Promise<HealthCheckResult> {
  const verdict = await probeSessionLiveness(sessionName, CLAUDE_LIVENESS_SPEC);
  if (verdict.alive) return { healthy: true };
  const { reason } = verdict;
  return verdict.unreadable ? { healthy: false, reason, unreadable: true } : { healthy: false, reason };
}

/**
 * Ensure the existing tmux session has a healthy Claude CLI process
 * If unhealthy, kill the session so it can be recreated
 * (SF-002: SRP - session health management separated from session creation)
 *
 * @param sessionName - tmux session name
 * @returns true if session is healthy and can be reused, false if it was killed
 * @throws {SessionStateUnreadableError} When the screen could not be read
 *   (Issue #5027): Claude may be working behind it, so the session is neither
 *   killed nor used
 */
async function ensureHealthySession(sessionName: string): Promise<boolean> {
  const result = await isSessionHealthy(sessionName);
  if (result.unreadable) {
    logger.warn('claude-session-unreadable', { sessionName, reason: result.reason });
    throw new SessionStateUnreadableError(
      `The screen of session '${sessionName}' could not be read, so it is not known whether Claude Code is ` +
        'running there. The session was left as it is and nothing was sent. Try again.'
    );
  }
  if (!result.healthy) {
    logger.warn('claude-session-unhealthy');
    await killSession(sessionName);
    return false;
  }
  return true;
}

/**
 * Options for starting a Claude session
 */
export interface ClaudeSessionOptions {
  worktreeId: string;
  worktreePath: string;
  /** Optional agent instance ID (Issue #868). Defaults to the primary instance. */
  instanceId?: string;
  /**
   * Issue #2771: model to launch with, passed to the CLI as `--model <model>`.
   *
   * Honoured on the CREATION path only. A session that already exists keeps the
   * model it was started with — the reuse branch returns before the launch
   * command is built — so the send route refuses a model for a running session
   * rather than accepting one that would be silently ignored.
   *
   * Not remembered: a later start without it (a restart after a crash, a send
   * that finds the session gone) launches on the operator's default again. That
   * is the safe direction — the default is the operator's own choice — and the
   * durable alternative is a per-instance setting, which this is not.
   */
  model?: string;
}

/**
 * Get tmux session name for a worktree
 *
 * Issue #868: Supports additional agent instances. The primary instance
 * (instanceId omitted or equal to 'claude') carries no suffix; additional
 * instances append a suffix derived from the instance ID. Issue #2866: the
 * rule is `resolveSessionName`'s (server namespace included).
 *
 * @param worktreeId - Worktree ID
 * @param instanceId - Optional agent instance ID (defaults to primary)
 * @returns tmux session name
 *
 * @example
 * ```typescript
 * getSessionName('feature-foo') // => 'mcbd-claude-feature-foo'
 * getSessionName('feature-foo', 'claude-2') // => 'mcbd-claude-feature-foo-2'
 * ```
 */
export function getSessionName(worktreeId: string, instanceId?: string): string {
  // Issue #2866: delegated so the server namespace and adopted legacy sessions
  // apply to Claude exactly as to every other tool. A local copy of the rule
  // would start, send to and stop `mcbd-claude-*` while capture and the UI
  // address `mcbd-{ns}-claude-*`.
  return resolveSessionName('claude', worktreeId, instanceId);
}

/**
 * Check if Claude is installed and available
 *
 * @returns True if Claude CLI is available
 */
export async function isClaudeInstalled(): Promise<boolean> {
  try {
    await execAsync('which claude', { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if Claude session is running
 * MF-S3-001: Includes health check to prevent reporting broken sessions as running.
 * Without this, API routes (especially send/route.ts) would skip startSession()
 * for broken sessions and attempt to send messages to a non-functional CLI.
 *
 * Performance: adds ~50ms overhead (capturePane + pattern match) per call.
 * This is acceptable given that API route response times are typically 100-500ms.
 *
 * @param worktreeId - Worktree ID
 * @returns True if Claude session exists AND Claude CLI is healthy
 *
 * @example
 * ```typescript
 * const running = await isClaudeRunning('feature-foo');
 * if (running) {
 *   console.log('Claude is ready');
 * }
 * ```
 */
export async function isClaudeRunning(worktreeId: string, instanceId?: string): Promise<boolean> {
  const sessionName = getSessionName(worktreeId, instanceId);
  const exists = await hasSession(sessionName);
  if (!exists) {
    return false;
  }
  // MF-S3-001: Verify session health to avoid reporting broken sessions as running
  // S2-F001: await + extract .healthy to maintain boolean return type
  const result = await isSessionHealthy(sessionName);
  if (!result.healthy) {
    logger.warn('claude-session-unhealthy');
    return false;
  }
  return true;
}

/**
 * Wait for session to be at prompt state
 * Delegates to session-key-sender.ts (Issue #479: SRP split)
 *
 * @param sessionName - tmux session name
 * @param timeout - Timeout in milliseconds (default: CLAUDE_PROMPT_WAIT_TIMEOUT)
 * @throws {Error} If prompt is not detected within timeout
 *
 * @example
 * ```typescript
 * await waitForPrompt('mcbd-claude-feature-foo');
 * // Session is now ready to receive input
 * ```
 */
export async function waitForPrompt(
  sessionName: string,
  timeout: number = CLAUDE_PROMPT_WAIT_TIMEOUT
): Promise<void> {
  return waitForPromptInternal(sessionName, timeout);
}

/**
 * Start a Claude CLI session in tmux
 *
 * @param options - Session options
 * @throws {Error} If Claude CLI is not installed or session creation fails
 *
 * @example
 * ```typescript
 * await startClaudeSession({
 *   worktreeId: 'feature-foo',
 *   worktreePath: '/path/to/worktree',
 * });
 * ```
 */
export async function startClaudeSession(
  options: ClaudeSessionOptions
): Promise<void> {
  const { worktreeId, worktreePath, instanceId, model } = options;

  // Issue #2771: the model is about to be typed into a shell. The route and the
  // CLI have both validated it already; this is the copy that cannot be
  // forgotten by a future caller, and it runs before anything is created.
  if (model !== undefined) {
    const modelValidation = validateClaudeModelName(model);
    if (!modelValidation.valid) {
      throw new Error(`Invalid Claude model name: ${modelValidation.reason}`);
    }
  }

  // Check if Claude is installed
  const claudeAvailable = await isClaudeInstalled();
  if (!claudeAvailable) {
    throw new SessionStartUnavailableError('Claude Code', 'Claude CLI is not installed or not in PATH');
  }

  const sessionName = getSessionName(worktreeId, instanceId);
  // Issue #4534: the detector — a send-only layer.
  enterSendLayer('startClaudeSession', sessionName);

  // Check if session already exists
  const exists = await hasSession(sessionName);
  if (exists) {
    // Issue #2865: a same-named session another CommandMate server created is
    // refused before the health check can kill or reuse it.
    await assertSessionNotForeign(sessionName, worktreePath);

    // SF-S2-004: Health check on existing session
    const healthy = await ensureHealthySession(sessionName);
    if (healthy) {
      await reconcileSessionGeometry(sessionName);
      logger.info('claude-session-exists');
      return;
    }
    // If not healthy, ensureHealthySession() already killed the session.
    // Fall through to the session creation logic below.
    // (SF-S2-004: Explicit fall-through instead of hidden re-entry)
  }

  // Issue #1723: everything the previous agent process reported through this
  // (worktreeId, instanceId) belongs to a session that no longer exists. The
  // key is reused verbatim by the session about to be created, so without this
  // fence the last `user_prompt_submit` of the old process would be read as the
  // new one's and a brand-new session would publish `running` before anyone had
  // typed into it.
  //
  // Placed on the creation path only — the reuse branch above has already
  // returned — and before `createSession`, so there is no window in which a
  // live pane is matched against a stale generation. Bumped even if the start
  // then fails: falling back to the scraper is always safe, trusting a dead
  // session's events is not.
  // Issue #1759: through the shared helper, which is the one call every
  // tool's `startSession` makes. Claude's was the only fence in the codebase;
  // making it the helper's job is what lets Phase 4-2…4-5 have one too.
  beginAgentSession({ worktreeId, cliToolId: CLAUDE_CLI_TOOL_ID, instanceId });

  try {
    // Get Claude CLI path dynamically
    const claudePath = await getClaudePath();

    // Issue #1722: hand this session its own hooks config, so structured
    // lifecycle events exist without the operator having edited
    // ~/.claude/settings.json (which is never written — `--settings` is
    // concatenated with it, and leaves it byte-identical).
    //
    // Only on the creation path. The reuse branch above has already returned,
    // so the injected generation and the tmux session generation are the same
    // generation by construction. A running session *can* be re-hooked — Claude
    // hot-reloads settings without asking (Issue #1721, D8) — but that would
    // make "which config is this pane running?" a question with a time-varying
    // answer, and the events are not load-bearing enough to buy that.
    //
    // Falls back to the bare path on any failure; a session that starts without
    // hooks is the pre-#1722 status quo, and a session that fails to start is not.
    // Issue #1759: which config file gets written, and whether one is written
    // at all, belongs to the tool's `AgentEventSource` (S3/S4). Claude's
    // delegates to `buildClaudeLaunchCommand`, unchanged.
    //
    // Issue #3312: built BEFORE the tmux session, as codex's is. Under
    // `CM_UAT_ISOLATION=own-home` the plan throws `UatIsolationLaunchRefusedError`
    // (wrong user / HOME / write target, or a settings file it could not
    // write), and a refused launch must not leave an empty pane behind.
    const baseLaunchCommand = buildAgentLaunchCommandLine({
      target: { worktreeId, cliToolId: CLAUDE_CLI_TOOL_ID, instanceId },
      executablePath: claudePath,
      worktreePath,
    });
    // Issue #2771: `--model` goes AFTER the rendered line, the shape
    // `AntigravityTool` uses, so the env assignments stay in front of the
    // executable. Single-quoted because `opus[1m]` is a glob to the pane's zsh.
    // The flag outranks a `model` in the worktree's `.claude/settings.local.json`
    // and the operator's `~/.claude/settings.json` (measured on 2.1.278).
    const launchCommand =
      model === undefined ? baseLaunchCommand : `${baseLaunchCommand} --model ${shellQuote(model)}`;

    // Create tmux session. Scrollback depth comes from the shared
    // TMUX_HISTORY_LIMIT default (Issue #1624) — do not re-hardcode it here.
    // (Claude itself renders in the alternate screen and keeps history_size at 0,
    // so the limit is inert for this tool; it still applies to the bare shell.)
    await createSession({
      sessionName,
      workingDirectory: worktreePath,
    });

    // SF-S2-003: Sanitize environment after createSession, before launching
    // Claude CLI (what session-key-sender's `sanitizeSessionEnvironment` did
    // until #4032 removed it): drop CLAUDECODE from
    // tmux's global environment (MF-S3-002), then `unset` it in the pane's
    // shell, then start Claude in interactive mode using the dynamically
    // resolved path.
    //
    // Issue #3981: the two lines are typed in ONE writer's turn of the input
    // lock (#3975 locked only the launch line; the `unset` went out before it
    // with no lock), so neither lands inside a send's body. The sanitize's
    // 100 ms pause between them is gone: both lines queue in the same shell's
    // input in order, so the `unset` runs first without it, and a pause inside
    // the turn would only hold sends off longer. The init polls below stay
    // outside the lock.
    fenceGate('env');
    await execAsync('tmux set-environment -g -u CLAUDECODE 2>/dev/null || true');
    await typeLaunchLines(sessionName, ['unset CLAUDECODE', withLaunchScreenCleared(launchCommand)]);

    // Wait for Claude to initialize with dynamic detection (OCP-001)
    // Use constants instead of hardcoded values
    const maxWaitTime = CLAUDE_INIT_TIMEOUT;
    const pollInterval = CLAUDE_INIT_POLL_INTERVAL;
    const startTime = Date.now();

    let initialized = false;
    // Issue #3078 / #3089: the trust dialog's progress this start.
    const trust: TrustDialogState = { pollsSinceAnswer: null, pollsSinceMove: null, answers: 0, moves: 0, lastSkip: null, skips: newLaunchAnswerSkips(), seen: false, shellTellsExit: false };
    // Issue #4149: what the budget ran out on.
    let lastScreen: string | null = null;
    const watch: StartWatch = { polls: 0, captureFailures: 0, failureWarned: false, trustTextPolls: 0, trustOpenPolls: 0 };
    while (Date.now() - startTime < maxWaitTime) {
      await new Promise((resolve) => setTimeout(resolve, pollInterval));

      // SF-001: Use getCleanPaneOutput helper (DRY)
      let cleanOutput: string | null = null;
      // Issue #3975: before the read the trust keys are decided on.
      const readMark = instanceInputLaunchReadMark();
      // Review 4211 P2: the life the screen is read in, for a decline judged on it alone.
      const screenLife = instanceInputAnswerSkipLife(sessionName);
      try {
        cleanOutput = await getCleanPaneOutput(sessionName);
      } catch (error: unknown) {
        // Capture errors during initialization do not end the wait (Issue #4149 F2: but
        // they are no longer silent; once per run of failures, never the error's text).
        watch.captureFailures += 1;
        if (!watch.failureWarned) {
          watch.failureWarned = true;
          logger.warn('start-capture-failed', {
            sessionName,
            errorName: error instanceof Error ? error.name : typeof error,
            poll: watch.polls + 1,
          });
        }
      }
      watch.polls += 1;
      if (cleanOutput === null) {
        continue;
      }
      watch.failureWarned = false;
      lastScreen = cleanOutput;
      if (CLAUDE_TRUST_DIALOG_PATTERN.test(cleanOutput)) {
        watch.trustTextPolls += 1;
        if (isClaudeTrustDialogOpen(cleanOutput)) watch.trustOpenPolls += 1;
      }

      // Issue #201 / #3078 / #3089: answer the folder-trust dialog. Checked
      // BEFORE the prompt: the dialog's cursor row (`❯ No, exit`) wears the
      // prompt glyph, so an open dialog is never read as a ready prompt.
      const trustDialogOpen = isClaudeTrustDialogOpen(cleanOutput);
      await answerTrustDialog(sessionName, trustDialogOpen ? cleanOutput : null, trust, readMark, screenLife);

      // Claude is ready when we see the prompt (DRY-001)
      // Use CLAUDE_PROMPT_PATTERN from cli-patterns.ts for consistency
      // Note: CLAUDE_SEPARATOR_PATTERN was removed from initialization check (Issue #187, P1-1)
      if (!trustDialogOpen && CLAUDE_PROMPT_PATTERN.test(cleanOutput)) {
        // Wait for stability after prompt detection (CONS-007, DOC-001)
        await new Promise((resolve) => setTimeout(resolve, CLAUDE_POST_PROMPT_DELAY));
        logger.info('claude-initialized');
        initialized = true;
        break;
      }

      // Issue #3089: the dialog is gone and no prompt came up. If the pane is
      // back at its shell, Claude Code quit (an Enter that landed on
      // `No, exit`); nothing will ever draw a prompt, so fail now instead of
      // spending the rest of the budget (and answering the shell).
      if (!trustDialogOpen && trust.shellTellsExit && (await hasReturnedToShell(sessionName))) {
        throw new SessionStartFailedError('Claude Code', sessionName, CLAUDE_TRUST_DIALOG_EXITED);
      }

      // Issue #1637: fail fast on a start that cannot succeed. The budget is
      // 60s of patience for a *slow* start; a session already showing a
      // terminal error is not slow, and waiting out the budget would only
      // delay the same answer by 45 more seconds. Checked after the trust
      // dialog so a dialog still on screen is answered first.
      const errorPattern = findSessionErrorPattern(cleanOutput);
      if (errorPattern !== null) {
        // Issue #2000 raised the push notification on this line. Issue #2009
        // moved it up to `BaseCLITool.startSession`, which is the one method
        // every tool inherits: six of the seven had no such line at all, and a
        // seventh copy is how "only claude rings" happened in the first place.
        // Nothing about what the reader receives changed — the error carries the
        // tool name and the detected pattern, which is everything the
        // notification was ever built from — and the sibling
        // `SessionStartTimeoutError` below still deliberately does NOT notify
        // (#1637: the session and its process are alive and the documented
        // advice is to retry in a few seconds).
        throw new SessionStartFailedError('Claude Code', sessionName, errorPattern);
      }
    }

    // Issue #1637: not "failed to start" — the session and the CLI process both
    // exist and are still initializing, and they are deliberately left running
    // so the retry the caller is about to make is cheap. The distinction is
    // carried to the caller by the error type rather than lost in a generic
    // message (CONS-005, IMP-001).
    if (!initialized) {
      if (lastScreen !== null) {
        // Issue #4149 F2: what the polls saw, never the screen's text (SEC-SF-002).
        logger.warn('start-budget-exhausted', {
          sessionName,
          polls: watch.polls,
          captureFailures: watch.captureFailures,
          trustTextPolls: watch.trustTextPolls,
          trustOpenPolls: watch.trustOpenPolls,
          keysSent: trust.answers + trust.moves,
          lastScreenKind: isClaudeTrustDialogOpen(lastScreen)
            ? 'trust-dialog'
            : CLAUDE_TRUST_DIALOG_PATTERN.test(lastScreen)
              ? 'trust-text-unread'
              : 'other',
        });
      }
      throw startTimeoutError(sessionName, lastScreen, trust, watch);
    }

    logger.info('started-claude-session');
  } catch (error: unknown) {
    rethrowFenceRefusal(error);
    // MF-S2-002: Clear cached path on all failures (harmless for non-path failures)
    clearCachedClaudePath();
    // SEC-SF-002: Log detailed error server-side, throw generic message to client
    logger.error('session:start-failed', { error: error instanceof Error ? error.message : String(error) });
    // Issue #1637: the one exception to SEC-SF-002. These two messages are
    // assembled from a tool name, the tmux session name, a fixed pattern string
    // and a number — no filesystem path, no captured CLI output — so they are
    // safe to hand to the caller, and they are the whole reason the caller can
    // tell "still starting" from "broken" instead of being told to read a log
    // it may not have.
    // Issue #4534: the fence's refusal goes up as itself.
    if (isSafeSessionStartError(error) || isFenceRefusal(error)) {
      throw error;
    }
    throw new Error('Failed to start Claude session');
  }
}

/**
 * Send a message to Claude CLI
 * Delegates to session-key-sender.ts sendMessageToSession() (Issue #479: SRP split)
 *
 * @param worktreeId - Worktree ID
 * @param message - Message content to send
 * @throws {Error} If session doesn't exist
 *
 * @example
 * ```typescript
 * await sendMessageToClaude('feature-foo', 'Explain this code');
 * ```
 */
export async function sendMessageToClaude(
  worktreeId: string,
  message: string,
  instanceId?: string
): Promise<void> {
  const sessionName = getSessionName(worktreeId, instanceId);
  // Issue #3981: a session another request is still launching shows a shell
  // (`❯ ` can pass for Claude's prompt) — wait for that launch, or, holding the
  // input lock as the send service does, refuse with nothing typed (R1).
  await settleSessionLaunch(sessionName, 'Claude Code');
  // Issue #4134: a process already parked on this dialog starts no launch, so
  // nothing else answers it and the prompt wait below could only time out.
  await answerClaudeAutoDefaultNudgeBeforeSend(sessionName);
  await sendMessageToSession(
    sessionName,
    message,
    CLAUDE_POST_PROMPT_DELAY,
    CLAUDE_SEND_PROMPT_WAIT_TIMEOUT,
    // Issue #4048: the instance this send is for, so the first prompt's hook
    // check reads that instance's entry — the same one the name resolves to.
    { worktreeId, instanceId },
  );
}

/**
 * Capture Claude session output
 *
 * @param worktreeId - Worktree ID
 * @param lines - Number of lines to capture (default: 1000)
 * @returns Captured output
 *
 * @example
 * ```typescript
 * const output = await captureClaudeOutput('feature-foo');
 * console.log(output);
 * ```
 */
export async function captureClaudeOutput(
  worktreeId: string,
  lines: number = 1000,
  instanceId?: string
): Promise<string> {
  const sessionName = getSessionName(worktreeId, instanceId);

  // Check if session exists
  const exists = await hasSession(sessionName);
  if (!exists) {
    throw new Error(`Claude session ${sessionName} does not exist`);
  }

  try {
    return await capturePane(sessionName, { startLine: -lines });
  } catch (error: unknown) {
    throw new Error(`Failed to capture Claude output: ${getErrorMessage(error)}`);
  }
}

/**
 * Stop a Claude session
 * Delegates to session-key-sender.ts stopSession() (Issue #479: SRP split)
 *
 * @param worktreeId - Worktree ID
 * @returns True if session was stopped, false if it didn't exist
 *
 * @example
 * ```typescript
 * await stopClaudeSession('feature-foo');
 * ```
 */
export async function stopClaudeSession(worktreeId: string, instanceId?: string): Promise<boolean> {
  const sessionName = getSessionName(worktreeId, instanceId);
  const stopped = await stopSession(sessionName);
  // Issue #1723: the session this instance's structured state described is
  // gone. Belt and braces rather than the load-bearing guard — a stopped
  // session makes `buildCurrentOutput` return `session_not_running` before it
  // ever asks, and a restart opens a new generation — but the state is about a
  // live pane and should not outlive one. Unconditional: `stopSession` answers
  // false for a session that was already gone, which is not a reason to keep
  // state about it.
  discardAgentEventState(worktreeId, 'claude', instanceId);
  return stopped;
}
