/**
 * table-contract.mjs: the table contract of the five high-risk areas and its one judge
 * (Issue #4664 PR-2a).
 *
 * `judgeTable` is pure: the branch is handed to it as data (`changed`, `deleted`, `item`, the
 * sidecar) and as readers (`readFile` = the working tree, which precheck keeps clean, so HEAD;
 * `listFiles` = the tracked files; `importsOf` = the value imports of a file; `git`). The tables
 * below hold it to table-contract-4664.oracle.ts, which imports nothing from the product.
 *
 * - Table A (design §4-1 J1〜J13, J20): changed files × the marker in HEAD / at the root × what the
 *   sidecar declares × `--item`. Whether the branch is judged at all, and whether it declared.
 * - Table B (J13〜J19 and the (i) rows of §3-3): the table check on a branch that declared
 *   `risk: [data]` — the test file, the first commit, later commits on the oracle's closure, and
 *   `writers`.
 *
 * The git the judge sees is a model of a small history (`fakeGit`). It answers only the calls
 * listed there, spelled exactly; any other call throws, so a judge that reads git in another way
 * fails here rather than passing on a guess. In 2a nothing calls the judge (the marker file does
 * not exist and precheck is not wired: PR-2b), which the last block pins: the marker is absent,
 * no file under scripts/, src/ or bin/ but table-contract.mjs names `judgeTable`, and only
 * contract.mjs imports table-contract.mjs (PR-2b widens the last two when it wires precheck).
 *
 * AREA_PATHS is held glob by glob to AREA_PATH_ROWS of the oracle (written by hand): each glob's
 * own path lands in the expected areas, only that glob of its area reaches it, and the oracle has
 * as many rows as AREA_PATHS has globs.
 *
 * Every directory is under os.tmpdir() and removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  AREA_PATHS,
  RISK_AREAS,
  TABLE_GATE_MARKER,
  areasOf,
  importClosure,
  judgeTable,
  readSidecar,
  removeSidecar,
  requireReason,
  sidecarHash,
  sidecarPath,
  writeSidecar,
} from '../../../../scripts/orchestrate/table-contract.mjs';
import { matchesPath } from '../../../../scripts/orchestrate/glob-path.mjs';
import { ScopeMatcher } from '@/lib/verification/scope-gate-glob';
import {
  type Changed,
  type Decl,
  type FirstCommit,
  type Item,
  type Later,
  type Marker,
  type TableObservation,
  type TestFile,
  type Writers,
  AREA_PATH_ROWS,
  applicabilityOracle,
  tableCheckOracle,
} from './table-contract-4664.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const BASE = 'origin/develop';
const TEST = 'tests/unit/x/t-4664.test.ts';
const ORACLE = 'tests/unit/x/t-4664.oracle.ts';
const HELPER = 'tests/unit/x/rows.ts';
const DATA_FILE = 'src/lib/db/x.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-contract-4664-'));
  dirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// The model of the branch
// ---------------------------------------------------------------------------

interface Commit {
  sha: string;
  /** 1 for an ordinary commit, 2 for a merge. */
  parents: 1 | 2;
  files: string[];
  body: string;
  /** For a merge: the blob of a file at M, M^1 and M^2 (a file not listed is the same in all three). */
  blobs?: Record<string, [string, string, string]>;
}

interface Branch {
  /** First-parent order, oldest first. */
  commits: Commit[];
  rootMarker: boolean;
}

/**
 * The git calls a judge may make, spelled exactly:
 *
 *   rev-list --reverse --first-parent --no-merges <base>..HEAD      the branch's own commits
 *   cat-file -e <first>^:<marker>                                    the marker at the root
 *   diff-tree --no-commit-id --name-only -r <first>                  the first commit's files
 *   log --first-parent --no-merges --format=%H <first>..HEAD -- <p…> later commits on the closure
 *   log -1 --format=%B <sha>                                         a commit's body
 *   rev-list --first-parent --merges <first>..HEAD                   the merges after the first
 *   rev-parse --verify --quiet <rev>:<file>                          a blob, rev = M | M^1 | M^2
 *
 * A failing git call throws (as `execFileSync` does).
 */
function fakeGit(branch: Branch) {
  const calls: string[][] = [];
  const ordinary = branch.commits.filter((commit) => commit.parents === 1);
  const first = ordinary[0];
  const after = (sha: string) => branch.commits.slice(branch.commits.findIndex((commit) => commit.sha === sha) + 1);
  const same = (args: string[], expected: string[]) => args.length === expected.length && args.every((a, i) => a === expected[i]);
  const git = (args: string[]): string => {
    calls.push(args);
    if (same(args, ['rev-list', '--reverse', '--first-parent', '--no-merges', `${BASE}..HEAD`])) {
      return ordinary.map((commit) => `${commit.sha}\n`).join('');
    }
    if (same(args, ['cat-file', '-e', `${first.sha}^:${TABLE_GATE_MARKER}`])) {
      if (branch.rootMarker) return '';
      throw new Error(`fatal: path '${TABLE_GATE_MARKER}' does not exist in '${first.sha}^'`);
    }
    if (same(args, ['diff-tree', '--no-commit-id', '--name-only', '-r', first.sha])) {
      return first.files.map((file) => `${file}\n`).join('');
    }
    if (same(args.slice(0, 6), ['log', '--first-parent', '--no-merges', '--format=%H', `${first.sha}..HEAD`, '--'])) {
      const paths = args.slice(6);
      return after(first.sha)
        .filter((commit) => commit.parents === 1 && commit.files.some((file) => paths.includes(file)))
        .reverse()
        .map((commit) => `${commit.sha}\n`)
        .join('');
    }
    if (args.length === 4 && same(args.slice(0, 3), ['log', '-1', '--format=%B'])) {
      const commit = branch.commits.find((c) => c.sha === args[3]);
      if (!commit) throw new Error(`fatal: bad object ${args[3]}`);
      return `${commit.body}\n`;
    }
    if (same(args, ['rev-list', '--first-parent', '--merges', `${first.sha}..HEAD`])) {
      return after(first.sha)
        .filter((commit) => commit.parents === 2)
        .map((commit) => `${commit.sha}\n`)
        .join('');
    }
    if (args.length === 4 && same(args.slice(0, 3), ['rev-parse', '--verify', '--quiet'])) {
      const match = /^([0-9a-f]+)(\^[12])?:(.+)$/.exec(args[3]);
      const merge = match && branch.commits.find((c) => c.sha === match[1] && c.parents === 2);
      if (!match || !merge) throw new Error(`fake git: rev-parse of ${args[3]} is not modelled`);
      const blobs = merge.blobs?.[match[3]] ?? ['same', 'same', 'same'];
      return `${blobs[match[2] === '^1' ? 1 : match[2] === '^2' ? 2 : 0]}\n`;
    }
    throw new Error(`fake git: unexpected call: git ${args.join(' ')}`);
  };
  return { git, calls };
}

const TEST_TEXT: Record<TestFile, string | null> = {
  ok: [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    "import { oracle } from './t-4664.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle, run: () => 0 });",
  ].join('\n'),
  absent: null,
  'no-mouth': ["import { oracle } from './t-4664.oracle';", "it('t', () => expect(oracle({})).toBe(0));"].join('\n'),
  'no-oracle-import': [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    "import { oracle } from './other.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle, run: () => 0 });",
  ].join('\n'),
};

const ORACLE_BASE = "import { ROWS } from './rows';\nexport const oracle = () => ROWS.length;";

interface WritersFixture {
  writers: { grep: string; under: string } | null;
  files: Record<string, string>;
  oracleText: string;
}

function writersFixture(writers: Writers): WritersFixture {
  const grep = { grep: 'writeFileSync\\(', under: 'src' };
  const storeWriter = { 'src/lib/db/store-writer.ts': 'fs.writeFileSync(file, data);' };
  switch (writers) {
    case 'null':
      return { writers: null, files: storeWriter, oracleText: ORACLE_BASE };
    case 'all-named':
      return { writers: grep, files: storeWriter, oracleText: `${ORACLE_BASE}\n// writers: store-writer` };
    case 'one-unnamed':
      return {
        writers: grep,
        files: { ...storeWriter, 'src/components/FileViewer.tsx': 'writeFileSync(target, body);' },
        oracleText: `${ORACLE_BASE}\n// writers: store-writer`,
      };
    case 'route-word-only':
      // `route` is not unique among the tracked files, so only the path names it.
      return {
        writers: grep,
        files: { 'src/app/api/a/route.ts': 'writeFileSync(x, y);', 'src/app/api/b/route.ts': 'export {};' },
        oracleText: `${ORACLE_BASE}\n// writers: the route handler`,
      };
    case 'none-hit':
      return { writers: grep, files: { 'src/lib/db/reader.ts': 'readFileSync(file);' }, oracleText: ORACLE_BASE };
  }
}

const sha = (n: number) => `${n}`.padStart(2, '0').repeat(20);

function history(first: FirstCommit, later: Later): Commit[] {
  const commits: Commit[] = [
    { sha: sha(1), parents: 1, files: first === 'tests-only' ? [TEST, ORACLE, HELPER] : [TEST, ORACLE, HELPER, DATA_FILE], body: 'test: the table first' },
    { sha: sha(2), parents: 1, files: [DATA_FILE], body: 'feat: the change' },
  ];
  const trailer = (body: string) => ({ sha: sha(3), parents: 1 as const, files: [ORACLE], body });
  switch (later) {
    case 'none':
      break;
    case 'oracle-no-trailer':
      commits.push(trailer('fix: adjust the expectation'));
      break;
    case 'oracle-trailer':
      commits.push(trailer('fix: adjust the expectation\n\ntable-change: 行 3 の期待を直す'));
      break;
    case 'oracle-blank-trailer':
      commits.push(trailer('fix: adjust the expectation\n\ntable-change:   '));
      break;
    case 'helper-no-trailer':
      commits.push({ sha: sha(3), parents: 1, files: [HELPER], body: 'fix: one more row' });
      break;
    case 'merge-as-parent':
      commits.push({ sha: sha(4), parents: 2, files: [], body: "Merge remote-tracking branch 'origin/develop'", blobs: { [ORACLE]: ['a', 'a', 'b'] } });
      break;
    case 'merge-hand-edit':
      commits.push({ sha: sha(4), parents: 2, files: [], body: "Merge remote-tracking branch 'origin/develop'", blobs: { [ORACLE]: ['c', 'a', 'b'] } });
      break;
  }
  return commits;
}

interface Scenario {
  changed: string[];
  deleted: string[];
  item: string | null;
  sidecar: Record<string, unknown> | null;
  headMarker: boolean;
  branch: Branch;
  test: TestFile;
  writers: Writers;
}

function judge(scenario: Scenario) {
  const fixture = writersFixture(scenario.writers);
  const texts: Record<string, string> = {
    [ORACLE]: fixture.oracleText,
    [HELPER]: 'export const ROWS = [1, 2];',
    [DATA_FILE]: 'export const x = 1;',
    'src/lib/session/y.ts': 'export const y = 1;',
    'src/components/x.tsx': 'export const X = 1;',
    ...fixture.files,
  };
  const testText = TEST_TEXT[scenario.test];
  if (testText !== null) texts[TEST] = testText;
  if (scenario.headMarker) texts[TABLE_GATE_MARKER] = '{ "version": 1 }\n';
  const tracked = Object.keys(texts);
  const { git, calls } = fakeGit(scenario.branch);
  const result = judgeTable({
    base: BASE,
    changed: scenario.changed,
    deleted: scenario.deleted,
    item: scenario.item,
    sidecar: scenario.sidecar,
    readFile: (file: string) => texts[file] ?? null,
    listFiles: (under: string) =>
      tracked.filter((file) => under === '' || under === '.' || file === under || file.startsWith(`${under.replace(/\/+$/, '')}/`)),
    importsOf: (file: string) => (file === ORACLE ? [HELPER] : []),
    git,
  });
  return { result, calls };
}

function observe(result: ReturnType<typeof judgeTable>, calls: string[][]): TableObservation {
  return {
    verdict: result.verdict,
    codes: [...new Set(result.reasons.map((reason: { code: string }) => reason.code))].sort() as string[],
    waived: typeof result.waived === 'string',
    areas: [...result.areas].sort(),
    gitCalled: calls.length > 0,
  };
}

const TABLE = { test: TEST, oracle: ORACLE, writers: null };

function sidecarOf(decl: Decl, item: Item, extra: Record<string, unknown> = {}): Record<string, unknown> | null {
  if (decl === 'none') return null;
  const base = {
    version: 1,
    issue: 4664,
    key: '4664-pr2',
    item: item === 'null' ? null : item === 'same' ? 'pr2' : 'pr1',
    scopeAreas: [{ area: 'data', pattern: 'src/lib/db/**' }],
    risk: null as unknown,
    table: null as unknown,
  };
  switch (decl) {
    case 'scope-only':
      break;
    case 'waiver':
      base.risk = { none: 'UI の文言だけで、DB の行の形は変えない' };
      break;
    case 'waiver-blank':
      base.risk = { none: '   ' };
      break;
    case 'risk-data-no-table':
      base.risk = { areas: ['data'] };
      break;
    case 'risk-data':
      base.risk = { areas: ['data'] };
      base.table = TABLE;
      break;
    case 'risk-data-send':
      base.risk = { areas: ['data', 'send'] };
      base.table = TABLE;
      break;
  }
  return { ...base, ...extra };
}

const CHANGED_FILES: Record<Changed, { changed: string[]; deleted: string[] }> = {
  ui: { changed: ['src/components/x.tsx'], deleted: [] },
  data: { changed: [DATA_FILE], deleted: [] },
  'data+send': { changed: [DATA_FILE, 'src/lib/session/y.ts'], deleted: [] },
  'api-send': { changed: ['src/app/api/worktrees/[id]/send/route.ts'], deleted: [] },
  'marker-deleted': { changed: [], deleted: [TABLE_GATE_MARKER] },
};

const label = (value: unknown) => String(value);

// ---------------------------------------------------------------------------
// Table A — is the branch judged, and did it declare?
// ---------------------------------------------------------------------------

defineTableTest<TableObservation>({
  name: 'judgeTable: changed files × marker × sidecar × --item (#4664 J1〜J13, J20)',
  axes: {
    changed: { values: ['ui', 'data', 'data+send', 'api-send', 'marker-deleted'], neutral: 'ui', label },
    marker: { values: ['head+root', 'head-only', 'neither'], neutral: 'head+root', label },
    decl: {
      values: ['none', 'scope-only', 'waiver', 'waiver-blank', 'risk-data-no-table', 'risk-data', 'risk-data-send'],
      neutral: 'none',
      label,
    },
    item: {
      values: ['null', 'same', 'other'],
      neutral: 'null',
      label,
      alike: [{ value: 'same', reason: 'J11: sidecar の item と --item が同じなら、item の無い sidecar と同じく判定へ進む' }],
    },
  },
  oracle: applicabilityOracle,
  run: (row: TableRow) => {
    const files = CHANGED_FILES[row.changed as Changed];
    const marker = row.marker as Marker;
    const { result, calls } = judge({
      ...files,
      item: 'pr2',
      sidecar: sidecarOf(row.decl as Decl, row.item as Item),
      headMarker: marker !== 'neither' && row.changed !== 'marker-deleted',
      branch: { commits: history('tests-only', 'none'), rootMarker: marker === 'head+root' },
      test: 'ok',
      writers: 'null',
    });
    return observe(result, calls);
  },
});

// ---------------------------------------------------------------------------
// Table B — the table check of a branch that declared risk: [data]
// ---------------------------------------------------------------------------

defineTableTest<TableObservation>({
  name: 'judgeTable: the table check — test × first commit × later commits × writers (#4664 J13〜J19, (i))',
  axes: {
    test: { values: ['ok', 'absent', 'no-mouth', 'no-oracle-import'], neutral: 'ok', label },
    first: { values: ['tests-only', 'with-src'], neutral: 'tests-only', label },
    later: {
      values: ['none', 'oracle-no-trailer', 'oracle-trailer', 'oracle-blank-trailer', 'helper-no-trailer', 'merge-as-parent', 'merge-hand-edit'],
      neutral: 'none',
      label,
      alike: [
        { value: 'oracle-trailer', reason: 'R6: table-change: に理由があれば oracle を変えてよい' },
        { value: 'merge-as-parent', reason: 'R12: refresh の merge が oracle を M^1 のまま取り込むだけなら何も求めない' },
      ],
    },
    writers: {
      values: ['null', 'all-named', 'one-unnamed', 'route-word-only', 'none-hit'],
      neutral: 'null',
      label,
      alike: [{ value: 'all-named', reason: 'J16: 当たりが全部名前つきなら writers の無い表と同じく ok' }],
    },
  },
  oracle: tableCheckOracle,
  run: (row: TableRow) => {
    const fixture = writersFixture(row.writers as Writers);
    const { result, calls } = judge({
      changed: [DATA_FILE],
      deleted: [],
      item: null,
      sidecar: sidecarOf('risk-data', 'null', { table: { test: TEST, oracle: ORACLE, writers: fixture.writers } }),
      headMarker: true,
      branch: { commits: history(row.first as FirstCommit, row.later as Later), rootMarker: true },
      test: row.test as TestFile,
      writers: row.writers as Writers,
    });
    return observe(result, calls);
  },
});

// ---------------------------------------------------------------------------
// What the reasons say (the codes above are judged by the tables)
// ---------------------------------------------------------------------------

const declared = (extra: Partial<Scenario> = {}): Scenario => ({
  changed: [DATA_FILE],
  deleted: [],
  item: null,
  sidecar: sidecarOf('risk-data', 'null'),
  headMarker: true,
  branch: { commits: history('tests-only', 'none'), rootMarker: true },
  test: 'ok',
  writers: 'null',
  ...extra,
});

const messages = (scenario: Scenario) => judge(scenario).result.reasons.map((reason: { message: string }) => reason.message).join('\n');

describe('judgeTable: the reasons name what is wrong', () => {
  it('J4: a changed file in an area with no table contract names the file and its area', () => {
    const text = messages(declared({ sidecar: null }));
    expect(text).toContain(DATA_FILE);
    expect(text).toContain('data');
  });

  it('J20: `[id]` in a path is matched as itself', () => {
    const { result } = judge(declared({ changed: ['src/app/api/worktrees/[id]/send/route.ts'], sidecar: null }));
    expect(result.verdict).toBe('fail');
    expect([...result.areas].sort()).toEqual(['public-contract', 'send']);
  });

  it('J10: a sidecar of another work item names both items', () => {
    const text = messages(declared({ item: 'pr2', sidecar: sidecarOf('risk-data', 'other') }));
    expect(text).toContain('pr1');
    expect(text).toContain('pr2');
  });

  it('J10: no --item against a sidecar of item pr1 is a mismatch too (fail-closed)', () => {
    expect(judge(declared({ item: null, sidecar: sidecarOf('risk-data', 'other') })).result.verdict).toBe('fail');
  });

  it('J6: a waiver carries its reason', () => {
    const { result } = judge(declared({ sidecar: sidecarOf('waiver', 'null') }));
    expect(result).toMatchObject({ verdict: 'ok', waived: 'UI の文言だけで、DB の行の形は変えない' });
  });

  it('J15: a missing test names the test file', () => {
    expect(messages(declared({ test: 'absent' }))).toContain(TEST);
  });

  it('a missing oracle names the oracle file', () => {
    const scenario = declared();
    const fixture = writersFixture('null');
    const { git } = fakeGit(scenario.branch);
    const result = judgeTable({
      base: BASE,
      changed: scenario.changed,
      deleted: [],
      item: null,
      sidecar: scenario.sidecar,
      readFile: (file: string) => (file === ORACLE ? null : file === TEST ? TEST_TEXT.ok : file === TABLE_GATE_MARKER ? '{}' : (fixture.files[file] ?? null)),
      listFiles: () => [TEST, DATA_FILE, TABLE_GATE_MARKER],
      importsOf: () => [],
      git,
    });
    expect(result.verdict).toBe('fail');
    expect(result.reasons.map((reason: { message: string }) => reason.message).join('\n')).toContain(ORACLE);
  });

  it('J17: an unnamed writer is named by its path', () => {
    expect(messages(declared({ writers: 'one-unnamed', sidecar: sidecarOf('risk-data', 'null', { table: { ...TABLE, writers: writersFixture('one-unnamed').writers } }) }))).toContain(
      'src/components/FileViewer.tsx'
    );
  });

  it('R5: a change to the oracle without table-change: names the commit', () => {
    expect(messages(declared({ branch: { commits: history('tests-only', 'oracle-no-trailer'), rootMarker: true } }))).toContain(sha(3));
  });

  it('J12: deleting the marker says so', () => {
    expect(messages(declared({ changed: [], deleted: [TABLE_GATE_MARKER], headMarker: false, sidecar: null }))).toContain(TABLE_GATE_MARKER);
  });
});

// ---------------------------------------------------------------------------
// The pieces
// ---------------------------------------------------------------------------

describe('requireReason: the one reason check (routes, risk.none, table-change:)', () => {
  const blanks: unknown[] = [undefined, null, '', '   ', '\n\t', 123, {}, []];
  for (const value of blanks) {
    it(`${JSON.stringify(value) ?? 'undefined'} is not a reason: null, and the message is pushed once`, () => {
      const problems: string[] = [];
      expect(requireReason(value, 'x: needs a reason', problems)).toBeNull();
      expect(problems).toEqual(['x: needs a reason']);
    });
  }
  it('a reason is returned trimmed and nothing is pushed', () => {
    const problems: string[] = [];
    expect(requireReason('  理由  ', 'x: needs a reason', problems)).toBe('理由');
    expect(problems).toEqual([]);
  });
});

describe('RISK_AREAS and AREA_PATHS', () => {
  it('has the five ids, and AREA_PATHS a non-empty list for each and nothing else', () => {
    expect(Object.keys(RISK_AREAS)).toEqual(['send', 'lock', 'data', 'public-contract', 'gate']);
    expect(Object.keys(AREA_PATHS).sort()).toEqual(Object.keys(RISK_AREAS).sort());
    for (const patterns of Object.values(AREA_PATHS) as string[][]) expect(patterns.length).toBeGreaterThan(0);
  });

  const cases: Array<[string, string[]]> = [
    ['src/components/x.tsx', []],
    ['docs/orchestrate/contract.md', []],
    ['src/lib/db/x.ts', ['data']],
    ['src/lib/session/y.ts', ['send']],
    ['src/lib/cli-tools/codex.ts', ['send']],
    ['src/app/api/worktrees/[id]/send/route.ts', ['public-contract', 'send']],
    ['src/app/api/worktrees/[id]/files/route.ts', ['public-contract']],
    ['src/lib/update-lock.ts', ['lock']],
    ['scripts/run-lock.sh', ['lock']],
    ['scripts/orchestrate/precheck.mjs', ['gate']],
    [TABLE_GATE_MARKER, ['gate']],
    ['package.json', ['gate']],
    ['tests/unit/guards/x.test.ts', ['gate']],
    ['tests/helpers/table-test.ts', ['gate']],
    ['.github/workflows/ci-pr.yml', ['gate']],
    ['src/cli/commands/send.ts', ['public-contract']],
    ['scripts/migrate-x.ts', ['data']],
  ];
  for (const [file, areas] of cases) {
    it(`${file} → ${areas.join(', ') || '(none)'}`, () => {
      const map = areasOf([file]);
      expect([...map.keys()].sort()).toEqual(areas);
      for (const area of areas) expect(map.get(area)).toEqual([file]);
    });
  }
});

describe('AREA_PATHS glob by glob (AREA_PATH_ROWS, written by hand in the oracle)', () => {
  const globs = Object.entries(AREA_PATHS as Record<string, readonly string[]>).flatMap(([area, patterns]) =>
    patterns.map((pattern) => `${area}\t${pattern}`)
  );

  it('the oracle has one row per glob of AREA_PATHS (a glob added without a row, or a row without its glob, is red)', () => {
    expect(AREA_PATH_ROWS).toHaveLength(globs.length);
    expect(new Set(AREA_PATH_ROWS.map((row) => `${row.area}\t${row.pattern}`)).size).toBe(AREA_PATH_ROWS.length);
    for (const area of Object.keys(RISK_AREAS)) {
      expect(AREA_PATH_ROWS.filter((row) => row.area === area)).toHaveLength((AREA_PATHS as Record<string, readonly string[]>)[area].length);
    }
  });

  for (const row of AREA_PATH_ROWS) {
    it(`${row.area}: ${row.pattern} — ${row.file} → ${row.areas.join(', ')}, reached by that glob alone`, () => {
      const map = areasOf([row.file]);
      expect([...map.keys()].sort()).toEqual(row.areas);
      const reaching = ((AREA_PATHS as Record<string, readonly string[]>)[row.area] ?? []).filter((pattern) => matchesPath(pattern, row.file));
      expect(reaching).toEqual([row.pattern]);
    });
  }
});

describe('glob-path: matchesPath reads a pattern as the scope gate does', () => {
  const cases: Array<[string, string]> = [
    ['src/lib/db/**', 'src/lib/db/x.ts'],
    ['src/lib/db/**', 'src/lib/db/a/b.ts'],
    ['src/lib/db/**', 'src/lib/dbx/a.ts'],
    ['src/lib', 'src/lib/a.ts'],
    ['**/*-lock.{ts,mjs,sh}', 'scripts/run-lock.sh'],
    ['**/*-lock.{ts,mjs,sh}', 'x-lock.ts'],
    ['**/*-lock.{ts,mjs,sh}', 'src/lib/x-lock.tsx'],
    ['src/*.ts', 'src/a/b.ts'],
    ['src/app/api/worktrees/[id]/{send,terminal}/**', 'src/app/api/worktrees/[id]/send/route.ts'],
    ['src/app/api/worktrees/[id]/{send,terminal}/**', 'src/app/api/worktrees/i/send/route.ts'],
    ['tsconfig*.json', 'tsconfig.server.json'],
    ['src/{a', 'src/{a'],
    ['scripts/?.mjs', 'scripts/a.mjs'],
    // `**` reaching zero directories, in more than one place of a pattern.
    ['**/machine-lock*', 'machine-lock.json'],
    ['**/*-lock-*.{ts,mjs}', 'x-lock-y.mjs'],
    ['a/**/b.ts', 'a/b.ts'],
    ['src/**/x.ts', 'src/x.ts'],
    ['a/**/b.ts', 'ab.ts'],
  ];
  for (const [pattern, file] of cases) {
    it(`${pattern} vs ${file}: same verdict as ScopeMatcher`, () => {
      const expected = new ScopeMatcher({ allow: [pattern], deny: [] }).classify(file).admitted;
      expect(matchesPath(pattern, file)).toBe(expected);
    });
  }
});

describe('importClosure: the oracle and what it imports under tests/, transitively', () => {
  const graph: Record<string, string[]> = {
    'tests/a.oracle.ts': ['tests/b.ts', 'scripts/x.mjs'],
    'tests/b.ts': ['tests/c.ts', 'tests/a.oracle.ts'],
    'tests/c.ts': [],
  };
  it('follows imports under tests/ only, through a cycle, start first', () => {
    const closure = importClosure('tests/a.oracle.ts', (file: string) => graph[file] ?? []);
    expect(closure[0]).toBe('tests/a.oracle.ts');
    expect([...closure].sort()).toEqual(['tests/a.oracle.ts', 'tests/b.ts', 'tests/c.ts']);
  });
});

describe('the sidecar', () => {
  const sidecar = {
    version: 1,
    issue: 4664,
    key: '4664-pr2',
    item: null,
    scopeAreas: [{ area: 'gate', pattern: 'scripts/orchestrate/**' }],
    risk: { areas: ['gate'] },
    table: { test: TEST, oracle: ORACLE, writers: null },
  };

  it('lives at <worktree>/.commandmate/tasks/table-<issue>.json', () => {
    expect(sidecarPath('/wt', 4664)).toBe(path.join('/wt', '.commandmate', 'tasks', 'table-4664.json'));
  });

  it('is written, read back and removed; an absent one reads as null and removes quietly', () => {
    const wt = tempDir();
    expect(readSidecar(wt, 4664)).toBeNull();
    writeSidecar(wt, sidecar);
    expect(readSidecar(wt, 4664)).toEqual(sidecar);
    removeSidecar(wt, 4664);
    expect(readSidecar(wt, 4664)).toBeNull();
    expect(() => removeSidecar(wt, 4664)).not.toThrow();
  });

  it('hash: 12 hex characters, blind to key (M7), moved by table / risk / item / scopeAreas (M8)', () => {
    const hash = sidecarHash(sidecar);
    expect(hash).toMatch(/^[0-9a-f]{12}$/);
    expect(sidecarHash({ ...sidecar, key: '4664-pr2-r3' })).toBe(hash);
    expect(sidecarHash({ ...sidecar, table: { ...sidecar.table, oracle: 'tests/unit/x/other.oracle.ts' } })).not.toBe(hash);
    expect(sidecarHash({ ...sidecar, risk: { none: '理由' } })).not.toBe(hash);
    expect(sidecarHash({ ...sidecar, item: 'pr2' })).not.toBe(hash);
    expect(sidecarHash({ ...sidecar, scopeAreas: [] })).not.toBe(hash);
  });
});

describe('2a changes no verdict (I4, I6)', () => {
  it('the marker is scripts/orchestrate/table-gate.json and is in the repository (PR-2b α adds it)', () => {
    expect(TABLE_GATE_MARKER).toBe('scripts/orchestrate/table-gate.json');
    // #4664 PR-2b α (approved 12-05): the marker is added with the precheck's table stage.
    expect(fs.existsSync(path.join(REPO_ROOT, TABLE_GATE_MARKER))).toBe(true);
  });

  it('table-contract.mjs runs nothing itself: git comes in through the caller (no child_process)', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate/table-contract.mjs'), 'utf8');
    expect(source).not.toMatch(/child_process/);
    expect(source).not.toMatch(/from '\.\/contract\.mjs'/);
  });

  it('nothing calls the judge yet: only table-contract.mjs names judgeTable, only contract.mjs imports table-contract.mjs', () => {
    const files: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(REPO_ROOT, rel), { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const next = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(next);
        else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) files.push(next);
      }
    };
    for (const root of ['scripts', 'src', 'bin']) walk(root);
    const text = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    expect(files.filter((file) => /\bjudgeTable\b/.test(text(file)))).toEqual(['scripts/orchestrate/table-contract.mjs']);
    // #4664 PR-2b α (approved 12-05): table-notes.mjs reads the table check (step 7) through table-contract.mjs.
    expect(files.filter((file) => /from\s+['"][^'"]*table-contract\.mjs['"]/.test(text(file)))).toEqual(['scripts/orchestrate/contract.mjs', 'scripts/orchestrate/table-notes.mjs']);
  });
});
