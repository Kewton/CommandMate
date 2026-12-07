/**
 * #4559 PR-3b (redirect 7): the heavy bash fault table — every scened entry, every reached (point, value), at every k.
 * Not run by the normal unit gate: the leader runs it once per PR on a copy with CM_LOCK_FAULT_TABLE_FULL=1 (vitest.config,
 * verify.yaml, package.json and CI are not changed). The rows are the normal table's generator at every k (the normal
 * table checks that its rows are a part of these).
 */
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { BASH_SCENARIOS, runRow } from './lock-bash-fault-rows-4559';
import { rowKey, tableRows } from './lock-bash-fault-table-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const FULL = process.env.CM_LOCK_FAULT_TABLE_FULL === '1';

describe.runIf(FULL)('#4559 the heavy bash fault table (every k)', () => {
  // the rows are generated (26 discovery runs) only when the table runs: a skipped suite is still collected
  const rows = FULL ? tableRows('all') : [];
  it('has rows for every scened entry', () => {
    expect(new Set(rows.map((r) => r.entry)).size).toBe(Object.keys(BASH_SCENARIOS).length);
  });
  if (rows.length)
    it.each(rows.map((r) => [rowKey(r), r] as const))('%s', (_key, r) => {
      const x = runRow(r);
      expect(
        x.failures.filter((f) => f.kind !== 'known'),
        JSON.stringify(x.bash),
      ).toEqual([]);
    });
});
