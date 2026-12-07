/**
 * The reference reading of "where a run resumes" after Issue #4643 PR-A1.
 *
 * It does not import src/ or scripts/: the order and the rule are written out
 * here as the human decision (2026-12-07, question 9, plan A) and the brief's
 * invariant I2 state them —
 *
 *   - the run order is contract, send, review, findings, verify, precheck, pr,
 *     ci, merge: the formal verification runs once, after the review and its
 *     findings are closed (S12 remedy 4);
 *   - `next` is the first stage of that order that is not satisfied, `reached`
 *     the stage right before it (null when none passed);
 *   - a passed send stands for the contract;
 *   - review passes on `ok` or `skip` (I7: a review that does not apply),
 *     findings / verify / precheck on `ok` only;
 *   - a HEAD-bound stage with no record says `<stage>: no result for <HEAD7>`,
 *     a failed one `<stage>: fail at <HEAD7>`, and a stage that is not
 *     HEAD-bound (pr) with no record says `<stage>: no result`.
 *
 * The rows record everything on one HEAD, so the work HEAD and the published
 * HEAD are the same and the HEAD a reason names is that HEAD.
 */

export const ORACLE_STAGES = ['contract', 'send', 'review', 'findings', 'verify', 'precheck', 'pr', 'ci', 'merge'] as const;
export type Stage = (typeof ORACLE_STAGES)[number];

/** How a row leaves a stage on the HEAD: passed (`ok`, review also `skip`), failed, or never recorded. */
export type ReviewState = 'ok' | 'skip' | 'none' | 'fail';
export type CheckState = 'ok' | 'none' | 'fail';
export type PrecheckState = 'ok' | 'none';

export interface StageRow {
  R: ReviewState;
  F: CheckState;
  V: CheckState;
  P: PrecheckState;
}

/** What one row observes of `summarize`: where the run resumes, and why. */
export interface Resume {
  reached: Stage | null;
  next: Stage | null;
  reason: string | null;
}

export const ROW_HEAD = 'a'.repeat(40);
const SHORT = ROW_HEAD.slice(0, 7);
const HEAD_BOUND: readonly Stage[] = ['review', 'findings', 'verify', 'precheck', 'ci', 'merge'];

/** The state of each stage in a row. contract is never recorded; send is always ok; pr/ci/merge never ran. */
function stateOf(row: StageRow, stage: Stage): 'ok' | 'skip' | 'none' | 'fail' {
  switch (stage) {
    case 'contract':
      return 'none';
    case 'send':
      return 'ok';
    case 'review':
      return row.R;
    case 'findings':
      return row.F;
    case 'verify':
      return row.V;
    case 'precheck':
      return row.P;
    default:
      return 'none';
  }
}

function unmet(row: StageRow, stage: Stage): string | null {
  const state = stateOf(row, stage);
  if (stage === 'contract') return stateOf(row, 'send') === 'ok' ? null : 'contract: no result';
  if (state === 'ok') return null;
  if (state === 'skip' && (stage === 'review' || stage === 'send')) return null;
  if (state === 'none') return HEAD_BOUND.includes(stage) ? `${stage}: no result for ${SHORT}` : `${stage}: no result`;
  return `${stage}: ${state} at ${SHORT}`;
}

/** The answer for a row: the first unmet stage of the new order. */
export function resumeOracle(row: StageRow): Resume {
  let reached: Stage | null = null;
  for (const stage of ORACLE_STAGES) {
    const reason = unmet(row, stage);
    if (reason) return { reached, next: stage, reason };
    reached = stage;
  }
  return { reached, next: null, reason: null };
}

/**
 * The wrong answers a row's comparison must reject (the judging side's negative
 * control), made by fixed rules from the right one:
 *   (1) `next` replaced by every other stage,
 *   (2) `reached` replaced by every other stage, and by null (nothing passed),
 *   (3) `next` and `reached` swapped,
 *   (4) `next` set to null (read as done).
 */
export interface WrongAnswer {
  kind: 'next' | 'reached' | 'swap' | 'done';
  answer: Resume;
}

export function wrongAnswers(right: Resume): WrongAnswer[] {
  const wrong: WrongAnswer[] = [];
  for (const stage of ORACLE_STAGES) {
    if (stage !== right.next) wrong.push({ kind: 'next', answer: { ...right, next: stage } });
    if (stage !== right.reached) wrong.push({ kind: 'reached', answer: { ...right, reached: stage } });
  }
  if (right.reached !== null) wrong.push({ kind: 'reached', answer: { ...right, reached: null } });
  wrong.push({ kind: 'swap', answer: { ...right, next: right.reached, reached: right.next } });
  wrong.push({ kind: 'done', answer: { ...right, next: null } });
  return wrong;
}

/** The oracle as the table mouth calls it: a row of the table's axes (R, F, V, P). */
export function stageOrderOracle(row: Record<string, unknown>): Resume {
  return resumeOracle(row as unknown as StageRow);
}
