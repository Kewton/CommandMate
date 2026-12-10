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
 * The caps are a human decision, not a quality goal. `overCeiling()` decides,
 * and the controls use synthetic text so that "at the limit passes, one more
 * fails" is shown without touching the real file.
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

export type Ceiling = 'bytes' | 'line' | 'longLines';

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

/** The ceilings `size` is past. A value exactly at its ceiling is not over it. */
export function overCeiling(size: Size): Ceiling[] {
  const over: Ceiling[] = [];
  if (size.bytes > MAX_BYTES) over.push('bytes');
  if (size.maxLineChars > MAX_LINE_CHARS) over.push('line');
  if (size.longLines > MAX_LONG_LINES) over.push('longLines');
  return over;
}

const display = (n: number): string => n.toLocaleString('en-US');
const measureFile = (): Size => measure(fs.readFileSync(DOC, 'utf8'));

/** An ASCII document of exactly `bytes` bytes whose lines stay under the other caps. */
const asciiDoc = (bytes: number): string => {
  const line = 'a'.repeat(1_000) + '\n';
  const whole = Math.floor(bytes / line.length);
  return line.repeat(whole) + 'a'.repeat(bytes - whole * line.length);
};

describe('Issue #3754 PR-A: docs/module-reference.md does not grow past its approved ceiling', () => {
  it(`the file is at most ${display(MAX_BYTES)} bytes`, () => {
    expect(overCeiling(measureFile())).not.toContain('bytes');
  });

  it(`no line is longer than ${display(MAX_LINE_CHARS)} characters`, () => {
    expect(overCeiling(measureFile())).not.toContain('line');
  });

  it(`at most ${display(MAX_LONG_LINES)} lines are longer than ${display(LONG_LINE_THRESHOLD)} characters`, () => {
    expect(overCeiling(measureFile())).not.toContain('longLines');
  });

  it('measure() flags text one byte over the byte ceiling', () => {
    const exact = measure(asciiDoc(MAX_BYTES));
    expect(exact.bytes).toBe(MAX_BYTES);
    expect(overCeiling(exact)).toEqual([]);

    const over = measure(asciiDoc(MAX_BYTES + 1));
    expect(over.bytes).toBe(MAX_BYTES + 1);
    expect(overCeiling(over)).toEqual(['bytes']);
  });

  it('measure() flags text one character over the line ceiling', () => {
    const exact = measure('a'.repeat(MAX_LINE_CHARS));
    expect(exact.maxLineChars).toBe(MAX_LINE_CHARS);
    expect(overCeiling(exact)).toEqual([]);

    const over = measure('a'.repeat(MAX_LINE_CHARS + 1));
    expect(over.maxLineChars).toBe(MAX_LINE_CHARS + 1);
    expect(overCeiling(over)).toEqual(['line']);
  });

  it('measure() flags a 14th long line', () => {
    const longLine = 'a'.repeat(LONG_LINE_THRESHOLD + 1);
    const atMost = measure(Array.from({ length: MAX_LONG_LINES }, () => longLine).join('\n'));
    expect(atMost.longLines).toBe(MAX_LONG_LINES);
    expect(overCeiling(atMost)).toEqual([]);

    const oneMore = measure(Array.from({ length: MAX_LONG_LINES + 1 }, () => longLine).join('\n'));
    expect(oneMore.longLines).toBe(MAX_LONG_LINES + 1);
    expect(overCeiling(oneMore)).toEqual(['longLines']);
  });

  it('measure() counts a line as long only past the threshold', () => {
    expect(measure('a'.repeat(LONG_LINE_THRESHOLD)).longLines).toBe(0);
    expect(measure('a'.repeat(LONG_LINE_THRESHOLD + 1)).longLines).toBe(1);
  });

  it('measure() counts characters, not bytes', () => {
    const multibyte = 'あ'.repeat(MAX_LINE_CHARS);
    const result = measure(multibyte);
    expect(result.maxLineChars).toBe(MAX_LINE_CHARS);
    expect(result.bytes).toBeGreaterThan(MAX_LINE_CHARS);

    const emoji = '😀'.repeat(MAX_LINE_CHARS);
    expect(emoji.length).toBe(MAX_LINE_CHARS * 2);
    const surrogatePair = measure(emoji);
    expect(surrogatePair.maxLineChars).toBe(MAX_LINE_CHARS);
    expect(surrogatePair.bytes).toBe(MAX_LINE_CHARS * 4);
    expect(overCeiling(surrogatePair)).toEqual([]);
  });

  it('an empty text measures zero', () => {
    expect(measure('')).toEqual({ bytes: 0, maxLineChars: 0, longLines: 0 });
    expect(overCeiling({ bytes: 0, maxLineChars: 0, longLines: 0 })).toEqual([]);
  });

  it('CLAUDE.md names this guard', () => {
    expect(fs.readFileSync(CLAUDE_MD, 'utf8')).toContain('module-reference-size-guard-3754');
  });
});
