/**
 * Frames and expectations for the codex composer drawn between two rules
 * (Issue #4837). Imports nothing from `src/`.
 *
 * Every frame is put together in memory from the rows that were "typed", and the
 * expectation is those same rows as literals — never a reading of the frame. The
 * excerpt limits (40 rows, 2,000 characters) are written here as numbers.
 *
 * The shapes are synthetic: see `tests/fixtures/codex-composer-rule-4837/README.md`
 * for which parts are transcribed and which are assumptions.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

const FIXTURES = path.resolve(__dirname, '../../../fixtures');
const readJson = (rel: string): unknown => JSON.parse(readFileSync(path.join(FIXTURES, rel), 'utf8'));

interface Parts {
  ruleSgr: string;
  ruleWidth: number;
  glyph: string;
  placeholder: string;
  footer: string[];
  footerPlain: string[];
  extraFooter: string[];
  echoBold: string;
  echoDim: string;
  reply: string;
  workedFor: string;
  dialogOption: string;
  dialogOther: string;
}
export const PARTS = readJson('codex-composer-rule-4837/frames.json') as Parts;
const TOKENS = (readJson('codex-paste-token-3937/variants.json') as { rows: Record<string, string> }).rows;
/** The conversation of the live 0.160.0 capture (its rows 1-37), above its composer. */
const CONVERSATION = readFileSync(
  path.join(FIXTURES, 'codex-multiline-composer-3205/tc104-raw-pane.txt'),
  'utf8'
).split('\n').slice(0, 37);

export interface Reading {
  state: 'content' | 'ghost' | 'empty' | 'no_composer';
  text: string;
}
/** The three readers of "is there unsent text", on one frame. */
export interface Readings {
  extract: Reading;
  live: Reading;
  clear: Reading;
}

const dashes = (width: number): string => '─'.repeat(width);

// ---------------------------------------------------------------------------
// Contents
// ---------------------------------------------------------------------------

interface Content {
  /** The composer's rows as drawn, the `›` row first. */
  rows: string[];
  /** The typed text each row shows, gutter removed (`''` for a placeholder row). */
  typed: string[];
  /** What an untyped composer reads as. */
  blankState?: 'ghost' | 'empty';
}

const G = PARTS.glyph;
/** Rows typed as plain lines: the glyph, then a two-column indent (an assumption on 0.177). */
function plain(typed: string[]): Content {
  return {
    rows: typed.map((line, i) => (i === 0 ? (line === '' ? G : `${G} ${line}`) : line === '' ? '' : `  ${line}`)),
    typed,
  };
}
const lines = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `row ${i + 1}: check the reader`);
const spaced = (count: number): string[] =>
  Array.from({ length: count * 2 - 1 }, (_, i) => (i % 2 === 0 ? `paragraph ${i / 2 + 1}` : ''));

export const CONTENTS = {
  placeholder: { rows: [`${G} ${PARTS.placeholder}`], typed: [''], blankState: 'ghost' },
  'placeholder-padded': { rows: [`${G} ${PARTS.placeholder}    `], typed: [''], blankState: 'ghost' },
  bare: { rows: [G], typed: [''], blankState: 'empty' },
  'one-line': plain(['hello world']),
  'multi-line': plain(['first line', 'second line', 'the last line, directly above the closing rule']),
  'starts-on-row-2': plain(['', 'body on the second row']),
  'three-paragraphs': plain(spaced(3)),
  'five-paragraphs': plain(spaced(5)),
  wrapped: plain(['a'.repeat(198), 'b'.repeat(50)]),
  'rows-45': plain(lines(45)),
  'chars-2700': plain(Array.from({ length: 15 }, (_, i) => String.fromCharCode(97 + i).repeat(180))),
  'paste-token': { rows: [TOKENS['token-only']], typed: ['[Pasted Content 3575 chars]'] },
  'paste-token-then-typed': {
    rows: [TOKENS['token-then-typed']],
    typed: ['[Pasted Content 3575 chars] and one more line'],
  },
  'paste-two-tokens': {
    rows: [TOKENS['two-tokens']],
    typed: ['[Pasted Content 3575 chars][Pasted Content 120 chars]'],
  },
  slash: plain(['/status']),
  mention: plain(['see @src/lib']),
  'typed-then-dim': { rows: [`${G} git st\u001b[2matus\u001b[0m`], typed: ['git st'] },
  'indented-rule': plain(['', dashes(198), 'real text']),
  // c5 / c5b: the two-column indent of a continuation row is assumed, not measured.
  // Without it a typed row of `─` looks like the box's own rule.
  'column-0-rule': { rows: [G, dashes(12), '  real text'], typed: ['', dashes(12), 'real text'] },
  'column-0-rule-full-width': { rows: [G, dashes(200), '  real text'], typed: ['', dashes(200), 'real text'] },
  'placeholder-column-0-rule': {
    rows: [`${G} ${PARTS.placeholder}`, dashes(200), '  real text'],
    typed: ['', dashes(200), 'real text'],
  },
} satisfies Record<string, Content>;
export type ContentId = keyof typeof CONTENTS;
export const CONTENT_IDS = Object.keys(CONTENTS) as ContentId[];
const contentOf = (id: ContentId): Content => CONTENTS[id];
/** Contents with typed text. */
export const TYPED_CONTENT_IDS = CONTENT_IDS.filter((id) => contentOf(id).blankState === undefined);
/** The typed text in full. */
export const typedText = (id: ContentId): string => contentOf(id).typed.join('\n');

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

const rule = (width = PARTS.ruleWidth, sgr = PARTS.ruleSgr): string => `${sgr}${dashes(width)}`;
const REPLY = [PARTS.reply, ''];
const F = PARTS.footer;
/** The status bar over several rows, coloured as in `codex-composer-footer-4839/26-…`. */
const WRAPPED = [
  '\u001b[39m  \u001b[38;2;246;226;183mGPT-6.2-Sol high\u001b[39m \u00b7 \u001b[38;2;171;223;167m~/\u001b[39m',
  '  \u001b[38;2;171;223;167mwork/probe-repo\u001b[39m \u00b7',
  '  \u001b[38;2;137;220;235mRun sleep command\u001b[39m',
  '  \u001b[38;2;137;220;235mand one more row\u001b[39m',
];

interface Shape {
  above: string[];
  /** Null: not drawn. */
  top: string | null;
  bottom: string | null;
  footer: string[];
}
const bounded = (over: Partial<Shape> = {}): Shape => ({ above: REPLY, top: rule(), bottom: rule(), footer: F, ...over });

/**
 * The composer is bounded by its two rules: the reading is the typed text.
 * `rule-plain` is the exception: a rule with neither colour nor dim is the same
 * bytes as a typed row of `─`, so it bounds nothing ({@link expectedReadings}).
 */
export const BOUNDED_SHAPES = {
  'rule-bounded': bounded(),
  'nothing-above': bounded({ above: [] }),
  'conversation-above': bounded({ above: [...CONVERSATION, ''] }),
  'no-blank-above': bounded({ above: [PARTS.reply] }),
  'echo-bold-1': bounded({ above: [PARTS.echoBold, ''] }),
  'echo-bold-2': bounded({ above: [PARTS.echoBold, '', ...REPLY] }),
  'echo-bold-3': bounded({ above: [PARTS.echoBold, '', ...REPLY, ...REPLY] }),
  'echo-dim-1': bounded({ above: [PARTS.echoDim, ''] }),
  'echo-dim-2': bounded({ above: [PARTS.echoDim, '', ...REPLY] }),
  'echo-both': bounded({ above: [PARTS.echoDim, '', PARTS.echoBold, '', ...REPLY] }),
  'echo-under-a-rule': bounded({ above: [dashes(200), PARTS.echoBold, ''] }),
  'worked-for-above': bounded({ above: [PARTS.workedFor, ''] }),
  'worked-for-no-blank': bounded({ above: [PARTS.workedFor] }),
  'dialog-above': bounded({ above: [PARTS.dialogOption, PARTS.dialogOther, ''] }),
  // The echo of a sent message touching the opening rule.
  'echo-bold-no-blank': bounded({ above: [...REPLY, PARTS.echoBold] }),
  'echo-dim-no-blank': bounded({ above: [...REPLY, PARTS.echoDim] }),
  'plain-rule-in-conversation': bounded({ above: [...REPLY, dashes(200), 'more of the reply', ''] }),
  'old-box-above': bounded({ above: [rule(), `${G} ${PARTS.placeholder}`, `${rule()}\u001b[0m`, '', ...REPLY] }),
  'footer-0': bounded({ footer: [] }),
  'footer-1': bounded({ footer: F.slice(0, 1) }),
  'footer-3': bounded({ footer: [...F, PARTS.extraFooter[0]] }),
  // Issue #4839: a status bar wrapped by a narrow pane. Every row is a footer row.
  'footer-4-wrapped': bounded({ footer: [WRAPPED[0], WRAPPED[1], WRAPPED[2], F[1]] }),
  'footer-5-wrapped': bounded({ footer: [...WRAPPED, F[1]] }),
  'rule-width-8': bounded({ top: rule(8), bottom: rule(8) }),
  'rule-width-40': bounded({ top: rule(40), bottom: rule(40) }),
  'rule-dim': bounded({ top: rule(200, '\u001b[2m'), bottom: `${rule(200, '\u001b[2m')}\u001b[0m` }),
  'rule-plain': bounded({ top: rule(200, ''), bottom: rule(200, '') }),
  'rule-256': bounded({ top: rule(200, '\u001b[38;5;244m'), bottom: `${rule(200, '\u001b[38;5;244m')}\u001b[39m` }),
} satisfies Record<string, Shape>;
export type BoundedShapeId = keyof typeof BOUNDED_SHAPES;
/** The layout measured up to 0.160.0: no rules, a blank row above the footer. */
export const OLD_SHAPE = 'old-no-rule';
export type ShapeId = BoundedShapeId | typeof OLD_SHAPE;
export const SHAPE_IDS = [...(Object.keys(BOUNDED_SHAPES) as BoundedShapeId[]), OLD_SHAPE] as ShapeId[];

/**
 * No pair of rules bounds the composer (one is missing, too short, too far from
 * the bottom, not as wide as the other, not drawn in the same colour, or drawn
 * without any; or a blank row lies under the closing one): where the composer ends
 * is not known, so the frame is read to its end — never an empty composer.
 */
export const UNBOUNDED_SHAPES = {
  'rule-width-7': bounded({ top: rule(7), bottom: rule(7) }),
  'footer-4': bounded({ footer: [...F, ...PARTS.extraFooter] }),
  'top-rule-only': bounded({ bottom: null }),
  'bottom-rule-only': bounded({ top: null }),
  'torn-no-closing-no-footer': bounded({ bottom: null, footer: [] }),
  'rule-widths-differ-wider-closing': bounded({ top: rule(100) }),
  'rule-widths-differ-narrower-closing': bounded({ bottom: rule(100) }),
  'rule-colours-differ': bounded({ bottom: rule(200, '\u001b[38;2;200;200;200m') }),
  'rule-colour-and-dim': bounded({ bottom: `\u001b[0m${rule(200, '\u001b[2m')}\u001b[0m` }),
  'rule-plain-opening': bounded({ top: rule(200, '') }),
  'rule-plain-closing': bounded({ bottom: `\u001b[0m${dashes(200)}` }),
  'rule-plain-no-closing': bounded({ top: rule(200, ''), bottom: null }),
  'blank-row-under-closing': bounded({ footer: ['', ...F] }),
} satisfies Record<string, Shape>;
export type UnboundedShapeId = keyof typeof UNBOUNDED_SHAPES;
export const UNBOUNDED_SHAPE_IDS = Object.keys(UNBOUNDED_SHAPES) as UnboundedShapeId[];
export const UNBOUNDED_CONTENT_IDS: ContentId[] = [
  'placeholder',
  'bare',
  'one-line',
  'multi-line',
  'starts-on-row-2',
  'indented-rule',
  'column-0-rule',
  'column-0-rule-full-width',
  'placeholder-column-0-rule',
];

/** Put a frame together; `padding` blank rows below it, as in a pane taller than its text. */
export function buildFrame(shape: ShapeId | UnboundedShapeId, rows: readonly string[], padding = 0): string {
  const tail = Array.from({ length: padding }, () => '');
  if (shape === OLD_SHAPE) return [...REPLY, ...rows, '', F[0], ...tail].join('\n');
  const s: Shape = { ...BOUNDED_SHAPES, ...UNBOUNDED_SHAPES }[shape];
  return [
    ...s.above,
    ...(s.top === null ? [] : [s.top]),
    ...rows,
    ...(s.bottom === null ? [] : [s.bottom]),
    ...s.footer,
    ...tail,
  ].join('\n');
}
export const frameOf = (shape: ShapeId | UnboundedShapeId, content: ContentId): string =>
  buildFrame(shape, contentOf(content).rows);

// ---------------------------------------------------------------------------
// Expectations
// ---------------------------------------------------------------------------

/** The excerpt a reader publishes: 40 rows, then 2,000 characters. */
const excerpt = (typed: readonly string[]): string => typed.slice(0, 40).join('\n').slice(0, 2000);

function reading(content: ContentId, typed: readonly string[]): Reading {
  const { blankState } = contentOf(content);
  if (blankState !== undefined) return { state: blankState, text: '' };
  return { state: 'content', text: excerpt(typed) };
}

/** What the three readers answer for a composer holding `row.content` in `row.shape`. */
export function expectedReadings(row: Record<string, unknown>): Readings {
  const { shape, content } = row as { shape: ShapeId; content: ContentId };
  const { typed } = contentOf(content);
  // A colourless pair bounds nothing (PM, 2026-12-14): the extractor finds no box, and
  // the clear reads to the end of the frame, rule and footer included — an empty
  // composer is refused on such a theme, as it was before #4837.
  if (shape === 'rule-plain') {
    const none: Reading = { state: 'no_composer', text: '' };
    const all = [...typed, dashes(200), ...PARTS.footerPlain].join('\n');
    return { extract: none, live: none, clear: { state: 'content', text: all.slice(0, 2000) } };
  }
  // Five paragraphs put the `›` row above the four blocks the extractor looks
  // through, in either layout; the clear reads on from the `›` row itself.
  if (content === 'five-paragraphs') {
    const none: Reading = { state: 'no_composer', text: '' };
    return { extract: none, live: none, clear: { state: 'content', text: typed.join('\n') } };
  }
  // The layout without rules ends the composer at its first blank row (#1890).
  // `starts-on-row-2` has none: its first row carries the glyph.
  const blank = typed.findIndex((line, i) => i > 0 && line === '');
  const shown = shape === OLD_SHAPE && blank > 0 ? typed.slice(0, blank) : typed;
  const read = reading(content, shown);
  return { extract: read, live: read, clear: read };
}

/** What the clear answers for a composer no pair of rules bounds: everything down to the end of the frame. */
export function expectedUnbounded(row: Record<string, unknown>): Reading {
  const { shape, content } = row as { shape: UnboundedShapeId; content: ContentId };
  const s: Shape = UNBOUNDED_SHAPES[shape];
  const { typed, blankState } = contentOf(content);
  const below = [
    // A dim rule is not text; its row is still there.
    ...(s.bottom === null ? [] : [s.bottom.includes('\u001b[2m') ? '' : dashes([...s.bottom].filter((ch) => ch === '─').length)]),
    ...s.footer.map((row) =>
      row === '' ? '' : [...PARTS.footerPlain, 'probe status row one', 'probe status row two'][[...F, ...PARTS.extraFooter].indexOf(row)]
    ),
  ];
  // Nothing typed and nothing below it: not vouched for, so not "empty" either.
  if (below.length === 0 && blankState !== undefined) return { state: 'no_composer', text: '' };
  return { state: 'content', text: [...typed, ...below].join('\n') };
}
