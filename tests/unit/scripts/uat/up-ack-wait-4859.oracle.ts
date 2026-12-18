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
 *   - the known limit (S2, the PM's approval): with `--wait-listen 0` nothing is watched after `ack`, so a
 *     child that dies after its receipt and before the exec — killed once `up` has ended, the child still held
 *     right after `ack` — leaves a run that reads as `up` (exit 0) where the held child's environment can be read
 *     (MachineFacts.envReadable); where it cannot, `up` cannot confirm CM_DB_PATH and fails (1). With
 *     `--wait-listen` > 0 that `up` fails;
 *   - `ack` is read again after every other observation (codex P1-1): a child that made `ack` and then ended
 *     before `up` read it is not `stage=ack` — the server ended (W3): `up` fails at once (exit 1, `failed`),
 *     whatever `--wait-listen`; an `ack` made before `up` read the limit is a receipt, not a wait run out;
 *   - after `go` a failed `up` is down's procedure (after-go, record t1): a group that cannot be shown empty
 *     keeps the server's record and the lock (`failed-server-left`), as `down` does (W4);
 *   - a child whose end `up` sees fails `up` promptly, not at the limit (the mutation rs-ended-false);
 *   - without the seams' variables nothing waits on them: the handover is the ordinary one (W6).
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
 *   ended     the rows that wait for the limit: in-window (deadline ≤ end ≤ deadline + 2 + 2 s) | early | late;
 *             the rows whose child ends: prompt (`up` ended within seconds of it, long before the limit) | late;
 *             n/a for the others
 *   goKept    I3 seen while it waits: the same `go` directory is there while the child is held before its first
 *             look (T4-3) / up to the limit (T4-6): kept | lost; n/a for the others
 */

export type Stage = 'ack' | 'abort' | 'none';
export type Server = 'exec' | 'gone' | 'waiting' | 'exec-with-seams';
export type Ended = 'in-window' | 'early' | 'late' | 'prompt' | 'n/a';

export interface UpAckOutcome {
  exit: number;
  stage: Stage;
  status: string;
  server: Server;
  withdrew: boolean;
  lockDir: 'present' | 'absent';
  next: 'taken' | 'refused';
  ended: Ended;
  goKept: 'kept' | 'lost' | 'n/a';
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
 *   ends-after-ack   `up` is held after it read no `ack`; meanwhile `ack` is made and the child has ended (the
 *                    exec failed) — then `up` goes on (W3)
 *   acks-at-limit    `up` is held after it read no `ack`; meanwhile the child takes the handover (ack, exec) and
 *                    the limit passes — then `up` goes on (codex P1-1)
 *   outlives-slow-handoff  as outlives, with `up`'s publish held 3 s before `go`: the limit is still the
 *                    deadline the child was given, not one counted again after the hand-off (W2)
 *   ack-fails-group-unknown  as ack-fails, with every `group` observation unreadable (EIO): after `go`,
 *                    down's procedure keeps what it cannot show stopped (W4)
 *   ack-no-seams     as ack, with no test seam's variable at all (W6)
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
  'acks-at-limit',
  'outlives-slow-handoff',
  'ack-fails-group-unknown',
  'ack-no-seams',
];
/** `--wait-listen`: 0 (the UAT default, uat.yaml) or > 0 (the supervisor's form). */
export const WAIT_LISTEN_VALUES: readonly string[] = ['0', '30'];

/** Why a late first look answers like the neutral row (the table's `alike`). */
export const LATE_GO_ALIKE =
  'I3: `up` keeps `go` until it saw `ack` (or the end, or the limit), so a late first look still finds it and the handover ends as the ordinary one';

/** Why an `ack` made before `up` read the limit answers like the neutral row. */
export const ACK_AT_LIMIT_ALIKE = 'codex P1-1: ack is read again after the limit is read — a receipt made before it is a receipt';
/** Why no seam's variable answers like the neutral row. */
export const NO_SEAMS_ALIKE = 'W6: without the seams\' variables nothing waits on them — the ordinary handover';

const STARTED: UpAckOutcome = {
  exit: 0,
  stage: 'none',
  status: 'up',
  server: 'exec',
  withdrew: false,
  lockDir: 'present',
  next: 'refused',
  ended: 'n/a',
  goKept: 'n/a',
};

/** A failed `up` after `go`: nothing is left (no child, no lock). */
function failedAfterGo(stage: Stage, withdrew = false, ended: Ended = 'n/a', goKept: UpAckOutcome['goKept'] = 'n/a'): UpAckOutcome {
  return { exit: 1, stage, status: 'failed', server: 'gone', withdrew, lockDir: 'absent', next: 'taken', ended, goKept };
}

/**
 * A fact of the machine, read once outside the table (the test's probe), and an input here — not an observation of
 * a row: can `ps eww` show the environment of a waiting `/bin/bash` (the child held before its exec)? Linux: yes.
 * macOS: no (SIP hides /bin/bash's environment).
 */
export interface MachineFacts {
  envReadable: boolean;
}

let machineFacts: MachineFacts | null = null;
/** Set once by the test from its probe, before the table is built. The oracle throws without it (no default). */
export function setMachineFacts(facts: MachineFacts): void {
  machineFacts = { ...facts };
}

export function upAckOracle(row: Record<string, unknown>): UpAckOutcome {
  if (!machineFacts) throw new Error('upAckOracle: setMachineFacts was not called (the probe of ps eww)');
  const facts = machineFacts;
  const waitListen = row.waitListen as string;
  switch (row.child as string) {
    case 'ack':
    case 'acks-at-limit':
    case 'ack-no-seams':
      return STARTED;
    case 'go-late-short':
    case 'go-late-long':
      return { ...STARTED, goKept: 'kept' };
    case 'ack-fails':
    case 'dies-before-ack':
      return failedAfterGo('ack', false, 'prompt');
    case 'outlives':
      return failedAfterGo('ack', false, 'in-window', 'kept');
    case 'outlives-slow-handoff':
      return failedAfterGo('ack', false, 'in-window');
    case 'ack-fails-group-unknown':
      // down's procedure (t1) cannot show the dead server's group empty: it keeps the record and the lock. The next
      // taker reads the group itself (no fault): empty, so it recovers the lock.
      return { exit: 1, stage: 'ack', status: 'failed-server-left', server: 'gone', withdrew: false, lockDir: 'present', next: 'taken', ended: 'n/a', goKept: 'n/a' };
    case 'withdraws-first':
      return failedAfterGo('abort', true);
    case 'dies-after-ack':
      if (waitListen !== '0') return failedAfterGo('none');
      if (facts.envReadable) {
        // The known limit (S2, the PM's approval): `--wait-listen 0` watches nothing after `ack`. `up` reads the held
        // child's CM_DB_PATH and says `up`; the child dies after. The record (T1) stays and names a group that is
        // gone, so the next taker recovers it.
        return { ...STARTED, server: 'gone', next: 'taken' };
      }
      // The environment cannot be read: `up` cannot confirm the run's CM_DB_PATH, so it does not end with 0 (I2) — 1.
      // Not stage=ack (ack was made). After `go` the status is down's procedure's (up_on_exit, after-go). It is one
      // value: the child is held alive until `up` has ended, and down stops only a server it verified (alive, its
      // CM_DB_PATH under the run dir) — the same unreadable environment refuses it, so the server is left:
      // `failed-server-left`, the record and the lock kept. The child is killed after `up`; its group is then gone and
      // the next taker recovers the lock.
      return { exit: 1, stage: 'none', status: 'failed-server-left', server: 'gone', withdrew: false, lockDir: 'present', next: 'taken', ended: 'n/a', goKept: 'n/a' };
    case 'ends-after-ack':
      // not stage=ack: the child took the handover (ack), then ended — the server ended, whatever --wait-listen
      return failedAfterGo('none');
    default:
      throw new Error(`no answer for child=${String(row.child)}`);
  }
}
