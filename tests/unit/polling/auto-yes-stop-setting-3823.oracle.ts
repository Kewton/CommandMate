/**
 * What Auto-Yes does under `CM_AUTOYES_DIALOG_GATE` once `stop` exists and
 * `legacy` is retired (Issue #3823): the axes and the expectations of the tables.
 *
 * Written by hand. Nothing here is computed from the product, and nothing under
 * `src/` is imported. `stop` is the decided specification: no key and one
 * reason, on every tool Auto-Yes answers. An entry of `legacy` is read as though
 * it were not written. Every other expectation is what the product did before the
 * change (measured on develop `798e3885a`), and it must not move.
 */

import type { AxisSpec, ExcludeSpec, TableRow } from '@tests/helpers/table-test';

/** gemini is the control: not supported, so no setting changes what it says. */
export type Tool =
  | 'claude'
  | 'codex'
  | 'copilot'
  | 'opencode'
  | 'opencode-v2'
  | 'antigravity'
  | 'command-code'
  | 'gemini';
/** `dialog`: a confirmation the tool's own rules vouch for. */
export type Screen = 'yes-no' | 'dialog' | 'question';
export type Mode = 'recommended' | 'careful';
/** `CM_AUTOYES_DIALOG_GATE`; `own` stands for the row's tool. */
export type Setting =
  | 'unset'
  | 'own=legacy'
  | '*=legacy'
  | 'own=stop'
  | '*=stop'
  | '*=enforce'
  | '*=enforce,own=legacy'
  | '*=stop,own=enforce'
  | 'own=stop,own=legacy'
  | 'own=legacy,*=stop';

export interface Observed {
  result: 'responded' | 'no_answer' | 'no_prompt';
  /** The answers handed to the sender, in order. */
  answers: string[];
  /** Keys pressed on the pane without the sender. */
  keys: string[];
  /** The reason left on the instance; `-` when none was. */
  reason: string;
}

export const STOPPED = 'stopped-by-operator';
export const NOT_SUPPORTED = 'tool-not-supported';

export const withheld = (reason: string): Observed => ({ result: 'no_answer', answers: [], keys: [], reason });
export const answered = (answer: string): Observed => ({
  result: 'responded',
  answers: [answer],
  keys: [],
  reason: '-',
});

/** The seven tools Auto-Yes answers. */
export const ANSWERED_TOOLS = [
  'claude',
  'codex',
  'copilot',
  'opencode',
  'opencode-v2',
  'antigravity',
  'command-code',
] as const;

const SETTINGS: readonly Setting[] = [
  'unset',
  'own=legacy',
  '*=legacy',
  'own=stop',
  '*=stop',
  '*=enforce',
  '*=enforce,own=legacy',
  '*=stop,own=enforce',
  'own=stop,own=legacy',
  'own=legacy,*=stop',
];

const SETTING_AXIS: AxisSpec = {
  values: SETTINGS,
  neutral: 'unset',
  alike: [
    { value: 'own=legacy', reason: 'legacy is read as though it were not written' },
    { value: '*=legacy', reason: 'legacy is read as though it were not written' },
  ],
};

// --- what a tick types ------------------------------------------------------------

export const AXES: Record<string, AxisSpec> = {
  tool: {
    values: [...ANSWERED_TOOLS, 'gemini'],
    neutral: 'claude',
    alike: [
      { value: 'copilot', reason: 'its rules refuse the bare (y/n) and vouch for the two others as claude\'s do' },
      { value: 'opencode', reason: 'its one screen here, a bare (y/n), is refused by its rules as by claude\'s' },
    ],
  },
  screen: { values: ['yes-no', 'dialog', 'question'], neutral: 'yes-no' },
  mode: { values: ['recommended', 'careful'], neutral: 'recommended' },
  setting: SETTING_AXIS,
};

export const EXCLUDE: readonly ExcludeSpec[] = [
  {
    when: (row) => row.tool === 'opencode' && row.screen === 'dialog',
    reason: 'opencode draws its permission without numbers: the tick reads no prompt, its API answers',
  },
  {
    when: (row) => row.tool === 'opencode' && row.screen === 'question',
    reason: 'opencode draws no numbered question, and its reader takes none written here',
  },
  {
    when: (row) => row.tool === 'opencode-v2' && row.screen === 'dialog',
    reason: 'opencode-v2 draws its permission without numbers: the tick reads no prompt, its API answers',
  },
  {
    when: (row) => row.tool === 'antigravity' && row.screen === 'question',
    reason: 'no capture of an agy question exists, and its reader takes no numbered list written here',
  },
];

/** What is left of a setting once its `legacy` entries are not there. */
function effectOf(setting: Setting): 'default' | 'stop' | 'enforce' {
  switch (setting) {
    case 'unset':
    case 'own=legacy':
    case '*=legacy':
      return 'default';
    case 'own=stop':
    case '*=stop':
    case 'own=stop,own=legacy':
    case 'own=legacy,*=stop':
      return 'stop';
    case '*=enforce':
    case '*=enforce,own=legacy':
    case '*=stop,own=enforce':
      return 'enforce';
  }
}

/** The answer to each tool's question under `recommended`, where its rules vouch for the screen. */
const QUESTION_ANSWER: Partial<Record<Tool, string>> = { claude: '1', codex: '3', copilot: '1', 'command-code': '1' };

export function expectedFor(row: TableRow): Observed {
  const tool = row.tool as Tool;
  const screen = row.screen as Screen;
  const effect = effectOf(row.setting as Setting);
  if (tool === 'gemini') return withheld(NOT_SUPPORTED);
  if (effect === 'stop') return withheld(STOPPED);

  // agy has no rules to judge with, and Command Code's are asked only when told to.
  const judged = tool !== 'antigravity' && (tool !== 'command-code' || effect === 'enforce');
  if (screen === 'yes-no') return judged ? withheld('unclassified-frame') : answered('y');
  if (screen === 'dialog') return answered('1');

  // Command Code's rules read its permission dialog only, and opencode-v2's know
  // no list with the key hints the written question has. copilot's go by those hints.
  const vouched = tool === 'claude' || tool === 'codex' || tool === 'copilot';
  if (judged && !vouched) return withheld('unclassified-frame');
  return row.mode === 'careful' ? withheld('question-left-to-human') : answered(QUESTION_ANSWER[tool] ?? '?');
}

// --- the screen, the permission hook and the badge say the same -----------------------

/** What one tool says under one setting, on the three ways in. */
export interface Agreement {
  /** The reason a tick leaves over a bare `(y/n)`; `-` when it answered. */
  screen: string;
  /** The verdict on a permission request (the hooks', and opencode's API's). */
  request: { behavior: 'allow' | null; reason: string; suppressedBy: string; mode: string };
  /** `notAnswering` on the armed instance; `-` when absent. */
  notAnswering: string;
}

export const AGREEMENT_AXES: Record<string, AxisSpec> = {
  tool: {
    values: [...ANSWERED_TOOLS, 'gemini'],
    neutral: 'claude',
    alike: [
      { value: 'codex', reason: 'its rules refuse a bare (y/n) as claude\'s do, and every request is judged alike' },
      { value: 'copilot', reason: 'its rules refuse a bare (y/n) as claude\'s do, and every request is judged alike' },
      { value: 'opencode', reason: 'its rules refuse a bare (y/n) as claude\'s do, and every request is judged alike' },
      { value: 'opencode-v2', reason: 'its rules refuse a bare (y/n) as claude\'s do, and every request is judged alike' },
    ],
  },
  setting: SETTING_AXIS,
};

export function expectedAgreement(row: TableRow): Agreement {
  const screen = expectedFor({ tool: row.tool, screen: 'yes-no', mode: 'recommended', setting: row.setting }).reason;
  if (row.tool === 'gemini') {
    return {
      screen,
      request: { behavior: null, reason: 'auto-yes-disabled', suppressedBy: '-', mode: '-' },
      notAnswering: NOT_SUPPORTED,
    };
  }
  if (effectOf(row.setting as Setting) === 'stop') {
    return {
      screen,
      request: { behavior: null, reason: 'policy-suppressed', suppressedBy: STOPPED, mode: '-' },
      notAnswering: STOPPED,
    };
  }
  return {
    screen,
    request: { behavior: 'allow', reason: 'auto-yes', suppressedBy: '-', mode: '-' },
    notAnswering: '-',
  };
}

// --- outside the tables ------------------------------------------------------------

/** How the value is read: the tool asked about, and whether it is stopped. `null`: no tool named. */
export const READINGS: ReadonlyArray<readonly [value: string, tool: string | null, stopped: boolean]> = [
  // The last entry of one key wins, and a tool's own beats `*` in either order.
  ['claude=enforce,claude=stop', 'claude', true],
  ['claude=stop,claude=enforce', 'claude', false],
  ['*=stop,*=enforce', 'claude', false],
  ['claude=stop,*=enforce', 'claude', true],
  ['claude=enforce,*=stop', 'claude', false],
  [' claude = stop , codex=enforce', 'claude', true],
  // An entry that is not read takes nothing away from the one before it.
  ['*=stop,*=legacy', 'claude', true],
  ['*=legacy,*=stop', 'claude', true],
  ['claude=stop,claude=stpo', 'claude', true],
  ['claude=stpo,*=stop', 'claude', true],
  // Only the tool named, by its whole name and in lower case.
  ['codex=stop', 'claude', false],
  ['opencode=stop', 'opencode-v2', false],
  ['opencode-v2=stop', 'opencode', false],
  ['opencode-v2=stop', 'opencode-v2', true],
  ['claude=STOP', 'claude', false],
  ['cluade=stop', 'claude', false],
  // With no tool named, `*` is all there is to read.
  ['*=stop', null, true],
  ['*=stop,claude=enforce', null, true],
  ['claude=stop', null, false],
  ['*=legacy', null, false],
  ['*=enforce', null, false],
];

/** Numbered lists on a tool's own captured screens that its rules refuse. */
export const UNVOUCHED_LISTS: ReadonlyArray<readonly [tool: Tool, file: string]> = [
  ['claude', 'claude-idle-numbered-list-2457/reply-numbered-list-repaint.txt'],
  ['codex', 'tool-liveness-2070/codex-exited-01491.txt'],
  ['opencode-v2', 'opencode-v2-dialogs-2984/quoted-dialog-reply.txt'],
];

/** Screens that keep their own reason under `stop`: each is judged before it. */
export const JUDGED_BEFORE_STOP: ReadonlyArray<readonly [tool: Tool, file: string, reason: string]> = [
  ['codex', 'codex-dialogs-0157/trust.txt', 'agent-launch-dialog'],
  ['codex', 'codex-dialogs-0166/update.txt', 'agent-launch-dialog'],
  ['claude', 'claude-confirm-live-3791/confirm-200x60.txt', 'question-confirm-page'],
  ['command-code', 'command-code-declined-question-4313/declined-this-turn-shell-permission.txt', 'declined-question'],
];

/** Where the process keeps that the notice was given, shared by every copy of the module. */
export const NOTICE_MARK = '__autoYesDialogGateNoticeGiven';

/** The most the notice may say, over all of its text. */
export const NOTICE_MAX_CHARS = 2_000;

/** Values that are told of, and what the notice must spell out. */
export const NOTICED: ReadonlyArray<readonly [value: string, named: readonly string[]]> = [
  ['claude=legacy', ['claude=legacy', '=stop']],
  ['*=legacy', ['*=legacy', '=stop']],
  ['command-code=legacy', ['command-code=legacy', '=stop']],
  ['claude=stpo', ['claude=stpo']],
  ['cluade=stop', ['cluade=stop']],
  ['claude=STOP', ['claude=STOP']],
  ['claude', ['claude']],
  ['claude=legacy,cluade=stop,codex=STOP,opencode=enforce', ['claude=legacy', 'cluade=stop', 'codex=STOP', '=stop']],
];

/** Values there is nothing to tell of. */
export const NOT_NOTICED: readonly string[] = [
  '',
  '  ',
  'claude=stop',
  '*=stop',
  '*=enforce',
  'claude=enforce,*=stop',
  'claude=stop,',
  'gemini=stop',
];
