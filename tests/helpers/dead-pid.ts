/**
 * A pid that really existed and has exited, for the tests that write a dead holder (Issue #4544 PR-b).
 *
 * The tests that write a "dead holder" used to define this nine times: spawn a child, wait for it, hand
 * back its pid. Once handed back, the pid can be taken by another process before the lock under test
 * reads it; a real kill(pid, 0) then answers "alive" and an assertion that assumed death wobbles (the
 * kind of #4621). So every pid is checked to answer ESRCH when it is handed out, and one that reads
 * alive (reused) is replaced by another reaped child's. A kept pid (keptDeadPid) is checked once, when
 * first handed out, and stays the same after.
 *
 * Only the pid is used: which program the child runs does not matter, so it is one `/bin/sh -c :`
 * (the cheapest child that exists on every machine the tests run on). `spawnSync` waits for it, so
 * nothing is left running and no file is written.
 */
import { spawnSync } from 'node:child_process';

/** How many reaped children deadPid() tries before it gives up (each one's pid re-checked with kill -0). */
export const DEAD_PID_TRIES = 5;

/** Whether kill(pid, 0) answers ESRCH. EPERM (a process of another user) is alive. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** The pid of a child that ran and was reaped. */
function reapedChild(): number {
  const r = spawnSync('/bin/sh', ['-c', ':'], { stdio: 'ignore' });
  if (r.error || typeof r.pid !== 'number' || r.pid <= 0) {
    throw new Error(`test bench: deadPid() could not spawn a child to reap (${r.error?.message ?? `pid ${String(r.pid)}`})`);
  }
  return r.pid;
}

/** A pid that existed and has exited (reaped): kill -0 answers ESRCH at the moment it is returned. */
export function deadPid(): number {
  const tried: number[] = [];
  for (let i = 0; i < DEAD_PID_TRIES; i++) {
    const pid = reapedChild();
    if (gone(pid)) return pid;
    tried.push(pid);
  }
  throw new Error(`test bench: deadPid() found no dead pid — the ${DEAD_PID_TRIES} reaped children's pids all read alive on kill -0 (reused): ${tried.join(', ')}`);
}

/**
 * A dead pid kept across calls (one per call of this function), for a harness whose callers write the
 * same dead pid in more than one place and compare it (a record written with X, a stub or probe asked
 * about X). It is decided once, by deadPid() (ESRCH checked) on the first call, and never replaced after:
 * replacing it mid-test would make the X already written and the X asked about disagree (#4621).
 */
export function keptDeadPid(): () => number {
  let kept: number | null = null;
  return () => {
    if (kept === null) kept = deadPid();
    return kept;
  };
}
