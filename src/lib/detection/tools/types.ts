/**
 * The per-tool status detection contract (Issue #1927, 方針書 §4 D2).
 *
 * Until this Issue, every tool's rules lived as `if (cliToolId === '…')` blocks
 * inside one 1000-line `detectSessionStatus`. The blocks were already per-tool —
 * what was missing was a place to say, per tool, **what counts as evidence**.
 * §4 D1 turns on exactly that distinction ("完了は肯定的証拠でのみ宣言する"), and
 * a rule that cannot be named per tool cannot be rolled out per tool either
 * (DR2-002 requires exactly that: one tool at a time, each with its own measured
 * rule and its own fixtures).
 *
 * So a {@link ToolStatusDetector} owns four things for one CLI:
 *
 *  1. the branches that must run **before** the shared prompt detection
 *     ({@link ToolDetectorSpec.beforePrompt}) — a picker or a pager whose body
 *     the generic parser would misread as a numbered dialog;
 *  2. the branches that run **after** it ({@link ToolDetectorSpec.afterPrompt} /
 *     {@link ToolDetectorSpec.afterThinking}) — the tool's own running and
 *     completion markers;
 *  3. {@link ToolDetectorSpec.readIdleEvidence} — the D1 rule: does this frame
 *     carry POSITIVE evidence that the turn is not running, or is the `ready`
 *     it is about to publish only "nothing looked busy"?
 *  4. {@link ToolStatusDetector.detectDialog} — the seam Auto-Yes will read
 *     (D1 決定 4). Declared here and answered `null` by every tool: the per-tool
 *     dialog rules and the `response-checker` wiring are **Issue #1928**, and
 *     landing them here would leave that Issue with nothing to do.
 *
 * `verifiedAgainst` is not decoration. Every rule in a tool module was read off
 * a capture of one specific version at one specific pane geometry; recording
 * which one is what lets a later reader tell "this rule is wrong" from "this
 * rule was right for 1.0.80".
 */

import type { CLIToolType } from '@/lib/cli-tools/types';
import type { PromptDetectionResult } from '../prompt-detector';
import type { SessionStatus, StatusConfidence } from '../status-detector';
import type { StatusEvidence } from '@/lib/session/status-evidence';
import type { SubmitMode } from '@/types/models';

/**
 * One captured frame, normalised once and shared by every branch.
 *
 * Built by {@link normalizeFrame}. Every field is a projection of `raw`, kept
 * together so the chain cannot end up with two different ideas of where the
 * content ends — the bug class §4 D2 is written against.
 */
export interface NormalizedFrame {
  /** The capture exactly as it arrived, ANSI intact. SGR-dependent rules need it. */
  readonly raw: string;
  /** `raw` with ANSI stripped and blank runs compacted (`normalizeTuiFrameForDetection`). */
  readonly clean: string;
  /** `clean` split on newlines, trailing blank padding INCLUDED. */
  readonly lines: readonly string[];
  /** {@link lines} with the trailing blank padding removed. */
  readonly contentLines: readonly string[];
  /** The last `STATUS_CHECK_LINE_COUNT` content lines, joined. */
  readonly lastLines: string;
  /** The last `THINKING_TAIL_LINE_COUNT` content lines, joined. */
  readonly thinkingLines: string;
  /**
   * The part of the frame the operator can act on right now (Issue #3183).
   *
   * Located once, by {@link normalizeFrame}, from the tool's
   * {@link LiveRegionSpec}. A frame normalised without a tool carries the whole
   * frame (`anchor: 'none'`), which is the reading every rule had before.
   */
  readonly liveRegion: LiveRegion;
}

/**
 * What a {@link LiveRegion} was anchored on (Issue #3183).
 *
 * - `'composer'` — the tool's input box is on screen; the region starts at it.
 * - `'dialog'` — no input box, but the tool's own dialog frame was found; the
 *   region starts at the dialog's top.
 * - `'none'` — neither was found (or no tool was named): the whole frame.
 */
export type LiveRegionAnchor = 'composer' | 'dialog' | 'none';

/**
 * "Where on this frame does the part the operator can act on begin?"
 * (Issue #3183).
 *
 * Every quoted-dialog bug of 2026-09 (#2774 / #2776 / #2841 / #2845 / #2846 /
 * #2847 / #2851 / #2991) was one tool answering this question on its own, and
 * a fix to one tool did not reach the next. The answer now lives on the frame,
 * computed once, so the status chain and Auto-Yes read the same rows.
 *
 * Indices are into {@link NormalizedFrame.contentLines}: every tool rule
 * already reads that array, and keeping one coordinate system is what lets a
 * rule compare "where my footer is" with "where the composer is".
 */
export interface LiveRegion {
  /** The tool the region was located for, or null when none was named. */
  readonly tool: CLIToolType | null;
  readonly anchor: LiveRegionAnchor;
  /** Index into `contentLines` where the region begins (0 for `'none'`). */
  readonly startRow: number;
  /** For `'composer'`: the last row of the input box block. */
  readonly composerEndRow?: number;
  /** For `'composer'`: the tool's own rows under the input box, when it measured them. */
  readonly footer?: LiveRegionFooter;
  /**
   * True when the input box is the bottom of the pane: nothing an operator
   * could answer is drawn below it. Every tool hides (or replaces) its input
   * box while one of its numbered dialogs is open, so a numbered list or
   * dialog wording on such a frame is conversation text — a quotation.
   */
  readonly composerAtBottom: boolean;
  /**
   * {@link LiveRegionSpec.composerHidesDialogs} of the tool the region was
   * located for (false when none was named), carried so the shared rules need
   * no lookup back into the declaration table.
   */
  readonly composerHidesDialogs: boolean;
  /** `contentLines` from {@link startRow} on. */
  readonly lines: readonly string[];
}

/** The footer a tool draws under its input box (Issue #4933). */
export interface LiveRegionFooter {
  /** Index into `contentLines` of the last row that is the box's or its footer's. */
  readonly endRow: number;
  /**
   * Whether the tool judged, from the colours and the shape of the rows, that the
   * footer ends there. When it did not, a row below may still be the tool's own, so
   * it is no evidence that something is asked.
   */
  readonly decided: boolean;
}

/** What a {@link LiveRegionMarker} found. Indices are into `contentLines`. */
export interface LiveRegionHit {
  readonly start: number;
  readonly end?: number;
  /** Composer markers only; see {@link LiveRegion.footer}. */
  readonly footer?: LiveRegionFooter;
  /** Composer markers only; see {@link LiveRegion.composerAtBottom}. */
  readonly atBottom?: boolean;
}

/** The rows a marker may read: the same frame in its two spellings. */
export interface LiveRegionRows {
  /** The capture exactly as it arrived (ANSI intact), for SGR-reading markers. */
  readonly raw: string;
  /** {@link NormalizedFrame.contentLines}. */
  readonly contentLines: readonly string[];
}

/** One "the live part starts here" sign, built from `tools/live-region.ts`'s parts. */
export interface LiveRegionMarker {
  locate(rows: LiveRegionRows): LiveRegionHit | null;
}

/**
 * A tool's declaration of where its live region begins (Issue #3183).
 *
 * Declaration only: each tool module builds these from the shared parts in
 * `tools/live-region.ts`, and the measured fixture for every marker is listed
 * in `docs/design/3183-live-region-extraction.md` §7.
 */
export interface LiveRegionSpec {
  /** The input box. Required. */
  readonly composer: LiveRegionMarker;
  /** The top of the tool's dialog frame, tried when there is no input box. */
  readonly dialogTop?: LiveRegionMarker;
  /**
   * Whether EVERY screen of this tool that takes an answer (pickers included)
   * replaces or pushes away the input box, so that an input box at the bottom
   * of the pane proves nothing is open. True for claude / codex / antigravity /
   * command-code. False for copilot and the opencode family, whose pickers and
   * overlays are drawn over a live composer: there a composer at the bottom
   * vetoes only a NUMBERED dialog reading, and a numbered list in the reply is
   * left to the tool's own dialog rules (the Auto-Yes gate, `requireVouchedPrompt`).
   */
  readonly composerHidesDialogs: boolean;
}

/** Which build of which CLI a tool module's rules were measured against. */
export interface DetectorProvenance {
  /** The CLI version string, as its own `--version` prints it. */
  readonly version: string;
  /** ISO date the frames were captured. */
  readonly capturedAt: string;
  /** Pane geometry the frames were captured at, e.g. `200x1000`. */
  readonly paneGeometry: string;
}

/**
 * What a tool branch concluded about a frame.
 *
 * `evidence` is the field this whole refactor exists for: it says whether
 * `status` rests on something the detector positively recognised, or on the
 * absence of a negative (§4 D1 決定 2).
 */
export interface ToolStatusVerdict {
  status: SessionStatus;
  confidence: StatusConfidence;
  reason: string;
  hasActivePrompt: boolean;
  evidence: StatusEvidence;
  /**
   * The prompt detection this branch performed itself.
   *
   * Set only by `beforePrompt` branches, which run before the shared pass and
   * therefore have to do their own. Omitted everywhere else, where the shared
   * result is already the right answer.
   */
  promptDetection?: PromptDetectionResult;
}

/**
 * How a positively recognised dialog takes its answer (Issue #1928).
 *
 * The distinction is a measurement about the tool's own rendering, not a
 * preference, and Auto-Yes cannot be gated without it:
 *
 *  - `'numbered'` — the dialog is driven by typing an option number (or `y`),
 *    which is what {@link resolveAutoAnswer} produces and what
 *    `sendPromptAnswer` sends for codex / gemini / copilot, and what it
 *    *navigates to* for claude / antigravity.
 *  - `'keys'` — the dialog is driven by arrow keys and Enter, and a typed
 *    number does something else entirely. opencode 1.18's permission strip is
 *    the measured case: the `1` is swallowed by the button row and the Enter
 *    after it confirms whatever is highlighted, so asking to REJECT would
 *    APPROVE (Issue #1893 / #1896). Auto-Yes must never answer one of these;
 *    the human drives it through NavigationButtons.
 */
export type DialogAnswerMode = 'numbered' | 'keys';

/**
 * A dialog a tool positively recognised — the seam Issue #1927 declared and
 * Issue #1928 fills.
 *
 * Deliberately narrow: `kind` names the dialog family, `options` carries the
 * replies the dialog draws, and {@link answerMode} says whether those replies
 * can be sent as text at all. That triple is what `respond` and the Auto-Yes
 * gate need, and nothing here is derived from the generic numbered-list
 * inference — a `DialogVerdict` exists only where a tool's own measured rule
 * said "this frame is my dialog".
 */
export interface DialogVerdict {
  /** Dialog family, e.g. `permission` / `trust` / `ask_user` / `picker`. */
  kind: string;
  /** The replies the dialog accepts, in the order it draws them. */
  options: readonly string[];
  /** How the dialog takes its answer (§4 D1 決定 4's gate reads this). */
  answerMode: DialogAnswerMode;
  /**
   * Whether a typed number commits the dialog by itself (Issue #2574).
   *
   * `'answer_only'` is the measured case: the digit is a hotkey, so the Enter
   * `sendPromptAnswer` would otherwise add lands on whatever the tool paints
   * next. Omitted where nobody measured it, which leaves the prompt's own
   * `submitMode` in charge.
   */
  submitMode?: SubmitMode;
}

/**
 * What a tool module declares. {@link createToolStatusDetector} turns it into a
 * {@link ToolStatusDetector} by binding the shared priority chain around it.
 */
export interface ToolDetectorSpec {
  readonly tool: CLIToolType;
  readonly verifiedAgainst: DetectorProvenance;
  /**
   * Where this tool's live region begins (Issue #3183). Must be the same object
   * `LIVE_REGION_SPECS[tool]` holds — `normalizeFrame` reads that table, which
   * cannot import the detector modules without a cycle.
   */
  readonly liveRegion?: LiveRegionSpec;
  /** Priority 0.x — runs before the shared prompt detection. */
  beforePrompt?(frame: NormalizedFrame): ToolStatusVerdict | null;
  /**
   * Whether a prompt the shared pass matched is dead scrollback rather than an
   * active dialog (codex's answered-approval block, Issue #1160). Returning
   * true neutralises the detection and lets the chain continue.
   */
  isStalePrompt?(frame: NormalizedFrame, prompt: PromptDetectionResult): boolean;
  /**
   * Whether a step-1 prompt must be vouched for by the tool's own dialog rules
   * (Issue #2991). When true, a prompt {@link ToolDetectionContext.isPromptVouched}
   * rejects is neutralised like a stale one.
   *
   * Opt-in, not implied by `detectDialog`: only a tool whose every dialog is
   * recognised BEFORE step 1 can turn it on, because then a step-1 candidate is
   * never one of its dialogs, only text in a reply. The other gated tools'
   * dialogs surface through step 1 itself, and their rules are not proven
   * against every layout that reaches it (#2991 measured the demo-video
   * cassette and several synthetic dialogs losing `waiting`).
   */
  readonly requireVouchedPrompt?: boolean;
  /** Priority 1.5 — runs after prompt detection, before the thinking window. */
  afterPrompt?(frame: NormalizedFrame, prompt: PromptDetectionResult): ToolStatusVerdict | null;
  /** Priority 2.5–2.9 — runs after the shared thinking window. */
  afterThinking?(frame: NormalizedFrame, prompt: PromptDetectionResult): ToolStatusVerdict | null;
  /**
   * Whether this tool opts out of the generic `promptPattern` idle check.
   *
   * True for the tools whose composer is drawn during generation as well as
   * after it, so matching it says nothing (opencode #1883, copilot #1885).
   * Their idle evidence is an `afterThinking` branch instead.
   */
  readonly skipGenericInputPrompt?: boolean;
  /**
   * §4 D1 決定 1 item 2: does this frame positively show that the turn is not
   * running?
   *
   * Consulted **only** where the chain is about to publish `ready` /
   * `input_prompt` off the generic composer check. Omitted by a tool whose rule
   * has not been measured yet — that tool keeps the pre-#1927 reading
   * (`'positive'`), which is the tool-by-tool rollout DR2-002 requires.
   */
  readIdleEvidence?(frame: NormalizedFrame): StatusEvidence;
  /**
   * The reason code for a frame this tool's own chain could not read.
   *
   * `STATUS_REASON.UNKNOWN_FRAME` for a tool whose positive chain is complete;
   * omitted (→ `STATUS_REASON.DEFAULT`) for a tool that has no chain of its own,
   * where "nothing matched" is the generic floor rather than a statement about
   * the tool's rules.
   */
  readonly unreadableReason?: string;
  /**
   * §4 D1 決定 4: does this frame POSITIVELY carry one of this tool's dialogs?
   *
   * Declaring it is what puts the tool inside the Auto-Yes gate
   * (`lib/polling/auto-yes-dialog-gate.ts`): from then on the generic
   * numbered-list inference is not enough to send an answer, and a frame this
   * returns `null` for is recorded as `unclassified-frame` instead of being
   * typed into. A tool that omits it keeps the pre-#1928 behaviour, which is the
   * same tool-by-tool rollout {@link readIdleEvidence} follows.
   *
   * The implementation must read the frame through `stripBoxDrawing(frame.clean)`
   * or plain text only: Auto-Yes hands the detector a capture that has ALREADY
   * had its ANSI and its box drawing removed (`captureAndCleanOutput`), so a
   * rule anchored on a gutter glyph or an SGR attribute would answer `null` on
   * the one path this seam exists for.
   */
  detectDialog?(frame: NormalizedFrame): DialogVerdict | null;
}

/** Extra inputs the chain needs that are not part of the frame. */
export interface ToolDetectionContext {
  /** Last time the poller saw the output change, for the staleness heuristic. */
  lastOutputTimestamp?: Date;
  /**
   * Whether the tool's own dialog rules vouch for the prompt the generic parser
   * found on this frame (Issue #2991). `false` sends the chain on past step 1 as
   * if no prompt were there — for a tool that sets
   * {@link ToolDetectorSpec.requireVouchedPrompt}; absent means "not judged".
   *
   * Supplied by `detectSessionStatus` from `evaluateDialogPresence`, the reading
   * the Auto-Yes gate and the History save path already use, so a numbered list
   * in a reply that none of them treat as a dialog is not published as
   * `waiting` / `prompt_detected` either — which is what closed the send guard
   * on an OpenCode V2 session whose answer merely quoted `❯ 1. Yes / 2. No`.
   * A callback rather than an import because the gate lives in `lib/polling`
   * and reads this module's registry.
   */
  isPromptVouched?(prompt: PromptDetectionResult): boolean;
}

/** The per-tool detector §4 D2 specifies. */
export interface ToolStatusDetector extends ToolDetectorSpec {
  readonly tool: CLIToolType;
  readonly verifiedAgainst: DetectorProvenance;
  /** Run the whole priority chain over one frame. */
  detect(frame: NormalizedFrame, context?: ToolDetectionContext): ToolStatusVerdict;
  /** D1 決定 4's seam. See {@link ToolDetectorSpec.detectDialog}. */
  detectDialog(frame: NormalizedFrame): DialogVerdict | null;
  /**
   * Whether this tool DECLARED {@link detectDialog} (Issue #1928).
   *
   * {@link createToolStatusDetector} substitutes a `() => null` for a tool that
   * did not, so the function's presence cannot be used to tell "this tool has
   * measured dialog rules and this frame is not one of them" from "nobody has
   * measured this tool yet". The Auto-Yes gate needs exactly that distinction:
   * the first must suppress, the second must not.
   */
  readonly hasDialogRules: boolean;
}
