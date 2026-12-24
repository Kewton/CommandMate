/**
 * Issue #4868: `run-related-unit-tests.mjs --list-selfcheck --base <ref>` prints the tests a worker's
 * self-check runs, chosen by the machine, and refuses while something is not committed.
 *
 * Before it, a worker picked "the related tests" by hand, and tests that read the repository without
 * importing it were missed (#4673, #4466, #4683, #4873) until the gate or CI ran them.
 *
 * The names say which rows are red before the change (`先に赤`) and which are controls, green on both sides
 * (`対照`). Every row of the mouth's table is red before it (the old tool answers exit 2 to the new argument).
 *
 * Every repository here is a real git one under os.tmpdir(), removed after each test. The related set is a
 * fake except in the one child that loads vitest's API. No test of the fixture is ever run.
 * The table of endings runs a copy of the tool as its own process, with a fake `vitest/node` (偽の部品): the
 * real one has not been seen to end that way.
 *
 * @vitest-environment node
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, REAL_SHELL_TEST_TIMEOUT_MS } from '@tests/helpers/real-shell-budget';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import {
  WORKER_FORBIDDEN_COMMANDS,
  WORKER_SELF_CHECK_COMMANDS,
  buildContract,
  normalizeConfig,
} from '../../../scripts/orchestrate/contract.mjs';
import * as related from '../../../scripts/run-related-unit-tests.mjs';
import {
  ENDINGS,
  FORMS,
  LAST_LINE,
  OLD_FORBIDDEN_ENTRY,
  PAST_MISSES,
  PLACES,
  SELF_CHECK_LINE,
  STATES,
  UNTRACKED_SETTINGS,
  endingOracle,
  stateOracle,
  type Ended,
  type Ending,
  type Observed,
} from './run-related-selfcheck-list-4868.oracle';

/** Reached through the module object: before the change one export is missing, and the tests must fail one by one. */
const api = related as unknown as {
  main: (argv: string[], deps?: Record<string, unknown>) => Promise<number>;
  findTreeWalkTests?: (options: { root: string }) => string[];
};

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/run-related-unit-tests.mjs');
const LIST = ['--list-selfcheck', '--base', 'base'];

// Most of these start real processes; the limit is said here, not left to the setup file.
vi.setConfig({ testTimeout: REAL_SHELL_TEST_TIMEOUT_MS });

const GUARDS = ['tests/unit/guards/nested/plain.test.tsx', 'tests/unit/guards/rule.test.ts'];
const WALKERS = ['tests/unit/walk/aliased.test.tsx', 'tests/unit/walk/helper.test.ts'];
/** In the list whatever the diff is. */
const ALWAYS = [...GUARDS, ...WALKERS];

const reads = (what: string) => `const text = readFileSync(${what});\n`;

/** The fixture at `base`. Its tests are text to be matched; none is run. */
const FILES: Record<string, string> = {
  '.gitignore': 'node_modules/\nignored-*\n',
  'package.json': '{}\n',
  // Printed while vitest's API loads the config: it must not reach the list.
  'vitest.config.mjs': "console.log('NOISE-FROM-CONFIG');\nexport default { test: { globals: true } };\n",
  'docs/notes.md': 'notes\n',
  '.commandmate/tasks/kept.yaml': 'a: 1\n',
  'src/app/api/things/route.ts': 'export async function GET() {}\n',
  'src/lib/deep/old.ts': 'export const old = 1;\n',
  'src/lib/names/m.ts': 'export const keptName = 1;\n',
  'scripts/tool.mjs': 'export const tool = 1;\n',
  'scripts/old-name.mjs': 'const a = 1;\nconst b = 2;\nconst c = 3;\nconsole.error(a, b, c);\n',
  'tests/helpers/h.ts': 'export const h = 1;\n',
  'tests/unit/guards/rule.test.ts': '// a guard that names nothing\n',
  'tests/unit/guards/nested/plain.test.tsx': '// another guard\n',
  'tests/unit/docs/doc.test.ts': '// a docs test\n',
  // ④: the first is no text-scan test and spells its root with ../
  'tests/unit/walk/aliased.test.tsx': "import { readdirSync as list } from 'fs';\nlist('../../../src');\n",
  'tests/unit/walk/helper.test.ts': "walkTree('tests/unit');\n",
  'tests/unit/walk/call-only.test.ts': 'readdirSync(dir);\n',
  'tests/unit/walk/root-only.test.ts': "const root = 'src';\n",
  // ③
  'tests/unit/api/route-table.test.ts': reads("'src/app/api/things/route.ts'"),
  'tests/unit/lib/deep-dir.test.ts': reads("'src/lib/deep/' + name"),
  'tests/unit/scripts/tool-path.test.ts': reads("'scripts/tool.mjs'"),
  'tests/unit/scripts/old-name-path.test.ts': reads("'scripts/old-name.mjs'"),
  'tests/unit/misc/unrelated.test.ts': reads("'docs/other.txt'"),
  'tests/unit/misc/shallow-words.test.ts': reads("'scripts/' + name + '.' + 'src/' + 'docs/' + 'tests/'"),
  // ①
  'tests/unit/rel/imports-old.test.ts': "import '../../../src/lib/deep/old';\ntest('x', () => {});\n",
};
for (const place of PLACES) FILES[`${place}/state/keep.ts`] = 'const keep = 1;\nconst other = 2;\nvoid [keep, other];\n';

/** One text-scan test per word, holding the word and no path of the diff. */
const NAME_TESTS: Record<string, string> = {
  alias: 'freshAlias',
  'multi-line': 'multiB',
  destructured: 'destructDeep',
  rest: 'restNames',
  namespace: 'nsName',
  type: 'FreshType',
  dollar: 'cash$',
  mjs: 'freshMjs',
  'x-kept': 'keptName',
  'x-inner': 'innerOne',
  'x-longer': 'freshAliasLonger',
  'x-dollar-before': '$freshAlias',
  'x-method': 'GET',
  'x-default': 'defaultName',
};
for (const [file, word] of Object.entries(NAME_TESTS)) {
  FILES[`tests/unit/names/${file}.test.ts`] = `${reads("'docs/other.txt'")}// ${word} here\n`;
}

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
  template = fs.realpathSync(makeTempDir('cm-selfcheck-4868-template-'));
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
  repo = tempDir('cm-selfcheck-4868-');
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
  /** The list without its last line. */
  files: string[];
  /** The watch on this process's end was set, and told that the list was written. */
  watched: number;
  listed: number;
  started: number;
  records: number;
}

/** The tool in this process, on `repo`; what it would write to fd 1 is kept instead. */
async function ask(argv: string[] = LIST, deps: Record<string, unknown> = {}): Promise<Answer> {
  let stdout = '';
  const errors: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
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
      collectSet: async () => [],
      runGroup,
      writeStore,
      watchExit,
      ...deps,
    });
    const files = stdout.split('\n').filter(Boolean);
    if (exit === 0) expect(files.pop()).toBe(LAST_LINE);
    return {
      exit,
      stdout,
      stderr: errors.join('\n'),
      files,
      watched: watchExit.mock.calls.length,
      listed: listed.mock.calls.length,
      started: runGroup.mock.calls.length,
      records: writeStore.mock.calls.length,
    };
  } finally {
    spy.mockRestore();
  }
}

const sorted = (files: readonly string[]) => [...files].sort();

function applyState(state: string, place: string): void {
  const keep = `${place}/state/keep.ts`;
  if (state === 'untracked') put(repo, `${place}/state/new.ts`, 'void 0;\n');
  if (state === 'modified' || state === 'staged') fs.appendFileSync(path.join(repo, keep), 'void 0;\n');
  if (state === 'staged') git(repo, 'add', keep);
  if (state === 'deleted') fs.rmSync(path.join(repo, keep));
  if (state === 'renamed') git(repo, 'mv', keep, `${place}/state/moved.ts`);
  if (state === 'ignored') put(repo, `${place}/state/ignored-new.ts`, 'void 0;\n');
}

defineTableTest<Observed>({
  name: '#4868 I2（先に赤）: 未コミット・無視されたコードが在れば何も出さない',
  axes: {
    state: { values: STATES, neutral: 'clean' },
    place: { values: PLACES, neutral: 'docs', label: String },
    showUntrackedFiles: {
      values: UNTRACKED_SETTINGS,
      neutral: 'default',
      alike: [{ value: 'no', reason: 'the setting must not hide an untracked file: the answer is the same on purpose' }],
    },
  },
  oracle: stateOracle,
  run: async ({ state, place, showUntrackedFiles }) => {
    if (showUntrackedFiles === 'no') git(repo, 'config', 'status.showUntrackedFiles', 'no');
    applyState(String(state), String(place));
    const { exit, stdout, stderr, files } = await ask();
    const named = stderr.includes(`${String(place)}/state/`);
    return {
      exit,
      stdout: stdout === '' ? 'empty' : ALWAYS.every((file) => files.includes(file)) ? 'list' : 'partial',
      says: !named ? 'nothing' : stderr.includes('git add -f') ? 'add -f' : stderr.includes('コミットしてから') ? 'commit' : 'note',
    };
  },
});

describe('#4868 受入 2（先に赤）: 過去の漏れの型が一覧に入る', () => {
  it('差分が無ければ guards の全部と、木を歩く試験だけ', async () => {
    const { exit, files, stderr } = await ask();
    expect(exit).toBe(0);
    expect(files).toEqual(sorted(ALWAYS));
    expect(stderr).toMatch(/base=base .*related=0 guards=2 named=0 walk=2 walk-only=2 union=4 docs-extra=1 test-files=5 serial=-/);
  });

  it('1 回目の型（#4673）: route.ts を変えると、パスで縛る表の試験が入る', async () => {
    put(repo, 'src/app/api/things/route.ts', 'export async function GET() { return 1; }\n');
    commit(repo);
    expect((await ask()).files).toEqual(sorted([...ALWAYS, 'tests/unit/api/route-table.test.ts']));
  });

  it('2 回目の型（#4466）: 新しい route は、コミットの前は exit 3、後は guard が入る', async () => {
    put(repo, 'src/app/api/extra/route.ts', 'export async function POST() {}\n');
    expect(await ask()).toMatchObject({ exit: 3, stdout: '' });
    commit(repo);
    const after = await ask();
    expect(after.exit).toBe(0);
    expect(after.files).toEqual(sorted(ALWAYS));
  });

  it('3 つ目の型（#4683・#4873）: 試験を足すと、パスも名前も持たず木を歩く試験が入り、条件の片方だけの試験は入らない', async () => {
    put(repo, 'tests/unit/fresh/fresh.test.ts', "test('x', () => {});\n");
    commit(repo);
    const { files } = await ask(LIST, { collectSet: async () => ['tests/unit/fresh/fresh.test.ts'] });
    expect(files).toEqual(sorted([...ALWAYS, 'tests/unit/fresh/fresh.test.ts']));
  });

  it('直上の親のディレクトリで当たる', async () => {
    put(repo, 'src/lib/deep/added.ts', 'void 0;\n');
    commit(repo);
    expect((await ask()).files).toEqual(sorted([...ALWAYS, 'tests/unit/lib/deep-dir.test.ts']));
  });

  it('浅いファイルはパスだけで当たり、親（`.`・`scripts`）では当たらない', async () => {
    put(repo, 'package.json', '{ "a": 1 }\n');
    put(repo, 'scripts/tool.mjs', 'export const tool = 2;\n');
    commit(repo);
    expect((await ask()).files).toEqual(sorted([...ALWAYS, 'tests/unit/scripts/tool-path.test.ts']));
  });

  it('改名は前のパスでも当たる', async () => {
    git(repo, 'mv', 'scripts/old-name.mjs', 'scripts/new-name.mjs');
    commit(repo);
    expect(git(repo, 'diff', '--name-only', 'base', 'HEAD').trim()).toBe('scripts/new-name.mjs');
    expect((await ask()).files).toEqual(sorted([...ALWAYS, 'tests/unit/scripts/old-name-path.test.ts']));
  });

  it('足した export の名前だけが、識別子の全体として当たる', async () => {
    put(
      repo,
      'src/lib/names/m.ts',
      [
        'export const keptName = 1;',
        'const innerOne = 1, two = 2, source = { a: 1, b: { destructDeep: 2 }, c: 3 };',
        'export { innerOne as freshAlias };',
        'export {\n  innerOne as multiA,\n  two as multiB,\n};',
        'export const { a, b: { destructDeep }, ...restNames } = source;',
        "export * as nsName from './other';",
        "export * from './another';",
        'export type FreshType = string;',
        'export const cash$ = 1;',
        'export async function GET() {}',
        'export default function defaultName() {}',
        '',
      ].join('\n')
    );
    put(repo, 'scripts/tool.mjs', 'export const tool = 1;\nexport function freshMjs() {}\n');
    commit(repo);
    const hit = (await ask()).files.filter((file) => file.startsWith('tests/unit/names/')).map((file) => path.basename(file, '.test.ts'));
    expect(hit).toEqual(Object.keys(NAME_TESTS).filter((name) => !name.startsWith('x-')).sort());
  });

  it('関係の集合は、今の分け方のまま渡され、和に重なりなく入る', async () => {
    put(repo, 'src/lib/deep/old.ts', 'export const old = 2;\n');
    commit(repo);
    const collectSet = vi.fn(async () => ['tests/unit/rel/imports-old.test.ts', GUARDS[0]]);
    const { files } = await ask(LIST, { collectSet });
    expect(collectSet).toHaveBeenCalledWith({ root: repo, mode: 'related', mergeBase: git(repo, 'rev-parse', 'base').trim(), traced: [] });
    expect(files).toEqual(sorted([...ALWAYS, 'tests/unit/lib/deep-dir.test.ts', 'tests/unit/rel/imports-old.test.ts']));
  });

  it('実物の木: 過去の漏れのうち、差分に依らず入る物の名前', () => {
    expect(typeof api.findTreeWalkTests).toBe('function');
    const walkers = api.findTreeWalkTests!({ root: REPO_ROOT });
    expect(PAST_MISSES.filter((file) => !walkers.includes(file))).toEqual([]);
    expect(walkers).not.toContain('tests/unit/scripts/orchestrate/contract.test.ts');
  });
});

describe('#4868 I3・I5: 止まる形は何も出さず、何も走らせない', () => {
  /** A diff whose mode is not `none`, so the related set is asked for. */
  const withDiff = () => {
    put(repo, 'src/lib/deep/old.ts', 'export const old = 2;\n');
    commit(repo);
  };

  it.each([
    ['--base が無い', ['--list-selfcheck']],
    ['ref が無い', ['--list-selfcheck', '--base']],
    ['ref が空', ['--list-selfcheck', '--base', '']],
    ['ref が旗の形', ['--list-selfcheck', '--base', '--all']],
    ['余分な引数', [...LIST, 'x']],
    ['--write-baseline との組', [...LIST, '--write-baseline']],
    ['base が無い', ['--list-selfcheck', '--base', 'no-such-ref']],
  ])('対照: 引数の誤り（%s）は exit 2', async (_label, argv) => {
    expect(await ask(argv)).toMatchObject({ exit: 2, stdout: '', started: 0, records: 0 });
  });

  it.each<[string, RegExp, () => Record<string, unknown> | void]>([
    ['関係の集合が取れない', /list-selfcheck: no related set/, () => ({ collectSet: async () => { throw new Error('no related set'); } })],
    ['リポジトリの根でない', /root of the repository/, () => ({ root: path.join(repo, 'src') })],
    ['git の外', /git rev-parse failed/, () => ({ root: tempDir('cm-selfcheck-4868-nogit-') })],
    ['guards が 0 本', /no guards/, () => { git(repo, 'rm', '-rq', 'tests/unit/guards'); commit(repo); }],
    ['字の集合が 0 本', /no text-scan tests/, () => ({ findTextScanTests: () => [] })],
    ['木を歩く試験が 0 本', /no tree-walking tests/, () => { git(repo, 'rm', '-q', ...WALKERS); commit(repo); }],
    ['xargs が割るパス', /xargs would split/, () => { put(repo, 'tests/unit/guards/a b.test.ts', 'x\n'); commit(repo); }],
  ])('先に赤: %s なら、理由を言って exit 2', async (_label, says, arrange) => {
    withDiff();
    const deps = arrange() ?? {};
    const answer = await ask(LIST, deps);
    expect(answer).toMatchObject({ exit: 2, stdout: '', started: 0, records: 0 });
    expect(answer.stderr).toMatch(says);
  });

  it('先に赤: 書き込みの失敗は exit 2', async () => {
    const answer = await ask(LIST, { writeList: () => { throw new Error('disk full'); } });
    expect(answer).toMatchObject({ exit: 2, watched: 1, listed: 0 });
    // The `base=` line stands for a list that was written.
    expect(answer.stderr).not.toContain('base=');
    expect(answer.stderr).toContain('could not write the list: disk full');
  });

  it.each<[string, () => void]>([
    ['HEAD が進む', () => git(repo, 'commit', '-q', '--allow-empty', '-m', 'moved')],
    ['scripts に未追跡が増える', () => put(repo, 'scripts/late.mjs', 'void 0;\n')],
    ['外に未追跡が増える', () => put(repo, 'docs/late.md', 'x\n')],
  ])('先に赤: 作る間に %s と exit 3', async (_label, change) => {
    withDiff();
    const answer = await ask(LIST, { collectSet: async () => { change(); return []; } });
    expect(answer).toMatchObject({ exit: 3, stdout: '' });
    expect(answer.stderr).toContain('changed while');
  });

  it('先に赤: 出せた時も、組の起動と時間の記録は 0', async () => {
    withDiff();
    expect(await ask()).toMatchObject({ exit: 0, started: 0, records: 0 });
    expect(fs.existsSync(path.join(repo, 'node_modules'))).toBe(false);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('先に赤: 作業木の契約と手元の記録（.commandmate/tasks・dev-reports）は、差分にも注にも入らない', async () => {
    put(repo, 'tests/unit/misc/tasks-dir.test.ts', reads("'.commandmate/tasks/x.yaml'"));
    commit(repo);
    put(repo, '.commandmate/tasks/issue-1.yaml', 'x\n');
    put(repo, 'dev-reports/a/b.md', 'x\n');
    const { exit, files, stderr } = await ask();
    expect(exit).toBe(0);
    expect(files).toEqual(sorted(ALWAYS));
    expect(stderr).not.toContain('note:');
  });

  it('先に赤: .commandmate/tasks の追跡中のファイルの変更は、コミット済みなら差分に入る', async () => {
    put(repo, 'tests/unit/misc/tasks-dir.test.ts', reads("'.commandmate/tasks/x.yaml'"));
    commit(repo);
    git(repo, 'branch', '-f', 'base');
    put(repo, '.commandmate/tasks/kept.yaml', 'a: 2\n');
    commit(repo);
    const { exit, files, stderr } = await ask();
    expect(exit).toBe(0);
    expect(files).toEqual(sorted([...ALWAYS, 'tests/unit/misc/tasks-dir.test.ts']));
    expect(stderr).not.toContain('note:');
  });

  it('先に赤: 同じ変更が未コミットなら、差分にも注にも入る', async () => {
    put(repo, 'tests/unit/misc/tasks-dir.test.ts', reads("'.commandmate/tasks/x.yaml'"));
    commit(repo);
    git(repo, 'branch', '-f', 'base');
    put(repo, '.commandmate/tasks/kept.yaml', 'a: 2\n');
    put(repo, '.commandmate/tasks/untracked.yaml', 'x\n');
    const { exit, files, stderr } = await ask();
    expect(exit).toBe(0);
    expect(files).toEqual(sorted([...ALWAYS, 'tests/unit/misc/tasks-dir.test.ts']));
    expect(stderr).toContain('note: 1 uncommitted path(s) outside src/, tests/, scripts/: .commandmate/tasks/kept.yaml');
  });

  it('先に赤: 終わりの見張りは、この口に入ったら必ず付き、全部書いた後にだけ「済み」になる', async () => {
    const order: string[] = [];
    const deps = {
      watchExit: () => {
        order.push('watch');
        return () => order.push('listed');
      },
      writeList: (text: string) => order.push(text.endsWith(`\n${LAST_LINE}\n`) ? 'whole list' : 'part'),
    };
    // `ask` reads the list from its own writeList, so the exit is read here instead.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await api.main(LIST, { root: repo, collectSet: async () => [], ...deps })).toBe(0);
    expect(order).toEqual(['watch', 'whole list', 'listed']);
    order.length = 0;
    expect(await api.main(['--list-selfcheck'], { root: repo, ...deps })).toBe(2);
    expect(order).toEqual(['watch']);
  });

  it('対照（I1）: ゲートの --base では見張りを付けない', async () => {
    withDiff();
    const before = process.listenerCount('exit');
    const seen: number[] = [];
    const watchExit = vi.fn();
    const exit = await api.main(['--base', 'base'], {
      root: repo,
      log: () => {},
      watchExit,
      findTextScanTests: () => [],
      collectSet: async () => {
        seen.push(process.listenerCount('exit'));
        return [];
      },
    });
    expect(exit).toBe(0);
    expect(seen).toEqual([before]);
    expect(process.listenerCount('exit')).toBe(before);
    expect(watchExit).not.toHaveBeenCalled();
  });

  it('先に赤: その 2 つの外の未追跡は、差分にも注にも入る', async () => {
    put(repo, 'tests/unit/misc/docs-dir.test.ts', reads("'docs/fresh/x.md'"));
    commit(repo);
    put(repo, 'docs/fresh/x.md', 'x\n');
    const { exit, files, stderr } = await ask();
    expect(exit).toBe(0);
    expect(files).toEqual(sorted([...ALWAYS, 'tests/unit/misc/docs-dir.test.ts']));
    expect(stderr).toContain('note: 1 uncommitted path(s) outside src/, tests/, scripts/: docs/fresh/x.md');
  });
});

describe('#4868 本物の子プロセス（先に赤）', () => {
  /** The gate's own environment has no trace of the vitest that runs this test. */
  function childEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('VITEST') || key === 'NODE_ENV') delete env[key];
    return env;
  }

  /** The real tool with a related set of `LONG` lines: about 300 KB, past any pipe's buffer. */
  const LONG = 5000;
  function longRunner(): string {
    put(repo, 'src/lib/deep/old.ts', 'export const old = 2;\n');
    commit(repo);
    const runner = path.join(tempDir('cm-selfcheck-4868-runner-'), 'runner.mjs');
    fs.writeFileSync(
      runner,
      [
        `import { main } from ${JSON.stringify(SCRIPT)};`,
        `const long = Array.from({ length: ${LONG} }, (_, i) => \`tests/unit/long/a-rather-long-directory-name/file-\${String(i).padStart(5, '0')}.test.ts\`);`,
        // No top-level await: node turns one that never settles into exit 13, and hides the hole.
        `main(${JSON.stringify(LIST)}, { collectSet: async () => long }).then((code) => { process.exitCode = code; });`,
        '',
      ].join('\n')
    );
    return runner;
  }
  const bash = (line: string, ...args: string[]) =>
    spawnSync('bash', ['-c', line, 'bash', process.execPath, ...args], {
      cwd: repo,
      env: childEnv(),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    });

  it(
    'I4: stdout は在る試験のファイルの行だけ。設定が stdout に書いても混ざらず、import で関係する試験が入る',
    () => {
      put(repo, 'src/lib/deep/old.ts', 'export const old = 2;\n');
      commit(repo);
      const run = spawnSync(process.execPath, [SCRIPT, ...LIST], {
        cwd: repo,
        env: childEnv(),
        encoding: 'utf8',
        timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
      });
      expect(run.status, run.stderr).toBe(0);
      const lines = run.stdout.split('\n');
      expect(lines.pop()).toBe('');
      expect(lines.pop()).toBe(LAST_LINE);
      expect(lines.filter((line) => !/\.test\.tsx?$/.test(line) || !fs.existsSync(path.join(repo, line)))).toEqual([]);
      expect(lines).toEqual(sorted([...new Set(lines)]));
      expect(lines).toEqual(expect.arrayContaining([...ALWAYS, 'tests/unit/rel/imports-old.test.ts']));
      expect(run.stderr).toContain('NOISE-FROM-CONFIG');
      expect(run.stderr).toContain('selfcheck base=base ');
    },
    REAL_SHELL_TEST_TIMEOUT_MS
  );

  it(
    'I3: 長い一覧の書き込みが上限で切れたら exit 2 と理由。切れなければ全部の行',
    () => {
      const runner = longRunner();
      const out = path.join(path.dirname(runner), 'out.txt');
      const whole = bash('"$1" "$2" > "$3"', runner, out);
      expect(whole.status, whole.stderr).toBe(0);
      const full = fs.statSync(out).size;
      expect(fs.readFileSync(out, 'utf8').trimEnd().split('\n').length).toBe(LONG + ALWAYS.length + 1 + 1);

      const cut = bash('ulimit -f 40; "$1" "$2" > "$3"', runner, out);
      expect(cut.status, cut.stderr).toBe(2);
      expect(cut.stderr).toContain('could not write the list');
      expect(fs.statSync(out).size).toBeGreaterThan(0);
      expect(fs.statSync(out).size).toBeLessThan(full);
    },
    REAL_SHELL_TEST_TIMEOUT_MS
  );

  it(
    'I3: 読み手の遅いパイプでも、全部の行が届いて exit 0',
    () => {
      const run = bash('"$1" "$2" | { sleep 4; cat; }; exit "${PIPESTATUS[0]}"', longRunner());
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trimEnd().split('\n').length).toBe(LONG + ALWAYS.length + 1 + 1);
    },
    REAL_SHELL_TEST_TIMEOUT_MS
  );
});

/** Written to stderr by the fake right before its late process.exit(0): the row is void without it. */
const LATE_EXIT = 'LATE-EXIT-0';

/** What the fake `vitest/node` does when the tool asks it for the related set, by ending. */
const FAKE_VITEST: Partial<Record<Ending, string>> = {
  throws: "throw new Error('no config');",
  'never settles': 'await never;',
  'exit(0) midway': 'process.exit(0);',
  // Past the tool's own catch, before its last write calls back.
  'throws, then exit(0)':
    `let late = Promise.resolve(); for (let i = 0; i < 30; i++) late = late.then(() => {}); late.then(() => { writeSync(2, '${LATE_EXIT}\\n'); process.exit(0); }); throw new Error('no config');`,
  'error swallowed': "process.on('uncaughtException', () => {}); setImmediate(() => { throw new Error('lost'); }); await never;",
  'late listener sets 0': "process.on('exit', () => { process.exitCode = 0; }); await never;",
  SIGTERM: "setTimeout(() => {}, 30_000); process.kill(process.pid, 'SIGTERM'); await never;",
  'write cut short': "return api(Array.from({ length: 5000 }, (_, i) => `a-rather-long-directory-name/file-${i}`));",
  'listeners removed': "process.removeAllListeners('exit'); await never;",
  'reallyExit(0)': 'process.reallyExit(0);',
};

const TOOL_CALL = 'node scripts/run-related-unit-tests.mjs';

defineTableTest<Ended>({
  name: '#4868 I3（先に赤の行を含む）: 終わり方ごとに、欠けた一覧で vitest が始まらない（vitest/node と npx は偽の部品）',
  axes: { ending: { values: Object.keys(ENDINGS), neutral: 'normal', label: String } },
  oracle: endingOracle,
  run: ({ ending }) => {
    // The product's own file as a process of its own: its entry, its `.then`, its last flush.
    put(repo, 'scripts/run-related-unit-tests.mjs', fs.readFileSync(SCRIPT, 'utf8'));
    commit(repo);
    git(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
    put(repo, 'src/lib/deep/old.ts', 'export const old = 2;\n');
    commit(repo);
    fs.mkdirSync(path.join(repo, 'node_modules/vitest'), { recursive: true });
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules/typescript'), path.join(repo, 'node_modules/typescript'));
    put(repo, 'node_modules/vitest/package.json', '{ "name": "vitest", "type": "module", "exports": { "./node": "./node.mjs" } }\n');
    put(
      repo,
      'node_modules/vitest/node.mjs',
      [
        "import { writeSync } from 'node:fs';",
        'const never = new Promise(() => {});',
        'const api = (names) => ({',
        '  getRelevantTestSpecifications: async () => names.map((name) => ({ moduleId: `${process.cwd()}/tests/unit/${name}.test.ts` })),',
        '  close: async () => {},',
        '});',
        'export async function createVitest() {',
        `  ${FAKE_VITEST[ending as Ending] ?? ''}`,
        "  return api(['rel/imports-old']);",
        '}',
        '',
      ].join('\n')
    );
    if (ending === 'uncommitted') put(repo, 'src/lib/deep/new.ts', 'void 0;\n');

    const bin = tempDir('cm-selfcheck-4868-bin-');
    const calls = path.join(bin, 'calls.txt');
    const out = path.join(bin, 'out.txt');
    fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\necho started >> '${calls}'\n`, { mode: 0o755 });
    fs.symlinkSync(repo, path.join(bin, 'link'));
    // This node, whatever PATH holds. `exec` keeps the pid, so a signal is the tool's own.
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });

    const limit = ending === 'write cut short' ? 'ulimit -f 40; ' : '';
    const call = ending === 'through a symlink' ? `node '${bin}/link/scripts/run-related-unit-tests.mjs'` : TOOL_CALL;
    const bash = (line: string) => {
      const run = spawnSync('bash', ['-c', line], {
        cwd: repo,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin },
        encoding: 'utf8',
        timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
      });
      expect(run.error, run.stderr).toBeUndefined();
      return run;
    };
    const tool = bash(`${limit}${call} --list-selfcheck --base origin/develop > '${out}'; exit $?`);
    const text = fs.readFileSync(out, 'utf8');

    const command = WORKER_SELF_CHECK_COMMANDS[0];
    expect(command.split(TOOL_CALL).length, 'the goal calls the tool once').toBe(2);
    const line = bash(limit + command.replace(TOOL_CALL, () => call));
    // A tool that ended without a list says why, once; twice when exit(0) wiped the code of a failure already told.
    const reasons = tool.stderr.match(/list-selfcheck: /g)?.length ?? 0;
    if (ending === 'throws, then exit(0)') {
      expect([1, 2], tool.stderr).toContain(reasons);
      // It did call exit(0), and only after the tool had caught the failure and said so.
      const told = tool.stderr.indexOf('list-selfcheck: no config');
      expect(told, tool.stderr).toBeGreaterThanOrEqual(0);
      expect(tool.stderr.indexOf(LATE_EXIT), tool.stderr).toBeGreaterThan(told);
    }
    if (ending !== 'throws, then exit(0)' && (tool.status === 2 || tool.status === 3)) expect(reasons, tool.stderr).toBe(1);
    return {
      exit: tool.status ?? -1,
      last: text.endsWith(`\n${LAST_LINE}\n`),
      starts: fs.existsSync(calls),
      green: line.status === 0,
    };
  },
});

describe('#4868 I6: 禁止は新しい口の分しか緩まない', () => {
  const listed = (command: string) =>
    WORKER_FORBIDDEN_COMMANDS.some((entry: string) => command === entry || command.startsWith(`${entry} `));

  it.each(FORMS)('$label', async ({ command, listed: isListed, refused }) => {
    // Every one of them was forbidden by the entry this change replaces.
    expect(command === OLD_FORBIDDEN_ENTRY || command.startsWith(`${OLD_FORBIDDEN_ENTRY} `)).toBe(true);
    expect(listed(command)).toBe(isListed);
    if (refused) {
      const argv = command.slice(OLD_FORBIDDEN_ENTRY.length).split(' ').filter(Boolean);
      expect(await ask(argv)).toMatchObject({ exit: 2, stdout: '', started: 0, records: 0 });
      expect(git(repo, 'status', '--porcelain')).toBe('');
    }
  });

  it('対照: 一覧にも無く道具も断らない形は、新しい口の 1 つだけ', () => {
    expect(FORMS.filter((form) => !form.listed && !form.refused).map((form) => form.label)).toEqual(['the new mouth']);
  });
});

describe('#4868 雛形（先に赤）', () => {
  const goal = () =>
    buildContract(normalizeConfig({ issue: 4868, title: 't', kind: 'feature', agent: 'claude', model: 'opus', scope: ['scripts/**'] })).goal;

  it('契約の goal に新しいコマンドが在り、禁止の語はどれもその中に無い', () => {
    expect(WORKER_SELF_CHECK_COMMANDS[0]).toBe(SELF_CHECK_LINE);
    expect(goal()).toContain(`\`${SELF_CHECK_LINE}\``);
    expect(WORKER_FORBIDDEN_COMMANDS.filter((entry: string) => SELF_CHECK_LINE.includes(entry))).toEqual([]);
  });

  it('goal は、コミットの後に流す事・exit 3・照らす数・1 ファイルの例外・背景の例外を言う', () => {
    const text = goal();
    for (const words of ['コミットの後', 'exit 3', '`--amend`', '`base=`', '`test-files=`', '行が無い', '`git status --porcelain`', '`STOP`', '`| tee`', '`npx vitest run <試験のファイル>`', '手番を終えずに']) {
      expect(text).toContain(words);
    }
  });

  it.each([
    ['一覧の道具が落ちる', 'echo tests/unit/partial.test.ts; exit 3', 'exit 0', 3, 0],
    ['exit 0 でも最後の行が無い', 'echo tests/unit/a.test.ts', 'exit 0', 'non-zero', 0],
    ['exit 0 で 0 行', 'exit 0', 'exit 0', 'non-zero', 0],
    ['最後の行が在っても exit 3', 'echo tests/unit/docs; exit 3', 'exit 0', 3, 0],
    ['一覧が出て、試験が赤', 'echo tests/unit/a.test.ts; echo tests/unit/docs', 'exit 1', 'non-zero', 1],
    ['一覧が出て、試験が緑', 'echo tests/unit/a.test.ts; echo tests/unit/docs', 'exit 0', 0, 1],
  ])('1 行のコマンドの exit: %s', (_label, tool, vitest, exit, starts) => {
    const bin = tempDir('cm-selfcheck-4868-bin-');
    const calls = path.join(bin, 'calls.txt');
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\n${tool}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\necho "$@" >> '${calls}'\n${vitest}\n`, { mode: 0o755 });
    const run = spawnSync('bash', ['-c', WORKER_SELF_CHECK_COMMANDS[0]], {
      cwd: repo,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin },
      encoding: 'utf8',
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    });
    if (exit === 'non-zero') expect(run.status).not.toBe(0);
    else expect(run.status, run.stderr).toBe(exit);
    const seen = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
    expect(seen).toEqual(starts === 0 ? [] : ['vitest run tests/unit/a.test.ts tests/unit/docs']);
  });
});
