/**
 * #4559 PR-3b (redirect 16, R6 and R7 of the PM's disposition, P3): unknowns bash said nothing of, named in the forms the
 * same functions already use.
 * - R6: lock_release_own_gone's gone-owner, reclaim-owner and reclaim-rename — `machine-lock-gone-unreadable <path> <errno>`
 * - R7: lock_cleanup_on_exit's release-owner — `machine-lock-release-deferred <lock> point=release-owner errno=<errno>`
 */
import { describe, expect, it, vi } from 'vitest';
import { BASH_SCENARIOS, discoverySpec, runBashScene } from './lock-bash-fault-rows-4559';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

describe('R6: lock_release_own_gone names the unknowns of its moved-aside records', () => {
  const sc = BASH_SCENARIOS.lock_release_own_gone;
  const gone = /machine-lock-gone-unreadable \S*\/x\.lock\.gone-[^ ]+ EIO$/m;

  it('without a fault: reclaimed, nothing named unreadable', () => {
    const b = runBashScene(sc, discoverySpec());
    expect(b.err).not.toMatch(/machine-lock-gone-unreadable/);
    expect(b.err).toMatch(/machine-lock-gone-recovered/);
  });

  for (const point of ['gone-owner', 'reclaim-owner', 'reclaim-rename']) {
    it(`${point}#1 EIO: kept (not deleted), named machine-lock-gone-unreadable <path> EIO`, () => {
      const b = runBashScene(sc, `${discoverySpec()} ${point}#1=EIO`);
      expect(b.reach.get(point)).toBe(1);
      expect(b.err).toMatch(gone);
      expect(b.err).not.toMatch(/machine-lock-gone-recovered/);
      expect(b.disk).toEqual([]);
    });
  }
});

describe('R7: lock_cleanup_on_exit names a release-owner unknown as a deferred release', () => {
  const sc = BASH_SCENARIOS.lock_cleanup_on_exit;

  it('without a fault: released, nothing deferred', () => {
    const b = runBashScene(sc, discoverySpec());
    expect(b.err).not.toMatch(/machine-lock-release-deferred/);
    expect(b.disk).toEqual(['g000000000001 new -> caller released']);
  });

  it('release-owner#1 EIO: the lock kept, named point=release-owner errno=EIO', () => {
    const b = runBashScene(sc, `${discoverySpec()} release-owner#1=EIO`);
    expect(b.reach.get('release-owner')).toBe(1);
    expect(b.err).toMatch(/^verify-run: machine-lock-release-deferred \S*\/x\.lock point=release-owner errno=EIO$/m);
    expect(b.disk).toEqual(['g000000000001 new -> caller open', 'lock none -> caller']);
  });
});
