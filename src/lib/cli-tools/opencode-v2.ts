/**
 * OpenCode V2 (`opencode2`) CLI tool (Issue #2934, Epic #2370 Phase 1).
 *
 * A separate tool from `opencode` (v1), not a version branch of it: OpenCode
 * 2.0's server, event vocabulary and screen all differ, and v1 keeps every
 * behaviour it had (Epic #2370, decision 1).
 *
 * ## The pane
 *
 * One tmux pane holds both processes OpenCode V2 needs. The launch line runs
 * `scripts/opencode-v2/launch.sh`, which starts `opencode2 serve` on the
 * instance's own port with the instance's own password, waits for
 * `GET /openapi.json`, runs `opencode2 --server <url> <worktree>` in the
 * foreground, and — through a trap on EXIT / HUP / INT / TERM — stops the server
 * whichever way the TUI goes. So `/exit`, a crashed TUI and `tmux kill-session`
 * all release the port (the #1905 failure, prevented by construction), and a
 * CommandMate restart leaves both running because neither is CommandMate's
 * child.
 *
 * ## What is structured and what is read off the screen
 *
 *  - state (running / ready / waiting) comes from the server's SSE stream
 *    (`@/lib/hooks/sources/opencode-v2`), subscribed once the TUI is up;
 *  - sending goes through the TUI's composer via tmux, as for v1's fallback
 *    path (D6). `session.prompt` is not used: it addresses a session by id, and
 *    the TUI may be showing a different one;
 *  - the screen scraper still reads the pane, as every tool's fallback.
 *
 * Phase 2 adds approvals / questions / History, Phase 3 richer screen reading
 * and quick keys ({@link OpenCodeV2Tool.navigationKeys}, Issue #2966).
 *
 * @module lib/cli-tools/opencode-v2
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { BaseCLITool } from './base';
import { currentSendRequestId, fenceGate, rethrowFenceRefusal } from '../session/terminal-fence';
import { isSessionLaunchInFlight } from '../session/session-launch-flight';
import type { CLIToolType } from './types';
import type { NavigationKeySpec } from '@/types/cli-tool-contracts';
import {
  NAVIGATION_KEY_VALUES,
  OPENCODE_DIRECT_KEY_VALUES,
  OPENCODE_LEADER_KEY,
  type TerminalKey,
} from '@/types/terminal-keys';
import {
  hasSession,
  capturePane,
  sendKeys,
  sendSpecialKey,
  sendSpecialKeys,
  killSession,
  exactTarget,
  getSessionWorkingDirectory,
} from '../tmux/tmux';
import {
  findOpencodeV2DialogTitle,
  isOpencodeV2ComposerVisible,
  stripAnsi,
} from '../detection/cli-patterns';
import { detectOpenCodeModalOverlay } from '../detection/opencode-modal-overlay';
import { visibleWidth } from '../detection/terminal-columns';
import { readOpencodeV2ModelRow } from '@/lib/detection/tools/opencode-v2/patterns';
import { sendMessageWithSubmitVerification } from './submit-verified-sender';
import type { InputReadiness } from './submit-verified-sender-shared';
import {
  OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE,
  OPENCODE_V2_MODEL_UNCONFIRMED_CODE,
  OPENCODE_V2_SESSION_MODEL_AFTER_SEND_CODE,
  OPENCODE_V2_SESSION_MODEL_UNCONFIRMED_CODE,
} from '@/lib/session/send-attempt-types';
import {
  OPENCODE_V2_SESSION_FILE_REFUSED,
  confirmOpencodeV2SessionModel,
  createOpencodeV2Session,
  opencodeV2SessionFilePath,
  parseOpencodeV2Model,
  waitForOpencodeV2ModelListed,
  writeOpencodeV2SessionFile,
  type OpencodeV2ModelRef,
  type OpencodeV2ServerRef,
} from './opencode-v2-model';
import { shellQuote } from '@/lib/hooks/hook-settings-generator';
import { getOrInitGlobal } from '@/lib/global-state';
import { invalidateCache } from '../tmux/tmux-capture-cache';
import { OPENCODE_PANE_HEIGHT } from '@/config/tmux-pane-config';
import { resolveOpencodePaneWidthChecked } from './opencode-pane-width';
import { createLogger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/errors';
import {
  beginAgentSession,
  buildAgentLaunchCommandLine,
} from '@/lib/session/agent-session-lifecycle';
import {
  attachOpencodeV2EventStream,
  opencodeV2Target,
  releaseOpencodeV2Server,
  reserveOpencodeV2Server,
  resumeOpencodeV2EventStream,
} from '@/lib/hooks/sources/opencode-v2/runtime';
import {
  fetchOpencodeV2ActiveSessions,
  fetchOpencodeV2Config,
  fetchOpencodeV2SessionPermissionIds,
  interruptOpencodeV2Session,
  OPENCODE_V2_INTERRUPT_TIMEOUT_MS,
  probeOpencodeV2Server,
  replyOpencodeV2Permission,
} from '@/lib/hooks/sources/opencode-v2/client';
import { getOpencodeV2PasswordFilePath, readOpencodeV2Password } from '@/lib/hooks/sources/opencode-v2/secrets';
import { getAssignedOpencodeV2Port } from '@/lib/hooks/sources/opencode-v2/ports';
import { isOpencodeV2Subscribed } from '@/lib/hooks/sources/opencode-v2/subscription';
import {
  OPENCODE_V2_CLI_TOOL_ID,
  OPENCODE_V2_COMMAND,
} from '@/lib/hooks/sources/opencode-v2/tool-id';
import { OPENCODE_V2_EXIT_COMMAND_TEXT, verifyGracefulExit } from './graceful-exit';
import {
  TUI_TEXT_INPUT_WAIT_MS,
  OPENCODE_INTERRUPT_SECOND_ESCAPE_DELAY_MS,
  OPENCODE_V2_EXIT_WAIT_MS,
  OPENCODE_V2_COMPOSER_WAIT_MS,
  OPENCODE_V2_MODEL_STABLE_MS,
  OPENCODE_V2_MODEL_SETTLE_MAX_MS,
  OPENCODE_V2_MODEL_POLL_MS,
} from '@/config/cli-tool-timing-config';
import { missingToolError } from './install-hints';
import {
  parseOpencodeVersionOutput,
  resolveOpencodeV2Executable,
} from './opencode-executable';
import { withLaunchScreenCleared } from '@/lib/session/launch-screen';
import { launchCwdRecheck } from '@/lib/session/role-launch';
import { roleLaunchCwdReaderForPane } from '@/lib/agent-roles/pane-env';

const logger = createLogger('cli-tools/opencode-v2');

const execFileAsync = promisify(execFile);

/** Interval between composer polls (launch and send). */
export const OPENCODE_V2_READY_POLL_INTERVAL_MS = 500;

/** Composer polls after the launch line before giving up (30 s at 500 ms). */
export const OPENCODE_V2_READY_MAX_ATTEMPTS = 60;

/** Rows captured when looking for the composer. The pane is 200 rows tall. */
const OPENCODE_V2_READY_CAPTURE_LINES = OPENCODE_PANE_HEIGHT;

/**
 * How long a failed lazy resume is not retried (ms). `isRunning` is polled, and
 * a server that is really gone must not be probed on every poll.
 */
export const OPENCODE_V2_RESUME_RETRY_MS = 30_000;

/**
 * The panes a launch of this tool typed its launch line into, by tmux session
 * name, each with its launch's number (Issue #4775).
 *
 * A mark means "this pane's TUI is new: its model row may still swap the
 * fallback model for the user's default", so the first send waits for that row
 * to settle ({@link OpenCodeV2Tool.sendMessage}). Placed right after the launch
 * line (a launch that throws later leaves it), and dropped when a send's
 * readiness under the input lock passed on the settled row, when the wait ends
 * on a row it never could read, and by {@link OpenCodeV2Tool.killSession}. A
 * pane with no mark — reused, launched by another process, or left by a
 * CommandMate restart — sends exactly as before.
 *
 * On `globalThis`, not on the instance: the send route, the terminal route, the
 * relay and the timers may each hold their own copy of this module (`next dev`
 * bundles routes separately), and they all send to the same panes.
 */
interface OpencodeV2FreshPanes {
  /** The last launch number handed out. */
  launches: number;
  /** Session name -> the number of the launch that marked it. */
  marks: Map<string, number>;
}

declare global {
  // eslint-disable-next-line no-var
  var __opencodeV2FreshPanes: OpencodeV2FreshPanes | undefined;
}

const freshPanes = getOrInitGlobal('__opencodeV2FreshPanes', () => ({ launches: 0, marks: new Map<string, number>() }));

function markFreshPane(sessionName: string): void {
  freshPanes.launches += 1;
  freshPanes.marks.set(sessionName, freshPanes.launches);
}

/** Drop `sessionName`'s mark: always, or only while it is still launch `mark`'s. */
function dropFreshPane(sessionName: string, mark?: number): void {
  if (mark === undefined || freshPanes.marks.get(sessionName) === mark) freshPanes.marks.delete(sessionName);
}

/**
 * The panes a `--model` launch opened on a conversation the server created with
 * that model, by tmux session name (Issue #4775 PR2): the conversation's ID, the
 * model, the worktree. Every send to such a pane confirms the model right before
 * its first key and after the body ({@link OpenCodeV2Tool.sendMessage}).
 *
 * Set when the wrapper was handed the ID; forgotten when any later launch line
 * is typed into the pane (a relaunch without a model is not checked) and by
 * {@link OpenCodeV2Tool.killSession}. On `globalThis` for the same reason as
 * {@link freshPanes}.
 */
interface OpencodeV2ModelLaunch {
  sessionId: string;
  model: OpencodeV2ModelRef;
  directory: string;
}

/**
 * The `--model` requests whose own sends a pane's model launch waits for (Issue #4775 PR2): their IDs
 * (the send fence's tickets) and the launch's record. Kept apart from the record, so a relaunch by
 * another request's send (which forgets the record) or a stop leaves it for the requests' own sends.
 * Review r4 F-2: the request that started the launch and those that joined it with its model.
 */
interface OpencodeV2OwnSendWait {
  requestIds: Set<string>;
  entry: OpencodeV2ModelLaunch;
}

/** The requests a launch in progress is for (review r4 F-2): its model, and the IDs its wait will hold. */
interface OpencodeV2LaunchAsk {
  model: string | undefined;
  requestIds: Set<string>;
}

declare global {
  // eslint-disable-next-line no-var
  var __opencodeV2ModelLaunches: Map<string, OpencodeV2ModelLaunch> | undefined;
  // eslint-disable-next-line no-var
  var __opencodeV2OwnSendWaits: Map<string, OpencodeV2OwnSendWait> | undefined;
  // eslint-disable-next-line no-var
  var __opencodeV2LaunchAsks: Map<string, OpencodeV2LaunchAsk> | undefined;
}

const modelLaunches = getOrInitGlobal('__opencodeV2ModelLaunches', () => new Map<string, OpencodeV2ModelLaunch>());
const ownSendWaits = getOrInitGlobal('__opencodeV2OwnSendWaits', () => new Map<string, OpencodeV2OwnSendWait>());
const launchAsks = getOrInitGlobal('__opencodeV2LaunchAsks', () => new Map<string, OpencodeV2LaunchAsk>());

/** Forget a pane's record and its wait, only while they are still `entry`'s (Issue #4775 PR2, review r3 R3-2). */
function forgetModelLaunch(sessionName: string, entry: OpencodeV2ModelLaunch): void {
  if (modelLaunches.get(sessionName) === entry) modelLaunches.delete(sessionName);
  if (ownSendWaits.get(sessionName)?.entry === entry) ownSendWaits.delete(sessionName);
}

/** The refusal of a `--model` launch (Issue #4775 PR2): nothing typed, the TUI not opened. */
function modelLaunchRefusal(why: string): Error {
  return Object.assign(
    new Error(
      `The OpenCode V2 --model launch was refused: ${why}. Nothing was typed (Issue #4775). ` +
        'Stop the session, then send again with --model.'
    ),
    { code: OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE }
  );
}

/**
 * A send to a pane a `--model` launch opened, whose TUI was relaunched (without
 * the model, so on the default one) or stopped before the first key (Issue #4775 PR2).
 */
function relaunchedModelPane(launch: OpencodeV2ModelLaunch): Error {
  return Object.assign(
    new Error(
      `The OpenCode V2 TUI that held the conversation ${launch.sessionId} ` +
        `(${launch.model.providerID}/${launch.model.id}#${launch.model.variant}) had exited and was relaunched ` +
        'without --model, so nothing was typed (Issue #4775). Stop the session and send again with --model.'
    ),
    { code: OPENCODE_V2_SESSION_MODEL_UNCONFIRMED_CODE }
  );
}

/** Whether the launch line runs the wrapper (its own server), not the standalone fallback. */
const WRAPPER_LINE = /(?:^|\s)--password-file\s/;

/** The label the readiness refusal under the input lock names (`OpenCode V2 prompt not ready …`). */
const OPENCODE_V2_READINESS_LABEL = 'OpenCode V2';

/** A code point a terminal draws two columns wide: CJK, kana, hangul, full-width forms, and emoji drawn as such. */
const WIDE_CHARACTER =
  /(?![\p{M}\u{1f1e6}-\u{1f1ff}])(?:[\u1100-\u115f\u2e80-\u303e\u3041-\u3247\u3250-\u4dbf\u4e00-\ua4cf\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation})/gu;
/** Stands for a wide character's second column. Private use: not a column of text, and taken out of the title again. */
const WIDE_CHARACTER_PAD = '\u{e000}';
/**
 * How many columns wider than its own title row's text a dialog's painted box may be.
 * Every saved dialog is 8 wider (four columns of padding each side); a painted code
 * block or diff in a reply runs on to the conversation's edge (51 and 55 measured).
 */
const DIALOG_TITLE_MAX_SLACK_COLUMNS = 16;

/**
 * The title of the dialog open on the pane, or null (Issue #4705). Three reads ask it:
 * `waitForComposer`, `settleFreshModelRow` and `modelRowReadiness`. Two reads before the
 * first key do not: the one under the input lock on a pane with no launch mark, and
 * `confirmModelBeforeKeys`.
 *
 * The title row first ({@link findOpencodeV2DialogTitle}). It misses a dialog whose
 * title row still shows the conversation on its left — a real 2.6.7 pane
 * (`tests/fixtures/opencode-v2-live-4705/p2-open.ansi`) — or whose title leaves fewer
 * than eight spaces before `esc`. Then the painted box
 * ({@link detectOpenCodeModalOverlay}), held to the width of its own title row.
 *
 * That reader counts a wide character as one column, so Japanese on the title row moves
 * the box's edges off the other rows' and hides the dialog. Each wide character is
 * therefore followed by one pad for that read only, and the pads are taken out of the
 * title again.
 *
 * Known limits. A dialog the title row does not show is still missed when:
 *  - the capture has no colours, or the theme paints no box;
 *  - its title is 48 columns or more (at 80 columns);
 *  - an emoji sequence (a character + FE0F, a keycap, a skin tone, a ZWJ sequence) is
 *    left of the title or in it: its columns are counted wrong, and the box's edges move;
 *  - a painted block in the reply has as many rows as the dialog or more (blocks with the
 *    same edges count as one) and a row ending in `esc` among its first three: that block
 *    is read in the dialog's place;
 *  - the column just left of the box holds `│`, `┃` or `╹`.
 * The other way, a painted block in a reply, of any width, is taken for a dialog and the
 * send refused when one of its first three rows is `<text>  esc` and the block is wider
 * than that text by no more than the slack.
 *
 * @param frame - The capture with its ANSI intact (`capture-pane -e`)
 */
function findOpenDialogTitle(frame: string): string | null {
  const title = findOpencodeV2DialogTitle(stripAnsi(frame));
  if (title !== null) return title;
  const box = detectOpenCodeModalOverlay(frame.replace(WIDE_CHARACTER, `$&${WIDE_CHARACTER_PAD}`));
  if (box === null) return null;
  if (box.right - box.left - visibleWidth(box.headerText) > DIALOG_TITLE_MAX_SLACK_COLUMNS) return null;
  return box.headerText.replaceAll(WIDE_CHARACTER_PAD, '').replace(/\s+esc$/, '');
}

/** The refusal for a dialog over the composer (Issue #2971), one wording for every wait that finds one. */
function composerDialogRefusal(dialog: string): Error {
  return new Error(
    `OpenCode V2 composer not available: the "${dialog}" dialog is open. ` +
      'Close it (esc) or finish the choice, then send again'
  );
}

/**
 * The version `opencode2 --version` reports, or null when the output is not
 * OpenCode V2's. Issue #2939: the same rule OpenCode 1.x is told apart by
 * (`./opencode-executable`), so `1.18.33` is not V2 and `opencode v2.0.18` is.
 */
export function parseOpencodeV2Version(output: string): string | null {
  const info = parseOpencodeVersionOutput(output);
  return info?.generation === 'v2' ? info.version : null;
}

/** A bare `/<name>`: a slash command with no argument and no whitespace at all. */
const BARE_SLASH_COMMAND = /^\/\S+$/;

/**
 * The text to type for `message` (Issue #2950).
 *
 * The TUI opens its command dropdown on any composer text starting with `/`,
 * and while it is open Enter picks a row instead of submitting — so a bare
 * `/probe-agentsskills` sits in the composer ("No matching commands") and runs
 * nothing, while `/probe-agentsskills ` (one trailing space) closes the
 * dropdown and runs. The palette already inserts `` `${trigger} ` `` (see
 * `loadOpencodeSkills` in `@/lib/slash-commands`, "The trailing space is
 * load-bearing"), but the send route trims the body, so the space never
 * arrives. It is put back here, and only for a bare `/<name>`: a command with
 * an argument already has a space after the name, and ordinary text does not
 * open the dropdown.
 */
export function toOpencodeV2ComposerText(message: string): string {
  return BARE_SLASH_COMMAND.test(message) ? `${message} ` : message;
}

/**
 * The leader-chord letters OpenCode V2 2.0.18 answers on its home screen, as
 * sent by `OpencodeQuickKeys`' v2 strip (Issue #2966): `a` agents, `l`
 * sessions, `m` models. `n` (new session) is also sent, but is already in
 * {@link NAVIGATION_KEY_VALUES} (#2254), so it is not listed twice.
 *
 * Deliberately narrower than v1's `OPENCODE_CHORD_ONLY_VALUES`. Measured on
 * 2.0.18 (private tmux socket, 80 columns, isolated `HOME` / XDG dirs):
 * `ctrl+x t` is not `theme_list` any more — on the home screen the leader lets
 * the `t` through into the composer, and inside a session it opens a terminal
 * pane. `g` / `u` / `r` / `c` work only inside a session and type their letter
 * into the composer otherwise; the strip does not offer them for v2 (see
 * `OpencodeQuickKeys`), so they are not declared either.
 */
const OPENCODE_V2_CHORD_ONLY_VALUES = ['a', 'l', 'm'] as const;

/**
 * Everything an OpenCode V2 pane may be sent through `/special-keys`: the base
 * pad plus the `ctrl+x` leader, `ctrl+p` / `ctrl+t`, and the three chord
 * letters above (Issue #2966).
 */
export const OPENCODE_V2_NAVIGATION_KEY_VALUES: readonly TerminalKey[] = [
  ...NAVIGATION_KEY_VALUES,
  OPENCODE_LEADER_KEY,
  ...OPENCODE_DIRECT_KEY_VALUES,
  ...OPENCODE_V2_CHORD_ONLY_VALUES,
];

export class OpenCodeV2Tool extends BaseCLITool {
  readonly id: CLIToolType = OPENCODE_V2_CLI_TOOL_ID;
  readonly name = 'OpenCode V2';
  readonly command = OPENCODE_V2_COMMAND;

  /** Last lazy-resume attempt per session name, for {@link OPENCODE_V2_RESUME_RETRY_MS}. */
  private readonly resumeAttemptedAt = new Map<string, number>();

  /**
   * Issue #4775 PR2 (review r4 F-2): a `--model` request that joins the launch in flight with that
   * launch's model (base `startSession` → `runSessionLaunch`'s join branch) has an own send too: its ID
   * goes on the launch's ask before it joins. Another model is refused at the join; a plain one adds nothing.
   * Synchronous up to the base call, so the flight is still registered in this tick.
   */
  override startSession(worktreeId: string, worktreePath: string, instanceId?: string, model?: string): Promise<void> {
    const requestId = currentSendRequestId();
    if (model !== undefined && requestId !== null) {
      let sessionName: string | null = null;
      try {
        sessionName = this.getSessionName(worktreeId, instanceId);
      } catch {
        // the base refuses it
      }
      const ask = sessionName === null ? undefined : launchAsks.get(sessionName);
      if (sessionName !== null && ask?.model === model && isSessionLaunchInFlight(sessionName)) ask.requestIds.add(requestId);
    }
    return super.startSession(worktreeId, worktreePath, instanceId, model);
  }

  /**
   * Declare the keys OpenCode V2's quick keys send (Issue #2966).
   *
   * Without this override the route validates against the base pad and answers
   * 400 for `C-p` / `C-t` / `C-x`, so the palette, the variant cycle and every
   * leader chord on the strip would be unsendable. The leader is `ctrl+x`, the
   * same default as v1 — 2.0.18's own palette prints `ctrl+x m`, `ctrl+x a`,
   * `ctrl+x l`, `ctrl+x n`.
   *
   * @returns This tool's {@link NavigationKeySpec}
   */
  navigationKeys(): NavigationKeySpec {
    return {
      keys: OPENCODE_V2_NAVIGATION_KEY_VALUES,
      leaderKey: OPENCODE_LEADER_KEY,
    };
  }

  /**
   * Installed means an executable that identifies itself as OpenCode V2
   * (`opencode v<semver>`, D1): `opencode2`, or — Issue #2939 — an `opencode`
   * that answers as V2, for an operator who has V2 under that name only.
   */
  async isInstalled(): Promise<boolean> {
    return (await resolveOpencodeV2Executable()).executable !== null;
  }

  /**
   * Whether the instance's tmux session exists.
   *
   * A live session this process holds no subscription for — a pane that
   * outlived a CommandMate restart — gets its event stream back here, fire and
   * forget and at most every {@link OPENCODE_V2_RESUME_RETRY_MS}, so status
   * comes from the server again as soon as anything polls the pane.
   */
  async isRunning(worktreeId: string, instanceId?: string): Promise<boolean> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    const running = await hasSession(sessionName);
    if (running) this.resumeInBackground(worktreeId, sessionName, instanceId);
    return running;
  }

  private resumeInBackground(worktreeId: string, sessionName: string, instanceId?: string): void {
    const target = opencodeV2Target(worktreeId, instanceId);
    if (isOpencodeV2Subscribed(target)) return;
    const now = Date.now();
    const last = this.resumeAttemptedAt.get(sessionName);
    if (last !== undefined && now - last < OPENCODE_V2_RESUME_RETRY_MS) return;
    this.resumeAttemptedAt.set(sessionName, now);
    void (async () => {
      try {
        const worktreePath = await getSessionWorkingDirectory(sessionName);
        if (worktreePath === null) return;
        await resumeOpencodeV2EventStream(target, worktreePath);
      } catch (error: unknown) {
        logger.debug('opencode-v2-lazy-resume-failed', { error: getErrorMessage(error) });
      }
    })();
  }

  /**
   * @param model - Issue #4775 PR2: `providerID/modelID#variant` for a new
   *   launch — its conversation is created with this model and the TUI opened on
   *   it, or the launch is refused with nothing typed
   */
  protected async launchSession(
    worktreeId: string,
    worktreePath: string,
    instanceId?: string,
    model?: string
  ): Promise<void> {
    // Issue #4775 PR2: a model that does not parse is refused before anything.
    const requested = model === undefined ? null : parseOpencodeV2Model(model);
    if (model !== undefined && requested === null) {
      throw modelLaunchRefusal(`"${model}" is not providerID/modelID#variant`);
    }
    // Review r3 R3-1 / r4 F-2: the requests this launch is for — the one that starts it (its send fence
    // ticket, read in its own context; none without one) and those that join it ({@link startSession}).
    // Set before the first await: a join comes only while the launch is in flight.
    const ask: OpencodeV2LaunchAsk = { model, requestIds: new Set<string>() };
    const startingRequest = currentSendRequestId();
    if (startingRequest !== null) ask.requestIds.add(startingRequest);
    try {
      launchAsks.set(this.getSessionName(worktreeId, instanceId), ask);
    } catch {
      // a name that does not validate is refused below
    }
    // Issue #2939: the file that answered as V2 is the file the line runs.
    const executable = (await resolveOpencodeV2Executable()).executable;
    if (!executable) {
      throw missingToolError(this);
    }

    const sessionName = this.getSessionName(worktreeId, instanceId);
    const target = opencodeV2Target(worktreeId, instanceId);
    // Issue #3296: the "sidebar visible" warn is off for v2 (see opencode-pane-width.ts).
    const paneWidth = resolveOpencodePaneWidthChecked({ warnSidebar: false });
    const geometry = { windowWidth: paneWidth, windowHeight: OPENCODE_PANE_HEIGHT };

    const exists = await hasSession(sessionName);
    if (exists) {
      await this.reconcileExistingSession(sessionName, worktreePath, geometry);
      if (await this.isToolLive(sessionName, { confirm: true })) {
        // Issue #4775 PR2: a TUI already up was not opened on a conversation with this model.
        if (requested !== null) throw modelLaunchRefusal('the TUI is already running; stop it and send again');
        await resumeOpencodeV2EventStream(target, worktreePath);
        logger.info('opencode-v2-session-exists');
        return;
      }
      logger.warn('opencode-v2-session-relaunch', { sessionName });
      // The pane is back at its shell, so whatever it held is gone with it.
      await releaseOpencodeV2Server(target);
    }

    beginAgentSession(target);

    try {
      if (!exists) {
        await this.createLaunchPane(sessionName, worktreePath);
      }

      fenceGate('geometry');
      try {
        await execFileAsync('tmux', [
          'resize-window', '-t', exactTarget(sessionName),
          '-x', String(geometry.windowWidth), '-y', String(geometry.windowHeight),
        ]);
      } catch {
        // Non-fatal, as for v1: the TUI still starts at whatever size it gets.
      }

      // Port and password first: the launch line is built from both.
      const port = await reserveOpencodeV2Server(target, worktreePath);
      if (port === null) {
        logger.warn('opencode-v2-launch-without-server', { worktreeId, instanceId });
      }

      // Issue #3981: in one writer's turn of the input lock; the readiness
      // wait below stays outside it.
      const launchCommand = buildAgentLaunchCommandLine({ target, executablePath: executable.path, worktreePath });
      // Issue #4775 PR2: a model launch needs the wrapper (its own server) and hands
      // it a session file of this launch's own, so an earlier launch's is never read.
      let plan: { file: string; port: number; model: OpencodeV2ModelRef } | null = null;
      if (requested !== null) {
        if (port === null || !WRAPPER_LINE.test(launchCommand)) {
          throw modelLaunchRefusal('the instance has no server of its own (standalone launch)');
        }
        plan = { file: opencodeV2SessionFilePath(getOpencodeV2PasswordFilePath(target)), port, model: requested };
      }
      // Issue #4775 PR2: whatever this line opens, it is not an earlier model launch's conversation.
      modelLaunches.delete(sessionName);
      // Issue #4233: a role composed against the worktree's cwd checks it again
      // in the same turn, just before the line (unchanged) is typed.
      const recheck = launchCwdRecheck(roleLaunchCwdReaderForPane(target));
      const launchedAt = Date.now();
      await this.typeLaunchLines(sessionName, [
        ...(recheck ? [recheck] : []),
        withLaunchScreenCleared(plan === null ? launchCommand : `${launchCommand} --session-file ${shellQuote(plan.file)}`),
      ]);
      // Issue #4775: a new TUI from here on — its first send waits for the model row.
      markFreshPane(sessionName);
      let mine: OpencodeV2ModelLaunch | undefined;
      if (plan !== null) {
        const sessionId = await this.openModelConversation(target, { port: plan.port, worktreePath }, plan.model, plan.file, launchedAt);
        mine = { sessionId, model: plan.model, directory: worktreePath };
        modelLaunches.set(sessionName, mine);
        // Review r3 R3-1 / r4 F-2: only the requests that asked for the model have an own send (no request ID: none).
        ownSendWaits.set(sessionName, { requestIds: ask.requestIds, entry: mine });
      }

      const ready = await this.waitForReady(sessionName);
      // Issue #4775 PR2: a TUI that never showed its composer on that conversation (it exited) is not
      // left for the send to relaunch on the default model.
      // (`mine` is there exactly when `plan` is: the conversation's own steps throw otherwise.)
      if (mine !== undefined && !ready) {
        // Nothing of this launch is left to check or to stop on — and nothing of a later launch is touched.
        forgetModelLaunch(sessionName, mine);
        throw modelLaunchRefusal('the TUI did not show its composer on the conversation');
      }
      await attachOpencodeV2EventStream(target);
      logger.info('started-opencode-v2-session');
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      const wrapped = new Error(`Failed to start OpenCode V2 session: ${getErrorMessage(error)}`);
      // Issue #4775 PR2: a refused model launch keeps its code through the wrap.
      if ((error as { code?: unknown }).code === OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE) {
        throw Object.assign(wrapped, { code: OPENCODE_V2_MODEL_LAUNCH_REFUSED_CODE });
      }
      throw wrapped;
    }
  }

  /**
   * The model launch's own steps, after its line (Issue #4775 PR2): wait for the
   * server to list the model, create the conversation with it ONCE, and hand the
   * wrapper its ID only when the server answered that model. Any other end
   * hands the wrapper a refusal — it exits without opening the TUI, so the TUI
   * is never opened on the default model instead — and throws.
   *
   * @returns The conversation's ID, as the server returned it
   * @throws The model launch's refusal
   */
  private async openModelConversation(
    target: ReturnType<typeof opencodeV2Target>,
    where: { port: number; worktreePath: string },
    requested: OpencodeV2ModelRef,
    sessionFile: string,
    launchedAt: number
  ): Promise<string> {
    let handed = false;
    try {
      const password = readOpencodeV2Password(target);
      if (password === null) throw modelLaunchRefusal("the instance's server password could not be read");
      const server: OpencodeV2ServerRef = { port: where.port, password, directory: where.worktreePath };
      if (!(await waitForOpencodeV2ModelListed(server, requested, launchedAt))) {
        throw modelLaunchRefusal(
          `the server did not list ${requested.providerID}/${requested.id} with variant ${requested.variant} in time`
        );
      }
      // The one POST of this launch (never repeated). Not under a fence gate: the
      // fence's guard pins which files gate which calls (send-fence-ledger-4534).
      const created = await createOpencodeV2Session(server, requested);
      if (!created.ok) throw modelLaunchRefusal(created.reason);
      writeOpencodeV2SessionFile(sessionFile, created.id);
      handed = true;
      return created.id;
    } finally {
      if (!handed) writeOpencodeV2SessionFile(sessionFile, OPENCODE_V2_SESSION_FILE_REFUSED);
    }
  }

  /** Issue #4115: `GET /api/config`, the evidence that the server read the role (§14). */
  protected async readServerConfig(
    worktreeId: string,
    worktreePath: string,
    instanceId: string | undefined
  ): Promise<unknown> {
    const target = opencodeV2Target(worktreeId, instanceId);
    const port = getAssignedOpencodeV2Port(target);
    const password = readOpencodeV2Password(target);
    if (port === null || password === null) return null;
    return fetchOpencodeV2Config(port, password, worktreePath);
  }

  /** Poll until the composer is on screen (or give up quietly). */
  private async waitForReady(sessionName: string): Promise<boolean> {
    for (let attempt = 0; attempt < OPENCODE_V2_READY_MAX_ATTEMPTS; attempt++) {
      try {
        const output = stripAnsi(await capturePane(sessionName, OPENCODE_V2_READY_CAPTURE_LINES));
        if (isOpencodeV2ComposerVisible(output)) {
          logger.info('opencode-v2-composer-detected', { attempt });
          return true;
        }
      } catch {
        // The pane may not be readable yet; keep polling.
      }
      await new Promise((resolve) => setTimeout(resolve, OPENCODE_V2_READY_POLL_INTERVAL_MS));
    }
    logger.info('opencode-v2-ready-detection-timeout');
    return false;
  }

  /**
   * Wait for the composer before typing into it (D6).
   *
   * Issue #2971: a dialog open over the composer (model / variant picker,
   * Commands, Sessions, agents) leaves the footer on screen, so the composer
   * check alone passes and the text went into the dialog's filter. The send is
   * refused instead, on the first frame that shows one: the dialog is someone's
   * choice in progress, so it is neither dismissed (Escape would throw that
   * choice away) nor waited out (nothing closes it but a person). Issue #4705:
   * a dialog the title row alone does not show is refused too
   * ({@link findOpenDialogTitle}).
   *
   * @throws When a dialog is open, or when the composer does not appear within
   *   {@link OPENCODE_V2_COMPOSER_WAIT_MS}
   */
  private async waitForComposer(sessionName: string): Promise<void> {
    const deadline = Date.now() + OPENCODE_V2_COMPOSER_WAIT_MS;
    for (;;) {
      let dialog: string | null = null;
      try {
        const frame = await capturePane(sessionName, OPENCODE_V2_READY_CAPTURE_LINES);
        dialog = findOpenDialogTitle(frame);
        if (dialog === null && isOpencodeV2ComposerVisible(stripAnsi(frame))) return;
      } catch {
        // Treated as "not yet".
      }
      if (dialog !== null) throw composerDialogRefusal(dialog);
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, OPENCODE_V2_READY_POLL_INTERVAL_MS));
    }
    throw new Error('OpenCode V2 composer not ready: timed out waiting for it before sending');
  }

  /**
   * On a pane its own launch marked, wait for the composer's model row to read
   * the same for {@link OPENCODE_V2_MODEL_STABLE_MS} (Issue #4775).
   *
   * Right after a launch the TUI shows a fallback model and swaps in the user's
   * default once its list has loaded; a body typed in between starts the
   * conversation on the fallback. This waits that out by time — a mitigation,
   * not a guarantee: a list slower than the wait still loses.
   *
   * Reads every {@link OPENCODE_V2_MODEL_POLL_MS} (the first at once) until
   * {@link OPENCODE_V2_MODEL_SETTLE_MAX_MS} after the composer was found. A frame
   * with no readable row, or another row, starts the count again; so does a new
   * launch's mark. A dialog refuses at once, as {@link waitForComposer} does.
   * Settled first, the deadline second.
   *
   * @returns null for a pane with no mark (nothing changes for it), or for a row
   *   never read before the deadline (sent as before, with a warn log); else the
   *   readiness the sender asks again under the input lock: no dialog, and the
   *   same row. Passing it there is what drops the mark.
   * @throws Error with `code` {@link OPENCODE_V2_MODEL_UNCONFIRMED_CODE} when a
   *   row was read but did not settle in time — nothing typed, the mark kept
   */
  private async settleFreshModelRow(sessionName: string): Promise<InputReadiness | null> {
    let mark = freshPanes.marks.get(sessionName);
    if (mark === undefined) return null;
    const deadline = Date.now() + OPENCODE_V2_MODEL_SETTLE_MAX_MS;
    let held: string | null = null;
    let heldSince = 0;
    let everRead = false;
    for (;;) {
      // A launch after this send began (killed and started again): its pane, counted afresh.
      const current = freshPanes.marks.get(sessionName);
      if (current !== undefined && current !== mark) {
        mark = current;
        held = null;
      }
      // The frame's time is when its capture started (taking it when the capture
      // returns would be the spec's frame time just as well).
      const at = Date.now();
      let dialog: string | null = null;
      let row: string | null = null;
      try {
        const frame = await capturePane(sessionName, OPENCODE_V2_READY_CAPTURE_LINES);
        dialog = findOpenDialogTitle(frame);
        row = readOpencodeV2ModelRow(stripAnsi(frame));
      } catch {
        // An unreadable frame: no row.
      }
      if (dialog !== null) throw composerDialogRefusal(dialog);
      if (row === null) {
        held = null;
      } else {
        everRead = true;
        if (row !== held) {
          held = row;
          heldSince = at;
        }
        if (at - heldSince >= OPENCODE_V2_MODEL_STABLE_MS) return this.modelRowReadiness(sessionName, row, mark);
      }
      if (at >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, OPENCODE_V2_MODEL_POLL_MS));
    }
    if (everRead) {
      logger.warn('opencode-v2-model-unconfirmed', { sessionName });
      throw Object.assign(
        new Error(
          `The model row of the new OpenCode V2 session ${sessionName} did not settle within ` +
            `${OPENCODE_V2_MODEL_SETTLE_MAX_MS}ms, so nothing was typed (Issue #4775). ` +
            'Check the model on the pane (`commandmate capture <worktree-id> --pane`), then send again.'
        ),
        { code: OPENCODE_V2_MODEL_UNCONFIRMED_CODE }
      );
    }
    logger.warn('opencode-v2-model-row-unreadable', { sessionName });
    dropFreshPane(sessionName, mark);
    return null;
  }

  /**
   * The sender's readiness under the input lock for a settled `row` (Issue #4775).
   * `mark` is the number of the launch whose pane this send saw settle (after a
   * relaunch mid-wait, the new one): a yes drops that launch's mark only.
   */
  private modelRowReadiness(sessionName: string, row: string, mark: number): InputReadiness {
    return {
      label: OPENCODE_V2_READINESS_LABEL,
      isReady: (frame: string): boolean => {
        const ready = findOpenDialogTitle(frame) === null && readOpencodeV2ModelRow(stripAnsi(frame)) === row;
        if (ready) dropFreshPane(sessionName, mark);
        return ready;
      },
    };
  }

  /** The server a model launch's checks read (Issue #4775 PR2), or null when its port or password is gone. */
  private modelLaunchServer(worktreeId: string, instanceId: string | undefined, launch: OpencodeV2ModelLaunch): OpencodeV2ServerRef | null {
    const target = opencodeV2Target(worktreeId, instanceId);
    const port = getAssignedOpencodeV2Port(target);
    const password = readOpencodeV2Password(target);
    return port === null || password === null ? null : { port, password, directory: launch.directory };
  }

  /**
   * Right before the first key on a pane a `--model` launch opened (Issue #4775
   * PR2): the conversation reads the model (`GET /api/session/{id}`), and the
   * composer's model row is there and does not read `(unavailable)`. The width
   * and the display name are not compared (40 columns drop the provider).
   *
   * @throws Error with `code` {@link OPENCODE_V2_SESSION_MODEL_UNCONFIRMED_CODE} — nothing typed
   */
  private async confirmModelBeforeKeys(
    sessionName: string,
    server: OpencodeV2ServerRef | null,
    launch: OpencodeV2ModelLaunch
  ): Promise<void> {
    const sameModel = server !== null && (await confirmOpencodeV2SessionModel(server, launch.sessionId, launch.model));
    let row: string | null = null;
    try {
      row = readOpencodeV2ModelRow(stripAnsi(await capturePane(sessionName, OPENCODE_V2_READY_CAPTURE_LINES)));
    } catch {
      // An unreadable frame: no row.
    }
    const rowShown = row !== null && !row.includes('(unavailable)');
    if (sameModel && rowShown) return;
    logger.warn('opencode-v2-session-model-unconfirmed', { sessionName, sameModel, rowShown });
    throw Object.assign(
      new Error(
        `The OpenCode V2 conversation ${launch.sessionId} could not be confirmed on ` +
          `${launch.model.providerID}/${launch.model.id}#${launch.model.variant} right before typing ` +
          `(${sameModel ? 'the model row is missing or unavailable' : 'the server did not read that model'}), ` +
          'so nothing was typed (Issue #4775). Stop the session and send again with --model.'
      ),
      { code: OPENCODE_V2_SESSION_MODEL_UNCONFIRMED_CODE }
    );
  }

  async sendMessage(worktreeId: string, message: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    // Issue #4775 PR2 (review r3 R3-1): the `--model` request's own send is the one whose request ID the
    // launch's wait holds, whichever send enters first; it takes the wait. Another request's send (no ID: none)
    // never does. Read before the relaunch below, which (without a model) forgets the record.
    // Review r4 F-2: it takes its own ID only; the other requests' stay for their own sends.
    const requestId = currentSendRequestId();
    const waiting = ownSendWaits.get(sessionName);
    const own = waiting !== undefined && requestId !== null && waiting.requestIds.delete(requestId) ? waiting.entry : undefined;
    if (own !== undefined && waiting?.requestIds.size === 0) ownSendWaits.delete(sessionName);

    await this.requireSession('OpenCode V2', worktreeId, instanceId, { relaunch: true });

    try {
      // Issue #4775 PR2: the `--model` request's own send whose pane was relaunched (or stopped) since:
      // not that conversation's model. A later send without --model goes on as today.
      if (own !== undefined && modelLaunches.get(sessionName) !== own) throw relaunchedModelPane(own);
      await this.waitForComposer(sessionName);
      // Issue #4775: outside the input lock; null for a pane no launch of ours marked.
      const readiness = await this.settleFreshModelRow(sessionName);
      // Issue #4775 PR2: a pane a `--model` launch opened confirms the model right before the first key.
      const launch = modelLaunches.get(sessionName);
      const server = launch === undefined ? null : this.modelLaunchServer(worktreeId, instanceId, launch);
      if (launch !== undefined) await this.confirmModelBeforeKeys(sessionName, server, launch);
      await sendMessageWithSubmitVerification({
        sessionName,
        message: toOpencodeV2ComposerText(message),
        cliToolId: OPENCODE_V2_CLI_TOOL_ID,
        composer: this.describeComposer(),
        ...(readiness !== null ? { readiness } : {}),
      });
      invalidateCache(sessionName);
      // Issue #4775 PR2: typed into that conversation; a model that does not read the same again is not `sent`.
      if (launch !== undefined && !(server !== null && (await confirmOpencodeV2SessionModel(server, launch.sessionId, launch.model)))) {
        logger.warn('opencode-v2-session-model-after-send', { sessionName });
        throw Object.assign(
          new Error(
            `The body was typed into the OpenCode V2 conversation ${launch.sessionId}, but its model did not read ` +
              `${launch.model.providerID}/${launch.model.id}#${launch.model.variant} afterwards (Issue #4775). ` +
              'Check the pane (`commandmate capture <worktree-id> --pane`) before sending again.'
          ),
          { code: OPENCODE_V2_SESSION_MODEL_AFTER_SEND_CODE }
        );
      }
      logger.info('sent-message-to-opencode-v2-session');
    } catch (error: unknown) {
      rethrowFenceRefusal(error);
      // Issue #4031: the cause keeps a failed `load-buffer`'s code (`classifySendFailure`).
      throw new Error(`Failed to send message to OpenCode V2: ${getErrorMessage(error)}`, { cause: error });
    }
  }

  /**
   * Stop the reply (Issue #4704): the server first, the keyboard when that does
   * not settle it.
   *
   * One Escape, the default, stops nothing here: V2 only draws `esc again to
   * interrupt`, takes it back after six seconds, and the reply runs to its end
   * (measured on 2.4.4). A second Escape while that label is up does stop it,
   * so that is the fallback, at v1's {@link OPENCODE_INTERRUPT_SECOND_ESCAPE_DELAY_MS}.
   * With nothing running it stays the one Escape, which closes a dialog or
   * leaves shell mode as it always did.
   *
   * Like every tool's, it neither waits for nor ends a send in progress
   * (#3952). A failed request never comes out of it; a failed key does.
   *
   * Known limit: the keys typed when the server does not settle it can end the
   * next turn of a conversation that did not count as stopped (`false`: its turn
   * had just ended, or was already being stopped; or no answer in time), be there
   * one or more; and, when the second read cannot be read (no answer, another
   * shape, an entry not `running`), of one that did. The window is from the end
   * of its turn to the keys: seconds, at worst, as the other answers and the
   * second read are waited for. Chosen over failing to stop: a message can be
   * sent again.
   *
   * Known limit: an approval that opens after its conversation's list was read,
   * or that could not be rejected, can stay on the screen after its turn ended,
   * and the instance then reads as waiting on it until somebody closes it there.
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   */
  override async interrupt(worktreeId: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    try {
      const outcome = await this.interruptOverServer(worktreeId, instanceId);
      if (outcome === 'idle') {
        await super.interrupt(worktreeId, instanceId);
      } else if (outcome === 'undecided') {
        await sendSpecialKey(sessionName, 'Escape');
        await new Promise((resolve) => setTimeout(resolve, OPENCODE_INTERRUPT_SECOND_ESCAPE_DELAY_MS));
        await sendSpecialKey(sessionName, 'Escape');
      }
      logger.info('opencode-v2-interrupt', { outcome });
    } finally {
      // Whatever was done, or failed half-way, the cached capture is from before it.
      invalidateCache(sessionName);
    }
  }

  /**
   * Stop every conversation the instance's server says is running (Issue #4704).
   *
   * All of them, side by side: nothing in the list says which one the TUI is
   * showing, and the subscription's last-heard-from conversation may be a
   * subagent's. One that {@link stopConversation} did not confirm counts once a
   * second read no longer lists it.
   *
   * A conversation that was confirmed and is listed again is taken to be in its
   * next turn. A key goes to whatever the TUI shows, which may be that turn, so
   * from there only requests are used: one more stop to each that is still
   * unconfirmed. Its approvals are not read again: they may be its next turn's.
   *
   * @returns `stopped`: each one was confirmed, or was no longer running when
   *   read again. `idle`: nothing was running, no stop was sent. `left-running`:
   *   one may still be running, and no key may be typed (a stopped one is in its
   *   next turn). `undecided`: the server cannot be asked, did not answer, or
   *   still lists one that was not stopped
   */
  private async interruptOverServer(
    worktreeId: string,
    instanceId: string | undefined
  ): Promise<'stopped' | 'idle' | 'left-running' | 'undecided'> {
    try {
      const target = opencodeV2Target(worktreeId, instanceId);
      const port = getAssignedOpencodeV2Port(target);
      const password = readOpencodeV2Password(target);
      if (port === null || password === null) return 'undecided';

      const running = await fetchOpencodeV2ActiveSessions(port, password);
      if (running === null) return 'undecided';
      if (running.length === 0) return 'idle';

      const answers = await Promise.all(running.map((id) => this.stopConversation(port, password, id)));
      const confirmed = running.filter((_id, index) => answers[index]);
      const unconfirmed = running.filter((id) => !confirmed.includes(id));
      if (unconfirmed.length === 0) return 'stopped';

      const still = await fetchOpencodeV2ActiveSessions(port, password);
      if (still === null) return 'undecided';
      const left = unconfirmed.filter((id) => still.includes(id));
      if (left.length === 0) return 'stopped';
      if (!confirmed.some((id) => still.includes(id))) return 'undecided';

      const retried = await Promise.all(left.map((id) => interruptOpencodeV2Session(port, password, id)));
      return retried.every((stopped) => stopped === true) ? 'stopped' : 'left-running';
    } catch {
      // Nothing on this route may keep the keys from going out.
      return 'undecided';
    }
  }

  /**
   * Stop one conversation: reject every approval it waits on, then interrupt it
   * (Issue #4704).
   *
   * In that order: an interrupt takes an approval off the server's list without
   * telling the TUI, whose dialog then stays (seen on 2.6.7), and an approval
   * off the list can no longer be answered. The answer is always `reject`, and
   * without a `message`: with one the turn goes on (read in OpenCode's source at
   * 2.6.7, not measured). Whatever becomes of the list or the rejections, the
   * interrupt is sent.
   *
   * @returns Whether it is confirmed: the interrupt answered `true` (the value,
   *   not the 200 it gives either way), or a rejection was accepted. That ends
   *   the turn by itself (seen on 2.4.4, from the TUI), so the interrupt may well
   *   find nothing running. A 404 to a rejection does not count: that approval
   *   was no longer waiting
   */
  private async stopConversation(port: number, password: string, sessionId: string): Promise<boolean> {
    const approvals = (await fetchOpencodeV2SessionPermissionIds(port, password, sessionId)) ?? [];
    const rejected = await Promise.all(
      approvals.map((id) =>
        replyOpencodeV2Permission(port, password, sessionId, id, 'reject', undefined, OPENCODE_V2_INTERRUPT_TIMEOUT_MS)
      )
    );
    const interrupted = await interruptOpencodeV2Session(port, password, sessionId);
    return interrupted === true || rejected.includes(true);
  }

  /**
   * Stop the TUI and, through the wrapper's trap, its server.
   *
   * `/exit` and a separate Enter first (the declared graceful sequence), then
   * the postcondition: the session gone AND the port no longer answering. If
   * either fails the session is killed — the SIGHUP reaches the wrapper, whose
   * trap stops the server. Everything the instance held (subscription, port,
   * password file) is released at the end.
   */
  async killSession(worktreeId: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    const target = opencodeV2Target(worktreeId, instanceId);
    const port = getAssignedOpencodeV2Port(target);
    // Issue #4775 PR2 (review r3 R3-2): the model launch this stop ends; a later launch's is not its to forget.
    // Review r4 F-1: the requests' waits are not the stop's: their own sends still stop on what comes next.
    const stoppedLaunch = modelLaunches.get(sessionName);

    try {
      if (await hasSession(sessionName)) {
        await sendKeys(sessionName, OPENCODE_V2_EXIT_COMMAND_TEXT, false);
        await new Promise((resolve) => setTimeout(resolve, TUI_TEXT_INPUT_WAIT_MS));
        await sendSpecialKeys(sessionName, ['Enter']);
        await new Promise((resolve) => setTimeout(resolve, OPENCODE_V2_EXIT_WAIT_MS));

        const verdict = await verifyGracefulExit({
          sessionAlive: () => hasSession(sessionName),
          portAnswering:
            port === null
              ? null
              : async () => (await probeOpencodeV2Server(port, '')).kind !== 'unreachable',
        });
        if (!verdict.ok) {
          logger.info('opencode-v2-graceful-exit-postcondition-unmet', {
            sessionName,
            reason: verdict.reason,
            ...(port !== null ? { port } : {}),
          });
          await killSession(sessionName);
        }
      } else {
        await killSession(sessionName);
      }
      invalidateCache(sessionName);
      this.resumeAttemptedAt.delete(sessionName);
      // Logged unconditionally: after a successful `/exit` no tmux kill runs, so
      // there is no `killed` value to test, unlike `requestExitAndKill` in
      // base.ts (logs only when the kill returned true) (#3232).
      logger.info('stopped-opencode-v2-session');
    } catch (error: unknown) {
      logger.error('session:stop-failed', { error: getErrorMessage(error) });
      throw error;
    } finally {
      // Issue #4775: whatever the stop did, the next launch is a new TUI with its own mark.
      dropFreshPane(sessionName);
      // Issue #4775 PR2: and the pane no longer holds the model launch's conversation.
      if (modelLaunches.get(sessionName) === stoppedLaunch) modelLaunches.delete(sessionName);
      await releaseOpencodeV2Server(target);
    }
  }
}
