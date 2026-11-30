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
 *   - discrimination is read from the oracle only, never from the product;
 *   - after all rows ran, one extra `it` asserts the observations are not all
 *     deeply equal ({@link checkObservations}); with `-t` running only a part of
 *     the table that extra `it` skips and says so.
 *
 * The pure core (`buildTable`, `checkObservations`) does not import vitest, so
 * the mouth's own tests can call it directly. Only {@link defineTableTest}
 * registers tests, and it takes `describe`/`it`/`expect` from vitest rather
 * than the globals (it must not change any global state, nor `tests/setup.ts`).
 *
 * ## Out of scope
 *
 * This prevents "I added a reference by accident". An author who deliberately
 * hides an import (a specifier built from strings, an alias chain) is not
 * something a static guard catches, and the guard says so in its header.
 */

import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';

export type TableRow = Record<string, unknown>;

/** A value whose expectation is identical to the neutral one, on purpose. */
export interface AlikeSpec {
  value: unknown;
  reason: string;
}

export interface AxisSpec {
  values: readonly unknown[];
  neutral: unknown;
  /** Row-name fragment for a value. Defaults to its JSON form. */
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

function labelOf(axis: AxisSpec, value: unknown): string {
  return axis.label ? axis.label(value) : JSON.stringify(value);
}

function rowName(axes: Record<string, AxisSpec>, row: TableRow): string {
  return Object.keys(axes)
    .map((name) => `${name}=${labelOf(axes[name], row[name])}`)
    .join(', ');
}

/** Cartesian product in axis declaration order and value order. */
function product(axes: Record<string, AxisSpec>): TableRow[] {
  let rows: TableRow[] = [{}];
  for (const [name, axis] of Object.entries(axes)) {
    const grown: TableRow[] = [];
    for (const row of rows) {
      for (const value of axis.values) grown.push({ ...row, [name]: value });
    }
    rows = grown;
  }
  return rows;
}

function assertReasons(spec: TableSpec<unknown>): void {
  for (const exclusion of spec.exclude ?? []) {
    if (!exclusion.reason || exclusion.reason.trim() === '') {
      throw new TableSpecError('exclude-without-reason', 'an exclusion has no reason');
    }
  }
  for (const [name, axis] of Object.entries(spec.axes)) {
    for (const alike of axis.alike ?? []) {
      if (!alike.reason || alike.reason.trim() === '') {
        throw new TableSpecError(
          'alike-without-reason',
          `${name}=${labelOf(axis, alike.value)} is alike without a reason`
        );
      }
    }
  }
}

function assertNeutrals(spec: TableSpec<unknown>): void {
  for (const [name, axis] of Object.entries(spec.axes)) {
    if (!axis.values.some((value) => isDeepStrictEqual(value, axis.neutral))) {
      throw new TableSpecError(
        'neutral-not-in-values',
        `${name}: neutral ${labelOf(axis, axis.neutral)} is not among its values`
      );
    }
  }
}

function assertUniqueNames(axes: Record<string, AxisSpec>, rows: TableRow[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const name = rowName(axes, row);
    if (seen.has(name)) throw new TableSpecError('duplicate-row-name', name);
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * Every value other than the neutral one must change the oracle's answer in at
 * least one kept row, unless it is declared alike with a reason. The oracle is
 * the only thing called here — the product under test is not.
 */
function assertDiscriminated(spec: TableSpec<unknown>, rows: TableRow[]): void {
  for (const [name, axis] of Object.entries(spec.axes)) {
    for (const value of axis.values) {
      if (isDeepStrictEqual(value, axis.neutral)) continue;
      if ((axis.alike ?? []).some((alike) => isDeepStrictEqual(alike.value, value))) continue;

      const holding = rows.filter((row) => isDeepStrictEqual(row[name], value));
      // A value every row of which the exclusions dropped has no row to check;
      // the exclusion's reason is where that story is told.
      if (holding.length === 0) continue;
      const unchanged = holding.every((row) =>
        isDeepStrictEqual(spec.oracle(row), spec.oracle({ ...row, [name]: axis.neutral }))
      );
      if (unchanged) {
        throw new TableSpecError(
          'value-not-discriminated',
          `${name}=${labelOf(axis, value)} never changes the oracle`
        );
      }
    }
  }
}

/**
 * Build and validate the table. Throws {@link TableSpecError} for every defect
 * except `vacuous-observation` (which needs the observations). The order is the
 * one the brief lists: reasons, neutrals, empty, duplicate names, discrimination.
 */
export function buildTable<O>(spec: TableSpec<O>): BuiltTable {
  assertReasons(spec as TableSpec<unknown>);
  assertNeutrals(spec as TableSpec<unknown>);

  const all = product(spec.axes);
  const kept = all.filter((row) => !(spec.exclude ?? []).some((exclusion) => exclusion.when(row)));
  if (kept.length === 0) {
    throw new TableSpecError('empty-table', `all ${all.length} rows are excluded`);
  }

  const names = assertUniqueNames(spec.axes, kept);
  assertDiscriminated(spec as TableSpec<unknown>, kept);

  return { rows: kept, names, total: all.length, excluded: all.length - kept.length };
}

/**
 * Throws `vacuous-observation` when two or more observations are all deeply
 * equal — a table whose every row observed the same thing discriminates nothing.
 */
export function checkObservations(observations: readonly Observation[]): void {
  if (observations.length < 2) return;
  const first = observations[0].observation;
  if (observations.every((entry) => isDeepStrictEqual(entry.observation, first))) {
    throw new TableSpecError(
      'vacuous-observation',
      `${observations.length} rows all observed ${JSON.stringify(first)}`
    );
  }
}

/**
 * Register the table's tests: one `it` per row (`run` against `oracle`), then
 * one `it` that asserts the observations are not all equal. The table is built
 * here, before any `it` is registered, so a deficient table throws during
 * collection and `run` is never reached — and so the returned handle is
 * populated for a caller that inspects it.
 */
export function defineTableTest<O>(spec: TableSpec<O>): TableHandle {
  const observations: Observation[] = [];
  const vacuousItName = `${VACUOUS_OBSERVATION_IT_NAME} (${Object.keys(spec.axes).join(' x ')})`;
  const built = buildTable(spec);
  const itNames = [...built.names];

  describe(spec.name, () => {
    for (const [index, name] of built.names.entries()) {
      const row = built.rows[index];
      it(name, async () => {
        const actual = await spec.run(row);
        expect(actual).toEqual(spec.oracle(row));
        observations.push({ row, observation: actual });
      });
    }

    it(vacuousItName, (ctx) => {
      if (observations.length < built.rows.length) {
        ctx.skip(`only ${observations.length} of ${built.rows.length} rows ran`);
        return;
      }
      checkObservations(observations);
    });
  });

  return {
    rows: built.rows,
    names: built.names,
    total: built.total,
    excluded: built.excluded,
    itNames,
    vacuousItName,
  };
}
