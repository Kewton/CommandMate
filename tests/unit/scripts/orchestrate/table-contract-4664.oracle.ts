/**
 * The reference reading of `judgeTable` (Issue #4664 PR-2a).
 *
 * It imports nothing from scripts/ or src/: the areas of the fixture files and the order of the
 * checks are written out here as the design states them (design-4664-pr2.md r2 §3-3, §3-4) —
 *
 *   1. no changed file in the five areas, and no `risk` / `table` in the sidecar → not-applicable;
 *   2. the marker (`scripts/orchestrate/table-gate.json`) is not in the working tree (= HEAD):
 *      deleting it is a fail, otherwise not-applicable — decided without git. With the marker in
 *      HEAD, git is read for the branch's root (the first parent of its first non-merge commit);
 *      no marker there → not-applicable (I4);
 *   3. a sidecar whose `item` is set and differs from `--item` → fail `other-item`;
 *   4. a changed file in the five areas and no sidecar / no `risk` → fail `no-contract`;
 *   5. `risk.none` with a reason → ok and waived; a blank reason → fail `blank-waiver`;
 *   6. an area the change touches that `risk` does not list → `area-not-declared`; `risk` with no
 *      `table` → `no-table` (both are collected, the step fails if either is there);
 *   7. the table itself: every finding is collected (`test-missing`, `test-no-mouth`,
 *      `test-no-oracle-import`, `first-commit`, `table-change-missing`, `table-change-blank`,
 *      `writer-unnamed`, `writers-none`).
 *
 * A step that fails stops the judgement; a later step adds nothing.
 */

import type { TableRow } from '@tests/helpers/table-test';

/** One row's observation of `judgeTable`. */
export interface TableObservation {
  verdict: 'not-applicable' | 'ok' | 'fail';
  /** The reason codes, sorted, each once. */
  codes: string[];
  waived: boolean;
  /** The five-area ids the changed files hit, sorted. */
  areas: string[];
  /** Whether the injected git was called at all. */
  gitCalled: boolean;
}

export type Changed = 'ui' | 'data' | 'data+send' | 'api-send' | 'marker-deleted';
export type Marker = 'head+root' | 'head-only' | 'neither';
export type Decl =
  | 'none'
  | 'scope-only'
  | 'waiver'
  | 'waiver-blank'
  | 'risk-data-no-table'
  | 'risk-data'
  | 'risk-data-send';
export type Item = 'null' | 'same' | 'other';

/**
 * The areas of each fixture change, by hand from the AREA_PATHS table of the design (§3-1):
 * `src/components/**` is in none; `src/lib/db/**` is data; `src/lib/session/**` is send;
 * `src/app/api/worktrees/[id]/send/**` is send and, under `src/app/api/**`, public-contract;
 * the marker is under `scripts/orchestrate/**`, gate.
 */
export const CHANGED_AREAS: Record<Changed, string[]> = {
  ui: [],
  data: ['data'],
  'data+send': ['data', 'send'],
  'api-send': ['public-contract', 'send'],
  'marker-deleted': ['gate'],
};

const RISK_OF: Partial<Record<Decl, string[]>> = {
  'risk-data-no-table': ['data'],
  'risk-data': ['data'],
  'risk-data-send': ['data', 'send'],
};

function observed(
  verdict: TableObservation['verdict'],
  codes: string[],
  areas: string[],
  gitCalled: boolean,
  waived = false
): TableObservation {
  return { verdict, codes: [...new Set(codes)].sort(), waived, areas, gitCalled };
}

/** Table A: whether the branch is judged, and whether it declared its table contract. */
export function applicabilityOracle(row: TableRow): TableObservation {
  const changed = row.changed as Changed;
  const marker = row.marker as Marker;
  const decl = row.decl as Decl;
  const item = row.item as Item;
  const areas = CHANGED_AREAS[changed];
  const declares = decl !== 'none' && decl !== 'scope-only';

  // 1
  if (areas.length === 0 && !declares) return observed('not-applicable', [], areas, false);
  // 2: deleting the marker leaves HEAD without it whatever the axis says.
  const headMarker = changed !== 'marker-deleted' && marker !== 'neither';
  if (!headMarker) {
    if (changed === 'marker-deleted') return observed('fail', ['marker-deleted'], areas, false);
    return observed('not-applicable', [], areas, false);
  }
  if (marker !== 'head+root') return observed('not-applicable', [], areas, true);
  // 3
  const sidecar = decl !== 'none';
  if (sidecar && item === 'other') return observed('fail', ['other-item'], areas, true);
  // 4
  if (areas.length > 0 && !declares) return observed('fail', ['no-contract'], areas, true);
  // 5
  if (decl === 'waiver') return observed('ok', [], areas, true, true);
  if (decl === 'waiver-blank') return observed('fail', ['blank-waiver'], areas, true);
  // 6
  const risk = RISK_OF[decl] ?? [];
  const codes: string[] = [];
  if (areas.some((area) => !risk.includes(area))) codes.push('area-not-declared');
  if (decl === 'risk-data-no-table') codes.push('no-table');
  if (codes.length > 0) return observed('fail', codes, areas, true);
  // 7: the fixture's table is a correct one.
  return observed('ok', [], areas, true);
}

export type TestFile = 'ok' | 'absent' | 'no-mouth' | 'no-oracle-import';
export type FirstCommit = 'tests-only' | 'with-src';
export type Later =
  | 'none'
  | 'oracle-no-trailer'
  | 'oracle-trailer'
  | 'oracle-blank-trailer'
  | 'helper-no-trailer'
  | 'merge-as-parent'
  | 'merge-hand-edit';
export type Writers = 'null' | 'all-named' | 'one-unnamed' | 'route-word-only' | 'none-hit';

/**
 * Table B: the table check (step 7) on a branch that changed `src/lib/db/x.ts` and declared
 * `risk: [data]` with a table. Every finding of step 7 is collected, so each axis adds its own:
 *
 *   - test: absent → `test-missing`; no `defineTableTest(` → `test-no-mouth`; does not import the
 *     oracle → `test-no-oracle-import`;
 *   - the first commit must change files under tests/ only, the test and the oracle among them;
 *   - a later non-merge commit that changes the oracle, or a tests/ file the oracle imports (the
 *     closure), needs `table-change: <reason>` in its body (blank → `table-change-blank`); a merge
 *     needs it only when it differs from both parents (a hand edit), and this fixture's merge
 *     body has none;
 *   - every file `writers.grep` hits under `under` must be named in the test or the oracle: by its
 *     basename when that is unique among the tracked files, by its path otherwise. No hit at all
 *     is `writers-none`.
 */
export function tableCheckOracle(row: TableRow): TableObservation {
  const codes: string[] = [];
  const test = row.test as TestFile;
  if (test === 'absent') codes.push('test-missing');
  if (test === 'no-mouth') codes.push('test-no-mouth');
  if (test === 'no-oracle-import') codes.push('test-no-oracle-import');

  if ((row.first as FirstCommit) === 'with-src') codes.push('first-commit');

  const later = row.later as Later;
  if (later === 'oracle-no-trailer' || later === 'helper-no-trailer' || later === 'merge-hand-edit') {
    codes.push('table-change-missing');
  }
  if (later === 'oracle-blank-trailer') codes.push('table-change-blank');

  const writers = row.writers as Writers;
  if (writers === 'one-unnamed' || writers === 'route-word-only') codes.push('writer-unnamed');
  if (writers === 'none-hit') codes.push('writers-none');

  return observed(codes.length > 0 ? 'fail' : 'ok', codes, ['data'], true);
}
