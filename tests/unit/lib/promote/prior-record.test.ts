/**
 * Issue #4354 PR3a: the pure matching rule of `src/lib/promote/prior-record.ts` (design
 * `docs/design/mem-approval-4354.md` §4.3). Every expectation below is written from R1-R8, not
 * from the implementation.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import {
  findPriorRecord,
  normalizeForPriorRecord,
  type PriorRecordSource,
} from '../../../../src/lib/promote/prior-record';

const ROOT = path.resolve(__dirname, '../../../..');
const SOURCE_PATH = path.join(ROOT, 'src/lib/promote/prior-record.ts');

/**
 * An independent implementation of R2-R4, kept apart from the module under test:
 * NFC, trim each line's edges, collapse runs of JS `\s` to one ASCII space, trim overall.
 */
function expectedNormalize(value: string): string {
  const nfc = value.normalize('NFC');
  const trimmedLines = nfc.split('\n').map((line) => line.trim());
  return trimmedLines.join('\n').replace(/\s+/g, ' ').trim();
}

/** R5-R7: the quote is skipped when missing; the normalized field counts code points (`Array.from`). */
function expectedHasMatch(fieldValue: string | null | undefined, content: string): boolean {
  if (fieldValue == null) return false;
  const field = expectedNormalize(fieldValue);
  if (Array.from(field).length < 20) return false;
  return expectedNormalize(content).includes(field);
}

const PATTERN = ['A', 'b', 'え', 'が', 'é', '漢'] as const;

/** A normalized string of exactly `length` code points: no edge/consecutive spaces, with a space inside. */
function canonicalOf(length: number): string {
  const spaceAt = new Set([Math.floor(length / 3), Math.floor((2 * length) / 3)]);
  const chars: string[] = [];
  let patternIndex = 0;
  for (let index = 0; index < length; index += 1) {
    if (spaceAt.has(index)) {
      chars.push(' ');
    } else {
      chars.push(PATTERN[patternIndex % PATTERN.length]);
      patternIndex += 1;
    }
  }
  return chars.join('');
}

const NORMALIZATIONS = ['none', 'nfd', 'space-run', 'line-edges', 'wrap', 'special-space'] as const;
type Normalization = (typeof NORMALIZATIONS)[number];

const RELATIONS = ['exact', 'one-char', 'case', 'punctuation', 'absent'] as const;
type Relation = (typeof RELATIONS)[number];

const LENGTHS = [
  { label: '19', value: 19 },
  { label: '20', value: 20 },
  { label: 'long', value: 31 },
] as const;

/** A raw form that normalizes back to `canonical` (the normalizing transformations of R2-R4). */
function applyNormalization(canonical: string, kind: Normalization): string {
  const words = canonical.split(' ');
  switch (kind) {
    case 'none':
      return canonical;
    case 'nfd':
      return canonical.normalize('NFD');
    case 'space-run':
      return words.join('   ');
    case 'line-edges':
      return words.map((word) => `  ${word}\t`).join('\n');
    case 'wrap':
      return words.join('\n');
    case 'special-space':
      return words.join('\u3000\u00A0\t');
  }
}

/** The content text derived from `canonical` according to the relation (R7/R8). */
function applyRelation(canonical: string, relation: Relation): string {
  const chars = Array.from(canonical);
  switch (relation) {
    case 'exact':
      return canonical;
    case 'one-char': {
      const index = chars.findIndex((char) => char !== ' ' && char !== 'z');
      chars[index] = 'z';
      return chars.join('');
    }
    case 'case': {
      const index = chars.findIndex((char) => char.toLowerCase() !== char.toUpperCase());
      const char = chars[index];
      chars[index] = char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();
      return chars.join('');
    }
    case 'punctuation': {
      const index = chars.findIndex((char) => char !== ' ');
      chars[index] = '。';
      return chars.join('');
    }
    case 'absent':
      return 'ん'.repeat(chars.length);
  }
}

interface TableRow {
  field: 'text' | 'quote';
  lengthLabel: string;
  length: number;
  normalization: Normalization;
  relation: Relation;
  expected: boolean;
  fieldInput: string;
  content: string;
}

/** R1-R8: exact substring, normalized field of 20 code points or more, exact relation only. */
const TABLE: TableRow[] = (['text', 'quote'] as const).flatMap((field) =>
  LENGTHS.flatMap(({ label: lengthLabel, value: length }) =>
    NORMALIZATIONS.flatMap((normalization) =>
      RELATIONS.map((relation) => {
        const canonical = canonicalOf(length);
        const fieldInput = applyNormalization(canonical, normalization);
        const content = `${'😀'.repeat(30)}前置き\n${applyRelation(canonical, relation)}\n後書き`;
        return {
          field,
          lengthLabel,
          length,
          normalization,
          relation,
          expected: relation === 'exact' && length >= 20,
          fieldInput,
          content,
        };
      })
    )
  )
);

describe('一致の表 (R1-R8)', () => {
  it.each(TABLE)(
    '$field × 長さ $lengthLabel × 正規化 $normalization × $relation → 一致=$expected',
    ({ field, length, expected, fieldInput, content }) => {
      const canonical = expectedNormalize(fieldInput);
      expect(Array.from(canonical).length).toBe(length);
      expect(expectedHasMatch(fieldInput, content)).toBe(expected);

      const decision = field === 'text' ? { text: fieldInput, quote: null } : { text: '短い本文', quote: fieldInput };
      const sources: PriorRecordSource[] = [{ location: 'doc-a', content }];
      const result = findPriorRecord(decision, sources);

      expect(result.matches).toEqual(expected ? [{ field, location: 'doc-a', line: 2 }] : []);
      expect(result.checkedSources).toBe(1);
    }
  );

  it.each(NORMALIZATIONS)('decision の欄を正規化してから比べる (%s)', (normalization) => {
    const canonical = canonicalOf(20);
    const fieldInput = applyNormalization(canonical, normalization);
    expect(expectedNormalize(fieldInput)).toBe(canonical);
    const result = findPriorRecord({ text: fieldInput }, [{ location: 'doc', content: canonical }]);
    expect(result.matches).toEqual([{ field: 'text', location: 'doc', line: 1 }]);
  });

  it.each(NORMALIZATIONS)('行き先の内容も同じ正規化をしてから比べる (%s)', (normalization) => {
    const canonical = canonicalOf(20);
    const content = `前置き\n${applyNormalization(canonical, normalization)}\n後書き`;
    expect(expectedNormalize(content)).toContain(canonical);
    const result = findPriorRecord({ text: canonical }, [{ location: 'doc', content }]);
    expect(result.matches).toEqual([{ field: 'text', location: 'doc', line: 2 }]);
  });

  it('似ている・言い換え・大文字小文字・句読点の違いは一致にしない (R8)', () => {
    const canonical = canonicalOf(20);
    const content = (relation: Relation) => `前置き\n${applyRelation(canonical, relation)}\n後書き`;
    for (const relation of ['one-char', 'case', 'punctuation', 'absent'] as const) {
      expect(findPriorRecord({ text: canonical }, [{ location: 'doc', content: content(relation) }]).matches).toEqual([]);
    }
  });
});

describe('normalizeForPriorRecord (R2-R4)', () => {
  it('NFC にする（NFD の結合文字を含む）', () => {
    expect(normalizeForPriorRecord('か\u3099')).toBe('が');
    expect(normalizeForPriorRecord('e\u0301')).toBe('é');
  });

  it('各行の行頭・行末の空白を除き、空白の連続を半角空白 1 つにする', () => {
    expect(normalizeForPriorRecord('  a\t\t b  ')).toBe('a b');
    expect(normalizeForPriorRecord('  一行目  \n  二行目  ')).toBe('一行目 二行目');
    expect(normalizeForPriorRecord('a\u3000\u00A0\tb')).toBe('a b');
    expect(normalizeForPriorRecord('a\n\n\nb')).toBe('a b');
  });

  it('全体の前後を除く', () => {
    expect(normalizeForPriorRecord(' \u3000\u00A0\t\n  x  \n\t ')).toBe('x');
    expect(normalizeForPriorRecord('   \n\t\u3000')).toBe('');
    expect(normalizeForPriorRecord('')).toBe('');
  });
});

describe('境界', () => {
  it('正規化の後 19 code point は一致せず、20 code point は一致する', () => {
    const field19 = 'a'.repeat(19);
    const field20 = 'a'.repeat(20);
    expect(findPriorRecord({ text: field19 }, [{ location: 'doc', content: `前${field19}後` }]).matches).toEqual([]);
    expect(findPriorRecord({ text: field20 }, [{ location: 'doc', content: `前${field20}後` }]).matches).toEqual([
      { field: 'text', location: 'doc', line: 1 },
    ]);
  });

  it('NFD の結合文字で正規化の前は 20 code point 以上・後は 19 code point になる欄は一致しない', () => {
    const field = `か\u3099${'b'.repeat(18)}`;
    expect(Array.from(field).length).toBeGreaterThanOrEqual(20);
    expect(Array.from(expectedNormalize(field)).length).toBe(19);
    expect(Array.from(normalizeForPriorRecord(field)).length).toBe(19);
    const content = `頭\n${field}\n尾`;
    expect(findPriorRecord({ text: field }, [{ location: 'doc', content }]).matches).toEqual([]);
  });

  it('サロゲートペア（絵文字）を含む 20 code point は一致し、19 code point は一致しない', () => {
    const field20 = `${'😀'.repeat(10)}${'a'.repeat(10)}`;
    expect(Array.from(field20).length).toBe(20);
    expect(field20.length).toBeGreaterThan(20);
    expect(findPriorRecord({ text: field20 }, [{ location: 'doc', content: `前\n${field20}\n後` }]).matches).toEqual([
      { field: 'text', location: 'doc', line: 2 },
    ]);

    const field19 = `${'😀'.repeat(10)}${'a'.repeat(9)}`;
    expect(Array.from(field19).length).toBe(19);
    expect(field19.length).toBeGreaterThan(19);
    expect(findPriorRecord({ text: field19 }, [{ location: 'doc', content: `前\n${field19}\n後` }]).matches).toEqual([]);
  });

  it.each([null, undefined, '', '   \n\t\u3000\u00A0'])('quote が null・undefined・空・空白だけなら判定しない (%j)', (quote) => {
    const content = `${'x'.repeat(25)}\n${'y'.repeat(25)}`;
    const decision = quote === undefined ? { text: 'a'.repeat(19) } : { text: 'a'.repeat(19), quote };
    const result = findPriorRecord(decision, [{ location: 'doc', content }]);
    expect(result.matches).toEqual([]);
    expect(result.checkedSources).toBe(1);
  });

  it('quote が 20 code point 以上なら text と別に判定する', () => {
    const text = 't'.repeat(20);
    const quote = 'q'.repeat(20);
    const both = findPriorRecord({ text, quote }, [{ location: 'doc', content: `前\n${quote}\n中\n${text}\n後` }]);
    expect(both.matches.map((match) => match.field).sort()).toEqual(['quote', 'text']);
    expect(both.matches.find((match) => match.field === 'quote')).toEqual({ field: 'quote', location: 'doc', line: 2 });
    expect(both.matches.find((match) => match.field === 'text')).toEqual({ field: 'text', location: 'doc', line: 4 });

    const quoteOnly = findPriorRecord({ text: 'ない本文', quote }, [{ location: 'doc', content: quote }]);
    expect(quoteOnly.matches).toEqual([{ field: 'quote', location: 'doc', line: 1 }]);

    const textOnly = findPriorRecord({ text, quote }, [{ location: 'doc', content: text }]);
    expect(textOnly.matches).toEqual([{ field: 'text', location: 'doc', line: 1 }]);
  });

  it.each([
    ['U+2003', '\u2003'],
    ['U+2028', '\u2028'],
    ['U+FEFF', '\uFEFF'],
    ['\\r', '\r'],
  ])('\\s に入る %s は半角空白 1 つに崩す', (_label, char) => {
    const field = `abcdefghij${char}klmnopqrst`;
    expect(normalizeForPriorRecord(field)).toBe('abcdefghij klmnopqrst');
    const content = `頭\nabcdefghij klmnopqrst\n尾`;
    expect(findPriorRecord({ text: field }, [{ location: 'doc', content }]).matches).toEqual([
      { field: 'text', location: 'doc', line: 2 },
    ]);
  });

  it.each([
    ['U+200B', '\u200B'],
    ['U+0085', '\u0085'],
  ])('\\s に入らない %s は崩さない', (_label, char) => {
    const field = `abcdefghij${char}klmnopqrst`;
    expect(normalizeForPriorRecord(field)).toBe(field);
    expect(findPriorRecord({ text: field }, [{ location: 'doc', content: `頭\n${field}\n尾` }]).matches).toEqual([
      { field: 'text', location: 'doc', line: 2 },
    ]);
    expect(
      findPriorRecord({ text: field }, [{ location: 'doc', content: '頭\nabcdefghij klmnopqrst\n尾' }]).matches
    ).toEqual([]);
  });

  it('CRLF の content でも行番号を \\n で数える', () => {
    const field = 'a'.repeat(20);
    const content = `一行目\r\n二行目\r\n${field}\r\n四行目`;
    expect(findPriorRecord({ text: field }, [{ location: 'doc', content }]).matches).toEqual([
      { field: 'text', location: 'doc', line: 3 },
    ]);
  });
});

describe('場所 (R9)', () => {
  it('複数の source のうち一致した source だけを返し、checkedSources は渡した数', () => {
    const field = 'a'.repeat(20);
    const sources: PriorRecordSource[] = [
      { location: 'a.md', content: `前\n${field}` },
      { location: 'b.md', content: 'どこにも無い内容' },
      { location: 'c.md', content: `${field}\n後` },
    ];
    const result = findPriorRecord({ text: field }, sources);
    expect(result.matches.map((match) => match.location).sort()).toEqual(['a.md', 'c.md']);
    expect(result.matches.length).toBe(2);
    expect(result.checkedSources).toBe(3);
  });

  it('3 行目から始まる一致は line: 3', () => {
    const field = 'a'.repeat(20);
    const content = `一行目\n二行目\n${field}\n四行目`;
    const result = findPriorRecord({ text: field }, [{ location: 'doc', content }]);
    expect(result.matches).toEqual([{ field: 'text', location: 'doc', line: 3 }]);
  });

  it('折り返しをまたぐ一致は始まりの行', () => {
    const field = `${'abcdefghij'}\n${'klmnopqrst'}`;
    const content = `一行目\n二行目\n  abcdefghij  \n  klmnopqrst  \n五行目`;
    const result = findPriorRecord({ text: field }, [{ location: 'doc', content }]);
    expect(result.matches).toEqual([{ field: 'text', location: 'doc', line: 3 }]);
  });

  it('一致の前の行に欄の長さより多いサロゲートペアがあっても行番号は 2', () => {
    const field = 'a'.repeat(20);
    const content = `${'😀'.repeat(30)}\n${field}\nzzz`;
    expect(findPriorRecord({ text: field }, [{ location: 'doc', content }]).matches).toEqual([
      { field: 'text', location: 'doc', line: 2 },
    ]);
  });

  it('サロゲートペアと CRLF を含む content でも折り返しの一致は始まりの行（line 3）', () => {
    const field = 'abcdefghij klmnopqrst';
    const content = `${'😀'.repeat(30)}\r\n\t\r\n  abcdefghij  \r\n  klmnopqrst`;
    expect(findPriorRecord({ text: field }, [{ location: 'doc', content }]).matches).toEqual([
      { field: 'text', location: 'doc', line: 3 },
    ]);
  });

  it('空行を含めて \\n で数える', () => {
    const field = 'a'.repeat(20);
    const content = `一行目\n\n\n${field}`;
    const result = findPriorRecord({ text: field }, [{ location: 'doc', content }]);
    expect(result.matches).toEqual([{ field: 'text', location: 'doc', line: 4 }]);
  });

  it('同じ source・同じ欄では最初の一致だけを返す', () => {
    const field = 'a'.repeat(20);
    const content = `一行目\n${field}\n三行目\n${field}`;
    const result = findPriorRecord({ text: field }, [{ location: 'doc', content }]);
    expect(result.matches).toEqual([{ field: 'text', location: 'doc', line: 2 }]);
  });

  it('source が無ければ一致なしで checkedSources は 0', () => {
    expect(findPriorRecord({ text: 'a'.repeat(20) }, [])).toEqual({ matches: [], checkedSources: 0 });
  });
});

describe('純粋', () => {
  it('同じ入力で同じ結果を返し、入力を変えない', () => {
    const decision = { text: 'a'.repeat(20), quote: 'b'.repeat(20) };
    const sources: PriorRecordSource[] = [
      { location: 'a.md', content: `${'a'.repeat(20)}\n${'b'.repeat(20)}` },
      { location: 'b.md', content: '関係ない内容' },
    ];
    const first = findPriorRecord(decision, sources);
    const second = findPriorRecord(decision, sources);
    expect(second).toEqual(first);
    expect(decision).toEqual({ text: 'a'.repeat(20), quote: 'b'.repeat(20) });
    expect(sources).toEqual([
      { location: 'a.md', content: `${'a'.repeat(20)}\n${'b'.repeat(20)}` },
      { location: 'b.md', content: '関係ない内容' },
    ]);
  });

  it('構造: fs・better-sqlite3・child_process を import せず、Date・process.env を参照しない（コメントを除く）', () => {
    const source = readFileSync(SOURCE_PATH, 'utf8');
    expect(purityViolations(source)).toEqual([]);

    const imports = stripComments(source).match(/^\s*import\b.*$/gm) ?? [];
    for (const line of imports) expect(line).toMatch(/^\s*import\s+type\b/);
  });

  it('(positive control) 禁止された import と参照は検査で見つかる（コメントは除く）', () => {
    const bad = [
      "import fs from 'fs';",
      "import Database from 'better-sqlite3';",
      "import { execFile } from 'node:child_process';",
      'export const now = () => Date.now() + (process.env.X?.length ?? 0);',
    ].join('\n');
    expect(purityViolations(bad).length).toBeGreaterThanOrEqual(4);
    expect(purityViolations(`// import fs from 'fs'; Date process.env\n// process.env.X\nexport const x = 1;`)).toEqual([]);
  });
});

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function purityViolations(source: string): string[] {
  const code = stripComments(source);
  const violations: string[] = [];
  const forbidden = /(?:node:)?(?:fs|better-sqlite3|child_process)(?:\/[^'"]*)?/;
  for (const match of code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
    if (forbidden.test(match[1])) violations.push(`import ${match[1]}`);
  }
  for (const match of code.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (forbidden.test(match[1])) violations.push(`require ${match[1]}`);
  }
  if (/\bDate\b/.test(code)) violations.push('Date');
  if (/\bprocess\.env\b/.test(code)) violations.push('process.env');
  if (/\bchild_process\b/.test(code)) violations.push('child_process');
  return violations;
}
