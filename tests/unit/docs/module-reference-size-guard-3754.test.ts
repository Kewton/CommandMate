/**
 * Issue #3754 PR-A: docs/module-reference.md must not grow past the size it had
 * when the ceiling was approved.
 *
 * module-reference.md is the one place for module detail, so "just append a
 * little" is what pushed it to 26,253-character lines and to a size that no
 * longer fits a session's context. The caps below freeze today's measurements
 * rather than name a target: detail belongs here, but an addition that does not
 * fit has to replace or cut an existing line first.
 *
 * The caps are a human decision, not a quality goal. The positive controls use
 * synthetic text so that "at the limit passes, one more fails" is shown without
 * touching the real file.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DOC = path.join(REPO_ROOT, 'docs/module-reference.md');
const CLAUDE_MD = path.join(REPO_ROOT, 'CLAUDE.md');

// 人の決定（#3754・12-10）の数値。人の承認なしに上げない。
const MAX_BYTES = 2_200_000;
const MAX_LINE_CHARS = 26_300;
const LONG_LINE_THRESHOLD = 10_000;
const MAX_LONG_LINES = 13;

export interface Size {
  bytes: number;
  maxLineChars: number;
  longLines: number;
}

/** Characters are code points (`[...line].length`), not bytes. */
export function measure(text: string): Size {
  let maxLineChars = 0;
  let longLines = 0;
  for (const line of text.split('\n')) {
    const chars = [...line].length;
    if (chars > maxLineChars) maxLineChars = chars;
    if (chars > LONG_LINE_THRESHOLD) {
      longLines += 1;
    }
  }
  return { bytes: Buffer.byteLength(text, 'utf8'), maxLineChars, longLines };
}

const display = (n: number): string => n.toLocaleString('en-US');
const measureFile = (): Size => measure(fs.readFileSync(DOC, 'utf8'));

describe('Issue #3754 PR-A: docs/module-reference.md does not grow past its approved ceiling', () => {
  it(`the file is at most ${display(MAX_BYTES)} bytes`, () => {
    expect(measureFile().bytes).toBeLessThanOrEqual(MAX_BYTES);
  });

  it(`no line is longer than ${display(MAX_LINE_CHARS)} characters`, () => {
    expect(measureFile().maxLineChars).toBeLessThanOrEqual(MAX_LINE_CHARS);
  });

  it(`at most ${display(MAX_LONG_LINES)} lines are longer than ${display(LONG_LINE_THRESHOLD)} characters`, () => {
    expect(measureFile().longLines).toBeLessThanOrEqual(MAX_LONG_LINES);
  });

  it('measure() flags text one byte over the byte ceiling', () => {
    expect(measure('a'.repeat(MAX_BYTES)).bytes).toBe(MAX_BYTES);
    expect(measure('a'.repeat(MAX_BYTES + 1)).bytes).toBe(MAX_BYTES + 1);
    expect(measure('a'.repeat(MAX_BYTES + 1)).bytes).toBeGreaterThan(MAX_BYTES);
  });

  it('measure() flags text one character over the line ceiling', () => {
    expect(measure('a'.repeat(MAX_LINE_CHARS)).maxLineChars).toBe(MAX_LINE_CHARS);
    expect(measure('a'.repeat(MAX_LINE_CHARS + 1)).maxLineChars).toBe(MAX_LINE_CHARS + 1);
    expect(measure('a'.repeat(MAX_LINE_CHARS + 1)).maxLineChars).toBeGreaterThan(MAX_LINE_CHARS);
  });

  it('measure() flags a 14th long line', () => {
    const longLine = 'a'.repeat(LONG_LINE_THRESHOLD + 1);
    const atMost = Array.from({ length: MAX_LONG_LINES }, () => longLine).join('\n');
    const oneMore = Array.from({ length: MAX_LONG_LINES + 1 }, () => longLine).join('\n');
    expect(measure(atMost).longLines).toBe(MAX_LONG_LINES);
    expect(measure(oneMore).longLines).toBe(MAX_LONG_LINES + 1);
    expect(measure(oneMore).longLines).toBeGreaterThan(MAX_LONG_LINES);
  });

  it('measure() counts characters, not bytes', () => {
    const multibyte = 'あ'.repeat(MAX_LINE_CHARS);
    const result = measure(multibyte);
    expect(result.maxLineChars).toBe(MAX_LINE_CHARS);
    expect(result.bytes).toBeGreaterThan(MAX_LINE_CHARS);
  });

  it('an empty text measures zero', () => {
    expect(measure('')).toEqual({ bytes: 0, maxLineChars: 0, longLines: 0 });
  });

  it('CLAUDE.md names this guard', () => {
    expect(fs.readFileSync(CLAUDE_MD, 'utf8')).toContain('module-reference-size-guard-3754');
  });
});
