/**
 * #4559 PR-3b (redirect 16, R9 of the PM's disposition, P2): run_lock_set_pid's first read of the owner (handoff-read)
 * unknown — the hand-off is not published: stage=token, the point and the errno named, the owner still T0's, no read
 * again. Without a fault the hand-off carries label and run_dir over (§4.5).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { scanObservationPoints } from './lock-observation-scan-4288';
import { REPO, discoverySpec, runBashScene, type Scene } from './lock-bash-fault-rows-4559';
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

  // redirect 26 I1: a missing owner (no mark of T0: not this shell's holding) is not published either — stage=token,
  // errno ENOENT (R9 and 4288 :379's principle); a corrupt one is its content wrong: errno EINVAL (review A P3-1)
  it('handoff-read#1 ENOENT (the owner missing): rc1, stage=token, errno=ENOENT, nothing published', () => {
    const b = runBashScene(SET_PID, `${discoverySpec()} handoff-read#1=ENOENT`);
    expect(b.reach.get('handoff-read')).toBe(1);
    expect(b.result).toBe('rc1 token');
    expect(b.err).toMatch(/^ERR=run-lock: handoff-failed stage=token point=handoff-read errno=ENOENT$/m);
    expect(owner(b.err)).toBe(`pid=${me(b.err)} token=T0 label=uat run_dir=/r/run1 `);
    expect(b.reach.get('handoff-token') ?? 0).toBe(0);
    expect(b.reach.get('handoff-publish') ?? 0).toBe(0);
  });

  it('a corrupt owner at handoff-read: rc1, stage=token, errno=EINVAL, nothing published', () => {
    const corrupt: Scene = { ...SET_PID, bash: SET_PID.bash.replace('fault_on\n', `printf 'junk\\n' > "$CM_RUN_LOCK_DIR/owner"; fault_on\n`) };
    expect(corrupt.bash).not.toBe(SET_PID.bash);
    const b = runBashScene(corrupt, discoverySpec());
    expect(b.result).toBe('rc1 token');
    expect(b.err).toMatch(/^ERR=run-lock: handoff-failed stage=token point=handoff-read errno=EINVAL$/m);
    expect(b.reach.get('handoff-publish') ?? 0).toBe(0);
  });
});

/**
 * Redirect 21: the design's table of the points outside verify-run.sh (4288 §2.8, the small table under it: run-lock.sh)
 * is run-lock.sh's own points that verify-run.sh does not name — the row-for-row test of §2.8 does not read it.
 */
const DESIGN = 'docs/design/verify-lock-holder-group-4288.md';
const RL = 'scripts/uat/run-lock.sh';
const VR = '.claude/skills/cmate-verify/scripts/verify-run.sh';
const read = (rel: string): string => fs.readFileSync(path.join(REPO, rel), 'utf8');
/** the points of the table under §2.8: rows `| \`<point>\`（run-lock.sh） |` */
const outsideTable = (doc: string): string[] => [...doc.matchAll(/^\| `([a-z-]+)`（run-lock\.sh） \|/gm)].map((m) => m[1]).sort();
/** run-lock.sh's points (the scan of #4288) that verify-run.sh does not name */
const outsidePoints = (rl: string, vr: string): string[] => {
  const inVr = scanObservationPoints('bash', vr);
  return [...scanObservationPoints('bash', rl)].filter((p) => !inVr.has(p)).sort();
};

describe('the points outside verify-run.sh (run-lock.sh): the design table under §2.8 is the code', () => {
  it("the table's points are run-lock.sh's points that verify-run.sh does not name; negative controls: a row taken out, a point added", () => {
    const doc = read(DESIGN);
    const rl = read(RL);
    const vr = read(VR);
    expect(outsideTable(doc)).toContain('handoff-read');
    expect(outsideTable(doc)).toEqual(outsidePoints(rl, vr));
    const lessDoc = doc.replace(/^\| `handoff-read`（run-lock\.sh） \|[^\n]*\n/m, '');
    expect(lessDoc).not.toBe(doc);
    expect(outsideTable(lessDoc)).not.toEqual(outsidePoints(rl, vr));
    const moreRl = rl.replace('lock_obs_owner handoff-read "$dir"', 'lock_obs_owner handoff-read "$dir"\n    lock_obs_kill0 neg-outside-x 1');
    expect(moreRl).not.toBe(rl);
    expect(outsidePoints(moreRl, vr)).toContain('neg-outside-x');
    expect(outsideTable(doc)).not.toEqual(outsidePoints(moreRl, vr));
  });
});
