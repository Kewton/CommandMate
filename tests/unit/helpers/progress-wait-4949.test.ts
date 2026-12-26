/**
 * Issue #4949 — tests/helpers/progress-wait.ts: slow but moving is not a failure, stopped is, and a peer that ended
 * is told at once. Every stall is on a fake clock; the runs start small shells under os.tmpdir(), and no verdict
 * depends on how fast the machine starts them.
 *
 * @vitest-environment node
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  descendantsMark,
  fileMark,
  followChild,
  runWithProgress,
  treeMark,
  waitForAllProgress,
  waitForProgress,
  type Peer,
} from '@tests/helpers/progress-wait';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';

const STALL = REAL_SHELL_SUBPROCESS_TIMEOUT_MS;

/**
 * A clock that only `sleep` moves; `at` runs once when the clock passes its time. A wait that never ends is an error
 * here: its turns are microtasks, so the budget of the `it` could not stop it.
 */
function fakeClock(at: Record<number, () => void> = {}) {
  let t = 0;
  const pending = Object.entries(at).map(([ms, run]) => ({ ms: Number(ms), run }));
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      if (t > STALL * 10) throw new Error('the wait never ended');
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

/** Above the stall length, so a stall is what speaks first. */
const TIMEOUT = REAL_SHELL_TEST_TIMEOUT_MS;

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
  }, TIMEOUT);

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
  }, TIMEOUT);

  it('no marks at all: the stall length is the limit of the whole wait', async () => {
    const clock = fakeClock();
    await expect(waitForProgress({ ...clock, what: 'the pid to go', reached: () => false })).rejects.toThrow(/stopped while waiting for the pid to go/);
    expect(clock.now()).toBe(STALL);
  }, TIMEOUT);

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
  }, TIMEOUT);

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
  }, TIMEOUT);

  it('the event happens between the look at it and the look at the peer: still passes', async () => {
    let done = false;
    const peer = fakePeer({ ended: null, stderr: '' });
    peer.ended = () => {
      done = true; // made just before it ended, after `reached` had answered no
      return 'exit 0';
    };
    await waitForProgress({ ...fakeClock(), what: 'the file', reached: () => done, peer });
    expect(done).toBe(true);
  }, TIMEOUT);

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
  }, TIMEOUT);

  it('the same value written again is not progress: it stops', async () => {
    const clock = fakeClock();
    let writes = 0;
    const wait = waitForProgress({
      ...clock,
      what: 'the end',
      reached: () => false,
      marks: () => {
        writes += 1;
        return { state: 'stage=run' };
      },
    });
    await expect(wait).rejects.toThrow(/last mark that moved: none since the wait began/);
    expect(writes).toBeGreaterThan(100);
    expect(clock.now()).toBe(STALL);
  }, TIMEOUT);

  it('a value that changes without growing is progress', async () => {
    const clock = fakeClock();
    await waitForProgress({
      ...clock,
      what: 'the end',
      reached: () => clock.now() >= STALL * 3,
      marks: () => ({ state: Math.floor(clock.now() / (STALL / 2)) % 2 === 0 ? 'stage=a' : 'stage=b' }),
    });
    expect(clock.now()).toBeGreaterThanOrEqual(STALL * 3);
  }, TIMEOUT);
});

describe('waitForAllProgress (Issue #4949)', () => {
  it('one job stops while the others keep moving: it is named one stall length later, not at its turn', async () => {
    const clock = fakeClock();
    const moving = (label: string) => ({
      what: `${label} to finish`,
      reached: () => clock.now() >= STALL * 2.5,
      marks: () => ({ [`${label} events`]: String(clock.now()) }),
    });
    const stopped = { what: 'S3 to finish', reached: () => false, marks: () => ({ 'S3 events': '6 lines' }) };
    await expect(waitForAllProgress([moving('S1'), moving('S2'), stopped], clock)).rejects.toThrow(
      /^stopped while waiting for S3 to finish: [^]*S3 events: 6 lines$/,
    );
    expect(clock.now()).toBe(STALL);
  }, TIMEOUT);

  it('a job that finished early is not judged again; the wait ends with the last one', async () => {
    const clock = fakeClock();
    await waitForAllProgress(
      [
        { what: 'the early one', reached: () => clock.now() >= 1_000 && clock.now() < 2_000, marks: () => ({ early: 'done' }) },
        { what: 'the late one', reached: () => clock.now() >= STALL * 3, marks: () => ({ late: String(clock.now()) }) },
      ],
      clock,
    );
    expect(clock.now()).toBe(STALL * 3);
  }, TIMEOUT);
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
  }, TIMEOUT);

  it('a run longer than the stall length passes while its files move', async () => {
    // The child makes 1..4 and waits for the answer to each, so every move is seen however slow the machine is; the
    // clock goes on by almost a stall length at each. The answer is given one look later, a look at which nothing moved.
    let t = 0;
    let seen = 0;
    let answered = 0;
    const res = await runWithProgress('/bin/sh', ['-c', 'for i in 1 2 3 4; do : > "$0/$i"; while [ ! -e "$0/$i.go" ]; do sleep 0.05; done; done', dir], {
      label: 'moving',
      env,
      now: () => t,
      marks: () => {
        const tree = treeMark(dir);
        if (seen > answered) {
          answered = seen;
          fs.writeFileSync(path.join(dir, `${answered}.go`), '');
        } else if (fs.existsSync(path.join(dir, String(answered + 1)))) {
          seen = answered + 1;
          t += STALL - 1_000;
        }
        return { tree };
      },
    });
    expect(res.status).toBe(0);
    expect(answered).toBe(4);
    expect(t).toBeGreaterThan(STALL * 3);
  }, TIMEOUT);

  it('a run that stops is killed and named; it never comes back as an exit code (#1950: 141 for a child that traps)', async () => {
    const ready = path.join(dir, 'ready');
    // The clock stands still until the child is in its loop, so a slow start is not a stall.
    let t = 0;
    const stopped = runWithProgress(
      '/bin/sh',
      ['-c', `trap 'exit 141' TERM PIPE; echo begun >&2; echo $$ > "$0.tmp"; mv "$0.tmp" "$0"; while :; do sleep 0.2; done`, ready],
      { label: 'stopping', env, now: () => (fs.existsSync(ready) ? (t += STALL / 10) : t) },
    );
    await expect(stopped).rejects.toThrow(/^stopped while waiting for stopping to finish: no mark moved for 60000ms\n[^]*begun/);
    const pid = Number(fs.readFileSync(ready, 'utf8'));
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
  }, TIMEOUT);

  it('a command that cannot be started is an error, not a result', async () => {
    await expect(runWithProgress(path.join(dir, 'missing'), [], { label: 'missing', env })).rejects.toThrow(/missing could not be started/);
  }, TIMEOUT);
});

describe('fileMark and treeMark (Issue #4949)', () => {
  it('treeMark moves when an entry is made, changed or removed', () => {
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

  it('the same content written again, or a touch, moves neither; another content of the same length moves both', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-wait-4949-same-'));
    try {
      const file = path.join(dir, 'state');
      const read = () => ({ file: fileMark(file), tree: treeMark(dir) });
      fs.writeFileSync(file, 'stage=a');
      const first = read();
      fs.writeFileSync(file, 'stage=a');
      fs.utimesSync(file, new Date(0), new Date(0));
      expect(read()).toEqual(first);
      fs.writeFileSync(file, 'stage=b');
      expect(read().file).not.toBe(first.file);
      expect(read().tree).not.toBe(first.tree);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('descendantsMark (Issue #4949)', () => {
  let dir: string;
  let child: ChildProcess | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-wait-4949-pids-'));
    child = undefined;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    // Its stdin closes: every `cat` below ends by itself, and no pid is signalled.
    child?.stdin?.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A shell with a grandchild (sh -> sh -> cat), all of it there until the stdin closes. */
  function family(): Peer {
    child = spawn('/bin/sh', ['-c', '/bin/sh -c "cat; :"; :'], { stdio: ['pipe', 'ignore', 'pipe'] });
    return followChild('the family', child);
  }
  const count = (mark: string): number => mark.split(' ').filter(Boolean).length;

  it('lists the children and the grandchildren, stays the same while they do, and is empty once the peer has ended', async () => {
    const peer = family();
    await waitForProgress({ what: 'the grandchild', reached: () => count(descendantsMark(peer)) === 2, peer });
    const mark = descendantsMark(peer);
    expect(descendantsMark(peer)).toBe(mark);
    expect(mark.split(' ')).not.toContain(String(peer.pid));
    child?.stdin?.end();
    await waitForProgress({ what: 'the family to end', reached: () => peer.ended() !== null });
    expect(descendantsMark(peer)).toBe('');
  }, TIMEOUT);

  it('one child after another moves it, though the peer writes nothing', async () => {
    // The first child ends when it is told to, after it was seen, so both are seen however slow the machine is.
    child = spawn('/bin/sh', ['-c', '/bin/sh -c "read line"; cat; :'], { stdio: ['pipe', 'ignore', 'pipe'] });
    const peer = followChild('the checks', child);
    await waitForProgress({ what: 'the first check', reached: () => count(descendantsMark(peer)) === 1, peer });
    const first = descendantsMark(peer);
    child.stdin?.write('go\n');
    await waitForProgress({ what: 'the second check', reached: () => !['', first].includes(descendantsMark(peer)), peer });
    expect(count(first)).toBe(1);
  }, TIMEOUT);

  it('the pgrep that reads it is not in it, even below the process that starts the pgrep', async () => {
    const peer = family();
    // The same pgrep, which first writes down the pid it runs under.
    const pids = path.join(dir, 'pids');
    const real = ['/usr/bin/pgrep', '/bin/pgrep'].find((file) => fs.existsSync(file));
    const recorded = path.join(dir, 'recorded');
    fs.writeFileSync(recorded, `#!/bin/sh\necho $$ >> '${pids}'\nexec ${real} "$@"\n`, { mode: 0o755 });
    const mark = descendantsMark({ pid: process.pid, ended: () => null }, [recorded]).split(' ');
    expect(mark).toContain(String(peer.pid));
    const watchers = fs.readFileSync(pids, 'utf8').split('\n').filter(Boolean);
    expect(watchers.length).toBeGreaterThan(1);
    expect(mark.filter((pid) => watchers.includes(pid))).toEqual([]);
  }, TIMEOUT);

  it('a pgrep, ps or lsof put first on PATH is not used', async () => {
    const peer = family();
    await waitForProgress({ what: 'the grandchild', reached: () => count(descendantsMark(peer)) === 2, peer });
    const mark = descendantsMark(peer);
    const used = path.join(dir, 'used');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['pgrep', 'ps', 'lsof']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> '${used}'\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    expect(descendantsMark(peer)).toBe(mark);
    expect(fs.existsSync(used)).toBe(false);
  }, TIMEOUT);

  it('no pgrep, or one that fails, is an error by name, not an empty mark', () => {
    const self = { pid: process.pid, ended: () => null };
    expect(() => descendantsMark(self, [path.join(dir, 'missing')])).toThrow(/descendantsMark: no pgrep at .*missing/);
    const broken = path.join(dir, 'broken');
    fs.writeFileSync(broken, '#!/bin/sh\necho no table >&2\nexit 3\n', { mode: 0o755 });
    expect(() => descendantsMark(self, [broken])).toThrow(/broken -P failed \(exit 3\): no table/);
  }, TIMEOUT);

  it('runWithProgress hands the run to its marks, so a silent run can be followed by its children', async () => {
    const seen: string[] = [];
    const res = await runWithProgress('/bin/sh', ['-c', 'while [ ! -e "$0" ]; do sleep 0.05; done', path.join(dir, 'go')], {
      label: 'silent',
      env: { ...process.env },
      marks: (run) => {
        const mark = descendantsMark(run);
        if (mark !== '') {
          seen.push(mark);
          fs.writeFileSync(path.join(dir, 'go'), '');
        }
        return { descendants: mark };
      },
    });
    expect(res.status).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
  }, TIMEOUT);
});
