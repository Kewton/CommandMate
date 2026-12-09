/**
 * #4559 PR-3b (re-instruction 3): the handles of the `it`s of existing test files that cover items of the contract's item
 * table (lock-bash-generation-items-4559.json). Each test file makes its `it` through the handle (`<handle>.it(` /
 * `<handle>.each(`); lock-bash-generation-items-4559.test.ts checks the handle is used in that file.
 */
import { coveredIt } from './lock-bash-generation-items-4559';

/** Decision 2: every cell of supervisor-lock-machine-lock-4288 expects the by-path chain's shape (chainShape = chainOf). */
export const D2_CELLS = coveredIt({
  id: 'D2/cells',
  covers: ['D2.supervisor-118'],
  file: 'scripts/agent-health/supervisor-lock-machine-lock-4288.test.ts',
  handle: 'D2_CELLS',
});

/** Decision 3: the successor of the needs-head race is the copy before PR-3b (lock-release-invariant-4288, 2 its). */
export const D3_INVARIANT = coveredIt({
  id: 'D3/invariant',
  covers: ['D3.old-copy-successor', 'I11'],
  file: 'verification/lock-release-invariant-4288.test.ts',
  handle: 'D3_INVARIANT',
});

/** Decision 3: the stalled recoverer's rows of supervisor-lock-procs-4288 (2 its). */
export const D3_PROCS = coveredIt({
  id: 'D3/procs',
  covers: ['D3.old-copy-successor'],
  file: 'scripts/agent-health/supervisor-lock-procs-4288.test.ts',
  handle: 'D3_PROCS',
});

/** Decision 4: lock-extract-rmdir-4288 P2 — bash's first unknown of a REAL failure is gen-dir-mkdir. */
export const D4_REAL = coveredIt({
  id: 'D4/real',
  covers: ['D4.extract-rmdir-first-point'],
  file: 'verification/lock-extract-rmdir-4288.test.ts',
  handle: 'D4_REAL',
});

/** T5: the copies before PR-3b × the new version (machine-lock-generation-mixed-4559, 4 its). */
export const T5_MIXED = coveredIt({
  id: 'T5/mixed',
  covers: ['T5.mixed-old-copies', 'I3'],
  file: 'verification/machine-lock-generation-mixed-4559.test.ts',
  handle: 'T5_MIXED',
});

export const COVERED_ITS = [D2_CELLS, D3_INVARIANT, D3_PROCS, D4_REAL, T5_MIXED];
