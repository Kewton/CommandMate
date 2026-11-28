/**
 * A pid that really existed and has exited, for the tests that write a dead holder (Issue #4544 PR-b).
 *
 * Skeleton (the first commit of PR-b): the tests in tests/unit/helpers/dead-pid-4544.test.ts are red
 * against it on purpose.
 */

/** How many reaped children deadPid() tries before it gives up (each one's pid re-checked with kill -0). */
export const DEAD_PID_TRIES = 5;

export function deadPid(): number {
  throw new Error('deadPid: not implemented');
}

export function keptDeadPid(): () => number {
  return () => {
    throw new Error('keptDeadPid: not implemented');
  };
}
