/**
 * #4559 PR-3b (redirect 25): the disk the rows compare is the whole observed state of a run's base — the tickets, the
 * hand-off's go / ack, every field of every owner — taken by a walk, not chosen by hand; what a run touched is what the
 * state took (a touched path not observed is red). And the design's §3 (k) negative controls, on copies of real rows.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { BASH_SCENARIOS, judge, judgeByTable, mutants, observedOf, preRun, rawState, resolvedRun, runRow, unobserved, type FaultRow, type Run } from './lock-bash-fault-rows-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const row = (entry: string, point: string, code = 'EIO', k = 1): FaultRow => ({ entry, point, k, code });

describe('redirect 25 (1): the observed state is the whole base, taken by a walk', () => {
  it('the tickets, the go / ack and the owners’ every field are observed', () => {
    const has = (e: string, re: RegExp): boolean => resolvedRun(e).disk.some((d) => re.test(d));
    expect(has('lock_take_ticket', /\.queue\/000000000001#token: none -> /)).toBe(true);
    expect(has('lock_acquire', /\.queue\/000000000001#done: none -> true$/)).toBe(true);
    expect(has('lock_child_wait', /^locks\/go: none -> dir$/)).toBe(true);
    expect(has('lock_child_wait', /^locks\/ack: none -> dir$/)).toBe(true);
    for (const f of ['pid', 'label', 'pgid', 'g', 'host', 'at', 'token']) expect(has('run_lock_set_pid', new RegExp(`/owner(\\.h1)?#${f}: `)), f).toBe(true);
  });

  it('every path a scene touched (run without a fault, and stopped at fault_on) is one the state took', () => {
    for (const e of Object.keys(BASH_SCENARIOS)) {
      expect(resolvedRun(e).unobserved, e).toEqual([]);
      expect(preRun(e).unobserved, e).toEqual([]);
    }
  });

  it('negative control: a state that leaves the queue out misses the ticket a run wrote', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-observe-'));
    try {
      const root = path.join(base, 'locks');
      fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true });
      const pre = new Map<string, string>();
      fs.writeFileSync(path.join(root, 'x.queue', '000000000001'), '{"token":"Q"}\n');
      const now = rawState(base);
      const none = { observed: new Set<string>() };
      expect(unobserved(pre, now, none, { observed: observedOf(base, root, 'x.lock') })).toEqual([]);
      expect(unobserved(pre, now, none, { observed: observedOf(base, root, 'x.lock', /\.queue/) })).toEqual(['locks/x.queue', 'locks/x.queue/000000000001']);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('the answer table with the whole state', () => {
  const run = (o: Partial<Run>): Run => ({ result: '', unknown: null, disk: [], reach: new Map(), err: '', tmpLeft: [], tmpNew: [], token: '', ...o });
  it("a table row is green with its answer and the scene's disk, red with every wrong answer generated from it", () => {
    const r = row('lock_reclaim_gone', 'reclaim-rmdir');
    const res = resolvedRun('lock_reclaim_gone');
    const ok = run({ result: 'rc1 unknown:reclaim-rmdir:/x/x.lock:EIO', disk: preRun('lock_reclaim_gone').disk });
    expect(judgeByTable(r, ok, res)).toBeNull();
    expect(judgeByTable(r, { ...ok, result: 'rc0 yes' }, res)).toMatch(/^answer table/);
    expect(judgeByTable(r, { ...ok, disk: res.disk }, res)).toMatch(/^answer table/);
    const ms = mutants(r, ok, { js: null, res });
    expect(ms.length).toBeGreaterThan(ok.disk.length * 2);
    for (const m of ms) expect(judgeByTable(r, m.run, res), m.kind).not.toBeNull();
  });
});

describe('design §3 (k): the two negative controls, on copies of the real rows', () => {
  it('product_lock_acquire mkdir-lock=EEXIST answered as a second holder is red', () => {
    const r = row('product_lock_acquire', 'mkdir-lock', 'EEXIST');
    const x = runRow(r);
    expect(x.failures).toEqual([]);
    const second = { ...x.run, result: 'acquired', unknown: null, disk: resolvedRun('product_lock_acquire').disk };
    expect(judge(r, second, x.ctx).failures.length).toBeGreaterThan(0);
  });

  it('product_lock_release that names release-owner EIO while removing the lock is red', () => {
    const r = row('product_lock_release', 'release-owner', 'EIO');
    const x = runRow(r);
    expect(x.failures).toEqual([]);
    expect(x.run.unknown).toBe('release-owner EIO');
    const removed = { ...x.run, disk: resolvedRun('product_lock_release').disk };
    expect(removed.disk).not.toEqual(x.run.disk);
    expect(judge(r, removed, x.ctx).failures.length).toBeGreaterThan(0);
  });
});
