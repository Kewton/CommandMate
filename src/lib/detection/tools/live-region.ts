/**
 * The live region: "where on this frame does the part the operator can act on
 * begin?" (Issue #3183, `docs/design/3183-live-region-extraction.md`).
 *
 * Before this module every tool answered that question on its own — codex by
 * the bottom-most `›` row (#892) and again by its SGR (#2841), agy by a `>`
 * under the list (#2845 / #2851), Command Code by a footer at the very bottom
 * (#2846), claude by the input box (#2847) — and a fix to one tool reached no
 * other. Here the answer is computed once per frame, by `normalizeFrame`, from
 * each tool's {@link LiveRegionSpec}; the status chain and the Auto-Yes path
 * then apply the SAME two rules to it:
 *
 *  - {@link isQuotedPrompt}: a numbered list, or a yes/no question that is not
 *    under the input box, on a frame whose input box is the bottom of the pane
 *    is conversation text, not a dialog;
 *  - {@link vetoesDialog}: likewise for a tool's own dialog reading.
 *
 * This file holds the shared parts the per-tool declarations are built from and
 * the two rules. It must stay free of the detector modules (`<tool>/detect.ts`)
 * so `normalizeFrame` can use it without an import cycle.
 */

import type { CLIToolType } from '@/lib/cli-tools/types';
import type { PromptDetectionResult } from '../prompt-detector';
import { stripBoxDrawing } from '../shared/strip-box-drawing';
import { matchYesNoSpellings } from '../yes-no-patterns';
import type {
  DialogVerdict,
  LiveRegion,
  LiveRegionHit,
  LiveRegionMarker,
  LiveRegionRows,
  LiveRegionSpec,
} from './types';

/** The whole frame — the reading every rule had before Issue #3183. */
export function wholeFrameRegion(tool: CLIToolType | null, contentLines: readonly string[]): LiveRegion {
  return {
    tool,
    anchor: 'none',
    startRow: 0,
    composerAtBottom: false,
    composerHidesDialogs: false,
    lines: contentLines,
  };
}

/**
 * Locate the live region of one frame from one tool's declaration.
 *
 * The composer wins over the dialog top: a tool that draws its input box is,
 * by every measurement in the design doc §7, not showing a dialog above it.
 */
export function locateLiveRegion(
  spec: LiveRegionSpec | undefined,
  tool: CLIToolType | null,
  rows: LiveRegionRows,
): LiveRegion {
  const { contentLines } = rows;
  if (spec === undefined) return wholeFrameRegion(tool, contentLines);

  const composer = spec.composer.locate(rows);
  if (composer !== null) {
    return {
      tool,
      anchor: 'composer',
      startRow: composer.start,
      composerEndRow: composer.end ?? composer.start,
      ...(composer.footer && { footer: composer.footer }),
      composerAtBottom: composer.atBottom ?? true,
      composerHidesDialogs: spec.composerHidesDialogs,
      lines: contentLines.slice(composer.start),
    };
  }

  const dialog = spec.dialogTop?.locate(rows) ?? null;
  if (dialog !== null) {
    return {
      tool,
      anchor: 'dialog',
      startRow: dialog.start,
      composerAtBottom: false,
      composerHidesDialogs: spec.composerHidesDialogs,
      lines: contentLines.slice(dialog.start),
    };
  }

  return wholeFrameRegion(tool, contentLines);
}

/** The row the operator types on, first row: claude / Command Code / copilot's glyph, or a gutter. */
const COMPOSER_GLYPH_ROW = /^\s*[>❯┃│]/;

/** A row that closes an input box. Text may follow the rule (a side panel). */
const COMPOSER_CLOSING_ROW = /^\s*(?:[─━]{10,}|╹▀)/;

/**
 * Index into `region.lines` of the row that closes the input box (Issue #4921).
 *
 * A marker that measured where its composer ends (agy, codex) has answered
 * already. One whose block runs to the last content row has the status bar in
 * it, so there it is the FIRST rule under the row the operator types on. Never
 * the last one: a rule drawn under a live question would put the question
 * inside the box and hide it. The price is a draft that itself holds a rule
 * with a yes/no row under it, which reads as a confirmation.
 */
function composerClosingRow(region: LiveRegion): number {
  const end = (region.composerEndRow ?? region.startRow) - region.startRow;
  if (end < lastContentRow(region.lines)) return end;
  const glyph = region.lines.findIndex(row => COMPOSER_GLYPH_ROW.test(row));
  const closing = region.lines.findIndex((row, i) => i > glyph && COMPOSER_CLOSING_ROW.test(row));
  return closing < 0 ? end : closing;
}

/**
 * Is one of the five yes/no spellings drawn under the input box, and under the
 * footer of a tool that measured it? (Issue #4921, #4933) A footer can carry any
 * text: codex's ends in the thread's name.
 *
 * Read on the text the generic parser reads (borders stripped), from the top of
 * the region, so a question wrapped across rows matches here as it does there.
 * What counts is the row the spelling itself is on.
 */
function hasYesNoUnderComposer(region: LiveRegion): boolean {
  const footerEnd = (region.footer?.endRow ?? region.startRow) - region.startRow;
  const lastOwnRow = Math.max(composerClosingRow(region), footerEnd);
  const text = region.lines.map(stripBoxDrawing).join('\n');
  return matchYesNoSpellings(text).some(({ match }) => {
    const upToSpelling = text.slice(0, match.index) + match[0].trimEnd();
    return upToSpelling.split('\n').length - 1 > lastOwnRow;
  });
}

/**
 * Is the prompt the generic parser read a quotation? (Issue #3183, #4921)
 *
 * Only ever on a frame whose input box is the bottom of the pane: what was read
 * then sits in the conversation above it — an agent's reply quoting a dialog, or
 * a dialog left in the scrollback — or in the box, being typed.
 *
 * - `multiple_choice`: for a tool whose every answerable screen replaces the
 *   input box ({@link LiveRegion.composerHidesDialogs}). For copilot and the
 *   opencode family a composer at the bottom does not prove that much (their
 *   pickers are drawn over it), and their numbered candidates stay with their
 *   own dialog rules — the Auto-Yes gate, which both enforce, and opencode-v2's
 *   `requireVouchedPrompt`.
 * - `yes_no`: for every tool, unless one is drawn UNDER the box and its footer.
 *   "At the bottom" holds whatever is under the box, and a question there is live —
 *   a shell's, after the tool has died with its box still on the pane.
 *
 * The one rule the status chain (`run-detection.ts`), the Auto-Yes path
 * (`response-checker.ts`'s `detectPromptOnCleanFrame`) and the reading before an
 * answer (`auto-yes-dialog-gate.ts`'s `assessPromptAnswerability`) apply.
 */
export function isQuotedPrompt(region: LiveRegion, prompt: PromptDetectionResult): boolean {
  if (!prompt.isPrompt || !region.composerAtBottom) return false;
  if (prompt.promptData?.type === 'yes_no') return !hasYesNoUnderComposer(region);
  return prompt.promptData?.type === 'multiple_choice' && region.composerHidesDialogs;
}

/**
 * Should a tool's own dialog reading be discarded because the input box is the
 * bottom of the pane? (Issue #3183)
 *
 * Numbered dialogs always are: every tool measured removes its input box while
 * one is up (design doc §7). Arrow-key surfaces are only for tools whose every
 * screen replaces the input box ({@link LiveRegion.composerHidesDialogs}):
 * copilot and opencode draw their pickers OVER a live composer, so there a
 * composer at the bottom says nothing about a `keys` overlay.
 */
export function vetoesDialog(region: LiveRegion, verdict: DialogVerdict | null): boolean {
  if (verdict === null || !region.composerAtBottom) return false;
  return verdict.answerMode === 'numbered' || region.composerHidesDialogs;
}

// ---------------------------------------------------------------------------
// Shared parts the per-tool declarations are built from.
// ---------------------------------------------------------------------------

/**
 * A composer fenced by rules and pinned to the bottom (claude, Command Code,
 * copilot): the tool's own structural finder, which returns the index of the
 * block's first row or -1. The block runs to the last content row (the status
 * bar under the fence is part of it), so it is the bottom by construction.
 */
export function fencedComposer(find: (lines: string[]) => number): LiveRegionMarker {
  return {
    locate({ contentLines }): LiveRegionHit | null {
      const start = find(contentLines as string[]);
      if (start < 0) return null;
      return { start, end: lastContentRow(contentLines), atBottom: true };
    },
  };
}

/**
 * The bottom-most row `isComposerRow` accepts (agy's bare `>`, codex's `›`).
 * `atBottom` decides whether the rows below it still hold something live.
 */
export function bottomMostComposerRow(options: {
  isComposerRow: (row: string) => boolean;
  atBottom: (rows: LiveRegionRows, composerRow: number) => boolean;
}): LiveRegionMarker {
  return {
    locate(rows): LiveRegionHit | null {
      const { contentLines } = rows;
      for (let i = contentLines.length - 1; i >= 0; i--) {
        if (options.isComposerRow(contentLines[i])) {
          return { start: i, end: i, atBottom: options.atBottom(rows, i) };
        }
      }
      return null;
    },
  };
}

/** A dialog top found by a tool's own function over `contentLines` (-1 when absent). */
export function dialogTopFrom(find: (lines: readonly string[]) => number): LiveRegionMarker {
  return {
    locate({ contentLines }): LiveRegionHit | null {
      const start = find(contentLines);
      return start < 0 ? null : { start };
    },
  };
}

/** A numbered option row, cursor glyph optional (`❯ 1. Yes`, `  2. No`, `› 3. …`). */
const OPTION_ONE_ROW_PATTERN = /^\s*(?:[❯›>●]\s*)?1[.)]\s+\S/;

/**
 * The top of a dialog drawn as: rule, title, …, `1.` option, …, footer
 * (claude, Command Code). From the bottom-most footer, up to the first option,
 * up to the nearest rule. Searching from the OPTION rather than the footer is
 * what keeps an AskUserQuestion picker's second, inner rule (between its
 * options and its footer) from being taken for the top.
 */
export function ruleAboveOptionRun(options: {
  footer: (row: string) => boolean;
  rule: RegExp;
  maxRows: number;
}): LiveRegionMarker {
  return dialogTopFrom(lines => {
    let footer = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (options.footer(lines[i])) {
        footer = i;
        break;
      }
    }
    if (footer < 0) return -1;
    const floor = Math.max(0, footer - options.maxRows);
    let optionOne = -1;
    for (let i = footer - 1; i >= floor; i--) {
      if (OPTION_ONE_ROW_PATTERN.test(lines[i])) {
        optionOne = i;
        break;
      }
    }
    if (optionOne < 0) return -1;
    for (let i = optionOne - 1; i >= floor; i--) {
      if (options.rule.test(lines[i].trimEnd())) return i;
    }
    return -1;
  });
}

/** The last non-blank row's index, or -1. */
export function lastContentRow(lines: readonly string[]): number {
  let i = lines.length - 1;
  while (i >= 0 && lines[i].trim() === '') i--;
  return i;
}
