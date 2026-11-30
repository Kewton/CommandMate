/**
 * Table-shaped tests have one mouth (Issue #4664 PR-1).
 *
 * ## What was wrong
 *
 * A table test handed the reviewer "the set of axis values" and "how the
 * expectation is produced" in prose. A value the author never ran, an
 * expectation they touched, and a row that discriminates nothing stayed
 * invisible until somebody mutated the product during review. The same defect
 * landed nine times in the S14 review.
 *
 * So the shape is fixed here, once:
 *
 *   - the mouth builds the direct product ({@link buildTable}) in axis order and
 *     value order, and names every row from all axes;
 *   - the row count is `product - excluded`, decided before anything runs;
 *   - every defect of the *table* is a {@link TableSpecError} thrown by
 *     `buildTable`, so it fails before the product under test is called;
 *   - discrimination is read from the oracle only, never from the product. Each
 *     axis value is judged on its own: some kept row holding it must answer
 *     differently from its neutral counterpart, and the counterpart must not be
 *     excluded (an excluded pair is not compared, and its oracle is not called);
 *   - after all rows ran, one extra `it` asserts the observations are not all
 *     deeply equal ({@link checkObservations}); with `-t` running only a part of
 *     the table that extra `it` skips and says so.
 *
 * The pure core (`buildTable`, `checkObservations`, `assertRow`,
 * `vacuityDecision`) does not have to import vitest beyond `expect`; the mouth's
 * own tests call it directly. Only {@link defineTableTest} registers tests, and
 * it takes `describe`/`it`/`expect` from vitest rather than the globals (it must
 * not change any global state, nor `tests/setup.ts`).
 *
 * ## Out of scope
 *
 * This prevents "I added a reference by accident". An author who deliberately
 * hides an import (a specifier built from strings, an alias chain) is not
 * something a static guard catches, and the guard says so in its header.
 */

export type TableRow = Record<string, unknown>;

/** A value whose expectation is identical to the neutral one, on purpose. */
export interface AlikeSpec {
  value: unknown;
  reason: string;
}

export interface AxisSpec {
  values: readonly unknown[];
  neutral: unknown;
  /** Row-name fragment for a value. Defaults to its JSON form, else `String`. */
  label?: (value: unknown) => string;
  /** Values that are allowed not to be discriminated, each with a reason. */
  alike?: readonly AlikeSpec[];
}

export interface ExcludeSpec {
  when: (row: TableRow) => boolean;
  reason: string;
}

export interface TableSpec<O> {
  name: string;
  axes: Record<string, AxisSpec>;
  exclude?: readonly ExcludeSpec[];
  oracle: (row: TableRow) => O;
  run: (row: TableRow) => O | Promise<O>;
}

export type TableSpecErrorKind =
  | 'exclude-without-reason'
  | 'alike-without-reason'
  | 'neutral-not-in-values'
  | 'duplicate-row-name'
  | 'value-not-discriminated'
  | 'empty-table'
  | 'vacuous-observation';

/** A defect of the table itself — a kind callers can switch on, plus detail. */
export class TableSpecError extends Error {
  readonly kind: TableSpecErrorKind;
  readonly detail: string;

  constructor(kind: TableSpecErrorKind, detail: string) {
    super(`${kind}: ${detail}`);
    this.name = 'TableSpecError';
    this.kind = kind;
    this.detail = detail;
  }
}

export interface Observation {
  row: TableRow;
  observation: unknown;
}

export interface BuiltTable {
  /** Non-excluded rows, in direct-product order. */
  rows: TableRow[];
  /** Their names, same order as {@link rows}. Unique (checked). */
  names: string[];
  /** Size of the direct product, before exclusions. */
  total: number;
  /** Rows the exclusions dropped. */
  excluded: number;
}

export interface TableHandle extends BuiltTable {
  /** Every `it` the mouth registered: the rows, then the vacuity check. */
  itNames: string[];
  vacuousItName: string;
}

/** The extra `it` the mouth places after the rows. */
export const VACUOUS_OBSERVATION_IT_NAME = 'observed rows are not all deeply equal';

/**
 * The default row-name fragment: the JSON form, falling back to `String` for
 * values JSON cannot write (`undefined`, a function, a symbol, a bigint, a
 * cycle). `JSON.stringify` returning `undefined` is the same miss as throwing.
 */

function notImplemented(part: string): never {
  throw new Error(`defineTableTest: ${part} is filled in by the next commit`);
}

export function buildTable<O>(_spec: TableSpec<O>): BuiltTable {
  return notImplemented('buildTable');
}

export function checkObservations(_observations: readonly Observation[]): void {
  notImplemented('checkObservations');
}

export async function assertRow<O>(
  _run: (row: TableRow) => O | Promise<O>,
  _oracle: (row: TableRow) => O,
  _row: TableRow
): Promise<O> {
  return notImplemented('assertRow');
}

export interface VacuitySkip {
  skip: true;
  reason: string;
}

export interface VacuityChecked {
  skip: false;
}

export function vacuityDecision(
  _observations: readonly Observation[],
  _total: number
): VacuitySkip | VacuityChecked {
  return notImplemented('vacuityDecision');
}

export function defineTableTest<O>(_spec: TableSpec<O>): TableHandle {
  return notImplemented('the mouth');
}
