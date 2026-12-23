/**
 * The reference reading of "a precheck waits before each vitest step, and its `tests` step always holds
 * cpu.heavy" (Issue #4934 B(1)).
 *
 * It imports nothing: the rule is written out here as the brief states it —
 *
 *   - merge-pr and merge-train wait once before their precheck starts (#4631; unchanged);
 *   - every precheck, a caller's inner one included, waits right before each vitest step it runs, and
 *     before no other step;
 *   - `tests` holds cpu.heavy whatever number of tests it names, the guards and docs alone included.
 *     `related` holds it when it is wide, and inside merge-pr / merge-train when it is narrow too: a verify
 *     may start its vitest right after the wait. The order is wait, lock, step, release;
 *   - a precheck given `--heavy-to-ci` (merge-pr on the HEAD its own refresh made, and every train) leaves
 *     a wide step to CI: neither waited for, nor locked, nor run. A narrow one still runs here (#4265);
 *   - a HEAD that moved during a wait, a lock wait or a step ends the precheck: not exit 0, a reason said,
 *     no step started after it was seen, no cpu.heavy kept, and nothing recorded as `ok`;
 *   - an `ok` is written only right after a look at HEAD: wherever HEAD moved between the last step and the
 *     line, there is no line, a reason is said and the exit is 1. A failed or a held precheck needs no such
 *     look: its line is written as ever, exit 1 / 3;
 *   - HEAD is looked at after each step wait, after each lock wait, after the last step and right before the
 *     line. Once one look saw another HEAD, no `ok` is written, though HEAD came back since: what ran in
 *     between was the other HEAD's. A move and return between two looks is not seen, and is no row here;
 *   - a look that could not read HEAD counts as one that saw another: no `ok`, a reason said, exit 1, though
 *     the next look can read it again. A failed or a held precheck still writes its line, exit 1 / 3;
 *   - the inner wait counts another precheck by its vitest child, not by itself;
 *   - the inner wait ends at 5400 s, the budget of the lock wait, not before: the vitest steps are then
 *     `held`, not run, and the exit is 3.
 */

/** Who runs the precheck. `merge-pr` made no refresh in this run; `merge-pr-refresh` did. */
export type Caller = 'alone' | 'merge-pr' | 'merge-pr-refresh' | 'merge-train';
/** The `related` step: no changed source, one, or as many as make it wide by themselves. */
export type Related = 'none' | 'narrow' | 'wide';

export type StepEvent = 'wait' | 'lock' | 'release' | 'tsc' | 'vitest related' | 'vitest run';

export interface HeavyStepsObservation {
  /** In order. `tsc` marks the light steps: a wait before it is the caller's, one after it a step's. */
  events: StepEvent[];
  /** The recorded status of the two vitest steps. */
  related: string;
  tests: string;
}

/** From this many named tests on, `tests` is a step `--heavy-to-ci` leaves to CI. */
const WIDE_FROM = 50;

export function heavyStepsOracle(row: Record<string, unknown>): HeavyStepsObservation {
  const caller = row.caller as Caller;
  const related = row.related as Related;
  const named = row.named as number;
  const wideGoesToCi = caller === 'merge-pr-refresh' || caller === 'merge-train';

  const events: StepEvent[] = caller === 'alone' ? ['tsc'] : ['wait', 'tsc'];
  let relatedStatus = 'ok';
  if (related === 'none') relatedStatus = 'skip';
  else if (related === 'narrow' && caller === 'alone') events.push('wait', 'vitest related');
  else if (related === 'narrow') events.push('wait', 'lock', 'vitest related', 'release');
  else if (wideGoesToCi) relatedStatus = 'ci';
  else events.push('wait', 'lock', 'vitest related', 'release');

  let testsStatus = 'ok';
  if (wideGoesToCi && named >= WIDE_FROM) testsStatus = 'ci';
  else events.push('wait', 'lock', 'vitest run', 'release');

  return { events, related: relatedStatus, tests: testsStatus };
}

/** When the worktree's HEAD moves, in a precheck of a narrow `related` and a narrow `tests`. */
export type HeadMove = 'never' | 'related wait' | 'tests wait' | 'tests lock' | 'tests run';

export interface HeadMoveObservation {
  exitZero: boolean;
  /** Whether an `ok` precheck line was written by this run. */
  okRecorded: boolean;
  stepsRun: StepEvent[];
  /** cpu.heavy taken and not given back. */
  locksKept: number;
  saidHeadMoved: boolean;
}

export function headMoveOracle(row: Record<string, unknown>): HeadMoveObservation {
  const both: StepEvent[] = ['vitest related', 'vitest run'];
  const stepsRun: Record<HeadMove, StepEvent[]> = {
    never: both,
    'related wait': [],
    'tests wait': ['vitest related'],
    'tests lock': ['vitest related'],
    'tests run': both,
  };
  const move = row.move as HeadMove;
  const moved = move !== 'never';
  return { exitZero: !moved, okRecorded: !moved, stepsRun: stepsRun[move], locksKept: 0, saidHeadMoved: moved };
}

/** What else runs on the machine while the inner precheck waits. */
export type OtherRun = 'nothing' | 'a precheck in its light steps' | 'a precheck and its vitest child' | "a verify's vitest" | 'the waiting merge-pr itself';

export function peersOracle(row: Record<string, unknown>): { waits: boolean } {
  return { waits: row.other === 'a precheck and its vitest child' || row.other === "a verify's vitest" };
}

/** How long another vitest stays in sight from the first step's wait on. */
export type Sight = 'none' | 'gone at 5385 s' | 'gone at 5400 s' | 'for ever';

export interface BudgetObservation {
  exit: number;
  related: string;
  tests: string;
  stepsRun: StepEvent[];
  /** What the step waits slept in all. */
  waitedSec: number;
}

export function budgetOracle(row: Record<string, unknown>): BudgetObservation {
  // #4934 S1b: at 5400 s nothing is left, so the table is not read once more — gone by then is not seen.
  // Gone one read earlier, 15 s are left: it is seen, and the steps run.
  if (row.sight === 'gone at 5385 s') return { exit: 0, related: 'ok', tests: 'ok', stepsRun: ['vitest related', 'vitest run'], waitedSec: 5385 };
  if (row.sight !== 'none') return { exit: 3, related: 'held', tests: 'held', stepsRun: [], waitedSec: 5400 };
  return { exit: 0, related: 'ok', tests: 'ok', stepsRun: ['vitest related', 'vitest run'], waitedSec: 0 };
}

/** Where HEAD moves after the last step, in the order the precheck passes them. */
export const RECORD_POINTS = [
  'never',
  'the last step ended',
  'before the end manifest is taken',
  'after the end manifest is taken',
  'after its JSON is saved',
  'after the result is put together',
  'right before the line is written',
] as const;
export type RecordPoint = (typeof RECORD_POINTS)[number];
export type PrecheckResult = 'ok' | 'fail' | 'held';

export interface RecordObservation {
  /** The `result` of the precheck line this run wrote; null for none. */
  recorded: string | null;
  exit: number;
  saidHeadMoved: boolean;
}

export function recordOracle(row: Record<string, unknown>): RecordObservation {
  const result = row.result as PrecheckResult;
  if (result === 'fail') return { recorded: 'fail', exit: 1, saidHeadMoved: false };
  if (result === 'held') return { recorded: 'skip', exit: 3, saidHeadMoved: false };
  if (row.point === 'never') return { recorded: 'ok', exit: 0, saidHeadMoved: false };
  return { recorded: null, exit: 1, saidHeadMoved: true };
}

/**
 * Where HEAD goes away and where it is back, in the order the precheck passes them. Between a place to leave
 * at and any later one there is a look: a wait and a lock are looked after, and so is the last step's run.
 */
const AWAY_PLACES = ['related wait', 'related lock', 'tests wait', 'tests lock', 'tests run'] as const;
export type AwayPlace = (typeof AWAY_PLACES)[number];
export type BackPlace = AwayPlace | RecordPoint;

/** Every pair of them: HEAD leaves at `away` and is back at `back`. */
export const ROUND_TRIPS: Record<string, { away: AwayPlace; back: BackPlace }> = Object.fromEntries(
  AWAY_PLACES.flatMap((away, i) =>
    [...AWAY_PLACES.slice(i + 1), ...RECORD_POINTS.slice(RECORD_POINTS.indexOf('before the end manifest is taken'))].map(
      (back) => [`${away} -> ${back}`, { away, back }]
    )
  )
);

export function roundTripOracle(row: Record<string, unknown>): RecordObservation {
  if (row.trip === 'never') return { recorded: 'ok', exit: 0, saidHeadMoved: false };
  return { recorded: null, exit: 1, saidHeadMoved: true };
}

/** The look that cannot read HEAD: the first one after this place. */
export const UNREAD_PLACES = ['never', 'related wait', 'related lock', 'tests wait', 'tests lock', 'the last step ended', 'right before the line is written'] as const;
export type UnreadPlace = (typeof UNREAD_PLACES)[number];

export interface UnreadObservation {
  recorded: string | null;
  exit: number;
  /** Whether it was said that HEAD could not be read. */
  saidUnread: boolean;
  locksKept: number;
}

export function unreadOracle(row: Record<string, unknown>): UnreadObservation {
  const result = row.result as PrecheckResult;
  if (result === 'fail') return { recorded: 'fail', exit: 1, saidUnread: false, locksKept: 0 };
  if (result === 'held') return { recorded: 'skip', exit: 3, saidUnread: false, locksKept: 0 };
  if (row.place === 'never') return { recorded: 'ok', exit: 0, saidUnread: false, locksKept: 0 };
  return { recorded: null, exit: 1, saidUnread: true, locksKept: 0 };
}
