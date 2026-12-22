/**
 * The reference reading of "a precheck waits before each vitest step, and its `tests` step always holds
 * cpu.heavy" (Issue #4934 B(1)).
 *
 * It imports nothing: the rule is written out here as the brief states it —
 *
 *   - merge-pr and merge-train wait once before their precheck starts (#4631; unchanged);
 *   - every precheck, a caller's inner one included, waits right before each vitest step it runs, and
 *     before no other step;
 *   - `related` holds cpu.heavy when it is wide; `tests` holds it whatever number of tests it names, the
 *     guards and docs alone included. The order is wait, lock, step, release;
 *   - a precheck given `--heavy-to-ci` (merge-pr on the HEAD its own refresh made, and every train) leaves
 *     a wide step to CI: neither waited for, nor locked, nor run. A narrow one still runs here (#4265).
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
  else if (related === 'narrow') events.push('wait', 'vitest related');
  else if (wideGoesToCi) relatedStatus = 'ci';
  else events.push('wait', 'lock', 'vitest related', 'release');

  let testsStatus = 'ok';
  if (wideGoesToCi && named >= WIDE_FROM) testsStatus = 'ci';
  else events.push('wait', 'lock', 'vitest run', 'release');

  return { events, related: relatedStatus, tests: testsStatus };
}
