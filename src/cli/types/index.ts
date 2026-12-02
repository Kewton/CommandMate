/**
 * CLI Common Type Definitions
 * Issue #96: npm install CLI support
 */

/**
 * Exit codes for CLI commands
 * NTH-4: DRY - centralized exit code definitions
 */
export enum ExitCode {
  SUCCESS = 0,
  DEPENDENCY_ERROR = 1,
  CONFIG_ERROR = 2,
  /**
   * Server failed to start (`start` / `restart` family).
   *
   * Shares the number 3 with {@link ExitCode.NOT_IN_SESSION}; the two never come
   * from the same command. Neither value may be renumbered.
   */
  START_FAILED = 3,
  /**
   * `whoami` / `peers` run outside a CommandMate agent session (Issue #4346).
   *
   * Same number as {@link ExitCode.START_FAILED} but a different meaning: "this
   * shell is not inside a session CommandMate started", unrelated to a server
   * failing to start. The number 3 is a contract with callers and must not move.
   * Written as `= START_FAILED` (not a second literal 3) so the shared number is
   * explicit and `no-duplicate-enum-values` stays satisfied.
   */
  NOT_IN_SESSION = START_FAILED,
  STOP_FAILED = 4,
  /** Update failed (npm install / version verification / registry query) - Issue #1194 (D-1) */
  UPDATE_FAILED = 5,
  UNEXPECTED_ERROR = 99,
}

/**
 * Options for init command
 */
export interface InitOptions {
  /** Use default values (non-interactive) */
  defaults?: boolean;
  /** Overwrite existing configuration */
  force?: boolean;
}

/**
 * Options for start command
 * Issue #136: Added issue and autoPort for worktree support
 * Issue #331: Added auth, authExpire, https, cert, key, allowHttp for token auth and HTTPS
 */
export interface StartOptions {
  /** Start in development mode */
  dev?: boolean;
  /** Run in background */
  daemon?: boolean;
  /** Override port number */
  port?: number;
  /** Issue number for worktree-specific server (Issue #136) */
  issue?: number;
  /** Automatically allocate an available port (Issue #136) */
  autoPort?: boolean;
  /** Override database path for worktree server (Issue #136) */
  dbPath?: string;
  /** Enable token authentication (Issue #331) */
  auth?: boolean;
  /** Token expiration duration (e.g., "24h", "7d") (Issue #331) */
  authExpire?: string;
  /** Enable HTTPS (Issue #331) */
  https?: boolean;
  /** Path to TLS certificate file (Issue #331) */
  cert?: string;
  /** Path to TLS private key file (Issue #331) */
  key?: string;
  /** Suppress HTTPS warning when using --auth without certificates (Issue #331) */
  allowHttp?: boolean;
  /** Issue #332: Allowed IP addresses/CIDR ranges (comma-separated) */
  allowedIps?: string;
  /** Issue #332: Trust X-Forwarded-For header from reverse proxy */
  trustProxy?: boolean;
}

/**
 * Options for stop command
 * Issue #136: Added issue for worktree support
 */
export interface StopOptions {
  /** Force stop (SIGKILL) */
  force?: boolean;
  /** Issue number for worktree-specific server (Issue #136) */
  issue?: number;
}

/**
 * Options for status command
 * Issue #136: New interface for worktree support
 */
export interface StatusOptions {
  /** Issue number for worktree-specific status (Issue #136) */
  issue?: number;
  /** Show status for all running servers (Issue #136) */
  all?: boolean;
}

/**
 * Options for update command
 * Issue #1194: commandmate update
 */
export interface UpdateOptions {
  /** Only query the registry and report versions (no stop / install / start) */
  check?: boolean;
  /** Skip the confirmation prompt (required for non-interactive execution, D-2) */
  yes?: boolean;
  /**
   * Hidden flag (Issue #1395): under npx, stop the current daemon and relaunch it
   * from a freshly-fetched `npx commandmate@latest` cache instead of the no-op
   * guidance. Set only by the GUI update route; the bare user-facing
   * `commandmate update` under npx stays a no-op (§6).
   */
  relaunchNpx?: boolean;
}

/**
 * Daemon process status
 */
export interface DaemonStatus {
  /** Whether the daemon is running */
  running: boolean;
  /** Process ID (if running) */
  pid?: number;
  /** Port number (if running) */
  port?: number;
  /** Uptime in seconds (if running) */
  uptime?: number;
  /** URL to access the server (if running) */
  url?: string;
  /** Package version the running daemon was started with (Issue #1354) */
  version?: string;
  /** Protocol the running server speaks (Issue #1355) */
  protocol?: 'http' | 'https';
  /** Whether the running server has token authentication enabled (Issue #1355) */
  auth?: boolean;
  /**
   * ISO timestamp the daemon was launched at, straight from the state file (Issue #2113).
   *
   * `status` uses it to date-stamp records the SERVER leaves behind — the PID cannot do
   * that job: the state file records the PID of the `npm run start` wrapper, not of the
   * `node dist/server/server.js` child that actually binds the port (measured 2026-08-27:
   * state file 58882 = `npm run start`, listener 58937 = its child).
   */
  startedAt?: string;
}

/**
 * System dependency definition
 * SF-2: OCP - external configuration for extensibility
 */
export interface DependencyCheck {
  /** Display name */
  name: string;
  /** Command to check */
  command: string;
  /** Argument to get version */
  versionArg: string;
  /** Whether this dependency is required */
  required: boolean;
  /** Minimum version (optional) */
  minVersion?: string;
  /**
   * Issue #4480: the CommandMate tool id whose version probe is gated
   * (`mayProbeToolVersion`, src/lib/tool-policy/version-probe-gate.ts). When the
   * gate is closed the command is not run; it is only looked up on `PATH`.
   */
  gatedTool?: string;
}

/**
 * Result of a single dependency check
 */
export interface DependencyStatus {
  /** Dependency name */
  name: string;
  /**
   * Check status. `not_checked` (Issue #4480): found on `PATH`, but its version
   * command was not run (antigravity without the usage declaration).
   */
  status: 'ok' | 'missing' | 'version_mismatch' | 'not_checked';
  /** Detected version (if available) */
  version?: string;
}

/**
 * Result of preflight checks
 */
export interface PreflightResult {
  /** Whether all required dependencies are satisfied */
  success: boolean;
  /** Individual dependency results */
  results: DependencyStatus[];
}

/**
 * Environment configuration for CLI
 * Used by env-setup.ts for .env file generation
 */
export interface EnvConfig {
  CM_ROOT_DIR: string;
  /**
   * Issue #1517: extra absolute directories (comma-separated) the web UI may
   * browse and register repositories from. CM_ROOT_DIR is always allowed, so
   * this stays undefined unless the operator adds locations outside it.
   */
  CM_BROWSE_ROOTS?: string;
  CM_PORT: number;
  CM_BIND: string;
  CM_DB_PATH: string;
  CM_LOG_LEVEL: string;
  CM_LOG_FORMAT: string;
  /**
   * Web Push application-server key pair and contact (Issue #2123).
   *
   * Written as a set or not at all: a public key without its private half
   * disables push exactly as no keys do, so a half-written trio would only make
   * `commandmate status` report a "partial" configuration nobody asked for.
   * `CM_VAPID_SUBJECT` is emitted alongside them so the operator can see and
   * edit the `sub` claim without having to learn that it exists (Issue #2124).
   */
  CM_VAPID_PUBLIC_KEY?: string;
  CM_VAPID_PRIVATE_KEY?: string;
  CM_VAPID_SUBJECT?: string;
}

/**
 * Options for env file creation
 */
export interface EnvSetupOptions {
  /** Force overwrite existing file */
  force?: boolean;
  /** Path to .env file (defaults to .env in cwd) */
  envPath?: string;
}

/**
 * Wait command exit codes
 * Issue #518: [DR2-01] ERROR: 1 removed (conflicts with ExitCode.DEPENDENCY_ERROR).
 * Infrastructure errors use ExitCode; wait-specific results use WaitExitCode.
 */
export const WaitExitCode = {
  SUCCESS: 0,
  PROMPT_DETECTED: 10,
  /**
   * `--fail-on-upstream-fault`: the agent came back to its composer with an
   * upstream (model API) failure on the frame (Issue #1839).
   *
   * Its own code rather than SUCCESS because the two mean opposite things to a
   * caller: SUCCESS says "the turn ran, judge the result", this says "the turn
   * never ran, send it again". Measured on 2026-08-20 against a stub upstream
   * answering 529, Claude 2.1.236 returns to the composer ~3 s after the send
   * having executed nothing, and `wait --verify` reports 21 (no work evidence) —
   * which reads as "the agent worked and produced nothing" and is why #1834 saw
   * twelve retries burned on a session that only needed to be re-sent later.
   *
   * Its own code rather than riding PROMPT_DETECTED (10) because nothing is
   * waiting to be answered: `respond` has nothing to send here.
   *
   * 11 is deliberately shared with {@link SkillExitCode.BLOCKED}: the two
   * commands' codes are separate namespaces, and 11 is the first value free of
   * PROMPT_DETECTED.
   */
  UPSTREAM_FAULT: 11,
  TIMEOUT: 124,
} as const;
export type WaitExitCode = typeof WaitExitCode[keyof typeof WaitExitCode];

/**
 * verify command exit codes (Issue #1544).
 *
 * Follows the WaitExitCode precedent: infrastructure failures keep using
 * {@link ExitCode}, while these name verdicts a caller must be able to branch
 * on. `error` and `cancelled` runs produce no verdict at all and therefore map
 * to ExitCode.UNEXPECTED_ERROR rather than to VERIFY_FAILED — "we could not
 * judge" must not read as "we judged it and it failed".
 */
export const VerifyExitCode = {
  SUCCESS: 0,
  /** At least one gate failed, timed out, or errored. */
  VERIFY_FAILED: 20,
  /** The work-evidence gate failed: no commits and no uncommitted changes. */
  NOT_STARTED: 21,
  TIMEOUT: 124,
} as const;
export type VerifyExitCode = typeof VerifyExitCode[keyof typeof VerifyExitCode];

/**
 * The strict `respond` (`--expect-screen`, Issue #3756). Infrastructure
 * failures keep {@link ExitCode}; argument errors stay 2.
 */
export const StrictRespondExitCode = {
  SUCCESS: 0,
  /** The screen did not match (or could not be checked), so nothing was sent. Observe again before answering. */
  NOT_SENT: 40,
  /** Keys were sent (or may have been) and the result is not confirmed. Do not send them again. */
  INDETERMINATE: 41,
} as const;
export type StrictRespondExitCode = typeof StrictRespondExitCode[keyof typeof StrictRespondExitCode];

/**
 * Non-zero exit codes ordered by which one wins when several worktrees produce
 * different verdicts in one `wait` invocation (Issue #1544). Codes absent from
 * this list (infrastructure failures such as 1/2/99) rank after every listed
 * code, and among themselves the first one observed wins.
 */
export const WAIT_EXIT_CODE_PRIORITY: readonly number[] = [
  WaitExitCode.PROMPT_DETECTED,
  // Issue #1839: below PROMPT_DETECTED because a prompt is actionable right now
  // and an upstream fault is not, and above the verify verdicts because a turn
  // that never ran makes those verdicts meaningless — reporting VERIFY_FAILED
  // for a worktree whose agent never executed is the misattribution #1839 exists
  // to end.
  WaitExitCode.UPSTREAM_FAULT,
  VerifyExitCode.VERIFY_FAILED,
  VerifyExitCode.NOT_STARTED,
  WaitExitCode.TIMEOUT,
];

/** verify command options [Issue #1544] */
export interface VerifyOptions {
  /** Agent instance the run is attributed to. */
  instance?: string;
  /** Verify against this task (re-verify a succeeded/failed task instead of the worktree's latest) [Issue #2927] */
  task?: string;
  /** Comma-separated gate ids; omitted means work-evidence plus every declared gate. */
  gates?: string;
  json?: boolean;
  /** Seconds to wait for the run to reach a terminal status before exiting 124. */
  timeout?: number;
  token?: string;
}

/** verify history subcommand options [Issue #1593] */
export interface VerifyHistoryOptions {
  /** Restrict to one worktree; omitted means every worktree. */
  worktree?: string;
  /** Look back this many days; omitted means no lower bound. */
  days?: number;
  limit?: number;
  json?: boolean;
  token?: string;
}

/** verify show subcommand options [Issue #1593] */
export interface VerifyShowOptions {
  json?: boolean;
  token?: string;
}

/** verify init subcommand options [Issue #2061] */
export interface VerifyInitOptions {
  /** Repository to draft for; defaults to the current directory. */
  cwd?: string;
  /** Print the proposal on stdout and write nothing. */
  dryRun?: boolean;
  json?: boolean;
}

/** ls command options [Issue #518] */
export interface LsOptions {
  json?: boolean;
  quiet?: boolean;
  branch?: string;
  /** Issue #1005: filter by worktree id prefix (front-match, AND-combined with branch) */
  id?: string;
  token?: string;
}

/**
 * attach command options [Issue #2317, Phase A/D]
 *
 * No `--tail` / `--follow`: this command hands the terminal to tmux, and what to
 * do once you are there belongs to `capture --pane` and to `prefix + g`.
 */
export interface AttachOptions {
  /** Issue #868: agent instance ID or alias (defaults to the agent's primary instance) */
  instance?: string;
  /** CLI tool to address, when the roster does not settle it */
  agent?: string;
  /**
   * Attach with `tmux attach -r`.
   *
   * tmux delivers no keys to a read-only client except the detach one, so
   * `prefix + g` does NOT open the reading popup here — the command says so
   * before attaching rather than leaving the key looking broken.
   */
  readOnly?: boolean;
  /**
   * Hand the session's window size to this terminal while attached, and pin it
   * back to 200x1000 on detach (Phase D). claude only; see `LIVE_ATTACH_TOOLS`.
   */
  live?: boolean;
  token?: string;
}

/** sync command options [Issue #1680] */
export interface SyncOptions {
  json?: boolean;
  token?: string;
}

/**
 * remote command options [Issue #1937 R9]
 *
 * No `token` field, and no Auto-Yes field, in either case deliberately:
 * `remote` mints its own token (§5.1) and offers no way to turn Auto-Yes on
 * (§5.5). See the header of `src/cli/commands/remote.ts`.
 */
export interface RemoteOptions {
  /** Force a provider: `tailscale` or `cloudflare` */
  provider?: string;
  /** Remote session TTL, 1h-30d (default 8h) */
  expires?: string;
  /** Pairing code TTL, 1m-24h (default 10m) */
  pairingExpires?: string;
  /** Port for the server that gets exposed; delegated to start */
  port?: number;
  /** Approve creating a public tunnel without prompting */
  yes?: boolean;
  /**
   * Issue #2489: how far authentication reaches — `all` (default) or `remote-only`.
   *
   * Typed as the raw string commander hands over, not a union: an unknown value
   * has to reach `runRemoteUp` to be rejected with CONFIG_ERROR, and a union
   * here would make that the type system's silent problem instead of the user's
   * visible one.
   */
  auth?: string;
  json?: boolean;
}

/** send command options [Issue #518, #576] */
export interface SendOptions {
  agent?: string;
  autoYes?: boolean;
  /** Issue #3863: `--auto-yes-answer-mode` — the answer mode `--auto-yes` arms with */
  autoYesAnswerMode?: string;
  duration?: string;
  stopPattern?: string;
  token?: string;
  /** Issue #576: AI model name for Copilot agent */
  model?: string;
  /** Issue #868: agent instance ID or alias (defaults to the agent's primary instance) */
  instance?: string;
  /** Issue #1000: register the ad-hoc --instance session into the roster after sending */
  register?: boolean;
  /** Issue #4116: `--role <role>` is the string, `--no-role` is false. */
  role?: string | false;
  /** Issue #4116: pin the send to this process (`launch-worker` passes what it read). */
  expectRoleGeneration?: string;
  /** Issue #4116: pin the send to this injection fingerprint. */
  expectRoleFingerprint?: string;
  /** Issue #4116: pin the send to a process started with no role. */
  expectNoRole?: boolean;
  /** Issue #4133: OpenCode V1, session stopped: start a new conversation, not the remembered one. */
  newConversation?: boolean;
  /**
   * Issue #1545: path to an execution contract, relative to the worktree root
   * (e.g. `.commandmate/tasks/my-task.yaml`). The contract's goal replaces the
   * message argument, so the two are mutually exclusive.
   */
  contract?: string;
  /**
   * Issue #1737: send even if only the agent's structured events report an open
   * dialog. The way out of a hook-reported dialog nothing released; a prompt the
   * terminal scraper can see is still refused.
   */
  ignoreStructuredPrompt?: boolean;
  /**
   * Issue #4274: `--no-brief` (commander sets `brief: false`; true otherwise) — this
   * send carries no session brief, and the boundary stays for the next one.
   */
  brief?: boolean;
  /** Issue #4274: `--with-brief` — this send carries the session brief even with no boundary detected. */
  withBrief?: boolean;
  /**
   * Issue #2377: deliver the target's reply to this session when it finishes.
   *
   * `<worktree-id>[@<instance-id>]`, or `self` for the session running the
   * command. Registering the relay is what makes the send fire-and-forget: the
   * caller does not `wait`, and the answer arrives in their composer.
   */
  replyTo?: string;
  /**
   * Issue #2377: permit a relay opened while answering a relayed message.
   *
   * Refused by default (exit 2) because two agents each relaying the other's
   * reply is a loop with no natural end. Even with the flag the chain stops at
   * `MAX_RELAY_HOPS`.
   */
  allowRelayChain?: boolean;
  /**
   * Issue #4226: with `--reply-to`, what the sender waits for, kept in mem as a `waiting`
   * item closed by the relay. Never added to the message.
   */
  note?: string;
}

/** task list command options [Issue #1545] */
export interface TaskListOptions {
  json?: boolean;
  /** Maximum tasks to list, newest first. */
  limit?: number;
  token?: string;
}

/** task show command options [Issue #1545] */
export interface TaskShowOptions {
  json?: boolean;
  token?: string;
}

/** wait command options [Issue #518] */
export interface WaitOptions {
  timeout?: number;
  onPrompt?: 'agent' | 'human';
  stallTimeout?: number;
  token?: string;
  /** Issue #868: agent instance ID or alias (defaults to the agent's primary instance) */
  instance?: string;
  /**
   * Issue #1544: after completion is detected, run every verification gate and
   * decide the exit code from the verdict instead of from "the agent stopped".
   */
  verify?: boolean;
  /** Issue #1544: run only the work-evidence gate. Subsumed by {@link verify}. */
  requireWork?: boolean;
  /**
   * Issue #1839: when the agent returns to its composer with an upstream fault
   * signature on the frame, exit {@link WaitExitCode.UPSTREAM_FAULT} instead of
   * SUCCESS.
   *
   * Opt-in because `wait`'s exit codes are a published branch table — the skills
   * dispatcher switches on them — and a session that hits a transient 529 mid
   * turn and recovers must keep exiting 0 for every caller that never asked for
   * this.
   */
  failOnUpstreamFault?: boolean;
}

/** respond command options [Issue #518] */
export interface RespondOptions {
  agent?: string;
  token?: string;
  /** Issue #868: agent instance ID or alias (defaults to the agent's primary instance) */
  instance?: string;
  /** Issue #1681: select the prompt's default option instead of passing an answer */
  default?: boolean;
  /** Issue #3125: Command Code plan review action (comment / submit / approve / cancel) */
  planReview?: string;
  /** Issue #3756: the strict respond — the screen kind the answer is for */
  expectScreen?: string;
  /** Issue #3756: the observation token `commandmate prompt` printed for that screen */
  observation?: string;
  /** Issue #3756: the folder a trust screen must name */
  expectTarget?: string;
  /** Issue #3756: id that makes a retry of the same strict answer send nothing twice */
  operationId?: string;
  /** Issue #3756: print the strict respond's result object as JSON */
  json?: boolean;
}

/** prompt command options [Issue #3755] */
export interface PromptOptions {
  token?: string;
  /** Agent instance ID or alias (defaults to the worktree's primary instance) */
  instance?: string;
  /** Print the observation payload as JSON */
  json?: boolean;
}

/** capture command options [Issue #518] */
export interface CaptureOptions {
  json?: boolean;
  agent?: string;
  token?: string;
  /** Issue #868: agent instance ID or alias (defaults to the agent's primary instance) */
  instance?: string;
  /**
   * Issue #1623: read the raw tmux pane instead of the accumulated response.
   * `capture` without this answers "what is the agent saying right now" and is
   * empty while idle; `--pane` answers "what is on screen", which is what a
   * human wants to read.
   */
  pane?: boolean;
  /**
   * Issue #1623: with `--pane`, keep only the last N lines of the SQUEEZED
   * transcript. Counting after the squeeze is what makes the number useful — on
   * a 1000-row canvas whose transcript ends at row 254, tailing the raw frame
   * would return blank padding.
   */
  tail?: string;
  /** Issue #1623: with `--pane`, print the frame verbatim (no blank-row squeeze). */
  raw?: boolean;
  /**
   * Issue #1685: list the prompt audit trail (question / options / answer /
   * answeredBy) instead of terminal output. Reads resolved prompts from chat
   * history, so it works after Auto-Yes already cleared the prompt from screen.
   */
  prompts?: boolean;
  /** Issue #1685: with `--prompts`, number of most recent prompts to list. */
  limit?: string;
  /**
   * Issue #2317: with `--pane`, redraw on an interval instead of printing once.
   *
   * The reading path that needs neither a tmux client nor a key table — which is
   * what makes it the answer for `tmux attach -r`, where #1623's `prefix + g`
   * popup cannot open because tmux delivers no keys to a read-only client.
   */
  follow?: boolean;
  /** Issue #2317: with `--pane --follow`, redraw interval in milliseconds. */
  interval?: string;
}

/** interrupt command options [Issue #2101] */
export interface InterruptOptions {
  json?: boolean;
  /**
   * Issue #2101: agent instance ID or alias. Omitted, EVERY running session of
   * the worktree is interrupted — that is the route's own behaviour and the
   * reason the flag is worth reaching for on a multi-instance worktree.
   */
  instance?: string;
  token?: string;
}

/** auto-yes command options [Issue #518] */
export interface AutoYesOptions {
  enable?: boolean;
  disable?: boolean;
  duration?: string;
  stopPattern?: string;
  agent?: string;
  /** Issue #896: agent instance ID (defaults to the agent's primary instance) */
  instance?: string;
  token?: string;
  /** Issue #3863: `recommended` | `careful` — how questions are answered while on */
  answerMode?: string;
}

/**
 * skill command exit codes [Issue #1237]
 *
 * Follows the WaitExitCode precedent: infrastructure and input failures keep
 * using {@link ExitCode}, while these name outcomes a caller must be able to
 * distinguish without parsing stderr. Values start at 11 so they cannot collide
 * with WaitExitCode.PROMPT_DETECTED.
 */
export const SkillExitCode = {
  SUCCESS: 0,
  /**
   * The target worktree refused the operation: an unmanaged or locally modified
   * file, an occupied destination, a concurrent operation, or a plan whose world
   * moved. Distinct from a network/API failure (ExitCode.DEPENDENCY_ERROR) so an
   * automation can retry the latter but must not retry the former blindly.
   */
  BLOCKED: 11,
  /** The write was never confirmed: non-TTY without --yes, missing/mismatched --ack-risk, or a declined prompt. */
  CONFIRMATION_REQUIRED: 12,
  /** The payload reached the worktree but the operation did not finish cleanly (`committed_reconciling`). */
  COMMITTED_RECONCILING: 13,
} as const;
export type SkillExitCode = typeof SkillExitCode[keyof typeof SkillExitCode];

/**
 * interrupt command exit codes (Issue #2101).
 *
 * Follows the WaitExitCode / VerifyExitCode / SkillExitCode precedent:
 * infrastructure and input failures keep using {@link ExitCode}, and only the
 * one outcome a caller has to branch on gets a code of its own.
 *
 * 30 rather than a value already spent by another command. The other three
 * namespaces overlap on purpose — 11 is both {@link WaitExitCode.UPSTREAM_FAULT}
 * and {@link SkillExitCode.BLOCKED} — and that is tolerable there because no
 * script pipes a `wait` verdict into a `skill` handler. `interrupt` is
 * different: the orchestration loop that runs it is the same loop that reads
 * `wait`'s and `verify`'s codes out of one `$?`, so a shared value would make
 * "nothing was generating" indistinguishable from "a gate failed" (20) or "the
 * agent never started" (21) at exactly the point where those three lead to
 * opposite recoveries.
 */
export const InterruptExitCode = {
  SUCCESS: 0,
  /**
   * The worktree exists but no session was running, so nothing was interrupted.
   *
   * Non-zero because the caller asked for a turn to be stopped and no turn was
   * stopped — but deliberately NOT {@link ExitCode.UNEXPECTED_ERROR}, which is
   * where the generic 404 mapping would have put it alongside "that worktree
   * does not exist". Those two need different recoveries: this one means "you
   * are already past the state you wanted", the other means "your id is wrong".
   */
  NO_ACTIVE_SESSIONS: 30,
} as const;
export type InterruptExitCode = typeof InterruptExitCode[keyof typeof InterruptExitCode];

/**
 * What a role command or a send with a role can end in (Issue #4116). Argument
 * errors, an unknown or ambiguous role or repository and a tool outside the role
 * feature stay {@link ExitCode.CONFIG_ERROR}. 31 and 32 because 30 is
 * {@link InterruptExitCode.NO_ACTIVE_SESSIONS} and 40 / 41 are the strict
 * `respond`'s: an orchestration loop reads all of these out of one `$?`.
 */
export const RoleExitCode = {
  SUCCESS: 0,
  /** Someone else got there first, or the role is in use: `name_conflict`, `version_conflict`, `role_in_use`, `instance_exists`, `roster_changed`. Nothing was changed or sent by the refused write; a step the command had already finished stands (`remove --kill` after its kill, Issue #4149). `send --register` without a role has already sent by then, so it warns and exits 0 instead. */
  CONFLICT: 31,
  /** The role a send is conditional on does not hold, or the start was refused because of its role. The body was not typed. */
  NOT_SENT: 32,
} as const;
export type RoleExitCode = typeof RoleExitCode[keyof typeof RoleExitCode];

/**
 * What a send / ask / respond / relay / Auto-Yes refused by the tool policy ends in
 * (Issue #4436 / #4437, `src/lib/tool-policy/policy.ts`). 33 because 30-32 are
 * {@link InterruptExitCode} / {@link RoleExitCode} and 40 / 41 are the strict
 * `respond`'s: an orchestration loop reads all of these out of one `$?`, and 32's
 * recovery ("start it again and it can be sent") is the opposite of this one.
 */
export const ToolPolicyExitCode = {
  /** Refused by the tool policy (`TOOL_POLICY_DENIED` / `RELAY_TOOL_POLICY_DENIED`). Nothing was typed. Sending again gives the same result: a usage declaration or a person on the web UI is needed. */
  DENIED: 33,
} as const;
export type ToolPolicyExitCode = typeof ToolPolicyExitCode[keyof typeof ToolPolicyExitCode];

/**
 * What a `send` / `ask` stopped by the send's fence ends in (Issue #4534: the
 * server's 409 `SEND_TARGET_CHANGED`). 34 because 30-33 are taken
 * ({@link InterruptExitCode} / {@link RoleExitCode} / {@link ToolPolicyExitCode})
 * and 40 / 41 are the strict `respond`'s. Only with `sendOutcome: not_sent`:
 * one that may have arrived (`unknown`), or that says neither, stays
 * {@link ExitCode.UNEXPECTED_ERROR} — a loop that resends on 34 never sends twice.
 */
export const SendTargetExitCode = {
  /** The target (the worktree, the instance's tool, OpenCode's dispatch target) changed or could not be confirmed mid-send; the message was not delivered. Read the roster again, then send it again. */
  CHANGED: 34,
} as const;
export type SendTargetExitCode = typeof SendTargetExitCode[keyof typeof SendTargetExitCode];

/**
 * What `ask --headless` (Issue #4698: the CLI starts one `agy -p` itself) ends in
 * besides 0 / 2 / 33 / 124. 35 and 36 because 30-34 are taken and 40 / 41 are the
 * strict `respond`'s.
 */
export const HeadlessExitCode = {
  /**
   * Nothing was started: the seat (held by another run's agy process group until it is gone) is taken
   * (`HEADLESS_BUSY`), or the last run ended less than 60 s ago or has no recorded end (`HEADLESS_COOLDOWN`).
   * Do not retry in a loop: wait. A broken state file or a time over 60 s in the future is a person's to clear.
   */
  NOT_STARTED: 35,
  /**
   * `HEADLESS_FAILED`: agy exited non-zero, could not be started (`agy` not on PATH), wrote too much, was
   * killed, or the seat was kept (its process group not seen gone, the end not recorded, the release refused).
   */
  FAILED: 36,
} as const;
export type HeadlessExitCode = typeof HeadlessExitCode[keyof typeof HeadlessExitCode];

/** One row of {@link HEADLESS_EXIT_TABLE}: the code, its name, and its meaning in English and Japanese. */
export interface HeadlessExitRow {
  code: string;
  name: string;
  en: string;
  ja: string;
}

/**
 * The exits of `ask --headless` beside 0 and 2, with their meaning: the one source (Issue #4698
 * t6, codex r3 P3-2). Every full exit table — the ja / en CLI guides and `commandmate docs
 * --section agent-operations` — carries each row word for word (the guard
 * `tests/unit/guards/headless-exit-table-4698.test.ts`). 33 has two contracts: the plain `ask`'s
 * and the headless one.
 */
export const HEADLESS_EXIT_TABLE: readonly HeadlessExitRow[] = [
  {
    code: '33',
    name: 'TOOL POLICY DENIED',
    en: 'ask (without --headless): refused by the tool policy after the usage declaration was read; nothing typed; JSON sent:false',
    ja: 'ask（--headless なし）: 利用申告を読んだうえで方針が断った。何も打っていない。JSON は sent:false',
  },
  {
    code: '33',
    name: 'TOOL POLICY DENIED',
    en: 'ask --headless: refused at the start by the headless column of the tool policy (only a terminal, a CommandMate session or an AI agent); the usage declaration is not read and nothing is sent to the server; JSON started:false, refusal, instanceId:null',
    ja: 'ask --headless: 方針の headless の列が起点で断った（端末・CommandMate のセッション・AI エージェントからだけ）。利用申告は読まず、サーバーへは何も送らない。JSON は started:false・refusal・instanceId:null',
  },
  {
    code: '35',
    name: 'HEADLESS_BUSY / HEADLESS_COOLDOWN',
    en: "ask --headless started nothing: the seat is held by another run's agy process group, or the last run ended under 60 s ago or has no recorded end; do not retry in a loop; HEADLESS_COOLDOWN clears by waiting out the 60 s, but a line that says to tell a person does not clear by waiting",
    ja: 'ask --headless は何も起こしていない: 席を別の実行の agy のプロセスグループが持っている、または前の実行の終わりから 60 秒未満か終わりの記録が無い。ループで再試行しない。HEADLESS_COOLDOWN は 60 秒待てば消えるが、人に伝えるよう言う行は待っても消えない',
  },
  {
    code: '36',
    name: 'HEADLESS_FAILED',
    en: 'ask --headless: agy exited non-zero, could not be started, wrote too much or was killed, or the seat was kept (its process group not seen gone, the end not recorded, the release refused)',
    ja: 'ask --headless: agy が 0 以外で終わった・起こせなかった・出力が多すぎた・殺された、または席を保った（プロセスグループが消えたと見えない・終わりを記録できない・解放が断られた）',
  },
  {
    code: '124',
    name: 'TIMEOUT',
    en: "ask --headless: --timeout ran out before agy started (JSON started:false, code TIMEOUT; instanceId null when the target was not resolved yet, else the resolved one) or while it ran (agy's process group was stopped); one that ran out before the line to agy does not start the 60 s interval",
    ja: 'ask --headless: agy を起こす前に --timeout が尽きた（JSON は started:false・code TIMEOUT。instanceId は宛先を解く前なら null、解いた後なら解いた instance）、または実行中に尽きた（agy のプロセスグループを止めた）。agy への行の前に尽きたときは 60 秒の間隔を始めない',
  },
  {
    code: '128+n',
    name: 'HEADLESS_INTERRUPTED',
    en: "ask --headless: this CLI got signal n (HUP 129, INT 130, QUIT 131, TERM 143); the line says what was sent to agy's process group and what was seen of it",
    ja: 'ask --headless: この CLI がシグナル n を受けた（HUP 129・INT 130・QUIT 131・TERM 143）。agy のプロセスグループに何を送り、何が見えたかを行で言う',
  },
];

/** Shared by every `roles` subcommand (Issue #4116). */
export interface RolesOptions {
  json?: boolean;
  token?: string;
}

/** Shared by every skill subcommand [Issue #1237] */
export interface SkillCommonOptions {
  json?: boolean;
  token?: string;
}

/** skill list options [Issue #1237] */
export interface SkillListOptions extends SkillCommonOptions {
  prerelease?: boolean;
}

/** skill info options [Issue #1237] */
export interface SkillInfoOptions extends SkillListOptions {
  version?: string;
}

/** skill plan options [Issue #1237] */
export interface SkillPlanOptions extends SkillListOptions {
  worktree?: string;
  version?: string;
}

/** skill update-plan options [Issue #1243] */
export interface SkillUpdatePlanOptions extends SkillPlanOptions {
  /** Range every candidate must satisfy, in the Skill version-range grammar. */
  range?: string;
}

/** skill update (apply) options [Issue #1244] */
export interface SkillUpdateOptions extends SkillUpdatePlanOptions {
  /** Build the plan and stop; never writes. */
  dryRun?: boolean;
  /** Skip the interactive confirmation. Required to write from a non-TTY. */
  yes?: boolean;
  /** Explicit `<skill-id>@<version>` acknowledgement, demanded on top of --yes for high risk. */
  ackRisk?: string;
  /** Separate acknowledgement demanded when the update raises effective risk. */
  ackRiskIncrease?: boolean;
}

/** skill install options [Issue #1237] */
export interface SkillInstallOptions extends SkillPlanOptions {
  /** Build the plan and stop; never writes. */
  dryRun?: boolean;
  /** Skip the interactive confirmation. Required to write from a non-TTY. */
  yes?: boolean;
  /** Explicit `<skill-id>@<version>` acknowledgement, demanded on top of --yes for high risk. */
  ackRisk?: string;
  /** Git side effects to run after the install (Issue #1247). Absent means none. */
  git?: string;
  /** Push the commit to the remote. Only meaningful with --git. */
  push?: boolean;
  /** Open a draft PR for the pushed branch. Implies --push. */
  pr?: boolean;
}

/** skill uninstall options [Issue #1237] */
export interface SkillUninstallOptions extends SkillCommonOptions {
  worktree?: string;
  dryRun?: boolean;
  yes?: boolean;
}

/** skill status options [Issue #1237] */
export interface SkillStatusOptions extends SkillCommonOptions {
  worktree?: string;
}

/** instances command options [Issue #1000] */
export interface InstancesOptions {
  json?: boolean;
  /** add action: CLI tool backing the new instance */
  agent?: string;
  /** add/alias actions: display alias */
  alias?: string;
  /** add action: explicit instance ID (default: auto-generated, e.g. claude-2) */
  id?: string;
  /** remove action: also kill the running session */
  kill?: boolean;
  /** Issue #4116: add / set-role. `--role <role>` is the string, `--no-role` (add) is false. */
  role?: string | false;
  /** Issue #4116: set-role: an explicit "no role". */
  none?: boolean;
  /** Issue #4116: set-role: drop the setting and follow the defaults. */
  inherit?: boolean;
  /** Issue #4116: list: a role that cannot be read fails the command, rather than being left out. */
  requireRoles?: boolean;
  token?: string;
}

/**
 * Validation result
 */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * Options for prompt function
 * Issue #119: Interactive init support
 */
export interface PromptOptions {
  /** Default value if user presses Enter */
  default?: string;
  /** Validation function - returns error message or true if valid */
  validate?: (input: string) => string | true;
}

/**
 * Options for confirm function
 * Issue #119: Interactive init support
 */
export interface ConfirmOptions {
  /** Default value if user presses Enter (true = Y, false = N) */
  default?: boolean;
}

/**
 * Options for issue create subcommand
 * Issue #264: gh CLI integration
 * [MF-001 YAGNI] IssueOptions interface is NOT defined.
 * Only IssueCreateOptions and DocsOptions are added.
 */
export interface IssueCreateOptions {
  bug?: boolean;
  feature?: boolean;
  question?: boolean;
  title?: string;
  body?: string;
  labels?: string;
}

/**
 * Options for docs command
 * Issue #264: Documentation retrieval
 */
export interface DocsOptions {
  section?: string;
  search?: string;
  all?: boolean;
}

/** report command options [Issue #636] */
export interface ReportGenerateOptions {
  date?: string;
  tool?: string;
  model?: string;
  template?: string;
  instruction?: string;
  token?: string;
}

/** report show options [Issue #636] */
export interface ReportShowOptions {
  date?: string;
  json?: boolean;
  token?: string;
}

/** report list options [Issue #636] */
export interface ReportListOptions {
  days?: number;
  json?: boolean;
  token?: string;
}

/** report metrics options [Issue #1551] */
export interface ReportMetricsOptions {
  days?: number;
  json?: boolean;
  token?: string;
}

/**
 * Extract error message from unknown error
 * Issue #125: DRY - centralized error message extraction
 *
 * @param error - Unknown error object
 * @returns Error message string
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * What a `mem` command can end in (Issue #4221, design §12.1). Input errors stay
 * {@link ExitCode.CONFIG_ERROR} (2) and nothing was stored. 50-56 because 30-32 and
 * 40-41 are read out of the same `$?` by orchestration loops. The full map from the
 * server's `code` is `MEM_EXIT_BY_CODE` in `src/types/mem.ts`.
 */
export const MemExitCode = {
  SUCCESS: 0,
  /** mode is `off` or `derived` for the branch: nothing was stored. */
  DISABLED: 50,
  /** `--if-version` is not the current version (or a mem note needs one): nothing was stored. */
  CONFLICT: 51,
  /** No such item, instance, registered repository, or the branch could not be read. */
  TARGET_NOT_FOUND: 52,
  /** The repository is ambiguous (roots that differ, git not answering, registration changing). */
  AMBIGUOUS: 53,
  /** The same `--key` was used for a different request. */
  DUPLICATE: 54,
  /** Not the author's incarnation, or the state does not allow it (also purge from a session). */
  NOT_OWNER: 55,
  /** Too many open items of the kind on the branch. */
  LIMIT: 56,
  /** `check --suggest`: at least one prompt to update mem (Issue #4226). */
  SUGGESTED: 57,
} as const;
export type MemExitCode = typeof MemExitCode[keyof typeof MemExitCode];

/**
 * Shared by `handoff propose` and `handoff done` (Issue #4227, design `mem-ui-4227.md` §4.3).
 * The exit codes are mem's ({@link MemExitCode}); the hand-off's own refusals map onto
 * them (`not_requested` / `request_closed` / `session_changed` → 55, `not_found` → 52).
 */
export interface HandoffCommonOptions {
  request?: string;
  worktree?: string;
  instance?: string;
  json?: boolean;
  token?: string;
}

/** Shared by every `mem` subcommand (Issue #4221). */
export interface MemCommonOptions {
  json?: boolean;
  token?: string;
  worktree?: string;
  instance?: string;
  repository?: string;
  branch?: string;
}
