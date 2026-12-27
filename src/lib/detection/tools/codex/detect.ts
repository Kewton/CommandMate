/**
 * Codex CLI's status detector (Issue #1927, 方針書 §4 D2).
 *
 * A verbatim lift of the `cliToolId === 'codex'` blocks (priorities 0.7, 0.75,
 * 0.8, the #1160 staleness guard and 2.7) out of `detectSessionStatus`.
 *
 * codex declares NO `readIdleEvidence`. That is the tool-by-tool rollout of
 * §4 D1 決定 1 (DR2-002), not an oversight: its idle row is the bare `›`
 * composer, and telling an empty composer from one holding residual text needs
 * the two SGR attributes `composer-text.ts` reads, which the ANSI-stripped frame
 * this chain runs on no longer carries. Until that rule is measured and
 * fixtured, codex's `input_prompt` keeps the pre-#1927 reading — which the chain
 * expresses by answering `'positive'` for a tool with no rule.
 */

import {
  detectThinking,
  CODEX_PROMPT_PATTERN,
  CODEX_SELECTION_LIST_PATTERN,
  CODEX_PICKER_FOOTER_PATTERN,
  CODEX_EFFORT_PICKER_FOOTER_PATTERN,
  CODEX_APPROVAL_FOOTER_PATTERN,
  CODEX_PAGER_FOOTER_PATTERN,
  getCodexLifecycleDialog,
  stripBoxDrawing,
  buildDetectPromptOptions,
} from '../../cli-patterns';
import { detectPrompt } from '../../prompt-detector';
import { activePromptVerdict, positiveVerdict, positiveVerdictWithPrompt } from '../verdicts';
import { STATUS_REASON } from '../../status-reason';
import {
  readCodexDialogFrame,
  findCodexBottomGlyphRow,
  reportCodexDialogFooterDrift,
} from './cli-patterns';
import { detectCodexDialog } from './prompt';
import { STATUS_CHECK_LINE_COUNT, liveRegionOf, normalizeFrame, withLiveRegion } from '../frame';
import { findNumberedOptionBlock } from '../dialog-block';
import { CODEX_LIVE_REGION, findCodexContentEnd, findCodexFooterBoundary } from './live-region';
import { CODEX_LIVE_STATUS_ROW_PATTERN } from './patterns';
import { readCodexTurnScreen } from './turn-region';
import { createToolStatusDetector } from '../run-detection';
import { CODEX_VERIFIED_AGAINST } from '../verified-against';
import { THINKING_TAIL_LINE_COUNT } from '@/config/thinking-constants';
import type { PromptDetectionResult } from '../../prompt-detector';
import type { NormalizedFrame, ToolStatusVerdict } from '../types';

function detectCodexPrompt(clean: string): PromptDetectionResult {
  return detectPrompt(stripBoxDrawing(clean), buildDetectPromptOptions('codex'));
}

/** codex-cli build these rules were read off (#1628 / #1829 / #1890; value in ../verified-against, #1929). */
export const VERIFIED_AGAINST = CODEX_VERIFIED_AGAINST;

/**
 * Issue #1160: anchors for the BOTTOM edge of a Codex approval / numbered-choice
 * prompt. Used only by isCodexStalePrompt() to distinguish an ACTIVE prompt (the
 * bottom-most interactive element → waiting) from an already-ANSWERED one lingering
 * in scrollback with Codex processing below it (→ fall through to running detection).
 * Detection-wide Codex patterns live in cli-patterns.ts; these stay local to the guard.
 *
 * CODEX_CONFIRMATION_FOOTER_PATTERN matches the "press number/enter to confirm" footer
 * that closes a numbered prompt. CODEX_NUMBERED_OPTION_PATTERN matches an option line
 * ("1. Yes", optionally prefixed by a ❯/›/● selection indicator). Neither pattern uses
 * /g (keeps .test() stateless) nor nested quantifiers (ReDoS-safe).
 */
const CODEX_CONFIRMATION_FOOTER_PATTERN = /press\s+(?:number|enter)\s+to\s+confirm/i;
const CODEX_NUMBERED_OPTION_PATTERN = /^\s*[❯›●]?\s*\d{1,2}[.)]\s/;

/**
 * Issue #1160: decide whether a Codex prompt that detectPrompt() matched is a stale,
 * already-answered prompt left in the 50-line scan window rather than an active one.
 *
 * Codex keeps the answered "1. Yes / 2. No" block + "press number to confirm" footer in
 * its transcript (it draws on the normal screen, so tmux retains a scrollback for it —
 * TMUX_HISTORY_LIMIT lines deep) instead of repainting it away like Claude,
 * so detectPrompt() keeps matching it and the chain reports `waiting` even
 * after the user answered and Codex resumed — the sidebar status dot then stays orange
 * forever (the reported bug).
 *
 * Position-based guard (mirrors isCodexPromptReady()'s bottom-most-element idea): the
 * prompt is stale when a Codex thinking indicator (• Working / • Ran / …) sits strictly
 * BELOW the bottom-most prompt anchor (footer or numbered option) within the content
 * above the status bar. An UNANSWERED prompt has no running indicator below its block,
 * so this returns false and the caller keeps reporting `waiting` (Auto-Yes unaffected).
 *
 * The bare "›" input-line case ("answered, then › below") is already handled upstream by
 * detectPrompt()'s user-input barrier (prompt-detect-multiple-choice.ts), which returns
 * isPrompt=false before this guard runs, so only the thinking-indicator signal is needed
 * here — keeping the guard conservative against flipping a genuine prompt to running.
 */
export function isCodexStalePrompt(contentLines: readonly string[]): boolean {
  const footerBoundary = findCodexFooterBoundary(contentLines);
  const end = footerBoundary >= 0 ? footerBoundary : contentLines.length;

  let lastPromptIdx = -1;
  let lastThinkingIdx = -1;
  for (let i = 0; i < end; i++) {
    const line = contentLines[i];
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    if (
      CODEX_CONFIRMATION_FOOTER_PATTERN.test(trimmed) ||
      CODEX_NUMBERED_OPTION_PATTERN.test(trimmed)
    ) {
      lastPromptIdx = i;
    }
    // detectThinking('codex', …) requires the "•" activity prefix, so option text that
    // merely contains a word like "Running" cannot be mistaken for a running indicator.
    if (detectThinking('codex', line)) {
      lastThinkingIdx = i;
    }
  }

  return lastPromptIdx >= 0 && lastThinkingIdx > lastPromptIdx;
}

/**
 * Issue #1628: decide whether a Codex frame that matched CODEX_SELECTION_LIST_PATTERN
 * is the agent ASKING FOR APPROVAL rather than the user browsing a menu.
 *
 * Why this exists: Codex renders both with a "Press enter to confirm" footer, so the
 * selection-list branch (added for `/model` in Issue #622) also swallowed every approval
 * request and returned `hasActivePrompt: false`. `isPromptWaiting` is the only
 * blocked-on-a-human signal the current-output payload carries, so `commandmate wait
 * --on-prompt agent` could never raise exit 10 for a Codex worker sitting on
 * "Would you like to run the following command?" — it polled until the timeout while the
 * agent was stopped. Auto-Yes was unaffected because it calls detectPrompt() directly,
 * which parses these frames correctly; only the status-detector layer lost them.
 *
 * Two OR'd signals, both measured against live codex-cli 0.146.0 captures
 * (5 approval frames from one real session + 2 `/model` picker frames):
 *   1. an interrogative question line directly above the options
 *   2. the approval escape verb ("esc to cancel" vs a menu's "esc to go back")
 * Either alone covers every measured approval frame, so a rewording of one does not
 * reopen the bug.
 *
 * Gated on `promptDetection.isPrompt` so a frame detectPrompt() could not parse into
 * options (e.g. the unnumbered "Select a model" list of Issue #619) can never be
 * promoted to an active prompt.
 */
function isCodexApprovalRequest(
  promptDetection: PromptDetectionResult,
  selectionWindow: string,
): boolean {
  if (!promptDetection.isPrompt) return false;
  const question = promptDetection.promptData?.question?.trim() ?? '';
  return question.endsWith('?') || CODEX_APPROVAL_FOOTER_PATTERN.test(selectionWindow);
}

/**
 * Issue #2310: does the RAW frame positively show that its bottom-most `›` row
 * is a dialog's highlighted row rather than the composer?
 *
 * The one question the ANSI-stripped `contentLines` cannot answer, asked in the
 * two places that would otherwise publish `ready` off `CODEX_PROMPT_PATTERN`
 * alone. False only means "not shown to be a dialog" — a stripped capture, a
 * transcript echo and a genuine composer all answer false — so this can withhold
 * an `ready` but never create one.
 */
function isCodexDialogGlyphTail(raw: string): boolean {
  return findCodexBottomGlyphRow(raw)?.kind === 'option';
}

/**
 * Issue #3205: the bottom content row as the idle/running branches read it.
 *
 * A composer holding several lines puts its continuation rows below the `›`
 * row, so `lastRow` is then the composer's last line (`  world`), which is
 * neither the `›` the idle branch looks for nor anything codex is working on —
 * branch C read every such frame as `running`. When the live region's composer
 * ends on `lastRow`, the composer's `›` row is returned instead, so its 2nd and
 * later lines are read as composer text and never as transcript or a working
 * row. Any other frame keeps `lastRow`.
 */
function codexTailRowAboveComposerText(frame: NormalizedFrame, lastRow: number): number {
  const region = liveRegionOf(frame, 'codex');
  if (region.anchor !== 'composer' || region.composerEndRow !== lastRow) return lastRow;
  return region.startRow;
}

export const codexStatusDetector = createToolStatusDetector({
  tool: 'codex',
  verifiedAgainst: VERIFIED_AGAINST,
  // Issue #3183: where the live part of the frame begins (`./live-region.ts`).
  liveRegion: CODEX_LIVE_REGION,

  beforePrompt(frame): ToolStatusVerdict | null {
    const { contentLines } = frame;

    // 0.6. The composer is the pane's bottom → no dialog is open (Issue #2841).
    // Every branch below reads dialog chrome (a pager footer, a lifecycle
    // screen, a "Press enter to confirm" footer, a `›`-selected block) out of
    // rows that can also be conversation text. codex hides the composer while a
    // dialog is up, so a composer at the bottom vetoes all of them at once, and
    // the chain goes on to the prompt / thinking / idle readings it would have
    // reached had the transcript not quoted anything.
    //
    // Issue #3183: "the composer is the bottom" is the live region's
    // `composerAtBottom`, located once by `normalizeFrame` from
    // `CODEX_LIVE_REGION` (the #2841 reading, unchanged).
    if (liveRegionOf(frame, 'codex').composerAtBottom) {
      return null;
    }

    // 0.7. Codex: pager / edit-previous (transcript) mode detection (Issue #1017)
    // Codex's transcript pager renders scroll / edit key-hint footers, e.g.:
    //   "↑/↓ to scroll   pgup/pgdn to page   home/end to jump"
    //   "q to quit   esc/← to edit prev   → to edit next   enter to edit message"
    // together with a scroll-percentage separator ("─ N% ─") in place of the usual
    // "model · N% left · path" status bar. So neither CODEX_SELECTION_LIST_PATTERN
    // (footer is "enter to edit message", not "press enter to confirm/select") nor the
    // status-bar boundary logic below fires, leaving the read-only TerminalDisplay
    // with no way to scroll or escape. Detect the pager footer directly — independent of
    // the "N% left ·" status bar — and surface it as a selection list so NavigationButtons
    // render (isSelectionListActive via SELECTION_LIST_REASONS). Checked ahead of
    // detectPrompt/thinking because the pager has no active y/n prompt and its transcript
    // content must not be misread as one. CODEX_PAGER_FOOTER_PATTERN does not match the
    // genuine "/model" selection footer, so the 0.8 path below is unaffected (no regression).
    if (CODEX_PAGER_FOOTER_PATTERN.test(frame.lastLines)) {
      return positiveVerdictWithPrompt('waiting', STATUS_REASON.CODEX_PAGER, detectCodexPrompt(frame.clean));
    }

    // 0.75. Codex: the hooks review screens (Issue #1829)
    // codex-cli 0.148.0 answers "1. Review hooks" with a two-screen review UI:
    //   screen 2 "Press t to trust all; enter to review hooks; esc to close"
    //   screen 3 "Press t to trust; esc to go back"
    // and 0.166.0 (Issue #4134) rewords them and leaves them open after `t`
    // (`hooks-settled`, see `getCodexLifecycleDialog`).
    // Neither carries a numbered option, a "press enter to confirm" footer, or any
    // thinking indicator, so every branch below falls through to the `running`
    // default -- which is how two live sessions sat parked on screen 3 while the UI
    // and `cmate wait` both reported them as busy. They are the bottom-most
    // interactive element and nothing but a keypress moves them: that is `waiting`.
    // Checked ahead of prompt detection because the transcript rows on screen 2 are
    // ordinary text that must not be read as options.
    const codexLifecycleDialog = getCodexLifecycleDialog(withLiveRegion(frame, 'codex'));
    if (
      codexLifecycleDialog === 'hooks-list' ||
      codexLifecycleDialog === 'hooks-detail' ||
      codexLifecycleDialog === 'hooks-settled'
    ) {
      return positiveVerdictWithPrompt('waiting', STATUS_REASON.CODEX_HOOKS_REVIEW, detectCodexPrompt(frame.clean));
    }

    // 0.8. Codex: selection list detection BEFORE prompt detection (Issue #622)
    // CODEX_SELECTION_LIST_PATTERN matches "press enter to confirm/select" footer.
    // Without this early check, detectPrompt() would detect the numbered
    // options (e.g., "› 1. gpt-5.4") as a multiple_choice prompt, preventing
    // NavigationButtons from being shown. This mirrors the Copilot pattern.
    //
    // The pattern is scoped to the content window immediately above the Codex status
    // bar (mirroring branch 2.7's boundary detection). Matching against the full content
    // would allow stale "Press enter to confirm" text from already-answered approval
    // prompts high in scrollback to falsely trigger NavigationButtons.
    //
    // Issue #1150: the status bar is located via CODEX_STATUS_BAR_PATTERN (version-
    // independent; matches both legacy "N% left ·" and v0.141 "model · path" bars),
    // and since #2818 via CODEX_TRAILED_STATUS_BAR_PATTERN too (0.154+ "· <title>").
    const codexContentEnd = findCodexContentEnd(contentLines) - 1;
    if (codexContentEnd >= 0) {
      const codexSelectionWindow = contentLines
        .slice(Math.max(0, codexContentEnd - STATUS_CHECK_LINE_COUNT + 1), codexContentEnd + 1)
        .join('\n');
      // Issue #2868: codex 0.157's `/model` steps close with `enter select · esc
      // back` and `enter default · s session · esc back`. Only the window's LAST
      // non-blank row is tested against them (never the whole window), so the
      // same words quoted in a transcript do not count.
      const codexLastRow = contentLines[codexContentEnd].trim();
      if (
        CODEX_SELECTION_LIST_PATTERN.test(codexSelectionWindow) ||
        CODEX_PICKER_FOOTER_PATTERN.test(codexLastRow) ||
        CODEX_EFFORT_PICKER_FOOTER_PATTERN.test(codexLastRow)
      ) {
        const codexPromptDetection = detectCodexPrompt(frame.clean);
        // Issue #1628: an approval request wears the same footer as a menu but is the
        // agent blocked on the human, so it must surface as an active prompt (exit 10
        // for `wait`, PromptPanel in the UI) instead of a navigable list. The #1160
        // staleness guard still applies: an ALREADY-ANSWERED approval whose footer is
        // still inside the window, with Codex running below it, is dead scrollback.
        if (
          isCodexApprovalRequest(codexPromptDetection, codexSelectionWindow) &&
          !isCodexStalePrompt(contentLines)
        ) {
          return activePromptVerdict(STATUS_REASON.PROMPT_DETECTED, codexPromptDetection);
        }
        return positiveVerdictWithPrompt('waiting', STATUS_REASON.CODEX_SELECTION_LIST, codexPromptDetection);
      }
    }

    // 0.85. Codex: every OTHER dialog — recognised by structure (Issue #2310)
    //
    // Branch 0.8 above is a footer whitelist, and a dialog codex closes with any
    // other sentence walks straight past it into the two branches that read `^›`
    // as the idle composer (branch B below, and the shared chain's step 3), both
    // of which publish `ready`. Measured on codex-cli 0.153.2 at 200x1000:
    // `/experimental` ends on "Press space to select or enter to save for next
    // conversation" and `/keymap` on "left/right group · enter edit shortcut · …
    // · esc close"; both were reported `ready` while blocked on a keypress, which
    // is what makes Auto-Yes see nothing to answer, the sidebar dot go green and
    // `commandmate wait` close on `scraper_ready` mid-task.
    //
    // So this branch does not read the footer at all — `readCodexDialogFrame`
    // judges the shape: the bottom-most `›` row of the RAW frame carrying a
    // dialog's attributes rather than the composer's, or a `›`-selected numbered
    // block at the foot of the content region (the reading that still answers
    // once ANSI has been stripped). Neither of the two live leaks is numbered,
    // which is why the attribute rule is the primary one.
    //
    // The verdict deliberately mirrors what the chain would have said one step
    // later, so no frame that already resolved changes: a dialog `detectPrompt`
    // can parse is still `PROMPT_DETECTED` with `hasActivePrompt` (step 1's
    // answer — the trust dialog and any reworded approval keep exit 10 for
    // `wait --on-prompt agent`), and everything else is a navigable selection
    // list. The #1160 staleness guard applies as it does in 0.8: an answered
    // block with codex working below it is scrollback, not a dialog — and the
    // glyph rule agrees independently, because the bottom-most `›` on such a
    // frame is the composer codex draws while it works.
    const codexDialogFrame = readCodexDialogFrame(frame.raw, contentLines, findCodexContentEnd(contentLines));
    if (codexDialogFrame && !isCodexStalePrompt(contentLines)) {
      // The footer is not consulted for the verdict; an unrecognised one means
      // codex reworded a screen, which is worth saying out loud exactly once.
      if (!codexDialogFrame.footerRecognised) {
        reportCodexDialogFooterDrift(codexDialogFrame.footer);
      }
      const codexPromptDetection = detectCodexPrompt(frame.clean);
      if (codexPromptDetection.isPrompt) {
        return activePromptVerdict(STATUS_REASON.PROMPT_DETECTED, codexPromptDetection);
      }
      return positiveVerdictWithPrompt('waiting', STATUS_REASON.CODEX_SELECTION_LIST, codexPromptDetection);
    }

    return null;
  },

  isStalePrompt(frame, prompt) {
    const region = liveRegionOf(frame, 'codex');
    if (!region.composerAtBottom) return isCodexStalePrompt(frame.contentLines);
    // Issue #2841: a prompt above the composer is conversation text, not a
    // dialog — the same veto branch 0.6 applies to the status branches.
    // Issue #4933: except a yes/no. `isQuotedPrompt` has already let through only
    // one drawn under the box, and where the footer is proved to end above it, it
    // is live; the #1160 guard reads rows above the box and has no say in it.
    return !(region.footer?.decided === true && prompt.promptData?.type === 'yes_no');
  },

  // §4 D1 決定 4 (Issue #1928). All three inputs are readings this module
  // already performs for its status branches, passed rather than recomputed:
  // the content boundary (0.8 / 2.7), the #1160 staleness guard and the #1829
  // lifecycle screens. `prompt.ts` therefore needs no import from this file.
  detectDialog(frame) {
    // Issue #2841: Auto-Yes and `respond` act on this answer, so it takes the
    // same veto as the status branches — before the lifecycle screens too, whose
    // wording (`Do you trust …`) can be quoted like any other.
    // Issue #3183: the veto itself is applied by `createToolStatusDetector`'s
    // wrapper from the live region, for every tool; this early return only
    // saves the parse.
    if (liveRegionOf(frame, 'codex').composerAtBottom) return null;
    return detectCodexDialog(frame, {
      contentEnd: findCodexContentEnd(frame.contentLines),
      stalePrompt: isCodexStalePrompt(frame.contentLines),
      lifecycleDialog: getCodexLifecycleDialog(withLiveRegion(frame, 'codex')),
    });
  },

  // Issue #4839 PR-3: this branch is kept at priority 1.5, before shared stage
  // 2's five-line window. A working-shaped line in the draft can enter that
  // window; moving this to afterThinking would let stage 2 answer running first
  // and break the confirmed box reading.
  afterPrompt(frame): ToolStatusVerdict | null {
    const reading = readCodexTurnScreen(frame.raw);
    if (reading === null) return null;
    return positiveVerdict(
      reading.status,
      reading.status === 'ready' ? STATUS_REASON.INPUT_PROMPT : STATUS_REASON.THINKING_INDICATOR
    );
  },

  afterThinking(frame): ToolStatusVerdict | null {
    const { contentLines } = frame;
    // 2.7. Codex TUI content area detection (thinking + idle prompt)
    // Codex TUI layout: conversation area (top) | empty padding (~30 lines) | input area + status bar (bottom).
    // Standard windowed checks (last 5/15 lines) only see padding/status bar, missing both:
    // A. Thinking indicators (• Ran, • Planning) in the conversation area → should show spinner
    // B. Idle prompt (›) at the end of the conversation area → should show ready
    // Strategy: find the Codex status bar, extract content above it, then check for thinking/idle.
    const codexFooterBoundary = findCodexFooterBoundary(contentLines);
    if (codexFooterBoundary >= 0) {
      // Find last non-empty content line above footer (skip padding + input area)
      let lastContentIdx = codexFooterBoundary - 1;
      while (lastContentIdx >= 0 && contentLines[lastContentIdx].trim() === '') {
        lastContentIdx--;
      }
      // Issue #3205: a multi-line composer ends on its own `›` row here.
      lastContentIdx = codexTailRowAboveComposerText(frame, lastContentIdx);
      if (lastContentIdx >= 0) {
        // A. Check content area for thinking indicators (wider window than the shared step)
        const codexThinkingWindow = contentLines
          .slice(Math.max(0, lastContentIdx - THINKING_TAIL_LINE_COUNT + 1), lastContentIdx + 1)
          .join('\n');
        // Issue #3337: or the live status row, whatever its bullet and header —
        // codex 0.160.0's `◦ Working (43s • esc to interrupt)` frame reached B.
        if (
          detectThinking('codex', codexThinkingWindow) ||
          CODEX_LIVE_STATUS_ROW_PATTERN.test(codexThinkingWindow)
        ) {
          return positiveVerdict('running', STATUS_REASON.THINKING_INDICATOR);
        }

        // B. Check if the last content line is the idle › prompt.
        // The last non-empty line above the status bar is the current active line.
        // When Codex is idle, this is the › prompt (with optional suggestion text).
        // When processing, this is command output (not ›), so the check naturally fails.
        //
        // The evidence stays `positive` here: codex has no measured idle rule yet
        // (see the module docstring), so DR2-002 keeps its pre-#1927 reading.
        //
        // Issue #2310: `^›` alone does not say "composer". codex draws the same
        // glyph on a dialog's highlighted row, and reading one as the input line
        // is what published `ready` for a session blocked on a keypress. Branch
        // 0.85 already turns those frames back before the chain reaches here, so
        // this is the second reading of the same fact rather than the only one —
        // and it is written as a veto, not a test: only a RAW frame that
        // positively shows a dialog row withholds `ready`, so a capture whose
        // ANSI has been stripped still reports idle exactly as it did before.
        if (
          CODEX_PROMPT_PATTERN.test(contentLines[lastContentIdx].trim()) &&
          !isCodexDialogGlyphTail(frame.raw)
        ) {
          return positiveVerdict('ready', STATUS_REASON.INPUT_PROMPT);
        }

        // C. Fallback: status bar present but neither thinking nor idle › detected.
        // This means Codex is actively processing — command output has pushed the
        // • Ran/• Working indicators beyond the 5-line thinking window.
        // The status bar ("model · N% left · path") is always visible during Codex
        // sessions, and the only idle state (›) was checked in B above.
        return positiveVerdict('running', STATUS_REASON.THINKING_INDICATOR);
      }
    } else {
      // D. Status-bar-independent running detection (Issue #1150, mitigation B).
      // Defense-in-depth for the next Codex CLI status-bar format drift: if the bar
      // can't be located (the exact failure that broke Issue #1150), fall back to the
      // Codex thinking indicator in the wider 15-line footer window — mirroring
      // Claude's interrupt-hint net. Gated so idle frames are unaffected:
      // only fires when the tail is NOT the idle › prompt, so an idle session still
      // falls through to the generic composer check.
      //
      // That gate does not hold when the bar is drawn but not recognised: the tail
      // is then the bar, not the `›`, and a finished turn's `• Ran …` record in the
      // 15-row window reads as running. That is how 0.154's titled bar misread
      // idle sessions until #2818 taught findCodexFooterBoundary its shape — the
      // cost of this net whenever codex redraws the bar again.
      let codexTailIdx = contentLines.length - 1;
      while (codexTailIdx >= 0 && contentLines[codexTailIdx].trim() === '') {
        codexTailIdx--;
      }
      // Issue #3205: as in 2.7, a multi-line composer is read from its `›` row.
      codexTailIdx = codexTailRowAboveComposerText(frame, codexTailIdx);
      const codexTailIsIdlePrompt =
        codexTailIdx >= 0 &&
        CODEX_PROMPT_PATTERN.test(contentLines[codexTailIdx].trim()) &&
        !isCodexDialogGlyphTail(frame.raw);
      if (
        !codexTailIsIdlePrompt &&
        (detectThinking('codex', frame.lastLines) ||
          CODEX_LIVE_STATUS_ROW_PATTERN.test(frame.lastLines))
      ) {
        return positiveVerdict('running', STATUS_REASON.THINKING_INDICATOR);
      }
    }

    return null;
  },
});

/**
 * Issue #3062: is this frame codex's `/model` picker (either stage)?
 *
 * Auto-Yes must not answer it: the digit is an immediate decision, so the
 * poller would pick the model and the reasoning effort for the operator. It is
 * judged by the picker's own footer row (`enter select · esc back`, `enter
 * default · s session · esc back`) rather than by `detectDialog`'s `picker`
 * kind, which also covers the hooks list/detail screens whose Auto-Yes
 * behaviour is unchanged. The footer must sit under the option block of a frame
 * `detectDialog` vouches for, so the same words quoted in a reply do not count.
 * `/prompt-response` does not call this and keeps accepting an answer.
 *
 * @param cleanOutput - The capture Auto-Yes judged (ANSI and box drawing
 *   stripped), or the frame the poller normalised once for the tick (Issue #3183)
 */
export function isCodexModelPickerFrame(cleanOutput: string | NormalizedFrame): boolean {
  const frame = typeof cleanOutput === 'string'
    ? normalizeFrame(cleanOutput, 'codex')
    : withLiveRegion(cleanOutput, 'codex');
  if (!codexStatusDetector.detectDialog(frame)) return false;
  const contentEnd = findCodexContentEnd(frame.contentLines);
  const block = findNumberedOptionBlock(stripBoxDrawing(frame.clean).split('\n'), contentEnd);
  return (
    block !== null &&
    (CODEX_PICKER_FOOTER_PATTERN.test(block.footer) ||
      CODEX_EFFORT_PICKER_FOOTER_PATTERN.test(block.footer))
  );
}
