/**
 * The one position that can stop Issue #1896: Auto-Yes may fire only on a
 * POSITIVELY detected tool dialog (Issue #1928, 方針書 §4 D1 決定 4).
 *
 * ## What goes wrong without it
 *
 * `detectPrompt` answers "does this frame look like a numbered choice?" from the
 * text alone. An agent that lists three deployment options and asks which one
 * the operator wants satisfies it exactly — and on opencode the `1` Auto-Yes
 * typed in reply was not answering anything, it was SENT AS A USER UTTERANCE
 * (#1896). Same shape, different tool: a codex approval the operator answered
 * five minutes ago is still on the pane, options and footer intact (#1160).
 *
 * The generic inference cannot tell any of these from a live dialog, because
 * nothing in the ROWS distinguishes them — what distinguishes them is position
 * and chrome, which only the tool's own module knows. So this gate asks that
 * module, through the `detectDialog` seam §4 D2 declared, and sends nothing when
 * it declines.
 *
 * ## Rollout, and why the table is explicit
 *
 * Per tool, exactly like the idle-evidence rollout in
 * `config/detection-evidence-config.ts`. A tool whose dialogs nobody has
 * measured must NOT be gated: gating it would turn every one of its prompts into
 * a suppression and stop Auto-Yes working at all for that tool, which is a
 * bigger regression than the false positive the gate exists to prevent. The
 * table states that decision rather than leaving it implicit in which modules
 * happen to declare `detectDialog` — although the two are cross-checked, because
 * an `enforce` row for a tool with no rules would silence it.
 *
 * ## Which inference is gated
 *
 * The NUMBERED-LIST one, and only it. §4 D1 決定 4 names it in as many words
 * (「`detectPrompt` の汎用な番号リスト推定だけでは撃たない」) and #1896 is an
 * instance of it, so `multiple_choice` is what this gate judges.
 *
 * A `yes_no` prompt is a different inference — `detectPrompt` requires an
 * explicit `(y/n)`-shaped token in the text rather than deriving it from layout
 * — and NO tool in the registry has a measured yes/no dialog rule. Until Issue
 * #3822 that was the reason to leave it ungated. It is now the reason to refuse
 * it on an `enforce` tool, in {@link evaluateAutoYesDialogGate} only: none of
 * those tools draws a `(y/n)` dialog, so a `(y/n)` on their pane is text — a
 * reply quoting one, a shell command's prompt — and typing `y` at it answers
 * nothing the tool asked (the user's decision of 2026-10-20: a generic yes/no
 * without the tool's own evidence is left to a human). The tool can still vouch
 * for the frame through `detectDialog`, exactly as for a numbered list. The
 * `legacy` tools are unchanged (#3823), and so is
 * {@link evaluateDialogPresence}: a `(y/n)` row a human may answer still
 * belongs in History.
 *
 * ## What "allowed" does NOT mean
 *
 * It does not mean "send this answer". The contract policy (#1547), the deny
 * patterns (#1699) and the base rules all still run afterwards and can each
 * withhold. This gate only removes an answer the tool's own rules cannot vouch
 * for.
 *
 * @module lib/polling/auto-yes-dialog-gate
 */

import { normalizeFrame } from '@/lib/detection/tools/frame';
import { isQuotedPrompt } from '@/lib/detection/tools/live-region';
import { getToolStatusDetector } from '@/lib/detection/tools/registry';
import { isAutoYesUnsupported } from '@/config/auto-yes-support';
import { CLI_TOOL_IDS, type CLIToolType } from '@/lib/cli-tools/types';
import { createLogger } from '@/lib/logger';
import type { DialogVerdict, NormalizedFrame } from '@/lib/detection/tools/types';
import { detectPrompt, type PromptDetectionResult } from '@/lib/detection/prompt-detector';
import { stripAnsi, stripBoxDrawing, buildDetectPromptOptions } from '@/lib/detection/cli-patterns';
import {
  detectAntigravityNumberedDialogPrompt,
  isAntigravityUnansweredNumberedScreen,
} from '@/lib/detection/tools/antigravity/dialog';
import { readCommandCodeQuestionDialog } from '@/lib/detection/tools/command-code/dialog';
import type { PromptData, PromptType } from '@/types/models';
import { selectAllowOnceOption } from './auto-yes-option-effect';
import {
  STOPPED_BY_OPERATOR_SUPPRESSION_REASON,
  TOOL_NOT_SUPPORTED_SUPPRESSION_REASON,
} from './auto-yes-suppression-reason';
import type { AutoYesNotAnsweringReason } from '@/types/auto-yes';
import type { AutoYesAnswerMode } from '@/types/auto-yes-answer-mode';

const logger = createLogger('lib/polling/auto-yes-dialog-gate');

/**
 * What to do with a tool's measured dialog rules.
 *
 * - `enforce` — Auto-Yes fires only where `detectDialog` vouched for the frame.
 * - `legacy` — the pre-#1928 behaviour: the generic numbered-list inference is
 *   enough. This is the correct row for a tool whose dialogs have not been
 *   read off its own frames. Only the table below gives it: an operator cannot
 *   ask for it (Issue #3823).
 * - `stop` — Auto-Yes answers nothing of the tool (Issue #3823). Only an operator
 *   gives it, through {@link AUTO_YES_DIALOG_GATE_ENV_VAR}.
 */
export type AutoYesDialogGateMode = 'enforce' | 'legacy' | 'stop';

/** What an operator may write for a tool in {@link AUTO_YES_DIALOG_GATE_ENV_VAR} (Issue #3823). */
type AutoYesDialogGateSetting = 'enforce' | 'stop';

const SETTINGS: readonly AutoYesDialogGateSetting[] = ['enforce', 'stop'];

/**
 * The rollout state each tool ships in.
 *
 * `enforce` is set only for the five tools with a dialog rule measured from
 * their own live captures, each with a positive fixture and a mutation fixture
 * (`tests/unit/detection/tools/dialogs.test.ts`):
 *
 * | tool     | positive rule                                                        | Issue         |
 * |----------|----------------------------------------------------------------------|---------------|
 * | claude   | `❯` cursor on the option run above the chrome, dialog footer or none  | #1708 / #1495 |
 * | codex    | `Press enter to confirm …` under the options, above the status bar, not stale | #1628 / #1160 |
 * | copilot  | the bottom status bar is GONE and the option run carries a picker footer | #1885 / #1895 |
 * | opencode | the `Allow once / Allow always / Reject` strip, or a picker header    | #1893 / #1896 |
 * | opencode-v2 | the `Allow once / Always allow / Reject` strip, the question form's key hints, or a dialog title row | #2984 |
 *
 * The rest are `legacy` because nobody has measured them:
 *
 * - `gemini` and `vibe-local` have no tool module at all
 *   (`createGenericStatusDetector`), so there is nothing to ask. Auto-Yes does
 *   not answer them (Issue #3823, `config/auto-yes-support`), and that is NOT
 *   decided here: with no rules a mode changes nothing, and
 *   {@link evaluateDialogPresence} reads these rows for History and for a
 *   person's answer, which both still work.
 * - `antigravity` has a module, but its permission menu was measured only well
 *   enough to answer it (#999: an ASCII `>` cursor, a `↑/↓ Navigate` footer and
 *   no `press enter to confirm`), and the repository holds no live agy capture
 *   to write a dialog rule against. Gating it on a rule inferred from another
 *   tool's frames is the mistake #1979 had to correct; leaving it `legacy` keeps
 *   agy's Auto-Yes working exactly as it does today.
 * - `command-code` is the one `legacy` tool that DOES declare rules (Issue
 *   #2574), and they are not enough to gate on. See its row.
 */
export const AUTO_YES_DIALOG_GATE_DEFAULT_MODE: Readonly<
  Record<CLIToolType, AutoYesDialogGateMode>
> = {
  claude: 'enforce',
  codex: 'enforce',
  copilot: 'enforce',
  opencode: 'enforce',
  gemini: 'legacy',
  antigravity: 'legacy',
  'vibe-local': 'legacy',
  // Issue #2250 / Epic #2249 決定 3: Command Code's Auto-Yes stays on the legacy
  // numbered-response path. Its `PreToolUse` hook fires AFTER the permission
  // dialog is answered (measured: dialog 00:11:37, answer 00:11:46, hook
  // 00:11:46), so a `permissionDecision` cannot dismiss the dialog.
  //
  // Issue #2574 gave the tool a `detectDialog` (`hasDialogRules: true`) and kept
  // this row `legacy` on purpose. The rule recognises the PERMISSION dialog only;
  // it exists to tell `sendPromptAnswer` that a digit commits without an Enter.
  // Enforcing on it would break the other dialog this tool draws:
  //
  //  - `AskUserQuestion` (#2521 / #2522) is not a permission dialog, so
  //    `judgeDialogPresence` would answer `present: false` for it and
  //    `/prompt-response` would refuse a readable question with
  //    `unsupported_dialog_layout`;
  //  - teaching the rule that screen would not fix Auto-Yes either: the question
  //    reader is anchored on the rule row `stripBoxDrawing` blanks
  //    (`tools/command-code/dialog.ts`, 確定仕様 C), and this gate is handed the
  //    box-stripped `cleanOutput`, so every question would be suppressed.
  //
  // Promote only once both dialogs are recognised on both spellings, with a
  // `/prompt-response` test pinning that the question is still answered.
  'command-code': 'legacy',
  // Issue #2984: enforced. The screen path DOES run for OpenCode V2 — nothing
  // in `startAutoYesPolling` / `pollAutoYes` (`auto-yes-poller.ts`) excludes a
  // tool, and `buildDetectPromptOptions` gives v2 the default options
  // (`cli-patterns.ts`), so any `❯ 1.`-shaped rows in the last 50 read as
  // `multiple_choice`. Measured on 2.0.18 (`tests/fixtures/opencode-v2-dialogs-2984/`):
  // a reply that quotes a Claude dialog (`❯ 1. Yes / 2. No`) is exactly such a
  // candidate, and under `legacy` Auto-Yes would have typed `1` + Enter into
  // the composer — #1896 again. v2's own dialogs never are: the approval strip
  // and the question form draw no `❯`, so the generic parser finds nothing on
  // them, and they are answered over the API (#2945 / #2951,
  // `sources/opencode-v2/ingest`) as before. Enforcing therefore takes nothing
  // away from Auto-Yes and refuses the quoted list.
  'opencode-v2': 'enforce',
};

/**
 * The operator's setting (§13.1 DR3-016).
 *
 * A comma-separated list of `<tool>=<setting>` pairs, with `*` for "every tool":
 *
 * ```
 * CM_AUTOYES_DIALOG_GATE=codex=stop             # Auto-Yes answers nothing of codex
 * CM_AUTOYES_DIALOG_GATE=*=stop,claude=enforce  # nothing of any tool but claude
 * ```
 *
 * Issue #3823: `legacy` (the gate off, answering on the generic inference alone)
 * is no longer one of them. An entry that says it is read as though it were not
 * written, as is any other entry that cannot be read, and
 * {@link warnOfIgnoredEntries} says so once.
 *
 * This module is the only reader of the variable. Read on every call; it is the
 * server's environment, so a change takes effect when the server restarts.
 */
export const AUTO_YES_DIALOG_GATE_ENV_VAR = 'CM_AUTOYES_DIALOG_GATE';

declare global {
  // eslint-disable-next-line no-var -- a global can only be declared with `var`
  var __autoYesDialogGateNoticeGiven: boolean | undefined;
}

/** How many ignored entries the notice names, and how much of each. */
const MAX_NOTICED_ENTRIES = 10;
const MAX_NOTICED_ENTRY_LENGTH = 80;

/** One entry of the variable, fit for a log line: no control or format character, and short. */
function entryForLog(entry: string): string {
  // Cut before the characters are taken out too: an entry may be of any length.
  const shown = entry.slice(0, MAX_NOTICED_ENTRY_LENGTH * 4).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
  return shown.length > MAX_NOTICED_ENTRY_LENGTH ? `${shown.slice(0, MAX_NOTICED_ENTRY_LENGTH)}…` : shown;
}

/**
 * Say once which entries are not read (Issue #3823): a `legacy` left from before,
 * or a misspelling — with `stop`, "I stopped it and it still answers".
 *
 * Once for the process, on `globalThis`: the server and the API routes each load
 * a copy of this module (#2220).
 */
function warnOfIgnoredEntries(ignored: readonly string[]): void {
  if (ignored.length === 0 || globalThis.__autoYesDialogGateNoticeGiven === true) return;
  globalThis.__autoYesDialogGateNoticeGiven = true;
  logger.warn('auto-yes:dialog-gate-entries-ignored', {
    variable: AUTO_YES_DIALOG_GATE_ENV_VAR,
    ignored: ignored.slice(0, MAX_NOTICED_ENTRIES).map(entryForLog),
    ignoredCount: ignored.length,
    message:
      'These entries are read as though they were not written. legacy is no longer accepted. ' +
      'Write <tool>=stop (or *=stop) to have Auto-Yes leave every confirmation to a person, or ' +
      '<tool>=enforce; names and values are lower case. Restart the server after a change.',
  });
}

/**
 * What the operator set for `tool`, or null when nothing that can be read says so.
 *
 * Later entries win over earlier ones and a tool-specific entry beats `*` in
 * either order. An entry that cannot be read is ignored rather than thrown, and
 * takes nothing away from the ones before it: this runs on the Auto-Yes polling
 * path, and a typo in an env var must not take the poller down.
 *
 * @param tool - Undefined when the caller does not know the tool: only `*` is read
 */
function readSetting(tool: CLIToolType | undefined, env: NodeJS.ProcessEnv): AutoYesDialogGateSetting | null {
  const raw = env[AUTO_YES_DIALOG_GATE_ENV_VAR];
  if (typeof raw !== 'string' || raw.trim() === '') return null;

  let wildcard: AutoYesDialogGateSetting | null = null;
  let specific: AutoYesDialogGateSetting | null = null;
  const ignored: string[] = [];
  for (const entry of raw.split(',')) {
    if (entry.trim() === '') continue;
    const [rawKey, rawValue] = entry.split('=');
    const key = rawKey.trim();
    const value = SETTINGS.find((setting) => setting === rawValue?.trim());
    if (value === undefined || (key !== '*' && !(CLI_TOOL_IDS as readonly string[]).includes(key))) {
      ignored.push(entry.trim());
      continue;
    }
    if (key === '*') wildcard = value;
    else if (key === tool) specific = value;
  }
  warnOfIgnoredEntries(ignored);
  return specific ?? wildcard;
}

/**
 * Resolve one tool's gate mode: what the operator set ({@link readSetting}), else
 * the table's row.
 *
 * @param tool - CLI tool to resolve for
 * @param env - Environment to read; injectable for tests
 */
export function resolveAutoYesDialogGateMode(
  tool: CLIToolType,
  env: NodeJS.ProcessEnv = process.env,
): AutoYesDialogGateMode {
  return readSetting(tool, env) ?? AUTO_YES_DIALOG_GATE_DEFAULT_MODE[tool] ?? 'legacy';
}

/**
 * Whether the operator stopped Auto-Yes's answers for `tool` (Issue #3823).
 *
 * Asked wherever Auto-Yes would answer without a person: the poller's tick, the
 * resolver (so the last look before a key as well), the permission requests and
 * `prompt --json`. Not asked for a person's own answer, for History, or for what
 * the launch confirms.
 *
 * @param tool - Undefined when the caller does not know the tool: only `*` is read
 */
export function isAutoYesStoppedByOperator(
  tool: CLIToolType | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return readSetting(tool, env) === 'stop';
}

/**
 * Why an Auto-Yes that is on answers nothing of `tool` whatever its contract says,
 * or undefined when it does (Issue #3823). The one source of `notAnswering` on
 * the API, and so of every badge: no screen reads the variable. A tool that is
 * not supported says that first, as the poller does.
 */
export function autoYesNotAnsweringReason(tool: CLIToolType): AutoYesNotAnsweringReason | undefined {
  if (isAutoYesUnsupported(tool)) return TOOL_NOT_SUPPORTED_SUPPRESSION_REASON;
  return isAutoYesStoppedByOperator(tool) ? STOPPED_BY_OPERATOR_SUPPRESSION_REASON : undefined;
}

/** The gate's answer for one frame. */
export interface AutoYesDialogGateVerdict {
  /** Whether Auto-Yes may go on to resolve and send an answer. */
  allowed: boolean;
  /** The dialog the tool vouched for, or null when it did not. */
  dialog: DialogVerdict | null;
  /** The mode in force, for the log line. */
  mode: AutoYesDialogGateMode;
  /**
   * Whether the gate actually judged this frame.
   *
   * False for a `legacy` tool and for one with no measured rules, where
   * `allowed` is true by default rather than by observation. The distinction is
   * what keeps a "we did not look" out of the suppression record.
   */
  gated: boolean;
}

/**
 * The only prompt family the presence gate judges. Auto-Yes's gate also judges
 * `yes_no` (Issue #3822); see the module docstring.
 */
const GATED_PROMPT_TYPE: PromptType = 'multiple_choice';

/**
 * May Auto-Yes answer the prompt the generic inference found on this frame?
 *
 * @param cliToolId - CLI tool being polled
 * @param promptType - How `detectPrompt` classified the frame
 * @param cleanOutput - The capture Auto-Yes judged, i.e. what
 *   `captureAndCleanOutput` produced: ANSI **and** box drawing already removed.
 *   Every `detectDialog` implementation is written against that spelling as well
 *   as the untouched one, so the same frame reaches the same verdict on both
 *   paths. Or (Issue #3183) the `NormalizedFrame` the poller built ONCE from
 *   the raw capture for this tick — the same object its prompt reading used, so
 *   both read one live region; that is what the poller passes.
 * @param env - Environment to read the operator's setting from; injectable for tests
 */
export function evaluateAutoYesDialogGate(
  cliToolId: CLIToolType,
  promptType: PromptType,
  cleanOutput: string | NormalizedFrame,
  env: NodeJS.ProcessEnv = process.env,
): AutoYesDialogGateVerdict {
  // A tool nobody has measured is not gated whatever the table says. Belt and
  // braces on purpose: the failure mode of getting this wrong is Auto-Yes going
  // permanently silent for that tool, which looks exactly like a hung worker.
  // `judgeDialogPresence` holds that rule; Issue #2457 split it out so the
  // history-save and `/prompt-response` paths judge a frame the same way this
  // one does instead of re-deriving the rollout table.
  const mode = resolveAutoYesDialogGateMode(cliToolId, env);
  // Issue #3823: the poller has left the prompt alone before it asks. This is for
  // the sender, which asks again over the screen it reads right before a key.
  if (mode === 'stop') return { allowed: false, dialog: null, mode, gated: true };

  const presence = promptType === 'yes_no'
    ? judgeYesNoPresence(cliToolId, cleanOutput, mode)
    : judgeDialogPresence(cliToolId, promptType, cleanOutput, mode);

  return {
    // `keys` is a dialog and still not answerable: opencode's button strip takes
    // ←/→ + Enter, so the digit is swallowed and the Enter confirms whatever is
    // highlighted — asking to Reject would Approve (#1893). Sending nothing is
    // the only safe answer, and `wait` still stops for the frame.
    //
    // Issue #2457: this extra test is what makes `allowed` unusable as an
    // "is there a dialog here?" answer, and why the save path reads
    // {@link evaluateDialogPresence} instead.
    allowed: presence.gated
      ? presence.dialog !== null && presence.dialog.answerMode === 'numbered'
      : true,
    dialog: presence.dialog,
    mode: presence.mode,
    gated: presence.gated,
  };
}

/**
 * The gate's answer to a narrower question than {@link evaluateAutoYesDialogGate}'s:
 * *is this frame carrying one of the tool's dialogs at all?* (Issue #2457)
 *
 * ## Why "allowed" could not be reused
 *
 * {@link AutoYesDialogGateVerdict.allowed} answers "may Auto-Yes TYPE at this",
 * which is strictly narrower: opencode's button strip is a real, live dialog and
 * still `allowed: false`, because a digit sent at it selects nothing (#1893).
 * Wiring that boolean into the save path would delete opencode's prompt rows
 * from History — a prompt nobody can auto-answer is exactly the one a human has
 * to be shown. Existence is `dialog !== null`; answerability is the extra
 * `answerMode` test, and only Auto-Yes asks for it.
 */
export interface DialogPresenceVerdict {
  /**
   * Whether the numbered-list candidate may be treated as a live dialog.
   *
   * True — with `gated: false` — for every case the gate does not judge, so a
   * caller can use this as "carry on" without repeating the rollout table.
   */
  present: boolean;
  /** The dialog the tool vouched for, or null when it did not. */
  dialog: DialogVerdict | null;
  /** The mode in force, for the log line. */
  mode: AutoYesDialogGateMode;
  /** Whether the gate actually judged this frame; see {@link AutoYesDialogGateVerdict.gated}. */
  gated: boolean;
}

/** The one reading of a frame both gates share. `mode` is resolved by the caller. */
function judgeDialogPresence(
  cliToolId: CLIToolType,
  promptType: PromptType | undefined,
  frame: string | NormalizedFrame,
  mode: AutoYesDialogGateMode,
): DialogPresenceVerdict {
  const detector = getToolStatusDetector(cliToolId);

  if (promptType !== GATED_PROMPT_TYPE || !detector.hasDialogRules || mode === 'legacy') {
    return { present: true, dialog: null, mode, gated: false };
  }

  // Issue #3183: normalised for the tool, so the detector reads the tool's live
  // region (and its veto) — never a whole-frame default.
  const dialog = detector.detectDialog(typeof frame === 'string' ? normalizeFrame(frame, cliToolId) : frame);

  return { present: dialog !== null, dialog, mode, gated: true };
}

/**
 * Issue #3822: the Auto-Yes gate's reading of a `yes_no` candidate. Judged on
 * the same terms as a numbered one — the rollout table and the `hasDialogRules`
 * cross-check — so a `legacy` tool, or one with no rules, stays ungated. An
 * `enforce` tool answers only where its own `detectDialog` vouched for the
 * frame; none of their rules reads a `(y/n)` row, so in practice it is refused.
 */
function judgeYesNoPresence(
  cliToolId: CLIToolType,
  frame: string | NormalizedFrame,
  mode: AutoYesDialogGateMode,
): DialogPresenceVerdict {
  const detector = getToolStatusDetector(cliToolId);
  if (!detector.hasDialogRules || mode === 'legacy') {
    return { present: true, dialog: null, mode, gated: false };
  }
  const dialog = detector.detectDialog(typeof frame === 'string' ? normalizeFrame(frame, cliToolId) : frame);
  return { present: dialog !== null, dialog, mode, gated: true };
}

/**
 * The dialog kinds that are a question to the operator, not a permission
 * (Issue #3822): OpenCode V2's question form, read off its own key hints.
 *
 * Not Claude's `ask_user`: Claude classifies by the context rows above the
 * options, which on a permission dialog are the command being approved — a
 * `grep "Ready to submit your answers?"` approval reads `ask_user` (#3748's
 * controls), and it is a permission.
 */
export const AUTO_YES_QUESTION_DIALOG_KINDS: ReadonlySet<string> = new Set(['question']);

/**
 * What kind of question to the operator a prompt is, if it is one (Issue
 * #3863):
 *
 * - `'question-form'` — a question form the tool's own dialog rules read
 *   ({@link AUTO_YES_QUESTION_DIALOG_KINDS}: OpenCode V2's). Left to a human
 *   under every answer mode, as before; only on a gated frame, where those
 *   rules ran;
 * - `'picker'` — a picker a question reader read: Claude's AskUserQuestion
 *   (the parser's own footer, `Enter to select · … navigate`) or Command
 *   Code's question screen (its reader). Both set `isAskUserQuestion`, off the
 *   picker's chrome rather than its text. Answered under the `recommended`
 *   answer mode, left to a human under `careful`;
 * - null — not a question (a permission, a yes/no, a list).
 *
 * The picker is judged WITHOUT the dialog gate (#3863): the gate's mode
 * (`enforce` / `legacy`, and an operator's `CM_AUTOYES_DIALOG_GATE`) says
 * whether a frame's numbered list may be answered at all, not whether it is a
 * question, so `legacy` does not turn a question into something Auto-Yes
 * answers under `careful`. Claude's dialog kind `ask_user` is not evidence:
 * Claude classifies by the context rows above the options, which on a
 * permission dialog are the command being approved (#3748).
 *
 * - `'unidentified'` (Issue #3881, the second half: finding 3) — given the
 *   tool, a numbered list on copilot or codex
 *   ({@link QUESTION_EVIDENCE_UNREAD_TOOLS}) that is neither of the above and
 *   whose rows do not read as a permission dialog
 *   (`auto-yes-option-effect`, the wording measured on their live captures).
 *   Copilot's question (`ask_user`) and codex's `request_user_input` draw the
 *   same picker as their menus: copilot calls anything without `do you want
 *   to` a `picker`, codex anything with a `?` above it a `permission`, and
 *   neither sets `isAskUserQuestion`. So such a list is not known to be a
 *   question, nor known not to be one. Left to a human under `careful`;
 *   under `recommended` it is answered exactly as before (not as a question).
 *
 * @param promptData - The prompt the tick read
 * @param gate - {@link evaluateAutoYesDialogGate}'s verdict for the same frame, if it ran
 * @param cliToolId - The tool that drew it; omitted, no list is `'unidentified'`
 *   (the reading before #3881's second half)
 */
export function classifyAutoYesQuestion(
  promptData: PromptData,
  gate: AutoYesDialogGateVerdict | undefined,
  cliToolId?: CLIToolType,
): AutoYesQuestionKind | null {
  if (gate?.gated === true && gate.dialog !== null && AUTO_YES_QUESTION_DIALOG_KINDS.has(gate.dialog.kind)) {
    return 'question-form';
  }
  if (promptData.type !== 'multiple_choice') return null;
  if (promptData.isAskUserQuestion === true) return 'picker';
  if (
    cliToolId !== undefined && QUESTION_EVIDENCE_UNREAD_TOOLS.has(cliToolId)
    && selectAllowOnceOption(promptData.options, cliToolId).kind === 'not-a-permission-dialog'
  ) {
    return 'unidentified';
  }
  return null;
}

/** What {@link classifyAutoYesQuestion} reads a question as. */
export type AutoYesQuestionKind = 'question-form' | 'picker' | 'unidentified';

/**
 * What the answer mode does with a prompt {@link classifyAutoYesQuestion} read
 * (Issue #3863, #3881). The one table the poller (step 3.7, the last look
 * before the key, the resolver's question input) and the observation's
 * contract re-evaluation (`prompt-observation/observe.ts`) both read, so the
 * two cannot disagree about one screen (review N3):
 *
 * - `left-to-human` — not answered (`question-left-to-human`): a question
 *   form under every mode; a picker or an unidentified list under `careful`;
 * - `recommended-choice` — answered with its recommended option: a picker
 *   under `recommended`;
 * - `base-rules` — answered as any other prompt (its allow-once row or its
 *   default): no question, or an unidentified list under `recommended`.
 */
export type AutoYesQuestionTreatment = 'left-to-human' | 'recommended-choice' | 'base-rules';

/** See {@link AutoYesQuestionTreatment}. */
export function autoYesQuestionTreatment(
  kind: AutoYesQuestionKind | null,
  answerMode: AutoYesAnswerMode,
): AutoYesQuestionTreatment {
  if (kind === null) return 'base-rules';
  if (kind === 'question-form') return 'left-to-human';
  if (answerMode === 'careful') return 'left-to-human';
  return kind === 'picker' ? 'recommended-choice' : 'base-rules';
}

/**
 * The tools whose question screens nothing on the screen tells from their
 * other pickers (Issue #3881, finding 3): copilot's `ask_user`, codex's
 * `request_user_input`. Neither module reads a question's chrome; their dialog
 * kinds are guesses from the words above the options
 * (`tools/copilot/prompt.ts`, `tools/codex/prompt.ts`).
 */
export const QUESTION_EVIDENCE_UNREAD_TOOLS: ReadonlySet<CLIToolType> = new Set<CLIToolType>(['copilot', 'codex']);

/**
 * Is the prompt a question to the operator rather than a permission, on a
 * GATED frame? (Issue #3822.)
 *
 * The reading #3822 first shipped: a question only where the tool's own rules
 * ran. Since Issue #3863 the poller reads {@link classifyAutoYesQuestion},
 * which judges the picker without the gate (so the operator's setting and the
 * `legacy` tools do not change how a question is treated); this stays the
 * gated half of that reading.
 *
 * @param promptData - The prompt the tick read
 * @param gate - {@link evaluateAutoYesDialogGate}'s verdict for the same frame
 */
export function isAutoYesQuestionPrompt(promptData: PromptData, gate: AutoYesDialogGateVerdict): boolean {
  return gate.gated && classifyAutoYesQuestion(promptData, gate) !== null;
}

/**
 * Does this frame POSITIVELY carry a dialog for the numbered-list candidate the
 * generic parser found on it? (Issue #2457)
 *
 * The same rollout table, the same `hasDialogRules` cross-check and the same
 * `detectDialog` seam Auto-Yes reads — and deliberately NOT the same env var.
 * `CM_AUTOYES_DIALOG_GATE` is about *answering* prompts without a human: an
 * operator who sets it (`stop`, Issue #3823: nothing is answered for them) is
 * saying nothing at all about which rows belong in History, and
 * letting that flag also decide what gets stored would make the chat surface's
 * contents depend on an Auto-Yes setting. So this reads
 * {@link AUTO_YES_DIALOG_GATE_DEFAULT_MODE} directly.
 *
 * Auto-Yes being enabled or disabled is likewise not a condition here: the false
 * `1. / 2. / 3.` row #2457 reported was saved by the response poller, which runs
 * for every session whether or not anything is auto-answering it.
 *
 * @param cliToolId - CLI tool the frame came from
 * @param promptType - How the generic parser classified the frame; anything but
 *   `multiple_choice` is left alone (see the module docstring on `yes_no`)
 * @param frame - The WHOLE capture the candidate was read off, **as captured**.
 *   Never the extracted response, the question alone or a tail window: the rules
 *   `detectDialog` applies are about where the block sits in the pane, so a
 *   fragment answers a different question from the one being asked.
 *
 *   And never a `stripBoxDrawing`-ed string, which is the one place this differs
 *   from {@link evaluateAutoYesDialogGate}. That function is handed the spelling
 *   Auto-Yes already had in hand (`captureAndCleanOutput`); this one is handed
 *   the capture, because that is the spelling on which ALL FOUR gated tools have
 *   working rules. opencode is the proof and it is already documented in
 *   `tests/unit/detection/tools/dialogs.test.ts`: its permission strip is
 *   anchored on the input box's own gutter (#1893's anchor, which must not be
 *   weakened), so with the box drawing removed its live dialog reads as `null`.
 *   For Auto-Yes `null` and `keys` both mean "send nothing" and the difference
 *   is invisible; here `null` would mean "there is no prompt on this screen",
 *   which about an open approval is simply false. `normalizeFrame` runs
 *   `stripAnsi` itself and each tool's rule applies `stripBoxDrawing` where it
 *   needs it, so nothing is lost by handing over the capture — and
 *   `stripBoxDrawing` never runs twice over the same row.
 */
export function evaluateDialogPresence(
  cliToolId: CLIToolType,
  promptType: PromptType | undefined,
  frame: string | NormalizedFrame,
): DialogPresenceVerdict {
  return judgeDialogPresence(
    cliToolId,
    promptType,
    frame,
    AUTO_YES_DIALOG_GATE_DEFAULT_MODE[cliToolId] ?? 'legacy',
  );
}

/** `/prompt-response`'s refusal when the prompt it was asked to answer is gone. */
export const PROMPT_NO_LONGER_ACTIVE_REASON = 'prompt_no_longer_active';

/**
 * `/prompt-response`'s refusal when an AskUserQuestion picker IS on screen but
 * the tool's own dialog rule could not vouch for it (Issue #2486).
 */
export const UNSUPPORTED_DIALOG_LAYOUT_REASON = 'unsupported_dialog_layout';

/**
 * Fixed text, never quoting the answer (SEC-003, as in `prompt-answer-semantic`),
 * so it is safe to return to a client verbatim.
 */
const UNSUPPORTED_DIALOG_LAYOUT_MESSAGE =
  'An AskUserQuestion picker is on screen, but its layout could not be verified as one of the ' +
  "agent's dialogs, so no key was sent. Answer it in the terminal, or retry once the screen has settled.";

/** Why `/prompt-response` will not answer a frame. */
export interface PromptResponseRefusal {
  reason: typeof PROMPT_NO_LONGER_ACTIVE_REASON | typeof UNSUPPORTED_DIALOG_LAYOUT_REASON;
  message?: string;
}

/**
 * May `/prompt-response` answer this frame? Null when it may; otherwise why not
 * (Issue #2486).
 *
 * The route has refused whenever the generic parser found no prompt OR the gate
 * could not vouch for the one it found (#161, #2457), and it called both
 * `prompt_no_longer_active`. For the second half that was sometimes false: in
 * #2486 an AskUserQuestion picker with a preview pane was open on screen, `wait`
 * had just exited 10 for it, and `respond` said the prompt was gone. The two
 * cases need different next steps — retry versus answer at the pane — so they
 * get different reasons.
 *
 * The evidence for "a picker IS on screen" is the picker's own footer
 * (`Enter to select · … navigate`, which sets `isAskUserQuestion`), not the
 * parser's candidate alone: #2457's reply frames are candidates too, and for
 * them `prompt_no_longer_active` stays the answer.
 *
 * @param promptCheck - What the generic parser (or agy's reader) found on the frame
 * @param presence - {@link evaluateDialogPresence} for the same frame
 */
export function judgePromptResponse(
  promptCheck: Pick<PromptDetectionResult, 'isPrompt' | 'promptData'>,
  presence: DialogPresenceVerdict,
): PromptResponseRefusal | null {
  if (promptCheck.isPrompt && presence.present) return null;

  const promptData = promptCheck.promptData;
  if (
    promptCheck.isPrompt &&
    presence.gated &&
    promptData?.type === 'multiple_choice' &&
    promptData.isAskUserQuestion === true
  ) {
    return { reason: UNSUPPORTED_DIALOG_LAYOUT_REASON, message: UNSUPPORTED_DIALOG_LAYOUT_MESSAGE };
  }
  return { reason: PROMPT_NO_LONGER_ACTIVE_REASON };
}

/**
 * The refusal text for a Command Code question screen that is plainly up and
 * could not be read (Issue #2522 確定仕様 B).
 *
 * Shares {@link UNSUPPORTED_DIALOG_LAYOUT_REASON} with Issue #2486's refusal —
 * the reason code is what `respond --json` and the CLI branch on, and both cases
 * are the same thing: a picker is on screen whose layout no rule could verify.
 * The SENTENCE is its own because the next step differs in one respect worth
 * saying out loud: this screen's LIST is what could not be read, so retrying
 * once the pane has repainted is genuinely worth a try before walking over to it.
 *
 * Fixed text that never quotes the answer or the frame (SEC-003), so it is safe
 * to return to a client verbatim.
 */
export const COMMAND_CODE_UNSUPPORTED_QUESTION_MESSAGE =
  'A Command Code question is on screen, but its option list could not be read, so no key was ' +
  'sent. Answer it in the terminal, or retry once the screen has settled.';

/** What {@link assessPromptAnswerability} read off a frame (Issue #2870). */
export interface PromptAnswerability {
  /** The prompt read off the frame (the route builds its answer from this). */
  promptCheck: PromptDetectionResult;
  /** Whether it was read as Command Code's question dialog (the route's free-text guard). */
  isCommandCodeQuestion: boolean;
  /** Null when the frame may be answered; otherwise why not. */
  refusal: PromptResponseRefusal | null;
  /** {@link evaluateDialogPresence} for the frame (the route's log line). */
  presence: DialogPresenceVerdict;
}

/**
 * May this frame be answered from CommandMate? (Issue #2870)
 *
 * The ONE reading both `/prompt-response` (before it sends a key) and the status
 * API (`promptAnswerable`, before the UI offers Send) use, so the two can no
 * longer disagree: in #2868 the status API published a prompt off the generic
 * parser alone while `/prompt-response` refused it, and Send did nothing.
 *
 * The order is the route's (#161, #2364, #2457, #2486, #2522): the tool's own
 * reader (agy's `↑/↓ Navigate` dialog, Command Code's question) → the generic
 * parser → {@link evaluateDialogPresence} → {@link judgePromptResponse}.
 *
 * @param cliToolId - CLI tool the frame came from
 * @param frame - The capture itself (ANSI and box drawing intact). It is cleaned
 *   here for the parsers; Command Code's reader and the presence gate read it as
 *   captured (see {@link evaluateDialogPresence}).
 */
export function assessPromptAnswerability(
  cliToolId: CLIToolType,
  frame: string,
): PromptAnswerability {
  const cleanOutput = stripBoxDrawing(stripAnsi(frame));
  const toolDialog = cliToolId === 'antigravity'
    ? detectAntigravityNumberedDialogPrompt(cleanOutput)
    : null;

  const commandCodeQuestion = cliToolId === 'command-code'
    ? readCommandCodeQuestionDialog(frame)
    : { kind: 'none' as const };

  // Plainly up and unreadable: refuse before the generic parser, whose partial
  // list is exactly what must not reach a keystroke.
  if (commandCodeQuestion.kind === 'unsupported') {
    return {
      promptCheck: { isPrompt: false, cleanContent: cleanOutput },
      isCommandCodeQuestion: false,
      refusal: {
        reason: UNSUPPORTED_DIALOG_LAYOUT_REASON,
        message: COMMAND_CODE_UNSUPPORTED_QUESTION_MESSAGE,
      },
      presence: {
        present: false,
        dialog: null,
        mode: AUTO_YES_DIALOG_GATE_DEFAULT_MODE[cliToolId] ?? 'legacy',
        gated: false,
      },
    };
  }

  // Issue #3808: a numbered agy screen agy's reader declines (the login-method
  // screen, a permission dialog whose `tab Amend` footer is cut or off the
  // pane) is no prompt — not the generic parser's reading of its `1. / 2.` rows.
  // #3818: by default, so a run with a number missing is declined too.
  const declinedAgyScreen = cliToolId === 'antigravity' && toolDialog === null
    && isAntigravityUnansweredNumberedScreen(cleanOutput);

  const isCommandCodeQuestion = commandCodeQuestion.kind === 'prompt';
  const candidate: PromptDetectionResult = (commandCodeQuestion.kind === 'prompt' ? commandCodeQuestion.prompt : null)
    ?? toolDialog
    ?? (declinedAgyScreen
      ? { isPrompt: false, cleanContent: cleanOutput }
      : detectPrompt(cleanOutput, buildDetectPromptOptions(cliToolId)));

  // Issue #3183: one frame, normalised once from the capture, for the
  // quotation veto and the presence gate alike — the reading the status chain
  // and the Auto-Yes poller apply, so Send is offered exactly when they agree.
  const normalized = normalizeFrame(frame, cliToolId);
  const promptCheck: PromptDetectionResult = isQuotedPrompt(normalized.liveRegion, candidate)
    ? { isPrompt: false, cleanContent: cleanOutput }
    : candidate;

  const presence = evaluateDialogPresence(cliToolId, promptCheck.promptData?.type, normalized);

  return {
    promptCheck,
    isCommandCodeQuestion,
    refusal: judgePromptResponse(promptCheck, presence),
    presence,
  };
}
