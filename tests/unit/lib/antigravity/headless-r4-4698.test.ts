/**
 * The r4 review's fixes in the run and the seat (Issue #4698 t7; review-4698-pr1-r4-codex P2-1・P2-2・
 * P2-3・P3-2, -opus P3; disposition-4698-pr1-fix 「r4 の処分」):
 *
 *  S8 / P2-1  D5's wait (the release as the queue's head) counts on the command's one monotonic
 *             deadline, not a budget of its own: spent → one attempt that does not wait (a queue
 *             ahead: `not-head`, the seat kept), some left → at most that; the wall clock moved
 *             forward or back changes neither. With nobody ahead the release still happens at once.
 *  P2-2       A run whose deadline ran out right before the line to the sentry (`notStarted:
 *             'deadline'`: the line was surely not written) records its end as not started; such a
 *             record does not start the interval. A run that wrote the line, or may have, records
 *             its end as before.
 *  P2-3       The seat is released only once the sentry's `'exit'` came and the group was observed
 *             after it: a group answered gone while the sentry is not reaped within the settle keeps
 *             the seat (`group`, unknown).
 *  P3-2       What the run says of its stop names the signals as they went: TERM only, TERM and KILL,
 *             TERM sent and KILL failed, TERM failed.
 *
 * Roots are temporary directories; the fake agy is the harness's. fccdac8ee fails the rows marked (red).
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@/lib/verification/machine-lock-sync-core.generated';
import * as run from '@/lib/antigravity/headless-run';
import { defaultAgyHeadlessDeps, drainGroup, startAgyHeadless, type AgyHeadlessDeps } from '@/lib/antigravity/headless-run';
import {
  acquireAgyHeadlessLock,
  agyHeadlessSeams,
  headlessIntervalVerdict,
  headlessSeatPort,
  monotonicDeadline,
  readAgyHeadlessState,
  type AgyHeadlessSeat,
  type AgyHeadlessSeatPort,
  type MonotonicDeadline,
} from '@/lib/antigravity/headless-lock';
import { deadPid, killStarted, launchesOf, makeTempDir, queueDirOf, removeMadeDirs, setFakeMode, trackPid, writeFakeAgy, writeState } from '../../../helpers/agy-headless-fake';

vi.setConfig({ testTimeout: 30_000 });

let root = '';
const savedTiming = { ...agyHeadlessSeams.timing };

beforeEach(() => {
  root = makeTempDir('cm-agy-r4-4698-');
  vi.stubEnv('CM_VERIFY_LOCK_ROOT', root);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.assign(agyHeadlessSeams.timing, savedTiming);
  delete (agyHeadlessSeams.timing as { headMs?: number }).headMs;
  killStarted([]);
  removeMadeDirs();
});

type Release = (deadline?: MonotonicDeadline) => string;

/** A seat handed off to a dead number; with `blocked`, a live ticket ahead of every new one. */
function handedSeat(blocked: boolean): AgyHeadlessSeat {
  const seat = acquireAgyHeadlessLock();
  if (!seat.acquired) throw new Error('the seat was not taken');
  const dead = deadPid();
  if (!seat.handOff(dead, dead).ok) throw new Error('the hand-off was not made');
  if (blocked) {
    const queue = queueDirOf(root);
    fs.mkdirSync(queue, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(queue, core.ticketName(0) as string),
      JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'blocker-4698-r4', createdAt: now, deadline: now + 100 * 3_600_000 }),
    );
  }
  return seat;
}

function timed(fn: () => string): { result: string; took: number } {
  const started = performance.now();
  const result = fn();
  return { result, took: performance.now() - started };
}

describe('S8 (codex r4 P2-1): D5 waits on the command\'s one deadline', () => {
  beforeEach(() => {
    // the budget of its own is long here: a release that used it would take 5 s
    (agyHeadlessSeams.timing as { headMs?: number }).headMs = 5_000;
  });

  it('(red) the deadline spent, a queue ahead: not-head at once (the seat kept), D5 does not wait', () => {
    const seat = handedSeat(true);
    const { result, took } = timed(() => (seat.release as Release)(monotonicDeadline(0)));
    expect(result).toBe('not-head');
    expect(took).toBeLessThan(400);
  });

  it('(red) 400 ms left, a queue ahead: not-head once they are spent, not later', () => {
    const seat = handedSeat(true);
    const { result, took } = timed(() => (seat.release as Release)(monotonicDeadline(400)));
    expect(result).toBe('not-head');
    expect(took).toBeGreaterThanOrEqual(300);
    expect(took).toBeLessThan(1_500);
  });

  it('(red) 500 ms left, the wall clock an hour forward, then 3 s back: the wait still ends at what was left', () => {
    const real = Date.now.bind(Date);
    const startedAt = real();
    vi.spyOn(Date, 'now').mockImplementation(() => {
      const t = real();
      return t - startedAt < 30 ? t : t + 3_600_000;
    });
    const forward = timed(() => (handedSeat(true).release as Release)(monotonicDeadline(500)));
    vi.mocked(Date.now).mockImplementation(() => {
      const t = real();
      return t - startedAt < 30 ? t : t - 3_000;
    });
    removeMadeDirs();
    root = makeTempDir('cm-agy-r4-4698-back-');
    vi.stubEnv('CM_VERIFY_LOCK_ROOT', root);
    const back = timed(() => (handedSeat(true).release as Release)(monotonicDeadline(500)));
    expect(forward.result).toBe('not-head');
    expect(forward.took).toBeGreaterThanOrEqual(400);
    expect(back.result).toBe('not-head');
    expect(back.took).toBeLessThan(1_500);
  });

  it('nobody ahead: released at once, even with the deadline spent (one attempt, no wait)', () => {
    const seat = handedSeat(false);
    const { result, took } = timed(() => (seat.release as Release)(monotonicDeadline(0)));
    expect(result).toBe('released');
    expect(took).toBeLessThan(400);
  });

  it('(red) the run\'s port hands the command\'s deadline to D5', () => {
    const seat = handedSeat(true);
    const port = (headlessSeatPort as unknown as (s: AgyHeadlessSeat, at: number, deadline?: MonotonicDeadline) => AgyHeadlessSeatPort)(seat, Date.now(), monotonicDeadline(0));
    const { result, took } = timed(() => port.release());
    expect(result).toBe('not-head');
    expect(took).toBeLessThan(400);
  });
});

describe('P2-2 (codex r4, opus r4 P3): an end not started does not start the interval', () => {
  const MIN = 60_000;
  const t = 1_800_000_000_000;

  it('(red) a record of an end that was not started is clear at once', () => {
    writeState(root, { startedAt: t, limitAt: t + 1_000, endedAt: t + 10, notStarted: true } as Parameters<typeof writeState>[1]);
    expect(headlessIntervalVerdict(readAgyHeadlessState(), t + 20, MIN)).toEqual({ kind: 'clear' });
  });

  it('the same record without it is the interval (as before)', () => {
    writeState(root, { startedAt: t, limitAt: t + 1_000, endedAt: t + 10 });
    expect(headlessIntervalVerdict(readAgyHeadlessState(), t + 20, MIN).kind).toBe('cooldown');
  });

  it('a malformed mark cannot be trusted: not true, or without an end', () => {
    writeState(root, { startedAt: t, endedAt: t + 10, notStarted: 'yes' } as unknown as Parameters<typeof writeState>[1]);
    expect(headlessIntervalVerdict(readAgyHeadlessState(), t + 20, MIN).kind).toBe('broken');
    writeState(root, { startedAt: t, limitAt: t + 1_000, notStarted: true } as unknown as Parameters<typeof writeState>[1]);
    expect(headlessIntervalVerdict(readAgyHeadlessState(), t + 20, MIN).kind).toBe('broken');
  });
});

describe('the run: P2-2, P2-3 and P3-2', () => {
  let ctrl = '';
  let agyPath = '';
  let cwd = '';
  beforeEach(() => {
    ctrl = makeTempDir('cm-agy-r4-ctrl-4698-');
    agyPath = writeFakeAgy(makeTempDir('cm-agy-r4-bin-4698-'), ctrl);
    cwd = makeTempDir('cm-agy-r4-wt-4698-');
    agyHeadlessSeams.timing.graceMs = 100;
    agyHeadlessSeams.timing.settleMs = 300;
    agyHeadlessSeams.timing.pollMs = 10;
    setFakeMode(ctrl, { brood: 'leader-only', exit: 0, stdout: 'ok\n' });
  });

  const port = (calls: { recordEnd: unknown[][]; release: number }): AgyHeadlessSeatPort => ({
    handOff: () => true,
    recordStart: () => null,
    recordEnd: (...args: unknown[]) => {
      calls.recordEnd.push(args);
      return null;
    },
    release: () => {
      calls.release += 1;
      return 'released';
    },
  });

  it('(red) P2-2: the deadline ran out right before the line — the end is recorded as not started', async () => {
    const calls = { recordEnd: [] as unknown[][], release: 0 };
    const r = startAgyHeadless('x', { cwd, timeoutMs: 1_000, agyPath, seat: port(calls), deadline: { remainingMs: () => 0 } });
    trackPid(r.pid);
    const result = await r.done;
    expect(result.notStarted).toBe('deadline');
    expect(launchesOf(ctrl)).toHaveLength(0);
    expect(calls.recordEnd).toEqual([[true]]);
  });

  it('P2-2 control: a run that wrote the line records its end as before (not marked)', async () => {
    const calls = { recordEnd: [] as unknown[][], release: 0 };
    const r = startAgyHeadless('x', { cwd, timeoutMs: 5_000, agyPath, seat: port(calls), deadline: { remainingMs: () => 5_000 } });
    trackPid(r.pid);
    const result = await r.done;
    expect(result.started).toBe(true);
    expect(calls.recordEnd).toHaveLength(1);
    expect(calls.recordEnd[0][0]).not.toBe(true);
  });

  it('(red) P2-3: the group answered gone but the sentry\'s exit did not come within the settle — the seat is kept, nothing released', async () => {
    const calls = { recordEnd: [] as unknown[][], release: 0 };
    const deps: AgyHeadlessDeps = { ...defaultAgyHeadlessDeps(), kill: () => {}, observeGroup: () => ({ state: 'gone' }) };
    const r = startAgyHeadless('x', { cwd, timeoutMs: 5_000, agyPath, seat: port(calls) }, deps);
    trackPid(r.pid);
    const result = await r.done;
    expect(calls.release).toBe(0);
    expect(result.seatKept).toBe('group');
    expect(result.group.state).toBe('unknown');
  });

  it('P2-3 control: the sentry\'s exit came — observed once more, then released', async () => {
    const calls = { recordEnd: [] as unknown[][], release: 0 };
    const r = startAgyHeadless('x', { cwd, timeoutMs: 5_000, agyPath, seat: port(calls) });
    trackPid(r.pid);
    const result = await r.done;
    expect(calls.release).toBe(1);
    expect(result.seatKept).toBeNull();
  });
});

describe('P3-2 (codex r4, opus r4 P3): the signals as they went', () => {
  const P = 464_646;
  type Signals = { term: string; kill: string };
  const signalsOf = (sentry: object): Signals | undefined => (run as unknown as { groupSignals?: (s: object) => Signals }).groupSignals?.(sentry);

  it('(red) TERM, and the group gone within the grace: TERM sent, no KILL', async () => {
    const s = { pid: P, exitCode: null, signalCode: null };
    let termed = false;
    await drainGroup(s, { ...defaultAgyHeadlessDeps(), kill: (_t, signal) => { if (signal === 'SIGTERM') termed = true; }, observeGroup: () => ({ state: termed ? 'gone' : 'alive' }) });
    expect(signalsOf(s)).toEqual({ term: 'sent', kill: 'none' });
  });

  it('(red) TERM and KILL both sent', async () => {
    agyHeadlessSeams.timing.graceMs = 30;
    agyHeadlessSeams.timing.settleMs = 30;
    const s = { pid: P, exitCode: null, signalCode: null };
    await drainGroup(s, { ...defaultAgyHeadlessDeps(), kill: () => {}, observeGroup: () => ({ state: 'alive' }) });
    expect(signalsOf(s)).toEqual({ term: 'sent', kill: 'sent' });
  });

  it('(red) TERM sent, KILL failed (EPERM)', async () => {
    agyHeadlessSeams.timing.graceMs = 30;
    agyHeadlessSeams.timing.settleMs = 30;
    const s = { pid: P, exitCode: null, signalCode: null };
    await drainGroup(s, {
      ...defaultAgyHeadlessDeps(),
      kill: (_t, signal) => {
        if (signal === 'SIGKILL') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
      observeGroup: () => ({ state: 'alive' }),
    });
    expect(signalsOf(s)).toEqual({ term: 'sent', kill: 'failed' });
  });

  it('(red) TERM failed: nothing more was sent', async () => {
    agyHeadlessSeams.timing.graceMs = 30;
    agyHeadlessSeams.timing.settleMs = 30;
    const s = { pid: P, exitCode: null, signalCode: null };
    await drainGroup(s, {
      ...defaultAgyHeadlessDeps(),
      kill: () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
      observeGroup: () => ({ state: 'alive' }),
    });
    expect(signalsOf(s)).toEqual({ term: 'failed', kill: 'none' });
  });
});
