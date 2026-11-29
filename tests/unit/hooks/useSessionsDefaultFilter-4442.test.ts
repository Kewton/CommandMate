/**
 * useSessionsDefaultFilter (Issue #4442, with #4443): within one tab, a read of the
 * /sessions default made after this tab's own save sees that save's result (K8-I2), and
 * a role is never reported deleted from a list that was not read now (I2).
 *
 * The rows are built from the axes (T1): the axis values are listed once, every row is
 * one point of their product, and the rows left out are a predicate with a reason. The
 * expected answer of a row comes from a reference written from the invariants alone (T2:
 * it never calls the hook or reads its source). `checkAxesMatter` (T3), `checkEquivalent`
 * and `checkNotFlat` (T5) are checked on the tables, and are shown to go red on a broken
 * table (their positive controls). Every reply is a deferred the test answers in the order
 * the row asks, and the order is recorded and asserted (T4). The rows with nothing saved
 * are the control: no PUT is made and the GET's value is what the page shows (N0).
 *
 * The server model keeps apart the order the server handles the GET and the PUTs in and
 * the order their answers arrive in (T6): a GET the server handled before our PUT (so it
 * says D) may still answer after the PUT's answer. Every value the invariants speak of is
 * observed, the conditions `apply` was called with included, recorded before the user's
 * own change overwrites them (T7).
 *
 * Invariants (brief-4442-1 §3):
 * - K8-I2: a read made after this tab's own write sees the write's result (the last
 *   successful write, or a newer value on the server).
 * - I3: a failed save's value is never taken.
 * - I2 (#4443): only a list read now says a role does not exist.
 *
 * Out of scope (K8 Q1 (b)): telling another tab's write apart from ours. Where the tab
 * cannot tell whether someone else's E came after our write (`ambiguousA`), the row only
 * asserts "our write or the newer E — never D, never a failed value".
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

/** T4: every call, every handling by the model server and every answer, in order. */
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
const copyCond = (c: SessionsFilterCondition): SessionsFilterCondition => ({ ...c, roleIds: [...c.roleIds] });
const sortedRoles = (c: SessionsFilterCondition): SessionsFilterCondition => ({ ...c, roleIds: [...c.roleIds].sort() });

interface Props {
  rolesReadiness: SessionsRolesReadiness;
  existingRoleIds: readonly string[] | null;
}

function setup(initial: Props) {
  /** T7: what `apply` was called with, copied at the call (before anything overwrites it). */
  const applied: SessionsFilterCondition[] = [];
  const hook = renderHook(
    (props: Props) => {
      const [current, setCurrent] = useState<SessionsFilterCondition>(EMPTY);
      const df = useSessionsDefaultFilter({
        current,
        existingRoleIds: props.existingRoleIds,
        rolesReadiness: props.rolesReadiness,
        apply: (c) => {
          applied.push(copyCond(c));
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

/** T1: every point of the product of the axes, less the excluded ones; names checked. */
function buildTable<A extends Axes>(axes: A, exclusions: readonly Exclusion<RowOf<A>>[]) {
  let all: Array<Record<string, string | number>> = [{}];
  for (const [k, values] of Object.entries(axes)) {
    all = all.flatMap((partial) => values.map((v) => ({ ...partial, [k]: v })));
  }
  const product = all as Array<RowOf<A>>;
  const rows = product.filter((r) => !exclusions.some((x) => x.when(r)));
  const named = rows.map((row) => ({ name: rowName(axes, row), row }));
  const seen = new Set<string>();
  const duplicateNames = named.map((n) => n.name).filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
  return {
    product,
    rows,
    named,
    excludedCount: product.length - rows.length,
    duplicateNames,
    unusedExclusions: exclusions.filter((x) => !product.some((r) => x.when(r))).map((x) => x.reason),
  };
}

function productSize(axes: Axes): number {
  return Object.values(axes).reduce((n, v) => n * v.length, 1);
}

/**
 * An axis (or one value of it) the answer must not depend on — within `within` only,
 * when given. The reason says why.
 */
interface SameDeclaration<R> {
  axis: string;
  value?: string | number;
  reason: string;
  within?: (row: R) => boolean;
}

/**
 * T3: replacing one axis value with that axis' neutral value changes the reference's
 * answer in at least one row of the table — unless it is declared the same, and then it
 * changes in no pair of rows inside the declaration's scope (and there is such a pair).
 */
function checkAxesMatter<A extends Axes, O>(
  axes: A,
  rows: readonly RowOf<A>[],
  neutral: RowOf<A>,
  reference: (row: RowOf<A>) => O,
  declaredSame: readonly SameDeclaration<RowOf<A>>[]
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
      const differ = ([r, n]: readonly [RowOf<A>, RowOf<A>]) => JSON.stringify(reference(r)) !== JSON.stringify(reference(n));
      const same = declaredSame.find((d) => d.axis === axis && (d.value === undefined || d.value === value));
      const label = `${axis}=${String(value)}`;
      if (same === undefined) {
        if (pairs.length === 0) problems.push(`${label}: no row to compare with ${String(neutral[axis])}`);
        else if (!pairs.some(differ)) problems.push(`${label} does not change the answer`);
        continue;
      }
      const inScope = pairs.filter(([r, n]) => !same.within || (same.within(r) && same.within(n)));
      if (inScope.length === 0) problems.push(`${label}: declared the same (${same.reason}) but no pair is in its scope`);
      else if (inScope.some(differ)) problems.push(`${label} is declared the same (${same.reason}) but changes the answer`);
    }
  }
  return problems;
}

/** Two values of one axis said to give the same answer: every pair of rows really does. */
function checkEquivalent<A extends Axes, O>(
  axes: A,
  rows: readonly RowOf<A>[],
  axis: keyof A & string,
  a: string | number,
  b: string | number,
  answer: (row: RowOf<A>) => O
): string[] {
  const byName = new Map(rows.map((r) => [rowName(axes, r), r] as const));
  const pairs = rows
    .filter((r) => r[axis] === a)
    .map((r) => [r, byName.get(rowName(axes, { ...r, [axis]: b }))] as const)
    .filter((p): p is readonly [RowOf<A>, RowOf<A>] => p[1] !== undefined);
  if (pairs.length === 0) return [`${axis}: no pair of ${String(a)} and ${String(b)}`];
  return pairs
    .filter(([r, n]) => JSON.stringify(answer(r)) !== JSON.stringify(answer(n)))
    .map(([r]) => `${rowName(axes, r)}: ${String(a)} and ${String(b)} differ`);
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
  /** How the saves ended: all ok, the last one failed (500 / 400), or the first failed and the last succeeded. */
  result: ['ok', 'last-500', 'last-400', 'first-500'] as const satisfies readonly string[],
  /** When the page was left: before any PUT answered, after PUT#1's answer and before PUT#2's, or after all. */
  leave: ['before-any', 'between', 'after-all'] as const satisfies readonly string[],
  /** T6: the order the server handles the new visit's GET in, against the PUTs still out (between = after PUT#1, before PUT#2). */
  serverOrder: ['get-before-puts', 'get-between-puts', 'get-after-puts'] as const satisfies readonly string[],
  /** T6: the order the answers arrive in, against the PUTs still out. */
  delivery: ['get-answer-first', 'put-answer-first'] as const satisfies readonly string[],
  /** What else the server saw: nothing, or someone else wrote E just before it handled the GET. */
  get: ['server', 'E'] as const satisfies readonly string[],
} as const;
type RowA = RowOf<typeof AXES_A>;

/** The saves (0-based) that answered before the page was left; the rest are still out. */
const answeredBeforeLeaving = (r: RowA): number[] =>
  r.leave === 'after-all' ? [0, 1].slice(0, r.saves) : r.leave === 'between' ? [0] : [];
const stillOut = (r: RowA): number[] => [0, 1].slice(0, r.saves).filter((i) => !answeredBeforeLeaving(r).includes(i));
/** How many of the PUTs still out the server handles before the GET. */
const handledBeforeGet = (r: RowA): number =>
  r.serverOrder === 'get-before-puts' ? 0 : r.serverOrder === 'get-between-puts' ? 1 : stillOut(r).length;

const EXCLUSIONS_A: readonly Exclusion<RowA>[] = [
  {
    when: (r) =>
      r.saves === 0 &&
      (r.result !== 'ok' || r.leave !== 'after-all' || r.serverOrder !== 'get-after-puts' || r.delivery !== 'put-answer-first'),
    reason: 'nothing was saved: result, leave and the orders have nothing to act on (one row of them is kept)',
  },
  {
    when: (r) => r.saves === 1 && r.result === 'first-500',
    reason: 'one save is both the first and the last: "first fails, last succeeds" needs two',
  },
  {
    when: (r) => r.saves === 1 && r.leave === 'between',
    reason: '"between PUT#1 and PUT#2" needs two saves',
  },
  {
    when: (r) =>
      r.saves > 0 && stillOut(r).length === 0 && (r.serverOrder !== 'get-after-puts' || r.delivery !== 'put-answer-first'),
    reason: 'every PUT answered before the next GET was sent: the server handled them first and their answers came first',
  },
  {
    when: (r) => r.serverOrder === 'get-between-puts' && stillOut(r).length !== 2,
    reason: '"between PUT#1 and PUT#2" on the server needs both PUTs still out',
  },
  {
    when: (r) => r.delivery === 'get-answer-first' && handledBeforeGet(r) === 2,
    reason: 'PUT#2 goes out only after PUT#1 answered, so a GET handled after PUT#2 cannot answer before PUT#1 did',
  },
];

const TABLE_A = buildTable(AXES_A, EXCLUSIONS_A);
/** Rows left: the product (432) less the excluded ones (320), fixed so a change of the exclusions shows. */
const ROWS_A = 112;

/** The values each save of the earlier visit sends: A1, then A2. */
const saveValues = (r: RowA): string[] => ['A1', 'A2'].slice(0, r.saves);
const saveSucceeds = (r: RowA, i: number): boolean =>
  r.result === 'ok' ? true : r.result === 'first-500' ? i !== 0 : i !== r.saves - 1;
const failureOf = (r: RowA): ApiError =>
  r.result === 'last-400' ? new ApiError('invalid', 400) : new ApiError('server error', 500);

interface ObservationA {
  applied: SessionsFilterCondition[];
  defaults: string | null;
  hasDefault: boolean;
  differs: boolean;
  saved: boolean;
  puts: number;
  gets: number;
}

/**
 * T2: the reference, from K8-I2 and I3 only. The server starts on D and handles, in the
 * row's server order, our writes (a failed one writes nothing — I3), someone else's E and
 * the GET. Every write of ours was sent before the read, so by K8-I2 the page shows what
 * the server holds once all of them are handled — whatever order the answers arrive in.
 */
function referenceA(r: RowA): ObservationA {
  type Step = { kind: 'own'; i: number } | { kind: 'other' } | { kind: 'read' };
  const own = (i: number): Step => ({ kind: 'own', i });
  const other: Step[] = r.get === 'E' ? [{ kind: 'other' }] : [];
  const read: Step = { kind: 'read' };
  const out = stillOut(r).map(own);
  const k = handledBeforeGet(r);
  const steps: Step[] = [...answeredBeforeLeaving(r).map(own), ...out.slice(0, k), ...other, read, ...out.slice(k)];
  let server = 'D';
  /** Our last success among the PUTs still out that the server handled before E. */
  let ownBeforeE: string | null = null;
  let lastOutSuccess: string | null = null;
  for (const s of steps) {
    if (s.kind === 'own' && saveSucceeds(r, s.i)) {
      server = saveValues(r)[s.i];
      if (stillOut(r).includes(s.i)) lastOutSuccess = server;
    }
    if (s.kind === 'other') {
      server = 'E';
      ownBeforeE = lastOutSuccess;
    }
  }
  // Out of scope (K8 Q1 (b)): E came after a write of ours that answered after the GET went
  // out — the tab cannot order them. Either our write or the newer E; never D, never a failure.
  if (server === 'E' && ownBeforeE !== null) server = [ownBeforeE, 'E'].sort().join('|');
  return {
    applied: [cond({ branchPattern: server })],
    defaults: server,
    hasDefault: true,
    differs: false,
    saved: false,
    puts: r.saves,
    gets: 2,
  };
}

const NEUTRAL_A: RowA = {
  saves: 0,
  result: 'ok',
  leave: 'after-all',
  serverOrder: 'get-after-puts',
  delivery: 'put-answer-first',
  get: 'server',
};
const SAME_A: readonly SameDeclaration<RowA>[] = [
  {
    axis: 'leave',
    reason: 'K8-I2: where the server handled our writes before the read and nobody else wrote, leaving before or after their answers does not change what the next visit shows',
    within: (r) => r.serverOrder === 'get-after-puts' && r.get === 'server',
  },
  {
    axis: 'serverOrder',
    reason: 'K8-I2: with no other writer, the read sees our last successful write whether the server handled it before, between or after the GET',
    within: (r) => r.get === 'server',
  },
  {
    axis: 'delivery',
    reason: 'T6 / K8-I2: the order the answers arrive in does not change what the read shows',
  },
  {
    axis: 'result',
    value: 'first-500',
    reason: "I3': the last save decides; a failed earlier one is replaced by the later success",
  },
];
/** True when the reference accepts either of two values (the K8 Q1 (b) rows). */
const ambiguousA = (r: RowA): boolean => referenceA(r).defaults?.includes('|') ?? false;
/** Such a row: an observed value in the accepted set is written as the set, anything else is left to fail. */
function normalizeA(r: RowA, o: ObservationA): ObservationA {
  const accepted = referenceA(r).defaults;
  if (!ambiguousA(r) || o.defaults === null || !accepted!.split('|').includes(o.defaults)) return o;
  const shown = o.defaults;
  return {
    ...o,
    defaults: accepted,
    applied: o.applied.map((c) => (c.branchPattern === shown ? { ...c, branchPattern: accepted! } : c)),
  };
}
/** 400 and 500 are told apart only on the page that saved (its saveError), never on the next visit. */
const EQUIV_A = { axis: 'result', a: 'last-400', b: 'last-500' } as const;

/** Plays one row on the hook and returns what the new visit shows. */
async function playA(r: RowA): Promise<{ observed: ObservationA; getValue: string }> {
  const roles: Props = { rolesReadiness: 'ready', existingRoleIds: [] };
  let server = 'D';
  const putOutcome: Array<'ok' | 'failed'> = [];
  /** The model server handles PUT i (it must have been sent): a success writes its body. */
  const handlePut = (i: number) => {
    expect(putCalls[i], `put#${i + 1} sent before it is handled`).toBeDefined();
    const ok = saveSucceeds(r, i);
    if (ok) server = putCalls[i].body.branchPattern;
    putOutcome[i] = ok ? 'ok' : 'failed';
    log.push(`put#${i + 1} handled ${ok ? 'ok' : 'failed'}`);
  };
  /** The answer of a PUT the server handled arrives. */
  const deliverPut = async (i: number) => {
    const call = putCalls[i];
    log.push(`put#${i + 1} answered ${putOutcome[i]}`);
    if (putOutcome[i] === 'ok') await act(async () => call.d.resolve(configured(call.body)));
    else await act(async () => call.d.reject(failureOf(r)));
  };
  /** T6: the value of a GET is fixed when the server handles it, not when its answer arrives. */
  const getValues: string[] = [];
  const handleGet = (index: number) => {
    if (index === 1 && r.get === 'E') server = 'E';
    getValues[index] = server;
    log.push(`get#${index + 1} handled ${server}`);
  };
  const deliverGet = async (index: number) => {
    const value = getValues[index];
    log.push(`get#${index + 1} answered ${value}`);
    await act(async () => getCalls[index].resolve(configured(cond({ branchPattern: value }))));
  };

  // The earlier visit: D is the default; the saves are clicked one after another.
  const first = setup(roles);
  handleGet(0);
  await deliverGet(0);
  for (const value of saveValues(r)) {
    act(() => first.result.current.userSets(cond({ branchPattern: value })));
    act(() => void first.result.current.df.saveAsDefault());
  }
  for (const i of answeredBeforeLeaving(r)) {
    handlePut(i);
    await deliverPut(i);
  }
  first.unmount();

  // Coming back.
  const second = setup(roles);
  const out = stillOut(r);
  const k = handledBeforeGet(r);
  if (r.delivery === 'get-answer-first') {
    // The GET's answer comes before every PUT's: the ones handled before it answer after it
    // (at most one, EXCLUSIONS_A), then the rest are handled and answer.
    expect(k).toBeLessThanOrEqual(1);
    for (const i of out.slice(0, k)) handlePut(i);
    handleGet(1);
    await deliverGet(1);
    for (const i of out.slice(0, k)) await deliverPut(i);
    for (const i of out.slice(k)) {
      handlePut(i);
      await deliverPut(i);
    }
  } else {
    // Every PUT's answer comes before the GET's, whenever the server handled the GET.
    for (const i of out.slice(0, k)) {
      handlePut(i);
      await deliverPut(i);
    }
    handleGet(1);
    for (const i of out.slice(k)) {
      handlePut(i);
      await deliverPut(i);
    }
    await deliverGet(1);
  }
  const df = second.result.current.df;
  return {
    getValue: getValues[1],
    observed: {
      applied: second.applied,
      defaults: df.defaults?.branchPattern ?? null,
      hasDefault: df.hasDefault,
      differs: df.differs,
      saved: df.saved,
      puts: putCalls.length,
      gets: getCalls.length,
    },
  };
}

/** T4: the model server and the answers really went in the row's orders. */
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
  const get2Handled = at('get#2 handled');
  const get2Answered = at('get#2 answered');
  expect(get2Handled).toBeLessThan(get2Answered);
  // T6: the GET answers with what the server held when it handled it, not when the answer arrives.
  expect(log[get2Answered].replace('answered', 'handled')).toBe(log[get2Handled]);
  for (const i of answeredBeforeLeaving(r)) expect(at(`put#${i + 1} answered`)).toBeLessThan(get2Sent);
  for (const [j, i] of stillOut(r).entries()) {
    const handled = at(`put#${i + 1} handled`);
    const answered = at(`put#${i + 1} answered`);
    expect(answered).toBeGreaterThan(get2Sent);
    if (j >= handledBeforeGet(r)) expect(handled).toBeGreaterThan(get2Handled);
    else expect(handled).toBeLessThan(get2Handled);
    if (r.delivery === 'get-answer-first') expect(answered).toBeGreaterThan(get2Answered);
    else expect(answered).toBeLessThan(get2Answered);
  }
  for (let i = 0; i < r.saves; i++) {
    expect(log).toContain(`put#${i + 1} answered ${saveSucceeds(r, i) ? 'ok' : 'failed'}`);
  }
  // I3': the second PUT went out only after the first answered.
  if (r.saves === 2) expect(at('put#2 sent')).toBeGreaterThan(at('put#1 answered'));
}

describe('[#4442] the table of the read on coming back (T1)', () => {
  it('has one row per point of the product, less the exclusions, with unique names', () => {
    const excluded = TABLE_A.product.filter((r) => EXCLUSIONS_A.some((x) => x.when(r))).length;
    expect(TABLE_A.product).toHaveLength(productSize(AXES_A));
    expect(TABLE_A.rows).toHaveLength(productSize(AXES_A) - excluded);
    expect(productSize(AXES_A)).toBe(432);
    expect(TABLE_A.rows).toHaveLength(ROWS_A);
    expect(TABLE_A.rows.filter(ambiguousA).length).toBeGreaterThan(0);
    expect(TABLE_A.duplicateNames).toEqual([]);
    expect(TABLE_A.unusedExclusions).toEqual([]);
  });

  it('T3: every axis value changes the reference answer, or is declared not to (in its scope) and does not', () => {
    expect(checkAxesMatter(AXES_A, TABLE_A.rows, NEUTRAL_A, referenceA, SAME_A)).toEqual([]);
    // Why the leave / serverOrder declarations are scoped: changed together with the server
    // order, leaving changes the answer (our write after the GET vs. E after our writes).
    const together = (r: RowA) => referenceA(r).defaults;
    expect(
      together({ saves: 1, result: 'ok', leave: 'before-any', serverOrder: 'get-before-puts', delivery: 'get-answer-first', get: 'E' })
    ).toBe('A1');
    expect(together({ ...NEUTRAL_A, saves: 1, get: 'E' })).toBe('E');
  });

  it('400 and 500 are declared the same on the next visit, and are in the reference', () => {
    expect(checkEquivalent(AXES_A, TABLE_A.rows, EQUIV_A.axis, EQUIV_A.a, EQUIV_A.b, referenceA)).toEqual([]);
  });

  it('T5: the reference answers are not the same in every row', () => {
    expect(checkNotFlat(TABLE_A.rows.map(referenceA))).toEqual([]);
  });
});

describe('[#4442] coming back to /sessions sees the earlier visit\'s save (K8-I2)', () => {
  const observed = new Map<string, ObservationA>();

  for (const { name, row } of TABLE_A.named) {
    it(name, async () => {
      const { observed: o, getValue } = await playA(row);
      observed.set(name, normalizeA(row, o));
      expectReplyOrder(row);
      if (row.saves === 0) {
        // N0: the control really is "nothing in the queue" — no PUT, and the GET's value is taken.
        expect(putCalls).toHaveLength(0);
        expect(o.defaults).toBe(getValue);
      }
      if (ambiguousA(row)) {
        // K8 Q1 (b): our write or the newer E, never D and never a failed value.
        expect(['D', ...saveValues(row).filter((_, i) => !saveSucceeds(row, i))]).not.toContain(o.defaults);
      }
      expect(normalizeA(row, o)).toEqual(referenceA(row));
    });
  }

  it('T5: the observations differ between rows (the table is not blind)', () => {
    expect(observed.size).toBe(TABLE_A.rows.length);
    expect(checkNotFlat([...observed.values()])).toEqual([]);
  });

  it('400 and 500 are observed the same on the next visit, row by row', () => {
    const byRow = (r: RowA) => observed.get(rowName(AXES_A, r));
    expect(checkEquivalent(AXES_A, TABLE_A.rows, EQUIV_A.axis, EQUIV_A.a, EQUIV_A.b, byRow)).toEqual([]);
  });
});

// ============================================================================
// (c) The checks themselves go red on a broken table (their positive controls)
// ============================================================================

describe('[#4442] the table checks catch a broken table', () => {
  it('T1: buildTable reports a duplicate name and a dead exclusion', () => {
    const t = buildTable({ a: ['x', 'x', 'y'] as const, b: [1] as const }, [
      { when: (r) => r.a === ('z' as string), reason: 'never matches' },
    ]);
    expect(t.duplicateNames).toEqual(['a=x b=1']);
    expect(t.unusedExclusions).toEqual(['never matches']);
  });

  it('T3: a reference that ignores an axis, a false "same", or a scope with no pair is reported', () => {
    const ignoresSaves = (r: RowA) => referenceA({ ...r, saves: 0 });
    expect(checkAxesMatter(AXES_A, TABLE_A.rows, NEUTRAL_A, ignoresSaves, SAME_A)).toEqual(
      expect.arrayContaining(['saves=1 does not change the answer', 'saves=2 does not change the answer'])
    );
    const wrongSame = checkAxesMatter(AXES_A, TABLE_A.rows, NEUTRAL_A, referenceA, [
      ...SAME_A,
      { axis: 'get', reason: 'claimed' },
    ]);
    expect(wrongSame).toEqual(['get=E is declared the same (claimed) but changes the answer']);
    const noScope = checkAxesMatter(AXES_A, TABLE_A.rows, NEUTRAL_A, referenceA, [
      ...SAME_A.filter((d) => d.axis !== 'leave'),
      { axis: 'leave', reason: 'empty scope', within: () => false },
    ]);
    expect(noScope).toEqual(
      expect.arrayContaining(['leave=before-any: declared the same (empty scope) but no pair is in its scope'])
    );
  });

  it('a false equivalence is reported', () => {
    expect(checkEquivalent(AXES_A, TABLE_A.rows, 'result', 'last-500', 'ok', referenceA).length).toBeGreaterThan(0);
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

/** One array passed twice (same reference), as the page does when a poll fails. */
const ONE_LIST_A: readonly string[] = ['A'];
/** The role states the page passes, in order (the page starts on `loading`). */
const ROLE_SEQUENCES = {
  'loading>ready[A]': [L, ready('A')],
  'loading>ready[A]>ready[A,B]': [L, ready('A'), ready('A', 'B')],
  // #4443: the list now shows B, but the instance roles could not be read.
  'loading>ready[A]>unavailable[A,B]': [L, ready('A'), unavailable(['A', 'B'])],
  'loading>ready[A,B]>unavailable(null)': [L, ready('A', 'B'), unavailable(null)],
  // The list shown narrows while the roles cannot be read.
  'loading>ready[A,B]>unavailable[A]': [L, ready('A', 'B'), unavailable(['A'])],
  'loading>ready[A]>ready[A,B]>unavailable(null)': [L, ready('A'), ready('A', 'B'), unavailable(null)],
  // The page still passes the very list it read last, but the roles cannot be read now:
  // equal content is not "read now" (only the readiness says that).
  'loading>ready[A,B]>unavailable[A,B]': [L, ready('A', 'B'), unavailable(['A', 'B'])],
  'loading>unavailable(null)': [L, unavailable(null)],
  'loading>ready[A]>loading[A,B]': [L, ready('A'), { readiness: 'loading', ids: ['A', 'B'] }],
  // A failed poll on the real page: useSessionsRoles keeps `roles` and page.tsx's useMemo
  // passes the very same array again, now with `unavailable`.
  'loading>ready[A]>unavailable[same A]': [L, { readiness: 'ready', ids: ONE_LIST_A }, { readiness: 'unavailable', ids: ONE_LIST_A }],
  // `ready` with no list: nothing was read now.
  'loading>ready[A]>ready(null)': [L, ready('A'), { readiness: 'ready', ids: null }],
  // r2 (a P3-2): B is on neither list; the default arrives while the roles cannot be read
  // (getAt=mid), then the roles are read again and B is there.
  'loading>ready[A]>unavailable[A]>ready[A,B]': [L, ready('A'), unavailable(['A']), ready('A', 'B')],
} as const satisfies Record<string, readonly RolesState[]>;

/** The saved defaults: none, `x` + B, no branch + B (the I6 path), `x` + A and the deleted X. */
const STORED = {
  none: null,
  'x+B': cond({ branchPattern: 'x', roleIds: ['B'] }),
  '+B': cond({ branchPattern: '', roleIds: ['B'] }),
  'x+A,X': cond({ branchPattern: 'x', roleIds: ['A', 'X'] }),
} as const satisfies Record<string, SessionsFilterCondition | null>;

const AXES_B = {
  roles: Object.keys(ROLE_SEQUENCES) as Array<keyof typeof ROLE_SEQUENCES>,
  /** The role the user picks last (the page's condition is the default's branch, or `x`, + this role). */
  pick: ['A', 'B', 'C'] as const satisfies readonly string[],
  stored: Object.keys(STORED) as Array<keyof typeof STORED>,
  /** When the GET answers: while the roles are still loading, before the last role state, or after every one. */
  getAt: ['first', 'mid', 'last'] as const satisfies readonly string[],
} as const;
type RowB = RowOf<typeof AXES_B>;
const EXCLUSIONS_B: readonly Exclusion<RowB>[] = [
  {
    when: (r) => r.getAt === 'mid' && ROLE_SEQUENCES[r.roles].length < 3,
    reason: 'two role states (loading, then one): "before the last state" is the same moment as "while loading"',
  },
];
/** The answer comes after role state `getIndexB(r)` (0 = while loading). */
const getIndexB = (r: RowB): number => {
  const n = ROLE_SEQUENCES[r.roles].length;
  return r.getAt === 'first' ? 0 : r.getAt === 'mid' ? n - 2 : n - 1;
};
const TABLE_B = buildTable(AXES_B, EXCLUSIONS_B);

const storedOf = (r: RowB): SessionsFilterCondition | null => STORED[r.stored];
const pickedOf = (r: RowB): SessionsFilterCondition =>
  cond({ branchPattern: storedOf(r)?.branchPattern ?? 'x', roleIds: [r.pick] });

interface SnapshotB {
  applied: SessionsFilterCondition;
  differs: boolean;
  dropped: string[];
}
interface ObservationB {
  /** T7: each apply with what the page showed right after it (before the user's change). */
  atApply: SnapshotB[];
  /** After every role state and before the user's pick. */
  beforePick: { current: SessionsFilterCondition; differs: boolean; dropped: string[] };
  dropped: string[];
  defaults: SessionsFilterCondition | null;
  differs: boolean;
  hasDefault: boolean;
}

/**
 * T2: the reference, from I2 (extended by #4443) / I5 / I6 / I8 only.
 * - Only a list read now (`ready` with a list) says a role does not exist. While roles
 *   cannot be read, a role on the list the page still shows, or on the last list that was
 *   read, is not deleted; with no list ever read, nothing is deleted (stored roles as they
 *   are). A default applied while the roles cannot be read keeps its own roles (it is
 *   not judged deleted then), until a list is read again (r2, PM 11-29).
 * - The default is applied once, when it is known and the roles are not loading, solved
 *   against that same rule — so right after it the page is not "different".
 * - The notice is the current condition's ids (and the default's while the page shows
 *   it) missing from the list read now.
 */
function referenceB(r: RowB): ObservationB {
  const seq: readonly RolesState[] = ROLE_SEQUENCES[r.roles];
  const s = storedOf(r);
  let keepStored = false;
  const view = (upTo: number) => {
    const seen = seq.slice(0, upTo + 1);
    const last = seen[seen.length - 1];
    const lastRead = [...seen].reverse().find((x) => x.readiness === 'ready' && x.ids !== null)?.ids ?? null;
    const readNow = last.readiness === 'ready' ? last.ids : null;
    const keep = keepStored && s ? s.roleIds : [];
    return { last, readNow, notDeleted: readNow ?? (lastRead ? [...lastRead, ...(last.ids ?? []), ...keep] : null) };
  };
  const solve = (notDeleted: readonly string[] | null): SessionsFilterCondition | null => {
    if (!s || !notDeleted) return s;
    const kept = s.roleIds.filter((id) => notDeleted.includes(id));
    const nothingLeft = kept.length === 0 && s.branchPattern.trim() === '' && !s.includeNoRole && !s.includeAmbiguous;
    return { ...s, roleIds: kept.length < s.roleIds.length && nothingLeft ? [...s.roleIds] : kept };
  };
  const differsFrom = (current: SessionsFilterCondition, defaults: SessionsFilterCondition | null) => {
    const base = defaults ?? EMPTY;
    return (
      current.branchPattern !== base.branchPattern ||
      current.includeNoRole !== base.includeNoRole ||
      current.includeAmbiguous !== base.includeAmbiguous ||
      [...new Set(current.roleIds)].sort().join() !== [...new Set(base.roleIds)].sort().join()
    );
  };
  const notice = (readNow: readonly string[] | null, current: SessionsFilterCondition, differs: boolean) => {
    const ids = new Set<string>();
    if (readNow) {
      for (const id of current.roleIds) if (!readNow.includes(id)) ids.add(id);
      if (s && !differs) for (const id of s.roleIds) if (!readNow.includes(id)) ids.add(id);
    }
    return [...ids].sort();
  };

  // Where the default is applied: the first state that is not loading once the GET answered.
  const getIndex = getIndexB(r);
  const applyIndex = seq.findIndex((x, i) => i >= getIndex && x.readiness !== 'loading');
  const atApply: SnapshotB[] = [];
  let shown: SessionsFilterCondition = EMPTY;
  if (s && applyIndex >= 0) {
    // Applied while nothing is read now (but a list was read before): its roles are kept.
    keepStored = view(applyIndex).readNow === null && view(applyIndex).notDeleted !== null;
    const v = view(applyIndex);
    const applied = solve(v.notDeleted)!;
    shown = applied;
    const differs = differsFrom(applied, solve(v.notDeleted));
    atApply.push({ applied: sortedRoles(applied), differs, dropped: notice(v.readNow, applied, differs) });
  }
  const v = view(seq.length - 1);
  const defaults = solve(v.notDeleted);
  const shownDiffers = differsFrom(shown, defaults);
  const beforePick = { current: sortedRoles(shown), differs: shownDiffers, dropped: notice(v.readNow, shown, shownDiffers) };
  const current = pickedOf(r);
  const differs = differsFrom(current, defaults);
  return {
    atApply,
    beforePick,
    dropped: notice(v.readNow, current, differs),
    defaults: defaults && sortedRoles(defaults),
    differs,
    hasDefault: s !== null,
  };
}

const NEUTRAL_B: RowB = { roles: 'loading>ready[A]', pick: 'A', stored: 'none', getAt: 'first' };

async function playB(r: RowB): Promise<ObservationB> {
  const seq: readonly RolesState[] = ROLE_SEQUENCES[r.roles];
  const toProps = (x: RolesState): Props => ({ rolesReadiness: x.readiness, existingRoleIds: x.ids });
  const { result, rerender, applied } = setup(toProps(seq[0]));
  const s = storedOf(r);
  const atApply: SnapshotB[] = [];
  /** T7: right after a step that applied, what the page shows (before anything else changes it). */
  const step = async (label: string, run: () => void) => {
    const before = applied.length;
    log.push(label);
    await act(async () => run());
    for (const c of applied.slice(before)) {
      const df = result.current.df;
      atApply.push({ applied: sortedRoles(c), differs: df.differs, dropped: [...df.droppedRoleIds].sort() });
    }
  };
  const answerGet = () => step('get#1 answered', () => getCalls[0].resolve(s ? configured(s) : notConfigured()));
  const getIndex = getIndexB(r);
  if (getIndex === 0) await answerGet();
  for (const [i, state] of seq.slice(1).entries()) {
    await step(`roles#${i + 1}`, () => rerender(toProps(state)));
    if (i + 1 === getIndex) await answerGet();
  }
  const before = result.current;
  const beforePick = {
    current: sortedRoles(before.current),
    differs: before.df.differs,
    dropped: [...before.df.droppedRoleIds].sort(),
  };
  act(() => result.current.userSets(pickedOf(r)));
  const df = result.current.df;
  return {
    atApply,
    beforePick,
    dropped: [...df.droppedRoleIds].sort(),
    defaults: df.defaults && sortedRoles(df.defaults),
    differs: df.differs,
    hasDefault: df.hasDefault,
  };
}

describe('[#4443] the table of the notice once roles cannot be read (T1)', () => {
  it('has one row per point of the product, with unique names', () => {
    expect(productSize(AXES_B)).toBe(432);
    expect(TABLE_B.rows).toHaveLength(productSize(AXES_B) - TABLE_B.excludedCount);
    expect(TABLE_B.excludedCount).toBe(24);
    expect(TABLE_B.rows).toHaveLength(408);
    expect(TABLE_B.unusedExclusions).toEqual([]);
    expect(TABLE_B.duplicateNames).toEqual([]);
  });

  it('T3: every axis value changes the reference answer', () => {
    expect(checkAxesMatter(AXES_B, TABLE_B.rows, NEUTRAL_B, referenceB, [])).toEqual([]);
  });

  it('T5: the reference answers are not the same in every row', () => {
    expect(checkNotFlat(TABLE_B.rows.map(referenceB))).toEqual([]);
  });

  it('the reference reaches the I6 branch and the "default shown" notice branch', () => {
    // I6: a default whose roles all go and that sets nothing else keeps its ids.
    expect(referenceB({ roles: 'loading>ready[A]', pick: 'B', stored: '+B', getAt: 'first' }).defaults?.roleIds).toEqual(['B']);
    // I8: the page shows the default, so the default's deleted X is in the notice too.
    expect(referenceB({ roles: 'loading>ready[A]', pick: 'A', stored: 'x+A,X', getAt: 'first' }).dropped).toEqual(['X']);
  });

  it('r2 (a P3-2): a default with a role on neither list, arriving while unreadable, is applied whole and matches once B is read', () => {
    const row: RowB = { roles: 'loading>ready[A]>unavailable[A]>ready[A,B]', pick: 'B', stored: 'x+B', getAt: 'mid' };
    const o = referenceB(row);
    expect(o.atApply).toEqual([{ applied: cond({ branchPattern: 'x', roleIds: ['B'] }), differs: false, dropped: [] }]);
    expect(o.beforePick).toEqual({ current: cond({ branchPattern: 'x', roleIds: ['B'] }), differs: false, dropped: [] });
    expect(TABLE_B.named.map((n) => n.name)).toContain(rowName(AXES_B, row));
  });
});

describe('[#4443] a role is not reported deleted from a list that was not read now (I2)', () => {
  const observed: ObservationB[] = [];

  for (const { name, row } of TABLE_B.named) {
    it(name, async () => {
      const o = await playB(row);
      observed.push(o);
      // T4: the one GET answered when the row says, and its value was taken.
      expect(getCalls).toHaveLength(1);
      const steps = log.filter((l) => l === 'get#1 answered' || l.startsWith('roles#'));
      const getAt = steps.indexOf('get#1 answered');
      const roleSteps = steps.length - 1;
      expect(roleSteps).toBe(ROLE_SEQUENCES[row.roles].length - 1);
      expect(getAt).toBe(getIndexB(row));
      // N0: with nothing saved there is no default and nothing is applied.
      if (row.stored === 'none') {
        expect(o.defaults).toBeNull();
        expect(o.atApply).toEqual([]);
      }
      expect(o).toEqual(referenceB(row));
    });
  }

  it('T5: the observations differ between rows (the table is not blind)', () => {
    expect(observed).toHaveLength(TABLE_B.rows.length);
    expect(checkNotFlat(observed)).toEqual([]);
    expect(checkNotFlat(observed.map((o) => o.atApply))).toEqual([]);
  });
});
