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
 *      is not a short, safe regular expression, a list instead of a mapping, …) → fail
 *      `sidecar-malformed` (F4). I-A (re-instruction r2): with the marker in HEAD this holds also
 *      where the root has no marker, and a broken sidecar is never step 1's "nothing declared" —
 *      not-applicable is left for a branch with the marker in neither HEAD nor the root (and not
 *      deleted), and for a change in no area with no sidecar;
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
  | 'malformed'
  | 'not-mapping';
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
  // I-A: a sidecar of a broken shape is never "nothing declared".
  const broken = decl === 'malformed' || decl === 'not-mapping';

  // 1
  if (areas.length === 0 && !declares && !broken) return observed('not-applicable', [], areas, false);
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
  // I-A: the marker in HEAD — a broken sidecar is a fail even where the root has no marker.
  if (marker !== 'head+root') return broken ? observed('fail', ['sidecar-malformed'], areas, true) : observed('not-applicable', [], areas, true);
  // 2b (F4)
  if (broken) return observed('fail', ['sidecar-malformed'], areas, true);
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

// ---------------------------------------------------------------------------
// I-A (re-instruction r2): inputs that cannot be read, on a real repository
// ---------------------------------------------------------------------------

/**
 * One input the judgement reads, broken (or not): the sidecar (absent, not JSON, of another shape),
 * the root (a shallow boundary), the marker (deleted — alone, and with a sidecar that is not JSON:
 * b-P2-1), git (its first call of the judge fails), the closure (a file of it cannot be read) and the
 * judge (a git call in the middle of the table check fails).
 */
export type BrokenInput =
  | 'none'
  | 'sidecar-absent'
  | 'sidecar-not-json'
  | 'sidecar-shape'
  | 'root-unreadable'
  | 'marker-deleted'
  | 'marker-deleted+not-json'
  | 'git-fails'
  | 'closure-unreadable'
  | 'judge-throws';
/** The marker in HEAD and at the branch's root: `head-only` is a branch from before 2b, refreshed. */
export type MarkerAt = 'head+root' | 'head-only' | 'neither';
/** Where the verdict is used: precheck's table step, merge-pr's R2, publish-pr's R6. */
export type GateStage = 'precheck' | 'merge-pr-r2' | 'publish-pr-r6';

/** What a stage does with the branch: whether it lets it through, and the table step it acted on. */
export interface GateObservation {
  pass: boolean;
  /** The step `table` of the precheck record the stage acted on; '-' when the step is not there. */
  table: 'ok' | 'fail' | '-';
}

/**
 * The inputs merge-pr R2 and publish-pr R6 do not read. r3 (§3, P1-1): none — both judge the table
 * again where they stand (pr-common.mjs tableRecheck) besides comparing the sidecar's hash, so every
 * row of the gate table is kept. table-change: r2 left root-unreadable, git-fails, closure-unreadable
 * and judge-throws out of R2・R6.
 */
export const NOT_READ_BY_STAGES: readonly BrokenInput[] = [];

/**
 * The fixture: a branch that put the table first, then changed `src/lib/db/x.ts`, with a sidecar
 * declaring `risk: [data]` and the table — ok when judged. I-A:
 *
 *   - the marker deleted (with any sidecar) → fail;
 *   - the marker in HEAD and at the root → every broken input of steps 1〜6 is a fail; the absent
 *     sidecar too, as the change is in an area (`no-contract`). r3 (human decision (b)): the table
 *     check (step 7) is a note, never the verdict — a closure that cannot be read and a git call of
 *     the table check that fails leave the verdict ok (the note says `unknown`);
 *   - the marker in HEAD only (I4: the root decides) → a sidecar that cannot be read or is of another
 *     shape, a root git cannot read, git failing — all read before the root's answer — are a fail;
 *     an absent sidecar is today's not-applicable (I4), and the closure and the table check, never
 *     read on such a branch, change nothing;
 *   - the marker in neither (and not deleted) → not-applicable, whatever is broken — but a sidecar
 *     that cannot be read or is of another shape (table-change: r4.2 §4, Q6: a fail, whatever the marker).
 *
 * table-change: r4 §3.3 (Q1) — the table is judged by precheck only; merge-pr R2 and publish-pr R6
 * compare the fingerprint of the table's input at each operation (table-r4-4664.oracle.ts), so the
 * stage here is precheck's.
 */
export function gateOracle(row: TableRow): GateObservation {
  const input = row.input as BrokenInput;
  const marker = row.marker as MarkerAt;
  const pass = (table: GateObservation['table']): GateObservation => ({ pass: table !== 'fail', table });

  if (input === 'marker-deleted' || input === 'marker-deleted+not-json') return pass('fail');
  // table-change: r4.2 §4 (Q6) — a sidecar that cannot be read or is of another shape is a fail whatever the marker says.
  if (input === 'sidecar-not-json' || input === 'sidecar-shape') return pass('fail');
  if (marker === 'neither') return pass('-');
  // table-change: r3 (b) — closure-unreadable and judge-throws break step 7 only, a note now.
  if (marker === 'head+root') return pass(input === 'none' || input === 'closure-unreadable' || input === 'judge-throws' ? 'ok' : 'fail');
  // head-only
  if (input === 'root-unreadable' || input === 'git-fails') return pass('fail');
  return pass('-');
}

// ---------------------------------------------------------------------------
// I-B (re-instruction r2): how a reference is written, read from the syntax tree
// ---------------------------------------------------------------------------

/** One way a file names another (`<spec>`: the oracle from the test, or rows.ts from the oracle). */
export type ImportForm =
  | 'import-named'
  | 'import-default'
  | 'import-namespace'
  | 'import-side-effect'
  | 'import-mixed-type-value'
  | 'export-named-from'
  | 'export-star-from'
  | 'export-star-as-from'
  | 'dynamic-import'
  | 'require'
  | 'import-equals-require'
  | 'none'
  | 'import-type'
  | 'import-type-specifiers'
  | 'import-type-equals-require'
  | 'export-type-from'
  | 'export-type-specifiers-from'
  | 'export-type-star-from'
  | 'line-comment'
  | 'block-comment'
  | 'midline-comment'
  | 'string-literal'
  | 'template-literal'
  | 'dynamic-import-non-literal';
/** The file named: the oracle (from the test) or a helper the oracle imports (the closure's edge). */
export type ImportTarget = 'oracle' | 'helper';

/**
 * The forms that load the file at run time (I-B): a value import (named, default, namespace, a bare
 * `import '<spec>'`, a clause with a value beside a type), `export … from` and `export * from`, a
 * dynamic `import('<spec>')` of a string literal, `require('<spec>')` and `import x = require(…)`.
 */
export const VALUE_FORMS: readonly ImportForm[] = [
  'import-named',
  'import-default',
  'import-namespace',
  'import-side-effect',
  'import-mixed-type-value',
  'export-named-from',
  'export-star-from',
  'export-star-as-from',
  'dynamic-import',
  'require',
  'import-equals-require',
];

/** The state of one note of the table check (step 7; r3: a note, never the verdict). '-': no such note. */
export type NoteState = 'ok' | 'ng' | 'unknown' | '-';

/**
 * The judge's answer on one form. table-change: r3 (b) — step 7 is a note, so the form is observed
 * on the notes `test` (the test imports the oracle) and `table-change` (the closure), the verdict
 * staying ok; r2 read the same on the verdict's codes.
 */
export interface ImportObservation {
  verdict: 'ok' | 'fail';
  test: NoteState;
  tableChange: NoteState;
}

/**
 * A branch with the marker, the table first, then `src/lib/db/x.ts`, `risk: [data]` and the table.
 * Only the one line naming the target changes:
 *
 *   - target oracle: the test names the oracle in `form` and takes its expectation from its own
 *     `() => 0` otherwise. A form of VALUE_FORMS imports the oracle (note `test` ok); any other — a
 *     type, a comment anywhere on a line, a string or a template, a specifier that is not a literal —
 *     does not (note `test` ng);
 *   - target helper: the oracle names `rows.ts` in `form`, and a later commit changes rows.ts with no
 *     `table-change:`. A form of VALUE_FORMS puts rows.ts in the closure (note `table-change` ng);
 *     any other does not (ok).
 *
 * The verdict is ok on every row (I-B is read by the notes; r3 (b)).
 */
export function importFormOracle(row: TableRow): ImportObservation {
  const loads = VALUE_FORMS.includes(row.form as ImportForm);
  if ((row.target as ImportTarget) === 'oracle') {
    return { verdict: 'ok', test: loads ? 'ok' : 'ng', tableChange: 'ok' };
  }
  return { verdict: 'ok', test: 'ok', tableChange: loads ? 'ng' : 'ok' };
}

// ---------------------------------------------------------------------------
// I-A r3 (human decision 12-02 (b)): the read layer table-read.mjs — absent / read / unreadable
// (design-4664-pr2b-r3-readlayer.md §1, §2, §5, r3.1 P2-5, r3.2)
// ---------------------------------------------------------------------------

/**
 * One fault of an input the judgement reads, on the fixture of gateOracle (the table first, then
 * `src/lib/db/x.ts`, the sidecar declaring `risk: [data]` and the table). The number is the row of
 * §5 (P2-5: a row of claude-12's review r3.1 P2-5; r3.2: of the PM's disposition).
 */
export type ReadFault =
  | 'none'
  | 'marker-ls-tree-128' // §5 #1: git ls-tree of HEAD's marker exits 128
  | 'marker-symlink-dangling' // #2, #3: a commit turns the marker into a link to nothing (T, mode 120000)
  | 'marker-symlink-readable' // P2-5 (c5 C5): the marker a link to a file that reads
  | 'marker-tree' // P2-5: HEAD's marker is a directory (table-gate.json/x)
  | 'marker-gitlink' // P2-5: HEAD's marker is a gitlink (160000)
  | 'marker-deleted' // #4
  | 'orchestrate-dir-symlink' // P2-5: scripts/orchestrate turned into a link (the marker comes in as D)
  | 'rev-list-128' // #6
  | 'rev-list-empty' // P2-5: rev-list exits 0 with nothing
  | 'root-ls-tree-128' // #7: the root's ls-tree exits 128 (shallow)
  | 'diff-128' // #19
  | 'diff-spawn-enoent' // #19: the spawn of git fails
  | 'diff-unpaired' // P2-5: the NUL list does not pair
  | 'diff-status-U' // P2-5
  | 'diff-status-X' // P2-5
  | 'worktree-marker-eacces' // r3.2 #31 / P2-5: git has the blob, the working tree's marker is mode 000
  | 'worktree-marker-eacces+sidecar-absent' // r3.2 #31: … and no sidecar
  | 'sidecar-absent' // #8 (head-only), no-contract (head+root)
  | 'sidecar-not-json' // #9
  | 'sidecar-null' // #10
  | 'sidecar-list' // P2-5
  | 'sidecar-empty-object' // #11
  | 'sidecar-version-2' // #12
  | 'sidecar-other-issue' // #13
  | 'sidecar-extra-key' // r3.1 P2-4: a key contract.mjs never writes
  | 'sidecar-extra-writers-key' // r3.1 P2-4 / P3-6: an extra key inside table.writers
  | 'sidecar-mode-000' // #14
  | 'sidecar-parent-mode-000' // #15
  | 'sidecar-dangling-symlink' // #16
  | 'sidecar-symlink-readable' // #17
  | 'sidecar-directory' // #18
  | 'sidecar-commandmate-file' // P2-5: `.commandmate` is a file (ENOTDIR)
  | 'sidecar-tasks-dangling-symlink' // r3.1 P2-5 (P3-2): `.commandmate/tasks` a link to nothing
  | 'sidecar-commandmate-dangling-symlink'; // r3.1 P2-5 (P3-2): `.commandmate` a link to nothing

/** The marker in HEAD and at the root, or in HEAD only (a branch from before 2b, refreshed). */
export type ReadMarker = 'head+root' | 'head-only';

/** What judgeTableAt answers: the verdict and its reason codes (sorted, each once). */
export interface ReadObservation {
  verdict: 'not-applicable' | 'ok' | 'fail';
  codes: string[];
}

/** HEAD's marker cannot be read by git (§1: exit≠0, mode 120000, a tree, a commit). */
const MARKER_UNREADABLE: readonly ReadFault[] = ['marker-ls-tree-128', 'marker-symlink-dangling', 'marker-symlink-readable', 'marker-tree', 'marker-gitlink'];
/** The branch's changes cannot be read (§1: exit≠0, a spawn that fails, no pairs, a status not A C M T D). */
const DIFF_UNREADABLE: readonly ReadFault[] = ['diff-128', 'diff-spawn-enoent', 'diff-unpaired', 'diff-status-U', 'diff-status-X'];
/** The sidecar cannot be read (§1: an lstat error other than ENOENT on any component, a link, a directory, not JSON). */
const SIDECAR_UNREADABLE: readonly ReadFault[] = [
  'sidecar-not-json',
  'sidecar-mode-000',
  'sidecar-parent-mode-000',
  'sidecar-dangling-symlink',
  'sidecar-symlink-readable',
  'sidecar-directory',
  'sidecar-commandmate-file',
  'sidecar-tasks-dangling-symlink',
  'sidecar-commandmate-dangling-symlink',
];
/** The sidecar is JSON of another shape (§1, r3.1 P2-4: version 1, this issue, the known keys only). */
const SIDECAR_MALFORMED: readonly ReadFault[] = [
  'sidecar-null',
  'sidecar-list',
  'sidecar-empty-object',
  'sidecar-version-2',
  'sidecar-other-issue',
  'sidecar-extra-key',
  'sidecar-extra-writers-key',
];

/**
 * judgeTableAt on the read layer (design §2), in its order:
 *
 *   1. HEAD's marker and the branch's changes are read first; either unreadable → fail
 *      `marker-unreadable` / `diff-unreadable` (the marker first: P3-4 fixes #3 to marker-unreadable);
 *   2. the marker absent in HEAD (git says so: exit 0, nothing listed) → a D of it in the changes is
 *      `marker-deleted`; otherwise not-applicable (I4);
 *   3. the branch's own commits: unreadable → `own-unreadable`, none → `no-own-commit`; the root
 *      (`own[0]^`) git cannot read → `root-unreadable`;
 *   4. the marker in HEAD only: the sidecar unreadable / malformed → fail; absent or read →
 *      not-applicable (I4);
 *   5. the root has it: the sidecar unreadable / malformed → fail; absent → steps 1〜6 of judgeTable
 *      with no sidecar (`no-contract`: the change is in data); read → ok.
 *
 * The working tree's marker is never read (r3.2 #31): mode 000 on it changes nothing.
 */
export function readLayerOracle(row: TableRow): ReadObservation {
  const fault = row.fault as ReadFault;
  const marker = row.marker as ReadMarker;
  const fail = (code: string): ReadObservation => ({ verdict: 'fail', codes: [code] });

  if (MARKER_UNREADABLE.includes(fault)) return fail('marker-unreadable');
  if (DIFF_UNREADABLE.includes(fault)) return fail('diff-unreadable');
  if (fault === 'marker-deleted' || fault === 'orchestrate-dir-symlink') return fail('marker-deleted');
  if (fault === 'rev-list-128') return fail('own-unreadable');
  if (fault === 'rev-list-empty') return fail('no-own-commit');
  if (fault === 'root-ls-tree-128') return fail('root-unreadable');

  const sidecar = SIDECAR_UNREADABLE.includes(fault)
    ? 'unreadable'
    : SIDECAR_MALFORMED.includes(fault)
      ? 'malformed'
      : fault === 'sidecar-absent' || fault === 'worktree-marker-eacces+sidecar-absent'
        ? 'absent'
        : 'read';
  if (sidecar === 'unreadable') return fail('sidecar-unreadable');
  if (sidecar === 'malformed') return fail('sidecar-malformed');
  if (marker === 'head-only') return { verdict: 'not-applicable', codes: [] };
  if (sidecar === 'absent') return fail('no-contract');
  return { verdict: 'ok', codes: [] };
}

/** How the changed file is named (§5 #20〜#22): plainly, in Japanese, with a space, `"` and a newline, or a T only. */
export type PathForm = 'plain' | 'japanese' | 'space-quote-newline' | 'typechange';
/** In an area (src/lib/db/) or outside every area (src/components/; §5 #23). */
export type PathWhere = 'area' | 'outside';

/**
 * §5 #20〜#23: the marker at the root, no sidecar, one commit changing one file. git quotes a path
 * with a byte outside ASCII, `"` or a newline (core.quotePath), and a T (a file turned into a link)
 * is not among ACMR — the read layer reads `-z --name-status` and keeps T, so the name never decides:
 * in an area it is `no-contract`, outside every area not-applicable (no table step).
 */
export function pathOracle(row: TableRow): ReadObservation {
  return (row.where as PathWhere) === 'area' ? { verdict: 'fail', codes: ['no-contract'] } : { verdict: 'not-applicable', codes: [] };
}

/** Where a record of the table is used again (§3 P1-1): precheck's own reuse, merge-pr, publish-pr. */
export type ReuseStage = 'precheck-r1' | 'merge-pr-r2' | 'publish-pr-r6';
/** After an ok record of HEAD: nothing changes (§5 #27), or the root's read breaks (#24〜#26). */
export type ReuseAfter = 'healthy' | 'root-breaks';

/** Whether the stage lets the branch through, whether a precheck ran again, and the table step of HEAD's latest precheck record. */
export interface ReuseObservation {
  pass: boolean;
  ran: boolean;
  table: 'ok' | 'fail' | '-';
}

/**
 * §3 (P1-1): the table is judged again at every use. A healthy branch's ok record is used as it is
 * (R1 reused, #27; R2 and R6 run nothing). When the judgement fails now — the root's read broke after
 * the ok record (#24〜#26) — the record's ok never covers it: precheck runs, records `table=fail` and
 * exits 1; R2 and R6 do not let the branch through on the old record.
 */
export function reuseOracle(row: TableRow): ReuseObservation {
  return (row.after as ReuseAfter) === 'healthy' ? { pass: true, ran: false, table: 'ok' } : { pass: false, ran: true, table: 'fail' };
}
