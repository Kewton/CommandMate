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

import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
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
import { walkTree } from '@tests/helpers/tolerant-walk';
import {
  CARRYING_NEUTRAL,
  CARRYING_SCREENS,
  CONTROL_NEUTRAL,
  CONTROL_SCREENS,
  expectedHanded,
  expectedReadings,
  FORM_NAMES,
  frameOf,
  pinsStatus,
  QUESTION_FRAME,
  QUESTION_FRAME_WITHOUT_IT,
  RED_NEUTRAL,
  RED_SCREENS,
  SAME_AS_CARRYING_NEUTRAL,
  SAME_AS_CONTROL_NEUTRAL,
  SAME_AS_RED_NEUTRAL,
  WRITTEN_OUT,
  type Answer,
  type Handed,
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

/** The whole prompt of each reading: published or not, nothing left out. */
function observeHanded(row: Record<string, unknown>): Handed {
  const raw = frameOf(row);
  const { promptCheck, refusal } = assessPromptAnswerability('codex', raw);
  const whole = (prompt: object | undefined): Record<string, unknown> | null => (prompt ? { ...prompt } : null);
  return {
    status: whole(detectSessionStatus(raw, 'codex').promptDetection.promptData),
    answer: whole(promptCheck.promptData),
    history: whole(detectPromptWithOptions(raw, 'codex').promptData),
    refusal,
  };
}

defineTableTest<Handed>({
  name: 'Issue #4933: codex, everything a question carries with a name ending in a yes/no above it',
  axes: {
    screen: {
      values: CARRYING_SCREENS,
      neutral: CARRYING_NEUTRAL,
      label: (value) => `[先に赤] ${String(value)}`,
      alike: SAME_AS_CARRYING_NEUTRAL,
    },
    form: FORM_AXIS,
  },
  oracle: expectedHanded,
  run: observeHanded,
});

describe('Issue #4933: one of those screens with what it carries written out', () => {
  it('[先に赤] every reading carries it, and so does the oracle', () => {
    expect(observeHanded(WRITTEN_OUT.row)).toEqual(WRITTEN_OUT.expected);
    expect(expectedHanded(WRITTEN_OUT.row)).toEqual(WRITTEN_OUT.expected);
  });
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

const TOOLS_DIR = path.resolve(__dirname, '../../../src/lib/detection/tools');

/**
 * How many times a source names `composerAtBottom` in code. Comments do not count;
 * a destructured name and a quoted key do.
 */
function readsOfComposerAtBottom(source: string): number {
  let reads = 0;
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'composerAtBottom') reads++;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('detect.ts', source, ts.ScriptTarget.Latest, true));
  return reads;
}

/**
 * Whether a prompt is a quotation is decided in one place, `isQuotedPrompt` in
 * `tools/live-region.ts`. A `detect.ts` that asks `composerAtBottom` for itself may
 * decide it a second time, which is how codex's status came to miss these questions.
 *
 * This finds a reference added by accident, and no more: a copy of the decision under
 * another name, or in another file, goes unseen.
 */
describe('Issue #4933: which detectors ask for themselves whether the composer is at the bottom', () => {
  it('[対照] one line added to a detector is one more read, and a comment is none', () => {
    const source = readFileSync(path.join(TOOLS_DIR, 'codex/detect.ts'), 'utf8');
    const before = readsOfComposerAtBottom(source);
    for (const line of [
      "export const added = (frame: NormalizedFrame) => liveRegionOf(frame, 'codex').composerAtBottom;",
      'export const added = ({ composerAtBottom }: LiveRegion) => 1;',
      "export const added = (region: LiveRegion) => region['composerAtBottom'];",
    ]) {
      expect(readsOfComposerAtBottom(`${source}\n${line}\n`), line).toBe(before + 1);
    }
    for (const comment of ['// composerAtBottom', '/** {@link LiveRegion.composerAtBottom} */']) {
      expect(readsOfComposerAtBottom(`${source}\n${comment}\n`), comment).toBe(before);
    }
  });

  it('[対照] only the detectors on the list do, as many times as it says', () => {
    const found: Record<string, number> = {};
    walkTree(TOOLS_DIR, (full, name, stat) => {
      if (stat.isDirectory() || name !== 'detect.ts') return;
      const reads = readsOfComposerAtBottom(readFileSync(full, 'utf8'));
      if (reads > 0) found[path.relative(TOOLS_DIR, full).split(path.sep).join('/')] = reads;
    });
    // Written by hand. codex: its dialog branches, `isStalePrompt`, `detectDialog`.
    expect(found).toEqual({ 'codex/detect.ts': 3, 'command-code/detect.ts': 1 });
  });
});
