/**
 * table-read.mjs readTableInput (Issue #4664 PR-2b α; r6.5 §1-2, T2) and the judge's code digest
 * (table-seal.mjs judgeDigest; T6, C3).
 *
 * - The input is read once and is one value: `facts` holds every value the judge sees (the marker,
 *   the history with its parents, the root, the changes, the sidecar's state and whole value, the
 *   item, the base's ref and the head) and `tin` is sha256 of its canonical text (written here
 *   independently). Two facts the judge tells apart have two fingerprints (every combination).
 * - Each read is read / absent / unreadable as the header of table-read.mjs says; the history's lines
 *   are checked (OIDs, no OID twice, the chain of first parents) and a parentless row is read (acts
 *   unknown is the judge's). F5: the changes and the root unreadable together name the root.
 * - R-d: on a real repository with a merge, `rev-list --reverse --first-parent --parents` is a chain.
 * - T6・C3: the digest covers the five files; one of them unreadable or one byte changed moves it,
 *   and then sealFor rejects, sealAllows is false and the acceptance of the old version stops step 4.
 *
 * git is a fake (`run`) except in the R-d row, which makes a repository under os.tmpdir(). Every
 * directory is under os.tmpdir() and removed after each test.
 *
 * @vitest-environment node
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { readTableInput, sidecarPath } from '../../../../scripts/orchestrate/table-read.mjs';
import { judgeFacts } from '../../../../scripts/orchestrate/table-judge.mjs';
import { JUDGE, JUDGE_FILES, judgeDigest, sealAllows, sealFor, sealStep4 } from '../../../../scripts/orchestrate/table-seal.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const MARKER = 'scripts/orchestrate/table-gate.json';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OWN = 'e'.repeat(40);
const OWN2 = '7'.repeat(40);
const MERGE = 'f'.repeat(40);
const SIDE = '1'.repeat(40);
const ISSUE = 4664;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-read-4664-')));
  dirs.push(dir);
  return dir;
}

/** The canonical text, written here (not the product's). */
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canon(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

type Answer = { status: number; stdout: string; stderr?: string } | 'throw';
interface Git {
  base?: Answer;
  marker?: Answer;
  root?: Answer;
  changes?: Answer;
  history?: Answer;
}
const ok = (stdout: string): Answer => ({ status: 0, stdout });
const blob = (mode = '100644', type = 'blob', file = MARKER) => ok(`${mode} ${type} ${'9'.repeat(40)}\t${file}\0`);

/** A fake git answering the five reads by their exact spelling; any other call throws. */
function fakeRun(git: Git) {
  const calls: string[][] = [];
  const run = (command: string, args: string[]) => {
    calls.push(args.slice(2));
    if (command !== 'git') throw new Error(`unexpected ${command}`);
    const sub = args.slice(2);
    const pick = (answer: Answer | undefined, fallback: Answer) => {
      const chosen = answer ?? fallback;
      if (chosen === 'throw') throw new Error('spawn failed');
      return { stderr: '', ...chosen };
    };
    if (sub[0] === 'rev-parse' && sub[1] === '--verify' && sub[2] === 'origin/develop^{commit}') return pick(git.base, ok(`${BASE}\n`));
    if (sub[0] === 'ls-tree' && sub[1] === '-z' && sub[3] === '--' && sub[4] === MARKER) {
      if (sub[2] === HEAD) return pick(git.marker, ok(''));
      return pick(git.root, ok(''));
    }
    if (sub.join(' ') === `-c core.quotePath=false diff -z --name-status --no-renames ${BASE}...${HEAD}`) return pick(git.changes, ok(''));
    if (sub.join(' ') === `rev-list --reverse --first-parent --parents ${BASE}..${HEAD}`) return pick(git.history, ok(''));
    throw new Error(`unexpected git ${sub.join(' ')}`);
  };
  return { run, calls };
}

function read(git: Git, worktree = tempDir(), item: string | null = null) {
  const fake = fakeRun(git);
  return { input: readTableInput({ run: fake.run, worktree, base: 'origin/develop', head: HEAD, issue: ISSUE, item }), calls: fake.calls, worktree };
}

const SIDECAR = {
  version: 1,
  issue: ISSUE,
  key: '4664-alpha',
  item: null,
  scopeAreas: [{ area: 'gate', pattern: 'scripts/orchestrate/**' }],
  risk: { areas: ['gate'] },
  table: { test: 'tests/unit/x/t-4664.test.ts', oracle: 'tests/unit/x/t-4664.oracle.ts', writers: null },
};
function writeSidecarFile(worktree: string, value: unknown) {
  const file = sidecarPath(worktree, ISSUE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

describe('readTableInput: one read, one value (T2)', () => {
  it('facts holds every value the judge sees, and tin is sha256 of its canonical text', () => {
    const worktree = tempDir();
    writeSidecarFile(worktree, SIDECAR);
    const { input } = read(
      {
        marker: blob(),
        root: blob('100755'),
        changes: ok(`M\0scripts/orchestrate/x.mjs\0D\0src/a.ts\0`),
        history: ok(`${OWN} ${BASE}\n${MERGE} ${OWN} ${SIDE}\n`),
      },
      worktree
    );
    const facts = {
      item: null,
      baseRef: 'origin/develop',
      head: HEAD,
      marker: 'present',
      history: [
        [OWN, BASE],
        [MERGE, OWN, SIDE],
      ],
      root: 'present',
      changes: [
        { path: 'scripts/orchestrate/x.mjs', status: 'M' },
        { path: 'src/a.ts', status: 'D' },
      ],
      sidecar: { state: 'read', value: SIDECAR },
    };
    expect(input).toEqual({ state: 'read', facts, tin: sha(canon(facts)) });
  });

  it('the history and the root are read whatever the marker says; without an own commit the root is not read (null)', () => {
    const absent = read({ history: ok(`${OWN} ${BASE}\n`) });
    expect(absent.input).toMatchObject({ state: 'read', facts: { marker: 'absent', history: [[OWN, BASE]], root: 'absent' } });
    expect(absent.calls.filter((call) => call[0] === 'ls-tree').map((call) => call[2])).toEqual([HEAD, BASE]);
    const merges = read({ history: ok(`${MERGE} ${BASE} ${SIDE}\n`) });
    expect(merges.input).toMatchObject({ state: 'read', facts: { history: [[MERGE, BASE, SIDE]], root: null } });
    expect(merges.calls.filter((call) => call[0] === 'ls-tree')).toHaveLength(1);
  });

  it('a sidecar with fields left out reads as the one with them null (withNulls), and the item is in facts', () => {
    const worktree = tempDir();
    const { item: _item, ...without } = SIDECAR;
    writeSidecarFile(worktree, { ...without, risk: null, table: null });
    const { input } = read({}, worktree, 'a1');
    expect(input).toMatchObject({ state: 'read', facts: { item: 'a1', sidecar: { state: 'read', value: { ...SIDECAR, item: null, risk: null, table: null } } } });
  });

  it('two facts the judge tells apart have two fingerprints (every combination of the reads below)', () => {
    const markers: Git['marker'][] = [ok(''), blob()];
    const roots: Git['root'][] = [ok(''), blob()];
    const changes: Git['changes'][] = [ok(''), ok(`M\0src/lib/db/x.ts\0`), ok(`D\0${MARKER}\0`)];
    const histories: Git['history'][] = [ok(''), ok(`${OWN} ${BASE}\n`), ok(`${MERGE} ${BASE} ${SIDE}\n`), ok(`${OWN}\n`)];
    const sidecars: unknown[] = [null, SIDECAR, { ...SIDECAR, risk: { none: '理由' }, table: null }];
    const seen: Array<{ tin: string; verdict: string; acts: unknown; kind: string }> = [];
    for (const marker of markers)
      for (const root of roots)
        for (const change of changes)
          for (const history of histories)
            for (const sidecar of sidecars) {
              const worktree = tempDir();
              if (sidecar !== null) writeSidecarFile(worktree, sidecar);
              const { input } = read({ marker, root, changes: change, history }, worktree);
              expect(input.state).toBe('read');
              const read1 = input as unknown as { facts: Parameters<typeof judgeFacts>[0]; tin: string };
              const judged = judgeFacts(read1.facts);
              const kind = sealFor({ issue: ISSUE, item: null, head: HEAD, baseRef: 'origin/develop', input, judge: 'j'.repeat(64) }).write.kind;
              seen.push({ tin: read1.tin, verdict: judged.verdict, acts: judged.acts, kind });
            }
    for (const a of seen) {
      for (const b of seen) {
        if (a.verdict !== b.verdict || a.acts !== b.acts || a.kind !== b.kind) expect(a.tin).not.toBe(b.tin);
      }
    }
    expect(new Set(seen.map((one) => `${one.verdict}/${String(one.acts)}/${one.kind}`)).size).toBeGreaterThan(3);
  });
});

describe('readTableInput: read, absent, unreadable, malformed', () => {
  const unreadableRows: Array<[string, Git, string]> = [
    ['the base does not resolve', { base: { status: 128, stdout: '' } }, 'base-unreadable'],
    ['the base answers no OID', { base: ok('develop\n') }, 'base-unreadable'],
    ['the marker: a link', { marker: blob('120000') }, 'marker-unreadable'],
    ['the marker: a directory', { marker: blob('040000', 'tree') }, 'marker-unreadable'],
    ['the marker: a gitlink', { marker: blob('160000', 'commit') }, 'marker-unreadable'],
    ['the marker: two entries', { marker: ok(`100644 blob ${'9'.repeat(40)}\t${MARKER}\x00100644 blob ${'8'.repeat(40)}\t${MARKER}\0`) }, 'marker-unreadable'],
    ['the marker: another path', { marker: blob('100644', 'blob', 'x.json') }, 'marker-unreadable'],
    ['the marker: exit 128', { marker: { status: 128, stdout: '' } }, 'marker-unreadable'],
    ['the marker: a spawn that throws', { marker: 'throw' }, 'marker-unreadable'],
    ['the changes: a rename status', { changes: ok(`R100\0a\0`) }, 'diff-unreadable'],
    ['the changes: fields that do not pair', { changes: ok(`M\0a\0D\0`) }, 'diff-unreadable'],
    ['the changes: no NUL at the end', { changes: ok(`M\0a`) }, 'diff-unreadable'],
    ['the changes: exit 128', { changes: { status: 128, stdout: '' } }, 'diff-unreadable'],
    ['the history: exit 128', { history: { status: 128, stdout: '' } }, 'own-unreadable'],
    ['the history: a line that is not OIDs', { history: ok(`${OWN} develop\n`) }, 'own-unreadable'],
    ['the history: one OID twice', { history: ok(`${OWN} ${BASE}\n${OWN} ${OWN}\n`) }, 'own-unreadable'],
    ['the history: the chain breaks', { history: ok(`${OWN} ${BASE}\n${OWN2} ${SIDE}\n`) }, 'own-unreadable'],
    ['the history: a parentless row after the first (the chain breaks)', { history: ok(`${OWN} ${BASE}\n${OWN2}\n`) }, 'own-unreadable'],
    ['the root: exit 128 (shallow)', { history: ok(`${OWN} ${BASE}\n`), root: { status: 128, stdout: '' } }, 'root-unreadable'],
    ['F5: the changes and the root unreadable together name the root', { history: ok(`${OWN} ${BASE}\n`), root: { status: 128, stdout: '' }, changes: { status: 128, stdout: '' } }, 'root-unreadable'],
  ];
  for (const [name, git, code] of unreadableRows) {
    it(`${name} → unreadable (${code})`, () => {
      const { input } = read(git);
      expect(input.state).toBe('unreadable');
      expect((input as { why: string }).why.startsWith(`${code}:`)).toBe(true);
    });
  }

  it('a parentless first row (a root commit, a shallow boundary) is read: acts unknown is the judge\'s', () => {
    const { input } = read({ history: ok(`${OWN}\n${OWN2} ${OWN}\n`) });
    expect(input).toMatchObject({ state: 'read', facts: { history: [[OWN], [OWN2, OWN]] } });
  });

  it('the sidecar: a link, a directory, text that is not JSON → unreadable; another shape or issue → malformed', () => {
    const link = tempDir();
    fs.mkdirSync(path.join(link, '.commandmate', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(link, 'real.json'), JSON.stringify(SIDECAR));
    fs.symlinkSync(path.join(link, 'real.json'), sidecarPath(link, ISSUE));
    expect((read({}, link).input as { why: string }).why).toMatch(/^sidecar-unreadable:/);
    const dir = tempDir();
    fs.mkdirSync(sidecarPath(dir, ISSUE), { recursive: true });
    expect((read({}, dir).input as { why: string }).why).toMatch(/^sidecar-unreadable:/);
    const text = tempDir();
    writeSidecarFile(text, '{');
    expect((read({}, text).input as { why: string }).why).toMatch(/^sidecar-unreadable:/);
    for (const shape of [{ ...SIDECAR, extra: 1 }, { ...SIDECAR, issue: 1 }, { ...SIDECAR, risk: { areas: ['nowhere'] } }, []]) {
      const wt = tempDir();
      writeSidecarFile(wt, shape);
      expect(read({}, wt).input.state).toBe('malformed');
    }
  });
});

describe('R-d: rev-list --reverse --first-parent --parents is a chain on a history with a merge (real git)', () => {
  it('a branch with a merge of the base: each row\'s first parent is the row before', () => {
    const repo = tempDir();
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'develop');
    fs.writeFileSync(path.join(repo, 'a'), '1');
    git('add', 'a');
    git('commit', '-q', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(repo, 'b'), '1');
    git('add', 'b');
    git('commit', '-q', '-m', 'own');
    git('checkout', '-q', 'develop');
    fs.writeFileSync(path.join(repo, 'c'), '1');
    git('add', 'c');
    git('commit', '-q', '-m', 'develop moves');
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-edit', 'develop');
    fs.writeFileSync(path.join(repo, 'd'), '1');
    git('add', 'd');
    git('commit', '-q', '-m', 'after the merge');
    const head = git('rev-parse', 'HEAD');
    const rows = git('rev-list', '--reverse', '--first-parent', '--parents', `${base}..${head}`).split('\n').map((line) => line.split(' '));
    expect(rows.map((row) => row.length)).toEqual([2, 3, 2]);
    for (let i = 1; i < rows.length; i++) expect(rows[i][1]).toBe(rows[i - 1][0]);
    const input = readTableInput({ worktree: repo, base: 'develop~1', head, issue: ISSUE }) as unknown as { state: string; facts: { history: string[][] } };
    expect(input.state).toBe('read');
    expect(input.facts.history.map((row) => row.length)).toEqual([2, 3, 2]);
  });
});

describe('T6・C3: the digest of the judging code', () => {
  const real = (name: string) => fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate', name));
  const seal = (text: string | null) => (text === null ? { state: 'absent' as const } : { state: 'read' as const, bytes: Buffer.from(text, 'utf8') });
  const facts = {
    item: null,
    baseRef: 'origin/develop',
    head: HEAD,
    marker: 'present',
    history: [[OWN, BASE]],
    root: 'absent',
    changes: [{ path: 'docs/x.md', status: 'M' }],
    sidecar: { state: 'absent', value: null },
  };
  const input = { state: 'read', facts, tin: 'c'.repeat(64) };
  const args = { issue: ISSUE, item: null, head: HEAD, baseRef: 'origin/develop', input };

  it('control: the same version reads the module\'s JUDGE, and the five files are named', () => {
    expect(JUDGE_FILES).toEqual(['table-judge.mjs', 'table-read.mjs', 'table-shape.mjs', 'table-seal.mjs', 'glob-path.mjs']);
    expect(judgeDigest(real)).toBe(JUDGE);
    expect(JUDGE).toMatch(/^[0-9a-f]{64}$/);
    const accepted = sealFor({ ...args, judge: JUDGE });
    expect(accepted.write.kind).toBe('accept');
    expect(sealAllows(accepted, seal(accepted.write.bytes))).toBe(true);
    expect(sealStep4({ ...args, judge: JUDGE, seal: seal(accepted.write.bytes), tableFail: false })).toBe('run');
  });

  for (const name of ['table-judge.mjs', 'table-read.mjs', 'table-shape.mjs', 'table-seal.mjs', 'glob-path.mjs']) {
    it(`${name} unreadable → no digest: sealFor rejects, sealAllows is false, no seal is the acceptance (C3)`, () => {
      const judge = judgeDigest((file: string) => {
        if (file === name) throw new Error('EACCES');
        return real(file);
      });
      expect(judge).toBeNull();
      const sealed = sealFor({ ...args, judge });
      expect(sealed.write.kind).toBe('reject');
      const accepted = sealFor({ ...args, judge: JUDGE }).write.bytes;
      expect(sealAllows(sealed, seal(accepted))).toBe(false);
      expect(sealStep4({ ...args, judge, seal: seal(accepted), tableFail: false })).toBe('stop');
    });

    it(`${name} one byte changed → another digest: the acceptance of the old version stops (T6)`, () => {
      const judge = judgeDigest((file: string) => {
        const bytes = Buffer.from(real(file));
        if (file === name) bytes[0] ^= 1;
        return bytes;
      });
      expect(judge).toMatch(/^[0-9a-f]{64}$/);
      expect(judge).not.toBe(JUDGE);
      const old = sealFor({ ...args, judge: JUDGE }).write.bytes;
      const now = sealFor({ ...args, judge });
      expect(sealAllows(now, seal(old))).toBe(false);
      expect(sealStep4({ ...args, judge, seal: seal(old), tableFail: false })).toBe('stop');
    });
  }
});

describe('C10 (#4664 PR-2b β, K1): a base OID given by the caller', () => {
  const git: Git = { marker: blob(), changes: ok(`M\0scripts/orchestrate/x.mjs\0`), history: ok(`${OWN} ${BASE}\n`) };
  const withOid = (baseOid: string) => {
    const fake = fakeRun(git);
    const input = readTableInput({ run: fake.run, worktree: tempDir(), base: 'origin/develop', baseOid, head: HEAD, issue: ISSUE } as Parameters<typeof readTableInput>[0]);
    return { input, calls: fake.calls };
  };

  it('the base is not read (no rev-parse), and the same OID gives the same facts and tin as without it', () => {
    const given = withOid(BASE);
    const without = read(git);
    expect(given.calls.filter((args) => args[0] === 'rev-parse')).toEqual([]);
    expect(without.calls.filter((args) => args[0] === 'rev-parse')).toEqual([['rev-parse', '--verify', 'origin/develop^{commit}']]);
    expect(given.input).toEqual(without.input);
  });

  it('an OID that is not one → base-unreadable, nothing else read', () => {
    const given = withOid('refs/heads/develop');
    expect((given.input as { state: string }).state).toBe('unreadable');
    expect((given.input as { why: string }).why).toMatch(/^base-unreadable: /);
    expect(given.calls).toEqual([]);
  });
});

describe('C10 (the base read, no baseOid): a base that does not resolve is unreadable, not a throw', () => {
  it('git rev-parse of the base fails → base-unreadable', () => {
    let state: string;
    try {
      state = (read({ base: { status: 128, stdout: '', stderr: 'fatal: Needed a single revision' } }).input as { state: string }).state;
    } catch (error) {
      state = `threw ${String(error)}`;
    }
    expect(state).toBe('unreadable');
  });
});
