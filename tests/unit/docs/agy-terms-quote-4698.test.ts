/**
 * Issue #4698 (ops-docs t3, t4): the headless exit codes have one source.
 *
 * The CLI Operations Guide's "Headless exit codes" section is the source. The
 * built-in guide (`commandmate docs --section agent-operations`) is read on its
 * own, so it copies that block of the English guide; the set of codes must match
 * that section's. (t4 dropped the terms-quote checks: the public documents no
 * longer quote or restate the Antigravity terms and FAQ.)
 *
 * The checker runs against fixtures under os.tmpdir() first, so a checker that
 * could never fail does not pass silently (positive / negative control).
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_OPERATIONS_GUIDE } from '../../../src/cli/docs/agent-operations';

const REPO_ROOT = path.resolve(__dirname, '../../..');

function read(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
}

/** Exit codes named as `**N**` / `**N / M / K**` bullets after the line matching `heading`. */
function headlessExitCodes(text: string, heading: RegExp): Set<string> {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => heading.test(line));
  const codes = new Set<string>();
  if (at < 0) return codes;
  let index = at + 1;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  for (; index < lines.length; index += 1) {
    const match = lines[index].trim().match(/^- \*\*(\d+(?: \/ \d+)*)\*\*/);
    if (!match) break;
    for (const code of match[1].split(' / ')) codes.add(code);
  }
  return codes;
}

const HEADLESS_HEADING = /^\s*Headless exit codes\b/;

describe('[#4698] headless exit-code checker (controls on temp fixtures)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function fixture(name: string, body: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-terms-quote-4698-'));
    dirs.push(dir);
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return fs.readFileSync(file, 'utf8');
  }

  it('positive control: an embedded list missing a code differs from the guide', () => {
    const guide = fixture('guide.md', 'Headless exit codes (x):\n\n- **0**: a\n- **1**: b\n- **129 / 130 / 143**: c\n\n- **9**: not this list\n');
    expect([...headlessExitCodes(guide, HEADLESS_HEADING)].sort()).toEqual(['0', '1', '129', '130', '143']);
    const embedded = fixture('embedded.txt', '  Its exits: 0 answered; 1 failed; 124 timeout\n');
    expect(headlessExitCodes(embedded, HEADLESS_HEADING).size).toBe(0);
  });

  it('negative control: the same block, indented, gives the same set', () => {
    const embedded = fixture('embedded.txt', '  Headless exit codes (x):\n  - **0**: a\n  - **1**: b\n  - **129 / 130 / 143**: c\n  There is more.\n');
    expect([...headlessExitCodes(embedded, HEADLESS_HEADING)].sort()).toEqual(['0', '1', '129', '130', '143']);
  });
});

describe('[#4698] the built-in guide copies the headless exit codes', () => {
  it('agent-operations has the same set of headless exit codes as the English guide', () => {
    const guide = headlessExitCodes(read('docs/en/user-guide/cli-operations-guide.md'), HEADLESS_HEADING);
    expect(guide.size).toBeGreaterThan(5);
    const embedded = headlessExitCodes(AGENT_OPERATIONS_GUIDE, HEADLESS_HEADING);
    expect([...embedded].sort()).toEqual([...guide].sort());
  });
});
