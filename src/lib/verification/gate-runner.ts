/**
 * Verification gate execution engine (Issue #1543, Phase 1-3).
 *
 * Runs the gates declared in `.commandmate/verify.yaml` inside a worktree and
 * records every verdict in `verification_runs` / `verification_gate_results`,
 * so "the agent said it was done" and "the work passes the repository's own
 * checks" stop being the same claim.
 *
 * Promoted from the Phase 0 shell runner
 * (`.claude/skills/cmate-verify/scripts/verify-run.sh`), which established the
 * two disciplines this module exists to preserve:
 *
 *   1. The verdict is the process exit code, read directly. Nothing is piped:
 *      `cmd | grep` reports grep's status, so a failing gate reads as a pass.
 *   2. A failing gate does not end the run. All gates execute so one report
 *      lists every problem instead of revealing them one round-trip at a time.
 *
 * Server-only: spawns processes and reads the filesystem.
 *
 * @module lib/verification/gate-runner
 */

import { isArchivedWorktreeId } from '@/lib/db/migrations/worktree-archive';
import { spawn } from 'child_process';
import { realpathSync } from 'fs';
import type Database from 'better-sqlite3';
import { getDbInstance } from '@/lib/db/db-instance';
import {
  createGateResult,
  createVerificationRun,
  finishGateResult,
  finishVerificationRun,
  // Issue #2043: resolve whether the instance this run names is an opencode one.
  getAgentInstances,
  getRunningVerificationRun,
  getTask,
  // Issue #2000: read back to name the failing gates in the notification body.
  getVerificationRun,
  listTasks,
  type Task,
  type VerificationGateSource,
  type VerificationGateTerminalStatus,
  type VerificationRunTerminalStatus,
  type VerificationTrigger,
} from '@/lib/db';
// Past the barrel, as `agent-event-service` does for `getActiveTaskForInstance`:
// this selector exists for the verification runner alone and re-exporting it
// would invite the callers that must keep using `getActiveTask` (Auto-Yes,
// prompt events) to reach for the wider set by accident.
import { getVerifiableTask } from '@/lib/db/tasks-db';
// Past the barrel, like `getVerifiableTask`: only the runner's close retry (Issue #4494) needs to
// tell a row that is gone from a write that failed.
import { VerificationRunNotFoundError } from '@/lib/db/verification-db';
import { resolveDefaultBranchName } from '@/lib/git/git-default-branch';
import { createLogger } from '@/lib/logger';
import { UAT_DEDICATED_USER_ENV_VAR, UAT_ISOLATION_ENV_VAR } from '@/config/uat-isolation';
// Issue #2000: deep path, not the `@/lib/push` barrel — several suites replace
// that barrel with a stub declaring only `notifyPushSubscribers`, and a call
// reached through it would be `undefined` in exactly those tests.
import { notifyVerificationFailurePush } from '@/lib/push/failure-push-notifier';
import {
  contractGateDefinitions,
  resolveContractGateIds,
  resolveRequireCommit,
  type RequireCommitDecision,
} from '@/lib/tasks/contract-message';
import type { TaskEvent } from '@/lib/tasks/task-state-machine';
import { applyTaskEvent } from '@/lib/tasks/task-transition-service';
import {
  evaluateEnvClean,
  resolveRequireEnvClean,
  type RequireEnvCleanDecision,
} from './env-clean-gate';
import { loadEnvSnapshot, type EnvSnapshot } from './env-snapshot';
import {
  acquireMachineLock,
  machineLockPath,
  resolveMachineLockRoot,
  type MachineLockResult,
} from './machine-lock';
import { resolveWorktreeIndex } from './worktree-index';
// Issue #2062: the two skip logs the Web UI has to read back live beside the
// exit-code table the pane prints, so the producer and the reader are one string.
import {
  CANCELLED_SKIP_LOG,
  PRIMARY_CHECKOUT_SKIP_LOG,
  WORK_EVIDENCE_SKIP_LOG,
} from './run-verdict-vocabulary';
import {
  collectBranchCommitChanges,
  CONTRACT_DIR_PREFIX,
  evaluateScope,
  isContractPath,
  isGitTimeoutLog,
  isSkillInstalledUntrackedEntry,
  parsePorcelainStatusEntries,
  scopeSkipDetachedContract,
} from './scope-gate';
import { collectSkillReceiptOwnedPaths } from '@/lib/skills/receipt-owned-paths';
import { isAgentStateUntrackedEntry } from '@/lib/skills/agent-state-paths';
import {
  ENV_CLEAN_GATE_ID,
  loadVerifyConfig,
  mutexWaitBudgetSec,
  SCOPE_GATE_ID,
  VERIFY_CONFIG_RELATIVE_PATH,
  VerifyConfigError,
  WORK_EVIDENCE_GATE_ID,
  type VerifyConfig,
  type VerifyGate,
} from './verify-config';
// Issue #2043: the second work-evidence witness. opencode-only by construction
// -- it answers null for every other tool -- so this import adds no behaviour
// to any run that is not judging an opencode instance.
import { opencodeWorkEvidenceFileCount } from '@/lib/hooks/sources/opencode/diff';
import { OPENCODE_CLI_TOOL_ID } from '@/lib/hooks/sources/opencode/tool-id';

const logger = createLogger('lib/verification/gate-runner');

/**
 * Built-in gates. Defined in verify-config (where RESERVED_GATE_IDS keeps a
 * verify.yaml from shadowing them) and re-exported here, which is where callers
 * have always imported them from.
 */
export { WORK_EVIDENCE_GATE_ID, SCOPE_GATE_ID, ENV_CLEAN_GATE_ID };

/**
 * Pseudo-gate used to carry a config-load failure into the run record.
 *
 * `verification_runs` has no message column, so without this row a run that
 * died on a missing or malformed verify.yaml would be an `error` status with
 * no stated cause — the caller would have to guess. It is only ever written on
 * the path where zero real gates run, so it cannot collide with a user gate.
 */
export const CONFIG_GATE_ID = 'config';

/**
 * What the built-in gates record in `command`.
 *
 * Neither runs a shell command, but the column is what a reader consults to see
 * what a gate did, so it names the plumbing instead of being left null.
 */
const WORK_EVIDENCE_GATE_COMMAND =
  'git merge-base / rev-list / status --porcelain (excluding contract files)';
const SCOPE_GATE_COMMAND = 'git diff --name-only / status --porcelain × contract scope';
const ENV_CLEAN_GATE_COMMAND =
  'lsof -iTCP -sTCP:LISTEN / tmux list-sessions / $HOME / ~/.commandmate × task-start snapshot';

/**
 * Concurrent runs allowed process-wide.
 *
 * Gates are whole test suites and builds; letting every worktree start one at
 * once turns a verification request into a fork bomb on a developer laptop.
 * Excess runs queue rather than fail: the run row already exists and its
 * caller has the id, so a queued run is honest about what will happen.
 *
 * A bound on gates *executing*, not on runs open: a run waiting for a gate's
 * `mutex` gives its slot back for the wait (Issue #3884, see RunSlot).
 */
export const MAX_CONCURRENT_VERIFICATIONS = 2;

/** Grace period between SIGTERM and SIGKILL for a gate that overran. */
const SIGKILL_GRACE_MS = 5000;

/**
 * How long after the SIGKILL a killed gate may keep its pipes open before the runner closes the
 * gate anyway (Issue #4463, the minimal part of #4494). The pipes stay open until the descendants
 * close them: that `close` is the sign they are gone (see {@link ORPHAN_MUTEX_HOLD_MS}).
 *
 * The kill reaches the gate's process group only. A descendant that moved to a group of its own
 * (setsid, a `detached` child) and inherited stdout keeps the pipe open, so `close` never came and
 * the run stayed `running` while the server lived on — wait-verify could not tell it from a long
 * gate. The grace runs only after a kill, so it never ends a live gate before its timeoutSec.
 */
const PIPE_RELEASE_GRACE_MS = 2000;

/** The run a command gate belongs to, named in what the runner records about it (Issue #4463). */
interface GateOwner {
  runId: number;
  worktreeId: string;
}

/** Gates not run after a gate whose descendants outlived the kill (Issue #4463). */
const ORPHAN_REMAINDER_LOG =
  'skipped: an earlier gate left processes running after its kill, so the run reached no verdict.';

/** Gates not run after the scope gate's git never returned (Issue #4463). */
const SCOPE_GIT_TIMEOUT_REMAINDER_LOG =
  'skipped: the scope gate\'s git did not return, so the run reached no verdict.';

/** The log line of a gate closed because its pipes outlived the kill (Issue #4463). */
const PIPES_HELD_LOG =
  '[gate output pipes still held after the kill: a descendant outlived it holding them, so no ' +
  'verdict (the run closes as error) and the gate\'s mutex is held until those pipes close ' +
  '(a descendant that escaped without the pipes is not tracked, #4494)]';

/**
 * How long a gate whose descendants outlived the kill keeps its mutex after the gate closed, at
 * most (Issue #4463, review 2 P2). The next gate on the same mutex must not start beside them
 * (a port, a database, a build directory), so the lock is held until their pipes close; past this
 * the release is recorded and the lock handed on, so a descendant that never ends cannot hold a
 * machine-wide resource for ever.
 */
export const ORPHAN_MUTEX_HOLD_MS = 1_800_000;
let orphanMutexHoldMs = ORPHAN_MUTEX_HOLD_MS;

/** Tests only: shorten the hold limit (no argument restores the default). */
export function setOrphanMutexHoldMsForTests(ms?: number): void {
  orphanMutexHoldMs = ms ?? ORPHAN_MUTEX_HOLD_MS;
}

/**
 * The time limit of one git plumbing call of the runner (Issue #4463, the minimal part of #4494).
 * A git that never returns (a lock, a hung credential helper, a network filesystem) used to keep
 * the run `running` for as long as the server lived. The calls are local plumbing that answers in
 * well under a second, so the limit only ever ends a call that is not coming back.
 */
export const RUN_GIT_TIMEOUT_MS = 120_000;
let runGitTimeoutMs = RUN_GIT_TIMEOUT_MS;

/** Tests only: shorten runGit's limit (no argument restores the default). */
export function setRunGitTimeoutMsForTests(ms?: number): void {
  runGitTimeoutMs = ms ?? RUN_GIT_TIMEOUT_MS;
}

/**
 * Per-worktree environment every command gate is given (Issue #1771).
 *
 * `CM_WORKTREE_INDEX` is what lets a repository write
 * `E2E_PORT=$((60400+CM_WORKTREE_INDEX))` and stop N parallel worktrees from
 * fighting over one port — removing the collision instead of serializing around
 * it, which is the only option that keeps the parallelism. `CM_WORKTREE_ID` is
 * for everything a number cannot name: a container name, a database prefix, a
 * log directory.
 */
export const WORKTREE_ID_ENV = 'CM_WORKTREE_ID';
export const WORKTREE_INDEX_ENV = 'CM_WORKTREE_INDEX';

/**
 * Marker line carrying a mutexed gate's wait into `log_tail` (Issue #1771).
 *
 * `verification_gate_results` has no column for the wait, and it must not be
 * folded into `duration_ms`: the duration is what the gate's own command took,
 * and adding another run's queueing to it corrupts the number every timeout
 * budget and every "this gate got slower" judgement is made from. The log tail
 * is the same channel work-evidence's counts and the scope gate's evidence
 * already travel on (`src/cli/commands/verify.ts:60-99`).
 *
 * Mirrored by `MUTEX_LOG_PREFIX` in `src/cli/utils/verify-runner.ts`, which
 * cannot import this module — `tsconfig.cli.json` compiles `src/cli/**` alone.
 */
export const MUTEX_LOG_PREFIX = '[mutex]';

/**
 * First line of a gate that never ran because the lock stayed held.
 *
 * Deliberately not `timeout`: the gate's command was never started, so there is
 * nothing to say it ran long. Deliberately not `failed` either — the whole point
 * of Issue #1771 is that a resource conflict and a broken change must stop
 * reading the same. `skipped` aggregates the run to `error` (exit 99), which is
 * "no verdict was reached", not "the work is bad".
 */
export const MUTEX_WAIT_SKIP_REASON = 'reason=mutex-wait';

/**
 * Marker line carrying a retried gate's two runs into `log_tail` (Issue #1772).
 *
 * `verification_gate_results` stores one status, one exit code and one duration
 * per gate, and a DB migration was out of scope for #1772, so the second run's
 * numbers travel the same way #1771's wait does: a line-anchored, machine
 * readable first line the CLI reads back.
 *
 * Written whenever a retry actually ran — for `outcome=fail` too, not only for
 * `outcome=flaky`. A gate that failed twice is evidence *against* flakiness,
 * and a flake advisor mining history needs both halves of that ratio; a marker
 * present only on the flaky half would make every retried gate look flaky.
 *
 * Mirrored by `FLAKY_LOG_PREFIX` in `src/cli/utils/verify-runner.ts`, which
 * cannot import this module — `tsconfig.cli.json` compiles `src/cli/**` alone.
 */
export const FLAKY_LOG_PREFIX = '[flaky]';

/**
 * Marker line carrying a command gate's waits and its execution, apart, into
 * `log_tail` (Issue #3884).
 *
 * `[timing] queue=<s> mutex=<s> run=<s>`: `queue` is the time the run waited
 * for a {@link MAX_CONCURRENT_VERIFICATIONS} slot before and during this gate
 * (the first command gate also carries the run's initial queue), `mutex` the
 * time it waited for the gate's machine-wide lock, and `run` the gate's own
 * command — `duration_ms`, which still never includes either wait (#1771).
 * Three numbers because "this run took 40 minutes" has three different fixes:
 * fewer runs at once, fewer heavy gates, or a faster suite.
 *
 * The last line, so the first line keeps meaning what it meant (the skip
 * reason a reader of a `skipped` gate takes, the `[mutex]` / `[flaky]` marker
 * the CLI reads). Written only for a gate that has a `mutex` or that waited for
 * a slot: a gate that did neither has no wait to report, and its log stays
 * byte-identical to before the marker existed. Travels on `log_tail` like
 * `waited=` does, so it reaches `verify --json` and `verify show` without a
 * migration; the history listing, which carries no log, reads this one line
 * into numbers (verification-db.ts parseGateTiming, the `timing` of a gate
 * summary — keep the two formats in step).
 */
export const TIMING_LOG_PREFIX = '[timing]';

/** The waits one command gate accumulated across its attempts (Issue #3884). */
interface GateWaits {
  queueMs: number;
  mutexMs: number;
}

function timingMarker(waits: GateWaits, runMs: number): string {
  return (
    `${TIMING_LOG_PREFIX} queue=${formatSeconds(waits.queueMs)} ` +
    `mutex=${formatSeconds(waits.mutexMs)} run=${formatSeconds(runMs)}`
  );
}

/**
 * What a retried gate's two runs amounted to.
 *
 * `flaky` = failed then passed. `fail` = failed twice; the gate is FAIL and
 * always was, the marker only records that the second opinion agreed.
 */
export type FlakyOutcome = 'flaky' | 'fail';

/**
 * Runs a gate is allowed. Not derived from `retryOnFail` at the call site: the
 * marker states the number so a reader of stored history never has to look up
 * the verify.yaml that was in effect months ago.
 */
const RETRY_TOTAL_RUNS = 2;

/**
 * Separator between the two runs' outputs inside the composed log tail.
 *
 * Both are kept. Keeping only one makes the single question this feature exists
 * to answer — *what differed between the two runs* — unanswerable from the
 * record. `maxLogTailBytes` is applied per run, because it caps what one gate
 * command may contribute and there were two commands.
 */
function flakyRunHeader(index: number, outcome: GateOutcome): string {
  return (
    `--- ${FLAKY_LOG_PREFIX} run ${index}/${RETRY_TOTAL_RUNS}: ${outcome.status} ` +
    `exit=${formatExit(outcome.exitCode)} duration=${formatSeconds(outcome.durationMs)} ---`
  );
}

/** One decimal second, the spelling both `waited=` and `duration=` use. */
function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** `exit_code` is null for a gate killed by a signal; say so rather than lie. */
function formatExit(exitCode: number | null): string {
  return exitCode === null ? 'n/a' : String(exitCode);
}

export interface RunVerificationInput {
  worktreeId: string;
  /** Absolute path the gates execute in. */
  worktreePath: string;
  instanceId?: string;
  /**
   * Task the run belongs to. Omitted means "resolve the worktree's own task"
   * (#1545), which is what lets a caller verify against a contract without
   * knowing a task exists. Naming one is stronger than that fallback: it
   * survives the agent closing its own task mid-flight (#1620).
   */
  taskId?: string;
  trigger: VerificationTrigger;
  /**
   * Gate ids to run. Omitted falls back to the resolved task's contract
   * `verify.gates`, and then to work-evidence plus every verify.yaml gate.
   */
  gateIds?: string[];
}

/** A run is already in flight for this worktree. Surfaces as HTTP 409. */
export class VerificationConflictError extends Error {
  readonly worktreeId: string;
  readonly runningRunId: number;

  constructor(worktreeId: string, runningRunId: number) {
    super(`Verification run ${runningRunId} is already running for worktree '${worktreeId}'`);
    this.name = 'VerificationConflictError';
    this.worktreeId = worktreeId;
    this.runningRunId = runningRunId;
  }
}

interface GateOutcome {
  status: VerificationGateTerminalStatus;
  exitCode: number | null;
  /**
   * Epoch ms at which execution began (Issue #1625).
   *
   * Carried out of the evaluator rather than re-read when the row is written:
   * `durationMs` is measured from this exact clock reading, so the pair is an
   * interval. Taking a second reading at write time is what made the stored
   * timestamps describe the database write instead of the gate.
   */
  startedAt: number;
  durationMs: number;
  logTail: string | null;
  /**
   * Issue #4463: the gate reached no verdict and the run must close `error` (exit 99) — a git call
   * that never returned, or descendants that outlived the kill and could not be confirmed gone.
   * Not stored; read by executeRun.
   */
  noVerdict?: boolean;
  /**
   * Issue #4463: settles once the descendants that kept the gate's pipes open after the kill are
   * gone (`true`), or the hold limit passed (`false`). Its mutex is held until then.
   */
  drained?: Promise<boolean>;
}

/**
 * A gate that did not execute (Issue #1625).
 *
 * `started_at` is NOT NULL in the schema and a null `finished_at` already means
 * "still open", so there is no way to spell "no interval" — a zero-length
 * window at the instant the decision was made is recorded instead. It is also
 * the truth: nothing ran, and `duration_ms` has always said 0 for these rows.
 */
function notRun(logTail: string): GateOutcome {
  return {
    status: 'skipped',
    exitCode: null,
    startedAt: Date.now(),
    durationMs: 0,
    logTail,
  };
}

// =============================================================================
// Concurrency
// =============================================================================

let activeVerifications = 0;
const slotWaiters: Array<() => void> = [];

/**
 * @param priority queue ahead of every run still waiting to start (Issue #3884).
 *        Used by a run that gave its slot back while it waited for a gate's
 *        `mutex` and now holds that machine-wide lock: every second it spends
 *        here is a second the lock is held with nothing running under it.
 */
function acquireSlot(priority = false, cancellation?: RunCancellation): Promise<boolean> {
  if (activeVerifications < MAX_CONCURRENT_VERIFICATIONS) {
    activeVerifications += 1;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let unregister = (): void => {};
    const grant = (): void => {
      settled = true;
      unregister();
      resolve(true);
    };
    if (priority) slotWaiters.unshift(grant);
    else slotWaiters.push(grant);
    // Issue #3884 N3: a cancelled wait leaves the queue instead of waiting for
    // whatever the other slots are executing. Leaving takes nothing, so there
    // is nothing to hand back.
    if (cancellation) {
      unregister = cancellation.register(() => {
        if (settled) return;
        settled = true;
        const at = slotWaiters.indexOf(grant);
        if (at >= 0) slotWaiters.splice(at, 1);
        resolve(false);
      });
    }
  });
}

function releaseSlot(): void {
  const next = slotWaiters.shift();
  if (next) {
    // Hand the slot straight over instead of decrementing and re-incrementing:
    // a gap between the two would let a third run slip past the limit.
    next();
    return;
  }
  activeVerifications -= 1;
}

/**
 * One run's hold on a {@link MAX_CONCURRENT_VERIFICATIONS} slot (Issue #3884 H-11).
 *
 * The slot bounds what *executes*, not what waits. A run used to take its slot
 * up front and keep it while a gate queued for its `mutex` (`cpu.heavy`, up to
 * the gate's whole wait budget, `mutexWaitSec` or else `timeoutSec`), so one run holding the lock and one waiting
 * for it filled both slots, and a third run could not start even its 5-second
 * `lint`. {@link runGateAttempt} now hands the slot back while it waits for the
 * lock and takes it again — ahead of the runs still waiting to start — once the
 * lock is held. At most {@link MAX_CONCURRENT_VERIFICATIONS} gates still
 * execute at once, and the heavy gates stay one per machine under their mutex,
 * so the load a gate is judged under does not grow.
 *
 * No deadlock: a run waiting for a lock holds no slot, so every slot holder is
 * executing a gate, and each gate ends within its own `timeoutSec`.
 *
 * Also the clock for the `queue=` of {@link TIMING_LOG_PREFIX}: the time spent
 * waiting for a slot since the last {@link RunSlot.takeQueuedMs}.
 */
class RunSlot {
  private held = false;
  private queuedMs = 0;

  get isHeld(): boolean {
    return this.held;
  }

  /**
   * @param cancellation when given, a cancel abandons the wait (Issue #3884 N3)
   * @returns false when the wait was abandoned: no slot is held
   */
  async acquire(priority = false, cancellation?: RunCancellation): Promise<boolean> {
    if (this.held) return true;
    // Only a real queue counts: a free slot is taken without a wait, and a
    // gate that never waited must not grow a `queue=0.0s` line (its log stays
    // byte-identical to before #3884).
    const queued = activeVerifications >= MAX_CONCURRENT_VERIFICATIONS;
    const startedAt = Date.now();
    const taken = await acquireSlot(priority, cancellation);
    this.held = taken;
    if (queued) this.queuedMs += Math.max(1, Date.now() - startedAt);
    return taken;
  }

  /** Idempotent: a slot already handed back is not released twice. */
  release(): void {
    if (!this.held) return;
    this.held = false;
    releaseSlot();
  }

  /** The slot wait accumulated since the previous call, and reset it. */
  takeQueuedMs(): number {
    const queued = this.queuedMs;
    this.queuedMs = 0;
    return queued;
  }
}

/**
 * In-flight runs, so callers (tests, and the CLI in Phase 1-4) can await a run
 * that {@link startVerification} deliberately did not wait for.
 */
const inFlight = new Map<number, Promise<VerificationRunTerminalStatus>>();

// =============================================================================
// Closing the run row (Issue #4494)
// =============================================================================

/**
 * How many writes closing one run's row may take, the verdict write included (Issue #4494).
 *
 * The close used to be the verdict write and one `error` write after it. When both threw, the row
 * stayed `running` for as long as the server lived and every later verify of the worktree was
 * refused as already in progress. The bound keeps a database that never recovers from turning
 * into a loop; a row still open past it is closed by the next {@link startVerification}.
 */
export const RUN_CLOSE_MAX_ATTEMPTS = 5;

/** The pause between two writes closing a run's row (Issue #4494). */
export const RUN_CLOSE_RETRY_DELAY_MS = 200;

/**
 * Runs whose row this process could not close, by id (Issue #4494).
 *
 * Every one of them ended in this process and has no verdict on record, so each is closed as
 * `error` — never as the verdict its write lost — before the next run looks for an open one.
 */
const unclosedRuns = new Set<number>();

/** Tests only: the ids of the runs whose row is waiting to be closed. */
export function getUnclosedRunIdsForTests(): number[] {
  return [...unclosedRuns];
}

/**
 * When a row {@link closeRunRow} gave up on is written again without waiting for another run
 * (Issue #4494 r1): each entry is the pause before one more {@link closeUnclosedRuns}, 5s, 30s,
 * then every 60s, about 11.5 minutes in all. Past the last one the rows are left for the next
 * {@link startVerification} (or the startup reconciler), so a database that never recovers is not
 * written to for ever. A row that is gone or closed is dropped, and the timer stops when none is
 * left. The timer is `unref()`'d: it never keeps the process alive.
 */
export const RUN_LATE_CLOSE_DELAYS_MS: readonly number[] = [
  5_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
];
let runLateCloseDelaysMs: readonly number[] = RUN_LATE_CLOSE_DELAYS_MS;

/** Tests only: shorten the late-close backoff (no argument restores the default). */
export function setRunLateCloseDelaysMsForTests(delays?: readonly number[]): void {
  runLateCloseDelaysMs = delays ?? RUN_LATE_CLOSE_DELAYS_MS;
}

/** The pending late close and how many of its delays have been spent. */
let lateCloseTimer: NodeJS.Timeout | null = null;
let lateCloseStep = 0;

/** Tests only: forget the remembered rows and stop the late close (each test has its own db). */
export function resetUnclosedRunsForTests(): void {
  unclosedRuns.clear();
  if (lateCloseTimer) clearTimeout(lateCloseTimer);
  lateCloseTimer = null;
  lateCloseStep = 0;
}

/**
 * Arm the next late close, unless one is pending or the backoff is spent. `restart` begins the
 * backoff again — a newly remembered row gets the whole of it.
 */
function scheduleLateClose(restart: boolean): void {
  if (restart) lateCloseStep = 0;
  if (lateCloseTimer || unclosedRuns.size === 0) return;
  const delay = runLateCloseDelaysMs[lateCloseStep];
  if (delay === undefined) return;
  lateCloseStep += 1;
  lateCloseTimer = setTimeout(() => {
    lateCloseTimer = null;
    try {
      closeUnclosedRuns(getDbInstance());
    } catch {
      // No database to write to right now; the next step (or startVerification) tries again.
    }
    scheduleLateClose(false);
  }, delay);
  lateCloseTimer.unref?.();
}

/** One close write. `gone` is a row that no longer exists: there is nothing left to close. */
function tryCloseRunRow(
  db: Database.Database,
  runId: number,
  status: VerificationRunTerminalStatus
): 'closed' | 'gone' | Error {
  try {
    finishVerificationRun(db, runId, status);
    return 'closed';
  } catch (error) {
    if (error instanceof VerificationRunNotFoundError) return 'gone';
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Close a run's row with `status`, retrying a failed write a bounded number of times (#4494).
 *
 * Never throws or rejects. Resolves with the status the run ends with: `status` when that write
 * succeeded, otherwise `error` — a verdict that could not be written is not a verdict, so a retry
 * never writes it again (a failed or cancelled run is not turned into a pass, and a pass that was
 * not recorded is not reported). A row that is gone is not retried. A row still open after
 * {@link RUN_CLOSE_MAX_ATTEMPTS} writes is kept in {@link unclosedRuns} and closed `error` by the
 * next {@link startVerification}.
 *
 * The first write happens synchronously, before the first `await`.
 */
async function closeRunRow(
  db: Database.Database,
  runId: number,
  status: VerificationRunTerminalStatus
): Promise<VerificationRunTerminalStatus> {
  const first = tryCloseRunRow(db, runId, status);
  if (first === 'closed') return status;
  if (first === 'gone') return 'error';

  let lastError: Error = first;
  for (let attempt = 2; attempt <= RUN_CLOSE_MAX_ATTEMPTS; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, RUN_CLOSE_RETRY_DELAY_MS));
    const outcome = tryCloseRunRow(db, runId, 'error');
    if (outcome === 'closed' || outcome === 'gone') {
      logger.warn('verification-run-close-retried', { runId, status, attempts: attempt, outcome });
      return 'error';
    }
    lastError = outcome;
  }

  unclosedRuns.add(runId);
  scheduleLateClose(true);
  logger.error('verification-run-close-failed', {
    runId,
    status,
    attempts: RUN_CLOSE_MAX_ATTEMPTS,
    error: lastError.message,
  });
  return 'error';
}

/**
 * Close, as `error`, the rows {@link closeRunRow} gave up on (Issue #4494). One write each; a row
 * that still cannot be written stays listed for the next call, a row that is gone is dropped.
 * Called by the late-close timer and before every {@link startVerification}.
 */
function closeUnclosedRuns(db: Database.Database): void {
  for (const runId of [...unclosedRuns]) {
    const outcome = tryCloseRunRow(db, runId, 'error');
    if (outcome === 'closed' || outcome === 'gone') {
      unclosedRuns.delete(runId);
      logger.warn('verification-run-closed-late', { runId, outcome });
    }
  }
}

/**
 * Resolve when `runId` finishes, with its final status.
 *
 * Returns null when the run is not in flight — either it never started or it
 * already finished, in which case the database holds the answer.
 */
export function waitForVerification(
  runId: number
): Promise<VerificationRunTerminalStatus | null> {
  return inFlight.get(runId) ?? Promise.resolve(null);
}

// =============================================================================
// Cancellation (Issue #2063)
// =============================================================================

/**
 * How long {@link cancelVerification} waits for a signalled run to close itself.
 *
 * Longer than {@link SIGKILL_GRACE_MS} because a gate that ignores SIGTERM is
 * only SIGKILLed after that grace, and the run still has rows to write
 * afterwards. When the budget runs out the caller is told the cancel was
 * *requested* rather than completed; the alternative is an HTTP request held
 * open for as long as the most stubborn child in the group.
 */
const CANCEL_SETTLE_TIMEOUT_MS = SIGKILL_GRACE_MS + 3000;

/** The gate that was executing when the operator's cancel arrived. */
const CANCELLED_RUNNING_GATE_LOG =
  `${CANCELLED_SKIP_LOG} This gate was terminated before it reached a verdict.`;

/** A gate the run had not started by the time it was cancelled. */
const CANCELLED_NOT_REACHED_LOG =
  `${CANCELLED_SKIP_LOG} The run stopped before this gate started.`;

/**
 * The cancel switch for one run.
 *
 * Two jobs, and both are load-bearing. It *signals* the process groups running
 * right now — a status flip on its own would leave `npm run build` holding the
 * worktree for another twenty minutes while the UI claimed the run was over,
 * which is worse than having no cancel at all. And it *latches*, so the gates
 * the run has not started yet are never spawned. A child registered after the
 * latch is set is killed on registration rather than granted one free run.
 */
class RunCancellation {
  private latched = false;
  private readonly killers = new Set<() => void>();

  get cancelled(): boolean {
    return this.latched;
  }

  /**
   * Put a live child under this switch.
   *
   * @returns the unregister callback, which the caller runs when the child exits
   */
  register(kill: () => void): () => void {
    if (this.latched) {
      kill();
      return () => {};
    }
    this.killers.add(kill);
    return () => {
      this.killers.delete(kill);
    };
  }

  cancel(): void {
    this.latched = true;
    // Copied before iterating: a killer may unregister itself synchronously.
    for (const kill of [...this.killers]) kill();
  }
}

/** Cancel switches for the runs this process is executing, keyed by run id. */
const cancellations = new Map<number, RunCancellation>();

/** What {@link cancelVerification} was able to do. */
export type CancelVerificationOutcome =
  /** The run closed while the caller waited; `status` is what it closed as. */
  | { kind: 'cancelled'; status: VerificationRunTerminalStatus }
  /** Signalled and latched, but still winding down when the budget ran out. */
  | { kind: 'requested' }
  /** No run with that id is executing in this process. */
  | { kind: 'not-running' };

/**
 * Stop a run in flight: kill its gate's process group, then close it
 * `cancelled` (Issue #2063).
 *
 * Killing is the whole point, and it is what a status-column rewrite would have
 * skipped. Gates are spawned `detached` (see {@link runCommand}) precisely so a
 * signal can reach the whole group — killing the shell alone leaves the
 * `npm` / `vitest` grandchildren running.
 *
 * A run this process does not own answers `not-running`. After a restart
 * {@link reconcileOrphanVerificationRuns} has already closed every orphan as
 * `error`, so a `running` row with no switch behind it is not something a
 * signal can reach, and saying so is more useful than pretending to have
 * stopped something.
 *
 * A run cancelled while it is still queued behind
 * {@link MAX_CONCURRENT_VERIFICATIONS} leaves the queue at once and closes
 * `cancelled` (Issue #3909); it used to answer `requested` and close only once
 * a slot reached it. `requested` is now only a run whose gate is still winding
 * down when the budget runs out.
 */
export async function cancelVerification(runId: number): Promise<CancelVerificationOutcome> {
  const cancellation = cancellations.get(runId);
  const completion = inFlight.get(runId);
  if (!cancellation || !completion) return { kind: 'not-running' };

  cancellation.cancel();

  let timer: NodeJS.Timeout | undefined;
  const settled = await Promise.race<VerificationRunTerminalStatus | null>([
    completion,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), CANCEL_SETTLE_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);

  return settled === null ? { kind: 'requested' } : { kind: 'cancelled', status: settled };
}

// =============================================================================
// Command execution
// =============================================================================

/**
 * Keep exactly the last `maxBytes` of output.
 *
 * A failing suite's useful part is its tail (the summary), and log_tail is
 * stored per gate, so an unbounded buffer would put a full `npm test` log in
 * SQLite for every run.
 *
 * Evicting whole chunks is not enough: a stream that writes 4KB and then a
 * newline would leave the newline as the entire "tail". The head chunk is
 * trimmed in place instead, so what is retained never depends on where the
 * operating system happened to split the writes.
 */
class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    if (this.maxBytes <= 0 || chunk.length === 0) return;
    this.chunks.push(chunk);
    this.size += chunk.length;

    // Drop head chunks that are entirely outside the window...
    while (this.chunks.length > 0 && this.size - this.chunks[0].length >= this.maxBytes) {
      this.size -= (this.chunks.shift() as Buffer).length;
    }
    // ...then trim the one chunk that straddles its edge.
    if (this.size > this.maxBytes) {
      const excess = this.size - this.maxBytes;
      this.chunks[0] = this.chunks[0].subarray(excess);
      this.size -= excess;
    }
  }

  toString(): string {
    return this.chunks.length === 0 ? '' : Buffer.concat(this.chunks).toString('utf8');
  }
}

/**
 * The environment a gate command runs in (Issue #1994).
 *
 * A gate is a re-run of the repository's CI check, so what it must inherit is
 * CI's shape — not the shape of whatever process happens to be hosting the
 * runner. `CI=true` was already normalized for that reason; `NODE_ENV` is the
 * variable where the omission bit.
 *
 * Gates are spawned by the CommandMate **server**, and the server has a
 * NODE_ENV of its own — `production` under `commandmate start`, `development`
 * under `commandmate start --dev` and `npm run dev`. A gate that shells out to
 * a framework build reads it. Measured on this branch: `npm run build`
 * (Next.js 15) exits 0 with NODE_ENV unset and **exits 1 with
 * NODE_ENV=development**, on `<Html> should not be imported outside of
 * pages/_document` while prerendering `/404`, `/500` and `/offline`. A `build`
 * gate would therefore have been red for every worker on every run whenever an
 * operator had started the server with `--dev`: a verdict about the host,
 * reported as a verdict about the diff.
 *
 * GitHub Actions leaves NODE_ENV unset, so dropping it is precisely what makes
 * the gate match CI. A command that needs one says so itself, as this
 * repository's scripts already do (`NODE_ENV=test vitest run`,
 * `NODE_ENV=production next build`).
 *
 * Issue #4573: `CM_UAT_ISOLATION` and `CM_UAT_DEDICATED_USER` are dropped for
 * the same reason. They are the switch of a UAT server (`src/config/uat-isolation.ts`),
 * and CI never sets them. A gate run from a UAT server inherited them, so the
 * suite under test ran every test in isolation mode (the CLI refusing port
 * 3000 without `CM_PORT`, launches refused without shared hooks) and the gate
 * went red on the host, not on the diff. Only the switch is dropped: `CM_PORT`
 * and the rest of the inherited environment still reach the gate.
 */
function gateProcessEnv(gateEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env, CI: 'true', ...gateEnv };
  // Removed rather than set to `undefined`: an explicitly-undefined key can
  // still reach the child as an empty string, and `NODE_ENV=` is not the same
  // thing as "unset".
  delete env.NODE_ENV;
  // Issue #4573: the UAT isolation switch is the server's, not CI's. A gate
  // inheriting `CM_UAT_ISOLATION` / `CM_UAT_DEDICATED_USER` runs the suite in a
  // mode CI never runs it in.
  delete env[UAT_ISOLATION_ENV_VAR];
  delete env[UAT_DEDICATED_USER_ENV_VAR];
  // `next/types/global.d.ts` augments NodeJS.ProcessEnv with a *required*
  // readonly NODE_ENV, so the absence this function exists to produce cannot be
  // expressed in that type. The runtime contract `spawn` uses is a plain string
  // map, which is what is built above.
  return env as NodeJS.ProcessEnv;
}

/**
 * Run one shell command and report its exit code.
 *
 * `shell: true` so a gate can be written the way a developer would type it
 * (`npm run lint`), and `detached: true` so the timeout can signal the whole
 * process group — killing only the shell leaves the `npm`/`vitest` grandchildren
 * running and holding the worktree. Issue #2063 gives the operator's cancel the
 * same reach through `cancellation`, for the same reason.
 */
function runCommand(
  command: string,
  cwd: string,
  timeoutSec: number,
  maxLogTailBytes: number,
  gateEnv: Record<string, string>,
  cancellation?: RunCancellation
): Promise<GateOutcome> {
  return new Promise<GateOutcome>((resolve) => {
    const startedAt = Date.now();
    const tail = new TailBuffer(maxLogTailBytes);
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    let cancelGraceTimer: NodeJS.Timeout | undefined;
    let releaseTimer: NodeJS.Timeout | undefined;
    /** Issue #4463: settled once the pipes a descendant kept after the kill finally close. */
    let markDrained: ((gone: boolean) => void) | undefined;

    const child = spawn(command, {
      shell: true,
      cwd,
      // CI=true matches how the same commands run in the pipeline; vitest picks
      // a different fileParallelism otherwise, and a gate that passes here but
      // fails in CI is worse than no gate. `gateEnv` carries the per-worktree
      // identity (#1771) and is code-supplied, never user input.
      env: gateProcessEnv(gateEnv),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // stdout and stderr share one buffer: gate output is read as a transcript,
    // and interleaving is what makes an error attributable to the step above it.
    child.stdout?.on('data', (chunk: Buffer) => tail.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => tail.append(chunk));

    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone, or this platform refused the negative pid.
        try {
          child.kill(signal);
        } catch {
          // Nothing left to signal.
        }
      }
    };

    /**
     * Issue #2063. Registered after the spawn so `child.pid` exists; when the
     * run was cancelled between the two, `register` fires this immediately and
     * the group is signalled before it can do anything.
     */
    /**
     * Issue #4463: after the SIGKILL, give the pipes PIPE_RELEASE_GRACE_MS to close, then settle
     * as `close` would have (timeout, or the cancel's skip) with no verdict, and hand the caller a
     * promise of the descendants being gone. Armed only by a kill — never by the clock alone — so
     * a live gate is not ended before its timeoutSec.
     */
    const killThenRelease = (): void => {
      signalGroup('SIGKILL');
      if (releaseTimer) return;
      releaseTimer = setTimeout(() => {
        // The pipes are left open: their `close` is the only sign the descendants holding them
        // are gone, and the gate's mutex waits for it (review 2 P2). Past the hold limit they are
        // let go, and the release is recorded by the lock's holder.
        const drained = new Promise<boolean>((resolveDrained) => {
          markDrained = resolveDrained;
        });
        const holdTimer = setTimeout(() => {
          markDrained?.(false);
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, orphanMutexHoldMs);
        holdTimer.unref?.();
        child.once('close', () => {
          clearTimeout(holdTimer);
          markDrained?.(true);
        });
        settleKilled(null, drained);
      }, PIPE_RELEASE_GRACE_MS);
      releaseTimer.unref?.();
    };

    const unregisterCancel = cancellation?.register(() => {
      cancelled = true;
      signalGroup('SIGTERM');
      cancelGraceTimer = setTimeout(killThenRelease, SIGKILL_GRACE_MS);
      cancelGraceTimer.unref?.();
    });

    // Only ever called from an event handler, so the killTimer binding below is
    // initialised by the time this runs.
    const finish = (outcome: Omit<GateOutcome, 'durationMs' | 'startedAt'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
      if (releaseTimer) clearTimeout(releaseTimer);
      unregisterCancel?.();
      resolve({ ...outcome, startedAt, durationMs: Date.now() - startedAt });
    };

    const killTimer = setTimeout(() => {
      timedOut = true;
      signalGroup('SIGTERM');
      graceTimer = setTimeout(killThenRelease, SIGKILL_GRACE_MS);
      graceTimer.unref?.();
    }, timeoutSec * 1000);
    killTimer.unref?.();

    child.on('error', (error: Error) => {
      finish({
        status: 'error',
        exitCode: null,
        logTail: `${tail.toString()}\n[gate could not be spawned: ${error.message}]`.trim(),
      });
    });

    /**
     * Settle a gate that was killed (timeout or cancel): from `close`, or from the release of
     * pipes a descendant kept open (Issue #4463). Returns false when no kill was ever sent.
     */
    function settleKilled(signal: NodeJS.Signals | null, drained: Promise<boolean> | null): boolean {
      const held = drained ? `\n${PIPES_HELD_LOG}` : '';
      const orphan = drained ? { noVerdict: true, drained } : {};
      if (timedOut) {
        finish({
          status: 'timeout',
          // A timed-out gate has no verdict of its own; recording the signal's
          // exit code would look like the command decided something.
          exitCode: null,
          logTail:
            `${tail.toString()}\n[gate exceeded ${timeoutSec}s and was terminated (${signal ?? 'exited'})]${held}`.trim(),
          ...orphan,
        });
        return true;
      }
      // Checked after `timedOut` so a gate that had already blown its budget
      // keeps reporting the budget as the cause: the cancel arrived second and
      // did not decide anything the timeout had not already decided.
      if (cancelled) {
        finish({
          // `skipped`, not `failed`: the command reached no verdict about the
          // work. The run itself is closed as `cancelled` by executeRun, so
          // aggregateRunStatus never sees this row and its skipped -> error
          // rule is not involved.
          status: 'skipped',
          // Killed, so whatever the shell reported is the signal's doing.
          exitCode: null,
          logTail:
            `${tail.toString()}\n${CANCELLED_RUNNING_GATE_LOG} (${signal ?? 'exited'})${held}`.trim(),
          ...orphan,
        });
        return true;
      }
      return false;
    }

    child.on('close', (code, signal) => {
      if (settleKilled(signal, null)) return;
      finish({
        status: code === 0 ? 'passed' : 'failed',
        exitCode: code,
        logTail: tail.toString() || null,
      });
    });
  });
}

/**
 * Prefix a gate's log with what it waited for, so the wait is on the record
 * even when the command itself printed nothing.
 *
 * First line rather than last: the reader's question is "why did this gate take
 * so long", and the answer belongs before the output it is about. The GATE line
 * is built from the whole stored tail, so placement never decides whether
 * `waited=` reaches the terminal.
 */
function withMutexMarker(
  name: string,
  waitedMs: number,
  lockPath: string,
  logTail: string | null
): string {
  const marker = `${MUTEX_LOG_PREFIX} name=${name} waited=${formatSeconds(waitedMs)} lock=${lockPath}`;
  return prefixLogTail(marker, logTail);
}

/** The log of a gate whose lock never came free. */
function mutexWaitTimeoutLog(gate: VerifyGate, name: string, result: MachineLockResult): string {
  if (result.acquired) throw new Error('mutexWaitTimeoutLog called for an acquired lock');
  const held = result.heldBy ? ` (held by ${result.heldBy})` : '';
  // What the lock could not observe (Issue #4288): the observation point, the path and the errno.
  // Without it an EPERM / EACCES / EIO that kept the lock out reads as an ordinary conflict.
  const unknown = result.unknown
    ? [`${MUTEX_LOG_PREFIX} unknown point=${result.unknown.point} path=${result.unknown.path} errno=${result.unknown.code} (not taken: unknown is never read as free)`]
    : [];
  return [
    `${MUTEX_WAIT_SKIP_REASON} waited=${formatSeconds(result.waitedMs)}`,
    `${MUTEX_LOG_PREFIX} name=${name} lock=${machineLockPathFor(name)}${held}`,
    ...unknown,
    `Gate '${gate.id}' declares mutex '${name}' and the machine-wide lock stayed held for its ` +
      `whole ${mutexWaitBudgetSec(gate)}s budget, so the command was never started. This is a ` +
      'resource conflict, not a verdict on the work: re-run once the other run finishes, or ' +
      `raise the gate's ${gate.mutexWaitSec === undefined ? 'timeoutSec (or declare mutexWaitSec)' : 'mutexWaitSec'}.`,
  ].join('\n');
}

/** Resolved separately from the acquisition so the message can name it either way. */
function machineLockPathFor(name: string): string {
  return machineLockPath(name, resolveMachineLockRoot());
}

/**
 * Run one attempt at a command gate, holding its `mutex` for the duration
 * (Issue #1771).
 *
 * The wait happens *outside* the measured interval: `startedAt`/`durationMs`
 * come from {@link runCommand} and describe the command alone, so a gate that
 * queued for 42s and then ran for 190s records 190s and reports the 42s beside
 * it. Merging them would inflate every duration by however busy the machine was.
 *
 * One *attempt*, not one gate, since #1772: a gate declaring `retryOnFail: 1`
 * calls this twice. The lock is taken and released per attempt rather than held
 * across both, so a retry never keeps a machine-wide resource out of another
 * worktree's hands for a run that has already failed once.
 */
async function runGateAttempt(
  gate: VerifyGate,
  worktreePath: string,
  maxLogTailBytes: number,
  gateEnv: Record<string, string>,
  cancellation: RunCancellation,
  slot: RunSlot,
  waits: GateWaits,
  owner: GateOwner
): Promise<GateOutcome> {
  const mutex = gate.mutex;
  if (!mutex) {
    return runCommand(
      gate.command,
      worktreePath,
      gate.timeoutSec,
      maxLogTailBytes,
      gateEnv,
      cancellation
    );
  }

  // The wait budget is `mutexWaitSec`, or the gate's own timeout when it declares
  // none (Issue #4162; docs/orchestrate/exit-codes.md, 3-4 99). The queue length
  // and the hang limit are separate facts about a gate, but no key still means
  // the single budget every gate had before.
  //
  // Issue #2063: the wait is abandonable. `build` declares 1800s here, so a run
  // cancelled while queued behind the lock used to stay `running` for up to
  // half an hour — holding the worktree against the very endpoint that exists
  // to release it.
  //
  // Issue #3884 H-11: the run's slot is handed back for as long as the lock is
  // busy (never when it is free — `onWait` fires only once a claim has failed),
  // and taken back ahead of the runs still waiting to start. See RunSlot.
  const lock = await acquireMachineLock(mutex, {
    timeoutMs: mutexWaitBudgetSec(gate) * 1000,
    shouldAbandon: () => cancellation.cancelled,
    onWait: () => slot.release(),
  });
  waits.mutexMs += lock.waitedMs;
  // Taken back even when the lock was not: the run goes on to record (or run)
  // the gates after this one, and those are under the same bound. Not by a
  // cancelled run (#3884 N3): it executes nothing more, and waiting for the
  // gates the other slots are running would keep its worktree held past the
  // cancel endpoint's budget. The wait for the slot is cancellable too — the
  // latch is read below, and the lock released, once it returns.
  if (!cancellation.cancelled) await slot.acquire(true, cancellation);
  waits.queueMs += slot.takeQueuedMs();
  if (!lock.acquired) {
    const recordedAt = Date.now();
    return {
      status: 'skipped',
      exitCode: null,
      startedAt: recordedAt,
      durationMs: 0,
      // A cancelled wait is not a resource conflict, and naming the holder
      // would send the reader after a lock that had nothing to do with it.
      logTail: lock.abandoned ? CANCELLED_NOT_REACHED_LOG : mutexWaitTimeoutLog(gate, mutex, lock),
    };
  }

  let drained: Promise<boolean> | undefined;
  try {
    // The lock can still come free in the same tick the cancel arrives, so the
    // latch is read once more before anything is spawned.
    if (cancellation.cancelled) {
      const recordedAt = Date.now();
      return {
        status: 'skipped',
        exitCode: null,
        startedAt: recordedAt,
        durationMs: 0,
        logTail: CANCELLED_NOT_REACHED_LOG,
      };
    }

    const outcome = await runCommand(
      gate.command,
      worktreePath,
      gate.timeoutSec,
      maxLogTailBytes,
      gateEnv,
      cancellation
    );
    drained = outcome.drained;
    return {
      ...outcome,
      logTail: withMutexMarker(mutex, lock.waitedMs, lock.handle.path, outcome.logTail),
    };
  } finally {
    if (drained) {
      // Issue #4463 (review 2 P2): the gate's descendants outlived the kill. The mutex is not
      // handed to the next gate while they run; it goes once their pipes close, or at the hold
      // limit, which is recorded.
      const handle = lock.handle;
      void drained
        .then((gone) => {
          if (!gone) {
            logger.warn('verification-mutex-released-with-orphan', {
              runId: owner.runId,
              worktreeId: owner.worktreeId,
              gateId: gate.id,
              mutex,
              heldMs: orphanMutexHoldMs,
            });
          }
          handle.release();
        })
        .catch((error: unknown) => {
          // impl-2 P3-6: never an unhandled rejection in the server; the lock is still handed on.
          logger.error('verification-mutex-release-failed', {
            runId: owner.runId,
            gateId: gate.id,
            mutex,
            error: error instanceof Error ? error.message : String(error),
          });
          try {
            handle.release();
          } catch {
            // Already released, or the lock directory is gone.
          }
        });
    } else {
      lock.handle.release();
    }
  }
}

/**
 * Run one command gate, re-running it once when it fails and the gate asked for
 * that (Issue #1772).
 *
 * A gate that fails on the machine's luck — a random UUID that happens to
 * contain a forbidden substring, a port that was still in TIME_WAIT — is
 * indistinguishable in the record from a gate that fails on the work, and
 * "re-run the one red gate before believing it" has been tribal knowledge
 * rather than something the runner does. This makes it a declaration.
 *
 * Only a `failed` attempt is retried. A `timeout` is not: the gate already
 * spent its whole budget, and a second attempt would double the wall clock of
 * exactly the gates whose budgets are largest. A `skipped` (the mutex never
 * came free) and an `error` (the command could not be spawned) never started a
 * command, so there is no verdict to seek a second opinion on.
 */
async function runCommandGate(
  gate: VerifyGate,
  worktreePath: string,
  maxLogTailBytes: number,
  gateEnv: Record<string, string>,
  cancellation: RunCancellation,
  slot: RunSlot,
  owner: GateOwner
): Promise<GateOutcome> {
  // The slot wait since the previous command gate (for the first one, since
  // the run was opened) belongs to this gate: it is what kept it from starting.
  const waits: GateWaits = { queueMs: slot.takeQueuedMs(), mutexMs: 0 };
  const outcome = await runCommandGateAttempts(
    gate,
    worktreePath,
    maxLogTailBytes,
    gateEnv,
    cancellation,
    slot,
    waits,
    owner
  );
  if (!gate.mutex && waits.queueMs === 0) return outcome;
  return {
    ...outcome,
    logTail: `${outcome.logTail ? `${outcome.logTail}\n` : ''}${timingMarker(waits, outcome.durationMs)}`,
  };
}

/** {@link runCommandGate}'s attempts, with the waits they accumulate. */
async function runCommandGateAttempts(
  gate: VerifyGate,
  worktreePath: string,
  maxLogTailBytes: number,
  gateEnv: Record<string, string>,
  cancellation: RunCancellation,
  slot: RunSlot,
  waits: GateWaits,
  owner: GateOwner
): Promise<GateOutcome> {
  const attempt = (): Promise<GateOutcome> =>
    runGateAttempt(gate, worktreePath, maxLogTailBytes, gateEnv, cancellation, slot, waits, owner);
  const first = await attempt();
  // A cancelled attempt reports `skipped`, so the retry below is already ruled
  // out by the status check: an operator's Stop must not buy a second run of
  // the very command they stopped.
  if (gate.retryOnFail !== 1 || first.status !== 'failed') return first;

  const second = await attempt();
  if (second.status !== 'passed' && second.status !== 'failed') {
    // The retry reached no verdict of its own, so there is nothing to compare
    // the first run against. The first run's FAIL stands unchanged — reporting
    // the retry's `skipped`/`timeout` instead would turn a gate that judged the
    // work into a run with no verdict (exit 99), which is strictly weaker.
    return {
      ...first,
      // Issue #4463: a retry whose descendants outlived the kill leaves no verdict to stand on.
      ...(second.noVerdict ? { noVerdict: true } : {}),
      logTail: prefixLogTail(
        `${FLAKY_LOG_PREFIX} retry reached no verdict (${second.status}); ` +
          "the first run's result stands. Retry log:\n" +
          (second.logTail ?? '(no output)'),
        first.logTail
      ),
    };
  }
  return composeRetriedGate(gate, first, second);
}

/**
 * Fold two runs of one gate into the single row the schema has (Issue #1772).
 *
 * `status` and `exitCode` come from the run whose verdict is being reported, so
 * the row never says `failed` beside `exit=0`: a FLAKY gate counted as a
 * failure reports the failing run, one counted as a pass reports the passing
 * one, and a gate that failed twice reports the later failure. `durationMs` is
 * the sum, because both runs were this gate's own command executing — the same
 * rule #1771 applied when it kept the lock *wait* out of the number.
 *
 * Both runs' numbers reach the terminal through the {@link FLAKY_LOG_PREFIX}
 * marker, which the CLI reads to print `GATE <id> FLAKY (exit=1,0, 45.0s,44.0s)`.
 */
function composeRetriedGate(
  gate: VerifyGate,
  first: GateOutcome,
  second: GateOutcome
): GateOutcome {
  const outcome: FlakyOutcome = second.status === 'passed' ? 'flaky' : 'fail';
  const passes = outcome === 'flaky' && gate.flakyIsPass === true;
  const reported = passes ? second : outcome === 'flaky' ? first : second;

  const marker =
    `${FLAKY_LOG_PREFIX} runs=${RETRY_TOTAL_RUNS} outcome=${outcome} ` +
    `exit=${formatExit(first.exitCode)},${formatExit(second.exitCode)} ` +
    `duration=${formatSeconds(first.durationMs)},${formatSeconds(second.durationMs)} ` +
    `verdict=${passes ? 'pass' : 'fail'}`;

  const body = [
    flakyRunHeader(1, first),
    first.logTail ?? '',
    flakyRunHeader(2, second),
    second.logTail ?? '',
  ].join('\n');

  return {
    status: passes ? 'passed' : 'failed',
    exitCode: reported.exitCode,
    // The window opens where the first run opened and closes `durationMs`
    // later, so #1625's `finished_at - started_at === duration_ms` still holds
    // and the pair still describes execution rather than the database write.
    startedAt: first.startedAt,
    durationMs: first.durationMs + second.durationMs,
    logTail: `${marker}\n${body}`,
  };
}

/** Put a machine-readable line ahead of a gate's output, keeping both. */
function prefixLogTail(marker: string, logTail: string | null): string {
  return logTail ? `${marker}\n${logTail}` : marker;
}

/** Run a git plumbing command. No shell: every argument here is code-supplied. */
/**
 * Bounded by {@link RUN_GIT_TIMEOUT_MS} (Issue #4463): a call that does not come back is killed and
 * answers as a failed call (`code: null`), which every caller already turns into an error verdict.
 */
function runGit(args: string[], cwd: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const child = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    const settle = (result: { code: number | null; stdout: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      resolve(result);
    };
    const limit = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      child.stdout?.destroy();
      settle({ code: null, stdout: '' });
    }, runGitTimeoutMs);
    limit.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', () => settle({ code: null, stdout: '' }));
    child.on('close', (code) => settle({ code, stdout }));
  });
}

// =============================================================================
// Built-in work-evidence gate
// =============================================================================

/**
 * A second witness to "did the agent do anything" (Issue #2043).
 *
 * An interface rather than a direct call so `evaluateWorkEvidence` stays a pure
 * function of its arguments and its tests can hand it a witness that says
 * nothing -- which is exactly what every non-opencode run supplies, and the
 * case that has to keep behaving byte-for-byte as it did before #2043.
 */
interface AgentWorkEvidence {
  /** Named in the gate's log tail, so the verdict says where the count came from. */
  label: string;
  /** Files the agent says it changed, or null when the agent said nothing. */
  fileCount: () => number | null;
}

/**
 * Whether this run is judging an opencode instance (Issue #2043).
 *
 * **An unnamed instance answers `false`, deliberately.** work-evidence's git
 * counts are worktree-wide, so a bare `wait --verify` on a worktree that also
 * happens to run an opencode pane would otherwise start reading that pane's
 * diff into a verdict about a claude session. The rule Issue #2043 was given is
 * that no other tool's judgement moves by a byte, and the way to guarantee that
 * is to consult the second witness only when the caller pointed at it --
 * `wait --instance opencode --verify`, or a `verify` naming an opencode
 * instance from the roster.
 */
function namesOpencodeInstance(
  db: Database.Database,
  worktreeId: string,
  instanceId: string | undefined
): boolean {
  if (instanceId === undefined) return false;
  // The primary instance is addressed by the tool id itself.
  if (instanceId === OPENCODE_CLI_TOOL_ID) return true;
  return getAgentInstances(db, worktreeId).some(
    (instance) => instance.id === instanceId && instance.cliTool === OPENCODE_CLI_TOOL_ID
  );
}

/**
 * Decide whether the worktree contains work at all.
 *
 * Commits ahead of `baseRef` or a dirty tree both count. Neither means the
 * agent reported completion without touching anything, which the run records
 * as `not_started` rather than letting empty work collect a row of passing
 * gates — the precise failure `verify-completion.sh` was written to catch.
 *
 * Contract files are evidence of the *orchestrator*, not of the agent, so
 * neither side counts them (see {@link CONTRACT_DIR_PREFIX}). Nor is the
 * orchestrator's module-reference fold commit (orchestrate 6-4, judged by
 * scope-gate's `collectBranchCommitChanges`): a branch that holds only a fold
 * has no work of the worker's in it (#3633).
 *
 * ## The opencode second witness (Issue #2043)
 *
 * **Strictly additive, and only in the branch that would otherwise fail.** The
 * git counts above are computed and interpreted exactly as they were; the only
 * new behaviour is that a run which found *nothing at all* asks opencode
 * whether it names files before reporting `not_started`. Every other tool
 * reaches {@link opencodeWorkEvidenceFileCount} as `null` and takes the same
 * path it always did.
 *
 * The reason it is worth asking is the feature #2043 adds: **its revert button
 * can make a worktree look untouched to git** while opencode still holds the
 * turn's whole file list. `requireCommit` is deliberately *not* relaxed — a
 * diff opencode is holding is not a commit — so a repository that demands one
 * still gets the same verdict.
 *
 * Measured limit, so this is not read as more than it is: opencode's ledger is
 * git snapshots and shares git's blind spots. A `.gitignore`d file the agent
 * created was invisible to `git status` **and** answered `[]` from
 * `GET /session/:id/diff` (`docs/design/opencode-server-live-verification.md`
 * §16.6). This corroborates git; it does not see past it.
 */
async function evaluateWorkEvidence(
  worktreePath: string,
  baseRef: string | null,
  requireCommit: RequireCommitDecision,
  agentEvidence: AgentWorkEvidence
): Promise<GateOutcome> {
  const startedAt = Date.now();
  const done = (
    status: VerificationGateTerminalStatus,
    logTail: string,
    exitCode: number | null
  ): GateOutcome => ({
    status,
    exitCode,
    startedAt,
    durationMs: Date.now() - startedAt,
    logTail,
  });

  if (!baseRef) {
    return done(
      'error',
      'work-evidence: no base ref. Set options.baseRef in ' +
        `${VERIFY_CONFIG_RELATIVE_PATH}; origin/HEAD did not resolve a default branch.`,
      null
    );
  }

  const mergeBase = await runGit(['merge-base', baseRef, 'HEAD'], worktreePath);
  if (mergeBase.code !== 0 || mergeBase.stdout.trim() === '') {
    return done(
      'error',
      `work-evidence: 'git merge-base ${baseRef} HEAD' failed; base ref is unreachable from this worktree.`,
      null
    );
  }

  const base = mergeBase.stdout.trim();
  // `:(top)` is an explicit "everything from the repository root" so the
  // pathspec is not exclusions alone, and it anchors both patterns at the root
  // rather than at cwd. A setup commit that only carries the contract must not
  // read as a commit's worth of work.
  const revList = await runGit(
    ['rev-list', `${base}..HEAD`, '--', ':(top)', `:(exclude,top)${CONTRACT_DIR_PREFIX}`],
    worktreePath
  );
  if (revList.code !== 0) {
    return done('error', `work-evidence: 'git rev-list ${base}..HEAD' failed.`, null);
  }
  // The orchestrator's fold commit is not the worker's (#3633), by the same
  // rule the scope gate drops what only folds touched (#3588).
  const branchChanges = await collectBranchCommitChanges(worktreePath, base);
  if ('error' in branchChanges) {
    return done('error', `work-evidence: ${branchChanges.error}`, null);
  }
  const foldShas = new Set(branchChanges.changes.filter((c) => c.fold).map((c) => c.sha));
  const branchShas = revList.stdout.split('\n').filter((sha) => sha.trim() !== '');
  const foldCount = branchShas.filter((sha) => foldShas.has(sha)).length;
  const commitCount = branchShas.length - foldCount;

  // -z -uall for the same reasons scope-gate uses them: the human format
  // C-quotes paths with spaces and joins renames with ` -> `, and the default
  // untracked mode collapses a fresh `.commandmate/tasks/` to one directory
  // entry — all three make a per-path exclusion judge something that is not a
  // path. An entry counts as work when any of its paths is not a contract file,
  // so renaming a contract into real work is still a change.
  const porcelain = await runGit(
    ['status', '--porcelain', '-z', '--untracked-files=all'],
    worktreePath
  );
  if (porcelain.code !== 0) {
    return done('error', "work-evidence: 'git status --porcelain' failed.", null);
  }
  // Untracked files a recorded Skill install placed, untouched since, are
  // CommandMate's and not the agent's (#3092): installing a Skill alone must
  // still read as `not_started`. Anything the receipt does not vouch for —
  // including a Skill file whose bytes changed — is counted as before.
  const skillOwned = collectSkillReceiptOwnedPaths(worktreePath);
  let skillInstalledCount = 0;
  const agentStateExcluded = new Set<string>();
  const uncommittedCount = parsePorcelainStatusEntries(porcelain.stdout).filter((entry) => {
    if (!entry.paths.some((path) => !isContractPath(path))) return false;
    if (isSkillInstalledUntrackedEntry(entry, skillOwned)) {
      skillInstalledCount += 1;
      return false;
    }
    if (isAgentStateUntrackedEntry(entry)) {
      entry.paths.forEach((path) => agentStateExcluded.add(path));
      return false;
    }
    return true;
  }).length;

  const summary =
    `work-evidence: baseRef=${baseRef} commits=${commitCount} uncommitted=${uncommittedCount}` +
    (requireCommit.required ? ' requireCommit=true' : '') +
    ' (contract files excluded)' +
    (foldCount > 0 ? ` (${foldCount} orchestrator fold commit(s) excluded)` : '') +
    (skillInstalledCount > 0
      ? ` (${skillInstalledCount} CommandMate-installed Skill file(s) excluded)`
      : '') +
    (agentStateExcluded.size > 0
      ? ` (agent-managed state file(s) excluded: ${[...agentStateExcluded].sort().join(', ')})`
      : '');

  if (!Number.isFinite(commitCount) || (commitCount === 0 && uncommittedCount === 0)) {
    // Issue #2043, and the ONLY place this gate's verdict differs from what it
    // was: git found nothing, so ask the agent. `null` — every tool but
    // opencode, and every opencode pane that never reported a turn — falls
    // straight through to the same failure as before.
    const agentFiles = Number.isFinite(commitCount) ? agentEvidence.fileCount() : null;
    if (agentFiles === null || agentFiles === 0) {
      return done(
        'failed',
        `${summary}\nNo commits and no uncommitted changes: nothing to verify.`,
        1
      );
    }
    return done(
      'passed',
      `${summary}\n${agentEvidence.label}: ${agentFiles} file(s) changed. ` +
        'git found nothing; the agent did.',
      0
    );
  }
  // Issue #1628 (D-4): `commits=0 uncommitted=1` passing is what let a task
  // contract that says "未 commit の作業は未完了とみなされる" still end in
  // `RESULT passed` over work that was never committed. Opt-in, and off by
  // default so the gate keeps answering "is there work here" for everyone else.
  // Two declarations can switch it on — `options.requireCommit` per repository
  // and `success.requireCommit` per delegation (#1642) — so the reason names
  // whichever ones actually did.
  if (requireCommit.required && commitCount === 0) {
    return done(
      'failed',
      `${summary}\n${requireCommit.sources.join(' and ')} requires a commit: ` +
        'uncommitted changes are not work evidence, commit them.',
      1
    );
  }
  return done('passed', summary, 0);
}

// =============================================================================
// Run orchestration
// =============================================================================

function sameRealPath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    // An unresolvable path cannot be proven to be the primary checkout, and the
    // gates would fail on it anyway.
    return false;
  }
}

/**
 * Resolve the ref work-evidence diffs against.
 *
 * An explicit `options.baseRef` wins. Otherwise origin/HEAD names the default
 * branch, and the remote-tracking ref is used rather than the local branch:
 * a linked worktree frequently has no local checkout of `main`.
 */
async function resolveBaseRef(config: VerifyConfig, worktreePath: string): Promise<string | null> {
  if (config.options.baseRef) return config.options.baseRef;
  const defaultBranch = await resolveDefaultBranchName(worktreePath);
  return defaultBranch ? `origin/${defaultBranch}` : null;
}

/**
 * How the scope gate got into the selection.
 *
 * The distinction only matters when the gate skips. `explicit` means the caller
 * asked for scope by name and did not get it, which is the "we declined to
 * check" case {@link aggregateRunStatus} exists to keep out of `passed`.
 * `implicit` means scope was in the default selection and no contract declared
 * one — nothing was declined, because there was nothing to judge.
 */
type ScopeRequest = 'explicit' | 'implicit' | 'off';

/** A declared gate together with where it was declared (Issue #1791). */
interface ResolvedGate extends VerifyGate {
  source: VerificationGateSource;
}

interface GateSelection {
  runWorkEvidence: boolean;
  scope: ScopeRequest;
  /**
   * Whether the env-clean gate runs (#1740).
   *
   * A plain boolean rather than a {@link ScopeRequest}: the gate has no "skip"
   * outcome to forgive. It either runs — reaching passed, failed or the UNKNOWN
   * `error` — or it was never selected and produces no row at all.
   */
  runEnvClean: boolean;
  gates: ResolvedGate[];
}

/**
 * Every gate available to this run, in execution order (Issue #1791).
 *
 * The repository's own declarations first, then the ones this delegation's
 * contract carried. Repository-wide criteria are what an Issue gate is judged
 * *against*, so running the shared ones first is what makes a report readable
 * top to bottom: "the repository's definition of passing held, and then the
 * Issue-specific check did too".
 *
 * A contract gate whose id collides with a verify.yaml gate is refused rather
 * than merged. `validateContractAgainstVerifyConfig` already rejects that at
 * send, so reaching here means the contract was stored by an older build or
 * written straight into the database — and running both would put two rows
 * under one id in the report, which is precisely the ambiguity `source` exists
 * to remove.
 */
function declaredGates(config: VerifyConfig, contractGates: VerifyGate[]): ResolvedGate[] | string {
  const fromConfig: ResolvedGate[] = config.gates.map((gate) => ({
    ...gate,
    source: 'verify.yaml',
  }));
  const configIds = new Set(fromConfig.map((gate) => gate.id));

  const collisions = contractGates.filter((gate) => configIds.has(gate.id)).map((gate) => gate.id);
  if (collisions.length > 0) {
    return (
      `Contract gate id(s) ${collisions.join(', ')} are already declared in ` +
      `${VERIFY_CONFIG_RELATIVE_PATH}. A contract may add gates, never redefine the ` +
      "repository's own."
    );
  }

  return [...fromConfig, ...contractGates.map((gate) => ({ ...gate, source: 'contract' as const }))];
}

/**
 * Built-in gates a declaration has made non-optional for this run (Issue #2063).
 *
 * `gateIds` narrows *which declared gates* execute. It must not be able to drop
 * an assertion the execution contract made about the work — see
 * {@link selectGates} for the failure that rule prevents.
 */
interface RequiredBuiltinGates {
  /** The contract declared `success.requireWorkEvidence`. */
  workEvidence: boolean;
  /**
   * The contract declared `success.requireScopeClean`, or there is a contract
   * this run could not attach to that declared it (#1620's detached case).
   */
  scope: boolean;
  /** A declaration switched env-clean on (#1740). */
  envClean: boolean;
}

/**
 * Resolve `gateIds` against the declared gates.
 *
 * Returns a message instead of a selection when the request names a gate that
 * does not exist, or selects nothing at all. Both would otherwise produce a run
 * with zero gate results, which {@link aggregateRunStatus} would have to call
 * `passed` — a green verdict from having checked nothing.
 *
 * ## A narrowed run cannot drop the contract's own criteria (Issue #2063)
 *
 * Every field of `required` is ORed with the request rather than replaced by
 * it. `runEnvClean` has worked this way since #1740, for the reason stated
 * there: *a delegation that declared the requirement cannot lose it by naming a
 * narrower gate list.* `runWorkEvidence` and `scope` did not, and the asymmetry
 * became reachable in one click when #2063 added a "re-run only the failed
 * gates" button, which by construction always sends a proper subset.
 *
 * The failure that closes: a run with `gateIds: ['unit']` executes `unit`
 * alone, {@link aggregateRunStatus} sees one `passed`, and the run is `passed` —
 * recorded against the worktree's contract task, which `getVerifiableTask`
 * adopts because a Web run carries no `taskId`. A contract declaring
 * `requireScopeClean: true` would have a green run on its record with
 * `scope.allow` never evaluated and no work evidence ever established. So the
 * two gates that judge the *contract* (rather than the repository's own
 * criteria) are forced back in whenever the contract asked for them. Whether
 * such a run may move the task is a separate question: {@link coversContract}.
 *
 * `scope` becomes `explicit`, not `implicit`: the caller did not name it, but a
 * declaration did, and a skip of a gate somebody required has to count against
 * the run (the same reading #1620 gave the detached-contract case).
 *
 * @param declared verify.yaml's gates followed by the contract's (#1791); the
 *        selection preserves this order, never the order `gateIds` was typed in
 * @param required built-ins a declaration has made non-optional; ORed with the
 *        request so `--gates env-clean` still works with the switch off (and
 *        honestly reports UNKNOWN, because no baseline was recorded)
 */
function selectGates(
  declared: ResolvedGate[],
  gateIds: string[] | undefined,
  required: RequiredBuiltinGates
): GateSelection | string {
  if (!gateIds) {
    return {
      runWorkEvidence: true,
      scope: 'implicit',
      runEnvClean: required.envClean,
      gates: declared,
    };
  }

  const known = new Set<string>([
    WORK_EVIDENCE_GATE_ID,
    SCOPE_GATE_ID,
    ENV_CLEAN_GATE_ID,
    ...declared.map((g) => g.id),
  ]);
  const unknown = gateIds.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    return `Unknown gate id(s): ${unknown.join(', ')}. Declared gates: ${[...known].join(', ')}.`;
  }

  const requested = new Set(gateIds);
  const selection: GateSelection = {
    runWorkEvidence: requested.has(WORK_EVIDENCE_GATE_ID) || required.workEvidence,
    scope: requested.has(SCOPE_GATE_ID) || required.scope ? 'explicit' : 'off',
    runEnvClean: requested.has(ENV_CLEAN_GATE_ID) || required.envClean,
    gates: declared.filter((gate) => requested.has(gate.id)),
  };
  if (
    !selection.runWorkEvidence &&
    selection.scope === 'off' &&
    !selection.runEnvClean &&
    selection.gates.length === 0
  ) {
    return 'gateIds selected no gates; a run with no gates has nothing to report.';
  }
  return selection;
}

/**
 * Whether a narrowed run still contains everything its contract asks for (Issue #4978).
 *
 * Only such a run may move the task: a pass of a part closed it as `succeeded` for good. Decided by
 * the sets, not by whether gates were named. A built-in the contract lists counts even with its flag
 * off; the ones an un-narrowed run adds by default do not, as no declaration asked for them.
 */
function coversContract(
  selection: GateSelection,
  declared: ResolvedGate[],
  contractGateIds: string[] | null,
  required: RequiredBuiltinGates
): boolean {
  const full: GateSelection | string = contractGateIds
    ? selectGates(declared, contractGateIds, required)
    : {
        runWorkEvidence: required.workEvidence,
        scope: required.scope ? 'explicit' : 'off',
        runEnvClean: required.envClean,
        gates: declared,
      };
  if (typeof full === 'string') return false;

  const selected = new Set(selection.gates.map((gate) => gate.id));
  return (
    (selection.runWorkEvidence || !full.runWorkEvidence) &&
    (selection.scope !== 'off' || full.scope === 'off') &&
    (selection.runEnvClean || !full.runEnvClean) &&
    full.gates.every((gate) => selected.has(gate.id))
  );
}

/**
 * Collapse gate verdicts into the run verdict.
 *
 * A `skipped` gate blocks `passed` on purpose. The primary-checkout guard skips
 * exactly the gates that would have judged the work, so reporting `passed`
 * would turn "we declined to check" into "we checked and it was fine" — the
 * inversion `skipped` exists to prevent.
 */
function aggregateRunStatus(
  gateStatuses: VerificationGateTerminalStatus[]
): VerificationRunTerminalStatus {
  if (gateStatuses.some((s) => s === 'failed' || s === 'timeout' || s === 'error')) return 'failed';
  if (gateStatuses.some((s) => s === 'skipped')) return 'error';
  return 'passed';
}

/** Everything the env-clean gate needs that is resolved before the run starts. */
interface EnvCleanContext {
  worktreeId: string;
  taskId: string | null;
  baseline: EnvSnapshot | null;
  decision: RequireEnvCleanDecision;
}

async function executeRun(
  db: Database.Database,
  runId: number,
  worktreeId: string,
  worktreePath: string,
  /** Issue #2043: which agent instance the run is judging, for the second witness. */
  instanceId: string | undefined,
  config: VerifyConfig,
  selection: GateSelection,
  baseRef: string | null,
  task: Task | null,
  detachedContract: Task | null,
  envClean: EnvCleanContext,
  /** Issue #2063: the operator's Stop switch for this run. */
  cancellation: RunCancellation,
  /** Issue #3884: handed back while a gate waits for its mutex. */
  slot: RunSlot
): Promise<VerificationRunTerminalStatus> {
  const { maxLogTailBytes, skipInPrimaryCheckout } = config.options;
  const { runWorkEvidence, gates } = selection;
  // Issue #2043. A thunk rather than a number so the store is read at the
  // instant the gate runs, not at the instant the run was set up — a turn can
  // finish in between.
  const agentEvidence: AgentWorkEvidence = {
    label: 'opencode session diff',
    fileCount: () =>
      namesOpencodeInstance(db, worktreeId, instanceId)
        ? opencodeWorkEvidenceFileCount(worktreeId, instanceId)
        : null,
  };
  // ORed with the repository-wide switch rather than replacing it (#1642): a
  // delegation may tighten the rule, never relax one the repository declared.
  const requireCommit = resolveRequireCommit(task?.contract ?? null, config);

  /**
   * The per-worktree environment, resolved on first use (#1771).
   *
   * Lazy because claiming an index writes to `~/.commandmate/worktree-index`,
   * and a run that reaches no command gate — work-evidence failed, the primary
   * checkout guard skipped everything — must leave nothing behind. It also has
   * to stay behind the env-clean gate below, which lists `~/.commandmate` and
   * would otherwise diff against a directory this very run had just created.
   */
  let gateEnvCache: Record<string, string> | null = null;
  const gateEnv = (): Record<string, string> => {
    gateEnvCache ??= {
      [WORKTREE_ID_ENV]: worktreeId,
      [WORKTREE_INDEX_ENV]: String(resolveWorktreeIndex(worktreeId)),
    };
    return gateEnvCache;
  };

  /**
   * Close an open gate row with the interval its evaluator measured.
   *
   * `finishedAt` is derived from the same clock reading `durationMs` was
   * measured against, so the stored pair is that measurement rather than a
   * second, later reading (#1625).
   */
  const close = (rowId: number, outcome: GateOutcome): GateOutcome => {
    finishGateResult(db, rowId, {
      status: outcome.status,
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs,
      logTail: outcome.logTail,
      executionWindow: {
        startedAt: outcome.startedAt,
        finishedAt: outcome.startedAt + outcome.durationMs,
      },
    });
    return outcome;
  };

  /**
   * Open the gate's row, run it, then close it.
   *
   * The row exists *before* the gate does anything, so a process that dies
   * mid-gate leaves a `running` row naming what it died in — which is what
   * {@link reconcileOrphanVerificationRuns} closes on the next start. Opening
   * and closing back to back (what this used to do) left that loop with nothing
   * to find, and an interrupted gate with no record at all.
   */
  const runGate = async (
    gateId: string,
    command: string,
    source: VerificationGateSource,
    evaluate: () => Promise<GateOutcome>
  ): Promise<GateOutcome> => {
    const row = createGateResult(db, runId, { gateId, command, source });
    return close(row.id, await evaluate());
  };

  /**
   * Record a gate that was never entered.
   *
   * Opened and closed on the spot: there is no execution to leave a `running`
   * row around, and the row carries {@link notRun}'s zero-length window.
   */
  const recordNotRun = (
    gateId: string,
    command: string,
    source: VerificationGateSource,
    reason: string
  ): GateOutcome => {
    const outcome = notRun(reason);
    const row = createGateResult(db, runId, { gateId, command, source });
    return close(row.id, outcome);
  };

  const statuses: VerificationGateTerminalStatus[] = [];

  /**
   * Write a row for every gate this run will not reach, and why.
   *
   * Shared by the two reasons a run stops early — the work-evidence gate found
   * nothing to judge, and Issue #2063's cancel — because "the report must show
   * what was NOT run" is the same requirement either way. A run that simply
   * ended with rows missing is indistinguishable from one whose gates all
   * passed, which is the inversion `skipped` exists to prevent.
   */
  const recordRemainder = (
    reason: string,
    remaining: { scope: boolean; envClean: boolean; gates: readonly ResolvedGate[] }
  ): void => {
    if (remaining.scope) {
      recordNotRun(SCOPE_GATE_ID, SCOPE_GATE_COMMAND, 'builtin', reason);
    }
    if (remaining.envClean) {
      recordNotRun(ENV_CLEAN_GATE_ID, ENV_CLEAN_GATE_COMMAND, 'builtin', reason);
    }
    for (const gate of remaining.gates) {
      recordNotRun(gate.id, gate.command, gate.source, reason);
    }
  };

  /**
   * Close the run out as `cancelled`, recording what it never got to.
   *
   * Returns the verdict directly rather than going through
   * {@link aggregateRunStatus}: those rows are `skipped`, and the aggregate
   * would turn an operator's deliberate Stop into `error` — "we could not
   * judge" — which reads as a fault in the runner rather than a choice a human
   * made.
   */
  const cancelledHere = (remaining: {
    scope: boolean;
    envClean: boolean;
    gates: readonly ResolvedGate[];
  }): VerificationRunTerminalStatus => {
    recordRemainder(CANCELLED_NOT_REACHED_LOG, remaining);
    return 'cancelled';
  };

  if (runWorkEvidence) {
    const outcome = await runGate(
      WORK_EVIDENCE_GATE_ID,
      WORK_EVIDENCE_GATE_COMMAND,
      'builtin',
      () => evaluateWorkEvidence(worktreePath, baseRef, requireCommit, agentEvidence)
    );

    if (outcome.status !== 'passed') {
      // Nothing was produced, so every command gate below would be judging the
      // base commit. Record them as skipped so the run shows what was not run.
      recordRemainder(WORK_EVIDENCE_SKIP_LOG, {
        scope: selection.scope !== 'off',
        envClean: selection.runEnvClean,
        gates,
      });
      return outcome.status === 'failed' ? 'not_started' : 'error';
    }
    statuses.push(outcome.status);
    if (cancellation.cancelled) {
      return cancelledHere({
        scope: selection.scope !== 'off',
        envClean: selection.runEnvClean,
        gates,
      });
    }
  }

  if (selection.scope !== 'off') {
    // A detached contract is decided before the gate would run, so its row is
    // recorded rather than executed.
    const outcome = detachedContract
      ? recordNotRun(
          SCOPE_GATE_ID,
          SCOPE_GATE_COMMAND,
          'builtin',
          scopeSkipDetachedContract(detachedContract.id, detachedContract.status)
        )
      : await runGate(SCOPE_GATE_ID, SCOPE_GATE_COMMAND, 'builtin', () =>
          evaluateScope(
            worktreePath,
            task?.contract.scope ?? null,
            task?.contract.success.requireScopeClean ?? false,
            baseRef,
            task?.contractPath ?? null
          )
        );
    // A skipped scope gate in the default selection is usually not a declined
    // check: no contract declared a scope, so there was no assertion to test.
    // Counting it would turn every contract-less run into `error` (see
    // aggregateRunStatus). It *is* a declined check when the caller asked for
    // scope by name, and when a contract exists that this run could not attach
    // to — that second case is how a run reported `passed` while the scope it
    // was supposed to judge went unexamined (#1620).
    const declined = selection.scope === 'explicit' || detachedContract !== null;
    // Issue #4463 (review 2 P1-3): a git that never returned judged nothing. The run closes
    // `error` (exit 99) as the work-evidence path does, never `failed` (exit 20).
    if (outcome.status === 'error' && isGitTimeoutLog(outcome.logTail)) {
      recordRemainder(SCOPE_GIT_TIMEOUT_REMAINDER_LOG, { scope: false, envClean: selection.runEnvClean, gates });
      return 'error';
    }
    if (outcome.status !== 'skipped' || declined) {
      statuses.push(outcome.status);
    }
    if (cancellation.cancelled) {
      return cancelledHere({ scope: false, envClean: selection.runEnvClean, gates });
    }
  }

  if (selection.runEnvClean) {
    // Measured before the command gates, not after: the pair of snapshots spans
    // the agent's working window, and the gates below are the repository's own
    // declared commands. A `test:e2e` gate that starts a server would otherwise
    // be reported as the agent leaking one.
    const outcome = await runGate(ENV_CLEAN_GATE_ID, ENV_CLEAN_GATE_COMMAND, 'builtin', () =>
      evaluateEnvClean({
        worktreeId: envClean.worktreeId,
        worktreePath,
        taskId: envClean.taskId,
        baseline: envClean.baseline,
        sources: envClean.decision.sources,
        ignoreHomeEntries: config.options.envCleanIgnoreHomeEntries,
      })
    );
    statuses.push(outcome.status);
    if (cancellation.cancelled) {
      return cancelledHere({ scope: false, envClean: false, gates });
    }
  }

  const isPrimaryCheckout = skipInPrimaryCheckout && sameRealPath(worktreePath, process.cwd());

  for (const [index, gate] of gates.entries()) {
    // Read at the top of every iteration rather than only when a gate finishes:
    // the switch may have been thrown while the previous gate was closing its
    // row, and the next `npm run build` must not start regardless.
    if (cancellation.cancelled) {
      return cancelledHere({ scope: false, envClean: false, gates: gates.slice(index) });
    }
    if (isPrimaryCheckout) {
      // The server process runs out of this directory. A `build` here replaces
      // the chunks the running app is serving mid-flight and breaks the live UI
      // — observed twice before this guard existed.
      statuses.push(
        recordNotRun(gate.id, gate.command, gate.source, PRIMARY_CHECKOUT_SKIP_LOG).status
      );
      continue;
    }

    const outcome = await runGate(gate.id, gate.command, gate.source, () =>
      runCommandGate(gate, worktreePath, maxLogTailBytes, gateEnv(), cancellation, slot, { runId, worktreeId })
    );
    statuses.push(outcome.status);
    if (outcome.noVerdict && !cancellation.cancelled) {
      // Issue #4463 (review 2 P2): its descendants outlived the kill and could not be confirmed
      // gone. No verdict (exit 99), and nothing more is started beside them.
      recordRemainder(ORPHAN_REMAINDER_LOG, { scope: false, envClean: false, gates: gates.slice(index + 1) });
      return 'error';
    }
  }

  // The loop's own check cannot see a cancel that landed during the LAST gate:
  // there is no next iteration to read it. Without this the run would be
  // aggregated from a trailing `skipped` and reported as `error`.
  if (cancellation.cancelled) return 'cancelled';

  return aggregateRunStatus(statuses);
}

// =============================================================================
// Task contracts (#1545)
// =============================================================================

/**
 * Translate a run verdict into the event that closes the task.
 *
 * `error` maps to `verify_failed`: no verdict was reached, and a task that could
 * not be verified is not a task that passed. Leaving it in `verifying` forever
 * would be a worse lie than calling it failed — the reason is recorded in the
 * run's `config` gate log_tail.
 */
function taskEventForRunStatus(status: VerificationRunTerminalStatus): TaskEvent {
  switch (status) {
    case 'passed':
      return 'verify_passed';
    case 'not_started':
      return 'verify_not_started';
    case 'cancelled':
      return 'cancel';
    default:
      return 'verify_failed';
  }
}

/**
 * Raise a task event, tolerating a task that vanished mid-run.
 *
 * A deleted worktree takes its tasks with it; the run's own record is already
 * written by then, so failing here would lose a verdict that exists.
 *
 * Whether the event is allowed is the state machine's decision, not this
 * module's — a run against an already-`succeeded` task is refused there, and the
 * refusal is recorded in `task_events` instead of vanishing.
 */
function recordTaskTransition(
  db: Database.Database,
  taskId: string,
  event: TaskEvent,
  runId?: number
): void {
  try {
    applyTaskEvent(db, taskId, event, runId === undefined ? undefined : { runId });
  } catch (error) {
    logger.warn('task-transition-failed', {
      taskId,
      event,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Resolve the task this run belongs to.
 *
 * An explicit `taskId` wins even when the row is gone — the caller asserted the
 * attribution and the run should record it — so a missing row yields no task to
 * transition, not an error. It also wins over the task's status: naming a task
 * is the caller saying "this run is about that contract", which is what lets a
 * `wait --verify` still judge a contract whose agent already verified itself
 * and closed the task (#1620).
 */
function resolveTask(db: Database.Database, input: RunVerificationInput): Task | null {
  if (input.taskId !== undefined) {
    // Issue #4490 §4b: a task of a deleted worktree is no contract for this run.
    const named = getTask(db, input.taskId);
    return named && !isArchivedWorktreeId(named.worktreeId) ? named : null;
  }
  return getVerifiableTask(db, input.worktreeId);
}

/**
 * A contract this worktree has that the run could not be attached to.
 *
 * The scope gate skips whenever no task resolves, and that skip is forgiven so
 * a repository without contracts is not permanently `error`. The forgiveness
 * was load-bearing for a case it was never meant to cover: once an agent's own
 * `commandmate verify` moved its task to `succeeded`, the orchestrator's run
 * resolved nothing, skipped scope, and reported `passed` — a green verdict on a
 * declaration nothing had read (#1620).
 *
 * Reported only when the contract actually asked for a clean scope: a contract
 * with `requireScopeClean: false` would have skipped while fully attached, so
 * nothing was declined by losing it.
 *
 * @returns the closed task, or null when there is genuinely nothing to judge
 */
function findDetachedContract(
  db: Database.Database,
  input: RunVerificationInput,
  task: Task | null
): Task | null {
  // A resolved task, or a caller that named one, is an attributed run.
  if (task !== null || input.taskId !== undefined) return null;

  const [latest] = listTasks(db, input.worktreeId, 1);
  // `pending` is not detached: nothing was sent, so no run can be about it yet.
  // Anything resolvable would already have come back from resolveTask.
  if (!latest || latest.status === 'pending') return null;
  return latest.contract.success.requireScopeClean ? latest : null;
}

/**
 * Tell the operator's phone that a run did not pass (Issue #2000).
 *
 * Called from both terminal paths — the synchronous config failure and the
 * executed run — because both leave the caller with no verdict and something to
 * fix. Whether it actually notifies (a contract run does not) and how it is
 * logged belongs to `push/failure-push-notifier`; this wrapper exists only to
 * gather the failing gate ids and to guarantee that a broken notifier cannot
 * take a verification run down with it.
 *
 * Fire-and-forget: the run's verdict is already recorded and the caller is
 * waiting on it.
 */
function notifyRunFailure(
  db: Database.Database,
  input: RunVerificationInput,
  runId: number,
  taskId: string | null,
  status: VerificationRunTerminalStatus
): void {
  let failedGateIds: string[] | undefined;
  try {
    failedGateIds = getVerificationRun(db, runId)
      ?.gates.filter((gate) => gate.status !== 'passed' && gate.status !== 'skipped')
      .map((gate) => gate.gateId);
  } catch {
    // The row is gone (worktree deleted mid-run). The notification is still
    // worth sending; it just cannot name the gates.
  }

  void notifyVerificationFailurePush({
    worktreeId: input.worktreeId,
    runId,
    taskId,
    status,
    trigger: input.trigger,
    instanceId: input.instanceId ?? null,
    failedGateIds,
  }).catch(() => {});
}

/**
 * Open a verification run and execute it in the background.
 *
 * Returns as soon as the run row exists, so an HTTP caller gets an id it can
 * poll instead of holding a connection open for the length of a test suite.
 * Use {@link waitForVerification} to await the verdict.
 *
 * @throws VerificationConflictError when the worktree already has an open run
 */
export async function startVerification(
  input: RunVerificationInput
): Promise<{ runId: number }> {
  const db = getDbInstance();

  // Issue #4494: a row this process failed to close would otherwise refuse this run for good.
  closeUnclosedRuns(db);
  const existing = getRunningVerificationRun(db, input.worktreeId);
  if (existing) {
    throw new VerificationConflictError(input.worktreeId, existing.id);
  }

  const task = resolveTask(db, input);
  // Deliberately not folded into `taskId` below: the run did not judge this
  // contract, and recording it would put a verdict-less run in that task's
  // history. It is named in the scope gate's log_tail instead.
  const detachedContract = findDetachedContract(db, input, task);
  const taskId = input.taskId ?? task?.id ?? null;
  // An explicit gateIds always wins: `verify --gates lint` must mean lint even
  // when the contract asks for more.
  const contractGateIds = task ? resolveContractGateIds(task.contract) : null;
  const gateIds = input.gateIds ?? contractGateIds ?? undefined;

  let config: VerifyConfig | null = null;
  let configFailure: string | null = null;
  try {
    config = loadVerifyConfig(input.worktreePath);
    if (!config) {
      configFailure =
        `${VERIFY_CONFIG_RELATIVE_PATH} not found in ${input.worktreePath}. ` +
        'Declare the repository verification gates there before running verification.';
    }
  } catch (error) {
    configFailure =
      error instanceof VerifyConfigError
        ? error.message
        : `Failed to read ${VERIFY_CONFIG_RELATIVE_PATH}: ${(error as Error).message}`;
  }

  // Resolved before gate selection because it can add a gate to it (#1740).
  const envCleanDecision = resolveRequireEnvClean(task?.contract ?? null, config);

  /**
   * Built-ins a declaration has made non-optional for this run (Issue #2063).
   *
   * Read from the contract this run is actually attached to — the same rule
   * `requireCommit` and the #1791 gate merge follow, because a run that could
   * not attach to a contract is not a run about that contract. The exception is
   * `scope`: a *detached* contract that asked for a clean scope still forces the
   * gate, so the row #1620 records ("this contract was NOT judged") survives a
   * narrowed run instead of vanishing with it.
   */
  const requiredBuiltins: RequiredBuiltinGates = {
    workEvidence: task?.contract.success.requireWorkEvidence ?? false,
    scope: (task?.contract.success.requireScopeClean ?? false) || detachedContract !== null,
    envClean: envCleanDecision.required,
  };

  let selection: GateSelection | null = null;
  // A narrowed run has to show it covers the contract, so one whose selection
  // cannot be resolved (no config, an unknown id) never does (#4978).
  let coversTask = !input.gateIds;
  if (config && !configFailure) {
    // Contract gates come from the task this run is actually about (#1791), so
    // a detached contract contributes none — the same rule `requireCommit`
    // follows, and for the same reason: that run is not about that contract.
    const declared = declaredGates(config, task ? contractGateDefinitions(task.contract) : []);
    if (typeof declared === 'string') {
      configFailure = declared;
    } else {
      const selected = selectGates(declared, gateIds, requiredBuiltins);
      if (typeof selected === 'string') {
        configFailure = selected;
      } else {
        selection = selected;
        coversTask ||= coversContract(selected, declared, contractGateIds, requiredBuiltins);
      }
    }
  }

  const baseRef = config ? await resolveBaseRef(config, input.worktreePath) : null;

  const run = createVerificationRun(db, {
    worktreeId: input.worktreeId,
    trigger: input.trigger,
    instanceId: input.instanceId ?? null,
    taskId,
    baseRef,
  });

  // A run of only a part of what the contract asks for sends the task no event
  // at all, whatever it ends as; its result stays in the run record (#4978).
  // For the rest, whether the task moves is the state machine's call (#1548).
  // It refuses `verify_started` from `succeeded`/`cancelled`, so an unrelated
  // manual run still cannot walk back a recorded verdict — while a `failed`
  // task, which a retry legitimately reopens, is no longer excluded by a status
  // check that could not tell the two apart.
  const trackedTask = coversTask ? task : null;

  if (!config || !selection) {
    // Closed synchronously: there is no work to schedule, and leaving the row
    // `running` would block the next request for this worktree on a run that
    // will never move.
    // Recorded, not run: this row carries a message about a config that could
    // not be loaded, so like any gate that never executed it gets a zero-length
    // window at the moment the failure was recorded (#1625).
    const recordedAt = Date.now();
    const row = createGateResult(db, run.id, {
      gateId: CONFIG_GATE_ID,
      command: VERIFY_CONFIG_RELATIVE_PATH,
      source: 'builtin',
    });
    finishGateResult(db, row.id, {
      status: 'error',
      exitCode: null,
      durationMs: 0,
      logTail: configFailure,
      executionWindow: { startedAt: recordedAt, finishedAt: recordedAt },
    });
    // Issue #4494: a failed write no longer throws out of here with the row left `running`; the
    // first write is synchronous, so a row that can be written is closed before this returns.
    void closeRunRow(db, run.id, 'error');
    logger.warn('verification-config-unusable', { runId: run.id, worktreeId: input.worktreeId });
    // Issue #2000: an unusable config leaves the verdict as absent as a red
    // gate does, and the operator's next move is the same — so this path
    // notifies too, subject to the same contract-task exclusion.
    notifyRunFailure(db, input, run.id, taskId, 'error');
    if (trackedTask) {
      // The run opened and immediately errored, so the task passes through
      // `verifying` the same way it would for gates that ran: an unusable config
      // means this task can never be shown to have passed, and going straight to
      // `verify_failed` would be a transition the machine has no rule for.
      recordTaskTransition(db, trackedTask.id, 'verify_started', run.id);
      recordTaskTransition(db, trackedTask.id, 'verify_failed', run.id);
    }
    return { runId: run.id };
  }

  if (trackedTask) {
    recordTaskTransition(db, trackedTask.id, 'verify_started', run.id);
  }

  // Issue #2063. Registered before the background work is scheduled and after
  // every early return above, so a `cancel` that arrives on the very next tick
  // finds a switch to throw, and a run that closed synchronously never leaves
  // one behind.
  const cancellation = new RunCancellation();
  cancellations.set(run.id, cancellation);

  const resolvedConfig = config;
  const resolvedSelection = selection;
  // Read once, up front: the baseline is a file, and a run that took minutes
  // must be judged against the snapshot the task started from, not against
  // whatever is on disk when the gate finally executes.
  const envCleanContext: EnvCleanContext = {
    worktreeId: input.worktreeId,
    taskId,
    baseline: resolvedSelection.runEnvClean && taskId ? loadEnvSnapshot(taskId) : null,
    decision: envCleanDecision,
  };
  const slot = new RunSlot();
  const completion = (async (): Promise<VerificationRunTerminalStatus> => {
    // Issue #3909: the run's first wait for a slot is abandonable too, as the
    // re-take after a mutex wait has been since #3884 N3. A run cancelled here
    // used to stay queued (and `running`, holding its worktree) until one of
    // the two executing gates ended, so the cancel endpoint answered
    // `requested`. An abandoned wait holds no slot; `slot.release()` below is
    // idempotent, so the `finally` hands nothing back for it.
    await slot.acquire(false, cancellation);
    let terminalStatus: VerificationRunTerminalStatus = 'error';
    try {
      // Cancelled while queued behind MAX_CONCURRENT_VERIFICATIONS: nothing was
      // ever spawned, so there is nothing to kill and no gate row to write —
      // just the verdict the operator asked for.
      if (cancellation.cancelled) {
        terminalStatus = await closeRunRow(db, run.id, 'cancelled');
        return terminalStatus;
      }

      const status = await executeRun(
        db,
        run.id,
        input.worktreeId,
        input.worktreePath,
        input.instanceId,
        resolvedConfig,
        resolvedSelection,
        baseRef,
        task,
        detachedContract,
        envCleanContext,
        cancellation,
        slot
      );
      // Issue #4494: the status the row was actually closed with. A verdict whose write failed
      // is not one, so the task and the notification below hear `error`, as the row says.
      terminalStatus = await closeRunRow(db, run.id, status);
      return terminalStatus;
    } catch (error) {
      logger.error('verification-run-crashed', {
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
      // A row that is gone (worktree deleted mid-run) is left alone; one that cannot be written
      // is retried, bounded, and then closed by the next run (Issue #4494).
      terminalStatus = await closeRunRow(db, run.id, 'error');
      return 'error';
    } finally {
      if (trackedTask) {
        recordTaskTransition(db, trackedTask.id, taskEventForRunStatus(terminalStatus), run.id);
      }
      // Issue #2000. In the `finally` so a crashed run (which is recorded as
      // `error` in the catch above) notifies exactly like a judged one, and
      // after the task transition so the run's own history is complete before
      // anything is said about it.
      notifyRunFailure(db, input, run.id, taskId, terminalStatus);
      slot.release();
      inFlight.delete(run.id);
      cancellations.delete(run.id);
    }
  })();

  inFlight.set(run.id, completion);
  return { runId: run.id };
}
