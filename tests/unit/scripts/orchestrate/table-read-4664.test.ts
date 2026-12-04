/**
 * The read layer of the table gate: scripts/orchestrate/table-read.mjs (Issue #4664 PR-2b r3, human
 * decision 12-02 (b); design-4664-pr2b-r3-readlayer.md §1, r3.1 P2-4 / P3, r3.2).
 *
 * Every input of the table judgement is read here and nowhere else, as one of three values:
 *
 *   absent      git exited 0 and listed nothing, or lstat said ENOENT — and only these two;
 *   read        the value, checked (a blob of mode 100644 / 100755; NUL pairs of A C M T D; a regular
 *               file that is JSON of the sidecar's shape);
 *   unreadable  everything else: an exit that is not 0, a signal, a spawn that throws, a link (even
 *               one that reads), a tree, a gitlink, two entries, a status git should not give, a
 *               directory, an lstat error other than ENOENT on any component, JSON that does not
 *               parse. The sidecar has a fourth answer, `malformed`: JSON of another shape (`null`,
 *               `[]`, `{}`, version ≠ 1, another issue, a key contract.mjs never writes).
 *
 * No function throws. git comes in through `run` (the faults are put in by the test); the sidecar is
 * read from a worktree under os.tmpdir(), and `deps.fs` puts in what a tree cannot (EACCES as root,
 * EIO). Every directory is removed after each test.
 *
 * The module does not exist before r3's step 2: it is loaded by its path at run time, so this file
 * is red (not a type error) until it does.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const MARKER = 'scripts/orchestrate/table-gate.json';
const ISSUE = 4664;
const WT = '/wt';
const SHA = 'f'.repeat(40);

type Read<T> = { state: 'absent' } | { state: 'read'; value: T } | { state: 'unreadable'; why: string };
type SidecarRead = Read<Record<string, unknown>> | { state: 'malformed'; why: string };
type Run = (command: string, args: string[], opts?: { cwd?: string }) => { status: number | null; stdout: string; stderr: string };

interface TableRead {
  readMarkerAt: (run: Run, worktree: string, rev: string) => Read<'blob'>;
  // table-change: r4.2 §1 — the head is the pin's OID, handed in (table-read.mjs never names the symbolic HEAD).
  readOwnCommits: (run: Run, worktree: string, base: string, head?: string) => Read<string[]>;
  readBranchChanges: (run: Run, worktree: string, base: string, head?: string) => Read<Array<{ path: string; status: string }>>;
  readSidecarFile: (worktree: string, issue: number, deps?: { fs?: typeof fs }) => SidecarRead;
}

/** The pin's head the readers are handed (r4.2 §1). */
const PIN_HEAD = '5'.repeat(40);

/** table-read.mjs, loaded by its path (it is r3's step 2). */
async function tableRead(): Promise<TableRead> {
  return (await import(/* @vite-ignore */ path.join(REPO_ROOT, 'scripts/orchestrate/table-read.mjs'))) as TableRead;
}

const dirs: string[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const file of locked.splice(0)) fs.chmodSync(file, 0o755);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-read-4664-'));
  dirs.push(dir);
  return dir;
}

const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

/** A run that answers `answer` to git and records the arguments. */
function answering(answer: { status: number | null; stdout?: string; stderr?: string } | (() => never)) {
  const calls: string[][] = [];
  const run: Run = (command, args) => {
    calls.push([command, ...args]);
    if (typeof answer === 'function') return answer();
    return { status: answer.status, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
  };
  return { run, calls };
}

const spawnFails = () => {
  throw Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' });
};

const blob = (mode: string, file = MARKER) => `${mode} blob ${SHA}\t${file}\0`;

// ---------------------------------------------------------------------------------------- the marker

describe('readMarkerAt: HEAD\'s (or a root\'s) marker, by git ls-tree -z', () => {
  it('asks git ls-tree -z <rev> -- the marker, in the worktree', async () => {
    const { readMarkerAt } = await tableRead();
    const { run, calls } = answering({ status: 0, stdout: '' });
    readMarkerAt(run, WT, 'HEAD');
    expect(calls).toEqual([['git', '-C', WT, 'ls-tree', '-z', 'HEAD', '--', MARKER]]);
  });

  const cases: Array<[string, { status: number | null; stdout?: string } | (() => never), Read<'blob'>['state']]> = [
    ['exit 0, nothing listed', { status: 0, stdout: '' }, 'absent'],
    ['a blob of mode 100644', { status: 0, stdout: blob('100644') }, 'read'],
    ['a blob of mode 100755', { status: 0, stdout: blob('100755') }, 'read'],
    ['a link (mode 120000), dangling or not', { status: 0, stdout: blob('120000') }, 'unreadable'],
    ['a tree (the marker is a directory)', { status: 0, stdout: `040000 tree ${SHA}\t${MARKER}\0` }, 'unreadable'],
    ['a gitlink (mode 160000)', { status: 0, stdout: `160000 commit ${SHA}\t${MARKER}\0` }, 'unreadable'],
    ['two entries', { status: 0, stdout: `${blob('100644')}${blob('100644')}` }, 'unreadable'],
    ['an entry of another path', { status: 0, stdout: blob('100644', 'scripts/orchestrate/other.json') }, 'unreadable'],
    ['a line that does not parse', { status: 0, stdout: 'garbage\0' }, 'unreadable'],
    ['exit 128 (a revision git does not have: shallow)', { status: 128, stdout: '' }, 'unreadable'],
    ['killed by a signal (status null)', { status: null, stdout: '' }, 'unreadable'],
    ['the spawn throws (ENOENT)', spawnFails, 'unreadable'],
  ];
  for (const [what, answer, state] of cases) {
    it(`${what} → ${state}`, async () => {
      const { readMarkerAt } = await tableRead();
      let result: Read<'blob'> | undefined;
      expect(() => {
        result = readMarkerAt(answering(answer).run, WT, 'HEAD');
      }).not.toThrow();
      expect(result!.state).toBe(state);
      if (state === 'read') expect(result).toEqual({ state: 'read', value: 'blob' });
      if (state === 'unreadable') expect((result as { why: string }).why).toMatch(/\S/);
    });
  }
});

// ---------------------------------------------------------------------------------------- the own commits

describe('readOwnCommits: the first-parent, non-merge commits of base..HEAD, oldest first', () => {
  it('asks git rev-list --reverse --first-parent --no-merges base..HEAD', async () => {
    const { readOwnCommits } = await tableRead();
    const { run, calls } = answering({ status: 0, stdout: '' });
    // table-change: r4.2 §1 — base..<the pin's head>, never base..HEAD.
    readOwnCommits(run, WT, 'develop', PIN_HEAD);
    expect(calls).toEqual([['git', '-C', WT, 'rev-list', '--reverse', '--first-parent', '--no-merges', `develop..${PIN_HEAD}`]]);
  });

  it('exit 0 with commits → read, in order', async () => {
    const { readOwnCommits } = await tableRead();
    expect(readOwnCommits(answering({ status: 0, stdout: `${'1'.repeat(40)}\n${'2'.repeat(40)}\n` }).run, WT, 'develop')).toEqual({
      state: 'read',
      value: ['1'.repeat(40), '2'.repeat(40)],
    });
  });

  it('exit 0 with nothing → read [] (no-own-commit is the judge\'s, never "absent")', async () => {
    const { readOwnCommits } = await tableRead();
    expect(readOwnCommits(answering({ status: 0, stdout: '' }).run, WT, 'develop')).toEqual({ state: 'read', value: [] });
  });

  for (const [what, answer] of [
    ['exit 128', { status: 128 }],
    ['a signal', { status: null }],
    ['the spawn throws', spawnFails],
  ] as const) {
    it(`${what} → unreadable, no exception`, async () => {
      const { readOwnCommits } = await tableRead();
      expect(readOwnCommits(answering(answer).run, WT, 'develop').state).toBe('unreadable');
    });
  }
});

// ---------------------------------------------------------------------------------------- the changes

describe('readBranchChanges: base...HEAD by git diff -z --name-status --no-renames (quotePath off)', () => {
  it('asks git -c core.quotePath=false diff -z --name-status --no-renames base...HEAD', async () => {
    const { readBranchChanges } = await tableRead();
    const { run, calls } = answering({ status: 0, stdout: '' });
    // table-change: r4.2 §1 — base...<the pin's head>, never base...HEAD.
    readBranchChanges(run, WT, 'develop', PIN_HEAD);
    expect(calls).toEqual([['git', '-C', WT, '-c', 'core.quotePath=false', 'diff', '-z', '--name-status', '--no-renames', `develop...${PIN_HEAD}`]]);
  });

  it('NUL pairs of A C M T D → read, the names as git wrote them (a space, ", a newline, 日本語)', async () => {
    const { readBranchChanges } = await tableRead();
    const stdout = ['A', 'src/lib/db/日本語.ts', 'M', 'src/lib/db/a b"c\nd.ts', 'T', 'src/lib/db/t.ts', 'D', MARKER, 'C', 'src/x.ts', ''].join('\0');
    expect(readBranchChanges(answering({ status: 0, stdout }).run, WT, 'develop')).toEqual({
      state: 'read',
      value: [
        { path: 'src/lib/db/日本語.ts', status: 'A' },
        { path: 'src/lib/db/a b"c\nd.ts', status: 'M' },
        { path: 'src/lib/db/t.ts', status: 'T' },
        { path: MARKER, status: 'D' },
        { path: 'src/x.ts', status: 'C' },
      ],
    });
  });

  it('exit 0 with nothing → read [] (a branch with no change)', async () => {
    const { readBranchChanges } = await tableRead();
    expect(readBranchChanges(answering({ status: 0, stdout: '' }).run, WT, 'develop')).toEqual({ state: 'read', value: [] });
  });

  const unreadable: Array<[string, { status: number | null; stdout?: string } | (() => never)]> = [
    ['exit 128', { status: 128 }],
    ['a signal', { status: null }],
    ['the spawn throws (ENOENT)', spawnFails],
    ['a list that does not pair', { status: 0, stdout: `M\0src/x.ts\0A\0` }],
    ['status U (unmerged)', { status: 0, stdout: 'U\0src/x.ts\0' }],
    ['status X', { status: 0, stdout: 'X\0src/x.ts\0' }],
    ['status B', { status: 0, stdout: 'B\0src/x.ts\0' }],
    ['status R with a score (renames were asked off)', { status: 0, stdout: 'R100\0src/a.ts\0src/b.ts\0' }],
    ['an empty path', { status: 0, stdout: 'M\0\0' }],
  ];
  for (const [what, answer] of unreadable) {
    it(`${what} → unreadable, no exception`, async () => {
      const { readBranchChanges } = await tableRead();
      let result: Read<unknown> | undefined;
      expect(() => {
        result = readBranchChanges(answering(answer).run, WT, 'develop');
      }).not.toThrow();
      expect(result!.state).toBe('unreadable');
    });
  }
});

// ---------------------------------------------------------------------------------------- the sidecar

/** The sidecar contract.mjs writes (r3.1 P2-4: version, issue, key, item, scopeAreas, risk, table). */
const WRITTEN = {
  version: 1,
  issue: ISSUE,
  key: '4664-x',
  item: null,
  scopeAreas: [{ area: 'data', pattern: 'src/lib/db/**' }],
  risk: { areas: ['data'] },
  table: { test: 'tests/unit/x/t.test.ts', oracle: 'tests/unit/x/t.oracle.ts', writers: { grep: 'export', under: 'src/lib/db' } },
};

const tasks = (wt: string) => path.join(wt, '.commandmate', 'tasks');
const sidecarAt = (wt: string) => path.join(tasks(wt), `table-${ISSUE}.json`);

/** A worktree whose sidecar is `text` (a string as it is, anything else as JSON). */
function withSidecar(value: unknown): string {
  const wt = tempDir();
  fs.mkdirSync(tasks(wt), { recursive: true });
  fs.writeFileSync(sidecarAt(wt), typeof value === 'string' ? value : JSON.stringify(value));
  return wt;
}

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

describe('readSidecarFile: <worktree>/.commandmate/tasks/table-<issue>.json, by lstat and a read that does not follow links', () => {
  it('no file → absent', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.mkdirSync(tasks(wt), { recursive: true });
    expect(readSidecarFile(wt, ISSUE)).toEqual({ state: 'absent' });
  });

  it('no .commandmate at all → absent (ENOENT on a component)', async () => {
    const { readSidecarFile } = await tableRead();
    expect(readSidecarFile(tempDir(), ISSUE)).toEqual({ state: 'absent' });
  });

  it('the sidecar contract.mjs writes → read, the value as written', async () => {
    const { readSidecarFile } = await tableRead();
    expect(readSidecarFile(withSidecar(WRITTEN), ISSUE)).toEqual({ state: 'read', value: WRITTEN });
  });

  it('risk, table and item left out (contract.mjs drops a field it was not given) → read (r3.1 P2-4)', async () => {
    const { readSidecarFile } = await tableRead();
    const { risk: _risk, table: _table, item: _item, ...rest } = WRITTEN;
    expect(readSidecarFile(withSidecar(rest), ISSUE).state).toBe('read');
  });

  it('a waiver (risk.none, table null) → read', async () => {
    const { readSidecarFile } = await tableRead();
    expect(readSidecarFile(withSidecar({ ...WRITTEN, risk: { none: '理由' }, table: null }), ISSUE).state).toBe('read');
  });

  const malformed: Array<[string, unknown]> = [
    ['JSON null', 'null'],
    ['a list', '[]'],
    ['an empty object', '{}'],
    ['version 2', { ...WRITTEN, version: 2 }],
    ['no version', { ...WRITTEN, version: undefined }],
    ['another issue', { ...WRITTEN, issue: ISSUE + 1 }],
    ['the issue as a string', { ...WRITTEN, issue: String(ISSUE) }],
    ['a key contract.mjs never writes', { ...WRITTEN, extra: true }],
    ['a key table never has (P3-6)', { ...WRITTEN, table: { ...WRITTEN.table, extra: true } }],
    ['a key table.writers never has (P3-6)', { ...WRITTEN, table: { ...WRITTEN.table, writers: { ...WRITTEN.table.writers, extra: true } } }],
    ['scopeAreas not a list', { ...WRITTEN, scopeAreas: 'data' }],
    ['scopeAreas of another shape', { ...WRITTEN, scopeAreas: [{ area: 'data' }] }],
    ['the shape judgeTable refuses (table: true)', { ...WRITTEN, table: true }],
  ];
  for (const [what, value] of malformed) {
    it(`${what} → malformed (never absent)`, async () => {
      const { readSidecarFile } = await tableRead();
      const result = readSidecarFile(withSidecar(value), ISSUE);
      expect(result.state).toBe('malformed');
      expect((result as { why: string }).why).toMatch(/\S/);
    });
  }

  it('not JSON → unreadable', async () => {
    const { readSidecarFile } = await tableRead();
    expect(readSidecarFile(withSidecar('{ "version": 1, '), ISSUE).state).toBe('unreadable');
  });

  it.skipIf(IS_ROOT)('mode 000 → unreadable (root reads through it: skipped as root)', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = withSidecar(WRITTEN);
    fs.chmodSync(sidecarAt(wt), 0o000);
    locked.push(sidecarAt(wt));
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  it.skipIf(IS_ROOT)('the tasks directory mode 000 → unreadable, never absent (skipped as root)', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = withSidecar(WRITTEN);
    fs.chmodSync(tasks(wt), 0o000);
    locked.push(tasks(wt));
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  it('a dangling link → unreadable, never absent', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.mkdirSync(tasks(wt), { recursive: true });
    fs.symlinkSync('gone.json', sidecarAt(wt));
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  it('a link to a file that reads → unreadable, and the reason says to remove the link before generating again (r3.1 P3)', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.mkdirSync(tasks(wt), { recursive: true });
    fs.writeFileSync(path.join(tasks(wt), 'real.json'), JSON.stringify(WRITTEN));
    fs.symlinkSync('real.json', sidecarAt(wt));
    const result = readSidecarFile(wt, ISSUE);
    expect(result.state).toBe('unreadable');
    expect((result as { why: string }).why).toMatch(/link/);
    expect((result as { why: string }).why).toMatch(/消してから/);
  });

  it('a directory → unreadable', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.mkdirSync(sidecarAt(wt), { recursive: true });
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  it('.commandmate is a file (ENOTDIR) → unreadable', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.writeFileSync(path.join(wt, '.commandmate'), 'not a directory\n');
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  it('.commandmate/tasks is a dangling link → unreadable, not the ENOENT of lstat through it (r3.1 P3-2)', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.mkdirSync(path.join(wt, '.commandmate'));
    fs.symlinkSync('nowhere', tasks(wt));
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  it('.commandmate is a dangling link → unreadable (r3.1 P3-2)', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.symlinkSync('nowhere', path.join(wt, '.commandmate'));
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  it('.commandmate/tasks is a link to a directory that has the sidecar → unreadable', async () => {
    const { readSidecarFile } = await tableRead();
    const wt = tempDir();
    fs.mkdirSync(path.join(wt, 'elsewhere'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'elsewhere', `table-${ISSUE}.json`), JSON.stringify(WRITTEN));
    fs.mkdirSync(path.join(wt, '.commandmate'));
    fs.symlinkSync('../elsewhere', tasks(wt));
    expect(readSidecarFile(wt, ISSUE).state).toBe('unreadable');
  });

  describe('deps.fs: what a tree under a user cannot show', () => {
    it('lstat EACCES → unreadable', async () => {
      const { readSidecarFile } = await tableRead();
      const wt = withSidecar(WRITTEN);
      const injected = { ...fs, lstatSync: (() => { throw errno('EACCES'); }) as unknown as typeof fs.lstatSync };
      expect(readSidecarFile(wt, ISSUE, { fs: injected as typeof fs }).state).toBe('unreadable');
    });

    it('lstat ELOOP → unreadable', async () => {
      const { readSidecarFile } = await tableRead();
      const wt = withSidecar(WRITTEN);
      const injected = { ...fs, lstatSync: (() => { throw errno('ELOOP'); }) as unknown as typeof fs.lstatSync };
      expect(readSidecarFile(wt, ISSUE, { fs: injected as typeof fs }).state).toBe('unreadable');
    });

    it('lstat throws something that is not an Error → unreadable, no exception', async () => {
      const { readSidecarFile } = await tableRead();
      const wt = withSidecar(WRITTEN);
      const injected = { ...fs, lstatSync: (() => { throw 'odd'; }) as unknown as typeof fs.lstatSync };
      expect(readSidecarFile(wt, ISSUE, { fs: injected as typeof fs }).state).toBe('unreadable');
    });

    it('lstat ENOENT → absent (the one way to it from the file system)', async () => {
      const { readSidecarFile } = await tableRead();
      const wt = withSidecar(WRITTEN);
      const injected = { ...fs, lstatSync: (() => { throw errno('ENOENT'); }) as unknown as typeof fs.lstatSync };
      expect(readSidecarFile(wt, ISSUE, { fs: injected as typeof fs })).toEqual({ state: 'absent' });
    });

    it('the open fails (EIO) → unreadable', async () => {
      const { readSidecarFile } = await tableRead();
      const wt = withSidecar(WRITTEN);
      const injected = { ...fs, openSync: (() => { throw errno('EIO'); }) as unknown as typeof fs.openSync };
      expect(readSidecarFile(wt, ISSUE, { fs: injected as typeof fs }).state).toBe('unreadable');
    });

    it('the open says ENOENT after lstat found the file (it went away in between) → unreadable, not absent', async () => {
      const { readSidecarFile } = await tableRead();
      const wt = withSidecar(WRITTEN);
      const injected = { ...fs, openSync: (() => { throw errno('ENOENT'); }) as unknown as typeof fs.openSync };
      expect(readSidecarFile(wt, ISSUE, { fs: injected as typeof fs }).state).toBe('unreadable');
    });
  });
});
