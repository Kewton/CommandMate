/**
 * #4559 PR-3c-2: the rows of the gaps table (lock-bash-fault-gaps-4559.test.ts), on the fault table's runner
 * (runBashScene / runJsScene of lock-bash-fault-rows-4559). The expectations are the oracle's
 * (lock-bash-fault-gaps-4559.oracle.ts); here only the scenes and how a row is run.
 *
 * - G2: the gate under the lock (verify-run.sh from `# --- a gate under the machine-wide lock`): its entries' scenes,
 *   loaded from the same file the enumeration reads (`enumerate(…, { handoff: true })`), and their references — the core
 *   entry each one hands to (lock_publish_group → lock_hand_off, lock_handoff_wait → lock_child_wait).
 * - G6: the heavy table's columns, each a change of an entry's scene (or of its run).
 * - G7: the forms generated from the case arms — the generation's `fields`, the gc's raw rm, the displays.
 *
 * Temporary roots only (os.tmpdir()); a child a scene starts is stopped in the scene.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import { enumerate, ENUM_FILES, HANDOFF_SECTION, siteKey, type Enumeration } from './lock-bash-fault-enum-4559';
import { independentValues } from './lock-bash-fault-values-4559';
import { BASH_SCENARIOS, DEAD, REPO, runBashScene, runJsScene, type Run, type Scene } from './lock-bash-fault-rows-4559';
import { envFor, fakesOf, HOST } from './lock-env-axes-4559-harness';
import { pathWithout, type Place } from './lock-bash-generation-bench-4559';
import { loadKvCodec } from './lock-bash-fault-kv-4559';

const core = lockSync as unknown as Record<string, (...a: unknown[]) => unknown>;

// ------------------------------------------------------------------------------------------- G2: the gate under the lock

let handoffEnum: Enumeration | null = null;
/** The enumeration with the gate under the lock (G2). */
export const HANDOFF_ENUM = (): Enumeration => (handoffEnum ??= enumerate(REPO, {}, { handoff: true }));

/** The section's functions, loaded after the lock's section (its top-level gate loop is not run: cut at waited_field). */
export const HANDOFF_LOAD = `eval "$(sed -n '/^${HANDOFF_SECTION.from}/,/^waited_field()/p' "$CM_T_REPO/${ENUM_FILES.core}" | sed '$d')"`;
const R = (v: string): string => `echo "R=${v}"`;
/**
 * A gate's child forked as run_gate_attempt forks it: its own group (set -m), waiting for <log>.go, then running
 * nothing. Its deadline is far (r2: an upper bound only — the body signals or kills it, never the clock). `lasting`: the
 * group also holds a process that does not end by itself (`sleep 300`, its pid written to <log>.lasting and read once
 * it is there — r1 M2, r2 C-N2: only the failure path's kill, or its drain, stops it); and the child itself has
 * withdrawn (its deadline 0: passed at its first read) — the scene waits for that (<log>.withdrew) after the publish,
 * so none of the child's reads comes after fault_on, and a body whose kill is taken out does not wait on it (r2: the
 * failure path's `wait` on a child that waits for a far deadline is a hang, not an answer).
 */
export const LASTING = 'sleep 300 & LS=$!';
/**
 * r3 N3: the scenes' waits for an event are bounded by count under the outer 60 s (600 × 0.05 s); one that runs out
 * goes on and names itself in `__to` — the answer's `waits=` (the oracle's HANDOFF_WAITS), red as an answer, not a
 * time-out.
 */
const BOUND = 600;
const waitFor = (cond: string, name: string): string =>
  `__i=0; while ! { ${cond}; } && [ $__i -lt ${BOUND} ]; do sleep 0.05; __i=$((__i+1)); done; [ $__i -lt ${BOUND} ] || __to="$__to,${name}"`;
/**
 * The child (not lasting): its pauses between reads counted in <log>.polls — a `sleep` of its own shell, run after each
 * read of its parent that did not withdraw (r3 N2: the scene's releaser waits for a read, not a time).
 */
const COUNT_POLLS = 'sleep() { printf \'.\\n\' >> "$L.polls"; command sleep "$@"; }; ';
const gatePre = (lasting = false): string =>
  [
    HANDOFF_LOAD,
    `lock_acquire x 0 || { ${R('setup')}; exit 0; }`,
    'T0=$LOCK_TOKEN; RGA_LOCK_PATH=$LOCK_PATH; rga_lock_token=$LOCK_TOKEN; L="$CM_VERIFY_LOCK_ROOT/gate"; rga_start=$(date +%s); __to=',
    `set -m; ( ${lasting ? `LS=; ${LASTING}; echo "$LS" > "$L.lasting.t"; mv "$L.lasting.t" "$L.lasting"; ` : COUNT_POLLS}lock_handoff_wait "$L.go" "$L.ack" ${lasting ? '0' : '$(( $(date +%s) + 3600 ))'} || { : > "$L.withdrew"; exit 125; }; exit 0 ) >/dev/null 2>&1 & P=$!; set +m`,
    ...(lasting ? [`${waitFor('[ -e "$L.lasting" ]', 'lasting')}; LS=$(cat "$L.lasting" 2>/dev/null)`] : []),
  ].join('\n');
/**
 * r3 N2: run_gate_handoff's body held at its seam `published` (lock_test_pause, after the publish, before its signal)
 * until the child has read its parent once after fault_on (two more pauses of its own: a whole read between) or has
 * withdrawn (<log>.withdrew) — then let go. Whether the child reads before the body signals is the scene's order, not a
 * race. A body that ends before the seam (a failure earlier) lets the releaser end too (<log>.bodydone).
 */
const POLLS = '$(cat "$L.polls" 2>/dev/null | wc -l)';
const RELEASE_PUBLISHED = [
  'CM_VERIFY_TEST_HANDOFF="${CM_VERIFY_TEST_HANDOFF:+$CM_VERIFY_TEST_HANDOFF,}pause:published"',
  `( __to=; ${waitFor('[ -e "$CM_VERIFY_TEST_HANDOFF_DIR/published.reached" ] || [ -e "$L.bodydone" ]', 'published')}; if [ -e "$CM_VERIFY_TEST_HANDOFF_DIR/published.reached" ]; then n0=${POLLS}; ${waitFor(`[ -e "$L.withdrew" ] || [ ${POLLS} -ge $((n0 + 2)) ]`, 'child-read')}; fi; [ -z "$__to" ] || printf '%s' "$__to" >> "$L.relto"; : > "$CM_VERIFY_TEST_HANDOFF_DIR/published.go" ) >/dev/null 2>&1 & RL=$!`,
].join('; ');
/**
 * #4860: the child's first read of its parent is held (pause:child-first-go, set before the fork) until the body has
 * confirmed the child's group with ps (its seam `group`, right after that check) — then both are let go. A child that
 * withdrew at once on its first read (handoff-self#1) and ended before the body's ps made the stage `group` instead of
 * `abort` (x64): which of the two comes first is now the scene's order, not a race. A body that ends before the seam
 * (a failure at the group check or earlier) lets the child and this releaser go too (<log>.bodydone).
 */
const HOLD_FIRST_READ = 'CM_VERIFY_TEST_HANDOFF="${CM_VERIFY_TEST_HANDOFF:+$CM_VERIFY_TEST_HANDOFF,}pause:child-first-go"';
const RELEASE_FIRST_READ = [
  'CM_VERIFY_TEST_HANDOFF="${CM_VERIFY_TEST_HANDOFF:+$CM_VERIFY_TEST_HANDOFF,}pause:group"',
  `( __to=; ${waitFor('[ -e "$CM_VERIFY_TEST_HANDOFF_DIR/group.reached" ] || [ -e "$L.bodydone" ]', 'group')}; [ -z "$__to" ] || printf '%s' "$__to" >> "$L.relto"; : > "$CM_VERIFY_TEST_HANDOFF_DIR/child-first-go.go"; : > "$CM_VERIFY_TEST_HANDOFF_DIR/group.go" ) >/dev/null 2>&1 & RG=$!`,
].join('; ');
/** Whether the lasting process is there (a real kill -0 to its pid, not the observers: never injected). */
const LASTING_LIVES = 'if [ -n "$LS" ] && command kill -0 "$LS" 2>/dev/null; then echo alive; else echo gone; fi';
/**
 * r2 (7): the failure path's KILL to the child's group, then — before the drain reads it — the group reaped (the leader
 * waited, the group read with the drain's own predicate until it is empty: an event, bounded by count). The drain's
 * first read then follows the group's end in the scene's order, not in time.
 */
const KILL_REAPED = `kill() { command kill "$@"; __k=$?; if [ "$*" = "-s KILL -- -$P" ]; then wait "$P" 2>/dev/null; ${waitFor('! command kill -0 -- "-$P" 2>/dev/null', 'reap')}; fi; return $__k; }`;
/**
 * As run_gate_attempt after the gate: its go / ack / mark removed; the answer is the status, the code and the <lock>,
 * then the extra probes and `waits=` (ok, or the waits that ran out: r3 N3).
 */
const gatePost = (extra = ''): string =>
  `command kill -9 -- -$P 2>/dev/null; wait $P 2>/dev/null; [ ! -e "$L.relto" ] || __to="$__to$(cat "$L.relto")"; rm -rf "$L.go" "$L.ack" "$L.timedout" "$L.lasting" "$L.withdrew" "$L.polls" "$L.relto" "$L.bodydone"; [ -d "$RGA_LOCK_PATH" ] && H=held || H=free; W=\${__to#,}; ${R(`$RGA_STATUS $RGA_CODE $H${extra} waits=\${W:-ok}`)}`;
/** A live group of the scene's own for a hand-off (a sleep that leads its group), stopped at the end. */
const GROUP_PRE = 'set -m; sleep 30 & CH=$!; set +m';
const GROUP_POST = 'kill -9 -- -$CH 2>/dev/null; wait $CH 2>/dev/null';
/**
 * lock_handoff_wait (and its reference lock_child_wait) with no go: the parent `$$` (alive) or a dead pid. r2 (1): its
 * clock is the scene's — `date +%s` answers the count of its calls (a file: `$( )` runs it in a subshell), so the
 * deadline WAIT_DEADLINE is passed at exactly that call: a live parent is read WAIT_DEADLINE times, whatever the load.
 */
export const WAIT_DEADLINE = 3;
const waitNoGo = (call: string): string =>
  `${HANDOFF_LOAD}\ndate() { if [ "$*" = +%s ]; then __n=$(( $(cat "$CM_VERIFY_TEST_HANDOFF_DIR/clock" 2>/dev/null || echo 0) + 1 )); echo "$__n" > "$CM_VERIFY_TEST_HANDOFF_DIR/clock"; echo "$__n"; else command date "$@"; fi; }\nG="$CM_VERIFY_LOCK_ROOT/go"; A="$CM_VERIFY_LOCK_ROOT/ack"; fault_on; ${call} "$G" "$A" ${WAIT_DEADLINE}${call === 'lock_child_wait' ? ' "$PARENT"' : ''}; R=$?; [ -d "$G" ] && GO=made || GO=none; rm -rf "$G" "$A"; ${R('rc$R go=$GO')}`;

/** The scenes of the section's entries; a name `<entry>:<variant>` is another scene of the same entry. */
export const HANDOFF_SCENES: Readonly<Record<string, Scene>> = {
  run_gate_handoff: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `${HOLD_FIRST_READ}\n${gatePre()}\nfault_on; ${RELEASE_FIRST_READ}; ${RELEASE_PUBLISHED}\nrun_gate_handoff g 30 "$L" "$P"; : > "$L.bodydone"; wait $RG $RL\n${gatePost()}`,
  },
  // the gate's failure after the publish: the stage the body names when its signal could not be made. The child's group
  // holds a lasting process (r1 M2): its pid read before the failure (child0, the probe's positive control: r2 C-N2) and
  // after it, before the scene's own clean-up (child), and the drain's first step (r2 (7): read after the group was
  // reaped — KILL_REAPED — so the failure path's kill left it nothing)
  rga_handoff_fail: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `${gatePre(true)}\nlock_publish_group "$RGA_LOCK_PATH" "$T0" "$P"; [ -z "$LPG_STAGE" ] || { ${R('setup $LPG_STAGE')}; exit 0; }\n${waitFor('[ -e "$L.withdrew" ]', 'withdrew')}\nC0=$(${LASTING_LIVES}); CM_VERIFY_TEST_DRAIN_LOG="$CM_VERIFY_TEST_HANDOFF_DIR/drain.log"\n${KILL_REAPED}\nfault_on; rga_handoff_fail signal "$P" "" "$RGA_LOCK_PATH" "$T0" "$LPG_T1"\nC1=$(${LASTING_LIVES}); DN=$(head -n 1 "$CM_VERIFY_TEST_DRAIN_LOG" 2>/dev/null); DN=\${DN:-none}\n${gatePost(' child0=$C0 child=$C1 drain=$DN')}`,
  },
  lock_publish_group: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `${HANDOFF_LOAD}\nlock_acquire x 0 || { ${R('setup')}; exit 0; }; ${GROUP_PRE}; fault_on; lock_publish_group "$LOCK_PATH" "$LOCK_TOKEN" "$CH"; S=\${LPG_STAGE:-ok}; ${GROUP_POST}; ${R('$S')}`,
  },
  lock_handoff_wait: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `${HANDOFF_LOAD}\nG="$CM_VERIFY_LOCK_ROOT/go"; A="$CM_VERIFY_LOCK_ROOT/ack"; mkdir "$G"; fault_on; lock_handoff_wait "$G" "$A" $(( $(date +%s) + 3600 )); R=$?; ${R('rc$R')}`,
  },
  // r1 C-R1: no go — the parent (LOCK_SELF_PID, what lock_handoff_wait adds to lock_child_wait) alive, or dead
  'lock_handoff_wait:alive': { load: 'core', tokens: [], prepare: () => {}, bash: waitNoGo('lock_handoff_wait') },
  'lock_handoff_wait:dead': { load: 'core', tokens: [], prepare: () => {}, bash: `LOCK_SELF_PID=${DEAD}\n${waitNoGo('lock_handoff_wait')}` },
};
/** The entry of a scene name (`<entry>` or `<entry>:<variant>`). */
export const entryOf = (name: string): string => name.split(':')[0];
/** The core entry a hand-off entry hands to, on the same scene (G2's reference: the same answer and disk). */
export const HANDOFF_REFERENCE: Readonly<Record<string, Scene>> = {
  lock_hand_off: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; ${GROUP_PRE}; fault_on; lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" $$ "$CH"; S=\${LHO_STAGE:-ok}; ${GROUP_POST}; ${R('$S')}`,
  },
  lock_child_wait: BASH_SCENARIOS.lock_child_wait,
  'lock_child_wait:alive': { load: 'core', tokens: [], prepare: () => {}, bash: `PARENT=$$\n${waitNoGo('lock_child_wait')}` },
  'lock_child_wait:dead': { load: 'core', tokens: [], prepare: () => {}, bash: `PARENT=${DEAD}\n${waitNoGo('lock_child_wait')}` },
};

/** The discovery spec over the hand-off enumeration's points (every point counted, none fired). */
export const handoffDiscovery = (): string =>
  HANDOFF_ENUM()
    .points.map((p) => `${p}#0=EIO`)
    .join(' ');
/** The values to inject at `point` reached from `entry` (as valuesOf, over the hand-off enumeration). */
export function handoffValues(entry: string, point: string): string[] {
  const e = HANDOFF_ENUM();
  const row = e.rows.find((r) => r.entry === entry);
  const sites = (row?.sites ?? []).filter((s) => s[3] === point);
  const ind = independentValues(REPO, sites);
  const v = new Set<string>(['EIO']);
  for (const s of sites) for (const x of [...(e.values.get(siteKey(s)) ?? []), ...(ind.get(siteKey(s)) ?? [])]) v.add(x);
  return [...v].sort();
}
export interface HandoffRow {
  entry: string;
  point: string;
  code: string;
}
/** Every (point, value) a hand-off entry's scene reaches, at k = 1 (a polled point's later k is the machine's timing). */
export function handoffRows(name: string, reach: ReadonlyMap<string, number>): HandoffRow[] {
  return [...reach.keys()].sort().flatMap((point) => handoffValues(entryOf(name), point).map((code) => ({ entry: name, point, code })));
}
const handoffRuns = new Map<string, Run>();
/** A hand-off scene's run (cached per scene and spec). */
export function runHandoff(scene: 'self' | 'reference', name: string, spec: string, repo?: string): Run {
  const key = `${scene} ${name} ${spec} ${repo ?? ''}`;
  const hit = handoffRuns.get(key);
  if (hit) return hit;
  const s = scene === 'self' ? HANDOFF_SCENES[name] : HANDOFF_REFERENCE[name];
  // repo: a mutated copy of the files (the negatives), read through CM_T_REPO
  const r = runBashScene(s, spec, repo ? { env: () => ({ CM_T_REPO: repo }) } : {});
  handoffRuns.set(key, r);
  return r;
}

// ------------------------------------------------------------------------------------------- G6: the heavy table's columns

/** The scened entries with a JS pair (the columns that compare with the JS run on them). */
export const PAIRED = (): string[] =>
  Object.entries(BASH_SCENARIOS)
    .filter(([, s]) => s.js)
    .map(([k]) => k)
    .sort();
const chainOf = (s: Scene): string => (s.lock ?? 'x.lock').replace(/\.lock$/, '.gen');
const queueOf = (s: Scene): string => (s.lock ?? 'x.lock').replace(/\.lock$/, '.queue');
const G = (n: number): string => `g${String(n).padStart(12, '0')}`;
const isKv = (entry: string): boolean => /^(run_lock_|product_)/.test(entry);
const record = (kv: boolean, o: Record<string, unknown>): string =>
  kv
    ? `${Object.entries({ host: HOST, ...o })
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')}\nstarted_at=2026-12-07T00:00:00Z\nv=1\n`
    : JSON.stringify({ host: HOST, acquiredAt: 0, v: 1, ...o });

/** A column's change of a scene (the disk it is given), for the bash and the JS alike. */
export const COLUMN_SCENES: Readonly<Record<'stale' | 'reverse' | 'other-record', (entry: string, s: Scene) => Scene | null>> = {
  // stale: a ticket long done and another writer's tmp older than the gc's age, beside the scene's own
  stale: (_entry, s) => ({
    ...s,
    prepare: (root) => {
      s.prepare(root);
      const q = path.join(root, queueOf(s));
      fs.mkdirSync(q, { recursive: true });
      fs.writeFileSync(path.join(q, '000000000001'), '{"done":true,"token":"S","doneAt":0}\n');
      const t = path.join(root, `${chainOf(s)}.tmp`);
      fs.mkdirSync(t, { recursive: true });
      fs.writeFileSync(path.join(t, 'S.g1.owner.0'), '{}');
      fs.utimesSync(path.join(t, 'S.g1.owner.0'), new Date(0), new Date(0));
    },
  }),
  // reverse: the holding's records in the reverse of the hand-off order — the hand-off's record (dead) older than the owner
  reverse: (entry, s) =>
    s.tokens.includes('D')
      ? {
          ...s,
          prepare: (root) => {
            s.prepare(root);
            const d = path.join(root, chainOf(s), G(1));
            fs.writeFileSync(
              path.join(d, 'owner.h1'),
              record(isKv(entry), {
                pid: DEAD,
                token: 'D-g1',
                pgid: DEAD,
                g: 1,
              }),
            );
            fs.utimesSync(path.join(d, 'owner.h1'), new Date(0), new Date(0));
          },
        }
      : null,
  // other-record: the holding continued by a record of another token (the hand-off's of E, dead)
  'other-record': (entry, s) =>
    s.tokens.includes('D')
      ? {
          ...s,
          tokens: [...s.tokens, 'E'],
          prepare: (root) => {
            s.prepare(root);
            fs.writeFileSync(path.join(root, chainOf(s), G(1), 'owner.h1'), record(isKv(entry), { pid: DEAD, token: 'E', g: 1 }));
          },
        }
      : null,
};

/** The env column: the env axes' fakes with shasum taken out (lock-env-axes-4559-harness; the host the machine's). */
export function envColumn(): {
  env: (base: string) => Record<string, string>;
  calls: () => string[];
  dispose: () => void;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-fault-gaps-env-'));
  const p = { base } as Place;
  const arms = {
    date: 'ms',
    stat: 'gnu',
    pgid: 'group',
    hostname: 'short',
    hash: 'sha256sum',
    realpath: 'present',
  } as const;
  // ps is the machine's: the column takes the hash out, and a scene's group (a child it starts) is not known beforehand
  const { fakes: all, drop } = fakesOf(arms);
  const fakes = Object.fromEntries(Object.entries(all).filter(([c]) => c !== 'ps'));
  const bin = pathWithout(p, drop, fakes);
  fs.symlinkSync('/bin/sh', path.join(bin, 'sh'));
  let calls = '';
  return {
    env: () => {
      const e = envFor(p, arms, bin);
      calls = e.calls;
      // no xtrace (the rows compare the stderr's naming); the records' host is the machine's, as the scenes write it
      const { BASH_ENV: _b, CM_T_TRACE_TOP: _t, ...rest } = e.env;
      return { ...rest, CM_T_HOSTNAME: HOST };
    },
    calls: () => (calls && fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []),
    dispose: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

/** The seams of a text (lock_gen_seam's stages), in order of their first use. */
export function seamsOf(texts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/\block_gen_seam ([a-z0-9-]+)/g)) out.add(m[1]);
  return [...out];
}
/** The seams a scene's run passes (each paused with its go already there: marked and let go at once). */
export function seamsReached(scene: Scene, seams: readonly string[], spec = ''): string[] {
  let reached: string[] = [];
  runBashScene(scene, spec, {
    env: (b) => {
      for (const s of seams) fs.writeFileSync(path.join(b, 'pause', `${s}.go`), '');
      return {
        CM_VERIFY_TEST_HANDOFF: seams.map((s) => `pause:${s}`).join(','),
      };
    },
    inspect: (b) => {
      reached = seams.filter((s) => fs.existsSync(path.join(b, 'pause', `${s}.reached`)));
    },
  });
  return reached;
}
/**
 * The seam column: the run stopped at `seam`'s first pass — the scene's own shell lets it go once it is reached (a
 * releaser it starts first, bounded at 10 s) — and `reached` says it stopped there.
 */
export function runAtSeam(scene: Scene, seam: string, spec = ''): { run: Run; reached: boolean } {
  let reached = false;
  const releaser = `( i=0; while [ ! -e "$CM_VERIFY_TEST_HANDOFF_DIR/${seam}.reached" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; : > "$CM_VERIFY_TEST_HANDOFF_DIR/${seam}.go" ) >/dev/null 2>&1 &`;
  const run = runBashScene({ ...scene, bash: `${releaser}\n${scene.bash}` }, spec, {
    env: () => ({ CM_VERIFY_TEST_HANDOFF: `pause:${seam}` }),
    inspect: (b) => {
      reached = fs.existsSync(path.join(b, 'pause', `${seam}.reached`));
    },
  });
  return { run, reached };
}

const acquireScene = (prepare: (root: string) => void, tokens: string[], pre = ''): Scene => ({
  load: 'core',
  tokens,
  prepare,
  bash: `${pre}fault_on; lock_acquire x 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
  release: 'lock_cleanup_on_exit',
});
/**
 * The seams no scene of the fault table passes, each with a scene (and a spec) that passes it: an owner-less generation
 * past its grace (the tomb), an own owner that could not be linked (its own tomb), a larger generation made by another
 * writer between the own mkdir and the post-list (a shell function over lock_gen_seam stands for that writer), and a
 * <lock> of an ended generation's dead holder.
 */
export const seamScenes = (): Readonly<Record<string, { scene: Scene; spec: string }>> => ({
  'ownerless-old': {
    scene: acquireScene((root) => {
      const d = path.join(root, 'x.gen', G(1));
      fs.mkdirSync(d, { recursive: true });
      fs.utimesSync(d, new Date(0), new Date(0));
    }, []),
    spec: '',
  },
  'owner-link-failed': {
    scene: acquireScene(() => {}, []),
    spec: 'gen-owner-link#1=EIO',
  },
  'larger-meanwhile': {
    scene: acquireScene(
      () => {},
      [],
      `eval "orig_$(declare -f lock_gen_seam)"; lock_gen_seam() { if [ "$1" = gen-postlist ] && [ -z "\${MADE9:-}" ]; then MADE9=1; mkdir "$LOCK_GEN_DIR/${G(9)}"; fi; orig_lock_gen_seam "$@"; }\n`,
    ),
    spec: '',
  },
  'beacon-of-ended': {
    scene: acquireScene(
      (root) => {
        const d = path.join(root, 'x.gen', G(1));
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'owner'), record(false, { pid: DEAD, token: 'D', g: 1 }));
        fs.writeFileSync(path.join(d, 'end'), 'released D\n');
        fs.mkdirSync(path.join(root, 'x.lock'), { recursive: true });
        fs.writeFileSync(path.join(root, 'x.lock', 'owner'), record(false, { pid: DEAD, token: 'D', g: 1 }));
      },
      ['D'],
    ),
    spec: '',
  },
  // the gc's scene with no rm failing
  gc: { scene: gcScene('none'), spec: '' },
});

/** The tries column's JS: every read of the point answers the code (the bash's spec without `#k`). */
export const runJsEvery = (scene: Scene, point: string, code: string): ReturnType<typeof runJsScene> =>
  runJsScene(scene, { point, k: 1, code, span: Number.MAX_SAFE_INTEGER });

// ------------------------------------------------------------------------------------------- G7: the forms generated from the arms

/** The value arms of lock_gen_fields_shape_ok (its `lgfs_val`), and the object's two (empty, pairs), read from a text. */
export function fieldsArms(src: string): string[] {
  const body = /\nlock_gen_fields_shape_ok\(\) \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  const val = /lgfs_val="\(([^"]*)\)"/.exec(body)?.[1] ?? '';
  const obj = /lgfs_re="\^\[\{\]\(([^"]*)\)\[\}\]\$"/.exec(body)?.[1] ?? '';
  const name = (a: string): string =>
    ({
      $lgfs_str: 'string',
      $lgfs_num: 'number',
      $lgfs_ws: 'empty',
      '$lgfs_pair(,$lgfs_pair)*': 'pairs',
    })[a] ?? a;
  return [...val.split('|').map(name), ...obj.split('|').map(name)].filter(Boolean);
}
/** The gc's raw removals (lock_gen_collect's `rm` lines that name the failure), read from a text. */
export function gcRmArms(src: string): string[] {
  const body = /\nlock_gen_collect\(\) \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  return body
    .split('\n')
    .filter((l) => /^\s*rm\s/.test(l) && /machine-lock-gen-gc-failed/.test(l))
    .map((l) => (/rm -rf/.test(l) ? 'generation' : 'tmp'));
}
/** lock_acquire_path's arms of LOCK_HELD_BY (the if / elif chain after the poll), read from a text. */
export function heldByArms(src: string): string[] {
  const body = /\nlock_acquire_path\(\) \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  return [...body.matchAll(/^\s*(?:if \[ -n "\$la_held_pgid" \]; then )?LOCK_HELD_BY=("[^\n]*|\$[A-Z_]+)\s*;?\s*(?:fi)?$/gm)]
    .map((m) => m[1])
    .filter((a) => a !== '""')
    .map(heldByArmName);
}
/** r1 C-N2: an arm of LOCK_HELD_BY named by what it shows (an arm of no known form: `?<its text>`). */
const HELD_BY_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^"pid \$\(lock_owner_field "\$LOCK_PATH" pid\) on/, 'owner'],
  [/^"\$LOCK_HELD_BY \(pgid \$la_held_pgid\)"/, 'pgid'],
  [/^"pid \$la_seen_pid on \$la_seen_host"$/, 'seen'],
  [/^\$LOCK_GEN_HOLDER_DESC$/, 'gen-holder'],
  [/^"queue ticket \$la_blocker \(pid /, 'ticket'],
  [/^"queue ticket \$la_blocker \(unreadable\)"$/, 'ticket-unreadable'],
  [/^"restore pending: \$LOCK_GONE_PENDING"$/, 'gone-pending'],
  [/^"restore pending: \$LOCK_GEN_PENDING"$/, 'gen-pending'],
  [/^"unknown \$LOCK_UNKNOWN"$/, 'unknown'],
];
const heldByArmName = (text: string): string => HELD_BY_NAMES.find(([re]) => re.test(text))?.[1] ?? `?${text}`;
/** product_lock_kind's kinds (its PRODUCT_LOCK_KIND=<word> lines), read from a text. */
export function kindArms(src: string): string[] {
  const body = /\nproduct_lock_kind\(\) \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  return [...body.matchAll(/PRODUCT_LOCK_KIND=([a-z]+)/g)].map((m) => m[1]);
}

/** One fields form: bash's reading (lock_gen_fields_shape_ok on the trimmed text) and the JS's (readGenFields' parse). */
export function fieldsReads(forms: readonly string[]): {
  bash: boolean[];
  js: boolean[];
} {
  return { bash: fieldsBash(forms), js: forms.map((f) => jsFieldsOk(f)) };
}
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
/** bash's reading of each form, one run */
function fieldsBash(forms: readonly string[]): boolean[] {
  const out: boolean[] = [];
  const scene: Scene = {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `${forms.map((f) => `lock_gen_fields_shape_ok ${shq(f)} && O="\${O}1" || O="\${O}0"`).join('\n')}\n${R('$O')}`,
  };
  const r = runBashScene(scene, '');
  for (const c of r.result) out.push(c === '1');
  return out;
}
/** the JS's reading of a generation's fields: a JSON object (machine-lock-sync.mjs readGenFields), through a recovery */
function jsFieldsOk(form: string): boolean {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-fault-gaps-fields-'));
  try {
    const root = path.join(base, 'locks');
    const d = path.join(root, 'x.gen', G(1));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'owner'), record(false, { pid: DEAD, token: 'D', g: 1 }));
    fs.writeFileSync(path.join(d, 'fields'), form);
    const was = process.env.CM_VERIFY_LOCK_ROOT;
    process.env.CM_VERIFY_LOCK_ROOT = root;
    try {
      const r = core.recoverIfDead(path.join(root, 'x.lock'), {
        timeoutMs: 0,
        warn: () => {},
      }) as { unknown?: { point: string } };
      return r.unknown?.point !== 'gen-fields-read';
    } finally {
      if (was === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
      else process.env.CM_VERIFY_LOCK_ROOT = was;
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/**
 * The gc's raw rm of one arm made to fail (a function named rm in the scene's shell, before the product's: the
 * removal of that path answers 1, every other is the machine's) — an acquisition over a chain whose g1 ended and an
 * old tmp of another writer: it takes g2, and the gc removes g1 and the tmp.
 */
export function gcScene(arm: string): Scene {
  const fails = arm === 'generation' ? `/${G(1)}` : arm === 'tmp' ? '.gen.tmp/' : '(none)';
  const ended = (root: string, n: number): void => {
    const d = path.join(root, 'x.gen', G(n));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'owner'), record(false, { pid: DEAD, token: `D${n}`, g: n }));
    fs.writeFileSync(path.join(d, 'end'), `released D${n}\n`);
  };
  return {
    load: 'core',
    tokens: ['D1', 'D2', 'D'],
    prepare: (root) => {
      ended(root, 1);
      ended(root, 2);
      fs.mkdirSync(path.join(root, 'x.gen.tmp'), { recursive: true });
      fs.writeFileSync(path.join(root, 'x.gen.tmp', 'D2.g2.owner.0'), '{}');
      fs.utimesSync(path.join(root, 'x.gen.tmp', 'D2.g2.owner.0'), new Date(0), new Date(0));
    },
    bash: `rm() { case "$*" in *${shq(fails)}*) return 1;; esac; command rm "$@"; }\nfault_on; lock_acquire x 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
    release: 'lock_cleanup_on_exit',
  };
}

/** A live process of the row's own (a sleep that leads its group), stopped by `stop`. */
export function liveProcess(): { pid: number; stop: () => void } {
  const c = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  c.unref();
  const pid = c.pid as number;
  return {
    pid,
    stop: () => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // gone already
      }
    },
  };
}

/** The disk each LOCK_HELD_BY arm is drawn from (a live holder L), and the fault an `unknown` arm is drawn by. */
export function heldByPrepare(
  arm: string,
  live: number,
  other: number,
): {
  prepare: (root: string) => void;
  spec: string;
  js?: { point: string; code: string };
  kv?: boolean;
} {
  const now = Date.now();
  const genOwner = (root: string, o: Record<string, unknown> | null): void => {
    const d = path.join(root, 'x.gen', G(1));
    fs.mkdirSync(d, { recursive: true });
    if (o) fs.writeFileSync(path.join(d, 'owner'), record(false, { ...o, g: 1 }));
  };
  const beacon = (root: string, text: string, name = 'x.lock'): void => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'owner'), text);
  };
  const L = { pid: live, token: 'L', acquiredAt: now };
  switch (arm) {
    case 'owner':
      return {
        prepare: (root) => (genOwner(root, L), beacon(root, record(false, { ...L, g: 1 }))),
        spec: '',
      };
    case 'pgid':
      return {
        prepare: (root) => (genOwner(root, { ...L, pgid: live }), beacon(root, record(false, { ...L, pgid: live, g: 1 }))),
        spec: '',
      };
    case 'seen':
      // a shell of the key=value codec (machine-lock.sh's) meets a <lock> of another live process S written in it,
      // with no generation (a writer before #4559): no token by the JSON field reader, the poll's one read names it
      return {
        prepare: (root) => beacon(root, record(true, { pid: other, token: 'S' })),
        spec: '',
        kv: true,
      };
    case 'gen-holder':
      return { prepare: (root) => genOwner(root, L), spec: '' };
    case 'ticket':
    case 'ticket-unreadable':
      return {
        prepare: (root) => {
          fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true });
          const t =
            arm === 'ticket'
              ? JSON.stringify({
                  token: 'Q',
                  host: HOST,
                  pid: live,
                  createdAt: now,
                  deadline: now + 600_000,
                })
              : 'not a ticket';
          fs.writeFileSync(path.join(root, 'x.queue', '000000000001'), t);
        },
        spec: '',
      };
    case 'gone-pending':
      // a lock moved aside whose record could not be read (lock_settle_gone: pending, "<aside> unreadable")
      return {
        prepare: (root) => beacon(root, record(false, L), 'x.lock.gone-L-1'),
        spec: 'gone-owner#1=EIO',
        js: { point: 'gone-owner', code: 'EIO' },
      };
    case 'gen-pending':
      return { prepare: (root) => genOwner(root, null), spec: '' };
    case 'unknown':
      return {
        prepare: () => {},
        spec: 'list-queue#1=EIO',
        js: { point: 'list-queue', code: 'EIO' },
      };
    default:
      throw new Error(`no disk for the LOCK_HELD_BY arm ${arm}`);
  }
}
/** bash's LOCK_HELD_BY (lock_acquire_path, budget 0) and the JS's heldBy on the same disk. */
export function heldByRun(arm: string, live: number, other: number): { bash: string; js: string | null; run: Run } {
  const p = heldByPrepare(arm, live, other);
  const scene: Scene = {
    load: p.kv ? 'ml' : 'core',
    tokens: ['L', 'Q', 'S'],
    prepare: p.prepare,
    bash: `${p.kv ? 'machine_lock_use_kv_codec; ' : ''}fault_on; lock_acquire_path "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0; ${R('$LOCK_HELD_BY')}`,
  };
  const run = runBashScene(scene, p.spec);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-bash-fault-gaps-held-'));
  let js: string | null = null;
  try {
    const root = path.join(base, 'locks');
    fs.mkdirSync(root, { recursive: true });
    p.prepare(root);
    let n = 0;
    const fault = (point: string): string | undefined => (p.js && point === p.js.point && ++n === 1 ? p.js.code : undefined);
    const was = process.env.CM_VERIFY_LOCK_ROOT;
    process.env.CM_VERIFY_LOCK_ROOT = root;
    try {
      const r = core.acquireMachineLockSync('x', {
        root,
        timeoutMs: 0,
        pollMs: 10,
        warn: () => {},
        hooks: { fault },
        ...(p.kv ? { ownerCodec: loadKvCodec(REPO) } : {}),
      }) as { acquired: boolean; heldBy: string | null; release: () => string };
      js = r.heldBy;
      if (r.acquired) r.release();
    } finally {
      if (was === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
      else process.env.CM_VERIFY_LOCK_ROOT = was;
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  return { bash: run.result, js, run };
}

/** product_lock_kind's arguments and the supervisor.lock it is called over, per kind (lib.sh's precedence). */
export const KIND_SCENES: Readonly<
  Record<
    string,
    {
      args: [string, string, string];
      owner?: (host: string) => string;
      tmp?: boolean;
    }
  >
> = {
  eperm: {
    args: ['machine-lock-unknown point=pid path=1 errno=EPERM', '', ''],
  },
  unk: {
    args: ['machine-lock-unknown point=list-queue path=/q errno=EIO', '', ''],
  },
  queue: { args: ['', '/q/000000000001', ''] },
  corrupt: { args: ['', '', ''], owner: () => 'label=x\n' },
  tmp: { args: ['', '', ''], tmp: true },
  host: {
    args: ['', '', ''],
    owner: () => 'pid=1\nhost=elsewhere.example\ntoken=T\n',
  },
  aside: { args: ['', '', '/s/supervisor.lock.gone-T-1'] },
  rec: {
    args: ['', '', ''],
    owner: (host) => `pid=1\nhost=${host}\ntoken=T\nlabel=sv\n`,
  },
  taking: { args: ['', '', ''] },
};
/** Every kind's PRODUCT_LOCK_KIND, one bash run (lib.sh loaded; the supervisor.lock made anew per kind). */
export function kindRun(kinds: readonly string[]): string[] {
  const body = kinds
    .map((k) => {
      const s = KIND_SCENES[k];
      const own = s.owner ? `printf '%s' ${shq(s.owner('HOSTX'))} | sed "s/HOSTX/$LOCK_HOST/" > "$D/owner"; ` : '';
      const tmp = s.tmp ? ': > "$D/owner.tmp.1"; ' : '';
      return `rm -rf "$D"; mkdir -p "$D"; ${own}${tmp}PRODUCT_LOCK_KIND=""; product_lock_kind ${s.args.map(shq).join(' ')}; O="$O $PRODUCT_LOCK_KIND"`;
    })
    .join('\n');
  const r = runBashScene(
    {
      load: 'lib',
      lock: 'supervisor.lock',
      tokens: [],
      prepare: () => {},
      bash: `product_lock_setup; D=$(product_lock_dir); O=""\n${body}\nrm -rf "$D"; ${R('$O')}`,
    },
    '',
  );
  return r.result.trim().split(/\s+/);
}
