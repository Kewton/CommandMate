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
import { enumerate, ENUM_FILES, type Enumeration, type EntryRow } from './lock-bash-fault-enum-4559';
import { independentValues } from './lock-bash-fault-values-4559';
import { loadKvCodec } from './lock-bash-fault-kv-4559';
import { acquireRunLock } from '../../../src/lib/agent-health/run-lock';
import { afterEach } from 'vitest';
import { liveGroup, reapStarted } from './lock-bash-generation-bench-4559';
import { HOST } from './lock-env-axes-4559-harness';

export const REPO = path.resolve(__dirname, '../../..');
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
  /** the JS's / TS's refusal text, where a row's rule reads it (ROW_RULES form-4288) */
  text?: string;
}

/** verify-run.sh's LOCK_ERRNOS (#4288 PR1a, c3387cbe7): the names bash's vocabulary carries — each named as itself. */
export const lockErrnosOf = (src: string): Set<string> => new Set((/^LOCK_ERRNOS="([^"]*)"/m.exec(src)?.[1] ?? '').split(/\s+/).filter(Boolean));
export const LOCK_ERRNOS: Set<string> = lockErrnosOf(fs.readFileSync(path.join(REPO, '.claude/skills/cmate-verify/scripts/verify-run.sh'), 'utf8'));
/**
 * The LOCK_ERRNOS names (but EUNKNOWN) that lock_errno_text has no text for or lock_errno_of does not read back
 * (redirect 20: EINVAL and EROFS were named EUNKNOWN through the seam). Empty in a sound tree.
 */
export function errnoArmsMissing(src: string): string[] {
  const fn = (name: string): string => new RegExp(`\\n(${name}\\(\\) \\{[^\\n]*\\n[\\s\\S]*?\\n\\})`).exec(src)?.[1] ?? '';
  const names = [...lockErrnosOf(src)].filter((e) => e !== 'EUNKNOWN');
  // the two functions of this text, run by bash: the text of each name, and the name lock_errno_of reads it back as
  const r = spawnSync(
    'bash',
    ['-c', `${fn('lock_errno_text')}\n${fn('lock_errno_of')}\nfor e in "$@"; do t=$(lock_errno_text "$e"); printf '%s %s\\n' "$e" "$(lock_errno_of "$t")"; done`, 'x', ...names],
    {
      encoding: 'utf8',
    },
  );
  const back = new Map(
    r.stdout
      .trim()
      .split('\n')
      .map((l) => l.split(' ') as [string, string]),
  );
  const texts = new Set([...(/\nlock_errno_text\(\) \{[^\n]*\n([\s\S]*?)\n\}/.exec(src)?.[1] ?? '').matchAll(/^\s+(E[A-Z]+)\)/gm)].map((m) => m[1]));
  const out: string[] = [];
  for (const e of names) {
    if (!texts.has(e)) out.push(`${e}: no text`);
    else if (back.get(e) !== e) out.push(`${e}: read back as ${back.get(e) ?? '?'}`);
  }
  return out.sort();
}
/**
 * The name bash gives an injected errno: itself for a LOCK_ERRNOS name (strict — redirect 20), EUNKNOWN only for a name
 * outside bash's vocabulary (ESTALE and the like: #4288's ruling §2, a tool's mapping).
 */
export const bashErrno = (code: string): string => (LOCK_ERRNOS.has(code) ? code : 'EUNKNOWN');

/**
 * The disk as the rows compare it: each generation's owner token and end, the <lock>'s owner, the moved-aside records —
 * and (redirect 25 (1)) every other entry under the run's base and every field of every file there (`fields`): the
 * tickets (name, done, token …), the hand-off's go / ack, the owners' every field. Nothing is chosen by hand: the walk
 * takes all of the base but the test seam's own files (SEAM), and `observedKeys` says what it took (the coverage test
 * compares it with every path the run touched, `rawState`).
 */
interface DiskState {
  gens: Map<string, string>;
  lock: string;
  gone: string[];
  /** dot entries (temporaries) under the root, relative */
  tmps: Set<string>;
  /** redirect 25 (1): `<path>` → dir | file, `<path>#<field>` → its raw value, for every entry but the summarized ones */
  fields: Map<string, string>;
  /** the raw paths the state took (its fields', the summarized ones', the temporaries') — relative to the base */
  observed: Set<string>;
  /** the lock's base name (x, supervisor): written `<name>` in the field keys */
  name: string;
  /** redirect 27 (4): the dot entries (temporaries) by their key, with their content — a change or a removal of one there before is seen */
  dots: Map<string, string>;
}
/** The test seam's own files under a run's base (written by the harness and lock_test_obs_fault, not by an entry). */
export const SEAM = /^(pause|spec|armed)(\/|$)/;
/** Every path under `base` with its content (files) or `dir`, the seam's excepted: what a run can touch. */
export function rawState(base: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string, rel: string): void => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (SEAM.test(r)) continue;
      if (e.isDirectory()) {
        out.set(r, 'dir');
        walk(path.join(d, e.name), r);
      } else {
        let t = '';
        try {
          t = fs.readFileSync(path.join(d, e.name), 'utf8');
        } catch {
          t = '<unreadable>';
        }
        out.set(r, `file:${t}`);
      }
    }
  };
  walk(base, '');
  return out;
}
/** The fields of a file's text: a JSON object's keys, `k=v` lines, else the text. */
function fieldsOf(t: string): Array<[string, string]> {
  const s = t.trim();
  try {
    const o = JSON.parse(s) as unknown;
    if (o && typeof o === 'object' && !Array.isArray(o)) return Object.entries(o as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]);
  } catch {
    /* not JSON */
  }
  const lines = s.split('\n').filter(Boolean);
  if (lines.length && lines.every((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l))) return lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]);
  return [['text', s]];
}
/** The field-state walk (redirect 25 (1)): `exclude` is for the coverage test's negative control only. */
function fieldState(base: string, root: string, lockName: string, exclude?: RegExp): { fields: Map<string, string>; observed: Set<string>; dots: Map<string, string> } {
  const fields = new Map<string, string>();
  const dots = new Map<string, string>();
  const observed = new Set<string>();
  const rootRel = path.relative(base, root);
  const lockRel = path.join(rootRel, lockName);
  const name = path.basename(lockName).replace(/\.lock$/, '');
  const asideIdx = new Map<string, number>();
  const keyOf = (rel: string): string =>
    rel
      .split('/')
      .map((seg) => {
        let x = seg === name || seg.startsWith(`${name}.`) ? `<name>${seg.slice(name.length)}` : seg;
        x = x.replace(/\.gone-.*$/, (m) => {
          const k = `${rel.split('/').slice(0, -1).join('/')}|${m}`;
          if (!asideIdx.has(k)) asideIdx.set(k, asideIdx.size + 1);
          return '.gone-*';
        });
        // a token in a name (the JS's UUID, bash's <pid>-<s>-<rand>) is the caller's; a temporary's serial is any serial
        x = x.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'caller').replace(/\d+-\d+-\d+/g, 'caller');
        return rel.includes('.gen.tmp/') ? x.replace(/\.\d+$/, '.<n>') : x;
      })
      .join('/');
  for (const [rel, v] of [...rawState(base)].sort()) {
    if (exclude?.test(rel)) continue;
    const segs = rel.split('/');
    // the temporaries (dot entries) are observed by `tmps` (tmpLeft, R2)
    if (segs.some((x) => x.startsWith('.'))) {
      observed.add(rel);
      dots.set(keyOf(rel), v);
      continue;
    }
    // a generation's end is summarized by its line (`g… <owner> <end>`)
    if (/\.gen\/g\d{12}\/end$/.test(rel)) {
      observed.add(rel);
      continue;
    }
    observed.add(rel);
    const k = keyOf(rel);
    fields.set(k, v === 'dir' ? 'dir' : 'file');
    if (v === 'dir') continue;
    // the owner's token of a generation, the <lock> and a moved-aside record is summarized by its line
    const summarized = /\.gen\/g\d{12}\/owner$/.test(rel) || rel === `${lockRel}/owner` || /\.gone-[^/]*\/owner$/.test(rel);
    for (const [f, x] of fieldsOf(v.slice('file:'.length))) if (!(summarized && f === 'token')) fields.set(`${k}#${f}`, x);
  }
  return { fields, observed, dots };
}
/**
 * Redirect 27 (4): the dot entries there before the run that it removed or changed (`tmpLeft` reports the new ones) —
 * `<key>: dot -> none` or `<key>: dot -> changed`.
 */
export function dotChanges(pre: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of pre)
    if (!now.has(k)) out.push(`${k}: dot -> none`);
    else if (now.get(k) !== v) out.push(`${k}: dot -> changed`);
  return out.sort();
}
/** The dot entries of a base, as the state reads them (the seam of dotChanges' test). */
export function dotsOf(base: string, root: string, lockName: string): Map<string, string> {
  return fieldState(base, root, lockName).dots;
}
function diskState(root: string, lockName: string, known: Set<string>, exclude?: RegExp): DiskState {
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
  const tmps = new Set<string>();
  const walk = (d: string, rel: string): void => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith('.')) tmps.add(r);
      if (e.isDirectory() && e.name.endsWith('.gen') && (rel === '' || rel === 'by-path')) chains.push(path.join(d, e.name));
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(root, '');
  for (const c of chains) {
    for (const g of fs.readdirSync(c).filter((n) => /^g\d{12}$/.test(n))) {
      let end = 'open';
      try {
        end =
          fs
            .readFileSync(path.join(c, g, 'end'), 'utf8')
            .trim()
            .split(/\s+/)[0] || 'end';
      } catch {
        end = 'open';
      }
      gens.set(`${path.basename(c)}/${g}`, `${token(path.join(c, g, 'owner'))} ${end}`);
    }
  }
  const lockDir = path.dirname(path.join(root, lockName));
  const base = path.basename(lockName);
  let gone: string[] = [];
  try {
    gone = fs
      .readdirSync(lockDir)
      .filter((n) => n.startsWith(`${base}.gone-`))
      .map((n) => token(path.join(lockDir, n, 'owner')))
      .sort();
  } catch {
    gone = [];
  }
  const fs2 = fieldState(path.dirname(root), root, lockName, exclude);
  return { gens, lock: token(path.join(root, lockName, 'owner')), gone, tmps, ...fs2, name: path.basename(lockName).replace(/\.lock$/, '') };
}
/** The field keys read as one (the codecs' names of the same field: kv `started_at`, JSON `acquiredAt`). */
const FIELD_ALIAS: Readonly<Record<string, string>> = { started_at: 'at', acquiredAt: 'at', startedAt: 'at' };
const TIME_FIELDS = new Set(['at', 'createdAt', 'deadline', 'doneAt', 'lstart', 'mtime']);
/** A field's value as the rows compare it: what differs from run to run (a pid, a time, a token, the host) by its kind. */
function normField(key: string, v: string | undefined, known: Set<string>, preValues: Set<string>, self: string): string {
  if (v === undefined) return 'none';
  const f = key.includes('#') ? key.slice(key.indexOf('#') + 1) : '';
  if (!f) return v;
  // a time is a time (the codecs' prepared values differ: kv's started_at, JSON's acquiredAt 0)
  if (TIME_FIELDS.has(FIELD_ALIAS[f] ?? f)) return '<t>';
  if (preValues.has(v)) return v;
  if (f === 'token') {
    const m = /^(.*?)(-g\d+)?$/.exec(v) as RegExpExecArray;
    // as the summarized lines read a token (`token()`): a scene's token by its name, any other the caller's
    const t = known.has(m[1]) ? m[1] : 'caller';
    return m[2] ? `${t}-g<pid>` : t;
  }
  if (f === 'pid' || f === 'pgid') return v === self ? 'self' : /^\d+$/.test(v) ? 'pid' : v;
  if (f === 'host') return v === HOST ? '<host>' : v;
  // a caller's token inside any other value (an end's text: `released <token>`) is read as the token is
  return v.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'caller').replace(/\b\d+-\d+-\d+\b/g, 'caller');
}
function fieldChanges(pre: DiskState, now: DiskState, known: Set<string>, self: string): string[] {
  const out: string[] = [];
  const preValues = new Set(pre.fields.values());
  const alias = (k: string): string => k.replace(/#([A-Za-z_]+)$/, (m, f: string) => `#${FIELD_ALIAS[f] ?? f}`);
  const keys = new Set([...pre.fields.keys(), ...now.fields.keys()]);
  for (const k of [...keys].sort()) {
    const a = normField(alias(k), pre.fields.get(k), known, preValues, self);
    const b = normField(alias(k), now.fields.get(k), known, preValues, self);
    if (a !== b) out.push(`${alias(k)}: ${a} -> ${b}`);
  }
  return out;
}
function changes(pre: DiskState, now: DiskState, known: Set<string> = new Set(), self = ''): string[] {
  const out = new Set<string>([...fieldChanges(pre, now, known, self), ...dotChanges(pre.dots, now.dots)]);
  for (const [g, v] of now.gens) if (pre.gens.get(g) !== v) out.add(`${g.split('/')[1]} ${pre.gens.get(g) ?? 'new'} -> ${v}`);
  for (const g of pre.gens.keys()) if (!now.gens.has(g)) out.add(`${g.split('/')[1]} gone`);
  if (pre.lock !== now.lock) out.add(`lock ${pre.lock} -> ${now.lock}`);
  if (pre.gone.join(',') !== now.gone.join(',')) out.add(`aside [${pre.gone.join(',')}] -> [${now.gone.join(',')}]`);
  return [...out].sort();
}
/** The temporaries a run left (dot entries that were not there before), as names without their tokens. */
function tmpLeft(pre: DiskState, now: DiskState): string[] {
  return [...now.tmps]
    .filter((t) => !pre.tmps.has(t))
    .map((t) => t.replace(/g\d{12}/g, 'g<N>').replace(/(^|\/)(\.[a-z]+)[-.][^/]*$/, '$1$2*'))
    .sort();
}

// ------------------------------------------------------------------------------------------- the checks a row ran
/**
 * Redirect 23 (1): the judgement records which of the row's checks it evaluated — the answer, the disk, the naming. The
 * table's rows require answer and disk (a row whose judgement ran neither is red with its name).
 */
export type Check = 'answer' | 'disk' | 'naming';
let REC: Set<Check> | null = null;
export const note = (c: Check): void => {
  REC?.add(c);
};
const eqAnswer = (x: string, y: string): boolean => {
  note('answer');
  return x === y;
};
const eqDisk = (x: readonly string[], y: readonly string[]): boolean => {
  note('disk');
  return JSON.stringify(x) === JSON.stringify(y);
};
/**
 * Redirect 25 (4), the registry (案 3): every reading or exception rule says which rows it took effect on (`hit`). The
 * table pins the set per rule: a rule on no row is red, a set that grows or shrinks is red.
 */
let HITS: Set<string> | null = null;
export const hit = (id: string): void => {
  HITS?.add(id);
};
/**
 * Redirect 27 (2): a rule took effect on a row when the row's verdict changes with the rule taken out — `withoutRule`
 * judges with one rule removed (each rule's site reads `on(id)`: hit, and in force unless removed).
 */
let REMOVED: string | null = null;
export const on = (id: string): boolean => {
  hit(id);
  return REMOVED !== id;
};
export function withoutRule<T>(id: string, f: () => T): T {
  const prev = REMOVED;
  REMOVED = id;
  try {
    return f();
  } finally {
    REMOVED = prev;
  }
}
const removed = (id: string): boolean => REMOVED === id;
/**
 * Redirect 29 (1): the paths of the judgement — the branch that judged a row (recorded by `via` in each branch; `judge`
 * returns it). The census counts, per path, the components its rows observe and the kinds that change each.
 */
export const JUDGE_PATHS = [
  'JS diff',
  'as-core',
  'ANSWER_TABLE',
  'unnamed-4795 unknown',
  'unnamed-4795 resolved',
  'reread',
  'bash-only',
  'form-4288',
  'read-again again',
  'read-again evidence',
  'read-again named',
  'withdrawn',
] as const;
export type JudgePath = (typeof JUDGE_PATHS)[number];
let PATH_NOW: JudgePath | null = null;
const via = (p: JudgePath): void => {
  PATH_NOW = p;
};
/** Runs `f` and returns what it returned, the checks it evaluated and the rules that took effect. */
export function recording<T>(f: () => T): { value: T; checked: Check[]; hits: string[] } {
  const prev = REC;
  const prevH = HITS;
  REC = new Set();
  HITS = new Set();
  try {
    const value = f();
    return { value, checked: [...REC].sort(), hits: [...HITS].sort() };
  } finally {
    REC = prev;
    HITS = prevH;
  }
}

/**
 * The unknown named by bash and by the JS are the same: one point, and one errno — or bash's EUNKNOWN for a name outside
 * its vocabulary (LOCK_ERRNOS, #4288's 14 names; redirect 20: a LOCK_ERRNOS name is compared strictly).
 */
export function sameUnknown(bash: string | null, js: string | null): boolean {
  if (bash === js) return true;
  if (!bash || !js) return false;
  const [bp, be] = bash.split(' ');
  const [jp, je] = js.split(' ');
  return bp === jp && be === 'EUNKNOWN' && !LOCK_ERRNOS.has(je);
}
// ------------------------------------------------------------------------------------------- sources, pinned by their text

/**
 * A source a row rests on (redirect 17 (1)): the function it is in and one line's text in that function — never a line
 * number (a number in a note is for a reader; no test reads it). `near`: a text within the 4 lines above it, when the
 * same text is in the function more than once. No `fn`: the file's top level (a constant, a design row, a script's body).
 */
export interface SourceAnchor {
  file: string;
  fn?: string;
  text: string;
  near?: string;
}
function fnBody(lines: string[], file: string, fn: string): [number, number] | null {
  const esc = fn.replace(/[$*]/g, '\\$&');
  const start = /\.sh$/.test(file) ? new RegExp(`^\\s*${esc}\\(\\)\\s*\\{`) : new RegExp(`^(export )?(async )?function\\*?\\s*${esc}\\s*\\(`);
  const a = lines.findIndex((l) => start.test(l));
  if (a < 0) return null;
  const b = lines.findIndex((l, i) => i > a && /^\}\s*$/.test(l));
  return [a, b < 0 ? lines.length - 1 : b];
}
/** The 1-based line of the anchor, or an error: the function is not there, the text is not in it, or it is there twice. */
export function resolveAnchor(a: SourceAnchor): { line: number } | { error: string } {
  const lines = fs.readFileSync(path.join(REPO, a.file), 'utf8').split('\n');
  const span = a.fn ? fnBody(lines, a.file, a.fn) : [0, lines.length - 1];
  if (!span) return { error: `${a.file}: no function ${a.fn}` };
  const hits: number[] = [];
  for (let i = span[0]; i <= span[1]; i++) {
    if (!lines[i].includes(a.text)) continue;
    if (a.near && !lines.slice(Math.max(span[0], i - 4), i).some((l) => l.includes(a.near ?? ''))) continue;
    hits.push(i + 1);
  }
  if (hits.length !== 1)
    return { error: `${a.file}${a.fn ? ` ${a.fn}` : ''}: ${hits.length} lines with ${JSON.stringify(a.text)}${a.near ? ` near ${JSON.stringify(a.near)}` : ''}` };
  return { line: hits[0] };
}

/**
 * §2's mapping, permanent rows (redirect 12 (1), the PM's disposition of redirect 10's divergence 1): where the JS throws
 * at the <lock>'s stage of an acquisition (#4288's known form, `jsThrown`), the generation it gave up ends `withdrawn`
 * in the JS and `released` in bash — both by design, and no reader tells the two words apart (both read `end`'s
 * presence only). Only this pair, only in this direction, only for these entries: never a general rewording.
 */
export const END_WORD_MAP: ReadonlyArray<{
  entries: readonly string[];
  bash: string;
  js: string;
  sources: { bash: string; js: string };
  anchors: { bash: SourceAnchor; js: SourceAnchor };
}> = [
  {
    // run_lock_acquire (redirect 14 D-1): bash's is lock_acquire_path, the TS's acquireRunLock is the core's
    // acquireMachineLockSync and takes its throw (run-lock.ts:302〜316) — the same pair from the same two places
    entries: ['lock_acquire', 'lock_acquire_path', 'run_lock_acquire'],
    bash: 'released',
    js: 'withdrawn',
    sources: {
      bash: 'verify-run.sh:3232 `lock_gen_give_up released` (design machine-lock-generation-4559 §6.1: the beacon wait past its deadline ends the generation `released`)',
      js: "machine-lock-sync.mjs:1979 `giveUpGen('withdrawn')` (design :77: an exception or an abort — the procedure's `finally` writes `withdrawn`)",
    },
    anchors: {
      // the <lock>'s wait past its deadline (the la_deadline branch of lock_acquire_path)
      bash: { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_acquire_path', text: 'lock_gen_give_up released', near: '-ge "$la_deadline"' },
      // the acquisition's `finally` when no answer was given (an exception, an abort)
      js: { file: 'scripts/orchestrate/machine-lock-sync.mjs', fn: 'machineLockAcquisition', text: "giveUpGen('withdrawn');", near: 'if (!answered) {' },
    },
  },
];

/** The generation's points (design machine-lock-generation-4559): the END_WORD_MAP is not for them (redirect 23 P2-2). */
export const GEN_STAGE_POINT = /^(gen-|holder-|end-|tomb-|beacon-|ownerless-gen-)/;
/**
 * The JS disk's change read through END_WORD_MAP: only when the row's entry is listed, the JS threw, and the failure is
 * at the <lock>'s stage (the point: the row's, else the JS's unknown's) — the anchors' two places are the <lock>'s wait.
 */
export function mappedJsDisk(entry: string | undefined, j: Answer, point?: string): string[] {
  const at = point ?? j.unknown?.split(' ')[0];
  const m = entry === undefined || !j.thrown || at === undefined || GEN_STAGE_POINT.test(at) ? undefined : END_WORD_MAP.find((x) => x.entries.includes(entry));
  if (!m) return j.disk;
  const out = j.disk.map((d) => (d.endsWith(` ${m.js}`) && / new -> caller /.test(d) ? `${d.slice(0, -m.js.length)}${m.bash}` : d));
  return JSON.stringify(out) === JSON.stringify(j.disk) || on('END_WORD_MAP') ? out : j.disk;
}

export const sameAnswer = (b: Answer, j: Answer, entry?: string, point?: string): boolean => {
  const a = eqAnswer(b.result, j.result);
  note('naming');
  const u = sameUnknown(b.unknown, j.unknown) && (b.unknown === j.unknown || on('EUNKNOWN'));
  const mapped = mappedJsDisk(entry, j, point);
  return eqDisk(b.disk, mapped) && a && u;
};

// ------------------------------------------------------------------------------------------- the scenes

/** Where the entry is defined and how a scene's bash loads it. */
export type Load = 'core' | 'ml' | 'rl' | 'lib';
const PREAMBLE: Record<Load, string> = {
  core: `eval "$(sed -n '/^# --- machine-wide gate lock/,/^# --- gate execution/p' "$CM_T_REPO/.claude/skills/cmate-verify/scripts/verify-run.sh")"`,
  ml: '. "$CM_T_REPO/scripts/lib/machine-lock.sh" || exit 90; machine_lock_load || exit 91',
  rl: '. "$CM_T_REPO/scripts/uat/run-lock.sh" || exit 90',
  lib: '. "$CM_T_REPO/scripts/agent-health/product/lib.sh" || exit 90',
};

export interface Scene {
  load: Load;
  /** the lock's path under the root (default x.lock) */
  lock?: string;
  /** the scene's tokens (anything else on disk is the caller's) */
  tokens: string[];
  prepare: (root: string) => void;
  /**
   * the bash, after the load; calls `fault_on` where the entry starts (the injection — and the counting of the reaches —
   * is off before it: a scene's own setup, an acquisition, is not the entry's) and prints R=<result>
   */
  bash: string;
  /** an acquisition's release, run after the entry (R2: the own `.owner-<token>` left by owner-unlink goes with it) */
  release?: string;
  /** redirect 40: called when a row starts (runRow) — a scene whose inputs are taken once per row takes them here */
  newRow?: () => void;
  /** the JS counterpart (ENTRY_MAP), on its own copy; `arm` starts the injection, as fault_on does */
  js?: (
    root: string,
    fault: (point: string, target?: string) => string | undefined,
    warn: (line: string) => void,
    arm: () => void,
  ) => { result: string; unknown: string | null; thrown?: boolean; text?: string };
}

const ownerText = (kv: boolean, owner: Record<string, unknown>): string =>
  kv
    ? `${Object.entries({ host: HOST, ...owner })
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')}\nstarted_at=2026-12-07T00:00:00Z\nv=1\n`
    : JSON.stringify({ host: HOST, acquiredAt: 0, v: 1, ...owner });
const gen = (root: string, chain: string, n: number, owner: Record<string, unknown> | null, kv = false): void => {
  const d = path.join(root, chain, `g${String(n).padStart(12, '0')}`);
  fs.mkdirSync(d, { recursive: true });
  if (owner) fs.writeFileSync(path.join(d, 'owner'), ownerText(kv, { ...owner, g: n }));
};
const beacon = (dir: string, owner: Record<string, unknown>, kv = false): void => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner'), ownerText(kv, owner));
};
/** A dead holder D of generation 1 (the JSON codec: the verify gate's; kv: run-lock's and supervisor.lock's). */
const deadHolder =
  (lock = 'x.lock', kv = false) =>
  (root: string): void => {
    gen(root, lock.replace(/\.lock$/, '.gen'), 1, { pid: DEAD, token: 'D' }, kv);
    beacon(path.join(root, lock), { pid: DEAD, token: 'D', g: 1 }, kv);
  };
const jsAnswer = (r: { acquired?: boolean; result?: string; unknown?: { point: string; code: string } }): { result: string; unknown: string | null } => ({
  result: r.result ?? (r.acquired ? 'acquired' : 'not acquired'),
  unknown: r.unknown ? `${r.unknown.point} ${r.unknown.code}` : null,
});
const UNKNOWN_LINE = /point=([a-z0-9-]+)[^\n]*? errno=([A-Z]+)/;
/** #4288's known form: the JS throws on the <lock>'s points where bash answers not acquired and names the point. */
const jsThrown = (err: unknown): { result: string; unknown: string | null; thrown: true } => {
  const u = UNKNOWN_LINE.exec((err as Error).message ?? '');
  return {
    result: 'not acquired',
    unknown: u ? `${u[1]} ${u[2]}` : `throws ${(err as NodeJS.ErrnoException).code}`,
    thrown: true,
  };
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
type Handle = {
  acquired: boolean;
  release: () => string;
  handOff: (pid: number, pgid: number) => { ok: boolean; stage?: string };
  unknown?: { point: string; code: string };
};
const acquire = (root: string, opts: Record<string, unknown>, fault: (p: string, t?: string) => string | undefined, warn: (l: string) => void): Handle =>
  core.acquireMachineLockSync('x', {
    root,
    timeoutMs: 0,
    pollMs: 10,
    warn,
    hooks: { fault },
    ...opts,
  }) as Handle;
const jsAcquire =
  (opts: Record<string, unknown> = {}) =>
  (
    root: string,
    fault: (p: string, t?: string) => string | undefined,
    warn: (line: string) => void,
    arm: () => void,
  ): { result: string; unknown: string | null; thrown?: boolean } =>
    withRoot(root, () => {
      arm();
      try {
        return jsAnswer(acquire(root, opts, fault, warn));
      } catch (err) {
        return jsThrown(err);
      }
    });
/**
 * A JS release() that throws (a delete or an `end` that failed: machine-lock-sync.mjs `release`, named in the thrown
 * text) is read as its TS caller reads it — `deferred` (run-lock.ts `release`, "nothing was claimed released") — with
 * the point and errno the text names.
 */
const jsRelease = (h: Handle): { result: string; unknown: string | null } => {
  try {
    return { result: h.release(), unknown: null };
  } catch (err) {
    const p = /\(point=([a-z0-9-]+)\)/.exec((err as Error).message ?? '');
    return {
      result: 'deferred',
      unknown: p ? `${p[1]} ${(err as NodeJS.ErrnoException).code}` : null,
    };
  }
};
/** The JS holds the lock first (no injection), then the entry runs armed. */
const jsHeld =
  (then: (h: Handle) => { result: string; unknown: string | null }, opts: Record<string, unknown> = {}) =>
  (root: string, fault: (p: string, t?: string) => string | undefined, warn: (line: string) => void, arm: () => void): { result: string; unknown: string | null } =>
    withRoot(root, () => {
      const h = acquire(root, opts, fault, warn);
      if (!h.acquired) return { result: 'setup: not acquired', unknown: null };
      arm();
      return then(h);
    });
const R = (v: string): string => `echo "R=${v}"`;
const RC = 'R=$?; echo "R=rc$R"';
let kvCodec: ReturnType<typeof loadKvCodec> | null = null;
const KV = (): ReturnType<typeof loadKvCodec> => (kvCodec ??= loadKvCodec(REPO));
/**
 * Redirect 38: the group lock_hand_off hands to — a live group of its own above 1 (the bench's liveGroup: a detached
 * sleep), the same value for the bash and the JS, whatever the environment (in a container every process's group is 1).
 * Taken when a scene runs (a cached one is used again only while it lives); the bench's reapStarted kills it after the
 * test (afterEach, under vitest).
 */
let handGroupNow = 0;
const groupLives = (g: number): boolean => {
  try {
    process.kill(-g, 0);
    return true;
  } catch {
    return false;
  }
};
export const handGroup = (): number => (handGroupNow > 1 && groupLives(handGroupNow) ? handGroupNow : (handGroupNow = liveGroup()));
if (process.env.VITEST) afterEach(() => reapStarted());

/** Redirect 38: lock_hand_off's inputs — `pid` / `pgid` as given to the bash and the JS (`live` is handGroup(), `self` the caller). */
export interface HandOffInput {
  pid: 'self' | string;
  pgid: 'live' | string;
}
/** Redirect 40: a lock_hand_off scene with the values it gives, fixed when it is made (the bash's text; the JS's last call). */
export interface HandOffScene extends Scene {
  /** what the bash is given: `$$` for self, the group's decimal for live, else the quoted text */
  given: { pid: string; pgid: string };
  /** what its JS was last given (null before its JS ran) */
  jsGiven: { pid: unknown; pgid: unknown } | null;
}
/**
 * The lock_hand_off scene with `input` (the table's scene is { pid: 'self', pgid: 'live' }). Redirect 40: `live` is taken
 * once, here — the scene's bash and JS give the same group for as long as the scene is used, even when the sleep has
 * ended in between (a long row: the heavy table runs a row's bash and JS, and its judgement's runs, seconds apart).
 */
export function handOffScene(input: HandOffInput): HandOffScene {
  const group = input.pid === 'live' || input.pgid === 'live' ? handGroup() : 0;
  const bashArg = (v: string, self: string): string => (v === 'self' ? self : v === 'live' ? String(group) : `'${v}'`);
  // the JS is given what the bash is: a number where the text is a decimal, else the text itself
  const jsArg = (v: string, self: number): unknown => (v === 'self' ? self : v === 'live' ? group : /^\d+$/.test(v) ? Number(v) : v);
  const given = { pid: bashArg(input.pid, '$$'), pgid: bashArg(input.pgid, '') };
  const scene: HandOffScene = {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; fault_on; lock_hand_off "$LOCK_PATH" "$LOCK_TOKEN" ${given.pid} ${given.pgid}; ${R('${LHO_STAGE:-ok}')}`,
    given,
    jsGiven: null,
    js: jsHeld((h) => {
      const pid = jsArg(input.pid, process.pid);
      const pgid = jsArg(input.pgid, 0);
      scene.jsGiven = { pid, pgid };
      const r = h.handOff(pid as number, pgid as number);
      return { result: r.ok ? 'ok' : (r.stage ?? 'failed'), unknown: null };
    }),
  };
  return scene;
}
/**
 * Redirect 40: the table's lock_hand_off scene of the row now running — made anew when a row starts (runRow, through the
 * scene's newRow), so a row's bash, its JS and the runs of its judgement give one group; made on first use elsewhere.
 */
let handOffRow: HandOffScene | null = null;
export const handOffRowScene = (fresh = false): HandOffScene => (fresh || !handOffRow ? (handOffRow = handOffScene({ pid: 'self', pgid: 'live' })) : handOffRow);

/**
 * The run-lock acquisition's JS (run-lock.ts acquireRunLock with token T0), with the env the scene's bash has beyond
 * CM_RUN_LOCK_DIR / CM_VERIFY_LOCK_ROOT (G1: the inherited scene's CM_RUN_LOCK_TOKEN).
 */
const jsRunAcquire =
  (extra: Record<string, string>): NonNullable<Scene['js']> =>
  (root, fault, _warn, arm) =>
    withRoot(root, () => {
      arm();
      const r = acquireRunLock({
        label: 't',
        token: 'T0',
        env: {
          CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
          CM_VERIFY_LOCK_ROOT: root,
          ...extra,
        },
        fault: (p) => fault(p),
      });
      const u = r.ok ? null : UNKNOWN_LINE.exec(r.error);
      return {
        result: r.ok ? 'acquired' : 'not acquired',
        unknown: u ? `${u[1]} ${u[2]}` : null,
        ...(r.ok ? {} : { text: r.error }),
        // the TS takes the core's throw and answers it as a refusal (run-lock.ts:314〜316: "ロックを作れない（<dir>）: <the thrown text>")
        ...(!r.ok && r.error.startsWith('ロックを作れない（') ? { thrown: true } : {}),
      };
    });

export const BASH_SCENARIOS: Record<string, Scene> = {
  // -------------------------------------------------------------------- core: the verify gate's section
  lock_acquire: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; lock_acquire x 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
    release: 'lock_cleanup_on_exit',
    js: jsAcquire(),
  },
  lock_acquire_path: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    // redirect 24 C1 (a): with the owner-less grace (I3 / D3) as lib.sh sets it (PRODUCT_LOCK_OWNERLESS_GRACE_MS=600000), so
    // the core's rows include the clean-up's reads (lock-owner, lock-list) that product_lock_acquire's are compared with
    bash: `LOCK_OWNERLESS_GRACE_MS=600000; fault_on; lock_acquire_path "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
    release: 'lock_cleanup_on_exit',
    js: (root, fault, warn, arm) => jsAcquire({ lockPath: path.join(root, 'x.lock'), ownerlessGraceMs: 600000 })(root, fault, warn, arm),
  },
  lock_recover_only: {
    load: 'core',
    tokens: ['D'],
    prepare: deadHolder(),
    bash: `fault_on; lock_recover_only "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0; ${R('${LRO_RESULT:-rc$?}')}`,
    js: (root, fault, warn, arm) =>
      withRoot(root, () => {
        arm();
        return jsAnswer(
          core.recoverIfDead(path.join(root, 'x.lock'), {
            timeoutMs: 0,
            warn,
            hooks: { fault },
          }) as { result: string },
        );
      }),
  },
  lock_release_as_head: {
    load: 'core',
    tokens: ['D'],
    prepare: deadHolder(),
    bash: `fault_on; lock_release_as_head "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0 D; ${R('$LRAH_RESULT')}`,
    js: (root, fault, warn, arm) =>
      withRoot(root, () => {
        arm();
        return jsAnswer(
          core.releaseAsHead(path.join(root, 'x.lock'), ['D'], {
            timeoutMs: 0,
            warn,
            hooks: { fault },
          }) as { result: string },
        );
      }),
  },
  lock_release: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; fault_on; lock_release "$LOCK_PATH" "$LOCK_TOKEN"; ${RC}`,
    // the core's lock_release answers its return code only (0: released, or nothing of this run's is left; 1: kept):
    // the JS's word is read the same way
    js: jsHeld((h) => {
      const r = jsRelease(h);
      return { ...r, result: ['released', 'kept', 'none'].includes(r.result) ? 'rc0' : 'rc1' };
    }),
  },
  lock_hand_off: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    newRow: () => void handOffRowScene(true),
    get bash(): string {
      return handOffRowScene().bash;
    },
    get js(): Scene['js'] {
      return handOffRowScene().js;
    },
  },
  lock_cleanup_on_exit: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    // redirect 25 P3: the trap answers nothing of its own — the scene answers what it left: the <lock> released (gone) or
    // kept (lock_release's 0 / 1), so the answer is not one word for both
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; L="$LOCK_PATH"; fault_on; lock_cleanup_on_exit; [ -d "$L" ] && R=kept || R=released; ${R('$R')}`,
  },
  lock_process_undrained: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire x 0 || { ${R('setup')}; exit 0; }; LOCK_UNDRAINED="$LOCK_PATH$LOCK_TAB$LOCK_TOKEN$LOCK_TAB${DEAD}
"; fault_on; lock_process_undrained; [ -z "$LOCK_UNDRAINED" ] && R=released || R=kept; ${R('$R')}`,
  },
  lock_release_own_gone: {
    load: 'core',
    tokens: ['T'],
    prepare: (root) => beacon(path.join(root, 'x.lock.gone-T-1'), { pid: DEAD, token: 'T' }),
    bash: `fault_on; lock_release_own_gone "$CM_VERIFY_LOCK_ROOT/x.lock" T; ${R('done')}`,
  },
  lock_recover_judged: {
    load: 'core',
    tokens: ['D'],
    prepare: deadHolder(),
    bash: `fault_on; lock_recover_judged "$CM_VERIFY_LOCK_ROOT/x.lock" D ${DEAD} lock-owner; ${R('$LRC_RESULT')}`,
  },
  lock_reclaim_gone: {
    load: 'core',
    tokens: ['D'],
    prepare: (root) => {
      fs.mkdirSync(path.join(root, 'x.lock'), { recursive: true });
      fs.utimesSync(path.join(root, 'x.lock'), new Date(0), new Date(0));
      beacon(path.join(root, 'x.lock.gone-D-1'), { pid: DEAD, token: 'D' });
    },
    bash: `fault_on; lock_reclaim_gone "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.lock.gone-D-1" D 1; R=$?; ${R('rc$R${LRG_HALF:+ $LRG_HALF}${LRG_UNKNOWN:+ unknown $LRG_UNKNOWN}')}`,
  },
  lock_ticket_retirable: {
    load: 'core',
    tokens: [],
    prepare: (root) => {
      fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'x.queue', '000000000001'),
        JSON.stringify({
          token: 'Q',
          host: HOST,
          pid: DEAD,
          createdAt: 0,
          deadline: 0,
        }),
      );
    },
    bash: `fault_on; W=$(lock_ticket_retirable "$CM_VERIFY_LOCK_ROOT/x.queue/000000000001" "$(lock_now_ms)") || W=no; ${R('$W')}`,
  },
  lock_take_ticket: {
    load: 'core',
    tokens: [],
    prepare: (root) => fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true }),
    bash: `LOCK_TOKEN=Q; T="$CM_VERIFY_LOCK_ROOT/x.queue/.t-Q"; printf '{"token":"Q","host":"%s","pid":%s}\\n' "$LOCK_HOST" $$ > "$T"; fault_on; lock_take_ticket "$CM_VERIFY_LOCK_ROOT/x.queue" "$T"; RC=$?; rm -f "$T"; ${R('rc$RC${LOCK_TICKET:+ ticket}${LTT_UNKNOWN:+ unknown $LTT_UNKNOWN}')}`,
  },
  lock_collect_garbage: {
    load: 'core',
    tokens: [],
    prepare: (root) => {
      const q = path.join(root, 'x.queue');
      fs.mkdirSync(q, { recursive: true });
      fs.writeFileSync(path.join(q, '000000000001'), '{"done":true,"token":"A","doneAt":0}\n');
      fs.writeFileSync(path.join(q, '000000000002'), '{"done":true,"token":"B","doneAt":0}\n');
    },
    bash: `fault_on; lock_collect_garbage "$CM_VERIFY_LOCK_ROOT/x.queue"; ${R('$(ls "$CM_VERIFY_LOCK_ROOT/x.queue" | tr "\\n" " ")${LTN_CODE:+unknown $LTN_CODE}')}`,
  },
  lock_drain_group: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; lock_drain_group ${DEAD} 0; ${RC}`,
  },
  lock_stop_gate: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; lock_stop_gate ${DEAD} ""; ${RC}`,
  },
  lock_wait_head: {
    load: 'core',
    tokens: [],
    prepare: (root) => fs.mkdirSync(path.join(root, 'x.queue'), { recursive: true }),
    bash: `LOCK_TOKEN=Q; fault_on; lock_wait_head "$CM_VERIFY_LOCK_ROOT/x.queue" 0; RC=$?; lock_retire_own_ticket; ${R('rc$RC${LWH_BLOCKER:+ blocked}')}`,
  },
  lock_child_wait: {
    load: 'core',
    tokens: [],
    prepare: () => {},
    bash: `G="$CM_VERIFY_LOCK_ROOT/go"; A="$CM_VERIFY_LOCK_ROOT/ack"; mkdir "$G"; fault_on; lock_child_wait "$G" "$A" $(( $(date +%s) + 3600 )) $$; ${RC}`,
  },
  // -------------------------------------------------------------------- ml: scripts/lib/machine-lock.sh (D12)
  lock_release_held: {
    load: 'ml',
    tokens: [],
    prepare: () => {},
    bash: `lock_acquire_path "$CM_VERIFY_LOCK_ROOT/x.lock" "$CM_VERIFY_LOCK_ROOT/x.queue" 0 || { ${R('setup')}; exit 0; }; fault_on; lock_release_held "$CM_VERIFY_LOCK_ROOT/x.lock"; ${R('$LRH_RESULT')}`,
    js: (root, fault, warn, arm) =>
      jsHeld(jsRelease, {
        lockPath: path.join(root, 'x.lock'),
      })(root, fault, warn, arm),
  },
  // -------------------------------------------------------------------- rl: scripts/uat/run-lock.sh
  run_lock_acquire: {
    load: 'rl',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; run_lock_acquire t $$ T0; R=$?; [ "$R" = 0 ] && R=acquired || R="not acquired"; ${R('$R')}`,
    release: 'run_lock_release T0',
    js: (root, fault, warn, arm) => jsRunAcquire({})(root, fault, warn, arm),
  },
  run_lock_set_pid: {
    load: 'rl',
    tokens: [],
    prepare: () => {},
    // the protected process: a child that leads its own group (job control), stopped when the scene ends
    bash: `run_lock_acquire t $$ T0 || { ${R('setup')}; exit 0; }; set -m; sleep 30 & CH=$!; set +m; fault_on; run_lock_set_pid T0 $CH $CH "$CM_VERIFY_LOCK_ROOT/go"; R=$?; kill -9 $CH 2>/dev/null; wait $CH 2>/dev/null; [ -z "$RUN_LOCK_ERROR" ] || echo "$RUN_LOCK_ERROR" >&2; ${R('rc$R${RUN_LOCK_STAGE:+ $RUN_LOCK_STAGE}')}`,
  },
  run_lock_release: {
    load: 'rl',
    tokens: [],
    prepare: () => {},
    bash: `run_lock_acquire t $$ T0 || { ${R('setup')}; exit 0; }; fault_on; run_lock_release T0; ${R('$RUN_LOCK_RESULT')}`,
    js: (root, fault, _warn, arm) =>
      withRoot(root, () => {
        let armed = false;
        const r = acquireRunLock({
          label: 't',
          token: 'T0',
          env: {
            CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
            CM_VERIFY_LOCK_ROOT: root,
          },
          fault: (p) => (armed ? fault(p) : undefined),
        });
        if (!r.ok) return { result: 'setup', unknown: null };
        arm();
        armed = true;
        return { result: r.release(), unknown: null };
      }),
  },
  run_lock_release_as_head: {
    load: 'rl',
    tokens: ['D'],
    prepare: deadHolder('x.lock', true),
    bash: `RUN_LOCK_HEAD_BUDGET=0; fault_on; run_lock_release_as_head D; ${R('$RUN_LOCK_RESULT')}`,
    js: (root, fault, warn, arm) =>
      withRoot(root, () => {
        arm();
        return jsAnswer(
          core.releaseAsHead(path.join(root, 'x.lock'), ['D'], {
            timeoutMs: 0,
            warn,
            ownerCodec: KV(),
            hooks: { fault },
          }) as { result: string },
        );
      }),
  },
  // -------------------------------------------------------------------- lib: scripts/agent-health/product/lib.sh
  product_lock_acquire: {
    load: 'lib',
    lock: 'supervisor.lock',
    tokens: [],
    prepare: () => {},
    bash: `fault_on; product_lock_acquire t; ${R('$PRODUCT_LOCK_RESULT')}`,
    release: 'product_lock_release',
  },
  product_lock_release: {
    load: 'lib',
    lock: 'supervisor.lock',
    tokens: [],
    prepare: () => {},
    bash: `product_lock_acquire t || { ${R('setup')}; exit 0; }; fault_on; product_lock_release; [ -z "$PRODUCT_LOCK_ERROR" ] || echo "PRODUCT_LOCK_ERROR=$PRODUCT_LOCK_ERROR" >&2; ${R('$PRODUCT_LOCK_RESULT')}`,
  },
  product_lock_recover_only: {
    load: 'lib',
    lock: 'supervisor.lock',
    tokens: ['D'],
    prepare: deadHolder('supervisor.lock', true),
    bash: `PRODUCT_LOCK_GUARD_BUDGET_SEC=0; fault_on; product_lock_recover_only; [ -z "$PRODUCT_LOCK_ERROR" ] || echo "PRODUCT_LOCK_ERROR=$PRODUCT_LOCK_ERROR" >&2; ${R('$PRODUCT_LOCK_RESULT')}`,
  },
};

// ------------------------------------------------------------------------------------------- G1: the scenes' disk states

/**
 * #4559 PR-3c-3 (G1): the entries' other scenes — the same entry on another disk state, so the points its code reaches
 * that its own scene does not are reached (lock-bash-fault-g1-4559.test.ts). Each is the entry's scene with another
 * `prepare` (a disk state set before the bash), or for a held lock, a change of the lock it holds made before
 * `fault_on`. An age is the epoch's (older than every grace: never waited for), a live pid the bench's live group
 * (handGroup). Each scene reaches a point no other scene of its entry does (its discovery run); its rows run in the
 * heavy table only (sceneRows).
 */
const aged = (p: string): void => fs.utimesSync(p, new Date(0), new Date(0));
const chainOf = (lock: string): string => lock.replace(/\.lock$/, '.gen');
type Disk = (root: string) => void;
const DISK = {
  /** a dead holder D whose record names a dead group too (the group is read after the pid) */
  deadGroup:
    (lock: string, kv: boolean): Disk =>
    (root) => {
      gen(root, chainOf(lock), 1, { pid: DEAD, token: 'D', pgid: DEAD }, kv);
      beacon(path.join(root, lock), { pid: DEAD, token: 'D', g: 1, pgid: DEAD }, kv);
    },
  /** a <lock> with no owner holding only old temporaries (a writer's `.owner-<token>`, a dead `owner.tmp.<pid>`) */
  ownerlessTemps:
    (lock: string): Disk =>
    (root) => {
      const d = path.join(root, lock);
      fs.mkdirSync(d);
      for (const t of ['.owner-zz', `owner.tmp.${DEAD}`]) {
        fs.writeFileSync(path.join(d, t), '');
        aged(path.join(d, t));
      }
      aged(d);
    },
  /** a put-back stopped half way: an empty <lock> and the dead record moved aside */
  halfPutBack:
    (lock: string, kv: boolean): Disk =>
    (root) => {
      fs.mkdirSync(path.join(root, lock));
      aged(path.join(root, lock));
      beacon(path.join(root, `${lock}.gone-D-1`), { pid: DEAD, token: 'D' }, kv);
    },
  /** an old generation without an owner (its tomb is the head's to write) */
  genOwnerless:
    (lock: string): Disk =>
    (root) => {
      fs.mkdirSync(path.join(root, chainOf(lock), 'g000000000001'), { recursive: true });
      aged(path.join(root, chainOf(lock), 'g000000000001'));
    },
  /** a record moved aside whose holder lives (put back, never removed) */
  goneAlive:
    (lock: string, kv: boolean): Disk =>
    (root) =>
      beacon(path.join(root, `${lock}.gone-D-1`), { pid: handGroup(), token: 'D' }, kv),
  /** an owner of 0 bytes older than its grace */
  emptyOwner:
    (lock: string): Disk =>
    (root) => {
      const d = path.join(root, lock);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, 'owner'), '');
      aged(path.join(d, 'owner'));
      aged(d);
    },
  /** another writer's old tmp of the generations (collected) */
  genTmpOld:
    (lock: string): Disk =>
    (root) => {
      const t = path.join(root, `${chainOf(lock)}.tmp`);
      fs.mkdirSync(t, { recursive: true });
      fs.writeFileSync(path.join(t, 'zz.g000000000001.owner.1'), '');
      aged(path.join(t, 'zz.g000000000001.owner.1'));
    },
  /** the dead holder's record moved aside (an older head's move), naming a dead group, its generation open */
  deadAside:
    (lock: string, kv: boolean): Disk =>
    (root) => {
      gen(root, chainOf(lock), 1, { pid: DEAD, token: 'D' }, kv);
      beacon(path.join(root, `${lock}.gone-D-1`), { pid: DEAD, token: 'D', g: 1, pgid: DEAD }, kv);
    },
  /** a record moved aside naming a dead group over an empty <lock> (the half put-back of a grouped holder) */
  goneGroupOverEmpty:
    (lock: string, kv: boolean): Disk =>
    (root) => {
      fs.mkdirSync(path.join(root, lock), { recursive: true });
      beacon(path.join(root, `${lock}.gone-T-1`), { pid: DEAD, token: 'T', pgid: DEAD }, kv);
    },
  /** an owner-less <lock>, nothing in it */
  ownerless:
    (lock: string): Disk =>
    (root) =>
      fs.mkdirSync(path.join(root, lock), { recursive: true }),
  /** a dead ticket ahead whose record names a dead group */
  ticketGroup:
    (queue: string): Disk =>
    (root) => {
      fs.mkdirSync(path.join(root, queue), { recursive: true });
      fs.writeFileSync(path.join(root, queue, '000000000001'), JSON.stringify({ token: 'Q', host: HOST, pid: DEAD, pgid: DEAD, createdAt: 0, deadline: 0 }));
    },
} as const;
/** both: `then` after the scene's own prepare */
const and =
  (first: Disk, then: Disk): Disk =>
  (root) => {
    first(root);
    then(root);
  };
/** the owner-less grace as lib.sh sets it (PRODUCT_LOCK_OWNERLESS_GRACE_MS) — a bound only: every age here is the epoch's */
const GRACE_MS = 600000;
const GRACE = `LOCK_OWNERLESS_GRACE_MS=${GRACE_MS}; `;
/** The JS pairs of the entries whose G1 scenes set GRACE in the bash: the same grace as ownerlessGraceMs. */
const graceJs: Readonly<Record<string, Scene['js']>> = {
  lock_acquire: jsAcquire({ ownerlessGraceMs: GRACE_MS }),
  lock_recover_only: (root, fault, warn, arm) =>
    withRoot(root, () => {
      arm();
      return jsAnswer(
        core.recoverIfDead(path.join(root, 'x.lock'), {
          timeoutMs: 0,
          warn,
          ownerlessGraceMs: GRACE_MS,
          hooks: { fault },
        }) as { result: string },
      );
    }),
};

/**
 * A held lock's record moved aside by an older head, naming a dead group (the release then finds no owner, and its own
 * record aside: lock_release_own_gone). The bash: before `fault_on`, with the token read from the record.
 */
const asideGroupBash = (lock: string): string =>
  `G1L="$CM_VERIFY_LOCK_ROOT/${lock}"; G1T=$(sed -n 's/.*"token":"\\([^"]*\\)".*/\\1/p;s/^token=//p' "$G1L/owner"); if grep -q '^v=' "$G1L/owner"; then printf 'pgid=%s\\n' ${DEAD} >> "$G1L/owner"; else G1S=$(cat "$G1L/owner"); printf '%s\\n' "\${G1S/\\"v\\":1/\\"pgid\\":${DEAD},\\"v\\":1}" > "$G1L/owner"; fi; mv "$G1L" "$G1L.gone-$G1T-9"; `;
/** the same for the JS, on its copy */
function asideGroupJs(root: string, lock: string): void {
  const d = path.join(root, lock);
  const text = fs.readFileSync(path.join(d, 'owner'), 'utf8');
  const kv = /^v=/m.test(text);
  const token = (kv ? /^token=(.*)$/m.exec(text) : /"token":"([^"]*)"/.exec(text))?.[1] ?? '';
  fs.writeFileSync(path.join(d, 'owner'), kv ? `${text}pgid=${DEAD}\n` : text.replace('"v":1', `"pgid":${DEAD},"v":1`));
  fs.renameSync(d, `${d}.gone-${token}-9`);
}
const beforeFaultOn = (bash: string, pre: string): string => {
  if (!bash.includes('fault_on;')) throw new Error('G1: a scene without fault_on');
  return bash.replace('fault_on;', `${pre}fault_on;`);
};
const sceneOn = (entry: string, change: Partial<Scene>): Scene => ({ ...BASH_SCENARIOS[entry], ...change });
const tokensWith = (entry: string, ...t: string[]): string[] => [...new Set([...BASH_SCENARIOS[entry].tokens, ...t])];

/** The acquisitions' scenes (the four entries that take the lock from a disk). */
const acquireScenes = (entry: string, lock: string, kv: boolean, grace: boolean): Record<string, Scene> => {
  const base = BASH_SCENARIOS[entry];
  const plus = (d: Disk): Disk => and(base.prepare, d);
  return {
    deadGroup: sceneOn(entry, { tokens: tokensWith(entry, 'D'), prepare: plus(DISK.deadGroup(lock, kv)) }),
    // the grace the bash is given, given to its JS too (GRACE_MS: lock_acquire's JS takes it as ownerlessGraceMs)
    ownerlessTemps: sceneOn(entry, { prepare: plus(DISK.ownerlessTemps(lock)), ...(grace ? { bash: `${GRACE}${base.bash}`, js: graceJs[entry] } : {}) }),
    halfPutBack: sceneOn(entry, { tokens: tokensWith(entry, 'D'), prepare: plus(DISK.halfPutBack(lock, kv)) }),
    genOwnerless: sceneOn(entry, { prepare: plus(DISK.genOwnerless(lock)) }),
    goneAlive: sceneOn(entry, { tokens: tokensWith(entry, 'D'), prepare: plus(DISK.goneAlive(lock, kv)) }),
    emptyOwner: sceneOn(entry, { prepare: plus(DISK.emptyOwner(lock)) }),
    genTmpOld: sceneOn(entry, { prepare: plus(DISK.genTmpOld(lock)) }),
  };
};
/** The recoveries' scenes (a head with nothing to wait for, over a disk other than the dead holder's). */
const recoverScenes = (entry: string, lock: string, kv: boolean, grace: boolean): Record<string, Scene> => ({
  goneGroupOverEmpty: sceneOn(entry, { tokens: tokensWith(entry, 'T'), prepare: DISK.goneGroupOverEmpty(lock, kv) }),
  ownerlessTemps: sceneOn(entry, { tokens: [], prepare: DISK.ownerlessTemps(lock), ...(grace ? { bash: `${GRACE}${BASH_SCENARIOS[entry].bash}`, js: graceJs[entry] } : {}) }),
  genOwnerless: sceneOn(entry, { prepare: and(DISK.genOwnerless(lock), (root) => beacon(path.join(root, lock), { pid: DEAD, token: 'D', g: 1 }, kv)) }),
  deadGroup: sceneOn(entry, { prepare: DISK.deadGroup(lock, kv) }),
  goneAlive: sceneOn(entry, { prepare: and(BASH_SCENARIOS[entry].prepare, DISK.goneAlive(lock, kv)) }),
  emptyOwner: sceneOn(entry, { tokens: [], prepare: DISK.emptyOwner(lock) }),
});
/** A held lock's release over its record moved aside (bash and, where the entry has one, the JS). */
const asideScene = (entry: string, lock: string, js?: Scene['js']): Scene => sceneOn(entry, { bash: beforeFaultOn(BASH_SCENARIOS[entry].bash, asideGroupBash(lock)), js });

export const G1_SCENES: Readonly<Record<string, Readonly<Record<string, Scene>>>> = {
  lock_acquire: acquireScenes('lock_acquire', 'x.lock', false, true),
  lock_acquire_path: acquireScenes('lock_acquire_path', 'x.lock', false, false),
  product_lock_acquire: acquireScenes('product_lock_acquire', 'supervisor.lock', true, false),
  run_lock_acquire: {
    ...acquireScenes('run_lock_acquire', 'x.lock', true, false),
    // a nested caller (CM_RUN_LOCK_TOKEN, D8): the holder it inherits is alive, its record moved aside under an owner-less <lock>
    inherited: sceneOn('run_lock_acquire', {
      tokens: ['L'],
      prepare: and(DISK.ownerless('x.lock'), (root) => beacon(path.join(root, 'x.lock.gone-L-1'), { pid: handGroup(), token: 'L' }, true)),
      bash: `CM_RUN_LOCK_TOKEN=L; ${BASH_SCENARIOS.run_lock_acquire.bash}`,
      js: jsRunAcquire({ CM_RUN_LOCK_TOKEN: 'L' }),
    }),
    // an owner-less <lock> younger than its grace: not taken out, and the refusal says why (its listing)
    ownerlessYoung: sceneOn('run_lock_acquire', { prepare: DISK.ownerless('x.lock') }),
  },
  lock_recover_only: recoverScenes('lock_recover_only', 'x.lock', false, true),
  product_lock_recover_only: recoverScenes('product_lock_recover_only', 'supervisor.lock', true, false),
  lock_release_as_head: {
    deadAside: sceneOn('lock_release_as_head', { prepare: DISK.deadAside('x.lock', false) }),
    deadGroup: sceneOn('lock_release_as_head', { prepare: DISK.deadGroup('x.lock', false) }),
  },
  run_lock_release_as_head: {
    deadAside: sceneOn('run_lock_release_as_head', { prepare: DISK.deadAside('x.lock', true) }),
    deadGroup: sceneOn('run_lock_release_as_head', { prepare: DISK.deadGroup('x.lock', true) }),
  },
  lock_release: {
    asideGroup: asideScene(
      'lock_release',
      'x.lock',
      (root, fault, warn, arm) =>
        withRoot(root, () => {
          const h = acquire(root, {}, fault, warn);
          if (!h.acquired) return { result: 'setup: not acquired', unknown: null };
          asideGroupJs(root, 'x.lock');
          arm();
          const r = jsRelease(h);
          return { ...r, result: ['released', 'kept', 'none'].includes(r.result) ? 'rc0' : 'rc1' };
        }),
    ),
  },
  lock_cleanup_on_exit: { asideGroup: asideScene('lock_cleanup_on_exit', 'x.lock') },
  lock_process_undrained: { asideGroup: asideScene('lock_process_undrained', 'x.lock') },
  lock_release_held: {
    asideGroup: asideScene('lock_release_held', 'x.lock', (root, fault, warn, arm) =>
      withRoot(root, () => {
        const h = acquire(root, { lockPath: path.join(root, 'x.lock') }, fault, warn);
        if (!h.acquired) return { result: 'setup: not acquired', unknown: null };
        asideGroupJs(root, 'x.lock');
        arm();
        return jsRelease(h);
      }),
    ),
  },
  product_lock_release: { asideGroup: asideScene('product_lock_release', 'supervisor.lock') },
  run_lock_release: {
    asideGroup: asideScene('run_lock_release', 'x.lock', (root, fault, _warn, arm) =>
      withRoot(root, () => {
        let armed = false;
        const r = acquireRunLock({
          label: 't',
          token: 'T0',
          env: { CM_RUN_LOCK_DIR: path.join(root, 'x.lock'), CM_VERIFY_LOCK_ROOT: root },
          fault: (p) => (armed ? fault(p) : undefined),
        });
        if (!r.ok) return { result: 'setup', unknown: null };
        asideGroupJs(root, 'x.lock');
        arm();
        armed = true;
        return { result: r.release(), unknown: null };
      }),
    ),
  },
  lock_recover_judged: { ownerless: sceneOn('lock_recover_judged', { tokens: [], prepare: DISK.ownerless('x.lock') }) },
  lock_release_own_gone: {
    groupGone: sceneOn('lock_release_own_gone', { prepare: (root) => beacon(path.join(root, 'x.lock.gone-T-1'), { pid: DEAD, token: 'T', pgid: DEAD }) }),
  },
  lock_ticket_retirable: { ticketGroup: sceneOn('lock_ticket_retirable', { prepare: DISK.ticketGroup('x.queue') }) },
  lock_wait_head: { ticketAhead: sceneOn('lock_wait_head', { prepare: DISK.ticketGroup('x.queue') }) },
  lock_child_wait: {
    // the parent gone before the go: the child makes the go itself and withdraws
    parentGone: sceneOn('lock_child_wait', { bash: `G="$CM_VERIFY_LOCK_ROOT/go"; A="$CM_VERIFY_LOCK_ROOT/ack"; fault_on; lock_child_wait "$G" "$A" $(( $(date +%s) + 3600 )) ${DEAD}; ${RC}` }),
  },
};
/** The scenes of an entry, its own first (`''`). */
export const scenesOf = (entry: string): Array<[string, Scene]> => [['', BASH_SCENARIOS[entry]], ...Object.entries(G1_SCENES[entry] ?? {})];

// ------------------------------------------------------------------------------------------- the runs

export interface Run extends Answer {
  reach: Map<string, number>;
  err: string;
  /** the temporaries this run left (§2.4.4) */
  tmpLeft: string[];
  /** the same, as they are named (R2 reads the own token in `.owner-<token>`) */
  tmpNew: string[];
  /** the section's held token after the run (LOCK_HELD_TOKEN) */
  token: string;
  /** the run's children alive at its end, killed after it (I10: a row that leaves one is red) */
  kidsLeft?: string[];
  /** redirect 25 (1): the paths the run touched that the disk state did not take (a row with one is red) */
  unobserved?: string[];
}
/** The paths that differ between two raw states and that neither disk state took. */
export function unobserved(rawPre: Map<string, string>, rawNow: Map<string, string>, pre: { observed: Set<string> }, now: { observed: Set<string> }): string[] {
  const out: string[] = [];
  for (const k of new Set([...rawPre.keys(), ...rawNow.keys()])) if (rawPre.get(k) !== rawNow.get(k) && !pre.observed.has(k) && !now.observed.has(k)) out.push(k);
  return out.sort();
}
/** The coverage test's seam: the state of `base` with `exclude` taken out (its negative control). */
export function observedOf(base: string, root: string, lockName: string, exclude?: RegExp): Set<string> {
  return fieldState(base, root, lockName, exclude).observed;
}

const killPid = (pid: string): void => {
  try {
    process.kill(Number(pid), 'SIGKILL');
  } catch {
    // gone already
  }
};
/** The processes of this user whose cwd is `dir` or under it (lsof; /proc on Linux) — the bench's I10 check, here without vitest. */
export function processesUnder(dir: string): string[] {
  const under = (cwd: string): boolean => [dir, `/private${dir}`].some((d) => cwd === d || cwd.startsWith(`${d}/`));
  if (process.platform === 'linux') {
    return fs
      .readdirSync('/proc')
      .filter((n) => /^\d+$/.test(n))
      .filter((pid) => {
        try {
          return under(fs.readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, ''));
        } catch {
          return false;
        }
      });
  }
  const r = spawnSync('lsof', ['-a', '-d', 'cwd', '-u', String(os.userInfo().uid), '-Fpn'], { encoding: 'utf8' });
  const out: string[] = [];
  let pid = '';
  for (const l of (r.stdout ?? '').split('\n')) {
    if (l.startsWith('p')) pid = l.slice(1);
    else if (l.startsWith('n') && under(l.slice(1))) out.push(pid);
  }
  return out;
}

function freshBase(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lock-bash-fault-${tag}-`));
}

/**
 * PR-3c-2 (G6): what a column of the heavy table adds to a run — env on top of the run's own (the env axes' fake
 * commands, a seam's pause), and a look at the base before it is removed (the seams reached).
 */
export interface RunOpts {
  env?: (base: string) => Record<string, string>;
  inspect?: (base: string) => void;
}
/** One bash run of `scene` with `spec` (CM_VERIFY_TEST_OBS_FAULT_FILE, written by fault_on where the entry starts). */
export function runBashScene(scene: Scene, spec: string, opts: RunOpts = {}): Run {
  const b = freshBase('b');
  try {
    const root = path.join(b, 'locks');
    const pause = path.join(b, 'pause');
    for (const d of [root, pause, path.join(b, 'home'), path.join(b, 'tmp')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(b, 'spec'), spec);
    scene.prepare(root);
    const lock = scene.lock ?? 'x.lock';
    const known = new Set(scene.tokens);
    const pre = diskState(root, lock, known);
    const rawPre = rawState(b);
    // KIDS: the run's own children still alive at its end (the command substitution's subshell is not one: bash 3.2 has no BASHPID, so its pid is read as an exec'd sh's PPID) — I10. A child
    // that keeps the run's stdout open makes spawnSync wait for it: it ends, or the timeout kills it below
    const script = `${PREAMBLE[scene.load]}\nfault_on() { cat "$CM_T_SPEC" > "$CM_VERIFY_TEST_OBS_FAULT_FILE"; }\n${scene.bash}\necho "U=$LOCK_UNKNOWN"; echo "TOK=\${LOCK_HELD_TOKEN:-}"; echo "PID=$$"; echo "KIDS=$(me=$(exec sh -c 'echo $PPID'); ps -A -o pid=,ppid= | awk -v p=$$ -v me=$me '$2==p && $1!=me {print $1}' | tr '\\n' ' ')"`;
    const r = spawnSync('/bin/bash', ['-c', script], {
      env: {
        NODE_ENV: 'test',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: path.join(b, 'home'),
        TMPDIR: path.join(b, 'tmp'),
        LANG: 'C',
        CM_VERIFY_LOCK_ROOT: root,
        CM_VERIFY_TEST_HANDOFF_DIR: pause,
        CM_VERIFY_TEST_OBS_FAULT_FILE: path.join(b, 'armed'),
        CM_T_SPEC: path.join(b, 'spec'),
        CM_T_REPO: REPO,
        CM_RUN_LOCK_DIR: path.join(root, 'x.lock'),
        PRODUCT_BASE: root,
        ...(opts.env?.(b) ?? {}),
      },
      encoding: 'utf8',
      timeout: 60_000,
      // the run's working directory is its own base: a child it leaves is found by its cwd (I10)
      cwd: b,
    });
    // I10 (redirect 23 P3): no child bash outlives a row — a run that timed out or was killed leaves its children
    // (spawnSync kills only the bash); they are killed here by their cwd, and the row is red
    if (r.error || r.signal) {
      const left = processesUnder(b);
      for (const pid of left) killPid(pid);
      throw new Error(`I10: the row's bash ${r.error ? r.error.message : `got ${r.signal}`}; children killed: ${left.join(',') || 'none'}`);
    }
    const kids = (/^KIDS=(.*)$/m.exec(r.stdout)?.[1] ?? '').trim().split(/\s+/).filter(Boolean);
    for (const pid of kids) killPid(pid);
    const reach = new Map<string, number>();
    for (const f of fs.readdirSync(pause)) if (f.endsWith('.obs')) reach.set(f.slice(0, -4), fs.readFileSync(path.join(pause, f), 'utf8').split('\n').filter(Boolean).length);
    const result = /^R=(.*)$/m.exec(r.stdout)?.[1] ?? `exit ${r.status}`;
    // the unknown named: the section's LOCK_UNKNOWN, else the first line of stderr that names a point and an errno
    // (D5/D6 name theirs in the deferred / kept lines, as the JS's warn)
    const u =
      /^U=point=([a-z0-9-]+) path=.* errno=([A-Z]+)$/m.exec(r.stdout) ??
      /point=([a-z0-9-]+)[^\n]*? errno=([A-Z]+)/.exec(r.stderr) ??
      /unknown: ([a-z0-9-]+) ([A-Z]+)\)/.exec(r.stderr) ??
      /unknown:([a-z0-9-]+):([A-Z]+)/.exec(r.stderr);
    const now = diskState(root, lock, known);
    const rawNow = rawState(b);
    opts.inspect?.(b);
    return {
      result,
      unknown: u ? `${u[1]} ${u[2]}` : null,
      disk: changes(pre, now, known, /^PID=(\d+)$/m.exec(r.stdout)?.[1] ?? ''),
      unobserved: unobserved(rawPre, rawNow, pre, now),
      reach,
      err: r.stderr,
      tmpLeft: tmpLeft(pre, now),
      tmpNew: [...now.tmps].filter((t) => !pre.tmps.has(t)).sort(),
      token: /^TOK=(.*)$/m.exec(r.stdout)?.[1] ?? '',
      kidsLeft: kids,
    };
  } finally {
    fs.rmSync(b, { recursive: true, force: true });
  }
}

/** The JS counterpart on a copy of the scene, the k-th `point` (counted once armed) answering `code`. */
export function runJsScene(scene: Scene, plan: { point: string; k: number; code: string; span?: number } | null): Answer & { reach: Map<string, number>; warned: string[] } {
  const b = freshBase('j');
  try {
    const root = path.join(b, 'locks');
    fs.mkdirSync(root, { recursive: true });
    scene.prepare(root);
    const lock = scene.lock ?? 'x.lock';
    const known = new Set(scene.tokens);
    const pre = diskState(root, lock, known);
    const reach = new Map<string, number>();
    let armed = false;
    const fault = (point: string): string | undefined => {
      if (!armed) return undefined;
      const k = (reach.get(point) ?? 0) + 1;
      reach.set(point, k);
      // a REREAD row (ROW_RULES) injects the JS's every read of the same judgement: k … k + span − 1
      return plan && plan.point === point && k >= plan.k && k < plan.k + (plan.span ?? 1) ? plan.code : undefined;
    };
    const warned: string[] = [];
    const a = (scene.js as NonNullable<Scene['js']>)(
      root,
      fault,
      (line) => warned.push(String(line)),
      () => {
        armed = true;
      },
    );
    // the unknown named: the result's, else the first warn line that names a point and an errno (as bash's stderr is read)
    const w = a.unknown ? null : warned.map((l) => UNKNOWN_LINE.exec(l)).find(Boolean);
    return {
      ...a,
      unknown: a.unknown ?? (w ? `${w[1]} ${w[2]}` : null),
      disk: changes(pre, diskState(root, lock, known), known, String(process.pid)),
      reach,
      warned,
    };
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
  /** G1 (PR-3c-3): the entry's other scene the row runs on (G1_SCENES; the heavy table's sceneRows), none for its own */
  scene?: string;
}

/** The discovery spec: every point counted, none fired. */
export const discoverySpec = (): string =>
  ENUM()
    .points.map((p) => `${p}#0=EIO`)
    .join(' ');

/** The rows of `entry`: every reached (point, k) — `ks: 'ends'` keeps k = 1 and the last k (the normal table). */
export function rowsOf(entry: string, reach: Map<string, number>, ks: 'ends' | 'all', scene?: string): FaultRow[] {
  const row = ENUM().rows.find((r) => r.entry === entry);
  if (!row) throw new Error(`no entry ${entry}`);
  const out: FaultRow[] = [];
  for (const [point, n] of [...reach].sort()) {
    const kk = ks === 'all' ? Array.from({ length: n }, (_, i) => i + 1) : [...new Set([1, n])];
    for (const k of kk) for (const code of valuesOf(row, point)) out.push({ entry, point, k, code, ...(scene ? { scene } : {}) });
  }
  return out;
}

/**
 * The named divergences from the JS (redirect 9/10): empty since the rebase onto PR-3a2 (#4796, 064cde77e) — the
 * list-queue#1 rows (takeTicket read the queue again and named nothing) and the D5 self now match the JS (redirect 18).
 * A new entry is a divergence to report, never a row to pass.
 */
export const KNOWN_DIVERGENCE: Array<{
  entry: string;
  when: (r: FaultRow) => boolean;
  why: string;
}> = [];

// ------------------------------------------------------------------------------------------- the rows' rules

/** machine-lock-sync.mjs's RELEASE_READ_TRIES, read from the source (a change of it is followed). */
export const RELEASE_READ_TRIES: number = (() => {
  const m = /\nconst RELEASE_READ_TRIES = (\d+);/.exec(fs.readFileSync(path.join(REPO, 'scripts/orchestrate/machine-lock-sync.mjs'), 'utf8'));
  if (!m) throw new Error('RELEASE_READ_TRIES not found in machine-lock-sync.mjs');
  return Number(m[1]);
})();

/** The holding of a scene whose entry was to release it, left as it was: the generation open, the <lock> the caller's. */
export const HOLDING_KEPT = ['g000000000001 new -> caller open', 'lock none -> caller'];
/** A disk's summary lines (generations, the <lock>, the aside) and its other observed lines (redirect 25 (1): `<path>: a -> b`). */
const PATH_LINE = /^\S+: /;
export const summaryOf = (disk: readonly string[]): string[] => disk.filter((d) => !PATH_LINE.test(d));
export const extrasOf = (disk: readonly string[]): string[] => disk.filter((d) => PATH_LINE.test(d));

export type RowRuleKind = 'form-4288' | 'unnamed-4795' | 'reread' | 'bash-only';
export interface RowRule {
  entry: string;
  points: readonly string[];
  kind: RowRuleKind;
  why: string;
  sources: readonly string[];
  /** unnamed-4795: the way each point is reached, the ground of the cause (redirect 15: #4795's rows are cut by the cause) */
  reached?: Readonly<Record<string, string>>;
  /** with REREAD's injection of the JS (every read of the judgement) */
  reread?: boolean;
  /** the code the rule rests on, pinned by function and text (redirect 17 (1)); `sources` are the notes */
  anchors?: readonly SourceAnchor[];
  /**
   * bash-only: the disk the row must leave — 'pre' (default: the holding kept, nothing done by the entry: the scene's disk
   * at fault_on), or the summary lines (generations, <lock>, aside) with every other observed line as the resolved run's
   * (redirect 25 (1)) — the answer and a line of stderr
   */
  /** `ticket`: the lines of the ticket the entry takes as the head (D5 waits as the head: a ticket, retired done) */
  expect?: { result?: string; disk: 'pre' | readonly string[]; text?: RegExp; ticket?: readonly string[]; unknown?: string };
}

/**
 * The rows read by a rule of their own (redirect 14, the PM's disposition of D-2 … D-5). Each is for its entry and its
 * points only; every other row is compared by `sameAnswer` (and END_WORD_MAP).
 */
export const ROW_RULES: readonly RowRule[] = [
  {
    entry: 'run_lock_acquire',
    points: ['owner-pid'],
    kind: 'form-4288',
    why: 'D-2: the TS run-lock\'s refusal at owner-pid is #4288\'s form — not taken, the disk unchanged, the text "pid N is not this process". owner-pid is a comparison in the core (ownerPid against process.pid), not an observation: the one unknown that occurs is EINVAL (another pid); EIO / ENOENT occur only by injection. Every value is still run (the answer and the disk compared).',
    sources: [
      'machine-lock-sync.mjs:1753〜1755 (owner-pid: the comparison)',
      'run-lock.ts:318〜320 (the TS text)',
      "docs/design/machine-lock-generation-4559.md:381 (naming is required of the chain's points; #4288's keep #4288's answer)",
      "docs/design/verify-lock-holder-group-4288.md:323 (owner-pid is #4288's point)",
    ],
    anchors: [
      { file: 'scripts/orchestrate/machine-lock-sync.mjs', fn: 'machineLockAcquisition', text: "const pidFault = hooks.fault?.('owner-pid', lockPath, 1);" },
      {
        file: 'src/lib/agent-health/run-lock.ts',
        fn: 'acquireRunLock',
        text: 'return fail(`run-lock: pid ${options.pid ?? process.pid} is not this process',
        near: "handle.unknown?.point === 'owner-pid'",
      },
      { file: 'docs/design/verify-lock-holder-group-4288.md', text: '| `owner-pid` | bash・TS・同期 JS |' },
    ],
  },
  {
    entry: 'run_lock_release',
    points: ['end-link', 'end-tmp', 'gen-tmp-mkdir', 'holder-read', 'release-owner'],
    kind: 'unnamed-4795',
    // redirect 15 (D-7): release-owner is in #4795 too — the same cause; injected at every read (REREAD, D-4)
    reread: true,
    reached: {
      'end-link': "release() → finishEnd (the generation's end): the throw → run-lock.ts:336〜342 deferred, no warn",
      'end-tmp': "release() → finishEnd → the end's tmp: deferred, warned to the core's default warn (run-lock.ts:302〜313 passes none)",
      'gen-tmp-mkdir': "release() → finishEnd → the generation's tmp dir: deferred, warned to the default warn",
      'holder-read': "release() → readGenRecords (§4.2's judgement of the holding): deferred, warned to the default warn",
      'release-owner': "release() → the owner's read, RELEASE_READ_TRIES times: deferred, warned to the default warn",
    },
    why: "D-3 (#4795, the TS's defect, P3): the TS run-lock names nothing of the chain's unknown on its release — acquireRunLock passes no warn to the core and its release turns a throw into deferred. Fixed here as it is: the answer and the disk must match bash's, and the TS must name nothing (when #4795 names them, these rows go red and are rewritten there).",
    anchors: [
      { file: 'src/lib/agent-health/run-lock.ts', fn: 'acquireRunLock', text: "handle = acquireMachineLockSync('run', {" },
      { file: 'src/lib/agent-health/run-lock.ts', fn: 'acquireRunLock', text: "return 'deferred';", near: '} catch {' },
      { file: 'scripts/orchestrate/machine-lock-sync.mjs', fn: 'machineLockAcquisition', text: 'const warn = options.warn ?? (() => {});' },
    ],
    sources: ['run-lock.ts:302〜313 (no warn passed)', "machine-lock-sync.mjs:1706 (the core's default warn does nothing)", 'run-lock.ts:336〜342 (release: a throw is deferred)'],
  },
  ...(['lock_release', 'lock_release_held'] as const).map((entry): RowRule => ({
    entry,
    points: ['release-owner'],
    kind: 'reread',
    why: "D-4 (REREAD, design v4 §2.4.1): the JS's release() reads release-owner up to RELEASE_READ_TRIES times in one call (#4558); bash reads it once. The JS is injected at every read of the judgement (k … k + RELEASE_READ_TRIES − 1): both answer deferred, the <lock> and the generation kept, the point named.",
    sources: ['machine-lock-sync.mjs:2077〜2078 (the reads)', 'machine-lock-sync.mjs:94 (RELEASE_READ_TRIES)'],
    anchors: [
      {
        file: 'scripts/orchestrate/machine-lock-sync.mjs',
        fn: 'machineLockAcquisition',
        text: "for (let i = 1; i < RELEASE_READ_TRIES && current.state === 'unknown'; i++) current = obs.owner('release-owner', lockPath);",
      },
      { file: 'scripts/orchestrate/machine-lock-sync.mjs', text: 'const RELEASE_READ_TRIES = 3;' },
    ],
  })),
  {
    entry: 'lock_release_held',
    points: ['pid'],
    kind: 'bash-only',
    why: "D-5: kill -0 of the caller's own $$ (machine-lock.sh:357, the main shell removes its own record only when it is shown alive): the JS compares process.pid and observes nothing. The bash row is checked by the general rule: the holder is not mistaken, the <lock> and the generation stay (HOLDING_KEPT), no second holder; the answer needs-head (redirect 23: the answer is checked too).",
    sources: ['scripts/lib/machine-lock.sh:357'],
    anchors: [
      {
        file: 'scripts/lib/machine-lock.sh',
        fn: 'lock_release_held',
        text: 'if [ "${BASH_SUBSHELL:-0}" = 0 ] && [ "$LOB_PID" = "$$" ] && [ "$(lock_obs_kill0 pid "$$")" = alive ]; then',
      },
    ],
    expect: { result: 'needs-head', disk: 'pre' },
  },
  {
    entry: 'run_lock_release',
    points: ['pid'],
    kind: 'bash-only',
    why: "D-6 (redirect 15 and its follow-up): the same observation (machine-lock.sh:357) through run_lock_release. needs-head, then run_lock_release releases its own record as the head (D5, RUN_LOCK_RELEASING): released, the <lock> gone, the generation ended `dead` — D5's word, as the JS's D5 ends its own with endDeadGen (releaseAsHead). Fixed with that word: a field left open would be a hole in the table.",
    sources: ['scripts/lib/machine-lock.sh:357', 'scripts/uat/run-lock.sh:577〜584 (needs-head → lock_release_as_head)', 'machine-lock-sync.mjs releaseAsHead → endDeadGen'],
    anchors: [
      {
        file: 'scripts/lib/machine-lock.sh',
        fn: 'lock_release_held',
        text: 'if [ "${BASH_SUBSHELL:-0}" = 0 ] && [ "$LOB_PID" = "$$" ] && [ "$(lock_obs_kill0 pid "$$")" = alive ]; then',
      },
      { file: 'scripts/uat/run-lock.sh', fn: 'run_lock_release', text: 'lock_release_as_head "$dir" "$queue" "${RUN_LOCK_HEAD_BUDGET:-10}" $tokens', near: 'RUN_LOCK_RELEASING=1' },
      { file: 'scripts/orchestrate/machine-lock-sync.mjs', fn: 'endDeadGen', text: 'function endDeadGen(ctx, tokens, codec, hooks, now) {' },
    ],
    // redirect 26 T7: D5 waits as the head (lock_release_as_head → lock_wait_head): a ticket of its own (the scene's
    // acquisition holds ticket 1, so 2), retired done when it ends
    expect: {
      result: 'released',
      disk: ['g000000000001 new -> caller dead'],
      ticket: [
        'locks/<name>.queue/000000000002#done: none -> true',
        'locks/<name>.queue/000000000002#doneAt: none -> <t>',
        'locks/<name>.queue/000000000002#token: none -> caller',
        'locks/<name>.queue/000000000002: none -> file',
      ],
    },
  },
];
export const ruleOf = (r: { entry: string; point: string }): RowRule | undefined => {
  const x = ROW_RULES.find((y) => y.entry === r.entry && y.points.includes(r.point));
  return x && on(`ROW_RULES ${x.kind} ${x.entry}`) ? x : undefined;
};
/** How many of the JS's reads a row injects (REREAD: every read of the judgement). */
export const jsSpan = (r: { entry: string; point: string }): number => {
  const rule = ruleOf(r);
  return rule?.kind === 'reread' || (rule?.reread && r.point === 'release-owner') ? RELEASE_READ_TRIES : 1;
};

/** A row's verdict: the bash run against the JS's (null for a bash-only row or entry), through the row's rule. */
/** bash's unknown is the row's point and errno (bash's name for it: EUNKNOWN outside LOCK_ERRNOS, sameUnknown). */
export const unknownIs = (u: string | null, r: FaultRow): boolean => u !== null && sameUnknown(u, `${r.point} ${r.code}`);
export function judgeRow(r: FaultRow, b: Answer & { err?: string }, j: Answer | null): { ok: boolean; why: string } {
  const rule = ruleOf(r);
  const same = (x: Answer, y: Answer): boolean => eqDisk(x.disk, mappedJsDisk(r.entry, y, r.point)) && eqAnswer(x.result, y.result);
  switch (rule?.kind) {
    case 'bash-only': {
      via('bash-only');
      const want = rule.expect ?? { disk: 'pre' as const };
      const wantDisk = want.disk === 'pre' ? preOf(r).disk : [...want.disk, ...extrasOf(resOf(r).disk), ...(want.ticket ?? [])].sort();
      return {
        ok:
          eqDisk(b.disk, wantDisk) &&
          (want.result === undefined || eqAnswer(b.result, want.result)) &&
          (want.text === undefined || (note('naming'), want.text.test(b.err ?? ''))) &&
          // redirect 27 (1): the unknown compared (none unless the rule names one)
          (note('naming'), b.unknown === (want.unknown ?? null)),
        why: `${rule.kind}: ${b.result}|${b.unknown} disk ${JSON.stringify(b.disk)}`,
      };
    }
    case 'form-4288':
      via('form-4288');
      if (!j) return { ok: false, why: 'form-4288 without the JS' };
      return {
        // redirect 24 C7: the point and the errno named (not the point alone)
        ok: same(b, j) && b.result === 'not acquired' && (note('naming'), unknownIs(b.unknown, r)) && /\bpid \d+ is not this process\b/.test(j.text ?? ''),
        why: `form-4288: bash ${b.result}|${b.unknown} js ${j.result}|${j.text ?? ''}`,
      };
    case 'unnamed-4795':
      if (!j) return { ok: false, why: 'unnamed-4795 without the JS' };
      // a value the read resolves (valueClass: absent, exists …) and bash names nothing: compared as any row. Any other value (an EEXIST of an exclusive create, end-tmp, too) must be named, point and errno
      // redirect 27 (1): a resolved value is compared as any row whether bash names it or not (an unknown named for it is red)
      via(valueClass(r.point, r.code) !== 'unknown' ? 'unnamed-4795 resolved' : 'unnamed-4795 unknown');
      if (valueClass(r.point, r.code) !== 'unknown' && on('unnamed-4795 resolved value'))
        return { ok: sameAnswer(b, j, r.entry, r.point), why: 'unnamed-4795 (a resolved value: compared as any row)' };
      // redirect 24 C7: an unknown must be named by bash, point and errno (an unnamed bash is not passed by the JS's silence)
      return { ok: same(b, j) && (note('naming'), unknownIs(b.unknown, r)) && j.unknown === null, why: `unnamed-4795: bash ${b.unknown} js ${j.unknown}` };
    default:
      via('reread');
      if (!j) return { ok: false, why: 'no JS to compare with' };
      return { ok: sameAnswer(b, j, r.entry, r.point), why: `bash ${b.result}|${b.unknown}|${JSON.stringify(b.disk)} js ${j.result}|${j.unknown}|${JSON.stringify(j.disk)}` };
  }
}

// ------------------------------------------------------------------------------------------- the bash rows' own readings

/**
 * The rows of the entries the JS has no pair for, read by a form of their own (redirect 16, the PM's disposition of the
 * red list R2 … R10). None leaves a field unasked: each compares the answer and the disk with a run it names (the
 * resolved run, the core's entry, the release after it), or reads a naming the function has.
 * - form (R4, R6): the entry's own naming — a variable, a stage, an answer the design's row gives, a line of stderr
 * - read-again (R5): the unknown read is not read as empty — the point is reached again, and the answer and the disk are
 *   the resolved run's
 * - as-core (R10, and the product's last listing): the product's entry is the core's under lib.sh — the answer, the
 *   unknown and the disk are the core entry's (which the JS's pair checks)
 */
export type BashRowKind = 'read-again' | 'as-core';
export interface BashRowRule {
  entries: readonly string[];
  points: readonly string[];
  kind: BashRowKind;
  why: string;
  sources: readonly string[];
  /** as-core: the core's entry, and the product's word for each of the core's answers (lib.sh's PRODUCT_LOCK_RESULT) */
  core?: string;
  words?: Readonly<Record<string, string>>;
  /** redirect 24 C1 (a): the rule reads every point of its entries (as-core: the entry is the core's under another name) */
  allPoints?: boolean;
  /** as-core: the entry's own reads of a point before the core's (the core's k is the row's k minus this) */
  shift?: Readonly<Record<string, number>>;
  /** read-again: a row whose unknown is named passes by the naming (redirect 22: the poll's listing, named or read again) */
  orNamed?: boolean;
  /** read-again: the value that is the point's evidence of the resolved reading, not an unknown (default ESRCH: kill -0) */
  evidence?: string;
  /** read-again with orNamed: the answer of a named row (redirect 25 (3): fixed — that poll not the head) */
  namedResult?: string;
  /**
   * read-again with orNamed: the k whose named poll took no ticket (the listing inside lock_take_ticket, before the link):
   * the disk the scene's at fault_on (redirect 26 T5); at any other k the ticket was taken and is withdrawn done — the
   * resolved disk
   */
  namedPreK?: readonly number[];
  /** redirect 29 F2: where the code names the unknown the named branch requires (LOCK_UNKNOWN, point and errno) */
  namedBy?: SourceAnchor;
  /**
   * read-again (not named): the k whose failed listing came after the ticket's link — lock_take_ticket withdraws the
   * ticket and the next try takes another (design 4288 :383 取り下げる): the resolved disk with ticket 1 done and ticket 2
   * taken (redirect 28 (2); the heavy table's k only — its registry is the heavy one, HEAVY_REGISTRY)
   */
  withdrawnK?: { k: readonly number[]; source: { file: string; line: number; claim: string } };
  /**
   * as-core: the entry's own owner fields, by their value (redirect 25 (1)): the core writes no such field, so a line that
   * adds or removes exactly this value is the entry's, not a difference; any other value of the field stays a difference
   */
  ownFields?: Readonly<Record<string, string>>;
  /** as-core: the entry's answer read from the core's disk (a summary line there or not), where no core answer maps to it */
  answerByDisk?: { line: string; present: string; absent: string };
  /** the code the rule rests on, pinned by function and text */
  anchors?: readonly SourceAnchor[];
}
/** run_lock_set_pid's stage per point (run-lock.sh's notes on RUN_LOCK_STAGE; design verify-lock-holder-group-4288.md's handoff rows) */
export const SET_PID_STAGE: Readonly<Record<string, string>> = {
  'handoff-read': 'token',
  'handoff-group': 'group',
  'handoff-token': 'token',
  'handoff-publish': 'mv',
  'handoff-verify': 'verify-unreadable',
  'handoff-signal': 'signal',
};
export const BASH_ROW_RULES: readonly BashRowRule[] = [
  // redirect 24 C1 (a): the entries that are a core entry under another name — every point read as the core's (whose
  // rows the JS's pair checks in this table: BASH_SCENARIOS[core].js), the answer through the entry's own words
  {
    entries: ['product_lock_acquire'],
    points: [],
    allPoints: true,
    kind: 'as-core',
    // the core's lock_acquire_path itself, budget 0 (the lock_acquire_path scene), not lock_acquire (another budget and path)
    core: 'lock_acquire_path',
    // lib.sh's own owner fields (LOCK_OWNER_EXTRA: label=<label>, lstart=<ps lstart>): the scene's label is `t`
    ownFields: { label: 't', lstart: '<t>' },
    // product_lock_acquire: `acquired` when held, `refused` when lock_acquire_path returned 1 (lib.sh:285・:292)
    words: { acquired: 'acquired', 'not acquired': 'refused' },
    why: "C1 (a), R4, R10: product_lock_acquire is lock_acquire_path under lib.sh (budget 0, one try as the head): the answer, the unknown and the disk are lock_acquire_path's (budget 0), whose rows the JS's pair checks (写し元の核は JS との差分の表で確かめ済み: BASH_SCENARIOS[core].js)",
    sources: ['scripts/agent-health/product/lib.sh product_lock_acquire (lock_acquire_path)'],
    anchors: [{ file: 'scripts/agent-health/product/lib.sh', fn: 'product_lock_acquire', text: 'if lock_acquire_path "$dir" "$(product_lock_queue_dir)" 0; then' }],
  },
  {
    entries: ['product_lock_recover_only'],
    points: [],
    allPoints: true,
    kind: 'as-core',
    core: 'lock_recover_only',
    why: "C1 (a), R10: product_lock_recover_only is lock_recover_only under lib.sh: the answer, the unknown and the disk are the core's, whose rows the JS's pair checks (写し元の核は JS との差分の表で確かめ済み: BASH_SCENARIOS[core].js)",
    sources: ['scripts/agent-health/product/lib.sh product_lock_recover_only (lock_recover_only)'],
    anchors: [{ file: 'scripts/agent-health/product/lib.sh', text: '#   recover   lock_recover_only (the deadline guard): recovers a dead holder' }],
  },
  {
    entries: ['product_lock_release'],
    points: [],
    allPoints: true,
    kind: 'as-core',
    core: 'lock_release_held',
    // lib.sh's own owner fields (LOCK_OWNER_EXTRA: label=<label>, lstart=<ps lstart>): the scene's label is `t`
    ownFields: { label: 't', lstart: '<t>' },
    why: "C1 (a): product_lock_release is lock_release_held under lib.sh: the answer, the unknown and the disk are the core's, whose rows the JS's pair checks (写し元の核は JS との差分の表で確かめ済み: BASH_SCENARIOS[core].js)",
    sources: ['scripts/agent-health/product/lib.sh product_lock_release (lock_release_held)'],
    anchors: [{ file: 'scripts/agent-health/product/lib.sh', text: 'lock_release_held "$(product_lock_dir)" || true' }],
  },
  {
    entries: ['lock_cleanup_on_exit'],
    points: [],
    allPoints: true,
    kind: 'as-core',
    core: 'lock_release',
    // the trap reads release-owner once itself before lock_release does (verify-run.sh lock_cleanup_on_exit): its #1 is
    // its own (ANSWER_TABLE), its #k+1 lock_release's #k
    shift: { 'release-owner': 1 },
    // redirect 25 P3: the trap answers nothing (an EXIT trap) and lock_release's 1 is both kept and released-unended, so
    // no word of the core's answer is the trap's: the scene answers what the trap left (the <lock> there or not), and
    // the core's run says the same by its disk (its `lock none -> caller` line) — an answer that is not one word for all
    answerByDisk: { line: 'lock none -> caller', present: 'kept', absent: 'released' },
    why: "C1 (a), C5: the EXIT trap releases the held lock through lock_release (after lock_process_undrained, which has nothing to drain here): the unknown and the disk are lock_release's, whose rows the JS's pair checks (写し元の核は JS との差分の表で確かめ済み: BASH_SCENARIOS[core].js)",
    sources: ['.claude/skills/cmate-verify/scripts/verify-run.sh lock_cleanup_on_exit (lock_release)'],
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_cleanup_on_exit', text: 'lock_release "$LOCK_HELD_PATH" "$LOCK_HELD_TOKEN"' }],
  },
  {
    entries: ['lock_process_undrained'],
    points: [],
    allPoints: true,
    kind: 'as-core',
    core: 'lock_release',
    // the scene prints released when the undrained lock was released, kept when it was kept (lock_release's 0 / 1)
    words: { rc0: 'released', rc1: 'kept' },
    why: "C1 (a): lock_process_undrained releases each undrained lock through lock_release once its group drained (§2.5): the unknown and the disk are lock_release's, whose rows the JS's pair checks (写し元の核は JS との差分の表で確かめ済み: BASH_SCENARIOS[core].js)",
    sources: ['.claude/skills/cmate-verify/scripts/verify-run.sh lock_process_undrained (lock_drain_group && lock_release)'],
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_process_undrained',
        text: 'if lock_drain_group "$lpu_g" 1 && lock_release "$lpu_p" "$lpu_t"; then continue; fi',
      },
    ],
  },
  {
    entries: ['lock_drain_group', 'lock_stop_gate'],
    points: ['group'],
    kind: 'read-again',
    why: "R5: the group's unknown is not read as empty (design `group` row) — the group is read again, and the drained answer comes from that read",
    sources: ['docs/design/verify-lock-holder-group-4288.md `group` row (空と読まない)', 'docs/design/machine-lock-generation-4559.md:381 (the read again)'],
  },
  {
    entries: ['lock_wait_head'],
    points: ['list-queue'],
    kind: 'read-again',
    orNamed: true,
    // redirect 25 (3): a named poll is not the head and the budget (0) ends it — return 1, the own ticket retired
    // (lock_wait_head: `lock_retire_own_ticket; return 1` past the deadline); no blocker named (rc1, not `rc1 blocked`)
    namedResult: 'rc1',
    // redirect 26 T5: k = 1 is lock_take_ticket's listing before its link (design list-queue row :292 その周回は先頭にならない:
    // no ticket taken); a later k is the head's listing after the ticket (withdrawn done past the deadline)
    namedPreK: [1],
    namedBy: { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_wait_head', text: 'lock_note_unknown list-queue "$lwh_queue" "$LOL_CODE"' },
    withdrawnK: { k: [2], source: { file: 'docs/design/verify-lock-holder-group-4288.md', line: 383, claim: '取り下げる' } },
    // a queue that is not there is no queue (lock_obs_list reads ENOENT as listed, empty): the resolved run
    evidence: 'ENOENT',
    why: "Redirect 22 (the heavy table's k = 2): lock_wait_head's listing of the queue is per poll — a failed one is noted (lock_note_unknown) and that poll is not the head (design `list-queue` row: その周回は先頭にならない); the next poll clears LOCK_UNKNOWN and lists again. When a later listing reads, the wait ends as without the fault and nothing is left unknown — as the JS's D5 (lock_release_as_head's row list-queue#2, JS released|null) and the acquisition's wait (lock_acquire list-queue#2, JS acquired|null). So a row is named, or read again (more listings) to the resolved answer",
    sources: [
      'docs/design/verify-lock-holder-group-4288.md `list-queue` row (札が無いと読まない: その周回は先頭にならない)',
      '.claude/skills/cmate-verify/scripts/verify-run.sh lock_wait_head (LOCK_UNKNOWN="" per poll; lock_note_unknown list-queue)',
    ],
    anchors: [
      { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_wait_head', text: 'LOCK_UNKNOWN=""', near: 'while :; do' },
      { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_wait_head', text: 'lock_note_unknown list-queue "$lwh_queue" "$LOL_CODE"' },
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_wait_head',
        text: 'lock_retire_own_ticket',
        near: 'if [ "$(lock_now_ms)" -ge "$lwh_deadline" ]; then',
      },
      { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_take_ticket', text: 'if ! lock_ticket_names "$1"; then LTT_UNKNOWN=$LTN_CODE; return 0; fi' },
      { file: 'docs/design/verify-lock-holder-group-4288.md', text: '| `list-queue` | bash・TS・同期 JS |' },
    ],
  },
];
export const bashRuleOf = (r: { entry: string; point: string }): BashRowRule | undefined => {
  const x = BASH_ROW_RULES.find((y) => y.entries.includes(r.entry) && (y.allPoints || y.points.includes(r.point)));
  return x && !removed(`BASH_ROW_RULES ${ruleId(x)}`) ? x : undefined;
};

/** R2: the one temporary an acquisition may leave — its own `.owner-<token>` after owner-unlink failed (#4288 F16) */
export const ownOwnerTmp = (r: FaultRow, b: Run, lock: string): boolean =>
  r.point === 'owner-unlink' && b.result === 'acquired' && b.token !== '' && JSON.stringify(b.tmpNew) === JSON.stringify([`${lock}/.owner-${b.token}`]);

const sceneRuns = new Map<string, Run>();
/** One scene's run without a fault (cached): the entry's own (`''`) or one of its G1 scenes. */
export function sceneRun(entry: string, name = ''): Run {
  const k = `${entry}@${name}`;
  let x = sceneRuns.get(k);
  if (!x) sceneRuns.set(k, (x = runBashScene(name ? G1_SCENES[entry][name] : BASH_SCENARIOS[entry], discoverySpec())));
  return x;
}
/** The entry's run without a fault (cached per entry): its own scene's (BASH_SCENARIOS) — the same run as sceneRun(entry). */
export function resolvedRun(entry: string): Run {
  return sceneRun(entry);
}
const unionReaches = new Map<string, Map<string, number>>();
/**
 * G1 (PR-3c-3): the points all the entry's scenes reach (its own and its G1_SCENES) — a point its own scene reaches keeps
 * its own count, one only another scene reaches has the largest count of those. Read by the G1 ratchets only (the
 * table's UNREACHED_FIXED and the G1 test); every other reader takes the own scene's reach (resolvedRun), whose rows
 * run on that scene (review r1: a union read there would make rows that never reach their point).
 */
export function unionReach(entry: string): Map<string, number> {
  let reach = unionReaches.get(entry);
  if (!reach) {
    const own = sceneRun(entry).reach;
    reach = new Map(own);
    for (const [name] of scenesOf(entry).slice(1))
      for (const [p, n] of sceneRun(entry, name).reach) if (!own.has(p)) reach.set(p, Math.max(n, reach.get(p) ?? 0));
    unionReaches.set(entry, reach);
  }
  return reach;
}
/** The scene stopped where the entry is called (fault_on): the disk the entry was given (redirect 25 (1), 'pre'). */
const preRuns = new Map<string, Run>();
export function preRun(entry: string, scene = ''): Run {
  const k = `${entry}@${scene}`;
  let x = preRuns.get(k);
  if (!x) {
    const sc = scene ? G1_SCENES[entry][scene] : BASH_SCENARIOS[entry];
    preRuns.set(k, (x = runBashScene({ ...sc, bash: `fault_on() { echo "R=pre"; echo "U="; echo "PID=$$"; exit 0; }\n${sc.bash}` }, discoverySpec())));
  }
  return x;
}
/** G1: the scene a row runs on — the entry's own, or the G1 scene it names. */
export const sceneOf = (r: FaultRow): Scene => (r.scene ? G1_SCENES[r.entry][r.scene] : BASH_SCENARIOS[r.entry]);
/** G1: the run a row is compared with — its scene's run without a fault (the own scene's: resolvedRun). */
const resOf = (r: FaultRow): Run => (r.scene ? sceneRun(r.entry, r.scene) : resolvedRun(r.entry));
/** G1: the disk its scene gave the entry (preRun of the row's scene). */
const preOf = (r: FaultRow): Run => preRun(r.entry, r.scene ?? '');
// redirect 27 (1): the unknown too, on every path (a read again to the resolved answer that leaves LOCK_UNKNOWN is not it)
// redirect 27b: every part evaluated (a disk that differs does not leave the answer unchecked)
const sameRun = (x: Answer, y: Answer): boolean => {
  const d = eqDisk(x.disk, y.disk);
  const a = eqAnswer(x.result, y.result);
  note('naming');
  return d && a && sameUnknown(x.unknown, y.unknown);
};

/**
 * A row of an entry without a JS pair, read by its bash rule: null when it holds, else what failed. `res` is the run the
 * rule compares with (the core entry's run of the same fault for as-core, the entry's run without a fault otherwise).
 */
export function judgeBashRow(brule: BashRowRule, r: FaultRow, b: Run, res: Run): string | null {
  const got = `R=${b.result} U=${b.unknown} disk=${JSON.stringify(b.disk)}`;
  switch (brule.kind) {
    case 'read-again': {
      // redirect 22: where the rule allows it, a row whose unknown is named passes as the naming check passes it; one
      // not named must have been read again to the resolved answer (never an unknown dropped without a new read)
      // redirect 23 P2-1: named AND that poll not the head (not the resolved answer) AND nothing taken or removed
      // redirect 25 (3): all three — named, the answer fixed (namedResult: that poll not the head) and the disk the resolved one
      if (brule.orNamed && bashNamed(b, r.point, r.code) && on(`orNamed ${ruleId(brule)}`)) {
        via('read-again named');
        const pre = brule.namedPreK?.includes(r.k) ?? false;
        const wantDisk = pre ? preOf(r).disk : res.disk;
        // redirect 27 (1): the unknown is this row's point and errno (not another errno, not another point)
        // redirect 29 F2: and it is there — the naming is LOCK_UNKNOWN (namedBy: lock_wait_head's lock_note_unknown
        // list-queue), not a line of stderr with the unknown dropped
        return eqAnswer(b.result, brule.namedResult ?? '') && eqDisk(b.disk, wantDisk) && (note('naming'), unknownIs(b.unknown, r))
          ? null
          : `read-again (named): ${got} — want R=${brule.namedResult} and the ${pre ? "scene's (no ticket taken)" : 'resolved'} disk ${JSON.stringify(wantDisk)}`;
      }
      // the point's evidence of the resolved reading (ESRCH: kill -0's group is empty; ENOENT: no queue, the listing is
      // empty) is no unknown: the run is the resolved one, not read again
      const ev = r.code === (brule.evidence ?? 'ESRCH') && on(`evidence ${ruleId(brule)}`);
      const again = ev ? true : (b.reach.get(r.point) ?? 0) > (res.reach.get(r.point) ?? 0);
      const ref = !ev && brule.withdrawnK?.k.includes(r.k) && on(`withdrawn ${ruleId(brule)}`) ? { ...res, disk: withdrawnDisk(res.disk) } : res;
      via(ref !== res ? 'withdrawn' : ev ? 'read-again evidence' : 'read-again again');
      return sameRun(b, ref) && again ? null : `read-again: ${got} reach ${b.reach.get(r.point) ?? 0} resolved ${res.result} reach ${res.reach.get(r.point) ?? 0}`;
    }
    case 'as-core': {
      via('as-core');
      // redirect 23 P3: the core's run must have reached the same k (else its answer is not the same fault's); a k the
      // shift takes to 0 is the entry's own read (the answer table's), never the core's no-fault run (review B2 Q4)
      const ck = coreK(brule, r);
      if (ck !== r.k) hit(`shift ${ruleId(brule)}`);
      if (ck < 1) return `as-core ${brule.core}: ${r.point}#${r.k} is the entry's own read (k ${ck} at the core)`;
      if ((res.reach.get(r.point) ?? 0) < ck) return `as-core ${brule.core}: the core did not reach ${r.point}#${ck}`;
      const word = brule.words?.[res.result] !== undefined && on(`words ${ruleId(brule)}`) ? brule.words[res.result] : undefined;
      const own = b.disk;
      const withOwn = withOwnFields(brule, res.disk, brule.ownFields ? preOf(r).disk : []);
      const coreDisk = withOwn.length !== res.disk.length && !on(`ownFields ${ruleId(brule)}`) ? res.disk : withOwn;
      const abd = brule.answerByDisk && on(`answerByDisk ${ruleId(brule)}`) ? brule.answerByDisk : undefined;
      const want = abd ? (res.disk.includes(abd.line) ? abd.present : abd.absent) : (word ?? res.result);
      return sameRun({ ...b, disk: own }, { ...res, result: want, disk: coreDisk }) && (note('naming'), b.unknown === res.unknown)
        ? null
        : `as-core ${brule.core}: ${got} core R=${res.result} U=${res.unknown} disk=${JSON.stringify(res.disk)}`;
    }
  }
}

// ------------------------------------------------------------------------------------------- one row, run and checked

/** The resolved disk of a wait whose first ticket was withdrawn (done) and the next taken — retired done at the end. */
export function withdrawnDisk(res: readonly string[]): string[] {
  return [...res, ...res.filter((l) => l.includes('.queue/000000000001')).map((l) => l.replace('/000000000001', '/000000000002'))].sort();
}
/** bash named <point> and <code> somewhere it answers: R, LOCK_UNKNOWN or a line of stderr (the forms differ by function). */
export function bashNamed(b: Run, point: string, code: string): boolean {
  note('naming');
  const p = point.replace(/[-]/g, '\\-');
  const c = LOCK_ERRNOS.has(code) ? code : `(?:${code}|EUNKNOWN)`;
  const re = new RegExp(`(^|[^a-z-])${p}([^a-z-][^\\n]*)?\\b${c}\\b`, 'm');
  return [b.result, b.unknown ?? '', b.err].some((t) => re.test(t));
}

export interface RowFailure {
  /** the kind of the failure (the red list groups by it with the point and the entry) */
  kind: 'not-hit' | 'no-answer' | 'sh-error' | 'tmp-left' | 'rule' | 'diff' | 'known' | 'unnamed' | 'child-left' | 'unobserved';
  detail: string;
}
export interface RowResult {
  row: FaultRow;
  bash: { result: string; unknown: string | null; disk: string[]; tmpLeft: string[]; reach: number };
  js: { result: string; unknown: string | null; disk: string[]; reach: number } | null;
  failures: RowFailure[];
  /** the bash run itself, what it was judged against, and the checks the judgement evaluated (redirect 23) */
  run: Run;
  ctx: RowCtx;
  checked: Check[];
  /** redirect 25 (4): the reading and exception rules that took effect on the row (the registry) */
  hits: string[];
}

/** Runs one row (bash, and the JS where the entry has a pair and the row's rule compares with it) and checks it. */
export function runRow(r: FaultRow): RowResult {
  BASH_SCENARIOS[r.entry].newRow?.();
  const sc = sceneOf(r);
  const b = runBashScene(sc, `${discoverySpec()} ${r.point}#${r.k}=${r.code}`);
  const f: RowFailure[] = [];
  if ((b.reach.get(r.point) ?? 0) < r.k) f.push({ kind: 'not-hit', detail: `reached ${b.reach.get(r.point) ?? 0} < k` });
  if (b.result.startsWith('exit ')) f.push({ kind: 'no-answer', detail: b.result });
  if (b.unobserved?.length) f.push({ kind: 'unobserved', detail: `touched and not observed: ${b.unobserved.join(',')}` });
  if (b.kidsLeft?.length) f.push({ kind: 'child-left', detail: `children alive at the run's end (killed): ${b.kidsLeft.join(',')}` });
  if (/command not found|syntax error|unbound variable/.test(b.err))
    f.push({ kind: 'sh-error', detail: b.err.split('\n').find((l) => /command not found|syntax error|unbound variable/.test(l)) ?? '' });
  if (b.tmpLeft.length) {
    if (sc.release && ownOwnerTmp(r, b, sc.lock ?? 'x.lock')) {
      // R2: the own `.owner-<token>` goes with the release (#4288 F16) — the same row, released
      const rel = runBashScene({ ...sc, bash: `${sc.bash}\n${sc.release}` }, `${discoverySpec()} ${r.point}#${r.k}=${r.code}`);
      if (rel.tmpNew.length || rel.disk.some((d) => d.startsWith('lock ')))
        f.push({ kind: 'tmp-left', detail: `after the release: tmp ${rel.tmpNew.join(',')} disk ${JSON.stringify(rel.disk)}` });
    } else f.push({ kind: 'tmp-left', detail: b.tmpLeft.join(',') });
  }
  const ctx = ctxOf(r);
  const v = judge(r, b, ctx);
  return {
    row: r,
    bash: { result: b.result, unknown: b.unknown, disk: b.disk, tmpLeft: b.tmpLeft, reach: b.reach.get(r.point) ?? 0 },
    js: ctx.js ? { result: ctx.js.result, unknown: ctx.js.unknown, disk: ctx.js.disk, reach: ctx.js.reach?.get(r.point) ?? 0 } : null,
    failures: [...f, ...v.failures],
    run: b,
    ctx,
    checked: v.checked,
    hits: v.hits,
  };
}

/**
 * What a row is judged against, made by the rules in force (redirect 27 (2): with a rule taken out, it is made again —
 * the JS's reads (REREAD's span), the core's k (the shift), the resolved run or the core's).
 */
export function ctxOf(r: FaultRow): RowCtx {
  const sc = sceneOf(r);
  const rule = ruleOf(r);
  const brule = sc.js ? undefined : bashRuleOf(r);
  const js = sc.js && rule?.kind !== 'bash-only' ? runJsScene(sc, { ...r, span: jsSpan(r) }) : null;
  const res =
    sc.js || answerRowOf(r)
      ? sc.js
        ? null
        : resOf(r)
      : brule?.kind === 'as-core'
        ? runBashScene(coreSceneOf(brule.core ?? '', r.scene), `${discoverySpec()} ${r.point}#${coreK(brule, r)}=${r.code}`)
        : resOf(r);
  return { js, res };
}
/** G1: the core entry's scene of the same name as the row's (its own when the core has none of that name). */
const coreSceneOf = (core: string, scene?: string): Scene => (scene && G1_SCENES[core]?.[scene]) || BASH_SCENARIOS[core];
/** What a row is judged against: the JS's answer (a pair), or the run it compares with (the core's for as-core, else the resolved run). */
export interface RowCtx {
  js: (Answer & { reach?: Map<string, number> }) | null;
  res: Run | null;
}
/** The row's judgement, pure (no bash, no JS run): the failures of the comparison and the checks it evaluated. */
/**
 * Redirect 26 T2: the points whose unknown an entry names on stderr only (its answer carries no unknown) — the word it
 * names the point by, from the line that writes it. A row of one, unknown and reached, with no unknown in its answer,
 * must name the word and the errno on one stderr line.
 */
export const STDERR_NAMING: ReadonlyArray<{ points: readonly string[]; word: string; anchor: SourceAnchor }> = [
  {
    points: ['release-list', 'gone-lstat', 'gone-owner', 'reclaim-owner', 'reclaim-rename'],
    word: 'machine-lock-gone-unreadable',
    anchor: {
      file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
      fn: 'lock_release_own_gone',
      text: 'echo "verify-run: machine-lock-gone-unreadable $LGC_PATH $LGC_CODE" >&2',
    },
  },
];
export function stderrNamingFails(r: FaultRow, b: Run): string | null {
  if (b.unknown !== null || valueClass(r.point, r.code) !== 'unknown' || (b.reach.get(r.point) ?? 0) < r.k) return null;
  // an answer that names the errno itself (lock_reclaim_gone's `unknown <path> <errno>`, for its caller to print) is judged by it
  if (new RegExp(`\\b${bashErrno(r.code)}\\b`).test(b.result)) return null;
  const n = STDERR_NAMING.find((x) => x.points.includes(r.point));
  if (!n) return null;
  if (!on(`stderrNaming ${n.word}`)) return null;
  note('naming');
  const re = new RegExp(`${n.word}\\b[^\\n]*\\b${bashErrno(r.code)}\\b`);
  return re.test(b.err) ? null : `stderr naming: no line naming ${n.word} and ${bashErrno(r.code)}`;
}
export function judge(r: FaultRow, b: Run, ctx: RowCtx): { failures: RowFailure[]; checked: Check[]; hits: string[]; path: JudgePath | null } {
  const prev = PATH_NOW;
  PATH_NOW = null;
  try {
    const { value, checked, hits } = recording((): RowFailure[] => {
      const f = judgeAnswer(r, b, ctx);
      const why = stderrNamingFails(r, b);
      return why ? [...f, { kind: 'unnamed', detail: why }] : f;
    });
    return { failures: value, checked, hits, path: PATH_NOW };
  } finally {
    PATH_NOW = prev;
  }
}
function judgeAnswer(r: FaultRow, b: Run, ctx: RowCtx): RowFailure[] {
  {
    const rule = ruleOf(r);
    const j = ctx.js;
    if (rule) {
      const v = judgeRow(r, b, j);
      return v.ok ? [] : [{ kind: 'rule', detail: `${rule.kind}: ${v.why}` }];
    }
    if (sceneOf(r)?.js) {
      via('JS diff');
      if (!j) return [{ kind: 'diff', detail: 'no JS answer' }];
      if (sameAnswer(b, j, r.entry, r.point)) return [];
      const kd = KNOWN_DIVERGENCE.find((x) => (x.entry === '*' || x.entry === r.entry) && x.when(r));
      return [
        {
          kind: kd ? 'known' : 'diff',
          detail: `bash ${b.result}|${b.unknown}|${JSON.stringify(b.disk)} js ${j.result}|${j.unknown}|${JSON.stringify(j.disk)}${(j.reach?.get(r.point) ?? r.k) >= r.k ? '' : ' (js not reached)'}`,
        },
      ];
    }
    const brule = bashRuleOf(r);
    if (!ctx.res) return [{ kind: 'rule', detail: 'no run to compare with' }];
    if (ANSWER_ENTRIES.has(r.entry) || answerRowOf(r)) {
      // redirect 24 C1 (b): the answer the design's row gives
      via('ANSWER_TABLE');
      const why = judgeByTable(r, b, ctx.res);
      return why ? [{ kind: 'rule', detail: why }] : [];
    }
    if (brule && on(`BASH_ROW_RULES ${ruleId(brule)}`)) {
      const why = judgeBashRow(brule, r, b, ctx.res);
      return why ? [{ kind: 'rule', detail: why }] : [];
    }
    // redirect 25 P3: no default reading — a row of an entry with no JS pair, no rule and no table row is red
    return [{ kind: 'rule', detail: `no rule, no JS pair and no answer row for ${r.entry} ${r.point}` }];
  }
}
/**
 * The core's disk with the entry's own owner fields (as-core `ownFields`) on every owner the core created or removed:
 * the entry writes them on each owner it writes (lib.sh LOCK_OWNER_EXTRA), so they are expected exactly there — a field
 * on another path, another value or one missing stays a difference (redirect 25 (2): not taken out of the entry's disk).
 */
export function withOwnFields(brule: BashRowRule, disk: readonly string[], entryPre: readonly string[] = []): string[] {
  const own = Object.entries(brule.ownFields ?? {});
  if (!own.length) return [...disk];
  const out = [...disk];
  for (const d of disk) {
    // an owner record: <gen>/owner(.h<k>), <lock>/owner, or its temporary in gen.tmp (`…owner.<n>`, `…h<k>.<n>`)
    const m = /^(\S+\/owner(?:\.h\d+)?|\S+\.gen\.tmp\/\S+\.(?:owner|h\d+)\.<n>): (none|file) -> (none|file)$/.exec(d);
    if (!m || m[2] === m[3]) continue;
    // redirect 26 T6: a tomb carries none of the caller's lines (machine-lock.sh lock_format_owner: `[ -n "${6:-}" ] ||`)
    if (disk.includes(`${m[1]}#tomb: none -> 1`)) continue;
    for (const [f, v] of own) {
      // an owner the entry created carries the field; one it removed carries it only if the entry's scene wrote it
      // before fault_on (its pre lines), not one the scene's prepare wrote (a dead holder's record of the test's own)
      if (m[2] === 'none') out.push(`${m[1]}#${f}: none -> ${v}`);
      else if (entryPre.includes(`${m[1]}#${f}: none -> ${v}`)) out.push(`${m[1]}#${f}: ${v} -> none`);
    }
  }
  return out.sort();
}
/** Every reading and exception rule defined, by its name in the registry (redirect 25 (4): each must take effect on a row). */
/** Redirect 28 (2): the rules whose rows are the heavy table's only (pinned in HEAVY_REGISTRY, checked by the heavy run). */
export function heavyOnlyRuleIds(): string[] {
  return BASH_ROW_RULES.filter((x) => x.withdrawnK).map((x) => `withdrawn ${ruleId(x)}`);
}
export function definedRuleIds(): string[] {
  const out = new Set<string>(['END_WORD_MAP', 'EUNKNOWN', 'unnamed-4795 resolved value', ...STDERR_NAMING.map((x) => `stderrNaming ${x.word}`)]);
  for (const x of ROW_RULES) out.add(`ROW_RULES ${x.kind} ${x.entry}`);
  for (const x of BASH_ROW_RULES) {
    const id = ruleId(x);
    out.add(`BASH_ROW_RULES ${id}`);
    if (x.shift) out.add(`shift ${id}`);
    if (x.words) out.add(`words ${id}`);
    if (x.ownFields) out.add(`ownFields ${id}`);
    if (x.answerByDisk) out.add(`answerByDisk ${id}`);
    if (x.orNamed) out.add(`orNamed ${id}`);
    if (x.kind === 'read-again') out.add(`evidence ${id}`);
    if (x.withdrawnK) out.add(`withdrawn ${id}`);
  }
  for (const a of ANSWER_TABLE) out.add(answerRowId(a));
  return [...out].sort();
}
/** A rule's name in the registry. */
export const ruleId = (x: BashRowRule): string => `${x.kind} ${x.entries.join(',')} ${x.allPoints ? '*' : x.points.join(',')}`;

/**
 * The checks a row's path evaluates, read from the rules alone (no run): the heavy table's rows are counted by it. A
 * row that runs records its own (`judge`), which must include these.
 */
export function planOf(r: FaultRow): Check[] {
  const rule = ruleOf(r);
  const out = new Set<Check>();
  if (rule?.kind === 'bash-only') {
    out.add('disk');
    if (rule.expect?.result !== undefined) out.add('answer');
    if (rule.expect?.text !== undefined) out.add('naming');
  } else if (rule || sceneOf(r)?.js || ANSWER_ENTRIES.has(r.entry) || answerRowOf(r)) {
    for (const c of ['answer', 'disk', 'naming'] as const) out.add(c);
  } else {
    // redirect 29 F3: a row with no rule plans nothing (judge has no default reading: it is red)
    const brule = bashRuleOf(r);
    if (brule?.kind === 'read-again') {
      out.add('answer').add('disk');
      if (brule.orNamed) out.add('naming');
    } else if (brule?.kind === 'as-core') out.add('answer').add('disk').add('naming');
  }
  return [...out].sort();
}

// ------------------------------------------------------------------------------------------- C1 (b): the answer table
/** The core's k of an as-core row: the row's k less the entry's own reads of the point before the core's. */
export const coreK = (brule: BashRowRule, r: FaultRow): number => (removed(`shift ${ruleId(brule)}`) ? r.k : r.k - (brule.shift?.[r.point] ?? 0));

/**
 * The value an injected errno is at its point (the observation's three values, design 4288 §2.8): ENOENT is absent,
 * EEXIST exists, and at a `kill -0` point ESRCH is gone and EPERM alive; every other is unknown. The `kill -0` points are
 * read from the enumerated files' text (`lock_obs_kill0 <point>`), not listed by hand.
 */
export type ValueClass = 'unknown' | 'absent' | 'exists' | 'gone' | 'alive';
let killPointsCache: Set<string> | null = null;
export function killPoints(): Set<string> {
  if (killPointsCache) return killPointsCache;
  const out = new Set<string>();
  for (const rel of Object.values(ENUM_FILES)) for (const m of fs.readFileSync(path.join(REPO, rel), 'utf8').matchAll(/\block_obs_kill0\s+([a-z][a-z0-9-]*)\b/g)) out.add(m[1]);
  return (killPointsCache = out);
}
/**
 * The points whose design row (4288 §2.8) is an exclusive create (排他作成): an EEXIST there is the create failing, an
 * unknown, not the thing found there (end-link's row says the other: EEXIST は既に終わった).
 */
let exclusivePointsCache: Set<string> | null = null;
export function exclusivePoints(): Set<string> {
  if (exclusivePointsCache) return exclusivePointsCache;
  const out = new Set<string>();
  for (const l of fs.readFileSync(path.join(REPO, 'docs/design/verify-lock-holder-group-4288.md'), 'utf8').split('\n')) {
    const m = /^\| `([a-z-]+)`(?:（[^）]*）)? \|[^|]*\|([^|]*)\|/.exec(l);
    if (m && m[2].includes('排他作成')) out.add(m[1]);
  }
  return (exclusivePointsCache = out);
}
/**
 * Redirect 27 (3), 29 F4: the observers that have no absent answer, read from their bodies — one whose body (or an
 * observer it reads through, as lock_obs_record through lock_obs_owner) neither answers `absent` nor reads ENOENT.
 */
export function noAbsentObservers(texts: readonly string[] = enumFileTexts()): string[] {
  const bodies = new Map<string, string>();
  for (const t of texts) for (const m of t.matchAll(/^(lock_obs_[a-z0-9_]+)\(\) \{([\s\S]*?)^\}/gm)) bodies.set(m[1], (bodies.get(m[1]) ?? '') + m[2]);
  const hasAbsent = (n: string, seen: ReadonlySet<string>): boolean => {
    const b = bodies.get(n) ?? '';
    if (/\babsent\b|\bENOENT\b/.test(b)) return true;
    return [...b.matchAll(/\b(lock_obs_[a-z0-9_]+)\b/g)].some((c) => c[1] !== n && bodies.has(c[1]) && !seen.has(c[1]) && hasAbsent(c[1], new Set([...seen, n])));
  };
  // P3 (PR-3c-2): an observer no line gives a point (lock_obs_owner_fail <errno>, lock_obs_record_gen) is not one that reads a point
  const given = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(POINT_CALL)) given.add(m[1]);
  return [...bodies.keys()].filter((n) => given.has(n) && !hasAbsent(n, new Set())).sort();
}
/**
 * P3 (PR-3c-2): an observer's call with its literal point — on the same line (`[ \t]`, never across a line end: the word
 * after a call that takes no point, `lock_obs_record_gen` then `if` on the next line, is no point).
 */
export const POINT_CALL = /\b(lock_obs_[a-z0-9_]+)[ \t]+([a-z][a-z0-9-]*)\b/g;
/** The four enumerated files' texts. */
export const enumFileTexts = (): string[] => Object.values(ENUM_FILES).map((rel) => fs.readFileSync(path.join(REPO, rel), 'utf8'));
/** The points those observers read: an ENOENT there is an unknown, not a thing not there. */
let noAbsentCache: Set<string> | null = null;
export function noAbsentPoints(texts?: readonly string[]): Set<string> {
  if (noAbsentCache && !texts) return noAbsentCache;
  const tx = texts ?? enumFileTexts();
  const obs = new Set(noAbsentObservers(tx));
  const out = new Set<string>();
  for (const t of tx) for (const m of t.matchAll(POINT_CALL)) if (obs.has(m[1])) out.add(m[2]);
  if (!texts) noAbsentCache = out;
  return out;
}
export function valueClass(point: string, code: string): ValueClass {
  if (code === 'ENOENT') return noAbsentPoints().has(point) ? 'unknown' : 'absent';
  if (code === 'EEXIST') return exclusivePoints().has(point) ? 'unknown' : 'exists';
  if (killPoints().has(point) && code === 'ESRCH') return 'gone';
  if (killPoints().has(point) && code === 'EPERM') return 'alive';
  return 'unknown';
}

/**
 * Redirect 24 C1 (b): the entries the core has no JS pair for and no core entry stands for — each row of theirs is
 * judged by the answer the design gives at (entry, point, value class): the answer (a regex; `{errno}` is bash's name
 * of the injected errno, `{point}` the point), the unknown named (null: none here — the caller names it, as `source`
 * says), a line of stderr, and the disk ('resolved': the run without the fault, the value being the scene's own reading).
 */
/**
 * Redirect 26 (T3, I2): a disk the design or the code gives as the scene's disk at fault_on or the resolved one, changed
 * by what the entry did before the point (a stage written, a half removed, a ticket withdrawn) — made from the two runs,
 * with its source (a design line and the claim's word in it, or a code line).
 */
export interface DiskSpec {
  make: (pre: readonly string[], res: readonly string[]) => string[];
  why: string;
  /** a design line (`line`: the claim's word in it) or a code line (SourceAnchor: the claim's word in its text) */
  source: { file: string; line: number; text: ''; claim: string } | (SourceAnchor & { claim: string });
}
export interface AnswerRow {
  entries: readonly string[];
  points: readonly string[];
  /** only this k (the entry's own read before a core's) */
  k?: number;
  cls: readonly ValueClass[];
  result: string;
  unknown?: string | null;
  err?: string;
  /**
   * 'resolved': as the run without the fault; 'pre': as the scene left the disk when the entry was called (redirect 25
   * (1): the whole observed state, measured by the same scene stopped at fault_on — nothing done by the entry)
   */
  disk: 'resolved' | 'pre' | DiskSpec;
  /** the design's line(s) (`docs/design/…:N`), or `code: …` when the claim is the code's (anchors) */
  source: string;
  /** redirect 25 P3: the claim's word in each cited design line, in order (the citation checked to the claim) */
  claims?: readonly string[];
  /** where the claim is the code's: the line, and the claim's word in it */
  anchors?: ReadonlyArray<SourceAnchor & { claim: string }>;
}
export const ANSWER_ENTRIES: ReadonlySet<string> = new Set([
  'lock_reclaim_gone',
  'lock_recover_judged',
  'lock_take_ticket',
  'lock_ticket_retirable',
  'lock_collect_garbage',
  'lock_child_wait',
  'run_lock_set_pid',
  'lock_release_own_gone',
]);
const D28 = 'docs/design/verify-lock-holder-group-4288.md';
// (handoff-gen-tmp's EEXIST is an unknown by its row, 排他作成: its rows below list the class 'unknown')
export const ANSWER_TABLE: readonly AnswerRow[] = [
  // lock_reclaim_gone: a moved-aside record judged gone (§2.7 rows 4・7), after the put-back's half (an empty <lock>)
  {
    entries: ['lock_reclaim_gone'],
    points: ['lock-list'],
    cls: ['unknown'],
    result: 'rc1 unknown:lock-list:\\S+:{errno}',
    disk: 'pre',
    source: `${D28}:297 lock-list (空と読まない: <lock> を消さない・owner を移さない)`,
    claims: ['空と読まない'],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['lock-list'],
    cls: ['absent'],
    result: 'rc0 absent',
    disk: {
      make: (_pre, res) => res.filter((l) => l !== 'locks/<name>.lock: dir -> none'),
      why: 'as without the fault, the <lock> not listed: no half removed',
      source: { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_ownerless_empty', text: 'absent) echo absent;;', claim: 'absent' },
    },
    source: `code: lock-list (no <lock>: no half put-back; the record is reclaimed as without the fault)`,
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_ownerless_empty', text: 'absent) echo absent;;', claim: 'absent' }],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['lock-owner'],
    cls: ['unknown'],
    result: 'rc1 unknown:lock-owner:\\S+/owner:{errno}',
    disk: 'pre',
    source: `${D28}:296 lock-owner (回収しない・空の <lock> を消さない)`,
    claims: ['回収しない'],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['lock-owner'],
    cls: ['absent'],
    result: 'rc0 yes',
    disk: 'resolved',
    source: `code: lock-owner (the scene's <lock> has no owner: its own reading)`,
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_ownerless_empty', text: 'missing) ;;', claim: 'missing' }],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['reclaim-owner'],
    cls: ['unknown'],
    result: 'rc0 yes unknown \\S+\\.gone-\\S+ {errno}',
    disk: {
      make: (pre) => [...pre, 'locks/<name>.lock: dir -> none'],
      why: 'the empty <lock> (a half put-back) removed first',
      source: { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_reclaim_gone', text: 'yes) rmdir_err=$(lock_rmdir_errno reclaim-rmdir "$1")', claim: 'rmdir' },
    },
    source: `${D28}:304 reclaim-owner (判定した記録と読まない: 消さない)`,
    claims: ['消さない'],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['reclaim-owner'],
    cls: ['absent'],
    result: 'rc0 yes',
    disk: {
      make: (pre) => [...pre, 'locks/<name>.lock: dir -> none'],
      why: 'the empty <lock> (a half put-back) removed first',
      source: { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_reclaim_gone', text: 'yes) rmdir_err=$(lock_rmdir_errno reclaim-rmdir "$1")', claim: 'rmdir' },
    },
    source: `code: reclaim-owner (no owner: not the judged record — not removed)`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_reclaim_gone',
        text: 'if [ "$LOB_CLASS" = record ] && [ "$LOB_TOKEN" = "$3" ]; then',
        claim: 'record',
      },
    ],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['reclaim-rename'],
    cls: ['unknown'],
    result: 'rc0 yes unknown \\S+\\.gone-\\S+ {errno}',
    disk: {
      make: (pre) => [...pre, 'locks/<name>.lock: dir -> none'],
      why: 'the empty <lock> (a half put-back) removed first',
      source: { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_reclaim_gone', text: 'yes) rmdir_err=$(lock_rmdir_errno reclaim-rmdir "$1")', claim: 'rmdir' },
    },
    source: `${D28}:303 reclaim-rename (何もしない: 消さない)`,
    claims: ['何もしない'],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['reclaim-rename'],
    cls: ['absent'],
    result: 'rc0 yes',
    disk: {
      make: (pre) => [...pre, 'locks/<name>.lock: dir -> none'],
      why: 'the empty <lock> (a half put-back) removed first',
      source: { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_reclaim_gone', text: 'yes) rmdir_err=$(lock_rmdir_errno reclaim-rmdir "$1")', claim: 'rmdir' },
    },
    source: `code: reclaim-rename (the record is gone already: nothing to do)`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_reclaim_gone',
        text: '*) return 0;;',
        claim: 'return 0',
        near: 'unknown:*) LRG_UNKNOWN="$2 ${lrg_mv#unknown:}"; return 0;;',
      },
    ],
  },
  {
    entries: ['lock_reclaim_gone'],
    points: ['reclaim-rmdir'],
    cls: ['unknown'],
    result: 'rc1 unknown:reclaim-rmdir:\\S+:{errno}',
    disk: 'pre',
    source: `${D28}:305 reclaim-rmdir (退避を残し、その周回は mkdir しない。点・パス・errno を出す)`,
    claims: ['退避を残し'],
  },
  // lock_recover_judged: the recovery of one judged record (lock_recover_only / D5 / D6 name what it answers)
  {
    entries: ['lock_recover_judged'],
    points: ['lock-owner'],
    cls: ['unknown'],
    result: 'reread-unknown',
    unknown: 'lock-owner {errno}',
    disk: 'pre',
    source: `${D28}:296 lock-owner (回収しない)`,
    claims: ['回収しない'],
  },
  {
    entries: ['lock_recover_judged'],
    points: ['lock-owner'],
    cls: ['absent'],
    result: 'changed',
    disk: 'pre',
    source: `code: lock-owner (read again: no longer the judged record — not recovered)`,
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_recover_judged', text: '*) LRC_RESULT=changed;;', claim: 'changed' }],
  },
  {
    entries: ['lock_recover_judged'],
    points: ['recover-owner'],
    cls: ['unknown'],
    result: 'restored',
    disk: 'pre',
    source: `${D28}:300 recover-owner (判定した記録と読まない: 消さずに戻す; the caller names it)`,
    claims: ['消さずに戻す'],
  },
  {
    entries: ['lock_recover_judged'],
    points: ['recover-owner'],
    cls: ['absent'],
    result: 'restored',
    disk: 'pre',
    source: 'code: lock_recover removes the moved record only when it reads the judged token; any other reading (missing) puts it back',
    anchors: [
      { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_recover', text: 'if [ "$LOB_CLASS" = record ] && [ "$LOB_TOKEN" = "$2" ]; then', claim: 'record' },
    ],
  },
  {
    entries: ['lock_recover_judged'],
    points: ['rename-aside'],
    cls: ['unknown'],
    result: 'unknown',
    disk: 'pre',
    source: `${D28}:299 rename-aside (何もしない: 消さない; the caller names it)`,
    claims: ['何もしない'],
  },
  {
    entries: ['lock_recover_judged'],
    points: ['rename-aside'],
    cls: ['absent'],
    result: 'absent',
    disk: 'pre',
    source: `code: rename-aside (the <lock> is gone already: nothing moved)`,
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_recover', text: 'absent) LRC_RESULT=absent; return 0;;', claim: 'absent' }],
  },
  // lock_take_ticket: the ticket (#4277); LTT_UNKNOWN is the errno, the caller names the point (lock_acquire_path / lock_wait_head)
  {
    entries: ['lock_take_ticket'],
    points: ['list-queue'],
    k: 1,
    cls: ['unknown'],
    result: 'rc0 unknown {errno}',
    disk: 'pre',
    source: `${D28}:292 list-queue (札が無いと読まない: 取らない)`,
    claims: ['札が無いと読まない'],
  },
  {
    entries: ['lock_take_ticket'],
    points: ['list-queue'],
    k: 2,
    cls: ['unknown'],
    result: 'rc0 ticket unknown {errno}',
    disk: {
      make: (_pre, res) => [
        ...res.map((l) => l.replace('/000000000001', '/000000000002')),
        'locks/<name>.queue/000000000001#done: none -> true',
        'locks/<name>.queue/000000000001#doneAt: none -> <t>',
        'locks/<name>.queue/000000000001#token: none -> caller',
        'locks/<name>.queue/000000000001: none -> file',
      ],
      why: 'ticket 1 withdrawn (done), the next try takes ticket 2',
      source: {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_take_ticket',
        text: 'lock_mark_done "$1/$ltt_name" "$LOCK_TOKEN" || true',
        near: 'LTT_UNKNOWN=$LTN_CODE',
        claim: 'lock_mark_done',
      },
    },
    source: `code: the listing after the link failed — the ticket withdrawn, the next try takes another; the unknown kept as the JS's why.unknown`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_take_ticket',
        text: 'LTT_UNKNOWN=$LTN_CODE',
        near: 'if ! lock_ticket_names "$1"; then',
        claim: 'LTT_UNKNOWN',
      },
    ],
  },
  {
    entries: ['lock_take_ticket'],
    points: ['list-queue'],
    cls: ['absent'],
    result: 'rc0 ticket',
    disk: 'resolved',
    // redirect 28: before the link, no queue is no ticket ahead (ticket 1); after it, no larger number — the ticket kept
    // (the JS's takeTicket; design :383's note)
    source: `code: list-queue (no queue: no ticket ahead — ticket 1; after the link no larger number: kept)`,
    anchors: [
      { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_take_ticket', text: '[ -n "$ltt_max" ] || ltt_max=0', claim: 'ltt_max=0' },
      { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_take_ticket', text: 'if [ -n "$ltt_last" ] && [ "$ltt_last" \\> "$ltt_name" ]; then', claim: '\\>' },
    ],
  },
  // lock_ticket_retirable: a ticket of a dead pid (the scene) past its deadline
  {
    entries: ['lock_ticket_retirable'],
    points: ['pid'],
    cls: ['gone'],
    result: 'gone',
    disk: 'resolved',
    source: `code: pid ESRCH is gone: the scene's own reading`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_ticket_retirable',
        text: 'if lock_record_gone "$ltr_pid" "$ltr_host" "$ltr_pgid"; then LTR_WHY=gone; echo gone; return 0; fi',
        claim: 'LTR_WHY=gone',
      },
    ],
  },
  {
    entries: ['lock_ticket_retirable'],
    points: ['pid'],
    cls: ['unknown', 'alive'],
    result: 'expired',
    disk: 'pre',
    // redirect 27 (3): not gone (the pid row) but past its deadline: expired — the code's line (the design's rows do not say it)
    source: `code: the ticket's pid not read as gone, past its deadline: expired`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_ticket_retirable',
        text: 'if [ -n "$ltr_deadline" ] && [ "$2" -gt $(( ltr_deadline + LOCK_SAME_HOST_GRACE_MS )) ]; then LTR_WHY=expired; echo expired; return 0; fi',
        claim: 'expired',
      },
    ],
  },
  // lock_collect_garbage: the queue's clean-up after taking
  {
    entries: ['lock_collect_garbage'],
    points: ['list-queue'],
    cls: ['unknown'],
    result: '000000000001 000000000002 unknown {errno}',
    disk: 'pre',
    source: `code: list-queue (片付けない)`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_collect_garbage',
        text: '# #4559 PR-3b (A): one listing, its status read — a failed one removes no ticket (a max read from a',
        claim: 'removes no ticket',
      },
    ],
  },
  {
    entries: ['lock_collect_garbage'],
    points: ['list-queue'],
    cls: ['absent'],
    result: '000000000001 000000000002 ',
    disk: 'pre',
    source: `code: list-queue (no queue listed: nothing collected)`,
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_collect_garbage', text: 'lcg_names=$LTN_NAMES', claim: 'LTN_NAMES' }],
  },
  // lock_child_wait: the handed child's ack (daily.sh / UAT name it: handoff-failed stage=ack)
  {
    entries: ['lock_child_wait'],
    points: ['handoff-ack'],
    cls: ['unknown'],
    result: 'rc1',
    disk: 'pre',
    source: `${D28}:334 handoff-ack (exec しない stage=ack)`,
    claims: ['exec しない'],
  },
  {
    entries: ['lock_child_wait'],
    points: ['handoff-ack'],
    cls: ['exists'],
    result: 'rc1',
    disk: 'pre',
    // redirect 27 (3): an ack already there is no ack of this child's (the code's line; :334 is the unknown's column)
    source: `code: lock_child_wait acks only by its own create`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_child_wait',
        text: '[ "$(lock_obs_mkdir handoff-ack "$2")" = created ] || return 1',
        claim: '= created',
      },
    ],
  },
  // run_lock_set_pid: the hand-off's stages (§4.5); the holding stays the caller's ('pre') whatever the stage
  {
    entries: ['run_lock_set_pid'],
    points: ['gen-tmp-mkdir'],
    cls: ['unknown'],
    result: 'rc1 tmp',
    unknown: 'gen-tmp-mkdir {errno}',
    disk: 'pre',
    source: `${D28}:344 gen-tmp-mkdir (記録を足さない)`,
    claims: ['記録を足さない'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['gen-tmp-mkdir'],
    cls: ['exists'],
    result: 'rc0',
    disk: 'resolved',
    source: `code: gen-tmp-mkdir (the place is there: as without the fault)`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_gen_link_into',
        text: 'case "$lgi_made" in unknown:*) LGI_POINT=gen-tmp-mkdir; LGI_PATH="$LOCK_GEN_DIR.tmp"; LGI_CODE=${lgi_made#unknown:}; return 0;; esac',
        claim: 'unknown:*',
      },
    ],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['gen-tmp-unlink'],
    cls: ['unknown', 'absent'],
    result: 'rc0',
    disk: {
      make: (_pre, res) => [
        ...res,
        ...res.filter((l) => /\/owner\.h1(#|:)/.test(l)).map((l) => l.replace('locks/<name>.gen/g000000000001/owner.h1', 'locks/<name>.gen.tmp/T0.g000000000001.h1.<n>')),
      ],
      why: "the hand-off's own tmp left beside the linked h1",
      source: { file: 'docs/design/verify-lock-holder-group-4288.md', line: 347, text: '', claim: '残す' },
    },
    source: `${D28}:347 gen-tmp-unlink (残す: 古さで片付く C8)`,
    claims: ['残す'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-gen-link'],
    cls: ['unknown'],
    result: 'rc1 tmp',
    unknown: 'handoff-gen-link {errno}',
    disk: 'pre',
    source: `${D28}:366 handoff-gen-link (stage=tmp)`,
    claims: ['stage=tmp'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-gen-link'],
    cls: ['exists', 'absent'],
    result: 'rc1 tmp',
    disk: 'pre',
    source: `${D28}:366 handoff-gen-link (stage=tmp)`,
    claims: ['stage=tmp'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-gen-tmp'],
    cls: ['unknown', 'exists'],
    result: 'rc1 tmp',
    unknown: 'handoff-gen-tmp {errno}',
    disk: 'pre',
    source: `${D28}:365 handoff-gen-tmp (排他作成: stage=tmp)`,
    claims: ['stage=tmp'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-group'],
    // a ps -o pgid= read (lock_obs_pgid), not a kill -0 point (review B2: gone / alive were dead); its ENOENT is an
    // unknown too (lock_obs_pgid has no absent answer: redirect 27 (3))
    cls: ['unknown'],
    result: 'rc1 group',
    disk: 'pre',
    source: `${D28}:327 handoff-group (stage=group)`,
    claims: ['stage=group'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-publish'],
    cls: ['unknown'],
    result: 'rc1 mv',
    disk: {
      make: (pre, res) => [...pre, ...res.filter((l) => /\/owner\.h1(#|:)/.test(l))],
      why: '(1) h1 in the generation, the <lock> owner still T0',
      source: { file: 'docs/design/machine-lock-generation-4559.md', line: 162, text: '', claim: '(1) だけ書けた状態は' },
    },
    source: `${D28}:329 handoff-publish (stage=mv)`,
    claims: ['stage=mv'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-publish'],
    cls: ['absent'],
    result: 'rc1 mv',
    disk: {
      make: (pre, res) => [...pre, ...res.filter((l) => /\/owner\.h1(#|:)/.test(l))],
      why: '(1) h1 in the generation, the <lock> owner still T0',
      source: { file: 'docs/design/machine-lock-generation-4559.md', line: 162, text: '', claim: '(1) だけ書けた状態は' },
    },
    source: 'code: lock_hand_off reads any publish that did not move as stage mv',
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_hand_off', text: "LHO_STAGE='mv'", claim: "LHO_STAGE='mv'" }],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-read'],
    cls: ['unknown'],
    result: 'rc1 token',
    unknown: 'handoff-read {errno}',
    disk: 'pre',
    source: `${D28}:379 handoff-read（run-lock.sh）(stage=token。点と errno を名指す)`,
    claims: ['stage=token'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-read'],
    cls: ['absent'],
    result: 'rc1 token',
    unknown: 'handoff-read ENOENT',
    disk: 'pre',
    // redirect 26 I1: no mark of <T0> is not this shell's holding — not published (R9, :379's principle)
    source: `${D28}:379 handoff-read（run-lock.sh）(欠損も同じ: 公開しない、stage=token)`,
    claims: ['欠損も同じ'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-signal'],
    cls: ['exists'],
    result: 'rc1 abort',
    disk: {
      make: (_pre, res) => res.filter((l) => !l.startsWith('locks/go: ')),
      why: '(1) and (2) written, no signal',
      source: { file: 'docs/design/machine-lock-generation-4559.md', line: 162, text: '', claim: '(3) 合図を出す' },
    },
    source: `code: the signal's go already there is the child's withdrawal (run_lock_set_pid: stage abort)`,
    anchors: [{ file: 'scripts/uat/run-lock.sh', fn: 'run_lock_set_pid', text: 'exists) RUN_LOCK_STAGE=abort ;;', claim: 'abort' }],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-signal'],
    // lock_obs_mkdir has no absent answer: its ENOENT is an unknown (redirect 27 (3))
    cls: ['unknown'],
    result: 'rc1 signal',
    disk: {
      make: (_pre, res) => res.filter((l) => !l.startsWith('locks/go: ')),
      why: '(1) and (2) written, no signal',
      source: { file: 'docs/design/machine-lock-generation-4559.md', line: 162, text: '', claim: '(3) 合図を出す' },
    },
    source: `${D28}:331 handoff-signal (stage=signal)`,
    claims: ['stage=signal'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-token'],
    cls: ['unknown'],
    result: 'rc1 token',
    disk: 'pre',
    source: `${D28}:328 handoff-token (stage=token)`,
    claims: ['stage=token'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-token'],
    cls: ['absent'],
    result: 'rc1 token',
    disk: 'pre',
    source: 'code: lock_hand_off hands off only a record it reads as its own (T0): a missing one is stage token',
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_hand_off',
        text: 'if [ "$lho_ours" = 0 ]; then LHO_STAGE=token; return 0; fi',
        claim: 'LHO_STAGE=token',
      },
    ],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-verify'],
    cls: ['unknown'],
    result: 'rc1 verify-unreadable',
    disk: {
      make: (_pre, res) => res.filter((l) => !l.startsWith('locks/go: ')),
      why: '(1) and (2) written, no signal',
      source: { file: 'docs/design/machine-lock-generation-4559.md', line: 162, text: '', claim: '(3) 合図を出す' },
    },
    source: `${D28}:330 handoff-verify (stage=verify)`,
    claims: ['stage=verify'],
  },
  {
    entries: ['run_lock_set_pid'],
    points: ['handoff-verify'],
    cls: ['absent'],
    result: 'rc1 verify-unreadable',
    disk: {
      make: (_pre, res) => res.filter((l) => !l.startsWith('locks/go: ')),
      why: '(1) and (2) written, no signal',
      source: { file: 'docs/design/machine-lock-generation-4559.md', line: 162, text: '', claim: '(3) 合図を出す' },
    },
    source: 'code: run_lock_set_pid reads a verify whose owner is not a record (missing too) as verify-unreadable',
    anchors: [{ file: 'scripts/uat/run-lock.sh', fn: 'run_lock_set_pid', text: '[ "$LOB_CLASS" = record ] || RUN_LOCK_STAGE=verify-unreadable', claim: 'verify-unreadable' }],
  },
  // lock_release_own_gone: its own moved-aside records (§2.7 row 7); R6 names an unknown machine-lock-gone-unreadable
  {
    entries: ['lock_release_own_gone'],
    points: ['gone-owner', 'reclaim-owner', 'reclaim-rename', 'release-list'],
    cls: ['unknown'],
    result: 'done',
    err: 'machine-lock-gone-unreadable \\S+ {errno}$',
    disk: 'pre',
    source: `${D28}:295・:303・:304・:307 (回収・復元をしない／何もしない／消さない／片付けない) and R6 (the function's form)`,
    claims: ['空きと読まない', '何もしない', '消さない', '片付けない'],
  },
  {
    entries: ['lock_release_own_gone'],
    points: ['gone-lstat'],
    cls: ['unknown'],
    result: 'done',
    err: 'machine-lock-gone-unreadable \\S+ {errno}$',
    disk: 'pre',
    // redirect 27 (3): gone-lstat's design row (:294) is the acquisition's (mkdir しない); at the release, the listing
    // that read it failed: nothing moved aside is touched, named (the code's line)
    source: `code: lock_release_own_gone — the candidates not listed: named, nothing touched`,
    anchors: [
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_release_own_gone',
        text: 'echo "verify-run: machine-lock-gone-unreadable $LGC_PATH $LGC_CODE" >&2',
        claim: 'machine-lock-gone-unreadable',
      },
    ],
  },
  {
    entries: ['lock_release_own_gone'],
    points: ['gone-lstat', 'gone-owner', 'reclaim-owner', 'reclaim-rename', 'release-list'],
    cls: ['absent'],
    result: 'done',
    disk: 'pre',
    source: `code: (no record, no owner, no root listed: nothing reclaimed)`,
    anchors: [
      { file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_gone_candidates', text: 'absent) return 0;;', claim: 'absent' },
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_release_own_gone',
        text: '{ [ "$LOB_CLASS" = record ] && [ "$LOB_TOKEN" = "$2" ]; } || continue',
        claim: 'record',
      },
      {
        file: '.claude/skills/cmate-verify/scripts/verify-run.sh',
        fn: 'lock_reclaim_gone',
        text: 'if [ "$LOB_CLASS" = record ] && [ "$LOB_TOKEN" = "$3" ]; then',
        claim: 'record',
      },
    ],
  },
  // lock_cleanup_on_exit's own read of release-owner (its #1; #2 … are lock_release's, as-core)
  {
    entries: ['lock_cleanup_on_exit'],
    points: ['release-owner'],
    k: 1,
    cls: ['unknown'],
    result: 'kept',
    unknown: 'release-owner {errno}',
    err: '^verify-run: machine-lock-release-deferred \\S+ point=release-owner errno={errno}$',
    disk: 'pre',
    source: `${D28}:306 release-owner (解放しない) and R7 (machine-lock-release-deferred)`,
    claims: ['解放しない'],
  },
  {
    entries: ['lock_cleanup_on_exit'],
    points: ['release-owner'],
    k: 1,
    cls: ['absent'],
    result: 'kept',
    disk: 'pre',
    source: `code: release-owner (missing: lock_release_own_gone only — the <lock> is not released)`,
    anchors: [{ file: '.claude/skills/cmate-verify/scripts/verify-run.sh', fn: 'lock_cleanup_on_exit', text: 'elif [ "$LOB_CLASS" = missing ]; then', claim: 'missing' }],
  },
];
export const answerRowId = (a: AnswerRow): string => `ANSWER_TABLE ${a.entries.join(',')} ${a.points.join(',')}${a.k ? `#${a.k}` : ''} ${a.cls.join(',')}`;
export const answerRowOf = (r: FaultRow): AnswerRow | undefined => {
  const c = valueClass(r.point, r.code);
  const a = ANSWER_TABLE.find((x) => x.entries.includes(r.entry) && x.points.includes(r.point) && (x.k === undefined || x.k === r.k) && x.cls.includes(c));
  return a && !removed(answerRowId(a)) ? a : undefined;
};
const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A table row's disk: the resolved run's, the scene's at fault_on, or made from the two (redirect 26). */
export function answerDisk(a: AnswerRow, entry: string, res: readonly string[], scene = ''): string[] {
  if (a.disk === 'resolved') return [...res];
  if (a.disk === 'pre') return [...preRun(entry, scene).disk];
  return a.disk.make(preRun(entry, scene).disk, res).sort();
}
export function judgeByTable(r: FaultRow, b: Run, res: Run): string | null {
  const a = answerRowOf(r);
  if (!a || !on(answerRowId(a))) return `no answer row: ${r.entry} ${r.point}#${r.k} ${valueClass(r.point, r.code)}`;
  const fill = (t: string): string => t.split('{errno}').join(bashErrno(r.code)).split('{point}').join(esc(r.point));
  const got = `R=${b.result} U=${b.unknown} disk=${JSON.stringify(b.disk)}`;
  note('answer');
  const answer = new RegExp(`^${fill(a.result)}$`).test(b.result);
  note('naming');
  const want = a.unknown === undefined || a.unknown === null ? null : fill(a.unknown);
  const named = b.unknown === want && (a.err === undefined || new RegExp(fill(a.err), 'm').test(b.err));
  const wantDisk = answerDisk(a, r.entry, res.disk, r.scene ?? '');
  const disk = eqDisk(b.disk, wantDisk);
  return answer && named && disk
    ? null
    : `answer table (${a.source}): ${got} — want R=/${fill(a.result)}/ U=${want}${a.err ? ` err=/${fill(a.err)}/` : ''} disk=${typeof a.disk === 'string' ? a.disk : a.disk.why} ${JSON.stringify(wantDisk)}`;
}

// ------------------------------------------------------------------------------------------- the judgement's negative controls
/**
 * Redirect 23b (design v4.2 §3 (l)): the wrong answers made from a row's answer — each must be red. The answer is the
 * row's bash run (it passed); the reference (the JS, the core, the resolved run) is kept as it is.
 */
/**
 * Redirect 25 (2): the wrong answers are generated per component of the observation — every answer component (the
 * result, the naming of the point, the errno) and every disk component (a summary line's kind, or a path's field: a
 * ticket's done, an owner's pid, the hand-off's go …): each line is taken away (`disk-:<c>`) and changed (`disk~:<c>`),
 * and a line of every catalogued component the row does not have is added (`disk+:<c>`). The table counts the generated
 * wrong answers per component (none for a component is red).
 */
export type MutantKind = string;
/** A disk line's component: its summary kind, or its path's key with the generation and ticket numbers taken out. */
export function componentOf(line: string): string {
  if (/^g\d+ /.test(line)) return 'gen';
  if (/^lock /.test(line)) return 'lock';
  if (/^aside /.test(line)) return 'aside';
  const k = /^(\S+): /.exec(line)?.[1] ?? line;
  return k.replace(/\d{12}/g, '<N>').replace(/\.h\d+\b/g, '.h<k>');
}
/** A line changed in its value (the state after), the component kept. */
export function alterLine(line: string): string {
  if (/^g\d+ /.test(line)) return line.replace(/(\w+)$/, (w) => (w === 'dead' ? 'released' : w === 'open' ? 'dead' : 'dead'));
  if (/^lock /.test(line)) return line.replace(/-> (\S+)$/, (_m, w: string) => `-> ${w === 'other' ? 'caller' : 'other'}`);
  if (/^aside /.test(line)) return line.replace(/-> \[(.*)\]$/, (_m, w: string) => `-> [${w ? '' : 'X'}]`);
  return line.replace(/-> (.*)$/, (_m, w: string) => `-> ${w === 'none' ? 'file' : w === 'true' ? 'false' : w === 'file' || w === 'dir' ? 'none' : `${w}~`}`);
}
/** The catalogue of disk components: one line of each, from every scened entry's run without a fault and stopped at fault_on. */
let catalogueCache: Map<string, string> | null = null;
export function diskCatalogue(): Map<string, string> {
  if (catalogueCache) return catalogueCache;
  const out = new Map<string, string>();
  for (const e of Object.keys(BASH_SCENARIOS)) for (const d of [...resolvedRun(e).disk, ...preRun(e).disk]) if (!out.has(componentOf(d))) out.set(componentOf(d), d);
  return (catalogueCache = out);
}
export function setDiskCatalogue(c: Map<string, string> | null): void {
  catalogueCache = c;
}
/** The answer the row's reference gives (the JS's, the core's through the rule's words or disk, the resolved run's). */
export function referenceAnswer(r: FaultRow, ctx: RowCtx): string {
  if (ctx.js) return ctx.js.result;
  if (!ctx.res) return '';
  const br = bashRuleOf(r);
  if (br?.answerByDisk) return ctx.res.disk.includes(br.answerByDisk.line) ? br.answerByDisk.present : br.answerByDisk.absent;
  return br?.words?.[ctx.res.result] ?? ctx.res.result;
}
export function mutants(r: FaultRow, b: Run, ctx: RowCtx): Array<{ kind: MutantKind; run: Run }> {
  const ref = referenceAnswer(r, ctx);
  const flip = (x: string): string => (x === ref ? `not ${ref}` : ref);
  const out: Array<{ kind: MutantKind; run: Run }> = [];
  out.push({ kind: 'result', run: { ...b, result: flip(b.result) } });
  // the naming: the point named, or the errno named (some entries name a path and the errno only — take_ticket,
  // collect_garbage, reclaim_gone's reclaim-*, release_own_gone: review B2 Q2)
  // the errno's name as bash wrote it: the injected name, or bash's for it (EUNKNOWN outside its vocabulary)
  const e0 = [r.code, bashErrno(r.code)].find((x) => new RegExp(`\\b${x}\\b`).test(`${b.result}\n${b.unknown ?? ''}\n${b.err}`)) ?? bashErrno(r.code);
  // redirect 26 T1: an unknown named at another point or with another errno (a later point's, after the injected one
  // was read as its own value) is that point and that errno — the wrong answers change what is named, not the injection
  const nm = b.unknown === null ? null : /^(\S+) .*?\b(E[A-Z0-9]+)$/.exec(b.unknown);
  const e = nm?.[2] ?? e0;
  const errnoRe = new RegExp(`\\b${e}\\b`);
  const named = b.unknown !== null || bashNamed(b, r.point, r.code) || errnoRe.test(b.result) || errnoRe.test(b.err);
  if (named) {
    const p = nm && !nm[1].startsWith('/') ? nm[1] : r.point;
    const drop = (t: string): string =>
      t
        .split('\n')
        .filter((l) => !l.includes(p) && !errnoRe.test(l))
        .join('\n');
    const strip = (t: string): string =>
      t
        .split(p)
        .join('')
        .replace(new RegExp(`\\s*\\b${e}\\b`, 'g'), '');
    out.push({ kind: 'unnamed', run: { ...b, unknown: null, err: drop(b.err), result: strip(b.result) } });
    if (b.result !== ref) out.push({ kind: 'named-result', run: { ...b, result: ref } });
    const other = e === 'EACCES' ? 'EPERM' : 'EACCES';
    const sw = (t: string): string => t.replace(new RegExp(`\\b${e}\\b`, 'g'), other);
    out.push({ kind: 'errno', run: { ...b, unknown: b.unknown === null ? null : sw(b.unknown), err: sw(b.err), result: sw(b.result) } });
  }
  // redirect 27 (1): an unknown added (this point with its errno and with another), or the one named taken away
  if (b.unknown === null) {
    out.push({ kind: 'unknown+', run: { ...b, unknown: `${r.point} ${bashErrno(r.code)}` } });
    out.push({ kind: 'unknown+other', run: { ...b, unknown: `${r.point} ${bashErrno(r.code) === 'EACCES' ? 'EPERM' : 'EACCES'}` } });
  } else out.push({ kind: 'unknown-', run: { ...b, unknown: null } });
  const has = new Set(b.disk.map(componentOf));
  b.disk.forEach((d, i) => {
    const c = componentOf(d);
    out.push({ kind: `disk-:${c}`, run: { ...b, disk: b.disk.filter((_x, k) => k !== i) } });
    out.push({ kind: `disk~:${c}`, run: { ...b, disk: b.disk.map((x, k) => (k === i ? alterLine(x) : x)).sort() } });
  });
  for (const [c, line] of diskCatalogue()) if (!has.has(c)) out.push({ kind: `disk+:${c}`, run: { ...b, disk: [...b.disk, line].sort() } });
  // redirect 29 (1): a dot entry there before the run, removed (no scene prepares one: the catalogue has no line of it)
  if (!b.disk.some((d) => diskClassOf(d) === 'dot')) out.push({ kind: 'disk+:dot', run: { ...b, disk: [...b.disk, 'locks/.<name>.lock.tmp-x: dot -> none'].sort() } });
  // the unknown's point alone (the errno kept)
  if (b.unknown !== null) {
    const sp = b.unknown.lastIndexOf(' ');
    const p0 = b.unknown.slice(0, sp);
    out.push({ kind: 'unknown~point', run: { ...b, unknown: `${p0 === 'list-root' ? 'pid' : 'list-root'}${b.unknown.slice(sp)}` } });
  }
  // the stderr naming alone (the unknown kept), where the row reads stderr
  if (stderrObserved(r, b)) out.push({ kind: 'stderr-', run: { ...b, err: '' } });
  // F1: read as empty without reading again — the reach lowered to the reference's, where the path reads it
  const p = judge(r, b, ctx).path;
  if (ctx.res && (p === 'read-again again' || p === 'withdrawn')) {
    const lo = ctx.res.reach.get(r.point) ?? 0;
    if ((b.reach.get(r.point) ?? 0) !== lo) out.push({ kind: 'reach-', run: { ...b, reach: new Map(b.reach).set(r.point, lo) } });
  }
  return out;
}

// ------------------------------------------------------------------------------------------- redirect 29 (1): the census
/** The classes of disk lines (design: 世代・<lock> owner の欄・札・go/ack・dot・tmp; and the aside line). */
export const DISK_CLASSES = ['gen', 'lock', 'ticket', 'goack', 'dot', 'tmp', 'aside'] as const;
export type DiskClass = (typeof DISK_CLASSES)[number] | 'other';
export function diskClassOf(line: string): DiskClass {
  if (/^\S+: dot -> /.test(line)) return 'dot';
  if (/^aside /.test(line)) return 'aside';
  if (/^lock /.test(line)) return 'lock';
  if (/^g\d+ /.test(line)) return 'gen';
  const k = /^(\S+): /.exec(line)?.[1];
  if (!k || !k.startsWith('locks/')) return 'other';
  if (/\.tmp\b|\.owner-|\.undo-/.test(k)) return 'tmp';
  if (/\.queue(\/|#|$)/.test(k)) return 'ticket';
  if (/^locks\/(go|ack)(\/|#|$)/.test(k)) return 'goack';
  if (/\.gen(\/|#|$)/.test(k)) return 'gen';
  if (/\.lock(\.gone-\*)?(\/|#|$)/.test(k)) return 'lock';
  return 'other';
}
export type ObsComponent = 'result' | 'unknown:point' | 'unknown:errno' | 'stderr' | 'reach' | `disk:${DiskClass}`;
/** Observed on every row, by every path. */
export const BASE_COMPONENTS: readonly ObsComponent[] = ['result', 'unknown:point', 'unknown:errno', ...DISK_CLASSES.map((c) => `disk:${c}` as const)];
/** The row reads a line of stderr: a naming word of its point (STDERR_NAMING), or its bash-only rule's text. */
export function stderrObserved(r: FaultRow, b: Run): boolean {
  const rule = ruleOf(r);
  if (rule?.kind === 'bash-only' && rule.expect?.text) return true;
  if (b.unknown !== null || valueClass(r.point, r.code) !== 'unknown' || (b.reach.get(r.point) ?? 0) < r.k) return false;
  if (new RegExp(`\\b${bashErrno(r.code)}\\b`).test(b.result)) return false;
  return STDERR_NAMING.some((x) => x.points.includes(r.point));
}
/** The components a row observes on its path. */
export function observedComponents(r: FaultRow, b: Run, p: JudgePath | null): ObsComponent[] {
  const out: ObsComponent[] = [...BASE_COMPONENTS];
  // P3 (PR-3c-2): a line of no class (outside locks/, or a name no class reads) is a component too, where the row has one
  if (b.disk.some((d) => diskClassOf(d) === 'other')) out.push('disk:other');
  if (stderrObserved(r, b)) out.push('stderr');
  if (p === 'read-again again' || p === 'withdrawn') out.push('reach');
  return out;
}
/** The components on which two runs differ, field by field. */
export function changedComponents(a: Run, m: Run): Set<ObsComponent> {
  const out = new Set<ObsComponent>();
  if (a.result !== m.result) out.add('result');
  const split = (u: string | null): [string | null, string | null] => (u === null ? [null, null] : [u.slice(0, u.lastIndexOf(' ')), u.slice(u.lastIndexOf(' ') + 1)]);
  const [ap, ae] = split(a.unknown);
  const [mp, me] = split(m.unknown);
  if (ap !== mp) out.add('unknown:point');
  if (ae !== me) out.add('unknown:errno');
  if (a.err !== m.err) out.add('stderr');
  const keys = new Set([...a.reach.keys(), ...m.reach.keys()]);
  if ([...keys].some((k) => (a.reach.get(k) ?? 0) !== (m.reach.get(k) ?? 0))) out.add('reach');
  const as = new Set(a.disk);
  const ms = new Set(m.disk);
  for (const d of [...a.disk.filter((x) => !ms.has(x)), ...m.disk.filter((x) => !as.has(x))]) out.add(`disk:${diskClassOf(d)}`);
  return out;
}
export interface CensusCell {
  component: ObsComponent;
  kinds: string[];
  /** the kinds the judgement passes (each a component the path does not compare) */
  green: string[];
}
/** A row's census: its path, and per component it observes the kinds that change it and those passed. */
export function censusOf(
  r: FaultRow,
  x: { run: Run; ctx: RowCtx },
  judgeFn: (r: FaultRow, b: Run, ctx: RowCtx) => { failures: RowFailure[] } = judge,
  mutantsFn: (r: FaultRow, b: Run, ctx: RowCtx) => Array<{ kind: MutantKind; run: Run }> = mutants,
): { path: JudgePath | null; cells: CensusCell[] } {
  const p = judge(r, x.run, x.ctx).path;
  const ms = mutantsFn(r, x.run, x.ctx).map((m) => ({ ...m, changed: changedComponents(x.run, m.run) }));
  const cells = observedComponents(r, x.run, p).map((component) => {
    const ks = ms.filter((m) => m.changed.has(component));
    return { component, kinds: ks.map((m) => m.kind), green: ks.filter((m) => judgeFn(r, m.run, x.ctx).failures.length === 0).map((m) => m.kind) };
  });
  return { path: p, cells };
}
/** The (row, kind) pairs whose wrong answer the judgement passes — each a hole, unless pinned with its reason. */
export function mutantsGreen(r: FaultRow, b: Run, ctx: RowCtx): MutantKind[] {
  return mutants(r, b, ctx)
    .filter((m) => judge(r, m.run, ctx).failures.length === 0)
    .map((m) => m.kind);
}
