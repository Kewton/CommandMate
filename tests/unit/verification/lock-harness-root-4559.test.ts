/**
 * #4559 PR-3a (C15 decision 5; PM's disposition 12-07: an option): the harness's `take` (lock-4288-harness.ts)
 * with `rootEnv: true` gives the JS / TS implementations the env's CM_VERIFY_LOCK_ROOT = its `root`, as bash has it in its child's env — so the
 * generations of a lock under `root` are `root`'s own (<root>/<name>.gen), never a chain under the machine-lock
 * root the env named before the call (tests/setup.ts's pid root: <that root>/by-path/<hash>.gen). The env is
 * put back on every way out of take (try/finally): acquired, refused, an unknown, the acquisition's throw,
 * between's throw, keep, a nested take. Without the option (the default) take is as it was: the env untouched,
 * the chain in the outer root's by-path, a root that cannot be written answering reclaim-rmdir EACCES.
 * The table is the oracle (lock-harness-root-4559.oracle.ts).
 *
 * The env is read where the implementation reads it: in the fault seam (called during the acquisition) and in
 * between.fn (after it, before the release) — a module wrapper adds a recording fault seam to each JS call
 * (it answers what the take's own seam answers, nothing when it has none). Everything is under a private
 * directory (the root, another machine-lock root, a private HOME for the unset env); nothing of ~/.commandmate.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { ROWS, ROW_COUNT, type Row } from './lock-harness-root-4559.oracle';

const ENV_KEY = 'CM_VERIFY_LOCK_ROOT';
const UNSET = '<unset>';
const envNow = (): string => (ENV_KEY in process.env ? String(process.env[ENV_KEY]) : UNSET);

/** What the wrapped seams saw: one entry per call of the fault seam, tagged with the phase of the row. */
const probe = { phase: 'outer', fault: [] as { phase: string; env: string }[] };

type FaultFn = (point: string, target: string, count: number) => string | null | undefined;
const recording = (own?: FaultFn): FaultFn => (point, target, count) => {
  probe.fault.push({ phase: probe.phase, env: envNow() });
  return own?.(point, target, count);
};

vi.mock('@/lib/verification/machine-lock', async (importOriginal) => {
  const m = (await importOriginal()) as typeof import('@/lib/verification/machine-lock');
  return {
    ...m,
    acquireMachineLock: (name: string, options: Parameters<typeof m.acquireMachineLock>[1]) =>
      m.acquireMachineLock(name, { ...options, __testHooks: { ...(options.__testHooks ?? {}), fault: recording(options.__testHooks?.fault) } }),
  };
});
vi.mock('../../../scripts/orchestrate/machine-lock-sync.mjs', async (importOriginal) => {
  const m = (await importOriginal()) as Record<string, unknown> & { acquireMachineLockSync: (name: string, options: Record<string, unknown>) => unknown };
  return {
    ...m,
    acquireMachineLockSync: (name: string, options: Record<string, unknown> & { hooks?: { fault?: FaultFn } }) =>
      m.acquireMachineLockSync(name, { ...options, hooks: { ...(options.hooks ?? {}), fault: recording(options.hooks?.fault) } }),
  };
});

import { HOST, deadPid, isRoot, lockOf, removeRoot, take, takeDefaults, writeOwner, type TakeOptions, type TakeResult } from './lock-4288-harness';

let base = '';
const roots: string[] = [];
const saved = { root: process.env[ENV_KEY], hasRoot: ENV_KEY in process.env, home: process.env.HOME, hasHome: 'HOME' in process.env };
let ran = 0;
/** Rows registered as skipped (root: a read-only directory is writable to it), counted when they are registered. */
let skippedRows = 0;

const restoreEnv = (): void => {
  if (saved.hasRoot) process.env[ENV_KEY] = saved.root;
  else delete process.env[ENV_KEY];
  if (saved.hasHome) process.env.HOME = saved.home;
  else delete process.env.HOME;
};

afterEach(() => {
  restoreEnv();
  probe.phase = 'outer';
  probe.fault = [];
  for (const r of roots.splice(0)) removeRoot(r);
  if (base) fs.rmSync(base, { recursive: true, force: true });
  base = '';
});

afterAll(() => {
  // Counted at run time: every row of the oracle ran its comparisons or was registered as skipped (never green on 0 rows).
  expect(ran + skippedRows).toBe(ROWS.length);
  expect(ran).toBeGreaterThan(0);
  expect(ROWS.length).toBe(ROW_COUNT);
});

const listing = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/** The env before the call, made for the row; answers the machine-lock root it names (<outer>). */
function setBefore(row: Row): string {
  switch (row.before) {
    case 'setup': {
      const v = process.env[ENV_KEY];
      if (!v) throw new Error('tests/setup.ts set no CM_VERIFY_LOCK_ROOT');
      return v;
    }
    case 'other': {
      const other = path.join(base, 'other-machine-root');
      fs.mkdirSync(other, { recursive: true });
      process.env[ENV_KEY] = other;
      return other;
    }
    case 'unset': {
      const home = path.join(base, 'home');
      fs.mkdirSync(home, { recursive: true });
      process.env.HOME = home;
      delete process.env[ENV_KEY];
      if (os.homedir() !== home) throw new Error('os.homedir() does not follow HOME: the unset row would reach the real home');
      return path.join(home, '.commandmate', 'locks');
    }
  }
}

const fill = (text: string, v: Record<string, string>): string => text.replace(/<(root|inner|name|before|outer)>/g, (_, k: string) => v[k]);

describe('#4559 PR-3a: take with rootEnv gives the JS / TS implementations the env root of its root; the default is as it was (table 1)', () => {
  const runRow = async (row: Row): Promise<void> => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-harness-root-4559-'));
    const root = fs.mkdtempSync(path.join(base, 'root-'));
    const inner = fs.mkdtempSync(path.join(base, 'inner-'));
    roots.push(root, inner);
    const name = 'h4559';
    const outer = setBefore(row);
    const before = envNow();
    const v = { root, inner, name, before, outer };
    const outerByPath = path.join(outer, 'by-path');
    const byPathBefore = listing(outerByPath);

    const seenBetween: string[] = [];
    const nested: { inInner: string[]; afterInner: string[]; innerResult: TakeResult | null } = { inInner: [], afterInner: [], innerResult: null };
    // `rootEnv` through a wider type: the commit of the table comes before the option (then: red, not a type error).
    const o: TakeOptions & { rootEnv?: boolean } = row.rootEnv ? { rootEnv: true } : row.passFalse ? { rootEnv: false } : {};
    if (row.exit === 'refused') {
      // A live holder (this process) by hand: every implementation answers held by it.
      writeOwner(lockOf(root, name), { pid: process.pid, pgid: process.pid, host: HOST, token: 'HELD-4559', acquiredAt: Date.now() });
    }
    if (row.exit === 'unknown') o.fault = 'gen-root-mkdir=EIO';
    if (row.exit === 'acquire-throw') o.fault = 'mkdir-lock=EIO';
    if (row.exit === 'keep') o.keep = true;
    if (row.exit === 'eacces') {
      // lock-extract-rmdir-4288's REAL failure row: an empty <lock> beside a dead moved-aside record, the root read-only.
      fs.mkdirSync(lockOf(root, name));
      writeOwner(path.join(root, `${name}.lock.gone-111-1`), { pid: deadPid(), host: HOST, token: 'dead-gone', acquiredAt: 0 });
      fs.mkdirSync(path.join(root, `${name}.queue`));
    }
    if (row.impl !== 'bash') {
      o.between = {
        sh: '',
        fn: () => {
          seenBetween.push(envNow());
          if (row.exit === 'between-throw') throw new Error('between threw (4559)');
          if (row.exit === 'nested') {
            // The inner take is the sync implementation (it runs to its end before take's promise is returned).
            probe.phase = 'inner';
            void take('sync', inner, 'inner4559', { ...(row.rootEnv ? { rootEnv: true } : {}), between: { sh: '', fn: () => nested.inInner.push(envNow()) } }).then((r) => {
              nested.innerResult = r;
            });
            probe.phase = 'outer';
            nested.afterInner.push(envNow());
          }
        },
      };
    }

    const envBefore = { ...process.env };
    if (row.exit === 'eacces') fs.chmodSync(root, 0o555);
    let r: TakeResult;
    try {
      r = await take(row.impl, root, name, o);
    } finally {
      if (row.exit === 'eacces') fs.chmodSync(root, 0o755);
    }
    const envAfter = { ...process.env };
    ran += 1;

    const e = row.expect;
    // The result's shape (text, not truth values).
    expect({
      acquired: r.acquired,
      release: r.release,
      heldBy: r.heldBy === null ? null : r.heldBy.includes(String(process.pid)) ? 'pid-of-this-process' : r.heldBy,
      unknown: r.unknown,
      error: r.error,
    }).toEqual({
      ...e.result,
      heldBy: e.result.heldBy === null ? null : fill(e.result.heldBy, v),
      unknown: e.result.unknown === null ? null : fill(e.result.unknown, v),
      error: e.result.error === null ? null : fill(e.result.error, v),
    });

    // The env during the acquisition (every call of the fault seam, the first among them) and in between.
    if (e.inFault !== 'n/a') {
      const want = fill(e.inFault, v);
      const outerCalls = probe.fault.filter((c) => c.phase === 'outer').map((c) => c.env);
      expect(outerCalls.length, 'the fault seam was called during the acquisition').toBeGreaterThan(0);
      expect(outerCalls[0], 'the env root at the start of the acquisition').toBe(want);
      expect([...new Set(outerCalls)]).toEqual([want]);
    }
    if (e.inBetween === '<root>' || e.inBetween === '<before>') expect(seenBetween).toEqual([fill(e.inBetween, v)]);
    if (e.inBetween === 'not-called') expect(seenBetween).toEqual([]);
    if (e.nested) {
      expect(nested.inInner, 'inside the inner take').toEqual([fill(e.nested.inInner, v)]);
      expect(probe.fault.filter((c) => c.phase === 'inner').length).toBeGreaterThan(0);
      expect([...new Set(probe.fault.filter((c) => c.phase === 'inner').map((c) => c.env))]).toEqual([inner]);
      expect(nested.afterInner, 'back in the outer between after the inner take').toEqual([fill(e.nested.afterInner, v)]);
      expect(nested.innerResult?.acquired).toBe(true);
    }

    // After: the env as before — the same value, or still absent (`in`, never '' or 'undefined').
    expect(envNow()).toBe(fill(e.after, v));
    expect(ENV_KEY in process.env).toBe(before !== UNSET);
    if (e.wholeEnvSame) expect(envAfter).toEqual(envBefore);

    // Where the generations are.
    if (e.gen === '<root>/<name>.gen') expect(fs.existsSync(path.join(root, `${name}.gen`)), `${root}/${name}.gen`).toBe(true);
    if (e.gen === 'none') expect(listing(root).filter((n) => n.endsWith('.gen'))).toEqual([]);
    const added = listing(outerByPath).filter((n) => !byPathBefore.includes(n));
    if (e.outerByPath === 'none') expect(added, `added under ${outerByPath}`).toEqual([]);
    if (e.outerByPath === 'one-chain') {
      // The lock's chain where it was without the option: one <hash>.gen (and its .gen.tmp), nothing else.
      expect(added.filter((n) => n.endsWith('.gen')).length, `added under ${outerByPath}: ${added.join(' ')}`).toBe(1);
      expect(added.every((n) => /^[0-9a-f]{32}\.gen(\.tmp)?$/.test(n)), added.join(' ')).toBe(true);
    }
  };
  // The ends that start bash (through the harness) or wait on a lock: the family's budget (tests/setup.ts reads
  // the markers in this file's text, and the spawn is in the harness — review B-P2-1).
  const rows = ROWS.filter((r) => r.exit !== 'eacces');
  // lock-extract-rmdir-4288's REAL failure row is skipped for root the same way (a 0555 directory is writable to root).
  const eaccesRows = ROWS.filter((r) => r.exit === 'eacces');
  if (isRoot) skippedRows += eaccesRows.length;
  it.each(rows.map((r) => [r.id, r] as const))('%s', async (_id, row) => runRow(row), REAL_SHELL_TEST_TIMEOUT_MS);
  it.skipIf(isRoot).each(eaccesRows.map((r) => [r.id, r] as const))('%s', async (_id, row) => runRow(row), REAL_SHELL_TEST_TIMEOUT_MS);

  it('every row that runs a take has the family budget (REAL_SHELL_TEST_TIMEOUT_MS), not the 5 s default', (ctx) => {
    const siblings = (ctx.task.suite?.tasks ?? []).filter((t) => t.type === 'test' && t.id !== ctx.task.id);
    expect(siblings.length).toBe(ROWS.length);
    expect([...new Set(siblings.map((t) => (t as { timeout?: number }).timeout))]).toEqual([REAL_SHELL_TEST_TIMEOUT_MS]);
  });
});

/**
 * Review A-P2-1: a rootEnv take keeps the env set across its await (ts), so a take that starts meanwhile would read
 * the other root and the restores would not be LIFO. The harness throws instead of mixing them; a take nested in
 * between (after the await, synchronous) is not an overlap. Takes without rootEnv overlap as before.
 */
describe('#4559 PR-3a: rootEnv takes do not overlap (the harness refuses)', () => {
  const OVERLAP = /overlap/;
  const twoRoots = (): [string, string] => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-harness-root-4559-'));
    const a = fs.mkdtempSync(path.join(base, 'a-'));
    const b = fs.mkdtempSync(path.join(base, 'b-'));
    roots.push(a, b);
    return [a, b];
  };

  it.each([['ts'], ['sync'], ['bash']] as const)('a %s take while a ts rootEnv take awaits its acquisition throws; the first ends and puts the env back', async (second) => {
    const [a, b] = twoRoots();
    const before = envNow();
    const first = take('ts', a, 'o1', { rootEnv: true } as TakeOptions);
    await expect(take(second, b, 'o2')).rejects.toThrow(OVERLAP);
    const r = await first;
    expect({ acquired: r.acquired, release: r.release }).toEqual({ acquired: true, release: 'released' });
    expect(envNow()).toBe(before);
    // Once the first has ended, a take is a take again.
    expect((await take(second, b, 'o2')).acquired).toBe(true);
  }, REAL_SHELL_TEST_TIMEOUT_MS);

  it('a rootEnv take while a ts take (default) awaits its acquisition throws', async () => {
    const [a, b] = twoRoots();
    const before = envNow();
    const first = take('ts', a, 'o1');
    await expect(take('sync', b, 'o2', { rootEnv: true } as TakeOptions)).rejects.toThrow(OVERLAP);
    expect((await first).acquired).toBe(true);
    expect(envNow()).toBe(before);
  });

  it('takeDefaults.rootEnv is the same option: the guard holds for it too', async () => {
    const [a, b] = twoRoots();
    const before = envNow();
    (takeDefaults as Record<string, unknown>).rootEnv = true;
    try {
      const first = take('ts', a, 'o1');
      // Both started while the first waits. The waiting take is rootEnv by the defaults: a take that says
      // rootEnv: false itself is refused as well.
      const [second, third] = await Promise.allSettled([take('ts', b, 'o2'), take('ts', b, 'o3', { rootEnv: false })]);
      expect([second.status, third.status]).toEqual(['rejected', 'rejected']);
      for (const r of [second, third]) expect(String((r as PromiseRejectedResult).reason)).toMatch(OVERLAP);
      expect((await first).acquired).toBe(true);
    } finally {
      delete (takeDefaults as Record<string, unknown>).rootEnv;
    }
    expect(envNow()).toBe(before);
  });

  /**
   * Review r3: a ts take started in the between of a rootEnv take (not awaited there) stops at its await while the
   * outer take puts the env back; resumed, it would put the outer root back after it — the env leaks. From
   * setEnvRoot to its restore no ts take starts: it throws.
   */
  it.each([
    ['ts', true],
    ['ts', false],
    ['sync', true],
    ['sync', false],
  ] as const)('a ts take started in the between of a %s rootEnv take throws (inner rootEnv %s); the env does not leak', async (outer, innerRootEnv) => {
    const [a, b] = twoRoots();
    const before = envNow();
    const held: { inner?: Promise<TakeResult> } = {};
    const r = await take(outer, a, 'o1', {
      rootEnv: true,
      between: { sh: '', fn: () => void (held.inner = take('ts', b, 'i1', innerRootEnv ? ({ rootEnv: true } as TakeOptions) : {})) },
    } as TakeOptions);
    expect({ acquired: r.acquired, release: r.release, error: r.error }).toEqual({ acquired: true, release: 'released', error: null });
    expect(held.inner).toBeDefined();
    const [inner] = await Promise.allSettled([held.inner as Promise<TakeResult>]);
    expect(envNow(), 'the env after both').toBe(before);
    expect(inner.status).toBe('rejected');
    expect(String((inner as PromiseRejectedResult).reason)).toMatch(OVERLAP);
  }, REAL_SHELL_TEST_TIMEOUT_MS);

  it.each([['ts'], ['sync']] as const)('a sync take nested in the between of a %s rootEnv take does not throw (control)', async (outer) => {
    const [a, b] = twoRoots();
    const before = envNow();
    const seen: { inInner?: string; afterInner?: string; inner?: TakeResult } = {};
    const r = await take(outer, a, 'o1', {
      rootEnv: true,
      between: {
        sh: '',
        fn: () => {
          void take('sync', b, 'i1', { rootEnv: true, between: { sh: '', fn: () => (seen.inInner = envNow()) } } as TakeOptions).then((x) => (seen.inner = x));
          seen.afterInner = envNow();
        },
      },
    } as TakeOptions);
    await Promise.resolve();
    expect({ acquired: r.acquired, release: r.release, error: r.error }).toEqual({ acquired: true, release: 'released', error: null });
    expect({ inInner: seen.inInner, afterInner: seen.afterInner }).toEqual({ inInner: b, afterInner: a });
    expect({ acquired: seen.inner?.acquired, release: seen.inner?.release, error: seen.inner?.error }).toEqual({ acquired: true, release: 'released', error: null });
    expect(envNow()).toBe(before);
  }, REAL_SHELL_TEST_TIMEOUT_MS);

  it('two default takes overlap as before (negative control: no throw)', async () => {
    const [a, b] = twoRoots();
    const [r1, r2] = await Promise.all([take('ts', a, 'o1'), take('ts', b, 'o2')]);
    expect([r1.acquired, r2.acquired]).toEqual([true, true]);
  });
});
