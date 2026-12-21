/**
 * Issue #4858 (K17, F4): no bare `return` in the shell code the lock's EXIT traps reach.
 *
 * bash 4.4 and later give a bare `return` (no argument) inside a trap handler the shell's exit status from
 * before the trap, not the status of the last command. A function the lock's EXIT traps reach (UAT's
 * up_on_exit, daily_on_exit, the supervisor's, verify-run's lock_cleanup_on_exit) that ends with a bare
 * `return` hands its caller a number that is not its answer: needs-head (2) became 1 and D5 never ran.
 * macOS's /bin/bash is 3.2, where the behaviour tests stay green either way — this static count is the fence
 * that holds on a developer's machine.
 *
 * The four files (the PM's answer to K17 Q2 — this scope, not all of scripts/): scripts/lib/machine-lock.sh,
 * scripts/uat/run-lock.sh, the lock section's home .claude/skills/cmate-verify/scripts/verify-run.sh, and
 * scripts/agent-health/product/lib.sh. In each, the bash part has 0 lines that match K17 §4-1's condition:
 * comment lines and trailing comments dropped, then `(?<![\w-])return\s*(;;|;|\)|\}|$)`.
 *
 * verify-run.sh's awk program (`AWK_PARSER='` … the first line that is only `'`) is not bash and is left out.
 * Its bounds are found by their text, not by line numbers, and are checked (§10 M4): the opening is there
 * exactly once, the closing after it; else the count throws instead of answering 0. The range left out stays
 * small and does not hold lock_release().
 *
 * Known limit (N2): a trailing comment is dropped with `\s#.*$`, so a bare `return` after a ` #` inside a
 * string on the same line would not be counted. None of the four files has such a line today.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(__dirname, '../../..');
const VERIFY_RUN = '.claude/skills/cmate-verify/scripts/verify-run.sh';
const FILES = ['scripts/lib/machine-lock.sh', 'scripts/uat/run-lock.sh', VERIFY_RUN, 'scripts/agent-health/product/lib.sh'] as const;

const BARE_RETURN = /(?<![\w-])return\s*(;;|;|\)|\}|$)/;
const AWK_OPEN = "AWK_PARSER='";
/** The most lines the awk program may span (178 at 6ba948d1b): a range past it is a bound that was lost. */
const AWK_MAX_LINES = 250;

/** The line numbers (0-based, inclusive) of verify-run.sh's awk program, found by its text. Throws when not found. */
function awkRange(lines: readonly string[]): { start: number; end: number } {
  const opens = lines.flatMap((line, i) => (line.includes(AWK_OPEN) ? [i] : []));
  if (opens.length !== 1) throw new Error(`expected exactly one ${AWK_OPEN} line, found ${opens.length}`);
  const start = opens[0];
  const end = lines.findIndex((line, i) => i > start && line === "'");
  if (end < 0) throw new Error(`no line of only ' after ${AWK_OPEN} (line ${start + 1})`);
  return { start, end };
}

/** The bash lines with a bare `return`: `<line number>: <text>`. verify-run.sh's awk program is left out. */
function bareReturns(text: string, isVerifyRun: boolean): string[] {
  const lines = text.split('\n');
  const range = isVerifyRun ? awkRange(lines) : null;
  const found: string[] = [];
  lines.forEach((line, i) => {
    if (range && i >= range.start && i <= range.end) return;
    if (/^\s*#/.test(line)) return;
    const code = line.replace(/\s#.*$/, '');
    if (BARE_RETURN.test(code)) found.push(`${i + 1}: ${line.trim()}`);
  });
  return found;
}

const read = (file: string): string => fs.readFileSync(path.join(REPO, file), 'utf8');

/** The file with every bare `return` the count sees written as `return "$?"` (what the fix does). */
function normalized(file: string): string {
  const text = read(file);
  const lines = text.split('\n');
  const range = file === VERIFY_RUN ? awkRange(lines) : null;
  return lines
    .map((line, i) => {
      if (range && i >= range.start && i <= range.end) return line;
      if (/^\s*#/.test(line)) return line;
      const code = line.replace(/\s#.*$/, '');
      if (!BARE_RETURN.test(code)) return line;
      return line.replace(/(?<![\w-])return(\s*)(;;|;|\)|\}|$)/, 'return "$?"$1$2');
    })
    .join('\n');
}

describe('#4858 F4: no bare `return` in the bash of the four lock files', () => {
  it.each(FILES)('%s: 0 lines', (file) => {
    const found = bareReturns(read(file), file === VERIFY_RUN);
    expect(found, `bare return (write \`return "$?"\` or the value):\n${found.join('\n')}`).toEqual([]);
  });

  // The negative control: the same count over a copy of each file in which one line written `return "$?"` is
  // put back to a bare `return` — 1, for every file.
  it.each(FILES)('%s: a copy with one `return "$?"` put back to a bare `return` counts 1', (file) => {
    const fixed = normalized(file);
    expect(bareReturns(fixed, file === VERIFY_RUN)).toEqual([]);
    const lines = fixed.split('\n');
    const range = file === VERIFY_RUN ? awkRange(lines) : null;
    const at = lines.findIndex((line, i) => !(range && i >= range.start && i <= range.end) && !/^\s*#/.test(line) && line.includes('return "$?"'));
    expect(at, `no line with return "$?" in ${file}`).toBeGreaterThanOrEqual(0);
    lines[at] = lines[at].replace('return "$?"', 'return');
    expect(bareReturns(lines.join('\n'), file === VERIFY_RUN)).toHaveLength(1);
  });

  describe('verify-run.sh: the awk program is left out by its text (§10 M4)', () => {
    const lines = normalized(VERIFY_RUN).split('\n');
    const { start, end } = awkRange(lines);

    it('the range opens at the one AWK_PARSER= line, closes at the first line of only \' after it, and is small', () => {
      expect(lines[start]).toContain(AWK_OPEN);
      expect(lines[end]).toBe("'");
      expect(end - start + 1).toBeGreaterThan(1);
      expect(end - start + 1).toBeLessThan(AWK_MAX_LINES);
      // the lock's own release (its bare return was one of the 8) is outside the range
      const release = lines.findIndex((line) => line.startsWith('lock_release() {'));
      expect(release).toBeGreaterThan(end);
      // the range does hold bare returns of awk (13 at 6ba948d1b): leaving it out is what keeps the count at 0
      const inside = lines.slice(start, end + 1).filter((line) => BARE_RETURN.test(line.replace(/\s#.*$/, '')));
      expect(inside.length).toBeGreaterThan(0);
    });

    const withLine = (at: number): string => [...lines.slice(0, at), '  return;', ...lines.slice(at)].join('\n');

    it('a `return;` inside the awk program counts 0', () => {
      expect(bareReturns(withLine(start + 1), true)).toEqual([]);
    });

    it('a `return;` on the line right after the closing \' counts 1', () => {
      expect(bareReturns(withLine(end + 1), true)).toHaveLength(1);
    });

    it('a `return;` at the end of the file counts 1', () => {
      expect(bareReturns(withLine(lines.length), true)).toHaveLength(1);
    });

    it('a copy without the opening, or without the closing, throws instead of counting 0', () => {
      const noOpen = lines.map((line) => line.replace(AWK_OPEN, "AWK_PARSE='")).join('\n');
      expect(() => bareReturns(noOpen, true)).toThrow(/exactly one/);
      const twoOpens = [...lines, `${AWK_OPEN}`].join('\n');
      expect(() => bareReturns(twoOpens, true)).toThrow(/exactly one/);
      const noClose = lines.map((line, i) => (i === end ? "' # closed" : line)).join('\n');
      const noCloseLines = noClose.split('\n');
      // only the first line of only ' after the opening closes it: with that one gone, there is no other
      expect(noCloseLines.some((line, i) => i > start && line === "'")).toBe(false);
      expect(() => bareReturns(noClose, true)).toThrow(/no line of only/);
    });
  });
});
