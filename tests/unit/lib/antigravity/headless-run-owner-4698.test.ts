/**
 * S7・S8 kept in one place (Issue #4698 t6, pm-answer-4698-t5-r3 §2; codex r3 P1-2・P2-1・P2-2・P2-4,
 * opus r3 P3).
 *
 *  S7  The group's TERM and KILL go through one owner of the sending state, shared by the async
 *      drain ({@link drainGroup}) and the exit handler's ({@link drainGroupNow}). Once the KILL
 *      step was entered, or once a send failed, nothing more is sent — only observed.
 *      `sendToOwnGroup` answers false when the send failed.
 *  P2-1 The grace ends early only once agy's end came on fd 3 (the sentry is past agy, on its
 *      second read) AND `pgrep` answered the sentry alone, completely; `pgrep`'s budget is what
 *      is left of the grace. A line `pgrep` printed that is not a pid makes the answer unknown.
 *  S8  The time left before agy starts is checked again right before the line to the sentry,
 *      from the deadline the CLI made (`monotonicDeadline`).
 *  opus P3 The seat is released only after the sentry's own `'exit'` (Node reaped it): the
 *      release never meets the sentry as a zombie on its number.
 *  P2-4 What the run says of its stop: sent / a send failed / only observed.
 *
 * Rows with a fake sentry (`pid` / `exitCode` / `signalCode`), a recording `kill` and a scripted
 * observation; the run rows use the fake agy for real. 597ffe626 fails the rows marked (red).
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as run from '@/lib/antigravity/headless-run';
import { defaultAgyHeadlessDeps, drainGroup, drainGroupNow, sendToOwnGroup, startAgyHeadless, type AgyHeadlessDeps, type GroupObservation } from '@/lib/antigravity/headless-run';
import * as lock from '@/lib/antigravity/headless-lock';
import { agyHeadlessSeams, type AgyHeadlessSeatPort } from '@/lib/antigravity/headless-lock';
import { killStarted, launchesOf, makeTempDir, pidAlive, removeMadeDirs, setFakeMode, trackPid, writeFakeAgy } from '../../../helpers/agy-headless-fake';

vi.setConfig({ testTimeout: 20_000 });

const P = 434_343;
const savedTiming = { ...agyHeadlessSeams.timing };
let mono = 0;

beforeEach(() => {
  agyHeadlessSeams.timing.graceMs = 100;
  agyHeadlessSeams.timing.settleMs = 200;
  agyHeadlessSeams.timing.pollMs = 1;
  mono = 0;
});

afterEach(() => {
  Object.assign(agyHeadlessSeams.timing, savedTiming);
  delete (agyHeadlessSeams as { monotonic?: () => number }).monotonic;
  vi.restoreAllMocks();
  killStarted([]);
  removeMadeDirs();
});

interface FakeSentry {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

interface Sent {
  signal: NodeJS.Signals;
  by: 'drain' | 'exit-handler';
}

const sentry = (): FakeSentry => ({ pid: P, exitCode: null, signalCode: null });

describe('S7: one owner of the sending state (codex r3 P1-2)', () => {
  it('(red) the async drain sent KILL; the exit handler then comes before the sentry\'s exit: nothing more is sent', async () => {
    const s = sentry();
    const sent: Sent[] = [];
    let phase: Sent['by'] = 'drain';
    let afterKill = false;
    const deps: AgyHeadlessDeps = {
      ...defaultAgyHeadlessDeps(),
      kill: (_target, signal) => {
        sent.push({ signal, by: phase });
        if (signal === 'SIGKILL') afterKill = true;
      },
      observeGroup: () => {
        if (afterKill && phase === 'drain') {
          phase = 'exit-handler';
          drainGroupNow(s, deps);
        }
        return { state: 'alive' };
      },
    };
    await drainGroup(s, deps);
    expect(sent).toEqual([
      { signal: 'SIGTERM', by: 'drain' },
      { signal: 'SIGKILL', by: 'drain' },
    ]);
  });

  it('(red) the KILL failed with EPERM; the exit handler then: nothing more is sent, and sendToOwnGroup said false', async () => {
    const s = sentry();
    const sent: Sent[] = [];
    const answers: boolean[] = [];
    let phase: Sent['by'] = 'drain';
    let killTried = false;
    const deps: AgyHeadlessDeps = {
      ...defaultAgyHeadlessDeps(),
      kill: (_target, signal) => {
        sent.push({ signal, by: phase });
        if (signal === 'SIGKILL') {
          killTried = true;
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
      },
      observeGroup: () => {
        if (killTried && phase === 'drain') {
          phase = 'exit-handler';
          drainGroupNow(s, deps);
          answers.push(sendToOwnGroup(s, 'SIGKILL', deps));
        }
        return { state: 'alive' };
      },
    };
    const seen = await drainGroup(s, deps);
    expect(sent).toEqual([
      { signal: 'SIGTERM', by: 'drain' },
      { signal: 'SIGKILL', by: 'drain' },
    ]);
    expect(answers).toEqual([false]);
    expect(seen.state).not.toBe('gone');
  });

  it('(red) a send that throws answers false (not "sent")', () => {
    const s = sentry();
    const deps = { kill: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } };
    expect(sendToOwnGroup(s, 'SIGTERM', deps)).toBe(false);
  });

  it('(red) the TERM failed: the drain sends no KILL, it only observes through the grace and the settle', async () => {
    const s = sentry();
    const sent: NodeJS.Signals[] = [];
    const deps: AgyHeadlessDeps = {
      ...defaultAgyHeadlessDeps(),
      kill: (_target, signal) => {
        sent.push(signal);
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
      observeGroup: () => ({ state: 'alive' }),
    };
    const seen = await drainGroup(s, deps);
    expect(sent).toEqual(['SIGTERM']);
    expect(seen.state).toBe('alive');
  });

  it('nothing sent yet: the exit handler sends TERM and KILL to the group', () => {
    const s = sentry();
    const sent: Array<[number, NodeJS.Signals]> = [];
    drainGroupNow(s, { kill: (target, signal) => sent.push([target, signal]) });
    expect(sent).toEqual([
      [-P, 'SIGTERM'],
      [-P, 'SIGKILL'],
    ]);
  });

  it('TERM sent by the drain, the exit handler before the KILL: KILL only, once', async () => {
    const s = sentry();
    const sent: Sent[] = [];
    let phase: Sent['by'] = 'drain';
    let n = 0;
    const deps: AgyHeadlessDeps = {
      ...defaultAgyHeadlessDeps(),
      kill: (_target, signal) => {
        sent.push({ signal, by: phase });
      },
      observeGroup: () => {
        n += 1;
        if (n === 1) {
          phase = 'exit-handler';
          drainGroupNow(s, deps);
          phase = 'drain';
        }
        return { state: 'alive' };
      },
    };
    await drainGroup(s, deps);
    expect(sent).toEqual([
      { signal: 'SIGTERM', by: 'drain' },
      { signal: 'SIGKILL', by: 'exit-handler' },
    ]);
  });
});

describe('codex r3 P2-1: the grace is cut short only when agy\'s end came and pgrep answered the sentry alone', () => {
  const deps = (listed: (pgid: number, budgetMs?: number) => number[] | null, kills: Array<{ signal: string; mono: number }>): AgyHeadlessDeps => ({
    ...defaultAgyHeadlessDeps(),
    kill: (_target, signal) => {
      kills.push({ signal, mono });
    },
    observeGroup: () => {
      mono += 10;
      return { state: 'alive' };
    },
    listGroup: listed,
  });

  it('(red) interrupted right after the line: agy\'s end has not come — the whole grace, even if pgrep lists the sentry alone', async () => {
    agyHeadlessSeams.monotonic = () => mono;
    const kills: Array<{ signal: string; mono: number }> = [];
    await drainGroup(sentry(), deps(() => [P], kills), { agyEnded: () => false });
    expect(kills.find((k) => k.signal === 'SIGKILL')?.mono).toBeGreaterThanOrEqual(100);
  });

  it('agy\'s end came and pgrep lists the sentry alone: the grace ends early', async () => {
    agyHeadlessSeams.monotonic = () => mono;
    const kills: Array<{ signal: string; mono: number }> = [];
    await drainGroup(sentry(), deps(() => [P], kills), { agyEnded: () => true });
    expect(kills.find((k) => k.signal === 'SIGKILL')?.mono).toBeLessThan(100);
  });

  it('(red) pgrep\'s budget is what is left of the grace', async () => {
    agyHeadlessSeams.monotonic = () => mono;
    const budgets: Array<number | undefined> = [];
    const kills: Array<{ signal: string; mono: number }> = [];
    await drainGroup(sentry(), deps((_pgid, budget) => {
      budgets.push(budget);
      return null;
    }, kills), { agyEnded: () => true });
    expect(budgets.length).toBeGreaterThan(0);
    for (const budget of budgets) {
      expect(typeof budget).toBe('number');
      expect(budget as number).toBeLessThanOrEqual(100);
    }
  });

  it('(red) pgrep\'s answer: a line that is not a pid makes it unknown (null); an empty answer (status 1) is none', () => {
    const parse = (run as unknown as { parsePgrepAnswer?: (status: number | null, stdout: string) => number[] | null }).parsePgrepAnswer;
    expect(typeof parse).toBe('function');
    if (!parse) return;
    expect(parse(0, `${P}\n`)).toEqual([P]);
    expect(parse(0, `${P}\nnot-a-pid\n`)).toBeNull();
    expect(parse(1, '')).toEqual([]);
    expect(parse(2, `${P}\n`)).toBeNull();
    expect(parse(null, '')).toBeNull();
  });
});

describe('S8: the time left is checked right before the line (codex r3 P2-2)', () => {
  let ctrl = '';
  let agyPath = '';
  let cwd = '';
  beforeEach(() => {
    ctrl = makeTempDir('cm-agy-owner-ctrl-4698-');
    agyPath = writeFakeAgy(makeTempDir('cm-agy-owner-bin-4698-'), ctrl);
    cwd = makeTempDir('cm-agy-owner-wt-4698-');
    agyHeadlessSeams.timing.graceMs = 300;
    agyHeadlessSeams.timing.settleMs = 2_000;
    agyHeadlessSeams.timing.pollMs = 20;
    setFakeMode(ctrl, { brood: 'leader-only', exit: 0, stdout: 'ok\n' });
  });

  const port = (released: { reaped: boolean | null }, pid: () => number | undefined): AgyHeadlessSeatPort => ({
    handOff: () => true,
    recordStart: () => null,
    recordEnd: () => null,
    release: () => {
      const p = pid();
      released.reaped = typeof p === 'number' ? !pidAlive(p) : null;
      return 'released';
    },
  });

  it('(red) the deadline ran out between the PATH lookup and the line: agy is not started, the run says so', async () => {
    const released = { reaped: null as boolean | null };
    const holder: { pid?: number } = {};
    const deadline = { remainingMs: () => 0 };
    const r = startAgyHeadless('x', { cwd, timeoutMs: 1_000, agyPath, seat: port(released, () => holder.pid), deadline } as Parameters<typeof startAgyHeadless>[1]);
    holder.pid = r.pid;
    trackPid(r.pid);
    const result = await r.done;
    expect(launchesOf(ctrl)).toHaveLength(0);
    expect({ started: result.started, notStarted: result.notStarted, end: result.end }).toEqual({ started: false, notStarted: 'deadline', end: 'not-started' });
  });

  it('time left: the run starts and its --timeout is what is left', async () => {
    const released = { reaped: null as boolean | null };
    const holder: { pid?: number } = {};
    const r = startAgyHeadless('x', { cwd, timeoutMs: 60_000, agyPath, seat: port(released, () => holder.pid), deadline: { remainingMs: () => 5_000 } } as Parameters<typeof startAgyHeadless>[1]);
    holder.pid = r.pid;
    trackPid(r.pid);
    const result = await r.done;
    expect(launchesOf(ctrl)).toHaveLength(1);
    expect(result.end).toBe('exited');
  });

  it('opus r3 P3: the seat is released only once the sentry was reaped (its \'exit\' came)', async () => {
    const released = { reaped: null as boolean | null };
    const holder: { pid?: number } = {};
    const r = startAgyHeadless('x', { cwd, timeoutMs: 0, agyPath, seat: port(released, () => holder.pid) });
    holder.pid = r.pid;
    trackPid(r.pid);
    const result = await r.done;
    expect(result.seatKept).toBeNull();
    expect(released.reaped).toBe(true);
  });
});

describe('codex r3 P2-4: what the run says of its stop', () => {
  it('(red) the sentry gone first: nothing sent, only observed', async () => {
    const s: FakeSentry = { pid: P, exitCode: null, signalCode: 'SIGKILL' };
    const deps: AgyHeadlessDeps = { ...defaultAgyHeadlessDeps(), kill: () => {}, observeGroup: (): GroupObservation => ({ state: 'gone' }) };
    await drainGroup(s, deps);
    const sends = (run as unknown as { groupSends?: (sentry: object) => string }).groupSends;
    expect(typeof sends).toBe('function');
    expect(sends?.(s)).toBe('observed');
  });

  it('(red) a send that failed: failed; sent and gone: sent', async () => {
    const sends = (run as unknown as { groupSends?: (sentry: object) => string }).groupSends;
    expect(typeof sends).toBe('function');
    const failing = sentry();
    await drainGroup(failing, {
      ...defaultAgyHeadlessDeps(),
      kill: () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
      observeGroup: () => ({ state: 'alive' }),
    });
    expect(sends?.(failing)).toBe('failed');
    const ok = sentry();
    await drainGroup(ok, { ...defaultAgyHeadlessDeps(), kill: () => {}, observeGroup: () => ({ state: 'gone' }) });
    expect(sends?.(ok)).toBe('sent');
  });
});

describe('S8: one monotonic deadline (pm-answer-4698-t5-r3 §2)', () => {
  it('(red) monotonicDeadline counts on the monotonic clock only: the wall clock moving does not change what is left', () => {
    const make = (lock as unknown as { monotonicDeadline?: (ms: number, startedAt?: number) => { remainingMs: () => number } }).monotonicDeadline;
    expect(typeof make).toBe('function');
    if (!make) return;
    agyHeadlessSeams.monotonic = () => mono;
    mono = 1_000;
    const deadline = make(5_000, 1_000);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
    mono = 3_000;
    expect(deadline.remainingMs()).toBe(3_000);
    vi.mocked(Date.now).mockReturnValue(0);
    mono = 6_500;
    expect(deadline.remainingMs()).toBe(-500);
  });
});
