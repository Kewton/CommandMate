/**
 * The argv of a headless agy run (Issue #4698, design-4698-v4 §2-4・I6).
 *
 * `buildAgyHeadlessArgs(message)` is `['-p', message]` and nothing else: no flag that
 * lifts agy's permission checks, no model, no output format. The message is one argv
 * element as it is (no quoting, no splitting); refusing a message that starts with `-`
 * is the CLI's job before anything is built (I6, `ask-headless-4698.test.ts`).
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { buildAgyHeadlessArgs } from '@/lib/antigravity/headless-run';

describe('buildAgyHeadlessArgs (#4698 I6)', () => {
  const messages = [
    'summarize README.md',
    'two words',
    'line one\nline two',
    "quotes ' \" and $HOME stay as typed",
    'x'.repeat(10_000),
  ];

  for (const message of messages) {
    it(`is exactly ['-p', message] for ${JSON.stringify(message.slice(0, 24))}`, () => {
      expect(buildAgyHeadlessArgs(message)).toStrictEqual(['-p', message]);
    });
  }

  it('answers a new array each call (a caller cannot push a flag into the next run)', () => {
    const first = buildAgyHeadlessArgs('a');
    first.push('--dangerously-skip-permissions');
    expect(buildAgyHeadlessArgs('a')).toStrictEqual(['-p', 'a']);
  });
});
