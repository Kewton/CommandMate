/**
 * #4559 PR-3c-2 (G3): the loops of the bash fault table's files — every `while` / `until` head and every `continue` the
 * enumerator lists (`enumerate(REPO).loops`) — each driven by a scene until its loop's body is entered twice or more
 * (the loop's bound, a stale or skipped entry, or plain iteration). The scenes run an instrumented COPY of the files
 * (never the tree's): the enclosing loop head of each item gets a tick right after its `do` (`__g3 H<file>:<line>`), and
 * each listed `continue` becomes `{ __g3 C<file>:<line>; continue; }` — no line added or removed, the semantics kept.
 * A scene stands in for a race only through the test seams (`CM_VERIFY_TEST_OBS_FAULT`, a `lock_gen_seam` replaced in
 * the scene's shell) or a command replaced by a shell function (`ps`, `ln`, the ledger) — never a real tmux or server.
 * Temporary bases only (os.tmpdir()); the verdict rule is the gaps oracle's.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENUM_FILES, type Enumeration } from './lock-bash-fault-enum-4559';
import { DEAD, REPO, processesUnder } from './lock-bash-fault-rows-4559';

export interface LoopItem {
  file: string;
  line: number;
  fn: string;
  kind: 'loop' | 'continue';
  head: number;
}

/** The files a scene loads, by base name (port-pids.sh: sourced by lib.sh, copied as it is). */
const COPIED: Record<string, string> = {
  'verify-run.sh': ENUM_FILES.core,
  'machine-lock.sh': ENUM_FILES.ml,
  'run-lock.sh': ENUM_FILES.rl,
  'lib.sh': ENUM_FILES.lib,
  'port-pids.sh': 'scripts/lib/port-pids.sh',
};
const textOf = (rel: string, source: Partial<Record<string, string>>): string => source[rel] ?? fs.readFileSync(path.join(REPO, rel), 'utf8');

const HEAD = /(?:^|[\s;&|(])(?:while|until|for)\s.*(?:;|\s)do(?:\s|$)/;
const loopsOpened = (l: string): number => (HEAD.test(l) ? 1 : 0);
const loopsClosed = (l: string): number => (l.match(/(?:^|[\s;])done(?=\s*(?:$|[;<>|&]))/g) ?? []).length;

/** The enumerator's loop items, each with its enclosing loop head (a `continue` may be in a `for` it does not list). */
export function loopItems(e: Enumeration, source: Partial<Record<string, string>> = {}): LoopItem[] {
  const lines = new Map<string, string[]>();
  const L = (f: string): string[] => lines.get(f) ?? (lines.set(f, textOf(COPIED[f], source).split('\n')), lines.get(f) as string[]);
  return e.loops.map(([file, line, fn, kind]) => {
    if (kind === 'loop') return { file, line, fn, kind: 'loop' as const, head: line };
    const def = e.defs.find((d) => d.name === fn && path.basename(d.file) === file && d.indent >= 0 && d.start <= line && line <= d.end);
    const text = L(file);
    let depth = 0;
    for (let j = line - 1; j >= (def?.start ?? 1); j--) {
      const l = text[j - 1];
      if (j === line || l.trim().startsWith('#')) continue;
      const net = loopsClosed(l) - loopsOpened(l);
      if (net > 0) depth += net;
      else if (net < 0) {
        if (depth === 0) return { file, line, fn, kind: 'continue' as const, head: j };
        depth += net;
      }
    }
    throw new Error(`no enclosing loop head: ${file}:${line} ${fn}`);
  });
}

/** A copy of the files with the ticks (see the header); `dispose` removes it. */
export function instrumentedCopy(items: readonly LoopItem[], source: Partial<Record<string, string>> = {}): { dir: string; dispose: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-loops-'));
  for (const [base, rel] of Object.entries(COPIED)) {
    const text = textOf(rel, source).split('\n');
    const heads = new Set<number>();
    for (const it of items.filter((x) => x.file === base)) {
      if (!heads.has(it.head)) {
        heads.add(it.head);
        const before = text[it.head - 1];
        text[it.head - 1] = before.replace(/(^|[;\s])do(\s|$)/, `$1do __g3 H${base}:${it.head};$2`);
        if (text[it.head - 1] === before) throw new Error(`no do: ${base}:${it.head}`);
      }
      if (it.kind === 'continue') {
        const before = text[it.line - 1];
        text[it.line - 1] = before.replace(/\bcontinue\b/, `{ __g3 C${base}:${it.line}; continue; }`);
        if (text[it.line - 1] === before) throw new Error(`no continue: ${base}:${it.line}`);
      }
    }
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text.join('\n'));
  }
  return {
    dir,
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

export interface LoopScene {
  id: string;
  /** what it drives: 'bound' (the loop runs to its upper limit) | 'stale' (iterates over stale / skipped entries) | 'iter' */
  why: 'bound' | 'stale' | 'iter';
  load: 'core' | 'ml' | 'rl' | 'lib';
  prepare: (root: string) => void;
  bash: string;
}

const LOAD: Record<LoopScene['load'], string> = {
  core: `eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$CM_T_REPO/${ENUM_FILES.core}")"`,
  ml: `. "$CM_T_REPO/${ENUM_FILES.ml}" || exit 90; machine_lock_load || exit 91`,
  rl: `. "$CM_T_REPO/${ENUM_FILES.rl}" || exit 90`,
  lib: `. "$CM_T_REPO/${ENUM_FILES.lib}" || exit 90`,
};

const killPid = (pid: string): void => {
  try {
    process.kill(Number(pid), 'SIGKILL');
  } catch {
    // gone already
  }
};

/** The ticks of one scene's run: `H<file>:<line>` (body entries of the head) / `C<file>:<line>` (continues) → count. */
export function runLoopScene(copyDir: string, scene: LoopScene): Map<string, number> {
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-loop-'));
  try {
    const root = path.join(b, 'locks');
    for (const d of [root, path.join(b, 'pause'), path.join(b, 'home'), path.join(b, 'tmp')]) fs.mkdirSync(d, { recursive: true });
    scene.prepare(root);
    const ticks = path.join(b, 'ticks');
    fs.writeFileSync(ticks, '');
    // __g3_wait <tick> <n>: the event a scene waits for before it moves (S-3 of r1: never a fixed sleep) — the tick seen n
    // times in the ticks file (bounded at 20 s: a scene that never gets there goes on, and its loop item is red)
    const script = `__g3() { printf '%s\\n' "$1" >> "$CM_T_G3"; }\n__g3_wait() { __w=0; while [ "$(grep -cxF "$1" "$CM_T_G3")" -lt "$2" ] && [ $__w -lt 400 ]; do sleep 0.05; __w=$((__w+1)); done; }\n${LOAD[scene.load]}\nR=$CM_VERIFY_LOCK_ROOT\n${scene.bash}\nexit 0`;
    const r = spawnSync('/bin/bash', ['-c', script], {
      env: {
        NODE_ENV: 'test',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: path.join(b, 'home'),
        TMPDIR: path.join(b, 'tmp'),
        LANG: 'C',
        CM_VERIFY_LOCK_ROOT: root,
        CM_VERIFY_TEST_HANDOFF_DIR: path.join(b, 'pause'),
        CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
        PRODUCT_BASE: root,
        CM_T_REPO: copyDir,
        CM_T_G3: ticks,
      },
      encoding: 'utf8',
      timeout: 60_000,
      cwd: b,
    });
    for (const pid of processesUnder(b)) killPid(pid);
    if (r.error || r.signal || r.status !== 0)
      throw new Error(`loop scene ${scene.id}: ${r.error?.message ?? r.signal ?? `exit ${r.status}`}: ${r.stderr.slice(-2000)}`);
    const out = new Map<string, number>();
    for (const t of fs.readFileSync(ticks, 'utf8').split('\n').filter(Boolean)) out.set(t, (out.get(t) ?? 0) + 1);
    return out;
  } finally {
    fs.rmSync(b, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------------------------- the scenes

const none = (): void => {};
/** The tick of the first loop head in function `fn` of the file `base` (read from the tree, as the copy's lines are). */
const headTick = (base: string, fn: string): string => {
  const lines = textOf(COPIED[base], {}).split('\n');
  const at = lines.findIndex((l) => l.startsWith(`${fn}() {`));
  if (at < 0) throw new Error(`no function ${fn} in ${base}`);
  for (let i = at + 1; i < lines.length && lines[i] !== '}'; i++) if (HEAD.test(lines[i])) return `H${base}:${i + 1}`;
  throw new Error(`no loop head in ${fn} (${base})`);
};
/** A JSON owner of a dead holder on this host (the bash's own LOCK_HOST), written by the scene's bash; `extra` is a shell word. */
const deadOwner = (file: string, token: string, extra = "''"): string =>
  `printf '{"pid":${DEAD},"host":"%s","token":"${token}","acquiredAt":0,"v":1%s}\\n' "$LOCK_HOST" ${extra} > ${file}`;
const OLD = 'touch -t 200001010000';
/** The queue `$R/x.queue` with tickets 1, 2 done and 3 of a dead holder (retirable). */
const QUEUE = `mkdir -p "$R/x.queue"; for n in 1 2; do printf '{"done":true,"token":"A%s","doneAt":0}\\n' $n > "$R/x.queue/00000000000$n"; done; printf '{"token":"Z","host":"%s","pid":${DEAD},"createdAt":0,"deadline":0}\\n' "$LOCK_HOST" > "$R/x.queue/000000000003"`;
/** lock_take_ticket's inputs: the queue and this run's ticket tmp. */
const TICKET = `LOCK_TOKEN=Q; Q="$R/x.queue"; mkdir -p "$Q"; T="$Q/.t-Q"; printf '{"token":"Q","host":"%s","pid":%s}\\n' "$LOCK_HOST" $$ > "$T"`;
/** A group of its own that outlives the scene's steps (killed at the end). */
const GROUP = 'set -m; sleep 30 & G=$!; set +m';
/**
 * r2 (1): the scene's own clock for a scene whose subject is a bound running out — lock_now_ms / lock_now_sec answer
 * the count of their calls (a file: `$( )` runs them in a subshell; ms: 1000 a call, sec: 1 a call), so the bound runs
 * out at a fixed call, whatever the load, and the loop passes its body the same number of times.
 */
const CLOCK_FILE = '"$CM_VERIFY_TEST_HANDOFF_DIR/clock"';
const COUNTED_CLOCK = `__tick() { __n=$(( $(cat ${CLOCK_FILE} 2>/dev/null || echo 0) + 1 )); echo "$__n" > ${CLOCK_FILE}; }; lock_now_ms() { __tick; echo "$(( __n * 1000 ))"; }; lock_now_sec() { __tick; echo "$__n"; };`;

export const LOOP_SCENES: readonly LoopScene[] = [
  // ---------------------------------------------------------------- lib.sh (the product's ledger and its waits)
  {
    id: 'lib/stop-and-wait-bound',
    why: 'bound',
    load: 'lib',
    prepare: none,
    bash: `PRODUCT_STOP_WAIT_TENTHS=3; proc_running() { return 0; }; stop_and_wait ${DEAD} || :`,
  },
  {
    id: 'lib/reclaim-server-self',
    why: 'stale',
    load: 'lib',
    prepare: none,
    bash: `ps() { printf '%s x CM_DB_PATH=/db\\n${DEAD} x CM_DB_PATH=/db\\n' "$$"; }; stop_and_wait() { return 0; }; ledger() { :; }; product_log() { :; }; reclaim_server L s1 planned - - /db || :`,
  },
  {
    id: 'lib/reclaim-tmux-pointers',
    why: 'stale',
    load: 'lib',
    prepare: none,
    bash: `S="$R/socks"; mkdir -p "$S/cmuat-a-1" "$S/cmuat-b-2" "$S/cmuat-c-3"; echo /other > "$S/cmuat-b-2/run-dir"; echo /r > "$S/cmuat-c-3/run-dir"; CM_UAT_SOCK_BASE=$S; ledger() { :; }; product_log() { :; }; reclaim_tmux L t1 planned - /r || :`,
  },
  {
    id: 'lib/reclaim-runner-self',
    why: 'stale',
    load: 'lib',
    prepare: none,
    bash: `ps() { printf '%s %s x M\\n${DEAD} ${DEAD} x M\\n' "$$" "$$"; }; stop_and_wait() { return 0; }; ledger() { :; }; product_log() { :; }; reclaim_runner L r1 planned - - - M || :`,
  },
  {
    id: 'lib/reclaim-ledger-states',
    why: 'stale',
    load: 'lib',
    prepare: none,
    bash: `ledger() { [ "$1" = list ] && printf 'a\\tserver\\treleased\\n\\nb\\tserver\\tunknown\\nc\\tbogus\\tplanned\\n'; return 0; }; product_log() { :; }; reclaim_ledger L || :`,
  },
  {
    id: 'lib/checkpoint-parked',
    why: 'iter',
    load: 'lib',
    prepare: none,
    // parked until its loop head has passed twice (the event), then stopped
    bash: `CM_PRODUCT_TEST_PAUSE_AT=cp; PRODUCT_BASE=$R; ( product_checkpoint cp ) & P=$!; __g3_wait ${headTick('lib.sh', 'product_checkpoint')} 2; kill $P; wait $P 2>/dev/null`,
  },
  {
    id: 'lib/tmux-await-bound',
    why: 'bound',
    load: 'lib',
    prepare: none,
    // a live child of the scene waited for until the limit (124, nothing sent to it), on the scene's clock: `date`
    // answers 1800 s more at each call, so a limit of 3600 (3600 or more: the guard's R4) is passed in the 3rd pass.
    // The child starts before `sleep` is replaced.
    bash: `sleep 30 >/dev/null 2>&1 & C=$!; date() { __n=$(( $(cat ${CLOCK_FILE} 2>/dev/null || echo 0) + 1 )); echo "$__n" > ${CLOCK_FILE}; echo "$(( __n * 1800 ))"; }; sleep() { :; }; CM_UAT_TMUX_LIMIT_SEC=3600; rc=0; tmux_await $C || rc=$?; alive=0; kill -0 $C 2>/dev/null && alive=1; kill $C 2>/dev/null; wait $C 2>/dev/null; [ $rc = 124 ] && [ $alive = 1 ] || exit 1`,
  },
  {
    id: 'lib/tmux-client-left-stale',
    why: 'stale',
    load: 'lib',
    prepare: none,
    // two clients that are gone (passed over) and a live pid that is another command (this shell's): none is left (1)
    bash: `D="$R/sock"; mkdir -p "$D"; printf '%s\\n' ${DEAD} ${DEAD} $$ > "$D/tmux.unfinished"; ps() { echo 'another command'; }; rc=0; tmux_client_left "$D" >/dev/null || rc=$?; [ $rc = 1 ] || exit 1`,
  },
  // ---------------------------------------------------------------- machine-lock.sh / run-lock.sh
  {
    id: 'ml/parse-owner-text',
    why: 'stale',
    load: 'ml',
    prepare: none,
    bash: `machine_lock_use_kv_codec; lock_parse_owner_text "$(printf 'pid=1\\npgid=7\\nlabel=x\\npid=2\\nhost=h')"`,
  },
  {
    id: 'rl/inherits-gone',
    why: 'stale',
    load: 'rl',
    prepare: none,
    bash: `mkdir -p "$R/x.lock" "$R/x.lock.gone-A-1" "$R/x.lock.gone-B-1"; for g in A B; do printf 'pid=${DEAD}\\nhost=%s\\ntoken=OTHER\\n' "$LOCK_HOST" > "$R/x.lock.gone-$g-1/owner"; done; run_lock_inherits "$R/x.lock" T || :`,
  },
  {
    id: 'rl/abort-settle-acked',
    why: 'iter',
    load: 'rl',
    prepare: none,
    bash: `sleep 30 & C=$!; ( __g3_wait ${headTick('run-lock.sh', 'run_lock_abort_settle')} 2; mkdir "$R/ack" ) & HANDOFF_SETTLE_SEC=3600; run_lock_abort_settle $C "$R/ack" >/dev/null; kill $C`,
  },
  {
    id: 'rl/release-needs-head-tokens',
    why: 'stale',
    load: 'rl',
    prepare: none,
    // the main shell's own pid read as gone (the seam): not this shell's to remove — needs-head, then D5 over the tokens
    bash: `run_lock_acquire t $$ T0 || exit 0; CM_VERIFY_TEST_OBS_FAULT='pid=ESRCH'; RUN_LOCK_HEAD_BUDGET=0; run_lock_release T0 || :`,
  },
  // ---------------------------------------------------------------- verify-run.sh: the seams and the observers
  {
    id: 'core/test-pause',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `CM_VERIFY_TEST_HANDOFF=pause:x; ( __g3_wait ${headTick('verify-run.sh', 'lock_test_pause')} 2; : > "$CM_VERIFY_TEST_HANDOFF_DIR/x.go" ) & lock_test_pause x`,
  },
  {
    id: 'core/obs-owner-newlines',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `mkdir "$R/o"; printf '{"pid":1}\\n\\n\\n' > "$R/o/owner"; lock_obs_owner p "$R/o"`,
  },
  // ---------------------------------------------------------------- the queue
  {
    id: 'core/take-ticket-exists',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `${TICKET}; ln() { if [ ! -e "$R/once" ]; then : > "$R/once"; echo "ln: File exists" >&2; return 1; fi; command ln "$@"; }; lock_take_ticket "$Q" "$T"`,
  },
  {
    id: 'core/take-ticket-taken-by-another',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `${TICKET}; ln() { if [ ! -e "$R/once" ]; then : > "$R/once"; command ln "$@"; echo "ln: Permission denied" >&2; return 1; fi; command ln "$@"; }; lock_take_ticket "$Q" "$T"`,
  },
  {
    id: 'core/take-ticket-list-fails-after-link',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `${TICKET}; eval "orig_ltn$(declare -f lock_ticket_names | sed '1s/^lock_ticket_names//')"; N=0; lock_ticket_names() { N=$(( N + 1 )); if [ $N = 2 ]; then LTN_CODE=EIO; return 1; fi; orig_ltn "$@"; }; lock_take_ticket "$Q" "$T"`,
  },
  {
    id: 'core/take-ticket-late',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `${TICKET}; ln() { command ln "$@" || return; if [ ! -e "$R/once" ]; then : > "$R/once"; echo '{}' > "$Q/000000000009"; fi; }; lock_take_ticket "$Q" "$T"`,
  },
  {
    id: 'core/take-ticket-bound',
    why: 'bound',
    load: 'core',
    prepare: none,
    bash: `${TICKET}; ln() { echo "ln: File exists" >&2; return 1; }; lock_take_ticket "$Q" "$T"`,
  },
  {
    id: 'core/collect-garbage',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `${QUEUE}; printf '{"done":true}\\n' > "$R/x.queue/000000000004"; lock_collect_garbage "$R/x.queue"`,
  },
  {
    id: 'core/wait-head-blocked-bound',
    why: 'bound',
    load: 'core',
    prepare: none,
    // a live ticket ahead (this shell's pid, its deadline far): polled until the budget runs out — on the scene's clock
    // (2 calls a pass: 4 s of 1 s a call is 2 passes)
    bash: `${COUNTED_CLOCK} mkdir -p "$R/x.queue"; printf '{"token":"Z","host":"%s","pid":%s,"createdAt":%s,"deadline":%s}\\n' "$LOCK_HOST" $$ "$(lock_now_ms)" "$(( $(lock_now_ms) + 600000 ))" > "$R/x.queue/000000000001"; LOCK_TOKEN=Q; lock_wait_head "$R/x.queue" 4 || :; lock_retire_own_ticket`,
  },
  {
    id: 'core/wait-head-stale-tickets',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `${QUEUE}; LOCK_TOKEN=Q; lock_wait_head "$R/x.queue" 0 || :; lock_retire_own_ticket`,
  },
  {
    id: 'core/acquire-stale-tickets',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `${QUEUE}; lock_acquire x 0 || :; lock_cleanup_on_exit`,
  },
  // ---------------------------------------------------------------- the records moved aside
  {
    id: 'core/gone-candidates-names',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `mkdir -p "$R/x.lock.gone-A" "$R/x.lock.gone-a_b"; : > "$R/zz"; lock_gone_candidates p "$R/x.lock"`,
  },
  {
    id: 'core/settle-gone-classes',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `for g in A B C D-1; do mkdir -p "$R/x.lock.gone-$g"; done; : > "$R/x.lock.gone-B/owner"; ${deadOwner('"$R/x.lock.gone-C/owner"', 'C')}; ${deadOwner('"$R/x.lock.gone-D-1/owner"', 'D')}; CM_VERIFY_TEST_OBS_FAULT='gone-owner@gone-C=EIO'; lock_settle_gone "$R/x.lock" || :`,
  },
  {
    id: 'core/release-own-gone-classes',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `${GROUP}; for g in A B C; do mkdir -p "$R/x.lock.gone-$g"; done; ${deadOwner('"$R/x.lock.gone-A/owner"', 'T')}; ${deadOwner('"$R/x.lock.gone-B/owner"', 'OTHER')}; ${deadOwner('"$R/x.lock.gone-C/owner"', 'T', `',"pgid":'$G`)}; CM_VERIFY_TEST_OBS_FAULT='gone-owner@gone-A=EIO'; lock_release_own_gone "$R/x.lock" T; kill -9 $G`,
  },
  // ---------------------------------------------------------------- the owner-less <lock>
  {
    id: 'core/ownerless-temps-absent',
    why: 'stale',
    load: 'core',
    prepare: none,
    // one name with two newlines in it: the listing's lines are a name that is not there (absent), an empty line, another
    bash: `mkdir "$R/x.lock"; : > "$R/x.lock/$(printf '.owner-A\\n\\n.owner-B')"; lock_ownerless_temps_only "$R/x.lock"`,
  },
  {
    id: 'core/expire-ownerless-old-temps',
    why: 'stale',
    load: 'core',
    prepare: none,
    // a live writer's start stood in for (r1: lock_pid_start_ms reads the clock around ps, and a loaded host's gap over
    // 1 s is ECLOCK — unknown — which ends the loop early): started after its tmp, so it is passed over
    bash: `lock_pid_start_ms() { echo 9999999999999; }; sleep 30 & S=$!; mkdir "$R/x.lock"; : > "$R/x.lock/.owner-A"; : > "$R/x.lock/owner.tmp.${DEAD}"; : > "$R/x.lock/owner.tmp.$S"; ${OLD} "$R/x.lock"/.owner-A "$R/x.lock"/owner.tmp.*; ${OLD} "$R/x.lock"; LOCK_OWNERLESS_GRACE_MS=1; lock_expire_ownerless "$R/x.lock" || :; kill $S`,
  },
  // ---------------------------------------------------------------- the <lock>'s acquisition
  {
    id: 'core/acquire-empty-owner',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `mkdir "$R/x.lock"; : > "$R/x.lock/owner"; ${OLD} "$R/x.lock/owner" "$R/x.lock"; lock_acquire x 0 || :; lock_cleanup_on_exit`,
  },
  {
    id: 'core/acquire-dead-record',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `mkdir "$R/x.lock"; ${deadOwner('"$R/x.lock/owner"', 'D')}; lock_acquire x 0 || :; lock_cleanup_on_exit`,
  },
  {
    id: 'core/owner-extra-lines',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `LOCK_OWNER_EXTRA=$(printf 'label=x\\nlstart=a'); lock_owner_extra_reserved || :`,
  },
  // ---------------------------------------------------------------- the generations
  {
    id: 'core/gen-take-retries',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `CM_VERIFY_TEST_OBS_FAULT='gen-mkdir#1=EEXIST gen-owner-link#1=EEXIST'; lock_acquire x 0 || :; lock_cleanup_on_exit`,
  },
  {
    id: 'core/gen-take-postlist-larger',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `lock_gen_seam() { if [ "$1" = gen-postlist ] && [ ! -e "$R/once" ]; then : > "$R/once"; mkdir -p "$LOCK_GEN_DIR/g000000000009"; fi; return 0; }; lock_acquire x 0 || :; lock_cleanup_on_exit`,
  },
  {
    id: 'core/gen-ownerless-tomb-retries',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `mkdir -p "$R/x.gen/g000000000001"; ${OLD} "$R/x.gen/g000000000001"; LOCK_GEN_OWNERLESS_GRACE_MS=1; CM_VERIFY_TEST_OBS_FAULT='ownerless-gen-mtime#1=ENOENT tomb-link#1=EEXIST end-link#1=ENOENT'; lock_acquire x 0 || :; lock_cleanup_on_exit`,
  },
  {
    id: 'core/gen-dead-records-retries',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `D="$R/x.gen"; mkdir -p "$D/g000000000001" "$D/g000000000002" "$D/junk" "$R/x.gen.tmp/adir"; echo "released E" > "$D/g000000000001/end"; ${deadOwner('"$D/g000000000002/owner"', 'D', `',"g":2'`)}; ${deadOwner('"$D/g000000000002/owner.h1"', 'D-g1', `',"g":2'`)}; : > "$R/x.gen.tmp/young"; : > "$R/x.gen.tmp/$(printf 'a\\n\\nb')"; : > "$R/x.gen.tmp/old"; ${OLD} "$R/x.gen.tmp/old"; lock_gen_seam() { if [ "$1" = holder-relist ] && [ ! -e "$R/once" ]; then : > "$R/once"; ${deadOwner('"$D/g000000000002/owner.h2"', 'D-g2', `',"g":2'`)}; fi; return 0; }; CM_VERIFY_TEST_OBS_FAULT='end-link#1=ENOENT'; lock_acquire x 0 || :; lock_cleanup_on_exit`,
  },
  {
    id: 'core/gen-finish-end-bound',
    why: 'bound',
    load: 'core',
    prepare: none,
    bash: `lock_acquire x 0 || exit 0; CM_VERIFY_TEST_OBS_FAULT='end-link=ENOENT'; lock_release "$LOCK_PATH" "$LOCK_TOKEN" 2>/dev/null || :`,
  },
  {
    id: 'core/gen-handoff-records',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `lock_acquire x 0 || exit 0; ${GROUP}; lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ $G; kill -9 $G; wait $G 2>/dev/null; lock_release "$LOCK_PATH" "$LOCK_TOKEN" || :; lock_release_as_head "$LOCK_PATH" "$R/x.queue" 0 "$LOCK_TOKEN" "$LHO_TOKEN" || :`,
  },
  {
    id: 'core/release-as-head-tokens',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `mkdir -p "$R/x.gen/g000000000001" "$R/x.lock"; ${deadOwner('"$R/x.gen/g000000000001/owner"', 'D', `',"g":1'`)}; ${deadOwner('"$R/x.gen/g000000000001/owner.h1"', 'D-g1', `',"g":1'`)}; ${deadOwner('"$R/x.lock/owner"', 'D', `',"g":1'`)}; lock_release_as_head "$R/x.lock" "$R/x.queue" 0 X D || :`,
  },
  // ---------------------------------------------------------------- the groups and the hand-off's child
  {
    id: 'core/drain-group-bound',
    why: 'bound',
    load: 'core',
    prepare: none,
    // a group that cannot be shown empty (the seam's EIO at every read): both waits run to their bound — on the scene's
    // clock (1 s a call: a bound of 3 is 2 passes)
    bash: `${COUNTED_CLOCK} KILL_GRACE_SEC=3; LOCK_KILL_WAIT_SEC=3; CM_VERIFY_TEST_OBS_FAULT='group=EIO'; lock_drain_group ${DEAD} 0 || :`,
  },
  {
    id: 'core/process-undrained',
    why: 'stale',
    load: 'core',
    prepare: none,
    bash: `LOCK_UNDRAINED=$(printf '\\n%s\\tT\\t${DEAD}\\n%s\\tT\\t${DEAD}\\n' "$R/a.lock" "$R/b.lock"); lock_process_undrained`,
  },
  {
    id: 'core/child-wait-go-late',
    why: 'iter',
    load: 'core',
    prepare: none,
    bash: `( __g3_wait ${headTick('verify-run.sh', 'lock_child_wait')} 2; mkdir "$R/go" ) & lock_child_wait "$R/go" "$R/ack" $(( $(date +%s) + 3600 )) $$ || :`,
  },
];
