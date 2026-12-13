/**
 * #4559 PR-3b (redirect 17 (2)): the bench's I10 — no bash a row started outlives the row. A bash stopped in
 * lock_test_pause (it waits for its `.go` for ever) is killed and reaped by reapStarted whichever way the row ends, and
 * a process left with its cwd in a row's private directory is found (the file's afterAll is red on it).
 *
 * Origin: pid 53329 (`lock_acquire x 1; echo "rc=$?"; lock_test_pause held; …`, parent launchd) lived 19 hours in the
 * work tree — machine-lock-generation-mixed-4559.test.ts's T5 row (develop's, #4559 PR-2), whose paused bash is started
 * by lock-holder-identity-4558-harness's startPausedBash (not tracked by the file's afterEach) and released only by
 * `hold.go('held')` after the expects: an expect that failed before it left the bash waiting.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { installBench, killStarted, place, processesWithCwdUnder, reapStarted, startBash, untilOr } from './lock-bash-generation-bench-4559';
import { runBashScene, type Scene } from './lock-bash-fault-rows-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });
installBench();

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('I10: a paused bash never outlives its row', () => {
  it('a bash stopped in lock_test_pause and never let go is killed and reaped', async () => {
    const p = place('reap');
    const b = startBash('head', p, 'vr', 'lock_acquire x 1; echo "rc=$?"; lock_test_pause held; lock_release "$LOCK_PATH" "$LOCK_TOKEN"', {
      CM_VERIFY_TEST_HANDOFF: 'pause:held',
    });
    expect(await untilOr(b, () => b.reached('held'))).toBe(true);
    const pid = b.child.pid ?? 0;
    expect(alive(pid)).toBe(true);
    // the row "fails" here: nobody writes held.go
    await reapStarted();
    expect(alive(pid)).toBe(false);
    expect(b.child.signalCode).toBe('SIGKILL');
  });

  it('negative control: a process with its cwd in a row’s directory is found (and nothing once it is gone)', async () => {
    const p = place('cwd');
    const dir = path.join(p.base, 'left');
    fs.mkdirSync(dir);
    const c = spawn('/bin/sleep', ['30'], { cwd: dir, stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 100));
      expect(processesWithCwdUnder([p.base]).some((l) => l.startsWith(`${c.pid} `))).toBe(true);
    } finally {
      c.kill('SIGKILL');
      await new Promise((r) => c.once('exit', r));
    }
    expect(processesWithCwdUnder([p.base]).some((l) => l.startsWith(`${c.pid} `))).toBe(false);
  });

  it('killStarted alone (a row checking it) leaves the reap to afterEach, which still sees the bash gone', async () => {
    const p = place('kill');
    const b = startBash('head', p, 'vr', 'lock_test_pause held', { CM_VERIFY_TEST_HANDOFF: 'pause:held' });
    expect(await untilOr(b, () => b.reached('held'))).toBe(true);
    killStarted();
    await b.exited;
    await reapStarted();
  });
});

describe('I10 for the fault tables (redirect 23 P3): a spawnSync run that leaves a child is red and the child is killed', () => {
  it('a run that leaves `sleep` behind names it (kidsLeft) and the child is gone after the run; negative control: a run that waits for its child', () => {
    const scene: Scene = { load: 'core', tokens: [], prepare: () => {}, bash: 'sleep 30 >/dev/null 2>&1 & echo "C=$!" >&2; echo R=done' };
    const b = runBashScene(scene, '');
    expect(b.result).toBe('done');
    const child = /C=(\d+)/.exec(b.err)?.[1] ?? '';
    expect(b.kidsLeft).toEqual([child]);
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(Number(child), 0);
        spawnSync('/bin/sleep', ['0.1']);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    const clean = runBashScene({ ...scene, bash: 'sleep 0.1 & wait; echo R=done' }, '');
    expect(clean.kidsLeft).toEqual([]);
  });
});
