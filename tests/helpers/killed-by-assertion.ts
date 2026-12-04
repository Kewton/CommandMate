/**
 * One `it` that says a mutant was killed by a comparison (Issue #4740 M3).
 *
 * {@link expectKilledByAssertion} checks, in this order, inside the caller's it:
 *   1. baseline — without the mutant, `killedBy` and every `unreached` are green
 *      (a check that always fails would otherwise "kill" anything);
 *   2. `apply` lands the mutant and returns its undo; if it throws or returns no
 *      function the mouth fails as `apply-failed` — never as survived or killed;
 *   3. under the mutant `killedBy` must throw a comparison failure
 *      ({@link isAssertionFailure}); no throw is `survived`, anything else
 *      (TypeError, a thrown timeout or import Error, a string) is `not-assertion`.
 *      Only a timeout Error that reaches the mouth (e.g. from `vi.waitFor`) is
 *      read here; vitest's own test timeout never reaches the mouth;
 *   4. under the mutant every `unreached` stays green;
 *   5. the undo runs once: right after 3–4 settle, or — when they never settle
 *      and the outer it times out — from `onTestFinished` at the end of the outer
 *      it. If it throws on the first path, `restore-failed` wins over 3–4.
 * Every step is awaited. The mouth fails with its own `expect.fail`: an
 * AssertionError naming the kind, the mutant and the check.
 *
 * Extract the value, then compare (`const v = await f(); expect(v).toBe(1)`).
 * `.resolves` / `.rejects` / `toThrow` wrap whatever was thrown — a mutant's
 * TypeError too — into an AssertionError, so through them the mouth cannot tell
 * D1 apart (reading the message would be D6). Write `unreached` through the same
 * entry as `killedBy`, with an input the mutant must not reach.
 *
 * `killedBy` and `unreached` run twice (baseline, mutant); their `expect` calls
 * count toward the outer it's `expect.assertions(n)`.
 *
 * `expect.soft` is not counted (D10): checked on vitest 4.1, a failing soft
 * records an error on the running test and does not throw, so the mouth sees
 * `survived`. Counting it would mean reading the runner's private task state,
 * and the soft failure turns the outer it red anyway; use plain `expect`. The
 * mouth's own D10 case is a test: it puts the record back so its it stays green.
 *
 * Importing this file changes nothing: no globals, no `vi` defaults, no env.
 */

import { expect, onTestFinished } from 'vitest';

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
 * A comparison failure, decided by type and never by the message text: an
 * Error named `AssertionError` (vitest expect, chai assert), an Error of the
 * class `JestExtendError` (matchers added by `expect.extend`, jest-dom included;
 * `@vitest/expect` does not export the class, so it is matched by its class
 * name) or an Error carrying an object `matcherResult` (jest shape).
 */
export function isAssertionFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AssertionError') return true;
  if (err.constructor?.name === 'JestExtendError') return true;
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
    const detail = `— killedBy failed on ${describeThrown(killed.err)}, not on a comparison`;
    fail('not-assertion', mutant, detail);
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
  for (const { name, check } of [{ name: 'killedBy', check: killedBy }, ...unreached]) {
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
  let undone = false;
  const undoOnce = async (): Promise<void> => {
    if (undone) return;
    undone = true;
    await (undo as Undo)();
  };
  onTestFinished(undoOnce);

  const outcome = await thrownBy(() => underMutant(spec));
  const restore = await thrownBy(undoOnce);
  if (restore) {
    const earlier = outcome ? `; before that: ${describeThrown(outcome.err)}` : '';
    fail('restore-failed', mutant, `— undo threw ${describeThrown(restore.err)}${earlier}`);
  }
  if (outcome) throw outcome.err;
}
