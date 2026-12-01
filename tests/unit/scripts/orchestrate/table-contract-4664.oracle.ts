/**
 * The reference reading of `judgeTable` (Issue #4664 PR-2a; the rows of F4〜F8 are PR-2b's).
 *
 * It imports nothing from scripts/ or src/: the areas of the fixture files and the order of the
 * checks are written out here as the design states them (design-4664-pr2.md r2 §3-3, §3-4) —
 *
 *   1. no changed file in the five areas, and no `risk` / `table` in the sidecar → not-applicable;
 *   2. the marker (`scripts/orchestrate/table-gate.json`) is not in the working tree (= HEAD):
 *      deleting it is a fail, otherwise not-applicable — decided without git. With the marker in
 *      HEAD, git is read for the branch's root (the first parent of its first non-merge commit):
 *      no non-merge commit on the first-parent line → fail `no-own-commit` (F6); a root git cannot
 *      read (a shallow boundary, no parent) → fail `root-unreadable` (F5); no marker there →
 *      not-applicable (I4);
 *   2b. a sidecar whose shape is not the one contract.mjs writes (`table: true`, a writers.grep that
 *      is not a short, safe regular expression, …) → fail `sidecar-malformed` (F4);
 *   3. a sidecar whose `item` is set and differs from `--item` → fail `other-item`;
 *   4. a changed file in the five areas and no sidecar / no `risk` → fail `no-contract`;
 *   5. `risk.none` with a reason → ok and waived; a blank reason → fail `blank-waiver`;
 *   6. an area the change touches that `risk` does not list → `area-not-declared`; `risk` with no
 *      `table` → `no-table` (both are collected, the step fails if either is there);
 *   7. the table itself: every finding is collected (`test-missing`, `test-no-mouth`,
 *      `test-no-oracle-import`, `first-commit`, `table-change-missing`, `table-change-blank`,
 *      `writer-unnamed`, `writers-none`). The test imports the oracle only by a value import — an
 *      `import type`, a clause of type specifiers only, a commented-out line do not count (F8); a
 *      writer's name counts only as a whole word, not inside a longer one (F7).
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
export type Marker = 'head+root' | 'head-only' | 'neither' | 'head+root-unreadable' | 'head+no-own';
export type Decl =
  | 'none'
  | 'scope-only'
  | 'waiver'
  | 'waiver-blank'
  | 'risk-data-no-table'
  | 'risk-data'
  | 'risk-data-send'
  | 'malformed';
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
  // F6: no non-merge commit of its own — the root cannot be found.
  if (marker === 'head+no-own') return observed('fail', ['no-own-commit'], areas, true);
  // F5: the root is there but git cannot read it.
  if (marker === 'head+root-unreadable') return observed('fail', ['root-unreadable'], areas, true);
  if (marker !== 'head+root') return observed('not-applicable', [], areas, true);
  // 2b (F4)
  if (decl === 'malformed') return observed('fail', ['sidecar-malformed'], areas, true);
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

export type TestFile =
  | 'ok'
  | 'absent'
  | 'no-mouth'
  | 'no-oracle-import'
  | 'type-import-only'
  | 'type-specifiers-only'
  | 'commented-import'
  | 'mixed-type-value';
export type FirstCommit = 'tests-only' | 'with-src';
export type Later =
  | 'none'
  | 'oracle-no-trailer'
  | 'oracle-trailer'
  | 'oracle-blank-trailer'
  | 'helper-no-trailer'
  | 'merge-as-parent'
  | 'merge-hand-edit';
export type Writers = 'null' | 'all-named' | 'one-unnamed' | 'route-word-only' | 'none-hit' | 'partial-name' | 'exact-short-name';

/**
 * Table B: the table check (step 7) on a branch that changed `src/lib/db/x.ts` and declared
 * `risk: [data]` with a table. Every finding of step 7 is collected, so each axis adds its own:
 *
 *   - test: absent → `test-missing`; no `defineTableTest(` → `test-no-mouth`; does not import the
 *     oracle → `test-no-oracle-import`, and so does a test that names the oracle only in
 *     `import type`, in a clause of type specifiers only, or in a comment (F8); a clause with a
 *     value beside a type (`{ type Row, oracle }`) imports it;
 *   - the first commit must change files under tests/ only, the test and the oracle among them;
 *   - a later non-merge commit that changes the oracle, or a tests/ file the oracle imports (the
 *     closure), needs `table-change: <reason>` in its body (blank → `table-change-blank`); a merge
 *     needs it only when it differs from both parents (a hand edit), and this fixture's merge
 *     body has none;
 *   - every file `writers.grep` hits under `under` must be named in the test or the oracle: by its
 *     basename when that is unique among the tracked files, by its path otherwise. No hit at all
 *     is `writers-none`. The name counts as a whole word only: `dbx-store` does not name `db.ts`
 *     (F7), `db` does.
 */
export function tableCheckOracle(row: TableRow): TableObservation {
  const codes: string[] = [];
  const test = row.test as TestFile;
  if (test === 'absent') codes.push('test-missing');
  if (test === 'no-mouth') codes.push('test-no-mouth');
  if (test === 'no-oracle-import' || test === 'type-import-only' || test === 'type-specifiers-only' || test === 'commented-import') {
    codes.push('test-no-oracle-import');
  }

  if ((row.first as FirstCommit) === 'with-src') codes.push('first-commit');

  const later = row.later as Later;
  if (later === 'oracle-no-trailer' || later === 'helper-no-trailer' || later === 'merge-hand-edit') {
    codes.push('table-change-missing');
  }
  if (later === 'oracle-blank-trailer') codes.push('table-change-blank');

  const writers = row.writers as Writers;
  if (writers === 'one-unnamed' || writers === 'route-word-only' || writers === 'partial-name') codes.push('writer-unnamed');
  if (writers === 'none-hit') codes.push('writers-none');

  return observed(codes.length > 0 ? 'fail' : 'ok', codes, ['data'], true);
}

/** One glob of AREA_PATHS, written out by hand, with a path only that glob of its area reaches. */
export interface AreaPathRow {
  /** The area the glob is listed under. */
  area: string;
  /** The glob, character for character as AREA_PATHS should hold it. */
  pattern: string;
  /** A path that, of the globs of `area`, only `pattern` reaches. */
  file: string;
  /** Every area the path is in, sorted (a path can sit in two areas). */
  areas: string[];
}

/**
 * Every glob of AREA_PATHS, by hand from the design's table (§3-1, Q1 of 12-01: wide) and the
 * additions of PR-2a (the lock of scripts/flow/flow.mjs; the data writes of cron-parser and
 * operation-audit). One row per glob — a glob removed from AREA_PATHS, or mistyped, leaves its
 * row's path outside the area, and a glob added there without a row here breaks the count.
 * Globs without a content marker (realtime, ws-server, bin, contract-parser, tsconfig) are here
 * too: the guard of I8 sees only files that carry a marker.
 */
export const AREA_PATH_ROWS: AreaPathRow[] = [
  { area: 'send', pattern: 'src/lib/session/**', file: 'src/lib/session/claude-session.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/tmux/**', file: 'src/lib/tmux/key-sequence.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/relay/**', file: 'src/lib/relay/relay-delivery.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/send-outcome/**', file: 'src/lib/send-outcome/classify-send-answer.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/cli-tools/**', file: 'src/lib/cli-tools/codex.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/polling/**', file: 'src/lib/polling/auto-yes-manager.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/prompt-answer-sender.ts', file: 'src/lib/prompt-answer-sender.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/session-key-sender.ts', file: 'src/lib/session-key-sender.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/lib/timer-manager.ts', file: 'src/lib/timer-manager.ts', areas: ['send'] },
  {
    area: 'send',
    pattern: 'src/app/api/worktrees/[id]/{send,direct-input,special-keys,interrupt,respond,prompt-response,terminal}/**',
    file: 'src/app/api/worktrees/[id]/terminal/route.ts',
    areas: ['public-contract', 'send'],
  },
  { area: 'send', pattern: 'src/hooks/{useSpecialKeys,useDirectInput}.ts', file: 'src/hooks/useDirectInput.ts', areas: ['send'] },
  { area: 'send', pattern: 'src/types/{terminal-keys,cli-tool-contracts}.ts', file: 'src/types/terminal-keys.ts', areas: ['public-contract', 'send'] },

  { area: 'lock', pattern: '**/*-lock.{ts,tsx,mjs,sh}', file: 'scripts/uat/run-lock.sh', areas: ['lock'] },
  { area: 'lock', pattern: '**/*-lock-*.{ts,mjs}', file: 'src/lib/run-lock-holder.ts', areas: ['lock'] },
  // `**` reaching zero directories: a lock file at the repository root.
  { area: 'lock', pattern: '**/machine-lock*', file: 'machine-lock.json', areas: ['lock'] },
  { area: 'lock', pattern: 'src/lib/updates/**', file: 'src/lib/updates/x.ts', areas: ['lock'] },
  { area: 'lock', pattern: 'scripts/flow/flow.mjs', file: 'scripts/flow/flow.mjs', areas: ['lock'] },

  { area: 'data', pattern: 'src/lib/db/**', file: 'src/lib/db/migrations.ts', areas: ['data'] },
  { area: 'data', pattern: 'src/lib/job-executor.ts', file: 'src/lib/job-executor.ts', areas: ['data'] },
  { area: 'data', pattern: 'src/lib/mem/**', file: 'src/lib/mem/service.ts', areas: ['data'] },
  { area: 'data', pattern: 'src/lib/push/{delivery-health,prompt-card-state}.ts', file: 'src/lib/push/prompt-card-state.ts', areas: ['data'] },
  { area: 'data', pattern: 'src/lib/schedule-manager.ts', file: 'src/lib/schedule-manager.ts', areas: ['data'] },
  { area: 'data', pattern: 'src/lib/skills/{installed-state,operation-audit}.ts', file: 'src/lib/skills/operation-audit.ts', areas: ['data'] },
  { area: 'data', pattern: 'src/lib/cron-parser.ts', file: 'src/lib/cron-parser.ts', areas: ['data'] },
  { area: 'data', pattern: 'scripts/init-and-migrate.ts', file: 'scripts/init-and-migrate.ts', areas: ['data'] },
  { area: 'data', pattern: 'scripts/migrate-*.ts', file: 'scripts/migrate-x.ts', areas: ['data'] },
  { area: 'data', pattern: 'scripts/clean-duplicate-messages.ts', file: 'scripts/clean-duplicate-messages.ts', areas: ['data'] },
  { area: 'data', pattern: 'scripts/cleanup-startup-banner-rows.mjs', file: 'scripts/cleanup-startup-banner-rows.mjs', areas: ['data'] },
  { area: 'data', pattern: 'scripts/history/**', file: 'scripts/history/dedupe-pasted-user-rows.ts', areas: ['data'] },

  { area: 'public-contract', pattern: 'src/app/api/**', file: 'src/app/api/worktrees/[id]/files/route.ts', areas: ['public-contract'] },
  { area: 'public-contract', pattern: 'src/cli/**', file: 'src/cli/commands/send.ts', areas: ['public-contract'] },
  { area: 'public-contract', pattern: 'bin/**', file: 'bin/commandmate.js', areas: ['public-contract'] },
  { area: 'public-contract', pattern: 'src/types/**', file: 'src/types/models.ts', areas: ['public-contract'] },
  { area: 'public-contract', pattern: 'src/lib/ws-server.ts', file: 'src/lib/ws-server.ts', areas: ['public-contract'] },
  { area: 'public-contract', pattern: 'src/lib/realtime/**', file: 'src/lib/realtime/terminal-broadcast.ts', areas: ['public-contract'] },
  { area: 'public-contract', pattern: 'src/lib/tasks/contract-parser.ts', file: 'src/lib/tasks/contract-parser.ts', areas: ['public-contract'] },

  { area: 'gate', pattern: '.commandmate/verify.yaml', file: '.commandmate/verify.yaml', areas: ['gate'] },
  { area: 'gate', pattern: '.github/workflows/**', file: '.github/workflows/ci-pr.yml', areas: ['gate'] },
  { area: 'gate', pattern: 'src/lib/verification/**', file: 'src/lib/verification/scope-gate-glob.ts', areas: ['gate'] },
  { area: 'gate', pattern: 'scripts/orchestrate/**', file: 'scripts/orchestrate/precheck.mjs', areas: ['gate'] },
  {
    area: 'gate',
    pattern: 'scripts/{run-related-unit-tests,changelog-fragments,count-suppressions,run-lint-sh-if-changed,check-claudemd-size}.mjs',
    file: 'scripts/count-suppressions.mjs',
    areas: ['gate'],
  },
  { area: 'gate', pattern: 'tests/unit/guards/**', file: 'tests/unit/guards/x.test.ts', areas: ['gate'] },
  { area: 'gate', pattern: 'tests/helpers/table-test.ts', file: 'tests/helpers/table-test.ts', areas: ['gate'] },
  { area: 'gate', pattern: 'eslint.config.*', file: 'eslint.config.mjs', areas: ['gate'] },
  { area: 'gate', pattern: 'tsconfig*.json', file: 'tsconfig.server.json', areas: ['gate'] },
  { area: 'gate', pattern: 'vitest.config.*', file: 'vitest.config.ts', areas: ['gate'] },
  { area: 'gate', pattern: 'package.json', file: 'package.json', areas: ['gate'] },
  { area: 'gate', pattern: '.claude/commands/orchestrate.md', file: '.claude/commands/orchestrate.md', areas: ['gate'] },
];
