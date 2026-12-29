/**
 * tmux session management
 * Provides functions to manage tmux sessions for Claude CLI integration
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { invalidateCache } from './tmux-capture-cache';
import { hasHumanClientAttached } from './geometry-delegation';
import { dropLegacyAliasByLegacyName } from './legacy-session-alias';
import { notifyTmuxSessionCreated } from './session-created-signal';
import { dropDisplayRecord } from './session-display-record';
import { classifyTmuxAnswer, TmuxUnansweredError, type TmuxAnswer } from './tmux-answer';
import { validateSessionName } from '@/lib/cli-tools/validation';
import { TMUX_HISTORY_LIMIT, TUI_PANE_HEIGHT, TUI_PANE_WIDTH } from '@/config/tmux-pane-config';
import { createLogger } from '@/lib/logger';
import { isShellPaneCommand } from '@/lib/detection/shared/shell-pane-command';
import { NAVIGATION_KEY_VALUES, type NavigationKey, type TerminalKey } from '@/types/terminal-keys';
import { isDirectInputEvent, type DirectInputEvent } from '../../types/direct-input';
import {
  escapeTrailingSemicolon,
  keySequenceArgs,
} from './key-sequence';
import {
  fenceBatchEnd,
  fenceBatchOpen,
  fenceBatchStep,
  fenceGate,
  isFenceRefusal,
  type FenceBatch,
} from '@/lib/session/terminal-fence';

const execFileAsync = promisify(execFile);
const logger = createLogger('tmux');

/**
 * Default timeout for tmux commands (5 seconds)
 */
const DEFAULT_TIMEOUT = 5000;

/**
 * Build an exact-match tmux target specifier (Issue #1156).
 *
 * tmux resolves a bare `-t <name>` target with prefix/fnmatch matching whenever
 * no session matches `<name>` exactly. Because instance session names are
 * prefixes of one another (`mcbd-<cli>-<wt>` is a prefix of `mcbd-<cli>-<wt>-2`),
 * an operation on the primary session silently leaks to the `-2` instance while
 * the primary is not running: `has-session` reports it "running", `capture-pane`
 * shows the wrong pane, `send-keys` delivers to the wrong instance, and
 * `kill-session` can kill the wrong session.
 *
 * Prefixing the target with `=` disables that fuzzy matching and forces an exact
 * session-name match. EVERY `-t` target in this module (and the control-mode
 * attach in tmux-control-client.ts) MUST go through this helper so no call site
 * can regress to prefix matching.
 *
 * The trailing `:` is REQUIRED, not cosmetic. tmux accepts a bare `=name` only
 * where a session target is expected (has-session/kill-session/set-option). For
 * commands that take a window/pane target (capture-pane/send-keys, and
 * resize-window in opencode.ts), `=name` is parsed as a pane spec and tmux fails
 * with `can't find pane: =name` — which broke ALL session display/send after the
 * initial #1156 fix. `=name:` (session `name`, unspecified window → active) is a
 * valid target for BOTH session and window/pane commands, and still forces exact
 * session matching (a non-existent `=primary:` yields `can't find session`, so it
 * never leaks to the prefix-colliding `-2` instance).
 *
 * @param sessionName - Exact tmux session name to target
 * @returns Target specifier with the `=` exact-match prefix and `:` session terminator
 */
export function exactTarget(sessionName: string): string {
  return `=${sessionName}:`;
}

/**
 * tmux session information
 */
export interface TmuxSession {
  name: string;
  windows: number;
  attached: boolean;
  /**
   * `#{session_path}` — the directory the session was created in (Issue #2865).
   * Empty string when tmux reports none. Used to tell this server's sessions
   * apart from a same-named session another CommandMate server created.
   */
  path: string;
  /**
   * `#{session_id}`: `$` and digits. With {@link serverPid} it tells the session
   * from one that had the same name before (Issue #5027). Both are absent when
   * the list did not say.
   */
  sessionId?: string;
  /** `#{pid}` of the tmux server; IDs start again with a new server. */
  serverPid?: number;
  /**
   * `#{pane_height}` of the active pane: the rows a capture has besides the
   * history (Issue #5027). Not the height of the window, which a split pane has
   * only a part of. Absent when the list did not say.
   */
  paneHeight?: number;
}

/**
 * Options for creating a tmux session
 */
export interface CreateSessionOptions {
  sessionName: string;
  workingDirectory: string;
  historyLimit?: number;  // scrollback バッファサイズ（デフォルト: TMUX_HISTORY_LIMIT）
  windowWidth?: number;   // ペイン幅（デフォルト: TUI_PANE_WIDTH）
  windowHeight?: number;  // ペイン高さ（デフォルト: TUI_PANE_HEIGHT、alternate screen TUIで十分な表示行数を確保。Issue #1163）
}

export interface SessionGeometryOptions {
  windowWidth?: number;
  windowHeight?: number;
  /**
   * Whether an attached human client vetoes the resize (Issue #2317, Phase D).
   *
   * Defaults to true, so every path that reconciles an EXISTING session — the
   * one a `--live` reader can be sitting in — stands down for them.
   * {@link createSession} passes false, and that is a fact rather than a
   * shortcut: the session is being created by this very call, so no client can
   * be attached to it yet and the probe could only ever answer "nobody".
   */
  respectAttachedClient?: boolean;
}

/**
 * Reconcile a session's window geometry without disrupting the running process.
 * Failures are intentionally non-fatal: geometry improves capture fidelity but
 * must never make an otherwise healthy CLI session unusable.
 *
 * ## It stands down while a human is attached (Issue #2317, Phase D)
 *
 * `commandmate attach --live` hands the window to the terminal looking at it so
 * the transcript is readable at all; every `send` to a running session reaches
 * here through `reconcileExistingSession()`, and snapping the canvas back to
 * 200x1000 mid-read would undo that under the reader's hands. So when the
 * geometry does NOT already match, this asks whether a NON-control-mode client
 * is attached and leaves the window alone if one is.
 *
 * Two properties of that ordering are load-bearing:
 *
 *  - the question is asked only on the path that would actually resize, so the
 *    overwhelmingly common "already correct" call still costs exactly the two
 *    tmux round-trips it always has;
 *  - it keys off a live client rather than off `@cm_delegated`, so a flag left
 *    behind by a CLI that was killed can never pin a window open forever — the
 *    next reconcile with nobody attached repairs it.
 *
 * @returns true when at least one tmux option was changed.
 */
export function reconcileSessionGeometry(
  sessionName: string,
  options: SessionGeometryOptions = {},
): Promise<boolean> {
  return reconcileGeometry(sessionName, options);
}

/**
 * {@link reconcileSessionGeometry}'s body. `batch` comes only from
 * {@link createSession} (Issue #4534): its two changes are then steps of the
 * creation; on their own each is confirmed by its gate.
 */
async function reconcileGeometry(
  sessionName: string,
  options: SessionGeometryOptions,
  batch?: FenceBatch,
): Promise<boolean> {
  const windowWidth = options.windowWidth ?? TUI_PANE_WIDTH;
  const windowHeight = options.windowHeight ?? TUI_PANE_HEIGHT;
  const target = exactTarget(sessionName);

  let currentMode: string | undefined;
  let currentWidth: number | undefined;
  let currentHeight: number | undefined;

  try {
    const modeResult = await execFileAsync(
      'tmux',
      ['show-window-options', '-v', '-t', target, 'window-size'],
      { timeout: DEFAULT_TIMEOUT },
    );
    currentMode = modeResult.stdout.trim();

    const sizeResult = await execFileAsync(
      'tmux',
      ['display-message', '-p', '-t', target, '#{window_width}|#{window_height}'],
      { timeout: DEFAULT_TIMEOUT },
    );
    const [width, height] = sizeResult.stdout.trim().split('|').map(Number);
    if (Number.isFinite(width)) currentWidth = width;
    if (Number.isFinite(height)) currentHeight = height;
  } catch {
    // Query failure is not decisive. Attempt the idempotent set/resize below.
  }

  const modeMatches = currentMode === 'manual';
  const sizeMatches = currentWidth === windowWidth && currentHeight === windowHeight;
  if (modeMatches && sizeMatches) return false;

  // Issue #2317: a human is reading this pane at their terminal's size. See the
  // docblock — asked here, after the cheap match, so the ordinary call is
  // unchanged.
  if ((options.respectAttachedClient ?? true) && (await hasHumanClientAttached(sessionName))) {
    logger.info('session-geometry:delegated-to-client', { sessionName });
    return false;
  }

  try {
    if (!modeMatches) {
      if (batch) fenceBatchStep(batch);
      else fenceGate('geometry');
      await execFileAsync(
        'tmux',
        ['set-window-option', '-t', target, 'window-size', 'manual'],
        { timeout: DEFAULT_TIMEOUT },
      );
    }
    if (!sizeMatches) {
      if (batch) fenceBatchStep(batch);
      else fenceGate('geometry');
      await execFileAsync(
        'tmux',
        ['resize-window', '-t', target, '-x', String(windowWidth), '-y', String(windowHeight)],
        { timeout: DEFAULT_TIMEOUT },
      );
    }
    return true;
  } catch (error: unknown) {
    // Issue #4534: the fence's refusal is not a geometry failure to swallow.
    if (isFenceRefusal(error)) throw error;
    logger.warn('session-geometry:reconcile-failed', {
      sessionName,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Options for capturing pane output
 */
export interface CapturePaneOptions {
  startLine?: number;  // -S オプション（デフォルト: -10000）
  endLine?: number;    // -E オプション（デフォルト: -）
}

/** What a read got back. `stdout` is `''` unless the command was `answered`. */
interface TmuxReading {
  answer: TmuxAnswer;
  stdout: string;
  /** What the command failed with; absent when it exited 0. */
  error?: unknown;
}

/**
 * Run a command that only asks tmux something, and say whether it was answered
 * (Issue #5027). The promise is kept before it is awaited because `child` hangs
 * on the promise, not on the result, and `child.killed` is the only trace of a
 * timeout that exited 0.
 */
async function askTmux(args: string[], options: { maxBuffer?: number } = {}): Promise<TmuxReading> {
  try {
    const running = execFileAsync('tmux', args, { timeout: DEFAULT_TIMEOUT, ...options });
    const result = (await running) as { stdout: string } | undefined;
    // Both optional: a test's stand-in for `execFile` may leave out `child`, or the result.
    const child = running.child as { killed?: boolean } | undefined;
    const answer = classifyTmuxAnswer({ ok: true, killed: child?.killed === true });
    // Output that broke off half way reads as a different, shorter answer.
    return { answer, stdout: answer === 'answered' ? (result?.stdout ?? '') : '' };
  } catch (error: unknown) {
    return { answer: classifyTmuxAnswer({ ok: false, error }), stdout: '', error };
  }
}

/**
 * Check if a tmux session exists
 *
 * @param sessionName - Name of the tmux session
 * @returns True if session exists, false otherwise. "Otherwise" includes a tmux
 *   that failed to answer, and a timeout can read as true; a caller that has to
 *   tell those apart uses {@link probeSession} or {@link readSessionIdentity}
 *
 * @example
 * ```typescript
 * const exists = await hasSession('my-session');
 * if (exists) {
 *   console.log('Session is running');
 * }
 * ```
 */
export async function hasSession(sessionName: string): Promise<boolean> {
  const { answer, error } = await askTmux(['has-session', '-t', exactTarget(sessionName)]);
  // Issue #2866: an adopted legacy session that is gone no longer serves its
  // new-format name, so the next start uses the new-format name. Only when tmux
  // said it is gone (Issue #5027): one that is still there would be lost.
  if (answer === 'absent') dropLegacyAliasByLegacyName(sessionName);
  return error === undefined;
}

/** What `tmux has-session` could say about a session (Issue #3329). */
export type SessionPresence = 'present' | 'absent' | 'unknown';

/**
 * Like {@link hasSession}, but keeps "tmux could not be asked" apart from "the
 * session does not exist" (Issue #3329). `hasSession` folds both into `false`,
 * which is right for its callers (nothing to send to, nothing to kill) and
 * wrong for the Auto-Yes poller, which waits for an absent session but must
 * count a failing tmux toward its error threshold.
 *
 * `has-session` exits 1 for a missing session, and also when no tmux server is
 * running (measured on tmux 3.5a: `error connecting to ...`, exit 1) — no
 * server means no session, so both are `absent`. The exit code alone does not
 * say so: a refused connection exits 1 too, and a timeout can exit 0, so the
 * answer is read by {@link classifyTmuxAnswer} (Issue #5027). Everything that is
 * neither "there" nor "absent" is `unknown`.
 *
 * @param sessionName - Name of the tmux session
 * @returns `present`, `absent`, or `unknown` when tmux gave no answer
 */
export async function probeSession(sessionName: string): Promise<SessionPresence> {
  const { answer } = await askTmux(['has-session', '-t', exactTarget(sessionName)]);
  if (answer === 'answered') return 'present';
  if (answer !== 'absent') return 'unknown';
  // Same side effect as in hasSession (Issue #2866).
  dropLegacyAliasByLegacyName(sessionName);
  return 'absent';
}

/** What tmux said about which session a name stands for (Issue #5027). */
export type SessionIdentity =
  | {
      readonly state: 'present';
      /** `#{session_id}`: `$` and digits. */
      readonly sessionId: string;
      /** `#{pid}` of the tmux server. */
      readonly serverPid: number;
      /** `#{session_path}`, or null when tmux reports none. */
      readonly path: string | null;
    }
  | { readonly state: 'absent' }
  /** No answer, or one that cannot be read. The session may well be there. */
  | { readonly state: 'unreadable' };

/**
 * Ask in one command whether a session exists and which directory it was created
 * in (Issue #5027). Two commands (`has-session`, then the path) can get one
 * answer and one timeout, and a timeout that exits 0 reads as "there, no path".
 *
 * For an unknown target `display-message -p` does not fail: it exits 0 with the
 * session's columns empty (measured on tmux 3.5a). The server's pid is asked for
 * so that this answer can be told from no output at all.
 *
 * Separated by `:`, not by a tab: where the locale is not UTF-8, tmux prints `_`
 * for every tab (measured on tmux 3.5a). An ID and a pid never hold a `:`.
 */
export async function readSessionIdentity(sessionName: string): Promise<SessionIdentity> {
  const { answer, stdout } = await askTmux([
    'display-message',
    '-p',
    '-t',
    exactTarget(sessionName),
    '#{session_id}:#{pid}:#{session_path}',
  ]);
  // No tmux means no session, but nothing said that this one is gone, so its
  // legacy alias stays.
  if (answer === 'not-installed') return { state: 'absent' };
  if (answer === 'unanswered') return { state: 'unreadable' };

  if (answer === 'answered') {
    // Not trimmed: the path is the last column and may hold `:` and end in a space.
    const [sessionId, pid, ...rest] = stdout.replace(/\n$/, '').split(':');
    if (rest.length === 0 || !/^\d+$/.test(pid)) return { state: 'unreadable' };
    const path = rest.join(':');
    if (/^\$\d+$/.test(sessionId)) {
      return { state: 'present', sessionId, serverPid: Number(pid), path: path === '' ? null : path };
    }
    if (sessionId !== '' || path !== '') return { state: 'unreadable' };
  }

  // Same side effect as in hasSession (Issue #2866).
  dropLegacyAliasByLegacyName(sessionName);
  return { state: 'absent' };
}

/**
 * The directory a session was created in, or null (Issue #2070).
 *
 * `#{session_path}` rather than `#{pane_current_path}`: the two differ as soon
 * as anything types `cd`, and only the first one is still the worktree root the
 * session was opened on. Measured on tmux 3.5a — a session created with
 * `-c /private/tmp` whose shell then `cd /usr`'d reported
 * `session_path=/private/tmp`, `pane_current_path=/usr`.
 *
 * Read by `BaseCLITool.relaunchIfToolExited`, which needs the worktree path to
 * rebuild a launch line for a pane whose agent has died. The pane itself is the
 * right source for it: a worktree row could have been moved or deleted since,
 * while the directory the pane is actually sitting in is the directory the
 * relaunched agent will actually run in.
 *
 * @param sessionName - Target session name
 * @returns The session's working directory, or null when tmux cannot say
 */
export async function getSessionWorkingDirectory(sessionName: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      ['display-message', '-p', '-t', exactTarget(sessionName), '#{session_path}'],
      { timeout: DEFAULT_TIMEOUT }
    );
    const dir = stdout.trim();
    return dir === '' ? null : dir;
  } catch {
    return null;
  }
}

/**
 * The foreground command of a session's pane (`#{pane_current_command}`), or
 * null when tmux cannot say (Issue #3089).
 *
 * Read by Claude's start wait to tell "the agent quit back to the shell" from
 * "the agent is still drawing": once the agent has exited, the pane's
 * foreground process is the login shell again (`bash`, `zsh`, `-zsh`, ...).
 *
 * @param sessionName - Target session name
 * @returns The command name, or null when the session or tmux is unavailable
 */
export async function getPaneCurrentCommand(sessionName: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      ['display-message', '-p', '-t', exactTarget(sessionName), '#{pane_current_command}'],
      { timeout: DEFAULT_TIMEOUT }
    );
    const command = stdout.trim();
    return command === '' ? null : command;
  } catch {
    return null;
  }
}

/**
 * Who holds a pane's terminal (Issue #4300):
 *
 *   - `shell`   - the pane's own shell (`pane_pid`) is in the foreground: tmux
 *                 names a shell AND `ps` says that shell's process group owns
 *                 the terminal (`tpgid == pane_pid`). The agent is not there.
 *   - `other`   - something else is in the foreground (the agent, or a wrapper
 *                 script that did not `exec` — tmux names it `bash`, but it
 *                 runs in its own process group, so `tpgid != pane_pid`).
 *   - `unknown` - it could not be read (tmux or `ps` failed, or answered
 *                 something unexpected).
 *
 * Only `shell` is evidence. A caller refuses on it and on nothing else.
 */
export type PaneForeground = 'shell' | 'other' | 'unknown';

/**
 * Read who holds a pane's terminal (Issue #4300, design `案 D`). One
 * `display-message`; `ps` is asked only when tmux names a shell, so a pane
 * running its agent costs no extra process. Never throws.
 *
 * @param sessionName - Target session name
 */
export async function readPaneForeground(sessionName: string): Promise<PaneForeground> {
  let command: string;
  let panePid: string;
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      ['display-message', '-p', '-t', exactTarget(sessionName), '#{pane_current_command}\t#{pane_pid}'],
      { timeout: DEFAULT_TIMEOUT }
    );
    const match = /^([^\t\n]+)\t(\d+)\s*$/.exec(String(stdout));
    if (match === null) return 'unknown';
    command = match[1].trim();
    panePid = match[2];
  } catch {
    return 'unknown';
  }
  if (command === '') return 'unknown';
  if (!isShellPaneCommand(command)) return 'other';
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'tpgid=', '-p', panePid], { timeout: DEFAULT_TIMEOUT });
    const tpgid = String(stdout).trim();
    if (!/^-?\d+$/.test(tpgid)) return 'unknown';
    return tpgid === panePid ? 'shell' : 'other';
  } catch {
    return 'unknown';
  }
}

/**
 * What {@link listSessions} asks for. `:` and not a tab, for the reason
 * {@link readSessionIdentity} gives. Only the path may hold a `:` (tmux allows
 * none in a session name), so it is the last column (Issue #2865, #5027).
 */
const SESSION_LIST_FORMAT =
  '#{session_id}:#{pid}:#{session_windows}:#{session_attached}:#{pane_height}:#{session_name}:#{session_path}';

/**
 * A line of {@link SESSION_LIST_FORMAT}. No session name begins like one. The
 * height may be empty, or not there at all; a session may be named by a number,
 * so digits are the height only when another column follows the next one.
 */
const SESSION_LIST_LINE = /^(\$\d+):(\d+):(\d+):(\d+):(?:(\d*):(?=[^:]*:))?([^:]*):?([\s\S]*)$/;

function parseSessionLine(line: string): TmuxSession {
  const match = SESSION_LIST_LINE.exec(line);
  if (match !== null) {
    const [, sessionId, pid, windows, attached, height, name, path] = match;
    return {
      name,
      windows: parseInt(windows, 10) || 0,
      attached: attached === '1',
      path,
      sessionId,
      serverPid: Number(pid),
      ...(height ? { paneHeight: Number(height) } : {}),
    };
  }
  // Four tab-separated columns with the path last: what stands in for tmux may
  // answer in these whatever it is asked for.
  const [name, windows, attached, ...rest] = line.split('\t');
  return {
    name,
    windows: parseInt(windows, 10) || 0,
    attached: attached === '1',
    path: rest.join('\t'),
  };
}

/**
 * List all tmux sessions
 *
 * @returns Array of tmux session information; empty when there is no session, no
 *   server or no tmux
 * @throws {TmuxUnansweredError} When tmux gave no answer (Issue #5027). An empty
 *   array would say that every session has ended
 *
 * @example
 * ```typescript
 * const sessions = await listSessions();
 * sessions.forEach(s => console.log(`${s.name}: ${s.windows} windows`));
 * ```
 */
export async function listSessions(): Promise<TmuxSession[]> {
  const { answer, stdout } = await askTmux(['list-sessions', '-F', SESSION_LIST_FORMAT]);
  if (answer === 'unanswered') throw new TmuxUnansweredError('list-sessions');

  if (!stdout || stdout.trim() === '') {
    return [];
  }

  return stdout
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(parseSessionLine);
}

/**
 * Issue #2958: what window 0 of a new session runs until `createSession`
 * replaces it with the login shell. Two words so tmux execs it directly (a
 * single word would be run through `default-shell -c`); it never exits on its
 * own and dies with the SIGHUP the replacement sends.
 */
const PLACEHOLDER_PANE_COMMAND = ['sleep', '2147483647'] as const;

/**
 * Fallback for a failed window rebuild: swap the placeholder in window 0 for
 * the login shell tmux would have started (`default-shell`, as a login shell).
 *
 * A bare `respawn-pane` would re-run the pane's creation command — the
 * placeholder — so the shell is named explicitly.
 */
async function respawnLoginShell(sessionName: string, workingDirectory: string, batch: FenceBatch): Promise<void> {
  let shell = '';
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      ['show-options', '-gv', 'default-shell'],
      { timeout: DEFAULT_TIMEOUT }
    );
    shell = stdout.trim();
  } catch {
    // Fall through to the environment's shell.
  }
  if (!shell) shell = process.env.SHELL || '/bin/sh';
  fenceBatchStep(batch);
  await execFileAsync(
    'tmux',
    ['respawn-pane', '-k', '-t', `${exactTarget(sessionName)}0`, '-c', workingDirectory, shell, '-l'],
    { timeout: DEFAULT_TIMEOUT }
  );
}

/**
 * Create a new tmux session (legacy signature)
 */
export async function createSession(
  sessionName: string,
  cwd: string
): Promise<void>;

/**
 * Create a new tmux session with options
 */
export async function createSession(
  options: CreateSessionOptions
): Promise<void>;

/**
 * Create a new tmux session
 *
 * @param sessionNameOrOptions - Session name or options object
 * @param cwd - Working directory (when using legacy signature)
 *
 * @throws {Error} If session creation fails
 *
 * @example
 * ```typescript
 * // Legacy usage
 * await createSession('my-session', '/path/to/project');
 *
 * // New usage with options
 * await createSession({
 *   sessionName: 'my-session',
 *   workingDirectory: '/path/to/project',
 *   historyLimit: TMUX_HISTORY_LIMIT,
 * });
 * ```
 */
export async function createSession(
  sessionNameOrOptions: string | CreateSessionOptions,
  cwd?: string
): Promise<void> {
  let sessionName: string;
  let workingDirectory: string;
  let historyLimit: number;
  let windowWidth: number;
  let windowHeight: number;

  if (typeof sessionNameOrOptions === 'string') {
    // Legacy signature
    sessionName = sessionNameOrOptions;
    workingDirectory = cwd!;
    historyLimit = TMUX_HISTORY_LIMIT;
    windowWidth = TUI_PANE_WIDTH;
    windowHeight = TUI_PANE_HEIGHT;
  } else {
    // New signature with options
    sessionName = sessionNameOrOptions.sessionName;
    workingDirectory = sessionNameOrOptions.workingDirectory;
    historyLimit = sessionNameOrOptions.historyLimit || TMUX_HISTORY_LIMIT;
    windowWidth = sessionNameOrOptions.windowWidth || TUI_PANE_WIDTH;
    windowHeight = sessionNameOrOptions.windowHeight || TUI_PANE_HEIGHT;
  }

  // Issue #4534: the creation is one change to the fence — confirmed at
  // `new-session`, then finished, so a refusal never leaves a placeholder-only
  // session behind (a later send would type its launch line into `sleep`).
  let batch: FenceBatch | undefined;
  // Issue #5027: see killSession.
  dropDisplayRecord(sessionName);
  try {
    // Create session with explicit window size to avoid 80x24 default
    // This is critical for TUI tools (Copilot, OpenCode) that use alternate screen
    //
    // Issue #2958: window 0 runs a PLACEHOLDER, not the login shell, because it
    // is thrown away by the `new-window -k` below a few milliseconds later. A
    // shell killed that early is still inside its rc files, and pyenv's
    // `pyenv init -` (`command pyenv rehash`) can die holding its lock file
    // (`$PYENV_ROOT/shims/.pyenv-shim`). The NEXT shell then spins in
    // `pyenv rehash` for its 60s lock timeout before running the launch command,
    // so the agent missed the 60s initialization wait (exit 99). Measured on tmux
    // 3.5a / pyenv 2.6.0: 7 of 40 shell-first creations left the lock behind and
    // the replacement pane ran its first command after 61s; 0 of 40 with the
    // placeholder. Two argv words make tmux exec it directly, so no shell (and
    // no rc file) is started for window 0 at all.
    batch = fenceBatchOpen('create');
    await execFileAsync(
      'tmux',
      [
        'new-session', '-d', '-s', sessionName, '-c', workingDirectory,
        '-x', String(windowWidth), '-y', String(windowHeight),
        ...PLACEHOLDER_PANE_COMMAND,
      ],
      { timeout: DEFAULT_TIMEOUT }
    );

    // Issue #1624: `history-limit` must be set BEFORE the pane that uses it exists.
    //
    // It is a session option, but a pane sizes its scrollback buffer ONCE, from
    // the value in effect at pane-creation time. `new-session` above already
    // created window 0 and its pane, so the old order (new-session → set-option)
    // left every pane on tmux's built-in 2000 lines while `show-options` happily
    // reported 50000 — the session option was set, and utterly inert. Measured on
    // tmux 3.5a: pane `#{history_limit}` stayed 2000, and a live
    // `mcbd-codex-*` session sat at 1977/2000 lines used, silently dropping the
    // oldest transcript. `respawn-pane -k` does NOT fix it either (the pane reuses
    // its existing buffer); only creating a NEW pane does.
    fenceBatchStep(batch);
    await execFileAsync(
      'tmux',
      ['set-option', '-t', exactTarget(sessionName), 'history-limit', String(historyLimit)],
      { timeout: DEFAULT_TIMEOUT }
    );

    // Rebuild window 0 IN PLACE so its pane is allocated against the option just
    // set. `-k` replaces the existing window at index 0 rather than appending,
    // which keeps `#{window_index}` at 0 and the session at exactly one window —
    // no call site has to care that the window was recreated.
    //
    // `-c` is REQUIRED and not redundant: a bare `new-window` does NOT inherit the
    // session's `-c` directory, it starts in the tmux CLIENT's cwd (verified: a
    // session created with `-c /usr/local` produced a pane in the server process's
    // cwd instead). Omitting it silently launches every agent in the wrong repo.
    //
    // Best-effort, matching the geometry step below: if this fails the session is
    // still usable, just with tmux's default 2000-line scrollback. Window 0 is
    // only a placeholder (Issue #2958), so the fallback must still put the login
    // shell into it — see respawnLoginShell().
    try {
      fenceBatchStep(batch);
      await execFileAsync(
        'tmux',
        ['new-window', '-k', '-t', `${exactTarget(sessionName)}0`, '-c', workingDirectory],
        { timeout: DEFAULT_TIMEOUT }
      );
    } catch (error: unknown) {
      logger.warn('session-history-limit:window-rebuild-failed', {
        sessionName,
        historyLimit,
        error: error instanceof Error ? error.message : String(error),
      });
      await respawnLoginShell(sessionName, workingDirectory, batch);
    }

    // Issue #1163: Pin the pane to a fixed height so alternate-screen TUIs
    // (Claude/Codex/etc.) keep enough visible rows for capture-pane.
    //
    // The `-x`/`-y` passed to `new-session` do NOT survive on their own: the
    // server-global `window-size latest` immediately resizes a detached window
    // to the most recently active client, so a small terminal that later attaches
    // (or is already attached) shrinks the pane — and the capturable row count
    // shrinks with it. Setting `window-size manual` PER SESSION disables that
    // tracking (the global option is never touched), and an explicit
    // `resize-window` then locks in the intended geometry. Best-effort: a failure
    // here must not abort session creation (some environments restrict resize).
    //
    // Issue #1624: this MUST stay AFTER the window rebuild above. A window created
    // by `new-window` does not inherit `window-size manual` from the window it
    // replaced (verified: `show-window-options -v window-size` came back empty),
    // so reconciling first would have the setting thrown away and leave the pane
    // tracking the latest client again.
    await reconcileGeometry(sessionName, {
      windowWidth,
      windowHeight,
      // Nothing can be attached to a session this call is still creating, so the
      // Phase D client probe would be a round-trip with one possible answer.
      respectAttachedClient: false,
    }, batch);
  } catch (error: unknown) {
    // Issue #4534: the fence's refusal goes up as itself, not as a tmux failure.
    if (isFenceRefusal(error)) throw error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to create tmux session: ${errorMessage}`);
  } finally {
    dropDisplayRecord(sessionName);
    fenceBatchEnd(batch);
  }
  // Issue #3796: an Auto-Yes poller waiting for this session ticks now rather
  // than a backoff later. Outside the try: a listener cannot fail the creation.
  notifyTmuxSessionCreated(sessionName);
}

/** Options for {@link sendKeys}. */
export interface SendKeysOptions {
  /**
   * Send `keys` as TEXT rather than letting tmux resolve it as a key name
   * (Issue #1933, 受入条件 S9).
   *
   * Required for anything a user typed. Without it `tmux send-keys` looks the
   * string up in the key table first, so a message body of exactly `Escape`
   * interrupts the agent (`1b`), `Enter` submits an empty composer (`0d`) and
   * `C-c` sends SIGINT — all measured on tmux 3.5a, see
   * `./key-sequence`. A body starting with `-` is worse still: getopt eats it
   * and `send-keys` returns 0 having sent nothing at all.
   *
   * Mutually exclusive with `sendEnter`: the literal argv carries no `C-m`,
   * because a `C-m` argument after `-l` would be typed as the three characters
   * `C`, `-`, `m`. Submit the message with a separate `sendSpecialKeys(…,
   * ['Enter'])`, which is what every caller in this repository already does —
   * body and Enter have been separate tmux commands since #1469.
   */
  literal?: boolean;
}

/**
 * Send keys to a tmux session
 *
 * @param sessionName - Target session name
 * @param keys - Keys to send (command text)
 * @param sendEnter - Whether to send Enter key after the command (default: true)
 * @param options - {@link SendKeysOptions}; pass `{ literal: true }` for text
 *
 * @throws {TmuxSendError} If session doesn't exist, command fails, or `literal` is
 *   combined with `sendEnter`; its `delivery` says whether the keys may be on
 *   the pane (Issue #3880). A normal return is `delivered`: tmux exited 0.
 *
 * @example
 * ```typescript
 * await sendKeys('my-session', 'echo hello');
 * await sendKeys('my-session', 'ls -la', true);
 * await sendKeys('my-session', 'incomplete command', false);
 * // A message body the user typed — never resolved as a key name:
 * await sendKeys('my-session', userMessage, false, { literal: true });
 * ```
 */
export async function sendKeys(
  sessionName: string,
  keys: string,
  sendEnter: boolean = true,
  options?: SendKeysOptions
): Promise<void> {
  if (options?.literal && sendEnter) {
    throw new TmuxSendError(
      'sendKeys: { literal: true } cannot be combined with sendEnter — a trailing C-m would be typed as text. Send Enter as a separate key.',
      'not-started',
      0,
    );
  }

  // execFile() passes arguments directly without shell interpretation,
  // so no shell-level escaping is needed
  //
  // Issue #2769: tmux is NOT a shell, but it does read each argument, and a `;`
  // at the end of one is its command separator. Unescaped, `go;` + `C-m` makes
  // tmux run `send-keys go` and then a command called `C-m` — which fails, so
  // the whole call throws and nothing reaches the pane.
  const legacyKeys = escapeTrailingSemicolon(keys);
  const args = options?.literal
    ? keySequenceArgs(exactTarget(sessionName), { kind: 'literal', text: keys })
    : sendEnter
      ? ['send-keys', '-t', exactTarget(sessionName), legacyKeys, 'C-m']
      : ['send-keys', '-t', exactTarget(sessionName), legacyKeys];

  fenceGate('key');
  try {
    await execFileAsync('tmux', args, { timeout: DEFAULT_TIMEOUT });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new TmuxSendError(
      `Failed to send keys to tmux session: ${errorMessage}`,
      deliveryOfExecFailure(error),
      0,
    );
  }
}

/**
 * How far one `tmux send-keys` got (Issue #3880).
 *
 * - `not-started`: no key of it reached tmux — refused before the call (an
 *   invalid key, `literal` with `sendEnter`), the binary could not be started,
 *   or tmux itself answered with an exit status (it resolves the target and
 *   the arguments before it injects a key, so a non-zero status is a refusal).
 * - `delivered`: tmux was seen to exit normally. Only that: whether the TUI
 *   took the key, and whether the screen moved, are other questions.
 * - `indeterminate`: the call ended without an exit status — it timed out and
 *   was killed, or died to a signal. tmux may already have injected the key.
 *
 * Not `SendAttemptState` (`session/send-attempt-types`): its `sent` is a
 * confirmed submit of a whole message, read off the screen, not a process exit.
 */
export type KeyDeliveryState = 'not-started' | 'delivered' | 'indeterminate';

/**
 * A `sendKeys` / `sendSpecialKeys` that failed, with how far it got
 * (Issue #3880). The message is the one these functions always threw.
 */
export class TmuxSendError extends Error {
  constructor(
    message: string,
    /** What the call that failed did; a failed call is never `delivered`. */
    readonly delivery: Exclude<KeyDeliveryState, 'delivered'>,
    /** How many keys before it tmux was seen to take (`sendSpecialKeys`; 0 for `sendKeys`). */
    readonly keysDelivered: number,
  ) {
    super(message);
    this.name = 'TmuxSendError';
  }
}

/**
 * Which {@link KeyDeliveryState} a rejected `execFile` of `tmux send-keys` is
 * (Issue #3880). Read off the error's shape, never its wording: an exit status
 * (`code` a number) is tmux refusing the command, an errno string (`ENOENT`)
 * is a process that never ran, and anything else — `killed` by the timeout, a
 * `signal`, an error of no known shape — may have left the key on the pane.
 */
export function deliveryOfExecFailure(error: unknown): Exclude<KeyDeliveryState, 'delivered'> {
  if (typeof error !== 'object' || error === null) return 'indeterminate';
  const { code, killed, signal } = error as { code?: unknown; killed?: unknown; signal?: unknown };
  if (killed === true || (typeof signal === 'string' && signal !== '')) return 'indeterminate';
  if (typeof code === 'number' || typeof code === 'string') return 'not-started';
  return 'indeterminate';
}

/**
 * Allowed tmux special key names for sendSpecialKeys() (multi-key TUI navigation).
 * Used for cursor-based navigation sequences (e.g., ['Down', 'Down', 'Enter']).
 * Restricts input to prevent command injection via arbitrary tmux key names.
 *
 * Separate from ALLOWED_SINGLE_SPECIAL_KEYS which covers control keys for sendSpecialKey().
 *
 * INVARIANT (Issue #2032): `NAVIGATION_KEY_VALUES` ⊆ this set. The special-keys API
 * publishes `NAVIGATION_KEY_VALUES` as its accepted vocabulary, and every key it
 * accepts must be deliverable here — otherwise the route validates a request and
 * then throws while sending it. The relation is one-way containment, NOT equality:
 * `Space` / `BSpace` / `DC` are sendable but deliberately absent from the navigation
 * vocabulary, so asserting set equality would be wrong.
 * Pinned by tests/unit/tmux/special-keys-allowlist-2032.test.ts.
 */
const ALLOWED_SPECIAL_KEYS = new Set([
  'Up', 'Down', 'Left', 'Right',
  'Enter', 'Space', 'Tab', 'Escape',
  // Issue #2032: BTab (back-tab / Shift-Tab) has been part of the special-keys API
  // vocabulary since Issue #473 but was never added here, so `POST
  // /api/worktrees/[id]/special-keys` with `["BTab"]` passed validation and then
  // threw `Invalid special key: BTab` inside sendSpecialKeys() → HTTP 500.
  'BTab',
  'BSpace', 'DC',  // Backspace, Delete
  // Issue #1017: Codex pager / edit-previous mode navigation. PageUp/PageDown/Home/End
  // are tmux named keys; 'q' is the pager's literal "quit" character (sent verbatim by
  // `tmux send-keys`, no injection risk — single fixed char via execFile, not a shell).
  'PageUp', 'PageDown', 'Home', 'End', 'q',
  // Issue #2254: the answer characters `1`-`9` / `y` / `n`, so a dialog nobody
  // could parse can be answered from the chat surface's dialog card instead of
  // only from the terminal. Literal characters on the wire like `q` above.
  // `n` was already deliverable as an opencode chord letter and is not repeated.
  '1', '2', '3', '4', '5', '6', '7', '8', '9', 'y',
  // Issue #2297: claude's "use this session only" key. Its `/model` footer reads
  // `Enter to set as default · s to use this session only · Esc to cancel`, and
  // `Enter` there rewrites `model` in ~/.claude/settings.json (#1495) — so
  // without this the chat surface could deliver the destructive half of that
  // footer and not the safe half. A literal character like `q` / `y` above.
  // Deliverable here for every session; only claude and Command Code DECLARE it
  // (`CLAUDE_NAVIGATION_KEY_VALUES`), so the route answers 400 for anyone else —
  // which matters, because `s` is `sort:relevance` on copilot's session picker.
  's',
  // Issue #2046: opencode's own chords. `C-x` is its leader prefix (measured
  // default of 1.18.22, 2000 ms window), `C-p` opens the command palette and
  // `C-t` cycles the model variant. The lower-case letters complete a leader
  // chord and are LITERAL characters on the wire, exactly like `q` above —
  // `tmux send-keys -- a` types an `a`.
  //
  // Widening the transport does NOT widen what any pane can be sent: since
  // #2046 the special-keys route validates each key against the requested
  // tool's own `navigationKeys()` declaration, so `a` is deliverable here but
  // only opencode declares it. Every other caller of `sendSpecialKeys()`
  // (`prompt-answer-sender`, the submit-verified sender, the tool classes)
  // passes fixed key names it wrote itself, so nothing here becomes reachable
  // from user-controlled text.
  'C-x', 'C-p', 'C-t',
  'a', 'l', 'n', 't', 'm', 'g', 'u', 'r', 'c',
  // Issue #2760: Command Code's plan review is approved with ctrl+a and with
  // nothing else. Deliverable for every session, declared by Command Code alone
  // (`COMMAND_CODE_NAVIGATION_KEY_VALUES`), so the route answers 400 for every
  // other tool — the same arrangement as `s` above.
  'C-a',
  // Issue #3138: Command Code's plan review is submitted with ctrl+r; sent via
  // sendSpecialKeys() like the other keys instead of a one-off sendKeys() call.
  'C-r',
]);

/**
 * Type guard for "sendSpecialKeys() will actually deliver this key" (Issue #2032).
 *
 * Exported so callers can pre-flight a key against the transport's allow-list
 * instead of discovering the rejection as a thrown error mid-send, and so the
 * `NAVIGATION_KEY_VALUES` ⊆ `ALLOWED_SPECIAL_KEYS` invariant is observable from a
 * test without exposing the mutable Set itself.
 *
 * @param key - String to validate
 * @returns True if sendSpecialKeys() accepts the key
 */
export function isSendableSpecialKey(key: string): boolean {
  return ALLOWED_SPECIAL_KEYS.has(key);
}

/** Delay between individual key presses for TUI apps that need processing time (ms). */
const SPECIAL_KEY_DELAY_MS = 100;

/** Options for {@link sendSpecialKeys} (Issue #3706). */
export interface SendSpecialKeysOptions {
  /**
   * Asked after each delay between two keys; `false` stops before the next key
   * with {@link SpecialKeysAbortedError}. The keys already sent stay sent. Omit
   * it and every key is sent, as before.
   */
  shouldContinue?: () => boolean;
}

/**
 * {@link sendSpecialKeys} stopped between two keys because its
 * `shouldContinue` said so (Issue #3706). Not wrapped in the transport error.
 */
export class SpecialKeysAbortedError extends Error {
  constructor(
    /** How many keys reached tmux before the stop (always at least one). */
    readonly keysSent: number,
  ) {
    super(`Special key sequence stopped after ${keysSent} key(s)`);
    this.name = 'SpecialKeysAbortedError';
  }
}

/**
 * Send tmux special keys (unquoted key names like Down, Up, Enter, Space).
 * Used for cursor-based navigation in CLI tool prompts (e.g., Claude Code AskUserQuestion).
 *
 * Keys are sent one at a time with a short delay between each press,
 * because ink-based TUI apps (like Claude Code) need time to process
 * each keystroke before the next one arrives.
 *
 * @param sessionName - Target session name
 * @param keys - Array of tmux special key names (e.g., ['Down', 'Down', 'Space', 'Enter'])
 * @param options - Optional `shouldContinue`, asked after each delay (Issue #3706)
 * @throws {TmuxSendError} If any key name is not in the allowed set (`not-started`,
 *   nothing sent), or if a tmux command fails — with the keys before it that
 *   tmux took and what the failing call did (Issue #3880)
 * @throws {SpecialKeysAbortedError} If `shouldContinue` returned false between two keys
 */
export async function sendSpecialKeys(
  sessionName: string,
  keys: string[],
  options?: SendSpecialKeysOptions
): Promise<void> {
  if (keys.length === 0) return;

  // Validate all keys are in the allowed set (command injection prevention)
  for (const key of keys) {
    if (!ALLOWED_SPECIAL_KEYS.has(key)) {
      throw new TmuxSendError(`Invalid special key: ${key}`, 'not-started', 0);
    }
  }

  // Issue #3880: the keys tmux was seen to take, for the error of a later one.
  let delivered = 0;
  try {
    for (let i = 0; i < keys.length; i++) {
      fenceGate('key');
      await execFileAsync('tmux', ['send-keys', '-t', exactTarget(sessionName), keys[i]], { timeout: DEFAULT_TIMEOUT });
      delivered = i + 1;
      // Delay between key presses (skip after the last key)
      if (i < keys.length - 1) {
        await new Promise(resolve => setTimeout(resolve, SPECIAL_KEY_DELAY_MS));
        if (options?.shouldContinue && !options.shouldContinue()) {
          throw new SpecialKeysAbortedError(i + 1);
        }
      }
    }
  } catch (error: unknown) {
    if (error instanceof SpecialKeysAbortedError || isFenceRefusal(error)) throw error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new TmuxSendError(
      `Failed to send special keys to tmux session: ${errorMessage}`,
      deliveryOfExecFailure(error),
      delivered,
    );
  }
}

/**
 * Capture pane output from a tmux session (legacy signature)
 */
export async function capturePane(
  sessionName: string,
  lines?: number
): Promise<string>;

/**
 * Capture pane output from a tmux session with options
 */
export async function capturePane(
  sessionName: string,
  options?: CapturePaneOptions
): Promise<string>;

/**
 * Capture pane output from a tmux session
 *
 * @param sessionName - Target session name
 * @param linesOrOptions - Number of lines or options object
 * @returns Captured output as string; `''` when the capture was cut off by the
 *   timeout, whose partial text could end in what looks like a shell prompt
 *   (Issue #5027). A pane that was read is never `''`: tmux prints its blank rows
 *
 * @example
 * ```typescript
 * // Legacy usage
 * const output = await capturePane('my-session');
 * const recent = await capturePane('my-session', 100);
 *
 * // New usage with options
 * const full = await capturePane('my-session', {
 *   startLine: -10000,
 *   endLine: -1,
 * });
 * ```
 */
export async function capturePane(
  sessionName: string,
  linesOrOptions?: number | CapturePaneOptions
): Promise<string> {
  let startLine: number;
  let endLine: number | string;

  if (typeof linesOrOptions === 'number') {
    // Legacy signature
    startLine = -linesOrOptions;
    endLine = '-';
  } else if (linesOrOptions) {
    // New signature with options
    startLine = linesOrOptions.startLine ?? -10000;
    endLine = linesOrOptions.endLine ?? '-';
  } else {
    // Default
    startLine = -1000;
    endLine = '-';
  }

  const { stdout, error } = await askTmux(
    ['capture-pane', '-t', exactTarget(sessionName), '-p', '-e', '-S', String(startLine), '-E', String(endLine)],
    { maxBuffer: 10 * 1024 * 1024 }  // 10MB buffer for large Claude outputs
  );
  if (error !== undefined) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to capture pane: ${errorMessage}`);
  }
  return stdout;
}

/**
 * Kill a tmux session
 *
 * @param sessionName - Session name to kill
 * @returns True if session was killed, false if session didn't exist
 *
 * @example
 * ```typescript
 * const killed = await killSession('my-session');
 * if (killed) {
 *   console.log('Session terminated');
 * }
 * ```
 */
export async function killSession(sessionName: string): Promise<boolean> {
  fenceGate('kill');
  // Issue #5027: the status last confirmed must not be shown again, however this
  // ends. Dropped here for the reads that have begun, and once more at the end
  // for those that begin, and see the session still there, while it is under way.
  dropDisplayRecord(sessionName);
  try {
    await execFileAsync('tmux', ['kill-session', '-t', exactTarget(sessionName)], {
      timeout: DEFAULT_TIMEOUT,
    });
    // Issue #2866: see hasSession.
    dropLegacyAliasByLegacyName(sessionName);
    return true;
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Session doesn't exist or already killed
    if (
      errorMessage?.includes('no server running') ||
      errorMessage?.includes("can't find session")
    ) {
      return false;
    }
    // Re-throw unexpected errors
    throw new Error(`Failed to kill tmux session: ${errorMessage}`);
  } finally {
    dropDisplayRecord(sessionName);
  }
}

/**
 * Rename a running tmux session, keeping its processes and scrollback intact.
 *
 * This is what lets a worktree ID move without killing the agent underneath it.
 * Session names are a *derived* value (`mcbd-{cli}-{worktreeId}[-{suffix}]`), so
 * the moment the ID behind a directory changes, every session named after the
 * old ID becomes unreachable through the app while the process keeps running —
 * the UI shows nothing and a second agent can be started on the same directory
 * (Issue #1621 (a)). Renaming re-attaches the name to the process instead.
 *
 * Measured on a throwaway session (Issue #1621): the pane PID is unchanged
 * across the rename, scrollback survives, an attached client follows the
 * session, and the old name stops resolving immediately.
 *
 * Both names are validated: `oldName` because it is interpolated into a tmux
 * target, `newName` because tmux would otherwise happily create a session whose
 * name contains `:` or `.` — characters tmux itself uses as target separators,
 * which would make the session permanently unaddressable.
 *
 * The `-t` target goes through {@link exactTarget} like every other target in
 * this module: `mcbd-claude-<wt>` is a prefix of `mcbd-claude-<wt>-2`, and a
 * fuzzy match here would rename the wrong instance's session (Issue #1156).
 *
 * @param oldName - Current session name (exact)
 * @param newName - New session name
 * @returns true when the session was renamed; false when `oldName` does not
 *          exist (or tmux is not running), which is not an error for a
 *          reconciliation pass over sessions that may or may not be up
 * @throws Error when the rename fails for any other reason — notably when
 *         `newName` is already taken, which the caller must not silently ignore
 */
export async function renameSession(oldName: string, newName: string): Promise<boolean> {
  validateSessionName(oldName);
  validateSessionName(newName);

  if (oldName === newName) return false;

  // Issue #5027: see killSession. Neither name stands for what it did before.
  dropDisplayRecord(oldName);
  dropDisplayRecord(newName);
  try {
    await execFileAsync('tmux', ['rename-session', '-t', exactTarget(oldName), newName], {
      timeout: DEFAULT_TIMEOUT,
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (
      errorMessage?.includes('no server running') ||
      errorMessage?.includes("can't find session")
    ) {
      return false;
    }
    throw new Error(`Failed to rename tmux session: ${errorMessage}`);
  } finally {
    dropDisplayRecord(oldName);
    dropDisplayRecord(newName);
  }

  // Capture output is cached per session NAME (TTL 5s). Both keys are now lies:
  // the old one names a session that no longer exists, and the new one may hold
  // a stale entry from a session that used to have this name. Dropping them is
  // enough — the next capture repopulates (Issue #1621 says the capture cache
  // may simply be discarded).
  invalidateCache(oldName);
  invalidateCache(newName);

  logger.info('session:renamed', { oldName, newName });
  return true;
}

/**
 * Ensure a tmux session exists, creating it if necessary
 *
 * @param sessionName - Session name
 * @param cwd - Working directory for the session
 *
 * @example
 * ```typescript
 * // Will create session if it doesn't exist
 * await ensureSession('my-session', '/path/to/project');
 *
 * // Safe to call multiple times
 * await ensureSession('my-session', '/path/to/project');
 * ```
 */
export async function ensureSession(
  sessionName: string,
  cwd: string
): Promise<void> {
  const exists = await hasSession(sessionName);

  if (!exists) {
    await createSession(sessionName, cwd);
  }
}

/**
 * Allowed values for sendSpecialKey() (single control key).
 * Used for individual control keys (Escape, Ctrl combinations, Enter).
 * Separate from ALLOWED_SPECIAL_KEYS which covers TUI navigation keys for sendSpecialKeys().
 *
 * SpecialKey type is derived from this array to ensure compile-time and runtime sync.
 */
export const SPECIAL_KEY_VALUES = ['Escape', 'C-c', 'C-d', 'C-m', 'Enter'] as const;

/**
 * Special key type for tmux send-keys.
 * Derived from SPECIAL_KEY_VALUES for type safety and runtime sync.
 * Note: C-m is equivalent to Enter in tmux.
 */
export type SpecialKey = typeof SPECIAL_KEY_VALUES[number];

/**
 * Runtime whitelist for sendSpecialKey() (defense-in-depth).
 * Derived from SPECIAL_KEY_VALUES to stay in sync.
 * Prevents bypass via `as any` casts or JavaScript callers.
 */
const ALLOWED_SINGLE_SPECIAL_KEYS = new Set<string>(SPECIAL_KEY_VALUES);

/**
 * Send a special key to a tmux session
 *
 * @param sessionName - Target session name
 * @param key - Special key to send (Escape, C-c, C-d, C-m, Enter)
 *
 * @throws {Error} If key is not in the allowed set or tmux command fails
 *
 * @example
 * ```typescript
 * // Send Escape key to interrupt CLI processing
 * await sendSpecialKey('my-session', 'Escape');
 *
 * // Send Ctrl+C for SIGINT
 * await sendSpecialKey('my-session', 'C-c');
 * ```
 */
export async function sendSpecialKey(
  sessionName: string,
  key: SpecialKey
): Promise<void> {
  // Runtime validation (defense-in-depth against as-any casts)
  if (!ALLOWED_SINGLE_SPECIAL_KEYS.has(key)) {
    throw new Error(`Invalid special key: ${key}`);
  }

  fenceGate('key');
  try {
    await execFileAsync('tmux', ['send-keys', '-t', exactTarget(sessionName), key], { timeout: DEFAULT_TIMEOUT });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to send special key: ${errorMessage}`);
  }
}

/**
 * Clear whatever text is currently sitting on the TUI input line (Issue #1501).
 *
 * Sends a single `C-u` (kill-line-before-cursor) so the prompt is wiped. Used by
 * the submit-verified sender when it detects that a TUI popup autocompleted the
 * typed command into a DIFFERENT one (e.g. `/status` -> `/statusline`): the
 * residual text must be removed so it can neither be executed by a stray Enter
 * nor detonate on the next send.
 *
 * `C-u` is a fixed literal passed via execFile (no shell, no injection) and is
 * intentionally NOT added to ALLOWED_SPECIAL_KEYS / NAVIGATION_KEY_VALUES — it is
 * an internal recovery primitive, never exposed through the special-keys API.
 *
 * @param sessionName - Target session name
 * @throws {Error} If the tmux command fails
 */
export async function clearInputLine(sessionName: string): Promise<void> {
  fenceGate('key');
  try {
    await execFileAsync('tmux', ['send-keys', '-t', exactTarget(sessionName), 'C-u'], { timeout: DEFAULT_TIMEOUT });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to clear tmux input line: ${errorMessage}`);
  }
}

/**
 * Send one `C-e` + `C-u` pass over the TUI input line (Issue #1879).
 *
 * `C-u` alone is kill-line-*before-cursor*, so it deletes nothing at all when the
 * cursor sits at column 0 — the state a human leaves behind after pressing Home
 * and walking away, measured live in #1878 §5-1. Moving to end-of-line first is
 * what makes the kill unconditional. Both keys go in one `send-keys` so they
 * cannot be interleaved with anything else the session receives.
 *
 * One pass clears one row. A multi-row composer needs several (also measured in
 * #1878 §5-1: up to `2N-1` for N rows), which is why callers drive this from
 * {@link module:lib/session/composer-clear}'s read-back loop rather than firing
 * it once and declaring victory.
 *
 * Like {@link clearInputLine}, the keys are fixed literals passed through
 * execFile (no shell, no injection) and are deliberately NOT added to
 * `ALLOWED_SPECIAL_KEYS` / `NAVIGATION_KEY_VALUES`: the special-keys API stays a
 * navigation surface, and clearing the composer is its own endpoint with its own
 * verification.
 *
 * @param sessionName - Target session name
 * @throws {Error} If the tmux command fails
 */
export async function clearComposerLine(sessionName: string): Promise<void> {
  fenceGate('key');
  try {
    await execFileAsync(
      'tmux',
      ['send-keys', '-t', exactTarget(sessionName), 'C-e', 'C-u'],
      { timeout: DEFAULT_TIMEOUT },
    );
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to clear tmux composer line: ${errorMessage}`);
  }
}

/**
 * Send one `C-e` + `BSpace` pass: take a collapsed paste placeholder out of the
 * composer (Issue #3937).
 *
 * codex folds a pasted body into one `[Pasted Content N chars]` placeholder.
 * `C-e`+`C-u` left one in place for all 12 passes (`composer-clear:not-cleared`,
 * 2026-10-25), and one `BSpace` sent by hand removed it whole. The caller
 * ({@link module:lib/session/composer-clear}) sends this only when the composer
 * shows that placeholder and nothing else — after `C-e` the cursor sits right
 * behind it — and reads the frame back afterwards like any other pass. Same
 * literal-keys / one-invocation rules as {@link clearComposerLine}.
 *
 * @param sessionName - Target session name
 * @throws {Error} If the tmux command fails
 */
export async function clearComposerPasteToken(sessionName: string): Promise<void> {
  fenceGate('key');
  try {
    await execFileAsync(
      'tmux',
      ['send-keys', '-t', exactTarget(sessionName), 'C-e', 'BSpace'],
      { timeout: DEFAULT_TIMEOUT },
    );
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to clear tmux composer paste placeholder: ${errorMessage}`);
  }
}

/**
 * Allowed navigation key names for special-keys API validation.
 * Used for TUI navigation sequences (e.g., Up/Down cursor, Enter/Escape selection).
 *
 * Declared in `@/types/terminal-keys` and re-exported here so server-side callers
 * keep their existing import path. The declaration moved out of this module in
 * Issue #1922: the two client components that type their key props with
 * `NavigationKey` must not import from `src/lib/tmux/**` (§4 D4).
 *
 * Separate from SPECIAL_KEY_VALUES (sendSpecialKey() control keys) and
 * ALLOWED_SPECIAL_KEYS (sendSpecialKeys() broader TUI key set).
 */
export { NAVIGATION_KEY_VALUES };
export type { NavigationKey };

/**
 * Type guard for navigation key validation (special-keys API).
 * Returns true if the key is in the NAVIGATION_KEY_VALUES set AND sendSpecialKeys()
 * can actually deliver it.
 * Named "SpecialKey" to align with the special-keys API route that calls it,
 * though it validates NavigationKey (a subset of all special keys).
 *
 * Issue #2046 — `vocabulary` is the *declaring tool's* key list
 * (`ICLITool.navigationKeys().keys`), which the route passes in. It defaults to
 * `NAVIGATION_KEY_VALUES` so a caller that has no tool in hand keeps the exact
 * pre-#2046 behaviour, and so the #2032 pin below still reads as it was written.
 * The transport half (`isSendableSpecialKey`) is unconditional either way: the
 * invariant is "everything a tool declares is deliverable", quantified over the
 * registry instead of over one global list.
 *
 * Issue #2032 — why the transport check lives in the *input validation* guard, i.e.
 * why a vocabulary/transport divergence answers 400 and not 500:
 *
 * - The caller-visible contract of the endpoint is "the keys I may send". A key the
 *   transport refuses is, from the caller's side, a key that cannot be sent — the
 *   only actionable response is "send a different key", which is exactly what 4xx
 *   means. 500 tells the caller "retry later, the server broke", and retrying a
 *   `BTab` that will never be deliverable is not actionable.
 * - Letting it reach sendSpecialKeys() converts the same condition into a thrown
 *   error that the route can only report as an opaque 500, i.e. the divergence is
 *   laundered into "server fault" and shows up in error dashboards as an outage.
 * - The divergence really *is* a server-side configuration bug, but it is one the
 *   build must catch, not production: the `NAVIGATION_KEY_VALUES` ⊆
 *   `ALLOWED_SPECIAL_KEYS` invariant is pinned by
 *   tests/unit/tmux/special-keys-allowlist-2032.test.ts, so this branch is a
 *   defense-in-depth backstop that cannot fire in a green build.
 *
 * @param key - String to validate
 * @param vocabulary - The declaring tool's key list (defaults to `NAVIGATION_KEY_VALUES`)
 * @returns True if key is in `vocabulary` AND sendSpecialKeys() can deliver it
 */
export function isAllowedSpecialKey(
  key: string,
  vocabulary: readonly string[] = NAVIGATION_KEY_VALUES
): key is TerminalKey {
  return vocabulary.includes(key) && isSendableSpecialKey(key);
}

/**
 * How long after a key lands the TUI is still allowed to be repainting
 * (Issue #2297).
 *
 * `invalidateCache()` fires the instant `tmux send-keys` returns, which is
 * BEFORE the CLI has drawn the consequence of the key. The next capture — the
 * chat surface's own `onKeysSent` refresh, or any of the readers that share this
 * cache (the sidebar status probe) — therefore has a
 * good chance of storing the PRE-repaint frame, and {@link CACHE_TTL_MS} then
 * serves that stale frame for five seconds. That is the "the highlight does not
 * move" report in Issue #2297: the send worked, the cache was invalidated, and
 * the surface still drew the old dialog.
 *
 * 250 ms is comfortably past an ink/bubbletea repaint (`SPECIAL_KEY_DELAY_MS`,
 * the gap this transport already leaves BETWEEN keys of one chord, is 100 ms)
 * and comfortably inside the 1-second budget the Issue sets for seeing the
 * highlight move.
 */
export const REPAINT_INVALIDATE_DELAY_MS = 250;

/**
 * Drop the cached frame again once the TUI has had time to repaint.
 *
 * Fire-and-forget on purpose: the route must not wait 250 ms to answer, and the
 * work is synchronous and small — `invalidateCache` drops the cached frame and
 * the inflight capture and advances the session's generation (Issue #3734), so
 * a capture started before the repaint is not written back either. The timer is `unref()`ed where the runtime supports
 * it so a pending invalidation can never hold a process (or a test runner) open.
 */
function scheduleRepaintInvalidation(sessionName: string): void {
  const timer = setTimeout(() => invalidateCache(sessionName), REPAINT_INVALIDATE_DELAY_MS);
  (timer as unknown as { unref?: () => void }).unref?.();
}

/**
 * Send special keys to a tmux session and invalidate the capture cache.
 * Wrapper combining sendSpecialKeys() + invalidateCache() for DRY (DR1-003).
 *
 * @param sessionName - Target tmux session name
 * @param keys - Array of tmux special key names
 */
export async function sendSpecialKeysAndInvalidate(
  sessionName: string,
  keys: string[]
): Promise<void> {
  await sendSpecialKeys(sessionName, keys);
  invalidateCache(sessionName);
  scheduleRepaintInvalidation(sessionName);
}

/**
 * Bytes of `text` per `send-keys -H` invocation (Issue #2765).
 *
 * `-H` takes one argv entry per byte, so a 4096-character paste sent as one
 * command would be thousands of arguments. 256 keeps every invocation small and
 * the number of invocations for the longest accepted paste in the dozens.
 */
export const DIRECT_INPUT_TEXT_CHUNK_BYTES = 256;

/**
 * Deliver direct-input events to a pane, in order (Issue #2765).
 *
 * - a `key` event is a tmux key NAME from `DIRECT_INPUT_KEY_VALUES`, sent as
 *   `send-keys -t <target> -- <name>` so tmux translates it for the pane's
 *   current keypad / cursor mode;
 * - a `text` event is sent as `send-keys -t <target> -H <hex bytes>`, NOT as
 *   `-l`: measured on tmux 3.5a, `send-keys -l -- 'a;'` delivers `a` and drops
 *   the trailing `;` (tmux takes it for a command separator), and `-l -- ';'`
 *   delivers nothing at all. `-H` has no such rule and carries UTF-8 unchanged.
 *
 * Every event is re-validated here, so nothing unvalidated reaches `execFile`
 * even if a caller forgot to: a key outside the vocabulary throws before any
 * tmux process is started.
 */
export async function sendDirectInputAndInvalidate(
  sessionName: string,
  events: readonly DirectInputEvent[]
): Promise<void> {
  for (const event of events) {
    if (!isDirectInputEvent(event)) {
      throw new Error('Invalid direct input event');
    }
  }

  const target = exactTarget(sessionName);
  for (const event of events) {
    if (event.type === 'key') {
      await execFileAsync('tmux', ['send-keys', '-t', target, '--', event.key], {
        timeout: DEFAULT_TIMEOUT,
      });
      continue;
    }
    const bytes = Buffer.from(event.text, 'utf8');
    for (let offset = 0; offset < bytes.length; offset += DIRECT_INPUT_TEXT_CHUNK_BYTES) {
      const hex = Array.from(bytes.subarray(offset, offset + DIRECT_INPUT_TEXT_CHUNK_BYTES), (byte) =>
        byte.toString(16).padStart(2, '0')
      );
      await execFileAsync('tmux', ['send-keys', '-t', target, '-H', ...hex], {
        timeout: DEFAULT_TIMEOUT,
      });
    }
  }

  invalidateCache(sessionName);
  scheduleRepaintInvalidation(sessionName);
}
