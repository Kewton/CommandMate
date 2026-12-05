/**
 * The reference reading of "which leftover does `run-server.sh` stop" (Issue #4683, acceptance 2・3).
 *
 * It imports neither src/ nor scripts/: the answers are written out here from the rules of the brief —
 *
 *   - a leftover is stopped (its private tmux server killed, its socket directory removed, its state
 *     `status=cleaned`) only when every recorded owner — the state's `server_pid`, its process group
 *     (only in the new form, with `lock_token`), and the state's `up_pid` — is shown gone (ESRCH);
 *   - C1: a live owner of another run is never stopped, whatever the lock's generation (the leftover's
 *     `lock_token` equal to the current lock owner's token or not). With the same lock, the lock itself
 *     refuses the second caller (`another run holds`);
 *   - C2: what cannot be read or told is kept: an owner alive or unknown (EPERM, a pid that is not a
 *     number), no owner recorded at all, a `run-dir` pointer that is empty or not absolute, a state that
 *     is missing or unreadable, a state whose `sock_dir` names another directory. Kept is logged with the
 *     socket directory (`leftover kept`), so it can be removed by hand;
 *   - C4: kept is not a failure (exit 0), but an `up` whose own `--run-dir` holds the state of a run whose
 *     owners are not shown gone refuses (exit 1) before it writes that state;
 *   - C5: a leftover whose owners are all gone is stopped, as before (the negative control).
 *
 * One observation per row (the shape, not a yes/no):
 *   exit      the second caller's exit code
 *   reason    held (`another run holds`) | run-dir-live (C4's refusal) | none
 *   keptLog   stderr says `leftover kept` and names the leftover's socket directory
 *   owner     the leftover's live process (server / up / group member): alive | dead | none (never had one)
 *   sockDir   present | absent
 *   tmux      the leftover's private tmux server: alive | dead
 *   status    the leftover's state `status`, or `(no state)` / `(unreadable)`
 *   runId     same (the leftover's `run_id` is what it was) | changed | (no state)
 *   lock      the second caller's lock after the call: none | first (the leftover's token) | second | other
 */

export type Reason = 'held' | 'run-dir-live' | 'none';
export type Liveness = 'alive' | 'dead' | 'none';

export interface CleanupOutcome {
  exit: number;
  reason: Reason;
  keptLog: boolean;
  owner: Liveness;
  sockDir: 'present' | 'absent';
  tmux: 'alive' | 'dead';
  status: string;
  runId: 'same' | 'changed' | '(no state)';
  lock: 'none' | 'first' | 'second' | 'other';
}

// ------------------------------------------------------------------ table 1 (the Issue's 12 rows)

/** TMPDIR of the two callers: neither has one, both the same dir, two different dirs. */
export const TMPDIR_VALUES: readonly string[] = ['none', 'same', 'different'];
/** The leftover's owner (the first `up`'s server): still running, or killed. */
export const OWNER_VALUES: readonly string[] = ['alive', 'dead'];
/**
 * The lock's generation: the leftover's `lock_token` is the token of the lock the second caller takes
 * (the first `up` ran under the same CM_RUN_LOCK_DIR), or not (another CM_RUN_LOCK_DIR).
 */
export const GENERATION_VALUES: readonly string[] = ['same', 'different'];

export function cleanupTableOracle(row: Record<string, unknown>): CleanupOutcome {
  const alive = row.owner === 'alive';
  const sameLock = row.generation === 'same';
  if (alive && sameLock) {
    // C5: the lock is held by the live first run (its group) — refused before anything is looked at.
    return {
      exit: 1,
      reason: 'held',
      keptLog: false,
      owner: 'alive',
      sockDir: 'present',
      tmux: 'alive',
      status: 'up',
      runId: 'same',
      lock: 'first',
    };
  }
  if (alive) {
    // C1: another lock's live run — kept, and the second `up` goes on (C4).
    return {
      exit: 0,
      reason: 'none',
      keptLog: true,
      owner: 'alive',
      sockDir: 'present',
      tmux: 'alive',
      status: 'up',
      runId: 'same',
      lock: 'second',
    };
  }
  // C5: every owner gone — stopped, whichever lock it ran under.
  return {
    exit: 0,
    reason: 'none',
    keptLog: false,
    owner: 'dead',
    sockDir: 'absent',
    tmux: 'dead',
    status: 'cleaned',
    runId: 'same',
    lock: 'second',
  };
}

// ------------------------------------------------------------------ table 2 (C2・C4)

/**
 * The leftover's shape (`up-pid-retired`: what a successful `up` leaves — status=up, up_pid emptied —
 * once its server died). All but the last two are made by hand and met by `run-server.sh cleanup`; the
 * last two are a real `up` met by another one (another CM_RUN_LOCK_DIR, the same socket base).
 */
export const LEFTOVER_VALUES: readonly string[] = [
  'server-dead',
  'server-alive',
  'up-only-alive',
  'up-only-dead',
  'up-pid-retired',
  'no-owner-record',
  'pid-not-a-number',
  'pid-eperm',
  'group-eperm',
  'group-member-alive',
  'state-missing',
  'state-unreadable',
  'sock-dir-mismatch',
  'run-dir-empty',
  'run-dir-relative',
  'live-up-paused',
  'second-up-same-run-dir',
];

/** The shapes whose owners are all shown gone. */
const STOPPED = new Set(['server-dead', 'up-only-dead', 'up-pid-retired']);
/** The shapes with a live process of their own (the owner column). */
const LIVE_PROCESS = new Set(['server-alive', 'up-only-alive', 'group-member-alive', 'live-up-paused', 'second-up-same-run-dir']);

export function leftoverOracle(row: Record<string, unknown>): CleanupOutcome {
  const shape = row.leftover as string;
  if (STOPPED.has(shape)) {
    return {
      exit: 0,
      reason: 'none',
      keptLog: false,
      owner: 'dead',
      sockDir: 'absent',
      tmux: 'dead',
      status: 'cleaned',
      runId: 'same',
      lock: 'none',
    };
  }
  const owner: Liveness = LIVE_PROCESS.has(shape) ? 'alive' : shape === 'pid-eperm' || shape === 'group-eperm' ? 'dead' : 'none';
  let status = 'up';
  let runId: CleanupOutcome['runId'] = 'same';
  if (shape === 'state-missing') {
    status = '(no state)';
    runId = '(no state)';
  } else if (shape === 'state-unreadable') {
    status = '(unreadable)';
    runId = '(no state)';
  } else if (shape === 'live-up-paused') {
    status = 'starting';
  }
  return {
    // C4: kept is not a failure; the second `up` on a live run's run dir refuses.
    exit: shape === 'second-up-same-run-dir' ? 1 : 0,
    reason: shape === 'second-up-same-run-dir' ? 'run-dir-live' : 'none',
    keptLog: true,
    owner,
    sockDir: 'present',
    tmux: 'alive',
    status,
    runId,
    lock: 'none',
  };
}

// ------------------------------------------------------------------ C3

/**
 * The state is swapped, between the judgement and the act, for the record of another live server. What
 * was judged is what is acted on: the judged socket directory goes, nothing is signalled, and the swapped
 * state (another run_id) is not marked cleaned.
 */
export interface SwapOutcome {
  exit: number;
  sockDir: 'present' | 'absent';
  otherServer: 'alive' | 'dead';
  swappedStatus: string;
  swappedRunId: 'swapped' | 'other';
}

export function swapOracle(): SwapOutcome {
  return { exit: 0, sockDir: 'absent', otherServer: 'alive', swappedStatus: 'up', swappedRunId: 'swapped' };
}
