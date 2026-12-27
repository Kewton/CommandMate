/**
 * run-preflight.mjs: the check to run right before a heavy run (Issue #5001).
 *
 * The product's `main(argv, deps)` is called directly, and every external call goes through the one
 * `deps.spawnSync` of this bench. `git` is the real one, on repositories under os.tmpdir() that are
 * made once and never written to by a row; a row may put one false answer in the place of one git call.
 * `commandmate` is always a fake that answers with raw text. Any other command fails the test. Nothing
 * reaches the real origin, a server, the network or a person's settings. Only B1, B21,
 * B40 and B55 start the product as a child.
 *
 * Each row up to B35 carries one mark: `[先に赤]` calls the product and was red until it existed, by the
 * value it observed and not by a failed import; `[対照]` checks the test's own tools and was green from the
 * start. The rows after B35 came with the product and carry none.
 *
 * What the product is held to here, beside the exits:
 *   - the line for people of a row starts with `<name>:`, and when the row disagrees it holds `given` and `found`
 *     as they are in the JSON;
 *   - in the JSON, `given` of `base` is the HEAD of the worktree and `found` the develop of the remote; the line
 *     for people calls them that;
 *   - a place is given and found as an absolute path; a thing that is not there is found as `missing`;
 *   - an Issue outside the range is given as the Issue and finds the range.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { walkTree } from '@tests/helpers/tolerant-walk';
import { main as productMain } from '../../../../scripts/orchestrate/run-preflight.mjs';
import {
  type Branch,
  type Named,
  type Names,
  type RowName,
  type RunPreflightObservation,
  ABSENT,
  OVERRIDE_REASON,
  runPreflightOracle,
} from './run-preflight-5001.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts');
const PRODUCT = path.join(SCRIPTS_DIR, 'orchestrate/run-preflight.mjs');

const WT = 'thing-issue-5001';
const TASK = 'task-5001';
const ISSUES = '4368-4370,5001';
const CONTRACT = '.commandmate/tasks/issue-5001.yaml';
const OTHER_CONTRACT = '.commandmate/tasks/other.yaml';
const ABSENT_CONTRACT = '.commandmate/tasks/absent.yaml';
const CHILD_TIMEOUT_MS = 60_000;

/** The variables that would point git at another repository than the one it is told. */
const GIT_PLACE_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];

// ---------------------------------------------------------------------------
// The repositories: made once, and only read by the rows
// ---------------------------------------------------------------------------

type Place =
  | Branch
  /** Contains the develop it fetched last, while the remote has moved on: that commit is not here. */
  | 'stale'
  /** As `stale`, with one commit in the middle of the history gone. */
  | 'broken'
  /** Contains the remote's develop, and has no `origin/develop` of its own. */
  | 'noref'
  /** One commit deep: HEAD is the remote's develop. */
  | 'shallow'
  /** One commit deep, and the remote has moved on. */
  | 'shallowStale'
  /** As `shallowStale`, with the new commit fetched one deep. */
  | 'shallowFetched'
  /** Contains develop, and has the two worktrees below. */
  | 'hub'
  /** A worktree of `hub` with a commit of its own: contains develop. */
  | 'linked'
  /** A worktree of `hub` that is one behind develop. */
  | 'linkedBehind'
  /** As `broken`, with a commit-graph written while the commit was there. */
  | 'graphBroken'
  /** As `diverged`, with HEAD replaced by a commit on top of develop. */
  | 'replaced';

let root: string;
let elsewhere: string;
let runDir: string;
/** The commits of develop, oldest first. `ahead.git` has all four, `origin.git` the first three. */
let commits: string[];
const temps: string[] = [];

const at = (place: Place): string => path.join(root, place);

function gitEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PATH: process.env.PATH,
    HOME: path.join(root, 'home'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    GIT_TEMPLATE_DIR: path.join(root, 'template'),
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2026-12-27T00:00:00Z',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_DATE: '2026-12-27T00:00:00Z',
  };
}

/** The real git, for the bench's own use. */
function rawGit(cwd: string, args: string[], extra: Record<string, string> = {}, input?: string) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...gitEnv(), ...extra },
    input,
    timeout: CHILD_TIMEOUT_MS,
  });
}

function git(cwd: string, ...args: string[]): string {
  const result = rawGit(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.status} ${result.stderr}`);
  return result.stdout.trim();
}

const headOf = (place: Place): string => git(at(place), 'rev-parse', 'HEAD');

function commit(cwd: string, message: string): string {
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function clone(place: Place, { from = 'origin.git', depth = 0 } = {}): string {
  const source = path.join(root, from);
  const shallow = depth > 0 ? ['--depth', String(depth), pathToFileURL(source).href] : [source];
  git(root, 'clone', '-q', '-b', 'develop', ...shallow, at(place));
  git(at(place), 'checkout', '-q', '-b', 'work');
  return at(place);
}

const pointAt = (place: Place, remote: string): string => git(at(place), 'remote', 'set-url', 'origin', path.join(root, remote));

function writeContracts(dir: string): void {
  fs.mkdirSync(path.join(dir, '.commandmate/tasks'), { recursive: true });
  for (const file of [CONTRACT, OTHER_CONTRACT]) fs.writeFileSync(path.join(dir, file), 'version: 1\n');
  fs.symlinkSync(path.join(root, 'outside.yaml'), path.join(dir, '.commandmate/tasks/linked.yaml'));
}

beforeAll(() => {
  root = fs.realpathSync(makeTempDir('run-preflight-5001-'));
  elsewhere = path.join(root, 'elsewhere');
  runDir = path.join(root, 'run');
  for (const dir of ['home', 'template', 'elsewhere/.commandmate/tasks', 'run/logs']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'outside.yaml'), 'version: 1\n');
  fs.writeFileSync(path.join(elsewhere, '.commandmate/tasks/only-here.yaml'), 'version: 1\n');
  fs.writeFileSync(path.join(runDir, 'taken.log'), 'an earlier run\n');
  fs.symlinkSync(path.join(root, 'nowhere.log'), path.join(runDir, 'dangling.log'));

  git(root, 'init', '-q', '--bare', '-b', 'develop', 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'develop', 'ahead.git');
  git(root, 'init', '-q', '-b', 'develop', 'seed');
  const seed = path.join(root, 'seed');
  commits = ['c1', 'c2', 'c3'].map((message) => commit(seed, message));
  git(seed, 'push', '-q', path.join(root, 'origin.git'), 'develop');
  commits.push(commit(seed, 'c4'));
  git(seed, 'push', '-q', path.join(root, 'ahead.git'), 'develop');

  commit(clone('contains'), 'own');
  git(clone('behind'), 'reset', '-q', '--hard', commits[1]);
  git(clone('diverged'), 'reset', '-q', '--hard', commits[1]);
  commit(at('diverged'), 'own');
  commit(clone('unreadable'), 'own');
  pointAt('unreadable', 'no-such.git');

  for (const place of ['stale', 'broken'] as const) {
    commit(clone(place), 'own');
    pointAt(place, 'ahead.git');
  }
  fs.rmSync(path.join(at('broken'), '.git/objects', commits[1].slice(0, 2), commits[1].slice(2)));

  commit(clone('noref'), 'own');
  git(at('noref'), 'remote', 'set-head', 'origin', '--delete');
  git(at('noref'), 'update-ref', '-d', 'refs/remotes/origin/develop');

  clone('shallow', { depth: 1 });
  clone('shallowStale', { depth: 1 });
  pointAt('shallowStale', 'ahead.git');
  clone('shallowFetched', { depth: 1 });
  git(at('shallowFetched'), 'remote', 'set-url', 'origin', pathToFileURL(path.join(root, 'ahead.git')).href);
  git(at('shallowFetched'), 'fetch', '-q', '--depth', '1', 'origin', 'develop');

  commit(clone('hub'), 'own');
  git(at('hub'), 'worktree', 'add', '-q', '-b', 'linked', at('linked'), 'HEAD');
  commit(at('linked'), 'own in the worktree');
  git(at('hub'), 'worktree', 'add', '-q', '-b', 'linked-behind', at('linkedBehind'), commits[1]);

  commit(clone('graphBroken'), 'own');
  pointAt('graphBroken', 'ahead.git');
  git(at('graphBroken'), 'commit-graph', 'write', '--reachable');
  fs.rmSync(path.join(at('graphBroken'), '.git/objects', commits[1].slice(0, 2), commits[1].slice(2)));

  git(clone('replaced'), 'reset', '-q', '--hard', commits[1]);
  commit(at('replaced'), 'own');
  git(at('replaced'), 'replace', 'HEAD', git(at('replaced'), 'commit-tree', 'HEAD^{tree}', '-p', commits[2], '-m', 'own'));
  git(root, 'init', '-q', '--bare', '-b', 'develop', 'old.git');
  git(seed, 'push', '-q', path.join(root, 'old.git'), `${commits[1]}:refs/heads/develop`);
  fs.writeFileSync(path.join(root, 'grafts'), `${headOf('diverged')} ${commits[2]}\n`);

  const places: Place[] = [
    'contains', 'behind', 'diverged', 'unreadable', 'stale', 'broken', 'noref', 'shallow', 'shallowStale', 'shallowFetched',
    'linked', 'linkedBehind', 'graphBroken', 'replaced',
  ];
  for (const place of places) writeContracts(at(place));
  fs.symlinkSync(at('contains'), path.join(root, 'link-to-contains'));
});

afterEach(() => {
  for (const dir of temps.splice(0)) removeTempDir(dir);
});

afterAll(() => {
  removeTempDir(root);
});

function mkTemp(): string {
  const dir = fs.realpathSync(makeTempDir('run-preflight-5001-row-'));
  temps.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// The bench: one `spawnSync`, one `fs`
// ---------------------------------------------------------------------------

interface Answer {
  status: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  error?: { code: string };
}
interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  timeout?: number;
}
interface Call {
  /** The command with its arguments, as one line. */
  line: string;
  input: string | null;
  timeout: number | null;
  env: Record<string, string | undefined>;
}
interface World {
  place: Place;
  /** The place that is given, when it is not the clone itself. */
  worktree?: string;
  /** Where the product is run from. */
  cwd?: string;
  ls?: Answer;
  task?: Answer;
  /** Takes one git call, without its `-C <place>` and its `-c <setting>`, before the real git does. */
  git?: (args: string[]) => Answer | undefined;
  /** Everything at and below this place answers EACCES. */
  blocked?: string;
  env?: Record<string, string>;
}

const json = (value: unknown): Answer => ({ status: 0, signal: null, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' });
const text = (stdout: string): Answer => ({ status: 0, signal: null, stdout, stderr: '' });
const failed = (status: number): Answer => ({ status, signal: null, stdout: '', stderr: 'failed' });
const TIMED_OUT: Answer = { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } };
/** The whole answer is there, but a signal ended the child. */
const signalled = (answer: Answer): Answer => ({ ...answer, status: null, signal: 'SIGTERM' });

const worktreeOf = (world: World): string => world.worktree ?? at(world.place);

const lsRows = (listed: unknown): unknown[] => [
  { id: 'thing', name: 'develop', path: path.join(root, 'seed') },
  { id: WT, name: 'work', path: listed },
];
const lsAnswer = (listed: unknown): Answer => json(lsRows(listed));

/** What `commandmate task show` prints around the values that are read. */
const taskAnswer = (over: Record<string, unknown> = {}): Answer =>
  json({ task: { id: TASK, worktreeId: WT, contractPath: CONTRACT, status: 'open', ...over }, runs: [] });

function answerCommandmate(world: World, args: string[]): Answer | undefined {
  const line = args.join(' ');
  if (line === 'ls --json') return world.ls ?? lsAnswer(worktreeOf(world));
  if (line === `task show ${TASK} --json`) return world.task ?? taskAnswer();
  return undefined;
}

const withoutPlace = (args: string[]): string[] => (args[0] === '-C' || args[0] === '-c' ? withoutPlace(args.slice(2)) : args);

function benchSpawn(world: World, calls: Call[], unexpected: string[]) {
  return (command: string, args: string[], options: SpawnOptions = {}): unknown => {
    const line = [command, ...args].join(' ');
    calls.push({ line, input: options.input ?? null, timeout: options.timeout ?? null, env: { ...options.env } });
    if (command === 'git' && options.env !== undefined) {
      // The limit is recorded above; a busy machine must not turn it into an answer.
      return world.git?.(withoutPlace(args)) ?? spawnSync(command, args, { ...options, env: options.env as NodeJS.ProcessEnv, timeout: CHILD_TIMEOUT_MS });
    }
    const answer = command === 'commandmate' ? answerCommandmate(world, args) : undefined;
    if (answer === undefined) unexpected.push(line);
    return answer ?? { status: null, signal: null, stdout: '', stderr: '', error: { code: 'ENOENT' } };
  };
}

type AnyFunction = (...args: unknown[]) => unknown;

/** The real fs, where every function that touches `blocked` or below fails as it does without the permission. */
function blockedFs(blocked: string | undefined): typeof fs {
  if (blocked === undefined) return fs;
  const touches = (place: unknown): boolean =>
    typeof place === 'string' && (path.resolve(place) === blocked || path.resolve(place).startsWith(blocked + path.sep));
  const wrap = (fn: AnyFunction, name: string): AnyFunction =>
    new Proxy(fn, {
      apply(target, _self, args: unknown[]) {
        if (!touches(args[0])) return Reflect.apply(target, fs, args);
        if (name === 'existsSync') return false;
        throw Object.assign(new Error(`EACCES: permission denied, ${name} '${String(args[0])}'`), { code: 'EACCES' });
      },
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        return key === 'native' && typeof value === 'function' ? wrap(value as AnyFunction, name) : value;
      },
    });
  return new Proxy(fs, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? wrap(value as AnyFunction, String(key)) : value;
    },
  });
}

// ---------------------------------------------------------------------------
// The product, and what one run of it shows
// ---------------------------------------------------------------------------

type Main = (argv: string[], deps: Record<string, unknown>) => number;

interface Row {
  name: string;
  answer: string;
  kind: string | null;
  given: string | null;
  found: string | null;
  reason: string | null;
  override: string | null;
  used: boolean;
}
interface Report {
  exit: number | null;
  develop: string | null;
  head: string | null;
  rows: Row[];
}
interface Run {
  missing: boolean;
  code: number | null;
  json: Report;
  /** The lines of stdout, and of stderr. */
  out: string[];
  err: string[];
  calls: Call[];
}

/** What stands for the JSON when there is none: every value differs from every expectation. */
const NO_REPORT: Report = { exit: null, develop: '(no report)', head: '(no report)', rows: [] };
const NO_ROW: Row = {
  name: '(no report)',
  answer: '(no report)',
  kind: '(no report)',
  given: '(no report)',
  found: '(no report)',
  reason: '(no report)',
  override: '(no report)',
  used: false,
};

async function loadMain(): Promise<Main | null> {
  return productMain as Main;
}

type Key = 'wt' | 'worktree' | 'run-dir' | 'issues' | 'issue' | 'head' | 'log' | 'contract' | 'task';
/** `null` leaves the key out. */
type Given = Partial<Record<Key, string | null>>;

function request(world: World, given: Given = {}, overrides: string[] = []): string[] {
  const all: Record<Key, string | null> = {
    wt: WT,
    worktree: worktreeOf(world),
    'run-dir': runDir,
    issues: ISSUES,
    issue: '5001',
    head: headOf(world.place),
    log: path.join(runDir, 'verify.log'),
    contract: CONTRACT,
    task: TASK,
    ...given,
  };
  return [
    ...Object.entries(all).flatMap(([key, value]) => (value === null ? [] : [`--${key}`, value])),
    ...overrides.flatMap((override) => ['--override', override]),
  ];
}

const BASE_OVERRIDE = [`base=${OVERRIDE_REASON}`];

async function runArgv(world: World, argv: string[]): Promise<Run> {
  const main = await loadMain();
  const calls: Call[] = [];
  if (main === null) return { missing: true, code: null, json: NO_REPORT, out: [], err: [], calls };
  const out: string[] = [];
  const err: string[] = [];
  const unexpected: string[] = [];
  const code = main(argv, {
    spawnSync: benchSpawn(world, calls, unexpected),
    cwd: world.cwd ?? elsewhere,
    env: { ...gitEnv(), ...world.env },
    fs: blockedFs(world.blocked),
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(...line.split('\n')),
  });
  expect(unexpected, 'a call that is not a read of git, `ls --json` or `task show --json`').toEqual([]);
  const report = argv.includes('--json') && out.length > 0 ? (JSON.parse(out.join('\n')) as Report) : NO_REPORT;
  return { missing: false, code, json: report, out, err, calls };
}

const run = (world: World, given: Given = {}, overrides: string[] = []): Promise<Run> =>
  runArgv(world, [...request(world, given, overrides), '--json']);

const rowOf = (result: Run, name: RowName): Row => result.json.rows.find((row) => row.name === name) ?? NO_ROW;

/** The line for people that belongs to one row. */
const lineOf = (result: Run, name: RowName): string => result.err.find((line) => line.startsWith(`${name}:`)) ?? '(no such line)';

/** The exit with the answers of the rows that are asked for. */
function seen(result: Run, ...names: RowName[]): Record<string, unknown> {
  return { exit: result.code, ...Object.fromEntries(names.map((name) => [name, rowOf(result, name).answer])) };
}

function namedOf(result: Run, name: RowName): Named {
  const { given, found } = rowOf(result, name);
  const line = lineOf(result, name);
  return { given, found, shown: given !== null && found !== null && line.includes(given) && line.includes(found) };
}

const names = (given: string, found: string): Named => ({ given, found, shown: true });

const overriddenRows = (result: Run): { override: string[]; used: string[] } => ({
  override: result.json.rows.filter((row) => row.override !== null).map((row) => row.name),
  used: result.json.rows.filter((row) => row.used).map((row) => row.name),
});

/** Every file under the bench with its size and its time, and every ref of the repositories. */
function snapshot(place: Place): { files: string[]; refs: string[] } {
  const files: string[] = [];
  walkTree(
    root,
    (full, _name, stat) => {
      files.push(`${path.relative(root, full)}${stat.isDirectory() ? '/' : ` ${stat.size} ${stat.mtimeMs}`}`);
    },
    { followSymlinks: false }
  );
  const refs = [at(place), path.join(root, 'origin.git'), path.join(root, 'ahead.git')].map((dir) => git(dir, 'for-each-ref'));
  return { files: files.sort(), refs };
}

// ---------------------------------------------------------------------------
// Table A
// ---------------------------------------------------------------------------

const TABLE_NAMES: Record<Names, () => { world?: Partial<World>; given?: Given }> = {
  none: () => ({}),
  record: () => ({ given: { log: path.join(runDir, 'taken.log') } }),
  contract: () => ({ given: { contract: ABSENT_CONTRACT }, world: { task: taskAnswer({ contractPath: ABSENT_CONTRACT }) } }),
  path: () => ({ world: { ls: lsAnswer(elsewhere) } }),
  unreadable: () => ({ world: { ls: failed(1) } }),
};

async function observe(row: Record<string, unknown>): Promise<RunPreflightObservation> {
  const place = row.branch as Branch;
  const { world, given } = TABLE_NAMES[row.names as Names]();
  const result = await run({ place, ...world }, given, row.override === 'base' ? BASE_OVERRIDE : []);
  if (result.missing) return { missing: true };

  const marks = new Map<string | null, string>([
    [headOf(place), '<head>'],
    [commits[2], '<develop>'],
    [at(place), '<worktree>'],
    [elsewhere, '<elsewhere>'],
    [path.join(runDir, 'taken.log'), '<taken log>'],
    [path.join(at(place), ABSENT_CONTRACT), '<absent contract>'],
  ]);
  const marked = (value: string | null): string | null => marks.get(value) ?? value;
  return {
    missing: false,
    exit: result.code,
    reported: result.json.exit,
    rows: result.json.rows.map(({ name, answer, kind, override, used }) => {
      const named = namedOf(result, name as RowName);
      return {
        name,
        answer,
        kind,
        override,
        used,
        named: answer === 'mismatch' ? { ...named, given: marked(named.given), found: marked(named.found) } : null,
      };
    }),
  };
}

defineTableTest<RunPreflightObservation>({
  name: '[先に赤] table A: the state of the branch x the names x the override (#5001)',
  axes: {
    branch: { values: ['contains', 'behind', 'diverged', 'unreadable'], neutral: 'contains' },
    names: { values: ['none', 'record', 'contract', 'path', 'unreadable'], neutral: 'none' },
    override: { values: ['none', 'base'], neutral: 'none' },
  },
  oracle: runPreflightOracle,
  run: observe,
});

// ---------------------------------------------------------------------------
// Table B: in front of a heavy run
// ---------------------------------------------------------------------------

const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

function writeExecutable(file: string, body: string): void {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** The real path of a command on this machine's PATH. */
function commandPath(name: string): string {
  const found = (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
  if (found === undefined) throw new Error(`${name} is not on PATH`);
  return found;
}

/** `<the product> … && <a run that leaves a mark and ends 20>` in a real sh. */
function chain(world: World, argv: string[]): { marks: number; code: number | null } {
  const dir = mkTemp();
  const bin = path.join(dir, 'bin');
  const marks = path.join(dir, 'marks');
  for (const made of [bin, marks]) fs.mkdirSync(made);
  writeExecutable(path.join(bin, 'git'), `exec ${quoted(commandPath('git'))} "$@"`);
  writeExecutable(path.join(bin, 'node'), `exec ${quoted(process.execPath)} "$@"`);
  const print = (answer: Answer | undefined): string => `printf '%s' ${quoted(answer?.stdout ?? '')}`;
  writeExecutable(
    path.join(bin, 'commandmate'),
    [
      'case "$*" in',
      `  'ls --json') ${print(answerCommandmate(world, ['ls', '--json']))} ;;`,
      `  'task show ${TASK} --json') ${print(answerCommandmate(world, ['task', 'show', TASK, '--json']))} ;;`,
      '  *) exit 97 ;;',
      'esac',
    ].join('\n')
  );
  const heavy = path.join(dir, 'heavy.sh');
  writeExecutable(heavy, `: > ${quoted(marks)}/$$\nexit 20`);
  const line = `node ${[PRODUCT, ...argv].map(quoted).join(' ')} && ${quoted(heavy)}`;
  const child = spawnSync('/bin/sh', ['-c', line], {
    cwd: elsewhere,
    encoding: 'utf8',
    env: { ...gitEnv(), PATH: bin },
    timeout: CHILD_TIMEOUT_MS,
  });
  return { marks: fs.readdirSync(marks).length, code: child.status };
}

describe('in front of a heavy run (#5001)', () => {
  it.each([
    { title: 'the branch is behind', place: 'behind', given: {}, code: 63 },
    { title: 'the remote cannot be read', place: 'unreadable', given: {}, code: 61 },
    { title: 'a key is left out', place: 'contains', given: { 'run-dir': null }, code: 2 },
  ] satisfies { title: string; place: Place; given: Given; code: number }[])(
    '[先に赤] B1 $title: the run does not start, and the line ends $code',
    ({ place, given, code }) => {
      expect(chain({ place }, request({ place }, given))).toEqual({ marks: 0, code });
    }
  );

  it('[先に赤] B1 everything agrees: the run starts once, and the line ends with its own 20', () => {
    expect(chain({ place: 'contains' }, request({ place: 'contains' }))).toEqual({ marks: 1, code: 20 });
  });

  it('B55 a name disagrees, the contract is not there: the run does not start, and the line ends 63', () => {
    const world: World = { place: 'contains', task: taskAnswer({ contractPath: ABSENT_CONTRACT }) };
    expect(chain(world, request(world, { contract: ABSENT_CONTRACT }))).toEqual({ marks: 0, code: 63 });
  });

  it('[先に赤] B21 as a real child without arguments it exits 2 and prints no report', () => {
    const child = spawnSync(process.execPath, [PRODUCT], {
      cwd: elsewhere,
      encoding: 'utf8',
      env: { ...gitEnv(), PATH: path.join(root, 'template') },
      timeout: CHILD_TIMEOUT_MS,
    });
    expect({ code: child.status, out: child.stdout }).toEqual({ code: 2, out: '' });
  });

  it('B40 started through a symlink without arguments it still runs: 2 with its usage, not a silent 0', () => {
    const link = path.join(mkTemp(), 'linked.mjs');
    fs.symlinkSync(PRODUCT, link);
    const child = spawnSync(process.execPath, [link], {
      cwd: elsewhere,
      encoding: 'utf8',
      env: { ...gitEnv(), PATH: path.join(root, 'template') },
      timeout: CHILD_TIMEOUT_MS,
    });
    expect({ code: child.status, out: child.stdout, usage: child.stderr.includes('usage: run-preflight.mjs') }).toEqual({
      code: 2,
      out: '',
      usage: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Table B: the branch
// ---------------------------------------------------------------------------

const isLsRemote = (args: string[]): boolean => args[0] === 'ls-remote';
const isCatFile = (args: string[]): boolean => args[0] === 'cat-file';
const isReadHead = (args: string[]): boolean => args[0] === 'rev-parse' && args[args.length - 1].startsWith('HEAD');
/** The question whether HEAD holds the remote's develop; not the one the other way round. */
const isContains = (args: string[]): boolean => args[0] === 'merge-base' && commits.slice(2).includes(args[2]);

const instead =
  (matches: (args: string[]) => boolean, answer: Answer): World['git'] =>
  (args) =>
    matches(args) ? answer : undefined;

describe('the branch and the develop of the remote (#5001)', () => {
  it('[対照] the four branches are what their names say', () => {
    const sides = (place: Place): string => git(at(place), 'rev-list', '--left-right', '--count', `HEAD...${commits[2]}`);
    expect({ contains: sides('contains'), behind: sides('behind'), diverged: sides('diverged') }).toEqual({
      contains: '1\t0',
      behind: '0\t1',
      diverged: '1\t1',
    });
    expect(rawGit(at('unreadable'), ['ls-remote', '--exit-code', 'origin', 'refs/heads/develop']).status).toBe(128);
  });

  it('[対照] B2 the history of the broken clone cannot be read to its end, and that of the stale one can', () => {
    expect(rawGit(at('stale'), ['rev-list', '--count', 'HEAD']).stdout.trim()).toBe('4');
    expect(rawGit(at('broken'), ['rev-list', '--count', 'HEAD']).status).not.toBe(0);
    for (const place of ['stale', 'broken'] as const) {
      expect(rawGit(at(place), ['cat-file', '--batch-check'], {}, `${commits[3]}\n`).stdout).toBe(`${commits[3]} missing\n`);
    }
  });

  it('[先に赤] B2 the commit is not here and the history is whole: 63, with the fetch to run first', async () => {
    const result = await run({ place: 'stale' });
    expect({ ...seen(result, 'base'), kind: rowOf(result, 'base').kind }).toEqual({ exit: 63, base: 'mismatch', kind: 'not-contained' });
    expect(namedOf(result, 'base')).toEqual(names(headOf('stale'), commits[3]));
    expect(lineOf(result, 'base')).toContain('git fetch origin develop');
  });

  it('[先に赤] B2 the commit is not here and the history is broken: 61', async () => {
    const result = await run({ place: 'broken' });
    expect({ ...seen(result, 'base'), kind: rowOf(result, 'base').kind }).toEqual({ exit: 61, base: 'unreadable', kind: null });
  });

  it('[対照] B3 the develop fetched last is in the branch, and is not the one of the remote', () => {
    expect(rawGit(at('stale'), ['merge-base', '--is-ancestor', 'refs/remotes/origin/develop', 'HEAD']).status).toBe(0);
    expect(git(at('stale'), 'rev-parse', 'refs/remotes/origin/develop')).toBe(commits[2]);
    expect(git(at('stale'), 'ls-remote', 'origin', 'refs/heads/develop')).toBe(`${commits[3]}\trefs/heads/develop`);
  });

  it('[先に赤] B3 the remote is asked, not the ref fetched last: 63', async () => {
    const result = await run({ place: 'stale' });
    expect({ exit: result.code, develop: result.json.develop, head: result.json.head }).toEqual({
      exit: 63,
      develop: commits[3],
      head: headOf('stale'),
    });
  });

  it('[先に赤] B4 without a ref fetched last, a branch that holds the commit is 0', async () => {
    expect(git(at('noref'), 'for-each-ref', 'refs/remotes')).toBe('');
    expect(seen(await run({ place: 'noref' }), 'base')).toEqual({ exit: 0, base: 'ok' });
  });

  it.each([
    { title: 'fails with 128', answer: () => failed(128) },
    { title: 'finds no such branch', answer: () => failed(2) },
    { title: 'times out', answer: () => TIMED_OUT },
    { title: 'is 0 and empty', answer: () => text('') },
    { title: 'is 0 and not 40 digits', answer: () => text(`${commits[2].slice(0, 12)}\trefs/heads/develop\n`) },
    {
      title: 'is 0 and two lines',
      answer: () => text(`${commits[2]}\trefs/heads/develop\n${commits[1]}\trefs/heads/develop\n`),
    },
  ])('[先に赤] B5 the answer of the remote $title: 61', async ({ answer }) => {
    const result = await run({ place: 'contains', git: instead(isLsRemote, answer()) });
    const { kind, found } = rowOf(result, 'base');
    expect({ ...seen(result, 'base'), kind, found, develop: result.json.develop }).toEqual({
      exit: 61,
      base: 'unreadable',
      kind: null,
      found: null,
      develop: null,
    });
  });

  it('[対照] B6 the shallow clones are shallow, and in the fetched one git says the new commit is on another line', () => {
    for (const place of ['shallow', 'shallowStale', 'shallowFetched'] as const) {
      expect(git(at(place), 'rev-parse', '--is-shallow-repository')).toBe('true');
    }
    expect(rawGit(at('shallowFetched'), ['merge-base', '--is-ancestor', commits[3], 'HEAD']).status).toBe(1);
    expect(rawGit(at('shallowFetched'), ['merge-base', '--is-ancestor', 'HEAD', commits[3]]).status).toBe(1);
  });

  it.each([
    { title: 'the commit is not here', place: 'shallowStale', exit: 61, base: 'unreadable' },
    { title: 'the commit is here, on a line that was cut', place: 'shallowFetched', exit: 61, base: 'unreadable' },
    { title: 'the commit is HEAD itself', place: 'shallow', exit: 0, base: 'ok' },
  ] satisfies { title: string; place: Place; exit: number; base: string }[])(
    '[先に赤] B6 a shallow clone, and $title: $exit',
    async ({ place, exit, base }) => {
      expect(seen(await run({ place }), 'base')).toEqual({ exit, base });
    }
  );

  it.each([
    { title: 'cat-file answers with unknown words', matches: isCatFile, answer: text('something else\n') },
    { title: 'cat-file fails', matches: isCatFile, answer: failed(128) },
    { title: 'merge-base ends 128', matches: isContains, answer: failed(128) },
  ])('[先に赤] B24 $title: 61', async ({ matches, answer }) => {
    const result = await run({ place: 'contains', git: instead(matches, answer) });
    expect(seen(result, 'base')).toEqual({ exit: 61, base: 'unreadable' });
  });

  it.each([
    { title: 'given', head: undefined, answer: 'unreadable' },
    { title: 'none', head: 'none', answer: 'not-checked' },
  ])('[先に赤] B26 HEAD cannot be read, and --head is $title: 61, and base is not read as ok', async ({ head, answer }) => {
    const result = await run({ place: 'contains', git: instead(isReadHead, failed(128)) }, head === undefined ? {} : { head });
    expect({ ...seen(result, 'base', 'head'), reported: result.json.head }).toEqual({
      exit: 61,
      base: 'unreadable',
      head: answer,
      reported: null,
    });
  });

  it('[対照] B22 with GIT_DIR handed on, git answers for the other repository', () => {
    const other = path.join(at('behind'), '.git');
    const asked = rawGit(elsewhere, ['-C', at('contains'), 'rev-parse', 'HEAD'], { GIT_DIR: other });
    expect(asked.stdout.trim()).toBe(headOf('behind'));
    expect(headOf('behind')).not.toBe(headOf('contains'));
  });

  it('[先に赤] B22 variables that point git elsewhere are not handed on: the given worktree is read', async () => {
    const other = path.join(at('behind'), '.git');
    const env = {
      GIT_DIR: other,
      GIT_WORK_TREE: at('behind'),
      GIT_COMMON_DIR: other,
      GIT_INDEX_FILE: path.join(other, 'index'),
      GIT_OBJECT_DIRECTORY: path.join(other, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(other, 'objects'),
    };
    const result = await run({ place: 'contains', env });
    expect({ ...seen(result, 'base', 'path', 'head'), reported: result.json.head }).toEqual({
      exit: 0,
      base: 'ok',
      path: 'ok',
      head: 'ok',
      reported: headOf('contains'),
    });
    const handedOn = result.calls.flatMap((call) => GIT_PLACE_VARIABLES.filter((name) => call.env[name] !== undefined));
    expect(handedOn).toEqual([]);
  });

  it('B54 a worktree of `git worktree add` that holds develop: 0, read at its own HEAD', async () => {
    expect(fs.statSync(path.join(at('linked'), '.git')).isFile()).toBe(true);
    expect(headOf('linked')).not.toBe(headOf('hub'));
    const result = await run({ place: 'linked' });
    expect(seen(result, 'base', 'path', 'head', 'run-dir', 'record', 'contract', 'task')).toEqual({
      exit: 0,
      base: 'ok',
      path: 'ok',
      head: 'ok',
      'run-dir': 'ok',
      record: 'ok',
      contract: 'ok',
      task: 'ok',
    });
    expect(result.json.head).toBe(headOf('linked'));
  });

  it('B54 a worktree of `git worktree add` that is behind, of a clone that is not: 63, read at its own HEAD', async () => {
    expect(rawGit(at('hub'), ['merge-base', '--is-ancestor', commits[2], 'HEAD']).status).toBe(0);
    const result = await run({ place: 'linkedBehind' });
    expect({ ...seen(result, 'base', 'path', 'head'), kind: rowOf(result, 'base').kind, reported: result.json.head }).toEqual({
      exit: 63,
      base: 'mismatch',
      path: 'ok',
      head: 'ok',
      kind: 'behind',
      reported: commits[1],
    });
  });

  it.each([
    { title: 'without an override', overrides: [] },
    { title: 'with the override', overrides: BASE_OVERRIDE },
  ])('B62 a commit-graph hides that a commit of the history is gone, $title: 61', async ({ overrides }) => {
    expect(rawGit(at('graphBroken'), ['rev-list', '--count', 'HEAD']).status).toBe(0);
    expect(rawGit(at('graphBroken'), ['cat-file', '-e', commits[1]]).status).not.toBe(0);
    const result = await run({ place: 'graphBroken' }, {}, overrides);
    expect({ ...seen(result, 'base'), used: rowOf(result, 'base').used }).toEqual({ exit: 61, base: 'unreadable', used: false });
  });

  it('B63 the worktree takes develop in while the remote is asked: the commit that is shown is the one that is judged, 63', async () => {
    const dir = path.join(mkTemp(), 'moving');
    git(root, 'clone', '-q', '-b', 'develop', path.join(root, 'origin.git'), dir);
    git(dir, 'reset', '-q', '--hard', commits[1]);
    writeContracts(dir);
    let moved = false;
    const world: World = {
      place: 'behind',
      worktree: dir,
      git: (args) => {
        if (isLsRemote(args) && !moved) {
          moved = true;
          git(dir, 'merge', '-q', '--ff-only', commits[2]);
        }
        return undefined;
      },
    };
    const result = await run(world, { head: commits[1] });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(commits[2]);
    expect({ ...seen(result, 'base'), given: rowOf(result, 'base').given }).toEqual({ exit: 63, base: 'mismatch', given: commits[1] });
  });

  it.each([
    {
      title: 'GIT_CONFIG_COUNT points origin at an old one',
      place: 'diverged',
      env: () => ({
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${path.join(root, 'old.git')}.insteadOf`,
        GIT_CONFIG_VALUE_0: path.join(root, 'origin.git'),
      }),
    },
    {
      title: 'GIT_CONFIG_PARAMETERS points origin at an old one',
      place: 'diverged',
      env: () => ({ GIT_CONFIG_PARAMETERS: `'url.${path.join(root, 'old.git')}.insteadOf'='${path.join(root, 'origin.git')}'` }),
    },
    { title: 'GIT_GRAFT_FILE puts HEAD on top of develop', place: 'diverged', env: () => ({ GIT_GRAFT_FILE: path.join(root, 'grafts') }) },
    { title: 'refs/replace puts HEAD on top of develop', place: 'replaced', env: () => ({}) },
  ] satisfies { title: string; place: Place; env: () => Record<string, string> }[])(
    'B64 the branch has diverged and $title: still 63',
    async ({ place, env }) => {
      // Asked without any care, git says that the branch holds what the remote has.
      const remote = rawGit(at(place), ['ls-remote', 'origin', 'refs/heads/develop'], env()).stdout.slice(0, 40);
      expect(remote).toMatch(/^[0-9a-f]{40}$/);
      expect(rawGit(at(place), ['merge-base', '--is-ancestor', remote, 'HEAD'], env()).status).toBe(0);
      const result = await run({ place, env: env() });
      expect({ ...seen(result, 'base'), kind: rowOf(result, 'base').kind }).toEqual({ exit: 63, base: 'mismatch', kind: 'diverged' });
    }
  );

  it('B65 no child is given another setting, graft or shallow file, and every one reads the commits as they are', async () => {
    const env = {
      GIT_CONFIG_PARAMETERS: "'core.abbrev'='12'",
      GIT_CONFIG_COUNT: '0',
      GIT_GRAFT_FILE: path.join(root, 'grafts'),
      GIT_SHALLOW_FILE: path.join(root, 'no-such-shallow'),
    };
    const result = await run({ place: 'contains', env });
    expect(result.code).toBe(0);
    expect(result.calls.flatMap((call) => Object.keys(env).filter((name) => call.env[name] !== undefined))).toEqual([]);
    expect(result.calls.filter((call) => call.env.GIT_NO_REPLACE_OBJECTS !== '1')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Table B: the names and the places
// ---------------------------------------------------------------------------

describe('the worktree (#5001)', () => {
  it('[先に赤] B7 the list does not have the id: 63', async () => {
    const result = await run({ place: 'contains', ls: json([{ id: 'thing', path: at('contains') }]) });
    expect(seen(result, 'path')).toEqual({ exit: 63, path: 'mismatch' });
    expect(namedOf(result, 'path')).toEqual(names(at('contains'), ABSENT));
  });

  it('[先に赤] B7 the list has another place for the id: 63', async () => {
    const result = await run({ place: 'contains', ls: lsAnswer(at('behind')) });
    expect(seen(result, 'path')).toEqual({ exit: 63, path: 'mismatch' });
    expect(namedOf(result, 'path')).toEqual(names(at('contains'), at('behind')));
  });

  it.each(['given', 'listed'])('[先に赤] B7 the %s place is a symlink to the same worktree: ok', async (side) => {
    const link = path.join(root, 'link-to-contains');
    const world: World =
      side === 'given'
        ? { place: 'contains', worktree: link, ls: lsAnswer(at('contains')) }
        : { place: 'contains', ls: lsAnswer(link) };
    expect(seen(await run(world), 'path', 'base', 'contract')).toEqual({ exit: 0, path: 'ok', base: 'ok', contract: 'ok' });
  });

  it('[先に赤] B7 the list may be inside an object: ok', async () => {
    const result = await run({ place: 'contains', ls: json({ worktrees: lsRows(at('contains')) }) });
    expect(seen(result, 'path')).toEqual({ exit: 0, path: 'ok' });
  });

  it.each([
    { title: 'ls fails', row: 'path', world: () => ({ ls: failed(1) }) },
    { title: 'ls times out', row: 'path', world: () => ({ ls: TIMED_OUT }) },
    { title: 'ls is not JSON', row: 'path', world: () => ({ ls: text('ID  NAME\n') }) },
    { title: 'ls has no path for the id', row: 'path', world: () => ({ ls: lsAnswer(undefined) }) },
    { title: 'task show fails', row: 'task', world: () => ({ task: failed(1) }) },
    { title: 'task show times out', row: 'task', world: () => ({ task: TIMED_OUT }) },
    { title: 'task show is not JSON', row: 'task', world: () => ({ task: text('Task task-5001\n') }) },
    { title: 'task show has no worktree', row: 'task', world: () => ({ task: taskAnswer({ worktreeId: undefined }) }) },
  ] satisfies { title: string; row: RowName; world: () => Partial<World> }[])('[先に赤] B8 $title: 61', async ({ row, world }) => {
    const result = await run({ place: 'contains', ...world() });
    expect({ ...seen(result, row), found: rowOf(result, row).found }).toEqual({ exit: 61, [row]: 'unreadable', found: null });
  });

  it.each([
    { title: 'is not there', worktree: () => path.join(root, 'no-such-worktree'), found: () => ABSENT },
    { title: 'is a file', worktree: () => path.join(root, 'outside.yaml'), found: () => 'not a directory' },
    { title: 'is a folder inside the worktree', worktree: () => path.join(at('contains'), '.commandmate'), found: () => at('contains') },
  ])('[先に赤] B23 the given place $title: 63, and what would be read there is not checked', async ({ worktree, found }) => {
    const result = await run({ place: 'contains', worktree: worktree() });
    expect(seen(result, 'path', 'base', 'head', 'contract')).toEqual({
      exit: 63,
      path: 'mismatch',
      base: 'not-checked',
      head: 'not-checked',
      contract: 'not-checked',
    });
    expect(namedOf(result, 'path')).toEqual(names(worktree(), found()));
  });

  it('[先に赤] B14 --head is another commit: 63, and both are named', async () => {
    const other = 'a'.repeat(40);
    const result = await run({ place: 'contains' }, { head: other });
    expect(seen(result, 'head', 'base')).toEqual({ exit: 63, head: 'mismatch', base: 'ok' });
    expect(namedOf(result, 'head')).toEqual(names(other, headOf('contains')));
  });
});

describe('the run folder, the record and the log (#5001)', () => {
  it.each([
    { title: 'is not there, relative to where it is run', given: 'runs/2026-12-23', at: () => path.join(elsewhere, 'runs/2026-12-23'), found: ABSENT },
    { title: 'is a file', given: '../run/taken.log', at: () => path.join(runDir, 'taken.log'), found: 'not a directory' },
  ])('[先に赤] B9 --run-dir $title: 63, and nothing is made', async ({ given, at: place, found }) => {
    const before = snapshot('contains');
    const result = await run({ place: 'contains' }, { 'run-dir': given });
    expect(seen(result, 'run-dir')).toEqual({ exit: 63, 'run-dir': 'mismatch' });
    expect(namedOf(result, 'run-dir')).toEqual(names(place(), found));
    expect(snapshot('contains')).toEqual(before);
  });

  it.each([
    { title: 'is already there', log: 'taken.log', exit: 63, record: 'mismatch', found: 'taken.log' },
    { title: 'has no folder to be in', log: 'no-such/verify.log', exit: 63, record: 'mismatch', found: null },
    { title: 'is not there yet', log: 'logs/verify.log', exit: 0, record: 'ok', found: null },
  ])('[先に赤] B10 the log $title: $exit, and nothing is made', async ({ log, exit, record, found }) => {
    const before = snapshot('contains');
    const place = path.join(runDir, log);
    const result = await run({ place: 'contains' }, { log: place });
    expect(seen(result, 'record')).toEqual({ exit, record });
    if (record === 'mismatch') {
      expect(namedOf(result, 'record')).toEqual(names(place, found === null ? ABSENT : path.join(runDir, found)));
    }
    expect(snapshot('contains')).toEqual(before);
  });

  it('[先に赤] B27 the log is a symlink to nothing: it is already there, 63', async () => {
    const place = path.join(runDir, 'dangling.log');
    expect(fs.existsSync(place)).toBe(false);
    expect(seen(await run({ place: 'contains' }, { log: place }), 'record')).toEqual({ exit: 63, record: 'mismatch' });
  });

  it.each([
    { row: 'B11', issues: '4368-4370', issue: '4369', held: true },
    { row: 'B11', issues: '4368-4370', issue: '4371', held: false },
    { row: 'B11', issues: '4368,4370', issue: '4369', held: false },
    { row: 'B35', issues: '3869-3864-3865-3866', issue: '3865', held: true },
    { row: 'B35', issues: '3869-3864-3865-3866', issue: '3867', held: false },
    { row: 'B35', issues: '4370-4368', issue: '4369', held: false },
    { row: 'B35', issues: '4368-4370,4375', issue: '4369', held: true },
    { row: 'B35', issues: '4368-4370,4375', issue: '4375', held: true },
    { row: 'B35', issues: '4368-4370,4375', issue: '4372', held: false },
  ])('[先に赤] $row the range $issues holds #$issue: $held', async ({ issues, issue, held }) => {
    const result = await run({ place: 'contains' }, { issues, issue });
    expect(seen(result, 'record')).toEqual(held ? { exit: 0, record: 'ok' } : { exit: 63, record: 'mismatch' });
    if (!held) expect(namedOf(result, 'record')).toEqual(names(issue, issues));
  });

  it('B37 without a log the range is still read: an Issue outside it is 63, and both are named', async () => {
    const result = await run({ place: 'contains' }, { issues: '4368-4370', issue: '4371', log: 'none' });
    expect(seen(result, 'record')).toEqual({ exit: 63, record: 'mismatch' });
    expect(namedOf(result, 'record')).toEqual(names('4371', '4368-4370'));
  });

  it('B60 the record file may not be looked at, without a log: 61', async () => {
    const result = await run({ place: 'contains', blocked: path.join(runDir, 'run-4368-4370,5001.jsonl') }, { log: 'none' });
    expect(seen(result, 'record', 'run-dir')).toEqual({ exit: 61, record: 'unreadable', 'run-dir': 'ok' });
  });

  it('B60 the record file is a symlink to itself, without a log: 61', async () => {
    const dir = mkTemp();
    const file = path.join(dir, 'run-4368-4370,5001.jsonl');
    fs.symlinkSync(file, file);
    const result = await run({ place: 'contains' }, { 'run-dir': dir, log: 'none' });
    expect(seen(result, 'record', 'run-dir')).toEqual({ exit: 61, record: 'unreadable', 'run-dir': 'ok' });
  });

  it('B61 a folder has the name of the record file, without a log: 63, and it is named', async () => {
    const dir = mkTemp();
    const file = path.join(dir, 'run-4368-4370,5001.jsonl');
    fs.mkdirSync(file);
    const result = await run({ place: 'contains' }, { 'run-dir': dir, log: 'none' });
    expect(seen(result, 'record', 'run-dir')).toEqual({ exit: 63, record: 'mismatch', 'run-dir': 'ok' });
    expect(namedOf(result, 'record')).toEqual(names(file, 'not a file'));
  });
});

describe('the contract and the task (#5001)', () => {
  it.each([
    { title: 'is not there', contract: ABSENT_CONTRACT, task: ABSENT_CONTRACT, given: ABSENT_CONTRACT, found: () => ABSENT },
    { title: 'is outside by ../', contract: '../outside.yaml', task: '../outside.yaml', given: '../outside.yaml', found: () => path.join(root, 'outside.yaml') },
    {
      title: 'is outside by a symlink',
      contract: '.commandmate/tasks/linked.yaml',
      task: '.commandmate/tasks/linked.yaml',
      given: '.commandmate/tasks/linked.yaml',
      found: () => path.join(root, 'outside.yaml'),
    },
    { title: 'is not the one of the task', contract: CONTRACT, task: OTHER_CONTRACT, given: CONTRACT, found: () => path.join(at('contains'), OTHER_CONTRACT) },
  ])('[先に赤] B12 the contract $title: 63', async ({ contract, task, given, found }) => {
    const result = await run({ place: 'contains', task: taskAnswer({ contractPath: task }) }, { contract });
    expect(seen(result, 'contract', 'task')).toEqual({ exit: 63, contract: 'mismatch', task: 'ok' });
    expect(namedOf(result, 'contract')).toEqual(names(path.join(at('contains'), given), found()));
  });

  it('[先に赤] B13 the task is of another worktree: 63', async () => {
    const result = await run({ place: 'contains', task: taskAnswer({ worktreeId: 'thing-issue-4999' }) });
    expect(seen(result, 'task')).toEqual({ exit: 63, task: 'mismatch' });
    expect(namedOf(result, 'task')).toEqual(names(WT, 'thing-issue-4999'));
  });

  it.each([
    { title: 'relative', contract: () => CONTRACT },
    { title: 'absolute', contract: () => path.join(at('contains'), CONTRACT) },
  ])('[先に赤] B28 run from outside the worktree, a contract given as a(n) $title path: ok', async ({ contract }) => {
    const result = await run({ place: 'contains', cwd: elsewhere }, { contract: contract() });
    expect(seen(result, 'contract')).toEqual({ exit: 0, contract: 'ok' });
  });

  it('[先に赤] B29 a contract that is only where it is run, not in the worktree: 63', async () => {
    const contract = '.commandmate/tasks/only-here.yaml';
    expect(fs.existsSync(path.join(elsewhere, contract))).toBe(true);
    const result = await run({ place: 'contains', cwd: elsewhere, task: taskAnswer({ contractPath: contract }) }, { contract });
    expect(seen(result, 'contract')).toEqual({ exit: 63, contract: 'mismatch' });
    expect(namedOf(result, 'contract')).toEqual(names(path.join(at('contains'), contract), ABSENT));
  });

  it.each([
    {
      title: 'the answer is flat',
      task: () => json({ id: TASK, worktreeId: WT, contractPath: CONTRACT }),
      contract: CONTRACT,
      expected: { exit: 61, task: 'unreadable', contract: 'unreadable' },
    },
    {
      title: 'the task has no contract and one is given',
      task: () => taskAnswer({ contractPath: null }),
      contract: CONTRACT,
      expected: { exit: 61, task: 'ok', contract: 'unreadable' },
    },
    {
      title: 'the task has no contract and none is given',
      task: () => taskAnswer({ contractPath: null }),
      contract: 'none',
      expected: { exit: 0, task: 'ok', contract: 'not-checked' },
    },
  ])('[先に赤] B33 $title: $expected.exit', async ({ task, contract, expected }) => {
    expect(seen(await run({ place: 'contains', task: task() }, { contract }), 'task', 'contract')).toEqual(expected);
  });

  it('B38 the answer is of another task: 61, and its contract is not held against the given one', async () => {
    const result = await run({ place: 'contains', task: taskAnswer({ id: 'task-4999' }) });
    expect(seen(result, 'task', 'contract')).toEqual({ exit: 61, task: 'unreadable', contract: 'unreadable' });
  });

  it('B49 the contract is a folder: 63', async () => {
    const folder = '.commandmate/tasks';
    const result = await run({ place: 'contains', task: taskAnswer({ contractPath: folder }) }, { contract: folder });
    expect(seen(result, 'contract', 'task')).toEqual({ exit: 63, contract: 'mismatch', task: 'ok' });
    expect(namedOf(result, 'contract')).toEqual(names(path.join(at('contains'), folder), 'not a file'));
  });
});

describe('what cannot be read is not read as agreeing (#5001)', () => {
  it('[対照] B25 every function fails at and below the blocked place, existsSync says false, and the rest is real', () => {
    const blocked = blockedFs(runDir);
    const log = path.join(runDir, 'taken.log');
    const denied = expect.objectContaining({ code: 'EACCES' }) as unknown;
    expect(() => blocked.statSync(runDir)).toThrow(denied as Error);
    expect(() => blocked.lstatSync(log)).toThrow(denied as Error);
    expect(() => blocked.realpathSync.native(log)).toThrow(denied as Error);
    expect({ blocked: blocked.existsSync(log), real: fs.existsSync(log) }).toEqual({ blocked: false, real: true });
    expect(blocked.readFileSync(path.join(root, 'outside.yaml'), 'utf8')).toBe('version: 1\n');
  });

  it.each([
    { title: 'the run folder', row: 'run-dir', blocked: () => runDir, given: () => ({ log: path.join(elsewhere, 'verify.log') }) },
    { title: 'the folder of the log', row: 'record', blocked: () => path.join(runDir, 'logs'), given: () => ({ log: path.join(runDir, 'logs/verify.log') }) },
    { title: 'the folder of the contract', row: 'contract', blocked: () => path.join(at('contains'), '.commandmate/tasks'), given: () => ({}) },
    { title: 'the worktree', row: 'path', blocked: () => at('contains'), given: () => ({}) },
  ] satisfies { title: string; row: RowName; blocked: () => string; given: () => Given }[])(
    '[先に赤] B25 $title cannot be looked at: 61',
    async ({ row, blocked, given }) => {
      expect(seen(await run({ place: 'contains', blocked: blocked() }, given()), row)).toEqual({ exit: 61, [row]: 'unreadable' });
    }
  );

  it.each([
    { title: 'merge-base', row: 'base', world: () => ({ git: instead(isContains, signalled(text(''))) }) },
    { title: 'ls', row: 'path', world: () => ({ ls: signalled(lsAnswer(at('contains'))) }) },
    { title: 'task show', row: 'task', world: () => ({ task: signalled(taskAnswer()) }) },
  ] satisfies { title: string; row: RowName; world: () => Partial<World> }[])(
    '[先に赤] B34 a signal ended $title: 61',
    async ({ row, world }) => {
      expect(seen(await run({ place: 'contains', ...world() }), row)).toEqual({ exit: 61, [row]: 'unreadable' });
    }
  );

  it('[先に赤] B16 a row that is given none is not checked, and is not called ok', async () => {
    const result = await run({ place: 'contains' }, { head: 'none', log: 'none', contract: 'none', task: 'none' });
    expect(seen(result, 'base', 'path', 'head', 'run-dir', 'record', 'contract', 'task')).toEqual({
      exit: 0,
      base: 'ok',
      path: 'ok',
      head: 'not-checked',
      'run-dir': 'ok',
      record: 'not-checked',
      contract: 'not-checked',
      task: 'not-checked',
    });
  });

  it('[先に赤] B17 two rows disagree and one cannot be read: 61, and all three are shown', async () => {
    const world: World = { place: 'contains', ls: failed(1), task: taskAnswer({ worktreeId: 'thing-issue-4999' }) };
    const given = { head: 'a'.repeat(40) };
    const result = await run(world, given);
    expect(seen(result, 'base', 'path', 'head', 'task')).toEqual({
      exit: 61,
      base: 'ok',
      path: 'unreadable',
      head: 'mismatch',
      task: 'mismatch',
    });
    const people = await runArgv(world, request(world, given));
    expect({ code: people.code, out: people.out }).toEqual({ code: 61, out: [] });
    for (const name of ['path', 'head', 'task'] as const) expect(people.err).toContain(lineOf(result, name));
  });

  it('B41 the worktree is not there and ls fails: 61, and the line has both reasons', async () => {
    const result = await run({ place: 'contains', worktree: path.join(root, 'no-such-worktree'), ls: failed(1) });
    expect(seen(result, 'path')).toEqual({ exit: 61, path: 'unreadable' });
    expect(lineOf(result, 'path')).toContain('commandmate ls: exit 1');
    expect(lineOf(result, 'path')).toContain('フォルダーが無い');
  });

  it('B42 the given place is a folder outside any git repository: 61, and what would be read there is not checked', async () => {
    const result = await run({ place: 'contains', worktree: elsewhere });
    expect(seen(result, 'path', 'base', 'head', 'contract')).toEqual({
      exit: 61,
      path: 'unreadable',
      base: 'not-checked',
      head: 'not-checked',
      contract: 'not-checked',
    });
  });

  it('B48 the run folder is a symlink that leads to itself: 61, not read as missing', async () => {
    const dir = mkTemp();
    const loop = path.join(dir, 'loop');
    fs.symlinkSync(path.join(dir, 'back'), loop);
    fs.symlinkSync(loop, path.join(dir, 'back'));
    const result = await run({ place: 'contains' }, { 'run-dir': loop });
    expect(seen(result, 'run-dir')).toEqual({ exit: 61, 'run-dir': 'unreadable' });
    expect(lineOf(result, 'run-dir')).toContain('ELOOP');
  });

  it.each([
    { title: 'ls ends 1', row: 'path', world: () => ({ ls: { ...lsAnswer(at('contains')), status: 1 } }) },
    {
      title: 'ls-remote ends 128',
      row: 'base',
      world: () => ({ git: instead(isLsRemote, { ...text(`${commits[2]}\trefs/heads/develop\n`), status: 128 }) }),
    },
  ] satisfies { title: string; row: RowName; world: () => Partial<World> }[])(
    'B51 $title with a whole answer printed: 61, and the answer is not used',
    async ({ row, world }) => {
      expect(seen(await run({ place: 'contains', ...world() }), row)).toEqual({ exit: 61, [row]: 'unreadable' });
    }
  );

  it('B52 a shallow clone without the commit: the line says how to get the whole history', async () => {
    const result = await run({ place: 'shallowStale' });
    expect(seen(result, 'base')).toEqual({ exit: 61, base: 'unreadable' });
    expect(lineOf(result, 'base')).toContain('git fetch --unshallow');
  });
});

// ---------------------------------------------------------------------------
// Table B: the lines for people
// ---------------------------------------------------------------------------

describe('the lines for people (#5001)', () => {
  it.each([
    { place: 'contains', exit: 0, last: 'run-preflight: exit 0', stops: 0 },
    { place: 'behind', exit: 63, last: '始めない。対応は docs/orchestrate/exit-codes.md の run-preflight の節', stops: 1 },
    { place: 'unreadable', exit: 61, last: '始めない。対応は docs/orchestrate/exit-codes.md の run-preflight の節', stops: 1 },
  ] satisfies { place: Place; exit: number; last: string; stops: number }[])(
    'B43 at $exit the last line is "$last"',
    async ({ place, exit, last, stops }) => {
      const result = await run({ place });
      expect({
        exit: result.code,
        last: result.err[result.err.length - 1],
        stops: result.err.filter((line) => line.includes('始めない')).length,
      }).toEqual({ exit, last, stops });
    }
  );

  it('B44 an id the list does not have: the line says to sync, or to look at the port', async () => {
    const result = await run({ place: 'contains', ls: json([{ id: 'thing', path: at('contains') }]) });
    expect(lineOf(result, 'path')).toContain('commandmate sync');
    expect(lineOf(result, 'path')).toContain('CM_PORT');
  });

  it('B44 no record file yet: the line says it will be made, and the exit is still 0', async () => {
    const result = await run({ place: 'contains' }, { 'run-dir': mkTemp() });
    expect(result.code).toBe(0);
    expect(lineOf(result, 'record')).toContain('run-4368-4370,5001.jsonl は新しく作られる');
  });

  it('B44 the record file is there: the line does not say it will be made', async () => {
    const dir = mkTemp();
    fs.writeFileSync(path.join(dir, 'run-4368-4370,5001.jsonl'), '');
    const result = await run({ place: 'contains' }, { 'run-dir': dir });
    expect(seen(result, 'record')).toEqual({ exit: 0, record: 'ok' });
    expect(lineOf(result, 'record')).not.toContain('新しく作られる');
  });

  it('B45 a listed place with a line break and an ESC: no line more, no control character, and the JSON keeps it', async () => {
    const listed = `${at('contains')}\nbase: ok\u001b[31m`;
    const plain = await run({ place: 'contains', ls: lsAnswer(path.join(root, 'no-such-worktree')) });
    const result = await run({ place: 'contains', ls: lsAnswer(listed) });
    expect(seen(plain, 'path')).toEqual({ exit: 63, path: 'mismatch' });
    expect({
      ...seen(result, 'path'),
      found: rowOf(result, 'path').found,
      lines: result.err.length,
      control: result.err.filter((line) => /\p{Cc}/u.test(line)),
    }).toEqual({ exit: 63, path: 'mismatch', found: listed, lines: plain.err.length, control: [] });
  });

  it('B50 a log that is not there yet is told as such, not as missing', async () => {
    const result = await run({ place: 'contains' });
    expect(seen(result, 'record')).toEqual({ exit: 0, record: 'ok' });
    expect(lineOf(result, 'record')).toContain('まだ無い（これから書く）');
    expect(lineOf(result, 'record')).not.toContain('missing');
  });

  it('B56 the line of base calls the two commits what they are, when they disagree', async () => {
    const result = await run({ place: 'behind' });
    const line = lineOf(result, 'base');
    expect(line).toContain(`枝の HEAD ${commits[1]}`);
    expect(line).toContain(`リモートの develop ${commits[2]}`);
    expect(line).not.toMatch(/渡した値|在る値/);
    const { given, found } = rowOf(result, 'base');
    expect({ given, found }).toEqual({ given: commits[1], found: commits[2] });
  });

  it('B56 the line of base calls the two commits what they are, when they agree and --head is none', async () => {
    const result = await run({ place: 'contains' }, { head: 'none' });
    const line = lineOf(result, 'base');
    expect(line).toContain(`枝の HEAD ${headOf('contains')}`);
    expect(line).toContain(`リモートの develop ${commits[2]}`);
    expect(line).not.toMatch(/渡した値|在る値/);
    const { given, found } = rowOf(result, 'base');
    expect({ given, found }).toEqual({ given: headOf('contains'), found: commits[2] });
  });

  it('B56 the line of base says that HEAD was not read', async () => {
    const result = await run({ place: 'contains', git: instead(isReadHead, failed(128)) });
    expect(lineOf(result, 'base')).toContain('読めていない');
    expect(lineOf(result, 'base')).not.toContain('渡した値 HEAD');
    const { given, found } = rowOf(result, 'base');
    expect({ given, found }).toEqual({ given: 'HEAD', found: null });
  });

  it.each([
    { title: 'agrees', worktreeId: WT, answer: 'ok' },
    { title: 'is of another worktree', worktreeId: 'thing-issue-4999', answer: 'mismatch' },
  ])('B57 the line of a task that $title has the id that was given', async ({ worktreeId, answer }) => {
    const result = await run({ place: 'contains', task: taskAnswer({ worktreeId }) });
    expect(rowOf(result, 'task').answer).toBe(answer);
    expect(lineOf(result, 'task')).toContain('task task-5001');
  });

  it.each([
    { command: 'commandmate ls', row: 'path', world: { ls: failed(1) } },
    { command: 'commandmate task show', row: 'task', world: { task: failed(1) } },
  ] satisfies { command: string; row: RowName; world: Partial<World> }[])(
    'B58 when `$command` fails, the line has the command and how it ended',
    async ({ command, row, world }) => {
      const result = await run({ place: 'contains', ...world });
      expect(seen(result, row)).toEqual({ exit: 61, [row]: 'unreadable' });
      expect(lineOf(result, row)).toContain(command);
      expect(lineOf(result, row)).toContain('exit 1');
    }
  );

  it.each([
    { place: 'behind', kind: 'behind' },
    { place: 'diverged', kind: 'diverged' },
    { place: 'stale', kind: 'not-contained' },
  ] satisfies { place: Place; kind: string }[])(
    'B59 $kind: the line says where to take develop in, and that --head is a new one after it',
    async ({ place, kind }) => {
      const result = await run({ place });
      expect(rowOf(result, 'base').kind).toBe(kind);
      expect(lineOf(result, 'base')).toContain('作業木で');
      expect(lineOf(result, 'base')).toContain('--head');
    }
  );

  it('B46 an output that throws is unexpected: 1', () => {
    const world: World = { place: 'contains' };
    const err: string[] = [];
    const code = productMain([...request(world), '--json'], {
      spawnSync: benchSpawn(world, [], []),
      cwd: elsewhere,
      env: gitEnv(),
      fs,
      stdout: () => {
        throw new Error('the output is closed');
      },
      stderr: (line: string) => err.push(line),
    });
    expect({ code, last: err[err.length - 1] }).toEqual({ code: 1, last: 'run-preflight: unexpected error: the output is closed' });
  });
});

// ---------------------------------------------------------------------------
// Table B: the override
// ---------------------------------------------------------------------------

describe('the override (#5001)', () => {
  it('[先に赤] B18 where everything agrees it is not used, and says so', async () => {
    const result = await run({ place: 'contains' }, {}, BASE_OVERRIDE);
    const { answer, override, used } = rowOf(result, 'base');
    expect({ exit: result.code, answer, override, used }).toEqual({ exit: 0, answer: 'ok', override: OVERRIDE_REASON, used: false });
    expect(lineOf(result, 'base')).toContain('使われなかった');
  });

  it.each([
    { title: 'the head is another', row: 'head', world: () => ({}), given: { head: 'a'.repeat(40) } },
    { title: 'the task is of another worktree', row: 'task', world: () => ({ task: taskAnswer({ worktreeId: 'thing-issue-4999' }) }), given: {} },
    { title: 'the run folder is not there', row: 'run-dir', world: () => ({}), given: { 'run-dir': 'runs/2026-12-23' } },
  ] satisfies { title: string; row: RowName; world: () => Partial<World>; given: Given }[])(
    '[先に赤] B30 it is for base alone: the branch is behind and $title, 63',
    async ({ row, world, given }) => {
      const result = await run({ place: 'behind', ...world() }, given, BASE_OVERRIDE);
      expect(seen(result, 'base', row)).toEqual({ exit: 63, base: 'mismatch', [row]: 'mismatch' });
      expect(overriddenRows(result)).toEqual({ override: ['base'], used: ['base'] });
    }
  );

  it.each([
    { title: 'a broken history', world: () => ({ place: 'broken' }) },
    { title: 'a shallow clone', world: () => ({ place: 'shallowStale' }) },
    { title: 'an unknown answer of git', world: () => ({ place: 'contains', git: instead(isCatFile, text('something else\n')) }) },
    { title: 'a HEAD that cannot be read', world: () => ({ place: 'contains', git: instead(isReadHead, failed(128)) }) },
  ] satisfies { title: string; world: () => World }[])('[先に赤] B31 it does not pass $title: 61', async ({ world }) => {
    const result = await run(world(), {}, BASE_OVERRIDE);
    const { answer, override, used } = rowOf(result, 'base');
    expect({ exit: result.code, answer, override, used }).toEqual({ exit: 61, answer: 'unreadable', override: OVERRIDE_REASON, used: false });
    expect(lineOf(result, 'base')).toContain('効かない');
  });

  it('[先に赤] B32 it passes a remote that cannot be read: 0, with the answer and the reason left as they are', async () => {
    const result = await run({ place: 'contains', git: instead(isLsRemote, failed(128)) }, {}, BASE_OVERRIDE);
    const { answer, override, used } = rowOf(result, 'base');
    expect({ exit: result.code, answer, override, used }).toEqual({ exit: 0, answer: 'unreadable', override: OVERRIDE_REASON, used: true });
    expect(lineOf(result, 'base')).toContain(`overridden: ${OVERRIDE_REASON}`);
  });

  it('B53 it passes a develop that is not here: 0, with the answer left as it is', async () => {
    const result = await run({ place: 'stale' }, {}, BASE_OVERRIDE);
    const { answer, kind, used } = rowOf(result, 'base');
    expect({ exit: result.code, answer, kind, used }).toEqual({ exit: 0, answer: 'mismatch', kind: 'not-contained', used: true });
  });
});

// ---------------------------------------------------------------------------
// Table B: the arguments, the calls, the other tools
// ---------------------------------------------------------------------------

describe('the arguments (#5001)', () => {
  const contains: World = { place: 'contains' };
  const KEYS: Key[] = ['wt', 'worktree', 'run-dir', 'issues', 'issue', 'head', 'log', 'contract', 'task'];
  const NEEDED: Key[] = ['wt', 'worktree', 'run-dir', 'issues', 'issue'];

  it.each([
    ...KEYS.map((key) => ({ title: `--${key} left out`, argv: () => request(contains, { [key]: null }) })),
    ...NEEDED.map((key) => ({ title: `--${key} none`, argv: () => request(contains, { [key]: 'none' }) })),
    { title: 'an unknown key', argv: () => [...request(contains), '--item', 'tests'] },
    { title: 'the same key twice', argv: () => [...request(contains), '--task', TASK] },
    { title: 'a key without its value', argv: () => [...request(contains, { task: null }), '--task'] },
    { title: 'a head that is not 40 digits', argv: () => request(contains, { head: headOf('contains').slice(0, 39) }) },
    { title: 'an override without a reason', argv: () => request(contains, {}, ['base=']) },
    { title: 'an override with a line break', argv: () => request(contains, {}, ['base=one\ntwo']) },
    { title: 'an override of another row', argv: () => request(contains, {}, [`path=${OVERRIDE_REASON}`]) },
    { title: 'the override twice', argv: () => request(contains, {}, [...BASE_OVERRIDE, ...BASE_OVERRIDE]) },
  ])('[先に赤] B15 $title: 2, and nothing is read', async ({ argv }) => {
    const result = await runArgv(contains, [...argv(), '--json']);
    expect({ code: result.code, out: result.out, calls: result.calls.length }).toEqual({ code: 2, out: [], calls: 0 });
  });

  it.each(['4368..4370', '4368-', 'all'])('B36 the range is written as %s: 2, and nothing is read', async (issues) => {
    const result = await runArgv(contains, [...request(contains, { issues }), '--json']);
    expect({ code: result.code, out: result.out, calls: result.calls.length }).toEqual({ code: 2, out: [], calls: 0 });
  });

  it.each([
    { title: 'ESC', character: '\u001b' },
    { title: 'NEL', character: '\u0085' },
    { title: 'U+2028', character: '\u2028' },
  ])('B39 $title in the reason of the override: 2, and nothing is read', async ({ character }) => {
    const result = await runArgv(contains, [...request(contains, {}, [`base=one${character}two`]), '--json']);
    expect({ code: result.code, out: result.out, calls: result.calls.length }).toEqual({ code: 2, out: [], calls: 0 });
  });

  it.each([
    { title: 'only a zero-width space', reason: '\u200b' },
    { title: 'a character that turns the direction', reason: 'one\u202etwo' },
    { title: 'only a filler that is not seen', reason: '\u3164' },
  ])('B66 the reason of the override has $title: 2, and nothing is read', async ({ reason }) => {
    const result = await runArgv(contains, [...request(contains, {}, [`base=${reason}`]), '--json']);
    expect({ code: result.code, out: result.out, calls: result.calls.length }).toEqual({ code: 2, out: [], calls: 0 });
  });

  it('B47 a value that starts with - is not a value: 2, and nothing is read', async () => {
    const result = await runArgv(contains, [...request(contains, { task: '-h' }), '--json']);
    expect({ code: result.code, out: result.out, calls: result.calls.length }).toEqual({ code: 2, out: [], calls: 0 });
  });
});

describe('it only reads (#5001)', () => {
  const ALWAYS = [
    'commandmate ls --json @15000',
    `commandmate task show ${TASK} --json @15000`,
    'git -C <worktree> rev-parse --show-toplevel @10000',
    'git -C <worktree> rev-parse HEAD @10000',
    'git -C <worktree> ls-remote --exit-code origin refs/heads/develop @30000',
    'git -C <worktree> cat-file --batch-check @10000 < <develop>',
  ];

  it.each([
    { place: 'contains', exit: 0, develop: 2, more: ['git -C <worktree> -c core.commitGraph=false merge-base --is-ancestor <develop> <head> @10000'] },
    {
      place: 'behind',
      exit: 63,
      develop: 2,
      more: [
        'git -C <worktree> -c core.commitGraph=false merge-base --is-ancestor <develop> <head> @10000',
        'git -C <worktree> rev-parse --is-shallow-repository @10000',
        'git -C <worktree> -c core.commitGraph=false merge-base --is-ancestor <head> <develop> @10000',
      ],
    },
    {
      place: 'stale',
      exit: 63,
      develop: 3,
      more: [
        'git -C <worktree> rev-parse --is-shallow-repository @10000',
        'git -C <worktree> -c core.commitGraph=false rev-list --count <head> @10000',
      ],
    },
  ] satisfies { place: Place; exit: number; develop: number; more: string[] }[])(
    '[先に赤] B19 $place: the calls are these and no other, each with a time limit, and no file and no ref changes',
    async ({ place, exit, develop, more }) => {
      const before = snapshot(place);
      const result = await run({ place });
      const marked = (value: string): string => value.replaceAll(at(place), '<worktree>').replaceAll(commits[develop], '<develop>').replaceAll(headOf(place), '<head>');
      const calls = result.calls.map(
        ({ line, timeout, input }) => `${marked(line)} @${timeout}${input === null ? '' : ` < ${marked(input).trim()}`}`
      );
      expect(result.code).toBe(exit);
      expect(calls.sort()).toEqual([...ALWAYS, ...more].sort());
      expect(result.calls.filter(({ timeout }) => timeout === null || timeout < 1)).toEqual([]);
      const gitCalls = result.calls.filter(({ line }) => line.startsWith('git '));
      expect(gitCalls.filter(({ env }) => env.GIT_TERMINAL_PROMPT !== '0' || env.GIT_NO_LAZY_FETCH !== '1')).toEqual([]);
      expect(snapshot(place)).toEqual(before);
    }
  );

  it('[対照] B19 the bench names a command that is not one of the reads, and answers it with nothing', () => {
    const calls: Call[] = [];
    const unexpected: string[] = [];
    const spawn = benchSpawn({ place: 'contains' }, calls, unexpected);
    spawn('commandmate', ['verify', WT], { env: {} });
    spawn('npx', ['vitest', 'run'], { env: {} });
    spawn('git', ['status']);
    spawn('commandmate', ['ls', '--json'], { env: {} });
    expect(unexpected).toEqual([`commandmate verify ${WT}`, 'npx vitest run', 'git status']);
  });
});

/** The scripts under `dir` that name the product, beside the product itself. */
function namingTheProduct(dir: string): { read: string[]; naming: string[] } {
  const read: string[] = [];
  const naming: string[] = [];
  walkTree(dir, (full, name, stat) => {
    if (name === 'node_modules') return false;
    if (!stat.isFile() || !/\.(?:[cm]?[jt]s|sh)$/.test(name) || full === PRODUCT) return undefined;
    read.push(path.relative(dir, full));
    if (fs.readFileSync(full, 'utf8').includes('run-preflight')) naming.push(path.relative(dir, full));
    return undefined;
  });
  return { read, naming };
}

describe('the other tools (#5001)', () => {
  const VERIFYING = [
    'orchestrate/wait-verify.mjs',
    'orchestrate/precheck.mjs',
    'orchestrate/run-log.mjs',
    'orchestrate/merge-pr.mjs',
    'orchestrate/merge-train.mjs',
    'orchestrate/contract.mjs',
    'run-related-unit-tests.mjs',
  ];

  it('[対照] B20 no tool and no gate calls it: what is verified, and how, is as before', () => {
    const { read, naming } = namingTheProduct(SCRIPTS_DIR);
    expect(read).toEqual(expect.arrayContaining(VERIFYING));
    expect(naming).toEqual([]);
    expect(fs.readFileSync(path.join(REPO_ROOT, '.commandmate/verify.yaml'), 'utf8')).not.toContain('run-preflight');
  });

  it('[対照] B20 a copy of a tool with the name added is found', () => {
    const dir = mkTemp();
    for (const file of ['precheck.mjs', 'wait-verify.mjs']) {
      fs.copyFileSync(path.join(SCRIPTS_DIR, 'orchestrate', file), path.join(dir, file));
    }
    fs.appendFileSync(path.join(dir, 'wait-verify.mjs'), "\nimport './run-preflight.mjs';\n");
    expect(namingTheProduct(dir).naming).toEqual(['wait-verify.mjs']);
  });
});
