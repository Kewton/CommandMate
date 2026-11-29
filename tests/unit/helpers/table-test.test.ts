/**
 * The mouth's own tests (Issue #4664 PR-1).
 *
 * Every defect the Issue names has one case here, on 1 / 2 / 3 axes:
 *
 *   - a correct table is green, and its row count is `product - excluded` (T1);
 *   - the seven missing tables are each red with their own {@link TableSpecError}
 *     `kind` and a `detail` naming the axis or value — the assertions read the
 *     literals, never "it threw something";
 *   - the discrimination check has a positive control from #4424's FileViewer
 *     shape (rows where an outer Modal hides everything, so the viewer's value
 *     makes no difference) and a negative one (`alike` with a reason);
 *   - one pass-through table (`table-test-fixture.oracle.ts`) makes the mouth
 *     register the row `it`s and the trailing vacuity `it`.
 *
 * The row cases call the pure core (`buildTable`, `checkObservations`) directly,
 * which is why those do not import vitest. `defineTableTest` itself is exercised
 * once, through the pass-through table, at collection time — a `describe()`
 * cannot be registered from inside a running `it()`.
 *
 * A table is checked before `run` is called (T2 / T3): the spies below prove
 * `buildTable` reaches neither `run` nor anything but `oracle`.
 *
 * @vitest-environment node
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildTable,
  checkObservations,
  defineTableTest,
  TableSpecError,
  VACUOUS_OBSERVATION_IT_NAME,
  type AxisSpec,
  type TableSpec,
} from '@tests/helpers/table-test';

/*
 * Commit 1 of the contract carries the tests only, so the pass-through fixture
 * oracle does not exist yet: this file keeps its own copy for now, and commit 2
 * swaps it for the `table-test-fixture.oracle.ts` import.
 */
function fixtureLabel(value: unknown): string {
  return String(value);
}

function fixtureOracle(row: Record<string, unknown>): string {
  if (row.layer === 'outside') return 'outer modal';
  return row.viewer === 'file' ? 'file viewer' : 'nothing';
}

/** The oracle the axis-discrimination controls use: only `flag` changes it. */
function flagOracle(row: Record<string, unknown>): string {
  return String(row.flag);
}

/** `buildTable`, returning the `TableSpecError` it must throw. */
function buildError(spec: TableSpec<unknown>): TableSpecError {
  try {
    buildTable(spec);
  } catch (error) {
    expect(error).toBeInstanceOf(TableSpecError);
    return error as TableSpecError;
  }
  throw new Error('expected a TableSpecError, nothing was thrown');
}

/** `n` independent two-valued axes, all neutral at `off`. */
function twoValuedAxes(count: number): Record<string, AxisSpec> {
  const axes: Record<string, AxisSpec> = {};
  for (let i = 0; i < count; i++) axes[`a${i}`] = { values: ['off', 'on'], neutral: 'off' };
  return axes;
}

describe('a correct table is green and rows = product - excluded (T1)', () => {
  it.each([1, 2, 3])('%i axes: the product is 2^n and nothing is excluded', (count) => {
    const built = buildTable({
      name: 'correct',
      axes: twoValuedAxes(count),
      oracle: (row) => Object.values(row).join(':'),
      run: (row) => Object.values(row).join(':'),
    });
    expect(built.total).toBe(2 ** count);
    expect(built.excluded).toBe(0);
    expect(built.rows).toHaveLength(2 ** count);
    expect(built.names).toHaveLength(2 ** count);
    expect(new Set(built.names).size).toBe(built.names.length);
  });

  it.each([1, 2, 3])('%i axes: rows = product - excluded, with one exclusion', (count) => {
    const built = buildTable({
      name: 'excluded',
      axes: twoValuedAxes(count),
      exclude: [
        { when: (row) => Object.values(row).every((value) => value === 'on'), reason: 'already covered' },
      ],
      oracle: (row) => Object.values(row).join(':'),
      run: (row) => Object.values(row).join(':'),
    });
    expect(built.total).toBe(2 ** count);
    expect(built.excluded).toBe(1);
    expect(built.rows).toHaveLength(2 ** count - 1);
    expect(built.rows).toHaveLength(built.total - built.excluded);
  });
});

describe('missing tables are each red with their own kind, before run', () => {
  it('exclude-without-reason: a blank reason', () => {
    const run = vi.fn(() => 'x');
    const error = buildError({
      name: 'exclude-without-reason',
      axes: { flag: { values: ['off', 'on'], neutral: 'off' } },
      exclude: [{ when: () => false, reason: '   ' }],
      oracle: flagOracle,
      run,
    });
    expect(error.kind).toBe('exclude-without-reason');
    expect(error.detail).toContain('no reason');
    expect(run).not.toHaveBeenCalled();
  });

  it('exclude-without-reason: a missing reason', () => {
    const error = buildError({
      name: 'exclude-without-reason',
      axes: { flag: { values: ['off', 'on'], neutral: 'off' } },
      exclude: [{ when: () => false } as { when: () => boolean; reason: string }],
      oracle: flagOracle,
      run: () => 'x',
    });
    expect(error.kind).toBe('exclude-without-reason');
  });

  it('alike-without-reason', () => {
    const run = vi.fn(() => 'x');
    const error = buildError({
      name: 'alike-without-reason',
      axes: { flag: { values: ['off', 'on'], neutral: 'off', alike: [{ value: 'on', reason: '' }] } },
      oracle: flagOracle,
      run,
    });
    expect(error.kind).toBe('alike-without-reason');
    expect(error.detail).toContain('flag');
    expect(run).not.toHaveBeenCalled();
  });

  it('neutral-not-in-values (1-axis)', () => {
    const run = vi.fn(() => 'x');
    const error = buildError({
      name: 'neutral-not-in-values',
      axes: { flag: { values: ['off', 'on'], neutral: 'unknown' } },
      oracle: flagOracle,
      run,
    });
    expect(error.kind).toBe('neutral-not-in-values');
    expect(error.detail).toContain('flag');
    expect(run).not.toHaveBeenCalled();
  });

  it('neutral-not-in-values (3-axis)', () => {
    const error = buildError({
      name: 'neutral-not-in-values',
      axes: { ...twoValuedAxes(2), a2: { values: ['off', 'on'], neutral: 'nope' } },
      oracle: (row) => Object.values(row).join(':'),
      run: () => 'x',
    });
    expect(error.kind).toBe('neutral-not-in-values');
    expect(error.detail).toContain('a2');
  });

  it('duplicate-row-name: both values label the same', () => {
    const run = vi.fn(() => 'x');
    const error = buildError({
      name: 'duplicate-row-name',
      axes: { flag: { values: ['off', 'on'], neutral: 'off', label: () => 'same' } },
      oracle: flagOracle,
      run,
    });
    expect(error.kind).toBe('duplicate-row-name');
    expect(error.detail).toContain('same');
    expect(run).not.toHaveBeenCalled();
  });

  it('duplicate-row-name: a collision only across a second axis (3-axis)', () => {
    const error = buildError({
      name: 'duplicate-row-name',
      axes: {
        a0: { values: ['off', 'on'], neutral: 'off' },
        a1: { values: ['off', 'on'], neutral: 'off' },
        a2: { values: ['off', 'on'], neutral: 'off', label: () => '' },
      },
      oracle: (row) => Object.values(row).join(':'),
      run: () => 'x',
    });
    expect(error.kind).toBe('duplicate-row-name');
  });

  it('value-not-discriminated: an inert axis', () => {
    const run = vi.fn(() => 'x');
    const error = buildError({
      name: 'value-not-discriminated',
      axes: {
        flag: { values: ['off', 'on'], neutral: 'off' },
        inert: { values: ['nav', 'bar'], neutral: 'nav' },
      },
      oracle: flagOracle,
      run,
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('inert=bar');
    expect(run).not.toHaveBeenCalled();
  });

  it('empty-table: every row excluded', () => {
    const run = vi.fn(() => 'x');
    const error = buildError({
      name: 'empty-table',
      axes: { flag: { values: ['off', 'on'], neutral: 'off' } },
      exclude: [{ when: () => true, reason: 'everything is covered elsewhere' }],
      oracle: flagOracle,
      run,
    });
    expect(error.kind).toBe('empty-table');
    expect(error.detail).toContain('2 rows');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('vacuous observations are red with their own kind', () => {
  it('every row observed the same thing', () => {
    const error = buildErrorTableObservations([
      { row: { flag: 'off' }, observation: 'same' },
      { row: { flag: 'on' }, observation: 'same' },
    ]);
    expect(error.kind).toBe('vacuous-observation');
    expect(error.detail).toContain('same');
  });

  it('a single row is never vacuous', () => {
    expect(() => checkObservations([{ row: { flag: 'off' }, observation: 'only' }])).not.toThrow();
  });

  it('differing observations pass', () => {
    expect(() =>
      checkObservations([
        { row: { flag: 'off' }, observation: 'off' },
        { row: { flag: 'on' }, observation: 'on' },
      ])
    ).not.toThrow();
  });
});

/** `checkObservations`, returning the error it must throw. */
function buildErrorTableObservations(observations: { row: Record<string, unknown>; observation: unknown }[]): TableSpecError {
  try {
    checkObservations(observations);
  } catch (error) {
    expect(error).toBeInstanceOf(TableSpecError);
    return error as TableSpecError;
  }
  throw new Error('expected a TableSpecError, nothing was thrown');
}

describe('discrimination reads the oracle only (T3)', () => {
  it('positive control: a value hidden by an outer Modal is flagged', () => {
    // The #4424 shape: while the outer modal is open, nothing inside renders,
    // so `viewer` makes no difference on the "outside" rows.
    const error = buildError({
      name: 'file-viewer-behind-modal',
      axes: {
        layer: { values: ['outside', 'inside'], neutral: 'outside' },
        viewer: { values: ['none', 'file'], neutral: 'none', label: fixtureLabel },
      },
      // `layer` is visible (inside renders), `viewer` is not: the viewer value
      // changes nothing this oracle reads, on any row.
      oracle: (row) => (row.layer === 'inside' ? 'inner' : 'outer modal'),
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('viewer=file');
  });

  it('negative control: the same value declared alike with a reason passes', () => {
    const built = buildTable({
      name: 'file-viewer-alike',
      axes: {
        layer: { values: ['outside', 'inside'], neutral: 'outside' },
        viewer: {
          values: ['none', 'file'],
          neutral: 'none',
          label: fixtureLabel,
          alike: [{ value: 'file', reason: 'the outer modal hides the viewer; #4424' }],
        },
      },
      oracle: (row) => (row.layer === 'inside' ? 'inner' : 'outer modal'),
      run: () => 'unused',
    });
    expect(built.rows).toHaveLength(4);
  });

  it('calls the oracle, never the product, while checking discrimination', () => {
    const run = vi.fn(() => 'unused');
    const oracle = vi.fn(flagOracle);
    buildTable({
      name: 'oracle-only',
      axes: { flag: { values: ['off', 'on'], neutral: 'off' } },
      oracle,
      run,
    });
    expect(oracle).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('pass-through: the mouth registers rows and a vacuity it', () => {
  const handle = defineTableTest({
    name: 'pass-through',
    axes: {
      layer: { values: ['outside', 'inside'], neutral: 'outside', label: fixtureLabel },
      viewer: {
        values: ['none', 'file'],
        neutral: 'none',
        label: fixtureLabel,
        alike: [{ value: 'file', reason: 'only changes the answer inside the modal; #4424' }],
      },
    },
    exclude: [{ when: (row) => row.layer === 'outside' && row.viewer === 'file', reason: 'undisplayable pair' }],
    oracle: fixtureOracle,
    run: fixtureOracle,
  });

  it('registered one it per kept row, plus the vacuity it', () => {
    expect(handle.total).toBe(4);
    expect(handle.excluded).toBe(1);
    expect(handle.rows).toHaveLength(3);
    expect(handle.itNames).toEqual(handle.names);
    expect(handle.vacuousItName).toContain(VACUOUS_OBSERVATION_IT_NAME);
  });

  it('names every row from all axes', () => {
    expect(handle.names).toEqual([
      'layer=outside, viewer=none',
      'layer=inside, viewer=none',
      'layer=inside, viewer=file',
    ]);
  });
});
