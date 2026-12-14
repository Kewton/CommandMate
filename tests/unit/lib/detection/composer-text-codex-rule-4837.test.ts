/**
 * Issue #4837: codex draws its composer between two grey rules with the footer
 * directly under them, and every send was refused — the rules and the footer
 * were read as unsent text.
 *
 * Two tables; the frames and the expectations are the oracle's, built from the
 * typed rows and not from a reading of the frame:
 *
 *  - bounded: shape x content through the three readers. Red before the fix:
 *    every bounded shape (chrome in `text`, or no composer, or the echo of a
 *    sent message taken for the composer). Green before and after: `old-no-rule`.
 *    The IDs are in `tests/fixtures/codex-composer-rule-4837/red-before-fix.json`.
 *  - unbounded: with a rule missing, too short, too far from the bottom, or not
 *    drawn like the other, the frame is read to its end, so typed text never turns
 *    into an empty composer. The rows that were not read so are in
 *    `red-before-fix-r1.json`.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { extractComposerText, extractLiveComposerText } from '@/lib/detection/composer-text';
import { readClearComposer } from '@/lib/session/composer-clear';
import {
  BOUNDED_SHAPES,
  CONTENT_IDS,
  PARTS,
  SHAPE_IDS,
  TYPED_CONTENT_IDS,
  UNBOUNDED_CONTENT_IDS,
  UNBOUNDED_SHAPE_IDS,
  buildFrame,
  expectedReadings,
  expectedUnbounded,
  frameOf,
  type ContentId,
  type Reading,
  type Readings,
  type ShapeId,
  type UnboundedShapeId,
} from './composer-text-codex-rule-4837.oracle';

const id = (value: unknown): string => String(value);

defineTableTest<Readings>({
  name: 'Issue #4837: a codex composer bounded by two rules reads as its typed text',
  axes: {
    shape: {
      values: SHAPE_IDS,
      neutral: 'rule-bounded',
      label: id,
      alike: Object.keys(BOUNDED_SHAPES)
        .filter((value) => value !== 'rule-bounded' && value !== 'rule-plain')
        .map((value) => ({
          value,
          reason: 'the claim of the row: what is drawn around the box must not move its reading',
        })),
    },
    content: {
      values: CONTENT_IDS,
      neutral: 'placeholder',
      label: id,
      alike: [{ value: 'placeholder-padded', reason: 'blank columns after a placeholder are not text' }],
    },
  },
  oracle: expectedReadings,
  run: (row) => {
    const frame = frameOf(row.shape as ShapeId, row.content as ContentId);
    return {
      extract: extractComposerText(frame, 'codex') as Reading,
      live: extractLiveComposerText(frame, 'codex') as Reading,
      clear: readClearComposer(frame, 'codex') as Reading,
    };
  },
});

defineTableTest<Reading>({
  name: 'Issue #4837: a composer no pair of rules bounds keeps its reading',
  axes: {
    shape: {
      values: UNBOUNDED_SHAPE_IDS,
      neutral: 'top-rule-only',
      label: id,
      alike: [{ value: 'rule-plain-no-closing', reason: 'the same rows in a theme without colour: the closing rule is missing in both' }],
    },
    content: {
      values: UNBOUNDED_CONTENT_IDS,
      neutral: 'placeholder',
      label: id,
      alike: [{ value: 'bare', reason: 'both hold no typed text; only the chrome is read' }],
    },
  },
  oracle: expectedUnbounded,
  run: (row) =>
    readClearComposer(frameOf(row.shape as UnboundedShapeId, row.content as ContentId), 'codex') as Reading,
});

describe('Issue #4837: rows the two tables do not cross', () => {
  it.each(['placeholder', 'one-line'] as const)('blank pane rows under the footer change nothing (%s)', (content) => {
    const rows = content === 'placeholder' ? [`${PARTS.glyph} ${PARTS.placeholder}`] : [`${PARTS.glyph} hello world`];
    expect(readClearComposer(buildFrame('rule-bounded', rows, 30), 'codex')).toEqual(
      expectedReadings({ shape: 'rule-bounded', content }).clear
    );
  });

  it('a composer taller than the pane (its `›` row is scrolled off) is never read as empty', () => {
    const frame = buildFrame('rule-bounded', ['  continuation one', '  continuation two']);
    expect(readClearComposer(frame, 'codex')).toEqual({ state: 'no_composer', text: '' });
  });

  it('a popup drawn under the closing rule: up to three rows it is not text, above that the old reading stands', () => {
    const draw = (popup: string[]): string =>
      [PARTS.reply, '', `${PARTS.ruleSgr}${'─'.repeat(200)}`, `${PARTS.glyph} /st`, `${PARTS.ruleSgr}${'─'.repeat(200)}`, ...popup].join('\n');
    const popup = ['  /status  show status', '  /statusline  configure', '  /stop  stop', '  /style  style'];
    expect(readClearComposer(draw(popup.slice(0, 3)), 'codex')).toEqual({ state: 'content', text: '/st' });
    expect(readClearComposer(draw(popup), 'codex').text).toMatch(/^\/st\n─+\n\/status/);
  });

  it('the same bounded frame read as claude is not a codex composer', () => {
    // claude's own box reader wants `>` / `❯` under its rule.
    expect(extractComposerText(frameOf('rule-bounded', 'one-line'), 'claude')).toEqual({ state: 'no_composer', text: '' });
  });

  // Typed text was not read as an empty composer before the fix,
  // and must not start to be (a send would then splice it, #1880).
  it.each(TYPED_CONTENT_IDS)('typed text is content for the clear in every shape (%s)', (content) => {
    const states = [...SHAPE_IDS, ...UNBOUNDED_SHAPE_IDS].map((shape) => [
      shape,
      readClearComposer(frameOf(shape, content), 'codex').state,
    ]);
    expect(states).toEqual([...SHAPE_IDS, ...UNBOUNDED_SHAPE_IDS].map((shape) => [shape, 'content']));
  });
});

// ---------------------------------------------------------------------------
// The review rounds r1-r4. Rows are written out; every expectation is a literal.
// ---------------------------------------------------------------------------

const GLYPH = PARTS.glyph;
const PLACEHOLDER = `${GLYPH} ${PARTS.placeholder}`;
const FOOTER = PARTS.footer;
const TYPED_RULE = '─'.repeat(200);
const TYPED_SHORT = '─'.repeat(12);
const GREY = `${PARTS.ruleSgr}${'─'.repeat(200)}`;
const blanks = (count: number): string[] => Array.from({ length: count }, () => '');
const read = (rows: string[]): Reading => readClearComposer(rows.join('\n'), 'codex') as Reading;

/** The rule as each theme draws it. `plain` has neither colour nor dim. */
const INKS: Record<string, string> = { grey: GREY, dim: `\u001b[2m${'─'.repeat(200)}\u001b[0m`, plain: '─'.repeat(200) };

describe('Issue #4837: typed rows of `─` and a typed `›` are never taken for the edges of an empty composer', () => {
  // `R` is the theme's rule. A continuation row in column 0 is an assumption (not measured).
  const FRAMES: Record<string, (R: string) => string[]> = {
    'M1 a: REAL, a full-width row, a bare glyph': (R) => [R, `${GLYPH} REAL`, TYPED_RULE, GLYPH, R, ...FOOTER],
    'M1 b: the same with a blank row above the typed rule': (R) => [R, `${GLYPH} REAL`, '', TYPED_RULE, GLYPH, R, ...FOOTER],
    'M1 b, five paragraphs: the opening rule is above the last four blocks': (R) => [
      R, `${GLYPH} REAL`, '', '  two', '', '  three', '', '  four', '', '  five', '', TYPED_RULE, GLYPH, R, ...FOOTER,
    ],
    'M1 c: no closing rule and no footer yet': (R) => [R, GLYPH, TYPED_RULE, '  REAL'],
    'M1 d: no closing rule yet': (R) => [R, GLYPH, TYPED_RULE, '  REAL', ...FOOTER],
    'M1 e: under a placeholder row, one footer row': (R) => [R, PLACEHOLDER, TYPED_RULE, '  REAL', FOOTER[0]],
    'screen 1: a bare glyph between blank rows, no closing rule': (R) => [R, `${GLYPH} REAL`, '', GLYPH, '', ...FOOTER],
    'screen 2: the same over four footer rows': (R) => [R, `${GLYPH} REAL`, '', GLYPH, '', R, ...FOOTER, ...PARTS.extraFooter],
    'screen 2: the same, the closing rule one column short': (R) => [R, `${GLYPH} REAL`, '', GLYPH, '', R.replace('─', ''), ...FOOTER],
    'screen 2: the same, a blank row under the closing rule': (R) => [R, `${GLYPH} REAL`, '', GLYPH, '', R, '', ...FOOTER],
    'screen 2: the same, no footer': (R) => [R, `${GLYPH} REAL`, '', GLYPH, '', R],
    'screen 3: the opening rule is above the last four blocks': (R) => [
      R, `${GLYPH} REAL`, '', '  p', '', '  p', '', GLYPH, '', R, ...FOOTER,
    ],
    'a bare glyph between blank rows, the box closed': (R) => [R, `${GLYPH} REAL`, '', GLYPH, '', R, ...FOOTER],
    'screen 4 (develop: content): the capture starts on the composer row': (R) => [`${GLYPH} REAL`, TYPED_RULE, GLYPH, R, ...FOOTER],
    'screen 5a (develop: content): the opening rule is not drawn': (R) => [PARTS.reply, '', `${GLYPH} REAL`, TYPED_RULE, GLYPH, R, ...FOOTER],
    'screen 6 (develop: content): a pair of short typed rules, no closing rule': (R) => [
      R, `${GLYPH} REAL`, `\u001b[0m${TYPED_SHORT}`, GLYPH, TYPED_SHORT, ...FOOTER,
    ],
    'text past the 40 rows of the excerpt, then a second glyph, no closing rule': (R) => [
      R, GLYPH, ...blanks(45), '  REAL', '', GLYPH, '', ...FOOTER,
    ],
  };
  const rows = Object.entries(FRAMES).flatMap(([name, draw]) => Object.keys(INKS).map((ink) => [name, ink, draw] as const));

  it.each(rows)('%s (%s rule)', (_name, ink, draw) => {
    const answer = read(draw(INKS[ink]));
    expect(answer.state).toBe('content');
    expect(answer.text).toContain('REAL');
  });

  it.each(Object.keys(INKS))('screen 5b (develop: content): the capture starts inside the reply, no rule or blank row above REAL (%s rule)', (ink) => {
    // Refused, as on develop. Nothing on this frame marks REAL's row as the composer,
    // so the text reported is the rows from the typed glyph down, as on develop.
    const rows = ['  tail of a reply', `${GLYPH} REAL`, TYPED_RULE, GLYPH, INKS[ink], ...FOOTER];
    expect(read(rows).state).toBe('content');
  });

  it.each(Object.keys(INKS))('only `─` typed, no closing rule: content (%s rule)', (ink) => {
    const R = INKS[ink];
    // With a colourless rule these rows are the same bytes as an empty composer,
    // which is why that theme is refused even when the composer is empty.
    expect(read([R, GLYPH, TYPED_RULE, ...FOOTER]).state).toBe('content');
    expect(read([R, GLYPH, '', TYPED_RULE, ...FOOTER]).state).toBe('content');
    expect(read([R, GLYPH, TYPED_RULE, '  x · /y', ...FOOTER]).state).toBe('content');
  });
});

describe('Issue #4837: what bounds the verdict is the closing rule, not a number of rows', () => {
  it.each([1, 38, 39, 40, 45])('text under %i blank rows is content', (count) => {
    for (const R of Object.values(INKS)) {
      expect(read([R, GLYPH, ...blanks(count), '  REAL', R, ...FOOTER])).toMatchObject({ state: 'content', text: expect.stringContaining('REAL') });
    }
  });

  it('39 blank rows, then two paragraphs: content', () => {
    const answer = read([GREY, GLYPH, ...blanks(39), '  real text', '', '  more text', GREY, ...FOOTER]);
    expect(answer.state).toBe('content');
    expect(answer.text).toContain('real text');
    expect(answer.text).toContain('more text');
  });

  it.each([
    ['five popup rows under the closing rule', [GREY, '  /a one', '  /b two', '  /c three', '  /d four', '  /e five']],
    ['the closing rule not drawn', []],
    ['a closing rule of another width', [`${PARTS.ruleSgr}${'─'.repeat(120)}`, ...FOOTER]],
  ])('a blank row, then text, and no confirmed closing rule: content (%s)', (_name, below) => {
    const answer = read([GREY, GLYPH, '', '  REAL', ...below]);
    expect(answer.state).toBe('content');
    expect(answer.text).toContain('REAL');
  });

  it('a `›` row under the closing rule: the box is not confirmed, content', () => {
    const answer = read([GREY, GLYPH, GREY, `${GLYPH} live text`, ...FOOTER]);
    expect(answer.state).toBe('content');
    expect(answer.text).toContain('live text');
  });

  it('a typed row wider than the opening rule does not close the box', () => {
    const answer = read([`${PARTS.ruleSgr}${'─'.repeat(100)}`, GLYPH, TYPED_RULE, '  real text', ...FOOTER]);
    expect(answer.state).toBe('content');
    expect(answer.text).toContain('real text');
  });
});

describe('Issue #4837: a row under a rule that is not the live composer', () => {
  it.each([
    ['an option that is not bold', '\u001b[38;5;6m› 1. Yes, proceed (y)\u001b[0m'],
    ['a bold option', PARTS.dialogOption],
  ])('a dialog is not a composer (%s)', (_name, option) => {
    expect(read([GREY, option, '  2. No', GREY, '  enter to confirm'])).toEqual({ state: 'no_composer', text: '' });
    expect(extractComposerText([GREY, option, '  2. No', GREY, '  enter to confirm'].join('\n'), 'codex').state).toBe('no_composer');
  });

  it.each([
    ['bold', PARTS.echoBold],
    ['dim', PARTS.echoDim],
  ])('the echo of a sent message between two rules is not a composer (%s gutter)', (_name, echo) => {
    expect(read([GREY, echo, GREY, ...FOOTER])).toEqual({ state: 'no_composer', text: '' });
  });

  it('the old layout, idle, under an indented row of `─` (not in column 0, so not a rule): as before', () => {
    expect(read([PARTS.reply, `  ${'─'.repeat(40)}`, PLACEHOLDER, '', FOOTER[0]])).toEqual({ state: 'no_composer', text: '' });
  });

  it.each([
    ['bold', PARTS.echoBold],
    ['dim', PARTS.echoDim],
  ])('the old layout, idle, a sent message directly under a plain rule in the conversation: as before (%s gutter)', (_name, echo) => {
    const above = [PARTS.reply, '', TYPED_RULE, echo, '', PARTS.reply, ''];
    expect(read([...above, PLACEHOLDER, '', FOOTER[0]])).toEqual({ state: 'ghost', text: '' });
    expect(read([...above, GLYPH, '', FOOTER[0]])).toEqual({ state: 'empty', text: '' });
  });

  // Output printed in column 0 carries no attributes; develop reads the composer below it.
  const QUOTED: Record<string, string[]> = {
    'a full-width rule, then a quoted row': ['• a', TYPED_RULE, '› quoted', '', '• ok', ''],
    'a short rule, then a row of output': ['─'.repeat(40), '› some output', ''],
    'a short rule, then an option without attributes': ['─'.repeat(40), '› 1. Yes, proceed', ''],
    'the same output 60 rows further up': ['─'.repeat(40), '› some output', ...Array.from({ length: 60 }, (_, i) => `  line ${i}`), ''],
  };
  it.each(Object.entries(QUOTED))('the old layout, idle, a `›` row without attributes under a rule in the conversation: as on develop (%s)', (_name, above) => {
    expect(read([...above, PLACEHOLDER, '', FOOTER[0]])).toEqual({ state: 'ghost', text: '' });
    expect(read([...above, GLYPH, '', FOOTER[0]])).toEqual({ state: 'empty', text: '' });
  });
});

describe('Issue #4837: torn frames with neither the closing rule nor the footer', () => {
  it('a bare `›` typed right under the composer row: no composer, as on develop (not fixed here, #4840)', () => {
    expect(read([GREY, `${GLYPH} REAL`, GLYPH])).toEqual({ state: 'no_composer', text: '' });
  });

  it('a full-width typed rule between the two: content (develop: no_composer)', () => {
    expect(read([GREY, `${GLYPH} REAL`, TYPED_RULE, GLYPH])).toEqual({ state: 'content', text: `REAL\n${TYPED_RULE}\n›` });
  });
});

describe('Issue #4837: the colour of a rule may be set on an earlier row', () => {
  // `capture-pane -e` writes an SGR only where the attributes change.
  it.each([
    ['the row above', [`${PARTS.ruleSgr}grey text`]],
    ['three rows above, a reset before it', ['\u001b[2mdim\u001b[0m', `${PARTS.ruleSgr}grey text`, 'grey text', '']],
    ['two rows above, a row that resets only its bold between', [`${PARTS.ruleSgr}grey text`, '\u001b[1mbold\u001b[22m']],
    ['on a row that also resets, after the reset', [`\u001b[2mdim\u001b[0m ${PARTS.ruleSgr}grey text`]],
  ])('an idle box whose opening rule has no SGR of its own (%s)', (_name, above) => {
    expect(read([...above, TYPED_RULE, PLACEHOLDER, GREY, ...FOOTER])).toEqual({ state: 'ghost', text: '' });
  });

  it('a colour set above a reset is not carried past it', () => {
    expect(read([`${PARTS.ruleSgr}grey text`, '\u001b[mreset', TYPED_RULE, PLACEHOLDER, GREY, ...FOOTER]).state).toBe('content');
  });
});
