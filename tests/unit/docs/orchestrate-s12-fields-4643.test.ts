/**
 * S12 の手当て 2・3・4 の残り: the request template's closing, the plan column,
 * and the plan table's example (Issue #4643 PR-B, items 2〜4).
 *
 * The three texts are the ones a person approved in #4641 (S12 の手当て 2〜4):
 *
 * - 2: `docs/orchestrate/roles/project-manager.md` writes the 6 欄 of a request;
 *   the closing（締め方）must name the next 着手, not only the `DONE:` line.
 *   The rule itself lives in `docs/orchestrate/workers.md`（3-2「DONE の手番で
 *   次の着手まで行う」）; this field is the copy the PM sends.
 * - 3: `.claude/commands/orchestrate.md`'s column list for plan.md gains
 *   「写しの数 n→m」 right after 「表の生成元（…で必須）」. The rule is
 *   `docs/orchestrate/plan-check.md` 1-4; the body keeps the column.
 * - 4: `docs/orchestrate/run-log.md`'s example of the 対象 Issue 表 gains the
 *   「表の生成元」 column, with `—` in the three rows (they predate the column).
 *
 * The byte caps of the two files are not changed: project-manager.md must stay
 * at or under `MAX_ROLE_BODY_BYTES` (16384; the closing's +3 bytes lands exactly
 * on it), and the body stays under its 108,000-byte target (pinned by
 * orchestrate-size-headroom-4276 — that test is not touched here).
 *
 * Controls: the pre-change texts are built here as fixtures under `os.tmpdir()`
 * (removed in `afterEach`) and read back through the same function the real
 * files go through, so a check that always says "fine" cannot pass. Nothing
 * under the repository is rewritten; the real files are only read.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ROLE_BODY_BYTES } from '../../../src/types/agent-roles';

const REPO_ROOT = path.resolve(__dirname, '../../..');

export const PM = 'docs/orchestrate/roles/project-manager.md';
export const BODY = '.claude/commands/orchestrate.md';
export const RUN_LOG = 'docs/orchestrate/run-log.md';

/** Item 2: the closing of the 6 欄, before and after this change. */
export const OLD_CLOSING = '締め方（`DONE:` の 1 行。判断できなければ「DONE: 判断不能 — 理由」）';
export const NEW_CLOSING = '締め方（`DONE:` の 1 行・次の着手。不能なら「DONE: 判断不能 — 理由」）';
export const FIELD_PREFIX = '- 依頼文の 6 欄:';
/** The other five fields and the trailing sentence: unchanged by this Issue. */
export const FIELDS_UNCHANGED: ReadonlyArray<string> = [
  '目的（何を決めたいか）',
  '・対象',
  '・出力の形',
  '・触ってはいけないもの',
  '・前提',
  '。1 欄でも埋められなければ送らない。埋めるための調査はイネーブラーに頼む',
];

/** Item 3: the column list of plan.md in the body, before and after. */
export const COLUMN_LEAD =
  '（列は Issue・種別・難易度・担当・モデル・根拠・表の生成元（ファイル:関数。team.md §6 の 2 の領域で必須）';
export const COLUMN_OLD = `${COLUMN_LEAD}。根拠は観点を 1 行で書く）`;
export const COLUMN_NEW = `${COLUMN_LEAD}・写しの数 n→m。根拠は観点を 1 行で書く）`;

/** Item 4: the example table of `## 1-5 plan.md の対象 Issue 表の例`. */
export const TABLE_HEADING = '## 1-5 plan.md の対象 Issue 表の例';
export const HEADER_OLD: ReadonlyArray<string> = ['Issue', '種別', '難易度', '担当', 'モデル', '根拠'];
export const HEADER_NEW: ReadonlyArray<string> = [...HEADER_OLD, '表の生成元'];
export const ROWS_OLD: ReadonlyArray<ReadonlyArray<string>> = [
  ['#2595', 'BUG', '易', 'command-code', '—', 'テスト 1 ファイル／原因と確定仕様あり／受入基準すべて自動'],
  [
    '#2760',
    'BUG',
    '中',
    'claude',
    'sonnet',
    '当てはまる観点は「危険な領域」（`src/lib/tmux/**`）だけ／全変更が確定 diff／受入基準すべて自動／退避路あり',
  ],
  [
    '#2598',
    'FEATURE',
    '難',
    'claude',
    'opus',
    '影響ファイル 7 以上（新規 hook あり）／対応方針が Phase 2 段／合否が実機でしか決まらない項目あり',
  ],
];

/** The problem strings, so a control can say exactly what it saw. */
export const PM_PROBLEM = 'project-manager.md: the 6 欄 line does not carry 「次の着手」 in its closing';
export const BODY_PROBLEM = 'orchestrate.md: the plan column line does not carry 「写しの数 n→m」 after 表の生成元';
export const TABLE_PROBLEM = `run-log.md: the example's header is [${HEADER_OLD.join('|')}] (expected [${HEADER_NEW.join('|')}])`;

/** The 6 欄 line with the given closing, as the PM writes it. */
export function sixFieldLine(closing: string): string {
  return `${FIELD_PREFIX} 目的（何を決めたいか）・対象・出力の形・触ってはいけないもの・前提・${closing}。1 欄でも埋められなければ送らない。埋めるための調査はイネーブラーに頼む`;
}

/** The markdown table of the example, as it sits inside the fence. */
export function tableBlock(header: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string {
  const line = (cells: ReadonlyArray<string>): string => `  | ${cells.join(' | ')} |`;
  return [line(header), `  |${header.map(() => '---').join('|')}|`, ...rows.map(line)].join('\n');
}

/** The lines of one `## ` section (heading excluded); undefined when the heading is missing. */
export function sectionLines(text: string, heading: string): string[] | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line === heading);
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^## /.test(line));
  return end === -1 ? rest : rest.slice(0, end);
}

/** The rows of the markdown table in `lines`, separator rows dropped. */
export function tableRows(lines: ReadonlyArray<string>): string[][] {
  return lines
    .filter((line) => /^\s*\|/.test(line))
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim()),
    )
    .filter((cells) => !cells.every((cell) => /^:?-{3,}:?$/.test(cell)));
}

/** Every check of this Issue, as `where: why` strings — empty when all hold. */
export function problemsOf(root: string): string[] {
  const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');
  const pm = read(PM);
  const body = read(BODY);
  const runLog = read(RUN_LOG);
  const problems: string[] = [];

  const fieldLines = pm.split('\n').filter((line) => line.startsWith(FIELD_PREFIX));
  if (fieldLines.length !== 1) {
    problems.push(`project-manager.md: ${fieldLines.length} lines start with "${FIELD_PREFIX}" (expected 1)`);
  } else {
    const line = fieldLines[0];
    if (!line.includes(NEW_CLOSING)) problems.push(PM_PROBLEM);
    for (const piece of FIELDS_UNCHANGED) {
      if (!line.includes(piece)) problems.push(`project-manager.md: the 6 欄 line lost ${piece}`);
    }
  }

  const columnLines = body.split('\n').filter((line) => line.includes(COLUMN_LEAD));
  if (columnLines.length !== 1) {
    problems.push(`orchestrate.md: ${columnLines.length} plan column lines carry 表の生成元 (expected 1)`);
  } else if (!columnLines[0].includes(COLUMN_NEW)) {
    problems.push(BODY_PROBLEM);
  }

  const section = sectionLines(runLog, TABLE_HEADING);
  if (section === undefined) {
    problems.push(`run-log.md: no heading "${TABLE_HEADING}"`);
  } else {
    const [header, ...data] = tableRows(section);
    if (header === undefined) {
      problems.push(`run-log.md: "${TABLE_HEADING}" has no table`);
    } else if (header.join('|') !== HEADER_NEW.join('|')) {
      problems.push(TABLE_PROBLEM);
    } else {
      if (data.length !== ROWS_OLD.length) {
        problems.push(`run-log.md: the example has ${data.length} rows (expected ${ROWS_OLD.length})`);
      }
      data.forEach((cells, i) => {
        const expected = ROWS_OLD[i];
        if (expected === undefined) return;
        if (cells.length !== HEADER_NEW.length) {
          problems.push(`run-log.md: row ${i + 1} has ${cells.length} cells (expected ${HEADER_NEW.length})`);
        }
        if (cells.slice(0, expected.length).join('|') !== expected.join('|')) {
          problems.push(`run-log.md: row ${i + 1} changed its first ${expected.length} cells`);
        }
        if (cells[expected.length] !== '—') {
          problems.push(`run-log.md: row ${i + 1} does not write — as 表の生成元`);
        }
      });
    }
  }

  return problems;
}

const real = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');

describe('#4643 PR-B: this repository', () => {
  it('has the registry (anti-vacuity): old and new texts differ, and the new ones are non-empty', () => {
    expect(NEW_CLOSING).not.toBe(OLD_CLOSING);
    expect(NEW_CLOSING).toContain('次の着手');
    expect(COLUMN_NEW).toContain('写しの数 n→m');
    expect(COLUMN_NEW).not.toBe(COLUMN_OLD);
    expect(HEADER_NEW).toHaveLength(HEADER_OLD.length + 1);
    expect(HEADER_NEW[HEADER_NEW.length - 1]).toBe('表の生成元');
  });

  it('the three texts hold together', () => {
    expect(problemsOf(REPO_ROOT)).toEqual([]);
  });

  it('item 2: the 6 欄 line names the next 着手 in its closing', () => {
    const line = real(PM).split('\n').find((candidate) => candidate.startsWith(FIELD_PREFIX));
    expect(line).toBeDefined();
    expect(line).toContain(NEW_CLOSING);
    expect(line).not.toContain(OLD_CLOSING);
  });

  it('item 2: project-manager.md still fits MAX_ROLE_BODY_BYTES', () => {
    expect(fs.statSync(path.join(REPO_ROOT, PM)).size).toBeLessThanOrEqual(MAX_ROLE_BODY_BYTES);
  });

  it('item 3: the plan column line names 写しの数 n→m right after 表の生成元', () => {
    const lines = real(BODY).split('\n').filter((line) => line.includes(COLUMN_LEAD));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('表の生成元（ファイル:関数。team.md §6 の 2 の領域で必須）・写しの数 n→m');
  });

  it('item 4: the example table ends with the 表の生成元 column, `—` in every row', () => {
    const section = sectionLines(real(RUN_LOG), TABLE_HEADING);
    expect(section).toBeDefined();
    const [header, ...data] = tableRows(section as string[]);
    expect(header).toEqual([...HEADER_NEW]);
    expect(data).toHaveLength(ROWS_OLD.length);
    for (const cells of data) expect(cells[cells.length - 1]).toBe('—');
  });
});

describe('#4643 PR-B: controls (fixtures under os.tmpdir(), removed in afterEach)', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  /** Writes the three texts under a fresh sandbox and returns its root. */
  const sandbox = (texts: { pm: string; body: string; runLog: string }): string => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrate-s12-fields-4643-'));
    for (const [relative, text] of [
      [PM, texts.pm],
      [BODY, texts.body],
      [RUN_LOG, texts.runLog],
    ] as const) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    return root;
  };

  const fixtureWithTable = (table: string): string =>
    `# run-log の決まり\n\n${TABLE_HEADING}\n\n\`\`\`markdown\n${table}\n\`\`\`\n`;

  /** The three texts as this Issue writes them — the base every control changes one of. */
  const fixed = (): { pm: string; body: string; runLog: string } => ({
    pm: `${sixFieldLine(NEW_CLOSING)}\n`,
    body: `${COLUMN_NEW}\n`,
    runLog: fixtureWithTable(
      tableBlock(
        HEADER_NEW,
        ROWS_OLD.map((row) => [...row, '—']),
      ),
    ),
  });

  it('negative control: the three texts as this Issue writes them pass', () => {
    expect(problemsOf(sandbox(fixed()))).toEqual([]);
  });

  it('positive control: the pre-change 6 欄 line is reported (item 2)', () => {
    expect(problemsOf(sandbox({ ...fixed(), pm: `${sixFieldLine(OLD_CLOSING)}\n` }))).toEqual([PM_PROBLEM]);
  });

  it('positive control: the pre-change plan column line is reported (item 3)', () => {
    expect(problemsOf(sandbox({ ...fixed(), body: `${COLUMN_OLD}\n` }))).toEqual([BODY_PROBLEM]);
  });

  it('positive control: the pre-change 6-column table is reported (item 4)', () => {
    expect(problemsOf(sandbox({ ...fixed(), runLog: fixtureWithTable(tableBlock(HEADER_OLD, ROWS_OLD)) }))).toEqual([
      TABLE_PROBLEM,
    ]);
  });

  it('positive control: all three pre-change texts together are reported', () => {
    expect(
      problemsOf(
        sandbox({
          pm: `${sixFieldLine(OLD_CLOSING)}\n`,
          body: `${COLUMN_OLD}\n`,
          runLog: fixtureWithTable(tableBlock(HEADER_OLD, ROWS_OLD)),
        }),
      ),
    ).toEqual([PM_PROBLEM, BODY_PROBLEM, TABLE_PROBLEM]);
  });

  it('positive control: a reworded field of the 6 欄 line is reported', () => {
    const reworded = sixFieldLine(NEW_CLOSING).replace('・前提', '・条件');
    expect(problemsOf(sandbox({ ...fixed(), pm: `${reworded}\n` }))).toEqual([
      'project-manager.md: the 6 欄 line lost ・前提',
    ]);
  });

  it('negative control: the column added by rewriting the rows is reported, the six original cells are not', () => {
    const rewritten = tableBlock(
      HEADER_NEW,
      ROWS_OLD.map((row) => [...row.slice(0, -1), `${row[row.length - 1]}（追記）`, '—']),
    );
    expect(problemsOf(sandbox({ ...fixed(), runLog: fixtureWithTable(rewritten) }))).toEqual([
      'run-log.md: row 1 changed its first 6 cells',
      'run-log.md: row 2 changed its first 6 cells',
      'run-log.md: row 3 changed its first 6 cells',
    ]);
  });

  it('negative control: a `—` typed in another place than the new column is still caught', () => {
    const missingDash = tableBlock(
      HEADER_NEW,
      ROWS_OLD.map((row) => [...row, '']),
    );
    expect(problemsOf(sandbox({ ...fixed(), runLog: fixtureWithTable(missingDash) }))).toEqual([
      'run-log.md: row 1 does not write — as 表の生成元',
      'run-log.md: row 2 does not write — as 表の生成元',
      'run-log.md: row 3 does not write — as 表の生成元',
    ]);
  });
});
