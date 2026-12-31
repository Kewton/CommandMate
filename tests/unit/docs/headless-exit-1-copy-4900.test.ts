/**
 * Issue #4900: the built-in guide's headless exit 1 line is a verbatim copy of
 * the English CLI Operations Guide's line — including the lock that could not
 * be taken and what stderr's second line says to do.
 *
 * The line is compared whole (the block's leading indentation aside), so a
 * reworded or shortened line fails. The controls build old and new texts under
 * os.tmpdir(); the real files are only read.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_OPERATIONS_GUIDE } from '../../../src/cli/docs/agent-operations';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const GUIDE = 'docs/en/user-guide/cli-operations-guide.md';
const HEADLESS_HEADING = /^\s*Headless exit codes\b/;
const EXIT_1 = '- **1**:';

/** The `- **1**:` bullet line of the Headless exit codes block, trimmed, or null. */
export function headlessExit1Line(text: string): string | null {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => HEADLESS_HEADING.test(line));
  if (at < 0) return null;
  let index = at + 1;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  for (; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line.startsWith('- **')) break;
    if (line.startsWith(EXIT_1)) return line;
  }
  return null;
}

const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(name: string, body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4900-'));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return fs.readFileSync(file, 'utf8');
}

describe('Issue #4900: headless exit 1 copies the English guide line', () => {
  const guideLine = headlessExit1Line(read(GUIDE));
  const embeddedLine = headlessExit1Line(AGENT_OPERATIONS_GUIDE);

  it("the guide line names the lock that could not be taken and stderr's second line", () => {
    expect(guideLine).not.toBeNull();
    expect(guideLine).toContain('the lock could not be taken');
    expect(guideLine).toContain("stderr's second line");
  });

  it('the built-in guide has the whole line, exactly as the guide writes it', () => {
    expect(embeddedLine).not.toBeNull();
    expect(embeddedLine).toBe(guideLine);
  });

  it('positive control: the pre-fix line differs from the guide line', () => {
    const oldLine =
      "- **1**: agy exited non-zero (`--json`'s `exitCode` carries agy's value), its JSON could not be read, agy could not be started, its output passed the limit, the lock could not be read, or agy's group could not be stopped (stderr says which). → Read stderr";
    const oldText = fixture('old.txt', `  Headless exit codes (x):\n  ${oldLine}\n`);
    const found = headlessExit1Line(oldText);
    expect(found).not.toBeNull();
    expect(found).not.toBe(guideLine);
  });

  it('negative control: the same line indented in a block matches the guide line', () => {
    const copy = fixture('copy.txt', `  Headless exit codes (x):\n  ${guideLine}\n`);
    expect(headlessExit1Line(copy)).toBe(guideLine);
  });
});
