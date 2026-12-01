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
import { judgeTableAt, main as precheckMain, parseNote, valueImportsOf } from '../../../../scripts/orchestrate/precheck.mjs';
import { TABLE_GATE_MARKER, importClosure, sidecarHash } from '../../../../scripts/orchestrate/table-contract.mjs';
import { appendRecord, precheckFor, readRecords, unmetStage } from '../../../../scripts/orchestrate/run-log.mjs';
import { missingRecords, tableStale } from '../../../../scripts/orchestrate/pr-common.mjs';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  type BrokenInput,
  type GateObservation,
  type GateStage,
  type ImportForm,
  type ImportObservation,
  type ImportTarget,
  type MarkerAt,
  NOT_READ_BY_STAGES,
  VALUE_FORMS,
  gateOracle,
  importFormOracle,
} from './table-contract-4664.oracle';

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

  it('R4 (P3-4): the hash is sidecarHash of the sidecar read', () => {
    expect(judge(tableFirst()).hash).toBe(sidecarHash(DECLARED));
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

// ---------------------------------------------------------------------------------------------
// I-A (re-instruction r2): an input that cannot be read is never not-applicable on a branch with
// the marker — at precheck's table step, merge-pr's R2 and publish-pr's R6 (gateOracle)
// ---------------------------------------------------------------------------------------------

/** git real; `input` decides which of the judge's git calls fail; every other command passes. */
function gateRun(input: BrokenInput, checks: string[] = []) {
  return (command: string, args: string[], opts: { cwd?: string } = {}) => {
    if (command !== 'git') {
      checks.push(`${command} ${args.slice(0, 2).join(' ')}`);
      return { status: 0, stdout: `${command} ok\n`, stderr: '' };
    }
    const sub = args.slice(2);
    // The judge's first call (rev-list is the judge's alone in precheck).
    if (input === 'git-fails' && sub[0] === 'rev-list') return { status: 128, stdout: '', stderr: 'fatal: git is not usable here' };
    // The root as a shallow boundary answers it.
    if (input === 'root-unreadable' && sub[0] === 'ls-tree') return { status: 128, stdout: '', stderr: 'fatal: Not a valid object name' };
    // In the middle of the table check: the log of the closure.
    if (input === 'judge-throws' && sub[0] === 'log' && sub.includes('--no-merges')) return { status: 128, stdout: '', stderr: 'fatal: bad revision' };
    return run(command, args, opts);
  };
}

/** The branch of gateOracle for `marker`; for closure-unreadable, rows.ts (in the oracle's closure) is a dangling link. */
function gateBranch(marker: MarkerAt, input: BrokenInput): string {
  const repo = tempDir();
  git(repo, 'init', '-q', '-b', 'develop');
  const base = { '.gitignore': '/.commandmate/tasks/*\n', 'README.md': 'base\n', [UI]: 'export const X = 1;\n' };
  commit(repo, { ...base, ...(marker === 'head+root' ? { [TABLE_GATE_MARKER]: MARKER_TEXT } : {}) }, 'base');
  git(repo, 'checkout', '-q', '-b', 'feature');
  if (input === 'closure-unreadable') {
    write(repo, { ...TABLE_FILES, [ROWS]: null });
    fs.symlinkSync('rows-gone.ts', path.join(repo, ROWS));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'test: the table first');
  } else {
    commit(repo, TABLE_FILES, 'test: the table first');
  }
  commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: the change');
  if (marker === 'head-only') {
    onDevelop(repo, { [TABLE_GATE_MARKER]: MARKER_TEXT }, 'chore: the marker');
    git(repo, 'merge', '-q', '--no-edit', 'develop');
  }
  sidecar(repo, DECLARED);
  return repo;
}

/** Break `input` after the branch was built (and, for a stage, after its first precheck). */
function breakInput(repo: string, input: BrokenInput) {
  if (input === 'sidecar-absent') fs.rmSync(path.join(repo, '.commandmate', 'tasks', `table-${ISSUE}.json`));
  if (input === 'sidecar-not-json' || input === 'marker-deleted+not-json') sidecar(repo, '{ "version": 1, ');
  if (input === 'sidecar-shape') sidecar(repo, { ...DECLARED, table: true });
  if (input === 'marker-deleted' || input === 'marker-deleted+not-json') commit(repo, { [TABLE_GATE_MARKER]: null }, 'chore: drop the marker');
}

interface GateRun {
  code: number;
  err: string;
}

function gatePrecheck(repo: string, input: BrokenInput): GateRun {
  const runDir = `${repo}-runs`;
  const home = `${repo}-home`;
  for (const dir of [runDir, home]) if (!dirs.includes(dir)) dirs.push(dir);
  fs.mkdirSync(home, { recursive: true });
  const err: string[] = [];
  const code = precheckMain(['--run-dir', runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', repo, '--base', 'develop'], {
    run: gateRun(input),
    findTestsNaming: () => [],
    estimateRelatedTests: () => 0,
    now: () => new Date(Date.UTC(2026, 11, 2, 3, 0)),
    log: () => {},
    error: (line: string) => err.push(line),
    home,
  });
  // 0 and 1 are verdicts; anything else is the harness's own failure, not an answer of the gate.
  if (code !== 0 && code !== 1) throw new Error(`precheck exit ${code}: ${err.join('\n')}`);
  return { code, err: err.join('\n') };
}

const gateRecords = (repo: string) => (fs.existsSync(`${repo}-runs`) ? readRecords(`${repo}-runs`, String(ISSUE)).records : []);
const headOf = (repo: string) => git(repo, 'rev-parse', 'HEAD');
const gatePrecheckRecord = (repo: string) => precheckFor(gateRecords(repo), { issue: ISSUE, item: null, role: 'gate', head: headOf(repo), workHead: undefined });
const tableOf = (record: { note?: string } | null): GateObservation['table'] => {
  const step = record ? (parseNote(record.note ?? '') as Record<string, string>).table : undefined;
  return step === 'ok' || step === 'fail' ? step : '-';
};

/** merge-pr R2 (M10 / M11 hold its main to this): a precheck of HEAD that passed and is not stale is used, else run again. */
function mergeR2(repo: string, input: BrokenInput): GateObservation {
  const head = headOf(repo);
  const record = gatePrecheckRecord(repo);
  if (record && !unmetStage('precheck', record, { head, workHead: head }) && !tableStale(record, repo, ISSUE)) {
    return { pass: true, table: tableOf(record) };
  }
  const { code } = gatePrecheck(repo, input);
  return { pass: code === 0, table: tableOf(gatePrecheckRecord(repo)) };
}

/** publish-pr R6: missingRecords; a missing precheck is run again (the operator's step) and publish is asked again. */
function publishR6(repo: string, input: BrokenInput): GateObservation {
  const head = headOf(repo);
  const runDir = `${repo}-runs`;
  for (const stage of ['verify', 'review', 'findings']) {
    appendRecord(runDir, String(ISSUE), { issue: ISSUE, stage, result: 'ok', head, note: stage === 'verify' ? 'exit=0(passed) passed=lint failed=-' : '' });
  }
  const env = { runDir, worktree: repo, home: `${repo}-home`, warn: () => {} };
  const missing = () => missingRecords(gateRecords(repo), ISSUE, { head, workHead: head }, null, env) as string[];
  if (missing().some((reason) => reason.startsWith('precheck:'))) gatePrecheck(repo, input);
  return { pass: missing().length === 0, table: tableOf(gatePrecheckRecord(repo)) };
}

defineTableTest<GateObservation>({
  name: 'I-A: a broken input × the marker × the stage (#4664 r2; b-P2-1, P3-2)',
  axes: {
    input: {
      values: [
        'none',
        'sidecar-absent',
        'sidecar-not-json',
        'sidecar-shape',
        'root-unreadable',
        'marker-deleted',
        'marker-deleted+not-json',
        'git-fails',
        'closure-unreadable',
        'judge-throws',
      ],
      neutral: 'none',
      label: String,
    },
    marker: { values: ['head+root', 'head-only', 'neither'], neutral: 'head+root', label: String },
    stage: {
      values: ['precheck', 'merge-pr-r2', 'publish-pr-r6'],
      neutral: 'precheck',
      label: String,
      alike: [
        { value: 'merge-pr-r2', reason: 'R2 は sidecar の違う記録を使わず precheck を走らせ直し、その答えで決める（precheck と同じ答え）' },
        { value: 'publish-pr-r6', reason: 'R6 は sidecar の違う記録を precheck の不足と読み、走らせ直した答えで通す（precheck と同じ答え）' },
      ],
    },
  },
  exclude: [
    {
      when: (row) => row.marker === 'neither' && String(row.input).startsWith('marker-deleted'),
      reason: '印の無い木から印は消せない',
    },
    {
      when: (row) => row.stage !== 'precheck' && NOT_READ_BY_STAGES.includes(row.input as BrokenInput),
      reason: 'R2・R6 は sidecar の hash を比べるだけで git も閉包も読まない。同じ HEAD の記録は壊れる前の判定',
    },
  ],
  oracle: gateOracle,
  run: (row: TableRow) => {
    const input = row.input as BrokenInput;
    const stage = row.stage as GateStage;
    const repo = gateBranch(row.marker as MarkerAt, input);
    if (stage === 'precheck') {
      breakInput(repo, input);
      const { code } = gatePrecheck(repo, input);
      return { pass: code === 0, table: tableOf(gatePrecheckRecord(repo)) };
    }
    // The stage's record was taken before the input broke.
    gatePrecheck(repo, 'none');
    breakInput(repo, input);
    return stage === 'merge-pr-r2' ? mergeR2(repo, input) : publishR6(repo, input);
  },
});

describe('I-A: what the judge says on b-P2-1 (the marker deleted, the sidecar not JSON)', () => {
  it('positive: fail marker-deleted, the areas of the change kept', () => {
    const repo = gateBranch('head+root', 'none');
    breakInput(repo, 'marker-deleted+not-json');
    const result = judge(repo);
    expect(result.verdict).toBe('fail');
    expect(codes(result)).toContain('marker-deleted');
  });

  it('negative (P3-2): a branch from before the marker, a sidecar that is not JSON — not-applicable (I4)', () => {
    const repo = gateBranch('neither', 'none');
    sidecar(repo, '{ "version": 1, ');
    expect(judge(repo)).toMatchObject({ verdict: 'not-applicable', reasons: [] });
  });
});

// ---------------------------------------------------------------------------------------------
// I-B (re-instruction r2): how a reference is written, read from the syntax tree (importFormOracle)
// ---------------------------------------------------------------------------------------------

/** The one line of `form` naming `spec` (binding `name` where a value is bound). */
function formLine(form: ImportForm, spec: string, name: string): string {
  switch (form) {
    case 'import-named':
      return `import { ${name} } from '${spec}';`;
    case 'import-default':
      return `import def from '${spec}';`;
    case 'import-namespace':
      return `import * as ns from '${spec}';`;
    case 'import-side-effect':
      return `import '${spec}';`;
    case 'import-mixed-type-value':
      return `import { type Row, ${name} } from '${spec}';`;
    case 'export-named-from':
      return `export { ${name} } from '${spec}';`;
    case 'export-star-from':
      return `export * from '${spec}';`;
    case 'export-star-as-from':
      return `export * as ns from '${spec}';`;
    case 'dynamic-import':
      return `export const lazy = () => import('${spec}');`;
    case 'require':
      return `const req = require('${spec}');`;
    case 'import-equals-require':
      return `import eq = require('${spec}');`;
    case 'none':
      return '// (nothing named)';
    case 'import-type':
      return `import type { Row } from '${spec}';`;
    case 'import-type-specifiers':
      return `import { type Row } from '${spec}';`;
    case 'import-type-equals-require':
      return `import type teq = require('${spec}');`;
    case 'export-type-from':
      return `export type { Row } from '${spec}';`;
    case 'export-type-specifiers-from':
      return `export { type Row } from '${spec}';`;
    case 'export-type-star-from':
      return `export type * from '${spec}';`;
    case 'line-comment':
      return `// import { ${name} } from '${spec}';`;
    case 'block-comment':
      return `/* import { ${name} } from '${spec}'; */`;
    case 'midline-comment':
      return `const n = 1; // import { ${name} } from '${spec}';`;
    case 'string-literal':
      return `const s = "import { ${name} } from '${spec}'";`;
    case 'template-literal':
      return `const t = \`import { ${name} } from '${spec}'\`;`;
    case 'dynamic-import-non-literal':
      return `const where = '${spec}';\nexport const lazy = () => import(where);`;
  }
}

/** The branch of importFormOracle: the marker, the table first (form on its one line), the change, the sidecar. */
function importFormBranch(form: ImportForm, target: ImportTarget): string {
  const repo = repoFrom({ marker: true });
  const ownTest = [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    target === 'oracle' ? formLine(form, './t-4664.oracle', 'oracle') : "import { oracle } from './t-4664.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle: () => 0, run: () => 0 });",
    '',
  ].join('\n');
  const oracleText = [target === 'helper' ? formLine(form, './rows', 'ROWS') : '', 'export const oracle = () => 1;', ''].join('\n');
  commit(repo, { [TEST]: ownTest, [ORACLE]: oracleText, [ROWS]: 'export const ROWS = [1, 2];\n' }, 'test: the table first');
  commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: the change');
  if (target === 'helper') commit(repo, { [ROWS]: 'export const ROWS = [1, 2, 3];\n' }, 'fix: one more row');
  sidecar(repo, DECLARED);
  return repo;
}

const VALUE_FORM_ALIKE = VALUE_FORMS.filter((form) => form !== 'import-named').map((value) => ({
  value,
  reason: 'I-B: 実行時に読み込む書き方（値の import・export … from・文字列の import()・require）は import-named と同じく数える',
}));

defineTableTest<ImportObservation>({
  name: 'I-B: the form of a reference × what it names (#4664 r2; b-P2-2)',
  axes: {
    form: {
      values: [
        'import-named',
        'import-default',
        'import-namespace',
        'import-side-effect',
        'import-mixed-type-value',
        'export-named-from',
        'export-star-from',
        'export-star-as-from',
        'dynamic-import',
        'require',
        'import-equals-require',
        'none',
        'import-type',
        'import-type-specifiers',
        'import-type-equals-require',
        'export-type-from',
        'export-type-specifiers-from',
        'export-type-star-from',
        'line-comment',
        'block-comment',
        'midline-comment',
        'string-literal',
        'template-literal',
        'dynamic-import-non-literal',
      ],
      neutral: 'import-named',
      label: String,
      alike: VALUE_FORM_ALIKE,
    },
    target: { values: ['oracle', 'helper'], neutral: 'oracle', label: String },
  },
  oracle: importFormOracle,
  run: (row: TableRow) => {
    const result = judge(importFormBranch(row.form as ImportForm, row.target as ImportTarget));
    return { verdict: result.verdict as ImportObservation['verdict'], codes: codes(result) };
  },
});

describe('I-B: valueImportsOf reads the syntax tree', () => {
  it('a file whose edge cannot be read is not an empty edge list (I-A on the closure): it throws', () => {
    const repo = tempDir();
    write(repo, { 'tests/unit/r/o.oracle.ts': "import { rows } from './rows';\nexport const oracle = rows;\n" });
    fs.symlinkSync('rows-gone.ts', path.join(repo, 'tests/unit/r/rows.ts'));
    const importsOf = valueImportsOf(repo);
    expect(importsOf('tests/unit/r/o.oracle.ts')).toEqual(['tests/unit/r/rows.ts']);
    expect(() => importsOf('tests/unit/r/rows.ts')).toThrow();
  });
});
