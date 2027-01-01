/**
 * What Auto-Yes does with a confirmation on a tool it does not support
 * (Issue #3823): the axes and the expectations of the tables.
 *
 * Written by hand. Nothing here is computed from the product, and nothing under
 * `src/` is imported. The expectations of gemini and vibe-local are the decided
 * specification: no key, and one reason, whatever the screen, the answer mode,
 * the environment variable or the contract say. Those of every other tool are
 * what the product did before the change (measured on develop `80922814d`), and
 * they must not move. The second change of #3823 moved one thing of them:
 * `CM_AUTOYES_DIALOG_GATE=…=legacy` is read as not written, and `=stop` answers
 * nothing (`auto-yes-stop-setting-3823.oracle.ts` is the table of that).
 */

import type { AxisSpec, TableRow } from '@tests/helpers/table-test';

export type Tool = 'gemini' | 'vibe-local' | 'claude' | 'command-code';
export type Screen = 'yes-no' | 'list' | 'question' | 'checkboxes';
export type Mode = 'recommended' | 'careful';
/** `CM_AUTOYES_DIALOG_GATE`; `own` stands for the row's tool. */
export type Gate = 'unset' | 'own=legacy' | '*=legacy' | 'own=enforce' | '*=enforce' | 'own=stop' | '*=stop';

export interface Observed {
  /** `no_prompt`: the tool's reader read no confirmation on the screen. */
  result: 'responded' | 'no_answer' | 'no_prompt';
  /** The answers handed to the sender, in order. */
  answers: string[];
  /** Keys pressed on the pane without the sender. */
  keys: string[];
  /** The reason left on the instance; `-` when none was. */
  reason: string;
}

export const NOT_SUPPORTED = 'tool-not-supported';
export const STOPPED = 'stopped-by-operator';

export const withheld = (reason: string): Observed => ({ result: 'no_answer', answers: [], keys: [], reason });
export const answered = (answer: string): Observed => ({
  result: 'responded',
  answers: [answer],
  keys: [],
  reason: '-',
});

/** Why a `legacy` row may say what the row with no variable says. */
const LEGACY_IS_NOT_WRITTEN = [
  { value: 'own=legacy', reason: 'read as not written (#3823)' },
  { value: '*=legacy', reason: 'read as not written (#3823)' },
];

// claude is the neutral tool and not one of the two: each of the two is then
// held to differ from a tool Auto-Yes answers, and each value of the other axes
// to change something on a tool where it is meant to.
export const AXES: Record<string, AxisSpec> = {
  tool: { values: ['gemini', 'vibe-local', 'claude', 'command-code'], neutral: 'claude' },
  screen: { values: ['yes-no', 'list', 'question', 'checkboxes'], neutral: 'yes-no' },
  mode: { values: ['recommended', 'careful'], neutral: 'recommended' },
  gate: {
    values: ['unset', 'own=legacy', '*=legacy', 'own=enforce', '*=enforce', 'own=stop', '*=stop'],
    neutral: 'unset',
    alike: LEGACY_IS_NOT_WRITTEN,
  },
};

/** Whether the dialog gate judges the tool's screen: `enforce`, else the tool's own default. */
function isGated(tool: Tool, gate: Gate): boolean {
  return gate.endsWith('=enforce') || tool === 'claude';
}

export function expectedFor(row: TableRow): Observed {
  const tool = row.tool as Tool;
  const mode = row.mode as Mode;
  if (tool === 'gemini' || tool === 'vibe-local') return withheld(NOT_SUPPORTED);
  if ((row.gate as Gate).endsWith('=stop')) return withheld(STOPPED);

  const gated = isGated(tool, row.gate as Gate);
  switch (row.screen as Screen) {
    case 'yes-no':
      return gated ? withheld('unclassified-frame') : answered('y');
    case 'list':
      // The rows are the shape of claude's own dialog, so its rules vouch for them.
      return gated && tool !== 'claude' ? withheld('unclassified-frame') : answered('1');
    case 'question':
      // Command Code's rules read its permission dialog only.
      if (gated && tool !== 'claude') return withheld('unclassified-frame');
      return mode === 'careful' ? withheld('question-left-to-human') : answered('1');
    case 'checkboxes':
      if (gated && tool !== 'claude') return withheld('unclassified-frame');
      // claude's screen is a bare list: checkboxes, and nothing marking a question.
      if (tool === 'claude') return withheld('-');
      return withheld(mode === 'careful' ? 'question-left-to-human' : 'recommended-option-unidentified');
  }
}

/** The seven tools Auto-Yes still answers. */
export type OtherTool = 'claude' | 'codex' | 'copilot' | 'opencode' | 'opencode-v2' | 'antigravity' | 'command-code';

export const OTHER_AXES: Record<string, AxisSpec> = {
  tool: {
    values: ['claude', 'codex', 'copilot', 'opencode', 'opencode-v2', 'antigravity', 'command-code'],
    neutral: 'claude',
  },
  screen: { values: ['yes-no', 'list'], neutral: 'yes-no' },
  gate: {
    values: ['unset', '*=legacy', '*=enforce', '*=stop'],
    neutral: 'unset',
    alike: LEGACY_IS_NOT_WRITTEN.slice(1),
  },
};

export function expectedForOther(row: TableRow): Observed {
  const tool = row.tool as OtherTool;
  const answer = answered(row.screen === 'yes-no' ? 'y' : '1');
  // opencode draws no numbered list, and its reader takes none.
  if (tool === 'opencode' && row.screen === 'list') return { ...withheld('-'), result: 'no_prompt' };
  if (row.gate === '*=stop') return withheld(STOPPED);
  // agy has no dialog rules, so `enforce` changes nothing for it.
  if (tool === 'antigravity') return answer;
  if (tool === 'command-code' && row.gate !== '*=enforce') return answer;
  if (tool === 'claude' && row.screen === 'list') return answer;
  return withheld('unclassified-frame');
}

/**
 * Every capture of gemini's screens in `tests/fixtures`, and the reason left on
 * it once the launch is over. Three of them are the folder-trust dialog in a
 * state the launch keeps for itself: answered already, or with the cursor on
 * another row than `1. Trust folder`.
 */
export const GEMINI_CAPTURES: ReadonlyArray<readonly [file: string, reason: string]> = [
  ['gemini-live-3776/trust-dialog.txt', NOT_SUPPORTED],
  ['gemini-live-3776/after-enter-auth.txt', NOT_SUPPORTED],
  ['launch-dialog-live-3790/gemini-trust-dialog-0-64-0.txt', NOT_SUPPORTED],
  ['launch-dialog-live-3790/gemini-after-digit-1-2s-0-64-0.txt', NOT_SUPPORTED],
  ['tool-liveness-2070/gemini-dialog-0551.txt', NOT_SUPPORTED],
  ['tool-liveness-2070/gemini-exited-0551.txt', NOT_SUPPORTED],
  ['gemini-live-3776/after-enter-restarting.txt', 'agent-launch-dialog'],
  ['gemini-live-3776/trust-dialog-cursor-dont-trust.txt', 'agent-launch-dialog'],
  ['launch-dialog-live-3790/gemini-after-digit-1-100ms-0-64-0.txt', 'agent-launch-dialog'],
];
