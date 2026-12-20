/**
 * The reference reading of "whose run does `run-server.sh` act on" (Issue #4814, PR-B of the design
 * design-4525-4683r2-v2.md: table T2 and M5; the design's test name 4683 is read as 4814 here).
 *
 * It imports neither src/ nor scripts/: the answers are written out from the rules of the design —
 *
 *   M4  a destructive act of `up`'s trap (stop the server, release the lock, remove the socket directory,
 *       write `status`) is decided by the values the run fixed in memory when it forked (run_id,
 *       server_pid, server_lstart, lock_token, port, run_dir, sock_dir), never by reading uat-run.state
 *       again. A pid whose start time is not the recorded one is not stopped. The trap writes only a state
 *       that still records its own run_id, and never makes one that is gone. The form (new / old) is
 *       the memory's lock_token's.
 *   N1  `down` reads the state once (the copy), and every write to it and the comparison of the shared-file
 *       record are made while the lock is still this run's — before the release. `status` is written as
 *       expected first (`stopped`, or `stop-refused-lock` when the lock's record is another run's) and
 *       written again only when the release did not release (deferred / not-head / unknown: the lock is
 *       still held); `kept` writes nothing again. `isolation` is read from the copy. The record names its
 *       run (`RUN_ID`). `up`'s success end writes only its own state, else it fails
 *       `state-owned-by-another-run` (and the trap undoes the run from memory).
 *   9   `up` refuses a run dir whose state records an owner that is alive, whatever its status; an ended
 *       status (stopped / cleaned / failed) with no owner recorded at all, or with every owner gone,
 *       is let through. The refusal offers another --run-dir first.
 *   M5  `up` and `cleanup` refuse (exit 2) before they make anything when CM_RUN_LOCK_DIR is set and
 *       CM_UAT_SOCK_BASE is not, or when either is a relative path. The places are not moved.
 *
 * Words: O is the run that acts (the old `up` / `down`), N the run that came after it on the same run dir.
 * Every observation is a flat record of strings / numbers; a row's keys are its own.
 */

export type Outcome = Record<string, string | number>;

// ------------------------------------------------------------------ table T2

/**
 * The rows of T2 (design §2-2), each made the way the test file says, plus the variants of row 7 by the
 * release's answer (7u: unknown, 7k: kept) and 1r (a pid whose start time is not the recorded one), and
 * 9 split by the ended status (9, 9-cleaned, 9-failed) with 9d (every owner gone) as its negative control.
 */
export const ROW_VALUES: readonly string[] = [
  '1',
  '1r',
  '2',
  '2k',
  '3',
  '4',
  '4p',
  '4t',
  '5',
  '6',
  '7',
  '7u',
  '7k',
  '7a',
  '7b',
  '7c',
  '7d',
  '8',
  '9',
  '9-cleaned',
  '9-failed',
  '9n',
  '9r',
  '9d',
  '10',
];

/** The expected answer, by row (the design's "新" column). */
export function ownerRaceOracle(row: Record<string, unknown>): Outcome {
  switch (row.row as string) {
    case '1':
      // O's trap on its own run: stopped, released, removed, failed (as before).
      return { server: 'dead', sockDir: 'absent', lock: 'absent', status: 'failed' };
    case '1r':
      // The memory's server_lstart is not the live pid's: its number may be somebody else's — not stopped.
      return { server: 'alive', lock: 'present', status: 'failed-server-left' };
    case '2':
      // Same lock: O's `up` is alive (up_pid) though its status says stopped — N is refused; O's trap acts on O.
      return { upExit: 1, newServer: 'none', runId: 'old', status: 'failed' };
    case '2k':
      // The lock is another run's (kept) after O's server is shown gone: failed, the socket dir goes.
      return { server: 'dead', status: 'failed', sockDir: 'absent', tmux: 'dead', lockToken: 'another' };
    case '3':
      // O's trap before go: N's socket dir and state are N's.
      return { newServer: 'alive', newTmux: 'alive', newSockDir: 'present', status: 'up' };
    case '4':
      // O's trap after go, N a whole run under another lock: nothing of N is touched.
      return { newServer: 'alive', newTmux: 'alive', newSockDir: 'present', status: 'up', lockB: 'new' };
    case '4p':
      // N half written (run_id … sock_dir, no server_pid): its tmux, dir and state stay.
      return { newUp: 'alive', newTmux: 'alive', newSockDir: 'present', status: 'starting' };
    case '4t':
      // N with server_pid and no lock_token: its child is not stopped (O's form is O's lock_token).
      return { newServer: 'alive', newTmux: 'alive', status: 'starting' };
    case '5':
      // O's success end meets N's state: it fails, O's trap undoes O from memory, N's state is not written.
      return { exit: 1, reason: 'owned-by-another', status: 'starting', upPid: 'kept', oldServer: 'dead', lockA: 'absent' };
    case '6':
      // O's down on its own run (as before).
      return { exit: 0, server: 'dead', status: 'stopped', lock: 'absent', sockDir: 'absent' };
    case '7':
      // N1: the status is O's before the release; N, there after it, keeps its own.
      return { exit: 0, atRelease: 'stopped', status: 'starting', runId: 'new' };
    case '7u':
      // Expected stopped, the release answers unknown (the lock is still held): written again.
      return { exit: 1, atRelease: 'stopped', status: 'stop-refused-lock' };
    case '7k':
      // The lock's record is another run's: stop-refused-lock is the expected value, written before.
      return { exit: 1, atRelease: 'stop-refused-lock', status: 'stop-refused-lock' };
    case '7a':
      // server_pid_stopped is written right after the stop, before the release (as before).
      return { exit: 0, atReleaseStopped: 'recorded' };
    case '7b':
      // isolation is the copy's (own-home): a change is recorded, not a failure.
      return { exit: 0, atReleaseShared: 'yes' };
    case '7c':
      // shared_changed / opencode_v1_real_changed are O's, written before the release; N's state has neither.
      return { atReleaseShared: 'no', atReleaseOpencode: 'no', newShared: 'absent', newOpencode: 'absent' };
    case '7d':
      // O's record is compared before the release: the change made during O's run fails it.
      return { exit: 1, named: 'yes' };
    case '8':
      // The state is gone: O's trap stops O's server from memory, and makes no state.
      return { server: 'dead', lock: 'absent', sockDir: 'absent', stateFile: 'absent' };
    case '9':
    case '9-cleaned':
    case '9-failed':
    case '9r':
      // An ended status with a live owner (its own, or a number used again) is refused.
      return { verdict: 'refused', offersAnotherRunDir: 'yes' };
    case '9n':
      // An ended status with no owner recorded (it failed before the fork): let through.
      return { verdict: 'passed', offersAnotherRunDir: 'no' };
    case '9d':
      // An ended status whose owners are all gone: let through (as before).
      return { verdict: 'passed', offersAnotherRunDir: 'no' };
    case '10':
      // cleanup of a leftover whose owners are gone: cleaned (as before).
      return { exit: 0, sockDir: 'absent', tmux: 'dead', status: 'cleaned' };
    default:
      throw new Error(`unknown row ${String(row.row)}`);
  }
}

// ------------------------------------------------------------------ M5

/**
 * The two variables of the place: the lock alone named, a relative lock, a relative socket base, both
 * named, neither (the defaults, /tmp), the socket base alone (deadline-guard.sh's form: §3-4 refuses only
 * the lock without the socket base).
 */
export const BASE_VALUES: readonly string[] = ['lock-only', 'relative-lock', 'relative-sock', 'both', 'neither', 'sock-only'];

export function sameBaseOracle(row: Record<string, unknown>): Outcome {
  switch (row.base as string) {
    case 'lock-only':
      return { rc: 1, error: 'lock-without-sock' };
    case 'relative-lock':
    case 'relative-sock':
      return { rc: 1, error: 'relative' };
    case 'both':
    case 'neither':
    case 'sock-only':
      return { rc: 0, error: 'none' };
    default:
      throw new Error(`unknown base ${String(row.base)}`);
  }
}
