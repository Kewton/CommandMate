/**
 * Screens and expectations for OpenCode V2 on narrow panes (Issue #4705, part 1).
 * Imports nothing from `src/`.
 *
 * Three questions, each with its own table in `version-frames-4705.test.ts`:
 *
 *  - {@link STATUS_SCREENS}: does a running turn read as running because of its
 *    progress mark, at any width, and only where the TUI draws that mark;
 *  - {@link LIVENESS_SCREENS}: is a narrow TUI whose footer ends like a shell
 *    prompt read as alive, and a real shell prompt still as an exit;
 *  - {@link PINNED}: the dialog title, the composer check, the model row and
 *    whether the status is `ready`, on every saved `opencode-v2-*` screen, as they
 *    were at develop 38e1f50dd. The fix may move none of them: no screen may
 *    become one a send types into.
 *
 * A screen is a capture under `tests/fixtures/opencode-v2-live-4705/` as it is, or
 * one of them with the rows named in its entry put in. The rows put in are written
 * here; no real TUI drew those screens.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

export const FIXTURES = path.resolve(__dirname, '../../../../fixtures');
const LIVE = 'opencode-v2-live-4705';

/** A saved screen, byte for byte. */
export const saved = (file: string): string => readFileSync(path.join(FIXTURES, file), 'utf8');

/** The capture's rows without colours, up to the last one with text (the footer). */
function rowsOf(name: string): string[] {
  const rows = saved(`${LIVE}/${name}.ansi`).replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '').split('\n');
  while (rows.length > 0 && rows[rows.length - 1].trim() === '') rows.pop();
  return rows;
}
const screen = (rows: readonly string[]): string => `${rows.join('\n')}\n`;

/** The conversation alone: the box's four `┃` rows, its border, the footer and the blank rows over them cut off. */
function conversationOf(name: string): string[] {
  const rows = rowsOf(name).slice(0, -6);
  while (rows[rows.length - 1].trim() === '') rows.pop();
  return rows;
}
/** `rows` put in right under the row that reads `after`. */
function under(name: string, after: string, rows: readonly string[]): string {
  const all = rowsOf(name);
  const at = all.findIndex((row) => row.trim() === after);
  if (at < 0) throw new Error(`${name} has no row "${after}"`);
  return screen([...all.slice(0, at + 1), ...rows, ...all.slice(at + 1)]);
}
/** `rows` put in right under the conversation's last row. */
function underReply(name: string, rows: readonly string[]): string {
  const conversation = conversationOf(name);
  return screen([...conversation, ...rows, ...rowsOf(name).slice(conversation.length)]);
}
const withFooter = (name: string, footer: string): string => screen([...rowsOf(name).slice(0, -1), footer]);
const withRowBelow = (name: string, row: string): string => screen([...rowsOf(name), row]);
const endingIn = (name: string, rows: readonly string[]): string => screen([...conversationOf(name), '', ...rows]);

// ---------------------------------------------------------------------------
// The status
// ---------------------------------------------------------------------------

export interface StatusReading {
  status: string;
  reason: string;
}
/** `running` because the progress mark was read. */
const MARK: StatusReading = { status: 'running', reason: 'thinking_indicator' };
/** `running` because nothing was read: the answer for a screen no rule knows. */
const NOTHING_READ: StatusReading = { status: 'running', reason: 'default' };

/** Claude's confirmation footer, as a row of a reply. */
const CLAUDE_FOOTER = '     Esc to cancel · Tab to amend';
/** A running box, as rows of a reply. */
const QUOTED_RUNNING_BOX = [
  '',
  '    ┃',
  '    ┃ Scripted · low',
  '    ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  '     ■■■■⬝⬝⬝⬝ esc interrupt',
];

interface Entry<O> {
  raw: () => string;
  expected: O;
  /** Set on a row whose answer is the neutral row's, with why that is the point. */
  alike?: string;
}
const live = <O>(name: string, expected: O, alike?: string): Entry<O> => ({
  raw: () => saved(`${LIVE}/${name}.ansi`),
  expected,
  ...(alike === undefined ? {} : { alike }),
});

const NOT_A_MARK = 'a progress mark the TUI did not draw under its own box is a reply, before and after the fix';

export const STATUS_NEUTRAL = 'idle-after-turn-w40';
export const STATUS_SCREENS: Record<string, Entry<StatusReading>> = {
  // Finished turns: still not read on a narrow pane (the next part of #4705).
  'idle-after-turn-w40': live('idle-after-turn-w40', NOTHING_READ),
  'idle-after-turn-w60': live('idle-after-turn-w60', NOTHING_READ, 'a finished turn draws no progress mark'),
  'idle-after-turn-w71': live('idle-after-turn-w71', NOTHING_READ, 'a finished turn draws no progress mark'),
  'idle-bigusage-w80': live('idle-bigusage-w80', NOTHING_READ, 'a finished turn draws no progress mark'),
  // Red before the fix: `ctrl+p commands` is not on the footer.
  'running-w40': live('running-w40', MARK),
  'running-w43': live('running-w43', MARK),
  'running-w44': live('running-w44', MARK),
  'running-w50': live('running-w50', MARK),
  'running-w60': live('running-w60', MARK),
  'running-w71': live('running-w71', MARK),
  'armed-w40': live('armed-w40', MARK),
  'armed-w60': live('armed-w60', MARK),
  'armed-w79': live('armed-w79', MARK),
  // Read before the fix too.
  'running-w72': live('running-w72', MARK),
  'running-w80': live('running-w80', MARK),
  // Red before the fix: everything below Claude's footer is cut from `lastLines`.
  "running-w40, Claude's footer in the reply": {
    raw: () => underReply('running-w40', [CLAUDE_FOOTER]),
    expected: MARK,
  },
  "running-w72, Claude's footer in the reply": {
    raw: () => underReply('running-w72', [CLAUDE_FOOTER]),
    expected: MARK,
  },
  "running-w80, Claude's footer in the reply": {
    raw: () => underReply('running-w80', [CLAUDE_FOOTER]),
    expected: MARK,
  },
  // Green before the fix; red when the fix reads too much.
  'reply ends in a border and a mark, no box row': {
    raw: () => endingIn('idle-after-turn-w40', ['    ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀', '     ■■■■⬝⬝⬝⬝ esc interrupt']),
    expected: NOTHING_READ,
    alike: NOT_A_MARK,
  },
  'reply ends in a mark alone': {
    raw: () => endingIn('idle-after-turn-w40', ['     ■■■■⬝⬝⬝⬝ esc interrupt']),
    expected: NOTHING_READ,
    alike: NOT_A_MARK,
  },
  'reply quotes a running box, the real box is idle (w40)': {
    raw: () => under('idle-after-turn-w40', 'OK FIRST done.', QUOTED_RUNNING_BOX),
    expected: NOTHING_READ,
    alike: NOT_A_MARK,
  },
};

// ---------------------------------------------------------------------------
// Whether the TUI is still there
// ---------------------------------------------------------------------------

export interface LivenessReading {
  alive: boolean;
}
const ALIVE: LivenessReading = { alive: true };
const EXITED: LivenessReading = { alive: false };

/** The 40-column footer with a branch whose name ends in `#`. */
const FOOTER_ENDS_IN_HASH = ' /…/xxxxxxxxxxxxx/tmp/probe/repo:fix#';
/** The same with the path's other two beginnings: under the home directory, and cut at its front. */
const HOME_FOOTER_ENDS_IN_HASH = ' ~/…/tmp/probe/repo:fix#';
const CUT_FOOTER_ENDS_IN_HASH = ' …/tmp/probe/repo:fix#';
const SHELL_ROW = 'user@mac repo % ';
/** What a shell can leave on the footer's own row. */
const SHELL_ON_FOOTER = ['~/repo % ', 'bash-3.2$ ', '# '] as const;
/** The three widths, each on a saved screen whose last row is its footer. */
const FOOTER_WIDTHS = { w40: 'idle-after-turn-w40', w72: 'running-w72', w80: 'idle-bigusage-w80' } as const;

export const LIVENESS_NEUTRAL = 'idle-after-turn-w40';
export const LIVENESS_SCREENS: Record<string, Entry<LivenessReading>> = {
  'idle-after-turn-w40': live('idle-after-turn-w40', ALIVE),
  // Red before the fix: read as an exited shell, and the launch line typed into the TUI.
  'idle-after-turn-w40, footer ends in #': {
    raw: () => withFooter('idle-after-turn-w40', FOOTER_ENDS_IN_HASH),
    expected: ALIVE,
    alike: 'the claim of the row: the name of the branch does not decide whether the TUI is there',
  },
  'idle-after-turn-w40, footer starts with ~ and ends in #': {
    raw: () => withFooter('idle-after-turn-w40', HOME_FOOTER_ENDS_IN_HASH),
    expected: ALIVE,
    alike: 'the claim of the row: a path under the home directory is a footer too',
  },
  'idle-after-turn-w40, footer starts with …/ and ends in #': {
    raw: () => withFooter('idle-after-turn-w40', CUT_FOOTER_ENDS_IN_HASH),
    expected: ALIVE,
    alike: 'the claim of the row: a path cut at its front is a footer too',
  },
  // Green before the fix; red when the fix reads too much.
  ...Object.fromEntries(
    ['idle-after-turn-w40', 'idle-after-turn-w60', 'idle-after-turn-w71'].map((name) => [
      `${name}, a shell row below the footer`,
      { raw: () => withRowBelow(name, SHELL_ROW), expected: EXITED },
    ])
  ),
  ...Object.fromEntries(
    Object.entries(FOOTER_WIDTHS).flatMap(([width, name]) =>
      SHELL_ON_FOOTER.map((prompt) => [
        `${width}, the footer's row is the shell's "${prompt}"`,
        { raw: () => withFooter(name, prompt), expected: EXITED },
      ])
    )
  ),
  'w40, the footer\'s row is the shell\'s "  mac% "': {
    raw: () => withFooter('idle-after-turn-w40', '  mac% '),
    expected: EXITED,
  },
  'reply ends in a border and an indented path, no box row': {
    raw: () => endingIn('idle-after-turn-w40', ['    ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀', '  /repo:fix#']),
    expected: EXITED,
  },
};

// ---------------------------------------------------------------------------
// What the fix may not move
// ---------------------------------------------------------------------------

export interface PinnedReading {
  /** The open dialog's title, or null. */
  title: string | null;
  /** Whether the composer is taken to be on screen. */
  visible: boolean;
  modelRow: string | null;
  /** Whether the status is `ready`. */
  ready: boolean;
}

/**
 * Every saved screen: file, title, visible, model row, ready. Taken from the product
 * at develop 38e1f50dd (this fix's base), not reasoned out: the claim is only that
 * they stay. `idle-bigusage-w80` is the one a wider reading of the footer turns into
 * a pane a send types into.
 */
const PINNED_ROWS: readonly (readonly [string, string | null, boolean, string | null, boolean])[] = [
  ['opencode-v2-agent-mode-3038/completion-row-only.txt', null, false, null, true],
  ['opencode-v2-agent-mode-3038/home-build.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-agent-mode-3038/home-plan.txt', null, true, 'Plan · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-agent-mode-3038/session-build.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-agent-mode-3038/session-palette.txt', 'Commands', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-agent-mode-3038/session-plan.txt', null, true, 'Plan · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-agent-mode-3038/session-question.txt', null, false, null, false],
  ['opencode-v2-body-numbered-list-2991/uat-tc04-pane.txt', null, true, 'Build · GPT-5.6 Luna GitHub Copilot', true],
  ['opencode-v2-dialogs-2984/commands.txt', 'Commands', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-dialogs-2984/numbered-reply.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-dialogs-2984/permission-after-digit.txt', null, false, null, false],
  ['opencode-v2-dialogs-2984/permission.txt', null, false, null, false],
  ['opencode-v2-dialogs-2984/question-answered-by-digit.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-dialogs-2984/question-under-quoted-dialog.txt', null, false, null, false],
  ['opencode-v2-dialogs-2984/question.txt', null, false, null, false],
  ['opencode-v2-dialogs-2984/quoted-dialog-reply.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-live-2934/boot-idle.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-live-2934/turn-done.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-live-2934/turn-running.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-live-2945/permission-required.txt', null, false, null, false],
  ['opencode-v2-live-2945/question-answered.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-live-2945/question.txt', null, false, null, false],
  ['opencode-v2-live-2945/turn-done-after-approval.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-live-2971/commands.txt', 'Commands', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-live-2971/select-agent.txt', 'Select agent', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-live-2971/select-model.txt', 'Select model', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-live-2971/select-variant-over-transcript.txt', 'Select variant', true, 'Build · Space Bunny Free OpenCode Zen', false],
  ['opencode-v2-live-2971/select-variant-typed.txt', 'Select variant', true, 'Build · Space Bunny Free OpenCode Zen', false],
  ['opencode-v2-live-2971/select-variant.txt', 'Select variant', true, 'Build · Space Bunny Free OpenCode Zen', false],
  ['opencode-v2-live-2971/sessions.txt', 'Sessions for repo', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-live-4175/esc-again-running.txt', null, true, 'Build · Claude Sonnet 5.5 GitHub Copilot', false],
  ['opencode-v2-live-4175/idle-after-turn.txt', null, true, 'Build · Claude Sonnet 5.5 GitHub Copilot', true],
  ['opencode-v2-live-4175/interrupted.txt', null, true, 'Build · Claude Sonnet 5.5 GitHub Copilot', true],
  ['opencode-v2-live-4175/long-done.txt', null, true, 'Build · Claude Sonnet 5.5 GitHub Copilot', true],
  ['opencode-v2-live-4175/long-running.txt', null, true, 'Build · Claude Sonnet 5.5 GitHub Copilot', false],
  ['opencode-v2-live-4175/quote-footer-done.txt', null, true, 'Build · Claude Sonnet 5.5 GitHub Copilot', true],
  ['opencode-v2-live-4705/armed-w40.ansi', null, false, 'Scripted · low', false],
  ['opencode-v2-live-4705/armed-w60.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/armed-w79.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/idle-after-turn-w40.ansi', null, false, 'Scripted · low', false],
  ['opencode-v2-live-4705/idle-after-turn-w60.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/idle-after-turn-w71.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/idle-bigusage-w80.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/p2-open.ansi', null, true, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/picker-models.ansi', 'Search models', true, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/running-w40.ansi', null, false, 'Scripted · low', false],
  ['opencode-v2-live-4705/running-w43.ansi', null, false, 'Scripted · low', false],
  ['opencode-v2-live-4705/running-w44.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/running-w50.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/running-w60.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/running-w71.ansi', null, false, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/running-w72.ansi', null, true, 'Build · Scripted Probe · low', false],
  ['opencode-v2-live-4705/running-w80.ansi', null, true, 'Build · Scripted Probe · low', false],
  ['opencode-v2-model-keys-2983/commands-ctrl-p.txt', 'Commands', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-model-keys-2983/home-esc-then-variant.txt', null, true, 'Build · Space Bunny Free OpenCode Zen · xhigh', true],
  ['opencode-v2-model-keys-2983/home.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-model-keys-2983/model-then-ctrl-p.txt', 'Select model', true, 'Build · Space Bunny Free OpenCode Zen · medium', false],
  ['opencode-v2-model-keys-2983/model-then-ctrl-t.txt', 'Select model', true, 'Build · Space Bunny Free OpenCode Zen · medium', false],
  ['opencode-v2-model-keys-2983/models-esc-then-commands.txt', 'Commands', true, 'Buil', false],
  ['opencode-v2-model-keys-2983/models-esc-then-variant.txt', null, true, 'Build · Space Bunny Free OpenCode Zen · high', true],
  ['opencode-v2-model-keys-2983/palette-esc-then-models.txt', 'Select model', true, 'Build · Space Bunny Free OpenCode Zen · medium', false],
  ['opencode-v2-model-keys-2983/palette-then-ctrl-t.txt', 'Commands', true, 'Buil', false],
  ['opencode-v2-model-keys-2983/palette-then-ctrl-x-m.txt', 'Commands', true, 'Build · Space Bunny Free OpenCode Zen · medium', false],
  ['opencode-v2-model-keys-2983/select-model-ctrl-x-m.txt', 'Select model', true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', false],
  ['opencode-v2-model-keys-2983/space-bunny-variant-dialog.txt', 'Select variant', true, 'Build · Space Bunny Free OpenCode Zen', false],
  ['opencode-v2-model-keys-2983/variant-ctrl-t-1.txt', null, true, 'Build · Space Bunny Free OpenCode Zen · low', true],
  ['opencode-v2-model-keys-2983/variant-default.txt', null, true, 'Build · Space Bunny Free OpenCode Zen', true],
  ['opencode-v2-start-model-4775/existing-1.4s.screen', null, true, 'Build · deepseek-v4.1-flash (unavailable) opencode-go · max', true],
  ['opencode-v2-start-model-4775/existing-12s.screen', null, true, 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max', true],
  ['opencode-v2-start-model-4775/existing-1s.screen', null, true, 'Build · deepseek-v4.1-flash (unavailable) opencode-go · max', true],
  ['opencode-v2-start-model-4775/existing-2s.screen', null, true, 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max', true],
  ['opencode-v2-start-model-4775/existing-5s.screen', null, true, 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max', true],
  ['opencode-v2-start-model-4775/existingnarrow-1.4s.screen', null, false, 'DeepSeek V4.1 Flash 1017 · max', false],
  ['opencode-v2-start-model-4775/existingnarrow-12s.screen', null, false, 'DeepSeek V4.1 Flash 1017 · max', false],
  ['opencode-v2-start-model-4775/existingnarrow-1s.screen', null, false, 'deepseek-v4.1-flash (unavail… · max', false],
  ['opencode-v2-start-model-4775/existingnarrow-2s.screen', null, false, 'DeepSeek V4.1 Flash 1017 · max', false],
  ['opencode-v2-start-model-4775/existingnarrow-5s.screen', null, false, 'DeepSeek V4.1 Flash 1017 · max', false],
  ['opencode-v2-start-model-4775/narrow-1.4s.screen', null, true, 'Gemini 4 Hydrogen · high', true],
  ['opencode-v2-start-model-4775/narrow-12s.screen', null, true, 'DeepSeek V4.1 Flash 1017 · max', true],
  ['opencode-v2-start-model-4775/narrow-1s.screen', null, true, 'Gemini 4 Hydrogen · high', true],
  ['opencode-v2-start-model-4775/narrow-2s.screen', null, true, 'DeepSeek V4.1 Flash 1017 · max', true],
  ['opencode-v2-start-model-4775/narrow-5s.screen', null, true, 'DeepSeek V4.1 Flash 1017 · max', true],
  ['opencode-v2-start-model-4775/novariant-1.4s.screen', null, true, 'Build · Step 5 OpenCode Go', true],
  ['opencode-v2-start-model-4775/novariant-12s.screen', null, true, 'Build · Step 5 OpenCode Go', true],
  ['opencode-v2-start-model-4775/novariant-1s.screen', null, true, 'Build · Gemini 4 Hydrogen GitHub Copilot · high', true],
  ['opencode-v2-start-model-4775/novariant-2s.screen', null, true, 'Build · Step 5 OpenCode Go', true],
  ['opencode-v2-start-model-4775/novariant-5s.screen', null, true, 'Build · Step 5 OpenCode Go', true],
  ['opencode-v2-start-model-4775/product-1.4s.screen', null, true, 'Build · Gemini 4 Hydrogen GitHub Copilot · high', true],
  ['opencode-v2-start-model-4775/product-12s.screen', null, true, 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max', true],
  ['opencode-v2-start-model-4775/product-1s.screen', null, true, null, true],
  ['opencode-v2-start-model-4775/product-2s.screen', null, true, 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max', true],
  ['opencode-v2-start-model-4775/product-5s.screen', null, true, 'Build · DeepSeek V4.1 Flash 1017 OpenCode Go · max', true],
  ['opencode-v2-usage-2981/pane-turn1-2.0.18.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
  ['opencode-v2-usage-2981/pane-turn2-2.0.18.txt', null, true, 'Build · LongCat 2.5 Preview Free OpenCode Zen', true],
];
export const PINNED_NEUTRAL = `${LIVE}/idle-bigusage-w80.ansi`;
export const PINNED: Record<string, PinnedReading> = Object.fromEntries(
  PINNED_ROWS.map(([file, title, visible, modelRow, ready]) => [file, { title, visible, modelRow, ready }])
);

export const expectedStatus = (row: Record<string, unknown>): StatusReading =>
  STATUS_SCREENS[row.screen as string].expected;
export const expectedLiveness = (row: Record<string, unknown>): LivenessReading =>
  LIVENESS_SCREENS[row.screen as string].expected;
export const expectedPinned = (row: Record<string, unknown>): PinnedReading => PINNED[row.screen as string];
