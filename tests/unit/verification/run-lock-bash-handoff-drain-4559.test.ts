/**
 * #4559 PR-3b (re-instruction 2): a UAT `up` whose hand-off failed after the link (tmp / mv) releases the lock — the rows are
 * in run-lock-bash-handoff-drain-4559.rows.ts (with what they cover of the contract's item table).
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe } from 'vitest';
import { defineCoveredRows } from './lock-bash-generation-items-4559';
import { UAT_DRAIN_ROWS, drainCleanup, drainSetup } from './run-lock-bash-handoff-drain-4559.rows';

beforeEach(drainSetup);
afterEach(drainCleanup);

describe('#4559 PR-3b: up\'s failed hand-off after the link (tmp / mv) — the release empties the never-signalled group', () => {
  defineCoveredRows(UAT_DRAIN_ROWS);
});
