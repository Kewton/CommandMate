/**
 * One `it` that says a mutant was killed by a comparison (Issue #4740 M3).
 *
 * `await expectKilledByAssertion(ctx, spec)` with the it's own `ctx`. In order:
 *   0. the undo hook goes on `ctx.onTestFinished` once, before anything runs; no
 *      ctx, or a place where vitest refuses `onTestFinished` (`beforeAll`, or the
 *      body of an `onTestFinished` / `onTestFailed` handler), fails as `not
 *      inside a test` with nothing applied. `beforeEach` / `afterEach` take it,
 *      so passing their ctx works. The undo stays with this it, also under
 *      `it.concurrent`;
 *   1. baseline: unmutated, `killedBy` and every `unreached` are green. It runs
 *      before the one-at-a-time check of step 2, so under a concurrent mouth's
 *      mutant it can fail as `baseline … fails unmutated` (the safe side);
 *   2. `apply(defer)` hands each change's undo to `defer`, then makes the change.
 *      A throw, or no undo deferred, is `apply-failed`. One mutant at a time:
 *      while another mouth's mutant is applied (concurrent its share the state
 *      a mutant changes), the mouth fails as `another mutant is applied`, unapplied;
 *   3. under the mutant `killedBy` throws a comparison failure; no throw is
 *      `survived`, any other type `not-assertion` (naming the type and rewrite);
 *   4. under the mutant every `unreached` stays green;
 *   5. the deferred undos run in reverse, each exactly once, on every path: when
 *      2–4 end, or from `ctx.onTestFinished` (after `afterEach`) if the it timed
 *      out. A throwing undo is `restore-failed` and wins over 3–4.
 * Failures are the mouth's own `expect.fail`. After a timeout the abandoned mouth
 * may reject later; nothing stays applied provided each change is made in sync
 * right after its `defer` (an await between them can land the change after the
 * undo). Checks count twice in expect.assertions.
 *
 * Counted ({@link isAssertionFailure}): an Error named `AssertionError` or of
 * class `JestExtendError` (`expect.extend`, `pass: false`; matched by class name,
 * not exported). Another type is not-assertion even for a real comparison: a
 * false negative by design. Only counting a non-comparison as a kill is a defect.
 *
 * Limits. Rewrite: take the value out (`queryBy…`, a plain call), compare it with
 * vitest's `expect`; if it can be null, `expect(x).not.toBeNull()` first.
 * | jest-dom on a non-element (HtmlElementTypeError, NodeTypeError) | not-assertion |
 * | `getBy…` / `findBy…` not finding (TestingLibraryElementError)   | not-assertion |
 * | `waitFor` / `vi.waitFor` timing out, no comparison failing inside | not-assertion |
 * | a plain Error with `matcherResult` — not named `AssertionError`, not of class `JestExtendError` (false negative by design) | not-assertion |
 * | `expect.soft` (records, does not throw; D10)                    | survived      |
 * | snapshots: not usable (the checks run twice)                    | —             |
 * | `toThrow`, `.not.toThrow()`, `.resolves`, `.rejects`, any try/catch turning a
 *   throw into `expect.fail` / `assert.fail` / `pass: false` (`toSatisfy`, a
 *   matcher) wrap a TypeError | killed (unsafe side; avoid) |
 * Importing this file changes nothing: no globals, no `vi` defaults, no env.
 */

import { expect, type TestContext } from 'vitest';

export type Undo = () => void | Promise<void>;

/** `name` is in every failure; `apply` defers each undo before its change. May be async. */
export interface Mutant {
  name: string;
  apply: (defer: (undo: Undo) => void) => void | Promise<void>;
}

export interface KilledByAssertionSpec {
  mutant: Mutant;
  killedBy: () => unknown;
  unreached?: ReadonlyArray<{ name: string; check: () => unknown }>;
}

/** The closed set: an Error named `AssertionError` or of class `JestExtendError`. */
export function isAssertionFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AssertionError' || err.constructor?.name === 'JestExtendError';
}

function describeThrown(err: unknown): string {
  if (!(err instanceof Error)) return typeof err === 'string' ? `string: ${err}` : typeof err;
  const type = err.constructor?.name || err.name;
  return `${type}${type === err.name ? '' : ` (name ${err.name})`}: ${err.message}`;
}

const REWRITE =
  'rewrite: take the value out (queryBy…), compare it with vitest expect; if it can be null, expect(x).not.toBeNull() first';

/** The mutants applied right now by any mouth (one at a time; see step 2). */
const appliedNow = new Set<Mutant>();

function fail(kind: string, mutant: Mutant | undefined, detail: string): never {
  return expect.fail(`[expectKilledByAssertion] ${kind}: mutant "${mutant?.name}" ${detail}`);
}

async function thrownBy(check: () => unknown): Promise<{ err: unknown } | undefined> {
  try {
    await check();
    return undefined;
  } catch (err) {
    return { err };
  }
}

async function underMutant(spec: KilledByAssertionSpec): Promise<void> {
  const { mutant, killedBy, unreached = [] } = spec;
  const killed = await thrownBy(killedBy);
  if (!killed) fail('survived', mutant, '— killedBy stayed green under the mutant (生き残った)');
  if (!isAssertionFailure(killed.err)) {
    fail('not-assertion', mutant, `— killedBy failed on ${describeThrown(killed.err)}; ${REWRITE}`);
  }
  for (const { name, check } of unreached) {
    const thrown = await thrownBy(check);
    if (thrown) {
      fail('unreached', mutant, `— unreached "${name}" failed: ${describeThrown(thrown.err)}`);
    }
  }
}

export async function expectKilledByAssertion(
  ctx: Pick<TestContext, 'onTestFinished'>,
  spec: KilledByAssertionSpec,
): Promise<void> {
  const { mutant, killedBy, unreached = [] } = spec;
  const undos: Undo[] = [];
  // A copy per call: a refused mouth sharing the same Mutant value must not
  // delete another mouth's entry when its own undo hook runs.
  const token: Mutant = { ...mutant };
  let ran = false;
  const runUndos = async (): Promise<unknown[]> => {
    if (ran) return [];
    ran = true;
    const errors: unknown[] = [];
    for (const undo of undos.reverse()) {
      const thrown = await thrownBy(undo);
      if (thrown) errors.push(thrown.err);
    }
    appliedNow.delete(token);
    return errors;
  };
  try {
    ctx.onTestFinished(async () => {
      const errors = await runUndos();
      if (errors.length > 0) throw errors[0];
    });
  } catch (err) {
    fail(
      'not inside a test',
      mutant,
      `— pass the it's ctx; nothing applied (${describeThrown(err)})`,
    );
  }
  for (const { name, check } of [{ name: 'killedBy', check: killedBy }, ...unreached]) {
    const thrown = await thrownBy(check);
    if (thrown) {
      fail('baseline', mutant, `— "${name}" fails unmutated: ${describeThrown(thrown.err)}`);
    }
  }
  const defer = (undo: Undo): void => {
    if (ran) throw new Error('defer after the undos ran');
    undos.push(undo);
  };
  if (appliedNow.size > 0) {
    const others = [...appliedNow].map((m) => m.name).join(', ');
    fail('another mutant is applied', mutant, `— applied now: ${others}; nothing applied`);
  }
  appliedNow.add(token);
  const applyThrew = await thrownBy(() => mutant.apply(defer));
  if (applyThrew || undos.length === 0) {
    const errors = await runUndos();
    const why = applyThrew ? `apply threw ${describeThrown(applyThrew.err)}` : 'no undo deferred';
    const undo = errors.length > 0 ? `; undo threw ${describeThrown(errors[0])}` : '';
    fail('apply-failed', mutant, `— ${why} (変異が当たらなかった)${undo}`);
  }
  const outcome = await thrownBy(() => underMutant(spec));
  const errors = await runUndos();
  if (errors.length > 0) {
    const earlier = outcome ? `; before that: ${describeThrown(outcome.err)}` : '';
    fail('restore-failed', mutant, `— undo threw ${describeThrown(errors[0])}${earlier}`);
  }
  if (outcome) throw outcome.err;
}
