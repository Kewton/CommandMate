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
 *     shape (an outer Modal hides everything, so the viewer's value makes no
 *     difference), and every comparable pairing has its own control: a value
 *     whose rows are all excluded, a value whose neutral counterpart is all
 *     excluded, some value that discriminates and some that does not;
 *   - one pass-through table (`table-test-fixture.oracle.ts`) makes the mouth
 *     register the row `it`s and the trailing vacuity `it`, and the collected
 *     task list is held to exactly those names.
 *
 * The row cases call the pure core (`buildTable`, `checkObservations`,
 * `assertRow`, `vacuityDecision`) directly, which is why those do not have to
 * import vitest beyond `expect`. `defineTableTest` itself is exercised on two
 * paths. The default registration (vitest's own `describe` / `it`) runs once,
 * through the pass-through table, at collection time — a `describe()` cannot be
 * registered from inside a running `it()` — and later `it`s read what it did:
 * the `run` spy's calls (count and arguments, in row order) and every collected
 * task's `result.state` (rows and the vacuity `it` must all be `pass`). A
 * substitute registration (`defineTableTest(spec, register)`) records the bodies
 * instead, and a real `it` runs them: a row whose `run` disagrees with its
 * `oracle` rejects with the `expect` failure, a table whose rows all observed
 * the same thing makes the vacuity body throw `vacuous-observation` (the only
 * place an empty vacuity body, or one that never checks, turns red), a differing
 * table passes, a partly-run table skips with the counts, and a deficient table
 * throws out of `defineTableTest` having registered nothing and called nothing.
 * What (iii) does not see — a default path whose bodies differ from the
 * substitute path's — is held on the default path itself, and only because the
 * pass-through `run` is async with a real timer (i'): a row `it` that does not
 * await its body would finish before `run` resolves, so the vacuity `it` would
 * read a partial table and skip, and (ii) turns red. With a synchronous `run`
 * that difference is invisible, which is how an un-awaited body once stayed
 * green. Two more reads pin the default path directly: its bodies are taken out
 * of `createVitestRegister` (the same factory `VITEST_REGISTER` is made from)
 * and run by hand, where a wrong async answer must reject and a partial table
 * must skip through the `ctx` it was handed (ii'); and `VITEST_REGISTER` itself
 * registers two probes at collection time — one calls `ctx.skip('probe')`, one
 * sets a mark after a timer — whose task states, note and mark a later `it`
 * reads (v).
 *
 * A table is checked before `run` is called (T2 / T3): the spies below prove
 * `buildTable` reaches neither `run` nor anything but `oracle`.
 *
 * @vitest-environment node
 */

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  assertRow,
  buildTable,
  checkObservations,
  createVitestRegister,
  defineTableTest,
  TableSpecError,
  vacuityDecision,
  VACUOUS_OBSERVATION_IT_NAME,
  VITEST_REGISTER,
  type AxisSpec,
  type Observation,
  type TableRow,
  type TableSpec,
} from '@tests/helpers/table-test';
import { fixtureLabel, fixtureOracle, sameAnswerOracle } from './table-test-fixture.oracle';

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
    // Three values so the excluded row is not the only row of its value. A
    // single axis has exactly one row per value, so excluding one removes that
    // value entirely — `alike` with a reason is the mouth's own way of saying
    // "there is no row to judge here", and lets the count still be checked.
    const axes: Record<string, AxisSpec> = {};
    for (let i = 0; i < count; i++) axes[`a${i}`] = { values: ['off', 'mid', 'on'], neutral: 'off' };
    if (count === 1) axes.a0 = { ...axes.a0, alike: [{ value: 'mid', reason: 'its only row is excluded' }] };
    const built = buildTable({
      name: 'excluded',
      axes,
      exclude: [{ when: (row) => Object.values(row).every((value) => value === 'mid'), reason: 'already covered' }],
      oracle: (row) => Object.values(row).join(':'),
      run: (row) => Object.values(row).join(':'),
    });
    expect(built.total).toBe(3 ** count);
    expect(built.excluded).toBe(1);
    expect(built.rows).toHaveLength(3 ** count - 1);
    expect(built.rows).toHaveLength(built.total - built.excluded);
  });

  it('names the rows in axis order and value order, joined per axis', () => {
    const built = buildTable({
      name: 'order',
      axes: {
        first: { values: ['x', 'y'], neutral: 'x' },
        second: { values: [1, 2], neutral: 1 },
      },
      oracle: (row) => `${String(row.first)}${String(row.second)}`,
      run: () => 'unused',
    });
    expect(built.names).toEqual(['first="x", second=1', 'first="x", second=2', 'first="y", second=1', 'first="y", second=2']);
  });

  it('defaults the label to the JSON form of an object value', () => {
    const built = buildTable({
      name: 'json-label',
      axes: { flag: { values: [{ mode: 'off' }, { mode: 'on' }], neutral: { mode: 'off' } } },
      oracle: (row) => JSON.stringify(row.flag),
      run: () => 'unused',
    });
    expect(built.names).toEqual(['flag={"mode":"off"}', 'flag={"mode":"on"}']);
  });

  it('falls back to String for a value JSON cannot write', () => {
    const built = buildTable({
      name: 'bigint-label',
      axes: { v: { values: [0n, 1n], neutral: 0n } },
      oracle: (row) => String(row.v),
      run: () => 'unused',
    });
    expect(built.names).toEqual(['v=0', 'v=1']);
  });

  it('falls back to String when JSON.stringify answers undefined', () => {
    const built = buildTable({
      name: 'undefined-label',
      axes: { v: { values: [undefined, 'x'], neutral: undefined } },
      oracle: (row) => (row.v === undefined ? 'u' : String(row.v)),
      run: () => 'unused',
    });
    expect(built.names).toEqual(['v=undefined', 'v="x"']);
  });
});

/** The spec for a named defect, on `count` axes. */
function defectSpec(defect: string, count: number): TableSpec<unknown> {
  const axes = twoValuedAxes(count);
  const last = `a${count - 1}`;
  switch (defect) {
    case 'exclude-without-reason':
      return { name: defect, axes, exclude: [{ when: () => false, reason: '  ' }], oracle: flagOracle, run: () => 'x' };
    case 'alike-without-reason':
      return {
        name: defect,
        axes: { ...axes, [last]: { ...axes[last], alike: [{ value: 'on', reason: '\t ' }] } },
        oracle: flagOracle,
        run: () => 'x',
      };
    case 'neutral-not-in-values':
      return { name: defect, axes: { ...axes, [last]: { ...axes[last], neutral: 'nope' } }, oracle: flagOracle, run: () => 'x' };
    case 'duplicate-row-name':
      return {
        name: defect,
        axes: { ...axes, [last]: { ...axes[last], label: () => '' } },
        oracle: (row) => Object.values(row).join(':'),
        run: () => 'x',
      };
    case 'value-not-discriminated':
      return { name: defect, axes, oracle: () => 'constant', run: () => 'x' };
    case 'empty-table':
      return {
        name: defect,
        axes,
        exclude: [{ when: () => true, reason: 'everything is covered elsewhere' }],
        oracle: flagOracle,
        run: () => 'x',
      };
    default:
      throw new Error(`no defect named ${defect}`);
  }
}

describe('missing tables are each red with their own kind, before run, on 1/2/3 axes', () => {
  const DEFECTS = [
    'exclude-without-reason',
    'alike-without-reason',
    'neutral-not-in-values',
    'duplicate-row-name',
    'value-not-discriminated',
    'empty-table',
  ] as const;

  it.each(DEFECTS.flatMap((defect) => [1, 2, 3].map((count) => ({ defect, count }))))(
    '$defect ($count axes)',
    ({ defect, count }) => {
      const spec = defectSpec(defect, count);
      const run = vi.fn(spec.run as () => string);
      const error = buildError({ ...spec, run });
      expect(error.kind).toBe(defect);
      expect(error.detail.trim()).not.toBe('');
      expect(run).not.toHaveBeenCalled();
    }
  );

  it('exclude-without-reason: a missing reason', () => {
    const error = buildError({
      name: 'exclude-without-reason',
      axes: { flag: { values: ['off', 'on'], neutral: 'off' } },
      exclude: [{ when: () => false } as { when: () => boolean; reason: string }],
      oracle: flagOracle,
      run: () => 'x',
    });
    expect(error.kind).toBe('exclude-without-reason');
    expect(error.detail).toContain('no reason');
  });

  it('alike-without-reason: the detail names the axis and the value, literally', () => {
    const error = buildError(defectSpec('alike-without-reason', 1));
    expect(error.kind).toBe('alike-without-reason');
    expect(error.detail).toBe('a0="on" is alike without a reason');
  });

  it('neutral-not-in-values: the detail names the value that is missing', () => {
    const error = buildError({
      name: 'neutral-not-in-values',
      axes: { flag: { values: ['off', 'on'], neutral: 'nope' } },
      oracle: flagOracle,
      run: () => 'x',
    });
    expect(error.kind).toBe('neutral-not-in-values');
    expect(error.detail).toContain('flag');
    expect(error.detail).toContain('nope');
  });

  it('duplicate-row-name: the detail names the collided row (3 axes)', () => {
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
    expect(error.detail).toContain('a2=');
  });

  it('empty-table: the detail counts every row', () => {
    const error = buildError(defectSpec('empty-table', 2));
    expect(error.kind).toBe('empty-table');
    expect(error.detail).toContain('4 rows');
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

  it.each([2, 3])('%i identical rows are all vacuous', (rows) => {
    const observations = Array.from({ length: rows }, (_, index) => ({
      row: { flag: index },
      observation: { shown: 'same' },
    }));
    expect(buildErrorTableObservations(observations).kind).toBe('vacuous-observation');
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
function buildErrorTableObservations(observations: Observation[]): TableSpecError {
  try {
    checkObservations(observations);
  } catch (error) {
    expect(error).toBeInstanceOf(TableSpecError);
    return error as TableSpecError;
  }
  throw new Error('expected a TableSpecError, nothing was thrown');
}

describe('discrimination reads the oracle only (T3)', () => {
  it('positive control: the #4424 FileViewer behind an outer Modal is flagged', () => {
    // The #4424 shape: only `layer=outside` rows exist, and the outer modal
    // hides the viewer, so `viewer=file` answers exactly like `viewer=none`.
    const error = buildError({
      name: 'file-viewer-behind-modal',
      axes: {
        layer: { values: ['outside'], neutral: 'outside' },
        viewer: { values: ['none', 'file'], neutral: 'none', label: fixtureLabel },
      },
      oracle: fixtureOracle,
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('viewer=file');
  });

  it('both layers and no alike: the viewer discriminates inside, so the table is green', () => {
    const built = buildTable({
      name: 'file-viewer-both-layers',
      axes: {
        layer: { values: ['outside', 'inside'], neutral: 'outside', label: fixtureLabel },
        viewer: { values: ['none', 'file'], neutral: 'none', label: fixtureLabel },
      },
      oracle: fixtureOracle,
      run: () => 'unused',
    });
    expect(built.rows).toHaveLength(4);
  });

  it('judges each value on its own: b discriminates while c does not', () => {
    const error = buildError({
      name: 'partial-discrimination',
      axes: { a: { values: ['a', 'b', 'c'], neutral: 'a' } },
      oracle: (row) => (row.a === 'b' ? 'B' : 'A'),
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('a="c"');
  });

  it('alike names only the value it names: b is excused, c is still red', () => {
    const error = buildError({
      name: 'alike-one-value',
      axes: {
        a: {
          values: ['a', 'b', 'c'],
          neutral: 'a',
          alike: [{ value: 'b', reason: 'declared identical on purpose' }],
        },
      },
      oracle: (row) => (row.a === 'b' ? 'B' : 'A'),
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('a="c"');
    expect(error.detail).not.toContain('a="b"');
  });

  it('object answers: a non-discriminating value is red (kills a === comparison)', () => {
    const error = buildError({
      name: 'object-answers',
      axes: { layer: { values: ['outside', 'inside'], neutral: 'outside' } },
      // A fresh object with the same shape every call: `===` against the
      // neutral row's answer sees two different objects and calls this
      // "different", so only a deep comparison catches it.
      oracle: () => ({ shown: 'shown' }),
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('layer="inside"');
  });

  it('a value whose kept rows are none has no row to compare (no kept row)', () => {
    const error = buildError({
      name: 'no-kept-row',
      axes: {
        gate: { values: ['off', 'on'], neutral: 'off' },
        other: { values: ['x', 'y'], neutral: 'x' },
      },
      // Every gate=on row is excluded, and `other` discriminates so that gate
      // is the only defect.
      exclude: [{ when: (row) => row.gate === 'on', reason: 'covered elsewhere' }],
      oracle: (row) => `${String(row.gate)}:${String(row.other)}`,
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('gate="on" has no kept row');
  });

  it('a value whose neutral counterparts are all excluded has nothing to compare (no comparable row)', () => {
    const error = buildError({
      name: 'no-comparable-row',
      axes: { gate: { values: ['off', 'on'], neutral: 'off' } },
      exclude: [{ when: (row) => row.gate === 'off', reason: 'the neutral rows are covered elsewhere' }],
      oracle: (row) => String(row.gate),
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toContain('gate="on" has no comparable row');
  });

  it('a value that differs only from its excluded neutral counterpart is red, and that counterpart never reaches the oracle', () => {
    // `gate=on` answers differently from `gate=off` only in the rows the
    // exclusion drops, so there is nothing to compare. The oracle throws on an
    // excluded row: handing it one would surface as a raw Error, not the kind.
    const oracle = vi.fn((row: TableRow) => {
      if (row.gate === 'off') throw new Error(`the oracle was handed an excluded row: ${JSON.stringify(row)}`);
      return `${String(row.other)}:${String(row.gate)}`;
    });
    const error = buildError({
      name: 'excluded-counterpart',
      axes: {
        other: { values: ['x', 'y'], neutral: 'x' },
        gate: { values: ['off', 'on'], neutral: 'off' },
      },
      exclude: [{ when: (row) => row.gate === 'off', reason: 'the gate-off rows are covered elsewhere' }],
      oracle,
      run: () => 'unused',
    });
    expect(error.kind).toBe('value-not-discriminated');
    expect(error.detail).toBe('gate="on" has no comparable row');
    // `other=y` was judged against `other=x` (both kept); no excluded row was asked.
    expect(oracle).toHaveBeenCalled();
    expect(oracle.mock.calls.map(([row]) => row)).not.toContainEqual(expect.objectContaining({ gate: 'off' }));
  });

  it('negative control: the same value declared alike with a reason passes', () => {
    const built = buildTable({
      name: 'file-viewer-alike',
      axes: {
        layer: { values: ['outside'], neutral: 'outside' },
        viewer: {
          values: ['none', 'file'],
          neutral: 'none',
          label: fixtureLabel,
          alike: [{ value: 'file', reason: 'the outer modal hides the viewer; #4424' }],
        },
      },
      oracle: fixtureOracle,
      run: () => 'unused',
    });
    expect(built.rows).toHaveLength(2);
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

describe('assertRow and vacuityDecision are the mouth`s row and skip decisions', () => {
  it('assertRow throws when run and oracle disagree, and passes them through when they agree', async () => {
    await expect(assertRow(() => 'actual', () => 'expected', {})).rejects.toThrow();
    await expect(assertRow(() => { return { shown: true }; }, () => { return { shown: true }; }, {})).resolves.toEqual({
      shown: true,
    });
    await expect(assertRow(() => [1, 2], () => [1, 2], {})).resolves.toEqual([1, 2]);
    // `toEqual` would call these equal; the mouth's deep strictness must not.
    await expect(assertRow(() => ({ a: undefined }), () => ({}), {})).rejects.toThrow();
    await expect(assertRow(() => [1, undefined], () => [1], {})).rejects.toThrow();
  });

  it('vacuityDecision skips a partial table and says how partial', () => {
    const decision = vacuityDecision([{ row: {}, observation: 'same' }], 3);
    expect(decision).toEqual({ skip: true, reason: expect.stringContaining('3 行中 1 行だけ観測') });
  });

  it('vacuityDecision throws vacuous-observation for a complete, all-equal table', () => {
    expect(() =>
      vacuityDecision(
        [
          { row: { a: 0 }, observation: 'same' },
          { row: { a: 1 }, observation: 'same' },
        ],
        2
      )
    ).toThrow(TableSpecError);
    try {
      vacuityDecision(
        [
          { row: { a: 0 }, observation: 'same' },
          { row: { a: 1 }, observation: 'same' },
        ],
        2
      );
    } catch (error) {
      expect((error as TableSpecError).kind).toBe('vacuous-observation');
    }
    expect.assertions(2);
  });

  it('vacuityDecision passes a complete table whose observations differ', () => {
    expect(
      vacuityDecision(
        [
          { row: { a: 0 }, observation: 'zero' },
          { row: { a: 1 }, observation: 'one' },
        ],
        2
      )
    ).toEqual({ skip: false });
  });
});

/** A real timer: a body that does not await its `run` finishes before this does. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The pass-through table's product: answers what the oracle answers after a
 * real timer, and records every call so a later `it` can hold the calls to the
 * rows (i). It is async on purpose (i'): a row `it` that does not await its
 * body passes before the answer exists, and the vacuity `it` then sees fewer
 * observations than rows and skips — which (ii) reads as red.
 */
const passThroughRun = vi.fn(async (row: TableRow) => {
  await sleep(5);
  return fixtureOracle(row);
});
let passThroughHandle: ReturnType<typeof defineTableTest> | null = null;

describe('pass-through: the mouth registers rows and a vacuity it', () => {
  const handle = defineTableTest({
    name: 'pass-through',
    axes: {
      layer: { values: ['outside', 'inside'], neutral: 'outside', label: fixtureLabel },
      viewer: { values: ['none', 'file'], neutral: 'none', label: fixtureLabel },
    },
    exclude: [{ when: (row) => row.layer === 'outside' && row.viewer === 'file', reason: 'undisplayable pair' }],
    oracle: fixtureOracle,
    run: passThroughRun,
  });
  passThroughHandle = handle;

  it('the handle holds rows = product - excluded, and itNames ends with the vacuity it', () => {
    expect(handle.total).toBe(4);
    expect(handle.excluded).toBe(1);
    expect(handle.rows).toHaveLength(3);
    expect(handle.itNames).toEqual([...handle.names, handle.vacuousItName]);
  });
});

describe('pass-through: the mouth registered exactly the rows and the vacuity it', () => {
  it('collected task names are the rows, then the vacuity it', (ctx) => {
    const titles = suiteTitles(ctx.task.file as unknown as TaskNode, 'pass-through');
    expect(titles).not.toBeNull();
    expect(titles).toEqual([
      'layer=outside, viewer=none',
      'layer=inside, viewer=none',
      'layer=inside, viewer=file',
      'observed rows are not all deeply equal (layer x viewer)',
    ]);
  });

  it('the vacuity it is named so a reader sees what it asserts', () => {
    expect(VACUOUS_OBSERVATION_IT_NAME).toContain('not all deeply equal');
  });

  it('(i) run was called once per row, with each row, in row order', () => {
    expect(passThroughHandle).not.toBeNull();
    const rows = (passThroughHandle as NonNullable<typeof passThroughHandle>).rows;
    // The fixture oracle answers every row differently, so a row body that
    // compared the wrong row (or the oracle with itself) cannot pass by luck.
    expect(new Set(rows.map(fixtureOracle)).size).toBe(rows.length);
    expect(passThroughRun).toHaveBeenCalledTimes(rows.length);
    expect(passThroughRun.mock.calls).toStrictEqual(rows.map((row) => [row]));
  });

  it('(ii) every row task and the vacuity task passed (a skip or no result is red)', (ctx) => {
    const tasks = suiteTasks(ctx.task.file as unknown as TaskNode, 'pass-through');
    expect(tasks).not.toBeNull();
    const states = (tasks as TaskNode[]).map((task) => ({ name: task.name, state: task.result?.state ?? 'no result' }));
    expect(states).toEqual([
      { name: 'layer=outside, viewer=none', state: 'pass' },
      { name: 'layer=inside, viewer=none', state: 'pass' },
      { name: 'layer=inside, viewer=file', state: 'pass' },
      { name: 'observed rows are not all deeply equal (layer x viewer)', state: 'pass' },
    ]);
  });
});

/** A vitest task tree node, as much of it as these tests read. */
interface TaskNode {
  name: string;
  type: string;
  tasks?: TaskNode[];
  result?: { state?: string; note?: string };
}

/** The tasks of the suite called `name` anywhere under `root`. */
function suiteTasks(root: TaskNode, name: string): TaskNode[] | null {
  if (root.type === 'suite' && root.name === name && root.tasks) return root.tasks;
  for (const child of root.tasks ?? []) {
    const found = suiteTasks(child, name);
    if (found !== null) return found;
  }
  return null;
}

/** Names of the tasks of the suite called `name` anywhere under `root`. */
function suiteTitles(root: TaskNode, name: string): string[] | null {
  const tasks = suiteTasks(root, name);
  return tasks === null ? null : tasks.map((task) => task.name);
}

describe('a deficient table throws during collection instead of registering', () => {
  const collected: { kind?: string; runCalls?: number } = {};

  {
    const run = vi.fn(() => 'x');
    try {
      defineTableTest({
        name: 'deficient-during-collection',
        axes: { flag: { values: ['off', 'on'], neutral: 'off' } },
        exclude: [{ when: () => true, reason: 'every row is covered elsewhere' }],
        // Imported from `*.oracle` because this file is a G4 caller too, and a
        // deficient table never reaches it anyway (it throws while building).
        oracle: fixtureOracle,
        run,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(TableSpecError);
      collected.kind = (error as TableSpecError).kind;
    }
    collected.runCalls = run.mock.calls.length;
  }

  it('the defect is thrown with its kind and the product was never called', () => {
    expect(collected.kind).toBe('empty-table');
    expect(collected.runCalls).toBe(0);
  });
});

/** What the fake `ctx.skip` throws — like vitest's own, it does not return. */
class SkipSignal extends Error {
  constructor(readonly note: string | undefined) {
    super(`skipped: ${String(note)}`);
    this.name = 'SkipSignal';
  }
}

/** The context a recorded body is run with: only `skip`, as a spy that throws. */
interface FakeContext {
  skip: ReturnType<typeof vi.fn<(note?: string) => never>>;
}

function fakeContext(): FakeContext {
  return {
    skip: vi.fn<(note?: string) => never>((note?: string) => {
      throw new SkipSignal(note);
    }),
  };
}

interface RecordedIt {
  name: string;
  body: (ctx: FakeContext) => unknown;
}

/**
 * A substitute registration: `describe` records its name and runs its body at
 * once (as collection does), `it` records the name and the body without running
 * it. The bodies are then run by hand inside a real `it`.
 */
function recordingRegister(): {
  describes: string[];
  its: RecordedIt[];
  register: { describe: (name: string, body: () => void) => void; it: (name: string, body: (ctx: FakeContext) => unknown) => void };
} {
  const describes: string[] = [];
  const its: RecordedIt[] = [];
  return {
    describes,
    its,
    register: {
      describe: (name, body) => {
        describes.push(name);
        body();
      },
      it: (name, body) => {
        its.push({ name, body });
      },
    },
  };
}

/** Run a recorded body as a promise, whether it is sync or async. */
function runBody(recorded: RecordedIt, ctx: FakeContext = fakeContext()): Promise<unknown> {
  return Promise.resolve().then(() => recorded.body(ctx));
}

const PASS_THROUGH_AXES = {
  layer: { values: ['outside', 'inside'], neutral: 'outside', label: fixtureLabel },
  viewer: { values: ['none', 'file'], neutral: 'none', label: fixtureLabel },
} satisfies Record<string, AxisSpec>;

const PASS_THROUGH_EXCLUDE = [
  { when: (row: TableRow) => row.layer === 'outside' && row.viewer === 'file', reason: 'undisplayable pair' },
];

describe('a substitute register: the recorded bodies hold the rows and the vacuity check', () => {
  it('(iii-a) a row whose run disagrees with its oracle rejects with the expect failure', async () => {
    const recorder = recordingRegister();
    const handle = defineTableTest(
      {
        name: 'run-disagrees',
        axes: PASS_THROUGH_AXES,
        exclude: PASS_THROUGH_EXCLUDE,
        oracle: fixtureOracle,
        run: () => 'not what the oracle says',
      },
      recorder.register
    );
    expect(recorder.describes).toEqual(['run-disagrees']);
    expect(recorder.its.map((entry) => entry.name)).toEqual(handle.itNames);
    const rows = recorder.its.slice(0, -1);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const failure = await runBody(row).then(
        () => null,
        (error: unknown) => error
      );
      expect(failure).not.toBeNull();
      expect(failure).not.toBeInstanceOf(TableSpecError);
      expect(failure).toMatchObject({ name: 'AssertionError' });
    }
  });

  it('(iii-b) a table whose rows all observed the same thing makes the vacuity body throw, without skipping', async () => {
    const recorder = recordingRegister();
    defineTableTest(
      {
        name: 'all-alike',
        axes: {
          flag: {
            values: ['off', 'on'],
            neutral: 'off',
            alike: [{ value: 'on', reason: 'declared identical, so only the observations can say the table is empty' }],
          },
        },
        oracle: sameAnswerOracle,
        run: sameAnswerOracle,
      },
      recorder.register
    );
    expect(recorder.its).toHaveLength(3);
    const vacuity = recorder.its[recorder.its.length - 1];
    for (const row of recorder.its.slice(0, -1)) await expect(runBody(row)).resolves.toBeUndefined();
    const ctx = fakeContext();
    const failure = await runBody(vacuity, ctx).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(TableSpecError);
    expect((failure as TableSpecError).kind).toBe('vacuous-observation');
    expect(ctx.skip).not.toHaveBeenCalled();
  });

  it('(iii-c) observations that differ pass the vacuity body, without skipping', async () => {
    const recorder = recordingRegister();
    defineTableTest(
      {
        name: 'differing',
        axes: PASS_THROUGH_AXES,
        exclude: PASS_THROUGH_EXCLUDE,
        oracle: fixtureOracle,
        run: fixtureOracle,
      },
      recorder.register
    );
    expect(recorder.its).toHaveLength(4);
    for (const row of recorder.its.slice(0, -1)) await expect(runBody(row)).resolves.toBeUndefined();
    const ctx = fakeContext();
    await expect(runBody(recorder.its[3], ctx)).resolves.toBeUndefined();
    expect(ctx.skip).not.toHaveBeenCalled();
  });

  it('(iii-c) after only one row ran, the vacuity body skips and says how partial', async () => {
    const recorder = recordingRegister();
    defineTableTest(
      {
        name: 'partly-run',
        axes: PASS_THROUGH_AXES,
        exclude: PASS_THROUGH_EXCLUDE,
        oracle: fixtureOracle,
        run: fixtureOracle,
      },
      recorder.register
    );
    expect(recorder.its).toHaveLength(4);
    await expect(runBody(recorder.its[0])).resolves.toBeUndefined();
    const ctx = fakeContext();
    await expect(runBody(recorder.its[3], ctx)).rejects.toBeInstanceOf(SkipSignal);
    expect(ctx.skip).toHaveBeenCalledTimes(1);
    expect(ctx.skip).toHaveBeenCalledWith('3 行中 1 行だけ観測（-t の絞りか失敗の行）');
  });

  it('(iv) a deficient table throws out of defineTableTest, registers nothing and never calls run', () => {
    const recorder = recordingRegister();
    const run = vi.fn((row: TableRow) => fixtureOracle(row));
    let thrown: unknown = null;
    try {
      defineTableTest(
        {
          name: 'deficient-with-register',
          axes: PASS_THROUGH_AXES,
          exclude: [{ when: () => true, reason: 'every row is covered elsewhere' }],
          oracle: fixtureOracle,
          run,
        },
        recorder.register
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TableSpecError);
    expect((thrown as TableSpecError).kind).toBe('empty-table');
    expect(recorder.describes).toEqual([]);
    expect(recorder.its).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("(ii') the default register's bodies, taken out and run by hand", () => {
  it('a wrong async answer rejects through the default body, and a partial table skips through the ctx it was handed', async () => {
    const describes: string[] = [];
    const its: { name: string; fn: (ctx: FakeContext) => unknown }[] = [];
    // The same factory VITEST_REGISTER is made from, handed a recorder in place
    // of vitest's describe / it: what it records is what vitest would be given.
    const register = createVitestRegister({
      describe: (name, body) => {
        describes.push(name);
        body();
      },
      it: (name, fn) => {
        its.push({ name, fn });
      },
    });
    const run = vi.fn(async (row: TableRow) => {
      await sleep(5);
      return row.layer === 'inside' && row.viewer === 'file' ? 'not what the oracle says' : fixtureOracle(row);
    });
    const handle = defineTableTest(
      {
        name: 'async-wrong-through-default',
        axes: PASS_THROUGH_AXES,
        exclude: PASS_THROUGH_EXCLUDE,
        oracle: fixtureOracle,
        run,
      },
      register
    );
    expect(describes).toEqual(['async-wrong-through-default']);
    expect(its.map((entry) => entry.name)).toEqual(handle.itNames);

    const outcomes: { name: string; outcome: string }[] = [];
    for (const entry of its.slice(0, -1)) {
      const settled = await Promise.resolve()
        .then(() => entry.fn(fakeContext()))
        .then(
          () => 'resolved',
          (error: unknown) => (error instanceof Error ? error.name : String(error))
        );
      outcomes.push({ name: entry.name, outcome: settled });
    }
    expect(outcomes).toEqual([
      { name: 'layer=outside, viewer=none', outcome: 'resolved' },
      { name: 'layer=inside, viewer=none', outcome: 'resolved' },
      { name: 'layer=inside, viewer=file', outcome: 'AssertionError' },
    ]);
    expect(run).toHaveBeenCalledTimes(3);

    // The failed row observed nothing, so the vacuity body must skip — through
    // the ctx the default body was handed, not one of its own.
    const ctx = fakeContext();
    await expect(Promise.resolve().then(() => its[3].fn(ctx))).rejects.toBeInstanceOf(SkipSignal);
    expect(ctx.skip).toHaveBeenCalledTimes(1);
    expect(ctx.skip).toHaveBeenCalledWith('3 行中 2 行だけ観測（-t の絞りか失敗の行）');
  });
});

/** What the two probes below leave behind for (v) to read. */
const probe: { registrationError: unknown; marked: boolean; markedAtFinish: boolean | null } = {
  registrationError: null,
  marked: false,
  markedAtFinish: null,
};
const PROBE_SUITE = 'default register probes';
const PROBE_SKIP = 'probe: ctx.skip is the real one';
const PROBE_TIMER = 'probe: the body is awaited past a timer';

// (v) VITEST_REGISTER itself, at collection time. A registration that throws is
// kept for (v) to report instead of breaking the whole file's collection.
try {
  VITEST_REGISTER.describe(PROBE_SUITE, () => {
    VITEST_REGISTER.it(PROBE_SKIP, (ctx) => {
      ctx.skip('probe');
    });
    VITEST_REGISTER.it(PROBE_TIMER, async () => {
      // Registered before the first await, so it fires when vitest decides the
      // task is over — before the mark if the body was not awaited.
      onTestFinished(() => {
        probe.markedAtFinish = probe.marked;
      });
      await sleep(5);
      probe.marked = true;
    });
  });
} catch (error) {
  probe.registrationError = error;
}

describe('(v) the default register hands vitest the body to await, with the real ctx', () => {
  it('the skip probe skipped with its note, and the timer probe passed only after its mark', (ctx) => {
    expect(probe.registrationError).toBeNull();
    const tasks = suiteTasks(ctx.task.file as unknown as TaskNode, PROBE_SUITE);
    expect(tasks).not.toBeNull();
    expect(
      (tasks as TaskNode[]).map((task) => ({
        name: task.name,
        state: task.result?.state ?? 'no result',
        note: task.result?.note,
      }))
    ).toEqual([
      { name: PROBE_SKIP, state: 'skip', note: 'probe' },
      { name: PROBE_TIMER, state: 'pass', note: undefined },
    ]);
    expect(probe.marked).toBe(true);
    expect(probe.markedAtFinish).toBe(true);
  });
});

// (vi) The default argument itself. Every path above either hands
// defineTableTest a register or reads VITEST_REGISTER on its own, so none of
// them sees what defineTableTest falls back to when given none. A default that
// is some other object over vitest's own `it` — one that drops the ctx, or hands
// a skip that does nothing — would still register and pass the rows. So the
// spy sits on VITEST_REGISTER.it while the mouth's suite is collected, and the
// names it was called with must be exactly the handle's itNames.
//
// vitest runs a describe's body after the enclosing body returns, so the
// mouth's `register.it` calls happen when its suite is collected, after
// defineTableTest has returned. The spy is therefore read and restored in the
// next sibling describe's body (collected right after the mouth's suite), in a
// finally; a defineTableTest that throws restores it at once.
describe('(vi) with no register given, the mouth registers through VITEST_REGISTER.it', () => {
  const itSpy = vi.spyOn(VITEST_REGISTER, 'it');
  const seen: { registrationError: unknown; names: unknown[] | null; restored: boolean } = {
    registrationError: null,
    names: null,
    restored: false,
  };
  let handle: ReturnType<typeof defineTableTest> | null = null;
  try {
    handle = defineTableTest({
      name: 'default register: through VITEST_REGISTER.it',
      axes: PASS_THROUGH_AXES,
      exclude: PASS_THROUGH_EXCLUDE,
      oracle: fixtureOracle,
      run: (row) => fixtureOracle(row),
    });
  } catch (error) {
    seen.registrationError = error;
    itSpy.mockRestore();
  }

  describe('read and restore the spy', () => {
    try {
      seen.names = itSpy.mock.calls.map((call) => call[0]);
    } finally {
      itSpy.mockRestore();
      seen.restored = !vi.isMockFunction(VITEST_REGISTER.it);
    }

    it('the spy saw exactly the row its and the vacuity it, in order, and was restored', () => {
      expect(seen.registrationError).toBeNull();
      expect(handle).not.toBeNull();
      expect(seen.names).toEqual((handle as NonNullable<typeof handle>).itNames);
      expect(seen.restored).toBe(true);
    });
  });
});
