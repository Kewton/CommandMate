/**
 * Codex's live region (Issue #3183; design doc §7 "codex").
 *
 * - **composer** — for a confirmed box ({@link locateCodexTurnRegion}) the head
 *   is the row after the opening rule and the end is the last non-blank row
 *   above the closing rule, in `contentLines` coordinates; `atBottom` is true.
 *   When the box is not confirmed (or its rules do not line up with
 *   `contentLines`), the old reading takes the bottom-most genuine `›` row
 *   ({@link findCodexComposerRow}, the #892 rule) as the head, with "is it the
 *   bottom of the pane?" answered by {@link isCodexComposerAtBottom} (the #2841
 *   rule: the RAW glyph row's SGR first, the stripped last content row
 *   otherwise). Before #3183 those were two separate readings in two files;
 *   they are now the two halves of one marker. Measured:
 *   `codex-dialogs-0157/quoted-approval-idle.txt` L997 (composer) under the
 *   quotation at L40-L49.
 * - **composer end** — the composer's last row (Issue #3205). A composer holding
 *   several lines draws its continuation rows under the `›` row, so the bottom
 *   content row is then the composer's last line, not the `›` row. A confirmed
 *   box ends on the last non-blank row above its closing rule; only when the box
 *   is not confirmed (or its rule rows do not line up with `contentLines`) is
 *   the extent `turn-region.ts`'s {@link findCodexComposerRows} (the #1890
 *   reading), mapped onto `contentLines` by {@link findCodexComposerEndRow}.
 * - **footer** — the status bar and the rows it folds onto (Issue #4933), read on
 *   the RAW capture by {@link findCodexFooterEnd} and mapped onto `contentLines`.
 *   It ends in the thread's name, which may read as a question. Left out when no
 *   end can be given or the two spellings of the frame do not line up.
 * - **dialog top** — not declared. codex removes its composer while a dialog is
 *   open and the dialog takes the bottom of the pane (`codex-dialogs-0157/
 *   approval.txt` L987-L1000), so the whole frame is the right fallback.
 *
 * @module lib/detection/tools/codex/live-region
 */

import {
  CODEX_STATUS_BAR_PATTERN,
  CODEX_TRAILED_STATUS_BAR_PATTERN,
  findCodexComposerRow,
} from '../../cli-patterns';
import { isCodexComposerAtBottom } from './cli-patterns';
import { findCodexComposerRows, locateCodexTurnRegion, type CodexTurnRegion } from './turn-region';
import { stripAnsi } from '../../ansi';
import { findCodexFooterEnd, type CodexFooterRowTests } from '../../composer-text';
import { matchYesNoSpellings } from '../../yes-no-patterns';
import { lastContentRow } from '../live-region';
import type { LiveRegionFooter, LiveRegionHit, LiveRegionRows, LiveRegionSpec } from '../types';

/** Whether a stripped row has the shape of codex's status bar, with or without something after the path. */
function isCodexStatusBar(text: string): boolean {
  return CODEX_STATUS_BAR_PATTERN.test(text) || CODEX_TRAILED_STATUS_BAR_PATTERN.test(text);
}

/**
 * Index of the Codex status bar within the last 10 content rows, or -1.
 *
 * Issue #2818: a bar carrying a thread title or the Plan-mode badge after the
 * path (codex 0.154.0+) is the same bar, so it is a boundary too. Without it
 * such frames fell to branch D, whose 15-row tail still holds a finished
 * turn's `• Ran …` record, and an idle session read `running`.
 */
export function findCodexFooterBoundary(contentLines: readonly string[]): number {
  for (let ci = contentLines.length - 1; ci >= Math.max(0, contentLines.length - 10); ci--) {
    if (isCodexStatusBar(contentLines[ci])) return ci;
  }
  return -1;
}

/**
 * Exclusive end of the conversation area — the row below the status bar, with
 * the padding above it walked off (Issue #1928).
 *
 * Falls back to the whole frame when the bar cannot be located, which is
 * Issue #1150's drift case: there the tail is the conversation, so the dialog
 * rule still has the right rows.
 */
export function findCodexContentEnd(contentLines: readonly string[]): number {
  const boundary = findCodexFooterBoundary(contentLines);
  let end = boundary >= 0 ? boundary - 1 : contentLines.length - 1;
  while (end >= 0 && contentLines[end].trim() === '') end--;
  return end + 1;
}

/**
 * Index into `contentLines` of the composer's last row, given its `›` row
 * (Issue #3205).
 *
 * Only a box that is not confirmed (or whose rule rows do not line up with
 * `contentLines`) reaches this old reading; a confirmed box takes its head and
 * end from the rules. The fallback counts the rows on the RAW capture by
 * {@link findCodexComposerRows}, which is what reads the composer's text for
 * `send` (#1890). `contentLines` has had its blank rows compacted, so the raw
 * index cannot be used as it is; the row count is used as-is when the first
 * row's text is the same as `composerRow`, but a draft with consecutive blank
 * rows shifts the end down too far. A confirmed box takes this path only when
 * its rule rows do not line up with `contentLines`. Anything else — no input
 * box found, or a different first row — answers
 * `composerRow`: the one-row composer every rule read before #3205.
 */
export function findCodexComposerEndRow(
  raw: string,
  contentLines: readonly string[],
  composerRow: number,
  contentEnd: number,
): number {
  const rawLines = raw.split('\n');
  const box = findCodexComposerRows(rawLines);
  if (box === null) return composerRow;
  if (stripAnsi(rawLines[box.firstRow]).trim() !== contentLines[composerRow]?.trim()) return composerRow;
  const end = Math.min(composerRow + (box.lastRow - box.firstRow), contentEnd - 1);
  return Math.max(composerRow, end);
}

/** Normalized row count from a raw row to the end, by the same rule as `contentLines`. */
function contentRowCountFrom(rawLines: readonly string[], start: number): number {
  if (start < 0 || start >= rawLines.length) return 0;
  let count = 0;
  let trailingBlanks = 0;
  let previousWasBlank = false;
  for (let i = start; i < rawLines.length; i++) {
    const blank = stripAnsi(rawLines[i]).trim() === '';
    if (blank && previousWasBlank) continue;
    count++;
    previousWasBlank = blank;
    trailingBlanks = blank ? trailingBlanks + 1 : 0;
  }
  return count - trailingBlanks;
}

/**
 * The confirmed box's head and end in `contentLines`. Raw rows are counted from
 * the bottom, so a cut transcript top does not shift them; the opening rule's
 * next row and the closing rule must line up with `contentLines`, else null
 * falls back to the old reading while `atBottom` stays true.
 */
function locateFromRules(
  raw: string,
  region: Readonly<CodexTurnRegion>,
  contentLines: readonly string[],
): LiveRegionHit | null {
  if (region.fenceTop < 0 || region.fenceBottom <= region.fenceTop) return null;
  const rawLines = raw.split('\n');
  const openingIndex = contentLines.length - contentRowCountFrom(rawLines, region.fenceTop);
  const closingIndex = contentLines.length - contentRowCountFrom(rawLines, region.fenceBottom);
  const start = openingIndex + 1;
  if (
    openingIndex < 0 ||
    closingIndex < 0 ||
    closingIndex >= contentLines.length ||
    start >= closingIndex
  ) {
    return null;
  }
  const firstInside = rawLines[region.fenceTop + 1];
  const closingRule = rawLines[region.fenceBottom];
  if (firstInside === undefined || closingRule === undefined) return null;
  if (stripAnsi(firstInside).trim() !== contentLines[start]?.trim()) return null;
  if (stripAnsi(closingRule).trim() !== contentLines[closingIndex]?.trim()) return null;
  let end = closingIndex - 1;
  while (end > start && contentLines[end].trim() === '') end--;
  if (end < start) return null;
  return { start, end, atBottom: true };
}

function locateWithOldRows(
  raw: string,
  contentLines: readonly string[],
  confirmedAtBottom: boolean | null,
): LiveRegionHit | null {
  const contentEnd = findCodexContentEnd(contentLines);
  const atBottom = confirmedAtBottom ?? isCodexComposerAtBottom(raw, contentLines, contentEnd);
  const row = findCodexComposerRow(contentLines);
  if (row >= 0) {
    return { start: row, end: findCodexComposerEndRow(raw, contentLines, row, contentEnd), atBottom };
  }
  if (!atBottom) return null;
  // The raw glyph row said "composer" although its text reads as a numbered
  // row (a hand-typed `1. buy milk`): the composer is the last content row.
  const start = lastContentRow(contentLines.slice(0, contentEnd));
  return start < 0 ? null : { start, end: start, atBottom: true };
}

function locateComposer({ raw, contentLines }: LiveRegionRows): LiveRegionHit | null {
  const region = locateCodexTurnRegion(raw);
  if (region !== null) {
    const fromRules = locateFromRules(raw, region, contentLines);
    if (fromRules !== null) return fromRules;
    return locateWithOldRows(raw, contentLines, true);
  }
  return locateWithOldRows(raw, contentLines, null);
}

/** The token codex folds a pasted text into, at the head of a row. */
const CODEX_PASTE_TOKEN_HEAD = /^\s*\[Pasted Content \d+ chars?\]/;

const FOOTER_ROW_TESTS: CodexFooterRowTests = {
  isStatusBar: isCodexStatusBar,
  endsInYesNo: text => matchYesNoSpellings(text).length > 0,
  startsWithPaste: text => CODEX_PASTE_TOKEN_HEAD.test(text),
};

/**
 * The footer in `contentLines`, counted from the bottom like the rules in
 * {@link locateFromRules}. The row's text must be the same in both: `contentLines`
 * may have been cut below the footer, and the count then lands on another row.
 */
function locateFooter({ raw, contentLines }: LiveRegionRows): LiveRegionFooter | null {
  const rawLines = raw.split('\n');
  const footer = findCodexFooterEnd(rawLines, FOOTER_ROW_TESTS);
  if (footer === null) return null;
  const endRow = contentLines.length - contentRowCountFrom(rawLines, footer.row);
  if (stripAnsi(rawLines[footer.row]).trim() !== contentLines[endRow]?.trim()) return null;
  return { endRow, decided: footer.decided };
}

export const CODEX_LIVE_REGION: LiveRegionSpec = {
  composer: {
    locate(rows): LiveRegionHit | null {
      const composer = locateComposer(rows);
      if (composer === null) return null;
      const footer = locateFooter(rows);
      return footer === null ? composer : { ...composer, footer };
    },
  },
  composerHidesDialogs: true,
};
