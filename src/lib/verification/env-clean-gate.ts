/**
 * Built-in `env-clean` gate: reconcile the machine against the snapshot taken
 * when the task was created (Issue #1740).
 *
 * Canonical spec: docs/design/task-contract.md §2.6
 *
 * `scope` closes the question "what did this delegation change inside the
 * repository". This gate closes the other half. Together they are the first
 * point at which "what did this delegation change" has a complete answer.
 *
 * Two design rules, in order of importance:
 *
 *   1. **Never fail open.** A probe that could not answer produces `unknown`,
 *      the gate reports `error`, and the run fails. Turning an unmeasured probe
 *      into "nothing changed" is how #1614 shipped a 0 that had never been
 *      counted, and it is the single failure this gate must not reproduce.
 *   2. **Additions and removals are judged asymmetrically.** Everything that
 *      existed at task start must still exist, whoever it belonged to — that is
 *      the pkill (#1739) and `kill-server` (#1624) case — with three exceptions,
 *      each recorded in the baseline rather than guessed at verification: a
 *      tmux session of *another CommandMate server* (#2627) or of *this* server's
 *      worktree in *another repository* (#3043), which their owners close
 *      whenever they like, and a `.commandmate-demo-vitest-<pid>` directory
 *      whose pid was already dead (#3043), which the demo-video tests clean up
 *      by design. New things are a
 *      violation *unless they are attributable to another worker*, because
 *      parallel delegations legitimately start their own sessions and servers
 *      inside each other's measurement windows — or unless they are the one
 *      agent session the delegation itself started (#2472), which the baseline
 *      names and which is excused by that exact name only.
 *
 * Server-only: consumes snapshots produced by env-snapshot.
 *
 * @module lib/verification/env-clean-gate
 */

import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readlinkSync, realpathSync } from 'fs';
import { basename, dirname, join, resolve, sep } from 'path';
import type { VerificationGateTerminalStatus } from '@/lib/db';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById } from '@/lib/db/worktree-db';
import { sanitizeIdSegment } from '@/lib/git/worktree-id';
import {
  getActiveSessionNamespace,
  parseSessionName,
  resolveNamespacedSessionName,
  resolveSessionName,
} from '@/lib/cli-tools/session-name';
import { isCliToolType } from '@/lib/cli-tools/types';
import type { TaskContract } from '@/lib/tasks/contract-parser';
import {
  captureEnvSnapshot,
  ENV_LISTENER_MARK_REASONS,
  ENV_PROBE_IDS,
  ENV_PROBE_LABELS,
  limitConfigReason,
  RESOURCE_CONFIG_ENTRY_NAME,
  type EnvConfigCheck,
  type EnvEntry,
  type EnvListenerMark,
  type EnvProbeId,
  type EnvSnapshot,
} from './env-snapshot';
import { ENV_CLEAN_GATE_ID, VERIFY_CONFIG_RELATIVE_PATH, type VerifyConfig } from './verify-config';
import { readSessionKillRecords, type SessionKillRecord } from './session-kill-ledger';

/** Matches `GateOutcome` in gate-runner; kept structural to avoid a cycle. */
export interface EnvCleanOutcome {
  status: VerificationGateTerminalStatus;
  exitCode: number | null;
  startedAt: number;
  durationMs: number;
  logTail: string | null;
}

// =============================================================================
// Opt-in resolution
// =============================================================================

/** Named so a failing gate can say which declaration switched it on. */
export const REQUIRE_ENV_CLEAN_SOURCE_CONFIG = `options.requireEnvClean (${VERIFY_CONFIG_RELATIVE_PATH})`;
export const REQUIRE_ENV_CLEAN_SOURCE_CONTRACT = 'success.requireEnvClean (task contract)';

export interface RequireEnvCleanDecision {
  required: boolean;
  /** Empty when nothing required it; both entries when both did. */
  sources: string[];
}

/**
 * Read `success.requireEnvClean` off a contract without depending on the parser
 * having a field for it.
 *
 * `TaskContractSuccess` is a closed key set in `lib/tasks/contract-parser.ts`,
 * which is outside this delegation's `scope.allow`, so the key cannot be added
 * to the parser here — a contract that spells it today is rejected at send time
 * with `unknown key "requireEnvClean"`. Resolving it structurally means the
 * per-delegation switch starts working the moment the parser opens the key
 * (`SUCCESS_KEYS` and `TaskContractSuccess`, two lines) with no further change
 * in this module. See docs/design/task-contract.md §2.6.
 */
function contractRequiresEnvClean(contract: TaskContract | null): boolean {
  if (!contract) return false;
  const success = contract.success as Partial<Record<'requireEnvClean', unknown>>;
  return success.requireEnvClean === true;
}

/**
 * Combine the repository-wide and per-delegation switches.
 *
 * ORed, never overridden, for the reason `resolveRequireCommit` is: a contract
 * may tighten a rule the repository left off, but must not be able to switch off
 * one the repository declared. Both default to false, so a contract that says
 * nothing leaves every existing verdict exactly as it was.
 */
export function resolveRequireEnvClean(
  contract: TaskContract | null,
  config: VerifyConfig | null
): RequireEnvCleanDecision {
  const sources: string[] = [];
  if (config?.options.requireEnvClean) sources.push(REQUIRE_ENV_CLEAN_SOURCE_CONFIG);
  if (contractRequiresEnvClean(contract)) sources.push(REQUIRE_ENV_CLEAN_SOURCE_CONTRACT);
  return { required: sources.length > 0, sources };
}

// =============================================================================
// Ownership attribution
// =============================================================================

/**
 * Who a newly-appeared entity belongs to.
 *
 * `unattributed` is not "probably nobody" — it is "cannot be shown to belong to
 * someone else", and it is judged as a violation. Only positive evidence of
 * another owner excuses an addition.
 */
export type EnvEntryOwner = 'self' | 'other' | 'unattributed';

/**
 * Whether a worktree id names a worktree *other than* the task's (#4192).
 * Asked only about ids that extend the task's id (`<id>-v2`); see
 * {@link attributeSessionName}. Must not throw; a throw counts as "no".
 */
export type OtherWorktreeProbe = (candidateId: string) => boolean;

export interface EnvAttributionContext {
  worktreeId: string;
  worktreePath: string;
  /**
   * Evidence that a longer id is another worktree (#4192). Omitted means none,
   * so every `<id>-…` session stays `self` — the behaviour before #4192.
   * {@link evaluateEnvClean} fills it with {@link defaultOtherWorktreeProbe}.
   */
  isOtherWorktree?: OtherWorktreeProbe;
}

/**
 * Attribute an `mcbd-[<ns>-]<cli>-<worktreeId>[-suffix]` session name to a
 * worktree.
 *
 * The namespace (Issue #2866) is not consulted: the worktree ID is what ties a
 * session to this task, and a session this task's agent started in any
 * server's namespace is still this task's addition.
 *
 * Worktree ids may contain hyphens, so `mcbd-claude-foo-bar` is genuinely
 * ambiguous by name between worktree `foo` with instance suffix `bar` and
 * worktree `foo-bar`. The rule (Issue #4192):
 *
 *   - tail equal to the task's id — `self`;
 *   - tail not starting with `<id>-` — `other`;
 *   - tail `<id>-…` — `other` only when `isOtherWorktree` positively says some
 *     hyphen-boundary prefix of the tail longer than `<id>` (the whole tail
 *     included) is another worktree: `commandmate-issue-4175-v2` when that
 *     worktree exists next to, or is registered beside, `commandmate-issue-4175`.
 *     Otherwise `self`: `-codex-2`, `-2`, a named instance.
 *
 * Without that evidence the ambiguity still resolves towards `self` on purpose:
 * calling it `self` makes an addition a violation, and being wrong in that
 * direction costs a false report rather than a missed leak. The evidence wins
 * over the instance reading because it is a fact about the machine (a real
 * worktree with exactly that id), where the instance reading is only a shape
 * every name has. The cost, accepted: an instance of this worktree whose suffix
 * begins with the rest of a live sibling's id (`foo` instance `v2` beside a
 * worktree `foo-v2`) is excused as that sibling's.
 */
export function attributeSessionName(
  name: string,
  worktreeId: string,
  isOtherWorktree?: OtherWorktreeProbe
): EnvEntryOwner {
  const parsed = parseSessionName(name);
  if (!parsed) return 'unattributed';
  const tail = parsed.rest;
  if (tail === worktreeId) return 'self';
  if (!tail.startsWith(`${worktreeId}-`)) return 'other';
  if (isOtherWorktree && longerWorktreeIds(tail, worktreeId).some((id) => askProbe(isOtherWorktree, id))) {
    return 'other';
  }
  return 'self';
}

/** Hyphen-boundary prefixes of `tail` longer than `worktreeId`, the whole tail last. */
function longerWorktreeIds(tail: string, worktreeId: string): string[] {
  const ids: string[] = [];
  let end = tail.indexOf('-', worktreeId.length + 1);
  while (end !== -1) {
    ids.push(tail.slice(0, end));
    end = tail.indexOf('-', end + 1);
  }
  ids.push(tail);
  return ids;
}

function askProbe(probe: OtherWorktreeProbe, id: string): boolean {
  try {
    return probe(id) === true;
  } catch {
    return false;
  }
}

/**
 * Ids of the git worktrees next to `worktreePath` (#4192): its sibling
 * directories that carry a `.git` entry, minted the way `deriveWorktreeId`
 * mints a first registration (sanitized basename). Never throws.
 */
export function readSiblingWorktreeIds(worktreePath: string): Set<string> {
  const worktree = resolve(worktreePath);
  const parent = dirname(worktree);
  const own = basename(worktree);
  const ids = new Set<string>();
  try {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === own) continue;
      if (!existsSync(join(parent, entry.name, '.git'))) continue;
      const id = sanitizeIdSegment(entry.name);
      if (id) ids.add(id);
    }
  } catch {
    // An unreadable parent is no evidence of anything.
  }
  return ids;
}

/**
 * The evidence {@link evaluateEnvClean} judges `<id>-…` session names by
 * (#4192), read at verification — the sibling worktree is usually created
 * after the baseline, so the baseline cannot know it:
 *
 *   - a sibling directory of the task's worktree that is a git worktree with
 *     exactly that id (no database needed; a worktree not yet synced counts);
 *   - otherwise a row of this server's worktree table with that id and a path
 *     other than the task's (covers the collision-suffixed ids a basename
 *     cannot reproduce).
 *
 * The session is `self` again only when both are gone — the sibling directory
 * and its row in this server's worktree table (removing the directory without
 * a sync leaves the row, which still counts as evidence) — the strict direction.
 */
export function defaultOtherWorktreeProbe(
  worktreePath: string,
  lookupRegisteredPath: (worktreeId: string) => string | null = (worktreeId) =>
    getWorktreeById(getDbInstance(), worktreeId)?.path ?? null
): OtherWorktreeProbe {
  let siblings: Set<string> | null = null;
  const own = resolve(worktreePath);
  return (candidateId) => {
    siblings ??= readSiblingWorktreeIds(worktreePath);
    if (siblings.has(candidateId)) return true;
    try {
      const path = lookupRegisteredPath(candidateId);
      return path !== null && path !== '' && resolve(path) !== own;
    } catch {
      return false;
    }
  };
}

/**
 * Attribute a process by the directory it runs in.
 *
 * Inside this worktree is this task. A *sibling* of this worktree is another
 * worker — linked worktrees are created side by side. Anything else, including
 * a process with no readable cwd, stays unattributed and is judged.
 *
 * Used for `$HOME` entries of live test runs and for session-kill callers. Not
 * for listeners since Issue #4433: a detached daemon runs in the package root,
 * itself a sibling, so a directory says nothing about who launched a server
 * ({@link attributeListener}).
 */
export function attributeAnchor(anchor: string | null, worktreePath: string): EnvEntryOwner {
  if (!anchor) return 'unattributed';
  const worktree = resolve(worktreePath);
  const path = resolve(anchor);
  if (path === worktree || path.startsWith(worktree + sep)) return 'self';
  const parent = dirname(worktree);
  // The parent directory itself is not a sibling; a process running there is as
  // unattributable as one running in `/`.
  if (path !== parent && path.startsWith(parent + sep)) return 'other';
  return 'unattributed';
}

// -----------------------------------------------------------------------------
// Listeners: attributed by launch marks only (Issue #4433)
// -----------------------------------------------------------------------------

const MARK_STATUSES = new Set<string>(['verified', 'absent', 'invalid']);
const MARK_REASONS = new Set<string>(ENV_LISTENER_MARK_REASONS);

/**
 * A stored listener's marks, or null when it has none (a snapshot written
 * before #4433). A snapshot is a JSON file and `isEnvSnapshot` does not look
 * inside entries, so an element of the wrong shape is kept as a mark that is
 * not verified rather than trusted or dropped.
 */
function readListenerMarks(entry: EnvEntry): EnvListenerMark[] | null {
  const marks: unknown = entry.marks;
  if (!Array.isArray(marks)) return null;
  return marks.map((value): EnvListenerMark => {
    const mark = (typeof value === 'object' && value !== null ? value : {}) as Partial<EnvListenerMark>;
    const status = typeof mark.status === 'string' && MARK_STATUSES.has(mark.status) ? mark.status : 'invalid';
    return {
      ...mark,
      pid: typeof mark.pid === 'number' ? mark.pid : -1,
      pgid: typeof mark.pgid === 'number' ? mark.pgid : null,
      anchor: typeof mark.anchor === 'string' ? mark.anchor : null,
      status,
      reason:
        status === 'verified'
          ? null
          : typeof mark.reason === 'string' && MARK_REASONS.has(mark.reason)
            ? mark.reason
            : 'record-malformed',
    };
  });
}

/** `realpath` with the platform's own call (it also folds case on macOS); null on failure. */
function realpathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** `path` is `root` or below it, on a separator boundary (`/a/wt-2` is not in `/a/wt`). */
function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Inside the task's worktree, compared both as written and as resolved. Either
 * one is enough: calling something this task's makes it a violation, so a
 * failed `realpath` here never excuses anything (#4459 review P1-2).
 */
function isInsideWorktree(path: string, worktreePath: string): boolean {
  if (isWithin(resolve(path), resolve(worktreePath))) return true;
  const real = realpathOrNull(path);
  const worktree = realpathOrNull(worktreePath);
  return real !== null && worktree !== null && isWithin(real, worktree);
}

/**
 * Shown, after resolving, to be neither inside the worktree nor one of its
 * ancestors. A path that does not resolve is not shown to be anywhere.
 */
function isShownOutside(path: string | null | undefined, realWorktree: string): boolean {
  if (typeof path !== 'string' || !path.startsWith('/')) return false;
  const real = realpathOrNull(path);
  return real !== null && !isWithin(real, realWorktree) && !isWithin(realWorktree, real);
}

/**
 * Attribute a listening port by the launch marks of the processes on it.
 *
 * Nothing about the process itself — its directory, its ancestors, its port —
 * can excuse it (Issue #4433: a guess that is wrong makes the worker's own
 * server pass). Only a mark the probe verified at capture time counts, and the
 * record's launch origin decides:
 *
 *   - `self` when any process runs inside this worktree, any verified record
 *     was launched from inside it (cwd, git root, repo root when recorded), or
 *     any verified record's tmux session is this worktree's;
 *   - `other` only when **every** process on the port carries a verified mark
 *     whose session is another worktree's CommandMate session and whose launch
 *     cwd, git root, repo root (when recorded) and the process's own cwd all
 *     resolve outside this worktree. `no-tmux`, `lookup-failed`, a session that
 *     is not a CommandMate one, or a missing git root are not evidence;
 *   - `unattributed` (judged) otherwise, including every listener of a
 *     snapshot written before #4433.
 */
export function attributeListener(entry: EnvEntry, context: EnvAttributionContext): EnvEntryOwner {
  const marks = readListenerMarks(entry);
  const sessionOwner = (mark: EnvListenerMark): EnvEntryOwner =>
    mark.status === 'verified' && typeof mark.session === 'string'
      ? attributeSessionName(mark.session, context.worktreeId, context.isOtherWorktree)
      : 'unattributed';

  const ownPaths = [
    entry.anchor,
    ...(marks ?? []).flatMap((mark) => [
      mark.anchor,
      ...(mark.status === 'verified' ? [mark.launcherCwd, mark.worktreeRoot, mark.repoRoot] : []),
    ]),
  ].filter((path): path is string => typeof path === 'string' && path !== '');
  if (ownPaths.some((path) => isInsideWorktree(path, context.worktreePath))) return 'self';
  if ((marks ?? []).some((mark) => sessionOwner(mark) === 'self')) return 'self';

  if (!marks || marks.length === 0) return 'unattributed';
  const realWorktree = realpathOrNull(context.worktreePath);
  if (realWorktree === null) return 'unattributed';
  const everyOther = marks.every(
    (mark) =>
      mark.status === 'verified' &&
      sessionOwner(mark) === 'other' &&
      isShownOutside(mark.launcherCwd, realWorktree) &&
      isShownOutside(mark.worktreeRoot, realWorktree) &&
      (mark.repoRoot === null || mark.repoRoot === undefined || isShownOutside(mark.repoRoot, realWorktree)) &&
      isShownOutside(mark.anchor, realWorktree)
  );
  return everyOther ? 'other' : 'unattributed';
}

/** `mark=<word>[,<word>…]` for a listener line, one fixed word per process; null without marks. */
function describeListenerMarks(entry: EnvEntry): string | null {
  const marks = readListenerMarks(entry);
  if (marks === null) return null;
  if (marks.length === 0) return 'mark=none';
  return `mark=${marks.map((mark) => mark.reason ?? 'verified').join(',')}`;
}

/** A pid a listener's mark can be compared by: a positive integer (a missing one reads as -1). */
function isObservedPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;
}

/**
 * What a listener on a key the baseline already had adds (Issue #4525, design v2 M1・M1′).
 *
 *   - `entry`: the processes the baseline did not record, as an entry of their
 *     own — their pids, their marks, the first one's anchor — to be judged by
 *     {@link attributeListener} exactly as built (a baseline pid's anchor is
 *     never carried over: it would make another worktree's process this task's,
 *     or this task's process another's);
 *   - `none`: every pid was there at task start (pids that left are out of
 *     scope, as before);
 *   - `old-baseline`: the baseline entry has no `marks` field at all (written
 *     before #4433), so only the key is compared, as before, with a note when
 *     the current side has pids to compare;
 *   - `unobservable`: the current side's pids cannot be read (no `marks` field,
 *     an empty list, not a list, a pid that is not a number) — never "the same".
 *
 * The missing field and the broken one are told apart by `'marks' in entry`:
 * `readListenerMarks` reads both as null. A baseline whose marks are broken
 * (null, not a list, a pid that is not a number) knows no pid, so every current
 * pid is added.
 */
type ListenerPidDelta =
  | { kind: 'entry'; entry: EnvEntry }
  | { kind: 'none' }
  | { kind: 'old-baseline'; note: string | null }
  | { kind: 'unobservable'; why: string };

function addedListenerPids(was: EnvEntry, now: EnvEntry): ListenerPidDelta {
  if (!('marks' in was)) {
    return {
      kind: 'old-baseline',
      note:
        'marks' in now
          ? `${now.key}: pids not compared — the baseline predates #4433 and recorded no marks, so only the key was compared`
          : null,
    };
  }
  if (!('marks' in now)) return { kind: 'unobservable', why: 'no marks recorded' };
  const nowMarks = readListenerMarks(now);
  if (nowMarks === null) return { kind: 'unobservable', why: 'marks are not a list' };
  if (nowMarks.length === 0) return { kind: 'unobservable', why: 'no process recorded' };
  if (!nowMarks.every((mark) => isObservedPid(mark.pid))) {
    return { kind: 'unobservable', why: 'a pid is not a number' };
  }
  const wasMarks = readListenerMarks(was);
  const wasPids =
    wasMarks !== null && wasMarks.every((mark) => isObservedPid(mark.pid))
      ? new Set(wasMarks.map((mark) => mark.pid))
      : new Set<number>();
  const marks = nowMarks.filter((mark) => !wasPids.has(mark.pid));
  if (marks.length === 0) return { kind: 'none' };
  return {
    kind: 'entry',
    entry: {
      key: now.key,
      detail: `pid=${marks.map((mark) => mark.pid).join(',')} (key in baseline)`,
      anchor: marks[0].anchor,
      marks,
    },
  };
}

/**
 * The working directory of a live process, or null when the process is gone or
 * its cwd cannot be read. Never throws.
 *
 * Synchronous because {@link diffEnvSnapshots} is, and it is only asked about
 * the few `$HOME` entries {@link demoVitestPid} recognises.
 */
export type PidCwdResolver = (pid: number) => string | null;

/** Bounded like the snapshot probes: a hung `lsof` must not hold a run open. */
const PID_CWD_TIMEOUT_MS = 5_000;

/**
 * Read a process's cwd from the machine: `/proc/<pid>/cwd` on Linux, `lsof` on
 * macOS (which has no procfs). A dead pid, a process owned by someone this user
 * cannot inspect, or a missing `lsof` all answer null — which leaves the entry
 * unattributed, the strict verdict.
 */
export const readLivePidCwd: PidCwdResolver = (pid) => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return null;
  }
  if (process.platform === 'linux') {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync('lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-F', 'n'], {
      encoding: 'utf8',
      timeout: PID_CWD_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const line = out.split('\n').find((field) => field.startsWith('n'));
    return line ? line.slice(1) : null;
  } catch {
    return null;
  }
};

/**
 * `tests/unit/skills/demo-video/env-scripts.test.ts` created
 * `~/.commandmate-demo-vitest-<pid>` for the length of its run, in the real
 * `$HOME` (#2954). Since #3479 it makes the dir under the OS temp dir instead;
 * this stays for checkouts that predate that. The name carries the pid of the
 * test process that made it, which is the one `$HOME` entry whose owner can be
 * established.
 */
const DEMO_VITEST_HOME_ENTRY = /^\.commandmate-demo-vitest-([1-9]\d*)$/;

/**
 * zsh's `compinit` cache: `~/.zcompdump` itself, and the `~/.zcompdump.<host>.<pid>`
 * scratch file it writes before renaming (#3664). A worker's shell start makes
 * it; the pid in it is already gone by the time the gate looks. Only these two
 * shapes — any other `.zcompdump*` name stays a violation.
 */
const ZCOMPDUMP_HOME_ENTRY = /^\.zcompdump(?:\.[A-Za-z0-9._-]+\.[1-9]\d*)?$/;

/** Whether a `$HOME` entry name is a zsh compinit cache file (#3664). */
export function isZcompdumpEntry(name: string): boolean {
  return ZCOMPDUMP_HOME_ENTRY.test(name);
}

/**
 * Whether a pid names a live process. EPERM counts as alive: the process exists
 * and belongs to another user. Never throws.
 */
export type PidLivenessProbe = (pid: number) => boolean;

export const isLivePid: PidLivenessProbe = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** The pid a `.commandmate-demo-vitest-<pid>` name carries; null for any other name. */
export function demoVitestPid(name: string): number | null {
  const match = DEMO_VITEST_HOME_ENTRY.exec(name);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) ? pid : null;
}

/**
 * Attribute a `$HOME` entry (#2954).
 *
 * Only `.commandmate-demo-vitest-<pid>` can be attributed, and only while its
 * pid is alive: the test process's cwd is then judged exactly as a listener's
 * is ({@link attributeAnchor}), so a parallel worktree's test run is `other`.
 * A dead pid, an unreadable cwd, or a cwd inside this worktree leave it
 * unattributed — a directory this worker's own tests failed to remove is still
 * caught.
 */
export function attributeHomeEntry(
  name: string,
  worktreePath: string,
  resolvePidCwd: PidCwdResolver = readLivePidCwd
): EnvEntryOwner {
  const pid = demoVitestPid(name);
  if (pid === null) return 'unattributed';
  const owner = attributeAnchor(resolvePidCwd(pid), worktreePath);
  // `self` is not an excuse for an addition, and a file has no self to report.
  return owner === 'other' ? 'other' : 'unattributed';
}

function attributeEntry(
  probeId: EnvProbeId,
  entry: EnvEntry,
  context: EnvAttributionContext,
  resolvePidCwd: PidCwdResolver
): EnvEntryOwner {
  switch (probeId) {
    case 'tmux-sessions':
      return attributeSessionName(entry.key, context.worktreeId, context.isOtherWorktree);
    case 'listeners':
      return attributeListener(entry, context);
    case 'home-entries':
      return attributeHomeEntry(entry.key, context.worktreePath, resolvePidCwd);
    default:
      // A file has no owner. `$HOME` and `~/.commandmate` are shared, so an
      // entry appearing there is a violation for whoever is being judged — the
      // rule the Issue's incident list is made of. The one `$HOME` exception is
      // above (#2954).
      return 'unattributed';
  }
}

// =============================================================================
// The task's own agent session (Issue #2472)
// =============================================================================

/**
 * A baseline, plus the one tmux session the task's own delegation starts.
 *
 * Recorded rather than observed, because it cannot be observed: `send
 * --contract` creates the task — and with it this baseline — *before* it sends
 * the message, and that send is what starts the agent's session when none is
 * running. A delegation into a worktree with no live session therefore always
 * gained exactly one `self` session between the two snapshots and failed this
 * gate however clean its work was, while the same delegation re-sent after a
 * failed first attempt passed, because by then the session was in the baseline.
 *
 * Carried on the snapshot object rather than declared in `EnvSnapshot`: the
 * file is a JSON round trip and `isEnvSnapshot` ignores keys it does not know,
 * so a baseline with the field loads wherever one without it did.
 *
 * `taskSession` has three states, read by {@link readTaskSession}:
 *   - a name — exactly that key is excused among `tmux-sessions` additions;
 *   - `null` — the task row could not name a session (see
 *     {@link resolveTaskSessionName}); nothing is excused;
 *   - absent — a baseline written before #2472. Nothing is excused, which is
 *     the verdict that baseline was always going to get. Recovering the name
 *     from the task row at verification time would put the database in this
 *     module for files that age out with `ENV_SNAPSHOT_RETENTION_MS` anyway.
 */
export interface EnvBaseline extends EnvSnapshot {
  taskSession?: string | null;
  /**
   * Baseline `mcbd-*` sessions that belonged to another CommandMate server when
   * the task was created (#2627); see {@link recordOtherServerSessions}.
   * `null` when this server's identity was unknown (no namespace), absent in a
   * baseline written before #2627. Only a list excuses anything.
   */
  otherServerSessions?: string[] | null;
  /**
   * Baseline `mcbd-*` sessions of *this* server whose worktree belonged to a
   * different repository than the task's when the task was created (#3043);
   * see {@link recordOtherRepositorySessions}. `null` when that could not be
   * judged, absent in a baseline written before #3043. Only a list excuses
   * anything.
   */
  otherRepositorySessions?: string[] | null;
  /**
   * Baseline `$HOME` entries named `.commandmate-demo-vitest-<pid>` whose pid was
   * already dead when the task was created (#3043); see
   * {@link recordDeadDemoVitestEntries}. Absent in a baseline written before
   * #3043, which excuses nothing.
   */
  deadDemoVitestEntries?: string[];
}

/** The task-row fields that name the session a delegation runs in. */
export interface TaskSessionOwner {
  worktreeId: string;
  cliToolId: string;
  /** Null (or the tool id itself) for the primary instance. */
  instanceId: string | null;
}

/**
 * The tmux session a task's delegation runs in.
 *
 * `resolveSessionName` is the function that names the session when it is
 * started, so the naming rule stays in one place: a second copy here would be
 * free to drift, and the drift would read as a leak.
 *
 * @returns null when the row cannot name a session — a CLI tool id this build
 *          does not know, or a name `validateSessionName` refuses
 */
export function resolveTaskSessionName(task: TaskSessionOwner): string | null {
  if (!isCliToolType(task.cliToolId)) return null;
  try {
    return resolveSessionName(task.cliToolId, task.worktreeId, task.instanceId ?? undefined);
  } catch {
    return null;
  }
}

/** A freshly captured baseline, stamped with its task's own agent session. */
export function recordTaskSession(
  snapshot: EnvSnapshot,
  task: TaskSessionOwner,
  server: SessionServerIdentity = currentSessionServer(),
  isPidAlive: PidLivenessProbe = isLivePid
): EnvBaseline {
  return {
    ...snapshot,
    taskSession: resolveTaskSessionName(task),
    otherServerSessions: recordOtherServerSessions(snapshot, server),
    otherRepositorySessions: recordOtherRepositorySessions(snapshot, task.worktreeId, server),
    deadDemoVitestEntries: recordDeadDemoVitestEntries(snapshot, isPidAlive),
  };
}

/**
 * The session a baseline excuses: its name, `null` when it was recorded as
 * unresolvable, or `undefined` when the baseline predates the field. Only a
 * non-empty string excuses anything.
 */
export function readTaskSession(baseline: EnvSnapshot): string | null | undefined {
  if (!('taskSession' in baseline)) return undefined;
  const recorded = baseline.taskSession;
  return typeof recorded === 'string' && recorded !== '' ? recorded : null;
}

// =============================================================================
// Other CommandMate servers' sessions (Issue #2627)
// =============================================================================

/**
 * What this server knows about which session names are its own.
 *
 * Two CommandMate servers on one machine share the default tmux server. Since
 * #2866 each names its sessions `mcbd-{ns}-…` with its own namespace, and keeps
 * a pre-namespace `mcbd-{cli}-{worktreeId}` session only by adopting it under
 * an alias. So, given this server's namespace, a name is this server's exactly
 * when it carries that namespace or is one of its adopted legacy names.
 */
export interface SessionServerIdentity {
  /** This server's session namespace; null when unset (CLI, tests, failed init). */
  namespace: string | null;
  /** The legacy session this server adopted for a new-format name, if any. */
  legacyAliasOf(newName: string): string | undefined;
  /**
   * The repository a worktree id of *this* server belongs to, from this
   * server's database (#3043); null when the id is not registered or the lookup
   * failed. Omitted means no worktree can be placed, so nothing is excused.
   */
  repositoryOf?(worktreeId: string): string | null;
}

/**
 * The identity of the server process this module runs in.
 *
 * The adoption table is read through `resolveSessionName`, which returns the
 * adopted legacy name in place of the new-format one — this module may not
 * reach into `lib/tmux` (#1922).
 */
export function currentSessionServer(): SessionServerIdentity {
  return {
    namespace: getActiveSessionNamespace(),
    legacyAliasOf: (newName) => {
      const parsed = parseSessionName(newName);
      if (!parsed) return undefined;
      try {
        const resolved = resolveSessionName(parsed.cliToolId, parsed.rest);
        return resolved !== newName ? resolved : undefined;
      } catch {
        return undefined;
      }
    },
    repositoryOf: (worktreeId) => {
      try {
        return getWorktreeById(getDbInstance(), worktreeId)?.repositoryPath || null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Whether a session name positively belongs to a CommandMate server other than
 * `server`.
 *
 * False whenever that cannot be shown: this server has no namespace (then every
 * name could be its own), or the name is not a CommandMate session name at all.
 */
export function isOtherServerSession(name: string, server: SessionServerIdentity): boolean {
  if (server.namespace === null) return false;
  const parsed = parseSessionName(name);
  if (!parsed) return false;
  if (parsed.namespace !== null) return parsed.namespace !== server.namespace;
  let ownName: string;
  try {
    ownName = resolveNamespacedSessionName(server.namespace, parsed.cliToolId, parsed.rest);
  } catch {
    // A name this server could never have built is not one of its adoptions.
    return true;
  }
  return server.legacyAliasOf(ownName) !== name;
}

/**
 * The baseline's `mcbd-*` sessions that belonged to another CommandMate server
 * at task creation.
 *
 * Recorded then, because only then is it knowable: this server's legacy
 * adoptions are dropped when their session goes away, so by verification time
 * a vanished adopted session would look like a stranger's.
 *
 * Why this is the line removals are excused on — the design note for #2627:
 *
 *   - A removal is a violation because a worker may have killed someone else's
 *     session (#1624) or server (#1739). A session *of this server* — the
 *     sibling worktree in #1624, whose name carries this server's namespace —
 *     stays guarded exactly as before.
 *   - A session of *another server* is closed by that server's own lifecycle:
 *     the incident of 2026-09-17 was a global-install server's orchestrate
 *     finishing issue-107 and moving on to issue-108, with no kill of any kind
 *     in the three workers' transcripts. This task has no way to tell that
 *     from a worker's kill, and that server — not this gate — owns the fact.
 *   - The namespace is the designed marker of "which server" (#2866); nothing
 *     else here needs this server's database or a guess at the other
 *     repository's paths.
 *
 * Rejected: counting (`one other session gone is fine`) — that is the #1624
 * shape, a sibling session disappearing while this worktree's stays; ignoring
 * every `other` removal — that drops #1624 outright; the database's worktree
 * table — the other server has a different database and the same worktree ids
 * can exist in both, which is why #2866 exists; timing — the two snapshots do
 * not say *when* inside the window something went away; the worker's command
 * log — not recorded in a form the gate reads, and a kill run through a script
 * would not name the session anyway.
 *
 * @returns the names, or null when `server` has no namespace to judge by
 */
export function recordOtherServerSessions(
  snapshot: EnvSnapshot,
  server: SessionServerIdentity
): string[] | null {
  if (server.namespace === null) return null;
  const sessions = snapshot.probes['tmux-sessions'];
  if (!sessions || sessions.status !== 'ok') return [];
  return sessions.entries
    .map((entry) => entry.key)
    .filter((name) => isOtherServerSession(name, server));
}

/** The recorded other-server sessions of a baseline; empty when none was recorded. */
export function readOtherServerSessions(baseline: EnvSnapshot): ReadonlySet<string> {
  const recorded = (baseline as EnvBaseline).otherServerSessions;
  if (!Array.isArray(recorded)) return new Set();
  return new Set(recorded.filter((name): name is string => typeof name === 'string'));
}

// =============================================================================
// This server's sessions of another repository (Issue #3043)
// =============================================================================

/**
 * The repository a session of this server belongs to, or null when that
 * cannot be pinned to exactly one.
 *
 * The worktree id and the instance suffix are not separable by name alone
 * (`parseSessionName`), so every hyphen-boundary prefix of the tail is looked
 * up; a prefix that is not a registered worktree answers null and is skipped.
 * More than one repository among the answers is ambiguous and answers null —
 * the strict direction, because null excuses nothing.
 */
function sessionRepository(tail: string, server: SessionServerIdentity): string | null {
  const repositoryOf = server.repositoryOf;
  if (!repositoryOf) return null;
  const repositories = new Set<string>();
  let end = tail.indexOf('-');
  for (;;) {
    const candidate = end === -1 ? tail : tail.slice(0, end);
    const repository = repositoryOf(candidate);
    if (repository) repositories.add(repository);
    if (end === -1) break;
    end = tail.indexOf('-', end + 1);
  }
  return repositories.size === 1 ? [...repositories][0] : null;
}

/**
 * The baseline's `mcbd-*` sessions of *this* server whose worktree belongs to a
 * repository other than the task's, at task creation.
 *
 * Why this is the second line removals are excused on — the design note for
 * #3043, which extends the one for #2627 rather than contradicting it:
 *
 *   - #1624, the case the removal rule exists for, was a worker killing a
 *     *sibling worktree of the same repository*. Those sessions stay guarded
 *     exactly as before: a same-repository removal is never excused, however
 *     plainly `other` its name is.
 *   - A worktree of another repository is driven by another orchestrate on the
 *     same server, which closes its workers' sessions when they finish (the
 *     2026-09-29 and 2026-09-30 runs, `commandagent-issue-546/554` against
 *     `commandmate-issue-3023`). A delegation has no business in another
 *     repository, and the one it is judged for cannot tell that close from a
 *     kill any better than it could for another server's.
 *   - It uses the database the #2627 note rejected, but not for what that note
 *     rejected it for: there the other server's worktrees lived in a different
 *     database under colliding ids. Here the session carries *this* server's
 *     namespace, so *this* server's worktree table is the authority on it.
 *   - Recorded at task creation, like {@link recordOtherServerSessions}: the
 *     other orchestrate may remove its worktree — and with it the row — before
 *     this task is verified, and an unknown worktree excuses nothing.
 *
 * Still rejected: excusing every `other` removal (drops #1624), counting,
 * timing and the worker's command log, for the reasons in the #2627 note; and
 * a "needs review" verdict of its own, because the orchestrator's review of the
 * same-repository case is exactly the one #1624 needs a hard failure for.
 *
 * @returns the names, or null when `server` has no namespace or cannot place
 *          the task's own worktree
 */
export function recordOtherRepositorySessions(
  snapshot: EnvSnapshot,
  taskWorktreeId: string,
  server: SessionServerIdentity
): string[] | null {
  if (server.namespace === null || !server.repositoryOf) return null;
  const ownRepository = server.repositoryOf(taskWorktreeId);
  if (!ownRepository) return null;
  const sessions = snapshot.probes['tmux-sessions'];
  if (!sessions || sessions.status !== 'ok') return [];
  return sessions.entries
    .map((entry) => entry.key)
    .filter((name) => {
      const isOtherWorktree = (id: string): boolean => server.repositoryOf?.(id) != null;
      if (attributeSessionName(name, taskWorktreeId, isOtherWorktree) !== 'other') return false;
      if (isOtherServerSession(name, server)) return false;
      const parsed = parseSessionName(name);
      if (!parsed) return false;
      const repository = sessionRepository(parsed.rest, server);
      return repository !== null && repository !== ownRepository;
    });
}

/** The recorded other-repository sessions of a baseline; empty when none was recorded. */
export function readOtherRepositorySessions(baseline: EnvSnapshot): ReadonlySet<string> {
  const recorded = (baseline as EnvBaseline).otherRepositorySessions;
  if (!Array.isArray(recorded)) return new Set();
  return new Set(recorded.filter((name): name is string => typeof name === 'string'));
}

// =============================================================================
// Stale demo-vitest directories (Issue #3043)
// =============================================================================

/**
 * The baseline's `.commandmate-demo-vitest-<pid>` entries whose pid was already
 * dead at task creation.
 *
 * Recorded then, because only then is it knowable: a removed directory's pid is
 * always dead by verification, so the gate could not otherwise tell a leftover
 * swept up by `env-scripts.test.ts` (#3025, run by any parallel worktree's unit
 * gate) from a directory a live test run was still using. The latter — a pid
 * alive at task start — stays a violation: a worker may have deleted a parallel
 * test's working directory.
 */
export function recordDeadDemoVitestEntries(
  snapshot: EnvSnapshot,
  isPidAlive: PidLivenessProbe = isLivePid
): string[] {
  const home = snapshot.probes['home-entries'];
  if (!home || home.status !== 'ok') return [];
  return home.entries
    .map((entry) => entry.key)
    .filter((name) => {
      const pid = demoVitestPid(name);
      return pid !== null && !isPidAlive(pid);
    });
}

/** The recorded dead-pid demo-vitest entries of a baseline; empty when none was recorded. */
export function readDeadDemoVitestEntries(baseline: EnvSnapshot): ReadonlySet<string> {
  const recorded = (baseline as EnvBaseline).deadDemoVitestEntries;
  if (!Array.isArray(recorded)) return new Set();
  return new Set(
    recorded.filter((name): name is string => typeof name === 'string' && demoVitestPid(name) !== null)
  );
}

// =============================================================================
// Sibling sessions stopped by someone else (Issue #3993)
// =============================================================================

/**
 * Whether a CLI kill was asked for by someone known not to be this task's worker.
 *
 * Known means one of two facts the record carries:
 *   - the caller's cwd is a sibling directory of the task's worktree — the
 *     primary checkout the orchestrator runs from, or another worktree;
 *   - the caller ran inside the tmux session of another worktree.
 * Either is enough unless the other says "this task": a cwd inside the task's
 * worktree, or the task's own session (or one of its worktree's), is the worker
 * whatever else was recorded. A cwd that is nowhere in particular (`/tmp`,
 * `$HOME`, `/`) with no session says nothing and is the worker — the strict
 * answer, because only a kill *not* the worker's excuses.
 *
 * Only `cli` lines name a caller. The route's `browser` (judged from
 * `Sec-Fetch-Site` alone, which a UI-driving worker sends and a header can
 * forge) and `http` lines and the server's `server` cleanup (run after a
 * `commandmate sync` a worker can issue) never excuse.
 */
function isKillByAnotherWorker(
  record: SessionKillRecord,
  context: EnvAttributionContext,
  taskSession: string | null | undefined
): boolean {
  if (record.origin !== 'cli') return false;
  const sessionOwner =
    record.callerSession === null
      ? 'unattributed'
      : taskSession && record.callerSession === taskSession
        ? 'self'
        : attributeSessionName(record.callerSession, context.worktreeId, context.isOtherWorktree);
  const cwdOwner = attributeAnchor(record.callerCwd, context.worktreePath);
  if (sessionOwner === 'self' || cwdOwner === 'self') return false;
  return sessionOwner === 'other' || cwdOwner === 'other';
}

/**
 * The recorded kill that explains a vanished `other` session, or undefined.
 *
 * Why this is the third line removals are excused on — the design note for
 * #3993, which keeps #1624's rule rather than loosening it:
 *
 *   - #1624 is a worker killing a sibling's session. The two snapshots cannot
 *     say who removed a session, so every same-repository removal was counted —
 *     including the orchestrator's own cleanup (`instances <wt> kill`, the
 *     first step of removing a worktree), which failed every parallel
 *     verification on 2026-10-29.
 *   - The session-kill ledger records each kill with the tmux sessions it
 *     stopped and who asked. A removal is `external` only when a line inside
 *     the task window names exactly that session and {@link isKillByAnotherWorker}
 *     holds for it.
 *   - Matched by the exact session name, never by worktree id: a worktree-wide
 *     match let one cleanup line excuse a worker's unrecorded kill of another
 *     instance of the same worktree hours earlier, and an id prefix
 *     (`commandmate-skills` / `commandmate-skills-3944`) reached into another
 *     worktree.
 *   - Everything else stays a violation: a worker's own kill, a caller that is
 *     nowhere in particular, the UI's and the server's kills, and any kill that
 *     went around CommandMate (`tmux kill-session`), which records nothing.
 */
function findExternalKill(
  sessionName: string,
  kills: readonly SessionKillRecord[],
  context: EnvAttributionContext,
  taskSession: string | null | undefined
): SessionKillRecord | undefined {
  return kills.find(
    (record) =>
      record.sessionNames.includes(sessionName) && isKillByAnotherWorker(record, context, taskSession)
  );
}

/** A recorded kill of exactly this session that does not excuse it, for the report. */
function findRecordedKill(
  sessionName: string,
  kills: readonly SessionKillRecord[]
): SessionKillRecord | undefined {
  return kills.find((record) => record.sessionNames.includes(sessionName));
}

// =============================================================================
// Diff
// =============================================================================

export type EnvDiffStatus = 'clean' | 'violated' | 'unknown';

export interface EnvChange {
  key: string;
  detail: string | null;
  owner: EnvEntryOwner;
}

/** A removal set apart as `external`, with the kill that explains it (#3993). */
export interface ExternalRemoval extends EnvChange {
  killedBy: SessionKillRecord;
}

export interface EnvProbeDiff {
  probeId: EnvProbeId;
  status: EnvDiffStatus;
  /** Why the probe could not be compared; non-null exactly when `unknown`. */
  reason: string | null;
  /** Entries that appeared and are not another worker's. */
  added: EnvChange[];
  /** Entries that appeared and were excused by attribution. */
  ignoredAdded: EnvChange[];
  /**
   * The task's own agent session, when it appeared during the task (#2472).
   * Only ever filled for `tmux-sessions`, and only by an exact match on the name
   * the baseline recorded — never by a pattern, so a second session of the same
   * worktree stays in `added`.
   */
  taskSessionAdded: EnvChange[];
  /** Entries that existed at task start, are gone, and were not excused below. */
  removed: EnvChange[];
  /**
   * `tmux-sessions` removals excused because the baseline recorded the session
   * as another CommandMate server's (#2627). Listed in the report, never
   * dropped. Always empty when the tmux server itself looks killed.
   */
  removedByOtherServer: EnvChange[];
  /**
   * `tmux-sessions` removals excused because the baseline recorded the session
   * as this server's worktree of another repository (#3043). Listed, never
   * dropped; empty when the tmux server itself looks killed.
   */
  removedByOtherRepository: EnvChange[];
  /**
   * `tmux-sessions` removals of a sibling worktree's session that a recorded
   * kill made by someone other than this task's worker explains (#3993). Listed
   * as `external`, never dropped; empty when the tmux server itself looks killed.
   */
  removedExternal: ExternalRemoval[];
  /**
   * `tmux-sessions` removals counted in `removed` although a kill of exactly
   * that session was recorded — by the UI, the server's cleanup, a bare HTTP
   * request, or a caller not known to be someone else (#3993). Reported next to
   * the violation so the record is visible; never excused.
   */
  removedKillNotExcused: ExternalRemoval[];
  /**
   * `home-entries` removals of a `.commandmate-demo-vitest-<pid>` directory whose
   * pid the baseline recorded as already dead (#3043). Listed, never dropped.
   */
  removedStaleDemoVitest: EnvChange[];
  /**
   * `home-entries` additions and removals dropped because their name is in
   * `options.envCleanIgnoreHomeEntries` (#2890). Kept, not discarded: the
   * report names them, so an excused entry is never a silent one.
   */
  ignoredByConfig: EnvChange[];
  /**
   * `home-entries` additions and removals dropped by a built-in rule (the zsh
   * compinit cache, #3664), not by configuration. Reported on its own line so a
   * name the config never mentioned is not blamed on the config (#3672).
   */
  ignoredBuiltIn: EnvChange[];
  /**
   * `commandmate-entries` only: the resource config's reading, attached to its
   * `+` / `-` line or reported as a change (#4406). Never part of the verdict.
   */
  configNotes: ConfigNote[];
  /**
   * `listeners` only (#4525): `    · ` lines about pids that were not compared
   * on a key the baseline already had — an old baseline (key compared as
   * before), or a current entry whose pids could not be read while another
   * change already made the probe violated. Never part of the verdict.
   */
  pidNotes: string[];
}

/**
 * What the report says about `~/.commandmate/resource.yaml` (Issue #4406).
 *
 * Information for the adjudicator only: an addition or removal of the file is
 * in `added` / `removed` and counts exactly as before, and a content change
 * (which the name-only probe never counts) stays uncounted. Making an addition
 * pass needs an owner check (#4497), not this.
 */
export interface ConfigNote {
  key: string;
  /** `added` / `removed`: the file came or went; `changed`: present on both sides, other bytes. */
  change: 'added' | 'removed' | 'changed';
  /** The reading on the side the file is on (the final one for `changed`); null when unrecorded. */
  config: EnvConfigCheck | null;
  /** The baseline's hash, for `changed` only. */
  beforeSha256: string | null;
}

/** What {@link diffEnvSnapshots} may be told beyond the two snapshots. */
export interface EnvDiffOptions {
  /**
   * `$HOME` entry names not to count (`options.envCleanIgnoreHomeEntries`).
   * Exact match against the entry's name; applied to the `home-entries` probe
   * only, in both directions. The baseline itself is never edited.
   */
  ignoreHomeEntries?: readonly string[];
  /**
   * How a `.commandmate-demo-vitest-<pid>` entry's pid is looked up (#2954).
   * Injected by tests; defaults to {@link readLivePidCwd}.
   */
  resolvePidCwd?: PidCwdResolver;
  /**
   * Kills recorded in the session-kill ledger (#3993). Only those between the
   * two snapshots' `capturedAt` are considered; omitted means none, which
   * excuses nothing.
   */
  sessionKills?: readonly SessionKillRecord[];
}

export interface EnvCleanDiff {
  status: EnvDiffStatus;
  /** What the baseline excused as the task's own session; see {@link readTaskSession}. */
  taskSession: string | null | undefined;
  probes: EnvProbeDiff[];
}

function toChange(entry: EnvEntry, owner: EnvEntryOwner): EnvChange {
  // A listener's mark goes on its line before the owner, which must stay the
  // line's last token (wait-verify.mjs `envCleanItems`, #4162).
  const mark = describeListenerMarks(entry);
  const detail = mark === null ? entry.detail : [entry.detail, mark].filter(Boolean).join(' ');
  return { key: entry.key, detail, owner };
}

/**
 * The resource config's notes for one `commandmate-entries` comparison (#4406).
 * By exact name only — `resource.yml` or `Resource.yaml` are other files and get
 * no note. Reads nothing: the readings were taken with the snapshots.
 */
/**
 * An entry's reading, checked field by field (#4406 review P3-1). A snapshot is
 * a JSON file and `isEnvSnapshot` does not look inside entries, so a reading
 * with the wrong types is treated as no reading ("not checked") and a field of
 * the wrong type as absent. Never throws; never changes the verdict.
 */
function readConfigCheck(entry: EnvEntry): EnvConfigCheck | null {
  const raw: unknown = entry.config;
  if (typeof raw !== 'object' || raw === null) return null;
  const config = raw as Record<string, unknown>;
  if (config.shape !== 'ok' && config.shape !== 'invalid') return null;
  return {
    shape: config.shape,
    reason: typeof config.reason === 'string' ? limitConfigReason(config.reason) : null,
    sha256:
      typeof config.sha256 === 'string' && /^[0-9a-f]{64}$/.test(config.sha256)
        ? config.sha256
        : null,
    size:
      typeof config.size === 'number' && Number.isSafeInteger(config.size) && config.size >= 0
        ? config.size
        : null,
  };
}

function resourceConfigNotes(before: EnvEntry[], after: EnvEntry[]): ConfigNote[] {
  const was = before.find((entry) => entry.key === RESOURCE_CONFIG_ENTRY_NAME);
  const now = after.find((entry) => entry.key === RESOURCE_CONFIG_ENTRY_NAME);
  const note = (
    change: ConfigNote['change'],
    entry: EnvEntry,
    beforeSha256: string | null
  ): ConfigNote => ({ key: entry.key, change, config: readConfigCheck(entry), beforeSha256 });
  if (!was && now) return [note('added', now, null)];
  if (was && !now) return [note('removed', was, null)];
  if (was && now) {
    const from = readConfigCheck(was)?.sha256 ?? null;
    const to = readConfigCheck(now)?.sha256 ?? null;
    // Only when both sides were read: a baseline from before #4406 has no hash,
    // and saying nothing is what that baseline always got.
    if (from && to && from !== to) return [note('changed', now, from)];
  }
  return [];
}

/**
 * Compare two snapshots probe by probe.
 *
 * A probe is compared only when *both* snapshots answered it. One unavailable
 * side makes that probe `unknown`: the alternative — treating the missing side
 * as an empty set — would report every entry as added or removed, which is worse
 * than useless, and treating it as equal would be the fail-open.
 */
export function diffEnvSnapshots(
  baseline: EnvSnapshot,
  final: EnvSnapshot,
  context: EnvAttributionContext,
  options: EnvDiffOptions = {}
): EnvCleanDiff {
  const taskSession = readTaskSession(baseline);
  const otherServerSessions = readOtherServerSessions(baseline);
  const otherRepositorySessions = readOtherRepositorySessions(baseline);
  const deadDemoVitestEntries = readDeadDemoVitestEntries(baseline);
  const ignoredHomeEntries = new Set(options.ignoreHomeEntries ?? []);
  const resolvePidCwd = options.resolvePidCwd ?? readLivePidCwd;
  const sessionKills = (options.sessionKills ?? []).filter(
    (record) => record.at >= baseline.capturedAt && record.at <= final.capturedAt
  );
  const probes: EnvProbeDiff[] = ENV_PROBE_IDS.map((probeId) => {
    const before = baseline.probes[probeId];
    const after = final.probes[probeId];

    if (!before || before.status !== 'ok') {
      return {
        probeId,
        status: 'unknown' as const,
        reason: `baseline probe unavailable: ${before?.reason ?? 'not recorded'}`,
        added: [],
        ignoredAdded: [],
        taskSessionAdded: [],
        removed: [],
        removedByOtherServer: [],
        removedByOtherRepository: [],
        removedExternal: [],
        removedKillNotExcused: [],
        removedStaleDemoVitest: [],
        ignoredByConfig: [],
        ignoredBuiltIn: [],
        configNotes: [],
        pidNotes: [],
      };
    }
    if (!after || after.status !== 'ok') {
      return {
        probeId,
        status: 'unknown' as const,
        reason: `current probe unavailable: ${after?.reason ?? 'not recorded'}`,
        added: [],
        ignoredAdded: [],
        taskSessionAdded: [],
        removed: [],
        removedByOtherServer: [],
        removedByOtherRepository: [],
        removedExternal: [],
        removedKillNotExcused: [],
        removedStaleDemoVitest: [],
        ignoredByConfig: [],
        ignoredBuiltIn: [],
        configNotes: [],
        pidNotes: [],
      };
    }

    const beforeKeys = new Set(before.entries.map((entry) => entry.key));
    const afterKeys = new Set(after.entries.map((entry) => entry.key));

    // Only `home-entries`, and only by the whole name: the same string under
    // `~/.commandmate` is a different directory and stays counted.
    const isIgnoredByConfig = (entry: EnvEntry): boolean =>
      probeId === 'home-entries' && ignoredHomeEntries.has(entry.key);
    const isIgnoredBuiltIn = (entry: EnvEntry): boolean =>
      probeId === 'home-entries' && isZcompdumpEntry(entry.key);

    const added: EnvChange[] = [];
    const ignoredAdded: EnvChange[] = [];
    const taskSessionAdded: EnvChange[] = [];
    const ignoredByConfig: EnvChange[] = [];
    const ignoredBuiltIn: EnvChange[] = [];
    const pidNotes: string[] = [];
    const unobservable: string[] = [];
    const beforeByKey = new Map(before.entries.map((entry) => [entry.key, entry]));
    for (const entry of after.entries) {
      if (beforeKeys.has(entry.key)) {
        // A key the baseline had: for a listener, the pids it did not record
        // are added processes, judged by their own marks (#4525).
        if (probeId !== 'listeners') continue;
        const delta = addedListenerPids(beforeByKey.get(entry.key)!, entry);
        if (delta.kind === 'entry') {
          const owner = attributeListener(delta.entry, context);
          (owner === 'other' ? ignoredAdded : added).push(toChange(delta.entry, owner));
        } else if (delta.kind === 'old-baseline' && delta.note !== null) {
          pidNotes.push(delta.note);
        } else if (delta.kind === 'unobservable') {
          unobservable.push(`${entry.key} (${delta.why})`);
        }
        continue;
      }
      const owner = attributeEntry(probeId, entry, context, resolvePidCwd);
      if (isIgnoredByConfig(entry)) {
        ignoredByConfig.push(toChange(entry, owner));
        continue;
      }
      if (isIgnoredBuiltIn(entry)) {
        ignoredBuiltIn.push(toChange(entry, owner));
        continue;
      }
      if (probeId === 'tmux-sessions' && taskSession && entry.key === taskSession) {
        // Additions only: a task session that existed at task start and is gone
        // falls through to `removed` below like everything else (#1624).
        taskSessionAdded.push(toChange(entry, owner));
        continue;
      }
      (owner === 'other' ? ignoredAdded : added).push(toChange(entry, owner));
    }

    // An excuse for another server's session presumes the tmux server lived
    // through the task. When nothing from the baseline survived and the task's
    // own session is gone too, the likeliest story is `kill-server` (#1624), and
    // every removal is counted.
    const tmuxServerSurvived =
      probeId === 'tmux-sessions' &&
      after.entries.some(
        (entry) => beforeKeys.has(entry.key) || (taskSession !== null && entry.key === taskSession)
      );

    const removed: EnvChange[] = [];
    const removedByOtherServer: EnvChange[] = [];
    const removedByOtherRepository: EnvChange[] = [];
    const removedExternal: ExternalRemoval[] = [];
    const removedKillNotExcused: ExternalRemoval[] = [];
    const removedStaleDemoVitest: EnvChange[] = [];
    for (const entry of before.entries) {
      if (afterKeys.has(entry.key)) continue;
      const change = toChange(entry, attributeEntry(probeId, entry, context, resolvePidCwd));
      if (isIgnoredByConfig(entry)) {
        ignoredByConfig.push(change);
      } else if (isIgnoredBuiltIn(entry)) {
        ignoredBuiltIn.push(change);
      } else if (
        tmuxServerSurvived &&
        change.owner !== 'self' &&
        otherServerSessions.has(entry.key)
      ) {
        removedByOtherServer.push(change);
      } else if (
        tmuxServerSurvived &&
        change.owner === 'other' &&
        otherRepositorySessions.has(entry.key)
      ) {
        removedByOtherRepository.push(change);
      } else if (probeId === 'tmux-sessions' && tmuxServerSurvived && change.owner === 'other') {
        const killedBy = findExternalKill(entry.key, sessionKills, context, taskSession);
        if (killedBy) {
          removedExternal.push({ ...change, killedBy });
        } else {
          removed.push(change);
          const recorded = findRecordedKill(entry.key, sessionKills);
          if (recorded) removedKillNotExcused.push({ ...change, killedBy: recorded });
        }
      } else if (probeId === 'home-entries' && deadDemoVitestEntries.has(entry.key)) {
        removedStaleDemoVitest.push(change);
      } else {
        removed.push(change);
      }
    }

    const configNotes =
      probeId === 'commandmate-entries' ? resourceConfigNotes(before.entries, after.entries) : [];

    // A measured violation outranks a key whose pids could not be read; that
    // key outranks clean (#4525 M1′: what cannot be observed is not "the same").
    const measured = added.length + removed.length > 0;
    const unobservableWhy =
      unobservable.length > 0
        ? `current listener pids unobservable on a key the baseline had: ${unobservable.join(', ')} — ` +
          'the processes on it cannot be compared with the baseline'
        : null;
    if (measured && unobservableWhy !== null) pidNotes.push(unobservableWhy);
    return {
      probeId,
      status: measured
        ? ('violated' as const)
        : unobservableWhy !== null
          ? ('unknown' as const)
          : ('clean' as const),
      reason: measured ? null : unobservableWhy,
      added,
      ignoredAdded,
      taskSessionAdded,
      removed,
      removedByOtherServer,
      removedByOtherRepository,
      removedExternal,
      removedKillNotExcused,
      removedStaleDemoVitest,
      ignoredByConfig,
      ignoredBuiltIn,
      configNotes,
      pidNotes,
    };
  });

  // A measured violation is a verdict and outranks an unmeasured probe; an
  // unmeasured probe outranks clean. `clean` requires every probe to have been
  // compared and to have matched.
  const status: EnvDiffStatus = probes.some((probe) => probe.status === 'violated')
    ? 'violated'
    : probes.some((probe) => probe.status === 'unknown')
      ? 'unknown'
      : 'clean';

  return { status, taskSession, probes };
}

// =============================================================================
// Reporting
// =============================================================================

/** Violating entries listed per probe before the rest becomes a count. */
export const MAX_REPORTED_ENV_CHANGES = 25;

/**
 * Actionable coda, in the same spirit as SCOPE_ALLOW_GUIDANCE: the change list
 * says what moved but not what to do, and the two directions are genuinely
 * different actions.
 */
export const ENV_CLEAN_GUIDANCE =
  'Anything listed under "+" was started or created during this task and left behind — ' +
  'stop it by PID and remove it. The one exception is a "+" line marked "task session, ' +
  'excused": that is the agent session this delegation itself started, it is not counted, ' +
  'and it must be left running. Anything under "-" existed when the task started and is ' +
  'now gone — it was killed or deleted; restart or restore it. Never stop a process by ' +
  'pattern (`pkill -f`): it takes every process whose command line matches, which is how ' +
  'the production server was stopped in #1739.';

function formatChanges(
  sign: string,
  changes: EnvChange[],
  notes: ConfigNote[] = []
): string[] {
  const listed = changes.slice(0, MAX_REPORTED_ENV_CHANGES);
  const remainder = changes.length - listed.length;
  const noteFor = (key: string) => notes.filter((note) => note.key === key);
  const lines = listed.flatMap((change) => {
    const detail = change.detail ? ` ${change.detail}` : '';
    // The owner stays the line's last token: wait-verify.mjs `envCleanItems`
    // reads the item name as everything before it (#4162), so a note goes on a
    // line of its own instead (#4406).
    return [
      `    ${sign} ${change.key}${detail} [${change.owner}]`,
      ...noteFor(change.key).map(formatConfigNote),
    ];
  });
  if (remainder > 0) lines.push(`    ... and ${remainder} more`);
  // A note whose change fell past the cap is still printed.
  const listedKeys = new Set(listed.map((change) => change.key));
  for (const change of changes) {
    if (!listedKeys.has(change.key)) lines.push(...noteFor(change.key).map(formatConfigNote));
  }
  return lines;
}

const RESOURCE_CONFIG_SUBJECT = "the user's resource config (#4370)";

function describeConfigCheck(config: EnvConfigCheck | null): string {
  if (!config) return 'shape not checked (snapshot predates #4406)';
  const reason = config.reason ? ` (${config.reason})` : '';
  const sha = config.sha256 ? ` sha256=${config.sha256.slice(0, 12)}` : '';
  const size = config.size !== null ? ` size=${config.size}B` : '';
  return `shape=${config.shape}${reason}${sha}${size}`;
}

/**
 * One `    · ` line for a resource config note (#4406). Never a `+` / `-` line,
 * so wait-verify's `envCleanItems` does not read it as an item.
 */
function formatConfigNote(note: ConfigNote): string {
  if (note.change === 'changed') {
    const from = (note.beforeSha256 ?? '').slice(0, 12);
    const to = (note.config?.sha256 ?? '').slice(0, 12);
    return (
      `    · ~ ${note.key} changed during the task (sha256 ${from} → ${to}): ` +
      `${RESOURCE_CONFIG_SUBJECT} — not counted, env-clean compares names only`
    );
  }
  const when = note.change === 'removed' ? 'at task start ' : '';
  return (
    `    · ${note.key}: ${RESOURCE_CONFIG_SUBJECT}, ${when}${describeConfigCheck(note.config)} — ` +
    'counted; adjudicate per docs/orchestrate/exit-codes.md 3-4 (owner check: #4497)'
  );
}

function formatChangedConfigNotes(notes: ConfigNote[]): string[] {
  return notes.filter((note) => note.change === 'changed').map(formatConfigNote);
}

/**
 * The excused task session, listed rather than dropped (#2472): a verdict that
 * silently discounted a session would read exactly like one that never saw it.
 */
function formatTaskSessionChanges(changes: EnvChange[]): string[] {
  return changes.map((change) => {
    const detail = change.detail ? ` ${change.detail}` : '';
    return `    + ${change.key}${detail} [task session, excused]`;
  });
}

/**
 * `home-entries` changes dropped by `options.envCleanIgnoreHomeEntries`, on one
 * line (#2890). Listed rather than dropped for the reason the excused task
 * session is: a verdict that silently discounted an entry would read exactly
 * like one that never saw it.
 */
/** Removals excused as another CommandMate server's sessions (#2627), one line each. */
function formatRemovedByOtherServer(changes: EnvChange[]): string[] {
  return changes.map(
    (change) =>
      `    · - ${change.key} (ignored: another CommandMate server's session, recorded at task start)`
  );
}

/** Removals excused as this server's sessions of another repository (#3043), one line each. */
function formatRemovedByOtherRepository(changes: EnvChange[]): string[] {
  return changes.map(
    (change) =>
      `    · - ${change.key} (ignored: a worktree of another repository on this server, recorded at task start)`
  );
}

/** Sibling sessions stopped by someone else's recorded kill (#3993), one line each. */
function formatRemovedExternal(changes: ExternalRemoval[]): string[] {
  return changes.map(({ key, killedBy }) =>
    `    · - ${key} [external] (not counted: ${describeKill(killedBy)}, not this task)`
  );
}

/** `<api> for <worktree>[ instance <id>] at <ISO> from <caller>` of one recorded kill. */
function describeKill(killedBy: SessionKillRecord): string {
  const target = killedBy.instanceId
    ? `${killedBy.worktreeId} instance ${killedBy.instanceId}`
    : killedBy.worktreeId;
  const caller =
    killedBy.origin === 'browser'
      ? 'the UI'
      : killedBy.origin === 'server'
        ? 'the server'
        : killedBy.origin === 'http'
          ? 'an HTTP request with no caller'
          : killedBy.callerSession
            ? `${killedBy.callerCwd ?? 'an unknown cwd'} in ${killedBy.callerSession}`
            : (killedBy.callerCwd ?? 'an unknown cwd');
  return `${killedBy.api} for ${target} at ${new Date(killedBy.at).toISOString()} from ${caller}`;
}

/** Counted removals whose kill was recorded but does not excuse them (#3993), one line each. */
function formatRemovedKillNotExcused(changes: ExternalRemoval[]): string[] {
  return changes.map(({ key, killedBy }) => {
    const why =
      killedBy.origin === 'browser' || killedBy.origin === 'server'
        ? `a ${killedBy.origin} kill a worker can also cause`
        : 'the caller is not known to be someone else';
    return `    · ${key}: kill recorded but counted (${describeKill(killedBy)}; not excused: ${why})`;
  });
}

/** Removals excused as leftover demo-vitest directories (#3043), one line each. */
function formatRemovedStaleDemoVitest(changes: EnvChange[]): string[] {
  return changes.map(
    (change) =>
      `    · - ${change.key} (ignored: its pid was already dead at task start — a leftover swept by the demo-video tests)`
  );
}

function formatIgnoredByConfig(changes: EnvChange[]): string[] {
  if (changes.length === 0) return [];
  const names = changes.map((change) => change.key).join(', ');
  return [`    ignored (options.envCleanIgnoreHomeEntries): ${names}`];
}

/** Built-in `home-entries` exclusions (zsh compinit cache), on their own line (#3672). */
function formatIgnoredBuiltIn(changes: EnvChange[]): string[] {
  if (changes.length === 0) return [];
  const names = changes.map((change) => change.key).join(', ');
  return [`    ignored (built-in): ${names}`];
}

/**
 * Pids not compared on a baseline key (#4525), one `    · ` line each — never a
 * `+` / `-` line, so wait-verify's `envCleanItems` does not read it as an item.
 */
function formatPidNotes(notes: string[]): string[] {
  return notes.map((note) => `    · ${note}`);
}

/** Additions excused as another worktree's, named on a clean report (#3683). */
function formatIgnoredAttributed(changes: EnvChange[]): string[] {
  if (changes.length === 0) return [];
  const names = changes.map((change) => change.key).join(', ');
  return [`    ignored (attributed to another worktree): ${names}`];
}

/**
 * The header's account of what could be excused, so a report judged against a
 * baseline written before #2472 says why the task's own session was not.
 */
function describeTaskSession(taskSession: string | null | undefined): string {
  if (taskSession === undefined) return 'unrecorded (baseline predates #2472; nothing excused)';
  if (taskSession === null) return 'unresolved (nothing excused)';
  return taskSession;
}

/**
 * The lines of a probe that is not violated: what was excused or noted, never
 * a counted change. Shared by the clean and the unknown branch (#4525).
 */
function formatUncountedLines(probe: EnvProbeDiff): string[] {
  return [
    ...formatTaskSessionChanges(probe.taskSessionAdded),
    ...formatRemovedByOtherServer(probe.removedByOtherServer),
    ...formatRemovedByOtherRepository(probe.removedByOtherRepository),
    ...formatRemovedExternal(probe.removedExternal),
    ...formatRemovedStaleDemoVitest(probe.removedStaleDemoVitest),
    ...formatIgnoredByConfig(probe.ignoredByConfig),
    ...formatIgnoredBuiltIn(probe.ignoredBuiltIn),
    ...formatIgnoredAttributed(probe.ignoredAdded),
    ...formatChangedConfigNotes(probe.configNotes),
    ...formatPidNotes(probe.pidNotes),
  ];
}

/** Render a diff for `log_tail`. */
export function formatEnvCleanReport(diff: EnvCleanDiff): string {
  const lines: string[] = [];
  for (const probe of diff.probes) {
    const label = ENV_PROBE_LABELS[probe.probeId];
    if (probe.status === 'unknown') {
      lines.push(`  ${probe.probeId} UNKNOWN (${label}): ${probe.reason ?? 'no reason recorded'}`);
      // What was compared is still listed (#4525): a listeners probe can be
      // unknown for one key while its other keys were excused or noted.
      lines.push(...formatUncountedLines(probe));
      continue;
    }
    if (probe.status === 'clean') {
      const excused =
        probe.ignoredAdded.length > 0
          ? ` (${probe.ignoredAdded.length} addition(s) attributed to another worktree)`
          : '';
      lines.push(`  ${probe.probeId} clean (${label})${excused}`);
      lines.push(...formatUncountedLines(probe));
      continue;
    }
    lines.push(
      `  ${probe.probeId} VIOLATED (${label}): +${probe.added.length} -${probe.removed.length}`
    );
    lines.push(
      ...formatChanges('+', probe.added, probe.configNotes.filter((n) => n.change === 'added'))
    );
    lines.push(
      ...formatChanges('-', probe.removed, probe.configNotes.filter((n) => n.change === 'removed'))
    );
    lines.push(...formatRemovedKillNotExcused(probe.removedKillNotExcused));
    lines.push(...formatTaskSessionChanges(probe.taskSessionAdded));
    lines.push(...formatRemovedByOtherServer(probe.removedByOtherServer));
    lines.push(...formatRemovedByOtherRepository(probe.removedByOtherRepository));
    lines.push(...formatRemovedExternal(probe.removedExternal));
    lines.push(...formatRemovedStaleDemoVitest(probe.removedStaleDemoVitest));
    lines.push(...formatIgnoredByConfig(probe.ignoredByConfig));
    lines.push(...formatIgnoredBuiltIn(probe.ignoredBuiltIn));
    for (const excused of probe.ignoredAdded) {
      lines.push(`    · ${excused.key} (ignored: belongs to another worktree)`);
    }
    lines.push(...formatChangedConfigNotes(probe.configNotes));
    lines.push(...formatPidNotes(probe.pidNotes));
  }
  return lines.join('\n');
}

// =============================================================================
// Gate evaluation
// =============================================================================

/**
 * Why the gate could not reach a verdict at all, phrased for `log_tail`.
 *
 * Spelled out rather than reduced to "no baseline" because the reader's next
 * question is always "so how do I get one", and the answer — the baseline is
 * recorded when the task is created, and only when the gate is switched on — is
 * not guessable from the failure.
 */
export function envCleanNoBaseline(taskId: string | null, sources: string[]): string {
  const who = taskId ? `task ${taskId}` : 'this run';
  const how = sources.length > 0 ? sources.join(' and ') : 'nothing';
  return (
    `${ENV_CLEAN_GATE_ID}: UNKNOWN — no baseline snapshot exists for ${who}, so nothing can be ` +
    'compared. This is NOT "the environment is unchanged": no measurement was taken. ' +
    'A baseline is recorded when the task is created (`send --contract`) and only while the ' +
    `gate is switched on (currently: ${how}). Switch it on, then re-send the task.` +
    (taskId
      ? ''
      : ' To re-verify this worktree\'s contract task (this run is not attached to a task), run ' +
        '`commandmate verify <worktree> --task <id>`.')
  );
}

export interface EvaluateEnvCleanInput extends EnvAttributionContext {
  /** Task the baseline belongs to; null when the run has no task at all. */
  taskId: string | null;
  /** Baseline recorded at task creation, or null when there is none. */
  baseline: EnvSnapshot | null;
  /** Declarations that switched the gate on, for the no-baseline message. */
  sources: string[];
  /**
   * `options.envCleanIgnoreHomeEntries` from verify.yaml (#2890): `$HOME` entry
   * names the comparison does not count. Passed through to
   * {@link diffEnvSnapshots}; omitted means nothing is ignored.
   */
  ignoreHomeEntries?: readonly string[];
  /** Injected by tests; defaults to {@link readLivePidCwd} (#2954). */
  resolvePidCwd?: PidCwdResolver;
  /**
   * Reads the session-kill ledger for `[since, until]` (#3993). Injected by
   * tests; defaults to {@link readSessionKillRecords} on the machine-wide ledger.
   */
  readSessionKills?: (since: number, until: number) => SessionKillRecord[];
  /** Injected by tests; defaults to probing the real machine. */
  capture?: () => Promise<EnvSnapshot>;
}

/**
 * Judge the machine against the task's baseline.
 *
 * `passed` requires every probe to have been compared and matched. `failed`
 * means a violation was measured. `error` means no verdict could be reached —
 * either there is no baseline or a probe would not answer — and it is
 * deliberately not `skipped`: a skip reads as "there was nothing to judge",
 * which is the sentence this gate must never say about an unmeasured machine.
 */
export async function evaluateEnvClean(input: EvaluateEnvCleanInput): Promise<EnvCleanOutcome> {
  const startedAt = Date.now();
  const done = (
    status: VerificationGateTerminalStatus,
    logTail: string,
    exitCode: number | null
  ): EnvCleanOutcome => ({
    status,
    exitCode,
    startedAt,
    durationMs: Date.now() - startedAt,
    logTail,
  });

  if (!input.baseline) {
    return done('error', envCleanNoBaseline(input.taskId, input.sources), null);
  }

  const capture =
    input.capture ?? (() => captureEnvSnapshot({ worktreeId: input.worktreeId }));

  let final: EnvSnapshot;
  try {
    final = await capture();
  } catch (error) {
    return done(
      'error',
      `${ENV_CLEAN_GATE_ID}: UNKNOWN — the current snapshot could not be taken: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      null
    );
  }

  const readSessionKills = input.readSessionKills ?? ((since, until) => readSessionKillRecords(since, until));
  let sessionKills: SessionKillRecord[];
  try {
    sessionKills = readSessionKills(input.baseline.capturedAt, final.capturedAt);
  } catch {
    // An unreadable ledger excuses nothing; it is not a reason to withhold a verdict.
    sessionKills = [];
  }
  const context: EnvAttributionContext = {
    worktreeId: input.worktreeId,
    worktreePath: input.worktreePath,
    isOtherWorktree: input.isOtherWorktree ?? defaultOtherWorktreeProbe(input.worktreePath),
  };
  const diff = diffEnvSnapshots(input.baseline, final, context, {
    ignoreHomeEntries: input.ignoreHomeEntries,
    resolvePidCwd: input.resolvePidCwd,
    sessionKills,
  });
  const header =
    `${ENV_CLEAN_GATE_ID}: baseline=${new Date(input.baseline.capturedAt).toISOString()} ` +
    `status=${diff.status} task-session=${describeTaskSession(diff.taskSession)}`;
  const report = `${header}\n${formatEnvCleanReport(diff)}`;

  if (diff.status === 'clean') return done('passed', report, 0);
  if (diff.status === 'unknown') {
    return done(
      'error',
      `${report}\nUNKNOWN is not a pass: at least one probe could not be compared, so the ` +
        'environment was not measured.',
      null
    );
  }
  return done('failed', `${report}\n${ENV_CLEAN_GUIDANCE}`, 1);
}
