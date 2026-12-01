/**
 * contract.mjs routes: the reason check moves into `requireReason` and nothing else moves
 * (Issue #4664 PR-2a, design-4664-pr2.md r2 §3-3 "routes との寄せ", §4-5 P1〜P4, I2).
 *
 * `reasonMap` (routes.exclude.columns / rows) and a cell's `excluded` used to test a reason with
 * their own `typeof … !== 'string' || … .trim() === ''`. PR-2a replaces both with
 * `requireReason(value, <the message of today>, problems)` from table-contract.mjs, which
 * `risk.none` and `table-change:` use too — one reason check, not three.
 *
 * - P1: the golden below was taken from develop (b63301a33) before the change: for every reason
 *   value (missing, '', blanks, a number, 'x', ' x ') at every place (a column, a row, a cell),
 *   the problems, the normalized exclusions and cells, and the routes section of the goal
 *   (its exclusion lines, and a sha256 of the whole section) are the same, character for
 *   character. A cell's `return problems.push(...)` keeps returning: a cell with a bad reason is
 *   not added to `cells`.
 * - P2: a config with routes and a table contract gives the same routes.
 * - P4: the routes reasons really go through `requireReason`: with a mutant `requireReason` that
 *   lets a blank through, the routes verdict changes.
 *
 * @vitest-environment node
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ROUTE_COLUMNS,
  ROUTE_ROWS,
  normalizeConfig,
  normalizeRoutes,
  renderGoal,
  routesSection,
} from '../../../../scripts/orchestrate/contract.mjs';

const TABLE_CONTRACT = '../../../../scripts/orchestrate/table-contract.mjs';
const CONTRACT = '../../../../scripts/orchestrate/contract.mjs';

const VALUES: Record<string, unknown> = { undefined: undefined, empty: '', blank: '  ', number: 123, x: 'x', padded: ' x ' };
const PLACES = ['column', 'row', 'cell'] as const;

/** Only poller is tested; one reason sits at `place` with `value`. */
function table(place: (typeof PLACES)[number], value: unknown) {
  const columns = Object.keys(ROUTE_COLUMNS).filter((c) => c !== 'poller');
  const excludeColumns: Record<string, unknown> = Object.fromEntries(columns.map((c) => [c, `${c} は読まない`]));
  const excludeRows: Record<string, unknown> = {};
  let rows = Object.keys(ROUTE_ROWS);
  const cells: Array<Record<string, unknown>> = [];
  if (place === 'column') excludeColumns.push = value;
  if (place === 'row') {
    excludeRows.legacy = value;
    rows = rows.filter((r) => r !== 'legacy');
  }
  if (place === 'cell') {
    delete excludeColumns.push;
    for (const r of Object.keys(ROUTE_ROWS)) {
      cells.push(r === 'disable' ? { row: r, column: 'push', excluded: value } : { row: r, column: 'push', excluded: `${r} は push に無い` });
    }
  }
  for (const r of rows) cells.unshift({ row: r, column: 'poller', tests: ['tests/unit/polling/p.test.ts'] });
  return { order: ['記録 → await 送信 → 比較'], exclude: { columns: excludeColumns, rows: excludeRows }, cells };
}

interface Golden {
  problems: string[];
  excludedColumns: Record<string, string>;
  excludedRows: Record<string, string>;
  excludedCells: Array<Record<string, unknown>>;
  testedCells: number;
  sectionSha: string;
  sectionTail: string[];
}

type Normalize = (raw: unknown, problems: string[]) => {
  excludedColumns: Record<string, string>;
  excludedRows: Record<string, string>;
  cells: Array<{ tests?: string[]; excluded?: string }>;
};

function observe(normalize: Normalize, section: (routes: never) => string, place: (typeof PLACES)[number], value: unknown): Golden {
  const problems: string[] = [];
  const routes = normalize(table(place, value), problems);
  const lines = section(routes as never).split('\n');
  return {
    problems,
    excludedColumns: routes.excludedColumns,
    excludedRows: routes.excludedRows,
    excludedCells: routes.cells.filter((c) => c.excluded),
    testedCells: routes.cells.filter((c) => c.tests).length,
    sectionSha: createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16),
    sectionTail: lines.slice(lines.indexOf('除外したセル（理由）:')),
  };
}

/** Taken from develop b63301a33 with the same `table()` (P1). Do not regenerate it from the new code. */
const GOLDEN: Record<string, Golden> = {
  "column/undefined": {"problems":["routes.exclude.columns.push: the reason must be a non-empty string","routes: 6 cell(s) have neither a test nor a reason: disable × push, manual-answer × push, interval-change × push, generation-change × push, missing × push, legacy × push"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":6,"sectionSha":"8a35a44073846f96","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "column/empty": {"problems":["routes.exclude.columns.push: the reason must be a non-empty string","routes: 6 cell(s) have neither a test nor a reason: disable × push, manual-answer × push, interval-change × push, generation-change × push, missing × push, legacy × push"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":6,"sectionSha":"8a35a44073846f96","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "column/blank": {"problems":["routes.exclude.columns.push: the reason must be a non-empty string","routes: 6 cell(s) have neither a test nor a reason: disable × push, manual-answer × push, interval-change × push, generation-change × push, missing × push, legacy × push"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":6,"sectionSha":"8a35a44073846f96","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "column/number": {"problems":["routes.exclude.columns.push: the reason must be a non-empty string","routes: 6 cell(s) have neither a test nor a reason: disable × push, manual-answer × push, interval-change × push, generation-change × push, missing × push, legacy × push"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":6,"sectionSha":"8a35a44073846f96","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "column/x": {"problems":[],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"x","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":6,"sectionSha":"e9f055931746fe5c","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: x","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "column/padded": {"problems":[],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"x","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":6,"sectionSha":"e9f055931746fe5c","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: x","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "row/undefined": {"problems":["routes.exclude.rows.legacy: the reason must be a non-empty string","routes: 1 cell(s) have neither a test nor a reason: legacy × poller"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"push は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":5,"sectionSha":"5c1dbd6641e8bd87","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: push は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "row/empty": {"problems":["routes.exclude.rows.legacy: the reason must be a non-empty string","routes: 1 cell(s) have neither a test nor a reason: legacy × poller"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"push は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":5,"sectionSha":"5c1dbd6641e8bd87","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: push は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "row/blank": {"problems":["routes.exclude.rows.legacy: the reason must be a non-empty string","routes: 1 cell(s) have neither a test nor a reason: legacy × poller"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"push は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":5,"sectionSha":"5c1dbd6641e8bd87","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: push は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "row/number": {"problems":["routes.exclude.rows.legacy: the reason must be a non-empty string","routes: 1 cell(s) have neither a test nor a reason: legacy × poller"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"push は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[],"testedCells":5,"sectionSha":"5c1dbd6641e8bd87","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: push は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "row/x": {"problems":[],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"push は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{"legacy":"x"},"excludedCells":[],"testedCells":5,"sectionSha":"b67a14ffea6ff2c1","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: push は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 行 旧形式（全列）: x","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "row/padded": {"problems":[],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","push":"push は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{"legacy":"x"},"excludedCells":[],"testedCells":5,"sectionSha":"b67a14ffea6ff2c1","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 push（全行）: push は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 行 旧形式（全列）: x","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "cell/undefined": {"problems":["routes.cells[6]: disable × push needs exactly one of tests / excluded"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[{"row":"manual-answer","column":"push","excluded":"manual-answer は push に無い"},{"row":"interval-change","column":"push","excluded":"interval-change は push に無い"},{"row":"generation-change","column":"push","excluded":"generation-change は push に無い"},{"row":"missing","column":"push","excluded":"missing は push に無い"},{"row":"legacy","column":"push","excluded":"legacy は push に無い"}],"testedCells":6,"sectionSha":"95f83fcc1671bc07","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 手動回答 × push: manual-answer は push に無い","- 区間変更 × push: interval-change は push に無い","- 世代変更 × push: generation-change は push に無い","- 欠落 × push: missing は push に無い","- 旧形式 × push: legacy は push に無い","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "cell/empty": {"problems":["routes.cells[6]: disable × push excluded needs a reason"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[{"row":"manual-answer","column":"push","excluded":"manual-answer は push に無い"},{"row":"interval-change","column":"push","excluded":"interval-change は push に無い"},{"row":"generation-change","column":"push","excluded":"generation-change は push に無い"},{"row":"missing","column":"push","excluded":"missing は push に無い"},{"row":"legacy","column":"push","excluded":"legacy は push に無い"}],"testedCells":6,"sectionSha":"95f83fcc1671bc07","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 手動回答 × push: manual-answer は push に無い","- 区間変更 × push: interval-change は push に無い","- 世代変更 × push: generation-change は push に無い","- 欠落 × push: missing は push に無い","- 旧形式 × push: legacy は push に無い","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "cell/blank": {"problems":["routes.cells[6]: disable × push excluded needs a reason"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[{"row":"manual-answer","column":"push","excluded":"manual-answer は push に無い"},{"row":"interval-change","column":"push","excluded":"interval-change は push に無い"},{"row":"generation-change","column":"push","excluded":"generation-change は push に無い"},{"row":"missing","column":"push","excluded":"missing は push に無い"},{"row":"legacy","column":"push","excluded":"legacy は push に無い"}],"testedCells":6,"sectionSha":"95f83fcc1671bc07","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 手動回答 × push: manual-answer は push に無い","- 区間変更 × push: interval-change は push に無い","- 世代変更 × push: generation-change は push に無い","- 欠落 × push: missing は push に無い","- 旧形式 × push: legacy は push に無い","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "cell/number": {"problems":["routes.cells[6]: disable × push excluded needs a reason"],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[{"row":"manual-answer","column":"push","excluded":"manual-answer は push に無い"},{"row":"interval-change","column":"push","excluded":"interval-change は push に無い"},{"row":"generation-change","column":"push","excluded":"generation-change は push に無い"},{"row":"missing","column":"push","excluded":"missing は push に無い"},{"row":"legacy","column":"push","excluded":"legacy は push に無い"}],"testedCells":6,"sectionSha":"95f83fcc1671bc07","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 手動回答 × push: manual-answer は push に無い","- 区間変更 × push: interval-change は push に無い","- 世代変更 × push: generation-change は push に無い","- 欠落 × push: missing は push に無い","- 旧形式 × push: legacy は push に無い","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "cell/x": {"problems":[],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[{"row":"disable","column":"push","excluded":"x"},{"row":"manual-answer","column":"push","excluded":"manual-answer は push に無い"},{"row":"interval-change","column":"push","excluded":"interval-change は push に無い"},{"row":"generation-change","column":"push","excluded":"generation-change は push に無い"},{"row":"missing","column":"push","excluded":"missing は push に無い"},{"row":"legacy","column":"push","excluded":"legacy は push に無い"}],"testedCells":6,"sectionSha":"2aa0e5fd2c6edd36","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 無効化 × push: x","- 手動回答 × push: manual-answer は push に無い","- 区間変更 × push: interval-change は push に無い","- 世代変更 × push: generation-change は push に無い","- 欠落 × push: missing は push に無い","- 旧形式 × push: legacy は push に無い","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
  "cell/padded": {"problems":[],"excludedColumns":{"hook":"hook は読まない","prompt-response":"prompt-response は読まない","current-output":"current-output は読まない","ws":"ws は読まない","wait":"wait は読まない","observe":"observe は読まない","pc":"pc は読まない","mobile":"mobile は読まない"},"excludedRows":{},"excludedCells":[{"row":"disable","column":"push","excluded":"x"},{"row":"manual-answer","column":"push","excluded":"manual-answer は push に無い"},{"row":"interval-change","column":"push","excluded":"interval-change は push に無い"},{"row":"generation-change","column":"push","excluded":"generation-change は push に無い"},{"row":"missing","column":"push","excluded":"missing は push に無い"},{"row":"legacy","column":"push","excluded":"legacy は push に無い"}],"testedCells":6,"sectionSha":"2aa0e5fd2c6edd36","sectionTail":["除外したセル（理由）:","- 列 hook（全行）: hook は読まない","- 列 prompt-response（全行）: prompt-response は読まない","- 列 current-output（全行）: current-output は読まない","- 列 WS（全行）: ws は読まない","- 列 wait（全行）: wait は読まない","- 列 観測（全行）: observe は読まない","- 列 PC（全行）: pc は読まない","- 列 スマホ／タイル（全行）: mobile は読まない","- 無効化 × push: x","- 手動回答 × push: manual-answer は push に無い","- 区間変更 × push: interval-change は push に無い","- 世代変更 × push: generation-change は push に無い","- 欠落 × push: missing は push に無い","- 旧形式 × push: legacy は push に無い","必要なセルのテストが無いまま完了しない。除外したセルや表に無い経路に変更が及ぶと分かったら、そこを変更せず「本文に無い指摘」として報告する。"]},
};

describe('P1: the routes reasons give what develop gave, character for character', () => {
  for (const place of PLACES) {
    for (const [name, value] of Object.entries(VALUES)) {
      it(`${place} × ${name}`, () => {
        expect(observe(normalizeRoutes as unknown as Normalize, routesSection as never, place, value)).toEqual(GOLDEN[`${place}/${name}`]);
      });
    }
  }

  it('the goal carries the same routes section (x at a cell)', () => {
    const raw = { issue: 3884, title: 't', scope: ['scripts/orchestrate/**'], routes: table('cell', 'x') };
    const goal = renderGoal(normalizeConfig(raw));
    const problems: string[] = [];
    const section = routesSection(normalizeRoutes(table('cell', 'x'), problems));
    expect(problems).toEqual([]);
    expect(goal).toContain(section);
    expect(createHash('sha256').update(section).digest('hex').slice(0, 16)).toBe(GOLDEN['cell/x'].sectionSha);
  });
});

describe('P2: a table contract next to routes changes nothing of routes', () => {
  it('normalized routes and the goal routes section are those of the same config without the table', () => {
    const raw = {
      issue: 4664,
      title: 't',
      scope: ['scripts/orchestrate/**', 'tests/unit/scripts/orchestrate/**'],
      routes: table('row', ' x '),
    };
    const withTable = {
      ...raw,
      risk: ['gate'],
      table: { test: 'tests/unit/scripts/orchestrate/x-4664.test.ts', oracle: 'tests/unit/scripts/orchestrate/x-4664.oracle.ts' },
    };
    const plain = normalizeConfig(raw);
    const both = normalizeConfig(withTable);
    expect(both.routes).toEqual(plain.routes);
    expect(renderGoal(both)).toContain(routesSection(plain.routes));
  });
});

describe('P4: the routes reasons go through requireReason', () => {
  afterEach(() => {
    vi.doUnmock(TABLE_CONTRACT);
    vi.resetModules();
  });

  it('a mutant requireReason that lets a blank through lets a blank routes reason through', async () => {
    vi.resetModules();
    vi.doMock(TABLE_CONTRACT, async (importOriginal) => {
      const actual = (await importOriginal()) as Record<string, unknown>;
      return {
        ...actual,
        requireReason: (value: unknown, message: string, problems: string[]) => {
          if (typeof value === 'string') return value.trim();
          problems.push(message);
          return null;
        },
      };
    });
    const mutated = (await import(CONTRACT)) as { normalizeRoutes: Normalize };
    for (const place of PLACES) {
      const problems: string[] = [];
      mutated.normalizeRoutes(table(place, '  '), problems);
      expect(problems.filter((p) => /reason/.test(p))).toEqual([]);
    }
    // The real one does not (the golden's problems for a blank).
    for (const place of PLACES) expect(GOLDEN[`${place}/blank`].problems.some((p) => /reason/.test(p))).toBe(true);
  });
});
