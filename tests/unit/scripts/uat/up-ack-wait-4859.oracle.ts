/**
 * The reference reading of "when does `run-server.sh up` say it started the server" (Issue #4859, K16's
 * recommendation A; worker-brief-4858 §4 table T4 and §10 M2・S1〜S4).
 *
 * It imports neither src/ nor scripts/: every answer is written out here from the invariants alone —
 *
 *   - I2: `up` ends with 0 only when the child made its receipt (`ack`: it goes on to exec the server).
 *     Otherwise it fails. After `up` made `go`, a child that ends without `ack`, or a wait that passes its
 *     limit, is `handoff-failed stage=ack` (state `failed`). A child that made `go` itself first (it
 *     withdrew before `up`'s signal) stays `handoff-failed stage=abort` (table D of #4288, unchanged);
 *   - I3: `up` does not remove `go` before it saw `ack`, the child's end or the wait's limit — so a child
 *     whose first look at `go` is late still finds it, makes `ack` and execs (seen in the row as: the
 *     server exec'd and the child did not withdraw);
 *   - the limit of the wait is the child's own deadline + 2 s (daily.sh's `DEADLINE + 2`): a child that
 *     never answers is given up between its deadline and deadline + 2 s + the stop of its group (S3);
 *   - a failed `up` after `go` leaves no child and no lock: the next taker gets the lock (S1・S4);
 *   - the known limit (S2): with `--wait-listen 0` nothing is watched after `ack`, so a server that dies
 *     right after its receipt still reads as `up` (exit 0). With `--wait-listen` > 0 that `up` fails;
 *   - a child that made `ack` and then ended is not `stage=ack` (`ack` is read again after the child's
 *     end, as run_lock_abort_settle does): it is the server that ended (W3).
 *
 * One observation per row:
 *   exit      `up`'s exit code
 *   stage     the `handoff-failed stage=<s>` that `up` said: ack | abort | none
 *   status    the state's `status` after `up`
 *   server    the recorded server pid, watched for a few seconds after `up` ended: exec (it runs the
 *             server entry, and carries no CM_VERIFY_TEST_* in its environment) | gone | waiting (alive,
 *             still the waiting bash) | exec-with-seams (the entry, but a test seam leaked into it)
 *   withdrew  the child marked that it withdrew (mark:child-withdrew)
 *   lockDir   the lock directory right after `up`: present | absent
 *   next      a fresh taker of the same lock: taken | refused
 *   ended     for the rows that wait for the limit: in-window | early | late; n/a for the others
 */

export type Stage = 'ack' | 'abort' | 'none';
export type Server = 'exec' | 'gone' | 'waiting' | 'exec-with-seams';
export type Ended = 'in-window' | 'early' | 'late' | 'n/a';

export interface UpAckOutcome {
  exit: number;
  stage: Stage;
  status: string;
  server: Server;
  withdrew: boolean;
  lockDir: 'present' | 'absent';
  next: 'taken' | 'refused';
  ended: Ended;
}

/**
 * The child's behaviour (T4-1〜T4-7 and the W3 row):
 *   ack              it sees `go`, makes `ack` and execs (T4-1・T4-2)
 *   go-late-short    its first look at `go` comes 0.3 s late (T4-3)
 *   go-late-long     its first look comes 1 s before its deadline (T4-3, S3 b)
 *   ack-fails        it sees `go` but cannot make `ack`: it ends with 75 (T4-4a)
 *   withdraws-first  it makes `go` itself before `up` (its deadline passed first): it withdraws (T4-4b)
 *   dies-before-ack  it is killed after `up` made `go`, before it looked (T4-5)
 *   outlives         it stays alive without `ack` past the wait's limit (T4-6)
 *   dies-after-ack   it is killed right after it made `ack`, before the exec (T4-7)
 *   ends-after-ack   its `ack` is there and it has ended (the exec failed) when `up` looks (W3)
 */
export const CHILD_VALUES: readonly string[] = [
  'ack',
  'go-late-short',
  'go-late-long',
  'ack-fails',
  'withdraws-first',
  'dies-before-ack',
  'outlives',
  'dies-after-ack',
  'ends-after-ack',
];
/** `--wait-listen`: 0 (the UAT default, uat.yaml) or > 0 (the supervisor's form). */
export const WAIT_LISTEN_VALUES: readonly string[] = ['0', '30'];

/** Why a late first look answers like the neutral row (the table's `alike`). */
export const LATE_GO_ALIKE =
  'I3: `up` keeps `go` until it saw `ack` (or the end, or the limit), so a late first look still finds it and the handover ends as the ordinary one';

const STARTED: UpAckOutcome = {
  exit: 0,
  stage: 'none',
  status: 'up',
  server: 'exec',
  withdrew: false,
  lockDir: 'present',
  next: 'refused',
  ended: 'n/a',
};

/** A failed `up` after `go`: nothing is left (no child, no lock). */
function failedAfterGo(stage: Stage, withdrew = false, ended: Ended = 'n/a'): UpAckOutcome {
  return { exit: 1, stage, status: 'failed', server: 'gone', withdrew, lockDir: 'absent', next: 'taken', ended };
}

export function upAckOracle(row: Record<string, unknown>): UpAckOutcome {
  const waitListen = row.waitListen as string;
  switch (row.child as string) {
    case 'ack':
    case 'go-late-short':
    case 'go-late-long':
      return STARTED;
    case 'ack-fails':
    case 'dies-before-ack':
      return failedAfterGo('ack');
    case 'outlives':
      return failedAfterGo('ack', false, 'in-window');
    case 'withdraws-first':
      return failedAfterGo('abort', true);
    case 'dies-after-ack':
      // The known limit (S2): `--wait-listen 0` watches nothing after `ack`. The record (T1) stays and
      // names a group that is gone, so the next taker recovers it.
      if (waitListen === '0') return { ...STARTED, server: 'gone', next: 'taken' };
      return failedAfterGo('none');
    case 'ends-after-ack':
      return failedAfterGo('none');
    default:
      throw new Error(`no answer for child=${String(row.child)}`);
  }
}
