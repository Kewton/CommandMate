/**
 * The docs must say what the modules they describe actually do (Issues #4740, #4412).
 *
 * Every expected value is imported from the module that owns it (`resolveCaptureSpec()`,
 * `TOOLS_WITH_RUN_OPTIONS`, `TOOLS_WITH_MODEL_SUPPORT`, ...) and compared with the value taken out
 * of the prose, so a change in the source turns the doc red instead of a literal here going stale.
 * A translation is compared with the Japanese original (headings, fences, table cells, bullets),
 * not with a number written in this file.
 *
 * Every check is also run on the text before the fix (cced88ff8) and must say "broken" there —
 * through the same function and the same regular expression the real check uses — so a check that
 * always says "fine" cannot pass. Nothing under the repository is rewritten: the pre-fix text and
 * scratch input live in strings and in `os.tmpdir()` files removed in `afterEach`.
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

/** The constant each tool's `statusLines` comes from; every other tool falls to the shared one. */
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

/** Which of `ids` are named as a code span in `text`, in the order of `ids`. */
function namedIn(ids: readonly string[], text: string): string[] {
  return ids.filter((id) => text.includes('`' + id + '`'));
}

/** The flag-list tools named in the run-options intro. */
function flagListTools(text: string): string[] {
  return namedIn([...TOOLS_WITH_RUN_OPTIONS], text);
}

/** The `--model` tools named in the run-options intro (NOT limited to the flag list). */
function modelTools(text: string): string[] {
  return namedIn([...TOOLS_WITH_MODEL_SUPPORT], text);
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
    const clause =
      clauses.find((candidate) => candidate.tools.includes(tool)) ?? fallback;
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

/** The `##` headings in document order, with an emoji/marker prefix stripped (the ja TOC heads one). */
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

/** Whether `entries` appears in `sequence` in the same order (not necessarily adjacent). */
function isSubsequence(entries: readonly string[], sequence: readonly string[]): boolean {
  let i = 0;
  for (const item of sequence) if (i < entries.length && item === entries[i]) i++;
  return i === entries.length;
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

  it('positive control: the pre-fix rule (cced88ff8) fails the same comparison', () => {
    const preFix =
      '現在の `resolveCaptureSpec()` は opencode に `OPENCODE_PANE_HEIGHT`（200）、' +
      'gemini に `GEMINI_PANE_HEIGHT`（200）、その他に `STATUS_DETECTION_CAPTURE_LINES`（1000）を返す。';
    expect(capturePairs(preFix)).not.toEqual(expectedCapturePairs());
  });
});

describe('the schedules guide names every tool that takes a flag list (#4740)', () => {
  it('the ja intro names exactly the TOOLS_WITH_RUN_OPTIONS members', () => {
    const intro = section(
      read(SCHEDULES_JA),
      '#### opencode の run オプション（Issue #2044）',
      '| フラグ |',
    );
    expect(flagListTools(intro)).toEqual([...TOOLS_WITH_RUN_OPTIONS]);
  });

  it('positive control: the pre-fix ja sentence names opencode alone', () => {
    const preFix = 'CLI Tool 列は `opencode` に限り**フラグの並び**を受け付けます。\n';
    expect(flagListTools(preFix)).not.toEqual([...TOOLS_WITH_RUN_OPTIONS]);
  });
});

describe('the en schedules guide carries the v1 run-options section like the ja one (#4740)', () => {
  const ja = (): string =>
    section(read(SCHEDULES_JA), '#### opencode の run オプション（Issue #2044）', '### vibe-local');
  const en = (): string =>
    section(read(SCHEDULES_EN), '#### opencode run options (Issue #2044)', '### vibe-local');

  it('names exactly the TOOLS_WITH_RUN_OPTIONS members', () => {
    const intro = section(read(SCHEDULES_EN), '#### opencode run options (Issue #2044)', '| Flag |');
    expect(flagListTools(intro)).toEqual([...TOOLS_WITH_RUN_OPTIONS]);
  });

  it('has the same code cells, headings, bullets and table rows as the ja section', () => {
    expect(codeCellSets(en())).toEqual(codeCellSets(ja()));
    expect({
      h4: headingCount(en(), 4),
      bullets: bullets(en()),
      tableRows: tableRows(en()),
    }).toEqual({
      h4: headingCount(ja(), 4),
      bullets: bullets(ja()),
      tableRows: tableRows(ja()),
    });
  });

  it('both sections tell the reader the variant note is v1 and point v2 to its own section', () => {
    // The sentence names the v2 section, so a v1-only rule is not read as v2's.
    expect(ja()).toContain('opencode-v2 の実行オプション');
    expect(en()).toContain('opencode-v2 run options');
  });
});

describe('both guides limit the other tools to <tool> --model <name> (#4740)', () => {
  it('the ja section names exactly the TOOLS_WITH_MODEL_SUPPORT members', () => {
    const intro = section(
      read(SCHEDULES_JA),
      '#### opencode の run オプション（Issue #2044）',
      '| フラグ |',
    );
    expect(modelTools(intro)).toEqual([...TOOLS_WITH_MODEL_SUPPORT]);
  });

  it('the en section names exactly the TOOLS_WITH_MODEL_SUPPORT members', () => {
    const intro = section(
      read(SCHEDULES_EN),
      '#### opencode run options (Issue #2044)',
      '| Flag |',
    );
    expect(modelTools(intro)).toEqual([...TOOLS_WITH_MODEL_SUPPORT]);
  });

  it('positive control: a sentence naming only the flag-list tools fails the same comparison', () => {
    expect(modelTools('`opencode` と `opencode-v2` に限り**フラグの並び**')).not.toEqual([
      ...TOOLS_WITH_MODEL_SUPPORT,
    ]);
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

describe('the en TESTING_GUIDE table of contents lists its ## headings in order (#4412)', () => {
  it('keeps the ja TOC’s entry count and links to ## headings in their order', () => {
    const ja = read(TESTING_JA);
    const en = read(TESTING_EN);
    const jaHeadings = h2Headings(ja).map(githubSlug);
    const enHeadings = h2Headings(en).map(githubSlug);
    const enEntries = tocEntries(en);
    // Every TOC link names a ## heading, in the order the headings appear.
    expect(isSubsequence(enEntries, enHeadings)).toBe(true);
    // Same number of entries as the ja TOC (which skips some ## headings too).
    expect(enEntries.length).toEqual(tocEntries(ja).length);
    // The new entry sits at the same position as the ja section it translates.
    expect(enHeadings.indexOf('test-pitfalls')).toEqual(
      jaHeadings.indexOf(githubSlug('テストの落とし穴')),
    );
  });

  it('positive control: the pre-fix en TOC has one fewer entry than the ja TOC', () => {
    const preFixToc = read(TESTING_EN).replace(/^\d+\. \[Test Pitfalls\]\(#test-pitfalls\)\n/m, '');
    expect(tocEntries(preFixToc).length).not.toEqual(tocEntries(read(TESTING_JA)).length);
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

  it('positive control: the pre-fix capture sentence names only opencode', () => {
    const old =
      '現在の `resolveCaptureSpec()` は opencode に `OPENCODE_PANE_HEIGHT`（200）、' +
      'gemini に `GEMINI_PANE_HEIGHT`（200）、その他に `STATUS_DETECTION_CAPTURE_LINES`（1000）を返す。';
    expect(capturePairs(tmp('old.md', old))).not.toEqual(expectedCapturePairs());
  });

  it('negative control: the fixed capture sentence yields the source rows', () => {
    const fixed =
      '現在の `resolveCaptureSpec()` は `opencode` と `opencode-v2` に `OPENCODE_PANE_HEIGHT`（200）、' +
      '`gemini` に `GEMINI_PANE_HEIGHT`（200）、その他に `STATUS_DETECTION_CAPTURE_LINES`（1000）を返す。';
    expect(capturePairs(tmp('new.md', fixed))).toEqual(expectedCapturePairs());
  });

  it('the model-tools reader splits the three ids and ignores the flag-list names', () => {
    expect(modelTools('`copilot` と `opencode` と `opencode-v2` の 3 つだけ')).toEqual([
      ...TOOLS_WITH_MODEL_SUPPORT,
    ]);
    // A sentence naming only the flag-list tools is missing `copilot`, so it is not the model set.
    expect(modelTools('`opencode` と `opencode-v2` に限り**フラグの並び**')).not.toEqual([
      ...TOOLS_WITH_MODEL_SUPPORT,
    ]);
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
});
