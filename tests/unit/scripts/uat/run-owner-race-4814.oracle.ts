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
 *       the memory's lock_token's. In the new form (a lock_token) a pid whose start time was not recorded is
 *       not stopped either; before go, the child is signalled only when its start time is the memory's.
 *   N1  `down` reads the state once (the copy), and every write to it and the comparison of the shared-file
 *       record are made after the stop and before the release, only into a state that still records the
 *       copy's run. (r2 §0: the destructive acts are closed — decided by memory; the writes are not: after
 *       the stop the same lock's next `up` may come in, and between the look at run_id and the write it
 *       can still get old values. That window is a known limit, #4906; row 7n holds the order it can be
 *       made in without a seam in the product.) `status` is written as
 *       expected first (`stopped`, or `stop-refused-lock` when the lock's record is another run's) and
 *       written again only when the release did not release (deferred / not-head / unknown: the lock is
 *       still held); `kept` writes nothing again. `isolation` is read from the copy. The record names its
 *       run (`RUN_ID`, the last line; the record is published whole) and is compared only when it is the
 *       copy's run's, from one read; a record without the line (the older form) is compared as before.
 *       `up`'s success end writes only its own state, else it fails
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
 * r2 adds: 1e (no start time recorded, new form), 2h (N holds the same lock, O's trap meets its state), 3l /
 * 3l-same (before go, the child's start time), 3k (before go, the release does not release), 5d (N's state
 * before db_path), 7b-i (the file's isolation changed after the stop), 7d-r / 7d-o (a record of another run /
 * of the older form) and 7n (the same lock's next `up` between the stop and the writes: a known limit).
 * r3b adds: 6k (the look again just before down's signal sees another start time) and u-alive / u-ended (`up`
 * cannot read its child's start time: the child is not signalled); r3 4-1 adds rec-dir (the record's place
 * holds a directory); r4 adds rec-dir-items and rec-fifo (refused before the temporary file and the mv).
 */
export const ROW_VALUES: readonly string[] = [
  '1',
  '1r',
  '1e',
  '2',
  '2h',
  '2k',
  '3',
  '3l',
  '3l-same',
  '3k',
  '4',
  '4p',
  '4t',
  '5',
  '5d',
  '6',
  '6k',
  'u-alive',
  'u-ended',
  'rec-dir',
  'rec-dir-items',
  'rec-fifo',
  '7',
  '7u',
  '7k',
  '7a',
  '7b',
  '7b-i',
  '7c',
  '7d',
  '7d-r',
  '7d-o',
  '7n',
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
      // The memory's server_lstart is not the live pid's: its number may be somebody else's — not stopped. The
      // lock and the socket dir stay for `down` / the next run; the private tmux is stopped.
      return { server: 'alive', sockDir: 'present', tmux: 'dead', lock: 'present', status: 'failed-server-left' };
    case '1e':
      // New form (lock_token) with no start time in memory: the pid cannot be shown to be the one forked — not
      // stopped, as 1r.
      return { server: 'alive', sockDir: 'present', tmux: 'dead', lock: 'present', status: 'failed-server-left' };
    case '2h':
      // N holds the same lock and the state is N's: O's trap (its server gone) touches nothing of N.
      return { newServer: 'alive', lockA: 'new', newSockDir: 'present', newTmux: 'alive', status: 'up', runId: 'new' };
    case '3l':
      // Before go, the pid in memory is alive but did not start when the memory says: not signalled.
      return { child: 'alive', status: 'failed' };
    case '3l-same':
      // Negative control: the same start time — the child is this run's and is stopped.
      return { child: 'dead', status: 'failed' };
    case '3k':
      // Before go, the release does not release (deferred): the status is written again, the lock stays.
      return { status: 'failed-lock-left', lock: 'present' };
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
    case '5d':
      // N's state there before db_path: db_path is not written into it, `up` fails the same way.
      return { exit: 1, reason: 'owned-by-another', dbPath: 'absent', status: 'starting', oldServer: 'dead', lockA: 'absent' };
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
    case '7b-i':
      // The copy says own-home, the file says 1 by the time of the comparison: the copy's (recorded, not a failure).
      return { exit: 0, shared: 'yes' };
    case '7c':
      // shared_changed / opencode_v1_real_changed are O's, written before the release; N's state has neither.
      return { atReleaseShared: 'no', atReleaseOpencode: 'no', newShared: 'absent', newOpencode: 'absent' };
    case '7d':
      // O's record is compared before the release: the change made during O's run fails it.
      return { exit: 1, named: 'yes' };
    case '7d-r':
      // The record is another run's (its RUN_ID): not compared, exit 1, named as that run's; nothing of the
      // comparison is written.
      return { exit: 1, otherRun: 'yes', shared: 'absent', opencode: 'absent' };
    case '7d-o':
      // A record of the older form (no RUN_ID): compared as before.
      return { exit: 1, named: 'yes' };
    case '6k':
      // The look again just before the signal sees another start time: nothing is sent, the server lives, the
      // lock stays, down refuses (r3b).
      // The first look passed on the real time (no refusal of it); the one refusal is the look again's (r4).
      return { exit: 1, server: 'alive', status: 'stop-refused', lock: 'present', looks: 'again', firstLook: 'passed', refusalsOnTheLookAgain: 1 };
    case 'u-alive':
      // up cannot read its child's start time: no KILL; it fails before go, and the child, never given go,
      // withdraws by itself once up is gone (r3b §1). The lock is released.
      return { exit: 1, childSignalled: 'no', childWithdrew: 'yes', lock: 'absent', reason: 'server-lstart-unreadable' };
    case 'u-ended':
      // The child has ended already: reaped, and up fails with the handover's words for a child that ended.
      return { exit: 1, childSignalled: 'no', childWithdrew: 'yes', lock: 'absent', reason: 'exited-at-once' };
    case 'rec-dir':
      // The record's place holds a directory: the record is not made, `up` fails before its server (r3 4-1).
      return { exit: 1, server: 'none', recordInside: 'absent', status: 'failed', lock: 'absent' };
    case 'rec-dir-items':
      // A directory with an item of the temporary file's name and another: refused before anything is written,
      // its items as they were, byte for byte (r4).
      return { exit: 1, server: 'none', status: 'failed', lock: 'absent', items: 'as-before' };
    case 'rec-fifo':
      // A FIFO: refused before anything is written, the FIFO left a FIFO (r4).
      return { exit: 1, server: 'none', status: 'failed', lock: 'absent', place: 'fifo' };
    case '7n':
      // Known limit (r2 §0), in the order made here: O writes nothing into N's state, compares no record of N,
      // and its release answers kept (exit 1); N's server, lock, socket dir and tmux are N's.
      return { exit: 1, newServer: 'alive', lockA: 'new', newSockDir: 'present', newTmux: 'alive', status: 'up', runId: 'new' };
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
