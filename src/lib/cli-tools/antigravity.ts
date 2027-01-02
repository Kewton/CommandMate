/**
 * Antigravity CLI tool implementation (Issue #988, Phase A)
 * Provides integration with the Antigravity `agy` CLI (v1.0.14).
 *
 * agy renders an INLINE TUI (scrollback retained, like Codex/Gemini — NOT an
 * alternate-screen app like OpenCode/Copilot). Its layout is:
 *   conversation area (grows downward) | bare "> " input box | status bar
 * The status bar reads "? for shortcuts ... <model>" when idle and
 * "esc to cancel ..." while generating. Patterns confirmed on a real machine.
 * agy 1.2.1 leaves the idle half of that bar blank after a turn that used a
 * tool (Issue #2478), so readiness is read off the input box — see
 * {@link isAntigravityReady}.
 */

import { BaseCLITool } from './base';
import { confirmedLaunchExecutable } from './launch-executable';
import { isFenceRefusal, rethrowFenceRefusal } from '../session/terminal-fence';
import type { CLIToolType } from './types';
import {
  sendSpecialKey,
  capturePane,
} from '../tmux/tmux';
import { sendMessageWithSubmitVerification } from './submit-verified-sender';
import { readLaunchModel, recordLaunchModel } from '../tmux/launch-model';
import { invalidateCache } from '../tmux/tmux-capture-cache';
import {
  ANTIGRAVITY_SELECTION_LIST_PATTERN,
  detectThinking,
  stripAnsi,
} from '../detection/cli-patterns';
import { normalizeFrame } from '../detection/tools/frame';
import {
  ANTIGRAVITY_CANCEL_FOOTER_PATTERN,
  ANTIGRAVITY_NAVIGATE_FOOTER_PATTERN,
  ANTIGRAVITY_READY_FOOTER_PATTERN,
  ANTIGRAVITY_TRUST_DIALOG_PATTERN,
  isAntigravityGeneratingAt,
  isAntigravityTrustScreen,
  readAntigravityInputBoxStatusRow,
} from '../detection/tools/antigravity/patterns';
import {
  beginStartupWindow,
  claimStartupTrust,
  endStartupWindow,
  forgetStartupTrust,
  isStartupTrustHeld,
  isStartupTrustPending,
  markStartupTrustPending,
} from './antigravity-startup-trust';
import {
  ANTIGRAVITY_TRUST_LAUNCH_DIALOG,
  decideLaunchDialog,
  launchDialogWarning,
  type LaunchDialogDecision,
} from './launch-dialog';
import { ANTIGRAVITY_CLI_TOOL_ID } from '@/lib/hooks/sources';
import {
  beginAgentSession,
  buildAgentLaunchCommandLine,
} from '@/lib/session/agent-session-lifecycle';
import { createLogger } from '@/lib/logger';
import { detectSessionStatus, isGeneratingStatus } from '../detection/status-detector';
import { forgetLaunchAnswerSkip, newLaunchAnswerSkips, noteLaunchAnswerSkipped } from './launch-answer-skips';
import { TUI_EXIT_WAIT_MS } from '@/config/cli-tool-timing-config';
import { withLaunchScreenCleared } from '@/lib/session/launch-screen';
import { getErrorMessage } from '@/lib/errors';
import { answerUnderInstanceInputLock, instanceInputAnswerSkipLife, instanceInputReadMark } from '@/lib/session/instance-input-lock';
import { execFile, spawn } from 'child_process';
import {
  findUnknownToolName,
  judgeAntigravityRoleFrame,
  type AntigravityRoleCause,
  type AntigravityRoleFrame,
} from '@/lib/agent-roles/antigravity';
import { RoleLaunchRefusedError } from '@/lib/agent-roles/launch-errors';
import {
  antigravityRoleRefusal,
  applyRoleApplicationObservation,
  checkLaunchRoleAgentListed,
  assertRoleSendBoundary,
  expireRoleApplication,
  observeLaunchRoleApplication,
  readRoleApplication,
  resolveRoleSendTarget,
  startRoleApplicationGrace,
  type AgentListOutcome,
  type LaunchRoleTarget,
  type RoleApplicationObservation,
  type RoleApplicationView,
} from '@/lib/session/role-launch';
import { isUnderTest } from '@/lib/test-run-detection';
import { noteAntigravityUse } from '@/lib/tool-policy/version-probe-gate';
import { roleEnvReaderForPane } from '@/lib/agent-roles/pane-env';

const logger = createLogger('cli-tools/antigravity');

/**
 * Single-quote a value for safe embedding in a shell command typed into a
 * tmux pane (Issue #989). Unlike other CLI tools, agy's `--model` is a
 * launch-time flag whose value (e.g. "Gemini 3.1 Pro (High)") must be typed
 * into the pane's shell prompt before agy itself starts, so it needs to be
 * quoted the same way a user would quote it at a real terminal.
 * Embedded single quotes are escaped as '\'' (close, escaped quote, reopen).
 */
function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Wait for agy to initialize after launch (mirrors CODEX_INIT_WAIT_MS). */
const ANTIGRAVITY_INIT_WAIT_MS = 3000;

/** Interval for polling trust dialog / prompt readiness. */
const ANTIGRAVITY_POLL_INTERVAL_MS = 1000;

/** Wait after handling the trust dialog before re-polling. */
const ANTIGRAVITY_DIALOG_SETTLE_MS = 500;

/** Max attempts for initialization polling (30 * 1000ms = 30s window). */
const ANTIGRAVITY_INIT_MAX_ATTEMPTS = 30;

/** Timeout for waiting for the prompt before sending a message. */
const ANTIGRAVITY_PROMPT_WAIT_TIMEOUT_MS = 15000;

/**
 * How long a send waits for the prompt while the launch's trust Enter is still
 * owed (Issue #3757). agy was measured drawing the trust screen 61 s after the
 * launch, ~27 s after the launch window ended; 60 s covers that with room.
 */
const ANTIGRAVITY_STARTUP_PROMPT_WAIT_TIMEOUT_MS = 60000;

/** Rows of the last capture a timeout log quotes, each cut to {@link SCREEN_TAIL_MAX_CHARS}. */
const SCREEN_TAIL_ROWS = 5;
const SCREEN_TAIL_MAX_CHARS = 160;

/**
 * What a readiness wait saw last, for its timeout log (Issue #3757): which of
 * the screens it knows the pane showed, and its last few non-blank rows.
 */
function describeScreen(output: string | null): { screen: string; screenTail: string[] } {
  if (output === null) return { screen: 'no-capture', screenTail: [] };
  const rows = stripAnsi(output)
    .split('\n')
    .map((row) => row.trimEnd())
    .filter((row) => row.trim() !== '');
  const lastLines = normalizeFrame(output, 'antigravity').lastLines;
  const screen = rows.length === 0
    ? 'blank'
    : isAntigravityTrustScreen(lastLines)
      ? 'trust-dialog'
      : isAntigravityReady(output)
        ? 'ready'
        : 'other';
  return {
    screen,
    screenTail: rows.slice(-SCREEN_TAIL_ROWS).map((row) => row.slice(0, SCREEN_TAIL_MAX_CHARS)),
  };
}

/**
 * What held the pane when the wait for the prompt ran out and no trust screen is
 * involved (Issue #4161), for the refusal `send` reports. Names the screen only.
 *
 * @param output - The last capture read; null when none could be
 */
function describeAntigravityPaneHold(output: string | null): string {
  if (output === null) return 'the pane could not be read';
  const status = detectSessionStatus(output, 'antigravity');
  if (status.hasActivePrompt) return 'a prompt dialog is open: answer it in the terminal';
  if (isGeneratingStatus(status)) return 'a turn is still being generated';
  return 'no input prompt on the pane: agy may still be starting';
}

/**
 * Log, once per reason per wait, why a trust screen was left without its Enter
 * (Issue #3776). Names the dialog and the cursor's row, never the screen.
 */
function logTrustDecisionOnce(
  sessionName: string,
  decision: LaunchDialogDecision,
  logged: Set<string>,
): void {
  const warning = launchDialogWarning(ANTIGRAVITY_TRUST_LAUNCH_DIALOG, decision);
  if (!warning || decision.action === 'absent' || decision.action === 'press' || logged.has(decision.reason)) return;
  logged.add(decision.reason);
  logger.warn(warning.event, { sessionName, ...warning.fields });
}

/**
 * Decide whether a typed message would land in agy's input box (Issue #2478).
 *
 * Read on the status detector's evidence (`detection/tools/antigravity/detect.ts`)
 * over the status detector's frame (`normalizeFrame`: ANSI stripped, padding
 * dropped, the same 15-row tail):
 *
 *  1. No agy screen is up: the `Switch Model` / `↑/↓ Navigate` test its
 *     `beforePrompt` makes (every branch after that test answers `waiting` or
 *     `running`, so it covers the numbered dialogs too), and the trust
 *     question. Both over the tail — with the pane 1000 rows tall the whole
 *     transcript is in the capture, and a quoted question anywhere in it used
 *     to block every send.
 *  2. The frame ends in the input box ({@link readAntigravityInputBoxStatusRow}).
 *  3. Read the status row under the box, in this order (Issue #4504):
 *     `? for shortcuts` → ready, before any thinking word; `esc to cancel` →
 *     generating; neither → generating when the tail carries a row-leading
 *     spinner or `Generating...`/`Generating…`, AND when the shared priority 2's
 *     5-row thinking window matches. The short window is the second half on
 *     purpose: the detector runs `detectThinking` over the last 5 rows before
 *     `afterThinking`, so a bare `Generating` / mid-row braille / `Generating..`
 *     inside those rows publishes `running` while the positional reader alone
 *     would not. Applying the same window here keeps the gate from being looser
 *     than the detector (review of #4504). A bare `Generating` further up the
 *     15-row tail ("Generating the specified file") is not a turn. The box
 *     stays on screen while agy generates, so 2 alone would not do.
 *
 * Before #2478 the footer was required and the detector never read it, so the
 * two disagreed on every frame agy 1.2.1 draws after a tool turn.
 *
 * @param output - A captured pane, raw or ANSI-stripped
 * @returns True when the input box is live and agy is idle
 */
export function isAntigravityReady(output: string): boolean {
  const frame = normalizeFrame(output, 'antigravity');
  if (ANTIGRAVITY_SELECTION_LIST_PATTERN.test(frame.lastLines)) return false;
  if (ANTIGRAVITY_TRUST_DIALOG_PATTERN.test(frame.lastLines)) return false;

  const statusRow = readAntigravityInputBoxStatusRow(frame.contentLines);
  if (statusRow === null) return false;
  if (ANTIGRAVITY_READY_FOOTER_PATTERN.test(statusRow)) return true;
  if (ANTIGRAVITY_CANCEL_FOOTER_PATTERN.test(statusRow)) return false;
  // Review of #4504: the detector's priority 2 runs the same 5-row window before
  // afterThinking, so the gate must answer it too or it opens on a frame the
  // status detector calls running.
  if (detectThinking('antigravity', frame.thinkingLines)) return false;
  return !isAntigravityGeneratingAt(frame.lastLines);
}

/**
 * Which screen a frame is, with its current status row, for the role's check
 * (Issue #4385). Read by structure, as {@link isAntigravityReady} reads the box:
 * the row under the input box (ready or still generating), or the row agy draws
 * under the trust question's `↑/↓ Navigate` footer. Nothing above them is read.
 */
export function readAntigravityRoleFrame(output: string): AntigravityRoleFrame {
  const frame = normalizeFrame(output, 'antigravity');
  if (isAntigravityTrustScreen(frame.lastLines)) {
    const rows = frame.contentLines.map((row) => row.trim());
    let footer = -1;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (ANTIGRAVITY_NAVIGATE_FOOTER_PATTERN.test(rows[i])) {
        footer = i;
        break;
      }
    }
    const below = footer < 0 ? [] : rows.slice(footer + 1).filter((row) => row !== '');
    return { kind: 'trust', statusRow: below.length === 1 ? below[0] : '' };
  }
  // The box's status row is read the same way whether agy is idle or still
  // generating: which agent runs is said apart from whether a body could go now.
  const statusRow = readAntigravityInputBoxStatusRow(frame.contentLines);
  if (statusRow === null || ANTIGRAVITY_SELECTION_LIST_PATTERN.test(frame.lastLines)) return { kind: 'other', statusRow: null };
  return { kind: isAntigravityReady(output) ? 'input-box' : 'busy', statusRow };
}

/** `agy --version`'s limits, for the refusal's words only (D2). */
const AGY_VERSION_TIMEOUT_MS = 5000;
const AGY_VERSION_MAX_BYTES = 256;

type AgyVersionReader = (executable: string) => Promise<string | null>;

function readAgyVersionFromProcess(executable: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        executable,
        ['--version'],
        { timeout: AGY_VERSION_TIMEOUT_MS, maxBuffer: AGY_VERSION_MAX_BYTES },
        (error, stdout) => resolve(error ? null : String(stdout).trim())
      );
    } catch {
      resolve(null);
    }
  });
}

let agyVersionReader: AgyVersionReader | null = null;

/** Replace how the refusal reads agy's version. Test-only; a test run reads none otherwise. */
export function setAgyVersionReaderForTest(reader: AgyVersionReader | null): void {
  agyVersionReader = reader;
}

async function readAgyVersion(executable: string): Promise<string | null> {
  if (agyVersionReader !== null) return agyVersionReader(executable).catch(() => null);
  if (isUnderTest()) return null;
  return readAgyVersionFromProcess(executable);
}

/** `agy agent`'s limits (Issue #4385 D3): SIGKILL after 10 s, 64 KiB of stdout, 4 KiB of stderr read. */
export const AGY_AGENT_LIST_TIMEOUT_MS = 10_000;
export const AGY_AGENT_LIST_MAX_STDOUT_BYTES = 64 * 1024;
const AGY_AGENT_LIST_MAX_STDERR_BYTES = 4 * 1024;

/** One run of `agy agent`. */
export interface AgyAgentListOptions {
  /** The executable (`agy`), looked up on {@link env}'s `PATH`. */
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxStdoutBytes?: number;
}

/**
 * Run `agy agent` once and say what it listed (D3). Never rejects. stderr is
 * read up to 4 KiB and dropped: no row of agy's output reaches a reason. The
 * child is killed (SIGKILL) on the time limit and on the stdout limit.
 */
export function runAgyAgentList(options: AgyAgentListOptions): Promise<AgentListOutcome> {
  const timeoutMs = options.timeoutMs ?? AGY_AGENT_LIST_TIMEOUT_MS;
  const maxStdout = options.maxStdoutBytes ?? AGY_AGENT_LIST_MAX_STDOUT_BYTES;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (outcome: AgentListOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(outcome);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(options.command, ['agent'], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      finish({ kind: 'failed', why: 'agy could not be started' });
      return;
    }
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ kind: 'failed', why: `no answer within ${timeoutMs / 1000} s` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdout) {
        child.kill('SIGKILL');
        finish({ kind: 'failed', why: `the list was longer than ${maxStdout} bytes` });
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      // Read so agy never blocks on a full pipe; kept nowhere.
      stderrBytes = Math.min(stderrBytes + chunk.length, AGY_AGENT_LIST_MAX_STDERR_BYTES);
    });
    child.on('error', () => finish({ kind: 'failed', why: 'agy could not be started' }));
    child.on('close', (code, signal) => {
      if (code === 0) finish({ kind: 'listed', stdout: Buffer.concat(chunks).toString('utf8') });
      else finish({ kind: 'failed', why: signal ? `stopped by ${signal}` : `exit code ${code}` });
    });
  });
}

type AgyAgentLister = (options: AgyAgentListOptions) => Promise<AgentListOutcome>;

let agyAgentLister: AgyAgentLister | null = null;

/** Replace how a launch runs `agy agent`. Test-only; a test run starts no agy otherwise. */
export function setAgyAgentListerForTest(lister: AgyAgentLister | null): void {
  agyAgentLister = lister;
}

/**
 * The environment `agy agent` runs with (D3, N7): `PATH` and `HOME` as the pane
 * will have them (its tmux environment), else this server's.
 */
async function agyAgentListEnv(target: LaunchRoleTarget): Promise<NodeJS.ProcessEnv> {
  const read = roleEnvReaderForPane(target);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ['PATH', 'HOME'] as const) {
    const value = await read(name).catch(() => undefined);
    if (value !== undefined && value !== '') env[name] = value;
  }
  return env;
}

/** What a send's role gate decided before the wait (Issue #4385). */
type AntigravityRoleGate =
  | { kind: 'none'; beforeBody: () => void }
  | {
    kind: 'role';
    target: LaunchRoleTarget;
    generation: string;
    injectionFingerprint: string | null;
    graceStartedAt: number;
    beforeBody: () => void;
  };

/**
 * Antigravity CLI tool implementation.
 * Manages `agy` sessions using tmux.
 */
export class AntigravityTool extends BaseCLITool {
  readonly id: CLIToolType = 'antigravity';
  readonly name = 'Antigravity CLI';
  readonly command = 'agy';

  /**
   * Start a new Antigravity session for a worktree.
   *
   * @param worktreeId - Worktree ID
   * @param worktreePath - Worktree path
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   * @param model - Issue #989: Model to launch with (`agy --model <model>`).
   *   agy has no in-session model-switch command, so this only takes effect
   *   when starting a brand-new session; the caller must not pass a model
   *   for a session that is already running. A relaunch in the pane of an agy
   *   that exited passes none and keeps the model of that launch (Issue #4506).
   */
  protected async launchSession(worktreeId: string, worktreePath: string, instanceId?: string, model?: string): Promise<void> {
    // Issue #4452: the user aimed at antigravity, so its version may be read from now on.
    noteAntigravityUse();
    // Check if agy is installed
    const checked = await this.requireInstalled();

    const { sessionName, exists, live } = await this.resolveLaunchPane(worktreeId, worktreePath, instanceId, {
      logger,
      liveAction: 'antigravity-session-exists',
      relaunchAction: 'antigravity-session-relaunch',
    });
    if (live) return;

    // Issue #4939: under UAT isolation, the path the install check found, and no other.
    const executablePath = confirmedLaunchExecutable(this.id, this.command, checked);

    // Issue #4385 D3: before a new process with a role, ask agy whether it lists
    // the agent (agy's TUI runs on its default agent otherwise). The process
    // starts either way; a generation whose agent was not seen listed can never
    // be confirmed, so the send gate holds the body back with the reason. A
    // reconnect (returned above) is not listed. Every D3 decision is made by
    // `checkLaunchRoleAgentListed`; a launch without a role returns there at once.
    await checkLaunchRoleAgentListed(async () => {
      const target = { worktreeId, cliToolId: ANTIGRAVITY_CLI_TOOL_ID, instanceId };
      const options: AgyAgentListOptions = { command: executablePath, cwd: worktreePath, env: await agyAgentListEnv(target) };
      if (agyAgentLister !== null) return agyAgentLister(options);
      // No test starts agy: one that launches with a role says what agy lists.
      if (isUnderTest()) return { kind: 'failed', why: 'agy is not run in a test' };
      return runAgyAgentList(options);
    });
    // Issue #4939: the listing can take seconds; the file it ran is still the one to start.
    confirmedLaunchExecutable(this.id, this.command, checked);

    // Issue #1762: fence this instance's structured events off from the process
    // that used to hold the same (worktree, tool, instance) key. Creation path
    // only — the reuse branch above has already returned — and before the pane
    // exists. Bumped even if the launch below then fails.
    //
    // Issue #2070: reached on the RELAUNCH path too — the pane is the same one,
    // but the process is not, and the dead process's events must not be read as
    // the new one's.
    beginAgentSession({ worktreeId, cliToolId: ANTIGRAVITY_CLI_TOOL_ID, instanceId });

    try {
      // Start agy in interactive mode, optionally pinned to a model.
      //
      // Issue #1762: the launch merges CommandMate's named hook into
      // `~/.gemini/config/hooks.json` — agy's single global config, shared with
      // gemini's tree and with whatever the user has in it — and prefixes
      // `CM_HOOK_URL`. That variable is the *only* correlation channel agy has:
      // its payloads carry no `cwd`, its hooks run in `~/.gemini/config`, and
      // one file serves every worktree on the machine. `--model` is appended
      // after the rendered line, so the env assignments stay in front of the
      // command. `CM_AGENT_HOOKS_INJECT=0` returns bare `agy`, unchanged.
      // Under UAT isolation (Issue #3360) a shared file this build did not
      // produce makes the plan throw.
      const base = buildAgentLaunchCommandLine({
        target: { worktreeId, cliToolId: ANTIGRAVITY_CLI_TOOL_ID, instanceId },
        executablePath,
        worktreePath,
      });
      const launchModel = model ?? (exists ? await readLaunchModel(sessionName) : undefined);
      const launchCommand = launchModel ? `${base} --model ${shellSingleQuote(launchModel)}` : base;

      // Issue #3360: the plan above is built BEFORE the tmux session, because
      // under UAT isolation it throws instead of launching — and a refused
      // launch must not leave an empty pane that `isRunning()` reports as a
      // started agy (the next send would then be refused a model change).
      // Issue #2070: creation only. On the relaunch path the pane already
      // exists and holds the transcript of the process that died in it; the
      // launch command is re-sent into that same pane.
      if (!exists) {
        // Create tmux session with large history buffer for agy output
        // (agy is inline-rendered and retains scrollback, like Codex)
        // Scrollback depth comes from the shared TMUX_HISTORY_LIMIT default
        // (Issue #1624) — do not re-hardcode it here.
        await this.createLaunchPane(sessionName, worktreePath);
      }
      if (model) await recordLaunchModel(sessionName, model);

      // Issue #3757: from the launch line to the end of `waitForReady`, a trust
      // screen is this window's to confirm; the poller records nothing for it.
      beginStartupWindow(sessionName);
      try {
        // Issue #3981: in one writer's turn of the input lock; the waits below
        // stay outside it.
        await this.typeLaunchLines(sessionName, [withLaunchScreenCleared(launchCommand)]);

        // Wait for agy to initialize
        await new Promise((resolve) => setTimeout(resolve, ANTIGRAVITY_INIT_WAIT_MS));

        // Poll until the interactive prompt is ready (handles the trust dialog)
        await this.waitForReady(sessionName);
      } finally {
        endStartupWindow(sessionName);
      }

      // Issue #4385: with a role, read the screen once more and keep what it
      // proves. Nothing is stopped and the launch does not throw on it; a
      // screen that proves nothing is left to the next send's gate.
      await observeLaunchRoleApplication((name) => this.observeRole(sessionName, name));

      logger.info('started-antigravity-session');
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      const errorMessage = getErrorMessage(error);
      throw new Error(`Failed to start Antigravity session: ${errorMessage}`);
    }
  }

  /**
   * Wait for agy to become ready (input prompt live).
   * Handles the first-run trust dialog ("Do you trust the contents of this
   * project?") by sending Enter to confirm the default "Yes, I trust this folder"
   * selection. Polls until {@link isAntigravityReady} or max attempts reached.
   *
   * Issue #3757: the window can end before agy has drawn anything — its start
   * up was measured at 1 s on one launch and 61 s on the next. The launch still
   * succeeds, but a window that never sent its Enter now records it as owed
   * (`antigravity-startup-trust`), so the next send's {@link waitForPrompt}
   * delivers it once; and the timeout log says what the pane showed and what
   * the captures threw instead of swallowing both.
   */
  private async waitForReady(sessionName: string): Promise<void> {
    // A relaunch starts over: whatever an earlier process of this pane owed is
    // not this one's.
    forgetStartupTrust(sessionName);
    // One-shot guard: capturePane keeps the dismissed dialog in scrollback, so
    // Enter must be sent at most once per dialog.
    let trustDialogHandled = false;
    const answerSkips = newLaunchAnswerSkips();
    const loggedTrustDecisions = new Set<string>();
    let lastOutput: string | null = null;
    let captureErrors = 0;
    let lastCaptureError: string | undefined;
    for (let i = 0; i < ANTIGRAVITY_INIT_MAX_ATTEMPTS; i++) {
      try {
        const readMark = instanceInputReadMark();
        const rawOutput = await capturePane(sessionName, 50);
        const output = stripAnsi(rawOutput);
        lastOutput = rawOutput;

        // Ready: the input box is live and no agy screen covers it.
        if (isAntigravityReady(output)) {
          logger.info('antigravity-prompt-detected');
          return;
        }

        // Trust dialog: confirm the default "Yes, I trust this folder" with
        // Enter — only while the cursor is on it (Issue #3776), and not while a
        // strict `respond` holds the session (Issue #3771): the screen is its to
        // key, and the window looks again after a poll.
        if (!trustDialogHandled) {
          const decision = decideLaunchDialog(ANTIGRAVITY_TRUST_LAUNCH_DIALOG, output);
          if (decision.action === 'press' && !isStartupTrustHeld(sessionName)) {
            // Issue #3952: typed as the composer's writer, and only while the
            // screen still asks for this key once a send holding it is over.
            const key = decision.key;
            // Issue #4189: the session's life before the answer's await; a decline of an older life writes no record for the new one.
            const answerLife = instanceInputAnswerSkipLife(sessionName);
            const outcome = await answerUnderInstanceInputLock(
              sessionName,
              readMark,
              () => this.isTrustPressStill(sessionName, key),
              () => sendSpecialKey(sessionName, key),
              // Issue #4189: the lock's warn of a decline, once per streak in this wait.
              { repeatScope: answerSkips }
            );
            if (outcome.answered) {
              trustDialogHandled = true;
              logger.info('auto-trusted-folder-for-antigravity');
              await new Promise((resolve) => setTimeout(resolve, ANTIGRAVITY_DIALOG_SETTLE_MS));
              continue;
            }
            noteLaunchAnswerSkipped(logger, answerSkips, 'antigravity-trust-answer-skipped', { sessionName, reason: outcome.reason }, answerLife);
          }
          logTrustDecisionOnce(sessionName, decision, loggedTrustDecisions);
        }
      } catch (error: unknown) {
        // Issue #4534 (INV-catch-after): a refused trust Enter is still owed —
        // recorded, as the loop's end records it, before the refusal goes on.
        if (isFenceRefusal(error)) {
          if (!trustDialogHandled) markStartupTrustPending(sessionName);
          throw error;
        }
        // Capture may fail during initialization - continue polling, but keep
        // count so the timeout below can say so (Issue #3757).
        captureErrors++;
        lastCaptureError = getErrorMessage(error);
      }
      await new Promise((resolve) => setTimeout(resolve, ANTIGRAVITY_POLL_INTERVAL_MS));
    }
    // Issue #3757: the Enter is owed only when this window sent none. One that
    // did must never be followed by a second one.
    if (!trustDialogHandled) markStartupTrustPending(sessionName);
    logger.info('antigravity-prompt-detection-timeout', {
      sessionName,
      attempts: ANTIGRAVITY_INIT_MAX_ATTEMPTS,
      trustDialogHandled,
      ...(trustDialogHandled ? {} : { reason: 'startup-trust-unhandled' }),
      ...describeScreen(lastOutput),
      captureErrors,
      ...(lastCaptureError !== undefined ? { lastCaptureError } : {}),
    });
  }

  /**
   * Whether a fresh read still shows the trust screen with `key` as its answer
   * — the re-check an automatic trust answer makes once it owns the composer
   * after another writer (Issue #3952).
   */
  private async isTrustPressStill(sessionName: string, key: string): Promise<boolean> {
    const output = stripAnsi(await capturePane(sessionName, 50));
    const decision = decideLaunchDialog(ANTIGRAVITY_TRUST_LAUNCH_DIALOG, output);
    return decision.action === 'press' && decision.key === key;
  }

  /**
   * Wait for agy's prompt before sending a message.
   * Mirrors CodexTool.waitForPrompt: throws on timeout so a failed readiness
   * check STOPS the send rather than typing into a non-ready TUI.
   *
   * Issue #3757: while the launch's trust Enter is still owed
   * ({@link waitForReady}'s window ended first), the wait is
   * {@link ANTIGRAVITY_STARTUP_PROMPT_WAIT_TIMEOUT_MS} long and the trust screen,
   * when it shows up live, gets that one Enter — claimed, so a second send
   * waiting on the same pane cannot send another. A timeout says when it was
   * the unconfirmed trust screen that kept the prompt away.
   *
   * @throws Error when the input prompt is not detected within the timeout
   */
  private async waitForPrompt(sessionName: string, gate: AntigravityRoleGate = { kind: 'none', beforeBody: () => undefined }): Promise<void> {
    const startTime = Date.now();
    let deadline = startTime + (isStartupTrustPending(sessionName)
      ? ANTIGRAVITY_STARTUP_PROMPT_WAIT_TIMEOUT_MS
      : ANTIGRAVITY_PROMPT_WAIT_TIMEOUT_MS);
    // Issue #4385: an unconfirmed role waits in this same wait, up to its grace
    // (counted from the first send of the generation), not in a second one.
    if (gate.kind === 'role') deadline = Math.max(deadline, gate.graceStartedAt + ANTIGRAVITY_STARTUP_PROMPT_WAIT_TIMEOUT_MS);
    let roleConfirmed = gate.kind === 'none';
    const pollInterval = 500;
    const loggedTrustDecisions = new Set<string>();
    const answerSkips = newLaunchAnswerSkips();
    let lastOutput: string | null = null;
    let captureErrors = 0;
    let lastCaptureError: string | undefined;
    while (Date.now() < deadline) {
      try {
        const readMark = instanceInputReadMark();
        const rawOutput = await capturePane(sessionName, 50);
        const output = stripAnsi(rawOutput);
        lastOutput = rawOutput;
        if (gate.kind === 'role' && !roleConfirmed) roleConfirmed = await this.advanceRoleGate(gate, sessionName, output);
        if (isAntigravityReady(output) && roleConfirmed) {
          forgetStartupTrust(sessionName);
          return;
        }
        // Issue #3776: the owed Enter is claimed only while the cursor is on
        // `Yes, I trust this folder`; otherwise it stays owed and unsent.
        const trustDecision = isAntigravityTrustScreen(normalizeFrame(output, 'antigravity').lastLines)
          ? decideLaunchDialog(ANTIGRAVITY_TRUST_LAUNCH_DIALOG, output)
          : null;
        if (trustDecision !== null && trustDecision.action !== 'press' && isStartupTrustPending(sessionName)) {
          logTrustDecisionOnce(sessionName, trustDecision, loggedTrustDecisions);
        }
        // Issue #3952: claimed and typed as the composer's writer. The claim is
        // made only once the screen has been read again after a send holding
        // the composer, so a screen that moved meanwhile keeps the Enter owed.
        const pressKey = trustDecision?.action === 'press' ? trustDecision.key : null;
        // Issue #4189: the session's life before the answer's await; a decline of an older life writes no record for the new one.
        const answerLife = instanceInputAnswerSkipLife(sessionName);
        const claimed = pressKey !== null && isStartupTrustPending(sessionName)
          ? await answerUnderInstanceInputLock(
            sessionName,
            readMark,
            () => this.isTrustPressStill(sessionName, pressKey),
            async () => {
              if (!claimStartupTrust(sessionName)) return false;
              try {
                await sendSpecialKey(sessionName, pressKey);
              } catch (error: unknown) {
                // Issue #4534 (INV-catch-after): a refused key sent nothing, so
                // the Enter stays owed — the claim is given back.
                if (isFenceRefusal(error)) markStartupTrustPending(sessionName);
                throw error;
              }
              return true;
            },
            { repeatScope: answerSkips }
          )
          : null;
        if (claimed !== null && !claimed.answered) {
          noteLaunchAnswerSkipped(logger, answerSkips, 'antigravity-trust-answer-skipped', {
            sessionName,
            reason: claimed.reason,
            afterLaunchWindow: true,
          }, answerLife);
        }
        // Answered with `false`: another wait holds the claim, so the Enter is its to send.
        if (claimed?.answered === true) forgetLaunchAnswerSkip(answerSkips, 'antigravity-trust-answer-skipped');
        if (claimed?.answered === true && claimed.value) {
          logger.info('auto-trusted-folder-for-antigravity', { sessionName, afterLaunchWindow: true });
          // A full ordinary window for agy to draw its prompt after the Enter.
          deadline = Math.max(deadline, Date.now() + ANTIGRAVITY_PROMPT_WAIT_TIMEOUT_MS);
          await new Promise((resolve) => setTimeout(resolve, ANTIGRAVITY_DIALOG_SETTLE_MS));
          continue;
        }
      } catch (error: unknown) {
        rethrowFenceRefusal(error);
        // Issue #4385: the role gate's refusal is final for this send.
        if (error instanceof RoleLaunchRefusedError) throw error;
        // Capture may fail - continue polling
        captureErrors++;
        lastCaptureError = getErrorMessage(error);
        if (gate.kind === 'role' && !roleConfirmed) roleConfirmed = await this.advanceRoleGate(gate, sessionName, null);
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }
    // Issue #4385: the grace ran out with the role still unconfirmed.
    if (gate.kind === 'role' && !roleConfirmed) {
      const view = readRoleApplication(gate.target);
      const after = view !== null && view.generation === gate.generation ? expireRoleApplication(gate.target, view) : view;
      throw await this.refusalFor(gate, after);
    }
    const trustPending = isStartupTrustPending(sessionName);
    const seen = describeScreen(lastOutput);
    logger.info('antigravity-prompt-not-ready', {
      sessionName,
      waitedMs: Date.now() - startTime,
      ...(trustPending ? { reason: 'startup-trust-unhandled' } : {}),
      ...seen,
      captureErrors,
      ...(lastCaptureError !== undefined ? { lastCaptureError } : {}),
    });
    // A live trust screen here is one whose Enter was already sent (or never
    // owed): it is a human's now.
    const cause = seen.screen === 'trust-dialog'
      ? ` (the folder-trust confirmation "Do you trust the contents of this project?" is on screen and needs an answer${
        answerSkips.last === null ? '' : `; its Enter was not sent: ${answerSkips.last}`
      })`
      : trustPending
        ? ' (startup-trust-unhandled: agy had not shown its folder-trust confirmation when the launch window ended, and it has not appeared since)'
        : ` (${describeAntigravityPaneHold(lastOutput)})`;
    throw new Error(
      `Antigravity prompt not ready: timed out waiting for the input prompt before sending${cause}`
    );
  }

  /**
   * Send a message to the Antigravity session.
   *
   * @param worktreeId - Worktree ID
   * @param message - Message to send
   */
  async sendMessage(worktreeId: string, message: string, instanceId?: string): Promise<void> {
    // Issue #4452: a send is a use (the session may predate this server process).
    noteAntigravityUse();
    const sessionName = this.getSessionName(worktreeId, instanceId);

    // Issue #2070: the pane exists, but does the AGENT? An agent that quit,
    // updated itself or crashed leaves its tmux session behind, and the send
    // that followed used to sit in the readiness wait until it timed out —
    // leaving `kill-session` by hand as the only recovery. Relaunches into the
    // same pane when the tool is gone; costs one `capture-pane` when it is not.
    await this.requireSession('Antigravity', worktreeId, instanceId, { relaunch: true });

    try {
      // Issue #4385: with a role set, a body goes only to a generation whose
      // role was seen applied; decided here, waited for below, and checked
      // again right before the body.
      const gate = await this.openRoleGate({ worktreeId, cliToolId: 'antigravity', instanceId });

      // Verify agy is at a ready prompt before sending
      await this.waitForPrompt(sessionName, gate);

      // Issue #1471: Body/Enter separation + read-back submit verification via the
      // shared helper (replaces the old type -> C-m -> `\n`-gated paste recovery).
      await sendMessageWithSubmitVerification({
        sessionName,
        message,
        cliToolId: 'antigravity',
        composer: this.describeComposer(),
        beforeBody: gate.beforeBody,
      });

      // Invalidate cache after sending message (required so the poller re-reads)
      invalidateCache(sessionName);

      logger.info('sent-message-to-antigravity-session');
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      const errorMessage = getErrorMessage(error);
      // Issue #4031: the cause keeps a failed `load-buffer`'s code (`classifySendFailure`).
      throw new Error(`Failed to send message to Antigravity: ${errorMessage}`, { cause: error });
    }
  }

  /**
   * What one read of the pane proves about the role named `name` (Issue #4385).
   * A screen that proves nothing asks whether agy still holds the pane: a pane
   * back at the shell plainly runs no role.
   *
   * @param output - The capture, already read; null to read one here
   */
  private async observeRole(sessionName: string, name: string, output: string | null = null): Promise<RoleApplicationObservation> {
    let screen = output;
    if (screen === null) {
      try {
        screen = stripAnsi(await capturePane(sessionName, 50));
      } catch {
        return { kind: 'unreadable' };
      }
    }
    const verdict = judgeAntigravityRoleFrame(readAntigravityRoleFrame(screen), name);
    if (verdict.kind !== 'undetermined') return verdict;
    if (await this.isToolLive(sessionName).catch(() => true)) return { kind: 'undetermined' };
    const toolName = findUnknownToolName(screen, name);
    return toolName !== null
      ? { kind: 'not-applied', cause: 'unknown-tool', toolName }
      : { kind: 'not-applied', cause: 'not-started' };
  }

  /**
   * Decide whether this send is under the role gate, and refuse at once what
   * can never be sent: settings that could not be read, no record for the
   * process now running, a generation already refused (Issue #4385, §0.1).
   *
   * @throws {RoleLaunchRefusedError} Nothing is typed
   */
  private async openRoleGate(target: LaunchRoleTarget): Promise<AntigravityRoleGate> {
    const decided = await resolveRoleSendTarget(target);
    if (decided.kind === 'none') {
      return {
        kind: 'none',
        // R4: "no role" was decided before the waits; a role set meanwhile refuses this body.
        beforeBody: () => {
          if (!decided.stillNone()) throw antigravityRoleRefusal({ cause: 'settings-changed' });
        },
      };
    }
    if (decided.kind === 'unreadable') throw await this.refusalOf('settings-unreadable');
    const view = readRoleApplication(target);
    if (view === null) throw await this.refusalOf('no-record');
    if (view.state === 'refused') throw await this.refusalFromView(view);
    const graceStartedAt = startRoleApplicationGrace(target, view.generation, Date.now()) ?? Date.now();
    const expected = { generation: view.generation, injectionFingerprint: view.injectionFingerprint };
    return {
      kind: 'role',
      target,
      generation: view.generation,
      injectionFingerprint: view.injectionFingerprint,
      graceStartedAt,
      beforeBody: () => assertRoleSendBoundary(target, expected),
    };
  }

  /**
   * One step of the gate inside the prompt wait: read what the screen proves
   * and keep it (compare-and-set), refuse what is final.
   *
   * @param output - This poll's capture, or null when it failed
   * @returns Whether the gate's generation is confirmed
   * @throws {RoleLaunchRefusedError} Refused, replaced, gone, or past the grace
   */
  private async advanceRoleGate(
    gate: Extract<AntigravityRoleGate, { kind: 'role' }>,
    sessionName: string,
    output: string | null
  ): Promise<boolean> {
    const view = readRoleApplication(gate.target);
    if (view === null || view.generation !== gate.generation) throw await this.refusalFor(gate, view);
    if (view.state === 'confirmed') return true;
    if (view.state === 'refused') throw await this.refusalFromView(view);
    const observation = output === null || view.artifactName === null
      ? { kind: 'unreadable' as const }
      : await this.observeRole(sessionName, view.artifactName, output);
    const after = applyRoleApplicationObservation(gate.target, view, observation);
    if (after === null || after.generation !== gate.generation) throw await this.refusalFor(gate, after);
    if (after.state === 'confirmed') return true;
    if (after.state === 'refused') throw await this.refusalFromView(after);
    if (Date.now() >= gate.graceStartedAt + ANTIGRAVITY_STARTUP_PROMPT_WAIT_TIMEOUT_MS) {
      throw await this.refusalFor(gate, expireRoleApplication(gate.target, after));
    }
    return false;
  }

  /** The refusal for a gate whose generation is gone, replaced, refused or unconfirmed. */
  private async refusalFor(
    gate: Extract<AntigravityRoleGate, { kind: 'role' }>,
    view: RoleApplicationView | null
  ): Promise<RoleLaunchRefusedError> {
    if (view === null) return this.refusalOf('no-record');
    if (view.generation !== gate.generation) return this.refusalOf('replaced', view);
    if (view.state === 'refused') return this.refusalFromView(view);
    return this.refusalOf('grace-expired', view);
  }

  private refusalFromView(view: RoleApplicationView): Promise<RoleLaunchRefusedError> {
    return this.refusalOf(view.refusal?.cause ?? 'grace-expired', view, view.refusal?.toolName ?? null, view.refusal?.listProblem ?? null);
  }

  /**
   * agy's version, asked of the executable the refused session's own launch started
   * (Issue #4939). Under UAT isolation a session with no launch on record here (its pane
   * outlived a server restart) is not asked: its agy is not known, and the one on `PATH`
   * may be another.
   */
  private async readVersion(view: RoleApplicationView | null): Promise<string | null> {
    let executable: string;
    try {
      executable = confirmedLaunchExecutable(this.id, this.command, view?.executable ?? null);
    } catch {
      return null;
    }
    return readAgyVersion(executable);
  }

  /** The refusal's words, with agy's version read only now (D2). */
  private async refusalOf(
    cause: AntigravityRoleCause,
    view: RoleApplicationView | null = null,
    toolName: string | null = null,
    listProblem: string | null = null
  ): Promise<RoleLaunchRefusedError> {
    const runningVersion = await this.readVersion(view);
    logger.warn('antigravity-role-not-confirmed', { cause, ...(toolName !== null ? { toolName } : {}) });
    return antigravityRoleRefusal({
      cause,
      toolName,
      listProblem,
      runningVersion,
      artifactName: view?.artifactName ?? null,
      artifactPath: view?.artifactPath ?? null,
    });
  }

  /**
   * Kill the Antigravity session.
   *
   * @param worktreeId - Worktree ID
   */
  async killSession(worktreeId: string, instanceId?: string): Promise<void> {
    await this.requestExitAndKill(worktreeId, instanceId, {
      logger,
      stoppedAction: 'stopped-antigravity-session',
      requestExit: async (sessionName) => {
        // Send Ctrl+D to exit agy gracefully
        await sendSpecialKey(sessionName, 'C-d');

        // Wait a moment for agy to exit
        await new Promise((resolve) => setTimeout(resolve, TUI_EXIT_WAIT_MS));
      },
      afterKill: (sessionName) => {
        // Invalidate cache so a later session reusing the name starts clean
        invalidateCache(sessionName);
        // Issue #3757: an Enter owed to the killed process is not the next one's.
        forgetStartupTrust(sessionName);
      },
    });
  }
}
