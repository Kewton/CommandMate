/**
 * #4559 PR-3b (redirect 7, 11, 17 (3)): the generator of the bash fault tables and their completeness checks (design v4
 * §3), shared by the normal table (lock-bash-fault-table-4559.test.ts: k = 1 and the last k) and the heavy one
 * (lock-bash-fault-table-full-4559.test.ts: every k). Every check takes the enumeration it reads, so its negative
 * control runs it on an enumeration of a changed copy of the source.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ENUM_FILES, type Enumeration } from './lock-bash-fault-enum-4559';
import { independentValues } from './lock-bash-fault-values-4559';
import { scanObservationPoints } from './lock-observation-scan-4288';
import {
  BASH_SCENARIOS,
  ENUM,
  G1_SCENES,
  REPO,
  mutantsGreen,
  judge,
  censusOf,
  ctxOf,
  withoutRule,
  mutants,
  componentOf,
  planOf,
  rowsOf,
  sceneRun,
  valuesOf,
  type Check,
  type FaultRow,
  type RowResult,
  type Scene,
} from './lock-bash-fault-rows-4559';

/**
 * The entries the JS has no pair for (design v4 §2.4.5, R1; §3 (j)), each with why. Their rows are read by the bash
 * rules (BASH_ROW_RULES) and the naming check, not by a difference from the JS.
 */
export const BASH_ONLY: Readonly<Record<string, string>> = {
  lock_cleanup_on_exit: "verify-run.sh's EXIT trap: the JS has no trap (a handle's release is its caller's)",
  lock_process_undrained: "the trap's release of a lock whose gate's group did not drain (§2.5): the JS holds no gate's group",
  lock_release_own_gone: "an inner step of bash's release (its own moved-aside records, §2.7 row 7); the JS's release() does it inside",
  lock_recover_judged: "bash's recovery step under D5 / D6 / the head (one call per judged record); the JS's recoverJudged is inside its entries",
  lock_reclaim_gone: "bash's reclaim of a moved-aside record judged gone (§2.7 rows 4 and 7): inside the JS's settle, not an entry",
  lock_ticket_retirable: "bash's per-ticket judgement (a file and a clock); the JS's ticketRetirable takes no file and observes nothing itself",
  lock_take_ticket: "bash's ticket step (link at max+1): the JS's takeTicket is inside its acquisition",
  lock_collect_garbage: "bash's ticket clean-up after taking: the JS's is inside its acquisition",
  lock_drain_group: "the gate's group drain (TERM, grace, KILL): the JS runs no gate",
  lock_stop_gate: "the trap's stop of the gate's group: the JS runs no gate",
  lock_wait_head: "bash's wait for the queue's head: the JS's wait is inside its acquisition's generator",
  lock_child_wait: "the handed child's wait for <go> (UAT / daily): a bash child only",
  run_lock_set_pid: "UAT's hand-off to the child's group with its stages (§4.5): the TS run-lock hands nothing over",
  product_lock_acquire: "scripts/agent-health/product/lib.sh: the core under lib.sh, its rows compared with the core's (as-core) or by its forms",
  product_lock_release: 'lib.sh: the core under lib.sh (as above)',
  product_lock_recover_only: 'lib.sh: the core under lib.sh (as above)',
};

/** (a) An entry of the enumeration not in the table: it reaches no observation point (machine: no site). */
export const notEntry = (e: Enumeration): string[] =>
  e.rows
    .filter((r) => r.sites.length === 0)
    .map((r) => r.entry)
    .sort();

/** (a) the entries left without a scene and without NOT_ENTRY, and the scenes of entries that are not entries (or reach nothing) */
export function checkEntries(e: Enumeration, scenes: Readonly<Record<string, Scene>>): string[] {
  const out: string[] = [];
  const not = new Set(notEntry(e));
  for (const r of e.rows) if (!scenes[r.entry] && !not.has(r.entry)) out.push(`no scene: ${r.entry}`);
  for (const s of Object.keys(scenes)) {
    const r = e.rows.find((x) => x.entry === s);
    if (!r) out.push(`a scene of no entry: ${s}`);
    else if (not.has(s)) out.push(`a scene of an entry that reaches nothing: ${s}`);
  }
  return out.sort();
}

/** (c) the non-literal points left unresolved */
export const unresolved = (e: Enumeration): string[] => e.dyn.filter((d) => d.unresolved.length || !d.resolved.length).map((d) => `${d.fn}:${d.line} ${d.op}`);

/** (g) the text the enumerator reads: verify-run.sh's lock section and the three loaders */
export function enumeratedText(source: Partial<Record<string, string>> = {}): string {
  return Object.values(ENUM_FILES)
    .map((rel) => {
      const t = source[rel] ?? fs.readFileSync(path.join(REPO, rel), 'utf8');
      if (rel !== ENUM_FILES.core) return t;
      const L = t.split('\n');
      return L.slice(
        L.findIndex((l) => l.startsWith('# --- machine-wide gate lock')),
        L.findIndex((l) => l.startsWith('# --- gate execution')),
      ).join('\n');
    })
    .join('\n');
}
/** (g) the difference of the enumeration's points and scanObservationPoints('bash') over the same text */
export function checkPoints(e: Enumeration, text: string): string[] {
  const scan = scanObservationPoints('bash', text);
  return [...e.points.filter((p) => !scan.has(p)).map((p) => `enumerated only: ${p}`), ...[...scan].filter((p) => !e.points.includes(p)).map((p) => `scanned only: ${p}`)].sort();
}

/**
 * (i) per call site of an entry's rows, (the enumerator's arms ∪ the independent reading) ⊆ the values injected there.
 * `injected(entry, point)` is the table's (valuesOf over this tree); `e` / `source` may be a changed copy's.
 */
export function checkValues(e: Enumeration, source: Partial<Record<string, string>>, injected: (entry: string, point: string) => readonly string[]): string[] {
  const out: string[] = [];
  for (const r of e.rows) {
    if (!BASH_SCENARIOS[r.entry]) continue;
    const ind = independentValues(REPO, r.sites, source);
    for (const s of r.sites) {
      const want = new Set([...(e.values.get(s.join('|')) ?? []), ...(ind.get(s.join('|')) ?? [])]);
      const have = new Set(injected(r.entry, s[3]));
      for (const v of want) if (!have.has(v)) out.push(`${r.entry} ${s.join(':')} ${v}`);
    }
  }
  return [...new Set(out)].sort();
}
/** the table's values at (entry, point), over this tree */
export const injectedValues = (entry: string, point: string): string[] => {
  const row = ENUM().rows.find((r) => r.entry === entry);
  return row ? valuesOf(row, point) : [];
};

/** (j) the scened entries that have neither a JS pair nor a BASH_ONLY reason, and the BASH_ONLY entries that do have one */
export function checkPairs(scenes: Readonly<Record<string, Scene>>, bashOnly: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const [entry, sc] of Object.entries(scenes)) {
    const why = bashOnly[entry];
    if (!sc.js && !(typeof why === 'string' && why.trim().length > 0)) out.push(`no JS pair and no reason: ${entry}`);
    if (sc.js && why !== undefined) out.push(`a JS pair and BASH_ONLY: ${entry}`);
  }
  for (const entry of Object.keys(bashOnly)) if (!scenes[entry]) out.push(`BASH_ONLY of no scene: ${entry}`);
  return out.sort();
}

/**
 * The rows of a table: each scened entry's discovery run of its own scene (its reaches), then every (point, k, value) —
 * `ends` or `all` k. The G1 scenes add no row here (sceneRows: the heavy table's).
 */
export function tableRows(ks: 'ends' | 'all'): FaultRow[] {
  return Object.keys(BASH_SCENARIOS)
    .sort()
    .flatMap((entry) => rowsOf(entry, sceneRun(entry).reach, ks));
}
/**
 * G1 (PR-3c-3, decision 4): the rows of the entries' other scenes — every (point, k, value) a G1 scene reaches that its
 * entry's own scene does not (the points it was added for), at every k (`all`) — run by the heavy table only.
 */
export function sceneRows(ks: 'ends' | 'all' = 'all'): FaultRow[] {
  return Object.keys(G1_SCENES)
    .sort()
    .flatMap((entry) => {
      const own = sceneRun(entry).reach;
      return Object.keys(G1_SCENES[entry])
        .sort()
        .flatMap((name) => rowsOf(entry, new Map([...sceneRun(entry, name).reach].filter(([p]) => !own.has(p))), ks, name));
    });
}
export const rowKey = (r: FaultRow): string => `${r.entry}${r.scene ? `@${r.scene}` : ''} ${r.point}#${r.k}=${r.code}`;

/**
 * G1 (redirect 19, the PM's ratchet; design v4.1 §3 (b)): per entry, the points its sites reach in the code (the
 * enumeration) that its scene's discovery run does not reach (the `.obs` counts) — the (entry, point) pairs the table has
 * no row for. Counted here, never listed by hand; the test compares the counts with its fixed ones.
 */
export function unreachedOf(e: Enumeration, entry: string, reach: ReadonlyMap<string, number>): string[] {
  const row = e.rows.find((r) => r.entry === entry);
  if (!row) return [];
  return [...new Set(row.sites.map((s) => s[3]))].filter((p) => !reach.has(p)).sort();
}
/** every scened entry's unreached points (its discovery run's reaches) */
export function unreachedAll(e: Enumeration, scenes: Readonly<Record<string, Scene>>, reachOf: (entry: string) => ReadonlyMap<string, number>): Record<string, string[]> {
  return Object.fromEntries(
    Object.keys(scenes)
      .sort()
      .map((entry) => [entry, unreachedOf(e, entry, reachOf(entry))]),
  );
}
/**
 * The ratchet's verdict, by the set (redirect 23 P3): a point unreached that the fixed set does not have is red with it;
 * one the fixed set has that is reached now is red asking to take it out; an entry without a fixed set, or a fixed set of
 * no entry, is red.
 */
export function ratchet(now: Readonly<Record<string, readonly string[]>>, fixed: Readonly<Record<string, readonly string[]>>): string[] {
  const out: string[] = [];
  for (const [entry, pts] of Object.entries(now)) {
    const f = fixed[entry];
    if (f === undefined) {
      out.push(`no fixed set: ${entry} (${pts.join(',')})`);
      continue;
    }
    const added = pts.filter((p) => !f.includes(p));
    const gone = f.filter((p) => !pts.includes(p));
    if (added.length) out.push(`more unreached: ${entry}: ${added.map((p) => `+${p}`).join(',')}`);
    if (gone.length) out.push(`take out of the fixed set: ${entry}: ${gone.map((p) => `-${p}`).join(',')}`);
  }
  for (const entry of Object.keys(fixed)) if (!(entry in now)) out.push(`a fixed set of no scene: ${entry}`);
  return out.sort();
}

/**
 * Redirect 23b: the (row, kind) pairs whose wrong answer is pinned as passing, each with why (a set, never a count).
 * Empty: every wrong answer of every row is red.
 */
export const MUTANT_EXCEPTIONS: Readonly<Record<string, string>> = {};
/**
 * Redirect 25 (4): the registry compared — per rule, the rows it took effect on that are not pinned (+), the pinned ones
 * it did not (−), and a pinned rule on no row.
 */
export function registryDiff(pinned: Readonly<Record<string, readonly string[]>>, now: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const out: string[] = [];
  for (const id of new Set([...Object.keys(pinned), ...now.keys()])) {
    const p = new Set(pinned[id] ?? []);
    const n = now.get(id) ?? new Set<string>();
    if (!n.size) {
      out.push(`${id}: on no row${p.size ? ` (pinned ${[...p].join(',')})` : ''}`);
      continue;
    }
    for (const r of n) if (!p.has(r)) out.push(`${id}: +${r}`);
    for (const r of p) if (!n.has(r)) out.push(`${id}: -${r}`);
  }
  return out.sort();
}
/** Redirect 25 (2): a pinned exception says why (an empty reason pins nothing — the test reads every reason). */
export const exceptionsWithoutReason = (x: Readonly<Record<string, string>>): string[] =>
  Object.entries(x)
    .filter(([, why]) => why.trim().length === 0)
    .map(([k]) => k);
/**
 * Redirect 25 (2): the wrong answers generated per component, counted over the rows (`answer:<kind>` for the answer's
 * components, the disk's by componentOf), and the components the rows' disks and references have.
 */
export function countMutants(r: FaultRow, x: RowResult, counts: Map<string, number>, seen: Set<string>): void {
  for (const m of mutants(r, x.run, x.ctx)) {
    const c = /^disk[-~+]:(.*)$/.exec(m.kind)?.[1] ?? `answer:${m.kind}`;
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  for (const d of [...x.run.disk, ...(x.ctx.js?.disk ?? x.ctx.res?.disk ?? [])]) seen.add(componentOf(d));
  seen.add('answer:result');
  if (x.run.unknown !== null) for (const k of ['answer:unnamed', 'answer:errno']) seen.add(k);
}
/** Redirect 23 (1): the rows whose path does not evaluate the answer and the disk (from the rules alone) */
export const rowsWithoutAnswerOrDisk = (rows: readonly FaultRow[]): string[] =>
  rows
    .filter((r) => {
      const p = planOf(r);
      return !p.includes('answer') || !p.includes('disk');
    })
    .map((r) => `${rowKey(r)} [${planOf(r).join(',')}]`);
/** One row's verdict as the tables check it: the failures, the checks run (answer, disk and the plan's), the wrong answers passed. */
export function rowVerdict(r: FaultRow, x: RowResult): string[] {
  const out = x.failures.map((f) => `${f.kind}: ${f.detail}`);
  for (const c of new Set<Check>(['answer', 'disk', ...planOf(r)])) if (!x.checked.includes(c)) out.push(`check not run: ${c}`);
  for (const k of mutantsGreen(r, x.run, x.ctx)) if (MUTANT_EXCEPTIONS[`${rowKey(r)} ${k}`] === undefined) out.push(`wrong answer passed: ${k}`);
  return out;
}

/**
 * Redirect 27 (2): the rules that took effect on a row — those hit whose removal changes the row's verdict (a rule that
 * is hit but whose removal leaves the verdict as it was did not take effect).
 */
export function effectiveRules(r: FaultRow, x: RowResult): string[] {
  const green = (b: RowResult['run'], ctx: RowResult['ctx']): boolean => judge(r, b, ctx).failures.length === 0;
  const ok = green(x.run, x.ctx);
  const wrong = mutants(r, x.run, x.ctx).filter((m) => !green(m.run, x.ctx));
  return x.hits.filter((h) =>
    withoutRule(h, () => {
      // the references made again without the rule where it makes them (the JS's reads, the core's run)
      const ctx = /^(ROW_RULES|BASH_ROW_RULES|shift) /.test(h) || h.startsWith('ANSWER_TABLE ') ? ctxOf(r) : x.ctx;
      // the row's verdict changes, or a wrong answer the rule made red passes without it
      return green(x.run, ctx) !== ok || wrong.some((m) => green(m.run, ctx));
    }),
  );
}

/**
 * Redirect 29 (1): the census over the table's rows — per path, the components its rows observe; and the gaps: a
 * component a row observes that no kind changes, or a kind of it the judgement passes (the path does not compare it).
 */
export type CensusAcc = Map<string, { comps: Set<string>; gaps: string[] }>;
export function addCensus(acc: CensusAcc, r: FaultRow, x: RowResult, ...fns: Parameters<typeof censusOf> extends [unknown, unknown, ...infer F] ? F : never): void {
  const c = censusOf(r, x, ...fns);
  const p = c.path ?? '(no path)';
  const a = acc.get(p) ?? { comps: new Set<string>(), gaps: [] };
  for (const cell of c.cells) {
    a.comps.add(cell.component);
    if (!cell.kinds.length) a.gaps.push(`${rowKey(r)} ${cell.component}: no kind changes it`);
    for (const k of cell.green) a.gaps.push(`${rowKey(r)} ${cell.component}: ${k} passed`);
  }
  acc.set(p, a);
}
export function censusTable(acc: CensusAcc): { table: Record<string, string[]>; gaps: string[] } {
  const table = Object.fromEntries([...acc].sort().map(([p, a]) => [p, [...a.comps].sort()]));
  return { table, gaps: [...acc.values()].flatMap((a) => a.gaps) };
}
/**
 * P3 (PR-3c-2): the census against the pinned one over every path — a pinned path no row took (`not on any row`), a path
 * the rows took that is not pinned, and per path the components more (+) or fewer (−). `skip`: pinned paths a table has
 * no rows of by design (not asked to be on a row).
 */
export function censusDiff(table: Readonly<Record<string, readonly string[]>>, pinned: Readonly<Record<string, readonly string[]>>, skip: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const [p, comps] of Object.entries(pinned)) {
    if (skip.includes(p)) continue;
    const t = table[p];
    if (!t) {
      out.push(`not on any row: ${p}`);
      continue;
    }
    for (const c of t) if (!comps.includes(c)) out.push(`${p}: +${c}`);
    for (const c of comps) if (!t.includes(c)) out.push(`${p}: -${c}`);
  }
  for (const p of Object.keys(table)) if (!(p in pinned)) out.push(`not pinned: ${p}`);
  return out.sort();
}

/**
 * PR-3c-2 (G4): the fault table's covers, made from its rows (entry × point) — never written by hand. A row covers the
 * items of the contract's table (lock-bash-generation-items-4559.json; a static item aside) whose text has the row's
 * point among its words (a word: letters, digits and hyphens).
 */
export function faultRowCovers(items: ReadonlyArray<{ id: string; kind: string; text: string }>, pairs: ReadonlyArray<{ entry: string; point: string }>): Record<string, string[]> {
  const words = items.filter((i) => i.kind !== 'static').map((i) => ({ id: i.id, words: new Set(i.text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []) }));
  const out: Record<string, string[]> = {};
  for (const { entry, point } of pairs) {
    const ids = words.filter((w) => w.words.has(point)).map((w) => w.id);
    if (!ids.length) continue;
    const key = `${entry} ${point}`;
    out[key] = [...new Set([...(out[key] ?? []), ...ids])].sort();
  }
  return out;
}
/** The fault table's rows as a source of the contract's matching (matchItems): one per (entry, point) that covers. */
export const faultCoverSource = (covers: Readonly<Record<string, readonly string[]>>): { where: string; rows: { id: string; covers: string[] }[] } => ({
  where: 'lock-bash-fault-table-4559',
  rows: Object.entries(covers).map(([id, c]) => ({ id, covers: [...c] })),
});
