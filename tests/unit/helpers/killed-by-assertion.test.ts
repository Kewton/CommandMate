/**
 * The mouth's own tests (Issue #4740 M3).
 *
 * Each wrong implementation D1–D10 named in the Issue has a case here whose
 * name carries its D number; each was checked by temporarily changing the
 * mouth into that wrong form and watching the case go red on a comparison.
 * The positive controls (toBe / toEqual / toThrow / chai assert / async) go
 * through the same entry as the cases.
 *
 * A failure of the mouth is never read as "it threw": {@link lipFailure} holds
 * the thrown value to `name === 'AssertionError'` and to the key words of the
 * message (the kind slug, the mutant's name, the check's name).
 */

import { afterEach, assert, chai, describe, expect, it, vi } from 'vitest';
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
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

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
      'toThrow',
      () =>
        expect(() => {
          if (target.add(1, 2) === 3) throw new RangeError('three');
        }).toThrow(RangeError),
    ],
    ['chai assert.equal', () => assert.equal(target.add(1, 2), 3)],
    ['async resolves.toBe', () => expect(Promise.resolve(target.add(1, 2))).resolves.toBe(3)],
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
  const jestShaped = Object.assign(new Error('jest'), {
    matcherResult: { pass: false, message: '' },
  });
  it.each([
    ['chai AssertionError without a message', new chai.AssertionError(''), 'assertion'],
    ['jest-shaped matcherResult object', jestShaped, 'assertion'],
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
        mutant: addMutant('add removed', undefined as unknown as (a: number, b: number) => number),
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
    ['after a kill', () => expect(target.add(1, 2)).toBe(3), ''],
    ['after a survival', () => expect(target.add(0, 0)).toBe(0), 'survived'],
  ])('D9: a restore that throws fails the mouth %s', async (_label, killedBy, earlier) => {
    await lipFailure(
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
      earlier,
    );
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
    const saved = { state: result.state, errors: result.errors };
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
      recorded = (result.errors ?? []).map((e) => e.name);
      result.state = saved.state;
      result.errors = saved.errors;
    }
    expect(recorded).toEqual(['AssertionError']);
    expect(message).not.toContain('not-assertion');
  });
});
