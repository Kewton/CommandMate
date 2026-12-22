/**
 * Issue #4949 — tests/helpers/progress-wait.ts: slow but moving is not a failure, stopped is, and a peer that ended
 * is told at once. The waits run on a fake clock; the runs start small shells under os.tmpdir().
 *
 * @vitest-environment node
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runWithProgress, treeMark, waitForProgress, type Peer } from '@tests/helpers/progress-wait';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';

/** A clock that only `sleep` moves; `at` runs once when the clock passes its time. */
function fakeClock(at: Record<number, () => void> = {}) {
  let t = 0;
  const pending = Object.entries(at).map(([ms, run]) => ({ ms: Number(ms), run }));
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      for (const item of pending.filter((p) => p.ms <= t)) {
        pending.splice(pending.indexOf(item), 1);
        item.run();
      }
    },
  };
}

function fakePeer(state: { ended: string | null; stderr: string }): Peer {
  return { label: 'the supervisor', pid: undefined, ended: () => state.ended, stderr: () => state.stderr };
}

const STALL = REAL_SHELL_SUBPROCESS_TIMEOUT_MS;

describe('waitForProgress (Issue #4949)', () => {
  it('marks that keep moving: no failure, though the whole wait is far longer than the stall length', async () => {
    const clock = fakeClock();
    await waitForProgress({
      ...clock,
      what: 'the end',
      reached: () => clock.now() >= STALL * 5,
      // One move just inside every stall length.
      marks: () => ({ events: String(Math.floor(clock.now() / (STALL - 1_000))) }),
    });
    expect(clock.now()).toBeGreaterThanOrEqual(STALL * 5);
  });

  it('marks that stop: fails one stall length after the last move, with the last mark and the stage', async () => {
    const state = { line: 'round 1' };
    const clock = fakeClock({ 20_000: () => (state.line = 'round 7') });
    const wait = waitForProgress({
      ...clock,
      what: 'S2 to finish',
      reached: () => false,
      marks: () => ({ 'S2 events': state.line, ledger: 'open' }),
      stage: () => 'isolation',
      peer: fakePeer({ ended: null, stderr: 'last words' }),
    });
    await expect(wait).rejects.toThrow(
      /^stopped while waiting for S2 to finish: no mark moved for 60000ms\nstage: isolation\nlast mark that moved: S2 events\nmarks:\n {2}S2 events: round 7\n {2}ledger: open\nstderr of the supervisor:\nlast words$/,
    );
    expect(clock.now()).toBeGreaterThanOrEqual(20_000 + STALL);
    expect(clock.now()).toBeLessThan(20_000 + STALL + 1_000);
  });

  it('no marks at all: the stall length is the limit of the whole wait', async () => {
    const clock = fakeClock();
    await expect(waitForProgress({ ...clock, what: 'the pid to go', reached: () => false })).rejects.toThrow(/stopped while waiting for the pid to go/);
    expect(clock.now()).toBe(STALL);
  });

  it('the peer ends before the event: fails without waiting, with its exit code and stderr', async () => {
    const state = { ended: null as string | null, stderr: '' };
    const clock = fakeClock({
      5_000: () => {
        state.ended = 'exit 9';
        state.stderr = 'supervisor: bad settings';
      },
    });
    const wait = waitForProgress({ ...clock, what: 'the pause', reached: () => false, peer: fakePeer(state) });
    await expect(wait).rejects.toThrow(/^the supervisor ended \(exit 9\) before the pause\n[^]*supervisor: bad settings/);
    expect(clock.now()).toBeLessThan(6_000);
  });

  it('the event and the end seen together: the event is looked at first, and passes', async () => {
    const state = { ended: null as string | null, stderr: '' };
    let done = false;
    const clock = fakeClock({
      5_000: () => {
        done = true;
        state.ended = 'exit 0';
      },
    });
    await waitForProgress({ ...clock, what: 'the file', reached: () => done, peer: fakePeer(state) });
    expect(clock.now()).toBe(5_000);
  });

  it('the event happens between the look at it and the look at the peer: still passes', async () => {
    let done = false;
    const peer = fakePeer({ ended: null, stderr: '' });
    peer.ended = () => {
      done = true; // made just before it ended, after `reached` had answered no
      return 'exit 0';
    };
    await waitForProgress({ ...fakeClock(), what: 'the file', reached: () => done, peer });
    expect(done).toBe(true);
  });

  it('a poll that comes late (the event loop was held) and finds a moved mark is progress, not a stall', async () => {
    let t = 0;
    let polls = 0;
    await waitForProgress({
      what: 'the end',
      now: () => t,
      sleep: async () => {
        t += STALL * 2;
        polls += 1;
      },
      reached: () => polls === 3,
      marks: () => ({ polls: String(polls) }),
    });
    expect(polls).toBe(3);
  });
});

describe('runWithProgress (Issue #4949)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-wait-4949-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };

  it('returns the exit code and both outputs, a non-zero exit included', async () => {
    const res = await runWithProgress('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], { label: 'sh', env });
    expect(res).toEqual({ status: 3, signal: null, stdout: 'out\n', stderr: 'err\n' });
  });

  it('a run longer than the stall length passes while its files move, and one that stops is killed and named', async () => {
    const moving = await runWithProgress('/bin/sh', ['-c', 'for i in 1 2 3 4 5 6 7 8; do : > "$0/$i"; sleep 0.25; done', dir], {
      label: 'moving',
      env,
      marks: () => ({ tree: treeMark(dir) }),
      stallMs: 1_500,
    });
    expect(moving.status).toBe(0);

    const pidFile = path.join(dir, 'pid');
    const stopped = runWithProgress('/bin/sh', ['-c', 'echo $$ > "$0"; echo begun >&2; while :; do sleep 0.2; done', pidFile], {
      label: 'stopping',
      env,
      stallMs: 1_500,
    });
    await expect(stopped).rejects.toThrow(/stopped while waiting for stopping to finish[^]*begun/);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await waitForProgress({
      what: 'the stopped run to be gone',
      reached: () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
    });
  });

  it('a command that cannot be started is an error, not a result', async () => {
    await expect(runWithProgress(path.join(dir, 'missing'), [], { label: 'missing', env })).rejects.toThrow(/missing could not be started/);
  });
});

describe('treeMark (Issue #4949)', () => {
  it('moves when an entry is made, written or removed, and only then', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-wait-4949-tree-'));
    try {
      const seen = [treeMark(dir)];
      expect(treeMark(path.join(dir, 'missing'))).toBe('');
      fs.mkdirSync(path.join(dir, 'a'));
      fs.writeFileSync(path.join(dir, 'a', 'f'), '1');
      seen.push(treeMark(dir));
      expect(treeMark(dir)).toBe(seen[1]);
      fs.appendFileSync(path.join(dir, 'a', 'f'), '2');
      seen.push(treeMark(dir));
      fs.rmSync(path.join(dir, 'a', 'f'));
      seen.push(treeMark(dir));
      expect(new Set(seen).size).toBe(4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
