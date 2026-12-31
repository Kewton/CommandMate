/**
 * Base implementation for CLI tools
 * Provides common functionality for all CLI tool implementations
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import type { ICLITool, CLIToolType, NotRunningExplanation } from './types';
import { resolveSessionName } from './session-name';
import {
  capturePane,
  createSession,
  getSessionWorkingDirectory,
  hasSession,
  killSession,
  readSessionIdentity,
  reconcileSessionGeometry,
  sendSpecialKey,
  type SessionGeometryOptions,
} from '../tmux/tmux';
import { assertSessionNotForeign } from '../tmux/session-ownership';
import { resolveComposerSpec } from './composer-spec';
import { resolveCaptureSpec } from './capture-spec';
import { resolveAgentModeSpec } from './agent-mode-spec';
import { resolveGracefulExitSpec } from './graceful-exit';
import { resolveLivenessSpec } from './liveness-spec';
import { probeSessionLiveness } from './session-liveness';
import { reportSessionStartFailure, reportStaleHookUrl } from './start-availability';
import { asRetraction, enterSendLayer, isFenceRefusal } from '../session/terminal-fence';
import { classifyOwnSendFenceOutcome } from '../session/send-fence-outcome';
import { missingToolError } from './install-hints';
import { locateLaunchExecutable, resolveLaunchExecutable } from './launch-executable';
import { stripAnsi } from '../detection/ansi';
import { getServerPort } from '../env';
import { runWithLaunchCodexHome } from '../hooks/sources/codex/hooks-config';
import { AGENT_EVENT_URL_ENV_VAR } from '../hooks/sources/launch-command';
import { createLogger, type Logger } from '../logger';
import { getErrorMessage } from '../errors';
import type {
  CaptureSpec,
  ComposerSpec,
  GracefulExitSpec,
  AgentModeSpec,
  NavigationKeySpec,
  ToolLivenessSpec,
} from '../../types/cli-tool-contracts';
import { NAVIGATION_KEY_VALUES } from '../../types/terminal-keys';
import {
  LIVENESS_CONFIRM_DELAY_MS,
  TUI_SESSION_CREATE_WAIT_MS,
} from '../../config/cli-tool-timing-config';
import { TMUX_HISTORY_LIMIT } from '../../config/tmux-pane-config';
import {
  clearSessionStarting,
  issueSessionStartingToken,
  runWithSessionStartingToken,
} from '../session/session-starting-state';
import { isSessionLaunchInFlight, runSessionLaunch, settleSessionLaunch } from '../session/session-launch-flight';
import {
  assertNotStoppedWhileResolving,
  gateLaunchRole,
  readLaunchRoleEpoch,
  requestLaunchRole,
  runWithLaunchRole,
  settleLaunchRole,
  type LaunchRoleSnapshot,
} from '../session/role-launch';
import { roleEnvReaderForPane, roleLaunchCwdReaderForPane } from '../agent-roles/pane-env';
import { typeLaunchLines, type LaunchKeyStep } from './launch-keys';

const execAsync = promisify(exec);

const logger = createLogger('cli-tools/base');

/** How much of a pane the role's evidence reads, right after a launch. */
const LAUNCH_ROLE_SCREEN_LINES = 200;

/**
 * `CM_HOOK_URL='…'` as a launch line spells it (Issue #2429).
 *
 * Built from {@link AGENT_EVENT_URL_ENV_VAR} rather than from a literal, for
 * the reason `launch-command` gives for owning that constant: a drifted name
 * here would read a variable CommandMate never wrote and report every session
 * as fine.
 *
 * All three quoting forms, because the reader is a pane and not a parser:
 * `resolveAgentLaunchEnv` renders single quotes today, and a line typed by hand
 * or by an older build may carry double quotes or none.
 */
const HOOK_URL_ASSIGNMENT_PATTERN = new RegExp(
  `${AGENT_EVENT_URL_ENV_VAR}=(?:'([^']*)'|"([^"]*)"|(\\S+))`,
  'g',
);

/**
 * Session names whose launch took the REUSE branch (Issue #2429).
 *
 * The adopt marker, and the reason it is a set rather than a return value:
 * {@link BaseCLITool.reconcileExistingSession} is the one line every tool's
 * reuse branch calls and it is handed only a session name, while the identity
 * the warning needs — worktree, instance, tool name — is `startSession`'s. A
 * signature change would have to reach seven `launchSession` implementations to
 * carry one boolean back up.
 *
 * Written by the reconcile, consumed by `startSession` (see
 * {@link BaseCLITool.takeAdoptionMark}), so a pane this server CREATED never
 * reaches the probe: its launch line is one this process just typed, and asking
 * tmux to prove that would cost a full-scrollback `capture-pane` on every
 * session start for an answer that is known.
 */
const adoptedSessions = new Set<string>();

/**
 * Session names whose launch line this process has already read (Issue #2433).
 *
 * The reason the send path can ask at all. #2429 put the hook-URL probe behind
 * the adopt marker, and measured on this tree that marker is unreachable for
 * every tool that writes `CM_HOOK_URL` onto its launch line: antigravity,
 * command-code and gemini all answer `isRunning()` with `hasSession()`, so the
 * reuse branch that sets the mark needs a pane to exist while `startSession()`
 * — the only caller of `launchSession()` — is reached only when one does not.
 * The situation #2429 actually reported (a pane raised by a server on another
 * port, still being typed into) is exactly the situation in which the pane is
 * alive, so the probe never ran.
 *
 * Moving the question to "we are about to send into an existing session" makes
 * it reachable, and this set is what keeps it cheap: reading the launch line
 * costs a full-scrollback `capture-pane`, and a send happens as often as an
 * operator presses Enter. A launch line does not change while a pane lives —
 * {@link BaseCLITool.relaunchIfToolExited} re-types it with THIS server's port,
 * which is never the mismatch — so one read per session per process answers it
 * for good.
 *
 * Recorded only after a capture that actually returned, so a pane that could not
 * be read (a session that vanished between `isRunning` and here) is asked again
 * rather than silently written off.
 */
const hookUrlProbedSessions = new Set<string>();

/**
 * Forget every hook-URL probe made so far (Issue #2433).
 *
 * Test-only, and named so, for the same reason
 * `resetStaleHookUrlReportsForTest` is: the set above is process-lifetime state
 * and a suite that asserts "the pane is read once" needs the first read to be
 * the first one.
 */
export function resetHookUrlProbesForTest(): void {
  hookUrlProbedSessions.clear();
}

/**
 * The last `CM_HOOK_URL` a pane's scrollback names, or null (Issue #2429).
 *
 * **Last**, not first. An adopted pane carries only the launch line that
 * started the agent — the stale one. A pane whose tool exited and was relaunched
 * by {@link BaseCLITool.relaunchIfToolExited} carries both, oldest first, and
 * the newest is the one in force. Taking the first match would report a
 * mismatch this server had already repaired.
 *
 * Exported for the unit suite: the whole rule is "what does this text say", and
 * pinning it against real launch lines needs no tmux.
 */
export function readLaunchLineHookUrl(pane: string): string | null {
  let last: string | null = null;
  for (const match of stripAnsi(pane).matchAll(HOOK_URL_ASSIGNMENT_PATTERN)) {
    const value = match[1] ?? match[2] ?? match[3] ?? null;
    if (value) last = value;
  }
  return last;
}

/**
 * The port a hook URL posts to, or null when it is not a URL (Issue #2429).
 *
 * The default port is filled in from the scheme rather than left null, so a
 * `http://127.0.0.1/api/hooks/...` line is compared as 80 instead of being
 * waved through as unreadable.
 */
export function hookUrlPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.port !== '') return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

/**
 * Abstract base class for CLI tools
 * Implements common functionality and defines abstract methods for specific implementations
 */
export abstract class BaseCLITool implements ICLITool {
  abstract readonly id: CLIToolType;
  abstract readonly name: string;
  abstract readonly command: string;

  /**
   * Check if CLI tool is installed
   * Uses 'which' command to check if the tool is available in PATH
   *
   * Under UAT isolation the answer is the lookup the launch line is written from
   * (Issue #4939), so the check and the line cannot name two executables.
   */
  async isInstalled(): Promise<boolean> {
    const located = locateLaunchExecutable(this.id, this.command);
    if (located.kind === 'on-server-path') return located.path !== null;
    try {
      await execAsync(`which ${this.command}`, { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Generate session name for a worktree (Issue #868: instance-aware)
   *
   * Format:
   * - Primary instance (instanceId omitted or === cliToolId): `mcbd-{cli_tool_id}-{worktree_id}`
   *   (unchanged — backward-compatible anchor)
   * - Additional instance: `mcbd-{cli_tool_id}-{worktree_id}-{suffix}`
   *
   * T2.3: Added validation to prevent command injection (MF4-001)
   *
   * Issue #1984: 規則の本体は `./session-name` に移した。名前だけが欲しい呼び出し側
   * （`ws-server.ts` など）が、7 ツールの実装グラフごと import せずに済むようにするため。
   * ここは委譲だけを行い、規則は 1 箇所に保つ。
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   * @returns Session name
   * @throws Error if the resulting session name is invalid
   */
  getSessionName(worktreeId: string, instanceId?: string): string {
    return resolveSessionName(this.id, worktreeId, instanceId);
  }

  // Abstract methods that must be implemented by subclasses
  async isRunning(worktreeId: string, instanceId?: string): Promise<boolean> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    return await hasSession(sessionName);
  }

  /**
   * Issue #5027. Never `ended`: `isRunning` above calls a session whose tool has
   * exited running, so a session that turns out to be there explains neither a
   * "not running" nor a screen that could not be captured.
   */
  async explainNotRunning(worktreeId: string, instanceId?: string): Promise<NotRunningExplanation> {
    const { state } = await readSessionIdentity(this.getSessionName(worktreeId, instanceId));
    return state === 'absent' ? 'absent' : 'unknown';
  }

  abstract sendMessage(worktreeId: string, message: string, instanceId?: string): Promise<void>;
  abstract killSession(worktreeId: string, instanceId?: string): Promise<void>;

  /**
   * Launch this tool's session. Implemented by every tool; called by nobody but
   * {@link startSession}.
   *
   * `protected` on purpose (Issue #2009): the public entry point below is the
   * ONE place a start failure becomes a notification decision, and a caller that
   * could reach the launch directly would be a hole in it.
   *
   * @param worktreeId - Worktree ID
   * @param worktreePath - Worktree path
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   * @param model - Model to launch with; antigravity (#989) and claude (#2771)
   *   honour it, every other tool ignores it
   */
  protected abstract launchSession(
    worktreeId: string,
    worktreePath: string,
    instanceId?: string,
    model?: string
  ): Promise<void>;

  /**
   * Start this tool's session, reporting a failure exactly once (Issue #2009).
   *
   * ## Why the seam is here and not at the seven throw sites
   *
   * #2000 made "the session refused to start" reach a phone, and wired it at the
   * single place that established the fact: `claude-session`'s
   * `SessionStartFailedError`. Measured on this tree that was also the ONLY
   * place — the other six tools detect their own start failures and throw a bare
   * `Error`, so six of seven agents failed silently. Copying the #2000 call into
   * the other six would have made the eighth tool a new silent one, which is the
   * failure mode the Issue names ("片方だけ直る改修").
   *
   * So the call moved up one level, to the one method every tool inherits and
   * every caller goes through — the two API routes that start sessions, and
   * anything added later. A tool author cannot forget it, because there is
   * nothing left to remember: implement {@link launchSession} and the reporting
   * is already wired.
   *
   * ## Where the reporting itself lives
   *
   * In `./start-availability` (Issue #2022), not inline here. It is still the
   * only line in the repository that calls `notifySessionStartFailurePush`, and
   * it is still fire-and-forget behind an `await import()` for the reasons that
   * module's docblock spells out. It moved so that a caller which never creates
   * a tmux session — Assistant Chat, which spawns `claude -p` directly and so
   * never reaches this method — can report through the same one窓口 instead of
   * opening a second.
   *
   * @param worktreeId - Worktree ID
   * @param worktreePath - Worktree path
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   * @param model - Model to launch with; antigravity (#989) and claude (#2771)
   *   honour it, every other tool ignores it
   * @throws Whatever {@link launchSession} threw — unchanged, after reporting
   */
  async startSession(
    worktreeId: string,
    worktreePath: string,
    instanceId?: string,
    model?: string
  ): Promise<void> {
    // Issue #3981: one launch per session (`session-launch-flight`). A second
    // request joins the launch in progress instead of starting its own — whose
    // reuse branch would kill the first one's half-launched pane — and a caller
    // that holds the input lock is refused rather than made to wait (R1). A
    // name that does not validate is left to `launchSession` to refuse, and
    // reported as before. A start that asks for a model the launch in
    // progress is not starting with is refused instead of joining it (#2771).
    let sessionName: string | null = null;
    try {
      sessionName = this.getSessionName(worktreeId, instanceId);
    } catch {
      // fall through: launchSession throws on it, inside the reporting below
    }
    const launch = (role: LaunchRoleSnapshot | null): Promise<void> =>
      this.startSessionOnce(worktreeId, worktreePath, instanceId, model, role);
    if (sessionName === null) return launch(null);
    const flightName = sessionName;
    const startWith = (role: LaunchRoleSnapshot | null): Promise<void> => {
      // Issue #4115: a role that cannot be applied may not join someone else's launch either.
      if (role?.refusal && isSessionLaunchInFlight(flightName)) return Promise.reject(role.refusal);
      return runSessionLaunch(flightName, this.name, () => launch(role), {
        cliToolId: this.id,
        model,
        injectionFingerprint: role === null || role.refusal ? undefined : role.injectionFingerprint,
      });
    };
    // Issue #4115: the one entry for the role, whoever started this: a send, or
    // `relaunchIfToolExited` inside one. Synchronous when no role is configured
    // anywhere, so the flight is still registered in this tick (R4). With roles
    // configured it waits for git first; nothing has touched tmux yet.
    const roleTarget = { worktreeId, cliToolId: this.id, instanceId };
    const epoch = readLaunchRoleEpoch(roleTarget);
    // Issue #4233: and the pane's cwd, which a relative XDG_CONFIG_HOME resolves against.
    const role = requestLaunchRole(
      roleTarget,
      worktreePath,
      roleEnvReaderForPane(roleTarget),
      roleLaunchCwdReaderForPane(roleTarget)
    );
    if (!(role instanceof Promise)) return startWith(role);
    return role.then((resolved) => {
      assertNotStoppedWhileResolving(roleTarget, epoch);
      return startWith(resolved);
    });
  }

  /** {@link startSession}'s body: one launch, its failure reported once. */
  private async startSessionOnce(
    worktreeId: string,
    worktreePath: string,
    instanceId?: string,
    model?: string,
    role: LaunchRoleSnapshot | null = null
  ): Promise<void> {
    // Issue #3195: this launch's "starting" record is written under this token
    // (see `session-starting-state`), so the `finally` below clears this
    // launch's record and never a later launch's of the same instance.
    const startingToken = issueSessionStartingToken();
    try {
      // Issue #4939: one CODEX_HOME for the whole launch, once an isolated one has checked it.
      await runWithLaunchCodexHome(() => runWithSessionStartingToken(startingToken, () =>
        role === null
          ? this.launchSession(worktreeId, worktreePath, instanceId, model)
          : runWithLaunchRole(role, () => this.launchSessionWithRole(worktreeId, worktreePath, instanceId, model))
      ));
    } catch (error: unknown) {
      // Issue #2429: a launch that threw is reported as a failed start and as
      // nothing else. The mark is dropped rather than left behind so a later,
      // successful start of the same session does not inherit it.
      this.takeAdoptionMark(worktreeId, instanceId);
      // Issue #4534: the fence's refusal is not a start that failed — no notice.
      // Read on the send's own ticket too (PR-B: the one classification, its
      // orders 1–2): a driver's catch may have wrapped it.
      if (!isFenceRefusal(error) && classifyOwnSendFenceOutcome(error)?.kind !== 'target-changed') {
        reportSessionStartFailure(
          {
            worktreeId,
            cliToolId: this.id,
            instanceId,
            toolName: this.name,
          },
          error
        );
      }
      throw error;
    } finally {
      // Issue #3179: the launch is over, returned or thrown, so the screen
      // stops showing it as starting. `beginAgentSession` wrote the record on
      // the creation path; a reused pane never had one, and this is a no-op for
      // it. `relaunchIfToolExited` comes through here too. Issue #3195: only
      // under this launch's token — a launch killed and started again has a
      // newer record under this key, and it is not this launch's to end.
      clearSessionStarting(worktreeId, this.id, instanceId, startingToken);
    }
    const adopted = this.takeAdoptionMark(worktreeId, instanceId);
    if (adopted !== null) await this.warnIfHookUrlIsStale(worktreeId, adopted, instanceId);
  }

  /**
   * {@link launchSession} inside a launch that resolved its role (Issue #4115).
   *
   * The file is prepared before the driver creates a pane, so a refusal leaves no
   * empty pane behind for a later send to read as a running agent. A refusal does
   * not stop a reconnect: a process already there keeps the role it started with,
   * and the driver's reuse branch builds no launch line. Issue #4939: a home the
   * launch may not use is refused by the same gate, before the file is written.
   */
  private async launchSessionWithRole(
    worktreeId: string,
    worktreePath: string,
    instanceId: string | undefined,
    model: string | undefined
  ): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    const refusal = gateLaunchRole();
    if (refusal !== null && !((await hasSession(sessionName)) && (await this.isToolLive(sessionName, { confirm: true })))) {
      throw refusal;
    }
    await this.launchSession(worktreeId, worktreePath, instanceId, model);
    await settleLaunchRole({
      isAlive: () => this.isToolLive(sessionName),
      capture: () => capturePane(sessionName, LAUNCH_ROLE_SCREEN_LINES),
      // Issue #4534 (R7): taking back this launch's own process passes a refused ticket.
      kill: () => asRetraction('role-kill', () => this.killSession(worktreeId, instanceId)),
      readServerConfig: () => this.readServerConfig(worktreeId, worktreePath, instanceId),
    });
  }

  /**
   * The config this tool's own server answers, for the role's evidence (§14).
   * Null for a tool with no server; never throws out of an override's failed request.
   */
  protected async readServerConfig(
    _worktreeId: string,
    _worktreePath: string,
    _instanceId: string | undefined
  ): Promise<unknown> {
    return null;
  }

  /**
   * Repair geometry when reusing a tmux session that predates the current
   * defaults, and record that this launch reused one (Issue #2429).
   *
   * Issue #2865: only a session created in `worktreePath` is reused. A
   * same-named session another CommandMate server created is refused with
   * {@link ForeignSessionError} before anything touches it, and is never
   * recorded as adopted.
   *
   * @throws {ForeignSessionError} When the session's `#{session_path}` is not `worktreePath`
   */
  protected async reconcileExistingSession(
    sessionName: string,
    worktreePath: string,
    options?: SessionGeometryOptions,
  ): Promise<void> {
    await assertSessionNotForeign(sessionName, worktreePath);
    adoptedSessions.add(sessionName);
    await reconcileSessionGeometry(sessionName, options);
  }

  /**
   * The reused pane's session name, or null when this launch created one
   * (Issue #2429).
   *
   * Consumes the mark, so one launch asks one question. `getSessionName` can
   * throw on an id that would not validate — the tool's own `launchSession`
   * would have thrown on it first, so reaching that catch means something more
   * interesting than a stale hook URL is wrong and this must not be what
   * reports it.
   */
  private takeAdoptionMark(worktreeId: string, instanceId?: string): string | null {
    try {
      const sessionName = this.getSessionName(worktreeId, instanceId);
      return adoptedSessions.delete(sessionName) ? sessionName : null;
    } catch {
      return null;
    }
  }

  /**
   * Warn when an adopted pane's hooks are addressed to another server
   * (Issue #2429).
   *
   * ## What goes wrong without it
   *
   * `CM_HOOK_URL` is written onto the launch line by the server that starts the
   * agent, and it is the whole of the correlation channel: it names the port the
   * relay posts every lifecycle event to. A tmux session outlives the server
   * that created it, so a pane started by a server on :3010 and later adopted by
   * one on :3000 — {@link reconcileExistingSession}'s branch, which repairs the
   * window geometry and nothing else — goes on posting to :3010. Measured
   * 2026-09-08: every `commandmate wait` on that session held for #1975's full
   * 60 s and then completed `basis=scraper_ready` with `Its hooks are not
   * answering`, because from :3000's side the agent had simply gone silent.
   *
   * Nothing on any surface said so. The pane looked healthy, the CLI was
   * reachable, and the only evidence was a port number in a launch line
   * thousands of scrollback rows up.
   *
   * ## Why it warns rather than repairs
   *
   * The repair is to restart the agent, and restarting it is exactly what must
   * not happen automatically: the adopted session may be mid-turn, and killing a
   * generating agent to fix its telemetry costs the work. So this reports and
   * stops. `reportStaleHookUrl` is what makes it once — see that function.
   *
   * ## Who asks, and why the create path still does not
   *
   * Two callers. {@link startSession} asks when the launch REUSED a pane —
   * {@link reconcileExistingSession}'s mark — and
   * {@link warnIfRunningSessionHookUrlIsStale} asks when a send is about to type
   * into a session that is already running. The second was added by Issue #2433
   * because the first, alone, is unreachable for every tool that puts
   * `CM_HOOK_URL` on its launch line: see {@link hookUrlProbedSessions}.
   *
   * A pane this server CREATED is asked by neither. Its launch line is one this
   * process typed a moment ago, so the comparison is this server's port against
   * itself and the answer is known without asking; asking anyway would put a
   * full-scrollback `capture-pane` in front of every session start, which is a
   * real cost on the path an operator is waiting on.
   *
   * The #2070 relaunch (the tool died, so the pane is reused but the launch
   * line is re-typed) goes through the adopt mark too, and is why
   * {@link readLaunchLineHookUrl} takes the NEWEST assignment: such a pane
   * carries both, and the new one is in force.
   *
   * Never throws, never blocks a start and never blocks a send: a tool whose
   * hook URL cannot be read — claude and opencode keep theirs out of the launch
   * line entirely — simply yields null and is left alone.
   */
  private async warnIfHookUrlIsStale(
    worktreeId: string,
    sessionName: string,
    instanceId?: string,
  ): Promise<void> {
    // Issue #2433: at most one read per session per process. The send path calls
    // this on every message to an already-running session, and without this line
    // that would put a full-scrollback capture in front of every Enter.
    if (hookUrlProbedSessions.has(sessionName)) return;
    try {
      // The whole scrollback: the launch line is the OLDEST thing in an adopted
      // pane, and `TMUX_HISTORY_LIMIT` is the ceiling tmux was told to keep.
      const pane = await capturePane(sessionName, { startLine: -TMUX_HISTORY_LIMIT });
      hookUrlProbedSessions.add(sessionName);
      const sessionHookUrl = readLaunchLineHookUrl(pane);
      if (sessionHookUrl === null) return;

      const sessionPort = hookUrlPort(sessionHookUrl);
      const serverPort = getServerPort();
      if (sessionPort === null || sessionPort === serverPort) return;

      logger.warn('session:hook-url-stale', {
        cliToolId: this.id,
        sessionName,
        sessionPort,
        serverPort,
      });
      reportStaleHookUrl({
        worktreeId,
        cliToolId: this.id,
        instanceId,
        toolName: this.name,
        sessionPort,
        serverPort,
      });
    } catch (error: unknown) {
      logger.debug('session:hook-url-probe-failed', {
        cliToolId: this.id,
        worktreeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Ask the same question of a session that is ALREADY running (Issue #2433).
   *
   * ## Why the send path is where it has to be asked
   *
   * #2429's probe hangs off the adopt marker, and the marker is set inside a
   * tool's `launchSession()` reuse branch — which `startSession()` reaches only
   * when the pane already exists, while `POST /api/worktrees/:id/send` calls
   * `startSession()` only when `isRunning()` said it does not. For antigravity,
   * command-code and gemini — the three tools that write `CM_HOOK_URL` onto the
   * launch line at all — `isRunning()` IS `hasSession()`, so those two
   * conditions cannot both hold and the probe never ran. claude's `isRunning()`
   * does look at the process, but claude keeps its endpoint out of the launch
   * line, so {@link readLaunchLineHookUrl} answers null for it.
   *
   * The result was that the one situation #2429 was written for — a pane raised
   * by a server on another port, still being typed into, its hooks posting into
   * the void — was precisely the situation in which the pane is alive and
   * therefore never examined. Measured 2026-09-08 against a live
   * `mcbd-command-code-…` session whose launch line named :3000 while the server
   * was :3010: zero `session:hook-url-stale` lines from either a capture or a
   * send.
   *
   * ## What it costs
   *
   * One `capture-pane` per session per server process, and nothing after that —
   * {@link hookUrlProbedSessions} is checked before tmux is touched, so the
   * second and every later send to the same pane reach no further than a `Set`
   * lookup. The per-send capture count the launch-readiness suites pin is
   * unchanged.
   *
   * Nothing here can fail a send: {@link warnIfHookUrlIsStale} contains its own
   * faults, and a session id that would not validate is simply not probed (the
   * send that follows will fail on its own account, with a better message).
   *
   * @param worktreeId - Worktree the running session belongs to
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   */
  async warnIfRunningSessionHookUrlIsStale(
    worktreeId: string,
    instanceId?: string,
  ): Promise<void> {
    let sessionName: string;
    try {
      sessionName = this.getSessionName(worktreeId, instanceId);
    } catch {
      return;
    }
    await this.warnIfHookUrlIsStale(worktreeId, sessionName, instanceId);
  }

  /**
   * Interrupt processing by sending Escape key
   * Default implementation: send Escape key to tmux session
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   */
  async interrupt(worktreeId: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    await sendSpecialKey(sessionName, 'Escape');
  }

  /**
   * Describe this tool's input box (Issue #1933, §6.3).
   *
   * The default is claude's — a marked input line at the bottom of the pane, a
   * twelve-row read-back, one Enter, and the composer emptied before the body
   * is typed. Every tool's answer is resolved from `./composer-spec`, which is
   * where the values that used to be three module-level tables inside
   * `submit-verified-sender.ts` now live; a tool overrides this method when its
   * box is not describable that way.
   *
   * @returns This tool's {@link ComposerSpec}
   */
  describeComposer(): ComposerSpec {
    return resolveComposerSpec(this.id);
  }

  /**
   * Describe how this tool is asked to quit (Issue #1933, §13.2).
   *
   * The default is claude's: one Ctrl-D, then the generic TUI shutdown window.
   * The sequence is a DESCRIPTION — `killSession()` still sends its own
   * measured keystrokes, and the conformance suite pins that the two agree.
   *
   * @returns This tool's {@link GracefulExitSpec}
   */
  gracefulExitSequence(): GracefulExitSpec {
    return resolveGracefulExitSpec(this.id);
  }

  /**
   * Describe what a status capture of this tool must ask tmux for
   * (Issue #1933, §10.12).
   *
   * @returns This tool's {@link CaptureSpec}
   */
  captureSpec(): CaptureSpec {
    return resolveCaptureSpec(this.id);
  }

  /**
   * Describe how this tool's pane is read for "did the TOOL exit?"
   * (Issue #2070).
   *
   * Answered from `./liveness-spec`, the §4 D4 shape every other `describe…` /
   * `…Spec` method on this class takes. A tool overrides it only if its pane
   * needs a rule the table cannot express.
   *
   * @returns This tool's {@link ToolLivenessSpec}
   */
  livenessSpec(): ToolLivenessSpec {
    return resolveLivenessSpec(this.id);
  }

  /**
   * Whether this tool is still the thing drawing `sessionName`'s pane
   * (Issue #2070).
   *
   * Two callers. The reuse branch of every `launchSession`, where a `false`
   * means the launch command has to be re-sent into the pane instead of the
   * branch returning as if nothing were wrong; and
   * {@link relaunchIfToolExited}, which is how a `sendMessage` finds out that
   * there is nothing to type into. Deliberately NOT `isRunning` — see that
   * method's docblock for the three callers that read `isRunning` as "does the
   * pane exist?".
   *
   * ## Why the reuse branch confirms twice
   *
   * `confirm: true` re-reads the pane after {@link LIVENESS_CONFIRM_DELAY_MS}
   * and requires BOTH readings to say the tool is gone. There is a window in
   * which a pane legitimately shows a bare shell and nothing else: between
   * `createSession` and the launch line landing, i.e. exactly when a second
   * `startSession` for the same worktree can arrive. One reading cannot tell
   * that window from a dead session, and getting it wrong types a launch
   * command into a live agent's composer. Two readings a second apart can: a
   * booting pane has painted by the second one.
   *
   * The status poll (`worktree-status-helper`) does NOT confirm — it publishes a
   * dot, and a dot that is briefly wrong during a launch is the pre-existing
   * behaviour of claude's own health check. Nothing is relaunched off it.
   *
   * @param sessionName - tmux session name
   * @param options.confirm - Re-read once before returning false
   * @returns True when the tool is (or may still be) there
   */
  protected async isToolLive(
    sessionName: string,
    options?: { confirm?: boolean }
  ): Promise<boolean> {
    const spec = this.livenessSpec();
    const first = await probeSessionLiveness(sessionName, spec);
    if (first.alive) return true;
    if (!options?.confirm) return false;

    await new Promise((resolve) => setTimeout(resolve, LIVENESS_CONFIRM_DELAY_MS));
    const second = await probeSessionLiveness(sessionName, spec);
    if (second.alive) {
      logger.info('session:liveness-confirm-recovered', {
        cliToolId: this.id,
        firstReason: first.reason,
      });
      return true;
    }
    logger.warn('session:tool-exited', { cliToolId: this.id, reason: second.reason });
    return false;
  }

  /**
   * Relaunch this tool if its pane has fallen back to the shell, so the send
   * about to happen has an agent to reach (Issue #2070).
   *
   * ## Why this is in `sendMessage` and not in `isRunning`
   *
   * `isRunning` is the natural place — it is what `POST .../send` consults
   * before deciding to start a session, and `isClaudeRunning` has folded a
   * health check into it since MF-S3-001. Measured against the callers, though,
   * `isRunning` is load-bearing as **"does the pane exist?"** for three of them,
   * and narrowing it would break all three:
   *
   *   - `POST .../terminal` calls it and says so in a comment — "the ICLITool
   *     spelling of the `hasSession` check this used to make directly". A false
   *     there 404s the terminal view for the very pane the operator wants to
   *     look at to see what happened;
   *   - `POST .../kill-session` skips any target whose `isRunning` is false, so
   *     Stop would silently do nothing on a dead-tool pane;
   *   - `killWorktreeSession` (repository delete / sync cleanup) does the same,
   *     leaking the tmux session.
   *
   * (All three are already true of claude, and have been since MF-S3-001. This
   * Issue does not make them worse; a widened `isRunning` would have made them
   * seven times as likely to be hit. Giving `ICLITool` a separate
   * "does the pane exist?" verb and moving those three onto it is the right
   * repair, and it is a change to `src/app/api/**` and `src/lib/session-cleanup.ts`,
   * which is a different Issue's diff.)
   *
   * So the recovery hangs off the send instead, where the question really is
   * "is there an agent to type into?" — and it reuses {@link startSession}, so
   * the relaunch is the same one the explicit start path takes, including the
   * two-reading confirmation and the event-generation fence.
   *
   * Fails open in every branch: a live tool costs one `capture-pane`, and a
   * pane whose directory tmux cannot report falls through to the pre-#2070
   * behaviour (the send proceeds and the tool's own readiness wait reports the
   * failure). A tool that IS gone pays the confirmation delay once, inside
   * `launchSession`.
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   */
  protected async relaunchIfToolExited(worktreeId: string, instanceId?: string): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    // One reading, not two. This is a cheap filter, not the decision: the
    // authoritative gate is the confirmed check inside `launchSession`'s reuse
    // branch, which runs a moment later and refuses to relaunch a pane that has
    // painted in between. Confirming here as well would put two seconds in front
    // of every recovery and buy nothing.
    if (await this.isToolLive(sessionName)) return;

    // The pane's own directory, not the worktree row's. `sendMessage` is not
    // given a path, and asking tmux is both simpler than a DB lookup and more
    // truthful: it is the directory the relaunched agent will actually run in,
    // whatever the database now says about a worktree that may have moved.
    const worktreePath = await getSessionWorkingDirectory(sessionName);
    if (worktreePath === null) {
      logger.warn('session:relaunch-skipped-no-path', { cliToolId: this.id, worktreeId });
      return;
    }

    logger.info('session:relaunch-before-send', { cliToolId: this.id, sessionName });
    await this.startSession(worktreeId, worktreePath, instanceId);
  }

  /**
   * The pre-send guard every driver's `sendMessage` opened with: the session
   * must exist, else throw `<label> session <name> does not exist. Start the
   * session first.`; with `relaunch`, a pane whose tool has exited is then
   * relaunched ({@link relaunchIfToolExited}) before the caller goes on.
   *
   * @param label - Tool name as it appears in the error text (e.g. `Command Code`)
   * @param worktreeId - Worktree ID
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   * @param options.relaunch - Also relaunch a tool that exited inside a live pane
   */
  protected async requireSession(
    label: string,
    worktreeId: string,
    instanceId: string | undefined,
    options: { relaunch: boolean }
  ): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);
    // Issue #3981: a pane another request is still launching reads as
    // "exists, tool not live" and would be relaunched or typed into. Wait for
    // that launch first — or, holding the input lock (claude and codex send
    // under it), refuse with nothing typed (R1).
    await settleSessionLaunch(sessionName, this.name);
    const exists = await hasSession(sessionName);
    if (!exists) {
      throw new Error(
        `${label} session ${sessionName} does not exist. Start the session first.`
      );
    }
    if (options.relaunch) {
      await this.relaunchIfToolExited(worktreeId, instanceId);
    }
  }

  /**
   * The install check a driver's `launchSession` opens with: a tool that is not
   * installed stops the launch with {@link missingToolError}.
   *
   * copilot, opencode and OpenCode V2 do not call this. Each resolves the
   * executable its launch line then names, so there the check and the line come
   * from one measurement.
   *
   * @returns Under UAT isolation (Issue #4939) the path that was found, which the
   *   launch hands to `confirmedLaunchExecutable`; else null, and the name is typed
   * @throws SessionStartUnavailableError when {@link isInstalled} answers false
   * @throws {UatIsolationLaunchRefusedError} The same, under UAT isolation
   */
  protected async requireInstalled(): Promise<string | null> {
    const located = locateLaunchExecutable(this.id, this.command);
    if (located.kind === 'on-server-path') return resolveLaunchExecutable(this.id, this.command, located);
    if (await this.isInstalled()) return null;
    throw missingToolError(this);
  }

  /**
   * The reuse decision a driver's `launchSession` makes before it types
   * anything: name the session and, when its pane already exists, reconcile it
   * ({@link reconcileExistingSession}) and ask whether the tool is still the
   * thing drawing it ({@link isToolLive}, confirmed).
   *
   * Both log lines go through the caller's logger under the caller's action
   * names, so each driver's log reads as it did when this sequence was written
   * out in every one of them.
   *
   * opencode and OpenCode V2 keep their own copy: they hand the reconcile their
   * pane geometry, resume their event stream on the live branch and release it
   * on the relaunch branch.
   *
   * @param worktreeId - Worktree ID
   * @param worktreePath - Worktree path
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   * @param log.logger - The driver's logger
   * @param log.liveAction - Logged when a live tool already holds the pane
   * @param log.relaunchAction - Logged when the pane exists and its tool has exited
   * @returns The session name; `exists` when its pane was already there; `live`
   *   when the tool is still in it, so the caller has nothing to launch
   * @throws {ForeignSessionError} From {@link reconcileExistingSession}
   */
  protected async resolveLaunchPane(
    worktreeId: string,
    worktreePath: string,
    instanceId: string | undefined,
    log: { logger: Logger; liveAction: string; relaunchAction: string }
  ): Promise<{ sessionName: string; exists: boolean; live: boolean }> {
    const sessionName = this.getSessionName(worktreeId, instanceId);

    // Check if session already exists
    const exists = await hasSession(sessionName);
    if (exists) {
      await this.reconcileExistingSession(sessionName, worktreePath);

      // Issue #2070: this branch used to return unconditionally. A tmux session
      // outlives the agent that was launched into it — a quit, a self-update, a
      // crash — and the launch was then skipped for a pane holding nothing but a
      // shell prompt, which left `kill-session` by hand as the only recovery.
      // When the tool is gone we fall THROUGH and re-send the launch command
      // into the same pane.
      if (await this.isToolLive(sessionName, { confirm: true })) {
        log.logger.info(log.liveAction);
        return { sessionName, exists, live: true };
      }
      log.logger.warn(log.relaunchAction, { sessionName });
    }
    return { sessionName, exists, live: false };
  }

  /**
   * Type a launch's keys — its launch line, and anything that has to go in
   * before it — in one `exclusive` turn of the instance input lock (Issue
   * #3981, `./launch-keys`). The waits after the keys stay outside the lock.
   *
   * @param sessionName - tmux session name
   * @param steps - Lines typed with Enter, or steps that type their own keys
   */
  protected async typeLaunchLines(sessionName: string, steps: readonly LaunchKeyStep[]): Promise<void> {
    await typeLaunchLines(sessionName, steps);
  }

  /**
   * Create the tmux session a launch types into, then wait
   * {@link TUI_SESSION_CREATE_WAIT_MS} for it. Creation path only: on the #2070
   * relaunch path the pane already exists and the caller does not come here.
   *
   * @param sessionName - tmux session name
   * @param worktreePath - Worktree path, the session's working directory
   */
  protected async createLaunchPane(sessionName: string, worktreePath: string): Promise<void> {
    // Issue #4534: the detector — a send-only layer.
    enterSendLayer('createLaunchPane', sessionName);
    // Create tmux session. Scrollback depth comes from the shared
    // TMUX_HISTORY_LIMIT default (Issue #1624) — do not re-hardcode it here.
    await createSession({
      sessionName,
      workingDirectory: worktreePath,
    });

    // Wait a moment for the session to be created
    await new Promise((resolve) => setTimeout(resolve, TUI_SESSION_CREATE_WAIT_MS));
  }

  /**
   * The stop sequence a driver's `killSession` runs: name the session, ask the
   * tool to quit when its pane exists, kill the tmux session, run the driver's
   * cleanup and log.
   *
   * The keys and waits that ask the tool to quit stay in each driver, as
   * `requestExit`: they are measured per tool, and {@link gracefulExitSequence}
   * describes them without sending them. Both log lines go through the caller's
   * logger, the stop line under the caller's action name, so each driver's log
   * reads as it did when this sequence was written out in every one of them.
   *
   * `afterKill` runs after the tmux kill and before the stop line, inside the
   * same `try`, whether or not tmux had a session to kill.
   *
   * claude, opencode and OpenCode V2 keep their own `killSession`: claude hands
   * the stop to `stopClaudeSession`, and the other two check the exit's
   * postcondition and release what the instance held.
   *
   * @param worktreeId - Worktree ID
   * @param instanceId - Agent instance ID (defaults to the primary instance)
   * @param stop.logger - The driver's logger
   * @param stop.stoppedAction - Logged when tmux reports it killed the session
   * @param stop.requestExit - The driver's exit keys and the waits between them
   * @param stop.afterKill - The driver's cleanup once the tmux kill has run
   * @throws Whatever the sequence threw, unchanged, after logging `session:stop-failed`
   */
  protected async requestExitAndKill(
    worktreeId: string,
    instanceId: string | undefined,
    stop: {
      logger: Logger;
      stoppedAction: string;
      requestExit: (sessionName: string) => Promise<void>;
      afterKill?: (sessionName: string) => void;
    }
  ): Promise<void> {
    const sessionName = this.getSessionName(worktreeId, instanceId);

    try {
      const exists = await hasSession(sessionName);
      if (exists) {
        await stop.requestExit(sessionName);
      }

      // Kill the tmux session
      const killed = await killSession(sessionName);

      stop.afterKill?.(sessionName);

      if (killed) {
        stop.logger.info(stop.stoppedAction);
      }
    } catch (error: unknown) {
      stop.logger.error('session:stop-failed', { error: getErrorMessage(error) });
      throw error;
    }
  }

  /**
   * Declare the keys this tool's terminal UI may send (Issue #2046).
   *
   * The default IS the pre-#2046 global list, verbatim: the twelve navigation
   * keys plus the codex pager's `q` that `NAVIGATION_KEY_VALUES` has published
   * since #1017, and no leader. codex / copilot / gemini / antigravity /
   * vibe-local all take it unchanged, which is the point of putting it here
   * rather than copying a literal into five classes — there is no per-tool list
   * to drift, so "those tools' key sets did not change" is true by construction
   * and not merely by review.
   * `tests/unit/cli-tools/navigation-keys-declaration-2046.test.ts` asserts it
   * against `NAVIGATION_KEY_VALUES` anyway, because a future edit could still
   * add an override to one of them.
   *
   * FOUR tools override it now:
   *  - opencode, with its `ctrl+x` leader and chord letters (#2046);
   *  - OpenCode V2, with the same leader and a narrower set measured on 2.0.18
   *    (`OPENCODE_V2_NAVIGATION_KEY_VALUES`, #2966);
   *  - claude and Command Code, with `CLAUDE_NAVIGATION_KEY_VALUES` — the base
   *    pad plus `s`, the key claude's `/model` footer offers for "use this
   *    session only" while `Enter` on the same overlay rewrites the user's
   *    global default (#2297 / #1495).
   *
   * @returns This tool's {@link NavigationKeySpec}
   */
  navigationKeys(): NavigationKeySpec {
    return { keys: NAVIGATION_KEY_VALUES, leaderKey: null };
  }

  /**
   * Declare how this tool cycles its permission mode (Issue #2592).
   *
   * The default is `null` — "this tool has no mode on `shift+tab`" — and that is
   * the answer for four of the nine: opencode (whose `BTab` switches AGENTS,
   * and already has `OpencodeQuickKeys`' `agentPrev` button from #2046),
   * OpenCode V2 (the same: `BTab` toggles Build ⇄ Plan on 2.0.18 and is its
   * quick keys' `agentNext`, #2966),
   * vibe-local (measured: five presses, byte-identical frame) and gemini (its
   * own docs bind `app.cycleApprovalMode`, but sign-in refused the CLI and the
   * footer spelling was never measured — a button is a promise about what
   * happens when it is pressed).
   *
   * The five that DO declare one are answered from `./agent-mode-spec`, the same
   * §4 D4 arrangement `describeComposer()` / `captureSpec()` / `livenessSpec()`
   * already take. Nothing overrides this method today; a tool would only need to
   * if its mode could not be expressed as "a row that looks like this".
   *
   * @returns This tool's {@link AgentModeSpec}, or `null`
   */
  agentModeSpec(): AgentModeSpec | null {
    return resolveAgentModeSpec(this.id);
  }
}

/**
 * Probe a running session's hook URL, for a caller holding an `ICLITool`
 * (Issue #2433).
 *
 * `POST /api/worktrees/:id/send` gets its tool from
 * `CLIToolManager.getTool()`, which is typed as the {@link ICLITool} interface;
 * the probe is a {@link BaseCLITool} concern and deliberately not part of that
 * interface, because it is not something a tool has to implement — it is
 * something every tool inherits. The narrowing lives here, next to the class it
 * narrows to, rather than as an `instanceof` in the route.
 *
 * Fire-and-forget on purpose. The answer changes nothing about the message
 * being sent — the Issue's decision, inherited from #2429, is to warn and NOT
 * restart, because the adopted session may be mid-turn — so making the operator
 * wait on a `capture-pane` for it would be paying latency for a notification.
 * The returned promise cannot reject; the `.catch` is the belt.
 *
 * @param tool - The tool whose session is about to be typed into
 * @param worktreeId - Worktree the running session belongs to
 * @param instanceId - Agent instance ID (defaults to the primary instance)
 */
export function probeRunningSessionHookUrl(
  tool: ICLITool,
  worktreeId: string,
  instanceId?: string,
): void {
  if (!(tool instanceof BaseCLITool)) return;
  void tool.warnIfRunningSessionHookUrlIsStale(worktreeId, instanceId).catch(() => {});
}
