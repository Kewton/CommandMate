/**
 * scope-pins.mjs (Issue #4985): tests that pin files a contract's scope changes.
 *
 * S1〜S14 follow goal-4985.md section 3. Every tree is made under os.tmpdir()
 * and removed after each test; no file of the repository is changed.
 *
 * @vitest-environment node
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { scopePins } from '../../../../scripts/orchestrate/scope-pins.mjs';
import { walkTree } from '../../../helpers/tolerant-walk';

const SCRIPT = path.resolve(__dirname, '../../../../scripts/orchestrate/contract.mjs');
const ISSUE = 4985;
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix = 'cm-scope-pins-4985-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function pinLines(stderr: string): string[] {
  return stderr.split('\n').filter((line) => line.startsWith(`contract: pins: #${ISSUE}:`));
}

function noteLines(stderr: string): string[] {
  return stderr.split('\n').filter((line) => line.startsWith('contract: note:'));
}

function hitLines(lines: string[]): string[] {
  return lines.filter((line) => /^contract: pins: #\d+: \[(?:sha|size|text)\]/.test(line));
}

function expectNoDetailMarks(lines: string[]): void {
  const details = hitLines(lines).join('\n');
  expect(details).not.toContain('[sha]');
  expect(details).not.toContain('[size]');
  expect(details).not.toContain('[text]');
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function generate(config: unknown, args: string[], options: { cwd?: string } = {}): Run {
  const dir = tempDir('cm-scope-pins-4985-cfg-');
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify(config));
  const run = spawnSync(process.execPath, [SCRIPT, 'generate', '--config', configFile, ...args], {
    cwd: options.cwd ?? dir,
    encoding: 'utf8',
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

function filesUnder(root: string): string[] {
  const found: string[] = [];
  walkTree(
    root,
    (full, _name, stat) => {
      if (stat.isFile()) found.push(path.relative(root, full).split(path.sep).join('/'));
    },
    { followSymlinks: false }
  );
  return found.sort();
}

const baseConfig = {
  issue: ISSUE,
  key: '4985-unit',
  title: 'scope pins',
  scope: ['docs/x/**'],
  gates: ['lint', 'typecheck'],
  issueBody: '本文',
};

const VERIFY_CONTENT = 'gates:\n  - id: lint\n    command: node scripts/verify-runner.mjs --all\n';
const SIZE_BODY = 'a'.repeat(107992);
const SIZE_TEST = [
  "import fs from 'fs';",
  "import path from 'path';",
  "import { ORCHESTRATE_MD_SIZE_LIMIT_BYTES } from '../../../scripts/check-orchestrate-size.mjs';",
  '',
  "const REPO_ROOT = path.resolve(__dirname, '../../..');",
  "const BODY = path.join(REPO_ROOT, '.claude/commands/orchestrate.md');",
  'const TARGET_BYTES = 108000;',
  '',
  "describe('Issue #4276: headroom under the cap', () => {",
  "  it('the body is at most 108000 bytes', () => {",
  '    expect(fs.statSync(BODY).size).toBeLessThanOrEqual(TARGET_BYTES);',
  '  });',
  '',
  "  it('the target keeps at least 10000 bytes of headroom under the cap', () => {",
  '    expect(ORCHESTRATE_MD_SIZE_LIMIT_BYTES - TARGET_BYTES).toBeGreaterThanOrEqual(10000);',
  '  });',
  '});',
].join('\n');
const LESS_THAN_SIZE_TEST = [
  "const ROOT = path.resolve(__dirname, '../../..');",
  "const BODY = path.join(ROOT, '.claude', 'commands', 'orchestrate.md');",
  'const bytes = statSync(BODY).size;',
  'expect(bytes).toBeLessThan(108000);',
].join('\n');

function s1Tree(): { wt: string; config: Record<string, unknown> } {
  const wt = tempDir('cm-scope-pins-4985-s1-');
  writeFile(wt, '.commandmate/verify.yaml', VERIFY_CONTENT);
  writeFile(wt, 'tests/unit/verify-yaml.oracle.ts', `export const VERIFY_SHA = '${sha256(VERIFY_CONTENT)}';\n`);
  writeFile(
    wt,
    'tests/unit/verify-yaml.test.ts',
    [
      "const REPO = path.resolve(__dirname, '../../..');",
      "const MISSING = `${REPO}/.commandmate/verify.yaml is missing`;",
      "const COMMAND = 'node scripts/verify-runner.mjs --all';",
    ].join('\n')
  );
  const config = { ...baseConfig, key: '4985-s1', scope: ['.commandmate/verify.yaml'] };
  return { wt, config };
}

function s2Tree(extraScope: string[] = []): { wt: string; config: Record<string, unknown> } {
  const wt = tempDir('cm-scope-pins-4985-s2-');
  writeFile(wt, '.claude/commands/orchestrate.md', SIZE_BODY);
  writeFile(wt, '.commandmate/verify.yaml', 'gates: []\n');
  writeFile(wt, 'tests/unit/docs/orchestrate-size-headroom-4276.test.ts', SIZE_TEST);
  const config = {
    ...baseConfig,
    key: '4985-s2',
    scope: ['.claude/commands/orchestrate.md', '.commandmate/verify.yaml', ...extraScope],
    issueBody: 'goal には 118,000 とだけ書いた',
  };
  return { wt, config };
}

describe('S1〜S3: the two missed cases (#4981 and #4878) and a mentioned test', () => {
  it(
    'S1: verify.yaml in scope: the oracle comes out as [sha] and the test as [text]',
    () => {
      const { wt, config } = s1Tree();
      const run = generate(config, ['--worktree', wt]);
      expect(run.status).toBe(0);
      const lines = pinLines(run.stderr);
      expect(lines[0]).toContain('引いたファイル=1');
      expect(lines[0]).toContain('まだ無いファイル=0');
      expect(lines[0]).toContain('見た試験=2');
      expect(lines[0]).toContain('言及の無い試験=2');
      expect(lines[0]).toContain('言及の在る試験=0');
      expect(lines[0]).toContain('名前だけ=0');
      expect(lines[0]).toContain('飛ばした=0');
      expect(lines).toContain(`contract: pins: #${ISSUE}: [sha] .commandmate/verify.yaml — tests/unit/verify-yaml.oracle.ts`);
      expect(lines).toContain(`contract: pins: #${ISSUE}: [text] .commandmate/verify.yaml — tests/unit/verify-yaml.test.ts`);
    },
    30_000
  );

  it(
    'S2: orchestrate.md 107,992 bytes with a 108000 limit: [size] names 108000, 107992 and 8 remaining',
    () => {
      const { wt, config } = s2Tree();
      const run = generate(config, ['--worktree', wt]);
      expect(run.status).toBe(0);
      const lines = pinLines(run.stderr);
      expect(lines[0]).toContain('言及の無い試験=1');
      expect(lines[0]).toContain('言及の在る試験=0');
      expect(lines).toContain(
        `contract: pins: #${ISSUE}: [size] .claude/commands/orchestrate.md 上限 108000・今 107992・残り 8 bytes — tests/unit/docs/orchestrate-size-headroom-4276.test.ts`
      );
      expect(lines.some((line) => line.includes('[size]') && line.includes('言及あり'))).toBe(false);
    },
    30_000
  );

  it(
    'S2: 対照: toBeLessThan(108000) の形も [size] に出る',
    () => {
      const wt = tempDir('cm-scope-pins-4985-s2-less-');
      writeFile(wt, '.claude/commands/orchestrate.md', SIZE_BODY);
      writeFile(wt, '.commandmate/verify.yaml', 'gates: []\n');
      writeFile(wt, 'tests/unit/docs/orchestrate-size-less-than.test.ts', LESS_THAN_SIZE_TEST);
      const config = {
        ...baseConfig,
        key: '4985-s2-less',
        scope: ['.claude/commands/orchestrate.md', '.commandmate/verify.yaml'],
        issueBody: '本文',
      };
      const run = generate(config, ['--worktree', wt]);
      expect(run.status).toBe(0);
      expect(pinLines(run.stderr)).toContain(
        `contract: pins: #${ISSUE}: [size] .claude/commands/orchestrate.md 上限 108000・今 107992・残り 8 bytes — tests/unit/docs/orchestrate-size-less-than.test.ts`
      );
    },
    30_000
  );

  it(
    'S3: the same test in the scope: [size] is still shown, marked as mentioned',
    () => {
      const { wt, config } = s2Tree(['tests/unit/docs/orchestrate-size-headroom-4276.test.ts']);
      const run = generate(config, ['--worktree', wt]);
      expect(run.status).toBe(0);
      const lines = pinLines(run.stderr);
      expect(lines[0]).toContain('言及の無い試験=0');
      expect(lines[0]).toContain('言及の在る試験=1');
      expect(lines).toContain(
        `contract: pins: #${ISSUE}: [size] .claude/commands/orchestrate.md 上限 108000・今 107992・残り 8 bytes — tests/unit/docs/orchestrate-size-headroom-4276.test.ts（言及あり）`
      );
    },
    30_000
  );
});

describe('S4: each way to write a path name in its own tree', () => {
  const FORMS: Array<[string, string]> = [
    ['whole', "const p = 'docs/guide/target.md';\n"],
    ['dot slash', "const p = './docs/guide/target.md';\n"],
    ['parent prefix', "const p = '../../docs/guide/target.md';\n"],
    ['template head ${ROOT}/', 'const p = `${ROOT}/docs/guide/target.md`;\n'],
    ['path.join all segments', "const p = path.join(ROOT, 'docs', 'guide', 'target.md');\n"],
    ['path.join one combined segment', "const p = path.join(ROOT, 'docs/guide', 'target.md');\n"],
    ['path.join head .. segments', "const p = path.join(__dirname, '..', '..', 'docs', 'guide', 'target.md');\n"],
    ['path.join head ../ combined', "const p = path.join(__dirname, '../../docs/guide', 'target.md');\n"],
    ['bare join from path', "import { join } from 'path';\nconst p = join(ROOT, 'docs', 'guide', 'target.md');\n"],
    ['path.resolve', "const p = path.resolve(ROOT, 'docs', 'guide', 'target.md');\n"],
    ['template head ${ROOT}/ in path.join', "const p = path.join(`${ROOT}/docs`, 'guide', 'target.md');\n"],
  ];

  for (const [label, source] of FORMS) {
    it(`S4: ${label}`, () => {
      const wt = tempDir('cm-scope-pins-4985-s4-');
      writeFile(wt, 'docs/guide/target.md', 'target-content');
      writeFile(wt, 'tests/unit/form.test.ts', source);
      const lines = scopePins({ issue: ISSUE, scope: ['docs/guide/target.md'] }, { worktree: wt });
      expect(lines[0]).toContain('引いたファイル=1');
      expect(lines[0]).toContain('見た試験=1');
      expect(lines[0]).toContain('名前だけ=1');
    });
  }
});

describe('S5: negative controls', () => {
  function runOne(files: Record<string, string | Buffer>, tests: Record<string, string>, scope: string[]): string[] {
    const wt = tempDir('cm-scope-pins-4985-neg-');
    for (const [rel, content] of Object.entries(files)) writeFile(wt, rel, content);
    for (const [rel, content] of Object.entries(tests)) writeFile(wt, rel, content);
    return scopePins({ issue: ISSUE, scope }, { worktree: wt });
  }

  function expectNoHits(lines: string[], testRel: string): void {
    const text = lines.join('\n');
    expectNoDetailMarks(lines);
    expect(text).not.toContain(testRel);
    expect(lines[0]).toContain('名前だけ=0');
    expect(text).toContain('見つからなかった（無い事の証拠ではない）');
  }

  it('S5: 陰性 コメントだけ: path and sha in comments do not match', () => {
    const content = 'comment-file-content';
    const lines = runOne(
      { 'docs/x.md': content },
      {
        'tests/unit/comment.test.ts': `// docs/x.md ${sha256(content)} comment-file-content\n/* docs/x.md ${sha256(content)} */\nconst n = 1;\n`,
      },
      ['docs/x.md']
    );
    expectNoHits(lines, 'tests/unit/comment.test.ts');
  });

  it('S5: 陰性 import だけ: an import specifier does not match', () => {
    const lines = runOne(
      { 'docs/x.md': 'import-file-content' },
      { 'tests/unit/import.test.ts': "import { x } from '../../../docs/x.md';\n" },
      ['docs/x.md']
    );
    expectNoHits(lines, 'tests/unit/import.test.ts');
  });

  it('S5: 陰性 vi.mock だけ: a vi.mock specifier does not match', () => {
    const lines = runOne(
      { 'docs/x.md': 'mock-file-content' },
      { 'tests/unit/vimock.test.ts': "vi.mock('../../../docs/x.md', () => ({}));\n" },
      ['docs/x.md']
    );
    expectNoHits(lines, 'tests/unit/vimock.test.ts');
  });

  it('S5: 陰性 x.md.bak: a longer extension is another file', () => {
    const lines = runOne(
      { 'docs/x.md': 'x-content' },
      { 'tests/unit/bak.test.ts': "const p = 'docs/x.md.bak';\n" },
      ['docs/x.md']
    );
    expectNoHits(lines, 'tests/unit/bak.test.ts');
    expect(lines[0]).toContain('名前だけ=0');
  });

  it('S5: 陰性 docs/CLAUDE.md: it is not the root CLAUDE.md', () => {
    const lines = runOne(
      { 'CLAUDE.md': 'root-claude-content' },
      { 'tests/unit/docs-claude.test.ts': "const p = 'docs/CLAUDE.md';\n" },
      ['CLAUDE.md']
    );
    expectNoHits(lines, 'tests/unit/docs-claude.test.ts');
    expect(lines[0]).toContain('名前だけ=0');
  });

  it('S5: 陰性 inverse: the root CLAUDE.md is not docs/CLAUDE.md', () => {
    const lines = runOne(
      { 'docs/CLAUDE.md': 'docs-claude-content' },
      { 'tests/unit/root-claude.test.ts': "const p = 'CLAUDE.md';\n" },
      ['docs/CLAUDE.md']
    );
    expectNoHits(lines, 'tests/unit/root-claude.test.ts');
    expect(lines[0]).toContain('名前だけ=0');
  });

  it('S5: 陰性 大きさが上限を超えた後: current 200 with limit 100 is not [size]', () => {
    const lines = runOne(
      { 'docs/size.md': 'a'.repeat(200) },
      {
        'tests/unit/size-too-big.test.ts': [
          "const ROOT = path.resolve(__dirname, '../../..');",
          "const FILE = path.join(ROOT, 'docs', 'size.md');",
          'const size = statSync(FILE).size;',
          'expect(size).toBeLessThan(100);',
        ].join('\n'),
      },
      ['docs/size.md']
    );
    expectNoDetailMarks(lines);
    expect(lines[0]).toContain('名前だけ=1');
  });

  it('S5: 陰性 上限が 1.15 倍より上: current 100 with limit 200 is not [size]', () => {
    const lines = runOne(
      { 'docs/size.md': 'a'.repeat(100) },
      {
        'tests/unit/size-above-ratio.test.ts': [
          "const ROOT = path.resolve(__dirname, '../../..');",
          "const FILE = path.join(ROOT, 'docs', 'size.md');",
          'const size = statSync(FILE).size;',
          'expect(size).toBeLessThan(200);',
        ].join('\n'),
      },
      ['docs/size.md']
    );
    expectNoDetailMarks(lines);
    expect(lines[0]).toContain('名前だけ=1');
  });

  it('S5: 陰性 12 字より短い字だけ同じ: a 10-character match is not [text]', () => {
    const lines = runOne(
      { 'docs/short.md': 'short-body' },
      {
        'tests/unit/short.test.ts': [
          'const ROOT = process.cwd();',
          "const p = 'docs/short.md';",
          "const same = 'short-body';",
        ].join('\n'),
      },
      ['docs/short.md']
    );
    expectNoDetailMarks(lines);
    expect(lines[0]).toContain('名前だけ=1');
  });

  it('S5: 陰性 根の印が無い: the same name and text without process.cwd()/__dirname/import.meta is not [text]', () => {
    const lines = runOne(
      { 'docs/rootless.md': 'rootless-file-content' },
      {
        'tests/unit/rootless.test.ts': [
          "const p = 'docs/rootless.md';",
          "const same = 'rootless-file-content';",
        ].join('\n'),
      },
      ['docs/rootless.md']
    );
    expectNoDetailMarks(lines);
    expect(lines[0]).toContain('名前だけ=1');
  });

  it('S5: 陰性 toBeGreaterThanOrEqual だけ: it is not [size]', () => {
    const lines = runOne(
      { 'docs/size.md': 'a'.repeat(100) },
      {
        'tests/unit/size-greater.test.ts': [
          "const ROOT = path.resolve(__dirname, '../../..');",
          "const FILE = path.join(ROOT, 'docs', 'size.md');",
          'const size = statSync(FILE).size;',
          'expect(size).toBeGreaterThanOrEqual(100);',
        ].join('\n'),
      },
      ['docs/size.md']
    );
    expectNoDetailMarks(lines);
    expect(lines[0]).toContain('名前だけ=1');
  });

  it('S5: 陰性 path.join で直下でない CLAUDE.md: path.join(ROOT, docs, CLAUDE.md) is not the root CLAUDE.md', () => {
    const lines = runOne(
      { 'CLAUDE.md': 'root-claude-content' },
      { 'tests/unit/join-root.test.ts': "const p = path.join(ROOT, 'docs', 'CLAUDE.md');\n" },
      ['CLAUDE.md']
    );
    expectNoHits(lines, 'tests/unit/join-root.test.ts');
  });

  it('S5: 陰性 bare join で直下でない CLAUDE.md: join(ROOT, docs, CLAUDE.md) is not the root CLAUDE.md', () => {
    const lines = runOne(
      { 'CLAUDE.md': 'root-claude-content' },
      {
        'tests/unit/join-bare-root.test.ts':
          "import { join } from 'path';\nconst p = join(ROOT, 'docs', 'CLAUDE.md');\n",
      },
      ['CLAUDE.md']
    );
    expectNoHits(lines, 'tests/unit/join-bare-root.test.ts');
  });

  it('S5: 陰性 path.resolve で直下でない CLAUDE.md: path.resolve(ROOT, docs, CLAUDE.md) is not the root CLAUDE.md', () => {
    const lines = runOne(
      { 'CLAUDE.md': 'root-claude-content' },
      { 'tests/unit/resolve-root.test.ts': "const p = path.resolve(ROOT, 'docs', 'CLAUDE.md');\n" },
      ['CLAUDE.md']
    );
    expectNoHits(lines, 'tests/unit/resolve-root.test.ts');
  });

  it('S5: 陰性 間に変数が在る並び: path.join(ROOT, docs, name, CLAUDE.md) is not the root CLAUDE.md', () => {
    const lines = runOne(
      { 'CLAUDE.md': 'root-claude-content' },
      { 'tests/unit/join-middle.test.ts': "const p = path.join(ROOT, 'docs', name, 'CLAUDE.md');\n" },
      ['CLAUDE.md']
    );
    expectNoHits(lines, 'tests/unit/join-middle.test.ts');
  });
});

describe('S6: mention by the scope glob or by the generated goal', () => {
  const PIN_TEST = [
    "const ROOT = path.resolve(__dirname, '../../..');",
    "const FILE = path.join(ROOT, 'docs', 'x.md');",
    "const needle = 'mentioned-text-long';",
  ].join('\n');

  function tree(testRel: string): { wt: string } {
    const wt = tempDir('cm-scope-pins-4985-s6-');
    writeFile(wt, 'docs/x.md', 'mentioned-text-long');
    writeFile(wt, testRel, PIN_TEST);
    return { wt };
  }

  it(
    'S6: a scope glob that matches the test suppresses [text] and counts it as mentioned',
    () => {
      const testRel = 'tests/unit/scoped.test.ts';
      const { wt } = tree(testRel);
      const config = { ...baseConfig, key: '4985-s6a', scope: ['docs/x.md', 'tests/unit/**'] };
      const run = generate(config, ['--worktree', wt, '--stdout']);
      const lines = pinLines(run.stderr);
      expect(lines[0]).toContain('言及の無い試験=0');
      expect(lines[0]).toContain('言及の在る試験=1');
      expect(hitLines(lines).some((line) => line.includes('[text]'))).toBe(false);
      expect(lines.some((line) => line.includes(testRel))).toBe(false);
    },
    30_000
  );

  it(
    'S6: the test filename in the generated goal suppresses [text] and counts it as mentioned',
    () => {
      const testRel = 'tests/unit/goal-named.test.ts';
      const { wt } = tree(testRel);
      const config = { ...baseConfig, key: '4985-s6b', scope: ['docs/x.md'], issueBody: `関連: ${testRel} を読む` };
      const run = generate(config, ['--worktree', wt, '--stdout']);
      const lines = pinLines(run.stderr);
      expect(lines[0]).toContain('言及の無い試験=0');
      expect(lines[0]).toContain('言及の在る試験=1');
      expect(hitLines(lines).some((line) => line.includes('[text]'))).toBe(false);
      expect(lines.some((line) => line.includes(testRel))).toBe(false);
    },
    30_000
  );

  it(
    'S6: neither the scope nor the goal mentions the test: [text] names it',
    () => {
      const testRel = 'tests/unit/plain.test.ts';
      const { wt } = tree(testRel);
      const config = { ...baseConfig, key: '4985-s6c', scope: ['docs/x.md'] };
      const run = generate(config, ['--worktree', wt, '--stdout']);
      const lines = pinLines(run.stderr);
      expect(lines[0]).toContain('言及の無い試験=1');
      expect(lines[0]).toContain('言及の在る試験=0');
      expect(lines).toContain(`contract: pins: #${ISSUE}: [text] docs/x.md — ${testRel}`);
    },
    30_000
  );
});

describe('S7: scope expansion', () => {
  it('S7: file, folder, **, braces and [id] expand; a missing file is counted; a glob over 40 files is not expanded', () => {
    const wt = tempDir('cm-scope-pins-4985-s7-');
    writeFile(wt, 'docs/file.md', 'file');
    writeFile(wt, 'folder/a.txt', 'a');
    writeFile(wt, 'folder/sub/b.txt', 'b');
    writeFile(wt, 'deep/a/one.ts', 'one');
    writeFile(wt, 'deep/b/two.ts', 'two');
    writeFile(wt, 'brace/x.ts', 'x');
    writeFile(wt, 'brace/y.ts', 'y');
    writeFile(wt, 'src/app/[id]/page.ts', 'page');
    for (let i = 0; i < 41; i += 1) {
      writeFile(wt, `many/f${String(i).padStart(2, '0')}.txt`, 'many');
    }
    writeFile(
      wt,
      'tests/unit/expand.test.ts',
      ["const a = 'folder/sub/b.txt';", "const b = 'src/app/[id]/page.ts';"].join('\n')
    );
    const lines = scopePins(
      {
        issue: ISSUE,
        scope: [
          'docs/file.md',
          'folder',
          'deep/**/*.ts',
          'brace/{x,y}.ts',
          'src/app/[id]/page.ts',
          'docs/missing.ts',
          'many/*.txt',
        ],
      },
      { worktree: wt }
    );
    expect(lines[0]).toContain('引いたファイル=8');
    expect(lines[0]).toContain('まだ無いファイル=1');
    expect(lines[0]).toContain('引いていない=1');
    expect(lines[0]).toContain('名前だけ=2');
  });
});

describe('S8: five forms that cannot be seen', () => {
  it('S8: each of the five forms is absent from the hits, the last line names them, and zero says it is not proof', () => {
    const wt = tempDir('cm-scope-pins-4985-s8-');
    const a = 'export const a = 1;\n';
    const b = 'export const b = 2;\n';
    const single = 'export function pinnedFunctionName() { return "pinned-function-output"; }\n';
    writeFile(wt, 'src/lib/folder/a.ts', a);
    writeFile(wt, 'src/lib/folder/b.ts', b);
    writeFile(wt, 'src/lib/single.ts', single);
    writeFile(
      wt,
      'tests/unit/folder-read.test.ts',
      [
        "const ROOT = path.resolve(__dirname, '../../..');",
        "const dir = path.join(ROOT, 'src', 'lib', 'folder');",
        "expect(readdirSync(dir).sort()).toEqual(['a.ts', 'b.ts']);",
      ].join('\n')
    );
    writeFile(wt, 'tests/unit/combined-hash.test.ts', `const combined = '${sha256(a + b)}';\n`);
    writeFile(
      wt,
      'tests/unit/assembled-path.test.ts',
      ["const ROOT = process.cwd();", "const file = [ROOT, 'src', 'lib', 'single.ts'].join('/');"].join('\n')
    );
    writeFile(
      wt,
      'tests/unit/function-name.test.ts',
      ["import { pinnedFunctionName } from '../../../src/lib/single';", "expect(typeof pinnedFunctionName).toBe('function');"].join('\n')
    );
    writeFile(wt, 'tests/unit/import-only.test.ts', "import '../../../src/lib/folder/a.ts';\n");
    const lines = scopePins({ issue: ISSUE, scope: ['src/lib/folder/**', 'src/lib/single.ts'] }, { worktree: wt });
    const text = lines.join('\n');
    expect(lines[0]).toContain('引いたファイル=3');
    expect(lines[0]).toContain('見た試験=5');
    expect(lines[0]).toContain('名前だけ=0');
    expectNoDetailMarks(lines);
    for (const name of ['folder-read.test.ts', 'combined-hash.test.ts', 'assembled-path.test.ts', 'function-name.test.ts', 'import-only.test.ts']) {
      expect(text).not.toContain(name);
    }
    expect(text).toContain('見つからなかった（無い事の証拠ではない）');
    for (const form of [
      'フォルダごと読む試験',
      '複数のファイルをまとめた hash',
      '組み立てたパス',
      '関数や表の名前だけで固定する試験',
      'import だけの試験',
    ]) {
      expect(lines[lines.length - 1]).toContain(form);
    }
  });
});

describe('S9〜S12: the contract, exit codes and stderr are not changed by pins', () => {
  const s9Config = {
    ...baseConfig,
    key: '4985-s9',
    scope: ['src/lib/db/**'],
    issueBody: '本文',
  };

  function s9Tree(withPins: boolean): string {
    const wt = tempDir('cm-scope-pins-4985-s9-');
    writeFile(wt, 'src/lib/db/pinned.ts', 'export const pinnedValue = "pinned-value-long-string";\n');
    if (withPins) {
      writeFile(
        wt,
        'tests/unit/pin.test.ts',
        [
          "const ROOT = path.resolve(__dirname, '../../..');",
          "const FILE = path.join(ROOT, 'src', 'lib', 'db', 'pinned.ts');",
          "const needle = 'pinned-value-long-string';",
          "expect(readFileSync(FILE, 'utf8')).toContain(needle);",
        ].join('\n')
      );
    }
    return wt;
  }

  const contractOf = (wt: string) => path.join(wt, '.commandmate', 'tasks', 'issue-4985-s9.yaml');
  const sidecarOf = (wt: string) => path.join(wt, '.commandmate', 'tasks', 'table-4985.json');

  it(
    'S9: --stdout 対照: stdout, sidecar and exit are identical with and without pin tests',
    () => {
      const withWt = s9Tree(true);
      const withoutWt = s9Tree(false);
      const withRun = generate(s9Config, ['--worktree', withWt, '--stdout']);
      const withoutRun = generate(s9Config, ['--worktree', withoutWt, '--stdout']);
      expect(withRun.status).toBe(0);
      expect(withoutRun.status).toBe(0);
      expect(withRun.stdout).toBe(withoutRun.stdout);
      expect(withRun.status).toBe(withoutRun.status);
      expect(fs.readFileSync(sidecarOf(withWt)).equals(fs.readFileSync(sidecarOf(withoutWt)))).toBe(true);
      expect(pinLines(withRun.stderr)).toContain(
        `contract: pins: #${ISSUE}: [text] src/lib/db/pinned.ts — tests/unit/pin.test.ts`
      );
    },
    30_000
  );

  it(
    'S9: --out 対照: the contract file, sidecar, stdout and exit are identical with and without pin tests',
    () => {
      const withWt = s9Tree(true);
      const withoutWt = s9Tree(false);
      const outDir = tempDir('cm-scope-pins-4985-out-');
      const outFile = path.join(outDir, 'contract.yaml');
      const withRun = generate(s9Config, ['--worktree', withWt, '--out', outFile]);
      const withBytes = fs.readFileSync(outFile);
      fs.rmSync(outFile, { force: true });
      const withoutRun = generate(s9Config, ['--worktree', withoutWt, '--out', outFile]);
      const withoutBytes = fs.readFileSync(outFile);
      expect(withRun.status).toBe(0);
      expect(withoutRun.status).toBe(0);
      expect(withRun.status).toBe(withoutRun.status);
      expect(withRun.stdout).toBe(withoutRun.stdout);
      expect(withBytes.equals(withoutBytes)).toBe(true);
      expect(fs.readFileSync(sidecarOf(withWt)).equals(fs.readFileSync(sidecarOf(withoutWt)))).toBe(true);
    },
    30_000
  );

  it(
    'S9: 既定の書き先 対照: the contract file, sidecar, stdout and exit are identical with and without pin tests',
    () => {
      const wt = s9Tree(true);
      const withRun = generate(s9Config, ['--worktree', wt]);
      const withBytes = fs.readFileSync(contractOf(wt));
      const withSidecar = fs.readFileSync(sidecarOf(wt));
      fs.rmSync(path.join(wt, 'tests'), { recursive: true, force: true });
      fs.rmSync(contractOf(wt), { force: true });
      const withoutRun = generate(s9Config, ['--worktree', wt]);
      const withoutBytes = fs.readFileSync(contractOf(wt));
      const withoutSidecar = fs.readFileSync(sidecarOf(wt));
      expect(withRun.status).toBe(0);
      expect(withoutRun.status).toBe(0);
      expect(withRun.status).toBe(withoutRun.status);
      expect(withRun.stdout).toBe(withoutRun.stdout);
      expect(withBytes.equals(withoutBytes)).toBe(true);
      expect(withSidecar.equals(withoutSidecar)).toBe(true);
    },
    30_000
  );

  it(
    'S10: no --worktree still generates the contract, exit 0, and one 調べていない line',
    () => {
      const run = generate({ ...baseConfig, key: '4985-s10a' }, ['--stdout'], { cwd: tempDir() });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('version: 1');
      const lines = pinLines(run.stderr);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('調べていない');
    },
    30_000
  );

  it(
    'S10: no tests/ still generates the contract, exit 0, and one 調べていない line',
    () => {
      const wt = tempDir('cm-scope-pins-4985-s10b-');
      writeFile(wt, '.commandmate/verify.yaml', 'gates: []\n');
      const run = generate({ ...baseConfig, key: '4985-s10b', scope: ['src/lib/db/**'] }, ['--worktree', wt, '--stdout']);
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('version: 1');
      const lines = pinLines(run.stderr);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('調べていない');
    },
    30_000
  );

  it.skipIf(IS_ROOT)(
    'S10: an unreadable test still generates the contract, exit 0, and one 調べていない line',
    () => {
      const wt = tempDir('cm-scope-pins-4985-s10c-');
      writeFile(wt, '.commandmate/verify.yaml', 'gates: []\n');
      writeFile(wt, 'tests/unit/locked.test.ts', "it('x', () => {});\n");
      const locked = path.join(wt, 'tests', 'unit', 'locked.test.ts');
      fs.chmodSync(locked, 0o000);
      try {
        const run = generate({ ...baseConfig, key: '4985-s10c' }, ['--worktree', wt, '--stdout']);
        expect(run.status).toBe(0);
        expect(run.stdout).toContain('version: 1');
        const lines = pinLines(run.stderr);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('調べていない');
      } finally {
        fs.chmodSync(locked, 0o600);
      }
    },
    30_000
  );

  it(
    'S11: 対照: a config error (exit 1), a usage error (exit 2) and a different existing contract (exit 1) print no pins lines',
    () => {
      const invalid = generate({ ...baseConfig, key: '4985-s11', title: '' }, ['--stdout'], { cwd: tempDir() });
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('contract config is invalid:');
      expect(invalid.stderr).toContain('title: required');
      expect(pinLines(invalid.stderr)).toEqual([]);

      const usage = generate({ ...baseConfig, key: '4985-s11' }, ['--unknown'], { cwd: tempDir() });
      expect(usage.status).toBe(2);
      expect(usage.stderr).toContain('unknown argument: --unknown');
      expect(usage.stderr).toContain('Usage:');
      expect(pinLines(usage.stderr)).toEqual([]);

      const wt = tempDir('cm-scope-pins-4985-s11-');
      const first = generate({ ...baseConfig, key: '4985-s11', title: 'first' }, ['--worktree', wt]);
      expect(first.status).toBe(0);
      const second = generate({ ...baseConfig, key: '4985-s11', title: 'second' }, ['--worktree', wt]);
      expect(second.status).toBe(1);
      expect(second.stderr).toContain('already exists with a different contract (pass --force to replace it)');
      expect(pinLines(second.stderr)).toEqual([]);
    },
    30_000
  );

  it(
    'S12: 対照: S1 and S2 have no contract: note: line and write only the contract and the sidecar',
    () => {
      const s1 = s1Tree();
      const before1 = filesUnder(s1.wt);
      const run1 = generate(s1.config, ['--worktree', s1.wt]);
      expect(run1.status).toBe(0);
      expect(noteLines(run1.stderr)).toEqual([]);
      const added1 = filesUnder(s1.wt).filter((file) => !before1.includes(file));
      expect(added1).toEqual(['.commandmate/tasks/issue-4985-s1.yaml', '.commandmate/tasks/table-4985.json']);

      const s2 = s2Tree();
      const before2 = filesUnder(s2.wt);
      const run2 = generate(s2.config, ['--worktree', s2.wt]);
      expect(run2.status).toBe(0);
      expect(noteLines(run2.stderr)).toEqual([]);
      const added2 = filesUnder(s2.wt).filter((file) => !before2.includes(file));
      expect(added2).toEqual(['.commandmate/tasks/issue-4985-s2.yaml', '.commandmate/tasks/table-4985.json']);
    },
    30_000
  );
});

describe('S13〜S14: outside the worktree, large/binary files', () => {
  it('S13: ../, absolute paths, symlinks pointing outside and a symlink loop are not followed', () => {
    const outer = tempDir('cm-scope-pins-4985-s13-');
    const wt = path.join(outer, 'wt');
    const secret = 'outside-secret-content-4985';
    fs.mkdirSync(path.join(wt, 'tests', 'unit'), { recursive: true });
    fs.mkdirSync(path.join(outer, 'outside', 'dir'), { recursive: true });
    writeFile(outer, 'x', secret);
    writeFile(outer, 'outside/abs.txt', secret);
    writeFile(outer, 'outside/dir/inner.txt', secret);
    writeFile(wt, 'ok.txt', 'inside-only-content');
    writeFile(
      wt,
      'tests/unit/inside.test.ts',
      [`const hash = '${sha256(secret)}';`, `const text = '${secret}';`].join('\n')
    );
    fs.symlinkSync(path.join(outer, 'x'), path.join(wt, 'link-file.txt'));
    fs.symlinkSync(path.join(outer, 'outside', 'dir'), path.join(wt, 'link-dir'));
    fs.symlinkSync(path.join(outer, 'outside', 'abs.txt'), path.join(wt, 'tests', 'unit', 'outside-link.test.ts'));
    fs.symlinkSync('..', path.join(wt, 'tests', 'unit', 'loop'));
    const lines = scopePins(
      {
        issue: ISSUE,
        scope: [
          '../x',
          path.join(outer, 'outside', 'abs.txt'),
          'link-file.txt',
          'link-dir/**',
          'ok.txt',
          'tests/unit/loop/**',
        ],
      },
      { worktree: wt }
    );
    const text = lines.join('\n');
    expect(lines[0]).toContain('引いたファイル=1');
    expect(lines[0]).toContain('まだ無いファイル=0');
    expect(lines[0]).toContain('引いていない=6');
    expect(lines[0]).toContain('見た試験=1');
    expect(lines[0]).toContain('名前だけ=0');
    expectNoDetailMarks(lines);
    expect(text).toContain('見つからなかった（無い事の証拠ではない）');
  });

  it('S14: exactly 1 MB has all three marks; 1 MB + 1 byte and a NUL file have [sha] and [size] only, skipped=2', () => {
    const wt = tempDir('cm-scope-pins-4985-s14-');
    const exact = Buffer.alloc(1048576, 0x61);
    const over = Buffer.alloc(1048577, 0x62);
    const nul = Buffer.concat([Buffer.from('nul-file-body'), Buffer.from([0])]);
    writeFile(wt, 'data/exact.bin', exact);
    writeFile(wt, 'data/over.bin', over);
    writeFile(wt, 'data/nul.bin', nul);
    for (const name of ['exact', 'over', 'nul']) {
      const content = name === 'exact' ? exact : name === 'over' ? over : nul;
      writeFile(wt, `tests/unit/${name}-sha.test.ts`, `const sha = '${sha256(content)}';\n`);
    }
    const sizeTest = (name: string, limit: number) =>
      [
        "const ROOT = path.resolve(__dirname, '../../..');",
        `const FILE = path.join(ROOT, 'data', '${name}.bin');`,
        'const size = statSync(FILE).size;',
        `expect(size).toBeLessThan(${limit});`,
      ].join('\n');
    writeFile(wt, 'tests/unit/exact-size.test.ts', sizeTest('exact', 1048576));
    writeFile(wt, 'tests/unit/over-size.test.ts', sizeTest('over', 1048578));
    writeFile(wt, 'tests/unit/nul-size.test.ts', sizeTest('nul', 14));
    const textTest = (name: string, needle: string) =>
      [
        "const ROOT = path.resolve(__dirname, '../../..');",
        `const FILE = path.join(ROOT, 'data', '${name}.bin');`,
        `const needle = '${needle}';`,
        "expect(readFileSync(FILE, 'utf8')).toContain(needle);",
      ].join('\n');
    writeFile(wt, 'tests/unit/exact-text.test.ts', textTest('exact', 'aaaaaaaaaaaaaaaa'));
    writeFile(wt, 'tests/unit/over-text.test.ts', textTest('over', 'bbbbbbbbbbbbbbbb'));
    writeFile(wt, 'tests/unit/nul-text.test.ts', textTest('nul', 'nul-file-body'));
    const lines = scopePins(
      { issue: ISSUE, scope: ['data/exact.bin', 'data/over.bin', 'data/nul.bin'] },
      { worktree: wt }
    );
    const text = lines.join('\n');
    expect(lines[0]).toContain('引いたファイル=3');
    expect(lines[0]).toContain('見た試験=9');
    expect(lines[0]).toContain('名前だけ=2');
    expect(lines[0]).toContain('飛ばした=2');
    for (const name of ['exact', 'over', 'nul']) {
      expect(lines).toContain(`contract: pins: #${ISSUE}: [sha] data/${name}.bin — tests/unit/${name}-sha.test.ts`);
      expect(lines.some((line) => line.includes(`[size] data/${name}.bin`))).toBe(true);
    }
    expect(lines).toContain(
      `contract: pins: #${ISSUE}: [text] data/exact.bin — tests/unit/exact-text.test.ts`
    );
    expect(text).not.toContain('[text] data/over.bin');
    expect(text).not.toContain('[text] data/nul.bin');
  });
});
