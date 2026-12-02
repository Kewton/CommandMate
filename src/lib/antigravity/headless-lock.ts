/**
 * The seat of the headless agy run (Issue #4698, design-4698-v4 §2-3・§11; rca-4698-ab §1):
 * the machine lock `agy-headless`, taken without waiting, handed to agy's process group,
 * and the state file beside it.
 *
 * ## The seat is the group (S1・S2)
 *
 * The lock is taken by the CLI without waiting (`acquireMachineLockSync(name, { timeoutMs: 0 })`,
 * the core verify / precheck / merge-pr use). Before agy may run, the CLI hands the lock to
 * the sentry that will `exec` agy — `handOff(pid, pgid)`, the core's D4, the same as the
 * UAT server's (#4288) — so from then on the owner is agy's process group, not the CLI.
 * The core frees a handed-off lock only when the pid AND the group answer ESRCH: a CLI
 * that dies (SIGKILL included) leaves the seat with the group, and the next take recovers
 * it once the group is gone. No record, no clock, no `ps` is read for the seat.
 *
 * A handed-off lock is released by the core's `releaseAsHead` (D5, as run-server.sh's
 * `down`): the holder's own `release()` answers `needs-head` once the recorded pid is not
 * this process. {@link AgyHeadlessSeat.release} does both and answers the result:
 * `released` / `missing` free the seat ({@link seatFreed}); `deferred`, `unknown`, `kept`,
 * `not-head` keep it. A `kept` is always kept (pm-answer-4698-t5-r3 §3 and its 12-02 note, plan A):
 * the core's D5 does not look at the generation when it answers `kept`, and the core has no public
 * question for a generation's end, so another token on the `<lock>` (the beacon) does not show
 * this run's holding ended — whatever it is, the seat is answered kept (36).
 *
 * Known limit: in the rare race where another CLI recovers the seat between the group's ESRCH and
 * this run's release (its take judged this run's holding dead and took it), the run exits 36 even
 * when agy succeeded (its stdout is printed). The seat is then the other CLI's; nothing is wrong
 * with it, only this run's answer is the safe side.
 *
 * The root is `machineLockRootOf(process.env)` only (`CM_VERIFY_LOCK_ROOT`, else
 * `~/.commandmate/locks`): the core picks the generation chain from the environment's
 * root, so a root handed in as an argument would split the two (§11-4).
 *
 * ## The state file (`<root>/agy-headless.state`): the interval only (S6)
 *
 * JSON, epoch ms: `startedAt` and `limitAt` (written before agy may run: start + the
 * longest `--timeout` + the stop's grace), `endedAt` (written once the group was seen
 * gone). Nothing else: a record with another field (an earlier version's `childPid`
 * included), without `startedAt`, or with an end before its start cannot be trusted and
 * is answered as such ({@link readAgyHeadlessState}). "No record" is the NAME's absence
 * only (S3', rca-4698-r2 §2-3): `lstat` ENOENT. A name that is there but is not a regular
 * file read whole — a link (dangling or not), a directory, a FIFO — cannot be trusted.
 * {@link headlessIntervalVerdict} reads it with nothing else: a start without an end is
 * taken as running until `max(limitAt, start + the bound of today)`.
 *
 * ## The clocks (S8)
 *
 * The records and the interval read the wall clock ({@link headlessNow}) and nothing else
 * does; every wait inside a run (the grace, the settle, the time left before agy starts) is
 * measured on the monotonic clock ({@link monotonicNow}). A budget is one
 * {@link monotonicDeadline}: the command's `--timeout` — the server's read, the check right
 * before the line to the sentry, the run, and D5's turn as the queue's head (t7, codex r4 P2-1:
 * the same deadline, not a budget of D5's own). Spent at the release: one attempt that does not
 * wait (nobody ahead: released; a queue ahead: `not-head`, the seat kept). The core's head wait
 * reads the wall clock (its ticket carries wall-clock times for the other waiters, and stays so);
 * the release bounds it from outside on the monotonic clock ({@link releaseAsHeadWithin}).
 *
 * ## Test seams
 *
 * {@link agyHeadlessSeams} is the one place a test shortens the stop's waits or injects a
 * fault (the core's `hooks`, the state write, the clock). The product never sets it.
 *
 * Imports node built-ins and the core by relative path only (the CLI build has no `@/`).
 *
 * @module lib/antigravity/headless-lock
 */

import fs from 'node:fs';
import path from 'node:path';
import * as core from '../verification/machine-lock-sync-core.generated';

/** The machine lock's name. */
export const AGY_HEADLESS_LOCK_NAME = 'agy-headless';

/** After a SIGTERM to the group, how long before a SIGKILL. */
export const AGY_HEADLESS_GRACE_MS = 3_000;

/** After the SIGKILL, how long the group may take to be seen gone before the seat is kept. */
export const AGY_HEADLESS_SETTLE_MS = 5_000;

/** The longest `--timeout` of a headless run (seconds); more is an argument error. */
export const AGY_HEADLESS_MAX_TIMEOUT_SECONDS = 3_600;

/**
 * The longest a run can last, as the interval counts it: the longest `--timeout`, the
 * grace and the settle of the stop. A start without an end is running until then.
 */
export const AGY_HEADLESS_RUN_BOUND_MS =
  AGY_HEADLESS_MAX_TIMEOUT_SECONDS * 1000 + AGY_HEADLESS_GRACE_MS + AGY_HEADLESS_SETTLE_MS;

/** The test seams (see the module's header). */
export interface AgyHeadlessSeams {
  /** The stop's waits; the poll of the group. */
  timing: { graceMs: number; settleMs: number; pollMs: number; headMs?: number };
  /** Handed to the core (`hooks.fault`, `hooks.kill`, …): the take, the release and the stop's observation. */
  coreHooks?: Record<string, unknown>;
  /** Stands in for the state file's write (may throw). */
  writeStateFile?: (file: string, text: string, kind: 'start' | 'end') => void;
  /** Stands in for the clock the records and the interval read. */
  now?: () => number;
  /** Stands in for the monotonic clock of the waits (ms). */
  monotonic?: () => number;
  /** Stands in for `process.kill` of the group's TERM / KILL (may throw). */
  sendSignal?: (target: number, signal: NodeJS.Signals) => void;
  /** Stands in for the core's `releaseAsHead`. */
  releaseAsHead?: (lockPath: string, tokens: string[]) => { result: string };
  /** Told each step of a run (`spawned` with the sentry's pid, `handed-off`, `start-recorded`, `signalled`). */
  onStep?: (step: string, pid?: number) => void;
}

/** The test seams; the product leaves them as they are. */
export const agyHeadlessSeams: AgyHeadlessSeams = {
  timing: { graceMs: AGY_HEADLESS_GRACE_MS, settleMs: AGY_HEADLESS_SETTLE_MS, pollMs: 25 },
};

/** The clock of the records and the interval (the only wall clock read here, S8). */
export function headlessNow(): number {
  return agyHeadlessSeams.now ? agyHeadlessSeams.now() : Date.now();
}

/** The clock of every wait inside a run: monotonic, ms (S8). */
export function monotonicNow(): number {
  return agyHeadlessSeams.monotonic ? agyHeadlessSeams.monotonic() : performance.now();
}

/** A budget on the monotonic clock (S8): what is left of `ms` since `startedAt`. */
export interface MonotonicDeadline {
  /** ms left (0 or less: spent). */
  remainingMs: () => number;
}

/** The one shape of a budget (S8): `ms` from `startedAt` (default: now), on {@link monotonicNow} only. */
export function monotonicDeadline(ms: number, startedAt: number = monotonicNow()): MonotonicDeadline {
  return { remainingMs: () => ms - (monotonicNow() - startedAt) };
}

/** Thrown by the head's sleep once the monotonic budget is spent (it ends the core's wait). */
class HeadBudgetSpent extends Error {}

/**
 * The core's D5 (`releaseAsHead`) with its turn bounded on the monotonic clock (S8, codex r3
 * P2-2): the core is given what is left as its `timeoutMs` and a `sleep` that ends the wait
 * once the budget is spent (the core marks its ticket done on the way out); a `not-head` that
 * came early (the wall clock jumped forward) is tried again while the budget lasts. Nothing of
 * the core is changed: its ticket keeps the wall clock's times the other waiters judge.
 *
 * The budget is `options.deadline`, the command's one deadline (t7, codex r4 P2-1); a release
 * without one (a test's) gets the core's own. Spent: one attempt with `timeoutMs: 0` — the core
 * takes its ticket, answers at once when nobody is ahead, and never sleeps.
 */
export function releaseAsHeadWithin(
  lockPath: string,
  tokens: string[],
  options: { warn: (line: string) => void; hooks?: Record<string, unknown>; deadline?: MonotonicDeadline },
): { result: string } {
  const { deadline, ...coreOptions } = options;
  const budget = deadline ?? monotonicDeadline(agyHeadlessSeams.timing.headMs ?? (core.HEAD_BUDGET_MS as number));
  const sleep = (ms: number): void => {
    const left = budget.remainingMs();
    if (left <= 0) throw new HeadBudgetSpent();
    core.sleepSync(Math.max(1, Math.min(ms, left)));
  };
  for (let attempt = 0; ; attempt += 1) {
    const left = budget.remainingMs();
    if (left <= 0 && attempt > 0) return { result: 'not-head' };
    let answer: { result: string };
    try {
      answer = core.releaseAsHead(lockPath, tokens, { ...coreOptions, timeoutMs: Math.max(0, Math.ceil(left)), sleep }) as { result: string };
    } catch (error) {
      if (error instanceof HeadBudgetSpent) return { result: 'not-head' };
      throw error;
    }
    const rest = budget.remainingMs();
    if (answer.result !== 'not-head' || rest <= 0) return answer;
    core.sleepSync(Math.max(1, Math.min(agyHeadlessSeams.timing.pollMs, rest)));
  }
}

/** What a release answered (the core's words; see the module's header). */
export type AgyHeadlessReleaseResult = 'released' | 'missing' | 'deferred' | 'unknown' | 'kept' | 'not-head' | 'none';

/** Whether a release freed the seat: `released` and `missing` only. */
export function seatFreed(result: AgyHeadlessReleaseResult | null): boolean {
  return result === 'released' || result === 'missing';
}

/** A held seat. */
export interface AgyHeadlessSeat {
  acquired: true;
  /** The acquisition's token (T0). */
  token: string;
  /** `<root>/agy-headless.lock`. */
  path: string;
  /** The core's warnings, handed back (not printed). */
  warnings: string[];
  /** Hand the lock to `pid` and its group `pgid` (the core's D4). */
  handOff: (pid: number, pgid: number) => { ok: boolean; stage?: string };
  /**
   * Release once: the holder's `release()`, then — when it answers `needs-head` (a
   * hand-off was made) — `releaseAsHead` with every token, its turn bounded by `deadline`
   * (the command's, S8; none: the core's own budget). Answers the last result; a call
   * after the first answers the same.
   */
  release: (deadline?: MonotonicDeadline) => AgyHeadlessReleaseResult;
  /** The stage the last hand-off stopped at (the core's: `token`, `tmp`, `mv`, `verify`), or null. */
  handOffStage?: () => string | null;
}

/** The holder of a seat that was not taken, as recorded (the generation's, else the `<lock>`'s). */
export interface AgyHeadlessHolder {
  pid: number | null;
  pgid: number | null;
}

/** A take of the lock: held, or not. */
export type AgyHeadlessLock =
  | AgyHeadlessSeat
  | { acquired: false; heldBy: string | null; holder: AgyHeadlessHolder | null; unknown: boolean; warnings: string[] };

/** The lock root, from the environment only. */
function lockRoot(): string {
  return core.machineLockRootOf(process.env) as string;
}

/** `<root>/agy-headless.state`. */
export function agyHeadlessStatePath(): string {
  return path.join(lockRoot(), `${AGY_HEADLESS_LOCK_NAME}.state`);
}

/** `<root>/agy-headless.lock`. */
export function agyHeadlessLockPath(): string {
  return path.join(lockRoot(), `${AGY_HEADLESS_LOCK_NAME}.lock`);
}

/** The lock's generation chain, where the core records each holder (`<dir>/g<N>/owner.*`). */
export function agyHeadlessGenPath(): string {
  const chosen = core.resolveGenDir(agyHeadlessLockPath(), process.env) as { genDir?: string };
  return chosen.genDir ?? path.join(lockRoot(), `${AGY_HEADLESS_LOCK_NAME}.gen`);
}

const recordedNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);

/** The recorded holder (read only; null when nothing can be read). */
function recordedHolder(lockPath: string): AgyHeadlessHolder | null {
  try {
    const record = core.readHolder(lockPath) as { pid?: unknown; pgid?: unknown } | null;
    return record ? { pid: recordedNumber(record.pid), pgid: recordedNumber(record.pgid) } : null;
  } catch {
    return null;
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Take `agy-headless` without waiting. Arguments are not read: the root is the
 * environment's. The core's warnings are handed back, so the caller's first stderr line
 * stays its own.
 */
export function acquireAgyHeadlessLock(): AgyHeadlessLock {
  const warnings: string[] = [];
  const warn = (line: string): void => {
    warnings.push(line);
  };
  const hooks = agyHeadlessSeams.coreHooks;
  const result = core.acquireMachineLockSync(AGY_HEADLESS_LOCK_NAME, {
    root: lockRoot(),
    timeoutMs: 0,
    warn,
    ...(hooks ? { hooks } : {}),
  }) as {
    acquired: boolean;
    heldBy: string | null;
    unknown?: unknown;
    token?: string;
    path: string;
    release: () => string;
    handOff: (pid: number, pgid: number) => { ok: boolean; token?: string; stage?: string };
  };
  if (!result.acquired) {
    return {
      acquired: false,
      heldBy: result.heldBy ?? null,
      holder: result.unknown !== undefined ? null : recordedHolder(result.path),
      unknown: result.unknown !== undefined,
      warnings,
    };
  }
  const token = result.token ?? '';
  const handed: string[] = [];
  let outcome: AgyHeadlessReleaseResult | null = null;
  let stage: string | null = null;
  return {
    acquired: true,
    token,
    path: result.path,
    warnings,
    handOff: (pid, pgid) => {
      const answer = result.handOff(pid, pgid);
      if (answer.token && !handed.includes(answer.token)) handed.push(answer.token);
      stage = answer.ok === true ? null : (answer.stage ?? 'unknown');
      return { ok: answer.ok === true, stage: answer.stage };
    },
    handOffStage: () => stage,
    release: (deadline) => {
      if (outcome !== null) return outcome;
      let first: string;
      try {
        first = result.release();
      } catch (error) {
        warn(`agy-headless release failed: ${errorText(error)}`);
        outcome = 'unknown';
        return outcome;
      }
      if (first !== 'needs-head') {
        outcome = first as AgyHeadlessReleaseResult;
        return outcome;
      }
      const tokens = [token, ...handed];
      try {
        const head = agyHeadlessSeams.releaseAsHead
          ? agyHeadlessSeams.releaseAsHead(result.path, tokens)
          : releaseAsHeadWithin(result.path, tokens, { warn, ...(hooks ? { hooks } : {}), ...(deadline ? { deadline } : {}) });
        // pm §3 (plan A): a `kept` stays kept — never read as another CLI's take
        outcome = head.result as AgyHeadlessReleaseResult;
      } catch (error) {
        warn(`agy-headless release as the head failed: ${errorText(error)}`);
        outcome = 'unknown';
      }
      return outcome;
    },
  };
}

// ---------------------------------------------------------------------------
// The state file
// ---------------------------------------------------------------------------

/** The record of the state file. */
export interface AgyHeadlessState {
  startedAt: number;
  /** start + {@link AGY_HEADLESS_RUN_BOUND_MS} when it was written. */
  limitAt?: number;
  endedAt?: number;
  /**
   * `true` only with `endedAt`: the run ended without the line to the sentry written — its
   * deadline ran out right before it (t7, codex r4 P2-2), agy ran 0 times. Such an end does not
   * start the interval.
   */
  notStarted?: true;
}

/** What the state file says. */
export type AgyHeadlessStateRead =
  | { kind: 'none' }
  | { kind: 'record'; state: AgyHeadlessState; text: string }
  | { kind: 'unreadable'; reason: string };

const STATE_FIELDS = ['startedAt', 'limitAt', 'endedAt'] as const;
/** The fields of the record an earlier version wrote (the agy it started, by pid). */
const LEGACY_FIELDS = ['childPid', 'childStartedAt'];
/** A limit further than this past its start is not one this CLI wrote. */
const MOST_LIMIT_MS = 24 * 3_600_000;

/** What a name that is not a regular file is, for the reason. */
function kindOf(stat: fs.Stats): string {
  if (stat.isSymbolicLink()) return 'a symbolic link';
  if (stat.isDirectory()) return 'a directory';
  if (stat.isFIFO()) return 'a FIFO';
  if (stat.isSocket()) return 'a socket';
  return 'a device or another kind of file';
}

/**
 * Read the state file (S3'). "No record" is the name's absence only (`lstat` ENOENT). A name
 * that is not a regular file, a file that changed between the `lstat` and the open, and any
 * other failure are unreadable; so is anything that is not a whole record. Opened with
 * `O_NOFOLLOW | O_NONBLOCK`: a link is not followed, a FIFO does not hold the read.
 */
export function readAgyHeadlessState(): AgyHeadlessStateRead {
  const file = agyHeadlessStatePath();
  let named: fs.Stats;
  try {
    named = fs.lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'none' };
    return { kind: 'unreadable', reason: `cannot read it (${code ?? 'unknown error'})` };
  }
  if (!named.isFile()) return { kind: 'unreadable', reason: `it is not a regular file (${kindOf(named)})` };
  let text: string;
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
      return { kind: 'unreadable', reason: 'it changed while it was read' };
    }
    text = fs.readFileSync(fd, 'utf8');
  } catch (error) {
    return { kind: 'unreadable', reason: `cannot read it (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})` };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // closed already
      }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable', reason: 'it is not JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'unreadable', reason: 'it is not a JSON object' };
  }
  const record = parsed as Record<string, unknown>;
  const legacy = Object.keys(record).filter((key) => LEGACY_FIELDS.includes(key));
  if (legacy.length > 0) {
    return {
      kind: 'unreadable',
      reason: `an earlier version wrote it (${legacy.join(', ')}): whether that run's agy is still running cannot be told from it`,
    };
  }
  const unknownKey = Object.keys(record).find((key) => !(STATE_FIELDS as readonly string[]).includes(key) && key !== 'notStarted');
  if (unknownKey !== undefined) return { kind: 'unreadable', reason: `it has a field this version does not write (${unknownKey})` };
  const values: Partial<Record<(typeof STATE_FIELDS)[number], number>> = {};
  for (const field of STATE_FIELDS) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      return { kind: 'unreadable', reason: `${field} is not a time` };
    }
    values[field] = value;
  }
  if (values.startedAt === undefined) return { kind: 'unreadable', reason: 'it has no startedAt' };
  const state: AgyHeadlessState = { startedAt: values.startedAt };
  if (values.limitAt !== undefined) {
    if (values.limitAt < values.startedAt || values.limitAt - values.startedAt > MOST_LIMIT_MS) {
      return { kind: 'unreadable', reason: 'its limitAt is not a limit of that start' };
    }
    state.limitAt = values.limitAt;
  }
  if (values.endedAt !== undefined) {
    if (values.endedAt < values.startedAt) return { kind: 'unreadable', reason: 'it ends before it starts' };
    state.endedAt = values.endedAt;
  }
  if (record.notStarted !== undefined) {
    if (record.notStarted !== true || state.endedAt === undefined) return { kind: 'unreadable', reason: 'its notStarted is not the mark of an end' };
    state.notStarted = true;
  }
  return { kind: 'record', state, text };
}

/** Write the state file whole (a temporary file renamed over it). Throws on a failure. */
export function writeAgyHeadlessState(state: AgyHeadlessState, kind: 'start' | 'end'): void {
  const file = agyHeadlessStatePath();
  const text = `${JSON.stringify(state)}\n`;
  if (agyHeadlessSeams.writeStateFile) {
    agyHeadlessSeams.writeStateFile(file, text, kind);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** {@link writeAgyHeadlessState}, answering the failure (null when written). */
export function tryWriteAgyHeadlessState(state: AgyHeadlessState, kind: 'start' | 'end'): string | null {
  try {
    writeAgyHeadlessState(state, kind);
    return null;
  } catch (error) {
    return errorText(error);
  }
}

/** The interval's verdict, from the state file and the clock only (S6). */
export type HeadlessIntervalVerdict =
  | { kind: 'clear' }
  /** The record cannot be trusted: a person removes it. */
  | { kind: 'broken'; reason: string }
  /** A recorded time is ahead of the clock; `human` when it is more than the interval ahead. */
  | { kind: 'future'; aheadMs: number; human: boolean }
  /** A start without an end: taken as running until `until`, then the interval. */
  | { kind: 'open'; startedAt: number; until: number }
  /** The last run ended less than the interval ago. */
  | { kind: 'cooldown'; sinceMs: number; waitMs: number };

/** Judge the interval (pure). */
export function headlessIntervalVerdict(read: AgyHeadlessStateRead, now: number, minIntervalMs: number): HeadlessIntervalVerdict {
  if (read.kind === 'unreadable') return { kind: 'broken', reason: read.reason };
  if (read.kind === 'none') return { kind: 'clear' };
  const { startedAt, endedAt, limitAt } = read.state;
  const recorded = Math.max(startedAt, endedAt ?? startedAt);
  if (recorded > now) {
    const aheadMs = recorded - now;
    return { kind: 'future', aheadMs, human: aheadMs > minIntervalMs };
  }
  // t7 (codex r4 P2-2): an end with the line never written ran nothing; the interval it would start is not one
  if (read.state.notStarted === true) return { kind: 'clear' };
  if (endedAt === undefined) {
    const until = Math.max(limitAt ?? 0, startedAt + AGY_HEADLESS_RUN_BOUND_MS);
    if (now < until + minIntervalMs) return { kind: 'open', startedAt, until };
    return { kind: 'clear' };
  }
  const sinceMs = now - recorded;
  if (sinceMs < minIntervalMs) return { kind: 'cooldown', sinceMs, waitMs: minIntervalMs - sinceMs };
  return { kind: 'clear' };
}

/** What a run tells the seat (built by {@link headlessSeatPort}). */
export interface AgyHeadlessSeatPort {
  /** Hand the lock to the sentry's group; true when it holds. */
  handOff: (pid: number, pgid: number) => boolean;
  /** The stage the hand-off stopped at, when it did not hold (`tmp`: the `<lock>` was not rewritten). */
  handOffStage?: () => string | null;
  /** Write the start (`startedAt`, `limitAt`); null when written, else why not. */
  recordStart: () => string | null;
  /** Write the end (`notStarted`: the line to the sentry was surely not written); null when written, else why not. */
  recordEnd: (notStarted?: boolean) => string | null;
  /** Release the seat once. */
  release: () => AgyHeadlessReleaseResult;
}

/**
 * The port of a held seat for one run starting at `startedAt`; `deadline` (the command's, S8)
 * bounds the release's turn as the queue's head.
 */
export function headlessSeatPort(seat: AgyHeadlessSeat, startedAt: number, deadline?: MonotonicDeadline): AgyHeadlessSeatPort {
  const limitAt = startedAt + AGY_HEADLESS_RUN_BOUND_MS;
  return {
    handOff: (pid, pgid) => seat.handOff(pid, pgid).ok,
    handOffStage: () => seat.handOffStage?.() ?? null,
    recordStart: () => tryWriteAgyHeadlessState({ startedAt, limitAt }, 'start'),
    recordEnd: (notStarted) =>
      tryWriteAgyHeadlessState({ startedAt, limitAt, endedAt: Math.max(headlessNow(), startedAt), ...(notStarted === true ? { notStarted: true as const } : {}) }, 'end'),
    release: () => seat.release(deadline),
  };
}

// ---------------------------------------------------------------------------
// The file system checks of the run
// ---------------------------------------------------------------------------

/** Whether `dir` is a directory here (the worktree path the server answered). */
export function isDirectoryHere(dir: string): boolean {
  try {
    return path.isAbsolute(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The executable `command` names on `pathValue` (the child's PATH), as the spawn before the
 * sentry found it (libuv's `execvp` in the child, after its `chdir` to `cwd`; codex r2 P3-2):
 * the first regular file the user may execute; null when there is none. A relative entry is
 * taken from `cwd` (the worktree), an empty one is `cwd` itself. The answer is absolute.
 */
export function resolveOnPath(command: string, pathValue: string | undefined, cwd: string): string | null {
  for (const entry of (pathValue ?? '').split(path.delimiter)) {
    const dir = path.resolve(cwd, entry === '' ? '.' : entry);
    const candidate = path.join(dir, command);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return null;
}
