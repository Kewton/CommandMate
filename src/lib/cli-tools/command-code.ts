/**
 * Command Code CLI tool implementation (Issue #2250, Epic #2249 Phase A).
 *
 * Integration with the Command Code CLI (`commandcode`, measured against
 * v1.40.1). Command Code renders an INLINE TUI — `#{alternate_on}` is 0 and the
 * pane keeps its scrollback, like codex and agy, unlike claude v2 / opencode /
 * copilot — with a claude-shaped bottom-pinned composer:
 *
 * ```text
 * ❯ <echoed prompt>
 * ✻ Thought for 1 second [ctrl+o to expand]
 * ⠶ <reply>
 *  ✻ Worked for 2s
 * ────────────────────────  ← rule
 * ❯ Ask your question...    ← composer
 * ────────────────────────  ← rule
 *   ? for shortcuts · taste on
 * ```
 *
 * ## The executable is `commandcode`, not `cmd`
 *
 * The package ships four bins — `cmd`, `cmdc`, `command-code`, `commandcode`.
 * `cmd` collides with Windows' shell and reads as CommandMate's own name in a
 * log line, so the unambiguous spelling is the one CommandMate launches
 * (Epic #2249 決定 1).
 *
 * ## The launch line lives in one place
 *
 * {@link buildCommandCodeLaunchCommand} is the only thing that renders it, and
 * since Phase B (#2251) its body is `buildAgentLaunchCommandLine` — so the line
 * carries `CM_HOOK_URL` and the worktree's `.commandcode/settings.local.json`
 * has been written by the time the pane sees it. The flags stay here rather than
 * moving into the source, because which flags Command Code is launched with is
 * this module's decision (Epic #2249 決定 2) and the hook source's business is
 * only the correlation.
 */

import { BaseCLITool } from './base';
import { confirmedLaunchExecutable } from './launch-executable';
import { rethrowFenceRefusal } from '../session/terminal-fence';
import type { CLIToolType } from './types';
import type { NavigationKeySpec } from '@/types/cli-tool-contracts';
import { COMMAND_CODE_NAVIGATION_KEY_VALUES } from '@/types/terminal-keys';
import {
  sendKeys,
  sendSpecialKeys,
  capturePane,
} from '../tmux/tmux';
import { sendMessageWithSubmitVerification } from './submit-verified-sender';
import { invalidateCache } from '../tmux/tmux-capture-cache';
import {
  stripAnsi,
  findCommandCodeChromeStart,
  COMMAND_CODE_THINKING_PATTERN,
} from '../detection/cli-patterns';
import { getErrorMessage } from '@/lib/errors';
import { createLogger } from '@/lib/logger';
import { detectSessionStatus, isGeneratingStatus } from '../detection/status-detector';
import { PLAN_REVIEW_SEND_REFUSED_CODE } from '@/lib/session/send-attempt-types';
import { commandCodePlanReviewSendMessage } from '@/lib/session/respond-target';
import type { AgentLaunchContext } from '@/lib/hooks/sources';
import { COMMAND_CODE_CLI_TOOL_ID } from '@/lib/hooks/sources/command-code/tool-id';
import {
  beginAgentSession,
  buildAgentLaunchCommandLine,
} from '@/lib/session/agent-session-lifecycle';
import {
  TUI_TEXT_INPUT_WAIT_MS,
  TUI_EXIT_WAIT_MS,
  COMMAND_CODE_INIT_WAIT_MS,
} from '@/config/cli-tool-timing-config';
import { readCommandCodePlanReviewState } from '../detection/tools/command-code/plan-review-state';
import {
  SessionStartTimeoutError,
  isSessionStartTimeoutError,
} from '@/lib/session/session-start-error';
import { withLaunchScreenCleared } from '@/lib/session/launch-screen';

const logger = createLogger('cli-tools/command-code');

/** The executable CommandMate launches. See the module docblock for why not `cmd`. */
export const COMMAND_CODE_COMMAND = 'commandcode';

/**
 * Launch flags, in the order Epic #2249 決定 2 fixed them.
 *
 * - `--trust` skips the first-run "do you trust this folder?" confirmation, so a
 *   worktree CommandMate just created does not park the session on a dialog no
 *   one is watching.
 * - `--skip-onboarding` skips the taste-onboarding walkthrough, which is the
 *   same class of unattended-launch blocker (#2131's `wait` sat on claude's
 *   onboarding dialog for three hours).
 * - `--no-auto-update` because a background self-update restarts the agent, and
 *   a restart is what killed Auto-Yes the last time an agent did it.
 */
export const COMMAND_CODE_LAUNCH_FLAGS: readonly string[] = [
  '--trust',
  '--skip-onboarding',
  '--no-auto-update',
] as const;

/** `/exit` — Command Code's own quit command. */
export const COMMAND_CODE_EXIT_COMMAND = '/exit';

/**
 * Render the shell line that starts Command Code in a pane (Issue #2251).
 *
 * Two things happen here, in this order, and the order is the point:
 *
 *  1. `buildAgentLaunchCommandLine` asks the tool's own {@link AgentEventSource}
 *     to write `<worktree>/.commandcode/settings.local.json` and to declare the
 *     environment the hooks need, then renders `CM_HOOK_URL='…' 'commandcode'`.
 *     Going through the shared helper rather than through
 *     `prepareAgentLaunch(...).command` is what keeps `env` from being silently
 *     dropped (#1846): the plan's environment is *data*, and this is the one
 *     function that turns it into shell assignments.
 *  2. {@link COMMAND_CODE_LAUNCH_FLAGS} are appended **after** the rendered
 *     line, the shape `AntigravityTool` uses for `--model`. Appending keeps the
 *     assignments in front of the executable by construction instead of by the
 *     caller remembering to put them there.
 *
 * With `CM_AGENT_HOOKS_INJECT=0` the source returns the bare executable and an
 * empty environment, so this renders the byte-identical Phase A line
 * `commandcode --trust --skip-onboarding --no-auto-update`.
 *
 * @param context - The instance being started, its executable, and its worktree
 * @returns The command line to type at the pane's shell prompt
 */
export function buildCommandCodeLaunchCommand(context: AgentLaunchContext): string {
  return [buildAgentLaunchCommandLine(context), ...COMMAND_CODE_LAUNCH_FLAGS].join(' ');
}

/** Interval for polling composer readiness. */
const COMMAND_CODE_POLL_INTERVAL_MS = 1000;

/** Max attempts for initialization polling (30 * 1000ms = 30s window). */
const COMMAND_CODE_INIT_MAX_ATTEMPTS = 30;

/** Timeout for waiting for the composer before sending a message. */
const COMMAND_CODE_PROMPT_WAIT_TIMEOUT_MS = 15000;

/**
 * How long after a launch a composer that has never been seen still counts as
 * "starting" (Issue #3006).
 *
 * Past this, a pane that has shown no composer since it was launched is not
 * slow, it is stuck on something (an unmeasured dialog, a crash screen), and
 * `prompt not ready` — which #3007 answers by reading the screen — is the
 * truer report than "retry in a few seconds".
 */
export const COMMAND_CODE_STARTING_WINDOW_MS = 120_000;

/** Rows of pane tail the readiness probe reads. */
const COMMAND_CODE_READINESS_CAPTURE_LINES = 50;

/**
 * Whether Command Code is sitting at a live, empty-of-work composer.
 *
 * Structural rather than textual, for the reason
 * {@link findCommandCodeChromeStart} spells out: the composer block is drawn
 * only when the agent is accepting input. While a permission dialog is up the
 * whole block is replaced by the dialog (`dialog-create-file.txt` has one rule
 * and no composer), and while a turn runs the status row sits above the block —
 * hence the second condition.
 *
 * The footer's `? for shortcuts` is deliberately NOT the signal: it is only the
 * DEFAULT permission mode's spelling of that row (see
 * `COMMAND_CODE_MODE_INDICATOR_PATTERN`), so a session started in plan or
 * auto-accept mode would never look ready.
 *
 * @param rawOutput - A captured pane, ANSI intact
 * @returns True when the composer is on screen and no turn is in flight
 */
export function isCommandCodeReady(rawOutput: string): boolean {
  const lines = rawOutput.split('\n');
  const chromeStart = findCommandCodeChromeStart(lines);
  if (chromeStart < 0) return false;
  return !COMMAND_CODE_THINKING_PATTERN.test(stripAnsi(rawOutput));
}

/**
 * What held the pane when the wait for the composer ran out (Issue #4161), for the
 * refusal `send` reports. Names the screen only: nothing captured goes into it.
 *
 * @param output - The last capture, ANSI intact; null when the last read failed
 */
function describeCommandCodePaneHold(output: string | null): string {
  if (output === null) return 'the pane could not be read';
  if (readCommandCodePlanReviewState(output) !== null) return 'the plan review is open: answer it in the terminal';
  const status = detectSessionStatus(output, 'command-code');
  if (isGeneratingStatus(status) || COMMAND_CODE_THINKING_PATTERN.test(stripAnsi(output))) {
    return 'a turn is still being generated';
  }
  if (status.hasActivePrompt || status.status === 'waiting') return 'a dialog is open: answer it in the terminal';
  return 'no composer on the pane: command code may still be starting';
}

/**
 * Why `send` stops at the plan review overlay (Issue #3125). Issue #4063: the
 * sentence lives in `respond-target` (string building only) so the routes that
 * rebuild it with the request's tool do not import this module's tmux graph.
 */
export { commandCodePlanReviewSendMessage };

/**
 * Command Code CLI tool implementation.
 * Manages `commandcode` sessions using tmux.
 */
export class CommandCodeTool extends BaseCLITool {
  readonly id: CLIToolType = 'command-code';
  readonly name = 'Command Code CLI';
  readonly command = COMMAND_CODE_COMMAND;

  /**
   * Sessions this instance launched whose composer has not been seen since,
   * keyed by tmux session name, valued by launch time (Issue #3006).
   *
   * This is what tells a slow cold start apart from a live session that is
   * showing something other than the composer. Only the launch path adds an
   * entry, and any readiness probe that sees the composer removes it, so a
   * session that has ever reached its composer keeps the old
   * `prompt not ready` refusal. Held per instance rather than per module
   * because `CLIToolManager` holds one instance for the process, and a restart
   * forgets it — which errs towards `prompt not ready`, the answer this
   * repository gave before.
   */
  private readonly composerPendingSince = new Map<string, number>();

  /**
   * Declare the claude-family pad (Issue #2297).
   *
   * Command Code renders claude's inline overlay TUI, so it takes the same
   * declaration rather than a copy of the base list — see
   * {@link CLAUDE_NAVIGATION_KEY_VALUES}.
   *
   * **Its own `/model` picker does NOT use `s`.** Measured on v1.40.1 at
   * 200x1000 for this Issue: a provider-grouped list of model NAMES with no
   * option numbers, a `› Type to search models...` filter row, and the footer
   * `type to search · ↑/↓ navigate · shift+↑/↓ jump provider · enter to select ·
   * esc to cancel`. Nothing on it offers a session scope, so the chat surface
   * draws no `s` button there: the button is gated on the footer being on
   * screen (`readSelectionListShape`), not on the tool id. The key is declared
   * anyway so the two halves of the claude family cannot drift apart, and
   * declaring a key nobody draws sends nothing.
   *
   * **Issue #2760 adds `C-a`.** The plan review overlay (measured on 1.58.0) ends
   * in `Approve ctrl+a   executes the plan` / `Cancel esc`, and ctrl+a is the only
   * way to approve. claude does not declare it: there it is "move to line start".
   */
  navigationKeys(): NavigationKeySpec {
    return { keys: COMMAND_CODE_NAVIGATION_KEY_VALUES, leaderKey: null };
  }

  /**
   * Start a new Command Code session for a worktree.
   *
   * @param worktreeId - Worktree ID
   * @param worktreePath - Worktree path
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   */
  protected async launchSession(
    worktreeId: string,
    worktreePath: string,
    instanceId?: string
  ): Promise<void> {
    const checked = await this.requireInstalled();

    // Issue #2070's shape: a tmux session outlives the agent that was launched
    // into it, and skipping the launch for a pane holding nothing but a shell
    // prompt leaves `kill-session` by hand as the only recovery.
    const { sessionName, exists, live } = await this.resolveLaunchPane(worktreeId, worktreePath, instanceId, {
      logger,
      liveAction: 'command-code-session-exists',
      relaunchAction: 'command-code-session-relaunch',
    });
    if (live) return;

    // Issue #4939: under UAT isolation, the path the install check found, and no other.
    const executablePath = confirmedLaunchExecutable(this.id, this.command, checked);

    // Issue #2251, seam S8: fence this instance's structured events off from the
    // process that used to hold the same (worktree, tool, instance) key. On the
    // creation path and on #2070's relaunch path — the reuse branch above has
    // already returned — and before the pane exists, so there is no window in
    // which a live pane is judged against a stale generation. Bumped even if the
    // launch below then fails: falling back to the screen scraper is always safe
    // and trusting a dead session's events is not.
    beginAgentSession({ worktreeId, cliToolId: COMMAND_CODE_CLI_TOOL_ID, instanceId });

    // Issue #3006: from here until a readiness probe sees the composer, a send
    // that cannot find it is reporting a slow start, not a wedged session.
    this.composerPendingSince.set(sessionName, Date.now());

    try {
      if (!exists) {
        // Inline-rendered, so the pane keeps scrollback; depth comes from the
        // shared TMUX_HISTORY_LIMIT default (Issue #1624).
        await this.createLaunchPane(sessionName, worktreePath);
      }

      // Issue #3981: in one writer's turn of the input lock; the readiness
      // wait below stays outside it.
      const launchCommand = buildCommandCodeLaunchCommand({
        target: { worktreeId, cliToolId: COMMAND_CODE_CLI_TOOL_ID, instanceId },
        executablePath,
        worktreePath,
      });
      await this.typeLaunchLines(sessionName, [withLaunchScreenCleared(launchCommand)]);

      await new Promise((resolve) => setTimeout(resolve, COMMAND_CODE_INIT_WAIT_MS));

      await this.waitForReady(sessionName);

      logger.info('started-command-code-session');
    } catch (error: unknown) {
      // Issue #4534 (INV-catch-after): the start is over, refused or not.
      this.composerPendingSince.delete(sessionName);
      rethrowFenceRefusal(error);
      throw new Error(`Failed to start Command Code session: ${getErrorMessage(error)}`);
    }
  }

  /**
   * Poll until the composer block is drawn.
   *
   * No dialog is answered here: `--trust` and `--skip-onboarding` are what
   * remove the two startup dialogs Command Code has, so a launch that still
   * parks on one is a launch whose flags did not take effect — and blind-firing
   * Enter at an unmeasured dialog is how #1928 describes an Auto-Yes accident.
   * A timeout logs and returns; the send path's own wait is what refuses.
   */
  private async waitForReady(sessionName: string): Promise<void> {
    for (let i = 0; i < COMMAND_CODE_INIT_MAX_ATTEMPTS; i++) {
      try {
        const rawOutput = await capturePane(sessionName, COMMAND_CODE_READINESS_CAPTURE_LINES);
        if (isCommandCodeReady(rawOutput)) {
          this.composerPendingSince.delete(sessionName);
          logger.info('command-code-prompt-detected');
          return;
        }
      } catch {
        // Capture may fail during initialization - continue polling
      }
      await new Promise((resolve) => setTimeout(resolve, COMMAND_CODE_POLL_INTERVAL_MS));
    }
    logger.info('command-code-prompt-detection-timeout');
  }

  /**
   * Wait for the composer before sending a message.
   * Mirrors CodexTool.waitForPrompt: throws on timeout so a failed readiness
   * check STOPS the send rather than typing into a non-ready TUI.
   *
   * Issue #3006: when the session was launched by this server and its composer
   * has not been seen once since — the cold start of a dispatch — the timeout
   * is a {@link SessionStartTimeoutError} (`SESSION_STARTING`, 503 at the send
   * route), the same answer claude gives for a start that is merely slow. A
   * session that HAS shown its composer keeps the plain `prompt not ready`
   * error: it is up, and something on screen is in the way.
   *
   * @throws SessionStartTimeoutError when a just-launched session's composer
   *   has still not appeared
   * @throws Error ({@link commandCodePlanReviewSendMessage}) at once when
   *   the plan review overlay is on screen (Issue #3125)
   * @throws Error when the composer is not detected within the timeout
   */
  private async waitForPrompt(sessionName: string, worktreeId: string, instanceId?: string): Promise<void> {
    const startTime = Date.now();
    const pollInterval = 500;
    let planReviewPolls = 0;
    let lastOutput: string | null = null;
    while (Date.now() - startTime < COMMAND_CODE_PROMPT_WAIT_TIMEOUT_MS) {
      let planReviewUp = false;
      try {
        const rawOutput = await capturePane(sessionName, COMMAND_CODE_READINESS_CAPTURE_LINES);
        lastOutput = rawOutput;
        // Read first: a focused action row (`❯ Approve  ctrl+a`) is a `❯` row.
        planReviewUp = readCommandCodePlanReviewState(rawOutput) !== null;
        if (!planReviewUp && isCommandCodeReady(rawOutput)) {
          this.composerPendingSince.delete(sessionName);
          return;
        }
      } catch {
        // Capture may fail - continue polling
        lastOutput = null;
      }
      // Issue #3125: no composer comes back until a human answers the review.
      // Two polls in a row, because the frame redrawn just after `Esc` can
      // still carry the footer (`after-cancel-partial-redraw.txt`, #2763).
      planReviewPolls = planReviewUp ? planReviewPolls + 1 : 0;
      if (planReviewPolls >= 2) {
        logger.info('command-code-plan-review-blocks-send', { sessionName });
        throw Object.assign(new Error(commandCodePlanReviewSendMessage(worktreeId, instanceId)), {
          code: PLAN_REVIEW_SEND_REFUSED_CODE,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
    const launchedAt = this.composerPendingSince.get(sessionName);
    if (launchedAt !== undefined) {
      const sinceLaunchMs = Date.now() - launchedAt;
      if (sinceLaunchMs <= COMMAND_CODE_STARTING_WINDOW_MS) {
        logger.info('command-code-session-still-starting', { sessionName, sinceLaunchMs });
        throw new SessionStartTimeoutError(this.name, sessionName, sinceLaunchMs);
      }
      // Too long since the launch to call it slow; report it as not ready.
      this.composerPendingSince.delete(sessionName);
    }
    logger.info('command-code-prompt-not-ready');
    throw new Error(
      `Command Code prompt not ready: timed out waiting for the composer before sending (${describeCommandCodePaneHold(lastOutput)})`
    );
  }

  /**
   * Send a message to the Command Code session.
   *
   * @param worktreeId - Worktree ID
   * @param message - Message to send
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   */
  async sendMessage(worktreeId: string, message: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);

    // Issue #2070: the pane exists, but does the AGENT? Relaunches into the same
    // pane when the tool is gone; costs one `capture-pane` when it is not.
    await this.requireSession('Command Code', worktreeId, instanceId, { relaunch: true });

    try {
      await this.waitForPrompt(sessionName, worktreeId, instanceId);

      // Issue #1471: body/Enter separation + read-back submit verification.
      await sendMessageWithSubmitVerification({
        sessionName,
        message,
        cliToolId: 'command-code',
        composer: this.describeComposer(),
      });

      // Required so the poller re-reads instead of answering from the 5s cache.
      invalidateCache(sessionName);

      logger.info('sent-message-to-command-code-session');
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      // Issue #3006: passed through unwrapped so its `code` reaches the route.
      if (isSessionStartTimeoutError(error)) throw error;
      // Issue #4031: the cause keeps a failed `load-buffer`'s code (`classifySendFailure`).
      const wrapped = new Error(`Failed to send message to Command Code: ${getErrorMessage(error)}`, { cause: error });
      // Issue #3772: the plan review refusal comes before the body; keep its code.
      if ((error as { code?: unknown } | null)?.code === PLAN_REVIEW_SEND_REFUSED_CODE) {
        throw Object.assign(wrapped, { code: PLAN_REVIEW_SEND_REFUSED_CODE });
      }
      throw wrapped;
    }
  }

  /**
   * Kill the Command Code session.
   *
   * `/exit` typed and submitted as SEPARATE tmux commands, the shape #1905
   * settled on for opencode: `/` opens Command Code's slash-command menu, and a
   * `C-m` arriving inside the same `send-keys` is consumed by that menu rather
   * than by the composer. Measured on 1.40.1 — the separated form exits the
   * agent and drops the pane back to its shell.
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   */
  async killSession(worktreeId: string, instanceId?: string): Promise<void> {
    await this.requestExitAndKill(worktreeId, instanceId, {
      logger,
      stoppedAction: 'stopped-command-code-session',
      requestExit: async (sessionName) => {
        await sendKeys(sessionName, COMMAND_CODE_EXIT_COMMAND, false);
        await new Promise((resolve) => setTimeout(resolve, TUI_TEXT_INPUT_WAIT_MS));
        await sendSpecialKeys(sessionName, ['Enter']);
        await new Promise((resolve) => setTimeout(resolve, TUI_EXIT_WAIT_MS));
      },
      afterKill: (sessionName) => {
        this.composerPendingSince.delete(sessionName);

        // So a later session reusing the name starts clean.
        invalidateCache(sessionName);
      },
    });
  }
}
