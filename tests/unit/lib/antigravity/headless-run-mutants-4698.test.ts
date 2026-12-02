/**
 * The run's steps against their mutants (Issue #4698 t4, rca-4698-ab §1-3 S1〜S6, the negative
 * controls n2〜n7 of brief-4698-s15-t4 / review-rca-4698-ab-c12).
 *
 * Each case runs `startAgyHeadless` in this process with the fake agy (its group built as the
 * case says) and a recording seat port, and judges what happened with one judge per
 * invariant. The product's steps pass every judge; each mutant — made here by replacing a
 * dependency the run takes (`deps`) or the interval's reading — is red under the judge it
 * breaks:
 *
 *   n2 the stop's signals sent to agy's pid only (not its group)   → S5: a grandchild is left
 *   n3 release before the stop                                     → S2: released while the group is there
 *   n4 an observation that failed (EPERM) read as gone             → S3: released without seeing ESRCH
 *   n5 the line written before the hand-off                        → S4: agy ran though the hand-off failed
 *   n6 the start recorded after the line                           → S4: agy ran though the start was not written
 *   n7 a start without an end read as no run                       → S6: the next run is let in
 *
 * (n1 is the brood table run against f388f570e's implementation.) Also: every release result
 * of the core (`released` `missing` frees; `deferred` `unknown` `kept` `not-head` keep — 36
 * with the process group named) through the seam, and a timed-out run whose agy exits 0 on
 * SIGTERM ends `timed-out`. The real agy is never run; every place is under os.tmpdir().
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_HEADLESS_END_STEPS,
  AGY_HEADLESS_START_STEPS,
  defaultAgyHeadlessDeps,
  startAgyHeadless,
  type AgyHeadlessDeps,
  type AgyHeadlessResult,
} from '@/lib/antigravity/headless-run';
import {
  agyHeadlessSeams,
  headlessIntervalVerdict,
  seatFreed,
  type AgyHeadlessReleaseResult,
  type AgyHeadlessSeatPort,
} from '@/lib/antigravity/headless-lock';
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

let ctrl = '';
let agyPath = '';
let cwd = '';
const savedTiming = { ...agyHeadlessSeams.timing };

beforeEach(() => {
  ctrl = makeTempDir('cm-agy-mut-ctrl-4698-');
  agyPath = writeFakeAgy(makeTempDir('cm-agy-mut-bin-4698-'), ctrl);
  cwd = makeTempDir('cm-agy-mut-wt-4698-');
  agyHeadlessSeams.timing.graceMs = 200;
  agyHeadlessSeams.timing.settleMs = 1_000;
});

afterEach(() => {
  Object.assign(agyHeadlessSeams.timing, savedTiming);
  killStarted([ctrl]);
  removeMadeDirs();
});

/** What the seat port saw, in order. */
interface PortLog {
  events: string[];
  /** Whether agy's group had a member when `release` was called (null: not called). */
  groupAliveAtRelease: boolean | null;
}

function recordingPort(
  log: PortLog,
  pgidOf: () => number | undefined,
  answers: { handOff?: boolean; recordStart?: string | null; release?: AgyHeadlessReleaseResult } = {},
): AgyHeadlessSeatPort {
  return {
    handOff: () => {
      log.events.push('hand-off');
      return answers.handOff ?? true;
    },
    recordStart: () => {
      log.events.push('record-start');
      return answers.recordStart ?? null;
    },
    recordEnd: () => {
      log.events.push('record-end');
      return null;
    },
    release: () => {
      log.events.push('release');
      const pgid = pgidOf();
      log.groupAliveAtRelease = typeof pgid === 'number' ? groupAlive(pgid) : false;
      return answers.release ?? 'released';
    },
  };
}

interface Case {
  mode: FakeAgyMode;
  /** Let the fake end (a blocked fake) once it started. */
  release?: boolean;
  timeoutMs?: number;
  port?: { handOff?: boolean; recordStart?: string | null; release?: AgyHeadlessReleaseResult };
}

interface Outcome {
  result: AgyHeadlessResult;
  log: PortLog;
  launches: number;
  /** Whether a member of agy's group (the leader or its grandchild) was left after the run. */
  leftAfter: boolean;
}

async function runCase(c: Case, deps: AgyHeadlessDeps): Promise<Outcome> {
  setFakeMode(ctrl, c.mode);
  const log: PortLog = { events: [], groupAliveAtRelease: null };
  const group: { pgid?: number } = {};
  const run = startAgyHeadless('summarize README.md', { cwd, timeoutMs: c.timeoutMs ?? 0, agyPath, seat: recordingPort(log, () => group.pgid, c.port) }, deps);
  group.pgid = run.pid;
  const pgid = run.pid;
  trackPid(run.pid);
  if (c.release) {
    await waitFor(() => launchesOf(ctrl).length > 0, 5_000);
    releaseFake(ctrl);
  }
  const result = await run.done;
  const launches = launchesOf(ctrl);
  for (const launch of launches) if (launch.grandchildPid) trackPid(launch.grandchildPid);
  const leftAfter = (typeof pgid === 'number' && groupAlive(pgid)) || launches.some((l) => (l.grandchildPid ? pidAlive(l.grandchildPid) : false));
  return { result, log, launches: launches.length, leftAfter };
}

/** S2・S5: after a run that was let go, nothing of the group is left, and release came only after ESRCH. */
function judgeStop(o: Outcome): string[] {
  const broken: string[] = [];
  if (o.leftAfter) broken.push('S5: a member of agy\'s group is left after the run');
  if (o.log.groupAliveAtRelease === true) broken.push('S2: released while the group had a member');
  return broken;
}

/** S3: an observation that failed never releases. */
function judgeUnknownKeeps(o: Outcome): string[] {
  return o.log.events.includes('release') ? ['S3: released though the group was never seen gone'] : [];
}

/** S4: agy's body never ran when the hand-off or the start record failed. */
function judgeNotStarted(o: Outcome): string[] {
  return o.launches > 0 ? [`S4: agy ran ${o.launches} time(s) without a hand-off and a start record`] : [];
}

const product = (): AgyHeadlessDeps => defaultAgyHeadlessDeps();

const GRANDCHILD_LEFT: Case = { mode: { brood: 'grandchild-ignores-TERM', block: true, stdout: 'answer\n' }, release: true };
const UNKNOWN_GROUP: Case = { mode: { brood: 'leader-only', block: true }, release: true };
const alwaysUnknown = (): AgyHeadlessDeps => ({ ...product(), observeGroup: () => ({ state: 'unknown', code: 'EPERM' }) });

describe('n2・n3: the stop goes to the group and release waits for ESRCH (S2・S5)', () => {
  it('the product: normal-0 × grandchild-ignores-TERM leaves nothing and releases after ESRCH', async () => {
    const o = await runCase(GRANDCHILD_LEFT, product());
    expect(o.result.end).toBe('exited');
    expect(o.log.events).toEqual(['hand-off', 'record-start', 'record-end', 'release']);
    expect(judgeStop(o)).toEqual([]);
  });

  it('n2 (red): the stop\'s signals to agy\'s pid only leave the grandchild', async () => {
    const deps: AgyHeadlessDeps = { ...product(), kill: (target, signal) => process.kill(Math.abs(target), signal) };
    const o = await runCase(GRANDCHILD_LEFT, deps);
    expect(judgeStop(o)).toContain('S5: a member of agy\'s group is left after the run');
  });

  it('n3 (red): release before the stop releases while the group is there', async () => {
    const deps: AgyHeadlessDeps = { ...product(), endSteps: ['release', 'drain', 'record-end'] };
    const o = await runCase(GRANDCHILD_LEFT, deps);
    expect(judgeStop(o)).toContain('S2: released while the group had a member');
  });
});

describe('n4: an observation that failed keeps the seat (S3)', () => {
  it('the product: EPERM on every observation of the group → seatKept group, no end, no release', async () => {
    const o = await runCase(UNKNOWN_GROUP, alwaysUnknown());
    expect(o.result.seatKept).toBe('group');
    expect(o.result.group).toEqual({ state: 'unknown', code: 'EPERM' });
    expect(o.log.events).toEqual(['hand-off', 'record-start']);
    expect(judgeUnknownKeeps(o)).toEqual([]);
  });

  it('n4 (red): EPERM read as gone releases', async () => {
    const unknown = alwaysUnknown();
    const deps: AgyHeadlessDeps = {
      ...unknown,
      observeGroup: (pgid) => {
        const seen = unknown.observeGroup(pgid);
        return seen.state === 'unknown' ? { state: 'gone' } : seen;
      },
    };
    const o = await runCase(UNKNOWN_GROUP, deps);
    expect(judgeUnknownKeeps(o)).not.toEqual([]);
  });
});

describe('n5・n6: agy moves only after the hand-off and the start are written (S4)', () => {
  /**
   * The same deps for the product and the mutants: the stop's first SIGTERM waits (up to 1 s) for agy's body to
   * have recorded itself, so a line written too early shows as a launch instead of racing the stop.
   */
  const patient = (base: AgyHeadlessDeps): AgyHeadlessDeps => ({
    ...base,
    kill: (target, signal) => {
      if (signal === 'SIGTERM') {
        const until = Date.now() + 1_000;
        while (launchesOf(ctrl).length === 0 && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      base.kill(target, signal);
    },
  });
  const handOffFails: Case = { mode: { brood: 'leader-only' }, port: { handOff: false } };
  const startFails: Case = { mode: { brood: 'leader-only' }, port: { recordStart: 'EIO: injected' } };

  it('the product: a failed hand-off → not-started, agy 0 times, the sentry stopped, released', async () => {
    const o = await runCase(handOffFails, patient(product()));
    expect({ end: o.result.end, notStarted: o.result.notStarted, started: o.result.started }).toEqual({ end: 'not-started', notStarted: 'hand-off', started: false });
    expect(o.log.events).toEqual(['hand-off', 'release']);
    expect(judgeNotStarted(o)).toEqual([]);
    expect(judgeStop(o)).toEqual([]);
  });

  it('the product: a start record that failed → not-started, agy 0 times, no end written', async () => {
    const o = await runCase(startFails, patient(product()));
    expect({ end: o.result.end, notStarted: o.result.notStarted, recordError: o.result.recordError }).toEqual({ end: 'not-started', notStarted: 'record-start', recordError: 'EIO: injected' });
    expect(o.log.events).toEqual(['hand-off', 'record-start', 'release']);
    expect(judgeNotStarted(o)).toEqual([]);
  });

  it('n5 (red): the line before the hand-off lets agy run though the hand-off failed', async () => {
    const o = await runCase(handOffFails, patient({ ...product(), startSteps: ['signal', 'hand-off', 'record-start'] }));
    expect(judgeNotStarted(o)).not.toEqual([]);
  });

  it('n6 (red): the start recorded after the line lets agy run though the record failed', async () => {
    const o = await runCase(startFails, patient({ ...product(), startSteps: ['hand-off', 'signal', 'record-start'] }));
    expect(judgeNotStarted(o)).not.toEqual([]);
  });

  it('the steps the product runs are these, in this order', () => {
    expect(AGY_HEADLESS_START_STEPS).toEqual(['hand-off', 'record-start', 'signal']);
    expect(AGY_HEADLESS_END_STEPS).toEqual(['drain', 'record-end', 'release']);
  });
});

describe('n7: a start without an end counts as running (S6)', () => {
  const NOW = 1_800_000_000_000;
  const open = { kind: 'record' as const, state: { startedAt: NOW - 61_000, limitAt: NOW + 3_600_000 }, text: '' };
  /** S6: a start without an end, before its limit, never lets the next run in. */
  const judgeOpen = (verdict: { kind: string }): string[] => (verdict.kind === 'clear' ? ['S6: a start without an end read as no run'] : []);

  it('the product: open until the limit, then 60 s', () => {
    const verdict = headlessIntervalVerdict(open, NOW, 60_000);
    expect(verdict).toEqual({ kind: 'open', startedAt: NOW - 61_000, until: NOW + 3_600_000 });
    expect(judgeOpen(verdict)).toEqual([]);
    // positive control: past the limit and 60 s, it clears
    expect(headlessIntervalVerdict(open, NOW + 3_660_000, 60_000)).toEqual({ kind: 'clear' });
  });

  it('n7 (red): reading a start without an end as no run lets the next one in', () => {
    const mutant = (read: typeof open, now: number, min: number) => {
      const verdict = headlessIntervalVerdict(read, now, min);
      return verdict.kind === 'open' ? { kind: 'clear' as const } : verdict;
    };
    expect(judgeOpen(mutant(open, NOW, 60_000))).not.toEqual([]);
  });
});

describe('the release\'s every result (review-rca-4698-ab-c12 P2-1)', () => {
  const RESULTS: AgyHeadlessReleaseResult[] = ['released', 'missing', 'deferred', 'unknown', 'kept', 'not-head'];

  it.each(RESULTS)('%s: freed only for released / missing; otherwise the run ends seatKept release', async (answer) => {
    const o = await runCase({ mode: { brood: 'leader-only' }, port: { release: answer } }, product());
    expect(o.result.release).toBe(answer);
    const frees = answer === 'released' || answer === 'missing';
    expect(seatFreed(answer)).toBe(frees);
    expect(o.result.seatKept).toBe(frees ? null : 'release');
  });
});

describe('--timeout is its own end (brief: 時間切れを exit の独立の理由に)', () => {
  it('agy that exits 0 on the stop\'s SIGTERM still ends timed-out', async () => {
    const o = await runCase({ mode: { brood: 'leader-only', end: 'exit-0-on-TERM' }, timeoutMs: 300 }, product());
    expect(o.result.exitCode).toBe(0);
    expect(o.result.end).toBe('timed-out');
    expect(judgeStop(o)).toEqual([]);
  });
});
