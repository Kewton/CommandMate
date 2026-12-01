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
 *   r3        the read layer (human decision 12-02 (b), design-4664-pr2b-r3-readlayer.md): judgeTableAt
 *             reads the marker, the branch's changes (`-z --name-status`, T kept), the own commits, the
 *             root and the sidecar through table-read.mjs (absent / read / unreadable) — an input that
 *             cannot be read is a fail, never not-applicable; the table check (step 7) is a note
 *             (`notes`, ok / ng / unknown), never the verdict; a record's ok never covers a judgement
 *             that fails now (R1, R2, R6), and the train judges no table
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
import * as prCommon from '../../../../scripts/orchestrate/pr-common.mjs';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  type BrokenInput,
  type GateObservation,
  type GateStage,
  type ImportForm,
  type ImportObservation,
  type ImportTarget,
  type MarkerAt,
  type NoteState,
  NOT_READ_BY_STAGES,
  type PathForm,
  type PathWhere,
  type ReadFault,
  type ReadMarker,
  type ReadObservation,
  type ReuseAfter,
  type ReuseObservation,
  type ReuseStage,
  VALUE_FORMS,
  gateOracle,
  importFormOracle,
  pathOracle,
  readLayerOracle,
  reuseOracle,
} from './table-contract-4664.oracle';

const { missingRecords, tableStale } = prCommon;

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
/** Files and directories a row took the permissions of (mode 000): given back before the removal. */
const locked: string[] = [];
afterEach(() => {
  for (const file of locked.splice(0)) fs.chmodSync(file, 0o755);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** mode 000 on `file`, given back after the test. */
function lock(file: string) {
  fs.chmodSync(file, 0o000);
  locked.push(file);
}

/** root reads a file of mode 000: the rows that lock a file are left out under root (they would test nothing). */
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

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

/** What judgeTableAt answers (r3: `notes` are the table check's, step 7 — never the verdict). */
interface JudgeResult {
  verdict: 'not-applicable' | 'ok' | 'fail';
  reasons: Array<{ code: string; message: string }>;
  areas: string[];
  hash?: string | null;
  waived?: string;
  notes?: Array<{ code: string; state: string }>;
}

/**
 * judgeTableAt as r3 calls it (design r3.1 P2-1): the run, the worktree, the base, the issue and the
 * item — the changes and the marker come from the read layer, never from the caller. `changed` and
 * `deleted` are not handed over (table-change: r2 handed precheck's lists in).
 */
const judgeAt = judgeTableAt as unknown as (input: { run: typeof run; worktree: string; base: string; issue: number; item: string | null }) => JudgeResult;

function judge(repo: string, { base = 'develop', item = null as string | null, using = run } = {} as {
  base?: string;
  item?: string | null;
  using?: typeof run;
}): JudgeResult {
  return judgeAt({ run: using, worktree: repo, base, issue: ISSUE, item });
}

const codes = (result: { reasons: Array<{ code: string }> }) => [...new Set(result.reasons.map((r) => r.code))].sort();
/** The state of the note `code` (step 7), or '-' without one. */
const noteOf = (result: JudgeResult, code: string): NoteState => (result.notes?.find((note) => note.code === code)?.state as NoteState | undefined) ?? '-';
/** Step 7 is a note (r3 (b)): the verdict ok, no reason, and the note `code` says `state`. */
function noted(result: JudgeResult, code: string, state: NoteState) {
  expect(result).toMatchObject({ verdict: 'ok', reasons: [] });
  expect(noteOf(result, code)).toBe(state);
}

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
    // table-change: r3 (b) — step 7 is a note: the verdict stays ok, the note table-change is ng.
    const repo = tableFirst();
    commit(repo, { [ORACLE]: `${ORACLE_TEXT}// row 3\n` }, 'fix: adjust the expectation');
    noted(judge(repo), 'table-change', 'ng');
  });

  it('R6: the same commit with `table-change: <reason>` in its body: ok', () => {
    const repo = tableFirst();
    commit(repo, { [ORACLE]: `${ORACLE_TEXT}// row 3\n` }, 'fix: adjust the expectation\n\ntable-change: 行 3 の期待を直す');
    noted(judge(repo), 'table-change', 'ok');
  });

  it('R7: `table-change:` with nothing after it: fail (requireReason)', () => {
    const repo = tableFirst();
    commit(repo, { [ORACLE]: `${ORACLE_TEXT}// row 3\n` }, 'fix: adjust the expectation\n\ntable-change:   ');
    // table-change: r3 (b) — a note.
    noted(judge(repo), 'table-change', 'ng');
  });

  it('R8: a later commit changes only a file the oracle imports as a value (rows.ts): fail (the closure)', () => {
    const repo = tableFirst();
    commit(repo, { [ROWS]: 'export const ROWS = [1, 2, 3];\n' }, 'fix: one more row');
    // table-change: r3 (b) — a note.
    noted(judge(repo), 'table-change', 'ng');
  });

  it('R9: a later commit changes a file the oracle reaches by `import type` only: ok (precheck\'s reading, no type edge)', () => {
    const repo = tableFirst();
    commit(repo, { [TYPES]: 'export interface Row { n: number; m?: string }\n' }, 'refactor: widen the row type');
    noted(judge(repo), 'table-change', 'ok');
  });

  it('R10: a later commit changes b.ts, reached oracle → a.js (a.ts) → b: fail (transitive)', () => {
    const repo = tableFirst();
    commit(repo, { [B]: 'export const viaB = 2;\n' }, 'fix: b');
    // table-change: r3 (b) — a note.
    noted(judge(repo), 'table-change', 'ng');
  });

  it('R12: a refresh merge that takes the oracle as the branch had it (develop did not touch it): ok', () => {
    const repo = tableFirst();
    onDevelop(repo, { 'README.md': 'base\nmore\n' }, 'docs: readme');
    git(repo, 'merge', '-q', '--no-edit', 'develop');
    noted(judge(repo), 'merge', 'ok');
  });

  it('R13: a refresh merge whose oracle differs from both parents (a hand edit), no trailer: fail', () => {
    const repo = tableFirst();
    onDevelop(repo, { 'README.md': 'base\nmore\n' }, 'docs: readme');
    git(repo, 'merge', '-q', '--no-commit', '--no-ff', 'develop');
    write(repo, { [ORACLE]: `${ORACLE_TEXT}// edited in the merge\n` });
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--no-edit');
    // table-change: r3 (b) — a note.
    noted(judge(repo), 'merge', 'ng');
  });

  it('R14: the first commit carries src/ beside the table: fail first-commit', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { ...TABLE_FILES, [DATA]: 'export const x = 1;\n' }, 'feat: all at once');
    sidecar(repo, DECLARED);
    // table-change: r3 (b) — a note.
    noted(judge(repo), 'first-commit', 'ng');
  });
});

describe('F5: a root git cannot read is a fail, never not-applicable', () => {
  it('positive: the branch\'s first commit is a shallow boundary (its parent is not in the repository) — fail root-unreadable', () => {
    const repo = repoFrom({ marker: true });
    const first = commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    commit(repo, { [DATA]: 'export const x = 2;\n' }, 'feat: more');
    // A shallow clone's boundary: git reads `first` as having no parent.
    fs.writeFileSync(path.join(repo, '.git', 'shallow'), `${first}\n`);
    const result = judge(repo);
    expect(result.verdict).toBe('fail');
    expect(codes(result)).toEqual(['root-unreadable']);
  });

  it('negative: the same branch without the shallow boundary is judged as usual (no contract → fail no-contract)', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    commit(repo, { [DATA]: 'export const x = 2;\n' }, 'feat: more');
    expect(codes(judge(repo))).toEqual(['no-contract']);
  });

  it('negative: a root that git reads and that has no marker is still not-applicable (I4)', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    onDevelop(repo, { [TABLE_GATE_MARKER]: MARKER_TEXT }, 'chore: the marker');
    git(repo, 'merge', '-q', '--no-edit', 'develop');
    expect(judge(repo).verdict).toBe('not-applicable');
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
    // table-change: r3 §2.1 — the marker is read by git first: git unusable is marker-unreadable (r2: judge-error).
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    const broken = (command: string, args: string[]) =>
      command === 'git' ? { status: 128, stdout: '', stderr: 'fatal: not a git repository' } : run(command, args);
    let result: ReturnType<typeof judge> | undefined;
    expect(() => {
      result = judge(repo, { using: broken });
    }).not.toThrow();
    expect(result!.verdict).toBe('fail');
    expect(codes(result!)).toEqual(['marker-unreadable']);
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

/** git's own arguments after `-C <dir>` and any `-c <key=value>`: the verb first. */
function gitVerb(args: string[]): string[] {
  let rest = args[0] === '-C' ? args.slice(2) : args;
  while (rest[0] === '-c') rest = rest.slice(2);
  return rest;
}

/** git real; `input` decides which of the judge's git calls fail; every other command passes. */
function gateRun(input: BrokenInput, checks: string[] = []) {
  return (command: string, args: string[], opts: { cwd?: string } = {}) => {
    if (command !== 'git') {
      checks.push(`${command} ${args.slice(0, 2).join(' ')}`);
      return { status: 0, stdout: `${command} ok\n`, stderr: '' };
    }
    const sub = gitVerb(args);
    // The judge's first call (rev-list is the judge's alone in precheck).
    if (input === 'git-fails' && sub[0] === 'rev-list') return { status: 128, stdout: '', stderr: 'fatal: git is not usable here' };
    // The root as a shallow boundary answers it (r3: HEAD's marker is an ls-tree too — only the root's `<sha>^` fails).
    if (input === 'root-unreadable' && sub[0] === 'ls-tree' && sub.some((arg) => arg.endsWith('^'))) {
      return { status: 128, stdout: '', stderr: 'fatal: Not a valid object name' };
    }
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
  return precheckWith(repo, gateRun(input));
}

/** precheck's main on `repo` with `using` as its run: 0 and 1 are verdicts, anything else throws. */
function precheckWith(repo: string, using: typeof run): GateRun {
  const runDir = `${repo}-runs`;
  const home = `${repo}-home`;
  for (const dir of [runDir, home]) if (!dirs.includes(dir)) dirs.push(dir);
  fs.mkdirSync(home, { recursive: true });
  const err: string[] = [];
  const code = precheckMain(['--run-dir', runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', repo, '--base', 'develop'], {
    run: using,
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

type TableRecheck = (record: unknown, where: { run: typeof run; worktree: string; issue: number; item: string | null }) => string | null;

/**
 * pr-common.mjs tableRecheck (r3 §3, P1-1): the table judged again where R2 and R6 stand, on the base
 * of the record's own options (P2-2) — null when the record still holds, else a reason `table: …`.
 */
function tableRecheck(): TableRecheck {
  const found = (prCommon as Record<string, unknown>).tableRecheck;
  if (typeof found !== 'function') throw new Error('pr-common.mjs has no tableRecheck (#4664 r3 §3: R2・R6 judge the table again)');
  return found as TableRecheck;
}

/** merge-pr R2 (M10 / M11 hold its main to this): a precheck of HEAD that passed, is not stale and holds now is used, else run again. */
function mergeR2(repo: string, input: BrokenInput): GateObservation {
  return mergeR2With(repo, gateRun(input)).observation;
}

function mergeR2With(repo: string, using: typeof run): { observation: GateObservation; ran: boolean } {
  const head = headOf(repo);
  const record = gatePrecheckRecord(repo);
  if (
    record &&
    !unmetStage('precheck', record, { head, workHead: head }) &&
    !tableStale(record, repo, ISSUE) &&
    tableRecheck()(record, { run: using, worktree: repo, issue: ISSUE, item: null }) === null
  ) {
    return { observation: { pass: true, table: tableOf(record) }, ran: false };
  }
  const { code } = precheckWith(repo, using);
  return { observation: { pass: code === 0, table: tableOf(gatePrecheckRecord(repo)) }, ran: true };
}

/** publish-pr R6: missingRecords; a missing precheck is run again (the operator's step) and publish is asked again. */
function publishR6(repo: string, input: BrokenInput): GateObservation {
  return publishR6With(repo, gateRun(input)).observation;
}

/** The worker's stages of HEAD, as publish-pr reads them. */
function recordStages(repo: string) {
  const head = headOf(repo);
  for (const stage of ['verify', 'review', 'findings']) {
    appendRecord(`${repo}-runs`, String(ISSUE), { issue: ISSUE, stage, result: 'ok', head, note: stage === 'verify' ? 'exit=0(passed) passed=lint failed=-' : '' });
  }
}

function publishR6With(repo: string, using: typeof run): { observation: GateObservation; ran: boolean } {
  const head = headOf(repo);
  recordStages(repo);
  // r3 §3: R6 is handed the run (P2-2); a table that fails now is `table: …`, a stale one `precheck: …`.
  const env = { runDir: `${repo}-runs`, worktree: repo, home: `${repo}-home`, warn: () => {}, run: using };
  const missing = () => missingRecords(gateRecords(repo), ISSUE, { head, workHead: head }, null, env) as string[];
  let ran = false;
  if (missing().some((reason) => reason.startsWith('precheck:') || reason.startsWith('table:'))) {
    precheckWith(repo, using);
    ran = true;
  }
  return { observation: { pass: missing().length === 0, table: tableOf(gatePrecheckRecord(repo)) }, ran };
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
      // table-change: r3 (b) — a fault of step 7 is a note (unknown), so these answer as none does (r2: fail).
      alike: [
        { value: 'closure-unreadable', reason: 'r3 (b): 段 7（閉包）の読めない入力は note の unknown で、判定は none と同じ（不合格は段 1〜6 だけ）。note は #29 の it で見る' },
        { value: 'judge-throws', reason: 'r3 (b): 段 7（表の照合）の git の失敗は note の unknown で、判定は none と同じ。note は #29 の it で見る' },
      ],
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
      // table-change: r3 §3 — R2・R6 judge again where they stand: NOT_READ_BY_STAGES is empty, every row is kept.
      when: (row) => row.stage !== 'precheck' && NOT_READ_BY_STAGES.includes(row.input as BrokenInput),
      reason: 'R2・R6 が読まない入力（r3 では無い。行を全部残す）',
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
    // table-change: r3 (b) — step 7 is a note: the form is read on the notes, the verdict stays ok.
    const result = judge(importFormBranch(row.form as ImportForm, row.target as ImportTarget));
    return { verdict: result.verdict as ImportObservation['verdict'], test: noteOf(result, 'test'), tableChange: noteOf(result, 'table-change') };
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

// ---------------------------------------------------------------------------------------------
// I-A r3 (human decision 12-02 (b)): the read layer table-read.mjs — absent / read / unreadable
// (design-4664-pr2b-r3-readlayer.md §1, §2, §5; r3.1 P2-5; r3.2 #31). git is real; a fault of a git
// call is put in by the run, a fault of the file system on the tree itself.
// ---------------------------------------------------------------------------------------------

/** git real; `fault` decides which of the read layer's git calls answers otherwise. */
function readRun(fault: ReadFault) {
  return (command: string, args: string[], opts: { cwd?: string } = {}) => {
    if (command !== 'git') return healthy(command, args, opts);
    const sub = gitVerb(args);
    const fails = { status: 128, stdout: '', stderr: 'fatal: injected by the test' };
    if (sub[0] === 'ls-tree') {
      const root = sub.some((arg) => arg.endsWith('^'));
      if (fault === 'marker-ls-tree-128' && !root) return fails;
      if (fault === 'root-ls-tree-128' && root) return fails;
    }
    if (sub[0] === 'rev-list' && sub.includes('--reverse')) {
      if (fault === 'rev-list-128') return fails;
      if (fault === 'rev-list-empty') return { status: 0, stdout: '', stderr: '' };
    }
    if (sub[0] === 'diff' && sub.includes('-z') && sub.includes('--name-status')) {
      if (fault === 'diff-128') return fails;
      if (fault === 'diff-spawn-enoent') throw Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' });
      if (fault === 'diff-unpaired') return { status: 0, stdout: `M\0${DATA}\0A\0`, stderr: '' };
      if (fault === 'diff-status-U') return { status: 0, stdout: `U\0${DATA}\0`, stderr: '' };
      if (fault === 'diff-status-X') return { status: 0, stdout: `X\0${DATA}\0`, stderr: '' };
    }
    return healthy(command, args, opts);
  };
}

/** git real, every check (node, npx) a pass: the run of a healthy branch. */
const healthy = gateRun('none');

const tasksDir = (repo: string) => path.join(repo, '.commandmate', 'tasks');
const sidecarFile = (repo: string) => path.join(tasksDir(repo), `table-${ISSUE}.json`);

/** Commit everything as it is in the tree (a link, a removal) under `message`. */
function commitTree(repo: string, message: string) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
}

/** Put `fault` into the branch readBranch built (a commit, or the file system of the tree). */
function breakRead(repo: string, fault: ReadFault) {
  const marker = path.join(repo, TABLE_GATE_MARKER);
  const dotDir = path.join(repo, '.commandmate');
  switch (fault) {
    case 'marker-symlink-dangling':
      fs.rmSync(marker);
      fs.symlinkSync('nowhere.json', marker);
      return commitTree(repo, 'chore: the marker as a link to nothing');
    case 'marker-symlink-readable':
      fs.rmSync(marker);
      fs.symlinkSync('../../README.md', marker);
      return commitTree(repo, 'chore: the marker as a link to a file');
    case 'marker-tree':
      fs.rmSync(marker);
      write(repo, { [`${TABLE_GATE_MARKER}/x`]: '{}\n' });
      return commitTree(repo, 'chore: the marker as a directory');
    case 'marker-gitlink': {
      const head = headOf(repo);
      git(repo, 'rm', '-q', '--cached', TABLE_GATE_MARKER);
      fs.rmSync(marker);
      git(repo, 'update-index', '--add', '--cacheinfo', `160000,${head},${TABLE_GATE_MARKER}`);
      git(repo, 'commit', '-q', '-m', 'chore: the marker as a gitlink');
      return;
    }
    case 'marker-deleted':
      commit(repo, { [TABLE_GATE_MARKER]: null }, 'chore: drop the marker');
      return;
    case 'orchestrate-dir-symlink':
      // The link's target has a table-gate.json: the working tree still reads one there (r2 read it).
      write(repo, { 'elsewhere/table-gate.json': MARKER_TEXT });
      fs.rmSync(path.join(repo, 'scripts', 'orchestrate'), { recursive: true });
      fs.symlinkSync('../elsewhere', path.join(repo, 'scripts', 'orchestrate'));
      return commitTree(repo, 'chore: scripts/orchestrate as a link');
    case 'worktree-marker-eacces':
      return lock(marker);
    case 'worktree-marker-eacces+sidecar-absent':
      lock(marker);
      return fs.rmSync(sidecarFile(repo));
    case 'sidecar-absent':
      return fs.rmSync(sidecarFile(repo));
    case 'sidecar-not-json':
      return sidecar(repo, '{ "version": 1, ');
    case 'sidecar-null':
      return sidecar(repo, 'null');
    case 'sidecar-list':
      return sidecar(repo, '[]');
    case 'sidecar-empty-object':
      return sidecar(repo, '{}');
    case 'sidecar-version-2':
      return sidecar(repo, { ...DECLARED, version: 2 });
    case 'sidecar-other-issue':
      return sidecar(repo, { ...DECLARED, issue: ISSUE + 1 });
    case 'sidecar-extra-key':
      return sidecar(repo, { ...DECLARED, extra: true });
    case 'sidecar-extra-writers-key':
      return sidecar(repo, { ...DECLARED, table: { ...DECLARED.table, writers: { grep: 'export', under: 'src/lib/db', extra: true } } });
    case 'sidecar-mode-000':
      return lock(sidecarFile(repo));
    case 'sidecar-parent-mode-000':
      return lock(tasksDir(repo));
    case 'sidecar-dangling-symlink':
      fs.rmSync(sidecarFile(repo));
      return fs.symlinkSync('gone.json', sidecarFile(repo));
    case 'sidecar-symlink-readable':
      fs.renameSync(sidecarFile(repo), path.join(tasksDir(repo), 'real.json'));
      return fs.symlinkSync('real.json', sidecarFile(repo));
    case 'sidecar-directory':
      fs.rmSync(sidecarFile(repo));
      return fs.mkdirSync(sidecarFile(repo));
    case 'sidecar-commandmate-file':
      fs.rmSync(dotDir, { recursive: true });
      return fs.writeFileSync(dotDir, 'not a directory\n');
    case 'sidecar-tasks-dangling-symlink':
      fs.rmSync(tasksDir(repo), { recursive: true });
      return fs.symlinkSync('nowhere', tasksDir(repo));
    case 'sidecar-commandmate-dangling-symlink':
      fs.rmSync(dotDir, { recursive: true });
      return fs.symlinkSync('nowhere', dotDir);
    default:
      return;
  }
}

/** The branch of readLayerOracle: gateOracle's fixture (the table first, the change, the sidecar), then `fault`. */
function readBranch(marker: ReadMarker, fault: ReadFault): string {
  const repo = gateBranch(marker, 'none');
  breakRead(repo, fault);
  return repo;
}

/** The rows that take a file's permissions away: root reads through them, so they are not run under root. */
const LOCKING: readonly ReadFault[] = ['worktree-marker-eacces', 'worktree-marker-eacces+sidecar-absent', 'sidecar-mode-000', 'sidecar-parent-mode-000'];
const READ_FAULTS: readonly ReadFault[] = [
  'none',
  'marker-ls-tree-128',
  'marker-symlink-dangling',
  'marker-symlink-readable',
  'marker-tree',
  'marker-gitlink',
  'marker-deleted',
  'orchestrate-dir-symlink',
  'rev-list-128',
  'rev-list-empty',
  'root-ls-tree-128',
  'diff-128',
  'diff-spawn-enoent',
  'diff-unpaired',
  'diff-status-U',
  'diff-status-X',
  'worktree-marker-eacces',
  'worktree-marker-eacces+sidecar-absent',
  'sidecar-absent',
  'sidecar-not-json',
  'sidecar-null',
  'sidecar-list',
  'sidecar-empty-object',
  'sidecar-version-2',
  'sidecar-other-issue',
  'sidecar-extra-key',
  'sidecar-extra-writers-key',
  'sidecar-mode-000',
  'sidecar-parent-mode-000',
  'sidecar-dangling-symlink',
  'sidecar-symlink-readable',
  'sidecar-directory',
  'sidecar-commandmate-file',
  'sidecar-tasks-dangling-symlink',
  'sidecar-commandmate-dangling-symlink',
].filter((fault) => !(IS_ROOT && LOCKING.includes(fault as ReadFault))) as ReadFault[];

defineTableTest<ReadObservation>({
  name: 'I-A r3: the read layer — a fault of an input × the marker (design-4664-pr2b-r3 §5, r3.1 P2-5, r3.2 #31)',
  axes: {
    fault: {
      values: READ_FAULTS,
      neutral: 'none',
      label: String,
      alike: [
        {
          value: 'worktree-marker-eacces',
          reason: 'r3.2 #31: 作業木の印が読めなくても git の印の blob で判定が進む。none と同じ答え（ok / not-applicable）がこの行の主張（r2 は印のある枝でも not-applicable に落ちた）',
        },
      ],
    },
    marker: { values: ['head+root', 'head-only'], neutral: 'head+root', label: String },
  },
  oracle: readLayerOracle,
  run: (row: TableRow) => {
    const fault = row.fault as ReadFault;
    const result = judge(readBranch(row.marker as ReadMarker, fault), { using: readRun(fault) });
    return { verdict: result.verdict, codes: codes(result) };
  },
});

/** The file `form` names under `dir`; a T turns `dir`/t.ts (in the base) into a link. */
function pathBranch(form: PathForm, where: PathWhere): string {
  const dir = where === 'area' ? 'src/lib/db' : 'src/components';
  const repo = tempDir();
  git(repo, 'init', '-q', '-b', 'develop');
  commit(repo, { '.gitignore': '/.commandmate/tasks/*\n', 'README.md': 'base\n', [TABLE_GATE_MARKER]: MARKER_TEXT, [`${dir}/t.ts`]: 'export const t = 1;\n' }, 'base');
  git(repo, 'checkout', '-q', '-b', 'feature');
  if (form === 'typechange') {
    fs.rmSync(path.join(repo, dir, 't.ts'));
    fs.symlinkSync('../../../README.md', path.join(repo, dir, 't.ts'));
    commitTree(repo, 'refactor: t.ts as a link');
  } else {
    const name = { plain: 'x.ts', japanese: '日本語.ts', 'space-quote-newline': 'a b"c\nd.ts' }[form];
    commit(repo, { [`${dir}/${name}`]: 'export const y = 1;\n' }, 'feat: one file');
  }
  return repo;
}

const PATH_ALIKE = 'I-A r3 §1: 差分は -z --name-status で読み、T も changed に入れる。名前の書き方（quotePath の引用符）と T で判定は変わらない（r2 は引用符つきの名前と T を領域の外に落とした）';

defineTableTest<ReadObservation>({
  name: 'I-A r3: the name of a changed file × in an area or not (design-4664-pr2b-r3 §5 #20〜#23)',
  axes: {
    path: {
      values: ['plain', 'japanese', 'space-quote-newline', 'typechange'],
      neutral: 'plain',
      label: String,
      alike: [
        { value: 'japanese', reason: PATH_ALIKE },
        { value: 'space-quote-newline', reason: PATH_ALIKE },
        { value: 'typechange', reason: PATH_ALIKE },
      ],
    },
    where: { values: ['area', 'outside'], neutral: 'area', label: String },
  },
  oracle: pathOracle,
  run: (row: TableRow) => {
    const result = judge(pathBranch(row.path as PathForm, row.where as PathWhere));
    return { verdict: result.verdict, codes: codes(result) };
  },
});

const preRecords = (repo: string) => gateRecords(repo).filter((record: { stage: string }) => record.stage === 'precheck').length;

defineTableTest<ReuseObservation>({
  name: 'I-A r3 §3 (P1-1): a record of the table is never used over a judgement that fails now (design §5 #24〜#27)',
  axes: {
    stage: {
      values: ['precheck-r1', 'merge-pr-r2', 'publish-pr-r6'],
      neutral: 'precheck-r1',
      label: String,
      alike: [
        { value: 'merge-pr-r2', reason: 'R2 は記録を使う前に表をその場で判定し直し、fail なら precheck を走らせ直す（precheck と同じ答え）' },
        { value: 'publish-pr-r6', reason: 'R6 は表をその場で判定し直し、fail を table: の不足として返す。走らせ直した precheck の答えで決まる（precheck と同じ答え）' },
      ],
    },
    after: { values: ['healthy', 'root-breaks'], neutral: 'healthy', label: String },
  },
  oracle: reuseOracle,
  run: (row: TableRow) => {
    const repo = readBranch('head+root', 'none');
    const first = precheckWith(repo, healthy);
    if (first.code !== 0) throw new Error(`the first precheck did not pass: ${first.err}`);
    const using = (row.after as ReuseAfter) === 'root-breaks' ? readRun('root-ls-tree-128') : healthy;
    const before = preRecords(repo);
    const stage = row.stage as ReuseStage;
    const pass =
      stage === 'precheck-r1'
        ? precheckWith(repo, using).code === 0
        : stage === 'merge-pr-r2'
          ? mergeR2With(repo, using).observation.pass
          : publishR6With(repo, using).observation.pass;
    return { pass, ran: preRecords(repo) > before, table: tableOf(gatePrecheckRecord(repo)) };
  },
});

describe('I-A r3 §3 (P2-2): R2 and R6 judge on the record\'s own base; the train judges no table (#30, #30b)', () => {
  /** HEAD's precheck record of a healthy branch, taken with --base develop. */
  function recorded(): { repo: string; record: { note: string; head: string } } {
    const repo = readBranch('head+root', 'none');
    expect(precheckWith(repo, healthy).code).toBe(0);
    return { repo, record: gatePrecheckRecord(repo) as { note: string; head: string } };
  }

  it('tableRecheck: the record\'s base:develop holds (null); the same record naming a base git cannot read does not (table: …)', () => {
    const { repo, record } = recorded();
    expect(record.note).toContain('opts=base:develop,');
    expect(tableRecheck()(record, { run, worktree: repo, issue: ISSUE, item: null })).toBeNull();
    const elsewhere = { ...record, note: record.note.replace('opts=base:develop,', 'opts=base:no-such-base,') };
    expect(tableRecheck()(elsewhere, { run, worktree: repo, issue: ISSUE, item: null })).toMatch(/^table: /);
  });

  it('#30b: R6 names a table that fails now `table: …` — not `precheck: …`, so the train\'s drop (startsWith precheck:) never takes it', () => {
    const { repo, record } = recorded();
    recordStages(repo);
    const env = { runDir: `${repo}-runs`, worktree: repo, home: `${repo}-home`, warn: () => {}, run: readRun('root-ls-tree-128') };
    const reasons = missingRecords(gateRecords(repo), ISSUE, { head: record.head, workHead: record.head }, null, env) as string[];
    const table = reasons.filter((reason) => reason.startsWith('table:'));
    expect(table).toHaveLength(1);
    expect(reasons.filter((reason) => !reason.startsWith('precheck:'))).toEqual(table);
  });

  it('#30: the train\'s missingRecords (table: false) judges no table — no table reason, whatever the table says now', () => {
    const { repo, record } = recorded();
    recordStages(repo);
    const env = { runDir: `${repo}-runs`, worktree: repo, home: `${repo}-home`, warn: () => {}, run: readRun('root-ls-tree-128'), table: false };
    const reasons = missingRecords(gateRecords(repo), ISSUE, { head: record.head, workHead: record.head }, null, env) as string[];
    expect(reasons.filter((reason) => reason.startsWith('table:'))).toEqual([]);
  });

  it('#30: merge-train passes table: false to missingRecords and to precheck (it judges no table: PM 12-02 (2))', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../../scripts/orchestrate/merge-train.mjs'), 'utf8');
    const call = /missingRecords\(records, issue, \{ head, workHead \}, item, \{([^}]*)\}\)/.exec(source);
    expect(call).not.toBeNull();
    expect(call![1]).toMatch(/\btable: false\b/);
  });
});

describe('I-A r3 §2.6: the table check is a note, never the verdict (#29)', () => {
  it('positive: a file of the closure cannot be read — the verdict ok, the note table-change unknown (never ok)', () => {
    noted(judge(gateBranch('head+root', 'closure-unreadable')), 'table-change', 'unknown');
  });

  it('positive: a git call of the table check fails — the verdict ok, the note table-change unknown', () => {
    noted(judge(gateBranch('head+root', 'none'), { using: gateRun('judge-throws') }), 'table-change', 'unknown');
  });

  it('negative: a healthy branch — every note ok (test, oracle, first-commit, table-change, merge; no writers)', () => {
    const result = judge(tableFirst());
    expect(result).toMatchObject({ verdict: 'ok', reasons: [] });
    expect([...(result.notes ?? [])].map((note) => `${note.code}=${note.state}`).sort()).toEqual([
      'first-commit=ok',
      'merge=ok',
      'oracle=ok',
      'table-change=ok',
      'test=ok',
    ]);
  });

  it('a branch that is not judged, or fails, has no notes', () => {
    expect(judge(repoFrom({ marker: false })).notes ?? []).toEqual([]);
    const failing = repoFrom({ marker: true });
    commit(failing, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    expect(judge(failing).notes ?? []).toEqual([]);
  });
});
