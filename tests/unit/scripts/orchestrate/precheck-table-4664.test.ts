/**
 * precheck.mjs judges the table contract (Issue #4664 PR-2b, design-4664-pr2.md r2 §3-5, §4-3 M1〜M9,
 * M16, M17).
 *
 * The step `table` is added after every other step only when the branch is judged (the marker in
 * HEAD and at the branch's root, a change in the five areas or a declaration in the sidecar):
 * `STEPS` and `OPTIONAL_STEPS` do not change. The note gets `table=ok|fail` then, and a waiver adds
 * `table-waiver=<sha256 of the reason, 12>` — a word `parseNote` does not read as a step. The
 * options token ends `,table:<sidecarHash>` whenever the worktree has a sidecar, so precheck's own
 * reuse (R1) runs again when the sidecar changed. `deps.table === false` (merge-train) judges nothing
 * and writes no `table` anywhere.
 *
 * M1 replays the harness of precheck.test.ts (`/wt`, no marker, the default change is a gate file):
 * the git calls, the checks and the note are the literal ones of develop before PR-2b. The other rows
 * run precheck's `main` on a real repository under os.tmpdir() (git is real, the checks — node, npx —
 * are a fake that passes). Every directory is removed after each test.
 *
 * @vitest-environment node
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { STEPS, main, parseNote } from '../../../../scripts/orchestrate/precheck.mjs';
import * as precheckModule from '../../../../scripts/orchestrate/precheck.mjs';
import { TABLE_GATE_MARKER, sidecarHash } from '../../../../scripts/orchestrate/table-contract.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
const ISSUE = 4664;
const TEST = 'tests/unit/x/t-4664.test.ts';
const ORACLE = 'tests/unit/x/t-4664.oracle.ts';
const DATA = 'src/lib/db/x.ts';
const MARKER_TEXT = '{ "version": 1, "since": "#4664 PR-2b" }\n';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-precheck-table-4664-'));
  dirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------- M1

describe('M1 (I1, I4): the harness of precheck.test.ts — nothing of develop moves', () => {
  const HEAD = 'a'.repeat(40);
  /**
   * The git calls develop (a627fa429, before PR-2b) makes for this harness, in order — and, after its
   * two diffs, the two reads of the table's read layer (r3 §1: the marker by ls-tree, the changes by
   * `diff -z --name-status`). table-change: r3 reads the marker by git, not by the working tree, so
   * the calls of a branch without the marker gain those two (r2 read nothing); the checks, the note
   * and the exit stay develop's (I1).
   */
  // table-change: r4.2 §1 — HEAD and the base are resolved once (`rev-parse --verify <rev>^{commit}`) and the
  // table's reads name those OIDs (this fake answers every rev-parse with HEAD, so the base's OID is HEAD's too).
  const DEVELOP_GIT_CALLS = [
    ['-C', '/wt', 'rev-parse', '--verify', 'HEAD^{commit}'],
    ['-C', '/wt', 'rev-parse', '--verify', 'origin/develop^{commit}'],
    ['-C', '/wt', 'status', '--porcelain', '-z'],
    ['-C', '/wt', 'diff', '--name-only', '--no-renames', '--diff-filter=ACMR', 'origin/develop...HEAD'],
    ['-C', '/wt', 'diff', '--name-only', '--no-renames', '--diff-filter=D', 'origin/develop...HEAD'],
    ['-C', '/wt', 'ls-tree', '-z', HEAD, '--', 'scripts/orchestrate/table-gate.json'],
    ['-C', '/wt', '-c', 'core.quotePath=false', 'diff', '-z', '--name-status', '--no-renames', `${HEAD}...${HEAD}`],
    ['-C', '/wt', 'log', '--first-parent', '--format=%H %P', '-n', '50', HEAD],
    ['-C', '/wt', 'diff-tree', '--no-commit-id', '--name-only', '-r', HEAD],
    ['-C', '/wt', 'diff', '--unified=0', '--no-color', 'origin/develop...HEAD', '--', 'tests'],
  ];
  const DEVELOP_NOTE_HEAD =
    'changelog=ok removed-tests=ok eslint=ok lint-sh=skip suppressions=skip tsc=ok related=ok tests=ok ' +
    'opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false key=3477:3477:precheck-aaaaaaa:a1 env=';

  it('the git calls, the checks, the note and the exit are develop\'s (a gate file changed, no marker in /wt)', () => {
    const tmp = tempDir();
    const runDir = path.join(tmp, 'runs');
    const calls: string[][] = [];
    const changed = ['scripts/orchestrate/precheck.mjs', 'tests/unit/scripts/orchestrate/precheck.test.ts'];
    const run = (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (command === 'git') {
        const sub = args.slice(2);
        // The read layer (r3): no marker in HEAD (ls-tree lists nothing), the changes as NUL pairs.
        if (sub[0] === 'ls-tree') return { status: 0, stdout: '', stderr: '' };
        if (sub.includes('-z') && sub.includes('--name-status')) return { status: 0, stdout: changed.map((file) => `M\0${file}\0`).join(''), stderr: '' };
        if (sub[0] === 'rev-parse') return { status: 0, stdout: `${HEAD}\n`, stderr: '' };
        if (sub[0] === 'status') return { status: 0, stdout: '', stderr: '' };
        if (sub.includes('--diff-filter=ACMR')) return { status: 0, stdout: changed.join('\n'), stderr: '' };
        if (sub.includes('--diff-filter=D')) return { status: 0, stdout: '', stderr: '' };
        if (sub.includes('--unified=0')) return { status: 0, stdout: '', stderr: '' };
        if (sub[0] === 'log' && sub.includes('--first-parent')) return { status: 0, stdout: `${HEAD} ${'f'.repeat(40)}\n`, stderr: '' };
        if (sub[0] === 'diff-tree') return { status: 0, stdout: `${changed[0]}\n`, stderr: '' };
        throw new Error(`unexpected git ${sub.join(' ')}`);
      }
      return { status: 0, stdout: 'x\n', stderr: '' };
    };
    const code = main(['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', '/wt'], {
      run,
      findTestsNaming: () => [],
      estimateRelatedTests: () => 0,
      now: () => new Date(Date.UTC(2026, 9, 9, 2, 0)),
      log: () => {},
      error: () => {},
      home: tmp,
    });
    expect(code).toBe(0);
    expect(calls.filter((c) => c[0] === 'git').map((c) => c.slice(1))).toEqual(DEVELOP_GIT_CALLS);
    expect(calls.filter((c) => c[0] !== 'git').map((c) => c.slice(0, 3).join(' '))).toEqual([
      'node scripts/changelog-fragments.mjs check',
      'npx eslint scripts/orchestrate/precheck.mjs',
      'npx tsc --noEmit',
      'npx vitest related',
      'npx vitest run',
    ]);
    const [record] = readRecords(runDir, '3477').records;
    expect(record.note.startsWith(DEVELOP_NOTE_HEAD)).toBe(true);
    expect(record.note).toMatch(/ env=[0-9a-f]{12}$/);
  });
});

// ---------------------------------------------------------------------------------------- a real repository

function git(cwd: string, ...args: string[]): string {
  const out = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
  return out.stdout.trim();
}

function commit(repo: string, files: Record<string, string>, message: string) {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', message);
}

const TABLE_FILES = {
  [TEST]: [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    "import { oracle } from './t-4664.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle, run: () => 0 });",
    '',
  ].join('\n'),
  [ORACLE]: 'export const oracle = () => 1;\n',
};

/** develop (with or without the marker; git ignores the sidecar as the repository does) and `feature`. */
function repoFrom({ marker }: { marker: boolean }): string {
  const repo = tempDir();
  git(repo, 'init', '-q', '-b', 'develop');
  commit(repo, { '.gitignore': '/.commandmate/tasks/*\n', 'README.md': 'base\n', ...(marker ? { [TABLE_GATE_MARKER]: MARKER_TEXT } : {}) }, 'base');
  git(repo, 'checkout', '-q', '-b', 'feature');
  return repo;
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
const WAIVER_REASON = 'DB の行の形は変えない。読みの順だけ';
const WAIVED = { ...DECLARED, risk: { none: WAIVER_REASON }, table: null };

function sidecar(repo: string, value: Record<string, unknown> | string) {
  const file = path.join(repo, '.commandmate', 'tasks', `table-${ISSUE}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

/** The table alone first, then the change: the branch R4 judges ok. */
function tableFirst(): string {
  const repo = repoFrom({ marker: true });
  commit(repo, TABLE_FILES, 'test: the table first');
  commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: the change');
  sidecar(repo, DECLARED);
  return repo;
}

interface Precheck {
  code: number;
  checks: string[];
  out: string;
  err: string;
  note: string;
  runDir: string;
}

/** precheck's main on `repo`: git real, every check a pass. The run directory is kept per repository. */
function precheck(repo: string, extra: string[] = [], deps: Record<string, unknown> = {}): Precheck {
  const runDir = path.join(repo, '..', `${path.basename(repo)}-runs`);
  if (!dirs.includes(runDir)) dirs.push(runDir);
  const home = path.join(repo, '..', `${path.basename(repo)}-home`);
  if (!dirs.includes(home)) dirs.push(home);
  fs.mkdirSync(home, { recursive: true });
  const checks: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const run = (command: string, args: string[], opts: { cwd?: string } = {}) => {
    if (command === 'git') {
      const r = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
      return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    }
    checks.push(`${command} ${args.slice(0, 2).join(' ')}`);
    return { status: 0, stdout: `${command} ok\n`, stderr: '' };
  };
  const code = main(['--run-dir', runDir, '--issues', String(ISSUE), '--issue', String(ISSUE), '--worktree', repo, '--base', 'develop', ...extra], {
    run,
    findTestsNaming: () => [],
    estimateRelatedTests: () => 0,
    now: () => new Date(Date.UTC(2026, 11, 2, 3, 0)),
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
    home,
    ...deps,
  });
  const records = fs.existsSync(runDir) ? readRecords(runDir, String(ISSUE)).records : [];
  return { code, checks, out: out.join('\n'), err: err.join('\n'), note: records.at(-1)?.note ?? '', runDir };
}

const stepsOf = (note: string) => Object.keys(parseNote(note));
const optsOf = (note: string) => note.split(/\s+/).find((part) => part.startsWith('opts=')) ?? '';
const logOf = (runDir: string) =>
  fs
    .readdirSync(runDir)
    .filter((name) => name.startsWith('precheck-') && name.endsWith('.log'))
    .sort()
    .map((name) => fs.readFileSync(path.join(runDir, name), 'utf8'))
    .join('\n');

describe('not judged: the steps, the note and the exit of today (I1, I4)', () => {
  it('I1: the marker at the root, a change in no area, no sidecar — no table step, no table in the note', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { 'docs/x.md': 'x\n' }, 'docs: x');
    const r = precheck(repo);
    expect(r.code, r.err).toBe(0);
    expect(stepsOf(r.note)).toEqual([...STEPS]);
    expect(r.note).not.toMatch(/table/);
  });

  it('I4: no marker at the root, a data change, no sidecar — no table step (today)', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    const r = precheck(repo);
    expect(r.code, r.err).toBe(0);
    expect(stepsOf(r.note)).toEqual([...STEPS]);
    expect(r.note).not.toMatch(/table/);
  });

  it('M5: an ok record of the same HEAD, no sidecar then and now, no marker — reused as today', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    expect(precheck(repo).code).toBe(0);
    const again = precheck(repo);
    expect(again.code).toBe(0);
    expect(again.checks).toEqual([]);
    expect(again.out).toMatch(/reused: ok at /);
  });
});

describe('judged: the step table (M2〜M4, M9)', () => {
  it('M2 (I3): the marker at the root, a data change, no sidecar — table=fail, exit 1, the reason under ## table in the log', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    const r = precheck(repo);
    expect(r.code).toBe(1);
    expect(parseNote(r.note).table).toBe('fail');
    expect(stepsOf(r.note)).toEqual([...STEPS, 'table']);
    const log = logOf(r.runDir);
    expect(log).toMatch(/\n## table/);
    expect(log.slice(log.indexOf('## table'))).toContain(DATA);
  });

  it('M3: the table first, then the change — table=ok, the options end with ,table:<sidecar hash>, exit 0', () => {
    const r = precheck(tableFirst());
    expect(r.code, r.err).toBe(0);
    expect(parseNote(r.note).table).toBe('ok');
    expect(stepsOf(r.note)).toEqual([...STEPS, 'table']);
    // table-change: r4 Q2 — the fingerprint of the table's input (`,tin:<sha256>`) follows the sidecar's hash.
    expect(optsOf(r.note)).toMatch(
      new RegExp(`^opts=base:develop,kind:-,metrics:false,allow-removed:false,build:false,table:${sidecarHash(DECLARED)},tin:[0-9a-f]{64}$`)
    );
  });

  it('M3: the table step runs nothing (no command beyond the checks of today)', () => {
    const repo = tableFirst();
    const r = precheck(repo);
    expect(r.checks.every((check) => /^(node scripts\/changelog-fragments\.mjs|npx eslint|npx tsc|npx vitest)/.test(check))).toBe(true);
  });

  it('M3 (I6, P3-4): the table step adds no command — the checks equal those of the same branch with table: false', () => {
    const judged = precheck(tableFirst());
    const unjudged = precheck(tableFirst(), [], { table: false });
    expect(parseNote(judged.note).table).toBe('ok');
    expect(judged.checks).toEqual(unjudged.checks);
  });

  it('M4: a waiver — table=ok and table-waiver=<12 hex of the reason>, which parseNote does not read as a step', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    sidecar(repo, WAIVED);
    const r = precheck(repo);
    expect(r.code, r.err).toBe(0);
    const waiver = createHash('sha256').update(WAIVER_REASON).digest('hex').slice(0, 12);
    expect(r.note).toContain(`table=ok table-waiver=${waiver}`);
    expect(parseNote(r.note)).toMatchObject({ table: 'ok' });
    expect(parseNote(r.note)).not.toHaveProperty('table-waiver');
    // table-change: r4 Q2 — `,tin:<sha256>` follows the sidecar's hash.
    expect(optsOf(r.note)).toMatch(new RegExp(`,table:${sidecarHash(WAIVED)},tin:[0-9a-f]{64}$`));
  });

  it('M9: --heavy-to-ci judges the table as always (table=ok, not ci)', () => {
    const r = precheck(tableFirst(), ['--heavy-to-ci']);
    expect(r.code, r.err).toBe(0);
    expect(parseNote(r.note).table).toBe('ok');
  });

  it('F4: a sidecar that is not JSON on a judged branch — table=fail and a record, never the bare exception', () => {
    const repo = tableFirst();
    sidecar(repo, '{ "version": 1, ');
    const r = precheck(repo);
    expect(r.code).toBe(1);
    expect(parseNote(r.note).table).toBe('fail');
  });
});

describe('the reuse of precheck\'s own record (R1, I9: M6〜M8)', () => {
  it('M6: an ok record taken with no sidecar, and now a sidecar — not reused', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    expect(precheck(repo).code).toBe(0);
    sidecar(repo, DECLARED);
    const again = precheck(repo);
    expect(again.out).not.toMatch(/reused: ok at /);
    expect(again.checks.length).toBeGreaterThan(0);
    // table-change: r4 Q2 — `,tin:<sha256>` follows the sidecar's hash.
    expect(optsOf(again.note)).toMatch(new RegExp(`,table:${sidecarHash(DECLARED)},tin:[0-9a-f]{64}$`));
  });

  // table-change: r4 Q2 — r3's 'M7: only the sidecar's key changed (a re-instruction r2 → r3) — reused' is replaced:
  // the fingerprint holds the sha256 of the whole sidecar (r4.2 §2), so a key that changed is another input.
  it('M7 (r4 Q2): only the sidecar\'s key changed — not reused, the fingerprint is another', () => {
    const repo = tableFirst();
    const first = precheck(repo);
    expect(first.code).toBe(0);
    sidecar(repo, { ...DECLARED, key: '4664-x-r3' });
    const again = precheck(repo);
    expect(again.code, again.err).toBe(0);
    expect(again.out).not.toMatch(/reused: ok at /);
    expect(again.out).toMatch(/was taken on another fingerprint of the table input \(tin\)/);
    const tinOf = (note: string) => /,tin:([0-9a-f]{64})/.exec(optsOf(note))?.[1];
    expect(tinOf(again.note)).toBeDefined();
    expect(tinOf(again.note)).not.toBe(tinOf(first.note));
  });

  it('M8: the sidecar\'s risk changed — not reused, judged again', () => {
    const repo = tableFirst();
    expect(precheck(repo).code).toBe(0);
    const changed = { ...DECLARED, risk: { areas: ['data', 'gate'] } };
    sidecar(repo, changed);
    const again = precheck(repo);
    expect(again.out).not.toMatch(/reused: ok at /);
    expect(again.code, again.err).toBe(0);
    // table-change: r4 Q2 — `,tin:<sha256>` follows the sidecar's hash.
    expect(optsOf(again.note)).toMatch(new RegExp(`,table:${sidecarHash(changed)},tin:[0-9a-f]{64}$`));
  });
});

describe('M16: the train does not judge the table (deps.table === false)', () => {
  it('positive control: the branch precheck fails on its own (marker, data change, no sidecar)', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    expect(precheck(repo).code).toBe(1);
  });

  it('with table: false — no table step, no table in the note nor the options, exit 0', () => {
    const repo = repoFrom({ marker: true });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    sidecar(repo, DECLARED);
    const r = precheck(repo, [], { table: false });
    expect(r.code, r.err).toBe(0);
    expect(stepsOf(r.note)).toEqual([...STEPS]);
    expect(r.note).not.toMatch(/table/);
  });
});

describe('M17: the entry warns from a stale checkout, as contract.mjs does', () => {
  it('precheck.mjs\'s entry prints staleCheckoutWarning with tool precheck.mjs', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate/precheck.mjs'), 'utf8');
    const entry = source.slice(source.lastIndexOf('const isMain'));
    expect(entry).toMatch(/staleCheckoutWarning\([^)]*tool: 'precheck\.mjs'/);
  });

  it('P3-1 (M18): the warning reaches stderr — warnStaleCheckout hands staleCheckoutWarning\'s line to error, and the entry calls it', () => {
    const warn = (precheckModule as Record<string, unknown>).warnStaleCheckout as
      | ((here: string, deps: { stale: (dir: string, opts: { tool: string }) => string | null; error: (line: string) => void }) => void)
      | undefined;
    expect(typeof warn).toBe('function');
    const printed: string[] = [];
    warn!('/here', { stale: (dir, opts) => `stale ${dir} ${opts.tool}`, error: (line) => printed.push(line) });
    expect(printed).toEqual(['stale /here precheck.mjs']);
    const quiet: string[] = [];
    warn!('/here', { stale: () => null, error: (line) => quiet.push(line) });
    expect(quiet).toEqual([]);
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate/precheck.mjs'), 'utf8');
    expect(source.slice(source.lastIndexOf('const isMain'))).toMatch(/warnStaleCheckout\(HERE/);
  });
});

// ---------------------------------------------------------------------------------------- r3

describe('r3 (human decision 12-02 (b)): the read layer at precheck\'s table step', () => {
  it('P2-5 (I1, a2 P3-1): no marker, real git, no sidecar — the steps, the options, the note and the exit of table: false (develop\'s)', () => {
    const repo = repoFrom({ marker: false });
    commit(repo, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    const judged = precheck(repo);
    const twin = repoFrom({ marker: false });
    commit(twin, { [DATA]: 'export const x = 1;\n' }, 'feat: data');
    const unjudged = precheck(twin, [], { table: false });
    expect(judged.code).toBe(unjudged.code);
    expect(stepsOf(judged.note)).toEqual(stepsOf(unjudged.note));
    expect(optsOf(judged.note)).toBe(optsOf(unjudged.note));
    const withoutKeys = (note: string) => note.replace(/ key=\S+/, '').replace(/ env=\S+/, '');
    expect(withoutKeys(judged.note)).toBe(withoutKeys(unjudged.note));
    expect(judged.checks).toEqual(unjudged.checks);
  });

  it('§2.6: a note of the table check that is ng goes to the log under ## table notes, never to the record\'s note, and does not fail', () => {
    const repo = tableFirst();
    commit(repo, { [ORACLE]: 'export const oracle = () => 2;\n' }, 'fix: the expectation, no trailer');
    const r = precheck(repo);
    expect(r.code, r.err).toBe(0);
    expect(parseNote(r.note).table).toBe('ok');
    expect(r.note).not.toMatch(/notes|table-change|\bng\b|unknown/);
    const log = logOf(r.runDir);
    expect(log).toMatch(/\n## table notes/);
    expect(log.slice(log.indexOf('## table notes'))).toMatch(/table-change.*\bng\b/);
  });

  it('§2.6 (#29): a note that cannot be read is unknown in the log, never ok', () => {
    const repo = tableFirst();
    commit(repo, { [ORACLE]: 'export const oracle = () => 2;\n' }, 'fix: the expectation, no trailer');
    const logFails = (command: string, args: string[], opts: { cwd?: string } = {}) => {
      if (command === 'git' && args.includes('log') && args.includes('--no-merges') && args.includes('--format=%H')) {
        return { status: 128, stdout: '', stderr: 'fatal: injected' };
      }
      if (command === 'git') {
        const out = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
        return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
      }
      return { status: 0, stdout: `${command} ok\n`, stderr: '' };
    };
    const r = precheck(repo, [], { run: logFails });
    expect(r.code, r.err).toBe(0);
    expect(parseNote(r.note).table).toBe('ok');
    const notes = logOf(r.runDir).split('## table notes')[1] ?? '';
    expect(notes).toMatch(/table-change.*\bunknown\b/);
    expect(notes).not.toMatch(/table-change.*\bok\b/);
  });

  it('P3-3: a sidecar of another shape on a judged branch — table=fail, the options end ,table:malformed', () => {
    const repo = tableFirst();
    sidecar(repo, 'null');
    const r = precheck(repo);
    expect(r.code).toBe(1);
    expect(parseNote(r.note).table).toBe('fail');
    expect(optsOf(r.note).endsWith(',table:malformed')).toBe(true);
  });

  it('§3 R1 (#24): an ok record of HEAD, then the root cannot be read — exit 1, table=fail recorded, not reused', () => {
    const repo = tableFirst();
    expect(precheck(repo).code).toBe(0);
    const rootFails = (command: string, args: string[], opts: { cwd?: string } = {}) => {
      if (command === 'git' && args.includes('ls-tree') && args.some((arg) => arg.endsWith('^'))) return { status: 128, stdout: '', stderr: 'fatal: shallow' };
      if (command === 'git') {
        const out = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
        return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
      }
      return { status: 0, stdout: `${command} ok\n`, stderr: '' };
    };
    const again = precheck(repo, [], { run: rootFails });
    expect(again.out).not.toMatch(/reused: ok at /);
    expect(again.code).toBe(1);
    expect(parseNote(again.note).table).toBe('fail');
  });
});
