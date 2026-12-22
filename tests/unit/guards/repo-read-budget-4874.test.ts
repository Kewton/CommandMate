/**
 * Issue #4874 — which test files get the whole-repository budget.
 *
 * Three tables over the judgement `tests/setup.ts` uses: mark (A) by the way an
 * import is written, mark (B) by the shape of the walk and of its root, and the
 * budget by mark and mode. The rows run on an in-memory tree, so the repository
 * is never touched. The last cases pin that setup applied it to this very file.
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  findOwnWalks,
  reachedRepoReader,
  repoReadBudgetMs,
  REPO_READ_TEST_TIMEOUT_MS,
  type RepoView,
} from '../../helpers/repo-read-budget';
import { REAL_SHELL_TEST_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { defineTableTest } from '../../helpers/table-test';
import { budgetOracle, readerOracle, walkOracle } from './repo-read-budget-4874.oracle';

const ROOT = '/repo';
const SAMPLE = `${ROOT}/tests/unit/sample/sample.test.ts`;
const PLAIN = 'tests/helpers/plain.ts';

function tree(files: Record<string, string>): RepoView {
  const known = new Map(Object.entries(files).map(([rel, text]) => [`${ROOT}/${rel}`, text]));
  return { root: ROOT, read: (file) => known.get(file) };
}

// ---------------------------------------------------------------------------
// (A) importing a shared reader
// ---------------------------------------------------------------------------

const MODULES = [
  PLAIN,
  'tests/helpers/tolerant-walk.ts',
  'tests/unit/components/send-choke-point-scan-4622.ts',
  'tests/unit/guards/pane-key-writers-scan.ts',
  'tests/unit/guards/route-tmux-reach.ts',
  'tests/unit/lib/brief/brief-call-chain.ts',
  'tests/unit/lib/promote/promote-write-chain-4225.helpers.ts',
  'tests/unit/lib/send-outcome/route-post-site-judge.ts',
  'tests/unit/lib/send-outcome/send-post-sites-k1.ts',
  'tests/unit/pwa/api-route-corpus.ts',
  'tests/unit/verification/lock-bash-fault-enum-4559.ts',
];

const relativeTo = (from: string, module: string): string => {
  const spec = path.posix.relative(path.posix.dirname(from), `${ROOT}/${module}`);
  return spec.startsWith('.') ? spec : `./${spec}`;
};
const bare = (spec: string): string => spec.replace(/\.ts$/, '');

/** The sample's source, and the helpers it goes through. */
const WAYS: Record<string, (module: string) => { source: string; helpers?: Record<string, string> }> = {
  'no import': () => ({ source: 'export const answer = 42;' }),
  relative: (m) => ({ source: `import { a } from '${bare(relativeTo(SAMPLE, m))}';` }),
  alias: (m) => ({ source: `import { a } from "@tests/${bare(m.slice(6))}";` }),
  extension: (m) => ({ source: `import * as a from '${relativeTo(SAMPLE, m)}';` }),
  'js-extension': (m) => ({ source: `import a from '${bare(relativeTo(SAMPLE, m))}.js';` }),
  'multi-line': (m) => ({ source: `import {\n  a,\n  b,\n} from '${bare(relativeTo(SAMPLE, m))}';` }),
  'type-only': (m) => ({ source: `import type { A } from '${bare(relativeTo(SAMPLE, m))}';` }),
  'inline-type': (m) => ({ source: `import { type A } from '${bare(relativeTo(SAMPLE, m))}';` }),
  'side-effect': (m) => ({ source: `import '${bare(relativeTo(SAMPLE, m))}';` }),
  dynamic: (m) => ({ source: `const a = await import('${bare(relativeTo(SAMPLE, m))}');` }),
  helper: (m) => ({
    source: `import { a } from './relay';`,
    helpers: { 'tests/unit/sample/relay.ts': `import { a as b } from '@tests/${bare(m.slice(6))}';\nexport const a = b;` },
  }),
  'helper-of-helper': (m) => ({
    source: `import { a } from './outer';`,
    helpers: {
      'tests/unit/sample/outer.ts': `import { a } from './deep';`,
      'tests/unit/sample/deep/index.ts': `import { a } from '@tests/${bare(m.slice(6))}';`,
    },
  }),
  're-export': (m) => ({
    source: `import { a } from './barrel';`,
    helpers: { 'tests/unit/sample/barrel.ts': `export * from '@tests/${bare(m.slice(6))}';` },
  }),
  'commented-import': (m) => ({ source: `// import { a } from '${bare(relativeTo(SAMPLE, m))}';` }),
  'name in prose': (m) => ({ source: `// see ${m} and ${path.posix.basename(m)}` }),
  'same name elsewhere': (m) => ({
    source: `import { a } from './${bare(path.posix.basename(m))}';`,
    helpers: { [`tests/unit/sample/${path.posix.basename(m)}`]: 'export const a = 1;' },
  }),
};

defineTableTest({
  name: 'mark (A): the shared reader a test file reaches (#4874)',
  axes: {
    way: {
      values: Object.keys(WAYS),
      neutral: 'no import',
      alike: [
        { value: 'name in prose', reason: 'a name that is not imported reads nothing' },
        { value: 'same name elsewhere', reason: 'readers are compared by resolved path, not by name' },
      ],
    },
    module: { values: MODULES, neutral: PLAIN },
  },
  oracle: readerOracle,
  run: (row) => {
    const { source, helpers = {} } = WAYS[String(row.way)](String(row.module));
    const view = tree({ ...Object.fromEntries(MODULES.map((module) => [module, 'export const a = 1;'])), ...helpers });
    return reachedRepoReader(SAMPLE, source, view) ?? null;
  },
});

// ---------------------------------------------------------------------------
// (B) walking by hand
// ---------------------------------------------------------------------------

/** Declarations, and the expression that then names the root. */
const ROOTS: Record<string, { declare?: string; root: string }> = {
  'src literal': { root: `'src'` },
  'scripts constant': {
    declare: `const REPO = path.resolve(__dirname, '../../..');\nconst SCRIPTS = path.join(REPO, 'scripts');`,
    root: 'SCRIPTS',
  },
  'below src': { root: `path.join(process.cwd(), 'src', 'lib')` },
  repository: { root: 'process.cwd()' },
  template: { declare: 'const REPO = process.cwd();', root: '`${REPO}/src`' },
  'import.meta': { root: `fileURLToPath(new URL('../../../src', import.meta.url))` },
  'assigned later': { declare: `let at: string;\nbeforeAll(() => { at = path.resolve('scripts'); });`, root: 'at' },
  'listed in objects': { declare: `const SCOPES = [{ dir: 'src/hooks' }] as const;`, root: 'SCOPES.map((scope) => scope.dir)[0]' },
  'imported root': { declare: `import { REPO_ROOT } from '@tests/helpers/plain';`, root: `path.join(REPO_ROOT, 'src')` },
  'temp dir': { declare: `const box = mkdtempSync(path.join(tmpdir(), 'src-'));`, root: `path.join(box, 'src')` },
  tests: { root: `path.join(process.cwd(), 'tests')` },
  'skills dir': { root: `path.join(process.cwd(), '.claude/skills', id, 'scripts')` },
  'src-like name': { root: `path.join(process.cwd(), 'src-old')` },
  unknown: { root: 'chosen.elsewhere()' },
};

const SHAPES: Record<string, (root: string) => string> = {
  'one level': (r) => `for (const name of readdirSync(${r})) use(name);`,
  'recursive: false': (r) => `readdirSync(${r}, { recursive: false });`,
  'mkdir and rm': (r) => `readdirSync(${r}); mkdirSync(${r}, { recursive: true }); rmSync(${r}, { recursive: true, force: true });`,
  'in a comment': (r) => `// readdirSync(${r.replace(/\n/g, ' ')}, { recursive: true })`,
  'shared walk': (r) => `import { walkTree } from '@tests/helpers/tolerant-walk';\nwalkTree(${r}, () => undefined); // not readdirSync`,
  'recursive option': (r) => `readdirSync(${r}, { recursive: true, encoding: 'utf8' });`,
  'recursive shorthand': (r) => `const recursive = true;\nreaddirSync(${r}, { recursive });`,
  'options constant': (r) => `const options = { recursive: true };\nfs.readdirSync(${r}, options);`,
  'promises readdir': (r) => `await fs.promises.readdir(${r}, { recursive: true });`,
  opendir: (r) => `for await (const entry of await opendir(${r}, { recursive: true })) use(entry);`,
  'renamed import': (r) => `import { readdirSync as list } from 'node:fs';\nlist(${r}, { recursive: true });`,
  'self call': (r) =>
    `function gather(dir: string, out: string[] = []): string[] {\n  for (const name of readdirSync(dir)) {\n    const full = path.join(dir, name);\n` +
    `    if (statSync(full).isDirectory()) gather(full, out); else out.push(full);\n  }\n  return out;\n}\ngather(${r});`,
  'self call by value': (r) =>
    `const under = (dir: string): string[] => readdirSync(dir).map((name) => path.join(dir, name)).flatMap(under);\nunder(${r});`,
  'mutual calls': (r) =>
    `function enter(dir: string) { readdirSync(dir).forEach((name) => step(path.join(dir, name))); }\n` +
    `function step(full: string) { if (statSync(full).isDirectory()) enter(full); }\nenter(${r});`,
  'inner arrow': (r) =>
    `function sources(top: string): string[] {\n  const out: string[] = [];\n  const visit = (dir: string): void => {\n` +
    `    for (const e of readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory()) visit(path.join(dir, e.name)); else out.push(e.name); }\n` +
    `  };\n  visit(top);\n  return out;\n}\nsources(${r});`,
  'listing helper': (r) =>
    `const names = (dir: string) => readdirSync(dir);\n` +
    `const down = (dir: string): void => { for (const name of names(dir)) down(path.join(dir, name)); };\ndown(${r});`,
  worklist: (r) =>
    `const todo = [${r}];\nwhile (todo.length > 0) {\n  const dir = todo.pop()!;\n  for (const name of readdirSync(dir)) todo.push(path.join(dir, name));\n}`,
  glob: (r) => `globSync('**/*.ts', { cwd: ${r} });`,
  'fs.promises.glob': (r) => `for await (const file of fs.promises.glob(['**/*.ts'], { cwd: ${r} })) use(file);`,
  'fast-glob': (r) => `import fg from 'fast-glob';\nawait fg('**/*.ts', { cwd: ${r} });`,
  'fast-glob sync': (r) => `import fg from 'fast-glob';\nfg.sync(['**/*.ts'], { cwd: ${r} });`,
  'git ls-files': (r) => `execFileSync('git', ['ls-files', '-z'], { cwd: ${r} });`,
  'git wrapper': (r) =>
    `const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd });\ngit(${r}, 'status');\ngit(${r}, 'ls-files');`,
  'git grep': (r) => `spawnSync('git', ['grep', '-l', 'needle'], { cwd: ${r} });`,
  find: (r) => `execFileSync('find', [${r}, '-name', '*.ts']);`,
  'grep -r': (r) => `execFileSync('grep', ['-rl', 'needle', ${r}, '--include=*.ts']);`,
  rg: (r) => `execFileSync('rg', ['-l', 'needle', ${r}]);`,
  'rg --files': (r) => `execFileSync('rg', ['--files', ${r}]);`,
  'shell line': (r) => `execSync('git ls-files', { cwd: ${r} });`,
};

const FLAT = 'reads no more than one level';

defineTableTest({
  name: 'mark (B): the roots a test file walks by hand (#4874)',
  axes: {
    shape: {
      values: Object.keys(SHAPES),
      neutral: 'one level',
      alike: [
        { value: 'recursive: false', reason: FLAT },
        { value: 'mkdir and rm', reason: `\`recursive\` of a call that lists nothing; the listing ${FLAT}` },
        { value: 'in a comment', reason: 'read off the syntax tree, not the text' },
        { value: 'shared walk', reason: 'a walk through a shared reader is mark (A)' },
      ],
    },
    root: { values: Object.keys(ROOTS), neutral: 'tests', alike: [
      { value: 'temp dir', reason: 'outside the repository' },
      { value: 'skills dir', reason: 'a scripts directory that is not the top-level one' },
      { value: 'src-like name', reason: 'compared by path segment, not by prefix' },
    ] },
  },
  oracle: walkOracle,
  run: (row) => {
    const { declare = '', root } = ROOTS[String(row.root)];
    const source = `${declare}\n${SHAPES[String(row.shape)](root)}\n`;
    const view = tree({ [PLAIN]: `import path from 'path';\nexport const REPO_ROOT = path.resolve(__dirname, '../..');` });
    return [...new Set(findOwnWalks(SAMPLE, source, view).flatMap((walk) => walk.roots))].sort();
  },
});

// ---------------------------------------------------------------------------
// the budget
// ---------------------------------------------------------------------------

const MARKS: Record<string, string> = {
  none: `import { a } from '@tests/helpers/plain';\nreaddirSync('src');`,
  reader: `import { walkTree } from '@tests/helpers/tolerant-walk';`,
  walk: `readdirSync('src', { recursive: true });`,
  'undecided walk': `readdirSync(chosen.elsewhere(), { recursive: true });`,
};

defineTableTest({
  name: 'the budget a mark gives (#4874)',
  axes: {
    ci: { values: [false, true], neutral: false },
    mark: { values: Object.keys(MARKS), neutral: 'none' },
  },
  oracle: budgetOracle,
  run: (row) => {
    const view = tree({ [PLAIN]: '', 'tests/helpers/tolerant-walk.ts': '' });
    return repoReadBudgetMs(SAMPLE, MARKS[String(row.mark)], row.ci === true, view) ?? null;
  },
});

describe('a judgement that throws (#4874)', () => {
  const broken: RepoView = { root: ROOT, read: () => { throw new Error('unreadable'); } };

  it('gives the budget rather than failing the file it is asked about', () => {
    expect(() => reachedRepoReader(SAMPLE, MARKS.none, broken)).toThrow('unreadable');
    expect(repoReadBudgetMs(SAMPLE, MARKS.none, false, broken)).toBe(20_000);
    expect(repoReadBudgetMs(SAMPLE, MARKS.none, true, broken)).toBeUndefined();
  });
});

describe('the budget reaches a running test (#4874)', () => {
  // This file names subprocess starters, so it carries #1950's mark as well.
  it('leaves the larger real-shell budget to a file that has both marks', (ctx) => {
    expect(ctx.task.timeout).toBe(REAL_SHELL_TEST_TIMEOUT_MS);
    expect(REAL_SHELL_TEST_TIMEOUT_MS).toBeGreaterThan(REPO_READ_TEST_TIMEOUT_MS);
  });
});
