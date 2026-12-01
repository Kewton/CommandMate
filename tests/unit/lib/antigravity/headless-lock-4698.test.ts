/**
 * The headless seat's thin wrapper over the machine lock (Issue #4698, design-4698-v4
 * §2-3・§11-1・§11-4).
 *
 * `acquireAgyHeadlessLock()` takes `agy-headless` without waiting
 * (`acquireMachineLockSync(name, { timeoutMs: 0 })`) under the root
 * `machineLockRootOf(process.env)` — it takes no root of its own (§11-4: a root passed as
 * an argument put the generation directory in the real `~/.commandmate/locks`). The
 * three results of a take that does not wait are held here: free → taken; held by a
 * live process → not taken; held by a gone owner → taken again. In each, no live
 * ticket is left (§11-1: the done tickets and the largest one stay for #4277).
 *
 * The core's own judgement (owner alive, pid reuse) is not restated: the core's suites
 * hold it. Both `CM_VERIFY_LOCK_ROOT` and `HOME` point into os.tmpdir(); one row asserts
 * that the real `~/.commandmate/locks` is not touched (read: a listing with mtimes).
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGY_HEADLESS_LOCK_NAME,
  acquireAgyHeadlessLock,
  agyHeadlessStatePath,
} from '@/lib/antigravity/headless-lock';
import {
  killStarted,
  liveTicketsOf,
  lockDirOf,
  makeDeadHolder,
  makeTempDir,
  ownerOf,
  removeMadeDirs,
  spawnLiveHolder,
  statePathOf,
  ticketsOf,
} from '../../../helpers/agy-headless-fake';

/** The real locks directory, read (never written) to show it is not touched. */
const REAL_LOCKS = path.join(os.homedir(), '.commandmate', 'locks');

function listingOf(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return ['<absent>'];
  }
  return names.sort().map((name) => {
    try {
      return `${name}@${fs.lstatSync(path.join(dir, name)).mtimeMs}`;
    } catch {
      return `${name}@?`;
    }
  });
}

let root: string;
let home: string;

beforeEach(() => {
  root = makeTempDir('cm-agy-lock-4698-');
  home = makeTempDir('cm-agy-home-4698-');
  vi.stubEnv('CM_VERIFY_LOCK_ROOT', root);
  vi.stubEnv('HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  killStarted();
  removeMadeDirs();
});

describe('acquireAgyHeadlessLock (#4698 §2-3・§11-4)', () => {
  it('names the lock agy-headless and the state file <root>/agy-headless.state', () => {
    expect(AGY_HEADLESS_LOCK_NAME).toBe('agy-headless');
    expect(agyHeadlessStatePath()).toBe(statePathOf(root));
  });

  it('free: taken under CM_VERIFY_LOCK_ROOT; the release leaves no lock and no live ticket', () => {
    const result = acquireAgyHeadlessLock();
    expect(result.acquired).toBe(true);
    expect(ownerOf(root)?.pid).toBe(process.pid);
    expect(fs.readdirSync(root).sort()).toEqual(
      expect.arrayContaining(['agy-headless.gen', 'agy-headless.lock', 'agy-headless.queue']),
    );
    expect(fs.existsSync(path.join(home, '.commandmate'))).toBe(false);

    if (result.acquired) result.release();
    expect(fs.existsSync(lockDirOf(root))).toBe(false);
    expect(liveTicketsOf(root)).toEqual([]);
  });

  it('held by a live process: not taken, at once; no live ticket, its own ticket done, the owner as it was', async () => {
    const holder = await spawnLiveHolder(root);
    const before = ticketsOf(root).map((entry) => entry.n);
    const startedAt = Date.now();

    const result = acquireAgyHeadlessLock();

    expect(result.acquired).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(liveTicketsOf(root)).toEqual([]);
    const mine = ticketsOf(root).filter((entry) => !before.includes(entry.n));
    expect(mine.map((entry) => entry.ticket?.done)).toEqual([true]);
    expect(ownerOf(root)).toMatchObject({ pid: holder.pid, token: holder.token });
  });

  it('held by a gone owner: taken again, and released clean', () => {
    const dead = makeDeadHolder(root);
    expect(spawnSync('kill', ['-0', String(dead.pid)]).status).not.toBe(0);

    const result = acquireAgyHeadlessLock();
    expect(result.acquired).toBe(true);
    expect(ownerOf(root)?.pid).toBe(process.pid);
    if (result.acquired) result.release();
    expect(liveTicketsOf(root)).toEqual([]);
  });

  it('takes no root of its own: an argument naming another root is not where the lock goes', () => {
    const elsewhere = makeTempDir('cm-agy-elsewhere-4698-');
    const take = acquireAgyHeadlessLock as unknown as (options: Record<string, unknown>) => ReturnType<typeof acquireAgyHeadlessLock>;
    const result = take({ root: elsewhere, lockPath: path.join(elsewhere, 'agy-headless.lock') });
    expect(result.acquired).toBe(true);
    expect(ownerOf(root)?.pid).toBe(process.pid);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    if (result.acquired) result.release();
  });

  it('the real ~/.commandmate/locks is not touched by a take, a refused take and a release', async () => {
    const before = listingOf(REAL_LOCKS);

    const first = acquireAgyHeadlessLock();
    if (first.acquired) first.release();
    await spawnLiveHolder(root);
    acquireAgyHeadlessLock();

    expect(listingOf(REAL_LOCKS)).toEqual(before);
  });
});
