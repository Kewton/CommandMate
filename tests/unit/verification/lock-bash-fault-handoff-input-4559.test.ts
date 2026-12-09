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
import { BASH_SCENARIOS, HOLDING_KEPT, discoverySpec, handOffScene, runBashScene, runJsScene, summaryOf, type HandOffInput } from './lock-bash-fault-rows-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const ROWS: Array<{ name: string; input: HandOffInput }> = [
  { name: 'pgid 1', input: { pid: 'self', pgid: '1' } },
  { name: 'pgid 0', input: { pid: 'self', pgid: '0' } },
  { name: 'pgid x', input: { pid: 'self', pgid: 'x' } },
  { name: 'pid x', input: { pid: 'x', pgid: 'live' } },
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
