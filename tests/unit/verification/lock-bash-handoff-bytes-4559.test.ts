/**
 * #4559 PR-3b (redirect 34, the PM's 案 1): lock_hand_off makes the owner's text once and writes it to both owner.h<k>
 * (the generation) and the <lock>'s owner. The hand-off of the same scene (run-lock.sh's run_lock_acquire, a child in a
 * group of its own waiting for go, run_lock_set_pid) is run with the verify-run.sh before the change (c5da94c0c's, kept as a
 * fixture: BEFORE_FIXTURE, its sha256 pinned — redirect 39, no git object is read) and
 * with this one: both records' bytes are the same as before, and so are the failure stages' (lock_format_owner failing,
 * the tmp write failing) words and RUN_LOCK_STAGE. Negative control: a copy whose two texts differ is told apart.
 * Every run's lock dirs are private (CM_RUN_LOCK_DIR, CM_VERIFY_LOCK_ROOT, HOME, TMPDIR under os.tmpdir()).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const REPO = path.resolve(__dirname, '../../..');
const VR = '.claude/skills/cmate-verify/scripts/verify-run.sh';
/**
 * Redirect 39: the verify-run.sh before the change (c5da94c0c, a commit of the PR branch that a CI clone or a squash
 * merge does not keep), as a fixture in the tree — `.txt`, so shellcheck and lint do not read it. Made once with
 * `git show c5da94c0c:.claude/skills/cmate-verify/scripts/verify-run.sh` (the same sha256); a changed fixture is red.
 */
const BEFORE_FIXTURE = path.join(REPO, 'tests/fixtures/verification/verify-run-4559-pr3b-before.sh.txt');
const BEFORE_SHA256 = 'ca93695f0199d1c0b37896aa7dbdaec01f3723525e094400d1d641c297daae10';
const FORMAT = 'lock_format_owner "$3" "$LHO_TOKEN" "$LOCK_ACQUIRED_AT" "$4" "$lho_g"';

/** The scene, one run: prints what the hand-off left, the varying values named (pids, the run's token, the time). */
const SCENE = String.raw`
BASE=$1; MODE=$2
export HOME=$BASE/home TMPDIR=$BASE/tmp CM_VERIFY_LOCK_ROOT=$BASE/locks CM_RUN_LOCK_DIR=$BASE/run.lock
mkdir -p "$HOME" "$TMPDIR" "$CM_VERIFY_LOCK_ROOT" "$BASE/run"
. "$REPO/scripts/uat/run-lock.sh" || { echo "load-failed"; exit 2; }
[ "$MODE" != tmp-fails ] || export CM_VERIFY_TEST_HANDOFF=fault:tmp
run_id=r$$
run_lock_acquire uat $$ "$run_id" "$BASE/run" || { echo "acquire-failed $RUN_LOCK_ERROR"; exit 2; }
GO=$BASE/run/handoff-$run_id.go; ACK=$BASE/run/handoff-$run_id.ack
deadline=$(($(date +%s) + 10))
set -m
/bin/bash -c '. "$1" || exit 75; lock_child_wait "$2" "$3" "$4" "$5" || exit 75; exit 0' cm-uat-child "$REPO/scripts/lib/machine-lock.sh" "$GO" "$ACK" "$deadline" "$$" >/dev/null 2>&1 </dev/null &
CHILD=$!
set +m
# lock_format_owner failing: its first two lines, then a non-zero status (run-lock's begin puts the key=value codec in
# force on every call: the failing one is put in after it)
if [ "$MODE" = format-fails ]; then
  eval "$(declare -f machine_lock_use_kv_codec | sed '1s/.*/mlu_real ()/')"
  machine_lock_use_kv_codec() {
    mlu_real
    eval "$(declare -f lock_format_owner | sed '1s/.*/lfo_real ()/')"
    lock_format_owner() { lfo_real "$@" | head -n 2; return 1; }
  }
fi
run_lock_set_pid "$run_id" "$CHILD" "$CHILD" "$GO" 2>"$BASE/err"; rc=$?
norm() { sed -e "s|$BASE|<B>|g" -e "s/$CHILD/<C>/g" -e "s/$$/<P>/g" -e "s/$run_id/<R>/g" -e 's/[0-9]\{4\}-[0-9][0-9]-[0-9][0-9]T[0-9:]*Z/<T>/g' -e 's|by-path/[0-9a-f]\{32\}|by-path/<H>|g'; }
echo "rc=$rc stage=$RUN_LOCK_STAGE"
echo "error=$RUN_LOCK_ERROR" | norm
echo "stderr:"; norm < "$BASE/err"
for f in $(cd "$BASE" && find . -path '*.gen/g*/owner.h*' -type f | sort) ./run.lock/owner; do
  echo "== $f" | norm; if [ -f "$BASE/$f" ]; then norm < "$BASE/$f"; else echo "(none)"; fi
done
[ "$MODE" = ok ] || kill -s KILL "$CHILD" 2>/dev/null
wait "$CHILD" 2>/dev/null
run_lock_release >/dev/null 2>&1
echo END
`;

let dir = '';
const copies: Record<string, string> = {};
function copy(name: string, text: string): string {
  const f = path.join(dir, name);
  fs.writeFileSync(f, text, { mode: 0o755 });
  return f;
}
function run(vr: string, mode: 'ok' | 'format-fails' | 'tmp-fails'): string {
  const base = fs.mkdtempSync(path.join(dir, 'b-'));
  const env: NodeJS.ProcessEnv = { ...process.env, REPO, MACHINE_LOCK_VERIFY_RUN: vr };
  delete env.CM_DB_PATH;
  delete env.CM_VERIFY_TEST_HANDOFF;
  const r = spawnSync('/bin/bash', ['-c', SCENE, 'scene', base, mode], { env, encoding: 'utf8', timeout: 60_000 });
  // the scene's own end: every line printed (its exit status is the trap's, not the hand-off's)
  return r.stdout.endsWith('END\n') ? r.stdout : `${r.stdout}(no END) ${r.stderr}`;
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-handoff-bytes-'));
  const bytes = fs.readFileSync(BEFORE_FIXTURE);
  expect(crypto.createHash('sha256').update(bytes).digest('hex'), 'the fixture of the verify-run.sh before the change').toBe(BEFORE_SHA256);
  const before = bytes.toString('utf8');
  copies.before = copy('before.sh', before);
  copies.head = path.join(REPO, VR);
  // the negative control: the <lock>'s text not the generation's (its pgid left out) — the two texts differ
  const at = before.lastIndexOf(FORMAT);
  expect(at, 'the second text of lock_hand_off').toBeGreaterThan(before.indexOf(FORMAT));
  copies.differ = copy('differ.sh', `${before.slice(0, at)}lock_format_owner "$3" "$LHO_TOKEN" "$LOCK_ACQUIRED_AT" "" "$lho_g"${before.slice(at + FORMAT.length)}`);
});
afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('redirect 34: lock_hand_off writes one owner text to owner.h<k> and the <lock> (the bytes as before)', () => {
  it('the scene hands off: owner.h1 and the <lock> owner are the same bytes, the child’s pid and group', () => {
    const out = run(copies.before, 'ok');
    expect(out).toMatch(/^rc=0 stage=\n/);
    const recs = out.replace(/END\n$/, '').split(/^== /m).slice(1);
    expect(recs.map((x) => x.split('\n')[0])).toEqual([expect.stringMatching(/\.gen\/g\d+\/owner\.h1$/), './run.lock/owner']);
    const body = (x: string): string => x.slice(x.indexOf('\n') + 1);
    expect(body(recs[0])).toBe(body(recs[1]));
    expect(body(recs[1])).toMatch(/^pid=<C>\n/);
    expect(body(recs[1])).toMatch(/\npgid=<C>\n/);
  });

  it('negative control: a copy whose two texts differ is told apart from the one before (the <lock> owner’s bytes)', () => {
    const before = run(copies.before, 'ok');
    const differ = run(copies.differ, 'ok');
    expect(differ).not.toBe(before);
    expect(differ.split('== ./run.lock/owner')[1]).not.toContain('pgid=');
  });

  for (const mode of ['ok', 'format-fails', 'tmp-fails'] as const)
    it(`${mode}: this verify-run.sh leaves the same records, words and RUN_LOCK_STAGE as the one before`, () => {
      const before = run(copies.before, mode);
      if (mode === 'tmp-fails') expect(before).toMatch(/^rc=1 stage=tmp\n/);
      if (mode === 'format-fails') expect(before).toMatch(/^rc=1 stage=/);
      expect(run(copies.head, mode)).toBe(before);
    });
});
