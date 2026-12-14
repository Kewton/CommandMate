/**
 * Issue #4837: codex draws its composer between two grey rules with the footer
 * directly under them, and every send was refused — the rules and the footer
 * were read as unsent text.
 *
 * Two tables; the frames and the expectations are the oracle's, built from the
 * typed rows and not from a reading of the frame:
 *
 *  - bounded: shape x content through the three readers. Red before the fix:
 *    every bounded shape (chrome in `text`, or no composer, or the echo of a
 *    sent message taken for the composer). Green before and after: `old-no-rule`.
 *    The IDs are in `tests/fixtures/codex-composer-rule-4837/red-before-fix.json`.
 *  - unbounded: a missing / short / too-distant rule keeps the reading it had,
 *    so typed text never turns into an empty composer. Green before and after.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { extractComposerText, extractLiveComposerText } from '@/lib/detection/composer-text';
import { readClearComposer } from '@/lib/session/composer-clear';
import {
  BOUNDED_SHAPES,
  CONTENT_IDS,
  PARTS,
  SHAPE_IDS,
  TYPED_CONTENT_IDS,
  UNBOUNDED_CONTENT_IDS,
  UNBOUNDED_SHAPE_IDS,
  buildFrame,
  expectedReadings,
  expectedUnbounded,
  frameOf,
  type ContentId,
  type Reading,
  type Readings,
  type ShapeId,
  type UnboundedShapeId,
} from './composer-text-codex-rule-4837.oracle';

const id = (value: unknown): string => String(value);

defineTableTest<Readings>({
  name: 'Issue #4837: a codex composer bounded by two rules reads as its typed text',
  axes: {
    shape: {
      values: SHAPE_IDS,
      neutral: 'rule-bounded',
      label: id,
      alike: Object.keys(BOUNDED_SHAPES)
        .filter((value) => value !== 'rule-bounded')
        .map((value) => ({
          value,
          reason: 'the claim of the row: what is drawn around the box must not move its reading',
        })),
    },
    content: {
      values: CONTENT_IDS,
      neutral: 'placeholder',
      label: id,
      alike: [{ value: 'placeholder-padded', reason: 'blank columns after a placeholder are not text' }],
    },
  },
  oracle: expectedReadings as (row: Record<string, unknown>) => Readings,
  run: (row) => {
    const frame = frameOf(row.shape as ShapeId, row.content as ContentId);
    return {
      extract: extractComposerText(frame, 'codex') as Reading,
      live: extractLiveComposerText(frame, 'codex') as Reading,
      clear: readClearComposer(frame, 'codex') as Reading,
    };
  },
});

defineTableTest<Reading>({
  name: 'Issue #4837: a composer no pair of rules bounds keeps its reading',
  axes: {
    shape: { values: UNBOUNDED_SHAPE_IDS, neutral: 'top-rule-only', label: id },
    content: {
      values: UNBOUNDED_CONTENT_IDS,
      neutral: 'placeholder',
      label: id,
      alike: [{ value: 'bare', reason: 'both hold no typed text; only the chrome is read' }],
    },
  },
  oracle: expectedUnbounded as (row: Record<string, unknown>) => Reading,
  run: (row) =>
    readClearComposer(frameOf(row.shape as UnboundedShapeId, row.content as ContentId), 'codex') as Reading,
});

describe('Issue #4837: rows the two tables do not cross', () => {
  it.each(['placeholder', 'one-line'] as const)('blank pane rows under the footer change nothing (%s)', (content) => {
    const rows = content === 'placeholder' ? [`${PARTS.glyph} ${PARTS.placeholder}`] : [`${PARTS.glyph} hello world`];
    expect(readClearComposer(buildFrame('rule-bounded', rows, 30), 'codex')).toEqual(
      expectedReadings({ shape: 'rule-bounded', content }).clear
    );
  });

  it('a composer taller than the pane (its `›` row is scrolled off) is never read as empty', () => {
    const frame = buildFrame('rule-bounded', ['  continuation one', '  continuation two']);
    expect(readClearComposer(frame, 'codex')).toEqual({ state: 'no_composer', text: '' });
  });

  it('a popup drawn under the closing rule: up to three rows it is not text, above that the old reading stands', () => {
    const draw = (popup: string[]): string =>
      [PARTS.reply, '', `${PARTS.ruleSgr}${'─'.repeat(200)}`, `${PARTS.glyph} /st`, `${PARTS.ruleSgr}${'─'.repeat(200)}`, ...popup].join('\n');
    const popup = ['  /status  show status', '  /statusline  configure', '  /stop  stop', '  /style  style'];
    expect(readClearComposer(draw(popup.slice(0, 3)), 'codex')).toEqual({ state: 'content', text: '/st' });
    expect(readClearComposer(draw(popup), 'codex').text).toMatch(/^\/st\n─+\n\/status/);
  });

  it('the same bounded frame read as claude is not a codex composer', () => {
    // claude's own box reader wants `>` / `❯` under its rule.
    expect(extractComposerText(frameOf('rule-bounded', 'one-line'), 'claude')).toEqual({ state: 'no_composer', text: '' });
  });

  // Green before the fix too: typed text was never read as an empty composer,
  // and must not start to be (a send would then splice it, #1880).
  it.each(TYPED_CONTENT_IDS)('typed text is content for the clear in every shape (%s)', (content) => {
    const states = [...SHAPE_IDS, ...UNBOUNDED_SHAPE_IDS].map((shape) => [
      shape,
      readClearComposer(frameOf(shape, content), 'codex').state,
    ]);
    expect(states).toEqual([...SHAPE_IDS, ...UNBOUNDED_SHAPE_IDS].map((shape) => [shape, 'content']));
  });
});
