/**
 * Issue #5076 ②: `run-related-unit-tests.mjs --list-first --base <ref>` prints the short list of tests to
 * run first, and both list mouths follow a test's imports inside tests/ to the file that names a changed
 * file. Before it, `--list-selfcheck` chose by the test's own text only, so three tests that read
 * `scripts/agent-health/product/lib.sh` through a helper were in no list (#4923).
 *
 * The names say which rows are red before the change (`先に赤`) and which are controls, green on both sides
 * (`対照`). In the reach table every `first` row is red before (the old tool answers exit 2 to the new
 * argument), and so is every `selfcheck` row that gets to the path only through a helper.
 *
 * Every repository here is a real git one under os.tmpdir(), removed after each test. The related set is a
 * fake. No test of the fixture is ever run.
 *
 * @vitest-environment node
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import * as related from '../../../scripts/run-related-unit-tests.mjs';
import {
  ALWAYS,
  BOTH,
  BOTH_COUNTS,
  CHANGES,
  GATE_SET,
  GUARD,
  IMPORT_FORMS,
  LAST_LINE,
  MOUTHS,
  NO_DIFF_COUNTS,
  OLD_SELFCHECK_LIST,
  REACHES,
  REAL_TARGET,
  REAL_THREE,
  SPLIT_PATH,
  TARGET,
  UNION,
  UNION_COUNTS,
  UNION_LIST,
  UNNAMED_HELPER,
  VIA_ADDED,
  WALKER,
  reachOracle,
  type Change,
  type Mouth,
  type Reach,
  type Reached,
} from './run-related-list-first-5076.oracle';

type ViaHelpers = (options: { root: string; paths: string[]; texts?: Map<string, string> }) => string[];

/** Reached through the module object: before the change one export is missing, and the tests must fail one by one. */
const api = related as unknown as {
  main: (argv: string[], deps?: Record<string, unknown>) => Promise<number>;
  findTestsNamingViaHelpers?: ViaHelpers;
};

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/run-related-unit-tests.mjs');
const FIRST = ['--list-first', '--base', 'base'];
const SELFCHECK = ['--list-selfcheck', '--base', 'base'];
/** root reads a file whatever its mode says: a row that makes one unreadable by mode 000 cannot be built. */
const AS_ROOT = process.getuid?.() === 0;

// Most of these start real processes; the limit is said here, not left to the setup file.
vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const names = (what: string) => `export const x = '${what}';\n`;
const scans = (what: string) => `const text = readFileSync(${what});\n`;
const imports = (from: string) => `import { x } from '${from}';\nvoid x;\n`;

/** The fixture at `base`. Its tests are text to be matched; none is run. */
const FILES: Record<string, string> = {
  '.gitignore': 'node_modules/\nignored-*\n',
  'package.json': '{}\n',
  'docs/notes.md': 'notes\n',
  [TARGET]: 'first() { :; }\nsecond() { :; }\nthird() { :; }\n',
  [UNION.file]: 'thing() { :; }\n',
  [GUARD]: '// a guard that names nothing\n',
  [WALKER]: "walkTree('tests/unit');\n",
  'tests/unit/docs/doc.test.ts': '// a docs test\n',
  [REACHES['own-path']]: scans(`'${TARGET}'`),
  [REACHES['own-parent']]: scans("'scripts/product/' + name"),
  [REACHES['one-hop']]: imports('./h/one'),
  'tests/unit/reach/h/one.ts': names(TARGET),
  [REACHES['two-hops']]: imports('./h/two-a'),
  'tests/unit/reach/h/two-a.ts': "export { x } from './two-b.js';\n",
  'tests/unit/reach/h/two-b.ts': names(TARGET),
  [REACHES.alias]: imports('@tests/helpers/by-alias'),
  'tests/helpers/by-alias.ts': names(TARGET),
  [REACHES.dynamic]: "const { x } = await import('./h/dyn');\nvoid x;\n",
  'tests/unit/reach/h/dyn.ts': names(TARGET),
  [REACHES.cycle]: imports('./h/round-a'),
  'tests/unit/reach/h/round-a.ts': "import './round-b';\nexport const x = 1;\n",
  'tests/unit/reach/h/round-b.ts': "import './round-a';\nimport './round-c';\n",
  'tests/unit/reach/h/round-c.ts': `import './round-b';\n// ${TARGET}\n`,
  [REACHES['helper-parent']]: imports('./h/parent'),
  'tests/unit/reach/h/parent.ts': names('scripts/product/'),
  [REACHES['name-only']]: imports('./h/name-only'),
  'tests/unit/reach/h/name-only.ts': names(path.posix.basename(TARGET)),
  [REACHES['not-imported']]: '// its neighbour h/lonely.ts holds the words, and nothing imports that\n',
  'tests/unit/reach/h/lonely.ts': names(TARGET),
  [REACHES.nothing]: "test('x', () => {});\n",
  'tests/unit/union/changed.test.ts': '// changed by the union diff\n',
  'tests/unit/union/changed-view.test.tsx': '// changed by the union diff\n',
  [UNION.gone]: '// deleted by the union diff\n',
  [UNION.outside]: '// changed by the union diff\n',
  [UNION.named]: `// ${UNION.file}\n`,
  [UNION.via]: imports('./h/thing'),
  'tests/unit/union/h/thing.ts': names(UNION.file),
};

let template = '';
let repo = '';
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(makeTempDir(prefix));
  dirs.push(dir);
  return dir;
}

function put(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
}

function commit(root: string): void {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'change');
}

/** The machine's git settings and a caller's GIT_DIR stay out of the fixtures, and out of the tool under test. */
function isolateGit(): void {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
}

beforeAll(() => {
  isolateGit();
  template = fs.realpathSync(makeTempDir('cm-list-first-5076-template-'));
  for (const [rel, text] of Object.entries(FILES)) put(template, rel, text);
  git(template, 'init', '-q', '-b', 'work');
  for (const [key, value] of [['user.email', 'a@example.test'], ['user.name', 'A'], ['commit.gpgsign', 'false']]) {
    git(template, 'config', key, value);
  }
  commit(template);
  git(template, 'branch', 'base');
  vi.unstubAllEnvs();
});
afterAll(() => {
  removeTempDir(template);
});

beforeEach(() => {
  isolateGit();
  repo = tempDir('cm-list-first-5076-');
  fs.cpSync(template, repo, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) removeTempDir(dir);
});

interface Answer {
  exit: number;
  stdout: string;
  stderr: string;
  /** The listed tests (without `--list-selfcheck`'s last line). */
  files: string[];
  /** The watch on this process's end was set, and told that the list was written. */
  watched: number;
  listed: number;
  related: number;
  started: number;
  records: number;
}

/** The tool in this process, on `repo`; what it would write to fd 1 is kept instead. */
async function ask(argv: string[] = FIRST, deps: Record<string, unknown> = {}): Promise<Answer> {
  let stdout = '';
  const errors: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
  const collectSet = vi.fn(async () => [] as string[]);
  const runGroup = vi.fn(async () => ({ code: 0, signal: null }));
  const writeStore = vi.fn(() => ({ status: 'written', count: 0 }));
  // The real watch would stay on the process that runs this test and end it.
  const listed = vi.fn();
  const watchExit = vi.fn(() => listed);
  try {
    const exit = await api.main(argv, {
      root: repo,
      log: (line: string) => {
        stdout += `${line}\n`;
      },
      out: (text: string) => {
        stdout += text;
      },
      writeList: (text: string) => {
        stdout += text;
      },
      collectSet,
      runGroup,
      writeStore,
      watchExit,
      ...deps,
    });
    const files = stdout.split('\n').filter(Boolean);
    if (exit === 0 && argv[0] === '--list-selfcheck') expect(files.pop()).toBe(LAST_LINE);
    return {
      exit,
      stdout,
      stderr: errors.join('\n'),
      files,
      watched: watchExit.mock.calls.length,
      listed: listed.mock.calls.length,
      related: collectSet.mock.calls.length,
      started: runGroup.mock.calls.length,
      records: writeStore.mock.calls.length,
    };
  } finally {
    spy.mockRestore();
  }
}

const sorted = (files: readonly string[]) => [...files].sort();

/** The one change of the reach table, committed on top of `base`. */
function change(kind: Change): void {
  const file = path.join(repo, TARGET);
  if (kind === 'untouched') put(repo, 'docs/notes.md', 'more\n');
  if (kind === 'edited') fs.appendFileSync(file, 'fourth() { :; }\n');
  if (kind === 'deleted') fs.rmSync(file);
  if (kind === 'renamed') git(repo, 'mv', TARGET, 'scripts/product/moved.sh');
  if (kind === 'added') {
    git(repo, 'rm', '-q', TARGET);
    commit(repo);
    git(repo, 'branch', '-f', 'base');
    put(repo, TARGET, 'fresh() { :; }\n');
  }
  if (kind === 'renamed-to') {
    git(repo, 'mv', TARGET, 'scripts/product/former.sh');
    commit(repo);
    git(repo, 'branch', '-f', 'base');
    git(repo, 'mv', 'scripts/product/former.sh', TARGET);
  }
  commit(repo);
}

/** The diff of `UNION`: a file, three tests changed, one deleted, one changed outside tests/unit. */
function unionDiff(): void {
  fs.appendFileSync(path.join(repo, UNION.file), 'more() { :; }\n');
  for (const file of [...UNION.changed, UNION.outside]) fs.appendFileSync(path.join(repo, file), '// more\n');
  git(repo, 'rm', '-q', UNION.gone);
  commit(repo);
}

defineTableTest<Reached>({
  name: '#5076 A（first の行と、補助越しの selfcheck の行は先に赤）: 道への届き方 × 変え方 × 口',
  axes: {
    reach: {
      values: Object.keys(REACHES),
      neutral: 'nothing',
      label: String,
      alike: [
        { value: 'helper-parent', reason: 'through a helper the path is the only word: the parent directory names nothing' },
        { value: 'name-only', reason: 'a file name without its directory is not the path: the answer of a test with no words' },
        { value: 'not-imported', reason: 'a file nothing imports names nothing: the answer of a test with no words' },
      ],
    },
    change: { values: CHANGES, neutral: 'untouched', label: String },
    mouth: { values: MOUTHS, neutral: 'first', label: String },
  },
  oracle: reachOracle,
  run: async ({ reach, change: kind, mouth }) => {
    change(kind as Change);
    const { exit, files } = await ask((mouth as Mouth) === 'first' ? FIRST : SELFCHECK);
    return { exit, listed: files.includes(REACHES[reach as Reach]) };
  },
});

describe('#5076 A2・A3・A4・A6: 一覧の中身と数', () => {
  it('先に赤: --list-first は 4 つの和だけ。並べ替え済み・重なりなし・消した試験と目印の行は無い', async () => {
    unionDiff();
    const answer = await ask();
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(UNION_LIST);
    expect(answer.stdout).toBe(`${UNION_LIST.join('\n')}\n`);
    for (const absent of [UNION.gone, UNION.outside, LAST_LINE]) expect(answer.files).not.toContain(absent);
  });

  it('先に赤: stderr の 1 行の数と、行の数が合う。関係の集合・起動・記録は 0 で、見張りは済みになる', async () => {
    unionDiff();
    const answer = await ask();
    const head = git(repo, 'rev-parse', 'HEAD').trim().slice(0, 12);
    const mergeBase = git(repo, 'rev-parse', 'base').trim().slice(0, 12);
    expect(answer.stderr).toBe(`run-related-unit-tests: first base=base merge-base=${mergeBase} head=${head} ${UNION_COUNTS}`);
    expect(answer.files).toHaveLength(Number(/files=(\d+)/.exec(answer.stderr)?.[1]));
    expect(answer).toMatchObject({ related: 0, started: 0, records: 0, watched: 1, listed: 1 });
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('先に赤: --list-selfcheck は今の一覧を全部含み、足すのは補助越しの試験だけ。via= は行の末尾', async () => {
    change('edited');
    const answer = await ask(SELFCHECK);
    expect(answer.exit, answer.stderr).toBe(0);
    expect(OLD_SELFCHECK_LIST.filter((file) => !answer.files.includes(file))).toEqual([]);
    expect(answer.files).toEqual(sorted([...OLD_SELFCHECK_LIST, ...VIA_ADDED]));
    expect(answer.stderr).toMatch(
      /selfcheck base=base merge-base=\w{12} head=\w{12} related=0 guards=1 named=2 walk=1 walk-only=1 union=9 docs-extra=1 test-files=10 serial=- via=5$/
    );
  });

  it('対照（A1）: ゲートの --base が流す集まりに、補助越しの試験は入らない', async () => {
    change('edited');
    const given: string[] = [];
    await ask(['--base', 'base'], {
      tmpBase: path.join(tempDir('cm-list-first-5076-gate-'), 't'),
      maxGroups: 1,
      readPeers: () => ({ status: 'ok', count: 0, peers: [] }),
      runGroup: async ({ args }: { args: string[] }) => {
        given.push(...args.slice(1, args.indexOf('--passWithNoTests')));
        return { code: 0, signal: null };
      },
    });
    expect(sorted(given)).toEqual(sorted(GATE_SET));
  });
});

describe('#5076 差の形ごとの first の中身と、重ねて数えないこと', () => {
  /** `base` goes on past the fork with a change of a named file; this branch changes a note. */
  function baseAhead(): void {
    fs.appendFileSync(path.join(repo, UNION.file), 'more() { :; }\n');
    commit(repo);
    git(repo, 'branch', '-f', 'base');
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    put(repo, 'docs/notes.md', 'more\n');
    commit(repo);
  }

  it('base の側だけが変えたファイルを名指す試験は入らない（分かれ目と比べる）', async () => {
    baseAhead();
    const answer = await ask();
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(ALWAYS);
  });

  it('selfcheck も base の側だけの変更を数えない（分かれ目と比べる）', async () => {
    baseAhead();
    const answer = await ask(SELFCHECK);
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(ALWAYS);
  });

  it('差が 0（HEAD = base）なら、guards と木を歩く試験だけで exit 0', async () => {
    const answer = await ask();
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(ALWAYS);
    expect(answer.stderr).toContain(NO_DIFF_COUNTS);
  });

  it('変えた補助を import するだけで、道の字が無い試験は入らない', async () => {
    fs.appendFileSync(path.join(repo, UNNAMED_HELPER), '// more\n');
    commit(repo);
    expect(fs.readFileSync(path.join(repo, UNION.via), 'utf8')).toContain('./h/thing');
    const answer = await ask();
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(ALWAYS);
  });

  it('first: 自分の字にも補助にも道が在る試験は named に数え、via= に重ねない', async () => {
    put(repo, BOTH, `// ${UNION.file}\n${imports('./h/thing')}`);
    commit(repo);
    git(repo, 'branch', '-f', 'base');
    unionDiff();
    const answer = await ask();
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(sorted([...UNION_LIST, BOTH]));
    expect(answer.stderr).toContain(BOTH_COUNTS);
  });

  it('selfcheck: 関係の集合にも在る試験は、via= に重ねない', async () => {
    change('edited');
    const answer = await ask(SELFCHECK, { collectSet: async () => [REACHES['one-hop']] });
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(sorted([...OLD_SELFCHECK_LIST, ...VIA_ADDED]));
    expect(answer.stderr).toMatch(/ related=1 .* union=9 .* via=4$/);
  });

  it('docs/ の未コミットは止めず、一覧は同じで、stderr に note の行と first の行', async () => {
    unionDiff();
    put(repo, 'docs/notes.md', 'dirty\n');
    const answer = await ask();
    expect(answer.exit, answer.stderr).toBe(0);
    expect(answer.files).toEqual(UNION_LIST);
    const lines = answer.stderr.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('note: 1 uncommitted path(s) outside src/, tests/, scripts/: docs/notes.md');
    expect(lines[1]).toContain('first base=base ');
  });
});

describe('#5076 A2: tests/ の中の import をたどる', () => {
  const viaHelpers = (root: string, paths: string[]): string[] => {
    expect(typeof api.findTestsNamingViaHelpers, 'findTestsNamingViaHelpers is exported').toBe('function');
    return api.findTestsNamingViaHelpers!({ root, paths });
  };

  it.each(IMPORT_FORMS)('先に赤: $label → たどる=$followed', ({ statement, holder, followed }) => {
    const root = tempDir('cm-list-first-5076-forms-');
    put(root, 'tests/unit/forms/form.test.ts', `${statement}\n`);
    if (holder) put(root, holder, holder.endsWith('.json') ? JSON.stringify({ script: TARGET }) : `// ${TARGET}\n`);
    expect(viaHelpers(root, [TARGET])).toEqual(followed ? ['tests/unit/forms/form.test.ts'] : []);
  });

  it('道を 2 つ渡して、2 つ目だけが当たる', () => {
    const root = tempDir('cm-list-first-5076-second-');
    put(root, 'tests/unit/second/form.test.ts', imports('./h'));
    put(root, 'tests/unit/second/h.ts', names(TARGET));
    expect(viaHelpers(root, ['scripts/nowhere.sh', TARGET])).toEqual(['tests/unit/second/form.test.ts']);
  });

  it('先に赤: 2 本の試験が同じ補助を読んでも、どのファイルも 1 回の呼び出しで 1 度だけ読む', () => {
    const root = tempDir('cm-list-first-5076-once-');
    for (const name of ['a', 'b']) put(root, `tests/unit/once/${name}.test.ts`, imports('./shared'));
    put(root, 'tests/unit/once/shared.ts', names(TARGET));
    const read = vi.spyOn(fs, 'readFileSync');
    expect(viaHelpers(root, [TARGET])).toHaveLength(2);
    const paths = read.mock.calls.map((call) => String(call[0]));
    expect(paths.filter((file) => file.startsWith(root)).length).toBe(3);
  });

  it('先に赤: 輪の在る木でも、上限の秒の内に終わる（子で見る）', () => {
    // A walk that never ends would hold this process: it is asked in a child with a time limit.
    const runner = path.join(tempDir('cm-list-first-5076-round-'), 'runner.mjs');
    fs.writeFileSync(
      runner,
      [
        `import { findTestsNamingViaHelpers } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};`,
        `const ask = (path) => findTestsNamingViaHelpers({ root: ${JSON.stringify(repo)}, paths: [path] });`,
        // No file names the first: the walk has to go round every cycle to its end, not stop at a hit.
        `process.stdout.write(JSON.stringify([ask('scripts/nowhere.sh'), ask(${JSON.stringify(TARGET)})]));`,
        '',
      ].join('\n')
    );
    const run = spawnSync(process.execPath, [runner], { encoding: 'utf8', timeout: 30_000 });
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    const [nowhere, target] = JSON.parse(run.stdout) as string[][];
    expect(nowhere).toEqual([]);
    expect(target).toContain(REACHES.cycle);
  });

  it('先に赤: 実物の木の 3 つ（#4923 の漏れ）が、補助越しに入る。3 つとも自分の字には道が無い', () => {
    for (const file of REAL_THREE) expect(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')).not.toContain(REAL_TARGET);
    const found = viaHelpers(REPO_ROOT, [REAL_TARGET]);
    expect(REAL_THREE.filter((file) => !found.includes(file))).toEqual([]);
  });
});

describe('#5076 A5: 一覧を作れない時は、stdout に何も出さず 0 以外', () => {
  /** Fails with the mouth's own words: the old tool's exit 2 for an unknown argument must not pass for these. */
  const refused = (answer: Answer, exit: number, says: RegExp) => {
    expect(answer).toMatchObject({ exit, stdout: '', started: 0, records: 0, listed: 0 });
    expect(answer.stderr).toMatch(says);
  };

  it.each([
    ['--base が無い', ['--list-first']],
    ['ref が無い', ['--list-first', '--base']],
    ['ref が空', ['--list-first', '--base', '']],
    ['ref が旗の形', ['--list-first', '--base', '--all']],
    ['余分な引数', [...FIRST, 'x']],
  ])('先に赤: 使い方の誤り（%s）は exit 2', async (_label, argv) => {
    const answer = await ask(argv);
    refused(answer, 2, /Usage: .* --list-first --base <ref>/);
    expect(answer.watched).toBe(1);
  });

  /** An ignored data file is no reason to stop by itself; one that cannot be read is. */
  const unreadableHelper = () => {
    put(repo, REACHES['one-hop'], "import data from './h/ignored-data.json';\nvoid data;\n");
    commit(repo);
    put(repo, 'tests/unit/reach/h/ignored-data.json', '{}\n');
    fs.chmodSync(path.join(repo, 'tests/unit/reach/h/ignored-data.json'), 0o000);
    change('edited');
  };

  it.each<[string, number, RegExp, () => Record<string, unknown> | void]>([
    ['base が無い', 2, /list-first: git merge-base|list-first: collectChangedFiles/, () => { git(repo, 'branch', '-D', 'base'); }],
    ['リポジトリの根でない', 2, /list-first: run it at the root/, () => ({ root: path.join(repo, 'scripts') })],
    ['git の外', 2, /list-first: git rev-parse failed/, () => ({ root: tempDir('cm-list-first-5076-nogit-') })],
    ['guards が 0 本', 2, /list-first: found no guards/, () => { git(repo, 'rm', '-q', GUARD); commit(repo); }],
    ['木を歩く試験が 0 本', 2, /list-first: found no tree-walking tests/, () => { git(repo, 'rm', '-q', WALKER); commit(repo); }],
    ['src に未追跡が在る', 3, /list-first: .*コミットしてから/, () => put(repo, 'src/new.ts', 'void 0;\n')],
    ['tests に未コミットの変更', 3, /list-first: .*コミットしてから/, () => put(repo, GUARD, '// dirty\n')],
    ['無視されたコードが在る', 3, /list-first: .*git add -f/, () => put(repo, 'scripts/ignored-x.mjs', 'void 0;\n')],
    [
      '作る途中で HEAD が動く',
      3,
      /list-first: HEAD or the uncommitted files changed/,
      () => ({
        findTestsNamingViaHelpers: () => {
          git(repo, 'commit', '-q', '--allow-empty', '-m', 'moved');
          return [];
        },
      }),
    ],
    [
      '途中で例外',
      2,
      /list-first: no helpers/,
      () => ({
        findTestsNamingViaHelpers: () => {
          throw new Error('no helpers');
        },
      }),
    ],
    ['書き込みの失敗', 2, /list-first: could not write the list: disk full/, () => ({ writeList: () => { throw new Error('disk full'); } })],
  ])('先に赤: %s なら exit %i', async (_label, exit, says, arrange) => {
    const deps = arrange() ?? {};
    const answer = await ask(FIRST, deps);
    refused(answer, exit, says);
    // The summary line stands for a list that was written.
    expect(answer.stderr).not.toContain('first base=');
  });

  it.skipIf(AS_ROOT)('先に赤: 補助が読めない なら exit 2', async () => {
    unreadableHelper();
    const answer = await ask(FIRST);
    refused(answer, 2, /list-first: .*ignored-data\.json/);
    expect(answer.stderr).not.toContain('first base=');
  });

  it('xargs が割る道が在れば exit 2', async () => {
    put(repo, SPLIT_PATH, '// a guard\n');
    commit(repo);
    refused(await ask(FIRST), 2, /list-first: a path xargs would split: .*a b\.test\.ts/);
  });

  it.skipIf(AS_ROOT)('開けない補助のフォルダーは「無い」と読まず、exit 2', async () => {
    // Outside tests/unit, which is listed as a whole: only the walk through the import meets the directory.
    put(repo, REACHES['one-hop'], "import data from '../../helpers/ignored-dir/data.json';\nvoid data;\n");
    commit(repo);
    const dir = path.join(repo, 'tests/helpers/ignored-dir');
    put(repo, 'tests/helpers/ignored-dir/data.json', '{}\n');
    change('edited');
    fs.chmodSync(dir, 0o000);
    try {
      refused(await ask(FIRST), 2, /list-first: cannot read tests\/helpers\/ignored-dir\/data\.json/);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it.skipIf(AS_ROOT)('先に赤: 読めない補助は --list-selfcheck も exit 2', async () => {
    unreadableHelper();
    refused(await ask(SELFCHECK), 2, /list-selfcheck: .*ignored-data\.json/);
  });
});

describe('#5076 本物の子プロセス（先に赤）', () => {
  /** The gate's own environment has no trace of the vitest that runs this test. */
  function childEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('VITEST') || key === 'NODE_ENV') delete env[key];
    return env;
  }

  const run = (args: string[]) =>
    spawnSync(process.execPath, args, {
      cwd: repo,
      env: childEnv(),
      encoding: 'utf8',
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    });

  it('正常: exit 0 で、stdout は一覧の行だけ', () => {
    unionDiff();
    const done = run([SCRIPT, ...FIRST]);
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toBe(`${UNION_LIST.join('\n')}\n`);
  });

  it('未コミット: exit 3 で stdout は空', () => {
    unionDiff();
    put(repo, 'src/new.ts', 'void 0;\n');
    const done = run([SCRIPT, ...FIRST]);
    expect(done.status, done.stderr).toBe(3);
    expect(done.stdout).toBe('');
    expect(done.stderr).toContain('list-first: ');
  });

  it.skipIf(AS_ROOT)('途中の例外（読めない補助）: exit 2 で stdout は空', () => {
    put(repo, REACHES['one-hop'], "import data from './h/ignored-data.json';\nvoid data;\n");
    commit(repo);
    put(repo, 'tests/unit/reach/h/ignored-data.json', '{}\n');
    fs.chmodSync(path.join(repo, 'tests/unit/reach/h/ignored-data.json'), 0o000);
    unionDiff();
    const done = run([SCRIPT, ...FIRST]);
    expect(done.status, done.stderr).toBe(2);
    expect(done.stdout).toBe('');
    expect(done.stderr).toMatch(/list-first: .*ignored-data\.json/);
  });

  it('途中の process.exit(0): 見張りが exit 2 にし、頭は list-first', () => {
    unionDiff();
    const runner = path.join(tempDir('cm-list-first-5076-runner-'), 'runner.mjs');
    fs.writeFileSync(
      runner,
      [
        `import { main } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};`,
        `main(${JSON.stringify(FIRST)}, { findTestsNamingViaHelpers: () => process.exit(0) }).then((code) => { process.exitCode = code; });`,
        '',
      ].join('\n')
    );
    const done = run([runner]);
    expect(done.status, done.stderr).toBe(2);
    expect(done.stdout).toBe('');
    expect(done.stderr).toContain('list-first: ended before the list was written');
  });
});
