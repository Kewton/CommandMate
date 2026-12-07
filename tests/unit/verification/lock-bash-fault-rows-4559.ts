/**
 * #4559 PR-3b (redirect 5 §1-2, 7): the shared generator of the bash fault tables — the normal table
 * (lock-bash-fault-table-4559.test.ts: k = 1 and the last k) and the heavy one (lock-bash-fault-table-full-4559.test.ts:
 * every k). One scene per entry (the only hand-written part), a discovery run that counts the reaches (`<point>#0=EIO`
 * turns the per-point counting on and never fires), then one row per (entry, point, k, value). Each row runs the bash
 * entry and — for an entry of ENTRY_MAP — the sync JS core on a copy of the same scene with the same (point, k, errno),
 * and compares the answers (result, the unknown named, the disk's change). Temporary roots only (os.tmpdir()).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as lockSync from '../../../scripts/orchestrate/machine-lock-sync.mjs';
import { enumerate, type Enumeration, type EntryRow } from './lock-bash-fault-enum-4559';
import { independentValues } from './lock-bash-fault-values-4559';

export const REPO = path.resolve(__dirname, '../../..');
const VR = path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh');
const HOST = os.hostname();
/** a pid past any pid_max: dead for kill -0 (bash) and process.kill (JS) */
export const DEAD = 2147480001;
const core = lockSync as unknown as Record<string, (...a: unknown[]) => unknown>;

// ------------------------------------------------------------------------------------------- the answer

export interface Answer {
  result: string;
  /** `<point> <errno>` (the errno through bash's vocabulary), or null */
  unknown: string | null;
  /** the disk's change, as names */
  disk: string[];
  /** the JS threw (#4288's form at the <lock>'s stage, read as not acquired by `jsThrown`) */
  thrown?: boolean;
}

/** bash names an injected errno through lock_errno_text: a name without a text arm there is EUNKNOWN (#4288's vocabulary). */
export const BASH_TEXT_ERRNOS: Set<string> = (() => {
  const src = fs.readFileSync(VR, 'utf8');
  const body = /\nlock_errno_text\(\) \{[^\n]*\n([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
  return new Set([...body.matchAll(/^\s+(E[A-Z]+)\)/gm)].map((m) => m[1]));
})();
export const bashErrno = (code: string): string => (BASH_TEXT_ERRNOS.has(code) ? code : 'EUNKNOWN');

interface DiskState {
  gens: Map<string, string>;
  lock: string;
}
function diskState(root: string, known: Set<string>): DiskState {
  const gens = new Map<string, string>();
  const token = (file: string): string => {
    try {
      const t = fs.readFileSync(file, 'utf8');
      const m = /"token":"([^"]*)"/.exec(t) ?? /^token=(.*)$/m.exec(t);
      if (!m) return 'unreadable';
      return known.has(m[1]) ? m[1] : 'caller';
    } catch {
      return 'none';
    }
  };
  const chains: string[] = [];
  const walk = (d: string): void => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) if (e.isDirectory() && e.name.endsWith('.gen')) chains.push(path.join(d, e.name));
  };
  walk(root);
  walk(path.join(root, 'by-path'));
  for (const c of chains) {
    for (const g of fs.readdirSync(c).filter((n) => /^g\d{12}$/.test(n))) {
      let end = 'open';
      try {
        end = fs.readFileSync(path.join(c, g, 'end'), 'utf8').trim().split(/\s+/)[0] || 'end';
      } catch {
        end = 'open';
      }
      gens.set(`${path.basename(c)}/${g}`, `${token(path.join(c, g, 'owner'))} ${end}`);
    }
  }
  return { gens, lock: token(path.join(root, 'x.lock', 'owner')) };
}
function changes(pre: DiskState, now: DiskState): string[] {
  const out = new Set<string>();
  for (const [g, v] of now.gens) if (pre.gens.get(g) !== v) out.add(`${g.split('/')[1]} ${pre.gens.get(g) ?? 'new'} -> ${v}`);
  for (const g of pre.gens.keys()) if (!now.gens.has(g)) out.add(`${g.split('/')[1]} gone`);
  if (pre.lock !== now.lock) out.add(`lock ${pre.lock} -> ${now.lock}`);
  return [...out].sort();
}

/**
 * The unknown named by bash and by the JS are the same: one point, and one errno — or bash's EUNKNOWN for a name its
 * vocabulary has no text for (the seam reads an injected name back through lock_errno_text; #4288's 14 names).
 */
export function sameUnknown(bash: string | null, js: string | null): boolean {
  if (bash === js) return true;
  if (!bash || !js) return false;
  const [bp, be] = bash.split(' ');
  const [jp, je] = js.split(' ');
  return bp === jp && be === 'EUNKNOWN' && !BASH_TEXT_ERRNOS.has(je);
}
/**
 * §2's mapping, permanent rows (redirect 12 (1), the PM's disposition of redirect 10's divergence 1): where the JS throws
 * at the <lock>'s stage of an acquisition (#4288's known form, `jsThrown`), the generation it gave up ends `withdrawn`
 * in the JS and `released` in bash — both by design, and no reader tells the two words apart (both read `end`'s
 * presence only). Only this pair, only in this direction, only for these entries: never a general rewording.
 */
export const END_WORD_MAP: ReadonlyArray<{ entries: readonly string[]; bash: string; js: string; sources: { bash: string; js: string } }> = [
  {
    entries: ['lock_acquire', 'lock_acquire_path'],
    bash: 'released',
    js: 'withdrawn',
    sources: {
      bash: 'verify-run.sh:3221 `lock_gen_give_up released` (design machine-lock-generation-4559 §6.1: the beacon wait past its deadline ends the generation `released`)',
      js: 'machine-lock-sync.mjs:1979 `giveUpGen(\'withdrawn\')` (design :77: an exception or an abort — the procedure\'s `finally` writes `withdrawn`)',
    },
  },
];

/** The JS disk's change read through END_WORD_MAP: only when the row's entry is listed and the JS threw. */
export function mappedJsDisk(entry: string | undefined, j: Answer): string[] {
  const m = entry === undefined || !j.thrown ? undefined : END_WORD_MAP.find((x) => x.entries.includes(entry));
  if (!m) return j.disk;
  return j.disk.map((d) => (d.endsWith(` ${m.js}`) && / new -> caller /.test(d) ? `${d.slice(0, -m.js.length)}${m.bash}` : d));
}

export const sameAnswer = (b: Answer, j: Answer, entry?: string): boolean =>
  b.result === j.result && sameUnknown(b.unknown, j.unknown) && JSON.stringify(b.disk) === JSON.stringify(mappedJsDisk(entry, j));

// ------------------------------------------------------------------------------------------- the scenes

export interface Scene {
  /** the scene's tokens (anything else on disk is the caller's) */
  tokens: string[];
  prepare: (root: string) => void;
  /** the bash, after the lock section is loaded; prints R=<result> (U=<LOCK_UNKNOWN> is added) */
  bash: string;
  /** the JS counterpart (ENTRY_MAP), on its own copy */
  js?: (root: string, fault: (point: string) => string | undefined, warn: (line: string) => void) => { result: string; unknown: string | null; thrown?: boolean };
}

const gen = (root: string, n: number, owner: Record<string, unknown> | null, end?: string): void => {
  const d = path.join(root, 'x.gen', `g${String(n).padStart(12, '0')}`);
  fs.mkdirSync(d, { recursive: true });
  if (owner) fs.writeFileSync(path.join(d, 'owner'), JSON.stringify({ host: HOST, acquiredAt: 0, v: 1, g: n, ...owner }));
  if (end) fs.writeFileSync(path.join(d, 'end'), `${end}\n`);
};
const beacon = (root: string, owner: Record<string, unknown>): void => {
  fs.mkdirSync(path.join(root, 'x.lock'), { recursive: true });
  fs.writeFileSync(path.join(root, 'x.lock', 'owner'), JSON.stringify({ host: HOST, acquiredAt: 0, v: 1, ...owner }));
};
const deadHolder = (root: string): void => {
  gen(root, 1, { pid: DEAD, token: 'D' });
  beacon(root, { pid: DEAD, token: 'D', g: 1 });
};
const jsAnswer = (r: { acquired?: boolean; result?: string; unknown?: { point: string; code: string } }): { result: string; unknown: string | null } => ({
  result: r.result ?? (r.acquired ? 'acquired' : 'not acquired'),
  unknown: r.unknown ? `${r.unknown.point} ${r.unknown.code}` : null,
});
const UNKNOWN_LINE = /machine-lock-unknown point=([a-z0-9-]+)[^\n]*? errno=([A-Z]+)/;
/** #4288's known form: the JS throws on the <lock>'s points where bash answers not acquired and names the point. */
const jsThrown = (err: unknown): { result: string; unknown: string | null; thrown: true } => {
  const u = UNKNOWN_LINE.exec((err as Error).message ?? '');
  return { result: 'not acquired', unknown: u ? `${u[1]} ${u[2]}` : `throws ${(err as NodeJS.ErrnoException).code}`, thrown: true };
};
const withRoot = <T>(root: string, f: () => T): T => {
  const was = process.env.CM_VERIFY_LOCK_ROOT;
  process.env.CM_VERIFY_LOCK_ROOT = root;
  try {
    return f();
  } finally {
    if (was === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
    else process.env.CM_VERIFY_LOCK_ROOT = was;
  }
};
const jsAcquire =
  (opts: Record<string, unknown> = {}) =>
  (root: string, fault: (p: string) => string | undefined, warn: (line: string) => void): { result: string; unknown: string | null; thrown?: boolean } =>
    withRoot(root, () => {
      try {
        const r = core.acquireMachineLockSync('x', { root, timeoutMs: 0, pollMs: 10, warn, hooks: { fault }, ...opts }) as { acquired: boolean; release?: () => void; unknown?: { point: string; code: string } };
        return jsAnswer(r);
      } catch (err) {
        return jsThrown(err);
      }
    });

export const BASH_SCENARIOS: Record<string, Scene> = {
  lock_acquire: { tokens: [], prepare: () => {}, bash: 'lock_acquire x 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; echo "R=$R"', js: jsAcquire() },
  lock_acquire_path: {
    tokens: [],
    prepare: () => {},
    bash: 'lock_acquire_path "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; echo "R=$R"',
    js: (root, fault, warn) => jsAcquire({ lockPath: path.join(root, 'x.lock') })(root, fault, warn),
  },
  lock_recover_only: {
    tokens: ['D'],
    prepare: deadHolder,
    bash: 'lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0; echo "R=${LRO_RESULT:-rc$?}"',
    js: (root, fault, warn) => withRoot(root, () => jsAnswer(core.recoverIfDead(path.join(root, 'x.lock'), { timeoutMs: 0, warn, hooks: { fault } }) as { result: string })),
  },
  lock_release_as_head: {
    tokens: ['D'],
    prepare: deadHolder,
    bash: 'lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0 D; echo "R=$LRAH_RESULT"',
    js: (root, fault, warn) => withRoot(root, () => jsAnswer(core.releaseAsHead(path.join(root, 'x.lock'), ['D'], { timeoutMs: 0, warn, hooks: { fault } }) as { result: string })),
  },
};

// ------------------------------------------------------------------------------------------- the runs

export interface Run extends Answer {
  reach: Map<string, number>;
  err: string;
}

function freshBase(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lock-bash-fault-${tag}-`));
}

/** One bash run of `scene` with `spec` (CM_VERIFY_TEST_OBS_FAULT). */
export function runBashScene(scene: Scene, spec: string): Run {
  const b = freshBase('b');
  try {
    const root = path.join(b, 'locks');
    const pause = path.join(b, 'pause');
    for (const d of [root, pause, path.join(b, 'home'), path.join(b, 'tmp')]) fs.mkdirSync(d, { recursive: true });
    scene.prepare(root);
    const known = new Set(scene.tokens);
    const pre = diskState(root, known);
    const r = spawnSync('/bin/bash', ['-c', `eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$CM_T_VR")"\n${scene.bash}\necho "U=$LOCK_UNKNOWN"`], {
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(b, 'home'), TMPDIR: path.join(b, 'tmp'), LANG: 'C', CM_VERIFY_LOCK_ROOT: root, CM_VERIFY_TEST_HANDOFF_DIR: pause, CM_T_VR: VR, CM_VERIFY_TEST_OBS_FAULT: spec },
      encoding: 'utf8',
      timeout: 60_000,
    });
    const reach = new Map<string, number>();
    for (const f of fs.readdirSync(pause)) if (f.endsWith('.obs')) reach.set(f.slice(0, -4), fs.readFileSync(path.join(pause, f), 'utf8').split('\n').filter(Boolean).length);
    const result = /^R=(.*)$/m.exec(r.stdout)?.[1] ?? `exit ${r.status}`;
    // the unknown named: the section's LOCK_UNKNOWN, else the first line of stderr that names a point and an errno
    // (D5/D6 name theirs in the deferred / kept lines, as the JS's warn)
    const u = /^U=point=([a-z0-9-]+) path=.* errno=([A-Z]+)$/m.exec(r.stdout) ?? /point=([a-z0-9-]+)[^\n]*? errno=([A-Z]+)/.exec(r.stderr) ?? /unknown: ([a-z0-9-]+) ([A-Z]+)\)/.exec(r.stderr) ?? /unknown:([a-z0-9-]+):([A-Z]+)/.exec(r.stderr);
    return { result, unknown: u ? `${u[1]} ${u[2]}` : null, disk: changes(pre, diskState(root, known)), reach, err: r.stderr };
  } finally {
    fs.rmSync(b, { recursive: true, force: true });
  }
}

/** The JS counterpart on a copy of the scene, the k-th `point` answering `code`. */
export function runJsScene(scene: Scene, plan: { point: string; k: number; code: string } | null): Answer & { reach: Map<string, number>; warned: string[] } {
  const b = freshBase('j');
  try {
    const root = path.join(b, 'locks');
    fs.mkdirSync(root, { recursive: true });
    scene.prepare(root);
    const known = new Set(scene.tokens);
    const pre = diskState(root, known);
    const reach = new Map<string, number>();
    const fault = (point: string): string | undefined => {
      const k = (reach.get(point) ?? 0) + 1;
      reach.set(point, k);
      return plan && plan.point === point && plan.k === k ? plan.code : undefined;
    };
    const warned: string[] = [];
    const a = (scene.js as NonNullable<Scene['js']>)(root, fault, (line) => warned.push(String(line)));
    // the unknown named: the result's, else the first warn line that names a point and an errno (as bash's stderr is read)
    const w = a.unknown ? null : warned.map((l) => UNKNOWN_LINE.exec(l)).find(Boolean);
    return { ...a, unknown: a.unknown ?? (w ? `${w[1]} ${w[2]}` : null), disk: changes(pre, diskState(root, known)), reach, warned };
  } finally {
    fs.rmSync(b, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------------------------- the rows

let enumCache: Enumeration | null = null;
export const ENUM = (): Enumeration => (enumCache ??= enumerate(REPO));

/** The values to inject at a point reached from `row` (R3): the enumerator's ∪ the independent reading, over its sites. */
export function valuesOf(row: EntryRow, point: string): string[] {
  const e = ENUM();
  const sites = row.sites.filter((s) => s[3] === point);
  const ind = independentValues(REPO, sites);
  const v = new Set<string>();
  for (const s of sites) {
    for (const x of e.values.get(s.join('|')) ?? ['EIO']) v.add(x);
    for (const x of ind.get(s.join('|')) ?? []) v.add(x);
  }
  if (v.size === 0) v.add('EIO');
  return [...v].sort();
}

export interface FaultRow {
  entry: string;
  point: string;
  k: number;
  code: string;
}

/** The discovery spec: every point counted, none fired. */
export const discoverySpec = (): string => ENUM().points.map((p) => `${p}#0=EIO`).join(' ');

/** The rows of `entry`: every reached (point, k) — `ks: 'ends'` keeps k = 1 and the last k (the normal table). */
export function rowsOf(entry: string, reach: Map<string, number>, ks: 'ends' | 'all'): FaultRow[] {
  const row = ENUM().rows.find((r) => r.entry === entry);
  if (!row) throw new Error(`no entry ${entry}`);
  const out: FaultRow[] = [];
  for (const [point, n] of [...reach].sort()) {
    const kk = ks === 'all' ? Array.from({ length: n }, (_, i) => i + 1) : [...new Set([1, n])];
    for (const k of kk) for (const code of valuesOf(row, point)) out.push({ entry, point, k, code });
  }
  return out;
}

/**
 * The working-only named divergences from the JS of this tree (redirect 9/10): taken out by the leader's rebase after
 * PR-3a2 is merged; never in the tree that is merged.
 */
export const KNOWN_DIVERGENCE: Array<{ entry: string; when: (r: FaultRow) => boolean; why: string }> = [
  {
    entry: 'lock_release_as_head',
    when: () => false,
    why: 'D5 self: JS releaseAsHead judges the <lock> without the self rule (fixed by PR-3a2)',
  },
  {
    entry: '*',
    when: (r) => r.point === 'list-queue',
    why: 'JS takeTicket lists the queue again and names nothing (before PR-3a2 B, 340a49f1e)',
  },
];
