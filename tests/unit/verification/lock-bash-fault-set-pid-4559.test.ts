/**
 * #4559 PR-3b (redirect 16, R9 of the PM's disposition, P2): run_lock_set_pid's first read of the owner (handoff-read)
 * unknown — the hand-off is not published: stage=token, the point and the errno named, the owner still T0's, no read
 * again. Without a fault the hand-off carries label and run_dir over (§4.5).
 */
import { describe, expect, it, vi } from 'vitest';
import { discoverySpec, runBashScene, type Scene } from './lock-bash-fault-rows-4559';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const OWNER = `echo "OWNER $(grep -E '^(pid|token|label|run_dir)=' "$CM_RUN_LOCK_DIR/owner" | tr '\\n' ' ')" >&2`;
const SET_PID: Scene = {
  load: 'rl',
  tokens: [],
  prepare: () => {},
  bash: `run_lock_acquire uat $$ T0 /r/run1 || { echo R=setup; exit 0; }; set -m; sleep 30 & CH=$!; set +m; fault_on
run_lock_set_pid T0 $CH $CH "$CM_VERIFY_LOCK_ROOT/go"; R=$?; kill -9 $CH 2>/dev/null; wait $CH 2>/dev/null
echo "ERR=$RUN_LOCK_ERROR" >&2; ${OWNER}; echo "ME=$$" >&2; echo "R=rc$R\${RUN_LOCK_STAGE:+ $RUN_LOCK_STAGE}"`,
};
const owner = (err: string): string => /^OWNER (.*)$/m.exec(err)?.[1] ?? '';
const me = (err: string): string => /^ME=(\d+)$/m.exec(err)?.[1] ?? '?';

describe('R9: run_lock_set_pid does not publish when the first read of the owner is unknown', () => {
  it('without a fault the hand-off is published and carries label and run_dir over (§4.5)', () => {
    const b = runBashScene(SET_PID, discoverySpec());
    expect(b.result).toBe('rc0');
    expect(owner(b.err)).toMatch(/token=T0-g\d+ /);
    expect(owner(b.err)).toMatch(/label=uat run_dir=\/r\/run1/);
  });

  for (const code of ['EIO', 'EACCES']) {
    it(`handoff-read#1 ${code}: rc1, stage=token, the point and the errno named, the owner still T0's`, () => {
      const b = runBashScene(SET_PID, `${discoverySpec()} handoff-read#1=${code}`);
      expect(b.reach.get('handoff-read')).toBe(1);
      expect(b.result).toBe('rc1 token');
      expect(b.err).toMatch(new RegExp(`^ERR=run-lock: handoff-failed stage=token point=handoff-read errno=${code}$`, 'm'));
      expect(owner(b.err)).toBe(`pid=${me(b.err)} token=T0 label=uat run_dir=/r/run1 `);
      // no read again, nothing written after it
      expect(b.reach.get('handoff-token') ?? 0).toBe(0);
      expect(b.reach.get('handoff-publish') ?? 0).toBe(0);
    });
  }
});
