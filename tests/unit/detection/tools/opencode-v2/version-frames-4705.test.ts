/**
 * Issue #4705, part 1: OpenCode V2 2.4 on a pane narrower than 72 columns.
 *
 * The footer drops `ctrl+p commands` there, and the running hint was read only next
 * to those words, so a running turn was `running` for want of any reading; and a
 * footer that ends like a shell prompt (a branch named `…#`) made a live TUI an
 * exited one. The screens and the answers are the oracle's.
 *
 *  - status, liveness: the rows the oracle marks "red before the fix" are red
 *    there; the others are green before and after, and turn red when the fix reads
 *    more than the TUI's own box.
 *  - pinned: four answers on every saved `opencode-v2-*` screen, green before and
 *    after. No screen becomes one a send types into.
 *
 * @vitest-environment node
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineTableTest, type AlikeSpec } from '@tests/helpers/table-test';
import { resolveLivenessSpec } from '@/lib/cli-tools/liveness-spec';
import { findOpencodeV2DialogTitle, isOpencodeV2ComposerVisible, stripAnsi } from '@/lib/detection/cli-patterns';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import { judgeToolLiveness } from '@/lib/detection/tool-liveness';
import { readOpencodeV2ModelRow } from '@/lib/detection/tools/opencode-v2/patterns';
import {
  expectedLiveness,
  expectedPinned,
  expectedStatus,
  FIXTURES,
  LIVENESS_NEUTRAL,
  LIVENESS_SCREENS,
  PINNED,
  PINNED_NEUTRAL,
  saved,
  STATUS_NEUTRAL,
  STATUS_SCREENS,
  type LivenessReading,
  type PinnedReading,
  type StatusReading,
} from './version-frames-4705.oracle';

const id = (value: unknown): string => String(value);
const alikeOf = (screens: Record<string, { alike?: string }>): AlikeSpec[] =>
  Object.entries(screens).flatMap(([value, { alike }]) => (alike === undefined ? [] : [{ value, reason: alike }]));

defineTableTest<StatusReading>({
  name: 'Issue #4705: the progress mark under the box is a running turn, at any width',
  axes: {
    screen: {
      values: Object.keys(STATUS_SCREENS),
      neutral: STATUS_NEUTRAL,
      label: id,
      alike: alikeOf(STATUS_SCREENS),
    },
  },
  oracle: expectedStatus,
  run: (row) => {
    const { status, reason } = detectSessionStatus(STATUS_SCREENS[row.screen as string].raw(), 'opencode-v2');
    return { status, reason };
  },
});

defineTableTest<LivenessReading>({
  name: 'Issue #4705: a box, its border and its footer are a TUI that is still there',
  axes: {
    screen: {
      values: Object.keys(LIVENESS_SCREENS),
      neutral: LIVENESS_NEUTRAL,
      label: id,
      alike: alikeOf(LIVENESS_SCREENS),
    },
  },
  oracle: expectedLiveness,
  run: (row) => {
    const { alive } = judgeToolLiveness(
      LIVENESS_SCREENS[row.screen as string].raw(),
      resolveLivenessSpec('opencode-v2')
    );
    return { alive };
  },
});

defineTableTest<PinnedReading>({
  name: 'Issue #4705: title, composer, model row and ready stay as they were on every saved screen',
  axes: {
    screen: {
      values: Object.keys(PINNED),
      neutral: PINNED_NEUTRAL,
      label: id,
      alike: Object.entries(PINNED)
        .filter(([, reading]) => JSON.stringify(reading) === JSON.stringify(PINNED[PINNED_NEUTRAL]))
        .map(([value]) => ({ value, reason: 'the same four answers as the neutral screen, pinned as they were' })),
    },
  },
  oracle: expectedPinned,
  run: (row) => {
    const raw = saved(row.screen as string);
    const text = stripAnsi(raw);
    return {
      title: findOpencodeV2DialogTitle(text),
      visible: isOpencodeV2ComposerVisible(text),
      modelRow: readOpencodeV2ModelRow(text),
      ready: detectSessionStatus(raw, 'opencode-v2').status === 'ready',
    };
  },
});

describe('Issue #4705: the pinned screens', () => {
  it('are all the opencode-v2 screens there are', () => {
    // `.stderr.txt` is a command's output, not a screen.
    const screens = readdirSync(FIXTURES)
      .filter((dir) => dir.startsWith('opencode-v2-'))
      .flatMap((dir) => readdirSync(path.join(FIXTURES, dir)).map((file) => `${dir}/${file}`))
      .filter((file) => /\.(?:txt|ansi|screen)$/.test(file) && !file.endsWith('.stderr.txt'));
    expect(Object.keys(PINNED).sort()).toEqual(screens.sort());
  });
});
