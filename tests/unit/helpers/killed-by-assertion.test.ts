// @vitest-environment jsdom
/**
 * The mouth's own tests (Issue #4740 M3).
 *
 * Each wrong implementation D1–D10 named in the Issue has a case here whose
 * name carries its D number; each was checked by temporarily changing the
 * mouth into that wrong form and watching the case go red on a comparison.
 * The positive controls (toBe / toEqual / a caught throw / chai assert /
 * async / an `expect.extend` matcher) go through the same entry as the cases;
 * they extract the value before comparing, as the mouth's note asks, because
 * they are the examples callers copy. The `limit` cases pin what the mouth
 * cannot see (`.resolves` / `toThrow` wrapping a mutant's TypeError). The P2-1
 * cases check the undo from the outer it's `onTestFinished`.
 *
 * The invariants are pinned by the `I-R` (undo registered before apply, no
 * apply outside a test, the undo runs exactly once on every path) and `I-K`
 * (a closed set of comparison failures; everything else, jest-dom's type
 * errors included, is not-assertion) cases. The file runs in jsdom so that
 * jest-dom's matchers meet real elements.
 *
 * A failure of the mouth is never read as "it threw": {@link lipFailure} holds
 * the thrown value to `name === 'AssertionError'` and to the key words of the
 * message (the kind slug, the mutant's name, the check's name).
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
  onTestFinished,
  vi,
} from 'vitest';
import { getCurrentTest } from 'vitest/suite';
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

/** A mutant replacing `add`; restoring puts the original back and clears the mark. */
function addMutant(name: string, impl: (a: number, b: number) => number): Mutant {
  return {
    name,
    apply: () => {
      const before = target.add;
      target.add = impl;
      target.mark = 'mutated';
      return () => {
        target.add = before;
        target.mark = 'original';
      };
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

/** A matcher added by `expect.extend` (its failure is a JestExtendError, as jest-dom's are). */
expect.extend({
  toBeKilledProbeSum(received: number, expected: number) {
    return { pass: received === expected, message: () => `sum ${received} is not ${expected}` };
  },
});
const probe = (value: unknown) =>
  expect(value) as unknown as { toBeKilledProbeSum: (expected: number) => void };

/** The mouth must reject with its own AssertionError whose message holds every key word. */
async function lipFailure(spec: KilledByAssertionSpec, ...words: string[]): Promise<string> {
  const err: unknown = await expectKilledByAssertion(spec).then(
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
  it.each([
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
  ])('%s failing under the mutant counts as killed', async (_label, killedBy) => {
    await expectKilledByAssertion({
      mutant: minus,
      killedBy,
      unreached: [{ name: 'add(0, 0)', check: () => expect(target.add(0, 0)).toBe(0) }],
    });
    expect(target.mark).toBe('original');
  });

  it('a vi.spyOn mutant restored by mockRestore counts as killed', async () => {
    await expectKilledByAssertion({
      mutant: {
        name: 'spy add returns 0',
        apply: () => {
          const spy = vi.spyOn(target, 'add').mockReturnValue(0);
          return () => spy.mockRestore();
        },
      },
      killedBy: () => expect(target.add(1, 2)).toBe(3),
    });
    expect(target.add(1, 2)).toBe(3);
  });
});

describe('isAssertionFailure', () => {
  const extendFailure = (() => {
    try {
      probe(1).toBeKilledProbeSum(2);
    } catch (err) {
      return err;
    }
    return 'no failure';
  })();
  const jestShaped = Object.assign(new Error('jest'), {
    matcherResult: { pass: false, message: '' },
  });
  it.each([
    ['chai AssertionError without a message', new chai.AssertionError(''), 'assertion'],
    ['jest-shaped matcherResult object', jestShaped, 'assertion'],
    ['expect.extend matcher failure (JestExtendError)', extendFailure, 'assertion'],
    ['TypeError', new TypeError('x is not a function'), 'other'],
    ['plain Error saying "expected 1 to be 2"', new Error('expected 1 to be 2'), 'other'],
    [
      'matcherResult that is not an object',
      Object.assign(new Error('m'), { matcherResult: true }),
      'other',
    ],
    ['thrown string "AssertionError"', 'AssertionError', 'other'],
    ['plain object named AssertionError', { name: 'AssertionError', message: 'm' }, 'other'],
  ])('%s → %s', (_label, value, expected) => {
    expect(isAssertionFailure(value) ? 'assertion' : 'other').toBe(expected);
  });
});

describe('expectKilledByAssertion: wrong implementations D1–D10', () => {
  it('D1: a TypeError under the mutant is not a kill', async () => {
    await lipFailure(
      {
        mutant: removed,
        killedBy: () => expect(target.add(1, 2)).toBe(3),
      },
      'not-assertion',
      'add removed',
      'TypeError',
    );
  });

  it.each([
    ['thrown string', 'boom'],
    ['thrown plain object', { name: 'AssertionError' }],
  ])('D1: a %s under the mutant is not a kill', async (_label, thrown) => {
    await lipFailure(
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

  it('D2: an unreached check that fails only under the mutant fails the mouth', async () => {
    await lipFailure(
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

  it.each([
    ['a timeout', new Error('Test timed out in 5000ms.'), 'Test timed out'],
    [
      'an import failure',
      Object.assign(new Error("Cannot find module './gone'"), {
        code: 'ERR_MODULE_NOT_FOUND',
      }),
      'Cannot find module',
    ],
  ])('D3: %s under the mutant is not a kill', async (_label, thrown, word) => {
    await lipFailure(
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

  it('D4: a killedBy that fails without the mutant fails the baseline', async () => {
    const message = await lipFailure(
      { mutant: minus, killedBy: () => expect(1).toBe(2) },
      'baseline',
      'add returns a - b',
      'killedBy',
    );
    expect(message).not.toContain('survived');
  });

  it('D4: an unreached check that fails without the mutant fails the baseline', async () => {
    await lipFailure(
      {
        mutant: minus,
        killedBy: () => expect(target.add(1, 2)).toBe(3),
        unreached: [{ name: 'always red', check: () => expect(1).toBe(2) }],
      },
      'baseline',
      'always red',
    );
  });

  it.each<[string, Partial<KilledByAssertionSpec>, string]>([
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
  ])('D5: the mutant is restored after %s', async (_label, partial, settled) => {
    const outcome = await expectKilledByAssertion({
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

  it('D6: a plain Error whose message reads like a comparison is not a kill', async () => {
    await lipFailure(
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

  it('D6: an AssertionError with no message is a kill', async () => {
    await expectKilledByAssertion({
      mutant: minus,
      killedBy: () => {
        if (target.mark === 'mutated') throw new chai.AssertionError('');
      },
    });
  });

  it('D7: an async killedBy failing a comparison on the next tick is a kill', async () => {
    await expectKilledByAssertion({
      mutant: minus,
      killedBy: async () => {
        await tick();
        expect(target.add(1, 2)).toBe(3);
      },
    });
  });

  it('D7: an async unreached failing on the next tick fails the mouth', async () => {
    await lipFailure(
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

  it('D7: an async apply and an async restore are awaited', async () => {
    const order: string[] = [];
    await expectKilledByAssertion({
      mutant: {
        name: 'async minus',
        apply: async () => {
          await tick();
          target.add = (a, b) => a - b;
          order.push('applied');
          return async () => {
            await tick();
            target.add = originalAdd;
            order.push('restored');
          };
        },
      },
      killedBy: () => expect(target.add(1, 2)).toBe(3),
    });
    order.push('returned');
    expect(order).toEqual(['applied', 'restored', 'returned']);
  });

  it.each([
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
    ['no restore function', () => undefined as unknown as () => void],
  ])('D8: an apply that does not land (%s) fails as not applied', async (_label, apply) => {
    const message = await lipFailure(
      {
        mutant: { name: 'broken apply', apply },
        killedBy: () => expect(target.add(1, 2)).toBe(3),
      },
      'apply-failed',
      'broken apply',
    );
    expect(message).not.toContain('survived');
  });

  it.each([
    ['after a kill', () => expect(target.add(1, 2)).toBe(3), 'none'],
    ['after a survival', () => expect(target.add(0, 0)).toBe(0), 'survived'],
  ])('D9: a restore that throws fails the mouth %s', async (_label, killedBy, earlier) => {
    const message = await lipFailure(
      {
        mutant: {
          name: 'sticky',
          apply: () => {
            target.add = (a, b) => a - b;
            return () => {
              throw new Error('cannot restore');
            };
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
  });

  it('D9: an async restore that rejects fails the mouth', async () => {
    await lipFailure(
      {
        mutant: {
          name: 'sticky async',
          apply: () => {
            target.add = (a, b) => a - b;
            return async () => {
              await tick();
              throw new Error('cannot restore');
            };
          },
        },
        killedBy: () => expect(target.add(1, 2)).toBe(3),
      },
      'restore-failed',
      'cannot restore',
    );
  });

  it('D10: a failing expect.soft (which does not throw) is a survival, not a kill', async () => {
    // expect.soft records its failure on the running test instead of throwing.
    // The record is put back before this test ends, so only the assertions
    // below decide its colour (the outer it is never turned red by the soft).
    const task = getCurrentTest();
    expect(task?.result).toBeDefined();
    const result = task!.result!;
    const saved = { state: result.state, errors: result.errors ? [...result.errors] : undefined };
    let recorded: unknown[] = [];
    let message = '';
    try {
      message = await lipFailure(
        {
          mutant: minus,
          killedBy: () => expect.soft(target.add(1, 2)).toBe(3),
        },
        'survived',
        'add returns a - b',
      );
    } finally {
      recorded = (result.errors ?? []).slice(saved.errors?.length ?? 0).map((e) => e.name);
      result.state = saved.state;
      result.errors = saved.errors;
    }
    expect(recorded).toEqual(['AssertionError']);
    expect(message).not.toContain('not-assertion');
  });
});

describe('expectKilledByAssertion: the undo also runs when the outer it finishes (P2-1)', () => {
  // These use their own box, not `target`: afterEach resets `target` before
  // onTestFinished runs, which would hide a missing undo. onTestFinished
  // handlers run last-registered first, so a check registered before the mouth
  // runs after the mouth's own handler.
  function boxMutant(box: { mark: string; undos: number }): Mutant {
    return {
      name: 'box mutated',
      apply: () => {
        box.mark = 'mutated';
        return () => {
          box.mark = 'original';
          box.undos += 1;
        };
      },
    };
  }

  it('P2-1: a killedBy that never settles is undone when the outer it finishes', async () => {
    const box = { mark: 'original', undos: 0 };
    onTestFinished(() => {
      expect(box).toEqual({ mark: 'original', undos: 1 });
    });
    const lip = expectKilledByAssertion({
      mutant: boxMutant(box),
      killedBy: () => (box.mark === 'mutated' ? new Promise<never>(() => {}) : undefined),
    }).then(
      () => 'resolved',
      () => 'rejected',
    );
    // The short deadline outside the mouth stands in for the outer it's timeout.
    const settled = await Promise.race([
      lip,
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);
    expect({ settled, mark: box.mark, undos: box.undos }).toEqual({
      settled: 'pending',
      mark: 'mutated',
      undos: 0,
    });
  });

  it('P2-1: an undo that ran when the mouth settled does not run again at the end', async () => {
    const box = { mark: 'original', undos: 0 };
    onTestFinished(() => {
      expect(box).toEqual({ mark: 'original', undos: 1 });
    });
    await expectKilledByAssertion({
      mutant: boxMutant(box),
      killedBy: () => expect(box.mark).toBe('original'),
    });
    expect(box).toEqual({ mark: 'original', undos: 1 });
  });
});

describe('expectKilledByAssertion: what the mouth cannot tell apart (limit)', () => {
  it.each([
    ['.resolves', () => expect(Promise.resolve().then(() => target.add(1, 2))).resolves.toBe(3)],
    [
      'toThrow',
      () =>
        expect(() => {
          if (target.add(1, 2) === 3) throw new RangeError('three');
        }).toThrow(RangeError),
    ],
  ])('limit: through %s a TypeError from the mutant counts as killed', async (_label, killedBy) => {
    await expectKilledByAssertion({ mutant: removed, killedBy });
    expect(target.mark).toBe('original');
  });

  it('limit contrast: caught, then compared, the same TypeError is not-assertion', async () => {
    await lipFailure(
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

describe('I-R: outside a test the mouth does not apply', () => {
  const seen = { applies: 0, mark: 'original', err: undefined as unknown };
  beforeAll(async () => {
    seen.err = await expectKilledByAssertion({
      mutant: {
        name: 'applied in beforeAll',
        apply: () => {
          seen.applies += 1;
          seen.mark = 'mutated';
          return () => {
            seen.mark = 'original';
          };
        },
      },
      killedBy: () => expect(seen.mark).toBe('original'),
    }).then(
      () => 'resolved',
      (e: unknown) => e,
    );
  });

  it('I-R: called from beforeAll it never applies and fails with its own AssertionError', () => {
    expect({ applies: seen.applies, mark: seen.mark }).toEqual({ applies: 0, mark: 'original' });
    expect(seen.err).toBeInstanceOf(Error);
    const { name, message } = seen.err as Error;
    expect(name).toBe('AssertionError');
    expect(message).toContain('applied in beforeAll');
    expect(message).toContain('not inside a test');
  });
});

describe('I-R: after apply the undo runs exactly once on every path', () => {
  type Box = { value: number; undos: number };
  function boxMutant(box: Box, undoThrows = false): Mutant {
    return {
      name: 'box value 2',
      apply: () => {
        box.value = 2;
        return () => {
          box.value = 1;
          box.undos += 1;
          if (undoThrows) throw new Error('cannot restore');
        };
      },
    };
  }
  const paths: Array<[string, (box: Box) => Partial<KilledByAssertionSpec>, boolean, string]> = [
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
      'undo throwing',
      (box) => ({ killedBy: () => expect(box.value).toBe(1) }),
      true,
      'restore-failed',
    ],
  ];
  it.each(paths)('I-R: the undo runs once after %s', async (_label, partial, undoThrows, kind) => {
    const box: Box = { value: 1, undos: 0 };
    // Registered before the mouth, so it runs after the mouth's own handler.
    onTestFinished(() => {
      expect(box).toEqual({ value: 1, undos: 1 });
    });
    const outcome = await expectKilledByAssertion({
      mutant: boxMutant(box, undoThrows),
      killedBy: () => undefined,
      ...partial(box),
    }).then(
      () => 'resolved',
      (e: unknown) => (e instanceof Error ? `${e.name} ${e.message}` : String(e)),
    );
    expect(outcome).toContain(kind);
    expect(box).toEqual({ value: 1, undos: 1 });
  });
});

describe('I-K: only the closed set counts as a comparison failure', () => {
  class HtmlElementTypeError extends Error {}
  class NodeTypeError extends Error {}
  class ExtraTypeError extends TypeError {}
  const renamed = Object.assign(new Error('renamed'), { name: 'ComparisonError' });
  const caught = (run: () => unknown): unknown => {
    try {
      run();
    } catch (err) {
      return err;
    }
    return 'no failure';
  };
  it.each([
    ['AssertionError (chai)', new chai.AssertionError('x'), 'assertion'],
    ['JestExtendError (expect.extend)', caught(() => probe(1).toBeKilledProbeSum(2)), 'assertion'],
    [
      'object matcherResult',
      Object.assign(new Error('m'), { matcherResult: { pass: false } }),
      'assertion',
    ],
    ['an HtmlElementTypeError-shaped Error', new HtmlElementTypeError('h'), 'other'],
    ['a NodeTypeError-shaped Error', new NodeTypeError('n'), 'other'],
    ['an Error renamed ComparisonError', renamed, 'other'],
    ['a TypeError subclass', new ExtraTypeError('t'), 'other'],
    ["jest-dom's toBeInTheDocument(null)", caught(() => expect(null).toBeInTheDocument()), 'other'],
    [
      "jest-dom's toHaveTextContent on a string",
      caught(() => expect('str').toHaveTextContent('x')),
      'other',
    ],
  ])('I-K: %s → %s', (_label, value, expected) => {
    expect(isAssertionFailure(value) ? 'assertion' : 'other').toBe(expected);
  });
});

describe('I-K: jest-dom through the mouth', () => {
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
    apply: () => {
      el.remove();
      return () => {
        document.body.append(el);
      };
    },
  };
  const query = (): HTMLElement | null => document.querySelector('[data-testid="sum"]');

  it('limit: toBeInTheDocument on a removed (null) element is not-assertion', async () => {
    await lipFailure(
      { mutant: elementRemoved, killedBy: () => expect(query()).toBeInTheDocument() },
      'not-assertion',
      'sum element removed',
      'toBeInTheDocument',
    );
  });

  it('positive: not.toBeNull first, then toBeInTheDocument, counts as killed', async () => {
    await expectKilledByAssertion({
      mutant: elementRemoved,
      killedBy: () => {
        const found = query();
        expect(found).not.toBeNull();
        expect(found).toBeInTheDocument();
      },
    });
    expect(query()).toBe(el);
  });

  it('positive: getBy… then toHaveTextContent counts as killed', async () => {
    await expectKilledByAssertion({
      mutant: {
        name: 'sum text -1',
        apply: () => {
          el.textContent = '-1';
          return () => {
            el.textContent = '3';
          };
        },
      },
      killedBy: () => expect(getByTestId(document.body, 'sum')).toHaveTextContent('3'),
    });
  });
});
