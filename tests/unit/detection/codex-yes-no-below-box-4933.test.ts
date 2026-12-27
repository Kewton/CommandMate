/**
 * codex: a `(y/n)` drawn under the input box, and one that only ends the thread's
 * name in the footer there (Issue #4933).
 *
 * The status reading dropped every yes/no on a pane whose composer is at the bottom,
 * so a question drawn under the box went unseen and a send went through. The reading
 * right before an answer and the one History shares took the opposite side: a thread
 * whose name ends in `(y/n)` was a question to them.
 *
 * The screens and their answers come from `codex-yes-no-below-box-4933.oracle.ts`.
 * All three readings are real and are compared together, so a failing row shows
 * which of them is off. `[先に赤]` marks a row that fails before the fix, `[対照]`
 * one that holds before and after it.
 *
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Every call that would type into a pane, by the function's own name. */
const typing = vi.hoisted(() => {
  const calls: string[] = [];
  const recorded = (name: string) => async (): Promise<void> => { calls.push(name); };
  return { calls, recorded };
});
const pane = vi.hoisted(() => ({ frame: '' }));
vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  readPaneForeground: async () => 'other' as const,
  capturePane: vi.fn(async () => pane.frame),
  sendKeys: typing.recorded('sendKeys'),
  sendSpecialKeys: typing.recorded('sendSpecialKeys'),
  sendSpecialKey: typing.recorded('sendSpecialKey'),
  sendSpecialKeysAndInvalidate: typing.recorded('sendSpecialKeysAndInvalidate'),
  sendDirectInputAndInvalidate: typing.recorded('sendDirectInputAndInvalidate'),
  clearInputLine: typing.recorded('clearInputLine'),
  clearComposerLine: typing.recorded('clearComposerLine'),
  clearComposerPasteToken: typing.recorded('clearComposerPasteToken'),
}));

import { detectSessionStatus } from '@/lib/detection/status-detector';
import { assessPromptAnswerability } from '@/lib/polling/auto-yes-dialog-gate';
import { detectPromptWithOptions } from '@/lib/polling/response-checker';
import { recheckComposerBeforeInput } from '@/lib/session/composer-clear';
import { INPUT_RECHECK_PROMPT_WAITING_CODE } from '@/lib/session/send-attempt-types';
import { capturePane } from '@/lib/tmux/tmux';
import { defineTableTest, type AxisSpec } from '@tests/helpers/table-test';
import {
  CONTROL_NEUTRAL,
  CONTROL_SCREENS,
  expectedReadings,
  FORM_NAMES,
  frameOf,
  pinsStatus,
  QUESTION_FRAME,
  QUESTION_FRAME_WITHOUT_IT,
  RED_NEUTRAL,
  RED_SCREENS,
  SAME_AS_CONTROL_NEUTRAL,
  SAME_AS_RED_NEUTRAL,
  type Answer,
  type Observed,
} from './codex-yes-no-below-box-4933.oracle';

/** What a reading publishes: nothing of a prompt it does not call one. */
function published(asks: boolean, prompt: object | undefined): Answer {
  const { question, defaultOption } = (asks ? prompt ?? {} : {}) as { question?: string; defaultOption?: string };
  return { asks, question: question ?? null, defaultOption: defaultOption ?? null };
}

function observe(row: Record<string, unknown>): Observed {
  const raw = frameOf(row);
  const status = detectSessionStatus(raw, 'codex');
  const answer = assessPromptAnswerability('codex', raw).promptCheck;
  const history = detectPromptWithOptions(raw, 'codex');
  return {
    status: {
      ...published(status.hasActivePrompt, status.promptDetection.promptData),
      waiting: status.status === 'waiting',
      word: pinsStatus(row) ? status.status : null,
    },
    answer: published(answer.isPrompt, answer.promptData),
    history: published(history.isPrompt, history.promptData),
  };
}

const FORM_AXIS: AxisSpec = { values: FORM_NAMES, neutral: '(y/n)' };

defineTableTest<Observed>({
  name: 'Issue #4933: codex, a yes/no under the input box, screens misread before the fix',
  axes: {
    screen: {
      values: RED_SCREENS.map(({ id }) => id),
      neutral: RED_NEUTRAL,
      label: (value) => `[先に赤] ${String(value)}`,
      alike: SAME_AS_RED_NEUTRAL,
    },
    form: FORM_AXIS,
  },
  oracle: expectedReadings,
  run: observe,
});

defineTableTest<Observed>({
  name: 'Issue #4933: codex, a yes/no around the input box, screens the fix leaves as they are',
  axes: {
    screen: {
      values: CONTROL_SCREENS.map(({ id }) => id),
      neutral: CONTROL_NEUTRAL,
      label: (value) => `[対照] ${String(value)}`,
      alike: SAME_AS_CONTROL_NEUTRAL,
    },
    form: FORM_AXIS,
  },
  oracle: expectedReadings,
  run: observe,
});

describe('Issue #4933: the pane is read again right before a send types', () => {
  beforeEach(() => {
    typing.calls.length = 0;
    vi.mocked(capturePane).mockClear();
  });

  it('[先に赤] a question under the box refuses the send, and no key is typed', async () => {
    pane.frame = QUESTION_FRAME;
    await expect(recheckComposerBeforeInput('mcbd-codex-w', 'codex'))
      .rejects.toMatchObject({ code: INPUT_RECHECK_PROMPT_WAITING_CODE });
    expect(capturePane).toHaveBeenCalledTimes(1);
    expect(typing.calls).toEqual([]);
  });

  it('[対照] the same screen without the question is handed on to the send', async () => {
    pane.frame = QUESTION_FRAME_WITHOUT_IT;
    await expect(recheckComposerBeforeInput('mcbd-codex-w', 'codex')).resolves.toBe(QUESTION_FRAME_WITHOUT_IT);
    expect(capturePane).toHaveBeenCalledTimes(1);
    expect(typing.calls).toEqual([]);
  });
});
