/**
 * Issue #4775 (PR1): the reader of OpenCode V2's composer model row, on the screens observed on
 * 12-06 (opencode2 2.4.4, 200 rows; `tests/fixtures/opencode-v2-start-model-4775/`, written from
 * the observation's `<pane row>:<text>` lists with the row numbers taken out and the user's
 * directory name masked) and on edited copies of them.
 *
 * S12: the row right above the LOWEST composer border that has a footer row under it, read whole
 * (no `Build`, provider or variant is required; the path row is not read). The fixtures are
 * `.screen`, not `.txt`, so the scanners that walk every `opencode-v2-*` capture
 * (`opencode-composer-own-text-4067`, `capture-spec-opencode-v2-4738`) do not pick them up: they
 * are home screens and transcripts of a launch, not frames those tables classify.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readOpencodeV2ModelRow } from '@/lib/detection/tools/opencode-v2/patterns';

const DIR = resolve(__dirname, '../../../fixtures/opencode-v2-start-model-4775');
const screen = (name: string): string => readFileSync(resolve(DIR, `${name}.screen`), 'utf8');

const FALLBACK = 'Build · Gemini 4 Hydrogen GitHub Copilot · high';
const DEFAULT = 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max';

describe('Issue #4775: readOpencodeV2ModelRow on the observed screens', () => {
  // [screen, the composer's model row as the observation lists it]
  const OBSERVED: Array<[string, string | null]> = [
    // A new conversation, the product's 80x200 pane: no row yet, then the fallback, then the default.
    ['product-1s', null],
    ['product-1.4s', FALLBACK],
    ['product-2s', DEFAULT],
    ['product-5s', DEFAULT],
    ['product-12s', DEFAULT],
    // 40 columns: neither `Build` nor the provider.
    ['narrow-1s', 'Gemini 4 Hydrogen · high'],
    ['narrow-1.4s', 'Gemini 4 Hydrogen · high'],
    ['narrow-2s', 'DeepSeek V4.1 Flash 1017 · max'],
    ['narrow-5s', 'DeepSeek V4.1 Flash 1017 · max'],
    ['narrow-12s', 'DeepSeek V4.1 Flash 1017 · max'],
    // A model without a variant: no `· <variant>` column at all.
    ['novariant-1s', FALLBACK],
    ['novariant-1.4s', 'Build · Step 5 OpenCode Go'],
    ['novariant-2s', 'Build · Step 5 OpenCode Go'],
    ['novariant-5s', 'Build · Step 5 OpenCode Go'],
    ['novariant-12s', 'Build · Step 5 OpenCode Go'],
    // A finished conversation reopened: the transcript's step rows (`Build · … · 1.5s · …`) are not
    // the composer's row; the footer carries a token count instead of the key hints.
    ['existing-1s', 'Build · deepseek-v4.1-flash (unavailable) opencode-go · max'],
    ['existing-1.4s', 'Build · deepseek-v4.1-flash (unavailable) opencode-go · max'],
    ['existing-2s', DEFAULT],
    ['existing-5s', DEFAULT],
    ['existing-12s', DEFAULT],
    ['existingnarrow-1s', 'deepseek-v4.1-flash (unavail… · max'],
    ['existingnarrow-1.4s', 'DeepSeek V4.1 Flash 1017 · max'],
    ['existingnarrow-2s', 'DeepSeek V4.1 Flash 1017 · max'],
    ['existingnarrow-5s', 'DeepSeek V4.1 Flash 1017 · max'],
    ['existingnarrow-12s', 'DeepSeek V4.1 Flash 1017 · max'],
  ];
  for (const [name, expected] of OBSERVED) {
    it(`${name} → ${JSON.stringify(expected)}`, () => {
      expect(readOpencodeV2ModelRow(screen(name))).toBe(expected);
    });
  }
});

describe('Issue #4775: readOpencodeV2ModelRow on edited copies of product-2s', () => {
  const base = (): string[] => screen('product-2s').split('\n');
  const BORDER = `   ╹${'▀'.repeat(74)}`;

  it('a quoted composer (row, border, footer) in a reply above the real one is not read: the lowest border wins', () => {
    const rows = base();
    rows.splice(10, 3, `   ┃  ${FALLBACK}`, BORDER, '   …/elsewhere    shift+tab agents  ctrl+p commands');
    expect(readOpencodeV2ModelRow(rows.join('\n'))).toBe(DEFAULT);
  });

  it('only the path in the footer changes: the row read is the same', () => {
    const rows = base();
    rows[106] = '   …/github/somewhere-else-entirely    shift+tab agents  ctrl+p commands';
    expect(readOpencodeV2ModelRow(rows.join('\n'))).toBe(DEFAULT);
  });

  it('a sidebar column beside the box is not part of the row', () => {
    const rows = base();
    rows[104] = `${rows[104]}      cost $0.03  ctx 4%`;
    expect(readOpencodeV2ModelRow(rows.join('\n'))).toBe(DEFAULT);
  });

  it('a border with nothing under it is no composer: nothing to read', () => {
    const rows = base();
    for (let i = 106; i < rows.length; i++) rows[i] = '';
    expect(readOpencodeV2ModelRow(rows.join('\n'))).toBeNull();
  });

  it('the placeholder row right above the border (a box drawn without its model row) reads nothing', () => {
    const rows = base();
    rows[104] = rows[102];
    expect(readOpencodeV2ModelRow(rows.join('\n'))).toBeNull();
  });

  it('a row without the box gutter above the border reads nothing', () => {
    const rows = base();
    rows[104] = `      ${DEFAULT}`;
    expect(readOpencodeV2ModelRow(rows.join('\n'))).toBeNull();
  });
});
