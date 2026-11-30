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

/** The context a registered body is handed: only `skip` is read. */
export interface TableTestContext {
  skip: (note?: string) => void;
}

/**
 * Where the mouth registers. The default is vitest's own `describe` / `it`; a
 * test of the mouth passes a substitute that records the bodies and runs them
 * inside a real `it`. Only these two calls are made, so the globals are never
 * touched (T4).
 */
export interface TableRegister {
  describe: (name: string, body: () => void) => void;
  it: (name: string, body: (ctx: TableTestContext) => unknown) => void;
}

/** The two vitest calls the default register is made from (a test passes a recorder). */
export interface VitestApi {
  describe: (name: string, body: () => void) => void;
  it: (name: string, fn: (ctx: TableTestContext) => unknown) => void;
}

/**
 * The default register over `api`: `describe` is vitest's own, and every body is
 * handed to `it` as the function vitest awaits — called with the context vitest
 * gives (so `ctx.skip` is the real one) and its promise returned, never dropped.
 * A test of the mouth hands this a recorder instead of vitest and runs what it
 * records; {@link VITEST_REGISTER} is this over vitest itself.
 */
export function createVitestRegister(api: VitestApi): TableRegister {
  return {
    describe: (name, body) => {
      api.describe(name, body);
    },
    it: (name, body) => {
      api.it(name, (ctx) => body(ctx));
    },
  };
}

/** The register {@link defineTableTest} uses when none is given. */
export const VITEST_REGISTER: TableRegister = createVitestRegister({ describe, it });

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
function labelOf(axis: AxisSpec, value: unknown): string {
  if (axis.label) return axis.label(value);
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  return json === undefined ? String(value) : json;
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
 * least one kept row whose neutral counterpart is also kept, unless it is
 * declared alike with a reason. Values are judged one by one, so one value that
 * discriminates never excuses another. The oracle is the only thing called here —
 * the product under test is not — and an excluded counterpart is never handed to
 * it.
 */
function assertDiscriminated(
  spec: TableSpec<unknown>,
  kept: readonly TableRow[],
  isExcluded: (row: TableRow) => boolean
): void {
  for (const [name, axis] of Object.entries(spec.axes)) {
    for (const value of axis.values) {
      if (isDeepStrictEqual(value, axis.neutral)) continue;
      if ((axis.alike ?? []).some((alike) => isDeepStrictEqual(alike.value, value))) continue;

      const where = `${name}=${labelOf(axis, value)}`;
      const holding = kept.filter((row) => isDeepStrictEqual(row[name], value));
      // A value every row of which the exclusions dropped has no row to check.
      if (holding.length === 0) {
        throw new TableSpecError('value-not-discriminated', `${where} has no kept row`);
      }
      const comparable = holding.filter((row) => !isExcluded({ ...row, [name]: axis.neutral }));
      // Every counterpart dropped: the exclusions are where that story is told.
      if (comparable.length === 0) {
        throw new TableSpecError('value-not-discriminated', `${where} has no comparable row`);
      }
      const discriminated = comparable.some(
        (row) =>
          !isDeepStrictEqual(spec.oracle(row), spec.oracle({ ...row, [name]: axis.neutral }))
      );
      if (!discriminated) {
        throw new TableSpecError('value-not-discriminated', `${where} never changes the oracle`);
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

  const exclusions = spec.exclude ?? [];
  const isExcluded = (row: TableRow): boolean => exclusions.some((exclusion) => exclusion.when(row));
  const all = product(spec.axes);
  const kept = all.filter((row) => !isExcluded(row));
  if (kept.length === 0) {
    throw new TableSpecError('empty-table', `all ${all.length} rows are excluded`);
  }

  const names = assertUniqueNames(spec.axes, kept);
  assertDiscriminated(spec as TableSpec<unknown>, kept, isExcluded);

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
 * One row: run the product and hold it to the oracle, with the same deep
 * strictness the vacuity check uses. Exported so its own test can hold it.
 */
export async function assertRow<O>(
  run: (row: TableRow) => O | Promise<O>,
  oracle: (row: TableRow) => O,
  row: TableRow
): Promise<O> {
  const actual = await run(row);
  expect(actual).toStrictEqual(oracle(row));
  return actual;
}

export interface VacuitySkip {
  skip: true;
  reason: string;
}

export interface VacuityChecked {
  skip: false;
}

/**
 * Decide the trailing vacuity `it`. Fewer observations than rows means `-t`
 * narrowed the run or a row failed, so the check would read a partial table and
 * is skipped with the counts in the reason. Otherwise the observations must not
 * all be deeply equal.
 */
export function vacuityDecision(
  observations: readonly Observation[],
  total: number
): VacuitySkip | VacuityChecked {
  if (observations.length < total) {
    return {
      skip: true,
      reason: `${total} 行中 ${observations.length} 行だけ観測（-t の絞りか失敗の行）`,
    };
  }
  checkObservations(observations);
  return { skip: false };
}

/**
 * Register the table's tests: one `it` per row (`run` against `oracle`), then
 * one `it` that asserts the observations are not all equal. The table is built
 * here, before any `it` is registered, so a deficient table throws during
 * collection and `run` is never reached — and so the returned handle is
 * populated for a caller that inspects it. `register` defaults to vitest; it is
 * the only thing a substitute changes.
 */
export function defineTableTest<O>(spec: TableSpec<O>, register: TableRegister = VITEST_REGISTER): TableHandle {
  const observations: Observation[] = [];
  const vacuousItName = `${VACUOUS_OBSERVATION_IT_NAME} (${Object.keys(spec.axes).join(' x ')})`;
  const built = buildTable(spec);
  const itNames = [...built.names, vacuousItName];

  register.describe(spec.name, () => {
    for (const [index, name] of built.names.entries()) {
      const row = built.rows[index];
      register.it(name, async () => {
        const actual = await assertRow(spec.run, spec.oracle, row);
        observations.push({ row, observation: actual });
      });
    }

    register.it(vacuousItName, (ctx) => {
      const decision = vacuityDecision(observations, built.rows.length);
      if (decision.skip) ctx.skip(decision.reason);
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
