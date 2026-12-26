/**
 * codex's `hooks.json`, and the command line that gives one session its
 * correlation keys (Issue #1760, seams S3/S4/S5 for codex).
 *
 * Claude's equivalent is `lib/hooks/hook-settings-generator`, and the two look
 * nothing alike because codex's hook system differs from Claude's in four ways
 * that were all measured on codex-cli **0.147.0** rather than read out of a
 * document. Each one removes an option Claude has:
 *
 *  1. **There is no `--settings`.** codex reads `$CODEX_HOME/hooks.json` and
 *     `<cwd>/.codex/hooks.json` and nothing else — no per-launch file, no
 *     `--config` pointing at one (#1757 §5.1.2; `hooks.managed_dir` exists as a
 *     key and fired zero times). So the file cannot carry a worktree id or an
 *     instance id the way Claude's does: whatever is written is shared by every
 *     codex session on the machine.
 *  2. **`type: "http"` destroys the file.** One `http` handler and codex
 *     discards the whole of `hooks.json` — every `command` hook with it — after
 *     printing one line to stderr that the TUI never shows (#1757 §5.1.4). The
 *     only delivery mechanism is `type: "command"`.
 *  3. **A hook command runs through a shell.** Measured directly for this Issue
 *     against 0.147.0: `$VAR` expands, `"…"` and `'…'` group, `${VAR:+…}`
 *     works, `&` inside quotes is literal, and a `#` comment is ignored. The
 *     hook process also inherits the environment of the shell that started
 *     codex. **That is what makes point 1 survivable**: the file stays static
 *     and the per-session keys travel in environment variables set on the
 *     launch line, so `codex` and `codex-2` in one worktree report as
 *     themselves. Verified live — a session launched with
 *     `CM_AGENT_INSTANCE_ID=codex-2` posted `instanceId: "codex-2"`.
 *  4. **Hooks do not run until they are trusted.** Trust is recorded in the
 *     user's own `~/.codex/config.toml` as
 *     `[hooks.state."<file>:<event>:0:0"] trusted_hash`, and an untrusted hook
 *     is skipped in complete silence (#1757 P4). Issue #1760 declined that
 *     dialog on every launch; Issue #2315 measured what that cost — the decline
 *     is not remembered, so the dialog returned forever and the hooks never ran
 *     — and now answers it with *trust* for a worktree that ships no
 *     `.codex/hooks.json` of its own. codex writes the hash; this server only
 *     presses the key. See {@link shouldTrustCodexHooks} for the security
 *     argument, {@link isCodexHookTrustBypassEnabled} for the flag that is
 *     still off, and `docs/design/agent-event-source-interface.md`.
 *
 * ## What keeps the trust once it is granted (Issue #2315)
 *
 * codex keys trust by the hash of the handler, so the generated file has to be
 * byte-identical whoever wrote it. It was not: the hook command named
 * `process.cwd()/scripts/hooks/cmate-agent-event.sh`, so each of the machine's
 * worktree servers rewrote the one shared file with its own checkout and undid
 * the last one's grant. `./relay-install` is the fix — the command now names a
 * copy under `$CODEX_HOME`, and the file is a function of `$CODEX_HOME` alone.
 *
 * ## Why `$CODEX_HOME/hooks.json` and not `<worktree>/.codex/hooks.json`
 *
 * Both fire. The worktree-local file was rejected for two reasons: it is inside
 * a git checkout, so every worktree grows an untracked `.codex/` that shows up
 * in the Changes view and that an agent running `git add -A` can commit; and
 * trust is keyed by absolute path, so a per-worktree file means the human
 * re-answers the review dialog once per worktree, forever. The single file is
 * byte-identical for every worktree and every instance, which makes trust a
 * one-time act and makes a rewrite a no-op — {@link writeCodexHookSettings}
 * leaves the file untouched when the content already matches.
 *
 * The cost is that the file is shared with codex sessions CommandMate did not
 * start. Those post too, with the environment variables unset; the relay omits
 * the correlation keys it does not have and the receiver falls back to
 * resolving the worktree from `cwd`, which is exactly the hand-configured
 * behaviour of Issue #1549. `CM_AGENT_HOOKS_INJECT=0` turns the whole thing off;
 * `CM_UAT_ISOLATION=1` keeps it on without writing any shared file (Issue #3360,
 * {@link reuseCodexHookSettingsReadOnly}).
 *
 * ## The shared app-server daemon (Issue #2874)
 *
 * From codex **0.157** the TUI attaches by default (`features.daemon_auto_start`)
 * to one machine-wide `codex app-server --managed-daemon`, and hooks run inside
 * *that* process, so they see the daemon's environment — the first instance that
 * started it — not the launching session's. Every later instance was reported as
 * that first one.
 *
 * `-c features.daemon_auto_start=false` ({@link CODEX_EMBEDDED_MODE_ARGS}) only stops
 * codex *starting* a daemon; one already running is still attached to (Issue #2891 —
 * #2874 was observed with none up). `--no-daemon` ({@link CODEX_NO_DAEMON_FLAG}) stays
 * off it even then, when {@link codexSupportsNoDaemon}; both are kept.
 * Measured 2026-09-27 on codex-cli 0.157.1.
 *
 * @module lib/hooks/sources/codex/hooks-config
 */

import { AsyncLocalStorage } from 'async_hooks';
import { spawnSync } from 'child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'fs';
import os, { homedir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { resolveSafeAbsoluteDirectory } from '@/config/safe-directory';
import { isVirtualFilesystemPath } from '@/config/system-directories';
import {
  getUatIsolationMode,
  isUatIsolationEnabled,
  sharedHookWritePolicy,
  UAT_SAME_BUILD_FIX,
  UatIsolationLaunchRefusedError,
} from '@/config/uat-isolation';
import { isValidInstanceId } from '@/lib/cli-tools/types';
import { getServerPort } from '@/lib/env';
import type { AgentEventType } from '@/lib/hooks/agent-event-types';
import {
  AGENT_EVENT_PATH,
  AUTH_TOKEN_ENV_VAR,
  HOOK_TIMEOUT_SECONDS,
  isAuthTokenExpected,
  isHookInjectionEnabled,
  PERMISSION_REQUEST_PATH,
  PERMISSION_REQUEST_TIMEOUT_SECONDS,
  resolveRelayScriptPath,
  shellQuote,
} from '@/lib/hooks/hook-settings-generator';
import { createLogger } from '@/lib/logger';
import { sanitizeEnvForChildProcess } from '@/lib/security/env-sanitizer';
import { isValidWorktreeId } from '@/lib/security/path-validator';
import { isPlainObject } from '../event-mapper';
import type { AgentInstanceRef, AgentLaunchPlan } from '../types';
import {
  getCodexRelayInstallPath,
  getCodexRelayStagingPath,
  getInstalledCodexRelayPath,
  installCodexRelayScript,
  installCodexRelayScriptOrThrow,
} from './relay-install';
import { CODEX_CLI_TOOL_ID } from './tool-id';

const logger = createLogger('lib/hooks/sources/codex/hooks-config');

/** Loopback: the agent runs on the machine the server runs on. */
const CODEX_HOOK_HOST = '127.0.0.1';

/**
 * Marks a handler as this server's, so a rewrite replaces CommandMate's entries
 * and leaves the operator's alone.
 *
 * Spelled as a trailing shell comment rather than as an extra JSON field
 * because codex's config parser rejects what it does not know — an unknown
 * `type` takes the entire file down (#1757 §5.1.4), and an unknown key is not
 * worth finding out about the same way. Measured: a hook whose command ends
 * `… # commandmate:agent-hooks` runs and receives its arguments unchanged.
 */
export const CODEX_HOOK_MARKER = 'commandmate:agent-hooks';

/** `$CODEX_HOME` — codex's own override, honoured so a sandboxed codex stays sandboxed. */
export const CODEX_HOME_ENV_VAR = 'CODEX_HOME';

/** Relay defaults to this tool when the hook does not pass `--tool`. */
export const CODEX_TOOL_ENV_VAR = 'CM_AGENT_TOOL';

/** Correlation key: which worktree this codex process belongs to. */
export const CODEX_WORKTREE_ID_ENV_VAR = 'CM_AGENT_WORKTREE_ID';

/**
 * Correlation key: which instance.
 *
 * The whole of the answer to "`codex` and `codex-2` run in the same directory".
 * `cwd` cannot tell them apart and neither can `session_id`; the environment of
 * the process can, because CommandMate is the one that starts it.
 */
export const CODEX_INSTANCE_ID_ENV_VAR = 'CM_AGENT_INSTANCE_ID';

/** Event receiver URL. Already the relay script's own environment override. */
export const CODEX_EVENT_URL_ENV_VAR = 'CM_HOOK_URL';

/** Auto-Yes v2 receiver URL, with the correlation keys already in its query. */
export const CODEX_PERMISSION_URL_ENV_VAR = 'CM_PERMISSION_HOOK_URL';

/**
 * How this server answers codex's hook trust question.
 *
 * See {@link resolveCodexHookTrustPolicy} for what each value does; anything
 * else, including unset, is {@link CODEX_HOOK_TRUST_POLICY_DEFAULT}.
 */
export const CODEX_HOOK_TRUST_ENV_VAR = 'CM_CODEX_HOOK_TRUST';

/** codex's own flag for running unreviewed hooks, for one invocation. */
export const CODEX_HOOK_TRUST_BYPASS_FLAG = '--dangerously-bypass-hook-trust';

/** codex 0.157+: keep the TUI off the shared app-server daemon so hooks run with this session's env. */
export const CODEX_EMBEDDED_MODE_ARGS = '-c features.daemon_auto_start=false';

/** codex 0.157+: stay off the shared app-server daemon even when one is already running. */
export const CODEX_NO_DAEMON_FLAG = '--no-daemon';

/** How long `codex --help` may take before {@link codexSupportsNoDaemon} gives up. */
const CODEX_HELP_PROBE_TIMEOUT_MS = 5000;

/** `--no-daemon` as a whole option name, not the prefix of a longer one. */
const CODEX_NO_DAEMON_HELP_PATTERN = new RegExp(`${CODEX_NO_DAEMON_FLAG}(?![\\w-])`);

const noDaemonSupportCache = new Map<string, boolean>();

/**
 * Whether `executablePath --help` lists `--no-daemon`. Cached per executable path for the
 * life of the process. Any failure (spawn error, non-zero exit, timeout) → false.
 *
 * Decided from the help text, not from a version number: a version that was
 * read wrongly, or a build that backported or dropped the option, still gets
 * the answer the binary itself gives. The failure direction is the safe one — an
 * unrecognised option would stop codex starting at all, whereas a missing flag
 * only leaves the #2874 behaviour in place. Failures are cached too, so a codex
 * that hangs on `--help` costs one timeout, not one per launch.
 *
 * Synchronous because `prepareLaunch` is. The child gets the sanitised
 * environment: `executablePath` may be a bare name resolved off the server's
 * `PATH`, and a `--help` probe has no use for CommandMate's credentials. See
 * {@link buildCodexHelpProbeEnv} for the one variable taken out on top of that.
 *
 * The cache is keyed by the executable path alone, not by the environment
 * (Issue #4343): a false learned while the server's `CODEX_HOME` was one the
 * child could not use is not asked again for the life of this process, even
 * after the environment rule below would have let it through.
 */
export function codexSupportsNoDaemon(executablePath: string): boolean {
  const cached = noDaemonSupportCache.get(executablePath);
  if (cached !== undefined) return cached;

  let supported = false;
  try {
    const result = spawnSync(executablePath, ['--help'], {
      encoding: 'utf8',
      timeout: CODEX_HELP_PROBE_TIMEOUT_MS,
      env: buildCodexHelpProbeEnv(),
    });
    supported =
      !result.error &&
      result.status === 0 &&
      CODEX_NO_DAEMON_HELP_PATTERN.test(String(result.stdout ?? ''));
  } catch {
    supported = false;
  }
  noDaemonSupportCache.set(executablePath, supported);
  return supported;
}

/**
 * The environment for the `codex --help` child of {@link codexSupportsNoDaemon}
 * (Issue #4343).
 *
 * A copy of {@link sanitizeEnvForChildProcess} — the parent's environment, the
 * credentials already stripped — with one more removal: a `CODEX_HOME` inside
 * `/proc`, `/sys` or `/dev`, or a symlink into one, is not inherited, so the
 * child falls back to its own default `~/.codex`. The reason is not to hand a
 * child an environment it may fail in; whether a real codex `--help` fails
 * under such a value has not been measured.
 *
 * Unlike the agent-health `buildChildEnv` rule this is not limited to absolute
 * values: the child is spawned without a `cwd`, so it resolves a relative
 * `CODEX_HOME` against this process's cwd — the same base
 * {@link isVirtualFilesystemPath} uses — and a relative value that reaches
 * `/proc` (directly or through a symlink) is removed too. Anything else — a
 * safe absolute or relative value, `''`, unset — is passed on unchanged, as is
 * `CLAUDE_CONFIG_DIR`. The check is deliberately narrow: `/tmp`, `/var` and the
 * other system directories are not refused here.
 */
export function buildCodexHelpProbeEnv(): NodeJS.ProcessEnv {
  const env = sanitizeEnvForChildProcess();
  const codexHome = env[CODEX_HOME_ENV_VAR];
  if (codexHome && isVirtualFilesystemPath(codexHome)) {
    delete env[CODEX_HOME_ENV_VAR];
  }
  // Issue #4939: an isolated launch's probe gets the home the launch confirmed.
  const confirmed = launchCodexHome.getStore()?.confirmed;
  if (confirmed) env[CODEX_HOME_ENV_VAR] = confirmed;
  return env;
}

/** Forget what {@link codexSupportsNoDaemon} has learned. Tests only. */
export function resetCodexNoDaemonSupportCacheForTests(): void {
  noDaemonSupportCache.clear();
}

/**
 * `SessionEnd`'s budget, in seconds.
 *
 * Not a preference: codex clamps this hook to 3 s and says so in the TUI
 * (`⚠ clamping SessionEnd hook timeout to 3s in …/hooks.json`), measured on
 * 0.147.0. Writing {@link HOOK_TIMEOUT_SECONDS} here would put a warning banner
 * above every session for a value codex was going to ignore.
 */
export const CODEX_SESSION_END_TIMEOUT_SECONDS = 3;

/**
 * The events CommandMate registers, and the word each maps to.
 *
 * Four of codex's eleven. What is deliberately absent matters more than what is
 * here:
 *
 *  - **`Notification` does not exist on codex** (#1757 §5.1.1: the review screen
 *    enumerates eleven events and it is not among them). Writing one is
 *    discarded in silence.
 *  - **`PreToolUse` / `PostToolUse` are not registered**, though they do fire.
 *    Claude registers them for the single matcher `AskUserQuestion` (#1726)
 *    because that tool's arguments *are* the question a human has to answer.
 *    codex has no such tool, so the only thing registering them would buy is
 *    two POSTs per tool call — on a session that greps in a loop, two requests
 *    per `Read`, each of which the agent waits for. `capabilities.supportedEvents`
 *    says so, so nothing above waits for a word that cannot arrive.
 *  - **`PermissionRequest` is not here** because it is not an observation: its
 *    response body is a decision codex obeys, so it goes to its own receiver
 *    through {@link buildCodexPermissionHookCommand}.
 */
export const CODEX_REGISTERED_EVENTS: Readonly<Record<string, AgentEventType>> = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'user_prompt_submit',
  Stop: 'stop',
  SessionEnd: 'session_end',
};

/** codex's spelling of the event whose reply is a verdict (#1757 §5.1.6). */
export const CODEX_PERMISSION_REQUEST_EVENT = 'PermissionRequest';

/** The four words a codex session can actually produce, given the config above. */
export const CODEX_SUPPORTED_EVENTS: readonly AgentEventType[] = Object.values(
  CODEX_REGISTERED_EVENTS
);

/** A single handler in a codex hook matcher group. Only `command` is representable. */
export interface CodexHookHandler {
  type: 'command';
  command: string;
  timeout: number;
}

export interface CodexHookMatcherGroup {
  matcher?: string;
  hooks: CodexHookHandler[];
}

export interface CodexHookSettings {
  hooks: Record<string, CodexHookMatcherGroup[]>;
}

export interface CodexHookOptions {
  /** Defaults to {@link getServerPort}. */
  port?: number;
  /** Defaults to `$CODEX_HOME`, else `~/.codex`. */
  codexHome?: string;
  /** Defaults to the shipped relay, or an inline `curl` when it is missing. */
  relayScriptPath?: string | null;
  /** Defaults to {@link isAuthTokenExpected}. */
  withAuthHeader?: boolean;
  /** Defaults to {@link codexSupportsNoDaemon} for the executable being launched. */
  supportsNoDaemon?: boolean;
}

/**
 * What this server may do about codex's hook trust review.
 *
 *  - **`auto`** (the default) — answer the review dialog with *Trust all and
 *    continue*, but ONLY for a worktree that ships no `.codex/hooks.json` of
 *    its own. See {@link shouldTrustCodexHooks} for why that condition is the
 *    whole of the security argument.
 *  - **`never`** — send no trust key anywhere. `cli-tools/codex` declines the
 *    dialog and escapes out of the screens it leads to, hooks stay inert, and
 *    the screen scraper keeps doing what it did before Issue #1760. This is the
 *    pre-#2315 behaviour, kept as an escape hatch rather than as the default.
 *  - **`bypass`** — launch with {@link CODEX_HOOK_TRUST_BYPASS_FLAG}, which
 *    disables review for every hook the invocation can see, `<cwd>/.codex/hooks.json`
 *    included. Unchanged from Issue #1760, and still nobody's default.
 */
export type CodexHookTrustPolicy = 'auto' | 'never' | 'bypass';

/** What an unset or unrecognised {@link CODEX_HOOK_TRUST_ENV_VAR} means. */
export const CODEX_HOOK_TRUST_POLICY_DEFAULT: CodexHookTrustPolicy = 'auto';

/** Read {@link CODEX_HOOK_TRUST_ENV_VAR}, defaulting anything unrecognised. */
export function resolveCodexHookTrustPolicy(): CodexHookTrustPolicy {
  const raw = process.env[CODEX_HOOK_TRUST_ENV_VAR];
  if (raw === 'bypass' || raw === 'never' || raw === 'auto') return raw;
  return CODEX_HOOK_TRUST_POLICY_DEFAULT;
}

/**
 * Whether to launch codex with {@link CODEX_HOOK_TRUST_BYPASS_FLAG}.
 *
 * **Off by default, and the default is the security decision.** The flag
 * disables review for *every* hook the invocation can see, which includes
 * `<cwd>/.codex/hooks.json` — a file that lives inside the repository being
 * worked on. Turning it on by default would mean that cloning a hostile
 * repository and opening it in CommandMate runs whatever that repository put in
 * `.codex/hooks.json`, with no dialog, defeating the exact mechanism codex
 * built to prevent it. A structured `Stop` event is not worth that.
 *
 * `CM_CODEX_HOOK_TRUST=bypass` exists for headless and CI operators who have
 * weighed that trade for themselves. It is NOT what {@link shouldTrustCodexHooks}
 * does — that answers one dialog, about hooks it has checked the provenance of.
 */
export function isCodexHookTrustBypassEnabled(): boolean {
  return resolveCodexHookTrustPolicy() === 'bypass';
}

/**
 * Whether the server may answer codex's review dialog with *trust* for a
 * session about to start in `worktreePath` (Issue #2315).
 *
 * ## Why this reverses Issue #1760's answer
 *
 * #1760 declined the dialog on the operator's behalf — option 3, *Continue
 * without trusting* — because granting trust writes `[hooks.state…]` into their
 * own `~/.codex/config.toml`. Two years of that measured badly, and the Issue
 * this function exists for is the bill:
 *
 *  - **Declining is not remembered.** codex records a *grant*; there is no
 *    "asked and refused" state. So the dialog came back on every single launch,
 *    which is what made `waitForReady`'s one-shot handling the only thing
 *    standing between a session and a pane parked three screens deep.
 *  - **The hooks never ran.** CommandMate writes `hooks.json` in order to
 *    receive `session_start` / `stop` — the structured events the whole of
 *    #1760 exists for. Declining every launch meant the default installation
 *    got the dialog and none of the benefit; the means and the end pointed in
 *    opposite directions.
 *
 * ## Why this is not `--dangerously-bypass-hook-trust` by another name
 *
 * The objection #1760 raised is real and this function answers it rather than
 * dropping it: a hostile repository can ship `.codex/hooks.json`, codex reads
 * it from `<cwd>`, and *Trust all and continue* would trust that too. So the
 * grant is withheld from exactly that case — a worktree carrying its own
 * `.codex/hooks.json` gets the pre-#2315 decline-and-escape path, and the human
 * answers its dialog themselves.
 *
 * What remains trustable is `$CODEX_HOME/hooks.json`: the operator's own file,
 * holding the operator's own hooks plus the ones this server wrote and marked.
 * Trusting a file the human already owns is a materially different act from
 * trusting one that arrived with a `git clone`.
 *
 * The grant is still a write to `~/.codex/config.toml`, which this server
 * otherwise never touches — it is a documented consequence of the default, not
 * a hidden one, and `CM_CODEX_HOOK_TRUST=never` restores the old behaviour.
 *
 * @param worktreePath - Working directory of the session about to start
 * @returns True when the dialog may be answered with trust
 */
export function shouldTrustCodexHooks(worktreePath: string): boolean {
  if (resolveCodexHookTrustPolicy() === 'never') return false;
  // Issue #3360: a grant is codex writing the user's own `config.toml`, which a
  // UAT / daily-check server must not cause. Declined, the hooks stay inert for
  // that session — the "no hooks" case the UAT already has to tolerate.
  // Issue #3312: under `own-home` the `config.toml` is the dedicated user's and
  // was checked with the rest of `$CODEX_HOME` before the launch, so it may.
  if (getUatIsolationMode() === 'shared-read-only') return false;
  try {
    // codex reads `<cwd>/.codex/hooks.json` as well as the home one, and a
    // review that includes a hook from the repository is a review this server
    // must not answer.
    if (existsSync(join(worktreePath, '.codex', 'hooks.json'))) {
      logger.info('codex-hooks-trust-withheld-repo-hooks', { worktreePath });
      return false;
    }
  } catch {
    // An unreadable worktree is not one to grant trust for.
    return false;
  }
  return true;
}

/**
 * `$CODEX_HOME`, or `~/.codex`.
 *
 * Issue #1774: `writeCodexHookSettings` creates this directory with a recursive
 * mkdir, which does not fail but *hangs* for a path inside `/proc`, `/sys` or
 * `/dev`. Such a value is refused here and `~/.codex` is used instead.
 *
 * Issue #4233: a relative value is made absolute against THIS process's cwd
 * (the server's — the package root under the daemon). The server writes
 * `hooks.json`, the relay and the role profiles under this home and pins it on
 * codex's launch line (`buildCodexLaunchPlan`, `agent-roles/adapters.ts`),
 * while codex runs in the worktree and would resolve a relative value against
 * THAT cwd — another directory, no hooks, no events. Pinning the absolute form
 * keeps "the file we wrote" and "the file codex reads" one file, the same
 * direction #4191 (`CM_AGENT_HOOKS_DIR`) and #4210 (`COPILOT_HOME`) took.
 * See docs/design/relative-config-home-4233.md.
 *
 * Issue #4939: inside an isolated launch, the real path that launch confirmed.
 */
export function getCodexHome(options: CodexHookOptions = {}): string {
  const fallback = join(homedir(), '.codex');
  if (options.codexHome) {
    return resolveSafeAbsoluteDirectory(options.codexHome, fallback, 'CodexHookOptions.codexHome');
  }
  const confirmed = launchCodexHome.getStore()?.confirmed;
  if (confirmed) return confirmed;
  return resolveSafeAbsoluteDirectory(process.env[CODEX_HOME_ENV_VAR], fallback, CODEX_HOME_ENV_VAR);
}

/**
 * The `CODEX_HOME` of the launch in progress (Issue #4939), empty until
 * {@link confirmLaunchCodexHome} has checked one. Only UAT isolation ever fills it.
 */
const launchCodexHome = new AsyncLocalStorage<{ confirmed: string | null }>();

/** Run one launch, in which {@link getCodexHome} answers the home that launch confirmed. */
export function runWithLaunchCodexHome<T>(launch: () => T): T {
  return launchCodexHome.run({ confirmed: null }, launch);
}

/** More links than a real path has; past it nothing is known about the target. */
const MAX_SYMLINK_HOPS = 40;

/**
 * A place on disk: its nearest entry that exists, every symlink followed, and the
 * names below it that do not exist yet.
 */
export interface DiskPlace {
  /** The real path: the entry's own, with `rest` appended. */
  path: string;
  dev: bigint;
  ino: bigint;
  rest: readonly string[];
}

/** Where `target` is, a dangling link counting as the place it points to; null when that cannot be told. */
function placeOf(target: string, hops = 0): DiskPlace | null {
  const isAbsent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
  try {
    const real = realpathSync.native(target);
    const { dev, ino } = statSync(real, { bigint: true });
    return { path: real, dev, ino, rest: [] };
  } catch (error) {
    // A loop, an unreadable directory, a file where a directory should be: not known.
    if (!isAbsent(error)) return null;
  }
  try {
    if (lstatSync(target).isSymbolicLink()) {
      if (hops >= MAX_SYMLINK_HOPS) return null;
      const from = realpathSync.native(dirname(target));
      return placeOf(resolve(from, readlinkSync(target)), hops + 1);
    }
    // It was not there a moment ago and is now.
    return null;
  } catch (error) {
    if (!isAbsent(error)) return null;
  }
  const parent = dirname(target);
  const above = parent === target ? null : placeOf(parent, hops);
  if (above === null) return null;
  const name = basename(target);
  return { ...above, path: join(above.path, name), rest: [...above.rest, name] };
}

/**
 * Whether two places are one. What exists is compared by its entry (`dev`, `ino`), so
 * the letters of a name do not matter there. A name not made yet has no entry: on a
 * volume that ignores case `.CODEX` and `.codex` would become one directory, so below
 * the same parent they count as one, also on a volume that would tell them apart.
 */
export function isSamePlace(a: DiskPlace, b: DiskPlace): boolean {
  const letters = (name: string): string => name.normalize('NFC').toLowerCase();
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.rest.length === b.rest.length &&
    a.rest.every((name, index) => letters(name) === letters(b.rest[index]))
  );
}

/**
 * Under UAT isolation, refuse a codex launch whose home is the account's own
 * `~/.codex` (Issue #4939): the login, history and trust of the person (or of the
 * dedicated user) whose account runs this server. One whose home cannot be compared is
 * refused too. A no-op outside isolation.
 *
 * "The account's" is the account database's home, not `$HOME`, which a UAT may have
 * moved while `CODEX_HOME` still names the real one.
 *
 * The real path that passed is the launch's home from then on ({@link getCodexHome}):
 * the role's file, the hooks, the `--help` probe and the launch line all use it, so a
 * link swapped afterwards leads none of them elsewhere. Called again within the launch
 * it checks that path again, for the directory itself can be swapped.
 *
 * Called by the role's gate, the driver and the relaunch, and not by
 * {@link buildCodexLaunchPlan}, because it has to come before every codex process and
 * every write, and is about launching, not about the hooks file.
 *
 * @throws {UatIsolationLaunchRefusedError}
 */
export function confirmLaunchCodexHome(): void {
  if (!isUatIsolationEnabled()) return;
  const configured = getCodexHome();
  const accounts = join(os.userInfo().homedir, '.codex');
  const place = placeOf(configured);
  const accountsPlace = placeOf(accounts);
  const refuse = (reason: string): never => {
    throw new UatIsolationLaunchRefusedError(
      CODEX_CLI_TOOL_ID,
      reason,
      `Set ${CODEX_HOME_ENV_VAR} to a directory made for this UAT before starting the server.`
    );
  };
  if (place === null || accountsPlace === null) {
    return refuse(
      `it cannot be told whether its ${CODEX_HOME_ENV_VAR} (${configured}) is the codex home of the user who runs this server (${accounts})`
    );
  }
  if (isSamePlace(place, accountsPlace)) {
    return refuse(`its ${CODEX_HOME_ENV_VAR} (${configured}) is the codex home of the user who runs this server (${accounts})`);
  }
  const launch = launchCodexHome.getStore();
  if (launch && launch.confirmed === null) launch.confirmed = place.path;
}

/** Absolute path of the hooks file codex reads. */
export function getCodexHooksPath(options: CodexHookOptions = {}): string {
  return join(getCodexHome(options), 'hooks.json');
}

/**
 * Receiver URL for a manually launched codex, as a shell expansion.
 *
 * Every session CommandMate starts has the variable set, so this default is
 * only reached by a codex the operator ran themselves. It mirrors the relay
 * script's own default (`CM_PORT`, else 3000) rather than baking in the port of
 * whichever server happened to write the file — the file is machine-wide and
 * this repository is routinely run as several servers at once.
 */
function fallbackUrlExpression(path: string, query: string): string {
  return `http://${CODEX_HOOK_HOST}:\${CM_PORT:-3000}${path}${query}`;
}

/**
 * The relay path `hooks.json` may name — never a checkout (Issue #2315).
 *
 * `resolveRelayScriptPath()` answers with `process.cwd()/scripts/hooks/…`, which
 * is the checkout of whichever server wrote the file. On a machine running
 * several worktree servers against one `$CODEX_HOME/hooks.json` that value is
 * the only part of the generated file that moves, and every time it moves codex
 * throws away the trust the human granted and opens on
 * `Modified since last trusted - review required`. See `./relay-install`.
 *
 * So the auto path is the INSTALLED copy, which is a function of `$CODEX_HOME`
 * alone. An explicit `relayScriptPath` (including `null`) is still honoured
 * verbatim — that is how the suites drive the two command shapes.
 */
export function resolveCodexRelayCommandPath(options: CodexHookOptions = {}): string | null {
  if (options.relayScriptPath !== undefined) return options.relayScriptPath;
  return getInstalledCodexRelayPath(getCodexHome(options));
}

/**
 * The command for one lifecycle event.
 *
 * Prefers the shipped relay, which already reads codex's payload from stdin,
 * omits correlation keys it was handed empty, and exits 0 when the POST fails.
 * The inline fallback posts codex's payload verbatim to the same receiver —
 * which reads it, because the source's mappers know `hook_event_name`.
 */
export function buildCodexEventHookCommand(
  event: AgentEventType,
  options: CodexHookOptions = {}
): string {
  const marker = ` # ${CODEX_HOOK_MARKER}`;
  const relay = resolveCodexRelayCommandPath(options);

  if (relay) {
    return (
      [
        shellQuote(relay),
        '--tool',
        CODEX_CLI_TOOL_ID,
        '--event',
        event,
        // Quoted so an unset variable is one empty argument rather than none;
        // the relay drops an empty correlation key and falls back to `cwd`.
        '--worktree-id',
        `"$${CODEX_WORKTREE_ID_ENV_VAR}"`,
        '--instance-id',
        `"$${CODEX_INSTANCE_ID_ENV_VAR}"`,
        '--stdin-json',
      ].join(' ') + marker
    );
  }

  const withAuthHeader = options.withAuthHeader ?? isAuthTokenExpected();
  const auth = withAuthHeader ? ` -H "Authorization: Bearer $${AUTH_TOKEN_ENV_VAR}"` : '';
  // `${VAR:+&k=$VAR}` so a manually launched codex posts no empty correlation
  // key at all, rather than one the receiver has to reject.
  const url =
    `"\${${CODEX_EVENT_URL_ENV_VAR}:-${fallbackUrlExpression(AGENT_EVENT_PATH, '')}}` +
    `?tool=${CODEX_CLI_TOOL_ID}` +
    `\${${CODEX_WORKTREE_ID_ENV_VAR}:+&worktreeId=$${CODEX_WORKTREE_ID_ENV_VAR}}` +
    `\${${CODEX_INSTANCE_ID_ENV_VAR}:+&instanceId=$${CODEX_INSTANCE_ID_ENV_VAR}}"`;
  return (
    `curl -sS -f -m ${HOOK_TIMEOUT_SECONDS} -X POST -H 'Content-Type: application/json'${auth} ` +
    `--data-binary @- ${url} >/dev/null 2>&1 || true${marker}`
  );
}

/**
 * The command for `PermissionRequest`, whose stdout **is** the verdict.
 *
 * Never the relay: that script discards the response body, and the body is the
 * entire point here. `curl` writes what the receiver answers straight to
 * stdout, which is where codex reads a command hook's decision from — measured
 * live for this Issue: an `{"hookSpecificOutput":{…"behavior":"allow"}}` reply
 * ran the command with no dialog, `{}` produced the ordinary approval dialog,
 * and a receiver that was not running produced the same dialog a second later.
 *
 * `-f` so an HTTP error prints nothing, `2>/dev/null` so a connection failure
 * prints nothing, `|| true` so the hook exits 0. All three land on the same
 * behaviour: no output, and codex asks the human — which is what it does with
 * no hook installed at all.
 */
export function buildCodexPermissionHookCommand(options: CodexHookOptions = {}): string {
  const withAuthHeader = options.withAuthHeader ?? isAuthTokenExpected();
  const auth = withAuthHeader ? ` -H "Authorization: Bearer $${AUTH_TOKEN_ENV_VAR}"` : '';
  const url =
    `"\${${CODEX_PERMISSION_URL_ENV_VAR}:-` +
    `${fallbackUrlExpression(PERMISSION_REQUEST_PATH, `?tool=${CODEX_CLI_TOOL_ID}`)}}"`;
  return (
    `curl -sS -f -m ${PERMISSION_REQUEST_TIMEOUT_SECONDS} -X POST ` +
    `-H 'Content-Type: application/json'${auth} --data-binary @- ${url} ` +
    `2>/dev/null || true # ${CODEX_HOOK_MARKER}`
  );
}

/**
 * The hooks CommandMate contributes.
 *
 * Deterministic and free of per-session values: the same bytes on every
 * worktree, every instance and every server on the machine. That is what makes
 * the human's one-time trust survive a restart — codex keys trust by the hash
 * of the handler, so a file that changed would have to be reviewed again.
 */
export function buildCodexHookSettings(options: CodexHookOptions = {}): CodexHookSettings {
  const handler = (event: AgentEventType, timeout: number): CodexHookMatcherGroup => ({
    hooks: [{ type: 'command', command: buildCodexEventHookCommand(event, options), timeout }],
  });

  const hooks: Record<string, CodexHookMatcherGroup[]> = {};
  for (const [nativeName, event] of Object.entries(CODEX_REGISTERED_EVENTS)) {
    const timeout =
      nativeName === 'SessionEnd' ? CODEX_SESSION_END_TIMEOUT_SECONDS : HOOK_TIMEOUT_SECONDS;
    hooks[nativeName] = [handler(event, timeout)];
  }
  hooks[CODEX_PERMISSION_REQUEST_EVENT] = [
    {
      hooks: [
        {
          type: 'command',
          command: buildCodexPermissionHookCommand(options),
          timeout: PERMISSION_REQUEST_TIMEOUT_SECONDS,
        },
      ],
    },
  ];
  return { hooks };
}

/** Whether a handler was written by this server. */
function isCommandMateHandler(handler: unknown): boolean {
  if (!isPlainObject(handler)) return false;
  return typeof handler.command === 'string' && handler.command.includes(CODEX_HOOK_MARKER);
}

/**
 * Drop this server's previous handlers from one event's groups, keeping
 * everything else — including groups that end up empty, which are the
 * operator's to remove.
 */
function withoutCommandMateHandlers(groups: unknown[]): unknown[] {
  return groups
    .map((group) => {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) return group;
      const kept = group.hooks.filter((handler) => !isCommandMateHandler(handler));
      if (kept.length === group.hooks.length) return group;
      return { ...group, hooks: kept };
    })
    .filter((group) => {
      // A group that held nothing but our handler is ours to remove; one the
      // operator wrote empty is left exactly as found.
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) return true;
      return group.hooks.length > 0;
    });
}

/**
 * Fold the generated hooks into whatever is already in the file.
 *
 * The file is the operator's, and on most machines it is the *only* place their
 * own codex hooks can live — there is no second file to put them in. So this
 * appends rather than replaces: unrelated events keep their handlers, unrelated
 * top-level keys are carried through untouched, and a handler this server wrote
 * earlier is replaced rather than duplicated.
 *
 * An event whose existing value is not an array is left exactly as it is and
 * gets no handler from us. Overwriting a shape this function does not
 * understand would cost the operator a config it presumably tested.
 *
 * @param existing - The parsed file, or null when there was none
 * @param generated - {@link buildCodexHookSettings}
 * @returns The object to serialise
 */
export function mergeCodexHookSettings(
  existing: unknown,
  generated: CodexHookSettings
): Record<string, unknown> {
  const base: Record<string, unknown> = isPlainObject(existing) ? { ...existing } : {};
  const existingHooks = isPlainObject(base.hooks) ? base.hooks : {};
  const merged: Record<string, unknown> = {};

  for (const [event, groups] of Object.entries(existingHooks)) {
    merged[event] = Array.isArray(groups) ? withoutCommandMateHandlers(groups) : groups;
  }

  for (const [event, groups] of Object.entries(generated.hooks)) {
    const current = merged[event];
    if (current !== undefined && !Array.isArray(current)) continue;
    merged[event] = [...((current as unknown[]) ?? []), ...groups];
  }

  base.hooks = merged;
  return base;
}

/** The bytes `hooks.json` should hold, given what it holds now. */
function renderCodexHookSettings(existing: unknown, options: CodexHookOptions): string {
  return `${JSON.stringify(mergeCodexHookSettings(existing, buildCodexHookSettings(options)), null, 2)}\n`;
}

/**
 * Write the hooks file, and answer where it is.
 *
 * Idempotent to the byte: when the merged content already matches, the file is
 * not opened for writing at all, so a machine whose hooks are trusted keeps its
 * mtime and its trust and sees no review dialog on the next launch.
 *
 * @returns The path, or null when the file could not be prepared — which the
 *   caller turns into "start codex without hooks", never into a failed launch
 */
export function writeCodexHookSettings(options: CodexHookOptions = {}): string | null {
  const settingsPath = getCodexHooksPath(options);

  // Issue #3360: UAT isolation never writes the shared files. See
  // {@link reuseCodexHookSettingsReadOnly}. Issue #3312: `own-home` writes
  // them, after checking every path below is inside the dedicated user's HOME
  // (and refuses the launch when one is not).
  const codexHome = getCodexHome(options);
  const relayPath = getCodexRelayInstallPath(codexHome);
  const policy = sharedHookWritePolicy('codex', [
    codexHome,
    settingsPath,
    relayPath,
    getCodexRelayStagingPath(relayPath),
    join(codexHome, 'config.toml'),
  ]);
  if (policy === 'read-only') return reuseCodexHookSettingsReadOnly(options);

  // Issue #2315: put the relay where the generated file can name it without
  // naming a checkout, BEFORE the content is built — `buildCodexHookSettings`
  // only reads what is installed, so an install that had not happened yet would
  // emit the inline `curl` shape and give the shared file a third form to drift
  // between. Best-effort by construction: the installer never throws, and a
  // machine where it cannot write simply keeps whatever copy is already there.
  if (options.relayScriptPath === undefined) {
    if (getUatIsolationMode() === 'own-home') {
      // Issue #3312: a relay that could not be updated is a failed
      // preparation here (the caller refuses the launch), not an older relay
      // the check would quietly run against.
      installCodexRelayScriptOrThrow(codexHome, resolveRelayScriptPath());
    } else {
      installCodexRelayScript(codexHome, resolveRelayScriptPath());
    }
  }

  let existing: unknown = null;
  let previous: string | null = null;
  if (existsSync(settingsPath)) {
    try {
      previous = readFileSync(settingsPath, 'utf8');
      existing = JSON.parse(previous);
    } catch (error) {
      // Someone's file that this server cannot read is someone's file this
      // server must not overwrite. Injection is skipped; the session starts.
      logger.warn('codex-hooks-config-unreadable', {
        settingsPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  const content = renderCodexHookSettings(existing, options);
  if (previous === content) return settingsPath;

  mkdirSync(dirname(settingsPath), { recursive: true, mode: 0o700 });
  writeFileSync(settingsPath, content, { mode: 0o600 });
  return settingsPath;
}

/** What {@link inspectCodexSharedHooksReadOnly} found: usable as it is, or why not. */
export type CodexSharedHooksInspection =
  | { usable: true; settingsPath: string }
  | { usable: false; reason: string; fix: string };

/**
 * Whether the shared `$CODEX_HOME/hooks.json` may be used, unwritten, by a
 * server in UAT isolation mode (`CM_UAT_ISOLATION=1`, Issue #3360).
 *
 * `$CODEX_HOME/hooks.json`, the installed relay and the hook trust in
 * `config.toml` are shared with the user's production server and live beside
 * codex's login, so they cannot be moved for a UAT either. They do not need to
 * be written to work for one: the file holds no port, worktree or instance —
 * {@link buildCodexLaunchPlan} hands those to the session in its environment —
 * so a file production has already written delivers this session's events to
 * THIS server.
 *
 * Usable means exactly one thing: the file is byte-identical to what this build
 * writes into an EMPTY file. Comparing against the merge with what is there
 * ({@link mergeCodexHookSettings}) would not do — the merge keeps the user's own
 * handlers, so a file holding a hand-written hook that posts straight to
 * production would compare equal and run in the UAT session. So these are all
 * unusable, each with its reason: no file, an unreadable one, hooks or keys
 * CommandMate did not write, a file this build would change (a newer or older
 * CommandMate), or an installed relay whose bytes differ from the one this build
 * ships (the command string would match while running another script).
 */
export function inspectCodexSharedHooksReadOnly(
  options: CodexHookOptions = {}
): CodexSharedHooksInspection {
  const settingsPath = getCodexHooksPath(options);

  if (options.relayScriptPath === undefined) {
    const shipped = resolveRelayScriptPath();
    const installed = getCodexRelayInstallPath(getCodexHome(options));
    try {
      if (
        shipped &&
        existsSync(installed) &&
        readFileSync(shipped, 'utf8') !== readFileSync(installed, 'utf8')
      ) {
        logger.info('codex-hooks-shared-relay-differs-readonly', { installed });
        return { usable: false, reason: `the installed relay ${installed} differs from the one this build ships`, fix: UAT_SAME_BUILD_FIX };
      }
    } catch {
      return { usable: false, reason: `the installed relay ${installed} could not be read`, fix: UAT_SAME_BUILD_FIX };
    }
  }

  try {
    if (!existsSync(settingsPath)) {
      logger.info('codex-hooks-shared-absent-readonly', { settingsPath });
      return { usable: false, reason: `${settingsPath} does not exist`, fix: UAT_SAME_BUILD_FIX };
    }
    const previous = readFileSync(settingsPath, 'utf8');
    if (previous === renderCodexHookSettings(null, options)) {
      return { usable: true, settingsPath };
    }
    if (previous === renderCodexHookSettings(JSON.parse(previous), options)) {
      logger.info('codex-hooks-shared-foreign-readonly', { settingsPath });
      return {
        usable: false,
        reason: `${settingsPath} also holds hooks (or keys) CommandMate did not write, which would run in the UAT session`,
        fix: 'Skip codex scenarios in this UAT, or run it where the shared hooks file holds only the hooks CommandMate writes.',
      };
    }
    logger.info('codex-hooks-shared-differs-readonly', { settingsPath });
    return { usable: false, reason: `${settingsPath} differs from what this build writes`, fix: UAT_SAME_BUILD_FIX };
  } catch (error) {
    logger.warn('codex-hooks-config-unreadable', {
      settingsPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { usable: false, reason: `${settingsPath} could not be read`, fix: UAT_SAME_BUILD_FIX };
  }
}

/**
 * {@link writeCodexHookSettings} for a server in UAT isolation mode: the path
 * when {@link inspectCodexSharedHooksReadOnly} finds the shared file usable,
 * else null — which the launch plan turns into a refused launch
 * ({@link UatIsolationLaunchRefusedError}), not "codex without hooks", because
 * a bare codex reads the shared file anyway.
 */
export function reuseCodexHookSettingsReadOnly(options: CodexHookOptions = {}): string | null {
  const inspection = inspectCodexSharedHooksReadOnly(options);
  return inspection.usable ? inspection.settingsPath : null;
}

/**
 * The plan that starts codex for one instance.
 *
 * Never throws outside UAT isolation: hooks are an enhancement to a session
 * that has to start anyway, so anything that goes wrong here returns the bare
 * executable — which is byte-for-byte the pre-#1760 launch. Under
 * `CM_UAT_ISOLATION=1` (Issue #3360) each of those roads throws
 * {@link UatIsolationLaunchRefusedError} instead: a bare codex still reads the
 * shared, trusted `hooks.json`.
 *
 * The environment assignments are the per-session half of the design. The
 * hooks file cannot hold them (there is one file for the machine), the payload
 * cannot supply them (`cwd` is identical for `codex` and `codex-2`, and
 * `session_id` changes under the instance), and codex injects nothing of its
 * own (#1757 §5.1.7 found no `CLAUDE_PROJECT_DIR` equivalent). What is left is
 * the environment of the process CommandMate starts, which a hook inherits.
 *
 * Since Issue #1846 they are returned as {@link AgentLaunchPlan.env} rather than
 * written onto the front of the command. The bytes a pane receives are
 * unchanged — `renderAgentLaunchCommand` re-emits them in declaration order —
 * but the assignments are now data the launcher applies, which is what let the
 * other three sources that had written the same prefix by hand stop writing it.
 *
 * @param executablePath - Resolved codex CLI path or bare command name
 * @param target - The instance being started
 * @returns The command and its environment, or the bare executable with an
 *   empty environment when injection is off, the ids are unusable, or the file
 *   could not be written
 */
export function buildCodexLaunchPlan(
  executablePath: string,
  target: AgentInstanceRef,
  options: CodexHookOptions = {}
): AgentLaunchPlan {
  const bare: AgentLaunchPlan = { command: executablePath, settingsPath: null, env: {} };
  // Issue #3360: under UAT isolation every road to `bare` is refused instead.
  // A bare codex still reads `$CODEX_HOME/hooks.json` — production's trusted
  // hooks, with no correlation keys and no `--no-daemon` — so "without hooks"
  // would really be "with production's hooks, posting to production".
  const fallback = (reason: string, fix: string): AgentLaunchPlan => {
    if (isUatIsolationEnabled()) throw new UatIsolationLaunchRefusedError('codex', reason, fix);
    return bare;
  };
  if (!isHookInjectionEnabled()) {
    return fallback('CM_AGENT_HOOKS_INJECT=0', 'Do not combine CM_AGENT_HOOKS_INJECT=0 with UAT isolation.');
  }

  const instanceId = target.instanceId ?? CODEX_CLI_TOOL_ID;
  if (!isValidWorktreeId(target.worktreeId) || !isValidInstanceId(instanceId)) {
    // Both become URL parameters the receiver re-validates; a value that would
    // be rejected there is not worth injecting.
    logger.warn('codex-hooks-invalid-correlation-key', { worktreeId: target.worktreeId });
    return fallback('the worktree or instance id is not a valid correlation key', 'Use a valid worktree and instance id.');
  }

  try {
    const settingsPath = writeCodexHookSettings(options);
    if (!settingsPath) {
      const inspection =
        getUatIsolationMode() === 'shared-read-only' ? inspectCodexSharedHooksReadOnly(options) : null;
      if (inspection && !inspection.usable) return fallback(inspection.reason, inspection.fix);
      return fallback(
        `${getCodexHooksPath(options)} or its relay is missing or differs from what this build writes`,
        UAT_SAME_BUILD_FIX
      );
    }

    const port = options.port ?? getServerPort();
    const query = new URLSearchParams({
      tool: CODEX_CLI_TOOL_ID,
      worktreeId: target.worktreeId,
      instanceId,
    });
    const env: Record<string, string> = {
      // Pin the home the file was just written to, rather than trusting the
      // agent to resolve the same one. Measured on 2026-08-13: a tmux session
      // inherits the environment of the *tmux server*, which was started long
      // before CommandMate and knows nothing about its environment — so a
      // server run with `CODEX_HOME=…` wrote its hooks into that directory
      // while the codex it launched read `~/.codex` and found none. No error,
      // no missing file, simply zero events. Naming it here makes "the file we
      // wrote" and "the file codex reads" the same file by construction; in the
      // ordinary case where nothing sets it, this is the default codex would
      // have picked anyway.
      [CODEX_HOME_ENV_VAR]: getCodexHome(options),
      [CODEX_TOOL_ENV_VAR]: CODEX_CLI_TOOL_ID,
      [CODEX_WORKTREE_ID_ENV_VAR]: target.worktreeId,
      [CODEX_INSTANCE_ID_ENV_VAR]: instanceId,
      [CODEX_EVENT_URL_ENV_VAR]: `http://${CODEX_HOOK_HOST}:${port}${AGENT_EVENT_PATH}`,
      [CODEX_PERMISSION_URL_ENV_VAR]: `http://${CODEX_HOOK_HOST}:${port}${PERMISSION_REQUEST_PATH}?${query.toString()}`,
    };
    const noDaemon =
      (options.supportsNoDaemon ?? codexSupportsNoDaemon(executablePath))
        ? ` ${CODEX_NO_DAEMON_FLAG}`
        : '';
    const trust = isCodexHookTrustBypassEnabled() ? ` ${CODEX_HOOK_TRUST_BYPASS_FLAG}` : '';
    return {
      command: `${shellQuote(executablePath)} ${CODEX_EMBEDDED_MODE_ARGS}${noDaemon}${trust}`,
      settingsPath,
      env,
    };
  } catch (error) {
    if (error instanceof UatIsolationLaunchRefusedError) throw error;
    logger.warn('codex-hooks-config-write-failed', {
      worktreeId: target.worktreeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return fallback(
      `the hook config could not be prepared (${error instanceof Error ? error.message : String(error)})`,
      UAT_SAME_BUILD_FIX
    );
  }
}
