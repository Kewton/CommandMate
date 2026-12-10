/**
 * #4559 PR-3b (redirect 7): the heavy bash fault table — every scened entry, every reached (point, value), at every k.
 * Not run by the normal unit gate: the leader runs it once per PR on a copy with CM_LOCK_FAULT_TABLE_FULL=1 (vitest.config,
 * verify.yaml, package.json and CI are not changed). The rows are the normal table's generator at every k (the normal
 * table checks that its rows are a part of these).
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { BASH_SCENARIOS, heavyOnlyRuleIds, REPO, runRow } from './lock-bash-fault-rows-4559';
import { CENSUS, HEAVY_REGISTRY } from './lock-bash-fault-registry-4559';
import { addCensus, censusDiff, censusTable, effectiveRules, registryDiff, rowKey, rowVerdict, sceneRows, tableRows, type CensusAcc } from './lock-bash-fault-table-4559';
import { SCENE_COUNT } from './lock-bash-fault-g1-4559.oracle';
import { SCENE_OPEN, SCENE_OPEN_COUNT, sceneOpenMatch } from './lock-bash-fault-g1-open-4559';

vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

/** every row's verdict, written to dev-reports/ (when it exists) for the red list by cause (redirect 23 (5)) */
const VERDICTS: Array<{ row: string; verdict: string[]; bash: unknown; checked: string[] }> = [];
afterAll(() => {
  const dir = path.join(REPO, 'dev-reports');
  if (VERDICTS.length && fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'issue-4559-pr3b-verdicts-heavy.json'), JSON.stringify(VERDICTS, null, 1));
});

const FULL = process.env.CM_LOCK_FAULT_TABLE_FULL === '1';

describe.runIf(FULL)('#4559 the heavy bash fault table (every k)', () => {
  // the rows are generated (26 discovery runs) only when the table runs: a skipped suite is still collected
  const rows = FULL ? tableRows('all') : [];
  // redirect 28 (2): the heavy table's own rules, on the rows they took effect on (taken out, the verdict changes)
  const heavy = heavyOnlyRuleIds();
  const hits = new Map<string, Set<string>>();
  const census: CensusAcc = new Map();
  it('has rows for every scened entry', () => {
    expect(new Set(rows.map((r) => r.entry)).size).toBe(Object.keys(BASH_SCENARIOS).length);
  });
  if (rows.length)
    it.each(rows.map((r) => [rowKey(r), r] as const))('%s', (_key, r) => {
      const x = runRow(r);
      const v = rowVerdict(r, x);
      VERDICTS.push({ row: rowKey(r), verdict: v, bash: x.bash, checked: x.checked });
      // only the rows a heavy-only rule was hit on are taken apart (the heavy table's time stays the same elsewhere)
      if (x.hits.some((h) => heavy.includes(h))) for (const h of effectiveRules(r, x)) if (heavy.includes(h)) hits.set(h, (hits.get(h) ?? new Set()).add(rowKey(r)));
      addCensus(census, r, x);
      expect(v, JSON.stringify(x.bash)).toEqual([]);
    });
  it('redirect 29 (1): the census at every k — no gap, each path as pinned (CENSUS)', () => {
    const { table, gaps } = censusTable(census);
    expect(gaps).toEqual([]);
    // P3 (PR-3c-2): every pinned path, not only the paths the rows took (a path no row reaches any more is red)
    expect(censusDiff(table, CENSUS)).toEqual([]);
  });
  it('redirect 28 (2): each heavy-only rule took effect on its pinned rows (HEAVY_REGISTRY; more, fewer or none is red)', () => {
    expect(registryDiff(HEAVY_REGISTRY, hits)).toEqual([]);
  });
});

/**
 * #4559 PR-3c-3 (G1, decision 4): the rows of the entries' other scenes (G1_SCENES) — every point a scene reaches that
 * its entry's own scene does not, every k, every value — here only (the normal table adds none). Each row is judged as
 * the table's rows are (runRow on the row's scene: its JS on the same disk, or the bash rules against the scene's own
 * runs); the census and the registries stay the own scenes' (pinned above).
 */
describe.runIf(FULL)('#4559 PR-3c-3 G1: the scenes’ rows (every k)', () => {
  const rows = FULL ? sceneRows('all') : [];
  it('every scene has rows; the open list names scene rows only, and is the size pinned', () => {
    expect(new Set(rows.map((r) => `${r.entry}@${r.scene}`)).size).toBe(SCENE_COUNT);
    const keys = new Set(rows.map(rowKey));
    expect(Object.keys(SCENE_OPEN).filter((k) => !keys.has(k))).toEqual([]);
    expect(Object.keys(SCENE_OPEN).length).toBe(SCENE_OPEN_COUNT);
  });
  if (rows.length)
    it.each(rows.map((r) => [rowKey(r), r] as const))('%s', (key, r) => {
      const x = runRow(r);
      const v = rowVerdict(r, x);
      VERDICTS.push({ row: key, verdict: v, bash: x.bash, checked: x.checked });
      // green, or red exactly as SCENE_OPEN lists it (the kinds of its verdict; a product:* row's digest and passed mutants too)
      expect(sceneOpenMatch(key, v), JSON.stringify({ verdict: v, bash: x.bash })).toEqual([]);
    });
});
