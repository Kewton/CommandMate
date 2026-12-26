/**
 * Reference reading of "the result of a precheck, from the words its steps wrote" (Issue #4974, hole 3).
 *
 * It imports one type and no code. `ruleOf` is written by hand from the goal:
 *
 *   1. a `fail`, or inputs that changed during the check                       → fail
 *   2. else a `held`                                                           → skip (exit 3, undecided)
 *   3. else every planned step wrote a word that allows it                      → ok
 *        `ok` always; `skip` only where the step has no command; `ci` only under --heavy-to-ci and for a
 *        wide step. A word nobody knows, and no word at all, allow nothing.
 *   4. anything else                                                           → fail
 *
 * `developRule` is the expression precheck.mjs had at develop 114bc7341, copied and fixed here: it is the
 * "before" side of the comparison, and is not read from the product.
 */

import type { TableRow } from '../../../helpers/table-test';

export type Result = 'ok' | 'fail' | 'skip';

export const UNKNOWN_WORD = 'odd';
/** The step is planned and has no word. */
export const NO_WORD = '(none)';
export const WORDS = ['ok', 'fail', 'skip', 'held', 'ci', UNKNOWN_WORD, NO_WORD] as const;
export type Word = (typeof WORDS)[number];

export interface StepCase {
  word: Word;
  /** The step has a command to run. */
  runs: boolean;
  wide: boolean;
}

export interface JudgeCase {
  steps: StepCase[];
  heavyToCi: boolean;
  envChanged: boolean;
}

function allowed(step: StepCase, heavyToCi: boolean): boolean {
  switch (step.word) {
    case 'ok':
      return true;
    case 'skip':
      return !step.runs;
    case 'ci':
      return heavyToCi && step.wide;
    default:
      return false;
  }
}

export function ruleOf({ steps, heavyToCi, envChanged }: JudgeCase): Result {
  if (envChanged) return 'fail';
  for (const step of steps) if (step.word === 'fail') return 'fail';
  for (const step of steps) if (step.word === 'held') return 'skip';
  for (const step of steps) if (!allowed(step, heavyToCi)) return 'fail';
  return 'ok';
}

/** The case a row of the one-step table stands for. */
export function caseOf(row: TableRow): JudgeCase {
  return {
    steps: [{ word: row.word as Word, runs: row.runs as boolean, wide: row.wide as boolean }],
    heavyToCi: row.heavyToCi as boolean,
    envChanged: row.envChanged as boolean,
  };
}

/** The table's oracle: `ruleOf` on the case of the row. */
export function oracleOfRow(row: TableRow): { result: Result } {
  return { result: ruleOf(caseOf(row)) };
}

/** develop 114bc7341: `Object.values(results).includes('fail') || envMoved.length > 0 ? 'fail' : held ? 'skip' : 'ok'`. */
export function developRule(results: Record<string, string | undefined>, envChanged: boolean): Result {
  const held = Object.values(results).includes('held');
  return Object.values(results).includes('fail') || envChanged ? 'fail' : held ? 'skip' : 'ok';
}

const BOTH = [false, true] as const;
const STEP_CASES: StepCase[] = WORDS.flatMap((word) => BOTH.flatMap((runs) => BOTH.map((wide) => ({ word, runs, wide }))));

/** Every combination, of one step and of two. */
export const JUDGE_CASES: JudgeCase[] = [...STEP_CASES.map((a) => [a]), ...STEP_CASES.flatMap((a) => STEP_CASES.map((b) => [a, b]))].flatMap((steps) =>
  BOTH.flatMap((heavyToCi) => BOTH.map((envChanged) => ({ steps, heavyToCi, envChanged })))
);

/**
 * The size of the comparison, counted by hand. A step has 7 words x 4 shapes = 28 cases: (28 + 28 x 28) x 4.
 * Without a change of the inputs, develop said ok to 20 of the 28 (5 words that are neither `fail` nor
 * `held`); the rule allows 6 (`ok` in 4 shapes, `skip` in 2), and 8 under --heavy-to-ci (`ci` in 2 more).
 * One step: 14 + 12 turn from ok to fail, 6 + 8 stay ok. Two: (400 - 36) + (400 - 64), and 36 + 64.
 */
export const COUNTS = { all: 3248, okToFail: 726, okToOk: 114, loosened: 0 } as const;

/** What holes 2, 3 and 4 expect of the tools' `main`s (goal-4974-a.md §1). */
export const EARLY_STOP = { exit: 1, started: [], locks: 0, waits: 0, words: { table: 'fail' }, result: 'fail' } as const;
/** An acquisition whose `acquired` is not `true` is not a lock: the same exit as one that timed out. */
export const LOCK_NOT_TAKEN_EXIT = 124;
export const NOT_TRUE: Array<{ title: string; answer: Record<string, unknown>; redFirst: boolean }> = [
  { title: "acquired: 'yes'", answer: { acquired: 'yes' }, redFirst: true },
  { title: 'acquired: 1', answer: { acquired: 1 }, redFirst: true },
  { title: 'no acquired', answer: {}, redFirst: false },
  { title: 'acquired: false', answer: { acquired: false }, redFirst: false },
];
