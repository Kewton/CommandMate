/**
 * opencode-v2's OWN captures, through the real `TerminalDisplay` (#4703, review
 * P2-1).
 *
 * ## What this is for
 *
 * `tests/unit/config/terminal-display-compaction-2049.test.ts` and
 * `terminal-display-compaction-tile-2510.test.ts` pin the VALUES the table
 * answers, and `disable-auto-follow-surfaces-4703.test.tsx` pins one prop. None
 * of them renders a v2 frame: the renderer is mocked there, and the #2047
 * rendering test uses V1 fixtures. So "v2 is true/true/frame like V1" was only
 * ever a claim about a table cell. This file hands the committed v2 captures to
 * the REAL `TerminalDisplay` with the values the entries pass, and reads what
 * landed in the DOM:
 *
 *  - PC (`TerminalSplitPaneContent`) passes the two compaction flags and no
 *    `wrapMode` (it stays `viewport`), so the boot frame's blank rows collapse
 *    and the palette's background-painted rows survive;
 *  - the phone (`MobileTerminalTab`) additionally passes `mobileWrapMode`, which
 *    is `frame` for v2 — the frame keeps its columns;
 *  - a `/sessions` tile passes `SESSION_TILE_TERMINAL_LAYOUT` (frame + compact
 *    density) for every tool.
 *
 * ## Whole observations, not slices
 *
 * Each surface is compared as a WHOLE: the boot frame's rendered row texts
 * (`toEqual` on the array), the palette's row count together with the full array
 * of indices of its painted blank rows, and the complete sorted class set of the
 * scroll region and the output block. `toContain` / `className` substring checks
 * would stay green when a value moved in the other direction, so they are not
 * used here (PM's test-discrimination invariant, 2026-12-04).
 *
 * A "painted blank row" is defined in the same terms as the product's
 * structural-row test (`isPaintedPanelRow` in src/lib/terminal-display-normalize.ts),
 * translated from ANSI to the DOM — see `isPaintedBlankRow` below for the
 * clause-by-clause mapping. The colour is read as a CSS property, not searched
 * for as text, and only whitespace that takes a column counts. The same
 * observation runs on the panel-flag-less control (same v2 capture) and on the
 * V1 control, so the positive and negative cases share one mouth.
 *
 * A V1 capture of the same shape (the 1.18.22 `ctrl+p` palette) is the control:
 * v2 behaves as V1 does, and the panel flag is what keeps the painted rows.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { render, cleanup } from '@testing-library/react';
import { TerminalDisplay } from '@/components/worktree/TerminalDisplay';
import {
  SESSION_TILE_TERMINAL_LAYOUT,
  getTerminalDisplayCompaction,
} from '@/config/terminal-display-compaction';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const read = (relative: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relative), 'utf-8');

/**
 * v2's launch frame: 200 captured rows, 189 of them blank (K13 §3-2 R1). The
 * fixture ends with a newline, so splitting the UNCOMPRESSED display on '\n'
 * yields 201 elements (the last one empty) — a separate count from the capture.
 */
const V2_BOOT = read('tests/fixtures/opencode-v2-live-2934/boot-idle.txt');
/** v2's `ctrl+p` palette: 11 visually-blank rows painted with a background. */
const V2_PALETTE = read('tests/fixtures/opencode-v2-agent-mode-3038/session-palette.txt');
/** V1's `ctrl+p` palette, the same row shape (8 painted blank rows). */
const V1_PALETTE = read('tests/fixtures/opencode-live-2049/command-palette-11822.txt');

/** The 14 rows the PC split pane draws for v2's launch frame, read off the fixture. */
const EXPECTED_BOOT_ROWS: readonly string[] = [
  '                                                      ▄',
  '                     █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█',
  '                     █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀',
  '                     ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀',
  '',
  '',
  '   ┃',
  '   ┃  Ask anything… "Fix a TODO in the codebase"',
  '   ┃',
  '   ┃  Build · LongCat 2.5 Preview Free OpenCode Zen',
  '   ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  '   /…/tmp/probe/repo:master   shift+tab agents  ctrl+p commands',
  '',
  '                                                                        2.0.18',
];

/** v2's 11 painted blank bands, at these rendered-row indices. */
const EXPECTED_V2_PAINTED_INDEXES: readonly number[] = [
  13, 15, 17, 25, 52, 58, 61, 76, 80, 83, 84,
];

/** V1's 8 painted blank bands, at these rendered-row indices. */
const EXPECTED_V1_PAINTED_INDEXES: readonly number[] = [0, 2, 4, 7, 30, 36, 39, 42];

/**
 * The same v2 capture with the panel flag OFF: two long runs of blank rows are
 * compacted (capture rows 13–51 and 121–193), and the three background-painted
 * blank rows inside them (row 51, and rows 121–122) lose their columns — each run
 * becomes one collapsed row that keeps the colour codes but no spaces. The other
 * 8 painted rows sit in 1–2 row runs, which compaction keeps verbatim.
 */
const EXPECTED_V2_UNFLAGGED_PAINTED_INDEXES: readonly number[] = [
  14, 16, 24, 51, 57, 60, 75, 79,
];

const PC_LOG_CLASSES: readonly string[] = [
  'active',
  'bg-gray-900',
  'border',
  'border-gray-700',
  'font-mono',
  'h-full',
  'overflow-x-hidden',
  'overflow-y-auto',
  'p-4',
  'rounded-lg',
  'terminal',
  'text-gray-300',
  'text-sm',
];

const FRAME_LOG_CLASSES: readonly string[] = [
  'active',
  'bg-gray-900',
  'border',
  'border-gray-700',
  'font-mono',
  'h-full',
  'overflow-x-auto',
  'overflow-y-auto',
  'p-4',
  'rounded-lg',
  'terminal',
  'text-gray-300',
  'text-sm',
];

const TILE_LOG_CLASSES: readonly string[] = [
  'active',
  'bg-gray-900',
  'border',
  'border-gray-700',
  'font-mono',
  'h-full',
  'overflow-x-auto',
  'overflow-y-auto',
  'p-2',
  'rounded-lg',
  'terminal',
  'text-gray-300',
  'text-xs',
];

const VIEWPORT_BODY_CLASSES: readonly string[] = ['break-words', 'whitespace-pre-wrap'];
const FRAME_BODY_CLASSES: readonly string[] = ['w-max', 'whitespace-pre'];

const logOf = (container: HTMLElement): HTMLElement =>
  container.querySelector('[role="log"]') as HTMLElement;

/** The rendered rows, split on the <br> separators sanitize emits for '\n'. */
const renderedRows = (log: HTMLElement): string[] =>
  log.innerHTML.split(/<br\s*\/?>/i);

/** One rendered row's visible text, entities decoded the way the DOM draws them. */
const textOf = (row: string): string => {
  const holder = document.createElement('div');
  holder.innerHTML = row;
  return holder.textContent ?? '';
};

/** Every rendered row's visible text, in order. */
const rowTexts = (log: HTMLElement): string[] =>
  renderedRows(log).map(textOf);

/** The complete class set, sorted — compared whole, never by substring. */
const classSet = (element: HTMLElement): string[] =>
  element.className.split(/\s+/).filter(Boolean).sort();

/**
 * Whitespace that takes a terminal column: the U+0020 the captures paint bands
 * with, plus the no-break and ideographic spaces. Zero-width characters
 * (U+FEFF, U+200B, U+200C, U+200D, U+2060) are deliberately absent: a band made
 * of them is drawn zero columns wide.
 */
const COLUMN_WHITESPACE = /[\u0020\u00A0\u3000]/;

/**
 * Does this `style.backgroundColor` value leave paint on the columns?
 *
 * Having the property is not enough: `transparent` is a valid value, and so is
 * any colour whose alpha is 0 — both set the property and paint nothing, so a
 * band "coloured" with them is invisible. jsdom (cssstyle) normalises the
 * colour forms before we read them, so the check is on what it returns:
 *
 *  - `''` (no property) and `transparent` (any case) → no paint;
 *  - `rgba(r, g, b, a)` — what `rgba(…, 0)`, `rgb(r g b / 0)`, `rgb(… / 0%)`,
 *    `#rrggbb00`, `#rgba`, `hsla(…, 0)`, `hsl(… / 0)` and `hwb(… / 0)` all come
 *    back as → no paint when `a` is 0;
 *  - forms jsdom keeps verbatim (`color(srgb … / 0)`, `lab(… / 0)`, …) → no
 *    paint when the alpha after the `/` is 0 (or 0%).
 *
 * Everything else (e.g. `rgb(20, 20, 20)` for the captures' `#141414`, or a
 * half-transparent `rgba(…, 0.5)`) leaves paint. Of the ways a set background
 * can still paint nothing, only these two are covered here; opacity, a
 * background equal to the foreground, `display: none` and keywords such as
 * `initial` / `currentcolor` are out of this check's scope (tracked separately,
 * #4740).
 */
const leavesBackgroundPaint = (value: string): boolean => {
  const colour = value.trim().toLowerCase();
  if (colour === '' || colour === 'transparent') return false;
  const alpha =
    /^rgba\([^,]+,[^,]+,[^,]+,\s*([^,)]+)\)$/.exec(colour)?.[1] ??
    /\/\s*([^/)]+)\)$/.exec(colour)?.[1];
  if (alpha === undefined) return true;
  return parseFloat(alpha) !== 0;
};

/**
 * Is this rendered row a painted blank row — the structure
 * `preservePaintedPanelRows` exists to keep (#2049)?
 *
 * Copied in meaning (not called) from the product's `isPaintedPanelRow`
 * (src/lib/terminal-display-normalize.ts), clause by clause:
 *
 * 1. "visually blank" — product: `stripAnsi(line).trim() === ''`; here: the
 *    row's `textContent.trim() === ''`.
 * 2. "paints columns" — product: `stripAnsi(line) !== ''`; here, stricter: the
 *    painted element's text holds at least one COLUMN_WHITESPACE character. A
 *    zero-width character satisfies the product's `!== ''` on the raw capture,
 *    but on screen it occupies no column, so it does not count.
 * 3. "sets a background" — product: an SGR on THIS line sets a non-default
 *    background (`setsBackgroundColor`); here: the same element's
 *    `style.backgroundColor` leaves paint (`leavesBackgroundPaint`: set, and
 *    neither `transparent` nor alpha 0), read through CSSOM rather than by
 *    searching the style text, so `--background-color: …` (a custom property,
 *    no paint) does not count. Each row is parsed on its own, like the product
 *    judges each line on its own SGRs, so a colour opened on an earlier row is
 *    not carried.
 *
 * (2) and (3) must hold on the SAME element: the band is the columns the colour
 * is painted on.
 */
const isPaintedBlankRow = (row: string): boolean => {
  const holder = document.createElement('div');
  holder.innerHTML = row;
  if ((holder.textContent ?? '').trim() !== '') return false;
  return Array.from(holder.querySelectorAll<HTMLElement>('*')).some(
    (element) =>
      leavesBackgroundPaint(element.style.backgroundColor) &&
      COLUMN_WHITESPACE.test(element.textContent ?? ''),
  );
};

/** Indices of the painted blank rows, compared whole. */
const paintedBlankRowIndexes = (log: HTMLElement): number[] =>
  renderedRows(log).flatMap((row, index) => (isPaintedBlankRow(row) ? [index] : []));

/** What the PC split pane hands `TerminalDisplay` (it passes no `wrapMode`). */
const pcProps = (tool: 'opencode-v2') => getTerminalDisplayCompaction(tool);

afterEach(() => {
  cleanup();
});

describe('[#4703] opencode-v2 renders its own captures as the table says', () => {
  it('PC: compacts the padding to 14 rows, 3 of them blank', () => {
    const { container } = render(
      <TerminalDisplay output={V2_BOOT} isActive {...pcProps('opencode-v2')} />,
    );
    const log = logOf(container);
    // The capture is 200 rows (189 blank), but its trailing newline makes the
    // UNCOMPRESSED display split into 201 elements. Compaction trims the leading
    // and trailing blank runs and leaves 14 rows, 3 of which are still blank (two
    // under the logo, one above the version). The expectation is read off the
    // fixture by hand, not produced by the product's normalizer.
    expect(rowTexts(log)).toEqual(EXPECTED_BOOT_ROWS);
  });

  it('PC: keeps all 11 painted palette rows of the session frame', () => {
    const { container } = render(
      <TerminalDisplay output={V2_PALETTE} isActive {...pcProps('opencode-v2')} />,
    );
    const log = logOf(container);
    // 201 raw rows → 92. The painted bands are compared by POSITION and the row
    // count, not by text: the palette's filler rows are hundreds of painted
    // blanks whose text carries no information beyond the band they sit in.
    expect(renderedRows(log)).toHaveLength(92);
    expect(paintedBlankRowIndexes(log)).toEqual(EXPECTED_V2_PAINTED_INDEXES);
  });

  it('PC: stays on the viewport wrap, so the rows re-wrap as every PC pane does', () => {
    const { container } = render(
      <TerminalDisplay output={V2_PALETTE} isActive {...pcProps('opencode-v2')} />,
    );
    const log = logOf(container);
    const body = log.firstElementChild as HTMLElement;
    expect(classSet(body)).toEqual(VIEWPORT_BODY_CLASSES);
    expect(classSet(log)).toEqual(PC_LOG_CLASSES);
    expect(body.style.minWidth).toBe('');
  });

  it('phone: v2 gets the frame width from the same table answer', () => {
    const compaction = getTerminalDisplayCompaction('opencode-v2');
    const { container } = render(
      <TerminalDisplay
        output={V2_PALETTE}
        isActive
        compactTuiLayoutPadding={compaction.compactTuiLayoutPadding}
        preservePaintedPanelRows={compaction.preservePaintedPanelRows}
        wrapMode={compaction.mobileWrapMode}
      />,
    );
    const log = logOf(container);
    const body = log.firstElementChild as HTMLElement;
    expect(classSet(body)).toEqual(FRAME_BODY_CLASSES);
    expect(classSet(log)).toEqual(FRAME_LOG_CLASSES);
    expect(body.style.minWidth).toBe('78ch');
  });

  it('tile: the tile layout keeps the columns at the compact density', () => {
    const compaction = getTerminalDisplayCompaction('opencode-v2');
    const { container } = render(
      <TerminalDisplay
        output={V2_PALETTE}
        isActive
        compactTuiLayoutPadding={compaction.compactTuiLayoutPadding}
        preservePaintedPanelRows={compaction.preservePaintedPanelRows}
        wrapMode={SESSION_TILE_TERMINAL_LAYOUT.wrapMode}
        density={SESSION_TILE_TERMINAL_LAYOUT.density}
      />,
    );
    const log = logOf(container);
    const body = log.firstElementChild as HTMLElement;
    expect(classSet(body)).toEqual(FRAME_BODY_CLASSES);
    expect(classSet(log)).toEqual(TILE_LOG_CLASSES);
    expect(body.style.minWidth).toBe('78ch');
  });

  it('control: V1 renders the same row shape the same way', () => {
    const v1 = getTerminalDisplayCompaction('opencode');
    const { container } = render(
      <TerminalDisplay output={V1_PALETTE} isActive {...v1} />,
    );
    const log = logOf(container);
    expect(renderedRows(log)).toHaveLength(58);
    expect(paintedBlankRowIndexes(log)).toEqual(EXPECTED_V1_PAINTED_INDEXES);
  });

  it('control: without the panel flag the palette loses three of its painted rows', () => {
    // The in-file control for the second flag: same capture, same compaction,
    // same observation at the same mouth. Without the flag the painted rows are
    // read as padding: two long runs of blank rows are compacted, and the three
    // background-painted blank rows inside them lose their columns (each run
    // becomes one collapsed row with colour codes but no spaces). The other 8
    // sit in 1–2 row runs and survive verbatim. So the row count drops to 89 and
    // only 8 rows still hold painted columns.
    const { container } = render(
      <TerminalDisplay
        output={V2_PALETTE}
        isActive
        compactTuiLayoutPadding
        preservePaintedPanelRows={false}
      />,
    );
    const log = logOf(container);
    expect(renderedRows(log)).toHaveLength(89);
    expect(paintedBlankRowIndexes(log)).toEqual(EXPECTED_V2_UNFLAGGED_PAINTED_INDEXES);
  });

  it('control: with compaction off the v2 launch frame renders all 201 rows', () => {
    const { container } = render(<TerminalDisplay output={V2_BOOT} isActive />);
    expect(renderedRows(logOf(container))).toHaveLength(201);
  });
});
