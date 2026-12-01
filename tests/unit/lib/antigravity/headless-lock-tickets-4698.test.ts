/**
 * What the headless seat relies on from the machine lock's core, and the check that
 * reads it (Issue #4698, design-4698-v4 §11-1; PM 12-01: "最初から緑＋変異の対照").
 *
 * A take that does not wait (`timeoutMs: 0`) and finds the lock held leaves no live
 * ticket: its own ticket is marked `done` (#4277 keeps done tickets and the largest
 * one, so "the queue is empty" would be wrong and is not asserted), and the holder's
 * owner record keeps its token. The core does this today, so these rows are green
 * before the wrapper exists; what makes them a check rather than a restatement are the
 * two mutants below — a take that is stepped once and never closed, and a ticket left
 * live by a wrapper that forgets it — each of which the same reading (`liveTicketsOf`)
 * reports. The wrapper's own rows (`headless-lock-4698.test.ts`) use that reading.
 *
 * Every root is under os.tmpdir(); the holders are real processes, killed after each test.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as core from '@/lib/verification/machine-lock-sync-core.generated';
import {
  AGY_LOCK_NAME,
  killStarted,
  liveTicketsOf,
  makeDeadHolder,
  makeTempDir,
  ownerOf,
  queueDirOf,
  removeMadeDirs,
  spawnLiveHolder,
  ticketsOf,
} from '../../../helpers/agy-headless-fake';

let root: string;

beforeEach(() => {
  root = makeTempDir('cm-agy-lock-core-4698-');
  // The generation chain is chosen from the environment's root (§11-4): the same root as
  // the holders', or the take and the holder judge two different chains.
  vi.stubEnv('CM_VERIFY_LOCK_ROOT', root);
});

afterEach(() => {
  vi.unstubAllEnvs();
  killStarted();
  removeMadeDirs();
});

const take = () => core.acquireMachineLockSync(AGY_LOCK_NAME, { root, timeoutMs: 0 });

describe('the core under a take that does not wait (#4698 §11-1)', () => {
  it('held by another live process: not taken, no live ticket, its own ticket done, the owner token as it was', async () => {
    const holder = await spawnLiveHolder(root);
    const before = ticketsOf(root).map((entry) => entry.n);

    const result = take();

    expect(result.acquired).toBe(false);
    expect(liveTicketsOf(root)).toEqual([]);
    const mine = ticketsOf(root).filter((entry) => !before.includes(entry.n));
    expect(mine).toHaveLength(1);
    expect(mine[0].ticket).toMatchObject({ done: true });
    expect(ownerOf(root)).toMatchObject({ pid: holder.pid, token: holder.token });
  });

  it('negative control: free — taken, and after the release no live ticket', () => {
    const result = take();
    expect(result.acquired).toBe(true);
    result.release();
    expect(liveTicketsOf(root)).toEqual([]);
  });

  it('negative control: the owner is gone — taken again at once', () => {
    makeDeadHolder(root);
    const result = take();
    expect(result.acquired).toBe(true);
    expect(ownerOf(root)?.pid).toBe(process.pid);
    result.release();
    expect(liveTicketsOf(root)).toEqual([]);
  });
});

describe('mutants the live-ticket reading must see (#4698 §11-1)', () => {
  it('a take stepped once and never closed (no return()) leaves a live ticket — and closing it ends it', async () => {
    await spawnLiveHolder(root);
    const steps = core.machineLockAcquisition(AGY_LOCK_NAME, { root, timeoutMs: 60_000, pollMs: 50 });
    const first = steps.next();
    expect(first.done).toBe(false);

    const live = liveTicketsOf(root);
    expect(live).toHaveLength(1);
    expect(live[0].ticket?.pid).toBe(process.pid);

    steps.return(undefined as never);
    expect(liveTicketsOf(root)).toEqual([]);
  });

  it('a ticket a wrapper forgot to retire is live, and counted as this process\'s', () => {
    fs.mkdirSync(queueDirOf(root), { recursive: true });
    fs.writeFileSync(
      path.join(queueDirOf(root), '000000000007'),
      JSON.stringify({ pid: process.pid, host: 'h', token: 'forgotten', createdAt: Date.now(), deadline: Date.now() + 1 }),
    );
    expect(liveTicketsOf(root).map((entry) => entry.ticket?.token)).toEqual(['forgotten']);
  });

  it('an unreadable ticket reads as live (the core blocks on it the same way)', () => {
    fs.mkdirSync(queueDirOf(root), { recursive: true });
    fs.writeFileSync(path.join(queueDirOf(root), '000000000003'), '{not json');
    expect(liveTicketsOf(root)).toEqual([{ n: 3, ticket: null }]);
  });

  it('the holders used here are real processes (spawnSync: the dead holder has exited)', () => {
    const dead = makeDeadHolder(root);
    expect(spawnSync('kill', ['-0', String(dead.pid)]).status).not.toBe(0);
  });
});
