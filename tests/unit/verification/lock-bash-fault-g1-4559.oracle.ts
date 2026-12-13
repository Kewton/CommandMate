/**
 * #4559 PR-3c-3 (G1) — the oracle of lock-bash-fault-g1-4559.test.ts: what the G1 check must answer, and the points
 * each entry reaches in the code, read on its own — never through the fault table's enumerator
 * (lock-bash-fault-enum-4559.ts) nor through its rows: this file imports nothing (node's own modules aside).
 *
 * The static points (I-G1a's left side): bash itself loads each of the four loaders as a scene does (verify-run.sh's lock
 * section cut by sed, machine-lock.sh + machine_lock_load, run-lock.sh, lib.sh) in a private directory, and prints every
 * function as it is bound after the load (`declare -f`: comments dropped, overrides and `eval`-made copies already
 * applied by bash, not by a reading of the text). From an entry, the functions it names are followed (a word that is a
 * function's name); a point is the literal word after an observer (`lock_obs_*`, `lock_rmdir_errno`,
 * `lock_test_obs_fault`, `lock_gone_candidates`); an observer given `"$N"` by a function that is not an observer takes
 * the N-th literal word of that function's callers among the functions followed.
 *
 * The verdict (I-G1a, I-G1b, I-G1c and the scenes): per entry, what the G1 check names — by kind and entry, the points
 * left out (each failure kind is a row of the table, the points named in the test's own controls).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ------------------------------------------------------------------------------------------- the static points

export type G1Load = 'core' | 'ml' | 'rl' | 'lib';
/** how a scene's bash loads each (as the scenes do; written here again, not imported) */
const LOADERS: Readonly<Record<G1Load, string>> = {
  core: `eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$G1_REPO/.claude/skills/cmate-verify/scripts/verify-run.sh")"`,
  ml: '. "$G1_REPO/scripts/lib/machine-lock.sh" || exit 90; machine_lock_load || exit 91',
  rl: '. "$G1_REPO/scripts/uat/run-lock.sh" || exit 90',
  lib: '. "$G1_REPO/scripts/agent-health/product/lib.sh" || exit 90',
};
/** an observer: it is given the point (its own `"$1"` passes the point on) */
const OBSERVER = /^(?:lock_obs_[a-z0-9_]+|lock_rmdir_errno|lock_test_obs_fault|lock_gone_candidates)$/;
const POINT_AT = /\b(lock_obs_[a-z0-9_]+|lock_rmdir_errno|lock_test_obs_fault|lock_gone_candidates)[ \t]+([a-z][a-z0-9-]*)(?![A-Za-z0-9_-])/g;
const POINT_ARG = /\b(lock_obs_[a-z0-9_]+|lock_rmdir_errno|lock_test_obs_fault|lock_gone_candidates)[ \t]+"?\$([0-9])/g;
const WORD = /[A-Za-z_][A-Za-z0-9_]*/g;

/** The functions bound after `load`, each with its text (bash's `declare -f`). */
export function boundFunctions(repo: string, load: G1Load): Map<string, string> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-g1-oracle-'));
  try {
    const root = path.join(base, 'locks');
    for (const d of [root, path.join(base, 'home'), path.join(base, 'tmp')]) fs.mkdirSync(d, { recursive: true });
    const r = spawnSync('/bin/bash', ['-c', `${LOADERS[load]}\ndeclare -f`], {
      env: {
        NODE_ENV: 'test',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: path.join(base, 'home'),
        TMPDIR: path.join(base, 'tmp'),
        LANG: 'C',
        G1_REPO: repo,
        CM_VERIFY_LOCK_ROOT: root,
        CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
        PRODUCT_BASE: root,
      },
      encoding: 'utf8',
      cwd: base,
      timeout: 60_000,
    });
    if (r.status !== 0) throw new Error(`the oracle's load ${load} failed (${r.status}): ${r.stderr}`);
    const out = new Map<string, string>();
    let name = '';
    let lines: string[] = [];
    for (const l of r.stdout.split('\n')) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*) \(\) $/.exec(l);
      if (m) {
        if (name) out.set(name, lines.join('\n'));
        name = m[1];
        lines = [];
      } else lines.push(l);
    }
    if (name) out.set(name, lines.join('\n'));
    return out;
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const boundCache = new Map<string, Map<string, string>>();
/** The points `entry` reaches in the code under `load` (sorted). */
export function staticPoints(repo: string, load: G1Load, entry: string, fns?: Map<string, string>): string[] {
  const key = `${repo}|${load}`;
  if (!fns && !boundCache.has(key)) boundCache.set(key, boundFunctions(repo, load));
  const bound = fns ?? (boundCache.get(key) as Map<string, string>);
  if (!bound.has(entry)) throw new Error(`the oracle: ${entry} is not bound under ${load}`);
  const seen = new Set<string>([entry]);
  const todo = [entry];
  while (todo.length) {
    const f = todo.pop() as string;
    for (const w of bound.get(f)?.match(WORD) ?? [])
      if (bound.has(w) && !seen.has(w)) {
        seen.add(w);
        todo.push(w);
      }
  }
  const points = new Set<string>();
  for (const f of seen) {
    const text = bound.get(f) as string;
    for (const m of text.matchAll(POINT_AT)) points.add(m[2]);
    if (OBSERVER.test(f)) continue;
    for (const m of text.matchAll(POINT_ARG)) {
      const n = Number(m[2]);
      const call = new RegExp(`(?:^|[^A-Za-z0-9_])${f}((?:[ \\t]+(?:"[^"]*"|'[^']*'|[^\\s;|&)]+))+)`, 'gm');
      for (const g of seen)
        for (const c of (bound.get(g) as string).matchAll(call)) {
          const arg = (c[1].match(/"[^"]*"|'[^']*'|[^\s;|&)]+/g) ?? [])[n - 1]?.replace(/^["']+|["']+$/g, '');
          if (arg && /^[a-z][a-z0-9-]*$/.test(arg)) points.add(arg);
        }
    }
  }
  return [...points].sort();
}

// ------------------------------------------------------------------------------------------- the verdict

/** The failure kinds of the G1 check, by the invariant each holds. */
export const G1_KINDS = {
  /** I-G1a: a static point neither reached by a scene of the entry nor in UNREACHED */
  more: 'more unreached',
  /** I-G1c: a pair of UNREACHED that is not a static point of its entry (a pair made up) */
  notStatic: 'not a static point',
  /** I-G1b: a pair of UNREACHED without its reason */
  noReason: 'no reason',
  /** I-G1c: a pair of UNREACHED a scene reaches now (take it out) */
  takeOut: 'take out',
  /** I-G1b: a reason that names an entry of the table whose scenes do not reach the point */
  wrongEntry: "the reason's entry does not reach it",
  /** the scenes: one that reaches no point the entry's other scenes do not (taken out, nothing changes) */
  idle: 'a scene that adds nothing',
} as const;

/** The table's mutations: none, and one per negative control of the decision (each made red by its kind). */
export const MUTATIONS = ['none', 'scene-dropped', 'fake-point', 'reason-erased', 'reached-kept'] as const;
export type Mutation = (typeof MUTATIONS)[number];

/**
 * What the G1 check answers for (entry, mutation): its kinds with the entry, sorted.
 *   none            nothing (the table as it is holds I-G1a/b/c)
 *   scene-dropped   the entry's last scene taken out: what only it reached is unreached (a scene that adds nothing
 *                   is itself red, so every scene's drop is seen)
 *   fake-point      a point the code does not have added to UNREACHED (with a reason)
 *   reason-erased   the reason of the entry's first UNREACHED pair emptied — an entry whose every point is reached
 *                   has no pair to erase (REACHED_ALL): nothing
 *   reached-kept    the entry's first reached point added to UNREACHED (with a reason)
 */
export function g1Oracle(entry: string, mutation: Mutation): string[] {
  switch (mutation) {
    case 'none':
      return [];
    case 'scene-dropped':
      return [`${G1_KINDS.more}: ${entry}`];
    case 'fake-point':
      return [`${G1_KINDS.notStatic}: ${entry}`];
    case 'reason-erased':
      return REACHED_ALL.includes(entry) ? [] : [`${G1_KINDS.noReason}: ${entry}`];
    case 'reached-kept':
      return [`${G1_KINDS.takeOut}: ${entry}`];
  }
}
export const g1TableOracle = (row: Readonly<Record<string, unknown>>): string[] => g1Oracle(row.entry as string, row.mutation as Mutation);

/** The entries of the fault table (the scened ones), by hand. */
export const G1_ENTRIES = [
  'lock_acquire',
  'lock_acquire_path',
  'lock_child_wait',
  'lock_cleanup_on_exit',
  'lock_collect_garbage',
  'lock_drain_group',
  'lock_hand_off',
  'lock_process_undrained',
  'lock_reclaim_gone',
  'lock_recover_judged',
  'lock_recover_only',
  'lock_release',
  'lock_release_as_head',
  'lock_release_held',
  'lock_release_own_gone',
  'lock_stop_gate',
  'lock_take_ticket',
  'lock_ticket_retirable',
  'lock_wait_head',
  'product_lock_acquire',
  'product_lock_recover_only',
  'product_lock_release',
  'run_lock_acquire',
  'run_lock_release',
  'run_lock_release_as_head',
  'run_lock_set_pid',
] as const;

/** The entries whose every static point a scene of theirs reaches (UNREACHED has none of theirs). */
export const REACHED_ALL: readonly string[] = ['lock_child_wait', 'lock_collect_garbage', 'lock_reclaim_gone', 'lock_take_ticket'];

/** I-G1d: the normal table's rows (tableRows('ends')): the scenes add none. */
export const NORMAL_ROWS = 815;
/** I-G1d: the scenes added to the entries' own (the disk states), over every entry. */
export const SCENE_COUNT = 57;
