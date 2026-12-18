/**
 * The reference reading of "how does `run-server.sh up` end after it made `go`" (Issue #4859, K16's recommendation
 * A; worker-brief-4858 §4 table T4, §10; reinst-4858-r3 §1〜§3: the table is "way out × atom").
 *
 * It imports neither src/ nor scripts/: every answer is written out here from the atoms of the specification below,
 * not from the implementation.
 *
 * ## The ways out (reinst-4858-r3 §1): everything from `UP_PHASE=after-go` to `UP_DONE=1`
 *   E1  the wait's first look sees `ack` (passes on)          E6  the limit, its group not shown → its pid stopped, stage=ack
 *   E2  the child ended, `ack` there → exit 1                 E7  the child ended while CM_DB_PATH is read → exit 1
 *   E3  the child ended, no `ack` → stage=ack                 E8  CM_DB_PATH not under the run dir (or unreadable) → exit 1
 *   E4  the limit, `ack` there (passes on)                    E9  the child ended while `up` waits for the listen → exit 1
 *   E5  the limit, its group shown → stopped, stage=ack       E10 the listen's time-out → exit 1
 *   OK  status up, UP_DONE=1
 * A row's `exits` is the ways it passed, as `up` itself marks them at run time (mark:up-exit, run-server.sh's
 * up_exit_mark): `E1>OK`, `E4>OK`, `E1>E8`, `E3` … `-` when `up` failed before `go` (no way of this part);
 * the limit's KILL is marked too (E5-kill, E6-kill: its time, for A5・A9), and the end of the wait for the child after
 * it (E5-reaped, E6-reaped: A9 per stage), never counted as ways;
 * `n/a` only in ack-no-seams, the one row with no seam at all (W6), whose ways cannot be marked.
 *
 * ## The atoms (reinst-4858-r3 §2)
 * | atom | statement (source) | ways |
 * |---|---|---|
 * | A1 | `up` ends with 0 only after it saw `ack` (I2) | all |
 * | A2 | stage=ack only when the child ended with no `ack` or the limit passed (I3) | E3・E5・E6 (and not on E2・E7〜E10) |
 * | A3 | once `ack` is there the wait ends: within PROMPT_SEC of `ack` (brief:60) | E1 |
 * | A4 | once the child ended `up` ends within PROMPT_SEC; unobserved → the row fails (codex r2 P2-5) | E2・E3・E7・E9 |
 * | A5 | the limit is the child's deadline + 2 (daily.sh); window [D, D+2+STOP_MARGIN_SEC], 3 s | E4・E5・E6 |
 * | A6 | `go` stays until `ack` or the failure is settled (W5), also right before `fail_up` (codex r2 P2-2) | E1〜E6 |
 * | A7 | a failure after `go` is after-go's procedure (up_on_exit's down: failed / failed-server-left), never before-go's (W4) | E2・E3・E5〜E10 |
 * | A8 | at the limit only the shown group or the pid is signalled; no signal of any kind to a group number not shown — neither the KILL nor a drain after the reap (codex r2 P1-1, r4 P1-1) | E5・E6 |
 * | A9 | from the limit to the end is bounded (no unconditional wait, codex r2 P2-1): E5 ≤ 2 s (the child's end) + PROMPT_SEC, E6 ≤ 2 s + 2 s (the group's emptying, watched without a signal) + PROMPT_SEC; on E6 a member that outlives the pid's KILL is watched for the full 2 s before `fail_up` (reinst-4858-r4) | E5・E6 |
 * | A9′ | per stage (reinst-4858-r5, codex r3 P2-1): the wait for the child's end and (E6) the watch of its group are each held to 2 s of elapsed time, not a count of sleeps — `up`'s whole-second clock lets each read up to 3 s, and one last `sleep` (1 s where `sleep` takes no fraction) may follow: 4 s (STAGE_BOUND_SEC); where `sleep` takes no fraction the bound of the whole is 4 + 4 + PROMPT_SEC on E6 | E5・E6 |
 * | A10 | the lock (present / absent) and the next taker (taken / refused) agree with the status | every failure |
 * | A11 | 0 only once CM_DB_PATH is shown under the run dir | E8・OK |
 * | A12 | without a seam's variable the default functions never wait (W6; seen without time: no stray `.reached`) | all |
 *
 * Statements of the old table kept (worker-brief §4 T4): a child that made `go` itself first stays
 * `handoff-failed stage=abort` (table D of #4288); the known limit (S2, the PM's approval) is the listen's: with
 * `--wait-listen 0` the listen is not waited for, so a child that dies after its receipt and before its exec — held
 * right after `ack`, killed once `up` has ended — reads as `up` where the held bash's environment can be read
 * (MachineFacts.envReadable). Where it cannot (macOS's SIP), CM_DB_PATH is never shown and `up` fails at E8 (A11);
 * down then stops only a server it verified — the same unreadable environment refuses it: `failed-server-left`.
 *
 * ## The status after a failure (A7・A10), from down's procedure (t1) as specified
 *   the group readable: the server is gone or verified and stopped → `failed`, the lock released (absent), taken;
 *   the group unreadable (CM_VERIFY_TEST_OBS_FAULT group=EIO, every after-go failure's `-group-unknown` row): down
 *   cannot show the group empty → `failed-server-left`, the record and the lock kept (present); the next taker reads
 *   the group without the fault (gone) and recovers it (taken). before-go's procedure (D12) would answer
 *   `failed-lock-left` there instead: the rows tell the two apart (W4).
 *
 * ## Way × atom → the row whose observation changes when the atom is taken out (reinst-4858-r3 §3)
 * | way | atoms → row |
 * |---|---|
 * | E1 | A1・A11・A12 ack; A3 ack (ackToLeave); A6 go-late-short・go-late-long (goKept, held before the first look) |
 * | E2 | A2・A7 ends-after-ack; A4 ends-after-ack (childEnd); A6 ends-after-ack (goKept); A7 (W4) ends-after-ack-group-unknown; A10 both |
 * | E3 | A2 ack-fails・dies-before-ack; A4 ack-fails・dies-before-ack (childEnd); A6 dies-before-ack; A7 (W4) ack-fails-group-unknown; A10 |
 * | E4 | A1・A5 acks-at-limit (exit, ended); A6 acks-at-limit (goKept: the marks of E4 and the hold before it) |
 * | E5 | A2・A5 outlives; A5 (no new count after the hand-off) outlives-slow-handoff; A6 outlives (goKept to D+2 and at the mark); A7 (W4)・A9 outlives-group-unknown (ended); A8 outlives (drained) |
 * | E6 | A2・A5・A6・A8 outlives-pgid-unknown; A7 (W4)・A9 outlives-pgid-unknown-group-unknown; A8・A9 outlives-pgid-unknown-member-lingers (limitWait: a signal to the group, or no watch of it, ends the watch under 2 s; macOS: status・lockDir・next); A9′ outlives-pgid-unknown-member-lingers-no-fraction-sleep (stageBound, limitToEnd: a wait counted in sleeps runs 20 × 1 s) |
 * | E7 | A1・A4 ends-in-db-wait (exit, childEnd); A7 (W4) ends-in-db-wait-group-unknown; macOS: dies-after-ack-listen |
 * | E8 | A1・A11 db-unreadable (exit 1, never 0); A7 (W4) db-unreadable-group-unknown; macOS: dies-after-ack |
 * | E9 | A1・A4 ends-in-listen-wait; A7 (W4) ends-in-listen-wait-group-unknown; Linux: dies-after-ack-listen |
 * | E10 | A1 never-listens; A7 (W4) never-listens-group-unknown |
 * | OK | A1・A11 ack・ack-listen; A3 ack |
 * | all | A12 every row (strayReached) |
 * | E2〜E10 | A10 (lockDir・next, agreeing with status) the standard rows ends-after-ack, ack-fails, dies-before-ack, outlives, outlives-slow-handoff, outlives-pgid-unknown, outlives-pgid-unknown-member-lingers(-no-fraction-sleep), ends-in-db-wait, db-unreadable, ends-in-listen-wait, never-listens, and W4's rows ends-after-ack-, ack-fails-, outlives-, outlives-pgid-unknown-, ends-in-db-wait-, db-unreadable-, ends-in-listen-wait-, never-listens-group-unknown |
 *
 * E5・E6 × A9's first half (the wait for the child's end after the KILL, ≤ 2 s) is a gap no observation tells apart:
 * a KILL cannot be caught and a process in D state cannot be made here, so the child always ends at once; it is the
 * wait before handing over to macOS's down (mutation-4858-r3.md, r3d). Only its bound per stage (A9′) is seen.
 *
 * ## One observation per row
 *   exits         the ways passed (above)
 *   exit          `up`'s exit code
 *   stage         the `handoff-failed stage=<s>` that `up` said: ack | abort | none
 *   status        the state's `status` after `up`
 *   server        the recorded server pid, watched for a few seconds after `up`: exec (it runs the entry and carries
 *                 no CM_VERIFY_TEST_*) | gone | waiting | exec-with-seams
 *   withdrew      the child marked that it withdrew (mark:child-withdrew)
 *   lockDir       the lock directory right after `up`: present | absent
 *   next          a fresh taker of the same lock: taken | refused
 *   ackToLeave    A3, the rows through E1: the wait left within PROMPT_SEC of `ack`'s making: prompt | late
 *   childEnd      A4, the rows ending at E2・E3・E7・E9: `up` ended within PROMPT_SEC after the child's end: prompt | late
 *   ended         A5, the rows through E4・E5・E6: the limit read in [D, D+2+STOP_MARGIN_SEC] — `up`'s end on E4, the
 *                 KILL's mark on E5・E6 (reinst-4858-r4: what follows the KILL is A9's): in-window | early | late
 *   limitToEnd    A9, the rows through E5・E6: from the KILL's mark to `up`'s end within the way's bound (above):
 *                 bounded | unbounded
 *   limitWait     A9, the rows through E5・E6: from the KILL's mark to the way's mark: under-2s | from-2s
 *   stageBound    A9′, the rows through E5・E6: KILL → E5/E6-reaped and (E6) E6-reaped → E6 each ≤ STAGE_BOUND_SEC (4 s):
 *                 within | over
 *   goKept        A6, the rows through E1〜E6: `go` (the same directory, dev:ino) was there at every mark of E1〜E6,
 *                 at up_on_exit's start after E2・E3・E5・E6, and while the child was held (T4-3, outlives to D+2)
 *   drained       A8, the rows through E5・E6: lines of CM_VERIFY_TEST_DRAIN_LOG (a drain of the group's number after
 *                 the reap): none | drained
 *   strayReached  A12, every row: a `.reached` of a stage the row did not name: none | <names>
 * `n/a` only where the atom has no way in the row.
 *
 * ## Known limits: borders the test does not tell apart (no product error is known; the test does not see these. #4869)
 *   - A12: a wait with the seam's variable unset is seen without time (no stray `.reached`), not by how long it takes.
 *   - A3: a stop of `up` after E1 (between E1 and its next step) is not seen by ackToLeave, which ends at E1's mark.
 *   - A5: a KILL in `[D, D+3)` (after the child's deadline, before the limit) is not told from one at the limit.
 *   - A9′: a stage over 2 s and up to 4 s is not told from one within 2 s (the whole-second clock and the last `sleep`).
 *   - A8: on E5 where the KILL went (the shown group or elsewhere) is not observed beyond the drain log.
 *   - A11: on E8 a CM_DB_PATH that is non-empty and outside the run dir is not made; only the empty read (the fault) is.
 *   - member-lingers: the probe of the machine's fact runs a waiting `/bin/bash`, the member is a `sleep`: the probe's
 *     answer stands for the member's environment by assumption.
 */

export type Stage = 'ack' | 'abort' | 'none';
export type Server = 'exec' | 'gone' | 'waiting' | 'exec-with-seams';
export type Timing = 'prompt' | 'late' | 'n/a';
export type Ended = 'in-window' | 'early' | 'late' | 'n/a';
export type LimitToEnd = 'bounded' | 'unbounded' | 'n/a';
export type LimitWait = 'under-2s' | 'from-2s' | 'n/a';
export type StageBound = 'within' | 'over' | 'n/a';

export interface UpAckOutcome {
  exits: string;
  exit: number;
  stage: Stage;
  status: string;
  server: Server;
  withdrew: boolean;
  lockDir: 'present' | 'absent';
  next: 'taken' | 'refused';
  ackToLeave: Timing;
  childEnd: Timing;
  ended: Ended;
  limitToEnd: LimitToEnd;
  limitWait: LimitWait;
  stageBound: StageBound;
  goKept: 'kept' | 'lost' | 'n/a';
  drained: 'none' | 'drained' | 'n/a';
  strayReached: string;
}

/** Every way out of the after-go part (reinst-4858-r3 §1): each is passed by one row or more. */
export const EXIT_NAMES: readonly string[] = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10', 'OK'];

/**
 * The rows (the child, the seams and `--wait-listen` of each are the test's seamsOf / upRow):
 *   ack                       the child sees `go`, makes `ack`, execs (wl 0)
 *   ack-listen                as ack, `up` waits for the listen (wl 30)
 *   go-late-short / -long     its first look at `go` comes 0.3 s late / 1 s before its deadline (T4-3)
 *   acks-at-limit             `up` held after it read no `ack`; the child takes the handover; the limit passes (E4)
 *   ack-no-seams              as ack with no seam's variable at all (W6)
 *   withdraws-first           it makes `go` itself before `up` (table D's abort, before this part)
 *   ends-after-ack            `up` held after it read no `ack`; `ack` is made and the child has ended (E2, W3)
 *   ack-fails                 its `ack` is refused (EIO): it ends with 75 (E3)
 *   dies-before-ack           killed after `go`, before its first look (E3)
 *   outlives                  held before its first look past the limit (E5)
 *   outlives-slow-handoff     as outlives, `up`'s hand-off held 3.5 s before `go` (E5; the limit is not counted again)
 *   outlives-pgid-unknown     as outlives, the limit's look at its group unreadable (handoff-group#2=EIO; E6)
 *   outlives-pgid-unknown-member-lingers
 *                             as outlives-pgid-unknown, the child leaving a 30 s member in its group
 *                             (fault:child-member-lingers) that outlives the KILL of its pid (E6)
 *   …-member-lingers-no-fraction-sleep
 *                             as …-member-lingers on a machine whose `sleep` takes whole seconds only (a copy first on
 *                             `up`'s PATH fails on `0.1`, so every `sleep 0.1 || sleep 1` sleeps 1 s; codex r3 P2-1)
 *   ends-in-db-wait           the exec'd server killed while `up` reads CM_DB_PATH (fault:up-db-unreadable; E7)
 *   db-unreadable             CM_DB_PATH never readable (fault:up-db-unreadable; E8)
 *   ends-in-listen-wait       the exec'd server ends, unlistened, while `up` waits for the listen (wl 30; E9)
 *   never-listens             the exec'd server never listens (wl 1; E10)
 *   dies-after-ack            held right after `ack`, killed once `up` ended (wl 0; T4-7, the known limit)
 *   dies-after-ack-listen     held right after `ack`, killed while `up` waits (wl 30; Linux E9, macOS E7)
 *   <row>-group-unknown       as <row> with every `group` observation unreadable (group=EIO): W4 for each failure
 */
export const ROW_VALUES: readonly string[] = [
  'ack',
  'ack-listen',
  'go-late-short',
  'go-late-long',
  'acks-at-limit',
  'ack-no-seams',
  'withdraws-first',
  'ends-after-ack',
  'ends-after-ack-group-unknown',
  'ack-fails',
  'dies-before-ack',
  'ack-fails-group-unknown',
  'outlives',
  'outlives-slow-handoff',
  'outlives-group-unknown',
  'outlives-pgid-unknown',
  'outlives-pgid-unknown-group-unknown',
  'outlives-pgid-unknown-member-lingers',
  'outlives-pgid-unknown-member-lingers-no-fraction-sleep',
  'ends-in-db-wait',
  'ends-in-db-wait-group-unknown',
  'db-unreadable',
  'db-unreadable-group-unknown',
  'ends-in-listen-wait',
  'ends-in-listen-wait-group-unknown',
  'never-listens',
  'never-listens-group-unknown',
  'dies-after-ack',
  'dies-after-ack-listen',
];

/** Why a late first look answers like the neutral row (the table's `alike`). */
export const LATE_GO_ALIKE =
  'I3: `up` keeps `go` until it saw `ack` (or the end, or the limit), so a late first look still finds it and the handover ends as the ordinary one';
/** Why waiting for the listen answers like the neutral row. */
export const LISTEN_ALIKE = 'A1・A11: the listen waited for and seen is still `up` after ack and CM_DB_PATH — the same answer';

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

const FAILURES_AFTER_GO = ['E2', 'E3', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10'];

/** The answer of the ways, by the atoms' table: which atom has a way in this row decides each field's n/a. */
function byAtoms(exits: string, groupUnknown: boolean, over: Partial<UpAckOutcome> = {}): UpAckOutcome {
  const ways = exits === '-' || exits === 'n/a' ? [] : exits.split('>');
  const last = ways[ways.length - 1] ?? '';
  const has = (...names: string[]): boolean => ways.some((w) => names.includes(w));
  const ok = last === 'OK';
  const failedAfterGo = FAILURES_AFTER_GO.includes(last);
  const base: UpAckOutcome = {
    exits,
    exit: ok ? 0 : 1, // A1
    stage: ['E3', 'E5', 'E6'].includes(last) ? 'ack' : 'none', // A2
    // A7・A10: down's procedure; the group unreadable keeps what it cannot show stopped
    status: ok ? 'up' : groupUnknown ? 'failed-server-left' : 'failed',
    server: ok ? 'exec' : 'gone',
    withdrew: false,
    lockDir: ok || (failedAfterGo && groupUnknown) ? 'present' : 'absent',
    next: ok ? 'refused' : 'taken',
    ackToLeave: has('E1') ? 'prompt' : 'n/a', // A3
    childEnd: ['E2', 'E3', 'E7', 'E9'].includes(last) ? 'prompt' : 'n/a', // A4
    ended: has('E4', 'E5', 'E6') ? 'in-window' : 'n/a', // A5
    limitToEnd: has('E5', 'E6') ? 'bounded' : 'n/a', // A9
    limitWait: has('E5', 'E6') ? 'under-2s' : 'n/a', // A9: the child ends at once after the KILL
    stageBound: has('E5', 'E6') ? 'within' : 'n/a', // A9′
    goKept: has('E1', 'E2', 'E3', 'E4', 'E5', 'E6') ? 'kept' : 'n/a', // A6
    drained: has('E5', 'E6') ? 'none' : 'n/a', // A8
    strayReached: 'none', // A12
  };
  return { ...base, ...over };
}

export function upAckOracle(row: Record<string, unknown>): UpAckOutcome {
  if (!machineFacts) throw new Error('upAckOracle: setMachineFacts was not called (the probe of ps eww)');
  const facts = machineFacts;
  const name = row.row as string;
  const groupUnknown = name.endsWith('-group-unknown');
  const base = groupUnknown ? name.slice(0, -'-group-unknown'.length) : name;
  switch (base) {
    case 'ack':
    case 'ack-listen':
    case 'go-late-short':
    case 'go-late-long':
      return byAtoms('E1>OK', false);
    case 'acks-at-limit':
      // the receipt made before `up` read the limit is a receipt (codex P1-1)
      return byAtoms('E4>OK', false);
    case 'ack-no-seams':
      // W6: no seam's variable, so no way can be marked (the one row without `exits`); the ordinary handover
      return { ...byAtoms('E1>OK', false), exits: 'n/a', ackToLeave: 'n/a', goKept: 'n/a' };
    case 'withdraws-first':
      // table D's abort, before `go` was `up`'s: none of this part's ways
      return { ...byAtoms('-', false), stage: 'abort', withdrew: true };
    case 'ends-after-ack':
      // W3: `ack` was made, then the child ended — not stage=ack
      return byAtoms('E2', groupUnknown);
    case 'ack-fails':
    case 'dies-before-ack':
      return byAtoms('E3', groupUnknown);
    case 'outlives':
    case 'outlives-slow-handoff':
      return byAtoms('E5', groupUnknown);
    case 'outlives-pgid-unknown':
      return byAtoms('E6', groupUnknown);
    case 'outlives-pgid-unknown-member-lingers':
    case 'outlives-pgid-unknown-member-lingers-no-fraction-sleep':
      // A9′: with no fractional `sleep` the same answer — each wait ends by elapsed time, not by a count of sleeps.
      // A8・A9 (reinst-4858-r4): the pid alone is KILLed and its group is watched, with no signal, for the full 2 s
      // (the member stays). What is left is down's (A7): where the member's environment can be read (Linux) down
      // verifies and stops it — failed, the lock released; where it cannot (macOS's SIP, the probe's fact) down
      // refuses it — failed-server-left, the record and the lock kept, and a taker refused while the member lives.
      return {
        ...byAtoms('E6', false),
        status: facts.envReadable ? 'failed' : 'failed-server-left',
        lockDir: facts.envReadable ? 'absent' : 'present',
        next: facts.envReadable ? 'taken' : 'refused',
        limitWait: 'from-2s',
      };
    case 'ends-in-db-wait':
      return byAtoms('E1>E7', groupUnknown);
    case 'db-unreadable':
      return byAtoms('E1>E8', groupUnknown);
    case 'ends-in-listen-wait':
      return byAtoms('E1>E9', groupUnknown);
    case 'never-listens':
      return byAtoms('E1>E10', groupUnknown);
    case 'dies-after-ack':
      if (facts.envReadable) {
        // The known limit (S2, the PM's approval): `--wait-listen 0` does not wait for the listen. `up` reads the held
        // child's CM_DB_PATH and says `up`; the child dies after. The record (T1) stays and names a group that is
        // gone, so the next taker recovers it.
        return { ...byAtoms('E1>OK', false), server: 'gone', next: 'taken' };
      }
      // CM_DB_PATH is never shown (A11: not 0) — E8. down stops only a verified server: the same unreadable
      // environment refuses the held child, so the server is left (failed-server-left) with the record and the lock;
      // the child is killed after `up`, its group is gone and the next taker recovers the lock.
      return { ...byAtoms('E1>E8', false), status: 'failed-server-left', lockDir: 'present' };
    case 'dies-after-ack-listen':
      // Linux: CM_DB_PATH read, killed while the listen is waited for (E9). macOS: killed while CM_DB_PATH is read (E7).
      return byAtoms(facts.envReadable ? 'E1>E9' : 'E1>E7', false);
    default:
      throw new Error(`no answer for row=${String(row.row)}`);
  }
}
