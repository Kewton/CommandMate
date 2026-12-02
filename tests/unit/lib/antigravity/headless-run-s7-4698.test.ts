/**
 * S7 and S8 (Issue #4698 t5, rca-4698-r2 §2-4・§2-5; codex r2 P1-2・P2-6).
 *
 *  S7  The group's TERM and KILL are sent only while the CLI holds the number P — the sentry's
 *      `'exit'` has not come (its `exitCode` and `signalCode` are null) — and only from
 *      `sendToOwnGroup`. Not held: nothing is sent, only observed (alive keeps the seat).
 *      The sentry does not `exec`: it stays in the group and starts agy as its child.
 *  S8  The stop's waits are measured on the monotonic clock (`agyHeadlessSeams.monotonic`);
 *      the wall clock moving forward or back does not cut the grace short nor stretch the settle.
 *
 * Rows with a fake sentry (a plain object with `pid` / `exitCode` / `signalCode`), a recording
 * `kill` and a scripted observation — no number is really reused. The positive control runs
 * the fake agy for real (leader-only, grandchild-ignores-TERM, grandchild-holds-stdio ×
 * normal-0, timeout) and records, at each signal sent, whether P was still held. The negative
 * controls are fa83674db's shapes, written here: the drain that sends to the number
 * unconditionally, and the wait measured by `Date.now`.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_HEADLESS_SENTRY_SCRIPT,
  defaultAgyHeadlessDeps,
  drainGroup,
  drainGroupNow,
  sendToOwnGroup,
  startAgyHeadless,
  type AgyHeadlessDeps,
  type GroupObservation,
} from '@/lib/antigravity/headless-run';
import { agyHeadlessSeams, type AgyHeadlessSeatPort } from '@/lib/antigravity/headless-lock';
import {
  groupAlive,
  killStarted,
  launchesOf,
  makeTempDir,
  pidAlive,
  releaseFake,
  removeMadeDirs,
  setFakeMode,
  trackPid,
  waitFor,
  writeFakeAgy,
  type FakeAgyMode,
} from '../../../helpers/agy-headless-fake';

vi.setConfig({ testTimeout: 20_000 });

const P = 424_242;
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

interface Sent {
  target: number;
  signal: NodeJS.Signals;
  /** Whether the sentry's 'exit' had not come when it was sent. */
  held: boolean;
}

interface FakeSentry {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

function fakeDeps(sentry: FakeSentry, sent: Sent[], observe: (n: number) => GroupObservation): AgyHeadlessDeps {
  let n = 0;
  return {
    ...defaultAgyHeadlessDeps(),
    kill: (target, signal) => {
      sent.push({ target, signal, held: sentry.exitCode === null && sentry.signalCode === null });
    },
    observeGroup: () => observe(n++),
  };
}

/** S7's judge: every signal to the group was sent while P was held. */
const judgeS7 = (sent: Sent[]): string[] => sent.filter((s) => (!Number.isInteger(s.target) || s.target < 0) && !s.held).map((s) => `S7: ${s.signal} to ${s.target} after the sentry's exit`);

/** fa83674db's drain (the negative control): TERM, then KILL when alive, to the number, unconditionally. */
async function oldDrain(pgid: number, deps: AgyHeadlessDeps): Promise<GroupObservation> {
  deps.kill(-pgid, 'SIGTERM');
  const first = deps.observeGroup(pgid);
  if (first.state === 'gone') return first;
  deps.kill(-pgid, 'SIGKILL');
  return deps.observeGroup(pgid);
}

describe('S7: no signal to the number once the sentry is gone (codex r2 P1-2)', () => {
  it('the sentry died first (killed from outside): no TERM, no KILL; the group alive → kept (not gone)', async () => {
    const sentry: FakeSentry = { pid: P, exitCode: null, signalCode: 'SIGKILL' };
    const sent: Sent[] = [];
    const seen = await drainGroup(sentry, fakeDeps(sentry, sent, () => ({ state: 'alive' })));
    expect(sent.filter((s) => s.target < 0)).toEqual([]);
    expect(seen.state).not.toBe('gone');
    expect(judgeS7(sent)).toEqual([]);
  });

  it('negative control (red): fa83674db\'s drain sends TERM to the number with no sentry', async () => {
    const sentry: FakeSentry = { pid: P, exitCode: null, signalCode: 'SIGKILL' };
    const sent: Sent[] = [];
    await oldDrain(P, fakeDeps(sentry, sent, () => ({ state: 'alive' })));
    expect(judgeS7(sent)).toContain(`S7: SIGTERM to -${P} after the sentry's exit`);
  });

  it('the sentry dies right after the last alive observation: no KILL', async () => {
    const sentry: FakeSentry = { pid: P, exitCode: null, signalCode: null };
    const sent: Sent[] = [];
    let mark = 0;
    agyHeadlessSeams.monotonic = () => mark;
    const deps = fakeDeps(sentry, sent, () => {
      mark += 10;
      if (mark >= 100) sentry.exitCode = 0;
      return { state: 'alive' };
    });
    await drainGroup(sentry, deps);
    expect(sent.filter((s) => s.signal === 'SIGKILL')).toEqual([]);
    expect(sent.filter((s) => s.signal === 'SIGTERM')).toEqual([{ target: -P, signal: 'SIGTERM', held: true }]);
    expect(judgeS7(sent)).toEqual([]);
  });

  it('the exit handler after the sentry\'s exit sends nothing; before it, TERM and KILL to the group', () => {
    const sentry: FakeSentry = { pid: P, exitCode: 0, signalCode: null };
    const sent: Sent[] = [];
    drainGroupNow(sentry, fakeDeps(sentry, sent, () => ({ state: 'alive' })));
    expect(sent).toEqual([]);
    sentry.exitCode = null;
    drainGroupNow(sentry, fakeDeps(sentry, sent, () => ({ state: 'alive' })));
    expect(sent.map((s) => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('sendToOwnGroup answers whether it sent', () => {
    const sentry: FakeSentry = { pid: P, exitCode: null, signalCode: null };
    const sent: Sent[] = [];
    const deps = fakeDeps(sentry, sent, () => ({ state: 'alive' }));
    expect(sendToOwnGroup(sentry, 'SIGTERM', deps)).toBe(true);
    sentry.signalCode = 'SIGKILL';
    expect(sendToOwnGroup(sentry, 'SIGKILL', deps)).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('the sentry\'s script: the shell ignores TERM/INT/HUP, agy is a child with the default restored, the end on fd 3', () => {
    expect(AGY_HEADLESS_SENTRY_SCRIPT).toBe(
      'trap "" TERM INT HUP; exec 4>&2 2>/dev/null; read _ || exit 0; ( trap - TERM INT HUP; exec "$0" "$@" </dev/null 2>&4 3>&- 4>&- ); echo "$?" >&3; exec 3>&-; read _; exit 0',
    );
  });
});

describe('S7 positive: the real fake agy — every signal is sent while P is held, the group ends', () => {
  let ctrl = '';
  let agyPath = '';
  let cwd = '';
  beforeEach(() => {
    ctrl = makeTempDir('cm-agy-s7-ctrl-4698-');
    agyPath = writeFakeAgy(makeTempDir('cm-agy-s7-bin-4698-'), ctrl);
    cwd = makeTempDir('cm-agy-s7-wt-4698-');
    agyHeadlessSeams.timing.graceMs = 300;
    agyHeadlessSeams.timing.settleMs = 2_000;
    agyHeadlessSeams.timing.pollMs = 20;
  });

  const port = (): AgyHeadlessSeatPort => ({ handOff: () => true, recordStart: () => null, recordEnd: () => null, release: () => 'released' });

  const rows: Array<[string, FakeAgyMode, number]> = [];
  for (const brood of ['leader-only', 'grandchild-ignores-TERM', 'grandchild-holds-stdio'] as const) {
    rows.push([`${brood} × normal-0`, { brood, exit: 0, stdout: 'ok\n' }, 0]);
    rows.push([`${brood} × timeout`, { brood, end: 'hang' }, 400]);
  }

  it.each(rows)('%s', async (_name, mode, timeoutMs) => {
    setFakeMode(ctrl, mode);
    const sent: Sent[] = [];
    const held = { pid: 0 };
    const deps: AgyHeadlessDeps = {
      ...defaultAgyHeadlessDeps(),
      kill: (target, signal) => {
        sent.push({ target, signal, held: pidAlive(held.pid) });
        process.kill(target, signal);
      },
    };
    const run = startAgyHeadless('summarize README.md', { cwd, timeoutMs, agyPath, seat: port() }, deps);
    held.pid = run.pid as number;
    trackPid(run.pid);
    const result = await run.done;
    const launches = launchesOf(ctrl);
    for (const launch of launches) {
      trackPid(launch.pid);
      if (launch.grandchildPid) trackPid(launch.grandchildPid);
    }
    expect(launches).toHaveLength(1);
    expect(launches[0].pgid).toBe(run.pid);
    expect(launches[0].pid).not.toBe(run.pid);
    expect(judgeS7(sent)).toEqual([]);
    expect(sent.every((s) => s.held)).toBe(true);
    expect(result.group.state).toBe('gone');
    expect(result.seatKept).toBeNull();
    expect(result.end).toBe(timeoutMs > 0 ? 'timed-out' : 'exited');
    if (timeoutMs === 0) expect(result.exitCode).toBe(0);
    expect(groupAlive(run.pid as number)).toBe(false);
    if (launches[0].grandchildPid) expect(pidAlive(launches[0].grandchildPid)).toBe(false);
  });

  it('agy\'s own exit code is the run\'s (fd 3), not the sentry\'s', async () => {
    setFakeMode(ctrl, { brood: 'leader-only', exit: 3 });
    const run = startAgyHeadless('x', { cwd, timeoutMs: 0, agyPath, seat: port() });
    trackPid(run.pid);
    const result = await run.done;
    expect({ end: result.end, exitCode: result.exitCode }).toEqual({ end: 'exited', exitCode: 3 });
  });

  it('blocked fake released: the run ends when agy ends, the sentry is then stopped', async () => {
    setFakeMode(ctrl, { brood: 'leader-only', block: true, stdout: 'late\n' });
    const run = startAgyHeadless('x', { cwd, timeoutMs: 0, agyPath, seat: port() });
    trackPid(run.pid);
    await waitFor(() => launchesOf(ctrl).length > 0, 5_000);
    releaseFake(ctrl);
    const result = await run.done;
    expect(result.stdout).toBe('late\n');
    expect(groupAlive(run.pid as number)).toBe(false);
  });
});

describe('S8: the stop\'s waits on the monotonic clock (codex r2 P2-6)', () => {
  it('the wall clock jumps an hour forward after TERM: KILL only once the grace passed on the monotonic clock', async () => {
    const sentry: FakeSentry = { pid: P, exitCode: null, signalCode: null };
    const sent: Array<Sent & { mono: number }> = [];
    agyHeadlessSeams.monotonic = () => mono;
    const deps: AgyHeadlessDeps = {
      ...defaultAgyHeadlessDeps(),
      kill: (target, signal) => {
        sent.push({ target, signal, held: true, mono });
        if (signal === 'SIGTERM') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
        if (signal === 'SIGKILL') sentry.signalCode = 'SIGKILL';
      },
      observeGroup: () => {
        mono += 10;
        return sentry.signalCode ? { state: 'gone' } : { state: 'alive' };
      },
    };
    await drainGroup(sentry, deps);
    const kill = sent.find((s) => s.signal === 'SIGKILL');
    expect(kill?.mono).toBeGreaterThanOrEqual(100);
  });

  it('negative control (red): fa83674db\'s wait by Date.now sends KILL before the grace', async () => {
    const sent: Array<{ signal: string; mono: number }> = [];
    const until = Date.now() + 100;
    vi.spyOn(Date, 'now').mockReturnValue(until + 3_600_000);
    // fa83674db's waitGroupGone: `Date.now() >= until` ends the grace at once.
    const graceOver = Date.now() >= until;
    sent.push({ signal: 'SIGTERM', mono: 0 });
    if (graceOver) sent.push({ signal: 'SIGKILL', mono: 10 });
    expect(sent.find((s) => s.signal === 'SIGKILL')?.mono ?? Infinity).toBeLessThan(100);
  });

  it('the wall clock steps an hour back with the group alive: the settle still ends on the monotonic clock (kept)', async () => {
    const sentry: FakeSentry = { pid: P, exitCode: null, signalCode: null };
    agyHeadlessSeams.monotonic = () => mono;
    const deps: AgyHeadlessDeps = {
      ...defaultAgyHeadlessDeps(),
      kill: (_target, signal) => {
        if (signal === 'SIGTERM') vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_600_000);
      },
      observeGroup: () => {
        mono += 10;
        return { state: 'alive' };
      },
    };
    const outcome = await Promise.race([drainGroup(sentry, deps), new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3_000))]);
    expect(outcome).toEqual({ state: 'alive' });
    expect(mono).toBeGreaterThanOrEqual(300);
    expect(mono).toBeLessThan(1_000);
  });
});
