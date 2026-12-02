/**
 * The exits of `ask --headless` have one source (Issue #4698 t6, pm-answer-4698-t5-r3 「ほかの処分」;
 * codex r3 P3-2, opus r3 P2): `HEADLESS_EXIT_TABLE` in `src/cli/types`. Every full exit table —
 * `docs/user-guide/cli-operations-guide.md` (## 全終了コード一覧), the English guide's last
 * `## Exit Codes`, and `commandmate docs --section agent-operations` (## All Exit Codes) — has a
 * row for every entry of it: the code, and the meaning in that table's language, word for word
 * (whitespace and the agent guide's line wrapping aside). 33 has two entries (the plain `ask`'s
 * contract and the headless one), 124 is the headless timeout (before agy started, and while it
 * ran), 128+n the signal.
 *
 * The negative control drops one row from a copy of each table, written under a `mkdtemp`
 * directory (removed after each test): it is red. The repository's files are not touched.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as types from '../../../src/cli/types';
import { AGENT_OPERATIONS_GUIDE } from '../../../src/cli/docs/agent-operations';

interface Row {
  code: string;
  name: string;
  en: string;
  ja: string;
}

const TABLE = (types as unknown as { HEADLESS_EXIT_TABLE?: readonly Row[] }).HEADLESS_EXIT_TABLE ?? [];
const JA = path.join(process.cwd(), 'docs/user-guide/cli-operations-guide.md');
const EN = path.join(process.cwd(), 'docs/en/user-guide/cli-operations-guide.md');

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The lines of `text` from the heading line `heading` to the next `## ` heading or `---`. */
function section(text: string, heading: string, last = false): string[] {
  const lines = text.split('\n');
  const at = last ? lines.lastIndexOf(heading) : lines.indexOf(heading);
  if (at < 0) return [];
  const end = lines.findIndex((line, index) => index > at && (/^## /.test(line) || line.trim() === '---'));
  return lines.slice(at + 1, end < 0 ? undefined : end);
}

/** A markdown table's rows as [first cell, the row]. */
function markdownRows(lines: readonly string[]): Array<[string, string]> {
  return lines.filter((line) => line.startsWith('|')).map((line) => [line.split('|')[1]?.trim() ?? '', squash(line)]);
}

/** The agent guide's list: an entry starts at two spaces and a code; deeper lines continue it. */
function guideRows(lines: readonly string[]): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  for (const line of lines) {
    const head = /^ {2}(\S+)\s/.exec(line);
    if (head) rows.push([head[1], squash(line)]);
    else if (/^ {3,}\S/.test(line) && rows.length > 0) rows[rows.length - 1][1] = `${rows[rows.length - 1][1]} ${squash(line)}`;
    else if (line.trim() === '' && rows.length > 0) break;
  }
  return rows;
}

/** The entries of the source no row of `rows` carries. */
function missing(rows: Array<[string, string]>, language: 'en' | 'ja'): string[] {
  return TABLE.filter((entry) => !rows.some(([code, row]) => code === entry.code && row.includes(squash(entry[language])))).map(
    (entry) => `${entry.code}: ${entry[language].slice(0, 60)}`,
  );
}

const tables = (ja: string, en: string, guide: string): Record<string, string[]> => ({
  ja: missing(markdownRows(section(ja, '## 全終了コード一覧')), 'ja'),
  en: missing(markdownRows(section(en, '## Exit Codes', true)), 'en'),
  'agent-operations': missing(guideRows(section(guide, '## All Exit Codes')), 'en'),
});

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'headless-exit-table-4698-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the headless exits: one source, every full table (codex r3 P3-2)', () => {
  it('the source has 33 twice (plain ask, headless), 35, 36, 124 and 128+n', () => {
    expect(TABLE.map((entry) => entry.code)).toEqual(['33', '33', '35', '36', '124', '128+n']);
    for (const entry of TABLE) {
      expect(entry.en.length).toBeGreaterThan(20);
      expect(entry.ja.length).toBeGreaterThan(10);
    }
  });

  it('the three full tables carry every entry', () => {
    expect(tables(readFileSync(JA, 'utf8'), readFileSync(EN, 'utf8'), AGENT_OPERATIONS_GUIDE)).toEqual({ ja: [], en: [], 'agent-operations': [] });
  });

  it('negative control: a copy of each table without one entry\'s row is red', () => {
    expect(TABLE.length).toBeGreaterThan(0);
    const drop = TABLE[TABLE.length - 1];
    const without = (text: string, language: 'en' | 'ja'): string => {
      const copy = path.join(dir, `${language}-${Math.random().toString(36).slice(2)}.md`);
      writeFileSync(copy, text.split('\n').filter((line) => !squash(line).includes(squash(drop[language]).slice(0, 40))).join('\n'));
      return readFileSync(copy, 'utf8');
    };
    const guide = AGENT_OPERATIONS_GUIDE.split('\n');
    const heading = guide.indexOf('## All Exit Codes');
    const at = guide.findIndex((line, index) => index > heading && line.startsWith(`  ${drop.code} `));
    const end = guide.findIndex((line, index) => index > at && !/^ {3,}\S/.test(line));
    const guideCopy = at < 0 ? AGENT_OPERATIONS_GUIDE : [...guide.slice(0, at), ...guide.slice(end)].join('\n');
    const found = tables(without(readFileSync(JA, 'utf8'), 'ja'), without(readFileSync(EN, 'utf8'), 'en'), guideCopy);
    expect(found.ja).toHaveLength(1);
    expect(found.en).toHaveLength(1);
    expect(found['agent-operations']).toHaveLength(1);
  });
});
