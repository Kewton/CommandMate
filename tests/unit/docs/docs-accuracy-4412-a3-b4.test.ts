/**
 * Two facts the #4412 documents must carry (A3 and B4).
 *
 * A3: the #4355 design used to say "a click on the `ui/Modal` backdrop never gets
 * through". That stopped being true with #2718 (#2715): the backdrop surface
 * (`data-testid="modal-backdrop-surface"`) receives the outside press and closes the
 * panel, and `disableClose` is what stops both the outside click and Escape. The
 * design's decision (the approval sheet must not close on the backdrop) must stay.
 *
 * B4: the English `uat-isolation` guide was missing the two `###` sections (with their
 * nine `####` subsections) that the Japanese original has: standing the server up by
 * hand and how to put a UAT together. The EN heading skeleton, code fences and table
 * rows must match the JA original section by section, and every command / path / env
 * var the JA side carries must survive the translation.
 *
 * The pre-fix texts are reconstructed as short strings inside the test (no `git show`,
 * no external file), so each check is also shown failing on what it fixes.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');

const DESIGN = 'docs/design/mem-decisions-ux-4355.md';
const UAT_JA = 'docs/user-guide/uat-isolation.md';
const UAT_EN = 'docs/en/user-guide/uat-isolation.md';

const read = (relative: string): string => fs.readFileSync(path.join(ROOT, relative), 'utf8');

/** The text with every fenced code block (its ``` markers included) dropped. */
function stripFenced(text: string): string {
  const kept: string[] = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) kept.push(line);
  }
  return kept.join('\n');
}

/** The level of every `###` / `####` heading, in document order (fenced blocks ignored). */
function h34Levels(text: string): number[] {
  return stripFenced(text)
    .split('\n')
    .map((line) => /^(#{3,4}) /.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => match[1].length);
}

/** Fence marker lines (``` or ~~~), including indented ones. */
function fenceLines(text: string): number {
  return text.split('\n').filter((line) => /^\s*(`{3,}|~{3,})/.test(line)).length;
}

/** Table body rows, excluding the `|---|` separator rows. */
function tableRows(text: string): number {
  return text
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|') && !/^\s*\|[\s\-:|]+\|\s*$/.test(line)).length;
}

/** Every `code span` body in the text, without duplicates. */
function codeSpans(text: string): string[] {
  const spans = text
    .split('\n')
    .flatMap((line) => [...line.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]));
  return [...new Set(spans)];
}

/** A span that carries Japanese prose: it is translated, not copied. */
const hasJapanese = (span: string): boolean => /[\u3040-\u30ff\u4e00-\u9fff]/.test(span);

interface Section {
  heading: string;
  body: string;
}

/** Split at every `## ` heading; the first entry is the preamble. */
function sections(text: string): Section[] {
  const result: Section[] = [];
  let heading = '';
  let body: string[] = [];
  for (const line of text.split('\n')) {
    if (/^## /.test(line)) {
      result.push({ heading, body: body.join('\n') });
      heading = line;
      body = [];
    } else {
      body.push(line);
    }
  }
  result.push({ heading, body: body.join('\n') });
  return result;
}

/**
 * How the EN guide differs from the JA one, section by section (empty: it does not).
 *
 * Sections are paired by position because their headings are translated; a differing
 * section count is reported once. Within a pair, the `###` / `####` levels, the fence
 * markers and the table rows must agree.
 */
function skeletonFindings(jaText: string, enText: string): string[] {
  const ja = sections(jaText);
  const en = sections(enText);
  const findings: string[] = [];
  if (ja.length !== en.length) {
    findings.push(`section count: ja=${ja.length} en=${en.length}`);
  }
  for (let i = 0; i < Math.min(ja.length, en.length); i++) {
    const j = ja[i];
    const e = en[i];
    const levelsJa = JSON.stringify(h34Levels(j.body));
    const levelsEn = JSON.stringify(h34Levels(e.body));
    if (levelsJa !== levelsEn) {
      findings.push(`section ${i}: h3/h4 ja=${levelsJa} en=${levelsEn}`);
    }
    if (fenceLines(j.body) !== fenceLines(e.body)) {
      findings.push(`section ${i}: fences ja=${fenceLines(j.body)} en=${fenceLines(e.body)}`);
    }
    if (tableRows(j.body) !== tableRows(e.body)) {
      findings.push(`section ${i}: table rows ja=${tableRows(j.body)} en=${tableRows(e.body)}`);
    }
  }
  return findings;
}

describe('A3: the #4355 design states the current Modal behaviour (#4412)', () => {
  // The pre-fix sentence ("a click on the backdrop never arrives") is kept here as a
  // string so the check below is shown rejecting it.
  const STALE_CLAIM = 'ui/Modal の背景クリックは届かない';
  const PRE_FIX_LINE =
    '- シートは既存の `ui/Modal` を使う。背景のクリックで閉じない作りにする（記憶: ui/Modal の背景クリックは届かない・直し方を間違えやすい。承認のシートは「やめる」で閉じれば足り、背景で閉じる必要が無い）';

  const hasStaleClaim = (text: string): boolean => text.includes(STALE_CLAIM);

  // The current facts: `disableClose` is the only way to stop the outside click (it
  // stops Escape too), and the surface that receives the outside press is
  // `modal-backdrop-surface` (from #2718 / #2715).
  const statesCurrentBehaviour = (text: string): boolean =>
    text.includes('disableClose') &&
    (text.includes('modal-backdrop-surface') || text.includes('#2718'));

  it('does not carry the stale "backdrop click never arrives" claim', () => {
    expect(hasStaleClaim(read(DESIGN))).toBe(false);
  });

  it('names disableClose and its current mechanism', () => {
    expect(statesCurrentBehaviour(read(DESIGN))).toBe(true);
  });

  it('keeps the decision that the approval sheet does not close on the backdrop', () => {
    const text = read(DESIGN);
    expect(text).toContain('背景のクリックで閉じない作りにする');
    expect(text).toContain('承認のシートは「やめる」で閉じれば足り');
  });

  it('positive control: the pre-fix line is flagged, a corrected line is not', () => {
    expect(hasStaleClaim(PRE_FIX_LINE)).toBe(true);
    expect(statesCurrentBehaviour(PRE_FIX_LINE)).toBe(false);
    const fixed =
      '- シートは既存の `ui/Modal` を使う。背景のクリックで閉じない作りにする（現状: `modal-backdrop-surface` が背景のクリックを受け時点で `onClose` を呼ぶ（#2718）。止める手段は `disableClose` で、ESC も止まる。`disableClose` で ESC も止めるか、別の作りにするかは実装で決める。承認のシートは「やめる」で閉じれば足り、背景で閉じる必要が無い）';
    expect(hasStaleClaim(fixed)).toBe(false);
    expect(statesCurrentBehaviour(fixed)).toBe(true);
  });
});

describe('B4: the EN uat-isolation guide has the JA heading skeleton (#4412)', () => {
  const ja = (): string => read(UAT_JA);
  const en = (): string => read(UAT_EN);

  // The EN guide before this change: `##` sections only, no `###` / `####`, so the two
  // hand-launch sections were simply absent.
  const PRE_FIX_EN = [
    '# UAT and daily-check isolation (`CM_UAT_ISOLATION=1`)',
    '',
    '## Procedure',
    '',
    '## Measurements',
    '',
    '## Skip conditions (for the #3312 design)',
    '',
    '## Running as a dedicated user (`CM_UAT_ISOLATION=own-home`, #3312)',
    '',
    '## Measuring a bare CLI on a live pane (gemini’s auto-update, #3790)',
    '',
  ].join('\n');

  it('both sides exist and the JA side has ### / #### headings to match', () => {
    expect(fs.existsSync(path.join(ROOT, UAT_JA))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, UAT_EN))).toBe(true);
    expect(h34Levels(ja()).length).toBeGreaterThan(0);
  });

  it('the same ### / #### level sequence, in order', () => {
    expect(h34Levels(en())).toEqual(h34Levels(ja()));
  });

  it('the same heading levels, fences and table rows in every ## section', () => {
    expect(skeletonFindings(ja(), en())).toEqual([]);
  });

  it('keeps every command, path and env var the JA guide spells out', () => {
    const enSpans = new Set(codeSpans(en()));
    const dropped = codeSpans(ja())
      .filter((span) => !hasJapanese(span))
      .filter((span) => !enSpans.has(span));
    expect(dropped).toEqual([]);
  });

  it('positive control: the pre-fix EN skeleton fails the parity', () => {
    expect(h34Levels(PRE_FIX_EN)).not.toEqual(h34Levels(ja()));
    expect(h34Levels(PRE_FIX_EN)).toEqual([]);
    expect(skeletonFindings(ja(), PRE_FIX_EN).length).toBeGreaterThan(0);
  });

  it('negative control: the JA text against itself has no findings', () => {
    expect(skeletonFindings(ja(), ja())).toEqual([]);
  });
});
