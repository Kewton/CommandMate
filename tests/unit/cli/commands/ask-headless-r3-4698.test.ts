/**
 * The r3 review's other fixes at the CLI (Issue #4698 t6, pm-answer-4698-t5-r3; review-4698-pr1-r3-codex /
 * -opus), in this process against the fake server and the fake agy of the harness.
 *
 *  - opus r3 P3: 35's line names `g*\/owner*` (the first owner `owner` and the hand-offs'
 *    `owner.h<k>`); a holder recorded without a process group says so, with its pid;
 *  - pm §3 / codex r3 P2-3: the "free once this CLI has exited" sentence only for a hand-off that
 *    failed half-way; a `deferred` release after a run keeps the seat and says a person looks;
 *  - codex r3 P2-4: what the CLI says of its stop — the signals sent, a send that failed, or only
 *    observed — follows what happened (a send fault through the seam `sendSignal`);
 *  - codex r3 P3-3: a seat handed to a number: the first owner (T0) is gone (ESRCH), and the
 *    holder's pid and its group are faulted one at a time — either alive is 35, both gone runs;
 *    the 59 s / 60 s interval rows on a fixed clock (`agyHeadlessSeams.now`).
 *
 * 597ffe626 fails the rows marked (red).
 *
 * @vitest-environment node
 */

import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyHeadlessSeams } from '@/lib/antigravity/headless-lock';
import { deadPid, groupAlive, launchesOf, makeHandedOffLock, setFakeMode, spawnLiveHolder, writeState } from '../../../helpers/agy-headless-fake';
import { env, headlessArgs, installHeadlessHarness, runAsk } from './ask-headless-harness-4698';

installHeadlessHarness();
vi.setConfig({ testTimeout: 20_000 });

const saved = { ...agyHeadlessSeams, timing: { ...agyHeadlessSeams.timing } };
afterEach(() => {
  for (const key of Object.keys(agyHeadlessSeams) as Array<keyof typeof agyHeadlessSeams>) if (!(key in saved)) delete agyHeadlessSeams[key];
  Object.assign(agyHeadlessSeams, saved, { timing: { ...saved.timing } });
});

const esrch = (): Error => Object.assign(new Error('ESRCH'), { code: 'ESRCH' });

describe('opus r3 P3: where 35 says the holder is recorded', () => {
  it('(red) the generation\'s records are named g*/owner* (the first owner too), not g*/owner.*', async () => {
    const dead = deadPid();
    makeHandedOffLock(env.lockRoot, dead, dead);
    agyHeadlessSeams.coreHooks = { kill: () => {} };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(35);
    expect(result.head).toContain(`${path.join(env.lockRoot, 'agy-headless.gen')}/g*/owner*`);
    expect(result.head).not.toContain('/g*/owner.*');
  });

  it('(red) a holder recorded without a process group: said so, with its pid (not "its process group was <pid>")', async () => {
    const holder = await spawnLiveHolder(env.lockRoot);
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(35);
    expect(result.head).toContain(`its process group is not recorded (pid ${holder.pid}`);
    expect(result.head).not.toContain(`its process group was ${holder.pid}`);
  });
});

describe('pm §3 (codex r3 P2-3): which deferred says "free once this CLI has exited"', () => {
  it('(red) a release deferred after a run: the seat is kept, a person looks; not the hand-off sentence', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    agyHeadlessSeams.releaseAsHead = () => ({ result: 'deferred' });
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    const text = result.stderrLines.join('\n');
    expect(text).toContain('the seat could not be released (deferred)');
    expect(text).not.toContain('is free once this CLI has exited');
    expect(text).toContain('tell a person');
  });

  it('the hand-off that failed half-way keeps its sentence', async () => {
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (point === 'handoff-tmp' ? 'EIO' : null) };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(36);
    expect(result.stderrLines.join('\n')).toContain('the seat stays with this CLI\'s own record and is free once this CLI has exited');
  });
});

describe('codex r3 P2-4: what the CLI says of its stop', () => {
  it('(red) the signals could not be sent and the group could not be observed: 36, "could not be sent", the group left for a person', async () => {
    agyHeadlessSeams.timing.graceMs = 50;
    agyHeadlessSeams.timing.settleMs = 100;
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    (agyHeadlessSeams as { sendSignal?: (target: number, signal: NodeJS.Signals) => void }).sendSignal = () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };
    agyHeadlessSeams.coreHooks = { fault: (point: string) => (point === 'drain-group' ? 'EPERM' : null) };
    const result = await runAsk(headlessArgs('x'));
    const pgid = launchesOf(env.ctrl)[0]?.pgid as number;
    try {
      expect(result.exit).toBe(36);
      const line = result.stderrLines.find((l) => l.includes('could not be observed')) ?? '';
      expect(line).toContain('could not be sent (EPERM)');
      expect(line).not.toContain('after SIGTERM and SIGKILL');
      expect(line).toContain(`pgrep -l -g ${pgid}`);
    } finally {
      if (typeof pgid === 'number' && groupAlive(pgid)) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // gone, or only zombies left (macOS answers EPERM)
        }
      }
    }
  });

  it('signals sent and the group seen gone: 0, nothing said of a stop', async () => {
    setFakeMode(env.ctrl, { exit: 0, stdout: 'ok\n' });
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(0);
    expect(result.stderrLines.join('\n')).not.toMatch(/could not be sent|only observed/);
  });
});

describe('codex r3 P3-3: a seat handed to a number — T0 gone, the holder\'s pid and group one at a time', () => {
  const rows: Array<[string, 'pid' | 'group' | 'none', number]> = [
    ['the holder\'s pid answers alive, its group ESRCH: 35', 'pid', 35],
    ['the holder\'s pid ESRCH, its group alive: 35', 'group', 35],
    ['both ESRCH (T0 too): recovered, agy runs', 'none', 0],
  ];
  it.each(rows)('%s', async (_name, alive, exit) => {
    const dead = deadPid();
    makeHandedOffLock(env.lockRoot, dead, dead);
    agyHeadlessSeams.coreHooks = {
      kill: (target: number, signal: NodeJS.Signals | 0) => {
        if (target === dead) {
          if (alive === 'pid') return;
          throw esrch();
        }
        if (target === -dead) {
          if (alive === 'group') return;
          throw esrch();
        }
        process.kill(target, signal);
      },
    };
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(exit);
    expect(launchesOf(env.ctrl)).toHaveLength(exit === 0 ? 1 : 0);
    if (exit === 35) expect(result.head).toMatch(/^Error \[HEADLESS_BUSY\]: /);
  });
});

describe('codex r3 P3-3: the interval\'s edge on a fixed clock', () => {
  const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
  it.each([
    [59_000, 35],
    [60_000, 0],
  ])('the last run ended %i ms before the clock: exit %i', async (ago, exit) => {
    agyHeadlessSeams.now = () => NOW;
    writeState(env.lockRoot, { startedAt: NOW - ago - 1_000, endedAt: NOW - ago });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const result = await runAsk(headlessArgs('x'));
    expect(result.exit).toBe(exit);
    expect(launchesOf(env.ctrl)).toHaveLength(exit === 0 ? 1 : 0);
    if (exit === 35) expect(result.head).toMatch(/^Error \[HEADLESS_COOLDOWN\]: .*wait 1 s more/);
  });
});
