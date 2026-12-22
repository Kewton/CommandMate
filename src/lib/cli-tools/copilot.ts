/**
 * Copilot CLI tool implementation
 * Issue #545: Provides integration with GitHub Copilot CLI
 *
 * Copilot CLI is a standalone executable (`brew install copilot-cli`,
 * `npm i -g @github/copilot`), NOT a gh extension — the `gh-copilot` extension
 * this module was written against is a different, retired product, and `gh`'s
 * own `copilot` command is a preview wrapper that *downloads* the standalone
 * binary when `PATH` has none. So the base command is `copilot` and `gh copilot`
 * is only the fallback for a machine whose copy gh downloaded for itself
 * (Issue #1907).
 *
 * isInstalled() is overridden to require positive evidence — an executable that
 * answers `--version` — rather than the absence of an error from a help screen.
 * See `./copilot-executable`, which also keeps execFile (not exec) for security
 * [SEC4-001].
 */

import { BaseCLITool } from './base';
import { confirmedLaunchExecutable } from './launch-executable';
import { enterSendLayer, rethrowFenceRefusal } from '../session/terminal-fence';
import type { CLIToolType } from './types';
import {
  sendKeys,
  sendSpecialKey,
  sendSpecialKeys,
  capturePane,
} from '../tmux/tmux';
import { sendMessageWithSubmitVerification, type InputReadiness } from './submit-verified-sender';
import { assertAgentInForeground, recheckComposerBeforeInput } from '@/lib/session/composer-clear';
import { AGENT_NOT_IN_FOREGROUND_CODE, INPUT_RECHECK_PROMPT_WAITING_CODE } from '@/lib/session/send-attempt-types';
import { PROMPT_WAIT_DIALOG_CONFIRM_MS, createDialogConfirmation, readBeforeDeadline } from './prompt-wait-dialog';
import { invalidateCache } from '../tmux/tmux-capture-cache';
import { detectSessionStatus } from '../detection/status-detector';
import {
  COPILOT_PROMPT_PATTERN,
  isCopilotSelectionFrame,
  COPILOT_SEPARATOR_PATTERN,
  COPILOT_FOLDER_TRUST_ANSWER_KEY,
  isCopilotFolderTrustDialog,
  readCopilotStatusBar,
  stripAnsi,
} from '../detection/cli-patterns';
import { resolveCopilotExecutable } from './copilot-executable';
import type { CopilotExecutable } from './copilot-executable';
import {
  COPILOT_TEXT_INPUT_DELAY_MS,
  COPILOT_SEND_ENTER_DELAY_MS,
  COPILOT_MODEL_SWITCH_TIMEOUT_MS,
} from '@/config/copilot-constants';
import { TUI_INTERRUPT_SETTLE_MS, COPILOT_EXIT_WAIT_MS } from '@/config/cli-tool-timing-config';
import {
  beginAgentSession,
  buildAgentLaunchCommandLine,
} from '@/lib/session/agent-session-lifecycle';
import { COPILOT_LAUNCH_COMMAND } from '@/lib/hooks/sources/copilot/hook-settings';
import { COPILOT_CLI_TOOL_ID } from '@/lib/hooks/sources/copilot/tool-id';
import { getErrorMessage } from '@/lib/errors';
import { createLogger } from '@/lib/logger';
import { newLaunchAnswerSkips, noteLaunchAnswerSkipped, type LaunchAnswerSkips } from './launch-answer-skips';
import { missingToolError } from './install-hints';
import { beginLaunchWindow, endLaunchWindow, recordLaunchDialogPress } from './launch-window';
import { withLaunchScreenCleared } from '@/lib/session/launch-screen';
import {
  answerUnderInstanceInputLock,
  instanceInputAnswerSkipLife,
  instanceInputReadMark,
  leaveCarriedPasteMark,
  noteInputStart,
  waitOutCarriedPasteMark,
  withInstanceInputLock,
  type InstanceInputTicket,
} from '@/lib/session/instance-input-lock';

const logger = createLogger('cli-tools/copilot');

/** Interval for polling prompt detection */
const COPILOT_POLL_INTERVAL_MS = 1000;

/** Max attempts for initialization polling (30 * 1000ms = 30s total window) */
const COPILOT_INIT_MAX_ATTEMPTS = 30;

/** Timeout for waiting for prompt before sending a message */
const COPILOT_PROMPT_WAIT_TIMEOUT_MS = 15000;

/**
 * How long a dialog has to stay up in {@link CopilotTool.waitForPrompt} before
 * the wait gives up on it (Issue #4067), on {@link PROMPT_WAIT_DIALOG_CONFIRM_READS}
 * reads in a row.
 *
 * A dialog waits for a person, so waiting out the 15 s (or `/model`'s 30 s)
 * window behind it only delays the refusal — and the picker and `/model` wait
 * holding the instance's input lock, so Auto-Yes and other writers wait too.
 * Both thresholds must hold, so a frame caught mid-paint that reads as a
 * dialog once does not refuse a send. The count is shared with opencode's and
 * vibe-local's waits (Issue #4084, {@link createDialogConfirmation}).
 */
export const COPILOT_DIALOG_CONFIRM_MS = PROMPT_WAIT_DIALOG_CONFIRM_MS;

/**
 * Copilot CLI slash commands that open a picker.
 *
 * Sending one is not like sending a message: the picker takes the composer
 * away, so anything typed afterwards lands in the picker's own search field and
 * any stray Enter/`n`/`x` is a keystroke the picker acts on. (Measured while
 * capturing the frames for Issue #1895: text sent into an open `/session`
 * picker created a session. `/session` is also the one picker `esc` does not
 * close.) That is why this branch sends the command, waits for positive
 * evidence that the picker is up, and then stops.
 *
 * All eleven commands #1913 measured on 1.0.80 are listed. The set was
 * `model`/`agent`/`theme`, and the note left in its place said to widen it "once
 * the pattern actually matches 1.0.80 frames" -- which is what Issue #1895 did:
 * {@link isCopilotSelectionFrame} matches all eleven of the live frames in
 * `tests/unit/lib/detection/fixtures/copilot-picker-1895/`, so the wait now
 * returns on evidence in ~300ms instead of expiring at 5s. Widening was cheap
 * only because of that; each entry still buys a wait, so this stays the eleven
 * that were opened and captured rather than a guess about the rest of the
 * catalogue.
 *
 * Issue #1906 is what made any of it live. Until then `send-user-message.ts` and
 * the terminal route both bypassed this method with a raw `sendKeys` + delayed
 * Enter, so this branch — and `waitForPrompt`'s folder-trust answer (#1886) —
 * were unreachable in production. Both bypasses are gone; every path that types
 * a message at copilot comes through here.
 */
const SELECTION_LIST_COMMANDS = new Set([
  'model',
  'agent',
  'theme',
  'permissions',
  'skills',
  'mcp',
  'settings',
  'statusline',
  'subagents',
  'resume',
  'session',
]);

/**
 * The composer row, matched one line at a time (Issue #1907).
 *
 * `COPILOT_PROMPT_PATTERN` is written for whole frames, where its `\s` can match
 * the newline that follows a bare `❯`; against a single line there is nothing
 * after the glyph for it to match. Anchored at column 0, which is where copilot
 * draws the composer and where it draws nothing else — while a dialog is up the
 * row is removed from the frame entirely (Issue #1886).
 */
const COPILOT_COMPOSER_ROW_PATTERN = /^[>❯](?:\s|$)/;

/**
 * The TUI command that ends a Copilot session (Issue #1905).
 *
 * Copilot 1.0.80 accepts several spellings — `/exit`, `Ctrl+C` twice and
 * `Ctrl+D` all end the process, and a bare `exit` submitted from the composer
 * does too (measured; the Issue's premise that it merely becomes a chat message
 * is wrong for this version). The slash form is the documented one and the only
 * one that cannot be mistaken for a prompt, so it is what is sent.
 */
export const COPILOT_EXIT_COMMAND = '/exit';

/** How often the pane is read while waiting for `/model`'s answer (Issue #2623). */
const COPILOT_MODEL_SWITCH_POLL_MS = 250;

/**
 * copilot's start-up row (Issue #2623).
 *
 * Measured on copilot 1.0.85 at the production 200x1000 geometry
 * (`tests/fixtures/copilot-model-switch-2623.ts`). The composer — `❯` between
 * two full-width rules — is on screen ~2.5 s after launch, but the row under it
 * is not the status bar yet: it reads ` ● Loading: 6 hooks, 16 skills, 1 MCP
 * server` (the glyph spins) for another 3–4.5 s, and only then becomes
 * `← open sidebar · / commands · ? help · tab next tab`.
 *
 * Keys sent inside that window are drawn only once loading ends, and a line
 * submitted there is not reliably run. All on a fresh launch:
 *
 *  - `/model <id>` and then the body 0.3 s later — the sequence `send --model`
 *    produced: the `/model` line was held and ran when loading ended, the body
 *    never ran. 4 of 4 (three through this module as it was, one of them with
 *    an unsupported id; one with raw keys): three times it stayed in the
 *    composer, once it was simply gone, as in the Issue's report (that run had
 *    hooks wired, and neither `UserPromptSubmit` nor `Stop` fired);
 *  - the body alone: sent through this module while the row read
 *    `Loading: 16 skills`, it ran; typed with raw keys the moment the composer
 *    appeared and submitted 0.1 s later (the row still a bare `Loading:`), it
 *    stayed in the composer until a later Enter, sent by hand once loading had
 *    ended;
 *  - `/model`, then the body only once the switch row AND the idle status bar
 *    were on screen: the turn ran and answered every time, and in the run with
 *    hooks wired `UserPromptSubmit` and `Stop` both fired.
 *
 * The raw-key runs also show why the read-back after Enter did not catch it:
 * the pane still drew an EMPTY composer 90 ms after the Enter and the body
 * appeared ~0.7 s after it, so a 200 ms read-back reads `submitted`.
 *
 * `MCP Servers reloaded: 1 server connected`, which the Issue suspected, is not
 * it. It is printed once per launch, 2–6 s after loading ends, whether or not
 * `/model` was sent; a body typed one key at a time over the 5 s before it
 * arrived intact, and a turn submitted 3 s before it ran through it.
 */
const COPILOT_LOADING_ROW_PATTERN = /^\s*\S\s+Loading:/;

/**
 * Whether copilot is still on its start-up row (Issue #2623).
 *
 * Reads the bottom non-blank row only — where the status bar goes — for the
 * same reason as `readCopilotStatusBar`: a `Loading:` a reply happened to print
 * higher up must not hold a send.
 *
 * @param lines - Frame rows, ANSI already stripped, in pane order
 */
export function isCopilotStartupLoading(lines: readonly string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === '') continue;
    return COPILOT_LOADING_ROW_PATTERN.test(lines[i]);
  }
  return false;
}

/**
 * The rows `/model <id>` has printed so far for one model id (Issue #2623).
 *
 * `switched` counts both success forms, `rejected` keeps the refusal rows
 * themselves so the caller can quote copilot's own words.
 */
export interface CopilotModelSwitchOutcomes {
  switched: number;
  rejected: string[];
}

/** What `/model <id>` has done, judged against the frame from before it was sent. */
export type CopilotModelSwitchVerdict =
  | { kind: 'switched' }
  | { kind: 'rejected'; reason: string }
  | { kind: 'pending' };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Count what copilot has printed in answer to `/model <modelName>`
 * (Issue #2623).
 *
 * The argument form never opens a picker (#1895); it prints one row into the
 * transcript. The spellings, all measured on 1.0.85:
 *
 *   ● Model changed from gpt-5.6-terra (xhigh) to claude-sonnet-5 (medium) for this session
 *   ● Switched model to: gpt-5.6-terra                (already on that model)
 *   ✗ Model "claude-opus-4.6" is unsupported.         (not a model id)
 *   ✗ Model "claude-opus-5" is unavailable.           (a model the plan does not include)
 *
 * The refusal rows are followed by the lists of valid ids (`   - "claude-sonnet-5"`),
 * so every pattern is anchored at the row's own bullet and the id is matched
 * whole — `gpt-5` must not count a switch to `gpt-5-mini`. 1.0.80 printed the
 * same success row with `. Use /config to set default` on the end, which the
 * lookahead still accepts.
 *
 * Counted rather than tested for presence because the pane keeps every earlier
 * answer: a second `--model` send for the same id must wait for a NEW row.
 *
 * @param output - Pane capture; ANSI is stripped here
 * @param modelName - The id that was (or is about to be) sent
 */
export function readCopilotModelSwitchOutcomes(output: string, modelName: string): CopilotModelSwitchOutcomes {
  const id = escapeRegExp(modelName);
  const switchedRows = [
    new RegExp(`^\\s*●\\s+Model changed from .+ to ${id}(?=\\s|$)`),
    new RegExp(`^\\s*●\\s+Switched model to:\\s*${id}\\s*$`),
  ];
  const rejectedRow = new RegExp(`^\\s*✗\\s+Model "${id}" is \\S`);

  const outcomes: CopilotModelSwitchOutcomes = { switched: 0, rejected: [] };
  for (const line of stripAnsi(output).split('\n')) {
    if (switchedRows.some((pattern) => pattern.test(line))) {
      outcomes.switched++;
    } else if (rejectedRow.test(line)) {
      outcomes.rejected.push(line.trim().replace(/^✗\s+/, ''));
    }
  }
  return outcomes;
}

/**
 * Has `/model <modelName>` answered since `before` was read? (Issue #2623)
 *
 * A refusal wins over a success: the two cannot both be new, and if a frame
 * ever claimed they were, sending the body to a model nobody confirmed is the
 * outcome to avoid.
 */
export function judgeCopilotModelSwitch(
  before: CopilotModelSwitchOutcomes,
  output: string,
  modelName: string
): CopilotModelSwitchVerdict {
  const after = readCopilotModelSwitchOutcomes(output, modelName);
  if (after.rejected.length > before.rejected.length) {
    return { kind: 'rejected', reason: after.rejected[after.rejected.length - 1] };
  }
  if (after.switched > before.switched) {
    return { kind: 'switched' };
  }
  return { kind: 'pending' };
}

/** The pane's bottom non-blank row, squeezed, for an error message a person reads. */
/**
 * Throw unless `ticket` still owns the composer (Issue #3945): right before a
 * key this module types itself, so a send whose session was replaced while it
 * waited cannot type into the new one.
 */
function assertCopilotInputOwner(ticket: InstanceInputTicket, step: string): void {
  if (ticket.isCurrent()) return;
  throw new Error(
    `Session ${ticket.sessionName} was handed to another writer before ${step}; input lock lost, nothing was typed (Issue #3945).`
  );
}

/**
 * Type `text` + Enter as the composer's owner. A failure that may have put part
 * of it on the pane (anything but a `send-keys` tmux never started,
 * `TmuxSendError.delivery`) leaves the carried paste mark, as the shared
 * sender's typed body does (review-2): the next send waits out what may still
 * be drawn.
 */
async function typeLeavingMarkOnFailure(sessionName: string, text: string, ticket: InstanceInputTicket): Promise<void> {
  try {
    await sendKeys(sessionName, text, true);
  } catch (error: unknown) {
    if ((error as { delivery?: unknown } | null)?.delivery !== 'not-started') leaveCarriedPasteMark(ticket);
    throw error;
  }
}

function describeBottomRow(output: string): string {
  const lines = stripAnsi(output).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = lines[i].trim().replace(/\s{2,}/g, '  ');
    if (row === '') continue;
    return JSON.stringify(row.length > 80 ? `${row.slice(0, 80)}…` : row);
  }
  return 'an empty pane';
}

/**
 * What held the pane when the wait for the composer ran out (Issue #4161), for the
 * refusal `send` reports. Names the screen only: nothing captured goes into it, and
 * `classifySendFailure` reads the result (see the refusals below).
 *
 * A dialog does not get here: the re-read before each refusal answers `prompt-waiting`.
 *
 * @param output - The last capture with ANSI stripped; empty when the last read failed
 */
function describeCopilotPaneHold(output: string): string {
  if (output === '') return 'the pane could not be read';
  return 'no composer on the pane: copilot may still be starting';
}

/**
 * What {@link CopilotTool.waitForPrompt} waits for (Issue #2623).
 *
 *   composer - the composer is drawn and copilot is past its start-up row.
 *              Holds for a running turn too: copilot keeps the composer up
 *              while it works, and that is what a plain send has always
 *              accepted.
 *   idle     - the same, and the status bar says no turn is running and the
 *              composer is empty (`/ commands · ? help`; a composer holding
 *              text shows `@ files · # issues` instead).
 */
type CopilotPromptReadiness = 'composer' | 'idle';

/**
 * Re-read the pane and throw `recheckComposerBeforeInput`'s `prompt-waiting`
 * refusal when a dialog is open (Issue #4040). Any other outcome — no dialog,
 * or a re-read that failed — returns, so the caller's own refusal stands.
 */
async function rethrowIfDialogOpen(sessionName: string): Promise<void> {
  try {
    await recheckComposerBeforeInput(sessionName, 'copilot');
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code;
    // Issue #4300: an exited agent never shows the composer, so the wait ends not-ready;
    // keep `agent-not-in-foreground` rather than the wait's own `prompt-not-ready`.
    if (code === INPUT_RECHECK_PROMPT_WAITING_CODE || code === AGENT_NOT_IN_FOREGROUND_CODE) throw error;
  }
}

/**
 * Refuse as `prompt-waiting` after {@link CopilotTool.waitForPrompt} saw a
 * dialog stay up for {@link COPILOT_DIALOG_CONFIRM_MS} (Issue #4067), with the
 * re-check's `code` and the wording `classifySendFailure` reads as
 * `prompt-waiting`. Nothing has been typed.
 *
 * Refused on the wait's own reads, without reading the pane once more: those
 * reads already confirmed the dialog, and another capture (tmux's own time-out
 * is 5 s) would keep the picker and `/model` holding the instance's input lock
 * past the confirmation time (review of #4067).
 */
function refuseConfirmedDialog(sessionName: string): never {
  logger.warn('input-recheck-prompt-waiting', { sessionName, cliToolId: 'copilot', confirmedMs: COPILOT_DIALOG_CONFIRM_MS });
  throw Object.assign(
    new Error(
      `A prompt dialog stayed open in session ${sessionName} for ${COPILOT_DIALOG_CONFIRM_MS}ms ` +
        'while the copilot composer was awaited (re-checked under the input lock); nothing was typed (Issue #4067).'
    ),
    { code: INPUT_RECHECK_PROMPT_WAITING_CODE }
  );
}

/**
 * Copilot CLI tool implementation
 * Manages GitHub Copilot interactive sessions using tmux
 *
 * command = 'copilot': the standalone executable, which is what both supported
 * installers put on PATH. It used to be `gh`, from the days when copilot was the
 * `gh-copilot` extension (Issue #1907).
 *
 * isInstalled() overrides BaseCLITool because `which copilot` is not enough
 * evidence on its own and because gh's downloaded copy is deliberately off PATH.
 * [DR1-004][SEC4-001]
 */
export class CopilotTool extends BaseCLITool {
  readonly id: CLIToolType = 'copilot';
  readonly name = 'Copilot';
  readonly command = 'copilot';

  /**
   * Check if GitHub Copilot CLI is available.
   *
   * Issue #1907: this used to be `gh --version` followed by `gh copilot --help`,
   * both of which exit 0 on a machine with no copilot at all — `copilot` is a
   * preview command built into gh, and its help says it will *download* the CLI
   * if none is installed. The badge was wrong and, worse, `startSession` then
   * typed `gh copilot` into the pane and the download ran there.
   *
   * Delegates to {@link resolveCopilotExecutable}, which answers with positive
   * evidence only: an executable file that exits 0 on `--version` and prints a
   * version string.
   *
   * @returns True when a copilot executable was found and answered
   */
  async isInstalled(): Promise<boolean> {
    return (await resolveCopilotExecutable()) !== null;
  }

  /**
   * The command line that starts the resolved copilot in a pane.
   *
   * `PATH` first (Issue #1907). `gh copilot` is reached only for a copy gh
   * downloaded for itself: it is not on PATH by design, and gh prefers PATH, so
   * gh runs exactly the file that was probed. Because the probe already proved
   * that file exists, this branch cannot trigger gh's download either.
   *
   * Under UAT isolation a copilot on `PATH` is named by the path that was probed
   * (Issue #4939); the `gh copilot` branch is the same in every mode.
   */
  private launchExecutable(resolved: CopilotExecutable): string {
    if (resolved.source !== 'path') return COPILOT_LAUNCH_COMMAND;
    return confirmedLaunchExecutable(this.id, this.command, resolved.path);
  }

  /**
   * Start a new Copilot session for a worktree
   * Launches copilot in interactive mode within tmux
   *
   * @param worktreeId - Worktree ID
   * @param worktreePath - Worktree path
   */
  protected async launchSession(worktreeId: string, worktreePath: string, instanceId?: string): Promise<void> {
    // Issue #1907: resolved once, and the same resolution decides both whether to
    // start at all and what to type. Asking `isInstalled()` and then launching a
    // hardcoded command is how `gh copilot` came to be sent to machines that had
    // no copilot: the answer and the action have to come from one measurement.
    const resolved = await resolveCopilotExecutable();
    if (!resolved) {
      throw missingToolError(this);
    }

    const { sessionName, exists, live } = await this.resolveLaunchPane(worktreeId, worktreePath, instanceId, {
      logger,
      liveAction: 'copilot-session-exists',
      relaunchAction: 'copilot-session-relaunch',
    });
    if (live) return;

    // Issue #4939: outside the try, so a refusal is thrown as the refusal it is.
    const executablePath = this.launchExecutable(resolved);

    // Issue #1761: fence this session off from the previous copilot process's
    // events. The state is keyed by (worktree, tool, instance), a key the new
    // session reuses verbatim, so without this the old process's last
    // `user_prompt_submit` reads as the new one's and a session publishes
    // `running` before anybody has typed into it (#1723).
    //
    // Creation path only — the reuse branch above has already returned — and
    // before the pane exists, so no live pane is ever judged against a stale
    // generation. Outside the try, so a launch that then fails is still fenced:
    // falling back to the scraper is always safe, trusting a dead session's
    // events is not.
    //
    // Issue #2070: reached on the RELAUNCH path too — the pane is the same one,
    // but the process is not, and the dead process's events must not be read as
    // the new one's.
    beginAgentSession({ worktreeId, cliToolId: COPILOT_CLI_TOOL_ID, instanceId });

    try {
      // Issue #1761: hand this session its hook configuration, so structured
      // lifecycle events and Auto-Yes adjudication exist without the operator
      // having edited ~/.copilot/settings.json by hand.
      //
      // The returned command is the resolved executable with two environment
      // assignments in front of it. Copilot's config is one file for the whole
      // machine, so unlike Claude's `--settings` it cannot carry the correlation
      // keys — they ride in the environment and the hook reads them when it
      // fires. See `lib/hooks/sources/copilot/hook-settings`.
      //
      // Fails open in every branch: with `CM_AGENT_HOOKS_INJECT=0`, or with a
      // settings file that cannot be read or written, this is the bare launch
      // command and nothing else. The one exception is UAT isolation (Issue
      // #3391), where the plan throws instead — which is why it is built BEFORE
      // the tmux session: a refused launch must not leave an empty pane that
      // `isRunning()` reports as a started copilot.
      const launchCommand = buildAgentLaunchCommandLine({
        target: { worktreeId, cliToolId: COPILOT_CLI_TOOL_ID, instanceId },
        executablePath,
        worktreePath,
      });

      // Issue #2070: creation only. On the relaunch path the pane already
      // exists and holds the transcript of the process that died in it; the
      // launch command is re-sent into that same pane.
      if (!exists) {
        await this.createLaunchPane(sessionName, worktreePath);
      }

      // Issue #3790: from the launch line to the end of `waitForReady`, the
      // folder-trust dialog is this launch's to answer; the Auto-Yes poller
      // leaves it (`cli-tools/launch-window`).
      beginLaunchWindow(sessionName);
      try {
        // Start Copilot CLI in interactive mode. Issue #3981: in one writer's
        // turn of the input lock; the readiness wait below stays outside it.
        await this.typeLaunchLines(sessionName, [withLaunchScreenCleared(launchCommand)]);

        // Issue #1907: no blind sleep before this. The 4-second one that used to
        // sit here was a guess at how long copilot takes to paint (measured on
        // 1.0.80: banner at ~1.3 s, folder-trust dialog at ~2.5 s), and it was
        // load-bearing only because it hid the shell prompt from the first poll.
        // `waitForReady` now recognises copilot's own composer rather than any
        // `❯`, so it can start looking immediately and stop as soon as the pane is
        // really ready.
        await this.waitForReady(sessionName);
      } finally {
        endLaunchWindow(sessionName);
      }

      logger.info('started-copilot-session', {
        executableSource: resolved.source,
        version: resolved.version,
      });
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      const errorMessage = getErrorMessage(error);
      throw new Error(`Failed to start Copilot session: ${errorMessage}`);
    }
  }

  /**
   * Answer copilot's "Confirm folder trust" dialog when the pane is sitting on
   * it (Issue #1886).
   *
   * Sends the session-only option (`1. Yes`) and nothing else. Option 2 ("Yes,
   * and remember this folder for future sessions") writes `trustedFolders` into
   * `~/.copilot/config.json`, one file shared by every checkout on the machine,
   * so `isCopilotFolderTrustDialog` refuses the frame outright if the list is
   * ever reordered and `1` is no longer the session-only choice -- the same rule
   * that makes codex's launch decline its hooks-review dialog (Issue #1760):
   * CommandMate answers on the operator's behalf only where the answer does not
   * write the operator's config.
   *
   * `sendEnter=false` because 1.0.80 confirms on the digit alone (measured on a
   * live pane); a trailing Enter would land as an empty submit on the composer
   * that the dismissal reveals.
   *
   * The capture cache is dropped afterwards because the cached frame is now
   * wrong in a way that blocks work: a consumer reading the dialog frame reports
   * `waiting`, and the send guard refuses a `waiting` session for as long as
   * that entry lives.
   *
   * Issue #3952: the digit is typed as the composer's writer. A send that holds
   * the composer is waited out, and the dialog is read again after it: when it
   * is gone nothing is typed and false comes back, so the caller looks again on
   * its next poll. Inside the selection-list branch's lock it joins that lock.
   *
   * @param sessionName - tmux session name
   * @param output - ANSI-stripped pane capture
   * @param readMark - {@link instanceInputReadMark} taken before `output` was read
   * @param skips - The calling wait's record of answers that did not go out (Issue #4161)
   * @returns True when the dialog was found and answered
   */
  private async answerFolderTrustDialog(
    sessionName: string,
    output: string,
    readMark: number,
    skips: LaunchAnswerSkips
  ): Promise<boolean> {
    if (!isCopilotFolderTrustDialog(output)) {
      return false;
    }
    // Issue #4189: the session's life before the answer's await; a decline of an older life writes no record for the new one.
    const answerLife = instanceInputAnswerSkipLife(sessionName);
    const outcome = await answerUnderInstanceInputLock(
      sessionName,
      readMark,
      async () => isCopilotFolderTrustDialog(stripAnsi(await capturePane(sessionName, 50))),
      () => sendKeys(sessionName, COPILOT_FOLDER_TRUST_ANSWER_KEY, false),
      // Issue #4189: the lock's warn of a decline, once per streak in the calling wait.
      { repeatScope: skips }
    );
    if (!outcome.answered) {
      // Issue #4189: the session, so a decline after it was made again is a new one.
      noteLaunchAnswerSkipped(logger, skips, 'copilot-folder-trust-answer-skipped', { sessionName, reason: outcome.reason }, answerLife);
      return false;
    }
    recordLaunchDialogPress(sessionName);
    invalidateCache(sessionName);
    logger.info('copilot-folder-trust-answered');
    return true;
  }

  /**
   * Whether copilot's own composer is drawn on the pane (Issue #1907).
   *
   * `COPILOT_PROMPT_PATTERN` alone answers "is there a `❯` or `>` at column 0",
   * and a great many shell prompts are exactly that. That was harmless while a
   * fixed 4-second sleep stood between the launch keystroke and the first poll;
   * with the sleep gone, the very first capture is the shell echoing the launch
   * command, and on any `❯`-prefixed prompt (starship, pure, agnoster) it would
   * read as ready — the session would be declared started before copilot had
   * drawn anything, and the message would be typed into a booting TUI.
   *
   * So readiness needs a signal that belongs to copilot rather than to whoever
   * owns the pane. Measured on 1.0.80 at production geometry, copilot draws its
   * composer as three rows: a full-width rule, the `❯` row, another full-width
   * rule. Nothing else on the boot path has that shape — not the shell, not the
   * banner-only frame, and not the folder-trust dialog, whose option rows are
   * boxed and whose neighbours are dialog text (see
   * `tests/fixtures/copilot-launch-boot-1080.ts`).
   *
   * A false negative here is the pre-existing behaviour: the loop times out,
   * logs, and the launch continues. A false positive is a message typed into a
   * shell, so the check is deliberately the strict one.
   *
   * @param output - ANSI-stripped pane capture (box drawing still present)
   */
  private isComposerDrawn(output: string): boolean {
    const lines = output.split('\n');
    for (let i = 1; i < lines.length - 1; i++) {
      if (!COPILOT_COMPOSER_ROW_PATTERN.test(lines[i])) continue;
      if (
        COPILOT_SEPARATOR_PATTERN.test(lines[i - 1].trimEnd()) &&
        COPILOT_SEPARATOR_PATTERN.test(lines[i + 1].trimEnd())
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Wait for Copilot CLI to become ready (prompt visible).
   *
   * Readiness is asserted by seeing the composer, never by a dialog's absence:
   * copilot draws `❯` at column 0 and removes that row entirely while a dialog
   * is up, so a `COPILOT_PROMPT_PATTERN` match is a real input prompt and never
   * an option row. Do NOT feed this check a `stripBoxDrawing`ed frame -- that
   * turns the trust dialog's `│ ❯ 1. Yes` into `❯ 1. Yes` and the dialog starts
   * reading as ready (both halves are pinned in the Issue #1886 tests).
   *
   * Issue #1886: on an untrusted git repository copilot shows the folder-trust
   * dialog before anything else runs, and nothing in that frame matches the
   * composer -- so this loop used to burn its whole 30-second window and then
   * hand `sendMessage` a session still parked on the dialog. Answer it once and
   * keep polling for the composer on the normal cadence; no extra sleep, and the
   * one-shot guard means a frame that somehow still shows the dialog cannot draw
   * a second digit.
   *
   * Issue #1907 tightened "composer visible" from `COPILOT_PROMPT_PATTERN` to
   * {@link isComposerDrawn}, because with the launch path's blind sleep gone the
   * first frame this sees is the shell that has just echoed the launch command.
   * Both halves of the #1886 contract still hold: the boxed dialog has no `❯` at
   * column 0, and a `stripBoxDrawing`ed dialog's `❯ 1. Yes` has dialog text
   * either side of it rather than copilot's rules.
   */
  private async waitForReady(sessionName: string): Promise<void> {
    let trustDialogHandled = false;
    const answerSkips = newLaunchAnswerSkips();
    for (let i = 0; i < COPILOT_INIT_MAX_ATTEMPTS; i++) {
      try {
        const readMark = instanceInputReadMark();
        const rawOutput = await capturePane(sessionName, 50);
        const output = stripAnsi(rawOutput);

        // Check if copilot's own composer is on screen
        if (this.isComposerDrawn(output)) {
          logger.info('copilot-prompt-detected');
          return;
        }

        if (!trustDialogHandled && (await this.answerFolderTrustDialog(sessionName, output, readMark, answerSkips))) {
          trustDialogHandled = true;
        }
      } catch (error: unknown) {
        rethrowFenceRefusal(error);
        // Capture may fail during initialization - continue polling
      }
      await new Promise((resolve) => setTimeout(resolve, COPILOT_POLL_INTERVAL_MS));
    }
    logger.info('copilot-prompt-detection-timeout');
  }

  /**
   * Wait for Copilot prompt before sending a message.
   * Used by sendMessage to ensure Copilot is ready to accept input.
   *
   * Issue #1906 is the first change that lets a GUI/CLI send reach this wait, so
   * what it actually costs was measured (copilot 1.0.80, private tmux socket,
   * `tmux -L`):
   *
   * - **Composer on screen — idle or mid-response: ~0 ms.** copilot keeps drawing
   *   `❯` at column 0 while it is Working, the loop captures BEFORE its first
   *   sleep, and `COPILOT_PROMPT_PATTERN` matches immediately. A whole
   *   `sendMessage` measured 338 ms end to end, verification included.
   * - **Composer gone — a dialog is up: the full 15 s.** Measured against a
   *   session parked on copilot's own `Asked user …` question: until Issue #4040
   *   the send then went ahead, and the body was typed into the QUESTION's input
   *   line, which is single-line, so a four-line message arrived as
   *   `ping oneping twoping three…`. Now the window expiring refuses the send.
   *
   * That second case is #559's objection, and it is real — but it is not a
   * reason to skip this method, because skipping it is what produced the same
   * outcome in 0 ms instead of 15 s. The layer above refuses most dialogs
   * first: `sendUserMessage` and the terminal route both consult
   * `isPromptWaiting` (#1708/#1737), and the shared sender re-reads the pane
   * under the input lock (#3945).
   *
   * Issue #2623 adds a third case, measured on 1.0.85: **composer on screen,
   * copilot still starting — until loading ends (3–4.5 s).** The composer is drawn
   * before hooks, skills and MCP servers have loaded, and a line submitted then
   * is not reliably run (see {@link COPILOT_LOADING_ROW_PATTERN}). The `❯` alone
   * used to end this wait in 0 ms right there, which is how `send --model` on a
   * session it had just started typed a body that never ran.
   *
   * Timing out logs and returns `ready: false`; every caller reads it and types
   * nothing then — the normal send since Issue #4040 (it used to drop the result
   * and send anyway), the selection-list branch and {@link sendModelCommand}.
   *
   * Issue #4067: a dialog does not wait out the window. A frame the shared
   * sender's re-check would refuse (`detectSessionStatus().hasActivePrompt`,
   * {@link recheckComposerBeforeInput}) on {@link PROMPT_WAIT_DIALOG_CONFIRM_READS}
   * reads in a row spanning {@link COPILOT_DIALOG_CONFIRM_MS} returns
   * `ready: false, dialog: true`, and every caller refuses it as
   * `prompt-waiting`. Not counted: the folder-trust dialog (answered above,
   * #1886), and a frame with the composer drawn — `idle` waits through a
   * Working turn, which keeps `❯` on screen, and that is not a dialog.
   *
   * Issue #4084: no capture is waited for past `timeoutMs` ({@link readBeforeDeadline}):
   * one still running then, or one that answers after it, is not used.
   *
   * @param sessionName - tmux session name
   * @param timeoutMs - Optional timeout in ms (default: COPILOT_PROMPT_WAIT_TIMEOUT_MS)
   * @param until - What counts as ready (Issue #2623, default `composer`)
   * @returns Whether the pane got there, the last frame read (ANSI stripped),
   *   and whether it gave up on a dialog (Issue #4067)
   */
  private async waitForPrompt(
    sessionName: string,
    timeoutMs: number = COPILOT_PROMPT_WAIT_TIMEOUT_MS,
    until: CopilotPromptReadiness = 'composer'
  ): Promise<{ ready: boolean; output: string; dialog?: true }> {
    // Issue #4084: one deadline for the whole wait — a capture still running at
    // it is not waited for, and a frame it returns past it is not used.
    const deadline = Date.now() + timeoutMs;
    const pollInterval = 500;
    let trustDialogHandled = false;
    let output = '';
    // Issue #4161: the last read failed, so `output` says nothing about the pane now.
    let lastReadFailed = false;
    const answerSkips = newLaunchAnswerSkips();
    // Issue #4067: the current run of reads that showed a dialog (counted by
    // the helper opencode and vibe-local share, Issue #4084).
    const dialog = createDialogConfirmation();
    while (Date.now() < deadline) {
      try {
        const readMark = instanceInputReadMark();
        lastReadFailed = true;
        const rawOutput = await readBeforeDeadline(() => capturePane(sessionName, 50), deadline);
        if (rawOutput === null) break;
        lastReadFailed = false;
        output = stripAnsi(rawOutput);
        if (this.isReadyFor(until, output)) {
          return { ready: true, output };
        }
        // Issue #1886: `startSession` returns early for a session that already
        // exists, so a pane adopted from outside CommandMate -- or one whose
        // trust dialog nobody answered -- arrives here still sitting on it.
        // Until Issue #4040 the normal send went ahead on a timeout, which
        // typed the message body INTO the dialog; the body's digits are option
        // selections there, so a message containing `2` picks "Yes, and
        // remember this folder" and writes the operator's machine-global
        // ~/.copilot/config.json. The send now refuses instead, but answering
        // it here (as the launch path does) is what lets that send go through.
        if (!trustDialogHandled && (await this.answerFolderTrustDialog(sessionName, output, readMark, answerSkips))) {
          trustDialogHandled = true;
        }
        if (dialog.observe(this.isRefusableDialog(rawOutput, output))) {
          logger.info('copilot-prompt-wait-dialog', { until, reads: dialog.reads, bottomRow: describeBottomRow(output) });
          return { ready: false, output, dialog: true };
        }
      } catch (error: unknown) {
        rethrowFenceRefusal(error);
        // Capture may fail - continue polling. Not a dialog read: the run restarts.
        dialog.reset();
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollInterval, remaining)));
    }
    if (lastReadFailed) output = '';
    logger.info('copilot-prompt-not-detected', { until, bottomRow: describeBottomRow(output) });
    return { ready: false, output };
  }

  /**
   * The readiness test behind {@link waitForPrompt} (Issue #2623).
   *
   * `COPILOT_PROMPT_PATTERN` is still the composer test, unchanged: the
   * folder-trust dialog has no `❯` at column 0, so it keeps reading as not ready
   * (#1886). What is new is that the start-up row is never ready, and that
   * `idle` asks the status bar as well.
   *
   * @param until - What counts as ready
   * @param output - ANSI-stripped pane capture
   */
  /**
   * {@link isReadyFor}`('composer')` for the shared sender's read under the
   * input lock (Issue #4040). Not `idle`: copilot draws `❯` while Working and
   * takes a body then, as it always has.
   */
  private readonly inputReadiness: InputReadiness = {
    label: 'copilot',
    isReady: (frame: string) => this.isReadyFor('composer', stripAnsi(frame)),
  };

  /**
   * Whether {@link waitForPrompt} counts this frame towards giving up on a
   * dialog (Issue #4067): the shared sender's re-check would refuse it
   * (`hasActivePrompt`), it is not the folder-trust dialog `waitForPrompt`
   * answers itself (#1886), and no composer is drawn — a Working turn keeps
   * `❯` up and is waited through, not refused.
   *
   * @param rawOutput - The capture as read (ANSI allowed), for the detector
   * @param output - The same capture, ANSI stripped
   */
  private isRefusableDialog(rawOutput: string, output: string): boolean {
    if (isCopilotFolderTrustDialog(output)) return false;
    if (this.isReadyFor('composer', output)) return false;
    return detectSessionStatus(rawOutput, 'copilot').hasActivePrompt;
  }

  private isReadyFor(until: CopilotPromptReadiness, output: string): boolean {
    if (!COPILOT_PROMPT_PATTERN.test(output)) return false;
    const lines = output.split('\n');
    if (isCopilotStartupLoading(lines)) return false;
    return until === 'composer' || readCopilotStatusBar(lines) === 'idle';
  }

  /**
   * Extract slash command name from a message (e.g., "/model" → "model").
   * Returns null if the message is not a slash command.
   */
  private extractSlashCommand(message: string): string | null {
    const trimmed = message.trim();
    if (!trimmed.startsWith('/')) return null;
    const match = trimmed.match(/^\/(\S+)/);
    return match ? match[1] : null;
  }

  /**
   * Wait for the selection list to appear after sending a selection list command.
   * Polls the terminal output for {@link isCopilotSelectionFrame}.
   *
   * @returns true if selection list was detected, false if timed out
   */
  private async waitForSelectionList(sessionName: string): Promise<boolean> {
    const maxWaitMs = 5000;
    const pollInterval = 300;
    const startTime = Date.now();
    while (Date.now() - startTime < maxWaitMs) {
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
      try {
        // 50 rows is bottom-anchored (`-S -50 -E -`), which is the half of the
        // pane `isCopilotSelectionFrame` reads. Issue #1895.
        const rawOutput = await capturePane(sessionName, 50);
        const output = stripAnsi(rawOutput);
        if (isCopilotSelectionFrame(output.split('\n'))) {
          logger.info('copilot-selection-list-detected');
          return true;
        }
      } catch {
        // Capture may fail - continue polling
      }
    }
    logger.info('copilot-selection-list-not-detected-timeout');
    return false;
  }

  /**
   * Send a message to Copilot interactive session
   *
   * @param worktreeId - Worktree ID
   * @param message - Message to send
   */
  async sendMessage(worktreeId: string, message: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);

    // Issue #2070: the pane exists, but does the AGENT? An agent that quit,
    // updated itself or crashed leaves its tmux session behind, and the send
    // that followed used to sit in the readiness wait until it timed out —
    // leaving `kill-session` by hand as the only recovery. Relaunches into the
    // same pane when the tool is gone; costs one `capture-pane` when it is not.
    await this.requireSession('Copilot', worktreeId, instanceId, { relaunch: true });

    try {
      // Check if this is a slash command that triggers a selection list
      const slashCmd = this.extractSlashCommand(message);
      if (slashCmd && SELECTION_LIST_COMMANDS.has(slashCmd)) {
        // For selection list commands: send text + Enter, then wait for
        // the selection list to appear. Do NOT send additional input after.
        //
        // Issue #3945: this types into the composer without the shared sender,
        // so it takes the instance's input lock itself — from the readiness
        // read (fresh, under the lock) to the picker that answers it — and
        // waits out a carried paste mark first, as a normal send does.
        await withInstanceInputLock(sessionName, async (ticket) => {
          await waitOutCarriedPasteMark(ticket);
          // review-2: a composer that never came up (a dialog, an unreadable
          // pane, a time-out) is not typed into. The shared sender's re-check
          // then refuses on the same terms right before the keys: a dialog is
          // `prompt-waiting`, a pane that cannot be read `recheck-failed`.
          const prompt = await this.waitForPrompt(sessionName);
          // Issue #4067: a dialog that stayed up is refused at once — the lock
          // is not held for the rest of the window behind it.
          if (prompt.dialog) refuseConfirmedDialog(sessionName);
          await recheckComposerBeforeInput(sessionName, 'copilot');
          if (!prompt.ready) {
            // review-3: neither the request nor the pane goes into the message.
            // `classifySendFailure` reads the wording, and its "may have been
            // typed" rules come first — a body or a screen saying `submit could
            // not be confirmed` would turn this refusal into `indeterminate`.
            logger.warn('copilot-selection-list-not-sent:prompt-not-ready', {
              command: slashCmd,
              bottomRow: describeBottomRow(prompt.output),
            });
            throw new Error(
              `copilot prompt not ready within ${COPILOT_PROMPT_WAIT_TIMEOUT_MS}ms, ` +
                `so the selection-list command was not sent; nothing was typed (${describeCopilotPaneHold(prompt.output)})`
            );
          }
          assertCopilotInputOwner(ticket, 'the selection-list command');
          // Issue #3953: the send's stamp, as the shared sender takes it.
          noteInputStart();
          await typeLeavingMarkOnFailure(sessionName, message, ticket);
          await this.waitForSelectionList(sessionName);
        });
        invalidateCache(sessionName);
        logger.info('sent-selection-list-command-to-copilot', { command: slashCmd });
        return;
      }

      // Verify Copilot is at prompt state before sending. Issue #4040: a
      // composer that never came up is not typed into — refused as the
      // selection-list branch refuses (review-3: neither the body nor the pane
      // goes into the message, which `classifySendFailure` reads).
      const prompt = await this.waitForPrompt(sessionName);
      if (!prompt.ready) {
        // Issue #4067: the wait gave up on a dialog after its confirmation time
        // rather than the whole 15 s window.
        if (prompt.dialog) refuseConfirmedDialog(sessionName);
        // A dialog that opened during the wait and is still up is refused as
        // the shared sender's re-check refuses it — `prompt-waiting` (409
        // PROMPT_WAITING), not `prompt-not-ready`. A re-read that fails is
        // left to the refusal below.
        await rethrowIfDialogOpen(sessionName);
        logger.warn('copilot-message-not-sent:prompt-not-ready', { bottomRow: describeBottomRow(prompt.output) });
        throw new Error(
          `copilot prompt not ready within ${COPILOT_PROMPT_WAIT_TIMEOUT_MS}ms, ` +
            `so the message was not sent; nothing was typed (${describeCopilotPaneHold(prompt.output)})`
        );
      }

      // Issue #1471: Body/Enter separation + read-back submit verification via the
      // shared helper (replaces the old type -> C-m -> `\n`-gated paste recovery).
      // Copilot's own text-input / post-Enter delays are preserved. The selection
      // list slash-command branch above is intentionally NOT routed through here.
      await sendMessageWithSubmitVerification({
        sessionName,
        message,
        cliToolId: 'copilot',
        composer: this.describeComposer(),
        textInputWaitMs: COPILOT_TEXT_INPUT_DELAY_MS,
        verifyDelayMs: COPILOT_SEND_ENTER_DELAY_MS,
        // Issue #4040: the same test, of the newest frame read under the lock.
        readiness: this.inputReadiness,
      });

      // Invalidate cache after sending message
      invalidateCache(sessionName);

      logger.info('sent-message-to-copilot-session');
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      const errorMessage = getErrorMessage(error);
      // Issue #4031: the cause keeps a failed `load-buffer`'s code (`classifySendFailure`).
      throw new Error(`Failed to send message to Copilot: ${errorMessage}`, { cause: error });
    }
  }

  /**
   * Send /model command to switch the AI model in Copilot session.
   * Issue #576: Supports --model option for commandmate send.
   *
   * Flow:
   * 1. Verify session exists
   * 2. Wait until copilot is idle (Issue #2623)
   * 3. Send `/model <modelName>` + Enter
   * 4. Wait for copilot's answer to it (Issue #2623); a refusal or no answer throws
   *
   * The original flow's picker steps -- wait up to 5s for the picker, then
   * send Enter if it appeared -- are gone (Issue #1895). `/model` opens a picker
   * only when it is given NO argument; with one it switches in place and prints
   * `● Model changed from gpt-5.6-terra (xhigh) to gpt-5-mini (medium) for this
   * session.` (measured on 1.0.80: the status bar carries the new model within
   * ~300ms and the composer is back). An unknown id prints the list of valid
   * ids and changes nothing -- also no picker. So the wait could only ever
   * expire, and the `C-m` it guarded was a bare Enter aimed at whatever was on
   * screen 5 seconds after a switch that had already finished.
   *
   * Issue #2623 replaced "wait for the composer" with steps 2 and 4, because the
   * composer is on screen before, during and after a switch and so proved
   * nothing: that wait returned in 22 ms on every call, and `sendUserMessage`
   * typed the body 0.3 s later into a copilot still loading
   * ({@link COPILOT_LOADING_ROW_PATTERN}). Measured on 1.0.85:
   *
   * - **Idle before, not just drawn.** On a fresh launch the switch waited for
   *   loading anyway (its row appeared 3.2 s after the keystroke); the body sent
   *   behind it did not survive. And `/model` sent during a running turn
   *   switched SILENTLY near the end of that turn — the status bar changed, no
   *   row was printed — so there would be nothing to wait for. Sending it only
   *   from an idle, empty composer makes step 4's row the one thing to look for,
   *   and keeps `/model` from being spliced after text already in the composer.
   * - **An answer after, not a composer.** An idle switch printed its row 0.4–1.2 s
   *   after the keystroke, and the status-bar label can change first, so the
   *   row is what is waited for ({@link readCopilotModelSwitchOutcomes} has the
   *   four spellings). A
   *   refusal is not a switch, yet the body used to follow it regardless: on a
   *   launch it was left in the composer, and on a ready session nothing kept
   *   it from the model already in effect. Now the caller is told, in copilot's
   *   own words, and nothing else is typed.
   *
   * Both waits use {@link COPILOT_MODEL_SWITCH_TIMEOUT_MS} each. Running out
   * throws rather than proceeds: a body sent without the answer is the defect
   * this replaces. The one blind spot is a transcript long enough to scroll, if
   * an older row for the same id leaves the top just as the new one lands: the
   * count stands still, and that also throws rather than sends.
   *
   * @param worktreeId - Worktree ID
   * @param modelName - Model name to switch to
   * @throws Error when copilot is not idle, refuses the model, or does not answer
   */
  async sendModelCommand(worktreeId: string, modelName: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    // Issue #4534: the detector — a send-only layer.
    enterSendLayer('sendModelCommand', sessionName);

    await this.requireSession('Copilot', worktreeId, instanceId, { relaunch: false });

    try {
      // Issue #3945: `/model` is typed into the composer, so it is one writer's
      // turn like the selection-list branch — from the idle read to the answer.
      await withInstanceInputLock(sessionName, (ticket) => this.switchModelUnderInputLock(sessionName, modelName, ticket));
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      const errorMessage = getErrorMessage(error);
      // Issue #3952: the re-check's `code` is kept, so the caller records a
      // dialog or an unreadable pane as such rather than as a refused model.
      const code = (error as { code?: unknown } | null)?.code;
      throw Object.assign(
        new Error(`Failed to switch Copilot model to ${modelName}: ${errorMessage}`),
        typeof code === 'string' ? { code } : {}
      );
    }
  }

  /** {@link sendModelCommand}'s keys and waits, as the composer's only writer (Issue #3945). */
  private async switchModelUnderInputLock(
    sessionName: string,
    modelName: string,
    ticket: InstanceInputTicket
  ): Promise<void> {
    // A previous send's body may still arrive (review-1 #5): `/model` waits it
    // out like a normal send, and the idle read below is the one after the wait.
    await waitOutCarriedPasteMark(ticket);
    const idle = await this.waitForPrompt(sessionName, COPILOT_MODEL_SWITCH_TIMEOUT_MS, 'idle');
    if (!idle.ready) {
      // Issue #4067: a dialog is refused after its confirmation time, not after
      // the 30 s window under the lock.
      if (idle.dialog) refuseConfirmedDialog(sessionName);
      // The pane's text goes to the log, not the message: the message is read by
      // `classifySendFailure`, which a screen quoting its keywords would steer (#3954).
      logger.warn('copilot-model-switch-not-idle', { model: modelName, bottomRow: describeBottomRow(idle.output) });
      // Issue #4300: the agent having exited is the reason, not the idle wait.
      await assertAgentInForeground(sessionName, 'copilot');
      throw new Error(
        `copilot did not become idle within ${COPILOT_MODEL_SWITCH_TIMEOUT_MS}ms, so /model was not sent`
      );
    }
    const before = readCopilotModelSwitchOutcomes(idle.output, modelName);

    // Issue #3952: "idle, so no dialog" holds for the frame that was read, not
    // for the moment the keys go out. The pane is read once more right before
    // them, as every send is: a dialog is `prompt-waiting`, a pane that cannot
    // be read `recheck-failed`, and nothing is typed in either case.
    await recheckComposerBeforeInput(sessionName, 'copilot');

    // Send /model <modelName> command with Enter. An argument means an
    // in-place switch, never a picker (Issue #1895).
    assertCopilotInputOwner(ticket, '/model');
    await typeLeavingMarkOnFailure(sessionName, `/model ${modelName}`, ticket);

    const verdict = await this.waitForModelSwitchOutcome(sessionName, modelName, before);
    invalidateCache(sessionName);

    if (verdict.kind === 'rejected') {
      logger.warn('copilot-model-rejected', { model: modelName, reason: verdict.reason });
      throw new Error(`copilot refused it: ${verdict.reason}`);
    }
    if (verdict.kind === 'pending') {
      logger.warn('copilot-model-switch-unconfirmed', { model: modelName, bottomRow: verdict.bottomRow });
      throw new Error(
        `copilot printed no answer to /model within ${COPILOT_MODEL_SWITCH_TIMEOUT_MS}ms; ` +
          'the switch may still take effect, and nothing further was typed'
      );
    }

    logger.info('copilot-model-switched', { model: modelName });
  }

  /**
   * Poll until `/model <modelName>` has answered (Issue #2623).
   *
   * @param before - What the idle frame held before the command was sent
   * @returns The verdict; `pending` carries the last bottom row for the error
   */
  private async waitForModelSwitchOutcome(
    sessionName: string,
    modelName: string,
    before: CopilotModelSwitchOutcomes
  ): Promise<Exclude<CopilotModelSwitchVerdict, { kind: 'pending' }> | { kind: 'pending'; bottomRow: string }> {
    const startTime = Date.now();
    let output = '';
    while (Date.now() - startTime < COPILOT_MODEL_SWITCH_TIMEOUT_MS) {
      await new Promise((resolve) => setTimeout(resolve, COPILOT_MODEL_SWITCH_POLL_MS));
      try {
        output = await capturePane(sessionName, 50);
      } catch {
        // Capture may fail - continue polling
        continue;
      }
      const verdict = judgeCopilotModelSwitch(before, output, modelName);
      if (verdict.kind !== 'pending') return verdict;
    }
    return { kind: 'pending', bottomRow: describeBottomRow(output) };
  }

  /**
   * Kill Copilot session
   *
   * Issue #1905 is the first change to reach this method from the GUI / CLI at
   * all: `POST /api/worktrees/:id/kill-session` used to call `lib/tmux`'s
   * `killSession` directly, and the only other caller (the Assistant session
   * route) does not allow copilot. Two things were wrong here as a result.
   *
   * 1. The body and Enter were batched into one `send-keys <body> C-m`. The
   *    repository moved off that shape for message sends in #1471 because ink
   *    TUIs swallow the trailing `C-m` as part of a bracketed paste; the exit
   *    command is the same keystroke sequence and had been left behind.
   * 2. `TUI_EXIT_WAIT_MS` (500 ms) was shorter than the shutdown takes on
   *    copilot 1.0.80 — 11 measured samples ran 1.006 s to 2.193 s — so the
   *    tmux kill always landed mid-shutdown. See {@link COPILOT_EXIT_WAIT_MS}.
   *
   * The `Ctrl+C` first is kept: it interrupts an in-flight generation so the
   * composer is accepting input by the time the command is typed. tmux kill
   * still runs unconditionally afterwards, as the fallback.
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Optional agent instance ID (defaults to primary)
   */
  async killSession(worktreeId: string, instanceId?: string): Promise<void> {
    await this.requestExitAndKill(worktreeId, instanceId, {
      logger,
      stoppedAction: 'stopped-copilot-session',
      requestExit: async (sessionName) => {
        // Send Ctrl+C to interrupt any running operation
        await sendSpecialKey(sessionName, 'C-c');
        await new Promise((resolve) => setTimeout(resolve, TUI_INTERRUPT_SETTLE_MS));

        // Type the exit command, then submit it as a separate tmux command.
        await sendKeys(sessionName, COPILOT_EXIT_COMMAND, false);
        await new Promise((resolve) => setTimeout(resolve, COPILOT_TEXT_INPUT_DELAY_MS));
        await sendSpecialKeys(sessionName, ['Enter']);

        await new Promise((resolve) => setTimeout(resolve, COPILOT_EXIT_WAIT_MS));
      },
    });
  }
}
