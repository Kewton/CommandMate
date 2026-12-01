/**
 * The table gate on a real git history (Issue #4664 PR-2b, design-4664-pr2.md r2 §3-3, §3-4, §4-2).
 *
 * precheck.mjs wires `judgeTable` to a worktree through `judgeTableAt` — the sidecar read from the
 * worktree, git through `run`, the files of the working tree (HEAD: precheck refuses a dirty tree),
 * the tracked files (`git ls-files`) and precheck's own reading of value imports
 * (`valueImportsOf`: `runtimeReferences` + `resolveModule`, the same edges `vitest related`
 * follows; R9). Every row here builds its branch with `git init` under os.tmpdir():
 *
 *   R1 / R2   the root (the first parent of the branch's first non-merge commit) decides, and a
 *             refresh merge of a develop that gained the marker does not move it (I4)
 *   R3〜R13   the branch is judged: no contract, the table first, later commits on the oracle's
 *             closure (a value import, `import type`, transitive), refresh merges
 *   F5        a root git cannot read (a shallow history) is a fail, never not-applicable
 *   F6        a branch whose first-parent line has no non-merge commit is a fail
 *   F4        a judge that throws (git unusable) is a fail
 *   R11       the closure precheck's reading gives equals the answer written by hand for the same
 *             fixture (the reading of PR-1's guard: value imports, `.js` naming `.ts`, transitive;
 *             a type-only declaration is no edge)
 *
 * The working tree, HOME of git and every repository are under os.tmpdir() and removed after each
 * test. Nothing runs but git.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { judgeTableAt, valueImportsOf } from '../../../../scripts/orchestrate/precheck.mjs';
import { TABLE_GATE_MARKER, importClosure } from '../../../../scripts/orchestrate/table-contract.mjs';

const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
const ISSUE = 4664;
const TEST = 'tests/unit/x/t-4664.test.ts';
const ORACLE = 'tests/unit/x/t-4664.oracle.ts';
const ROWS = 'tests/unit/x/rows.ts';
const TYPES = 'tests/unit/x/types.ts';
const A = 'tests/unit/x/a.ts';
const B = 'tests/unit/x/b.ts';
const DATA = 'src/lib/db/x.ts';
const UI = 'src/components/x.tsx';

const TEST_TEXT = [
  "import { defineTableTest } from '@tests/helpers/table-test';",
  "import { oracle } from './t-4664.oracle';",
  "defineTableTest({ name: 't', axes: {}, oracle, run: () => 0 });",
  '',
].join('\n');
const ORACLE_TEXT = [
  "import { ROWS } from './rows';",
  "import type { Row } from './types';",
  "import { viaA } from './a.js';",
  'export const oracle = (row: Row) => ROWS.length + viaA;',
  '',
].join('\n');
const TABLE_FILES: Record<string, string> = {
  [TEST]: TEST_TEXT,
  [ORACLE]: ORACLE_TEXT,
  [ROWS]: 'export const ROWS = [1, 2];\n',
  [TYPES]: 'export interface Row { n: number }\n',
  [A]: "import { viaB } from './b';\nexport const viaA = viaB + 1;\n",
  [B]: 'export const viaB = 1;\n',
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-gate-git-4664-'));
  dirs.push(dir);
  return dir;
}

/** The `run` precheck passes: git with no global or system config, anything else is not expected. */
function run(command: string, args: string[], opts: { cwd?: string } = {}) {
  if (command !== 'git') throw new Error(`table gate ran ${command}`);
  const out = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
  return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
}

function git(cwd: string, ...args: string[]): string {
  const out = run('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
  if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
  return out.stdout.trim();
}

function write(repo: string, files: Record<string, string | null>) {
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(repo, file);
    if (text === null) {
      fs.rmSync(full, { force: true });
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
  }
}

function commit(repo: string, files: Record<string, string | null>, message: string): string {
  write(repo, files);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--allow-empty', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

const MARKER_TEXT = '{ "version": 1, "since": "#4664 PR-2b" }\n';

/** develop (with or without the marker) and the branch `feature` checked out from it. */
function repoFrom({ marker }: { marker: boolean }): string {
  const repo = tempDir();
  git(repo, 'init', '-q', '-b', 'develop');
  commit(repo, { 'README.md': 'base\n', [UI]: 'export const X = 1;\n', ...(marker ? { [TABLE_GATE_MARKER]: MARKER_TEXT } : {}) }, 'base');
  git(repo, 'checkout', '-q', '-b', 'feature');
  return repo;
}

/** develop gains a commit while `feature` waits. */
function onDevelop(repo: string, files: Record<string, string | null>, message: string) {
  git(repo, 'checkout', '-q', 'develop');
  commit(repo, files, message);
  git(repo, 'checkout', '-q', 'feature');
}

function sidecar(repo: string, value: Record<string, unknown> | string) {
  const file = path.join(repo, '.commandmate', 'tasks', `table-${ISSUE}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

const DECLARED = {
  version: 1,
  issue: ISSUE,
  key: '4664-x',
  item: null,
  scopeAreas: [{ area: 'data', pattern: 'src/lib/db/**' }],
  risk: { areas: ['data'] },
  table: { test: TEST, oracle: ORACLE, writers: null },
};

const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);

/** What precheck hands the judge: the changes against `base` as precheck reads them. */
function judge(repo: string, { base = 'develop', item = null as string | null, changed, deleted, using = run } = {} as {
  base?: string;
  item?: string | null;
  changed?: string[];
  deleted?: string[];
  using?: typeof run;
}) {
  const range = `${base}...HEAD`;
  return judgeTableAt({
    run: using,
    worktree: repo,
    base,
    issue: ISSUE,
    item,
    changed: changed ?? lines(git(repo, 'diff', '--name-only', '--no-renames', '--diff-filter=ACMR', range)),
    deleted: deleted ?? lines(git(repo, 'diff', '--name-only', '--no-renames', '--diff-filter=D', range)),
  });
}

const codes = (result: { reasons: Array<{ code: string }> }) => [...new Set(result.reasons.map((r) => r.code))].sort();

/** develop with the marker, then the table alone, then the change: the shape R4 judges ok. */
function tableFirst(): string {
  const repo = repoFrom({ marker: true });
  commit(repo, TABLE_FILES, 'test: the table first');
  commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: the change');
  sidecar(repo, DECLARED);
  return repo;
}

describe('the root decides (I4)', () => {
  it('R1: a branch from a develop without the marker, changing data: not-applicable', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    expect(judge(repo)).toMatchObject({ verdict: 'not-applicable', reasons: [] });
  });

  it('R2: R1, then a refresh merge of a develop that gained the marker: still not-applicable (the root does not move)', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    onDevelop(repo, { [TABLE_GATE_MARKER]: MARKER_TEXT }, 'chore: the marker');
    git(repo, 'merge', '-q', '--no-edit', 'develop');
    expect(fs.existsSync(path.join(repo, TABLE_GATE_MARKER))).toBe(true);
    expect(judge(repo)).toMatchObject({ verdict: 'not-applicable', reasons: [] });
  });

  it('R3: a branch from a develop with the marker, changing data, no sidecar: fail, naming the file and its area', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    const result = judge(repo);
    expect(result.verdict).toBe('fail');
    expect(codes(result)).toEqual(['no-contract']);
    expect(result.reasons.map((r: { message: string }) => r.message).join('\n')).toContain(DATA);
  });

  it('I1 on git: a branch from a develop with the marker that changes no area and declares nothing: not-applicable', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [UI]: 'export const X = 2;\n' }, 'feat: ui');
    expect(judge(repo)).toMatchObject({ verdict: 'not-applicable', reasons: [] });
  });
});

describe('the table on git (R4〜R13)', () => {
  it('R4: the table alone first, then the change, the oracle untouched: ok, with the sidecar hash', () => {
    const result = judge(tableFirst());
    expect(result).toMatchObject({ verdict: 'ok', reasons: [] });
    expect(result.hash).toMatch(/^[0-9a-f]{12}$/);
  });

  it('R5: a later commit changes the oracle without table-change: — fail, naming the commit', () => {
    const repo = tableFirst();
    const sha = commit(repo, { [ORACLE]: `${ORACLE_TEXT}// row 3\n` }, 'fix: adjust the expectation');
    const result = judge(repo);
    expect(codes(result)).toEqual(['table-change-missing']);
    expect(result.reasons.map((r: { message: string }) => r.message).join('\n')).toContain(sha);
  });

  it('R6: the same commit with `table-change: <reason>` in its body: ok', () => {
    const repo = tableFirst();
    commit(repo, { [ORACLE]: `${ORACLE_TEXT}// row 3\n` }, 'fix: adjust the expectation\n\ntable-change: 行 3 の期待を直す');
    expect(judge(repo)).toMatchObject({ verdict: 'ok', reasons: [] });
  });

  it('R7: `table-change:` with nothing after it: fail (requireReason)', () => {
    const repo = tableFirst();
    commit(repo, { [ORACLE]: `${ORACLE_TEXT}// row 3\n` }, 'fix: adjust the expectation\n\ntable-change:   ');
    expect(codes(judge(repo))).toEqual(['table-change-blank']);
  });

  it('R8: a later commit changes only a file the oracle imports as a value (rows.ts): fail (the closure)', () => {
    const repo = tableFirst();
    commit(repo, { [ROWS]: 'export const ROWS = [1, 2, 3];\n' }, 'fix: one more row');
    expect(codes(judge(repo))).toEqual(['table-change-missing']);
  });

  it('R9: a later commit changes a file the oracle reaches by `import type` only: ok (precheck\'s reading, no type edge)', () => {
    const repo = tableFirst();
    commit(repo, { [TYPES]: 'export interface Row { n: number; m?: string }\n' }, 'refactor: widen the row type');
    expect(judge(repo)).toMatchObject({ verdict: 'ok', reasons: [] });
  });

  it('R10: a later commit changes b.ts, reached oracle → a.js (a.ts) → b: fail (transitive)', () => {
    const repo = tableFirst();
    commit(repo, { [B]: 'export const viaB = 2;\n' }, 'fix: b');
    expect(codes(judge(repo))).toEqual(['table-change-missing']);
  });

  it('R12: a refresh merge that takes the oracle as the branch had it (develop did not touch it): ok', () => {
    const repo = tableFirst();
    onDevelop(repo, { 'README.md': 'base\nmore\n' }, 'docs: readme');
    git(repo, 'merge', '-q', '--no-edit', 'develop');
    expect(judge(repo)).toMatchObject({ verdict: 'ok', reasons: [] });
  });

  it('R13: a refresh merge whose oracle differs from both parents (a hand edit), no trailer: fail', () => {
    const repo = tableFirst();
    onDevelop(repo, { 'README.md': 'base\nmore\n' }, 'docs: readme');
    git(repo, 'merge', '-q', '--no-commit', '--no-ff', 'develop');
    write(repo, { [ORACLE]: `${ORACLE_TEXT}// edited in the merge\n` });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--no-edit');
    expect(codes(judge(repo))).toEqual(['table-change-missing']);
  });

  it('R14: the first commit carries src/ beside the table: fail first-commit', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { ...TABLE_FILES, [DATA]: 'export const x = 1;\n' }, 'feat: all at once');
    sidecar(repo, DECLARED);
    expect(codes(judge(repo))).toEqual(['first-commit']);
  });
});

describe('F5: a root git cannot read is a fail, never not-applicable', () => {
  it('positive: the branch\'s first commit is a shallow boundary (its parent is not in the repository) — fail root-unreadable', () => {
    const repo = repoFrom({ marker: true });
    const first = commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    commit(repo, { [DATA]: 'export const x = 2;\n' }, 'feat: more');
    // A shallow clone's boundary: git reads `first` as having no parent.
    fs.writeFileSync(path.join(repo, '.git', 'shallow'), `${first}\n`);
    const result = judge(repo, { changed: [DATA], deleted: [] });
    expect(result.verdict).toBe('fail');
    expect(codes(result)).toEqual(['root-unreadable']);
  });

  it('negative: the same branch without the shallow boundary is judged as usual (no contract → fail no-contract)', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    commit(repo, { [DATA]: 'export const x = 2;\n' }, 'feat: more');
    expect(codes(judge(repo, { changed: [DATA], deleted: [] }))).toEqual(['no-contract']);
  });

  it('negative: a root that git reads and that has no marker is still not-applicable (I4)', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    onDevelop(repo, { [TABLE_GATE_MARKER]: MARKER_TEXT }, 'chore: the marker');
    git(repo, 'merge', '-q', '--no-edit', 'develop');
    expect(judge(repo, { changed: [DATA], deleted: [] }).verdict).toBe('not-applicable');
  });
});

describe('F6: a branch with no non-merge commit of its own is not let through', () => {
  /** develop with the marker; `feature` gets the work only by a --no-ff merge of another branch. */
  function mergeOnly(files: Record<string, string>): string {
    const repo = repoFrom({ marker: true });
    git(repo, 'checkout', '-q', '-b', 'work');
    commit(repo, files, 'feat: on another branch');
    git(repo, 'checkout', '-q', 'feature');
    git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'work');
    expect(lines(git(repo, 'rev-list', '--first-parent', '--no-merges', 'develop..HEAD'))).toEqual([]);
    return repo;
  }

  it('positive: data changed through a merge only — fail no-own-commit', () => {
    const result = judge(mergeOnly({ [DATA]: 'export const x = 1;\n' }));
    expect(result.verdict).toBe('fail');
    expect(codes(result)).toEqual(['no-own-commit']);
  });

  it('negative: a merge-only branch that changes no area and declares nothing: not-applicable (I1)', () => {
    expect(judge(mergeOnly({ [UI]: 'export const X = 2;\n' })).verdict).toBe('not-applicable');
  });
});

describe('F4: the judge does not throw at its caller', () => {
  it('positive: git unusable (every call fails) — fail judge-error, not an exception', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    const broken = (command: string, args: string[]) =>
      command === 'git' ? { status: 128, stdout: '', stderr: 'fatal: not a git repository' } : run(command, args);
    let result: ReturnType<typeof judge> | undefined;
    expect(() => {
      result = judge(repo, { changed: [DATA], deleted: [], using: broken });
    }).not.toThrow();
    expect(result!.verdict).toBe('fail');
    expect(codes(result!)).toEqual(['judge-error']);
  });

  it('positive: a sidecar that is not JSON — fail sidecar-unreadable, not an exception', () => {
    const repo = tableFirst();
    sidecar(repo, '{ "version": 1, ');
    let result: ReturnType<typeof judge> | undefined;
    expect(() => {
      result = judge(repo);
    }).not.toThrow();
    expect(result!.verdict).toBe('fail');
    expect(codes(result!)).toEqual(['sidecar-unreadable']);
  });

  it('negative: the same branch with its sidecar judges ok (R4)', () => {
    expect(judge(tableFirst()).verdict).toBe('ok');
  });
});

describe('R11: precheck\'s reading of value imports and the closure', () => {
  /** The fixture of the guard's reading: direct, transitive, type-only, `.js` naming `.ts`, alias, a mixed clause. */
  const FIXTURE: Record<string, string> = {
    'tests/unit/r/o.oracle.ts': [
      "import { rows } from './rows';",
      "import type { T } from './types';",
      "import { type Only } from './type-only';",
      "import { type M, value } from './mixed';",
      "import { a } from './a.js';",
      "import { h } from '@tests/unit/r/helper';",
      "import { product } from '@/lib/x';",
      'export const oracle = (t: T, o: Only, m: M) => rows + value + a + h + product;',
      '',
    ].join('\n'),
    'tests/unit/r/rows.ts': 'export const rows = 1;\n',
    'tests/unit/r/types.ts': "import { never } from './never';\nexport type T = number;\n",
    'tests/unit/r/never.ts': 'export const never = 0;\n',
    'tests/unit/r/type-only.ts': 'export type Only = number;\n',
    'tests/unit/r/mixed.ts': 'export type M = number;\nexport const value = 1;\n',
    'tests/unit/r/a.ts': "import { b } from './b';\nexport const a = b;\n",
    'tests/unit/r/b.ts': 'export const b = 1;\n',
    'tests/unit/r/helper.ts': 'export const h = 1;\n',
    'src/lib/x.ts': 'export const product = 1;\n',
  };
  /** The answer, written by hand: the oracle and what it reaches under tests/ by value imports. */
  const CLOSURE = [
    'tests/unit/r/a.ts',
    'tests/unit/r/b.ts',
    'tests/unit/r/helper.ts',
    'tests/unit/r/mixed.ts',
    'tests/unit/r/o.oracle.ts',
    'tests/unit/r/rows.ts',
  ];

  it('the closure of precheck\'s reading equals the answer written by hand', () => {
    const repo = tempDir();
    write(repo, FIXTURE);
    const closure = importClosure('tests/unit/r/o.oracle.ts', valueImportsOf(repo));
    expect(closure[0]).toBe('tests/unit/r/o.oracle.ts');
    expect([...closure].sort()).toEqual(CLOSURE);
  });

  it('the edges of one file are repository paths, the type-only ones left out (R9)', () => {
    const repo = tempDir();
    write(repo, FIXTURE);
    const edges = valueImportsOf(repo)('tests/unit/r/o.oracle.ts');
    expect([...edges].sort()).toEqual(['src/lib/x.ts', 'tests/unit/r/a.ts', 'tests/unit/r/helper.ts', 'tests/unit/r/mixed.ts', 'tests/unit/r/rows.ts']);
  });
});
