/**
 * #4559 PR-3b: the bash generation chain — the Issue's acceptance in bash (T2 stopped recoverer, T2 SIGSTOP, T4 concurrent
 * takers, T6 bash recoverer × a bash / JS successor) and the atoms and invariants the S table runs as one. The rows (with
 * the contract's item IDs they cover) are in machine-lock-generation-bash-4559.rows.ts; the bench is
 * lock-bash-generation-bench-4559 (private directories under os.tmpdir(), every bash and child group killed after each row).
 *
 * @vitest-environment node
 */
import { describe, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { installBench } from './lock-bash-generation-bench-4559';
import { defineCoveredRows } from './lock-bash-generation-items-4559';
import { BASH_GEN_ROWS } from './machine-lock-generation-bash-4559.rows';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });
installBench();

describe('#4559 PR-3b: the bash generation chain — acceptance, atoms and invariants', () => {
  defineCoveredRows(BASH_GEN_ROWS);
});
