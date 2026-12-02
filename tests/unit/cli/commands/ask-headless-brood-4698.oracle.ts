/**
 * The reference reading of a headless run's seat over agy's process group (Issue #4698,
 * rca-4698-ab §1-3 S1〜S6 and §1-4, with review-rca-4698-ab-c12's additions), written from
 * those invariants alone: it imports nothing from `src/`.
 *
 *   S1 while any member of agy's group is there, the seat is held (by the group);
 *   S2 the seat frees only after `kill(-pgid, 0)` answered ESRCH;
 *   S3 an observation, a read or a write that fails keeps the seat (35 / 36);
 *   S4 agy moves only after the hand-off and the start are written;
 *   S5 every end goes through one stop (TERM, grace, KILL to the group);
 *   S6 the interval reads the state file only: a start without an end runs until its
 *      limit; a time in the future is a person's to clear.
 *
 * What one row observes (the separate-process CLIs of the test):
 *
 *   exit       the first CLI's exit code (`killed` when the test SIGKILLed it)
 *   head       the code of its first `Error [CODE]:` line (null: none)
 *   launches   how many times agy's body ran for it
 *   pgidLine   stderr names agy's process group and `kill -TERM -<pgid>`
 *   during     a second CLI while agy runs: `busy` (35 HEADLESS_BUSY, agy not started)
 *   groupGone  agy's group is gone once the first CLI is (S5; `cli-sigkill`: still there)
 *   freeWhileAlive  the lock was ever seen free while the group was there (S1・S2)
 *   lock       the lock right after the first CLI ended: `free` or `kept`
 *   next       a second CLI with the state as left, once the group is gone
 *   afterShift a second CLI with the state moved 10 minutes back (the seat alone)
 *   state      the state file: `none`, `start` (no end), `start+end`
 */

export const ENDS = [
  'normal-0',
  'normal-nonzero',
  'leader-close',
  'output-limit',
  'timeout',
  'SIGHUP',
  'SIGINT',
  'SIGTERM',
  'process-exit',
  'cli-sigkill',
] as const;
export const BROODS = [
  'leader-only',
  'grandchild-obeys-TERM',
  'grandchild-ignores-TERM',
  'grandchild-closes-stdio',
  'grandchild-holds-stdio',
] as const;
export const FAULTS = ['none', 'handoff-fails', 'start-write-EIO', 'end-write-EIO', 'group-probe-EPERM', 'clock-jump'] as const;
export const KILL_AT = ['spawned', 'handed-off', 'signalled'] as const;

export type NextVerdict = 'started' | 'busy' | 'cooldown' | 'cooldown-open' | 'cooldown-future';

export interface BroodObservation {
  exit: number | 'killed';
  head: string | null;
  launches: number;
  pgidLine: boolean;
  during: 'busy' | 'n/a';
  groupGone: boolean;
  freeWhileAlive: boolean;
  lock: 'free' | 'kept';
  next: NextVerdict;
  afterShift: 'started' | 'busy';
  state: 'none' | 'start' | 'start+end';
}

/** The exit of the CLI itself being signalled: 128 + n (stderr says HEADLESS_INTERRUPTED). */
const SIGNAL_EXIT: Record<string, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/** The rows kept from the product (rca §1-4 as review-rca-4698-ab-c12 (5) shortens it). */
export function broodRowKept(row: Record<string, unknown>): boolean {
  const twoBroods = row.brood === 'leader-only' || row.brood === 'grandchild-ignores-TERM';
  if (row.fault === 'none') return twoBroods || ['normal-0', 'timeout', 'SIGTERM'].includes(String(row.end));
  return row.end === 'normal-0' && twoBroods;
}

const ran = (over: Partial<BroodObservation>): BroodObservation => ({
  exit: 0,
  head: null,
  launches: 1,
  pgidLine: true,
  during: 'busy',
  groupGone: true,
  freeWhileAlive: false,
  lock: 'free',
  next: 'cooldown',
  afterShift: 'started',
  state: 'start+end',
  ...over,
});

/** S1〜S6 for end × brood × fault. The brood never changes the answer (S5: the whole group is stopped). */
export function expectedBrood(row: Record<string, unknown>): BroodObservation {
  switch (row.fault) {
    case 'handoff-fails':
      // S4: agy never moved, nothing was recorded. S3: the hand-off stopped halfway (the core linked its record into the
      // generation, the <lock> still names this CLI), so the release is deferred and the seat kept; the next take
      // recovers it once this CLI is gone.
      return ran({ exit: 36, head: 'HEADLESS_FAILED', launches: 0, pgidLine: false, during: 'n/a', lock: 'kept', next: 'started', state: 'none' });
    case 'start-write-EIO':
      // S4: nothing to judge the next run by was written, so agy never moved; the sentry is stopped, the seat freed.
      return ran({ exit: 36, head: 'HEADLESS_FAILED', launches: 0, pgidLine: false, during: 'n/a', next: 'started', state: 'none' });
    case 'end-write-EIO':
      // S3・S6: the end is not written, the seat kept; the next take recovers it (the group is gone) and the start runs to its limit.
      return ran({ exit: 36, head: 'HEADLESS_FAILED', lock: 'kept', next: 'cooldown-open', state: 'start' });
    case 'group-probe-EPERM':
      // S3: the group could not be seen gone: no end, the seat kept (the group is in fact gone after the KILL).
      return ran({ exit: 36, head: 'HEADLESS_FAILED', lock: 'kept', next: 'cooldown-open', state: 'start' });
    case 'clock-jump':
      // S6: the records are 120 s ahead of the next CLI's clock: a person's to clear. The seat does not read clocks.
      return ran({ next: 'cooldown-future' });
    default:
      break;
  }
  switch (row.end) {
    case 'normal-nonzero':
    case 'output-limit':
      return ran({ exit: 36, head: 'HEADLESS_FAILED' });
    case 'timeout':
      return ran({ exit: 124 });
    case 'SIGHUP':
    case 'SIGINT':
    case 'SIGTERM':
      return ran({ exit: SIGNAL_EXIT[String(row.end)], head: 'HEADLESS_INTERRUPTED' });
    case 'process-exit':
      // c12 P2-3: inside 'exit' the group gets TERM and KILL, nothing is awaited or released: the seat stays with the
      // group, the next take recovers it, and the start without an end runs to its limit.
      return ran({ exit: 7, lock: 'kept', next: 'cooldown-open', state: 'start' });
    case 'cli-sigkill':
      // S1: the seat stays with the group while it is there (agy runs on unwatched: the known limit, c12 P2-5).
      return ran({ exit: 'killed', groupGone: false, lock: 'kept', next: 'busy', state: 'start' });
    default:
      return ran({});
  }
}

/** c12 「足りない行」: the CLI SIGKILLed at a step (S4). */
export function expectedKillAt(row: Record<string, unknown>): BroodObservation {
  if (row.killAt === 'signalled') {
    // The test's pause holds the CLI right after the line, before it could print the group's line.
    return ran({ exit: 'killed', pgidLine: false, during: 'n/a', groupGone: false, lock: 'kept', next: 'busy', state: 'start' });
  }
  // Before the line: the sentry reads EOF and ends; agy never ran; nothing was recorded (the start is written after the hand-off).
  return ran({ exit: 'killed', launches: 0, pgidLine: false, during: 'n/a', lock: 'kept', next: 'started', state: 'none' });
}
