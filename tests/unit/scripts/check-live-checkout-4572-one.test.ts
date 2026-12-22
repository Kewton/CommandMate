/**
 * Issue #4572 (PR-2): the override table, one server, in the foreground. See check-live-checkout-4572-helpers.ts.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { itTellsOnce, overrideRows, runPlanned, TIMEOUT, TOLD_ONCE } from './check-live-checkout-4572-helpers';

describe(TOLD_ONCE, () => {
  itTellsOnce(overrideRows(1, ''));

  it('is not silenced by a mark inherited from outside', async () => {
    const { told } = await runPlanned({ flag: '', plans: [[true, true, true]], value: 'A' }, { CM_LIVE_CHECKOUT_TOLD: 'A' });
    expect(told).toHaveLength(1);
  }, TIMEOUT);
});
