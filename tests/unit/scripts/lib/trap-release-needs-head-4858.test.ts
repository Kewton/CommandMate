/**
 * Issue #4858 (K17, F5): the release's answer reaches its caller unchanged when it is called from an EXIT
 * trap (I1).
 *
 * bash 4.4 and later give a bare `return` (no argument) inside a trap handler the exit status the shell had
 * before the trap, not the status of the command before the `return`. lock_release_held passed the
 * generation's judgement on with `machine_lock_release_gen … || return` and ended its kept / released ways
 * with `machine_lock_finish_gen; return`. UAT's `up` calls run_lock_release from its EXIT trap after
 * `exit 1`: needs-head (2) came back as 1, run_lock_release's `rc -eq 2` did not hold, D5 did not run, and
 * the lock was left (`failed-lock-left`, Linux only — macOS's /bin/bash is 3.2).
 *
 * The table: the release's answer × the shell's exit status before the trap {0, 1, 2} × the call (plain, or
 * from an EXIT trap) × the function (lock_release_held, run_lock_release). Each row's expectation is an
 * absolute value from the functions' own header comments (§10 M3 a):
 *   - lock_release_held: 0 for released / kept, 1 for deferred, 2 for needs-head (LRH_RESULT the answer);
 *   - run_lock_release: 0 for released / kept, 1 for deferred; needs-head runs D5 once (RUN_LOCK_RESULT is
 *     D5's). The needs-head rows' records are of a child that is gone (its pid and its group: killed and
 *     reaped before the release), so D5 removes them: released, the lock directory is gone and the next
 *     taker gets the lock (S7).
 * and, in addition, the trap's row answers what the plain call answered for the same answer.
 *
 * Every answer comes through the generation's judgement (machine_lock_release_gen, §10 M3 b) — wrapped in
 * the harness to note its exit status, which each row checks (0, 1 or 2):
 *   released          the holder (pid $$, T0) is the only record: the judgement passes, the lock goes
 *   kept              the <lock>'s owner file is missing: the judgement passes, nothing is this holder's
 *   needs-head        a hand-off that failed after it linked the child's record into the generation (fault:tmp,
 *                     K17 §2-2), the child killed: the judgement says needs-head for the child's pid
 *   needs-head-kept   the same, and the <lock>'s token is another's (the kept way, W10): needs-head
 *   deferred          the same hand-off, the child alive and its group not drained (fault:drain): deferred
 * The decisive row (M3 c) is deferred × 2 × trap: before the fix bash ≥ 4.4 returned 2, run_lock_release read
 * needs-head and ran D5 over a group that may still run.
 *
 * Run with the bash on PATH (its version is in the describe's name; never skipped). macOS's /bin/bash 3.2
 * answers alike with and without the fix; bash ≥ 4.4 is red before it.
 *
 * Each row runs in its own mkdtemp dir (CM_RUN_LOCK_DIR and HOME there); its child (sleep) is killed by the
 * harness and again in afterEach by its recorded pid.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';

const REPO = path.resolve(__dirname, '../../../..');
const RUN_LOCK_SH = path.join(REPO, 'scripts/uat/run-lock.sh');
const BASH_VERSION = spawnSync('bash', ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0] ?? '(no bash)';

/**
 * The harness: <answer> <exit before the trap> <plain|trap> <lrh|rlr> <out>. It writes `rc=… result=… lock=…`
 * to <out> (from inside the trap: the shell's own exit status stays the one before it), the generation's
 * judgements to <out>.gen, and the child's pid to <out>.child.
 */
const HARNESS = `
answer=$1 pre=$2 mode=$3 fn=$4 out=$5
C=""
. '${RUN_LOCK_SH}' || exit 90
eval "orig_$(declare -f machine_lock_release_gen)"
machine_lock_release_gen() { orig_machine_lock_release_gen "$@"; mlrg_t=$?; echo "$mlrg_t" >> "$out.gen"; return "$mlrg_t"; }
run_lock_acquire t $$ r1 || { echo "acquire: $RUN_LOCK_ERROR" >&2; exit 91; }
dir=$(run_lock_dir)
case "$answer" in
  released) ;;
  kept) rm -f "$dir/owner" ;;
  needs-head|needs-head-kept|deferred)
    set -m; sleep 30 & C=$!; set +m
    echo "$C" > "$out.child"
    if CM_VERIFY_TEST_HANDOFF=fault:tmp run_lock_set_pid r1 "$C" "$C" "$dir.go"; then echo "the hand-off passed" >&2; exit 92; fi
    if [ "$answer" != deferred ]; then kill -s KILL "$C"; wait "$C" 2>/dev/null; fi
    if [ "$answer" = needs-head-kept ]; then
      sed 's/^token=.*/token=another-run/' "$dir/owner" > "$dir/owner.new" && mv "$dir/owner.new" "$dir/owner" || exit 93
    fi
    ;;
  *) exit 94 ;;
esac
release() {
  if [ "$answer" = deferred ]; then export CM_VERIFY_TEST_HANDOFF=fault:drain; fi
  if [ "$fn" = lrh ]; then lock_release_held "$dir" r1; r=$?; res=$LRH_RESULT
  else run_lock_release r1; r=$?; res=$RUN_LOCK_RESULT; fi
  if [ -d "$dir" ]; then l=present; else l=absent; fi
  printf 'rc=%s result=%s lock=%s\\n' "$r" "$res" "$l" > "$out"
  [ -z "$C" ] || kill -s KILL -- "-$C" 2>/dev/null
}
if [ "$mode" = trap ]; then trap release EXIT; exit "$pre"; fi
release
exit 0
`;

type Answer = 'released' | 'kept' | 'needs-head' | 'needs-head-kept' | 'deferred';
type Fn = 'lrh' | 'rlr';
interface Outcome {
  rc: number;
  result: string;
  lock: 'present' | 'absent';
  gen: string;
  /** run_lock_release's released rows only (S7: D5 ran — the next taker gets the lock); n/a elsewhere. */
  next: 'taken' | 'refused' | 'n/a';
}

const ANSWERS: readonly Answer[] = ['released', 'kept', 'needs-head', 'needs-head-kept', 'deferred'];
const PRES = [0, 1, 2] as const;
const MODES = ['plain', 'trap'] as const;
const FNS: readonly Fn[] = ['lrh', 'rlr'];

/** The generation's judgement each answer comes through (machine_lock_release_gen's exit status). */
const GEN: Record<Answer, string> = { released: '0', kept: '0', 'needs-head': '2', 'needs-head-kept': '2', deferred: '1' };

/** The absolute expectation, from the functions' header comments (never from a run). */
function expected(answer: Answer, fn: Fn): Outcome {
  const gen = GEN[answer];
  if (fn === 'lrh') {
    switch (answer) {
      case 'released':
        return { rc: 0, result: 'released', lock: 'absent', gen, next: 'n/a' };
      case 'kept':
        return { rc: 0, result: 'kept', lock: 'present', gen, next: 'n/a' };
      case 'needs-head':
      case 'needs-head-kept':
        // the holding is forgotten for a head (D5) to end: the record stays until then
        return { rc: 2, result: 'needs-head', lock: 'present', gen, next: 'n/a' };
      case 'deferred':
        return { rc: 1, result: 'deferred', lock: 'present', gen, next: 'n/a' };
    }
  }
  switch (answer) {
    case 'released':
      return { rc: 0, result: 'released', lock: 'absent', gen, next: 'taken' };
    case 'kept':
      return { rc: 0, result: 'kept', lock: 'present', gen, next: 'n/a' };
    case 'needs-head':
      // I1: D5 runs whatever the shell's exit status was — the child (pid and group) is gone: released
      return { rc: 0, result: 'released', lock: 'absent', gen, next: 'taken' };
    case 'deferred':
      return { rc: 1, result: 'deferred', lock: 'present', gen, next: 'n/a' };
    default:
      throw new Error(`no expectation for ${answer} × ${fn}`);
  }
}

let root = '';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'trap-4858-'));
});
afterEach(() => {
  const childFile = path.join(root, 'out.child');
  const child = fs.existsSync(childFile) ? Number(fs.readFileSync(childFile, 'utf8')) : 0;
  if (child > 0) {
    for (const target of [-child, child]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch {
        // gone
      }
    }
  }
  removeTempDir(root);
});

function run(answer: Answer, pre: number, mode: string, fn: Fn): Outcome {
  const harness = path.join(root, 'harness.sh');
  fs.writeFileSync(harness, HARNESS);
  const out = path.join(root, 'out');
  const env: NodeJS.ProcessEnv = { ...process.env, CM_RUN_LOCK_DIR: path.join(root, 'lock'), HOME: path.join(root, 'home') };
  for (const key of Object.keys(env)) if (key.startsWith('CM_VERIFY_TEST_')) delete env[key];
  delete env.CM_RUN_LOCK_TOKEN;
  fs.mkdirSync(path.join(root, 'home'));
  const result = spawnSync('bash', [harness, answer, String(pre), mode, fn, out], {
    cwd: REPO,
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, `harness ${answer} ${pre} ${mode} ${fn}`);
  const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  const m = /^rc=(\d+) result=(\S*) lock=(present|absent)$/m.exec(text);
  if (!m) throw new Error(`the harness wrote no result (exit ${result.status}):\n${result.stderr}`);
  const gen = fs.existsSync(`${out}.gen`) ? fs.readFileSync(`${out}.gen`, 'utf8').trim().split('\n').join(',') : '(not called)';
  const wantsTaker = fn === 'rlr' && (answer === 'released' || answer === 'needs-head');
  if (!wantsTaker) return { rc: Number(m[1]), result: m[2], lock: m[3] as Outcome['lock'], gen, next: 'n/a' };
  const taker = spawnSync('bash', ['-c', `. '${RUN_LOCK_SH}'; run_lock_acquire t $$ later && echo TAKEN`], {
    cwd: REPO,
    env,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(taker, 'the next taker');
  return {
    rc: Number(m[1]),
    result: m[2],
    lock: m[3] as Outcome['lock'],
    gen,
    next: taker.stdout.includes('TAKEN') ? 'taken' : 'refused',
  };
}

interface Row {
  answer: Answer;
  pre: number;
  mode: string;
  fn: Fn;
}
// run_lock_release after needs-head-kept is D5's answer over a foreign token (kept, rc 1): not this Issue's — the
// row would test D5's return value, not the trap (reported in the commit message). lock_release_held's row stays.
const ROWS: Row[] = ANSWERS.flatMap((answer) =>
  FNS.filter((fn) => !(answer === 'needs-head-kept' && fn === 'rlr')).flatMap((fn) =>
    MODES.flatMap((mode) => PRES.map((pre) => ({ answer, pre, mode, fn })))
  )
);

describe(`#4858 I1: the release's answer from an EXIT trap is the plain call's (${BASH_VERSION})`, () => {
  it('the table has every answer × exit status × call × function but run_lock_release × needs-head-kept', () => {
    expect(ROWS).toHaveLength(ANSWERS.length * PRES.length * MODES.length * FNS.length - PRES.length * MODES.length);
  });

  it.each(ROWS)('$answer × exit $pre before × $mode × $fn', (row) => {
    const outcome = run(row.answer, row.pre, row.mode, row.fn);
    const label = `${row.answer} × ${row.pre} × ${row.mode} × ${row.fn}`;
    expect(outcome, label).toStrictEqual(expected(row.answer, row.fn));
    if (row.mode === 'trap') {
      // in addition: the same answer called plainly (a fresh rig) answers the same
      removeTempDir(root);
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'trap-4858-'));
      expect(run(row.answer, row.pre, 'plain', row.fn), `${label}: the plain call`).toStrictEqual(outcome);
    }
  });
});
