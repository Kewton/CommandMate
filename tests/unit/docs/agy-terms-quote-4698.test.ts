/**
 * Issue #4698 (ops-docs t3): the Antigravity terms and FAQ are quoted, never
 * paraphrased, and the headless exit codes have one source.
 *
 * I1. The current terms (Section 6) and FAQ are carried as one block quote of
 *     the original English, followed by a line with the terms link and the
 *     check date ("checked 2026-12-01" / 「確かめた日 2026-12-01」). The block in
 *     docs/orchestrate/antigravity.md is the source; every file listed below
 *     carries the same block, character for character, and no longer carries
 *     the old paraphrase ("permitted under our Terms of Service" outside the
 *     quote).
 * I2. The built-in guide (`commandmate docs --section agent-operations`) is read
 *     on its own, so it copies the "Headless exit codes" block of the English
 *     CLI Operations Guide; the set of codes must match that section's.
 *
 * The checkers run against fixtures under os.tmpdir() first, so a checker that
 * could never fail does not pass silently (positive / negative control).
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_OPERATIONS_GUIDE } from '../../../src/cli/docs/agent-operations';
import { TEAM_SETUP_GUIDE } from '../../../src/cli/docs/team-setup-guide';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TERMS_URL = 'https://antigravity.google/terms';
const CHECKED = /checked 2026-12-01|確かめた日 2026-12-01/;

/** The source of the quote (I1). */
const CANONICAL = 'docs/orchestrate/antigravity.md';

/** Every file that carries the quote. A file losing it is red. */
const QUOTING_FILES = [
  'README.md',
  'docs/ja/README.md',
  'docs/user-guide/cli-operations-guide.md',
  'docs/en/user-guide/cli-operations-guide.md',
  'website/team-setup.md',
];

/**
 * The phrases recorded from the original pages on 2026-12-01
 * (workspace s15/agy-terms-check.md). The source quote carries each verbatim.
 */
const RECORDED_PHRASES = [
  'running the unmodified Antigravity harness through its supported interfaces',
  'calling it as a tool or subagent from another harness',
  'using the Antigravity CLI in headless mode',
  'Violations may result in suspension of your Antigravity access with an appeal path for re-enablement.',
  'no impact on your broader Google account',
  'Yes, running the unmodified Antigravity CLI in headless mode (`agy -p`)',
  'permitted under our Terms of Service',
];

function read(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
}

/**
 * Every block quote (consecutive `>` lines) that is followed, after blank lines
 * only, by a line outside the quote that carries the terms link and the check
 * date. Returned as the quote's lines joined by '\n'.
 */
function termsQuotes(text: string): string[] {
  const lines = text.split('\n');
  const quotes: string[] = [];
  lines.forEach((line, index) => {
    if (line.startsWith('>') || !line.includes(TERMS_URL) || !CHECKED.test(line)) return;
    let end = index - 1;
    while (end >= 0 && lines[end].trim() === '') end -= 1;
    let start = end;
    while (start >= 0 && lines[start].startsWith('>')) start -= 1;
    if (start === end) return;
    quotes.push(lines.slice(start + 1, end + 1).join('\n'));
  });
  return quotes;
}

/** `text` with every `>` line removed: what is said outside quotes. */
function outsideQuotes(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n');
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

describe('[#4698 t3] checkers (controls on temp fixtures)', () => {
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

  const source = `> "a quoted sentence"\n> — Section 6\n\nSource: ${TERMS_URL} — checked 2026-12-01.\n`;

  it('positive control: a changed quote, a missing quote and a paraphrase are caught', () => {
    const [canonical] = termsQuotes(fixture('source.md', source));
    const changed = fixture('changed.md', `> "a quoted sentence."\n> — Section 6\n\n出典: ${TERMS_URL}（確かめた日 2026-12-01）\n`);
    expect(termsQuotes(changed)).toEqual(['> "a quoted sentence."\n> — Section 6']);
    expect(termsQuotes(changed)[0]).not.toBe(canonical);
    const paraphrase = fixture('paraphrase.md', `The FAQ says it is "permitted under our Terms of Service" (${TERMS_URL}, checked 2026-12-01).\n`);
    expect(termsQuotes(paraphrase)).toEqual([]);
    expect(outsideQuotes(paraphrase)).toContain('permitted under our Terms of Service');
  });

  it('negative control: the same quote in another language file passes', () => {
    const [canonical] = termsQuotes(fixture('source.md', source));
    const copy = fixture('copy.md', `intro\n\n> "a quoted sentence"\n> — Section 6\n\n出典: [規約](${TERMS_URL})（確かめた日 2026-12-01）\n`);
    expect(termsQuotes(copy)).toEqual([canonical]);
    expect(outsideQuotes(copy)).not.toContain('a quoted sentence');
  });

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

describe('[#4698 t3 I1] the terms and FAQ are one verbatim quote everywhere', () => {
  const canonical = termsQuotes(read(CANONICAL));

  it(`${CANONICAL} carries exactly one quote, made of the recorded phrases`, () => {
    expect(canonical).toHaveLength(1);
    for (const phrase of RECORDED_PHRASES) expect(canonical[0]).toContain(phrase);
  });

  for (const file of QUOTING_FILES) {
    it(`${file}: every terms quote is the source quote, character for character`, () => {
      const quotes = termsQuotes(read(file));
      expect(quotes.length).toBeGreaterThan(0);
      for (const quote of quotes) expect(quote).toBe(canonical[0]);
    });
  }

  it('the embedded team-setup guide carries the same quote', () => {
    const quotes = termsQuotes(TEAM_SETUP_GUIDE);
    expect(quotes.length).toBeGreaterThan(0);
    for (const quote of quotes) expect(quote).toBe(canonical[0]);
  });

  for (const file of [CANONICAL, ...QUOTING_FILES]) {
    it(`${file}: the FAQ's words appear only inside the quote (no paraphrase)`, () => {
      expect(outsideQuotes(read(file))).not.toContain('permitted under our Terms of Service');
    });
  }

  it('the embedded team-setup guide has no paraphrase outside the quote', () => {
    expect(outsideQuotes(TEAM_SETUP_GUIDE)).not.toContain('permitted under our Terms of Service');
  });
});

describe('[#4698 t3 I2] the built-in guide copies the headless exit codes', () => {
  it('agent-operations has the same set of headless exit codes as the English guide', () => {
    const guide = headlessExitCodes(read('docs/en/user-guide/cli-operations-guide.md'), HEADLESS_HEADING);
    expect(guide.size).toBeGreaterThan(5);
    const embedded = headlessExitCodes(AGENT_OPERATIONS_GUIDE, HEADLESS_HEADING);
    expect([...embedded].sort()).toEqual([...guide].sort());
  });
});
