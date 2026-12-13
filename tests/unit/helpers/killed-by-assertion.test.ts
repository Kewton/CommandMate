// @vitest-environment jsdom
/**
 * The mouth's own tests (Issue #4740 M3).
 *
 * The mouth is `expectKilledByAssertion(ctx, spec)`: `ctx` is the it's own
 * context, and `mutant.apply(defer)` hands each change's undo to `defer` before
 * making the change. Every case passes its own `ctx`.
 *
 * Each wrong implementation D1–D10 named in the Issue has a case here whose
 * name carries its D number; each was checked by temporarily changing the
 * mouth into that wrong form and watching the case go red on a comparison.
 * The positive controls (toBe / toEqual / a caught throw / chai assert /
 * async / an `expect.extend` matcher) go through the same entry; they extract
 * the value before comparing, because they are the examples callers copy.
 *
 * The invariants are pinned by the `I-R` cases (the undo hook is bound to the
 * it's own ctx before anything runs; no ctx or a refusing ctx applies nothing;
 * the deferred undos run in reverse, each exactly once on every path, also
 * under `it.concurrent`; one mutant at a time — while another mouth's mutant is
 * applied, until its undos have finished, a mouth applies nothing and fails as
 * `another mutant is applied`, a refused mouth never clears another's entry, and
 * after every path the next mouth applies as usual) and the `I-K` cases (only AssertionError and
 * JestExtendError count; every other type, `matcherResult` included, is
 * not-assertion and the message names the type and the rewrite). The `limit`
 * cases pin what the mouth cannot see. The file runs in jsdom so jest-dom and
 * Testing Library meet real elements.
 *
 * A failure of the mouth is never read as "it threw": {@link lipFailure} holds
 * the thrown value to `name === 'AssertionError'` and to the key words of the
 * message (the kind, the mutant's name, the check's name).
 */

import { getByTestId } from '@testing-library/dom';
import {
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  chai,
  describe,
  expect,
  it,
  vi,
  type TestContext,
} from 'vitest';
import {
  expectKilledByAssertion,
  isAssertionFailure,
  type KilledByAssertionSpec,
  type Mutant,
} from '@tests/helpers/killed-by-assertion';

/** The product under test: `add`, and a mark that only a mutant writes. */
const target = {
  add: (a: number, b: number): number => a + b,
  mark: 'original' as 'original' | 'mutated',
};
const originalAdd = target.add;

afterEach(() => {
  target.add = originalAdd;
  target.mark = 'original';
});

/** A mutant replacing `add`; the undo is deferred before the change. */
function addMutant(name: string, impl: (a: number, b: number) => number): Mutant {
  return {
    name,
    apply: (defer) => {
      const before = target.add;
      defer(() => {
        target.add = before;
        target.mark = 'original';
      });
      target.add = impl;
      target.mark = 'mutated';
    },
  };
}

const minus = addMutant('add returns a - b', (a, b) => a - b);
const removed = addMutant('add removed', undefined as unknown as (a: number, b: number) => number);
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Returns the thrown value when it is a `Kind`; anything else is thrown on, unwrapped. */
function thrownOf<T>(Kind: new (...args: never[]) => T, run: () => unknown): T | undefined {
  try {
    run();
  } catch (err) {
    if (err instanceof Kind) return err;
    throw err;
  }
  return undefined;
}

/** Returns what `run` threw, or the string 'no failure'. */
function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return 'no failure';
}

/** A matcher added by `expect.extend` (its failure is a JestExtendError). */
expect.extend({
  toBeKilledProbeSum(received: number, expected: number) {
    return { pass: received === expected, message: () => `sum ${received} is not ${expected}` };
  },
});
const probe = (value: unknown) =>
  expect(value) as unknown as { toBeKilledProbeSum: (expected: number) => void };

/** The mouth must reject with its own AssertionError whose message holds every key word. */
async function lipFailure(
  ctx: TestContext,
  spec: KilledByAssertionSpec,
  ...words: string[]
): Promise<string> {
  const err: unknown = await expectKilledByAssertion(ctx, spec).then(
    () => 'resolved',
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  const { name, message } = err as Error;
  expect(name).toBe('AssertionError');
  for (const word of words) expect(message).toContain(word);
  return message;
}

describe('expectKilledByAssertion: positive controls (same entry)', () => {
  it.for([
    ['toBe', () => expect(target.add(1, 2)).toBe(3)],
    ['toEqual', () => expect({ sum: target.add(1, 2) }).toEqual({ sum: 3 })],
    [
      'a caught RangeError (caught, then compared)',
      () => {
        const thrown = thrownOf(RangeError, () => {
          if (target.add(1, 2) === 3) throw new RangeError('three');
        });
        expect(thrown).toBeInstanceOf(RangeError);
      },
    ],
    ['chai assert.equal', () => assert.equal(target.add(1, 2), 3)],
    [
      'async (awaited, then compared)',
      async () => {
        const sum = await Promise.resolve(target.add(1, 2));
        expect(sum).toBe(3);
      },
    ],
    ['an expect.extend matcher', () => probe(target.add(1, 2)).toBeKilledProbeSum(3)],
  ] as const)('%s failing under the mutant counts as killed', async ([, killedBy], ctx) => {
    await expectKilledByAssertion(ctx, {
      mutant: minus,
      killedBy,
      unreached: [{ name: 'add(0, 0)', check: () => expect(target.add(0, 0)).toBe(0) }],
    });
    expect(target.mark).toBe('original');
  });

  it('a vi.spyOn mutant restored by mockRestore counts as killed', async (ctx) => {
    await expectKilledByAssertion(ctx, {
      mutant: {
        name: 'spy add returns 0',
        apply: (defer) => {
          const spy = vi.spyOn(target, 'add');
          defer(() => spy.mockRestore());
          spy.mockReturnValue(0);
        },
      },
      killedBy: () => expect(target.add(1, 2)).toBe(3),
    });
    expect(target.add(1, 2)).toBe(3);
  });
});

describe('expectKilledByAssertion: wrong implementations D1–D10', () => {
  it('D1: a TypeError under the mutant is not a kill', async (ctx) => {
    await lipFailure(
      ctx,
      { mutant: removed, killedBy: () => expect(target.add(1, 2)).toBe(3) },
      'not-assertion',
      'add removed',
      'TypeError',
    );
  });

  it.for([
    ['thrown string', 'boom'],
    ['thrown plain object', { name: 'AssertionError' }],
  ] as const)('D1: a %s under the mutant is not a kill', async ([, thrown], ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: minus,
        killedBy: () => {
          if (target.mark === 'mutated') throw thrown;
        },
      },
      'not-assertion',
      'add returns a - b',
    );
  });

  it('D2: an unreached check that fails only under the mutant fails the mouth', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: minus,
        killedBy: () => expect(target.add(1, 2)).toBe(3),
        unreached: [
          { name: 'add(0, 0)', check: () => expect(target.add(0, 0)).toBe(0) },
          { name: 'add(2, 2)', check: () => expect(target.add(2, 2)).toBe(4) },
        ],
      },
      'unreached',
      'add returns a - b',
      'add(2, 2)',
    );
  });

  it.for([
    ['a timeout', new Error('Test timed out in 5000ms.'), 'Test timed out'],
    [
      'an import failure',
      Object.assign(new Error("Cannot find module './gone'"), { code: 'ERR_MODULE_NOT_FOUND' }),
      'Cannot find module',
    ],
  ] as const)('D3: %s under the mutant is not a kill', async ([, thrown, word], ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: minus,
        killedBy: () => {
          if (target.mark === 'mutated') throw thrown;
        },
      },
      'not-assertion',
      'add returns a - b',
      word,
    );
  });

  it('D4: a killedBy that fails without the mutant fails the baseline', async (ctx) => {
    const message = await lipFailure(
      ctx,
      { mutant: minus, killedBy: () => expect(1).toBe(2) },
      'baseline',
      'add returns a - b',
      'killedBy',
    );
    expect(message).not.toContain('survived');
  });

  it('D4: an unreached check that fails without the mutant fails the baseline', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: minus,
        killedBy: () => expect(target.add(1, 2)).toBe(3),
        unreached: [{ name: 'always red', check: () => expect(1).toBe(2) }],
      },
      'baseline',
      'always red',
    );
  });

  it.for<[string, Partial<KilledByAssertionSpec>, string]>([
    ['killed', { killedBy: () => expect(target.add(1, 2)).toBe(3) }, 'resolved'],
    ['survived', { killedBy: () => expect(target.add(0, 0)).toBe(0) }, 'rejected'],
    [
      'unreached failing',
      {
        killedBy: () => expect(target.add(1, 2)).toBe(3),
        unreached: [{ name: 'add(2, 2)', check: () => expect(target.add(2, 2)).toBe(4) }],
      },
      'rejected',
    ],
    [
      'killedBy throwing a TypeError',
      {
        killedBy: () => {
          if (target.mark === 'mutated') throw new TypeError('t');
        },
      },
      'rejected',
    ],
  ])('D5: the mutant is restored after %s', async ([, partial, settled], ctx) => {
    const outcome = await expectKilledByAssertion(ctx, {
      mutant: minus,
      killedBy: () => undefined,
      ...partial,
    }).then(
      () => 'resolved',
      () => 'rejected',
    );
    expect({ outcome, mark: target.mark, sum: target.add(1, 2) }).toEqual({
      outcome: settled,
      mark: 'original',
      sum: 3,
    });
  });

  it('D6: a plain Error whose message reads like a comparison is not a kill', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: minus,
        killedBy: () => {
          if (target.mark === 'mutated') throw new Error('expected 1 to be 2');
        },
      },
      'not-assertion',
      'expected 1 to be 2',
    );
  });

  it('D6: an AssertionError with no message is a kill', async (ctx) => {
    await expectKilledByAssertion(ctx, {
      mutant: minus,
      killedBy: () => {
        if (target.mark === 'mutated') throw new chai.AssertionError('');
      },
    });
  });

  it('D7: an async killedBy failing a comparison on the next tick is a kill', async (ctx) => {
    await expectKilledByAssertion(ctx, {
      mutant: minus,
      killedBy: async () => {
        await tick();
        expect(target.add(1, 2)).toBe(3);
      },
    });
  });

  it('D7: an async unreached failing on the next tick fails the mouth', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: minus,
        killedBy: () => expect(target.add(1, 2)).toBe(3),
        unreached: [
          {
            name: 'async add(2, 2)',
            check: async () => {
              await tick();
              expect(target.add(2, 2)).toBe(4);
            },
          },
        ],
      },
      'unreached',
      'async add(2, 2)',
    );
  });

  it('D7: an async apply and an async undo are awaited', async (ctx) => {
    const order: string[] = [];
    await expectKilledByAssertion(ctx, {
      mutant: {
        name: 'async minus',
        apply: async (defer) => {
          await tick();
          defer(async () => {
            await tick();
            target.add = originalAdd;
            order.push('restored');
          });
          target.add = (a, b) => a - b;
          order.push('applied');
        },
      },
      killedBy: () => expect(target.add(1, 2)).toBe(3),
    });
    order.push('returned');
    expect(order).toEqual(['applied', 'restored', 'returned']);
  });

  it.for<[string, Mutant['apply']]>([
    [
      'sync throw',
      () => {
        throw new Error('no such export');
      },
    ],
    [
      'async rejection',
      async () => {
        await tick();
        throw new Error('no such export');
      },
    ],
    ['no undo deferred', () => undefined],
  ])('D8: an apply that does not land (%s) fails as not applied', async ([, apply], ctx) => {
    const message = await lipFailure(
      ctx,
      {
        mutant: { name: 'broken apply', apply },
        killedBy: () => expect(target.add(1, 2)).toBe(3),
      },
      'apply-failed',
      'broken apply',
    );
    expect(message).not.toContain('survived');
  });

  it.for([
    ['after a kill', () => expect(target.add(1, 2)).toBe(3), 'none'],
    ['after a survival', () => expect(target.add(0, 0)).toBe(0), 'survived'],
  ] as const)(
    'D9: a restore that throws fails the mouth %s',
    async ([, killedBy, earlier], ctx) => {
      const message = await lipFailure(
        ctx,
        {
          mutant: {
            name: 'sticky',
            apply: (defer) => {
              defer(() => {
                throw new Error('cannot restore');
              });
              target.add = (a, b) => a - b;
            },
          },
          killedBy,
        },
        'restore-failed',
        'sticky',
        'cannot restore',
      );
      // What the mouth adds after "before that:" is the failure 3–4 had; a kill has none.
      expect(message.split('; before that: ')[1] ?? 'none').toContain(earlier);
    },
  );

  it('D9: an async restore that rejects fails the mouth', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: {
          name: 'sticky async',
          apply: (defer) => {
            defer(async () => {
              await tick();
              throw new Error('cannot restore');
            });
            target.add = (a, b) => a - b;
          },
        },
        killedBy: () => expect(target.add(1, 2)).toBe(3),
      },
      'restore-failed',
      'cannot restore',
    );
  });

  it('D10: a failing expect.soft (which does not throw) is a survival, not a kill', async (ctx) => {
    // expect.soft records its failure on the running test instead of throwing.
    // The record is put back before this test ends, so only the assertions
    // below decide its colour (the outer it is never turned red by the soft).
    const result = ctx.task.result;
    expect(result).toBeDefined();
    const saved = {
      state: result!.state,
      errors: result!.errors ? [...result!.errors] : undefined,
    };
    let recorded: unknown[] = [];
    let message = '';
    try {
      message = await lipFailure(
        ctx,
        { mutant: minus, killedBy: () => ctx.expect.soft(target.add(1, 2)).toBe(3) },
        'survived',
        'add returns a - b',
      );
    } finally {
      recorded = (result!.errors ?? []).slice(saved.errors?.length ?? 0).map((e) => e.name);
      result!.state = saved.state;
      result!.errors = saved.errors;
    }
    expect(recorded).toEqual(['AssertionError']);
    expect(message).not.toContain('not-assertion');
  });
});

/** A box with two changes, each undo deferred before its change; records undo order. */
type Box = { value: number; flag: string; undone: string[] };
function boxMutant(
  box: Box,
  opts: { undoThrows?: boolean; secondThrows?: boolean; name?: string } = {},
): Mutant {
  return {
    name: opts.name ?? 'box value 2',
    apply: (defer) => {
      defer(() => {
        box.value = 1;
        box.undone.push('value');
      });
      box.value = 2;
      if (opts.secondThrows) throw new Error('second change failed');
      defer(() => {
        box.flag = 'off';
        box.undone.push('flag');
        if (opts.undoThrows) throw new Error('cannot restore');
      });
      box.flag = 'on';
    },
  };
}
const freshBox = (): Box => ({ value: 1, flag: 'off', undone: [] });
const hang = (box: Box): Promise<never> | undefined =>
  box.value === 2 ? new Promise<never>(() => {}) : undefined;

describe('I-R: the undo is bound to the it’s own ctx and runs exactly once', () => {
  it.for<[string, (box: Box) => Partial<KilledByAssertionSpec>, boolean, string]>([
    ['killed', (box) => ({ killedBy: () => expect(box.value).toBe(1) }), false, 'resolved'],
    [
      'survived',
      (box) => ({ killedBy: () => expect(typeof box.value).toBe('number') }),
      false,
      'survived',
    ],
    [
      'not-assertion',
      (box) => ({
        killedBy: () => {
          if (box.value === 2) throw new TypeError('t');
        },
      }),
      false,
      'not-assertion',
    ],
    [
      'unreached failing',
      (box) => ({
        killedBy: () => expect(box.value).toBe(1),
        unreached: [{ name: 'value is 1', check: () => expect(box.value).toBe(1) }],
      }),
      false,
      'unreached',
    ],
    [
      'an undo throwing',
      (box) => ({ killedBy: () => expect(box.value).toBe(1) }),
      true,
      'restore-failed',
    ],
  ])(
    'I-R: each deferred undo runs once, in reverse, after %s',
    async ([, partial, undoThrows, kind], ctx) => {
      const box = freshBox();
      // Registered before the mouth, so it runs after the mouth's own handler.
      ctx.onTestFinished(() => {
        expect(box).toEqual({ value: 1, flag: 'off', undone: ['flag', 'value'] });
      });
      const outcome = await expectKilledByAssertion(ctx, {
        mutant: boxMutant(box, { undoThrows }),
        killedBy: () => undefined,
        ...partial(box),
      }).then(
        () => 'resolved',
        (e: unknown) => (e instanceof Error ? `${e.name} ${e.message}` : String(e)),
      );
      expect(outcome).toContain(kind);
      expect(box).toEqual({ value: 1, flag: 'off', undone: ['flag', 'value'] });
    },
  );

  it('I-R: when killedBy never settles, the undos run once when the it finishes', async (ctx) => {
    const box = freshBox();
    ctx.onTestFinished(() => {
      expect(box).toEqual({ value: 1, flag: 'off', undone: ['flag', 'value'] });
    });
    const lip = expectKilledByAssertion(ctx, {
      mutant: boxMutant(box),
      killedBy: () => hang(box),
    }).then(
      () => 'resolved',
      () => 'rejected',
    );
    // The short deadline outside the mouth stands in for the outer it's timeout.
    const settled = await Promise.race([
      lip,
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);
    expect({ settled, value: box.value, undone: box.undone }).toEqual({
      settled: 'pending',
      value: 2,
      undone: [],
    });
  });

  it('I-R: an apply that throws after one deferred change undoes it and fails as not applied', async (ctx) => {
    const box = freshBox();
    ctx.onTestFinished(() => {
      expect(box).toEqual({ value: 1, flag: 'off', undone: ['value'] });
    });
    const message = await lipFailure(
      ctx,
      {
        mutant: boxMutant(box, { secondThrows: true }),
        killedBy: () => expect(box.value).toBe(1),
      },
      'apply-failed',
      'box value 2',
      'second change failed',
    );
    expect(message).not.toContain('survived');
    expect(box).toEqual({ value: 1, flag: 'off', undone: ['value'] });
  });

  it('I-R: without a ctx nothing is applied and the mouth fails as not inside a test', async (ctx) => {
    const box = freshBox();
    await lipFailure(
      undefined as unknown as TestContext,
      { mutant: boxMutant(box), killedBy: () => expect(box.value).toBe(1) },
      'not inside a test',
      'box value 2',
    );
    expect(box).toEqual(freshBox());
    expect(ctx.task.name).toContain('without a ctx');
  });

  it('I-R: inside a test hook nothing is applied and the mouth fails as not inside a test', async (ctx) => {
    const box = freshBox();
    // vitest refuses ctx.onTestFinished inside a test hook; the check runs there.
    ctx.onTestFinished(async () => {
      await lipFailure(
        ctx,
        { mutant: boxMutant(box), killedBy: () => expect(box.value).toBe(1) },
        'not inside a test',
        'box value 2',
      );
      expect(box).toEqual(freshBox());
    });
  });

  describe('I-R: two concurrent its keep their own undos', () => {
    // The order is fixed by promises, not by the clock. A applies its mutant,
    // hangs under it and ends; its undo can only come from A's own ctx. Under
    // concurrency B's runTest has started before A's body runs (vitest awaits
    // the hooks first), so an undo bound to "the current test" would land on B.
    // B applies only after A's end (`aFinished`, resolved after A's own check):
    // two mutants at once are refused (`another mutant is applied`).
    // vitest puts every body and hook through maxConcurrency; with 1 slot (CI)
    // A's body ends before B's begins and A's hooks queue behind B, so B must not
    // wait for A there (it would hold the only slot). There A's mutant is still
    // applied while B runs, and B's mouth must refuse to apply.
    const boxes = { a: freshBox(), b: freshBox() };
    let aBodyDone = false;
    let finishA!: () => void;
    const aFinished = new Promise<void>((resolve) => {
      finishA = resolve;
    });
    /** Runs the mouth with a killedBy that hangs under the mutant; resolves once it hangs or fails. */
    const hangUnderMutant = (ctx: TestContext, box: Box, name: string): Promise<string> =>
      new Promise<string>((settled) => {
        void expectKilledByAssertion(ctx, {
          mutant: boxMutant(box, { name }),
          killedBy: () => {
            if (box.value !== 2) return undefined;
            settled('hung');
            return new Promise<never>(() => {});
          },
        }).catch((e: unknown) =>
          settled(e instanceof Error ? `${e.name} ${e.message}` : String(e)),
        );
      });

    it.concurrent('I-R: concurrent A is undone by the end of A', async (ctx) => {
      ctx.onTestFinished(() => {
        try {
          ctx.expect(boxes.a).toEqual({ value: 1, flag: 'off', undone: ['flag', 'value'] });
        } finally {
          finishA();
        }
      });
      ctx.expect(await hangUnderMutant(ctx, boxes.a, 'mutant A')).toBe('hung');
      ctx.expect(boxes.a.value).toBe(2);
      aBodyDone = true;
    });
    it.concurrent('I-R: concurrent B is undone by the end of B', async (ctx) => {
      const overlapping = !aBodyDone;
      ctx.onTestFinished(() => {
        const undone = overlapping ? ['flag', 'value'] : [];
        ctx.expect(boxes.b).toEqual({ value: 1, flag: 'off', undone });
      });
      if (overlapping) await aFinished;
      const outcome = await hangUnderMutant(ctx, boxes.b, 'mutant B');
      if (overlapping) {
        ctx.expect({ outcome, a: boxes.a.undone, b: boxes.b.value }).toEqual({
          outcome: 'hung',
          a: ['flag', 'value'],
          b: 2,
        });
      } else {
        ctx.expect(outcome).toContain('AssertionError');
        ctx.expect(outcome).toContain('another mutant is applied');
        ctx.expect(outcome).toContain('mutant A');
        ctx.expect(boxes.b).toEqual(freshBox());
      }
    });
  });
});

describe('I-R: one mutant at a time', () => {
  /** A promise and the function that resolves it. */
  const gate = (): { open: () => void; opened: Promise<void> } => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  };

  it('I-R: while the first mouth is still awaiting its undo, a second mouth is refused', async (ctx) => {
    const one = freshBox();
    const two = freshBox();
    const undoStarted = gate();
    const undoMayFinish = gate();
    const first = expectKilledByAssertion(ctx, {
      mutant: {
        name: 'slow undo',
        apply: (defer) => {
          defer(async () => {
            undoStarted.open();
            await undoMayFinish.opened;
            one.value = 1;
            one.undone.push('value');
          });
          one.value = 2;
        },
      },
      killedBy: () => expect(one.value).toBe(1),
    });
    void first.then(undefined, () => undoStarted.open());
    await undoStarted.opened;
    await lipFailure(
      ctx,
      { mutant: boxMutant(two, { name: 'mutant two' }), killedBy: () => expect(two.value).toBe(1) },
      'another mutant is applied',
      'mutant two',
      'slow undo',
    );
    expect({ one: one.value, two }).toEqual({ one: 2, two: freshBox() });
    undoMayFinish.open();
    await first;
    expect(one).toEqual({ value: 1, flag: 'off', undone: ['value'] });
    await expectKilledByAssertion(ctx, {
      mutant: boxMutant(two, { name: 'mutant two' }),
      killedBy: () => expect(two.value).toBe(1),
    });
    expect(two.undone).toEqual(['flag', 'value']);
  });

  it('I-R: a refused mouth sharing the same Mutant value does not clear the applied one', async (ctx) => {
    // One Mutant value used by three mouths (the usual module-level constant).
    // B's ctx is a stand-in whose onTestFinished handler is run by hand: that
    // is B's it ending while A's mutant is still applied.
    const shared = freshBox();
    const sharedMutant = boxMutant(shared, { name: 'shared' });
    const aMayFinish = gate();
    const aHangs = gate();
    const a = expectKilledByAssertion(ctx, {
      mutant: sharedMutant,
      killedBy: async () => {
        if (shared.value === 2) {
          aHangs.open();
          await aMayFinish.opened;
        }
        expect(shared.value).toBe(1);
      },
    });
    void a.then(undefined, () => aHangs.open());
    await aHangs.opened;
    const bHooks: Array<() => unknown> = [];
    const bCtx = { onTestFinished: (fn: () => unknown) => void bHooks.push(fn) };
    // B's and C's checks do not read the shared box, so their baselines pass
    // under A's mutant and they reach the one-at-a-time check.
    const killedBy = (): void => undefined;
    await lipFailure(
      bCtx as unknown as TestContext,
      { mutant: sharedMutant, killedBy },
      'another mutant is applied',
    );
    for (const hook of bHooks) await hook();
    await lipFailure(
      ctx,
      { mutant: sharedMutant, killedBy },
      'another mutant is applied',
      'shared',
    );
    expect({ value: shared.value, undone: shared.undone }).toEqual({ value: 2, undone: [] });
    aMayFinish.open();
    await a;
    expect(shared.undone).toEqual(['flag', 'value']);
  });

  it('I-R: while another mutant is applied, a second mouth applies nothing and fails', async (ctx) => {
    const one = freshBox();
    const two = freshBox();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hung!: () => void;
    const oneHangs = new Promise<void>((resolve) => {
      hung = resolve;
    });
    const first = expectKilledByAssertion(ctx, {
      mutant: boxMutant(one, { name: 'mutant one' }),
      killedBy: async () => {
        if (one.value === 2) {
          hung();
          await released;
        }
        expect(one.value).toBe(1);
      },
    });
    // If the first mouth fails instead of hanging, go on: `await first` reports it.
    void first.then(undefined, () => hung());
    await oneHangs;
    const message = await lipFailure(
      ctx,
      { mutant: boxMutant(two, { name: 'mutant two' }), killedBy: () => expect(two.value).toBe(1) },
      'another mutant is applied',
      'mutant two',
      'mutant one',
    );
    expect(message).not.toContain('survived');
    expect(two).toEqual(freshBox());
    release();
    await first;
    expect(one).toEqual({ value: 1, flag: 'off', undone: ['flag', 'value'] });
    // With the first undone, the next mouth applies as usual.
    await expectKilledByAssertion(ctx, {
      mutant: boxMutant(two, { name: 'mutant two' }),
      killedBy: () => expect(two.value).toBe(1),
    });
    expect(two).toEqual({ value: 1, flag: 'off', undone: ['flag', 'value'] });
  });

  it('I-R: after an apply that threw, the next mouth applies as usual', async (ctx) => {
    const box = freshBox();
    await lipFailure(
      ctx,
      { mutant: boxMutant(box, { secondThrows: true }), killedBy: () => expect(box.value).toBe(1) },
      'apply-failed',
    );
    const next = freshBox();
    await expectKilledByAssertion(ctx, {
      mutant: boxMutant(next, { name: 'next' }),
      killedBy: () => expect(next.value).toBe(1),
    });
    expect(next.undone).toEqual(['flag', 'value']);
  });

  describe('I-R: after the timeout path the next mouth applies as usual', () => {
    const stuck = freshBox();
    it('I-R: a mouth left hanging under its mutant when the it ends', async (ctx) => {
      let hung!: () => void;
      const hangs = new Promise<void>((resolve) => {
        hung = resolve;
      });
      void expectKilledByAssertion(ctx, {
        mutant: boxMutant(stuck, { name: 'stuck' }),
        killedBy: () => {
          if (stuck.value !== 2) return undefined;
          hung();
          return new Promise<never>(() => {});
        },
      }).catch(() => undefined);
      await hangs;
      expect(stuck.value).toBe(2);
    });
    it('I-R: the next it applies as usual once the hanging mouth was undone', async (ctx) => {
      expect(stuck).toEqual({ value: 1, flag: 'off', undone: ['flag', 'value'] });
      const next = freshBox();
      await expectKilledByAssertion(ctx, {
        mutant: boxMutant(next, { name: 'next' }),
        killedBy: () => expect(next.value).toBe(1),
      });
      expect(next.undone).toEqual(['flag', 'value']);
    });
  });
});

describe('I-R: a beforeAll ctx applies nothing', () => {
  // vitest gives beforeAll the suite, which has no onTestFinished: the mouth must
  // refuse as `not inside a test` before it touches the mutant.
  const box = freshBox();
  let message = '';
  beforeAll(async ({}, suite) => {
    message = await lipFailure(
      suite as unknown as TestContext,
      { mutant: boxMutant(box), killedBy: () => expect(box.value).toBe(1) },
      'not inside a test',
      'box value 2',
    );
  });

  it('I-R: inside beforeAll the mouth fails as not inside a test and applies nothing', () => {
    expect(message).toContain('not inside a test');
    expect(box).toEqual(freshBox());
  });
});

describe('I-R: an onTestFailed ctx applies nothing', () => {
  // The it fails on purpose so vitest runs the handler; the handler only records,
  // and the following it decides the colour (an it.fails would swallow a failed
  // record inside the handler).
  const box = freshBox();
  let recorded = 'not run';
  it.fails('I-R: an onTestFailed handler is refused (the it fails on purpose)', async (ctx) => {
    ctx.onTestFailed(async (failedCtx) => {
      recorded = await expectKilledByAssertion(failedCtx, {
        mutant: boxMutant(box, { name: 'onTestFailed mutant' }),
        killedBy: () => expect(box.value).toBe(1),
      }).then(
        () => 'resolved',
        (e: unknown) => (e instanceof Error ? `${e.name} ${e.message}` : String(e)),
      );
    });
    throw new Error('fail on purpose so onTestFailed runs');
  });

  it('I-R: the onTestFailed handler saw not inside a test and applied nothing', () => {
    expect(recorded).toContain('not inside a test');
    expect(recorded).toContain('onTestFailed mutant');
    expect(box).toEqual(freshBox());
  });
});

describe('I-R: a beforeEach ctx is accepted', () => {
  // beforeEach receives the test's own context, where onTestFinished is the real
  // one: the mouth applies, kills and undoes before the body runs.
  const box = freshBox();
  let outcome = 'not run';
  beforeEach(async (ctx) => {
    outcome = await expectKilledByAssertion(ctx, {
      mutant: boxMutant(box, { name: 'beforeEach mutant' }),
      killedBy: () => expect(box.value).toBe(1),
    }).then(
      () => 'resolved',
      (e: unknown) => (e instanceof Error ? `${e.name} ${e.message}` : String(e)),
    );
  });

  it('I-R: the beforeEach mouth resolved and left the box undone', () => {
    expect({ outcome, box }).toEqual({
      outcome: 'resolved',
      box: { value: 1, flag: 'off', undone: ['flag', 'value'] },
    });
  });
});

describe('I-R: an afterEach ctx is accepted', () => {
  // afterEach also receives the test's own context; onTestFinished still takes a
  // hook there (the test's onFinished list runs after afterEach). The first it
  // reads the state left by the previous it's afterEach, before this it's own
  // afterEach runs.
  const box = freshBox();
  let outcome = 'not run';
  afterEach(async (ctx) => {
    outcome = await expectKilledByAssertion(ctx, {
      mutant: boxMutant(box, { name: 'afterEach mutant' }),
      killedBy: () => expect(box.value).toBe(1),
    }).then(
      () => 'resolved',
      (e: unknown) => (e instanceof Error ? `${e.name} ${e.message}` : String(e)),
    );
  });

  it('I-R: the afterEach mouth has not run yet when the first body runs', () => {
    expect({ outcome, box }).toEqual({ outcome: 'not run', box: freshBox() });
  });

  it('I-R: the afterEach mouth resolved and left the box undone', () => {
    expect({ outcome, box }).toEqual({
      outcome: 'resolved',
      box: { value: 1, flag: 'off', undone: ['flag', 'value'] },
    });
  });
});

describe('I-K: only AssertionError and JestExtendError count as a comparison', () => {
  class HtmlElementTypeError extends Error {}
  class ComparisonFailedError extends Error {}
  const testingLibrary = Object.assign(new Error('Unable to find an element'), {
    name: 'TestingLibraryElementError',
  });
  const matcherResultOnly = Object.assign(new Error('m'), { matcherResult: { pass: false } });
  it.for([
    ['AssertionError (chai)', 'assertion', new chai.AssertionError('x')],
    ['JestExtendError (expect.extend)', 'assertion', caught(() => probe(1).toBeKilledProbeSum(2))],
    ['an Error with only an object matcherResult', 'other', matcherResultOnly],
    ['a TestingLibraryElementError-shaped Error', 'other', testingLibrary],
    ['an HtmlElementTypeError-shaped Error', 'other', new HtmlElementTypeError('h')],
    ['another type whose name ends in Error', 'other', new ComparisonFailedError('c')],
    ['TypeError', 'other', new TypeError('x is not a function')],
    ['plain Error saying "expected 1 to be 2"', 'other', new Error('expected 1 to be 2')],
    ['thrown string "AssertionError"', 'other', 'AssertionError'],
    ['plain object named AssertionError', 'other', { name: 'AssertionError', message: 'm' }],
    ["jest-dom's toBeInTheDocument(null)", 'other', caught(() => expect(null).toBeInTheDocument())],
    [
      "jest-dom's toHaveTextContent on a string",
      'other',
      caught(() => expect('str').toHaveTextContent('x')),
    ],
  ] as const)('I-K: %s → %s', ([, expected, value]) => {
    expect(isAssertionFailure(value) ? 'assertion' : 'other').toBe(expected);
  });

  it('I-K: a not-assertion message names the thrown type and the rewrite', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: minus,
        killedBy: () => {
          if (target.mark === 'mutated') throw new HtmlElementTypeError('not an element');
        },
      },
      'not-assertion',
      'HtmlElementTypeError',
      'queryBy',
      'not.toBeNull()',
    );
  });
});

describe('I-K: jest-dom and Testing Library through the mouth', () => {
  let el: HTMLElement;
  beforeEach(() => {
    el = document.createElement('span');
    el.dataset.testid = 'sum';
    el.textContent = '3';
    document.body.append(el);
  });
  afterEach(() => {
    el.remove();
  });
  const elementRemoved: Mutant = {
    name: 'sum element removed',
    apply: (defer) => {
      defer(() => {
        document.body.append(el);
      });
      el.remove();
    },
  };
  const query = (): HTMLElement | null => document.querySelector('[data-testid="sum"]');

  it('limit: toBeInTheDocument on a removed (null) element is not-assertion', async (ctx) => {
    await lipFailure(
      ctx,
      { mutant: elementRemoved, killedBy: () => expect(query()).toBeInTheDocument() },
      'not-assertion',
      'HtmlElementTypeError',
      'sum element removed',
    );
  });

  it('limit: getByTestId on a removed element is not-assertion', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: elementRemoved,
        killedBy: () => expect(getByTestId(document.body, 'sum')).toHaveTextContent('3'),
      },
      'not-assertion',
      'TestingLibraryElementError',
      'sum element removed',
    );
  });

  it('positive: queried, not.toBeNull first, then toBeInTheDocument, counts as killed', async (ctx) => {
    await expectKilledByAssertion(ctx, {
      mutant: elementRemoved,
      killedBy: () => {
        const found = query();
        expect(found).not.toBeNull();
        expect(found).toBeInTheDocument();
      },
    });
    expect(query()).toBe(el);
  });
});

describe('expectKilledByAssertion: what the mouth cannot tell apart (limit)', () => {
  it.for([
    ['.resolves', () => expect(Promise.resolve().then(() => target.add(1, 2))).resolves.toBe(3)],
    [
      'toThrow',
      () =>
        expect(() => {
          if (target.add(1, 2) === 3) throw new RangeError('three');
        }).toThrow(RangeError),
    ],
  ] as const)(
    'limit: through %s a TypeError from the mutant counts as killed',
    async ([, killedBy], ctx) => {
      await expectKilledByAssertion(ctx, { mutant: removed, killedBy });
      expect(target.mark).toBe('original');
    },
  );

  it('limit contrast: caught, then compared, the same TypeError is not-assertion', async (ctx) => {
    await lipFailure(
      ctx,
      {
        mutant: removed,
        killedBy: () => {
          const thrown = thrownOf(RangeError, () => {
            if (target.add(1, 2) === 3) throw new RangeError('three');
          });
          expect(thrown).toBeInstanceOf(RangeError);
        },
      },
      'not-assertion',
      'add removed',
      'TypeError',
    );
  });
});
