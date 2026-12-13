/**
 * The guides must tell the reader to ignore exactly the `.commandcode` paths the
 * product's roster excuses (Issue #4511).
 *
 * The product's scope and work-evidence gates discount only
 * `.commandcode/settings.local.json` and `.commandcode/taste/`, and only when
 * they are untracked (`src/lib/skills/agent-state-paths.ts`, #3126; the same two
 * paths as `scripts/orchestrate/dirty-tree.mjs`). A guide that says
 * `/.commandcode/` hides the rest of the directory from git: a Skill or a
 * command a task legitimately changes then never shows up as work.
 *
 * So the ignore lines are asserted against the roster itself rather than a
 * literal list, and the old whole-directory rule, the old "add `.commandcode/`
 * to `.gitignore`" sentence and the old `git check-ignore` example are fed to
 * the same functions (through files under `os.tmpdir()`, removed in `afterEach`)
 * so a vacuous pass shows.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_STATE_DIR_PREFIXES, AGENT_STATE_FILES } from '@/lib/skills/agent-state-paths';
import { SETUP_GUIDE } from '@/cli/docs/setup-guide';
import { TEAM_SETUP_GUIDE } from '@/cli/docs/team-setup-guide';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');

/** The `.gitignore` lines the roster excuses, as the guides must write them. */
const EXPECTED_RULES = [...AGENT_STATE_FILES, ...AGENT_STATE_DIR_PREFIXES].map((p) => `/${p}`);

/** The six guides the Issue names: the two pages, their embedded copies, and the hook guide. */
const GUIDES: ReadonlyArray<{ name: string; text: string; block: boolean }> = [
  { name: 'website/setup.md', text: read('website/setup.md'), block: true },
  { name: 'website/team-setup.md', text: read('website/team-setup.md'), block: true },
  { name: 'src/cli/docs/setup-guide.ts', text: SETUP_GUIDE, block: true },
  { name: 'src/cli/docs/team-setup-guide.ts', text: TEAM_SETUP_GUIDE, block: true },
  {
    name: 'docs/user-guide/agent-event-hooks.md',
    text: read('docs/user-guide/agent-event-hooks.md'),
    block: false,
  },
  {
    name: 'docs/en/user-guide/agent-event-hooks.md',
    text: read('docs/en/user-guide/agent-event-hooks.md'),
    block: false,
  },
];

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

/** Writes `body` under `os.tmpdir()` and reads it back (the controls need a file). */
function tmpText(name: string, body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commandcode-ignore-4511-'));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return fs.readFileSync(file, 'utf8');
}

/** The lines of every fenced block, trimmed. */
function fencedLines(text: string): string[] {
  return [...text.matchAll(/^```[^\n]*\n([\s\S]*?)^```$/gm)].flatMap((match) =>
    match[1].split('\n').map((line) => line.trim()),
  );
}

/** The `.commandcode` rules written in fenced blocks. */
function commandCodeRules(text: string): string[] {
  return fencedLines(text).filter((line) => /^!?\/?\.commandcode\//.test(line));
}

/** A whole-directory rule: `/.commandcode/`, `.commandcode/`, `/.commandcode/*`, `/.commandcode/**`. */
function wholeDirectoryRules(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^!?\/?\.commandcode\/?\*{0,2}$/.test(line));
}

/** The old advice to ignore the whole directory (English and Japanese). */
const WHOLE_DIRECTORY_GUIDANCE = [
  /Add\s+`?\.commandcode\/`?\s+to\s+(?:the\s+)?`?\.gitignore`?/i,
  /`?\.commandcode\/`?\s*を\s*`?\.gitignore`?\s*に\s*(?:足す|加える)/,
];

/** A `git check-ignore` example that names the directory rather than a file in it. */
const CHECK_IGNORE_DIRECTORY = /\.commandcode\/(?![A-Za-z0-9_.*-])/;

function problems(text: string, block: boolean): string[] {
  const found: string[] = [];
  for (const rule of EXPECTED_RULES) {
    if (!text.includes(rule)) found.push(`missing ${rule}`);
  }
  if (block) {
    const written = [...new Set(commandCodeRules(text))].sort();
    if (JSON.stringify(written) !== JSON.stringify([...EXPECTED_RULES].sort())) {
      found.push(`rules are ${written.join(' ')}`);
    }
  }
  for (const rule of wholeDirectoryRules(text)) found.push(`whole-directory rule: ${rule}`);
  for (const pattern of WHOLE_DIRECTORY_GUIDANCE) {
    if (pattern.test(text)) found.push(`whole-directory guidance: ${pattern}`);
  }
  for (const line of text.split('\n').filter((candidate) => candidate.includes('check-ignore'))) {
    if (CHECK_IGNORE_DIRECTORY.test(line)) found.push(`check-ignore names a directory: ${line.trim()}`);
  }
  return found;
}

describe('the .commandcode ignore advice matches the roster (Issue #4511)', () => {
  it('the roster is still the same two paths this change documents', () => {
    expect(EXPECTED_RULES).toEqual(['/.commandcode/settings.local.json', '/.commandcode/taste/']);
  });

  it.each(GUIDES)('$name writes only the two roster paths, with no whole-directory rule', ({ text, block }) => {
    expect(problems(text, block)).toEqual([]);
  });

  it.each(GUIDES.filter((guide) => guide.block))(
    '$name keeps the Skill lines the roster does not cover',
    ({ text }) => {
      expect(text).toContain('/.claude/skills/cmate-*/');
      expect(text).toContain('/.agents/skills/cmate-*/');
    },
  );

  it('the check-ignore examples name files inside the directories', () => {
    for (const { name, text } of GUIDES.filter((guide) => guide.block)) {
      const lines = text
        .split('\n')
        .filter((line) => line.includes('check-ignore') && line.includes('.commandcode'));
      expect(lines.length, `${name} has no .commandcode check-ignore line`).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line, name).toContain('.commandcode/settings.local.json');
        expect(line, name).toContain('.commandcode/taste/taste.md');
      }
    }
  });

  it('positive control: the old whole-directory block is caught', () => {
    const old = tmpText(
      'setup.md',
      [
        '```text',
        '/.commandcode/',
        '/.claude/skills/cmate-*/',
        '/.agents/skills/cmate-*/',
        '```',
        "Without this, the contract's scope gate (`requireScopeClean`) fails every task because those files appear as changes.",
      ].join('\n'),
    );
    expect(problems(old, true)).toEqual(
      expect.arrayContaining([
        'missing /.commandcode/settings.local.json',
        'missing /.commandcode/taste/',
        'whole-directory rule: /.commandcode/',
      ]),
    );
  });

  it('positive control: the old "add .commandcode/ to .gitignore" sentence is caught', () => {
    const old = tmpText(
      'hooks.md',
      "Add `.commandcode/` to `.gitignore` if it is in the way — the same treatment gemini's `.gemini/` gets.",
    );
    expect(problems(old, false)).toEqual(
      expect.arrayContaining([expect.stringContaining('whole-directory guidance')]),
    );
    expect(problems(tmpText('hooks-ja.md', '`.commandcode/` を `.gitignore` に足す。'), false)).toEqual(
      expect.arrayContaining([expect.stringContaining('whole-directory guidance')]),
    );
  });

  it('positive control: a check-ignore example naming the directory is caught', () => {
    const old = tmpText(
      'setup.md',
      'git check-ignore -v .commandcode/ .claude/skills/cmate-x/ .agents/skills/cmate-x/',
    );
    expect(problems(old, false)).toEqual(
      expect.arrayContaining([expect.stringContaining('check-ignore names a directory')]),
    );
  });

  it('negative control: the two roster paths and the Skill lines pass on their own', () => {
    const good = tmpText(
      'good.md',
      [
        '```text',
        ...EXPECTED_RULES,
        '/.claude/skills/cmate-*/',
        '/.agents/skills/cmate-*/',
        '```',
        '```bash',
        'git check-ignore -v .commandcode/settings.local.json .commandcode/taste/taste.md',
        '```',
      ].join('\n'),
    );
    expect(problems(good, true)).toEqual([]);
  });
});
