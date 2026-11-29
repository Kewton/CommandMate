/**
 * useSessionsDefaultFilter (Issue #4442): within one tab, a read of the /sessions
 * default made after this tab's own save sees that save's result (K8-I2).
 *
 * The rows are built from the axes (T1): the axis values are listed once, every row is
 * one point of their product, and the rows left out are a predicate with a reason. The
 * expected answer of a row comes from `referenceA`, a small model of the server written
 * from the invariants alone (T2: it never calls the hook or reads its source).
 * `checkAxesMatter` (T3) and `checkNotFlat` (T5) are checked on the table, and are shown
 * to go red on a broken table (their positive controls). Every reply is a deferred the
 * test answers in the order the row asks, and the order the replies were made in is
 * recorded and asserted (T4). The rows with nothing saved are the control: no PUT is
 * made and the GET's value is what the page shows, as before (N0).
 *
 * Invariants (brief-4442-1 §3):
 * - K8-I2: a read made after this tab's own write sees the write's result (the last
 *   successful write, or a newer value on the server).
 * - I3: a failed save's value is never taken.
 *
 * Out of scope (K8 Q1 (b)): telling another tab's write apart from ours. A value written
 * by someone else is only used where the tab can tell its order (the rows of
 * `EXCLUSIONS_A` say where it cannot).
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useState } from 'react';
import type { SessionsFilterCondition } from '@/types/sessions-default-filter';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** T4: every call and every answer, in the order they happened. */
const log: string[] = [];
const getCalls: Array<Deferred<unknown>> = [];
const putCalls: Array<{ body: SessionsFilterCondition; d: Deferred<unknown> }> = [];

vi.mock('@/lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-client')>();
  return {
    ...actual,
    sessionsApi: {
      ...actual.sessionsApi,
      getDefaultFilter: vi.fn(() => {
        const d = deferred<unknown>();
        getCalls.push(d);
        log.push(`get#${getCalls.length} sent`);
        return d.promise;
      }),
      putDefaultFilter: vi.fn((body: SessionsFilterCondition) => {
        const d = deferred<unknown>();
        putCalls.push({ body, d });
        log.push(`put#${putCalls.length} sent`);
        return d.promise;
      }),
    },
  };
});

import { ApiError } from '@/lib/api-client';
import {
  useSessionsDefaultFilter,
  resetSessionsDefaultFilterSaveQueueForTests,
  type SessionsRolesReadiness,
} from '@/hooks/useSessionsDefaultFilter';

const EMPTY: SessionsFilterCondition = { branchPattern: '', roleIds: [], includeNoRole: false, includeAmbiguous: false };
const cond = (over: Partial<SessionsFilterCondition>): SessionsFilterCondition => ({ ...EMPTY, ...over });
const configured = (filter: SessionsFilterCondition) => ({ success: true, filter, configured: true });
const notConfigured = () => ({ success: true, filter: EMPTY, configured: false });

interface Props {
  rolesReadiness: SessionsRolesReadiness;
  existingRoleIds: readonly string[] | null;
}

function setup(initial: Props) {
  const applied: SessionsFilterCondition[] = [];
  const hook = renderHook(
    (props: Props) => {
      const [current, setCurrent] = useState<SessionsFilterCondition>(EMPTY);
      const df = useSessionsDefaultFilter({
        current,
        existingRoleIds: props.existingRoleIds,
        rolesReadiness: props.rolesReadiness,
        apply: (c) => {
          applied.push(c);
          setCurrent(c);
        },
      });
      const userSets = (c: SessionsFilterCondition) => {
        df.noteUserChange();
        setCurrent(c);
      };
      return { current, df, userSets };
    },
    { initialProps: initial }
  );
  return { ...hook, applied };
}

beforeEach(() => {
  log.length = 0;
  getCalls.length = 0;
  putCalls.length = 0;
});
afterEach(() => {
  cleanup();
  resetSessionsDefaultFilterSaveQueueForTests();
});

// ============================================================================
// The table helpers (T1 / T3 / T5). Small and local on purpose (#4664 makes the shared one).
// ============================================================================

type Axes = Record<string, readonly (string | number)[]>;
type RowOf<A extends Axes> = { [K in keyof A]: A[K][number] };
interface Exclusion<R> {
  when: (row: R) => boolean;
  reason: string;
}

function rowName<A extends Axes>(axes: A, row: RowOf<A>): string {
  return Object.keys(axes)
    .map((k) => `${k}=${String(row[k])}`)
    .join(' ');
}

/** T1: every point of the product of the axes, less the excluded ones. */
function buildTable<A extends Axes>(axes: A, exclusions: readonly Exclusion<RowOf<A>>[]) {
  let all: Array<Record<string, string | number>> = [{}];
  for (const [k, values] of Object.entries(axes)) {
    all = all.flatMap((partial) => values.map((v) => ({ ...partial, [k]: v })));
  }
  const product = all as Array<RowOf<A>>;
  const rows = product.filter((r) => !exclusions.some((x) => x.when(r)));
  return {
    product,
    rows,
    named: rows.map((row) => ({ name: rowName(axes, row), row })),
    unusedExclusions: exclusions.filter((x) => !product.some((r) => x.when(r))).map((x) => x.reason),
  };
}

function productSize(axes: Axes): number {
  return Object.values(axes).reduce((n, v) => n * v.length, 1);
}

/**
 * T3: replacing one axis value with that axis' neutral value changes the reference's
 * answer in at least one row of the table — unless the axis is declared to be one the
 * answer must not depend on, and then it must not change in any row.
 */
function checkAxesMatter<A extends Axes, O>(
  axes: A,
  rows: readonly RowOf<A>[],
  neutral: RowOf<A>,
  reference: (row: RowOf<A>) => O,
  declaredSame: Partial<Record<keyof A, string>>
): string[] {
  const problems: string[] = [];
  const byName = new Map(rows.map((r) => [rowName(axes, r), r] as const));
  for (const axis of Object.keys(axes) as Array<keyof A & string>) {
    for (const value of axes[axis]) {
      if (value === neutral[axis]) continue;
      const pairs = rows
        .filter((r) => r[axis] === value)
        .map((r) => [r, byName.get(rowName(axes, { ...r, [axis]: neutral[axis] }))] as const)
        .filter((p): p is readonly [RowOf<A>, RowOf<A>] => p[1] !== undefined);
      const changes = pairs.some(([r, n]) => JSON.stringify(reference(r)) !== JSON.stringify(reference(n)));
      const same = declaredSame[axis];
      if (pairs.length === 0) problems.push(`${axis}=${String(value)}: no row to compare with ${String(neutral[axis])}`);
      else if (same === undefined && !changes) problems.push(`${axis}=${String(value)} does not change the answer`);
      else if (same !== undefined && changes) problems.push(`${axis}=${String(value)} is declared the same (${same}) but changes the answer`);
    }
  }
  return problems;
}

/** T5: an observation that is the same in every row proves nothing. */
function checkNotFlat(observations: readonly unknown[]): string[] {
  return new Set(observations.map((o) => JSON.stringify(o))).size > 1 ? [] : ['every row observes the same'];
}

// ============================================================================
// (a) #4442: the read on coming back, against the earlier visit's saves
// ============================================================================

const AXES_A = {
  /** How many saves the earlier visit made (2 = the second clicked while the first was out). */
  saves: [0, 1, 2] as const satisfies readonly number[],
  /** How the last save of the earlier visit ended (with 2 saves, the first one succeeds). */
  result: ['ok', '500', '400'] as const satisfies readonly string[],
  /** When the page was left: before the PUTs answered, or after all of them did. */
  leave: ['before-answer', 'after-answer'] as const satisfies readonly string[],
  /** Which answers first on coming back: the GET of the new visit or the earlier visit's PUTs. */
  order: ['get-first', 'put-first'] as const satisfies readonly string[],
  /**
   * What the GET answers: `server` = what the server holds when it handles the GET (the old
   * default D, or what was written before); `E` = someone else wrote E just before the GET
   * was handled.
   */
  get: ['server', 'E'] as const satisfies readonly string[],
} as const;
type RowA = RowOf<typeof AXES_A>;

const EXCLUSIONS_A: readonly Exclusion<RowA>[] = [
  {
    when: (r) => r.saves === 0 && (r.result !== 'ok' || r.leave !== 'before-answer' || r.order !== 'get-first'),
    reason: 'nothing was saved: result, leave and order have nothing to act on (one row of them is kept)',
  },
  {
    when: (r) => r.saves > 0 && r.leave === 'after-answer' && r.order === 'get-first',
    reason: 'left after the PUTs answered: they answered before the next GET was even sent',
  },
  {
    when: (r) => r.saves > 0 && r.leave === 'before-answer' && r.order === 'put-first' && r.get === 'E',
    reason: 'E written after our PUT answered but before the GET: the tab cannot tell that order (another tab is K8 Q1 (b), out of scope)',
  },
];

const TABLE_A = buildTable(AXES_A, EXCLUSIONS_A);

/** The values each save of the earlier visit sends: A1, then A2. */
const saveValues = (r: RowA): string[] => ['A1', 'A2'].slice(0, r.saves);
/** Whether save i (0-based) succeeds: the last one ends as `result`, an earlier one succeeds. */
const saveSucceeds = (r: RowA, i: number): boolean => (i === r.saves - 1 ? r.result === 'ok' : true);

/**
 * T2: the reference, from K8-I2 and I3 only. The server starts on D and handles, in the
 * row's order, our writes (a failed one writes nothing — I3), someone else's E, and the
 * GET. Every write of ours was sent before the read, so by K8-I2 the page shows what the
 * server holds once all of them are handled — no write comes after the read in these rows.
 */
interface ObservationA {
  defaults: string | null;
  hasDefault: boolean;
  differs: boolean;
  firstApplied: string | null;
  applyCount: number;
  saved: boolean;
  puts: number;
  gets: number;
}

function referenceA(r: RowA): ObservationA {
  type Step = { kind: 'own'; value: string; ok: boolean } | { kind: 'other' } | { kind: 'read' };
  const own: Step[] = saveValues(r).map((value, i) => ({ kind: 'own', value, ok: saveSucceeds(r, i) }));
  const other: Step[] = r.get === 'E' ? [{ kind: 'other' }] : [];
  const read: Step[] = [{ kind: 'read' }];
  const steps =
    r.leave === 'after-answer' || r.order === 'put-first' ? [...own, ...other, ...read] : [...other, ...read, ...own];
  let server = 'D';
  for (const s of steps) {
    if (s.kind === 'own' && s.ok) server = s.value;
    if (s.kind === 'other') server = 'E';
  }
  return {
    defaults: server,
    hasDefault: true,
    differs: false,
    firstApplied: server,
    applyCount: 1,
    saved: false,
    puts: r.saves,
    gets: 2,
  };
}

const NEUTRAL_A: RowA = { saves: 0, result: 'ok', leave: 'after-answer', order: 'put-first', get: 'server' };
const SAME_A: Partial<Record<keyof typeof AXES_A, string>> = {
  leave: 'K8-I2: leaving before or after the answer must not change what the next visit shows',
  order: 'K8-I2: whichever of the GET and the PUT answers first, the read sees the write',
};

/** Plays one row on the hook and returns what the new visit shows, with the reply log. */
async function playA(r: RowA): Promise<{ observed: ObservationA; getValue: string }> {
  const roles: Props = { rolesReadiness: 'ready', existingRoleIds: [] };
  let server = 'D';
  let putsAnswered = 0;
  const answerPuts = async () => {
    // A held-back PUT is sent only once the one before it answered, so answer until none is left.
    while (putsAnswered < putCalls.length) {
      const i = putsAnswered++;
      const call = putCalls[i];
      if (saveSucceeds(r, i)) {
        server = call.body.branchPattern;
        log.push(`put#${i + 1} answered ok`);
        await act(async () => call.d.resolve(configured(call.body)));
      } else {
        log.push(`put#${i + 1} answered ${r.result}`);
        const error = r.result === '400' ? new ApiError('invalid', 400) : new ApiError('server error', 500);
        await act(async () => call.d.reject(error));
      }
    }
  };
  let getValue = '';
  const answerGet = async (index: number) => {
    if (r.get === 'E') server = 'E';
    getValue = server;
    log.push(`get#${index + 1} answered ${server}`);
    await act(async () => getCalls[index].resolve(configured(cond({ branchPattern: getValue }))));
  };

  // The earlier visit: D is the default; the saves are clicked one after another.
  const first = setup(roles);
  await answerGet(0);
  for (const value of saveValues(r)) {
    act(() => first.result.current.userSets(cond({ branchPattern: value })));
    act(() => void first.result.current.df.saveAsDefault());
  }
  if (r.leave === 'after-answer') await answerPuts();
  first.unmount();

  // Coming back.
  const second = setup(roles);
  if (r.order === 'get-first') {
    await answerGet(1);
    await answerPuts();
  } else {
    await answerPuts();
    await answerGet(1);
  }
  const df = second.result.current.df;
  return {
    getValue,
    observed: {
      defaults: df.defaults?.branchPattern ?? null,
      hasDefault: df.hasDefault,
      differs: df.differs,
      firstApplied: second.applied[0]?.branchPattern ?? null,
      applyCount: second.applied.length,
      saved: df.saved,
      puts: putCalls.length,
      gets: getCalls.length,
    },
  };
}

/** T4: the replies were made in the row's order (the deferreds were really what answered). */
function expectReplyOrder(r: RowA) {
  const at = (entry: string) => {
    const i = log.findIndex((l) => l.startsWith(entry));
    expect(i, `${entry} in ${JSON.stringify(log)}`).toBeGreaterThanOrEqual(0);
    return i;
  };
  expect(getCalls).toHaveLength(2);
  expect(putCalls).toHaveLength(r.saves);
  expect(putCalls.map((c) => c.body.branchPattern)).toEqual(saveValues(r));
  const get2Sent = at('get#2 sent');
  const get2Answered = at('get#2 answered');
  for (let i = 1; i <= r.saves; i++) {
    const answered = at(`put#${i} answered`);
    if (r.leave === 'after-answer') expect(answered).toBeLessThan(get2Sent);
    else expect(answered).toBeGreaterThan(get2Sent);
    if (r.order === 'get-first' && r.leave === 'before-answer') expect(answered).toBeGreaterThan(get2Answered);
    else expect(answered).toBeLessThan(get2Answered);
  }
  // I3': the second PUT went out only after the first answered.
  if (r.saves === 2) expect(at('put#2 sent')).toBeGreaterThan(at('put#1 answered'));
}

describe('[#4442] the table of the read on coming back (T1)', () => {
  it('has one row per point of the product, less the exclusions, with unique names', () => {
    const excluded = TABLE_A.product.filter((r) => EXCLUSIONS_A.some((x) => x.when(r))).length;
    expect(TABLE_A.product).toHaveLength(productSize(AXES_A));
    expect(TABLE_A.rows).toHaveLength(productSize(AXES_A) - excluded);
    expect(TABLE_A.rows).toHaveLength(32);
    expect(new Set(TABLE_A.named.map((n) => n.name)).size).toBe(TABLE_A.rows.length);
    expect(TABLE_A.unusedExclusions).toEqual([]);
  });

  it('T3: every axis value changes the reference answer, or is declared not to and does not', () => {
    expect(checkAxesMatter(AXES_A, TABLE_A.rows, NEUTRAL_A, referenceA, SAME_A)).toEqual([]);
  });

  it('T5: the reference answers are not the same in every row', () => {
    expect(checkNotFlat(TABLE_A.rows.map(referenceA))).toEqual([]);
  });
});

describe('[#4442] coming back to /sessions sees the earlier visit\'s save (K8-I2)', () => {
  const observed: ObservationA[] = [];

  for (const { name, row } of TABLE_A.named) {
    it(name, async () => {
      const { observed: o, getValue } = await playA(row);
      observed.push(o);
      expectReplyOrder(row);
      if (row.saves === 0) {
        // N0: the control really is "nothing in the queue" — no PUT, and the GET's value is taken.
        expect(putCalls).toHaveLength(0);
        expect(o.defaults).toBe(getValue);
      }
      expect(o).toEqual(referenceA(row));
    });
  }

  it('T5: the observations differ between rows (the table is not blind)', () => {
    expect(observed).toHaveLength(TABLE_A.rows.length);
    expect(checkNotFlat(observed)).toEqual([]);
  });
});

// ============================================================================
// (c) The checks themselves go red on a broken table (their positive controls)
// ============================================================================

describe('[#4442] the table checks catch a broken table', () => {
  it('T1: a duplicate name or a dead exclusion is seen', () => {
    const axes = { a: ['x', 'y'] as const, b: [1] as const };
    const t = buildTable(axes, [{ when: (r) => r.a === ('z' as string), reason: 'never matches' }]);
    expect(t.unusedExclusions).toEqual(['never matches']);
    const dup = [...t.named, t.named[0]];
    expect(new Set(dup.map((n) => n.name)).size).not.toBe(dup.length);
  });

  it('T3: a reference that ignores an axis, or an axis declared the same that is not, is reported', () => {
    const ignoresSaves = (r: RowA) => referenceA({ ...r, saves: 0 });
    expect(checkAxesMatter(AXES_A, TABLE_A.rows, NEUTRAL_A, ignoresSaves, SAME_A)).toEqual(
      expect.arrayContaining(['saves=1 does not change the answer', 'saves=2 does not change the answer'])
    );
    const wrongSame = checkAxesMatter(AXES_A, TABLE_A.rows, NEUTRAL_A, referenceA, { ...SAME_A, get: 'claimed' });
    expect(wrongSame).toEqual(['get=E is declared the same (claimed) but changes the answer']);
  });

  it('T5: observations that are all the same are reported', () => {
    expect(checkNotFlat(TABLE_A.rows.map(() => referenceA(NEUTRAL_A)))).toEqual(['every row observes the same']);
  });
});

// ============================================================================
// (b) #4443: the deleted-role notice and the default once the roles cannot be read
// ============================================================================

type RolesState = { readiness: SessionsRolesReadiness; ids: readonly string[] | null };
const L: RolesState = { readiness: 'loading', ids: null };
const ready = (...ids: string[]): RolesState => ({ readiness: 'ready', ids });
const unavailable = (ids: readonly string[] | null): RolesState => ({ readiness: 'unavailable', ids });

/** The role states the page passes, in order (the page starts on `loading`). */
const ROLE_SEQUENCES = {
  'loading>ready[A]': [L, ready('A')],
  'loading>ready[A]>ready[A,B]': [L, ready('A'), ready('A', 'B')],
  // #4443: the list now shows B, but the instance roles could not be read.
  'loading>ready[A]>unavailable[A,B]': [L, ready('A'), unavailable(['A', 'B'])],
  'loading>ready[A,B]>unavailable(null)': [L, ready('A', 'B'), unavailable(null)],
  'loading>unavailable(null)': [L, unavailable(null)],
  'loading>ready[A]>loading[A,B]': [L, ready('A'), { readiness: 'loading', ids: ['A', 'B'] }],
} as const satisfies Record<string, readonly RolesState[]>;

const AXES_B = {
  roles: Object.keys(ROLE_SEQUENCES) as Array<keyof typeof ROLE_SEQUENCES>,
  /** The role the user picks last (the page's condition is `branch x` + this role). */
  pick: ['A', 'B', 'C'] as const satisfies readonly string[],
  /** The saved default: none, or `branch x` + role B. */
  stored: ['none', 'x+B'] as const satisfies readonly string[],
} as const;
type RowB = RowOf<typeof AXES_B>;
const EXCLUSIONS_B: readonly Exclusion<RowB>[] = [];
const TABLE_B = buildTable(AXES_B, EXCLUSIONS_B);

const storedOf = (r: RowB): SessionsFilterCondition | null =>
  r.stored === 'none' ? null : cond({ branchPattern: 'x', roleIds: ['B'] });
const pickedOf = (r: RowB): SessionsFilterCondition => cond({ branchPattern: 'x', roleIds: [r.pick] });

/**
 * T2: the reference, from I2 (extended by #4443) / I5 / I6 / I8 only.
 * - Only a list read now (`ready`) says a role does not exist. While roles cannot be
 *   read, a role on the list the page still shows, or on the last list that was read,
 *   is not deleted; nothing is reported as deleted.
 * - The notice is the current condition's ids (and the default's while the page shows
 *   it) missing from the list read now.
 */
function referenceB(r: RowB) {
  const seq: readonly RolesState[] = ROLE_SEQUENCES[r.roles];
  const last = seq[seq.length - 1];
  const lastRead = [...seq].reverse().find((s) => s.readiness === 'ready')?.ids ?? null;
  const readNow = last.readiness === 'ready' ? last.ids : null;
  const notDeleted = readNow ?? (lastRead ? [...lastRead, ...(last.ids ?? [])] : null);
  const s = storedOf(r);
  let defaults: SessionsFilterCondition | null = s;
  if (s && notDeleted) {
    const kept = s.roleIds.filter((id) => notDeleted.includes(id));
    const nothingLeft = kept.length === 0 && s.branchPattern.trim() === '' && !s.includeNoRole && !s.includeAmbiguous;
    defaults = { ...s, roleIds: kept.length < s.roleIds.length && nothingLeft ? [...s.roleIds] : kept };
  }
  const current = pickedOf(r);
  const base = defaults ?? EMPTY;
  const differs =
    current.branchPattern !== base.branchPattern ||
    current.includeNoRole !== base.includeNoRole ||
    current.includeAmbiguous !== base.includeAmbiguous ||
    [...current.roleIds].sort().join() !== [...new Set(base.roleIds)].sort().join();
  const notice = new Set<string>();
  if (readNow) {
    for (const id of current.roleIds) if (!readNow.includes(id)) notice.add(id);
    if (s && !differs) for (const id of s.roleIds) if (!readNow.includes(id)) notice.add(id);
  }
  return { dropped: [...notice].sort(), defaults: defaults && { ...defaults, roleIds: [...defaults.roleIds].sort() }, differs };
}
type ObservationB = ReturnType<typeof referenceB>;

const NEUTRAL_B: RowB = { roles: 'loading>ready[A]', pick: 'A', stored: 'none' };

async function playB(r: RowB): Promise<{ observed: ObservationB; hasDefault: boolean; applied: number }> {
  const seq: readonly RolesState[] = ROLE_SEQUENCES[r.roles];
  const toProps = (s: RolesState): Props => ({ rolesReadiness: s.readiness, existingRoleIds: s.ids });
  const { result, rerender, applied } = setup(toProps(seq[0]));
  const s = storedOf(r);
  await act(async () => getCalls[0].resolve(s ? configured(s) : notConfigured()));
  for (const state of seq.slice(1)) await act(async () => rerender(toProps(state)));
  act(() => result.current.userSets(pickedOf(r)));
  const df = result.current.df;
  return {
    hasDefault: df.hasDefault,
    applied: applied.length,
    observed: {
      dropped: [...df.droppedRoleIds].sort(),
      defaults: df.defaults && { ...df.defaults, roleIds: [...df.defaults.roleIds].sort() },
      differs: df.differs,
    },
  };
}

describe('[#4443] the table of the notice once roles cannot be read (T1)', () => {
  it('has one row per point of the product, with unique names', () => {
    expect(TABLE_B.rows).toHaveLength(productSize(AXES_B) - 0);
    expect(TABLE_B.rows).toHaveLength(36);
    expect(new Set(TABLE_B.named.map((n) => n.name)).size).toBe(TABLE_B.rows.length);
  });

  it('T3: every axis value changes the reference answer', () => {
    expect(checkAxesMatter(AXES_B, TABLE_B.rows, NEUTRAL_B, referenceB, {})).toEqual([]);
  });

  it('T5: the reference answers are not the same in every row', () => {
    expect(checkNotFlat(TABLE_B.rows.map(referenceB))).toEqual([]);
  });
});

describe('[#4443] a role is not reported deleted from a list that was not read now (I2)', () => {
  const observed: ObservationB[] = [];

  for (const { name, row } of TABLE_B.named) {
    it(name, async () => {
      const { observed: o, hasDefault, applied } = await playB(row);
      observed.push(o);
      // T4: the one GET was answered and taken: a default is known exactly when one was saved,
      // and it was applied once (when the roles settled) — or not at all when none was saved (N0).
      expect(getCalls).toHaveLength(1);
      expect(hasDefault).toBe(row.stored !== 'none');
      expect(applied).toBe(row.stored === 'none' ? 0 : 1);
      if (row.stored === 'none') expect(o.defaults).toBeNull();
      expect(o).toEqual(referenceB(row));
    });
  }

  it('T5: the observations differ between rows (the table is not blind)', () => {
    expect(observed).toHaveLength(TABLE_B.rows.length);
    expect(checkNotFlat(observed)).toEqual([]);
  });
});
