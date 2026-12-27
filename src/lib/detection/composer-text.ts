/**
 * Composer (TUI input line) text extraction — Issue #1879.
 *
 * Answers one question about a captured pane: **is there text the user owns
 * sitting unsent in the CLI's input box, and what is it?** The Web UI cannot
 * type into the read-only terminal, so an agent that pre-fills the composer with
 * a recommended command (or a human who walked away mid-sentence) leaves text
 * that can only be executed by copy-pasting it into the message box. #1879
 * surfaces it with a one-click Enter / Clear bar; this module is the half that
 * decides what — if anything — that bar is allowed to show.
 *
 * ## Why this reads the RAW capture, before `stripAnsi`
 *
 * Claude Code v2.1 draws a **dim** (`ESC[2m`) suggestion into an *empty*
 * composer — a rotating hint (`Try "how do I log an error?"`) or a guess from
 * past input. After `stripAnsi` it is byte-for-byte indistinguishable from text
 * the user actually typed:
 *
 * ```text
 * ❯ echo PREFILLED/clear      ← ANSI-stripped. The composer is EMPTY.
 * ```
 *
 * With the attributes kept it is not ambiguous at all (measured live, pane
 * 200x1000, Claude Code v2.1.238 — see the fixtures under
 * `tests/unit/lib/detection/fixtures/claude-live-1879/`):
 *
 * ```text
 * ESC[39m❯<NBSP>ESC[2mTry "how do I log an error?"ESC[0m   ← dim  → ghost, composer empty
 * ESC[39m❯<NBSP>echo PREFILLED                             ← plain → real residual
 * ESC[39m❯<NBSP>ESC[38;5;153m/costESC[39m                  ← colored, not dim → real residual
 * ```
 *
 * Publishing a ghost as composer content would produce a bar whose Clear button
 * visibly does nothing (`C-u` does not remove what was never in the buffer) and
 * whose Enter button claims to run a command that does not exist. So the rule
 * is: **a character counts as composer content only when it is not dim.**
 *
 * `capturePane` already captures with `-e` (`src/lib/tmux/tmux.ts`), so the
 * attributes are present in every frame the poller and the WebSocket push
 * already fetch. The alternative discriminator measured in #1878 —
 * `tmux display-message -p '#{cursor_x}'`, where `cursor_x === 2` means the
 * buffer is empty — is equally reliable but costs one extra tmux round-trip per
 * poll tick per session, and cannot be applied to a frame after the fact (the
 * WebSocket push, `commandmate capture --json`, and every fixture-based test all
 * carry the frame and nothing else). SGR won on both counts.
 *
 * ## Scope: claude and codex, one measured layout at a time
 *
 * Every supported CLI draws a different input box, so each one has to be
 * measured before it is read; {@link extractComposerText} reports
 * `unsupported_tool` for the rest, and no unmeasured tool can publish a
 * placeholder as if it were the user's unsent text.
 *
 * codex was added in Issue #1890, because the pre-send clear that #1880 built
 * on top of this module is gated on the same reach and so was silently
 * claude-only: a codex composer with residual text still spliced that residual
 * into the next message. Its layout had no box at all (newer versions
 * draw a rule above and below, {@link findCodexRuleClosingRow}) — the composer is a
 * bottom-pinned run of rows introduced by `›` (U+203A), with the model/cwd
 * footer or a completion popup below it — so it is located by
 * {@link findCodexInputBox} rather than by claude's separator walk, which finds
 * no closing separator on a codex frame.
 *
 * codex paints its own dim placeholder into an EMPTY composer, exactly as
 * claude does (`Ask Codex to do anything`, `Use /skills to list available
 * skills`, `Find and fix a bug in @filename`), so the dim rule carries over
 * unchanged. What does NOT carry over is the glyph: codex reuses `›` at column 0
 * for two other things, and reading either as the composer is the expensive
 * mistake (#1880's clear would then hammer `C-e`+`C-u` into a dialog and finally
 * refuse to send at all). Measured live on codex-cli 0.148.0, pane 200x1000 —
 * fixtures under `tests/unit/lib/detection/fixtures/codex-live-1890/`:
 *
 * ```text
 * ESC[1m›ESC[0m ESC[2mAsk Codex to do anythingESC[0m   ← composer, dim  → ghost
 * ESC[1m›ESC[0m echo PREFILLED                         ← composer, plain → content
 * ESC[1;2m› ESC[0mCreate a file scripts/greet.sh       ← the transcript echo of a
 *                                                        SENT message: DIM glyph
 * ESC[1mESC[38;5;6m› 1. Yes, proceed (y)ESC[0m         ← a dialog's selected
 *                                                        option: BOLD text
 * ```
 *
 * So a codex row is the composer only when its `›` is not dim (that rules out
 * the transcript echo) and the text after it is not bold (that rules out the
 * highlighted option of an approval dialog, the model picker, and the hooks
 * review screen — on all of which the composer is genuinely off-screen and
 * `no_composer` is the honest answer). Both are read from the same SGR scan the
 * dim rule already needs; `tmux display-message -p '#{cursor_x}'` corroborates
 * every fixture (2 = empty buffer) but is not used, for the same reason as on
 * claude — it cannot be applied to a frame after the fact.
 *
 * This module is a leaf: it imports `./ansi` (itself dependency-free) and
 * nothing else, so the browser bundle can run the exact same extraction the
 * server does. That is deliberate — `useTerminalPanePolling` derives the
 * composer text client-side from the frame it already has, which keeps the
 * WebSocket push path and the HTTP poll path from disagreeing.
 *
 * That is also why the "a dialog below the composer means no composer" rule
 * (Issue #3927, {@link codexDialogBelow}) lives here rather than next to the
 * clear in `session/composer-clear.ts`: the clear, the published
 * `composerText` and the browser's own reading all go through
 * {@link extractLiveComposerText}, and `tools/codex/cli-patterns.ts`, whose
 * `readCodexGlyphRowKind` the rule was first written on, imports the logger.
 */

import { stripAnsi } from './ansi';

/**
 * What the composer region of a captured frame turned out to hold.
 *
 * The four states the #1879 acceptance criteria require to be distinguishable
 * are `content` / `ghost` / `empty` / `unsupported_tool`; `no_composer` is the
 * fifth, honest answer for a frame whose input box is not on screen at all (a
 * full-screen dialog, a pager, a session that just started).
 */
export type ComposerTextState =
  /** Real, non-dim text is sitting in the input box. `text` is it. */
  | 'content'
  /** The input box holds only dim decoration (suggestion / placeholder). */
  | 'ghost'
  /** The input box is on screen and holds nothing. */
  | 'empty'
  /** This CLI's composer layout has not been measured (see SUPPORTED_COMPOSER_TOOLS). */
  | 'unsupported_tool'
  /** No input box could be located in this frame. */
  | 'no_composer';

export interface ComposerTextResult {
  /** The user's unsent text, or `''` for every state other than `content`. */
  text: string;
  /** Why {@link text} is what it is. See {@link ComposerTextState}. */
  state: ComposerTextState;
}

/**
 * Upper bound on the published composer text.
 *
 * The composer can hold a pasted document, and this value rides on every poll
 * tick and every WebSocket frame. Cutting it costs nothing that matters: the bar
 * shows an excerpt to identify what is about to run, and the Enter it sends
 * executes the buffer itself, not this string.
 */
export const COMPOSER_TEXT_MAX_CHARS = 2000;

/** How far above the last row the input box's closing separator may sit. */
const CLAUDE_STATUS_BAR_MAX_ROWS = 4;

/** How many rows the input box may span before the block stops looking like the footer. */
const CLAUDE_INPUT_BOX_MAX_ROWS = 40;

/** Claude's input-box prompt glyph: legacy `>` and current `❯` (U+276F). */
const CLAUDE_PROMPT_GLYPH = /^[>❯]/;

/**
 * The rows of Claude Code's bottom-pinned input box within a captured pane.
 *
 * Located structurally (closing separator → opening separator → prompt glyph)
 * rather than by matching hint text, because the hint strings are Claude Code's
 * to change — the reasoning is spelled out on `findClaudeChromeStart`, which is
 * this function's original caller and now its only other one.
 */
export interface ClaudeInputBox {
  /** Index of the `────` row above the input box. */
  openingSeparator: number;
  /** Index of the `────` row below the input box. */
  closingSeparator: number;
}

/**
 * Locate Claude Code's input box in a captured pane.
 *
 * Extracted verbatim from `findClaudeChromeStart` (Issue #1289) so the footer
 * trimmer and the composer reader cannot drift apart about where the box is;
 * that function now delegates here.
 *
 * @param lines - Captured pane lines, ANSI-bearing or not; trailing blank rows are tolerated
 * @returns The two separator indices, or null when no input box is present
 */
export function findClaudeInputBox(lines: string[]): ClaudeInputBox | null {
  const isSeparator = (line: string): boolean => /^─{10,}$/.test(stripAnsi(line).trimEnd());

  // Callers pass both trimmed panes and raw captures padded with blank rows.
  let lastRow = lines.length - 1;
  while (lastRow >= 0 && lines[lastRow].trim() === '') lastRow--;
  if (lastRow < 0) return null;

  // The input box's closing separator sits just above the status bar.
  let closingSeparator = -1;
  for (let i = lastRow; i >= Math.max(0, lastRow - CLAUDE_STATUS_BAR_MAX_ROWS); i--) {
    if (isSeparator(lines[i])) {
      closingSeparator = i;
      break;
    }
  }
  if (closingSeparator < 0) return null;

  // Walk up over the input box to the opening separator.
  let openingSeparator = -1;
  for (let i = closingSeparator - 1; i >= Math.max(0, closingSeparator - CLAUDE_INPUT_BOX_MAX_ROWS); i--) {
    if (isSeparator(lines[i])) {
      openingSeparator = i;
      break;
    }
  }
  if (openingSeparator < 0) return null;

  // Confirm the rows between the separators really are the input box rather than
  // a reply that happens to be fenced by two horizontal rules.
  if (!CLAUDE_PROMPT_GLYPH.test(stripAnsi(lines[openingSeparator + 1] ?? ''))) return null;

  return { openingSeparator, closingSeparator };
}

/** Codex's input-box prompt glyph, `\u203A`. */
const CODEX_PROMPT_GLYPH = '\u203A';

/** {@link CODEX_PROMPT_GLYPH} in the form {@link stripGutter} matches with. */
const CODEX_PROMPT_GLYPH_PATTERN = /^\u203A/;

/**
 * How many bottom blocks of a codex frame may be searched for the composer.
 *
 * codex separates every screen region with a blank row, so the frame's tail is a
 * short stack of blank-row-delimited blocks. Measured live (0.148.0, 200x1000):
 * the composer is the 2nd block from the bottom when the model/cwd footer is
 * below it (idle, generating, multi-row residual) and when a slash-completion
 * popup has replaced that footer, and the 3rd when an `@`-mention popup adds its
 * own hint row. Four is that worst case plus one.
 *
 * It is a bound, not a convenience. Without it the walk would keep climbing past
 * a full-screen dialog into the scrollback, where a composer row from BEFORE the
 * dialog opened is still rendered (see
 * `fixtures/codex-live-1671/turn-running-command.txt`, which carries one 28 rows
 * up) — and reporting that stale row as the live composer is how a clear ends up
 * firing `C-e`+`C-u` at a dialog.
 */
const CODEX_TRAILING_BLOCK_SCAN = 4;

/** How many rows a codex composer may span before the reader stops following it. */
const CODEX_INPUT_BOX_MAX_ROWS = 40;

/** The rows of codex's bottom-pinned composer within a captured pane. */
export interface CodexInputBox {
  /** Index of the `\u203A` row. */
  firstRow: number;
  /** Index of the composer's last row (inclusive). */
  lastRow: number;
}

/** Whether a raw pane row renders as blank (ANSI-only rows count as blank). */
function isBlankRow(line: string | undefined): boolean {
  return line === undefined || stripAnsi(line).trim() === '';
}

/**
 * A horizontal rule codex draws above and below its composer: `\u2500` only,
 * from column 0, eight or more. The colour follows the theme, so none is named here; the two
 * edges of one composer are compared with each other ({@link isCodexRulePair}).
 */
const CODEX_RULE = /^\u2500{8,}$/;

/** How many footer rows may sit under the composer's closing rule (two measured, plus one). */
const CODEX_RULE_FOOTER_MAX_ROWS = 3;

/** One key hint of codex's footer, whole: a key of up to 12 code points without a blank, then what it does. */
const CODEX_FOOTER_HINT = /^\S{1,12} (?:for agents|for shortcuts|to interrupt|twice to interrupt|to queue|to queue message)$/u;

/** The escape sequences `capture-pane -e` writes: an SGR, or an OSC (a hyperlink) with its end. */
const CAPTURE_ESCAPES = /\x1b(?:\[([\d;:]*)m|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** Whether a raw pane row is one of the rules around codex's composer (Issue #4837). */
export function isCodexRuleRow(line: string | undefined): boolean {
  return line !== undefined && CODEX_RULE.test(stripAnsi(line).trimEnd());
}

/**
 * The row to scan from for the attributes `row` starts with. `capture-pane -e`
 * carries SGR over line ends, so it is the nearest row above that resets every
 * attribute, whatever came before it, or the top of the capture when there is none.
 */
function attributeScanStart(rows: string[], row: number): number {
  let from = Math.max(row - 1, 0);
  while (from > 0 && !rows[from].includes('\x1b[0m') && !rows[from].includes('\x1b[m')) from--;
  return from;
}

/** How a rule row is drawn: its colour, or `dim`, or null for neither. */
function ruleInk(rows: string[], row: number): string | null {
  const from = attributeScanStart(rows, row);
  const last = scanAttributedChars(rows.slice(from, row + 1).join('\n')).filter((c) => c.ch === '\u2500').at(-1);
  return last?.fg ?? (last?.dim ? 'dim' : null);
}

/**
 * Whether the rules at `opening` and `closing` are the two edges of one composer:
 * same width, same ink. A typed row of `\u2500` has the text's attributes, not the
 * rule's. A rule with neither colour nor dim cannot be told from a typed row, so
 * it is never an edge: on such a theme the composer is read as if the closing rule
 * were missing, and an empty one is refused as it was before Issue #4837.
 */
function isCodexRulePair(rows: string[], opening: number, closing: number): boolean {
  const width = (row: number): number => stripAnsi(rows[row]).trimEnd().length;
  if (width(opening) !== width(closing)) return false;
  const ink = ruleInk(rows, opening);
  return ink !== null && ink === ruleInk(rows, closing);
}

/**
 * Whether every escape sequence of one raw row is whole, and every colour in it
 * (38 / 48 / 58) has all its parts, each 0-255 (Issue #4839). {@link applySgr} takes
 * a colour as it comes; as the proof that a row is a status bar it has to be one.
 */
function hasWholeEscapes(row: string): boolean {
  if (row.replace(CAPTURE_ESCAPES, '').includes('\x1b')) return false;
  for (const [, params] of row.matchAll(CAPTURE_ESCAPES)) {
    const parts = (params ?? '').split(';');
    for (let i = 0; i < parts.length; i++) {
      if (!/^(?:38|48|58)(?::|$)/.test(parts[i])) continue;
      const count = parts[i + 1] === '5' ? 1 : parts[i + 1] === '2' ? 3 : 0;
      const values = parts.slice(i + 2, i + 2 + count);
      if (count === 0 || values.length < count) return false;
      if (!values.every((value) => /^\d{1,3}$/.test(value) && Number(value) <= 255)) return false;
      i += 1 + count;
    }
  }
  return true;
}

/**
 * Whether every row under the closing rule, down to `end`, is codex's own footer
 * (Issue #4839). The row right under the rule has to be a status bar; the ones below
 * it, a status bar or key hints:
 *
 *  - it starts with two blanks and every character but blanks and `\u00B7` has a
 *    colour (a status bar). Dim is not a colour, and neither is the closing rule's
 *    own: `capture-pane -e` carries that one into the rows below until it is reset.
 *    A row of `\u00B7` alone has no coloured character and is not one;
 *  - its whole text is key hints ({@link CODEX_FOOTER_HINT}) joined by ` \u00B7 `.
 *
 * A row whose first drawn character is `\u203A` never is, however it is drawn: a sent
 * message is dim, so {@link isCodexComposerRow} does not stop at it. Nor is anything
 * when an escape sequence in the rows read is not whole ({@link hasWholeEscapes}).
 *
 * The first row is held to more because a draft may be what is under the rule: with an
 * old, empty box left above and nothing of the box in use drawn but its text, that text
 * would read as the old box's footer. Typed text has no colour.
 *
 * Limits: any other text drawn in colour throughout reads as a status bar, a paste token
 * at the head of such a draft included; and a status bar without its colours (the pane
 * lost the focus, colours turned off) is refused.
 */
function isCodexFooterRows(rows: string[], closing: number, end: number): boolean {
  const ink = ruleInk(rows, closing);
  const from = attributeScanStart(rows, closing);
  if (!rows.slice(from, end + 1).every(hasWholeEscapes)) return false;
  // Row by row, each scanned from the attributes the row before it left.
  let state = NO_ATTRIBUTES;
  for (let i = from; i <= end; i++) {
    const chars = scanAttributedChars(`${rows[i]}\n`, state);
    state = chars[chars.length - 1];
    if (i > closing && !isCodexFooterRow(chars.slice(0, -1), ink, i > closing + 1)) return false;
  }
  return true;
}

/** {@link isCodexFooterRows} for one row: `ruleColour` is the closing rule's, `hints` whether key hints will do. */
function isCodexFooterRow(chars: AttributedChar[], ruleColour: string | null, hints: boolean): boolean {
  const text = chars.map((c) => c.ch).join('');
  if (text.trimStart().startsWith(CODEX_PROMPT_GLYPH)) return false;
  if (hints && text.trim().split(' \u00B7 ').every((part) => CODEX_FOOTER_HINT.test(part))) return true;
  const inked = chars.filter((c) => c.ch.trim() !== '' && c.ch !== '\u00B7');
  return text.startsWith('  ') && inked.length > 0 && inked.every((c) => !c.dim && c.fg !== null && c.fg !== ruleColour);
}

/** What the caller's own tables say about the text of one row; this module imports neither. */
export interface CodexFooterRowTests {
  isStatusBar(text: string): boolean;
  endsInYesNo(text: string): boolean;
  /** Whether it begins with the token codex folds a pasted text into: a draft, not a footer. */
  startsWithPaste(text: string): boolean;
}

/** Where the footer under codex's composer ends. */
export interface CodexFooterEnd {
  /** Index of the last raw row that is the composer's or its footer's. */
  row: number;
  /** Whether its colours and shape say that the footer ends there, so that what is below is not codex's. */
  decided: boolean;
}

/** What the footer hangs from. */
interface CodexFooterTop {
  /** The closing rule, or the last row before the footer when no rules are drawn. */
  row: number;
  ruled: boolean;
  ruleColour: string | null;
  /** Whether the composer was told from its look-alikes by its attributes. */
  live: boolean;
}

/** One row under the composer, scanned with the attributes the rows above it left. */
interface CodexFooterRow {
  chars: AttributedChar[];
  text: string;
  /** Its characters but blanks and `\u00B7`: the ones whose colour says whose they are. */
  inked: AttributedChar[];
}

/**
 * The last row of the footer that runs on under codex's composer (Issue #4933).
 *
 * The footer ends in the thread's name, which can be any text, a `(y/n)` too, and
 * can fold over rows; a shell's question can be drawn right under it. Only colour
 * tells the two apart: a folded name goes on in the colour it had, or beside the
 * `\u00B7` it was cut at. Key hints end the walk, because nothing after them is a name.
 *
 * A question that looks like a folded name (coloured, indented by two columns or more,
 * no key hints between, and starting in the colour the row above ends in or with a
 * `\u00B7`) is read as the name. So is one with a ` \u00B7 ` in it right under the rule, where
 * a status bar would be. One that starts in that colour but is no footer row, like the
 * rest of a row tmux cut at column 0, is left out of the footer, whose end is then not decided.
 *
 * @returns null when no end can be given: no composer, a ruled one without its
 *   closing rule, no footer row under one without rules, or a broken escape sequence
 */
export function findCodexFooterEnd(rows: string[], is: CodexFooterRowTests): CodexFooterEnd | null {
  const top = findCodexFooterTop(rows);
  if (top === null) return null;
  const under = codexRowsUnder(rows, top.row);
  const first = under.next().value;
  if (first === null) return null;
  const kind = first === undefined ? 'none' : readFirstFooterRow(first, top, is);
  if (first === undefined || kind === 'none') return top.ruled ? { row: top.row, decided: false } : null;
  if (kind === 'bar') return followCodexFooter(under, first, top);
  return { row: top.row + 1, decided: kind === 'whole' && top.live };
}

function findCodexFooterTop(rows: string[]): CodexFooterTop | null {
  const composer = findCodexLiveComposerRow(rows);
  if (composer < 0) return findUncolouredFooterTop(rows);
  if (!isCodexRuleRow(rows[composer - 1])) {
    let last = composer;
    while (last + 1 < rows.length && !isBlankRow(rows[last + 1])) last++;
    return { row: lastBlankRowAfter(rows, last), ruled: false, ruleColour: null, live: true };
  }
  const closing = rows.findIndex((row, i) => i > composer && isCodexRuleRow(row) && isCodexRulePair(rows, composer - 1, i));
  return closing < 0 ? null : { row: closing, ruled: true, ruleColour: ruleInk(rows, closing), live: true };
}

/**
 * The same where no live composer row is found: the bottom-most `\u203A` row has to do for
 * the composer. A pane whose attributes are gone comes here, and so does a coloured one
 * whose bottom-most `\u203A` row is a dialog's option.
 */
function findUncolouredFooterTop(rows: string[]): CodexFooterTop | null {
  let glyph = rows.length - 1;
  while (glyph >= 0 && !CODEX_PROMPT_GLYPH_PATTERN.test(stripAnsi(rows[glyph]))) glyph--;
  if (glyph < 0) return null;
  const rule = rows.findIndex((row, i) => i > glyph && isCodexRuleRow(row));
  const ruled = rule >= 0;
  return { row: ruled ? rule : lastBlankRowAfter(rows, glyph), ruled, ruleColour: null, live: false };
}

/** The last of the blank rows right after `row`, or `row` itself. */
function lastBlankRowAfter(rows: string[], row: number): number {
  let last = row;
  while (last + 1 < rows.length && isBlankRow(rows[last + 1])) last++;
  return last;
}

/**
 * The rows under `top`, one at a time; null, and no more, at the first broken escape
 * sequence. Lazy, so that one further down than the footer does not count.
 */
function* codexRowsUnder(rows: string[], top: number): Generator<CodexFooterRow | null, undefined> {
  let state = NO_ATTRIBUTES;
  for (let i = attributeScanStart(rows, top); i < rows.length; i++) {
    if (!hasWholeEscapes(rows[i])) {
      yield null;
      return undefined;
    }
    const scanned = scanAttributedChars(`${rows[i]}\n`, state);
    state = scanned[scanned.length - 1];
    if (i <= top) continue;
    const chars = scanned.slice(0, -1);
    yield {
      chars,
      text: chars.map((c) => c.ch).join(''),
      inked: chars.filter((c) => c.ch.trim() !== '' && c.ch !== '\u00B7'),
    };
  }
  return undefined;
}

/**
 * What the row right under the composer is: `none` of the footer; a footer row
 * `alone`, since nothing shows whether the next one belongs to it; the `whole`
 * footer; or a status `bar` that may go on. A row that begins with a paste token is
 * never a bar: it is the draft of a box whose `\u203A` is not drawn.
 */
function readFirstFooterRow(
  row: CodexFooterRow,
  top: CodexFooterTop,
  is: CodexFooterRowTests
): 'none' | 'alone' | 'whole' | 'bar' {
  const { text, inked } = row;
  if (top.ruled && isCodexContextRow(text)) return 'whole';
  if (!isCodexFooterRow(row.chars, top.ruleColour, false)) {
    // Without a colour only the shape is left, and it covers this one row.
    return inked.length > 0 && inked.every((c) => c.fg === null) && is.isStatusBar(text) ? 'alone' : 'none';
  }
  // A coloured question right under the composer: a bar has something before its name.
  if (is.endsInYesNo(text) && !text.includes(' \u00B7 ')) return 'none';
  if (is.startsWithPaste(text)) return 'alone';
  const isBar = top.ruled ? / \u00B7(?: |$)/.test(text.trimEnd()) : is.isStatusBar(text);
  return isBar ? 'bar' : 'alone';
}

/** The one footer row codex draws with its status bar off: key hints, if any, then `NN% context left`. */
function isCodexContextRow(text: string): boolean {
  const left = /\b\d{1,3}% context left$/.exec(text.trim());
  if (left === null) return false;
  const hints = text.trim().slice(0, left.index).trim();
  return hints === '' || hints.split(' \u00B7 ').every((part) => CODEX_FOOTER_HINT.test(part));
}

/** Follow a status bar over the rows it folds onto. The end is decided unless the bar may still go on. */
function followCodexFooter(
  under: Iterable<CodexFooterRow | null>,
  first: CodexFooterRow,
  top: CodexFooterTop
): CodexFooterEnd | null {
  let at = top.row + 1;
  let end = at;
  let last = first;
  let hasBadge = hasCodexBadge(first);
  let open = isCutAtDot(first);
  for (const row of under) {
    if (row === null) return null;
    at++;
    if (row.text.trim() === '\u00B7') {
      open = true;
      continue;
    }
    const joined = open || row.text.trimStart().startsWith('\u00B7');
    const sameColour = continuesColour(last, row);
    const isFooter = isCodexFooterRow(row.chars, top.ruleColour, false);
    if (!isFooter || !(joined || sameColour)) {
      open = joined || sameColour || mayBeBarRow(row, hasBadge);
      break;
    }
    end = at;
    last = row;
    hasBadge ||= hasCodexBadge(row);
    open = isCutAtDot(row);
  }
  return { row: end, decided: top.live && !open };
}

/** Whether the bar was folded right after a separator. */
function isCutAtDot(row: CodexFooterRow): boolean {
  return row.text.trimEnd().endsWith('\u00B7');
}

/** Whether `row` starts in the colour `above`, a footer row, ended in, as folded text does. A blank row does not. */
function continuesColour(above: CodexFooterRow, row: CodexFooterRow): boolean {
  return row.inked.length > 0 && row.inked[0].fg === above.inked[above.inked.length - 1].fg;
}

/** Whether something is drawn at the right edge (`Plan mode`): the row below then starts in a colour of its own. */
function hasCodexBadge(row: CodexFooterRow): boolean {
  return /\S {2,}\S/.test(row.text);
}

/**
 * Whether the row the walk stopped at may still be the bar. Its FIRST character has to
 * be coloured: key hints with a warning have a coloured word further on.
 */
function mayBeBarRow(row: CodexFooterRow, hasBadge: boolean): boolean {
  const startsInColour = row.text.startsWith('  ') && row.inked.length > 0 && row.inked[0].fg !== null;
  return startsInColour && (hasBadge || row.text.includes(' \u00B7 '));
}

/**
 * The rule that closes a codex composer drawn between two rules (Issue #4837).
 *
 * Seen in a server log of codex-cli 0.174.0 and on one idle screen of 0.177.4
 * (2026-12-14, pane 200x1000); which version began it is not known. Both rules of
 * that screen had the same width and colour; other states are not measured. No blank
 * row separates the composer from its footer, so the block reading of
 * {@link findCodexInputBox} found no composer, and the clear read the rule and the
 * footer as unsent text.
 *
 * ```text
 * ESC[38;2;128;128;128m────…────              ← opening rule, the pane's full width
 * ESC[1mESC[39m›ESC[0m ESC[2mAsk Codex to do anythingESC[0m
 * ESC[38;2;128;128;128m────…────              ← closing rule
 *   GPT-6.2-Sol high · ~/…                    ← footer, two rows
 *   ← for agents · ? for shortcuts
 * ```
 *
 * The closing rule is the BOTTOM-MOST rule of the frame's last block, with at
 * most {@link CODEX_RULE_FOOTER_MAX_ROWS} rows under it and no `\u203A` row among
 * them. A pane narrow enough to wrap the status bar has more (0.179.0, 24 and 30
 * columns: four); then, however many, they must all be its footer
 * ({@link isCodexFooterRows}, Issue #4839). Not the first rule under the
 * `\u203A` row: a typed row of `\u2500` would then close the box early and the
 * text under it would read as an empty composer, which the next send splices into
 * (#1880). For the same reason it must pair with the opening rule ({@link isCodexRulePair}), so that a typed row is
 * not taken for either rule, also on a frame where the closing one is not drawn (yet).
 *
 * What the readers below hold to, on a frame with a live `\u203A` row directly under a
 * rule: `empty` / `ghost` is answered only when this function confirms the closing
 * rule AND every row down to it, however many, holds no character that is not dim.
 * Without a confirmed closing rule the frame is read to its end, and one such
 * character anywhere (the rule and the footer included) is `content`. One frame is
 * outside this, read as it was before #4837 (Issue #4840): an older composer left in a
 * block above, over a box whose closing rule is missing, is the one that is read.
 *
 * @param rows - Captured pane lines, ANSI intact, down to the bottom of the frame
 * @param firstRow - Index of the composer's `\u203A` row
 * @param climb - Kept by a caller that asks for several `firstRow`s of one frame: the way up
 *   from the bottom is the same for all of them, and is as long as the footer
 * @returns The closing rule's index, or -1 when the row above `firstRow` is not a
 *   rule or no rule closes the box — the callers then read on to the end of the
 *   frame when the row above is a rule, and as without rules when it is not
 */
export function findCodexRuleClosingRow(
  rows: string[],
  firstRow: number,
  climb: { rule?: number } = {}
): number {
  const opening = rows[firstRow - 1];
  if (!isCodexRuleRow(opening)) return -1;
  climb.rule ??= climbToCodexRule(rows);
  return climb.rule > firstRow && isCodexRulePair(rows, firstRow - 1, climb.rule) ? climb.rule : -1;
}

/**
 * The rule reached from the bottom of the frame over nothing but footer rows,
 * or -1. A blank row, a composer row and the top of the frame end the climb.
 */
function climbToCodexRule(rows: string[]): number {
  let end = rows.length - 1;
  while (end >= 0 && isBlankRow(rows[end])) end--;
  for (let i = end; i >= 0; i--) {
    // `includes` first: the climb may be as long as the frame.
    if (rows[i].includes('\u2500') && isCodexRuleRow(rows[i])) {
      return end - i <= CODEX_RULE_FOOTER_MAX_ROWS || isCodexFooterRows(rows, i, end) ? i : -1;
    }
    if (isBlankRow(rows[i])) return -1;
    if (rows[i].includes(CODEX_PROMPT_GLYPH) && isCodexComposerRow(rows[i])) return -1;
  }
  return -1;
}

/**
 * Whether one raw row is codex's composer line rather than a look-alike.
 *
 * codex puts `\u203A` at column 0 in three different places, and only one of them
 * is the input box. All three are separated by attributes alone, which is why
 * this reads the raw row (measured on codex-cli 0.148.0):
 *
 * | Row | Raw form | Verdict |
 * |---|---|---|
 * | composer | `ESC[1m\u203AESC[0m ` + text | yes |
 * | transcript echo of a SENT message | `ESC[1;2m\u203A ESC[0m` + text | no — glyph is dim |
 * | selected option of a dialog | `ESC[1mESC[38;5;6m\u203A 1. Yes, proceed (y)ESC[0m` | no — text is bold |
 *
 * The two rejections are not symmetric in cost. Missing a real composer costs
 * the #1879 bar and leaves #1880's residual splice in place — the status quo.
 * Accepting a dialog row costs a `C-e`+`C-u` volley into that dialog followed by
 * a refusal to send at all, so both guards are written to fail closed.
 *
 * A bare `\u203A` with nothing after it is accepted: `capture-pane` trims trailing
 * whitespace, so that is what a composer with neither text nor placeholder looks
 * like, and calling it `no_composer` would be a worse answer than `empty`.
 *
 * Exported for the send path (Issue #3906): when {@link findCodexInputBox}'s
 * block bound cannot reach a composer split by many blank rows, the sender
 * still has to tell the real `\u203A` row from these look-alikes.
 */
export function isCodexComposerRow(line: string | undefined): boolean {
  if (line === undefined) return false;
  const chars = scanAttributedChars(line);
  if (chars.length === 0 || chars[0].ch !== CODEX_PROMPT_GLYPH) return false;
  // The transcript echo of a message the user already sent.
  if (chars[0].dim) return false;
  // The gutter is exactly one ASCII space (measured; codex does not pad with NBSP
  // the way claude does). Absent entirely on a trailing-trimmed empty composer.
  if (chars.length > 1 && chars[1].ch !== ' ') return false;
  // A dialog renders its selected option bold; composer text never is.
  const firstText = chars.slice(2).find(c => c.ch !== ' ');
  return firstText === undefined || !firstText.bold;
}

/**
 * Whether a codex `\u203A` row has its gutter space inside the glyph's bold span
 * (Issue #3906).
 *
 * codex also draws the transcript echo of a sent message with a bold glyph that
 * is NOT dim — `ESC[1m\u203A ESC[0m` + text (measured on 0.153.2 and 0.160.0:
 * `tests/fixtures/codex-live-2310/turn-submitted-no-status.txt:36`,
 * `codex-multiline-composer-3205/tc104-raw-pane.txt:20`,
 * `codex-dialogs-0157/approval.txt:24`) — which {@link isCodexComposerRow}
 * accepts. Every measured composer resets right after its glyph
 * (`ESC[1m\u203AESC[0m `), and every echo carries the space in the glyph's span,
 * dim or not. {@link findCodexInputBox} does not need this — it only looks at
 * the frame's last blocks, where the live composer is — but a search that climbs
 * past them into the transcript does.
 */
export function isCodexBoldGutterRow(line: string | undefined): boolean {
  if (line === undefined) return false;
  const chars = scanAttributedChars(line);
  return chars.length > 1 && chars[0].ch === CODEX_PROMPT_GLYPH && chars[1].ch === ' ' && chars[1].bold;
}

/** What a codex `\u203A` row is (Issue #3927; the kinds `readCodexGlyphRowKind` names). */
type CodexGlyphRowKind = 'composer' | 'transcript-echo' | 'option';

/**
 * Classify one raw codex row whose first rendered glyph is `\u203A` (Issue #3927).
 *
 * The same reading as `readCodexGlyphRowKind` in `tools/codex/cli-patterns.ts`,
 * re-stated on this module's SGR scan because that module imports the logger
 * and this one is read by the browser bundle. In order: no attributes at all →
 * null (a stripped capture, where every `\u203A` use reads the same); a dim
 * glyph → the transcript echo; a bold label → a dialog option; a dim label →
 * the composer's placeholder; a coloured glyph whose label is drawn in the
 * same colour → a dialog option (from 0.155.1 the composer's glyph is
 * coloured too, but it resets before its label); anything else → the composer.
 * `tests/unit/lib/detection/composer-text-dialog-below-3927.test.ts` holds the
 * two readings equal over the codex fixtures.
 *
 * @param rawRow - One row of the capture, ANSI intact
 */
function readCodexGlyphRow(rawRow: string): CodexGlyphRowKind | null {
  if (!rawRow.includes('\x1b')) return null;
  const chars = scanAttributedChars(rawRow);
  const glyphIndex = chars.findIndex(c => c.ch.trim() !== '');
  if (glyphIndex < 0 || chars[glyphIndex].ch !== CODEX_PROMPT_GLYPH) return null;
  const glyph = chars[glyphIndex];
  if (glyph.dim) return 'transcript-echo';
  const label = chars.slice(glyphIndex + 1).find(c => c.ch.trim() !== '');
  if (label?.bold) return 'option';
  if (label?.dim) return 'composer';
  if (glyph.fg !== null && label?.fg === glyph.fg) return 'option';
  return 'composer';
}

/**
 * A composer row by every reading: {@link isCodexComposerRow}, and not the
 * bold-not-dim echo ({@link isCodexBoldGutterRow}). The caller has already had
 * {@link readCodexGlyphRow} call it `'composer'`, which also requires ANSI
 * attributes: an attribute-free `\u203A` row (a stripped capture, where a dialog
 * option reads the same as a composer) is never taken (Issue #3906).
 */
function isLiveComposerRow(row: string): boolean {
  return isCodexComposerRow(row) && !isCodexBoldGutterRow(row);
}

/**
 * The live codex composer's `\u203A` row, wherever it is in the frame (Issue #3906).
 *
 * Read from the bottom, in the order `findCodexBottomGlyphRow` reads a frame:
 * a dialog's highlighted option reached before any composer row means the
 * dialog is what the pane shows now, and a composer row above it is one left
 * there from before (codex-live-1671) — so the answer is -1, not that row. The
 * transcript echo of a sent message is skipped, dim ({@link isCodexComposerRow}
 * rejects it) or not ({@link isCodexBoldGutterRow}).
 *
 * Moved here from `session/composer-clear.ts` by Issue #3927, with
 * {@link codexDialogBelow}, so the browser can read the same rule.
 *
 * @param rows - The capture split into rows, ANSI intact
 * @returns The row's index, or -1 when no live composer row is drawn
 */
export function findCodexLiveComposerRow(rows: string[]): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const kind = readCodexGlyphRow(rows[i]);
    if (kind === 'option') return -1;
    if (kind === 'composer' && isLiveComposerRow(rows[i])) return i;
  }
  return -1;
}

/**
 * Whether a dialog, not a composer, is what the pane shows below `row` (Issue #3906).
 *
 * The same bottom-up reading as {@link findCodexLiveComposerRow}, stopped at
 * `row`: a dialog's highlighted option reached first means the composer at
 * `row` — even one {@link findCodexInputBox} located among the frame's last
 * blocks — was left there from before the dialog opened. A live composer row
 * reached first means it was not.
 *
 * @param rows - The capture split into rows, ANSI intact
 * @param row - Index of the composer's `\u203A` row
 */
export function codexDialogBelow(rows: string[], row: number): boolean {
  for (let i = rows.length - 1; i > row; i--) {
    const kind = readCodexGlyphRow(rows[i]);
    if (kind === 'option') return true;
    if (kind === 'composer' && isLiveComposerRow(rows[i])) return false;
  }
  return false;
}

/**
 * Locate codex's composer in a captured pane (Issue #1890).
 *
 * Older versions of codex draw no box, so there is no separator pair to walk: the composer is a
 * run of non-blank rows whose first row is {@link isCodexComposerRow}, sitting
 * near the bottom of the frame under the model/cwd footer or a completion popup.
 * The search therefore walks the frame's trailing blank-row-delimited blocks
 * from the bottom, bounded by {@link CODEX_TRAILING_BLOCK_SCAN}, and takes the
 * first block that opens with a composer row.
 *
 * Continuation rows are the block's remaining rows; codex indents them by the
 * two columns the glyph and its gutter occupy. The block ends where codex's next
 * blank row starts, which also means a composer holding a blank LINE is read
 * only down to it — that truncates the reported text but still reports
 * `content`, so the clear loop and the bar both still do the right thing.
 *
 * Newer versions draw the composer between two rules with the footer directly
 * under them (Issue #4837). That box is looked for first, in the same trailing
 * blocks; asked second, the echo of a sent message above the box would already
 * have been taken for the composer. A frame whose last block has no closing rule
 * gives none: the block reading follows, and a live row directly under a rule above
 * the row it took is the composer instead, read to the end of the frame.
 *
 * @param lines - Captured pane lines, ANSI-bearing; trailing blank rows are tolerated
 * @returns The composer's row span, or null when no composer is on screen
 */
export function findCodexInputBox(lines: string[]): CodexInputBox | null {
  // The bottom-most live row under a rule whose closing rule is not confirmed.
  let unclosed = -1;
  const climb = {};
  let blocks = 0;
  for (let first = lines.length - 1; first > 0; first--) {
    if (isBlankRow(lines[first])) continue;
    if (isBlankRow(lines[first + 1]) && ++blocks > CODEX_TRAILING_BLOCK_SCAN) break;
    if (!isCodexRuledComposerRow(lines, first)) continue;
    const closing = findCodexRuleClosingRow(lines, first, climb);
    if (closing >= 0) return { firstRow: first, lastRow: Math.min(closing - 1, first + CODEX_INPUT_BOX_MAX_ROWS - 1) };
    if (unclosed < 0) unclosed = first;
  }

  // A live row under a rule, above the `\u203A` row taken so far: that one is the
  // composer, and the lower one is text in it. Any ink counts here, because this
  // only ever adds text to the reading.
  const block = findCodexBlockBox(lines);
  for (let first = (block?.firstRow ?? unclosed) - 1; first > 0; first--) {
    if (!isCodexRuledComposerRow(lines, first)) continue;
    const closing = findCodexRuleClosingRow(lines, first, climb);
    let end = closing >= 0 ? closing - 1 : lines.length - 1;
    while (end > first && isBlankRow(lines[end])) end--;
    return { firstRow: first, lastRow: Math.min(end, first + CODEX_INPUT_BOX_MAX_ROWS - 1) };
  }
  return block;
}

/**
 * Whether `row` is a live composer row directly under a rule of any ink. Not a
 * dialog's option, and not a row without attributes: output printed in column 0.
 */
function isCodexRuledComposerRow(lines: string[], row: number): boolean {
  return isCodexRuleRow(lines[row - 1]) && isLiveComposerRow(lines[row]) && readCodexGlyphRow(lines[row]) === 'composer';
}

/** The composer without rules (older versions): the first trailing block that opens with a composer row. */
function findCodexBlockBox(lines: string[]): CodexInputBox | null {
  let row = lines.length - 1;
  while (row >= 0 && isBlankRow(lines[row])) row--;
  if (row < 0) return null;

  for (let block = 0; block < CODEX_TRAILING_BLOCK_SCAN && row >= 0; block++) {
    const blockEnd = row;
    let blockStart = row;
    while (blockStart > 0 && !isBlankRow(lines[blockStart - 1])) blockStart--;

    if (isCodexComposerRow(lines[blockStart])) {
      return {
        firstRow: blockStart,
        lastRow: Math.min(blockEnd, blockStart + CODEX_INPUT_BOX_MAX_ROWS - 1),
      };
    }

    row = blockStart - 1;
    while (row >= 0 && isBlankRow(lines[row])) row--;
  }

  return null;
}

/** One rendered character plus the SGR attributes this module cares about. */
export interface AttributedChar {
  ch: string;
  dim: boolean;
  /**
   * SGR 1. Only codex needs it, and only to tell its composer glyph apart from
   * the identical glyph a dialog puts in front of its highlighted option — see
   * {@link isCodexComposerRow}. Claude's reader ignores it.
   */
  bold: boolean;
  /**
   * The foreground colour as its SGR arguments (`'5;6'`, `'2;255;178;66'`,
   * `'36'`), or null for the default. {@link readCodexGlyphRow} reads it
   * (Issue #3927): a dialog paints its highlighted row's glyph and label in one
   * colour. So do the readers of codex's footer ({@link isCodexFooterRow},
   * {@link findCodexFooterEnd}), which tell its rows by their colours.
   */
  fg: string | null;
  /** SGR 7 / 27: reverse video (Issue #4839 PR-3; only `turn-region.ts` reads it). */
  rev: boolean;
}

/** The running SGR state a row is scanned with. */
export interface SgrState {
  dim: boolean;
  bold: boolean;
  fg: string | null;
  rev: boolean;
}

const NO_ATTRIBUTES: SgrState = { dim: false, bold: false, fg: null, rev: false };

/**
 * Apply one SGR parameter list to the running attribute state.
 *
 * Only `0` (reset), `1` (bold), `2` (faint/dim), `7` (reverse), `22` (normal
 * intensity — which cancels BOTH bold and faint) and `27` (reverse off) move
 * it. The extended-color introducers are
 * consumed explicitly because their *arguments* would otherwise be read as
 * attributes: `ESC[38;5;2m` is "foreground = palette colour 2", and a naive scan
 * would see the `2` and mark the whole rest of the line as a ghost — which is
 * exactly the residual-`/cost` frame measured in #1878 (`ESC[38;5;153m`). The
 * same trap bites bold from the other side on codex, whose footer is coloured
 * `ESC[38;2;246;226;183m`.
 */
function applySgr(params: string, state: SgrState): SgrState {
  const parts = params === '' ? ['0'] : params.split(';');
  let { dim, bold, fg, rev } = state;
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i] === '' ? 0 : Number(parts[i]);
    if (Number.isNaN(code)) continue;
    if (code === 38 || code === 48 || code === 58) {
      const mode = parts[i + 1] === '' || parts[i + 1] === undefined ? -1 : Number(parts[i + 1]);
      // 5 = 256-colour (one argument), 2 = 24-bit RGB (three arguments).
      const argCount = mode === 5 ? 2 : mode === 2 ? 4 : 1;
      if (code === 38) fg = parts.slice(i + 1, i + 1 + argCount).join(';');
      i += argCount;
      continue;
    }
    if (code === 0) { dim = false; bold = false; fg = null; rev = false; }
    else if (code === 22) { dim = false; bold = false; }
    else if (code === 1) bold = true;
    else if (code === 2) dim = true;
    else if (code === 7) rev = true;
    else if (code === 27) rev = false;
    else if (code === 39) fg = null;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) fg = String(code);
  }
  return { dim, bold, fg, rev };
}

/**
 * Split one raw pane row into rendered characters tagged with their dim state.
 *
 * Escape sequences are consumed, never emitted: CSI (`ESC[…letter`) updates the
 * attribute state when it ends in `m` and is otherwise skipped, and OSC
 * (`ESC]…BEL` or `ESC]…ESC\`, which tmux emits for hyperlinks in the status bar)
 * is skipped whole.
 *
 * @param from - The attributes `line` starts with, when a row before it left some
 */
export function scanAttributedChars(line: string, from: SgrState = NO_ATTRIBUTES): AttributedChar[] {
  const out: AttributedChar[] = [];
  let state = from;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch !== '\x1b') {
      out.push({ ch, dim: state.dim, bold: state.bold, fg: state.fg, rev: state.rev });
      i++;
      continue;
    }
    const next = line[i + 1];
    if (next === '[') {
      let j = i + 2;
      while (j < line.length && !/[A-Za-z]/.test(line[j])) j++;
      if (j >= line.length) break; // truncated sequence: nothing renderable follows
      if (line[j] === 'm') state = applySgr(line.slice(i + 2, j), state);
      i = j + 1;
      continue;
    }
    if (next === ']') {
      let j = i + 2;
      while (j < line.length) {
        if (line[j] === '\x07') { j++; break; }
        if (line[j] === '\x1b' && line[j + 1] === '\\') { j += 2; break; }
        j++;
      }
      i = j;
      continue;
    }
    // Any other two-byte escape (charset switch, etc.): drop it.
    i += 2;
  }
  return out;
}

/**
 * Strip the input box's left gutter from one composer row.
 *
 * The first row is `<glyph><separator><text>`. On claude the separator is U+00A0
 * in the live captures (Claude Code pads with a NO-BREAK SPACE, not an ASCII
 * space — measured, and the reason this drops "one whitespace character" rather
 * than matching `' '`); on codex it is an ASCII space. Continuation rows of a
 * multi-line composer are indented by the two columns the glyph and its
 * separator occupy, on both.
 */
function stripGutter(
  chars: AttributedChar[],
  isFirstRow: boolean,
  glyph: RegExp,
): AttributedChar[] {
  if (isFirstRow) {
    const glyphIndex = chars.findIndex(c => glyph.test(c.ch));
    if (glyphIndex < 0) return chars;
    let start = glyphIndex + 1;
    if (start < chars.length && /\s/.test(chars[start].ch)) start++;
    return chars.slice(start);
  }
  let start = 0;
  while (start < 2 && start < chars.length && chars[start].ch === ' ') start++;
  return chars.slice(start);
}

/**
 * The CLIs whose composer layout has been measured and can therefore be read.
 *
 * Membership is the reach of this module, and — through
 * `cli-tools/submit-verified-sender.ts` — the reach of #1880's pre-send clear.
 * Adding an id here without a live 200x1000 capture of its input box, its idle
 * placeholder and its dialogs is how the residual-splice defect gets traded for
 * a data-loss one; see the codex measurement table on
 * {@link isCodexComposerRow}.
 */
export const SUPPORTED_COMPOSER_TOOLS: ReadonlySet<string> = new Set(['claude', 'codex']);

/** Where one CLI's composer sits in a frame, and how its rows are gutter-stripped. */
interface ComposerRegion {
  /** Index of the composer's first row. */
  firstRow: number;
  /** Index of the composer's last row (inclusive). */
  lastRow: number;
  /** Prompt glyph, used to strip the first row's gutter. */
  glyph: RegExp;
}

function locateComposer(lines: string[], cliToolId: string): ComposerRegion | null {
  if (cliToolId === 'claude') {
    const box = findClaudeInputBox(lines);
    if (box === null) return null;
    return {
      firstRow: box.openingSeparator + 1,
      lastRow: box.closingSeparator - 1,
      glyph: CLAUDE_PROMPT_GLYPH,
    };
  }

  const box = findCodexInputBox(lines);
  if (box === null) return null;
  return { firstRow: box.firstRow, lastRow: box.lastRow, glyph: CODEX_PROMPT_GLYPH_PATTERN };
}

/**
 * Read the unsent text out of a captured pane's composer.
 *
 * @param rawCapture - A pane capture **with ANSI attributes intact** (`capture-pane -p -e`).
 *   Passing a `stripAnsi`-ed frame is not an error and will not throw — it will
 *   silently report the CLI's dim placeholder as real content, which is the
 *   defect this function exists to prevent. Tests must use raw fixtures.
 * @param cliToolId - The CLI whose session was captured. Anything outside
 *   {@link SUPPORTED_COMPOSER_TOOLS} short-circuits to `unsupported_tool`.
 */
export function extractComposerText(rawCapture: string, cliToolId: string): ComposerTextResult {
  if (!SUPPORTED_COMPOSER_TOOLS.has(cliToolId)) return { text: '', state: 'unsupported_tool' };

  const lines = rawCapture.split('\n');
  const region = locateComposer(lines, cliToolId);
  if (region === null) return { text: '', state: 'no_composer' };
  const read = readComposerRegion(lines, region);
  // The 40 rows bound the excerpt, not the verdict: rows past them may hold text.
  if (cliToolId === 'codex' && read.state !== 'content' && isCodexRuleRow(lines[region.firstRow - 1])) {
    return readCodexComposerFrom(lines, region.firstRow);
  }
  return read;
}

/**
 * The composer the pane shows NOW — {@link extractComposerText}, less a codex
 * composer that a dialog has opened below (Issue #3927).
 *
 * codex draws on the normal screen, so a composer row from before a dialog
 * opened can still sit among the frame's last blocks, above the dialog's
 * highlighted option. {@link extractComposerText} locates it and reports its
 * old text as `content`; this reports `no_composer`, the answer the clear
 * (`session/composer-clear.ts`) has given that frame since #3906. The two
 * display paths — the published `composerText`
 * (`session/current-output-builder.ts`) and the browser's own reading
 * (`hooks/useTerminalPanePolling.ts`) — read through this, so the unsent bar
 * neither shows text its [Clear] cannot remove nor offers a [Run] whose Enter
 * would land in the dialog.
 *
 * {@link extractComposerText} itself keeps its reading. The sender
 * (`cli-tools/submit-verified-sender.ts`) applies {@link codexDialogBelow} to
 * the box it locates on its own branches, and Auto-Yes's Enter fallback and
 * the send-residue check are left reading the box as before.
 *
 * @param rawCapture - A pane capture with ANSI attributes intact
 * @param cliToolId - The CLI whose session was captured
 */
export function extractLiveComposerText(rawCapture: string, cliToolId: string): ComposerTextResult {
  const read = extractComposerText(rawCapture, cliToolId);
  if (cliToolId !== 'codex' || read.state === 'no_composer' || read.state === 'unsupported_tool') return read;
  const lines = rawCapture.split('\n');
  const box = findCodexInputBox(lines);
  if (box !== null && codexDialogBelow(lines, box.firstRow)) return { text: '', state: 'no_composer' };
  return read;
}

/**
 * Read a codex composer from a known `\u203A` row (Issue #3906).
 *
 * {@link findCodexInputBox} only searches the frame's last four blocks, and
 * takes the composer's own block alone: a body of several paragraphs puts its
 * `\u203A` row higher up, and its text stops at the first blank row. This reads
 * from `firstRow` down to the frame's last block — codex's model / cwd footer —
 * blank rows included, under the same dim rule as {@link extractComposerText}.
 * When the composer's own block is the frame's last block it is read to the end.
 * A composer between two rules is read to its closing rule (Issue #4837).
 *
 * Whether `firstRow` is the live composer — not a row left above a dialog — is
 * the caller's question; this only reads it.
 *
 * @param lines - Captured pane lines, ANSI intact
 * @param firstRow - Index of a row {@link isCodexComposerRow} accepts
 */
export function readCodexComposerFrom(lines: string[], firstRow: number): ComposerTextResult {
  const closing = findCodexRuleClosingRow(lines, firstRow);
  if (closing >= 0) {
    return readComposerRegion(lines, { firstRow, lastRow: closing - 1, glyph: CODEX_PROMPT_GLYPH_PATTERN });
  }
  let end = lines.length - 1;
  while (end >= 0 && isBlankRow(lines[end])) end--;
  let lastBlockStart = end;
  while (lastBlockStart > 0 && !isBlankRow(lines[lastBlockStart - 1])) lastBlockStart--;
  let ownBlockEnd = firstRow;
  while (ownBlockEnd + 1 < lines.length && !isBlankRow(lines[ownBlockEnd + 1])) ownBlockEnd++;
  // A rule above the `\u203A` row with no closing rule found: where the box ends is
  // not known, so nothing below may be left out (a blank row is no boundary here).
  const ruled = isCodexRuleRow(lines[firstRow - 1]);
  const lastRow = !ruled && lastBlockStart > ownBlockEnd ? lastBlockStart - 1 : end;
  return readComposerRegion(lines, { firstRow, lastRow, glyph: CODEX_PROMPT_GLYPH_PATTERN });
}

/** The text of a located composer region, under the dim rule. */
function readComposerRegion(lines: string[], region: ComposerRegion): ComposerTextResult {
  const realRows: string[] = [];
  const renderedRows: string[] = [];
  for (let i = region.firstRow; i <= region.lastRow; i++) {
    const chars = stripGutter(
      scanAttributedChars(lines[i] ?? ''),
      i === region.firstRow,
      region.glyph,
    );
    realRows.push(chars.filter(c => !c.dim).map(c => c.ch).join('').trimEnd());
    renderedRows.push(chars.map(c => c.ch).join('').trimEnd());
  }

  const real = trimTrailingBlankRows(realRows).join('\n');
  if (real.trim() !== '') {
    return { text: real.slice(0, COMPOSER_TEXT_MAX_CHARS), state: 'content' };
  }
  // Nothing survived the dim filter. Whether the box looked occupied decides
  // between "the CLI drew a placeholder there" and "it is genuinely blank" — a
  // distinction the UI never shows, but `capture --json` and the tests do.
  const rendered = trimTrailingBlankRows(renderedRows).join('\n');
  return { text: '', state: rendered.trim() === '' ? 'empty' : 'ghost' };
}

function trimTrailingBlankRows(rows: string[]): string[] {
  let end = rows.length;
  while (end > 0 && rows[end - 1].trim() === '') end--;
  return rows.slice(0, end);
}
