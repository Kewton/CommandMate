/**
 * Issue #4520: `dirtyPaths` judges rename/copy records on both paths, as the
 * product's `parsePorcelainStatusEntries` does (`[new, old]`).
 *
 * Positive controls are renames/copies moving out of `IGNORED_DIRTY` (old
 * inside, new outside); those must be counted. Negative controls move only
 * inside `IGNORED_DIRTY` (both paths inside), keep ordinary M/??/D records and
 * leave the agent-state exclusion alone.
 *
 * R rows use a real git repository under `os.tmpdir()` (`git mv`), isolated
 * from global git config; C rows, and status forms git does not produce by
 * default, feed raw `status --porcelain -z` output to the same `dirtyPaths`.
 * Every temporary directory is removed in `afterEach`.
 *
 * @vitest-environment node
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { IGNORED_DIRTY, dirtyPaths } from '../../../../scripts/orchestrate/dirty-tree.mjs';
import {
  agentStateOracle,
  missingOriginalRenameCopyOracle,
  renameCopyOracle,
  singlePathOracle,
  type PathPair,
} from './dirty-tree-rename-4520.oracle';

type Run = (
  command: string,
  args: string[]
) => { status: number | null; stdout: string; stderr: string };

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const GIT_ISOLATION = ['-c', 'core.excludesFile=/dev/null'];

function gitEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.no-xdg'),
  };
}

function git(args: string[], repo: string): string {
  return execFileSync('git', [...GIT_ISOLATION, ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    env: gitEnv(repo),
  });
}

function realRun(repo: string): Run {
  return (command, args) => {
    const result = spawnSync(command, [...GIT_ISOLATION, ...args], {
      encoding: 'utf8',
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
      env: gitEnv(repo),
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
}

function write(repo: string, relativePath: string, contents = 'x\n'): void {
  const absolute = path.join(repo, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
}

/** A real repository with `oldPath` committed and `git mv`ed to `newPath`. */
function movedRepo(oldPath: string, newPath: string, changeNew = false): string {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-dirty-tree-4520-')));
  tempDirs.push(repo);
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 'a@example.test'], repo);
  git(['config', 'user.name', 'A'], repo);
  git(['config', 'commit.gpgsign', 'false'], repo);
  write(repo, 'README.md', 'base\n');
  write(repo, oldPath, 'original content\n');
  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', 'base'], repo);
  fs.mkdirSync(path.dirname(path.join(repo, newPath)), { recursive: true });
  git(['mv', oldPath, newPath], repo);
  if (changeNew) write(repo, newPath, 'changed content\n');
  return repo;
}

/** Raw `git status --porcelain -z` output for one record. */
function fakeRun(code: string, file: string, original: string | null = null): Run {
  const stdout = `${code} ${file}\0${original === null ? '' : `${original}\0`}`;
  return rawRun(stdout);
}

function rawRun(stdout: string): Run {
  return () => ({ status: 0, stdout, stderr: '' });
}

const RENAME_COPY_PAIRS: readonly PathPair[] = [
  { label: 'R1 out->in', old: 'src/a.ts', new: 'dev-reports/a.md' },
  { label: 'R2 in->out', old: 'dev-reports/x.md', new: 'src/x.ts' },
  { label: 'R3 in->in same', old: 'dev-reports/a.md', new: 'dev-reports/b.md' },
  { label: 'R3 in->in cross', old: 'dev-reports/a.md', new: '.commandmate/tasks/a.yaml' },
  { label: 'R4 out->out', old: 'src/a.ts', new: 'src/b.ts' },
  { label: 'Q1 out->in space arrow', old: 'src/a -> b.ts', new: 'dev-reports/c -> d.md' },
  { label: 'Q2 in->out space arrow', old: 'dev-reports/x -> y.md', new: 'src/x -> y.ts' },
  { label: 'Q3 in->in space arrow', old: 'dev-reports/a -> b.md', new: 'dev-reports/c -> d.md' },
];

defineTableTest<string[]>({
  name: 'dirty-tree: R/C records are judged on both raw paths [new, old] (#4520)',
  axes: {
    code: {
      values: ['R ', 'C '],
      neutral: 'R ',
      label: (value) => (value as string).trim(),
      alike: [
        { value: 'C ', reason: 'rename and copy use the same [new, old] path set' },
      ],
    },
    pair: {
      values: RENAME_COPY_PAIRS,
      neutral: RENAME_COPY_PAIRS[0],
      label: (value) => (value as PathPair).label,
    },
  },
  oracle: renameCopyOracle,
  run: (row) => {
    const code = row.code as string;
    const pair = row.pair as PathPair;
    if (code === 'R ') {
      const repo = movedRepo(pair.old, pair.new);
      return dirtyPaths(realRun(repo), repo);
    }
    return dirtyPaths(fakeRun(code, pair.new, pair.old), '/wt');
  },
});

const COMBO_PAIRS: readonly PathPair[] = [
  { label: 'out->in', old: 'src/a.ts', new: 'dev-reports/a.md' },
  { label: 'in->out', old: 'dev-reports/x.md', new: 'src/x.ts' },
  { label: 'in->in', old: 'dev-reports/a.md', new: 'dev-reports/b.md' },
];

defineTableTest<string[]>({
  name: 'dirty-tree: R/C in either status column keeps the same [new, old] path set (#4520)',
  axes: {
    code: {
      values: ['RM', ' R', 'CM', ' C'],
      neutral: 'RM',
      label: (value) => JSON.stringify(value),
      alike: [
        { value: ' R', reason: 'R in the second column is still a rename record' },
        { value: 'CM', reason: 'C in the first column with changes is still a copy record' },
        { value: ' C', reason: 'C in the second column is still a copy record' },
      ],
    },
    pair: {
      values: COMBO_PAIRS,
      neutral: COMBO_PAIRS[0],
      label: (value) => (value as PathPair).label,
    },
  },
  oracle: renameCopyOracle,
  run: (row) => {
    const code = row.code as string;
    const pair = row.pair as PathPair;
    if (code === 'RM') {
      const repo = movedRepo(pair.old, pair.new, true);
      return dirtyPaths(realRun(repo), repo);
    }
    return dirtyPaths(fakeRun(code, pair.new, pair.old), '/wt');
  },
});

defineTableTest<string[]>({
  name: 'dirty-tree: R/C with an empty or missing original path is judged on [new] alone (#4520)',
  axes: {
    code: {
      values: ['R ', 'C '],
      neutral: 'R ',
      label: (value) => (value as string).trim(),
      alike: [
        { value: 'C ', reason: 'copy drops a missing original path the same way as rename' },
      ],
    },
    end: {
      values: ['empty', 'missing'],
      neutral: 'empty',
      label: (value) => value as string,
      alike: [
        { value: 'missing', reason: 'an empty original field and an absent trailing field both leave [new]' },
      ],
    },
    file: {
      values: ['dev-reports/x.md', 'src/x.ts'],
      neutral: 'dev-reports/x.md',
      label: (value) => value as string,
    },
  },
  oracle: missingOriginalRenameCopyOracle,
  run: (row) => {
    const suffix = row.end === 'empty' ? '\0\0' : '\0';
    return dirtyPaths(rawRun(`${row.code as string} ${row.file as string}${suffix}`), '/wt');
  },
});

const NON_RENAME_PATHS = ['src/x.ts', 'dev-reports/x.md', '.commandmate/tasks/x.yaml'];

defineTableTest<string[]>({
  name: 'dirty-tree: M, ?? and D records keep judging their single path (#4520)',
  axes: {
    code: {
      values: [' M', '??', ' D'],
      neutral: ' M',
      label: (value) => JSON.stringify(value),
      alike: [
        { value: '??', reason: 'a non-R/C record has one path, judged by IGNORED_DIRTY the same way' },
        { value: ' D', reason: 'a non-R/C record has one path, judged by IGNORED_DIRTY the same way' },
      ],
    },
    path: {
      values: NON_RENAME_PATHS,
      neutral: NON_RENAME_PATHS[0],
      label: (value) => value as string,
    },
  },
  oracle: singlePathOracle,
  run: (row) => dirtyPaths(fakeRun(row.code as string, row.path as string), '/wt'),
});

const AGENT_STATE_PATHS = [
  '.commandcode/settings.local.json',
  '.commandcode/taste/x.md',
  '.commandcode/taste/nested/a.json',
  '.commandcode/other.ts',
];

defineTableTest<string[]>({
  name: 'dirty-tree: untracked agent state stays excluded (#4520 negative control)',
  axes: {
    path: {
      values: AGENT_STATE_PATHS,
      neutral: '.commandcode/other.ts',
      label: (value) => value as string,
    },
  },
  oracle: agentStateOracle,
  run: (row) => dirtyPaths(fakeRun('??', row.path as string), '/wt'),
});

describe('dirty-tree: the ignored directories are unchanged (#4520)', () => {
  it('IGNORED_DIRTY is still .commandmate/tasks/ and dev-reports/', () => {
    expect(IGNORED_DIRTY).toEqual(['.commandmate/tasks/', 'dev-reports/']);
  });
});

describe('dirty-tree: real git runs drop parent GIT_* variables (#4520)', () => {
  it('P2: R2 (in->out) stays a rename when the parent sets GIT_CONFIG_COUNT and GIT_OBJECT_DIRECTORY', () => {
    const objects = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-dirty-tree-4520-objects-')));
    tempDirs.push(objects);
    const keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_OBJECT_DIRECTORY'];
    const saved = keys.map((key) => [key, process.env[key]] as const);
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'status.renames';
    process.env.GIT_CONFIG_VALUE_0 = 'false';
    process.env.GIT_OBJECT_DIRECTORY = objects;
    try {
      const repo = movedRepo('dev-reports/x.md', 'src/x.ts');
      expect(dirtyPaths(realRun(repo), repo)).toEqual(['dev-reports/x.md -> src/x.ts']);
      expect(fs.readdirSync(objects)).toEqual([]);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
