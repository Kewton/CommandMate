/**
 * The docs must say what the modules they describe actually do (Issues #4740, #4412).
 *
 * The expected values come from the module that owns them (`resolveCaptureSpec()`,
 * `TOOLS_WITH_RUN_OPTIONS`, `TOOLS_WITH_MODEL_SUPPORT`, ...), and a translation is compared with the
 * Japanese original (headings, fences, table cells, bullets). Each check that this change fixes is
 * also shown failing on a broken copy (a string or an `os.tmpdir()` file removed in `afterEach`),
 * through the same function the real check uses, so a check that always says "fine" cannot pass.
 * The pre-fix capture paragraph is the real text from `cced88ff8`. Nothing under the repository is
 * rewritten.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveCaptureSpec, GEMINI_PANE_HEIGHT } from '@/lib/cli-tools/capture-spec';
import { OPENCODE_PANE_HEIGHT } from '@/config/tmux-pane-config';
import { STATUS_DETECTION_CAPTURE_LINES } from '@/config/status-capture-config';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import { TOOLS_WITH_MODEL_SUPPORT, TOOLS_WITH_RUN_OPTIONS } from '@/lib/cmate-cli-tool-parser';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');

/** The `statusLines` of every tool in `CLI_TOOL_IDS`, from `resolveCaptureSpec()` itself. */
const CAPTURE_SPEC = Object.fromEntries(
  CLI_TOOL_IDS.map((tool) => [tool, resolveCaptureSpec(tool).statusLines]),
) as Record<string, number>;

/** The heading count at the given level (`##` = 2, `###` = 3, `####` = 4). */
function headingCount(text: string, level: number): number {
  const marker = '#'.repeat(level) + ' ';
  return text.split('\n').filter((line) => line.startsWith(marker)).length;
}

/** Lines in a table, excluding the `|---|` separator rows. */
function tableRows(text: string): number {
  return text
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|') && !/^\s*\|[\s\-:|]+\|\s*$/.test(line))
    .length;
}

/** Fence marker lines (``` or ~~~), including indented ones inside lists. */
function fenceLines(text: string): number {
  return text.split('\n').filter((line) => /^\s*(`{3,}|~{3,})/.test(line)).length;
}

/** Bullet lines: `- ...` and `1. ...`, including indented ones inside list items. */
function bullets(text: string): number {
  return text.split('\n').filter((line) => /^\s*(?:- |\d+\. )/.test(line)).length;
}

/** The slice from `start` up to (not including) `end`. */
function section(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from, `section marker not found: ${start}`).toBeGreaterThanOrEqual(0);
  expect(to, `section end not found: ${end}`).toBeGreaterThan(from);
  return text.slice(from, to);
}

/**
 * The sentences of `text`, each kept whole across line wrapping.
 *
 * Japanese sentences end at `。` with no space after it; English ends at `. ` (a `.` inside a path or
 * a version such as `§15.4` has no space after it and does not split).
 */
function sentences(text: string): string[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat
    .split(/(?<=。)|(?<=\.)\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

/** The single sentence in `text` that contains `marker`, or undefined. */
function sentenceWith(text: string, marker: string): string | undefined {
  return sentences(text).find((sentence) => sentence.includes(marker));
}

/**
 * The `CLI_TOOL_IDS` members written as `` `id` `` inside `sentence`, as a sorted set.
 *
 * The whole set is collected — not "is this name present?" — so a missing name and an extra name
 * both turn the comparison red. A missing sentence (undefined) is a failure on the caller's side.
 */
function toolsIn(sentence: string | undefined): string[] {
  expect(sentence, 'the sentence was not found').toBeDefined();
  return CLI_TOOL_IDS.filter((id) => sentence!.includes('`' + id + '`')).sort();
}

/** The `| cell |` bodies of every table row, separator rows dropped and cells trimmed. */
function tableCells(text: string): string[][] {
  return text
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|') && !/^\s*\|[\s\-:|]+\|\s*$/.test(line))
    .map((line) =>
      line
        .trim()
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim()),
    );
}

/** The `code spans` of a cell, with a quoted literal replaced by `"…"` (it is example data). */
function codeSpans(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1].replace(/"[^"]*"/g, '"…"'));
}

/**
 * The code spans of each table row, sorted within the row.
 *
 * Sorting lets a translation reorder the sentence (`NEXT_PUBLIC_APP_VERSION baked into .next` vs
 * `` `.next` に焼かれた `NEXT_PUBLIC_APP_VERSION` ``) while still requiring the same code tokens per
 * row; a quoted literal is normalised in {@link codeSpans} for the same reason.
 */
function codeCellSets(text: string): string[][] {
  return tableCells(text).map((row) => row.flatMap(codeSpans).sort());
}

/**
 * The `tool → (constant, rows)` clauses of the capture paragraph's **current rule**.
 *
 * Only the sentence from `現在の` onward is read: the historical `getStatusCaptureLines` ladder is a
 * record of how it used to be, not a claim about the code. Each clause names one or more tools (or
 * `その他`) followed by `CONSTANT（rows）`; every tool in `CLI_TOOL_IDS` is then mapped to the clause
 * it falls in (an unnamed tool falls to `その他`), so `opencode-v2` missing from the rule is visible.
 */
interface CaptureClause {
  tools: string[];
  constant: string;
  rows: number;
}

function captureClauses(text: string): CaptureClause[] {
  const from = text.indexOf('現在の');
  const rule = from >= 0 ? text.slice(from) : '';
  return rule
    .split('、')
    .map((part) => part.match(/(.+?)\s*に\s*`?([A-Z_]+)`?\s*[（(](\d+)[）)]/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({
      tools: [...match[1].matchAll(/`([a-z0-9-]+)`/g)].map((span) => span[1]),
      constant: match[2],
      rows: Number(match[3]),
    }));
}

/** The `{ constant, rows }` each tool states, with an unnamed tool resolved to the `その他` clause. */
function capturePairs(text: string): Record<string, { constant: string; rows: number }> {
  const clauses = captureClauses(text);
  const fallback = clauses.find((clause) => clause.tools.length === 0);
  const pairs: Record<string, { constant: string; rows: number }> = {};
  for (const tool of CLI_TOOL_IDS) {
    const clause = clauses.find((candidate) => candidate.tools.includes(tool)) ?? fallback;
    if (clause) pairs[tool] = { constant: clause.constant, rows: clause.rows };
  }
  return pairs;
}

/**
 * The declared value of each pane-height constant.
 *
 * The doc's clause pairs a constant with a number; each declared value must equal the rows
 * `resolveCaptureSpec()` actually returns for the tools that clause names, or the number printed in
 * the doc and the constant's value have drifted apart even when both are "200".
 */
const DECLARED_ROWS: Record<string, number> = {
  OPENCODE_PANE_HEIGHT,
  GEMINI_PANE_HEIGHT,
  STATUS_DETECTION_CAPTURE_LINES,
};

/** The `{ constant, rows }` every tool's `resolveCaptureSpec()` rows imply for that tool. */
function expectedCapturePairs(): Record<string, { constant: string; rows: number }> {
  const constant: Record<string, string> = {
    opencode: 'OPENCODE_PANE_HEIGHT',
    'opencode-v2': 'OPENCODE_PANE_HEIGHT',
    gemini: 'GEMINI_PANE_HEIGHT',
  };
  return Object.fromEntries(
    CLI_TOOL_IDS.map((tool) => {
      const name = constant[tool] ?? 'STATUS_DETECTION_CAPTURE_LINES';
      // The constant the doc names must actually declare the rows the function returns.
      expect(DECLARED_ROWS[name], `${name} disagrees with resolveCaptureSpec(${tool})`).toBe(
        CAPTURE_SPEC[tool],
      );
      return [tool, { constant: name, rows: CAPTURE_SPEC[tool] }];
    }),
  );
}

/** The section slug GitHub derives from a heading (punctuation and emoji dropped, spaces to `-`). */
function githubSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

/** The text of every `##` … `######` heading, in document order. */
function headings(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => /^#{2,6} /.test(line))
    .map((line) => line.replace(/^#{2,6} /, ''));
}

/** The `##` headings (after the leading emoji marker), in document order. */
function h2Headings(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('## '))
    .map((line) => line.slice(3).replace(/^\P{L}*/u, '').trim());
}

/** The `[label](#anchor)` entries of the numbered table of contents, in order. */
function tocEntries(text: string): string[] {
  return [...text.matchAll(/^\d+\.\s*\[[^\]]+\]\(#([^)]+)\)/gm)].map((match) => match[1]);
}

/**
 * The 1-based index of the `##` heading each TOC anchor points at.
 *
 * An anchor that resolves to no `##` heading is a broken link and fails the caller (the index would
 * be -1). Comparing the index sequence with the ja one checks both order and which section is meant.
 */
function tocTargetIndexes(toc: readonly string[], headingsList: readonly string[]): number[] {
  const slugs = headingsList.map(githubSlug);
  return toc.map((anchor) => {
    const index = slugs.indexOf(anchor);
    expect(index, `TOC anchor #${anchor} matches no ## heading`).toBeGreaterThanOrEqual(0);
    return index + 1;
  });
}

/** Every `[...](#anchor)` link target in `text`. */
function anchorTargets(text: string): string[] {
  return [...text.matchAll(/\]\(#([^)]+)\)/g)].map((match) => match[1]);
}

/** The 5-1 `issue` row of the catalog-reconcile skill, if present. */
function issueRow(body: string): string | undefined {
  return body.split('\n').find((line) => /^\|\s*`issue`\s*\|/.test(line));
}

const CAPTURE_ARCH_DOC = 'docs/design/multi-agent-state-architecture.md';
const SCHEDULES_JA = 'docs/user-guide/cmate-schedules-guide.md';
const SCHEDULES_EN = 'docs/en/user-guide/cmate-schedules-guide.md';
const TESTING_JA = 'docs/internal/TESTING_GUIDE.md';
const TESTING_EN = 'docs/en/internal/TESTING_GUIDE.md';

/** The real paragraph at `cced88ff8:docs/design/multi-agent-state-architecture.md` (line 641). */
const PRE_FIX_CAPTURE_PARAGRAPH =
  '- **`captureSpec()` の消費者は 2 つある（DR3-014・#1933 で解消済み）**: `captureSessionOutput` に加えて **`src/lib/session/worktree-status-helper.ts`**（sidebar / 一覧 API の状態検出。`captureSessionOutput` を通らない）が「ツール別 capture 行数」を必要とする。初版はこれを同ファイル内の private な `getStatusCaptureLines`（opencode → `OPENCODE_PANE_HEIGHT` / gemini → `GEMINI_PANE_HEIGHT` / その他 → `STATUS_DETECTION_CAPTURE_LINES`）が第 2 の場所で決めていたが、**#1933 がこの関数を削除し、両消費者とも `resolveCaptureSpec()`（`src/lib/cli-tools/capture-spec.ts`）を読むようにした**ので、pane geometry の定義は 1 箇所になっている。';

describe('capture rows name every tool with the constant resolveCaptureSpec gives it (#4740)', () => {
  const currentRule = (body: string): string => {
    const line = body.split('\n').find((candidate) => candidate.includes('の消費者は 2 つある'));
    expect(line, 'the captureSpec() consumer paragraph is missing').toBeDefined();
    expect(line!.indexOf('現在の'), 'the paragraph no longer states the current rule').toBeGreaterThanOrEqual(0);
    return line!;
  };

  it('states each constant (opencode / opencode-v2 / gemini / other) with its resolveCaptureSpec rows', () => {
    expect(capturePairs(currentRule(read(CAPTURE_ARCH_DOC)))).toEqual(expectedCapturePairs());
  });

  it('positive control: the real pre-fix paragraph (cced88ff8) fails on the missing opencode-v2', () => {
    expect(capturePairs(PRE_FIX_CAPTURE_PARAGRAPH)).not.toEqual(expectedCapturePairs());
    // The distinguishing gap this change fills is opencode-v2's clause.
    expect(capturePairs(PRE_FIX_CAPTURE_PARAGRAPH)['opencode-v2']).toBeUndefined();
  });
});

describe('the run-options intro states the three ways a CLI Tool cell is written (#4740)', () => {
  const jaIntro = (): string =>
    section(read(SCHEDULES_JA), '#### opencode の run オプション（Issue #2044）', '| フラグ |');
  const enIntro = (): string =>
    section(read(SCHEDULES_EN), '#### opencode run options (Issue #2044)', '| Flag |');

  /** (a) the flag-list sentence in either language. */
  const jaFlag = (intro: string): string | undefined => sentenceWith(intro, 'フラグの並び');
  const enFlag = (intro: string): string | undefined => sentenceWith(intro, 'flag list');
  /** (b) the `--model` sentence in either language. */
  const modelSentence = (intro: string): string | undefined => sentenceWith(intro, '--model');

  /** (b) the tools that take `<tool> --model <name>` outside the flag list: the Set minus (a). */
  const modelOnly = (): string[] =>
    [...TOOLS_WITH_MODEL_SUPPORT].filter((tool) => !TOOLS_WITH_RUN_OPTIONS.has(tool)).sort();

  it('the ja flag-list sentence names exactly TOOLS_WITH_RUN_OPTIONS', () => {
    expect(toolsIn(jaFlag(jaIntro()))).toEqual([...TOOLS_WITH_RUN_OPTIONS].sort());
  });

  it('the en flag-list sentence names exactly TOOLS_WITH_RUN_OPTIONS', () => {
    expect(toolsIn(enFlag(enIntro()))).toEqual([...TOOLS_WITH_RUN_OPTIONS].sort());
  });

  it('the ja --model sentence names exactly the non-flag-list model tools', () => {
    expect(toolsIn(modelSentence(jaIntro()))).toEqual(modelOnly());
  });

  it('the en --model sentence names exactly the non-flag-list model tools', () => {
    expect(toolsIn(modelSentence(enIntro()))).toEqual(modelOnly());
  });

  // The five breakages named in the re-instruction, on strings (the working tree is untouched).
  it('breakage: the ja flag sentence naming `opencode` alone goes red', () => {
    const broken = sentences(
      'CLI Tool 列は `opencode` に限り**フラグの並び**を受け付けます（`TOOLS_WITH_RUN_OPTIONS`、Issue #2982）。',
    )[0];
    expect(toolsIn(broken)).not.toEqual([...TOOLS_WITH_RUN_OPTIONS].sort());
  });

  it('breakage: the en flag sentence naming `opencode` and `gemini` goes red', () => {
    const broken = sentences(
      'The CLI Tool column accepts a **flag list** for `opencode` and `gemini` only (`TOOLS_WITH_RUN_OPTIONS`, Issue #2982).',
    )[0];
    expect(toolsIn(broken)).not.toEqual([...TOOLS_WITH_RUN_OPTIONS].sort());
  });

  it('breakage: the ja --model sentence with `claude` and `gemini` added goes red', () => {
    const broken = sentences(
      'フラグの並びの外で `<tool> --model <name>` の 3 トークンを受け付けるのは、`TOOLS_WITH_MODEL_SUPPORT` のうち `copilot` と `claude` と `gemini` だけです。',
    )[0];
    expect(toolsIn(broken)).not.toEqual(modelOnly());
  });
});

describe('the en schedules guide carries the v1 run-options section like the ja one (#4740)', () => {
  const ja = (): string =>
    section(read(SCHEDULES_JA), '#### opencode の run オプション（Issue #2044）', '### vibe-local');
  const en = (): string =>
    section(read(SCHEDULES_EN), '#### opencode run options (Issue #2044)', '### vibe-local');

  it('has the same code cells, fences, headings, bullets and table rows as the ja section', () => {
    expect(codeCellSets(en())).toEqual(codeCellSets(ja()));
    expect({
      h4: headingCount(en(), 4),
      fences: fenceLines(en()),
      bullets: bullets(en()),
      tableRows: tableRows(en()),
    }).toEqual({
      h4: headingCount(ja(), 4),
      fences: fenceLines(ja()),
      bullets: bullets(ja()),
      tableRows: tableRows(ja()),
    });
  });

  it('breakage: adding one fence to the en v1 section goes red', () => {
    const withFence = `${en()}\n\`\`\`text\n\`\`\`\n`;
    expect(fenceLines(withFence)).not.toEqual(fenceLines(ja()));
  });

  it('both v1 sections point at the v2 section through an anchor that exists as a heading', () => {
    for (const [guide, body] of [
      [SCHEDULES_JA, ja()],
      [SCHEDULES_EN, en()],
    ] as const) {
      expect(body).toContain('opencode-v2');
      const anchors = anchorTargets(body);
      // The pointer sentence carries at least one anchor, and every anchor resolves to a heading.
      expect(anchors.length).toBeGreaterThan(0);
      const slugs = new Set(headings(read(guide)).map(githubSlug));
      for (const anchor of anchors) {
        expect(slugs.has(anchor), `anchor #${anchor} matches no heading in ${guide}`).toBe(true);
      }
    }
  });
});

describe('the en internal guides and release guide match their ja originals (#4412)', () => {
  const PAIRS = [
    {
      name: 'TESTING_GUIDE',
      ja: TESTING_JA,
      en: TESTING_EN,
      section: {
        jaStart: '## テストの落とし穴',
        jaEnd: '## トラブルシューティング',
        enStart: '## Test Pitfalls',
        enEnd: '## Troubleshooting',
      },
    },
    {
      name: 'MANUAL_TESTING_GUIDE',
      ja: 'docs/internal/MANUAL_TESTING_GUIDE.md',
      en: 'docs/en/internal/MANUAL_TESTING_GUIDE.md',
      section: {
        jaStart: '## 実機の UAT の罠',
        jaEnd: '## Next Steps (Phase 2)',
        enStart: '## Real-Machine UAT Pitfalls',
        enEnd: '## Next Steps (Phase 2)',
      },
    },
    {
      name: 'release-guide',
      ja: 'docs/release-guide.md',
      en: 'docs/en/release-guide.md',
      section: {
        jaStart: '5. **Vibe メトリクスを確認**',
        jaEnd: '### Step 0.5',
        enStart: '5. **Confirm the Vibe metrics**',
        enEnd: '### Step 0.5',
      },
    },
  ] as const;

  for (const pair of PAIRS) {
    it(`${pair.name}: the en document has the same heading skeleton as the ja one`, () => {
      const ja = read(pair.ja);
      const en = read(pair.en);
      // Bullets are compared per translated section below: outside it, prose legitimately
      // wraps differently between the languages.
      expect({
        h2: headingCount(en, 2),
        h3: headingCount(en, 3),
        fences: fenceLines(en),
        tableRows: tableRows(en),
      }).toEqual({
        h2: headingCount(ja, 2),
        h3: headingCount(ja, 3),
        fences: fenceLines(ja),
        tableRows: tableRows(ja),
      });
    });

    it(`${pair.name}: the translated section keeps the ja section's structure`, () => {
      const ja = section(read(pair.ja), pair.section.jaStart, pair.section.jaEnd);
      const en = section(read(pair.en), pair.section.enStart, pair.section.enEnd);
      expect({
        h3: headingCount(en, 3),
        fences: fenceLines(en),
        tableRows: tableRows(en),
        bullets: bullets(en),
      }).toEqual({
        h3: headingCount(ja, 3),
        fences: fenceLines(ja),
        tableRows: tableRows(ja),
        bullets: bullets(ja),
      });
    });
  }

  it('the en release guide has the "old version stays running" section (Issue #2271)', () => {
    const ja = section(
      read('docs/release-guide.md'),
      '## リリースしても稼働サーバは旧版のまま（Issue #2271）',
      '## Claude Code Skill',
    );
    const en = section(
      read('docs/en/release-guide.md'),
      '## Releases Leave the Running Server on the Old Version (Issue #2271)',
      '## Releasing with the Claude Code Skill',
    );
    // Compare the code cells and the table shape, not the heading (which carries #2271 anyway).
    expect(codeCellSets(en)).toEqual(codeCellSets(ja));
    expect({ h3: headingCount(en, 3), tableRows: tableRows(en) }).toEqual({
      h3: headingCount(ja, 3),
      tableRows: tableRows(ja),
    });
  });
});

describe('the en TESTING_GUIDE table of contents lists the same ## headings as the ja one (#4412)', () => {
  it('each entry points at the ## heading with the same number as in the ja TOC', () => {
    const ja = read(TESTING_JA);
    const en = read(TESTING_EN);
    const jaIndexes = tocTargetIndexes(tocEntries(ja), h2Headings(ja));
    const enIndexes = tocTargetIndexes(tocEntries(en), h2Headings(en));
    // Every TOC link resolves to a real `##` heading, and the numbers match the ja TOC entry for entry.
    expect(enIndexes).toEqual(jaIndexes);
    // The new entry targets Test Pitfalls, which is a real `##` heading.
    expect(h2Headings(en).map(githubSlug)).toContain('test-pitfalls');
  });

  it('breakage: entry 8 pointing at #performance-checks goes red', () => {
    const en = read(TESTING_EN).replace('(#troubleshooting)', '(#performance-checks)');
    expect(tocTargetIndexes(tocEntries(en), h2Headings(en))).not.toEqual(
      tocTargetIndexes(tocEntries(read(TESTING_JA)), h2Headings(read(TESTING_JA))),
    );
  });
});

describe('the catalog-reconcile 5-1 issue row carries the positive-integer rule (#4412)', () => {
  const SKILL = '.claude/skills/catalog-reconcile/SKILL.md';

  it('the 5-1 `issue` row repeats the 4-2 rule', () => {
    const body = read(SKILL);
    expect(issueRow(body), 'the 5-1 `issue` row is missing').toBeDefined();
    expect(issueRow(body)).toContain('正の整数でなければローダが拒否する');
    expect(body).toMatch(/attestation の `issue` は正の整数でなければローダが拒否する/);
  });

  it('positive control: the pre-fix row (cced88ff8) lacks the rule', () => {
    expect(issueRow('| `issue` | その読み取りを行った Issue 番号 |')).not.toContain(
      '正の整数でなければローダが拒否する',
    );
  });
});

describe('extraction controls (#4740)', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Writes `body` to a fresh temporary file and returns its text. */
  const tmp = (name: string, body: string): string => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-accuracy-4740-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return fs.readFileSync(file, 'utf8');
  };

  it('negative control: the fixed capture sentence yields the source rows', () => {
    const fixed =
      '現在の `resolveCaptureSpec()` は `opencode` と `opencode-v2` に `OPENCODE_PANE_HEIGHT`（200）、' +
      '`gemini` に `GEMINI_PANE_HEIGHT`（200）、その他に `STATUS_DETECTION_CAPTURE_LINES`（1000）を返す。';
    expect(capturePairs(tmp('new.md', fixed))).toEqual(expectedCapturePairs());
  });

  it('the models-only set is exactly the model tools outside the flag list (copilot)', () => {
    const modelOnly = [...TOOLS_WITH_MODEL_SUPPORT].filter((tool) => !TOOLS_WITH_RUN_OPTIONS.has(tool));
    expect(modelOnly.sort()).toEqual(['copilot']);
  });

  it('the TOC reader drops a removed entry', () => {
    expect(tocEntries('1. [A](#a)\n2. [B](#b)\n')).toEqual(['a', 'b']);
    expect(tocEntries('1. [A](#a)\n')).not.toEqual(['a', 'b']);
  });

  it('the code-cell reader ignores prose, sorts a row and normalises a quoted literal', () => {
    expect(codeCellSets('| a | `--title "x"` |\n|---|---|\n| b | `--agent` `--model` |\n')).toEqual([
      ['--title "…"'],
      ['--agent', '--model'],
    ]);
  });

  it('the sentence reader splits on a full stop and keeps a wrapped sentence whole', () => {
    expect(sentences('A row\nwraps here. Next one.')).toEqual(['A row wraps here.', 'Next one.']);
    expect(sentences('あ。い。')).toEqual(['あ。', 'い。']);
  });
});
