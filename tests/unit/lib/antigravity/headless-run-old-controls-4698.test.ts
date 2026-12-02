/**
 * The negative controls of S7 and S8 against fa83674db's OWN code (Issue #4698 t6, opus r3 P3:
 * "陰性の対照 2 行が fa83674db を呼ばない"). `headless-run-s7-4698.test.ts` judges a drain written in
 * the test; here the judge is run on fa83674db's own drain, kept word for word in
 * `tests/fixtures/agy-headless-old-fa83674db/headless-run-drain.ts` (t7, opus r4 P1: `git show`
 * at test time failed in a depth-1 clone, CI's checkout; the fixture needs no history).
 *
 *  - S7: the sentry died first (killed from outside). fa83674db's `drainGroup(pgid)` sends TERM
 *    (and KILL) to the number anyway — the judge names it.
 *  - S8: the wall clock jumps an hour forward after TERM. fa83674db's wait reads `Date.now`, so its
 *    KILL comes before the grace passed on the monotonic clock.
 *
 * @vitest-environment node
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as oldDrain from '../../../fixtures/agy-headless-old-fa83674db/headless-run-drain';

vi.setConfig({ testTimeout: 20_000 });

const OLD = 'fa83674db';
const P = 454_545;

interface OldRun {
  drainGroup: (pgid: number, deps: unknown) => Promise<{ state: string }>;
  defaultAgyHeadlessDeps: () => Record<string, unknown>;
}
interface OldLock {
  agyHeadlessSeams: { timing: { graceMs: number; settleMs: number; pollMs: number } };
}

const oldRun = oldDrain as unknown as OldRun;
const oldLock = oldDrain as unknown as OldLock;
const savedTiming = { ...oldLock.agyHeadlessSeams.timing };

beforeAll(() => {
  oldLock.agyHeadlessSeams.timing.graceMs = 100;
  oldLock.agyHeadlessSeams.timing.settleMs = 200;
  oldLock.agyHeadlessSeams.timing.pollMs = 1;
});

afterAll(() => {
  vi.restoreAllMocks();
  Object.assign(oldLock.agyHeadlessSeams.timing, savedTiming);
});

interface Sent {
  target: number;
  signal: string;
  held: boolean;
}

/** The judge of `headless-run-s7-4698.test.ts`: every signal to the group while P was held. */
const judgeS7 = (sent: Sent[]): string[] => sent.filter((s) => (!Number.isInteger(s.target) || s.target < 0) && !s.held).map((s) => `S7: ${s.signal} to ${s.target} after the sentry's exit`);

describe(`${OLD}'s own drain under the judges (opus r3 P3)`, () => {
  it('S7: the sentry died first — fa83674db sends TERM to the number anyway; the judge names it', async () => {
    const sentry = { pid: P, exitCode: null, signalCode: 'SIGKILL' };
    const sent: Sent[] = [];
    await oldRun.drainGroup(P, {
      ...oldRun.defaultAgyHeadlessDeps(),
      kill: (target: number, signal: string) => {
        sent.push({ target, signal, held: sentry.exitCode === null && sentry.signalCode === null });
      },
      observeGroup: () => ({ state: 'alive' }),
    });
    expect(judgeS7(sent)).toContain(`S7: SIGTERM to -${P} after the sentry's exit`);
  });

  it('S8: the wall clock jumps an hour forward after TERM — fa83674db\'s KILL comes before the grace (monotonic)', async () => {
    const started = performance.now();
    const kills: Array<{ signal: string; at: number }> = [];
    const real = Date.now.bind(Date);
    let killed = false;
    let jumped = false;
    await oldRun.drainGroup(P, {
      ...oldRun.defaultAgyHeadlessDeps(),
      kill: (_target: number, signal: string) => {
        kills.push({ signal, at: performance.now() - started });
        if (signal === 'SIGKILL') killed = true;
      },
      observeGroup: () => {
        // after TERM, once the grace's end was read: the wall clock moves an hour ahead (and keeps moving)
        if (!jumped) {
          jumped = true;
          vi.spyOn(Date, 'now').mockImplementation(() => real() + 3_600_000);
        }
        return killed ? { state: 'gone' } : { state: 'alive' };
      },
    });
    vi.restoreAllMocks();
    expect(kills.find((k) => k.signal === 'SIGKILL')?.at ?? Infinity).toBeLessThan(100);
  });
});
