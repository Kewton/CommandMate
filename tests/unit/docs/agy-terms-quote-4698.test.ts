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

/**
 * Issue #4698 (ops-docs t5, review r4 P2-1 / P3-1): the routes to the conditions.
 *
 * - The CLI guides' unattended-run caution (#4438) points an AI at `ask --headless`;
 *   it must also point at the guard section, whose operating rule holds the
 *   conditions (only while a person watches, Interactions, checking the terms).
 *   The conditions are linked, not copied. (It is the unattended-run caution;
 *   the relay and Auto-Yes cautions are other lines.)
 * - The built-in guide's "check the terms and FAQ yourself" phrase carries the two
 *   official links itself (the guide is read on its own).
 */
const JA_GUARD_ANCHOR = '#antigravity-への送信の柵issue-4437';
const EN_GUARD_ANCHOR = '#guard-on-sends-to-antigravity-issue-4437';
const JA_CAUTION = /^> \*\*Antigravity（agy）の注意（#4438）\*\*: 無人の実行/;
const EN_CAUTION = /^> \*\*Antigravity \(agy\) caution \(#4438\)\*\*: do not use agy on a consumer-plan sign-in for unattended runs/;
const TERMS_URL = 'https://antigravity.google/terms';
const FAQ_URL = 'https://antigravity.google/docs/faq';

/** The caution paragraph (first line matching `start`), or '' when absent. */
function cautionLine(text: string, start: RegExp): string {
  return text.split('\n').find((line) => start.test(line)) ?? '';
}

/** The "check the terms and FAQ yourself" phrase, whitespace-collapsed, or ''. */
function checkTermsPhrase(text: string): string {
  const flat = text.replace(/\s+/g, ' ');
  const match = flat.match(/Check the current Antigravity terms.*?yourself before using it/);
  return match ? match[0] : '';
}

describe('[#4698 t5] route checkers (controls on temp fixtures)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function fixture(name: string, body: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-routes-4698-'));
    dirs.push(dir);
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return fs.readFileSync(file, 'utf8');
  }

  it('positive control: a caution that only links headless, and a phrase without links, fail', () => {
    const doc = fixture('guide.md', '> **Antigravity (agy) caution (#4438)**: do not use agy on a consumer-plan sign-in for unattended runs (from an AI, ask with [`ask --headless`](#headless-ask---headless-issue-4698).\n');
    expect(cautionLine(doc, EN_CAUTION)).not.toContain(`](${EN_GUARD_ANCHOR})`);
    const embedded = fixture('embedded.txt', '  Check the current Antigravity\n  terms and FAQ yourself before using it.\n');
    const phrase = checkTermsPhrase(embedded);
    expect(phrase).not.toBe('');
    expect(phrase).not.toContain(TERMS_URL);
  });

  it('negative control: a caution with the guard link, and a phrase with both links, pass', () => {
    const doc = fixture('guide.md', `> **Antigravity (agy) caution (#4438)**: do not use agy on a consumer-plan sign-in for unattended runs; see [the rule](${EN_GUARD_ANCHOR}).\n`);
    expect(cautionLine(doc, EN_CAUTION)).toContain(`](${EN_GUARD_ANCHOR})`);
    const embedded = fixture('embedded.txt', `  Check the current Antigravity terms (${TERMS_URL})\n  and FAQ (${FAQ_URL}) yourself before using it.\n`);
    const phrase = checkTermsPhrase(embedded);
    expect(phrase).toContain(TERMS_URL);
    expect(phrase).toContain(FAQ_URL);
  });
});

describe('[#4698 t5] the unattended caution links the guard section, the guide links the terms', () => {
  it.each([
    ['docs/user-guide/cli-operations-guide.md', JA_CAUTION, JA_GUARD_ANCHOR, '### Antigravity への送信の柵（Issue #4437）'],
    ['docs/en/user-guide/cli-operations-guide.md', EN_CAUTION, EN_GUARD_ANCHOR, '### Guard on sends to Antigravity (Issue #4437)'],
  ])('%s: the #4438 caution links the guard section and the headless section', (file, start, anchor, heading) => {
    const text = read(file);
    expect(text.split('\n')).toContain(heading);
    const line = cautionLine(text, start);
    expect(line).not.toBe('');
    expect(line).toContain(`](${anchor})`);
    expect(line).toMatch(/\]\(#headless-/);
  });

  it('agent-operations: the "check the terms and FAQ yourself" phrase carries both links', () => {
    const phrase = checkTermsPhrase(AGENT_OPERATIONS_GUIDE);
    expect(phrase).not.toBe('');
    expect(phrase).toContain(TERMS_URL);
    expect(phrase).toContain(FAQ_URL);
  });
});
