/**
 * S8 for D5 (Issue #4698 t6, pm-answer-4698-t5-r3 §2; codex r3 P2-2): the release as the
 * queue's head (the core's `releaseAsHead`) waits for its turn within a budget measured on the
 * monotonic clock. The core's own wait reads the wall clock (and writes it into its ticket, which
 * stays so); the seat bounds it from outside — a `sleep` that ends the wait once the monotonic
 * budget is spent, and a new try when the wall clock jumped forward and ended it early — so the
 * wall clock moving forward does not cut the wait short, nor moving back stretch it.
 *
 * The queue is blocked by a ticket planted ahead (this process's pid, a far deadline: never
 * retired). Every root is under os.tmpdir(). 597ffe626 fails both rows (red): forward it answers
 * `not-head` at once, back it waits the core's 10 s plus the step.
 *
 * @vitest-environment node
 */

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@/lib/verification/machine-lock-sync-core.generated';
import { acquireAgyHeadlessLock, agyHeadlessSeams, type AgyHeadlessSeat } from '@/lib/antigravity/headless-lock';
import { deadPid, makeTempDir, queueDirOf, removeMadeDirs } from '../../../helpers/agy-headless-fake';

vi.setConfig({ testTimeout: 30_000 });

let root = '';
const savedTiming = { ...agyHeadlessSeams.timing };

beforeEach(() => {
  root = makeTempDir('cm-agy-d5-clock-4698-');
  vi.stubEnv('CM_VERIFY_LOCK_ROOT', root);
  (agyHeadlessSeams.timing as { headMs?: number }).headMs = 800;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.assign(agyHeadlessSeams.timing, savedTiming);
  delete (agyHeadlessSeams.timing as { headMs?: number }).headMs;
  removeMadeDirs();
});

/** A seat handed off to a dead number, and a live ticket ahead of every new one. */
function blockedSeat(): AgyHeadlessSeat {
  const seat = acquireAgyHeadlessLock();
  if (!seat.acquired) throw new Error('the seat was not taken');
  const dead = deadPid();
  if (!seat.handOff(dead, dead).ok) throw new Error('the hand-off was not made');
  const queue = queueDirOf(root);
  fs.mkdirSync(queue, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(
    path.join(queue, core.ticketName(0) as string),
    JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'blocker-4698', createdAt: now, deadline: now + 100 * 3_600_000 }),
  );
  return seat;
}

/** Date.now as real, then `offsetMs` added once `afterMs` passed (a step of the wall clock). */
function stepWallClock(afterMs: number, offsetMs: number): void {
  const real = Date.now.bind(Date);
  const startedAt = real();
  vi.spyOn(Date, 'now').mockImplementation(() => {
    const t = real();
    return t - startedAt >= afterMs ? t + offsetMs : t;
  });
}

describe('D5 waits its budget on the monotonic clock (codex r3 P2-2)', () => {
  it('(red) the wall clock jumps an hour forward: the head\'s wait still lasts its budget, then not-head (kept)', () => {
    const seat = blockedSeat();
    stepWallClock(30, 3_600_000);
    const started = performance.now();
    const result = seat.release();
    const took = performance.now() - started;
    expect(result).toBe('not-head');
    expect(took).toBeGreaterThanOrEqual(700);
  });

  it('(red) the wall clock steps 3 s back: the head\'s wait still ends at its budget', () => {
    const seat = blockedSeat();
    stepWallClock(30, -3_000);
    const started = performance.now();
    const result = seat.release();
    const took = performance.now() - started;
    expect(result).toBe('not-head');
    expect(took).toBeLessThan(2_000);
  });

  it('no queue ahead: released at once (the budget is not waited)', () => {
    const seat = acquireAgyHeadlessLock();
    if (!seat.acquired) throw new Error('the seat was not taken');
    const dead = deadPid();
    expect(seat.handOff(dead, dead).ok).toBe(true);
    const started = performance.now();
    expect(seat.release()).toBe('released');
    expect(performance.now() - started).toBeLessThan(250);
  });
});
