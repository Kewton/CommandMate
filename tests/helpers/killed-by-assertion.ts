/**
 * One `it` that says a mutant was killed by a comparison (Issue #4740 M3).
 *
 * {@link expectKilledByAssertion} checks, in this order, inside the caller's it:
 *
 *   1. baseline — without the mutant, `killedBy` and every `unreached` are
 *      green (a check that always fails would otherwise "kill" anything);
 *   2. `apply` lands the mutant and returns the function that undoes it; if it
 *      throws or returns no function the mouth fails as `apply-failed` — never
 *      as survived or killed;
 *   3. under the mutant `killedBy` must throw a comparison failure
 *      ({@link isAssertionFailure}); no throw is `survived`, anything else
 *      (TypeError, a timeout or import Error, a thrown string) is `not-assertion`;
 *   4. under the mutant every `unreached` stays green;
 *   5. the undo always runs; if it throws, `restore-failed` wins over 3–4.
 * Every step is awaited. The mouth fails with its own `expect.fail`, so the
 * thrown value is an AssertionError whose message holds the kind slug, the
 * mutant's name and the check's name.
 *
 * Write `unreached` through the same entry as `killedBy` (the same function
 * with the input the mutant must not reach), so a green unreached means the
 * mutant was not reached, not that a different path was taken.
 *
 * `expect.soft` is not counted (D10): a failing soft comparison records an
 * error on the running test and does not throw (checked on vitest 4.1), so the
 * mouth sees it as `survived`. Counting it would mean reading the runner's
 * private task state, and the soft failure turns the outer it red anyway; use
 * plain `expect` inside `killedBy`. The mouth's own D10 case is a test (not
 * only this note): it puts the soft record back so the outer it stays green.
 *
 * Importing this file changes nothing: no globals, no `vi` defaults, no env.
 */

import { expect } from 'vitest';

export interface Mutant {
  /** What it breaks; shown in every failure message. */
  name: string;
  /** Lands the mutant; returns the undo (e.g. a spy's `mockRestore`). May be async. */
  apply: () => Undo | Promise<Undo>;
}

export type Undo = () => void | Promise<void>;

export interface KilledByAssertionSpec {
  mutant: Mutant;
  /** Must fail on a comparison under the mutant. */
  killedBy: () => unknown;
  /** Must stay green under the mutant (rows the mutant does not reach). */
  unreached?: ReadonlyArray<{ name: string; check: () => unknown }>;
}

/**
 * A comparison failure: an Error named `AssertionError` (vitest expect, chai
 * assert) or an Error carrying an object `matcherResult` (jest shape). Decided
 * by type, never by the message text.
 */
export function isAssertionFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AssertionError') return true;
  const matcherResult: unknown = (err as { matcherResult?: unknown }).matcherResult;
  return typeof matcherResult === 'object' && matcherResult !== null;
}

function describeThrown(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  if (typeof err === 'string') return `string: ${err}`;
  try {
    return `${typeof err}: ${JSON.stringify(err)}`;
  } catch {
    return typeof err;
  }
}

function fail(kind: string, mutant: Mutant, detail: string): never {
  return expect.fail(`[expectKilledByAssertion] ${kind}: mutant "${mutant.name}" ${detail}`);
}

/** Runs `check`; returns what it threw, or `undefined` when it stayed green. */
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
  if (!killed) {
    fail('survived', mutant, '— killedBy stayed green under the mutant (変異が生き残った)');
  }
  if (!isAssertionFailure(killed.err)) {
    fail(
      'not-assertion',
      mutant,
      `— killedBy failed on ${describeThrown(killed.err)}, not on a comparison`,
    );
  }
  for (const { name, check } of unreached) {
    const thrown = await thrownBy(check);
    if (thrown) {
      fail('unreached', mutant, `— unreached "${name}" failed: ${describeThrown(thrown.err)}`);
    }
  }
}

export async function expectKilledByAssertion(spec: KilledByAssertionSpec): Promise<void> {
  const { mutant, killedBy, unreached = [] } = spec;
  const baseline = [{ name: 'killedBy', check: killedBy }, ...unreached];
  for (const { name, check } of baseline) {
    const thrown = await thrownBy(check);
    if (thrown) {
      const detail = `— "${name}" fails without the mutant: ${describeThrown(thrown.err)}`;
      fail('baseline', mutant, detail);
    }
  }

  let undo: unknown;
  try {
    undo = await mutant.apply();
  } catch (err) {
    fail('apply-failed', mutant, `— apply threw ${describeThrown(err)} (変異が当たらなかった)`);
  }
  if (typeof undo !== 'function') {
    fail('apply-failed', mutant, `— apply returned ${typeof undo}, not an undo function`);
  }

  const outcome = await thrownBy(() => underMutant(spec));
  const restore = await thrownBy(undo as Undo);
  if (restore) {
    const earlier = outcome ? `; before that: ${describeThrown(outcome.err)}` : '';
    fail('restore-failed', mutant, `— undo threw ${describeThrown(restore.err)}${earlier}`);
  }
  if (outcome) throw outcome.err;
}
