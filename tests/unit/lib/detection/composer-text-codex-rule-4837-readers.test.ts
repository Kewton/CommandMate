/**
 * Issue #4837: every other reader of the codex composer, on the layout that
 * draws it between two rules — and on the old layout, held to what the code
 * before the fix answered.
 *
 *  - the clear (`clearComposer`): what it sends, when it refuses, what it logs
 *    as discarded;
 *  - the sender's reads around Enter (`submit-composer-read.ts` and the two
 *    callers that take its region) and the send itself, tmux mocked;
 *  - the residue check after an unconfirmed send (the two calls
 *    `composerStillHolds` in `send-user-message.ts` makes);
 *  - the session status and Auto-Yes's "is the composer on screen";
 *  - `old-form-golden.json`: every frame without the two rules, every mouth.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/tmux/tmux', () => ({
  sendKeys: vi.fn().mockResolvedValue(undefined),
  sendSpecialKeys: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn().mockResolvedValue(''),
  clearInputLine: vi.fn().mockResolvedValue(undefined),
  clearComposerLine: vi.fn().mockResolvedValue(undefined),
  clearComposerPasteToken: vi.fn().mockResolvedValue(undefined),
  exactTarget: (name: string) => `=${name}:`,
}));
vi.mock('@/lib/tmux/tmux-capture-cache', () => ({ invalidateCache: vi.fn() }));

import {
  extractComposerText,
  findCodexLiveComposerRow,
  readCodexComposerFrom,
} from '@/lib/detection/composer-text';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import { normalizeFrame } from '@/lib/detection/tools/frame';
import { stripAnsi } from '@/lib/detection/cli-patterns';
import { clearComposer } from '@/lib/session/composer-clear';
import { composerHoldsMessage } from '@/lib/session/send-attempt-state';
import { resolveComposerSpec } from '@/lib/cli-tools/composer-spec';
import {
  classifyPasteLanded,
  classifySubmitWithRule,
  readSubmitComposer,
  VERIFY_WINDOW_LINES,
  withoutTrailingBlankRows,
} from '@/lib/cli-tools/submit-composer-read';
import { codexComposerShowsWholeBody } from '@/lib/cli-tools/submit-verified-sender-composer';
import { sendMessageWithSubmitVerification } from '@/lib/cli-tools/submit-verified-sender';
import { judgeEnterFallback } from '@/lib/polling/auto-yes-enter-fallback';
import { capturePane, clearComposerLine, sendKeys, sendSpecialKeys } from '@/lib/tmux/tmux';
import {
  BOUNDED_SHAPES,
  PARTS,
  buildFrame,
  frameOf,
  typedText,
  type BoundedShapeId,
  type ContentId,
} from './composer-text-codex-rule-4837.oracle';
import { frameByName, readEveryMouth, type OldFormGolden } from '../../../fixtures/codex-composer-rule-4837/old-form';

const SPEC = resolveComposerSpec('codex');
const IDLE = frameOf('rule-bounded', 'placeholder');
const SHAPES = Object.keys(BOUNDED_SHAPES) as BoundedShapeId[];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('Issue #4837: the clear', () => {
  /** Frames in order (the last repeats), and the passes sent between them. */
  async function run(frames: string[]): Promise<{ result: Awaited<ReturnType<typeof clearComposer>>; keys: string }> {
    let i = 0;
    const keys: string[] = [];
    const result = await clearComposer('s-4837', 'codex', {
      capture: async () => frames[Math.min(i++, frames.length - 1)],
      sendClear: async () => void keys.push('U'),
      sendClearPasteToken: async () => void keys.push('B'),
      delay: async () => undefined,
    });
    return { result, keys: keys.join('') };
  }

  it.each(SHAPES)('an empty composer is cleared with no key sent (%s)', async (shape) => {
    const { result, keys } = await run([frameOf(shape, 'placeholder')]);
    if (shape === 'rule-plain') {
      // Refused, as before #4837: a rule without colour or dim cannot be told from typed `─`.
      expect(result).toMatchObject({ cleared: false, passes: 12, state: 'content' });
      return;
    }
    expect(result).toEqual({ cleared: true, passes: 0, state: 'ghost', remainingText: '', discardedText: '' });
    expect(keys).toBe('');
  });

  it.each(['one-line', 'multi-line', 'five-paragraphs', 'column-0-rule-full-width'] as ContentId[])(
    'typed text no pass removes is refused after twelve, and only it is reported (%s)',
    async (content) => {
      const { result, keys } = await run([frameOf('rule-bounded', content)]);
      const text = typedText(content);
      expect(result).toEqual({ cleared: false, passes: 12, state: 'content', remainingText: text, discardedText: text });
      expect(keys).toBe('U'.repeat(12));
    }
  );

  it('stops at the pass that emptied it; the discarded text is what was typed, without rules or footer', async () => {
    const { result, keys } = await run([
      frameOf('rule-bounded', 'multi-line'),
      buildFrame('rule-bounded', [`${PARTS.glyph} first line`, '  second line']),
      buildFrame('rule-bounded', [`${PARTS.glyph} first line`]),
      IDLE,
    ]);
    expect(result).toEqual({
      cleared: true,
      passes: 3,
      state: 'ghost',
      remainingText: '',
      discardedText: 'first line\nsecond line\nthe last line, directly above the closing rule',
    });
    expect(keys).toBe('UUU');
  });

  it('a lone paste placeholder gets BSpace, one with text after it or a second one gets C-u (#3937)', async () => {
    expect((await run([frameOf('rule-bounded', 'paste-token'), IDLE])).keys).toBe('B');
    expect((await run([frameOf('rule-bounded', 'paste-token-then-typed'), IDLE])).keys).toBe('U');
    expect((await run([frameOf('rule-bounded', 'paste-two-tokens'), IDLE])).keys).toBe('U');
  });
});

describe('Issue #4837: reading down from a known composer row', () => {
  it.each(['one-line', 'multi-line', 'five-paragraphs', 'starts-on-row-2', 'column-0-rule-full-width'] as ContentId[])(
    'readCodexComposerFrom stops above the closing rule (%s)',
    (content) => {
      const rows = frameOf('rule-bounded', content).split('\n');
      const row = findCodexLiveComposerRow(rows);
      expect(stripAnsi(rows[row])).toMatch(/^›/);
      expect(readCodexComposerFrom(rows, row)).toEqual({ state: 'content', text: typedText(content) });
    }
  );
});

describe('Issue #4837: the reads around Enter', () => {
  const BODIES: ContentId[] = [
    'one-line',
    'multi-line',
    'three-paragraphs',
    'five-paragraphs',
    'starts-on-row-2',
    'wrapped',
    'rows-45',
    'chars-2700',
    'slash',
    'column-0-rule-full-width',
  ];

  it.each(BODIES)('the whole body in the composer: landed, whole, and still pending (%s)', (content) => {
    const frame = frameOf('rule-bounded', content);
    const body = typedText(content);
    expect(classifyPasteLanded(frame, 'codex', body)).toBe('landed');
    expect(codexComposerShowsWholeBody(frame, body, SPEC)).toBe(true);
    expect(classifySubmitWithRule(frame, 'codex', body)).toEqual({ state: 'pending', rule: 'D' });
  });

  it.each(['echo-bold-1', 'echo-bold-2', 'echo-bold-3', 'conversation-above', 'footer-0', 'footer-3'] as BoundedShapeId[])(
    'whatever is around the box (%s)',
    (shape) => {
      const frame = frameOf(shape, 'multi-line');
      expect(classifyPasteLanded(frame, 'codex', typedText('multi-line'))).toBe('landed');
      expect(codexComposerShowsWholeBody(frame, typedText('multi-line'), SPEC)).toBe(true);
    }
  );

  it('the echo of the last message touching the opening rule is not read as the composer', () => {
    const frame = frameOf('echo-bold-no-blank', 'one-line');
    expect(classifyPasteLanded(frame, 'codex', 'hello world')).toBe('landed');
    expect(codexComposerShowsWholeBody(frame, 'hello world', SPEC)).toBe(true);
  });

  it('part of the body is pasting, the body plus more is a mismatch', () => {
    const body = typedText('multi-line');
    expect(classifyPasteLanded(buildFrame('rule-bounded', [`${PARTS.glyph} first line`]), 'codex', body)).toBe('pasting');
    expect(codexComposerShowsWholeBody(buildFrame('rule-bounded', [`${PARTS.glyph} first line`]), body, SPEC)).toBe(false);
    expect(classifyPasteLanded(frameOf('rule-bounded', 'multi-line'), 'codex', 'first line\nsecond line')).toBe('mismatch');
  });

  it('a collapsed paste is compared by its count', () => {
    const frame = frameOf('rule-bounded', 'paste-token');
    expect(classifyPasteLanded(frame, 'codex', 'x'.repeat(3575))).toBe('landed');
    expect(classifyPasteLanded(frame, 'codex', 'x'.repeat(4000))).toBe('pasting');
    expect(classifyPasteLanded(frameOf('rule-bounded', 'paste-token-then-typed'), 'codex', 'x'.repeat(3575))).toBe('mismatch');
  });

  it.each(SHAPES)('after the submit the box is idle: submitted, and nothing of the body is seen (%s)', (shape) => {
    for (const content of ['placeholder', 'bare'] as const) {
      const frame = frameOf(shape, content);
      // The body is the echoed one, so an echo taken for the composer would be `pending`.
      expect(classifySubmitWithRule(frame, 'codex', 'sent message body').state).toBe('submitted');
      expect(classifyPasteLanded(frame, 'codex', 'sent message body')).toBe('unseen');
    }
  });

  it('more than four blocks and above the window: text that is not the body is not read as an empty composer', () => {
    // `›` empty, then a full-width column-0 rule and five tall paragraphs.
    const typed = ['─'.repeat(200), ...Array.from({ length: 5 }, (_, i) => ['', `  stray ${i} a`, `  stray ${i} b`, `  stray ${i} c`]).flat()];
    const frame = buildFrame('rule-bounded', [PARTS.glyph, ...typed]);
    const lines = withoutTrailingBlankRows(stripAnsi(frame).split('\n'));
    const read = readSubmitComposer(frame, 'codex', SPEC.reader, lines, lines.slice(-VERIFY_WINDOW_LINES), 'a body');
    expect(read).toMatchObject({ kind: 'text', outsideWindow: true });
    expect((read as { region: string }).region).not.toContain('for agents');
    expect(classifySubmitWithRule(frame, 'codex', 'a body')).toEqual({ state: 'indeterminate', rule: 'F-outside' });
  });

  it('the same with a blank second row: the `›` row alone is not read as an empty composer', () => {
    const typed = Array.from({ length: 5 }, (_, i) => ['', `  stray ${i} a`, `  stray ${i} b`, `  stray ${i} c`]).flat();
    const frame = buildFrame('rule-bounded', [PARTS.glyph, ...typed]);
    expect(classifySubmitWithRule(frame, 'codex', 'a body')).toEqual({ state: 'indeterminate', rule: 'F-outside' });
  });

  it('the residue check sees the message in the composer, and not in its echo above an empty one', () => {
    const held = extractComposerText(frameOf('echo-bold-2', 'one-line'), 'codex');
    expect(held.state === 'content' && composerHoldsMessage(held.text, 'hello world')).toBe(true);
    const sent = extractComposerText(frameOf('echo-bold-2', 'placeholder'), 'codex');
    expect(sent.state === 'content' && composerHoldsMessage(sent.text, 'sent message body')).toBe(false);
  });
});

describe('Issue #4837: a send into the rule-bounded composer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A pane whose composer shows `before` until text is typed, the body until Enter, then nothing. */
  async function send(before: string, body: string): Promise<unknown> {
    let pane = before;
    vi.mocked(capturePane).mockImplementation((async () => pane) as never);
    vi.mocked(sendKeys).mockImplementation((async (_session: string, text: string) => {
      if (text !== '') pane = buildFrame('rule-bounded', [`${PARTS.glyph} ${text}`]);
    }) as never);
    vi.mocked(sendSpecialKeys).mockImplementation((async (_session: string, keys: string[]) => {
      if (keys.includes('Enter')) pane = frameOf('echo-bold-1', 'placeholder');
    }) as never);
    const settled = sendMessageWithSubmitVerification({ sessionName: 'mcbd-codex-4837', message: body, cliToolId: 'codex' }).then(
      () => null,
      (error: unknown) => error
    );
    await vi.runAllTimersAsync();
    return settled;
  }

  it('an idle composer: the body is typed and submitted, nothing is cleared', async () => {
    expect(await send(IDLE, 'hello world')).toBeNull();
    expect(clearComposerLine).not.toHaveBeenCalled();
    expect(vi.mocked(sendKeys).mock.calls.map((call) => call[1])).toContain('hello world');
  });

  it('a composer that keeps its typed text: refused, the body is not typed', async () => {
    const error = await send(frameOf('rule-bounded', 'one-line'), 'another body');
    expect((error as Error).message).toMatch(/still holds unsent text after 12 clear passes/);
    expect(vi.mocked(sendKeys).mock.calls.map((call) => call[1])).not.toContain('another body');
  });
});

describe('Issue #4837: the session status and Auto-Yes', () => {
  // A record of today's verdict, not a claim that it is right: the closing rule is the
  // last row above the status bar, which `detect.ts` branch 2.7 C reads as codex
  // working. Same before and after #4837, which does not touch the detector.
  // Issue #4839 fixes the verdict and changes this row to `ready/input_prompt`.
  it.each(['placeholder', 'one-line', 'multi-line'] as ContentId[])(
    'the session verdict of an idle codex does not move with this fix (%s)',
    (content) => {
      const status = detectSessionStatus(frameOf('conversation-above', content), 'codex');
      expect(`${status.status}/${status.reason}`).toBe('running/thinking_indicator');
      expect(status.hasActivePrompt).toBe(false);
    }
  );

  it("the live region's composer ends on its last typed row", () => {
    const frame = normalizeFrame(frameOf('conversation-above', 'multi-line'), 'codex');
    const { startRow, composerEndRow } = frame.liveRegion;
    expect(frame.contentLines[startRow]).toBe('› first line');
    expect(frame.contentLines[composerEndRow ?? -1]).toMatch(/directly above the closing rule$/);
  });

  it('the composer is on screen, so the Enter fallback is not eligible', () => {
    // An option row of a list codex's dialog rules decline, left above a live composer.
    for (const content of ['placeholder', 'one-line'] as const) {
      expect(judgeEnterFallback('codex', frameOf('dialog-above', content), { NODE_ENV: 'test' })).toMatchObject({
        eligible: false,
        reason: 'composer-visible',
      });
    }
  });
});

describe('Issue #4837: every frame without the two rules answers as it did before the fix', () => {
  // Read only. There is no way to rewrite the file from here (see generate-golden.ts).
  const golden = JSON.parse(
    readFileSync(path.resolve(__dirname, '../../../fixtures/codex-composer-rule-4837/old-form-golden.json'), 'utf8')
  ) as OldFormGolden;

  it('the golden is the one taken from develop before the fix', () => {
    expect(golden.generatedFrom).toBe('d6a078a6bec8ba5d8b1bb3ae41869eafd54e5b7e');
    expect(golden.frameCount).toEqual({ codex: 122, claude: 37 });
    expect(golden.frames).toHaveLength(159);
    expect(golden.mouths).toHaveLength(15);
  });

  it.each(golden.frames.map(({ tool, frame, answers }) => [tool, frame, answers] as const))(
    '%s %s',
    async (tool, frame, answers) => {
      expect(Object.keys(answers)).toEqual(golden.mouths);
      expect(await readEveryMouth(frameByName(frame), tool)).toEqual(answers);
    }
  );
});
