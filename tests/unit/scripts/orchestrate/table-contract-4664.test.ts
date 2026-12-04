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
 * fails here rather than passing on a guess. PR-2b adds the marker file and wires precheck, which
 * the last block pins: the marker is in the repository, `judgeTable` is named only by
 * table-contract.mjs and precheck.mjs, and table-contract.mjs is imported by contract.mjs,
 * precheck.mjs and pr-common.mjs.
 *
 * PR-2b's rows (carry-4664-pr2b.md): F4 a sidecar of a broken shape (and a writers.grep that would
 * backtrack for ever) is a fail, never an exception or a hang; F5 a root git cannot read is a fail,
 * not not-applicable; F6 a branch with no non-merge commit of its own is a fail; F7 a writer's name
 * counts as a whole word only; F8 `import type` and a comment do not import the oracle.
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
  /** The marker at the root; 'unreadable': git cannot read the root (a shallow boundary, no parent). */
  rootMarker: boolean | 'unreadable';
}

/**
 * The git calls a judge may make, spelled exactly:
 *
 *   rev-list --reverse --first-parent --no-merges <base>..HEAD      the branch's own commits
 *   cat-file -e <first>^:<marker>                                    the marker at the root (2a)
 *   ls-tree --name-only <first>^ -- <marker>                         the marker at the root: a line
 *                                                                    when there, empty when not,
 *                                                                    a failure when the root is unreadable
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
  const first = ordinary[0] as Commit | undefined;
  const after = (sha: string) => branch.commits.slice(branch.commits.findIndex((commit) => commit.sha === sha) + 1);
  const same = (args: string[], expected: string[]) => args.length === expected.length && args.every((a, i) => a === expected[i]);
  const git = (args: string[]): string => {
    calls.push(args);
    if (same(args, ['rev-list', '--reverse', '--first-parent', '--no-merges', `${BASE}..HEAD`])) {
      return ordinary.map((commit) => `${commit.sha}\n`).join('');
    }
    if (!first) throw new Error(`fake git: no non-merge commit to answer git ${args.join(' ')}`);
    if (same(args, ['cat-file', '-e', `${first.sha}^:${TABLE_GATE_MARKER}`])) {
      if (branch.rootMarker === 'unreadable') throw new Error(`fatal: Not a valid object name ${first.sha}^`);
      if (branch.rootMarker) return '';
      throw new Error(`fatal: path '${TABLE_GATE_MARKER}' does not exist in '${first.sha}^'`);
    }
    if (same(args, ['ls-tree', '--name-only', `${first.sha}^`, '--', TABLE_GATE_MARKER])) {
      if (branch.rootMarker === 'unreadable') throw new Error(`fatal: Not a valid object name ${first.sha}^`);
      return branch.rootMarker ? `${TABLE_GATE_MARKER}\n` : '';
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
  // F8: the oracle's types only; the expectation is the test's own.
  'type-import-only': [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    "import type { Row } from './t-4664.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle: (row: Row) => 0, run: () => 0 });",
  ].join('\n'),
  'type-specifiers-only': [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    "import { type Row } from './t-4664.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle: (row: Row) => 0, run: () => 0 });",
  ].join('\n'),
  'commented-import': [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    "// import { oracle } from './t-4664.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle: () => 0, run: () => 0 });",
  ].join('\n'),
  // F8 negative: a value beside a type imports the oracle.
  'mixed-type-value': [
    "import { defineTableTest } from '@tests/helpers/table-test';",
    "import { type Row, oracle } from './t-4664.oracle';",
    "defineTableTest({ name: 't', axes: {}, oracle: (row: Row) => oracle(row), run: () => 0 });",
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
    // F7: `db` (unique among the tracked files) appears only inside a longer word.
    case 'partial-name':
      return { writers: grep, files: { 'src/lib/db/db.ts': 'fs.writeFileSync(file, data);' }, oracleText: `${ORACLE_BASE}\n// writers: dbx-store` };
    // F7 negative: the short name as a word of its own.
    case 'exact-short-name':
      return { writers: grep, files: { 'src/lib/db/db.ts': 'fs.writeFileSync(file, data);' }, oracleText: `${ORACLE_BASE}\n// writers: db` };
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
  /** More files of the working tree (tracked). */
  files?: Record<string, string>;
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
    ...(scenario.files ?? {}),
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
    // F4: not a shape contract.mjs writes.
    case 'malformed':
      base.risk = { areas: ['data'] };
      base.table = true;
      break;
    // I-A: not even a mapping — no risk, no table to read, and still not "nothing declared".
    case 'not-mapping':
      return [] as unknown as Record<string, unknown>;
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

/** F6: the branch's first-parent line is one merge (the work came in by `git merge --no-ff`). */
const MERGE_ONLY: Commit = { sha: sha(5), parents: 2, files: [DATA_FILE], body: "Merge branch 'work'" };

// ---------------------------------------------------------------------------
// Table A — is the branch judged, and did it declare?
// ---------------------------------------------------------------------------

defineTableTest<TableObservation>({
  name: 'judgeTable: changed files × marker × sidecar × --item (#4664 J1〜J13, J20)',
  axes: {
    changed: { values: ['ui', 'data', 'data+send', 'api-send', 'marker-deleted'], neutral: 'ui', label },
    marker: { values: ['head+root', 'head-only', 'neither', 'head+root-unreadable', 'head+no-own'], neutral: 'head+root', label },
    decl: {
      values: ['none', 'scope-only', 'waiver', 'waiver-blank', 'risk-data-no-table', 'risk-data', 'risk-data-send', 'malformed', 'not-mapping'],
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
      branch: {
        commits: marker === 'head+no-own' ? [MERGE_ONLY] : history('tests-only', 'none'),
        rootMarker: marker === 'head+root' ? true : marker === 'head+root-unreadable' ? 'unreadable' : false,
      },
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
    test: {
      values: ['ok', 'absent', 'no-mouth', 'no-oracle-import', 'type-import-only', 'type-specifiers-only', 'commented-import', 'mixed-type-value'],
      neutral: 'ok',
      label,
      alike: [{ value: 'mixed-type-value', reason: 'F8 陰性: 型の横に値を import していれば oracle を import している' }],
    },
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
      values: ['null', 'all-named', 'one-unnamed', 'route-word-only', 'none-hit', 'partial-name', 'exact-short-name'],
      neutral: 'null',
      label,
      alike: [
        { value: 'all-named', reason: 'J16: 当たりが全部名前つきなら writers の無い表と同じく ok' },
        { value: 'exact-short-name', reason: 'F7 陰性: 短い名前でも語として出ていれば名前つき' },
      ],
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

describe('2b wires the judge (I4, I6)', () => {
  it('the marker scripts/orchestrate/table-gate.json is in the repository (PR-2b adds it)', () => {
    expect(TABLE_GATE_MARKER).toBe('scripts/orchestrate/table-gate.json');
    expect(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, TABLE_GATE_MARKER), 'utf8'))).toEqual({ version: 1, since: '#4664 PR-2b' });
  });

  it('table-contract.mjs runs nothing itself: git comes in through the caller (no child_process)', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts/orchestrate/table-contract.mjs'), 'utf8');
    expect(source).not.toMatch(/child_process/);
    expect(source).not.toMatch(/from '\.\/contract\.mjs'/);
  });

  it('precheck calls the judge: judgeTable is named by table-contract.mjs and precheck.mjs only; contract.mjs, precheck.mjs and pr-common.mjs import table-contract.mjs', () => {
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
    // table-change: r3 — judgeTableAt (the caller of the judge) is the read layer's; precheck.mjs re-exports it.
    expect(files.filter((file) => /\bjudgeTable\b/.test(text(file))).sort()).toEqual([
      'scripts/orchestrate/table-contract.mjs',
      'scripts/orchestrate/table-read.mjs',
    ]);
    // table-change: r3 — the read layer table-read.mjs imports the judge (the marker, the sidecar's path and shape).
    // table-change: r4 §3.3 — pr-common.mjs no longer imports it: R2・R6 compare the fingerprint (no sidecarHash).
    expect(files.filter((file) => /from\s+['"][^'"]*table-contract\.mjs['"]/.test(text(file))).sort()).toEqual([
      'scripts/orchestrate/contract.mjs',
      'scripts/orchestrate/precheck.mjs',
      'scripts/orchestrate/table-read.mjs',
    ]);
  });
});

// ---------------------------------------------------------------------------
// F4: a sidecar of a shape contract.mjs never writes is a fail — not an exception, not a hang
// ---------------------------------------------------------------------------

describe('F4: the sidecar\'s shape is checked before it is used', () => {
  const malformed: Array<[string, Record<string, unknown>]> = [
    ['table is not a mapping', { risk: { areas: ['data'] }, table: true }],
    ['table.test is not a path', { risk: { areas: ['data'] }, table: { test: 1, oracle: ORACLE, writers: null } }],
    ['table.oracle is missing', { risk: { areas: ['data'] }, table: { test: TEST, writers: null } }],
    ['table.test climbs out with ..', { risk: { areas: ['data'] }, table: { test: 'tests/../src/x.test.ts', oracle: ORACLE, writers: null } }],
    ['risk is a string', { risk: 'data', table: TABLE }],
    ['risk.areas is not a list', { risk: { areas: 'data' }, table: TABLE }],
    ['risk.areas names no area', { risk: { areas: ['nope'] }, table: TABLE }],
    ['risk has both areas and none', { risk: { areas: ['data'], none: '理由' }, table: TABLE }],
    ['writers.grep is not a regular expression', { risk: { areas: ['data'] }, table: { ...TABLE, writers: { grep: '(', under: 'src' } } }],
    ['writers.grep is longer than 200 characters', { risk: { areas: ['data'] }, table: { ...TABLE, writers: { grep: 'a'.repeat(201), under: 'src' } } }],
    ['writers.under climbs out', { risk: { areas: ['data'] }, table: { ...TABLE, writers: { grep: 'x', under: '../src' } } }],
  ];
  for (const [what, fields] of malformed) {
    it(`${what}: fail sidecar-malformed, no exception`, () => {
      let outcome: ReturnType<typeof judge> | undefined;
      expect(() => {
        outcome = judge(declared({ sidecar: { ...sidecarOf('risk-data', 'null'), ...fields } }));
      }).not.toThrow();
      expect(outcome!.result.verdict).toBe('fail');
      expect(observe(outcome!.result, outcome!.calls).codes).toEqual(['sidecar-malformed']);
    });
  }

  // A pattern with nested quantifiers backtracks exponentially on a near miss: the judge must not run it.
  for (const grep of ['(a+)+$', '([a-z]*)*$', '(a|aa)+$']) {
    it(`writers.grep ${grep} (catastrophic backtracking): fail sidecar-malformed without running it`, () => {
      const scenario = declared({
        sidecar: sidecarOf('risk-data', 'null', { table: { ...TABLE, writers: { grep, under: 'src' } } }),
        files: { 'src/lib/db/near-miss.ts': `${'a'.repeat(22)}!` },
      });
      const { result, calls } = judge(scenario);
      expect(result.verdict).toBe('fail');
      expect(observe(result, calls).codes).toEqual(['sidecar-malformed']);
    }, 20_000);
  }

  it('a sidecar that is not an object (a list): fail sidecar-malformed', () => {
    const { result } = judge(declared({ sidecar: [] as unknown as Record<string, unknown> }));
    expect(result.verdict).toBe('fail');
    expect(result.reasons.map((reason: { code: string }) => reason.code)).toEqual(['sidecar-malformed']);
  });

  it('negative: the sidecar contract.mjs writes (risk areas, table with writers) is not malformed', () => {
    const writers = { grep: 'writeFileSync\\(', under: 'src' };
    const { result } = judge(declared({ writers: 'all-named', sidecar: sidecarOf('risk-data', 'null', { table: { ...TABLE, writers } }) }));
    expect(result).toMatchObject({ verdict: 'ok', reasons: [] });
  });

  it('negative: a waiver sidecar (risk.none, table null) is not malformed', () => {
    expect(judge(declared({ sidecar: sidecarOf('waiver', 'null') })).result.verdict).toBe('ok');
  });

  it('I-A (r2; was the I4 negative): a malformed sidecar with the marker in HEAD and none at the root is a fail', () => {
    const { result } = judge(declared({ sidecar: { ...sidecarOf('risk-data', 'null'), table: true }, branch: { commits: history('tests-only', 'none'), rootMarker: false } }));
    expect(result.verdict).toBe('fail');
    expect(result.reasons.map((reason: { code: string }) => reason.code)).toEqual(['sidecar-malformed']);
  });

  it('negative (I4): a well-formed sidecar on the same branch is not judged', () => {
    const { result } = judge(declared({ branch: { commits: history('tests-only', 'none'), rootMarker: false } }));
    expect(result.verdict).toBe('not-applicable');
  });

  it('negative (I-A): a malformed sidecar with the marker in neither HEAD nor the root is not judged', () => {
    const { result } = judge(declared({ sidecar: { ...sidecarOf('risk-data', 'null'), table: true }, headMarker: false, branch: { commits: history('tests-only', 'none'), rootMarker: false } }));
    expect(result.verdict).toBe('not-applicable');
  });

  it('the reason names what is wrong in the sidecar', () => {
    expect(messages(declared({ sidecar: { ...sidecarOf('risk-data', 'null'), table: true } }))).toMatch(/table/);
  });
});

describe('F5 / F6: the root, said in the reasons', () => {
  it('F5: an unreadable root names the first commit', () => {
    const text = messages(declared({ branch: { commits: history('tests-only', 'none'), rootMarker: 'unreadable' } }));
    expect(text).toContain(sha(1));
  });

  it('F6: a branch of merges only says that it has no commit of its own', () => {
    const { result } = judge(declared({ branch: { commits: [MERGE_ONLY], rootMarker: true } }));
    expect(result.verdict).toBe('fail');
    expect(result.reasons.map((reason: { code: string }) => reason.code)).toEqual(['no-own-commit']);
  });
});

// ---------------------------------------------------------------------------
// r3 (P1-2 of r3.1, r3.2 (4)): through 'contract', steps 1〜6 take values only
// ---------------------------------------------------------------------------

describe('r3: judgeTable(input, { through: \'contract\' }) — steps 1〜6 on values, no reader handed in', () => {
  type Through = (input: Record<string, unknown>, options: { through: 'contract' }) => { verdict: string; reasons: Array<{ code: string }>; waived?: string };
  const through = (input: Record<string, unknown>) => (judgeTable as unknown as Through)(input, { through: 'contract' });
  const codesOf = (result: { reasons: Array<{ code: string }> }) => [...new Set(result.reasons.map((reason) => reason.code))].sort();
  const RISKED = { version: 1, issue: 4664, key: 'k', item: null, scopeAreas: [], risk: { areas: ['data'] }, table: TABLE };

  it('a data change, no sidecar: fail no-contract — without readFile, git, listFiles or importsOf', () => {
    const result = through({ changed: [DATA_FILE], deleted: [], item: null, sidecar: null });
    expect(result.verdict).toBe('fail');
    expect(codesOf(result)).toEqual(['no-contract']);
  });

  it('the change in no area and nothing declared: not-applicable (step 1)', () => {
    expect(through({ changed: ['src/components/x.tsx'], deleted: [], item: null, sidecar: null }).verdict).toBe('not-applicable');
  });

  it('risk and table declared: ok — step 7 is not run (a note is the read layer\'s, tableNotes)', () => {
    expect(through({ changed: [DATA_FILE], deleted: [], item: null, sidecar: RISKED })).toMatchObject({ verdict: 'ok', reasons: [] });
  });

  it('another item: fail other-item; a blank waiver: fail blank-waiver; risk without table: fail no-table; an area not declared: area-not-declared', () => {
    expect(codesOf(through({ changed: [DATA_FILE], deleted: [], item: 'pr2', sidecar: { ...RISKED, item: 'pr1' } }))).toEqual(['other-item']);
    expect(codesOf(through({ changed: [DATA_FILE], deleted: [], item: null, sidecar: { ...RISKED, risk: { none: '  ' }, table: null } }))).toEqual(['blank-waiver']);
    expect(codesOf(through({ changed: [DATA_FILE], deleted: [], item: null, sidecar: { ...RISKED, table: null } }))).toEqual(['no-table']);
    expect(codesOf(through({ changed: [DATA_FILE, 'src/lib/session/x.ts'], deleted: [], item: null, sidecar: RISKED }))).toEqual(['area-not-declared']);
  });

  it('a waiver with its reason: ok and waived', () => {
    expect(through({ changed: [DATA_FILE], deleted: [], item: null, sidecar: { ...RISKED, risk: { none: '理由' }, table: null } })).toMatchObject({ verdict: 'ok', waived: '理由' });
  });

  it('a malformed sidecar: fail sidecar-malformed (the shape is checked here too)', () => {
    expect(codesOf(through({ changed: [DATA_FILE], deleted: [], item: null, sidecar: { ...RISKED, table: true } }))).toEqual(['sidecar-malformed']);
  });

  it('readers handed in anyway are never called (the marker, the root and step 7 are not this path\'s)', () => {
    const calls: string[] = [];
    const spy = (name: string) => (...args: unknown[]) => {
      calls.push(`${name} ${JSON.stringify(args)}`);
      throw new Error(`${name} called`);
    };
    const result = through({
      changed: [DATA_FILE],
      deleted: [],
      item: null,
      sidecar: RISKED,
      readFile: spy('readFile'),
      git: spy('git'),
      listFiles: spy('listFiles'),
      importsOf: spy('importsOf'),
    });
    expect(calls).toEqual([]);
    expect(result.verdict).toBe('ok');
  });
});
