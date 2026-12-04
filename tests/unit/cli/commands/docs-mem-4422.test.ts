/**
 * Issue #4422 — the one-person mem quick start, and Stage 7 of the setup guide.
 *
 * Pinned here: the guide ships as `commandmate docs --section mem`, it copies no
 * value the help owns, it states the mode condition next to every mem write, it
 * leaves decisions and the screen label to their owners, it is linked from the
 * READMEs and llms.txt, and Stage 7 carries the five steps the Issue names.
 * Each check is also run against a weakened copy, so a vacuous pass shows.
 */
import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildProgram } from '../../../../src/cli/program';
import { SETUP_GUIDE } from '../../../../src/cli/docs/setup-guide';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const EN_FILE = path.join(REPO_ROOT, 'docs/en/user-guide/mem-quick-start.md');
const JA_FILE = path.join(REPO_ROOT, 'docs/user-guide/mem-quick-start.md');

const en = (): string => fs.readFileSync(EN_FILE, 'utf8');
const ja = (): string => fs.readFileSync(JA_FILE, 'utf8');

/** The text of Stage 7, from its heading to the next `## `. */
function stage7Of(guide: string): string {
  const start = guide.indexOf('\n## Stage 7: ');
  if (start < 0) return '';
  const rest = guide.slice(start + 1);
  const next = rest.indexOf('\n## ', 1);
  return next === -1 ? rest : rest.slice(0, next);
}

const stage7 = (): string => stage7Of(SETUP_GUIDE);

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  mockExit.mockClear();
  mockConsoleLog.mockClear();
  mockConsoleError.mockClear();
});

function stdout(): string {
  return mockConsoleLog.mock.calls.flat().join('\n');
}

/** Run the docs command and return what it printed. */
async function docsOutput(args: string[]): Promise<string> {
  mockConsoleLog.mockClear();
  const { createDocsCommand } = await import('../../../../src/cli/commands/docs');
  await createDocsCommand().parseAsync(['node', 'docs', ...args]);
  return stdout();
}

describe('docs --section mem (Issue #4422)', () => {
  it('prints the mem quick start', async () => {
    const content = fs.readFileSync(EN_FILE, 'utf8');

    const printed = await docsOutput(['--section', 'mem']);
    expect(printed).toContain(content);
    expect(mockExit).toHaveBeenCalledWith(0);

    // Control: another section's output does not carry this file.
    expect(await docsOutput(['--section', 'setup'])).not.toContain(content);
  });

  it('is listed by --all and searchable', async () => {
    expect(await docsOutput(['--all'])).toContain('- mem');
    expect(await docsOutput(['--search', 'mem now'])).toContain('--- mem ---');

    // Control: a query no section carries finds nothing.
    expect(await docsOutput(['--search', 'zzz-no-such-text-zzz'])).not.toContain('--- mem ---');
  });
});

/** Every `commandmate mem <sub>` / `commandmate brief` line in the given text. */
function commandLines(text: string): { sub: string; line: string }[] {
  const found: { sub: string; line: string }[] = [];
  for (const line of text.split('\n')) {
    for (const match of line.matchAll(/commandmate (mem ([a-z]+)|brief)\b/g)) {
      found.push({ sub: match[2] ?? 'brief', line });
    }
  }
  return found;
}

function flagsIn(line: string): string[] {
  return [...new Set(Array.from(line.matchAll(/(--[a-z][a-z-]*)/g), ([, flag]) => flag))];
}

/** Flags used on a line that the matching Command does not declare. */
function unknownFlags(text: string): string[] {
  const program = buildProgram();
  const mem = program.commands.find((command) => command.name() === 'mem');
  const brief = program.commands.find((command) => command.name() === 'brief');
  expect(mem, 'the CLI declares mem').toBeDefined();
  expect(brief, 'the CLI declares brief').toBeDefined();

  const problems: string[] = [];
  for (const { sub, line } of commandLines(text)) {
    const command = sub === 'brief' ? brief : mem!.commands.find((one) => one.name() === sub);
    if (!command) {
      problems.push(`no such command: ${sub}`);
      continue;
    }
    for (const flag of flagsIn(line)) {
      // commander adds --help to every command without listing it in options.
      if (flag === '--help') continue;
      if (!command.options.some((option) => option.long === flag)) {
        problems.push(`${sub}: ${flag}`);
      }
    }
  }
  return problems;
}

describe('the mem quick start copies no values and states the mode condition', () => {
  it('uses only subcommands and flags the CLI declares', () => {
    expect([...unknownFlags(en()), ...unknownFlags(ja()), ...unknownFlags(stage7())]).toEqual([]);

    // Control: a flag the CLI does not declare is caught.
    expect(unknownFlags(en().replace('--kind next', '--kinds next'))).toEqual(['add: --kinds']);
  });

  /** Values the help owns: exit codes, size limits, and an exit-code table. */
  function valueOffences(text: string): string[] {
    const offences: string[] = [];
    for (const [index, line] of text.split('\n').entries()) {
      if (/\bexit \d+/i.test(line)) offences.push(`${index + 1}: exit code`);
      if (/\b\d+ (?:characters|bytes|文字|バイト)\b/.test(line)) offences.push(`${index + 1}: limit`);
      if (/^\|\s*Exit codes?\b/i.test(line)) offences.push(`${index + 1}: exit table`);
    }
    return offences;
  }

  it('copies no values the help owns', () => {
    expect([...valueOffences(en()), ...valueOffences(ja())]).toEqual([]);

    // Control: a copied exit code is caught.
    expect(valueOffences(`${en()}\nexit 50\n`)).toEqual([`${en().split('\n').length + 1}: exit code`]);
  });

  interface Unit {
    line: number;
    text: string;
  }

  /** Paragraphs, table rows and list items, the way public-docs-4569 cuts them. */
  function units(text: string): Unit[] {
    const lines = text.split('\n');
    const out: Unit[] = [];
    const fence = /^\s*```/;
    const row = /^\s*\|/;
    const item = /^\s*(?:[-*+]|\d+\.)\s/;
    const heading = /^#{1,6}\s/;
    const startsBlock = (line: string) =>
      line.trim() === '' || row.test(line) || fence.test(line) || heading.test(line) || item.test(line);

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === '' || heading.test(line)) {
        i += 1;
        continue;
      }
      if (fence.test(line)) {
        let j = i + 1;
        while (j < lines.length && !fence.test(lines[j])) j += 1;
        const end = Math.min(j, lines.length - 1);
        const previous = out[out.length - 1];
        const gapBlank =
          previous !== undefined && lines.slice(previous.line, i).every((one) => one.trim() === '');
        const block = lines.slice(i, end + 1).join('\n');
        if (previous && gapBlank && previous.text.startsWith('-')) {
          previous.text = `${previous.text}\n${block}`;
        } else {
          out.push({ line: i + 1, text: block });
        }
        i = end + 1;
        continue;
      }
      if (row.test(line)) {
        out.push({ line: i + 1, text: line });
        i += 1;
        continue;
      }
      let j = i;
      while (j + 1 < lines.length && !startsBlock(lines[j + 1])) j += 1;
      out.push({ line: i + 1, text: lines.slice(i, j + 1).join('\n') });
      i = j + 1;
    }
    return out;
  }

  const MODE_MOUTH = /\bmem (?:now|add)\b/;

  /** Lines of units that name a mem write without both `on` and `off` beside it. */
  function missingModeCondition(text: string): number[] {
    return units(text)
      .filter(
        (unit) =>
          MODE_MOUTH.test(unit.text) && !(/\bon\b/.test(unit.text) && /\boff\b/.test(unit.text)),
      )
      .map((unit) => unit.line);
  }

  it('states the mode condition next to every mem command', () => {
    expect(missingModeCondition(en())).toEqual([]);
    expect(missingModeCondition(ja())).toEqual([]);

    // Control: a row for a write without on/off is caught.
    const weakened = en().replace(
      'Writes only on a branch whose mem mode is `on` (the default is `off`; the person sets the mode on the screen)',
      'Writes when the branch allows it',
    );
    expect(missingModeCondition(weakened)).toHaveLength(1);
  });

  function decisionOffences(text: string): string[] {
    return ['--kind decision', '--promote-to'].filter((term) => text.includes(term));
  }

  it('leaves decisions to the reference', () => {
    expect([...decisionOffences(en()), ...decisionOffences(ja())]).toEqual([]);

    // Control: a decision command line is caught.
    expect(decisionOffences(`${en()}\ncommandmate mem add --kind decision --text x\n`)).toEqual([
      '--kind decision',
    ]);
  });
});

describe('the screen label the app shows is the one the guide names', () => {
  const enLocale = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'locales/en/common.json'), 'utf8'));
  const jaLocale = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'locales/ja/common.json'), 'utf8'));

  const label = (locale: { mem: { features: { injectOnStart: string } } }): string =>
    locale.mem.features.injectOnStart;

  it('names the screen label the app shows', () => {
    expect(en()).toContain(label(enLocale));
    expect(stage7()).toContain(label(enLocale));
    expect(ja()).toContain(label(jaLocale));

    // Control: text without the label is caught.
    const missing = (text: string, name: string): boolean => !text.includes(name);
    expect(missing(en().replaceAll(label(enLocale), 'somewhere'), label(enLocale))).toBe(true);
  });
});

describe('the quick start is reachable from every public entrance', () => {
  const LINK = {
    readme: '](./docs/en/user-guide/mem-quick-start.md)',
    ja: '](../user-guide/mem-quick-start.md)',
    llms: 'https://github.com/Kewton/CommandMate/blob/main/docs/en/user-guide/mem-quick-start.md',
  };

  function missingLinks(files: { readme: string; ja: string; llms: string }): string[] {
    const missing: string[] = [];
    if (!files.readme.includes(LINK.readme)) missing.push('README.md');
    if (!files.ja.includes(LINK.ja)) missing.push('docs/ja/README.md');
    if (!files.llms.includes(LINK.llms)) missing.push('llms.txt');
    return missing;
  }

  it('is linked from the READMEs and llms.txt', () => {
    const files = {
      readme: fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'),
      ja: fs.readFileSync(path.join(REPO_ROOT, 'docs/ja/README.md'), 'utf8'),
      llms: fs.readFileSync(path.join(REPO_ROOT, 'website/llms.txt'), 'utf8'),
    };

    expect(missingLinks(files)).toEqual([]);

    // Control: a README without the link is caught.
    expect(
      missingLinks({ ...files, readme: files.readme.replace(LINK.readme, '(./somewhere-else.md)') }),
    ).toEqual(['README.md']);
  });
});

describe('Stage 7 of the setup guide carries what the Issue asks for', () => {
  function stage7Problems(guide: string): string[] {
    const body = stage7Of(guide);
    if (!body) return ['no Stage 7'];
    const problems: string[] = [];

    if (!body.includes('commandmate mem mode')) problems.push('Check: mem mode');
    const installLines = body
      .split('\n')
      .filter((line) => line.includes('commandmate skill install cmate-handoff'));
    if (!installLines.some((line) => line.includes('--dry-run'))) problems.push('Run: --dry-run');
    if (!installLines.some((line) => line.includes('--yes'))) problems.push('Run: --yes');

    const templates = [...body.matchAll(/```text\n([\s\S]*?)```/g)].map((match) =>
      match[1].trimEnd().split('\n'),
    );
    const template = templates.find((lines) => lines.some((line) => line.includes('commandmate mem now')));
    if (!template) problems.push('template fence');
    else if (template.length !== 4) problems.push(`template lines: ${template.length}`);

    if (!(body.includes('Repositories') && body.includes('"mem"'))) problems.push('screen place');
    if (!body.includes('commandmate brief')) problems.push('Confirm: brief');
    return problems;
  }

  it('Stage 7 carries the five steps the Issue names', () => {
    expect(stage7Problems(SETUP_GUIDE)).toEqual([]);

    // Control: a five-line template is caught.
    const five = SETUP_GUIDE.replace(
      'Only the person changes the mem mode, on CommandMate\'s screen; if a mem command says it is disabled, tell them.',
      "Only the person changes the mem mode, on CommandMate's screen.\nAsk the person before a restart.",
    );
    expect(stage7Problems(five)).toEqual(['template lines: 5']);
  });

  it('asks the person to turn mem on, on the screen', () => {
    const ask = stage7().split('### Ask the person first')[1].split('\n### ')[0];

    const missing = (text: string, word: string): boolean => !text.includes(word);
    expect(['mem', 'screen'].filter((word) => missing(ask, word))).toEqual([]);

    // Control: a section without either word is caught.
    const without = ask.replace(/mem/g, '').replace(/screen/g, '');
    expect(['mem', 'screen'].filter((word) => missing(without, word))).toEqual(['mem', 'screen']);
  });
});

describe('the public text carries no personal or internal names', () => {
  const FORBIDDEN: RegExp[] = [
    /\/Users\//,
    /\/home\//,
    /[\w.+-]+@[\w-]+\.[\w.]+/,
    /\bclaude-\d/,
    /\bcodex-\d/,
    /\bdev-leader\b/,
    /\bproject-manager\b/,
    /github\.com\/(?!Kewton\/CommandMate)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/,
  ];

  function personalNames(text: string): string[] {
    return FORBIDDEN.filter((pattern) => pattern.test(text)).map((pattern) => pattern.source);
  }

  it('carries no personal or internal names', () => {
    expect(personalNames(en())).toEqual([]);
    expect(personalNames(ja())).toEqual([]);
    expect(personalNames(stage7())).toEqual([]);

    // Control: an absolute home path is caught.
    expect(personalNames(`${en()}\n/Users/someone/repository\n`)).toEqual([/\/Users\//.source]);
  });
});
