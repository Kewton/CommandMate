/**
 * #4956: a bash's signal file and its stdout arrive by different roads, so a row that reads a variable from stdout after
 * a pause has to wait for both. The order that made S36 red is staged here: the test's event loop is held (no pipe is
 * read) until the bash has made the signal file.
 */
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { installBench, place, startBash, untilOr, outVars, type Bash } from './lock-bash-generation-bench-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

installBench();

/** Synchronous on purpose: no `await` in here, so nothing of the bash's stdout is read before this returns. */
function holdLoopUntilReached(b: Bash, stage: string, limitMs = 20000): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + limitMs;
  while (!b.reached(stage)) {
    if (Date.now() > end) throw new Error(`the bench did not reach ${stage}: ${b.err()}`);
    Atomics.wait(cell, 0, 0, 10);
  }
}

describe('a variable read at a pause (#4956)', () => {
  it('is there when the signal file is seen before the pipe has been read', async () => {
    const b = startBash('head', place('4956a'), 'vr', 'echo "TOKEN=t1"; lock_test_pause held', { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
    holdLoopUntilReached(b, 'held');
    expect(await untilOr(b, () => b.reached('held'))).toBe(true);
    expect(outVars(b.out()).TOKEN).toBe('t1');
    b.go('held');
    await b.exited;
  });
});
