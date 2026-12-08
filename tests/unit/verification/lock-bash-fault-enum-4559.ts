/**
 * #4559 PR-3b (redirect 5 §1-2, design v4 §1): the enumerator of the bash fault table — the same rules as the leader's
 * `enum-4559-pr3b.py` (v4), moved into the tests. Counted from the code, never by hand:
 *  - the unit is the call site (file, line, function, point); every output is sorted
 *  - the injected points: the regexes of `scanObservationPoints('bash')` on every line, the observers' own included
 *  - seams (`lock_gen_seam <stage>`) are a list of their own (the stop column), not injected
 *  - functions: column-0 definitions, indented ones (ML/RL overrides, the kv codec) and `eval "<f>() $(declare -f …)"`;
 *    calls are followed in two contexts: core (verify-run.sh only) and ml (after ML/RL loaded: an override wins)
 *  - a point that is not literal (`$1`, `$4`) is resolved by the callers' literal in the same position
 *  - entries: column-0 functions (not observers) used outside the four files (scripts/, .claude/skills/) or used by
 *    verify-run.sh outside its lock section
 *  - values (R3): EIO ∪ the errnos the observer's arms name (following the observers it wraps) ∪ the calling function's
 *    errnos ∪ ESRCH/EPERM for kill -0
 * `source` may replace a file's text (the negative controls of §3 (f) / (i)).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const ENUM_FILES = {
  core: '.claude/skills/cmate-verify/scripts/verify-run.sh',
  ml: 'scripts/lib/machine-lock.sh',
  rl: 'scripts/uat/run-lock.sh',
  lib: 'scripts/agent-health/product/lib.sh',
} as const;
const CORE = ENUM_FILES.core;
const base = (f: string): string => f.split('/').pop() as string;

/** (file's base name, line, function, point) */
export type Site = [string, number, string, string];
export interface Def {
  name: string;
  file: string;
  start: number;
  end: number;
  indent: number;
  ctx: 'core' | 'ml';
  aliasOf: string | null;
}
export interface EntryRow {
  entry: string;
  file: string;
  ctx: 'core' | 'ml';
  users: string[];
  reach: string[];
  sites: Site[];
  seams: Site[];
}
export interface Enumeration {
  defs: Def[];
  rows: EntryRow[];
  sites: Site[];
  points: string[];
  seams: string[];
  seamOnly: string[];
  /** (site) → the values to inject there */
  values: Map<string, string[]>;
  dyn: Array<{ fn: string; line: number; op: string; resolved: Array<[string, string, number]>; unresolved: Array<[string, string, number]> }>;
  raw: Array<[string, number, string, string]>;
  loops: Array<[string, number, string, string]>;
  armsByObserver: Record<string, string[]>;
}
export const siteKey = (s: Site): string => s.join('|');

const POINT_PATTERNS = [
  /\block_(?:obs_(?:kill0|list|lstat|owner|mkdir|mv|pgid|create|mtime|link|unlink|stat)|rmdir_errno|test_obs_fault) ([a-z][a-z0-9-]*)\b/g,
  /\block_gone_candidates ([a-z][a-z0-9-]*)\b/g,
  /\block_obs_(?:realpath|hash|mkdir_p|put|text|record) ([a-z][a-z0-9-]*)\b/g,
];
const DYN = /\b(lock_gone_candidates|lock_obs_list|lock_obs_owner)\s+"?\$([0-9])/g;
const SEAM = /\block_gen_seam\s+"?([a-z][a-z0-9-]*)/g;
const RAW: Array<[string, RegExp]> = [
  ['rm', /(?:^|[;&|(\s])rm\s/],
  ['find', /(?:^|[;&|(\s])find\s/],
  ['date', /\bdate\b/],
  ['cat', /(?:^|[;&|(\s=])cat\b/],
  ['tr', /\btr\s/],
  ['test-f', /\[ -[fde] /],
  ['shasum', /\b(?:shasum|sha256sum)\b/],
];
const DEF = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\(\) *\{/;
const EVAL = /eval "([A-Za-z_][A-Za-z0-9_]*)\(\) \$\(declare -f ([A-Za-z_][A-Za-z0-9_]*)/;
const ERR = /\bE[A-Z]{2,}\b/g;
const OBS_NAME = /\b(lock_obs_[a-z0-9_]+|lock_kill0_raw|lock_rmdir_errno|lock_errno_of)\b/g;
const OBS_OF: Record<string, string | null> = { lock_test_obs_fault: null, lock_rmdir_errno: 'lock_rmdir_errno', lock_gone_candidates: 'lock_obs_list' };
const isObserver = (n: string): boolean =>
  n.startsWith('lock_obs_') ||
  ['lock_test_obs_fault', 'lock_kill0_raw', 'lock_rmdir_errno', 'lock_test_pause', 'lock_test_mark', 'lock_test_fault', 'lock_test_drain_note'].includes(n);
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cmp = (a: unknown[], b: unknown[]): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return a.length - b.length;
};
const uniqSorted = <T extends unknown[]>(xs: T[]): T[] => {
  const seen = new Map<string, T>();
  for (const x of xs) seen.set(JSON.stringify(x), x);
  return [...seen.values()].sort(cmp);
};

export function enumerate(repo: string, source: Partial<Record<string, string>> = {}): Enumeration {
  const text = (rel: string): string => source[rel] ?? fs.readFileSync(path.join(repo, rel), 'utf8');
  const cache = new Map<string, { L: string[]; lo: number; hi: number }>();
  const lines = (rel: string): { L: string[]; lo: number; hi: number } => {
    const hit = cache.get(rel);
    if (hit) return hit;
    const L = text(rel).split('\n');
    let lo = 0;
    let hi = L.length;
    if (rel === CORE) {
      lo = L.findIndex((l) => l.startsWith('# --- machine-wide gate lock'));
      hi = L.findIndex((l) => l.startsWith('# --- gate execution'));
    }
    const v = { L, lo, hi };
    cache.set(rel, v);
    return v;
  };
  const defs: Def[] = [];
  for (const [key, rel] of Object.entries(ENUM_FILES)) {
    const { L, lo, hi } = lines(rel);
    for (let i = lo; i < hi; i++) {
      const m = DEF.exec(L[i]);
      if (m) {
        const ind = m[1];
        let j = i + 1;
        while (j < hi && L[j] !== `${ind}}`) j++;
        defs.push({ name: m[2], file: rel, start: i + 1, end: j + 1, indent: ind.length, ctx: key === 'core' ? 'core' : 'ml', aliasOf: null });
      }
      const e = EVAL.exec(L[i]);
      if (e) defs.push({ name: e[1], file: rel, start: i + 1, end: i + 1, indent: -1, ctx: 'ml', aliasOf: e[2] });
    }
  }
  const body = (d: Def): Array<[number, string]> => {
    const { L } = lines(d.file);
    const inner = defs.filter((x) => x.file === d.file && x.start > d.start && x.end <= d.end && x !== d && x.indent >= 0);
    const out: Array<[number, string]> = [];
    for (let k = d.start; k < d.end - 1; k++) {
      if (inner.some((x) => x.start - 1 <= k && k < x.end)) continue;
      out.push([k + 1, L[k]]);
    }
    return out;
  };
  const bind = (name: string, ctx: string): Def | null => {
    const c = defs.filter((d) => d.name === name && d.indent >= 0);
    if (ctx === 'ml') {
      const ov = c.filter((d) => d.indent > 0);
      if (ov.length) return ov[0];
      const al = defs.filter((d) => d.name === name && d.indent < 0);
      if (al.length) return al[0];
    }
    const core = c.filter((d) => d.file === CORE);
    return (core.length ? core : c)[0] ?? null;
  };
  const names = new Set(defs.map((d) => d.name));
  const key = (d: Def): string => `${d.name}|${d.file}|${d.start}`;
  interface Info {
    calls: string[];
    sites: Array<{ point: string; line: number; op: string }>;
    seams: Array<{ seam: string; line: number }>;
    dyn: Array<{ op: string; arg: number; line: number }>;
    raw: Array<{ prim: string; line: number }>;
    loops: Array<{ line: number; kind: string }>;
  }
  const info = new Map<string, Info>();
  for (const d of defs) {
    if (d.indent < 0) {
      info.set(key(d), { calls: [`${bind(d.aliasOf as string, 'core')?.name}@core`], sites: [], seams: [], dyn: [], raw: [], loops: [] });
      continue;
    }
    const calls = new Set<string>();
    const it: Info = { calls: [], sites: [], seams: [], dyn: [], raw: [], loops: [] };
    for (const [ln, line] of body(d)) {
      const s = line.trim();
      if (s.startsWith('#')) continue;
      for (const w of s.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) if (names.has(w) && w !== d.name) calls.add(w);
      for (const p of POINT_PATTERNS) {
        for (const m of s.matchAll(p)) {
          const before = s.slice(0, m.index + m[0].length - m[1].length);
          const op = /.*\b(lock_[a-z0-9_]+)\s+$/.exec(before);
          it.sites.push({ point: m[1], line: ln, op: op ? op[1] : '?' });
        }
      }
      for (const m of s.matchAll(DYN)) it.dyn.push({ op: m[1], arg: Number(m[2]), line: ln });
      for (const m of s.matchAll(SEAM)) it.seams.push({ seam: m[1], line: ln });
      for (const [nm, r] of RAW) {
        if (r.test(s) && !d.name.startsWith('lock_obs_') && !['lock_rmdir_errno', 'lock_test_obs_fault', 'lock_kill0_raw'].includes(d.name)) it.raw.push({ prim: nm, line: ln });
      }
      if (/^(while|until)\b/.test(s)) it.loops.push({ line: ln, kind: 'loop' });
      if (/^(continue|.*;\s*continue)\b/.test(s) || /\bcontinue;?\s*(fi|;;|$)/.test(s)) it.loops.push({ line: ln, kind: 'continue' });
    }
    it.calls = [...calls].sort();
    info.set(key(d), it);
  }
  const callersLiteral = (fname: string, k: number): Array<[string, string, number]> => {
    const lits = new Map<string, [string, string, number]>();
    const re = new RegExp(`\\b${escape(fname)}\\b((?:\\s+(?:"[^"]*"|'[^']*'|[^\\s;|&)]+))+)`);
    for (const d of defs) {
      if (d.indent < 0) continue;
      for (const [ln, line] of body(d)) {
        const s = line.trim();
        if (s.startsWith('#')) continue;
        const m = re.exec(s);
        if (!m || s.startsWith(`${fname}()`)) continue;
        const args = m[1].match(/"[^"]*"|'[^']*'|[^\s;|&)]+/g) ?? [];
        if (args.length >= k) {
          const a = args[k - 1].replace(/^["']+|["']+$/g, '');
          const v: [string, string, number] = /^[a-z][a-z0-9-]*$/.test(a) ? [a, d.name, ln] : [`UNRESOLVED:${a}`, d.name, ln];
          lits.set(JSON.stringify(v), v);
        }
      }
    }
    return [...lits.values()].sort(cmp);
  };
  const dyn: Enumeration['dyn'] = [];
  for (const d of defs) {
    for (const x of info.get(key(d))?.dyn ?? []) {
      const lits = callersLiteral(d.name, x.arg);
      dyn.push({ fn: d.name, line: x.line, op: x.op, resolved: lits.filter((l) => !l[0].startsWith('UNRESOLVED')), unresolved: lits.filter((l) => l[0].startsWith('UNRESOLVED')) });
    }
  }
  const core = lines(CORE);
  const outside = [...core.L.slice(0, core.lo), ...core.L.slice(core.hi)].join('\n');
  const grepCache = new Map<string, string[]>();
  const users = (n: string): string[] => {
    const hit = grepCache.get(n);
    if (hit) return hit;
    let out = '';
    try {
      out = execFileSync('git', ['grep', '-l', '-w', n, '--', 'scripts', '.claude/skills'], { cwd: repo, encoding: 'utf8' });
    } catch {
      out = '';
    }
    const fileSet = new Set<string>(Object.values(ENUM_FILES));
    const v = out
      .split(/\s+/)
      .filter((x) => x && !fileSet.has(x) && !x.startsWith('.claude/skills/cmate-verify/'))
      .sort();
    grepCache.set(n, v);
    return v;
  };
  const entries: Array<[Def, 'core' | 'ml', string[]]> = [];
  for (const d of defs) {
    if (d.indent !== 0 || isObserver(d.name)) continue;
    const u = users(d.name);
    const pub = u.length > 0 || (d.file === CORE && new RegExp(`\\b${escape(d.name)}\\b`).test(outside));
    if (pub) entries.push([d, d.file === CORE ? 'core' : 'ml', u]);
  }
  const closure = (d: Def, ctx: string): Def[] => {
    const seen = new Map<string, Def>([[key(d), d]]);
    const todo = [d];
    while (todo.length) {
      const x = todo.pop() as Def;
      for (const c of info.get(key(x))?.calls ?? []) {
        const [nm, cc] = c.split('@');
        const t = bind(nm, cc || ctx);
        if (t && !seen.has(key(t))) {
          seen.set(key(t), t);
          todo.push(t);
        }
      }
    }
    return [...seen.values()];
  };
  const rows: EntryRow[] = [];
  for (const [d, ctx, u] of entries) {
    const reach = closure(d, ctx);
    let sites: Site[] = uniqSorted(reach.flatMap((x) => (info.get(key(x))?.sites ?? []).map((s) => [base(x.file), s.line, x.name, s.point] as Site)));
    for (const r of dyn) {
      if (reach.some((x) => x.name === r.fn)) {
        sites = uniqSorted([...sites, ...r.resolved.filter((p) => reach.some((x) => x.name === p[1])).map((p) => [base(CORE), r.line, r.fn, p[0]] as Site)]);
      }
    }
    const seams: Site[] = uniqSorted(reach.flatMap((x) => (info.get(key(x))?.seams ?? []).map((s) => [base(x.file), s.line, x.name, s.seam] as Site)));
    rows.push({ entry: d.name, file: d.file, ctx, users: u.slice(0, 6), reach: reach.map((x) => x.name).sort(), sites, seams });
  }
  const errnos = (d: Def): Set<string> => {
    const v = new Set<string>();
    for (const [, l] of body(d)) if (!l.trim().startsWith('#')) for (const e of l.match(ERR) ?? []) v.add(e);
    v.delete('EUNKNOWN');
    return v;
  };
  const obsDef = (op: string): Def | null => {
    const nm = op in OBS_OF ? OBS_OF[op] : op;
    return nm ? bind(nm, 'core') : null;
  };
  const obsErrnos = (o: Def, seen: Set<string> = new Set()): Set<string> => {
    seen.add(o.name);
    const v = errnos(o);
    for (const [, l] of body(o)) {
      if (l.trim().startsWith('#')) continue;
      for (const m of l.matchAll(OBS_NAME)) {
        const nm = m[1];
        if (seen.has(nm) || nm === 'lock_errno_of') continue;
        const t = bind(nm, 'core');
        if (t) for (const e of obsErrnos(t, seen)) v.add(e);
      }
    }
    return v;
  };
  const values = new Map<string, string[]>();
  for (const d of defs) {
    if (d.indent < 0) continue;
    for (const st of info.get(key(d))?.sites ?? []) {
      const o = obsDef(st.op);
      const v = new Set<string>(['EIO', ...errnos(d)]);
      if (o) for (const e of obsErrnos(o)) v.add(e);
      if (st.op === 'lock_obs_kill0' || st.op === 'lock_kill0_raw') ['ESRCH', 'EPERM'].forEach((e) => v.add(e));
      values.set(siteKey([base(d.file), st.line, d.name, st.point]), [...v].sort());
    }
  }
  const sites: Site[] = uniqSorted(defs.filter((d) => d.indent >= 0).flatMap((d) => (info.get(key(d))?.sites ?? []).map((s) => [base(d.file), s.line, d.name, s.point] as Site)));
  const points = [...new Set([...sites.map((s) => s[3]), ...dyn.flatMap((r) => r.resolved.map((p) => p[0]))])].sort();
  const seams = [...new Set(defs.filter((d) => d.indent >= 0).flatMap((d) => (info.get(key(d))?.seams ?? []).map((s) => s.seam)))].sort();
  const armsByObserver: Record<string, string[]> = {};
  for (const d of defs) if (d.indent === 0 && (d.name.startsWith('lock_obs_') || d.name === 'lock_rmdir_errno')) armsByObserver[d.name] = [...obsErrnos(d)].sort();
  return {
    defs,
    rows,
    sites,
    points,
    seams,
    seamOnly: seams.filter((s) => !points.includes(s)),
    values,
    dyn,
    raw: uniqSorted(
      defs.filter((d) => d.indent >= 0).flatMap((d) => (info.get(key(d))?.raw ?? []).map((x) => [base(d.file), x.line, d.name, x.prim] as [string, number, string, string])),
    ),
    loops: uniqSorted(
      defs.filter((d) => d.indent >= 0).flatMap((d) => (info.get(key(d))?.loops ?? []).map((x) => [base(d.file), x.line, d.name, x.kind] as [string, number, string, string])),
    ),
    armsByObserver,
  };
}

export function summary(e: Enumeration): Record<string, number> {
  return {
    defs: e.defs.length,
    overrides: e.defs.filter((d) => d.indent !== 0).length,
    entries: e.rows.length,
    reaching: e.rows.filter((r) => r.sites.length).length,
    points: e.points.length,
    sites: e.sites.length,
    seams: e.seams.length,
    seamOnly: e.seamOnly.length,
    entrySite: e.rows.reduce((n, r) => n + r.sites.length, 0),
    unresolved: e.dyn.filter((r) => r.unresolved.length || !r.resolved.length).length,
    values: [...e.values.values()].reduce((n, v) => n + v.length, 0),
    raw: e.raw.length,
    loops: e.loops.length,
  };
}
