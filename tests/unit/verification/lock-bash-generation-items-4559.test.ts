/**
 * #4559 PR-3b (re-instruction 3, case 1): the contract's item table (lock-bash-generation-items-4559.json) ↔ the covers of
 * the test rows, by ID — every item covered by a row that runs it (static items by a scan row's staticCovers), no cover
 * naming an ID the table lacks, the kind and the field agreeing. The self-tests below show the matching is not vacuous:
 * an item taken out of the table, a cover taken off a row, a static item moved into covers — each is red.
 *
 * The sources are the rows themselves: the table's ROW_COVERS (keyed by its RowId, next to ROW_IDS) and the rows modules
 * (each entry is the row: its run makes the `it`). A rows module is matched only with the test file that runs it
 * (defineCoveredRows(<its export>) there).
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadItems, matchItems, type Item, type RowSource } from './lock-bash-generation-items-4559';
import { ROW_COVERS, ROW_IDS } from './lock-bash-generation-table-4559.oracle';
import { BASH_GEN_ROWS } from './machine-lock-generation-bash-4559.rows';
import { UAT_DRAIN_ROWS } from './run-lock-bash-handoff-drain-4559.rows';
import { COVERED_ITS } from './lock-bash-generation-covered-its-4559';

const HERE = __dirname;
const UNIT = path.resolve(__dirname, '..');

/** The rows modules and the test file that makes their rows into `it`s. */
const MODULES = [
  { where: 'machine-lock-generation-bash-4559.rows.ts', exportName: 'BASH_GEN_ROWS', runBy: 'machine-lock-generation-bash-4559.test.ts', rows: BASH_GEN_ROWS },
  { where: 'run-lock-bash-handoff-drain-4559.rows.ts', exportName: 'UAT_DRAIN_ROWS', runBy: 'run-lock-bash-handoff-drain-4559.test.ts', rows: UAT_DRAIN_ROWS },
];

const sources = (): RowSource[] => [
  { where: 'lock-bash-generation-table-4559 (ROW_COVERS)', rows: ROW_IDS.map((id) => ({ id, ...ROW_COVERS[id] })) },
  ...MODULES.map((m) => ({ where: m.where, rows: m.rows })),
  ...COVERED_ITS.map((h) => ({ where: h.spec.file, rows: [{ id: h.spec.id, covers: h.spec.covers }] })),
];

describe('#4559 PR-3b: the contract\'s item table ↔ the covers of the rows', () => {
  const items = loadItems();

  it('the table is the leader\'s (101 items: row 76, invariant 13, accept 9, static 3)', () => {
    const count = (k: Item['kind']) => items.filter((i) => i.kind === k).length;
    expect([items.length, count('row'), count('invariant'), count('accept'), count('static')]).toEqual([101, 76, 13, 9, 3]);
  });

  it('every rows module is run by its test file', () => {
    for (const m of MODULES) {
      expect(fs.readFileSync(path.join(HERE, m.runBy), 'utf8'), `${m.runBy} runs ${m.exportName}`).toContain(`defineCoveredRows(${m.exportName})`);
    }
  });

  it('every handle of an existing it is used in its file (the it is made through it)', () => {
    for (const h of COVERED_ITS) {
      const text = fs.readFileSync(path.join(UNIT, h.spec.file), 'utf8');
      expect(text.includes(`${h.spec.handle}.it`) || text.includes(`${h.spec.handle}.each(`), `${h.spec.file} makes an it through ${h.spec.handle}`).toBe(true);
    }
  });

  it('every item is covered, no cover names an ID the table lacks, and the kind and the field agree', () => {
    expect(matchItems(items, sources())).toEqual([]);
  });

  describe('self-test: the matching is not vacuous', () => {
    it('an item taken out of the table: its covers name an ID the table lacks', () => {
      const covered = sources().flatMap((s) => s.rows.flatMap((r) => r.covers));
      const drop = items.find((i) => covered.includes(i.id))!;
      const problems = matchItems(items.filter((i) => i !== drop), sources());
      expect(problems.some((p) => p.includes(`covers ${drop.id}, not an item of the table`))).toBe(true);
    });

    it('a cover taken off a row: the item it alone covered is uncovered', () => {
      const all = sources();
      const counts = new Map<string, number>();
      for (const s of all) for (const r of s.rows) for (const c of r.covers) counts.set(c, (counts.get(c) ?? 0) + 1);
      const only = [...counts].find(([, n]) => n === 1)![0];
      const without = all.map((s) => ({ ...s, rows: s.rows.map((r) => ({ ...r, covers: r.covers.filter((c) => c !== only) })) }));
      expect(matchItems(items, without)).toContain(`${only} (${items.find((i) => i.id === only)!.kind}): no row covers it`);
    });

    it('a static item moved from staticCovers into covers: red (the kind and the field)', () => {
      const all = sources();
      const moved = all.map((s) => ({
        ...s,
        rows: s.rows.map((r) => ({ ...r, covers: [...r.covers, ...(r.staticCovers ?? [])], staticCovers: [] })),
      }));
      const problems = matchItems(items, moved);
      for (const i of items.filter((x) => x.kind === 'static')) {
        expect(problems).toContain(`${i.id} (static): no row's staticCovers names it`);
        expect(problems.some((p) => p.includes(`covers ${i.id} (static)`))).toBe(true);
      }
    });

    it('a row / invariant / accept item in staticCovers: red', () => {
      const id = items.find((i) => i.kind === 'invariant')!.id;
      expect(matchItems(items, [...sources(), { where: 'seed', rows: [{ id: 'seed', covers: [], staticCovers: [id] }] }])).toContain(
        `seed seed: staticCovers ${id} (invariant) — only a static item goes there`,
      );
    });
  });
});
