/**
 * Issue #4572 (PR-2): the override table, one server, --daemon. See check-live-checkout-4572-helpers.ts.
 *
 * @vitest-environment node
 */
import { describe } from 'vitest';
import { itTellsOnce, overrideRows, TOLD_ONCE } from './check-live-checkout-4572-helpers';

describe(TOLD_ONCE, () => {
  itTellsOnce(overrideRows(1, ' --daemon'));
});
