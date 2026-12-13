/**
 * #4559 PR-3b (re-instruction 3, case 1): the contract's item table (lock-bash-generation-items-4559.json, the leader's,
 * kept as written) ↔ the rows of the tests, by ID.
 *
 * A row carries `covers` (the item IDs it executes and observes) where the row is made: an entry of a rows module
 * (`CoveredRow`: its `run` is the row — there is no covers without its run), or the table's row (ROW_COVERS in the
 * table's oracle, keyed by its RowId: a row taken out of ROW_IDS is a type error there, and the table test checks
 * that every row of ROW_IDS has its run). Static items (source scans) go in `staticCovers`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'vitest';

export type ItemKind = 'row' | 'invariant' | 'accept' | 'static';
export interface Item {
  id: string;
  kind: ItemKind;
  text: string;
  mutation?: string;
}

/** A test row with what it covers: made into an `it` by defineCoveredRows (its run is the row). */
export interface CoveredRow {
  id: string;
  /** The it's title when it is not the ID and the covers (a row that was an it before its covers: its name is kept). */
  title?: string;
  covers: string[];
  staticCovers?: string[];
  timeoutMs?: number;
  run: () => Promise<void> | void;
}

/**
 * An `it` of an existing test file that covers items (D2, D3, D4, T5: rows that were `it`s before the item table): made
 * through its handle — `<handle>.it(title, fn)` / `<handle>.each(table)(title, fn)` in `file` — so the covers are where
 * the `it` is made; the matching checks the handle is used there (an `it` taken out leaves its handle unused: red).
 */
export interface CoveredItSpec {
  id: string;
  covers: string[];
  /** The test file (relative to tests/unit) that makes the `it` through the handle. */
  file: string;
  /** The exported name of the handle. */
  handle: string;
}
export function coveredIt(spec: CoveredItSpec): { spec: CoveredItSpec; it: typeof it; each: typeof it.each } {
  return { spec, it, each: it.each };
}

/** The rows a source names, for the matching (the row's place, the run that makes it). */
export interface RowSource {
  where: string;
  rows: { id: string; covers: string[]; staticCovers?: string[] }[];
}

export const ITEMS_FILE = path.join(__dirname, 'lock-bash-generation-items-4559.json');
export const loadItems = (file = ITEMS_FILE): Item[] => (JSON.parse(fs.readFileSync(file, 'utf8')) as { items: Item[] }).items;

/** One `it` per row (its title is the row's ID and what it covers). */
export function defineCoveredRows(rows: CoveredRow[]): void {
  for (const r of rows) {
    it(r.title ?? `${r.id} [${[...r.covers, ...(r.staticCovers ?? []).map((s) => `static:${s}`)].join(' ')}]`, r.run, r.timeoutMs ?? 60_000);
  }
}

/**
 * The matching: (1) every item has a cover (static: a staticCovers), (2) no cover names an ID the table lacks,
 * (3) the kind and the field agree (row / invariant / accept in covers, static in staticCovers). Problems, one per line.
 */
export function matchItems(items: Item[], sources: RowSource[]): string[] {
  const problems: string[] = [];
  const byId = new Map(items.map((i) => [i.id, i]));
  if (byId.size !== items.length) problems.push('the item table repeats an ID');
  const covered = new Map<string, string[]>();
  const staticCovered = new Map<string, string[]>();
  for (const s of sources) {
    for (const r of s.rows) {
      for (const c of r.covers) {
        const item = byId.get(c);
        if (!item) problems.push(`${s.where} ${r.id}: covers ${c}, not an item of the table`);
        else if (item.kind === 'static') problems.push(`${s.where} ${r.id}: covers ${c} (static) — a static item goes in staticCovers`);
        covered.set(c, [...(covered.get(c) ?? []), `${s.where} ${r.id}`]);
      }
      for (const c of r.staticCovers ?? []) {
        const item = byId.get(c);
        if (!item) problems.push(`${s.where} ${r.id}: staticCovers ${c}, not an item of the table`);
        else if (item.kind !== 'static') problems.push(`${s.where} ${r.id}: staticCovers ${c} (${item.kind}) — only a static item goes there`);
        staticCovered.set(c, [...(staticCovered.get(c) ?? []), `${s.where} ${r.id}`]);
      }
    }
  }
  for (const i of items) {
    if (i.kind === 'static') {
      if (!staticCovered.has(i.id)) problems.push(`${i.id} (static): no row's staticCovers names it`);
    } else if (!(covered.get(i.id) ?? []).some((w) => w)) {
      problems.push(`${i.id} (${i.kind}): no row covers it`);
    }
  }
  return problems;
}
