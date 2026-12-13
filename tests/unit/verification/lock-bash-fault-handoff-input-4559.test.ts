/**
 * #4559 PR-3b (redirect 38): lock_hand_off's inputs. The child's pid must be a decimal and its group a decimal above 1
 * (the JS's handOff: Number.isInteger(pid) and validPgid) — a group 1 or 0 is no group of the child's (`kill -- -1` is
 * every process), a text is nothing to signal. Otherwise the answer is `token` and nothing is written: the <lock> is
 * the holding's as acquired, no owner.h<k> in the generation, no point observed. The bash and the JS, on the table's
 * runners (runBashScene / runJsScene, the same disk reading), answer the same. The rows reach no observation point, so
 * they are not (point, k, value) rows of the fault table: its registry, ratchet and census read none of them.
 */
import { describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import {
  BASH_SCENARIOS,
  HOLDING_KEPT,
  discoverySpec,
  handOffRowScene,
  handOffScene,
  runBashScene,
  runJsScene,
  runRow,
  summaryOf,
  type HandOffInput,
} from './lock-bash-fault-rows-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const ROWS: Array<{ name: string; input: HandOffInput }> = [
  { name: 'pgid 1', input: { pid: 'self', pgid: '1' } },
  { name: 'pgid 0', input: { pid: 'self', pgid: '0' } },
  { name: 'pgid x', input: { pid: 'self', pgid: 'x' } },
  { name: 'pid x', input: { pid: 'x', pgid: 'live' } },
  // redirect 40 (review 4): an empty pid / pgid — the `''` arm of each case (run-lock's `case "$pid$pgid"` lets an empty
  // pid through when the pgid is a decimal: this row is what stops it)
  { name: 'pid empty', input: { pid: '', pgid: 'live' } },
  { name: 'pgid empty', input: { pid: 'self', pgid: '' } },
];

describe('redirect 38: lock_hand_off hands to a decimal pid and a group above 1 only (the JS handOff)', () => {
  it('the table’s scene (the caller’s pid, a live group of its own) hands off: ok, owner.h1 in the generation, the <lock> rewritten', () => {
    const sc = BASH_SCENARIOS.lock_hand_off;
    const b = runBashScene(sc, discoverySpec());
    const j = runJsScene(sc, null);
    expect([b.result, j.result], b.err).toEqual(['ok', 'ok']);
    expect(b.reach.get('handoff-token')).toBe(1);
    expect(b.disk).not.toEqual(HOLDING_KEPT);
    expect(b.disk).toEqual(j.disk);
  });

  it.each(ROWS)('$name: token, nothing written, no point observed — bash and JS alike', ({ input }) => {
    const sc = handOffScene(input);
    const b = runBashScene(sc, discoverySpec());
    const j = runJsScene(sc, null);
    expect({ result: b.result, unknown: b.unknown, reach: [...b.reach.keys()] }, b.err).toEqual({ result: 'token', unknown: null, reach: [] });
    expect({ result: j.result, unknown: j.unknown, reach: [...j.reach.keys()] }).toEqual({ result: 'token', unknown: null, reach: [] });
    // what the run left is the acquisition's alone (the JS's, which writes nothing): the generation open and the <lock>
    // the caller's, no owner.h<k>, no handed token
    expect(b.disk).toEqual(j.disk);
    expect(summaryOf(b.disk)).toEqual(HOLDING_KEPT);
    expect(b.disk.filter((d) => /owner\.h\d|caller-g/.test(d))).toEqual([]);
    expect(b.tmpNew).toEqual([]);
  });
});

describe('redirect 40: a row gives its bash and its JS one group, taken once (not again when the sleep has ended)', () => {
  const groupLives = (g: number): boolean => {
    try {
      process.kill(-g, 0);
      return true;
    } catch {
      return false;
    }
  };
  it('a scene keeps the group it was made with: the group ended before the runs, the bash and the JS are given that value', async () => {
    const sc = handOffScene({ pid: 'self', pgid: 'live' });
    const g = Number(sc.given.pgid);
    expect(g).toBeGreaterThan(1);
    process.kill(-g, 'SIGKILL');
    const end = Date.now() + 5000;
    while (groupLives(g) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(groupLives(g)).toBe(false);
    expect(sc.bash).toContain(`lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ ${g};`);
    const b = runBashScene(sc, discoverySpec());
    const j = runJsScene(sc, null);
    expect(sc.jsGiven).toEqual({ pid: process.pid, pgid: g });
    expect([b.result, j.result], b.err).toEqual(['ok', 'ok']);
  });
  it('the table’s scene is made anew when a row starts (runRow): within the row its bash and its JS were given the same group', () => {
    const first = runRow({ entry: 'lock_hand_off', point: 'handoff-token', k: 1, code: 'EIO' });
    const a = handOffRowScene();
    expect(BASH_SCENARIOS.lock_hand_off.bash).toBe(a.bash);
    expect(first.js).not.toBeNull();
    expect(a.jsGiven?.pgid).toBe(Number(a.given.pgid));
    runRow({ entry: 'lock_hand_off', point: 'handoff-token', k: 1, code: 'EIO' });
    const b = handOffRowScene();
    expect(b).not.toBe(a);
    expect(b.jsGiven?.pgid).toBe(Number(b.given.pgid));
  });
});
