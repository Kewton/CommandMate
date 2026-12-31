/**
 * #4956: a bash's signal file and its stdout arrive by different roads, so a row that reads a variable from stdout after
 * a pause has to wait for both. The order that made S36 red is staged here: the test's event loop is held (no pipe is
 * read) until the bash has made the signal file.
 */
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { installBench, place, startBash, untilOr, untilReached, reachedWith, outVars, type Bash } from './lock-bash-generation-bench-4559';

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
  it('[positive control] is missing when the signal file alone is waited for and the pipe has not been read', async () => {
    const b = startBash('head', place('4956p'), 'vr', 'echo "TOKEN=t1"; lock_test_pause held', { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
    holdLoopUntilReached(b, 'held');
    expect(await untilOr(b, () => b.reached('held'))).toBe(true);
    expect(outVars(b.out()).TOKEN).toBeUndefined();
    b.go('held');
    await b.exited;
  });

  it('is there when the signal file is seen before the pipe has been read', async () => {
    const b = startBash('head', place('4956a'), 'vr', 'echo "TOKEN=t1"; lock_test_pause held', { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
    holdLoopUntilReached(b, 'held');
    expect(await untilReached(b, 'held', 'TOKEN')).toBe(true);
    expect(outVars(b.out()).TOKEN).toBe('t1');
    b.go('held');
    await b.exited;
  });

  it('a line cut before its newline has not arrived', async () => {
    const b = startBash('head', place('4956c'), 'vr', 'printf "TOKEN=t"; lock_test_pause held', { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
    expect(await untilOr(b, () => b.reached('held') && b.out() === 'TOKEN=t')).toBe(true);
    expect(reachedWith(b, 'held', 'TOKEN')).toBe(false);
    b.go('held');
    await b.exited;
  });

  it('a signal file without the line is not enough', async () => {
    const b = startBash('head', place('4956n'), 'vr', 'echo "OTHER=1"; lock_test_pause held', { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
    expect(await untilOr(b, () => b.reached('held') && b.out() === 'OTHER=1\n')).toBe(true);
    expect(reachedWith(b, 'held', 'TOKEN')).toBe(false);
    b.go('held');
    await b.exited;
  });

  it('the line without the signal file is not enough', async () => {
    const b = startBash('head', place('4956s'), 'vr', 'echo "TOKEN=t1"; lock_test_pause other', { CM_VERIFY_TEST_HANDOFF: 'pause:other' });
    expect(await untilOr(b, () => b.reached('other') && b.out() === 'TOKEN=t1\n')).toBe(true);
    expect(reachedWith(b, 'held', 'TOKEN')).toBe(false);
    b.go('other');
    await b.exited;
  });
});
