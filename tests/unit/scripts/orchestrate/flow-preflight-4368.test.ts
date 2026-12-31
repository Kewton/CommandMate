/**
 * flow-preflight.mjs: the check to run before lanes are planned or started (Issue #4368).
 *
 * The product's `main(argv, deps)` is called directly. Every external call goes through one fake
 * `deps.spawnSync` that answers with the raw text of the real command (`git worktree list --porcelain`,
 * `gh pr list --json`, `commandmate ls --json`, `tmux list-sessions`, `ps`), so the count of flow-wip.mjs
 * is the real one. Nothing reaches GitHub, a server, tmux or the process table; every file is under
 * os.tmpdir(). Only B16, B42 and B50 start a child, with a PATH that holds no real command and a HOME of its own.
 *
 * Each row up to B35 carries one mark: `[先に赤]` calls the product and is red until it exists, by the value it
 * observes and not by a failed import; `[対照]` checks the test's own tools and is green from the start.
 *
 * In the report, `now` and `add` of `heavy` are runs and its `limit` is the minutes left.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import { TOOLS, main as productMain } from '../../../../scripts/orchestrate/flow-preflight.mjs';
import {
  type LimitName,
  type LimitObservation,
  type Override,
  type PreflightObservation,
  type State,
  OVERRIDE_REASON,
  preflightOracle,
} from './flow-preflight-4368.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const TOOLS_DIR = path.join(REPO_ROOT, 'scripts/orchestrate');
const PRODUCT = path.join(TOOLS_DIR, 'flow-preflight.mjs');
const QUEUE_DOC = path.join(REPO_ROOT, 'docs/orchestrate/verify-queue.md');

const NOW = Date.parse('2026-12-27T00:00:00Z');
const SELF_PID = 4242;
const MIB = 1024 * 1024;
const OWN = '0a1b2c3d';
const FOREIGN = 'deadbeef';
const BASE_SHA = 'b'.repeat(40);

// ---------------------------------------------------------------------------
// The product, and what one run of it shows
// ---------------------------------------------------------------------------

type Main = (argv: string[], deps: Record<string, unknown>) => number;

interface Seat {
  tool: string;
  worktree: string;
  session: string;
  lsSaysStopped: boolean;
}
interface Limit extends LimitObservation {
  reason: string | null;
}
interface Report {
  exit: number | null;
  limits: Limit[];
  namespace: string | null;
  seats: Seat[] | null;
  unmerged: string[] | null;
  notCounted: { primary: number | null; otherServers: number | null };
  heavy: {
    running: number | null;
    planned: number | null;
    minutesEach: number | null;
    needed: number | null;
    left: number | null;
    formula: string;
  };
  lanes: unknown;
  urgent: unknown;
}
interface Call {
  cmd: string;
  args: string[];
  timeout?: number;
  maxBuffer?: number;
}
interface Run {
  missing: boolean;
  code: number | null;
  json: Report;
  /** The lines of stdout. */
  out: string[];
  err: string;
  calls: Call[];
  fsCalls: string[];
}

/** What stands for the JSON when there is none: every value differs from every expectation. */
const NO_REPORT: Report = {
  exit: null,
  limits: [],
  namespace: '(no report)',
  seats: [],
  unmerged: ['(no report)'],
  notCounted: { primary: null, otherServers: null },
  heavy: { running: null, planned: null, minutesEach: null, needed: null, left: null, formula: '(no report)' },
  lanes: null,
  urgent: null,
};
const NO_LIMIT: Limit = {
  name: '(no report)',
  now: -1,
  add: -1,
  limit: -1,
  answer: '(no report)',
  reason: null,
  override: '(no report)',
  used: false,
};

async function loadMain(file: string): Promise<Main | null> {
  if (file === PRODUCT) return productMain as Main;
  if (!fs.existsSync(file)) return null;
  const loaded = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as { main: Main };
  return loaded.main;
}

/** The line for people that belongs to one limit. */
const lineOf = (run: Run, name: LimitName): string => run.err.split('\n').find((line) => line.startsWith(`${name}:`)) ?? '(no such line)';

const limitOf = (run: Run, name: LimitName): Limit => run.json.limits.find((limit) => limit.name === name) ?? NO_LIMIT;

function seatsOf(run: Run): Seat[] | null {
  // The order of the seats is not part of the contract.
  return run.json.seats === null ? null : [...run.json.seats].sort((a, b) => (a.session < b.session ? -1 : 1));
}

// ---------------------------------------------------------------------------
// The fake world
// ---------------------------------------------------------------------------

interface Answer {
  status: number | null;
  stdout?: unknown;
  stderr?: string;
  error?: { code: string };
}
interface Instance {
  id: string;
  tool: string;
  running: boolean;
}
interface Tree {
  id: string;
  path: string;
  repositoryPath: string;
  roster: Instance[];
}
interface World {
  root: string;
  /** Where the product is run from. */
  cwd: string;
  /** The real path of a place; `null` when it cannot be read. A place under /work that is not here is itself. */
  realpaths: Record<string, string | null>;
  /** Worktree branches with commits of their own: each is counted. */
  branches: number;
  /** Worktree branches whose tip is still develop's: flow-wip reads them as merged. */
  uncommitted: number;
  trees: Tree[];
  /** The lines of `tmux list-sessions`. */
  tmux: string[];
  ps: string;
  /** Takes a call before the defaults do. */
  answer?: (cmd: string, args: string[]) => Answer | undefined;
}

const ok = (stdout: unknown): Answer => ({ status: 0, stdout, stderr: '' });
const FAILED: Answer = { status: 1, stdout: '', stderr: 'failed' };
const TIMED_OUT: Answer = { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } };
const NOT_FOUND: Answer = { status: null, stdout: '', stderr: '', error: { code: 'ENOENT' } };

const temps: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
let home: string;
let lockRoot: string;

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

beforeEach(() => {
  for (const name of ['HOME', 'CM_VERIFY_LOCK_ROOT', 'TMPDIR']) savedEnv[name] = process.env[name];
  home = mkTemp('preflight-4368-home-');
  lockRoot = mkTemp('preflight-4368-lock-');
  process.env.HOME = home;
  process.env.CM_VERIFY_LOCK_ROOT = lockRoot;
});

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const instance = (id: string, tool: string, running = true): Instance => ({ id, tool, running });
const tree = (id: string, roster: Instance[], repository = '/work/thing', at = `/work/${id}`): Tree => ({
  id,
  path: at,
  repositoryPath: repository,
  roster,
});

/** The main checkout with the PM's seat: in every world, and never counted. */
const PRIMARY = tree('thing', [instance('claude', 'claude')]);
const PRIMARY_LINE = `mcbd-${OWN}-claude-thing:/work/thing`;

/** `count` worktrees with one resting claude each. */
const seatedTrees = (count: number): Tree[] =>
  Array.from({ length: count }, (_, i) => tree(`thing-issue-${i + 1}`, [instance('claude', 'claude')]));
const seatedLines = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `mcbd-${OWN}-claude-thing-issue-${i + 1}:/work/thing-issue-${i + 1}`);

const SELF_ROW = ` ${SELF_PID}     1 node node scripts/orchestrate/flow-preflight.mjs --json`;
const PS_IDLE = `    1     0 launchd /sbin/launchd\n${SELF_ROW}\n`;
/** One vitest: the parent and six workers. */
const PS_ONE_RUN = [
  PS_IDLE.trimEnd(),
  ' 5000     1 node node /w/b/node_modules/.bin/vitest run',
  ...Array.from({ length: 6 }, (_, i) => ` ${5001 + i}  5000 node node /w/b/node_modules/vitest/dist/workers/forks.js`),
  '',
].join('\n');

function makeWorld({
  yaml = 'wip:\n  total: 8\n',
  seats = 0,
  ...rest
}: Partial<Omit<World, 'root'>> & { yaml?: string; seats?: number } = {}): World {
  const root = mkTemp('preflight-4368-repo-');
  fs.mkdirSync(path.join(root, '.commandmate'));
  fs.writeFileSync(path.join(root, '.commandmate', 'flow.yaml'), yaml);
  return {
    root,
    cwd: '/work/thing',
    realpaths: {},
    branches: 0,
    uncommitted: 0,
    trees: [PRIMARY, ...seatedTrees(seats)],
    tmux: [PRIMARY_LINE, ...seatedLines(seats)],
    ps: PS_IDLE,
    ...rest,
  };
}

/** One row of `commandmate ls --json`, with the fields around the ones that are read. */
function lsRow({ id, path: at, repositoryPath, roster }: Tree): Record<string, unknown> {
  return {
    id,
    name: id,
    path: at,
    repositoryPath,
    repositoryName: path.basename(repositoryPath),
    cliToolId: 'claude',
    isSessionRunning: roster.some((entry) => entry.running),
    isWaitingForResponse: false,
    isProcessing: false,
    agentInstances: roster.map((entry, order) => ({ id: entry.id, cliTool: entry.tool, alias: entry.id, order })),
    sessionStatusByInstance: Object.fromEntries(
      roster.map((entry) => [entry.id, { isRunning: entry.running, isWaitingForResponse: false, isProcessing: false }])
    ),
    sessionStatusByCli: Object.fromEntries(
      roster.map((entry) => [entry.tool, { isRunning: entry.running, isWaitingForResponse: false, isProcessing: false }])
    ),
    tmuxSession: `mcbd-${OWN}-claude-${id}`,
  };
}

interface WipBranch {
  name: string;
  at: string;
  tip: string;
  uncommitted: boolean;
}

function wipBranches(world: World): WipBranch[] {
  return Array.from({ length: world.branches + world.uncommitted }, (_, i) => ({
    name: `feature/${i + 1}`,
    at: `/wip/feature-${i + 1}`,
    tip: (i + 1).toString(16).padStart(40, '0'),
    uncommitted: i >= world.branches,
  }));
}

function answerGit(world: World, args: string[], cwd: string | undefined): Answer {
  const line = args.join(' ');
  if (line === 'rev-parse --path-format=absolute --git-common-dir') return ok(`${world.root}/.git\n`);
  if (line === 'remote get-url origin') return ok('git@github.com:Owner/Thing.git\n');
  if (line === 'rev-parse --verify refs/remotes/origin/develop') return ok(`${BASE_SHA}\n`);
  if (line === 'worktree list --porcelain') {
    const blocks = wipBranches(world).map((b) => `worktree ${b.at}\nHEAD ${b.tip}\nbranch refs/heads/${b.name}\n`);
    return ok([`worktree ${world.root}\nHEAD ${BASE_SHA}\nbranch refs/heads/develop\n`, ...blocks].join('\n'));
  }
  if (line === 'rev-parse HEAD') {
    const branch = wipBranches(world).find((b) => b.at === cwd);
    return branch ? ok(`${branch.tip}\n`) : { status: 128, stdout: '', stderr: 'fatal' };
  }
  if (args[0] === 'merge-base') {
    const merged = wipBranches(world).some((b) => b.tip === args[2] && b.uncommitted);
    return { status: merged ? 0 : 1, stdout: '', stderr: '' };
  }
  return { status: 129, stdout: '', stderr: `unexpected git ${line}` };
}

function answerDefault(world: World, cmd: string, args: string[], cwd: string | undefined): Answer {
  if (cmd === 'git') return answerGit(world, args, cwd);
  if (cmd === 'gh') return args[0] === 'api' ? ok(`${BASE_SHA}\n`) : ok('[]');
  if (cmd === 'commandmate') return ok(`${JSON.stringify(world.trees.map(lsRow), null, 2)}\n`);
  if (cmd === 'tmux') return ok(world.tmux.map((line) => `${line}\n`).join(''));
  if (cmd === 'ps') return ok(world.ps);
  return NOT_FOUND;
}

function fakeSpawn(world: World, calls: Call[]) {
  return (cmd: string, args: string[], options: { cwd?: string; timeout?: number; maxBuffer?: number } = {}): Answer => {
    calls.push({ cmd, args: [...args], timeout: options.timeout, maxBuffer: options.maxBuffer });
    const answer = world.answer?.(cmd, args) ?? answerDefault(world, cmd, args, options.cwd);
    // As the real one does: past maxBuffer (1 MiB when it is not given) the child is ended.
    if (typeof answer.stdout === 'string' && Buffer.byteLength(answer.stdout) > (options.maxBuffer ?? MIB)) {
      return { status: null, stdout: '', stderr: '', error: { code: 'ENOBUFS' } };
    }
    return answer;
  };
}

function realpathIn(world: World, at: string): string {
  if (at in world.realpaths) {
    const real = world.realpaths[at];
    if (real === null) throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${at}'`), { code: 'ENOENT' });
    return real;
  }
  return at.startsWith('/work/') ? at : fs.realpathSync(at);
}

/** The real fs, with the name of every function that is called; the real paths are the world's. */
function recordingFs(world: World, names: string[]): typeof fs {
  return new Proxy(fs, {
    get(target, key) {
      if (key === 'realpathSync') {
        return (at: string): string => {
          names.push('realpathSync');
          return realpathIn(world, at);
        };
      }
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        names.push(String(key));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

async function run(world: World, argv: string[], file = PRODUCT, json = true): Promise<Run> {
  const main = await loadMain(file);
  const calls: Call[] = [];
  const fsCalls: string[] = [];
  if (main === null) return { missing: true, code: null, json: NO_REPORT, out: [], err: '', calls, fsCalls };
  const out: string[] = [];
  const err: string[] = [];
  const code = main(json ? [...argv, '--json'] : argv, {
    spawnSync: fakeSpawn(world, calls),
    monoNow: () => 0,
    wallNow: () => NOW,
    cwd: world.cwd,
    env: {},
    fs: recordingFs(world, fsCalls),
    selfPid: SELF_PID,
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
  });
  const report = out.length === 0 ? NO_REPORT : (JSON.parse(out.join('\n')) as Report);
  return { missing: false, code, json: report, out, err: err.join('\n'), calls, fsCalls };
}

// ---------------------------------------------------------------------------
// The arguments
// ---------------------------------------------------------------------------

interface Declared {
  branches?: number;
  workers?: number;
  heavy?: number;
  /** `null` leaves the key out. */
  subagents?: number | null;
}

function lane(name: string, { branches = 0, workers = 0, heavy = 0, subagents = 0 }: Declared = {}): string {
  const base = `${name}:branches=${branches},workers=${workers},heavy=${heavy}`;
  return subagents === null ? base : `${base},subagents=${subagents}`;
}

/** The time `minutes` after now, written with the offset of Japan. */
function until(minutes: number): string {
  return `${new Date(NOW + (minutes + 9 * 60) * 60_000).toISOString().slice(0, 19)}+09:00`;
}

interface Request {
  lanes?: string[];
  minutes?: number;
  urgent?: string;
  overrides?: string[];
}

function request({ lanes = [lane('alpha')], minutes = 120, urgent = 'none', overrides = [] }: Request = {}): string[] {
  return [
    ...lanes.flatMap((value) => ['--lane', value]),
    '--until',
    until(minutes),
    '--urgent',
    urgent,
    ...overrides.flatMap((value) => ['--override', value]),
  ];
}

/** GitHub does not answer the list of open PRs: flow-wip says 61. */
const githubDown = (cmd: string, args: string[]): Answer | undefined =>
  cmd === 'gh' && args.includes('open') ? { status: 1, stdout: '', stderr: 'HTTP 502' } : undefined;
const failing =
  (command: string, answer: Answer) =>
  (cmd: string): Answer | undefined =>
    cmd === command ? answer : undefined;

// ---------------------------------------------------------------------------
// Table A
// ---------------------------------------------------------------------------

const BRANCHES_NOW: Record<State, number> = { under: 5, exact: 7, over: 8, unreadable: 5 };
const SEATS_NOW: Record<State, number> = { under: 2, exact: 4, over: 5, unreadable: 2 };
const RUNS_PLANNED: Record<State, number> = { under: 2, exact: 4, over: 5, unreadable: 2 };
const STATES: readonly State[] = ['under', 'exact', 'over', 'unreadable'];
const OVERRIDES: readonly Override[] = ['none', 'wip', 'workers', 'heavy'];

async function observe(row: Record<string, unknown>): Promise<PreflightObservation> {
  const wip = row.wip as State;
  const workers = row.workers as State;
  const heavy = row.heavy as State;
  const override = row.override as Override;
  const world = makeWorld({
    branches: BRANCHES_NOW[wip],
    seats: SEATS_NOW[workers],
    answer: (cmd, args) => {
      if (wip === 'unreadable' && githubDown(cmd, args)) return githubDown(cmd, args);
      if (workers === 'unreadable' && cmd === 'commandmate') return FAILED;
      if (heavy === 'unreadable' && cmd === 'ps') return FAILED;
      return undefined;
    },
  });
  const result = await run(
    world,
    request({
      lanes: [lane('alpha', { branches: 1, workers: 1, heavy: RUNS_PLANNED[heavy] })],
      overrides: override === 'none' ? [] : [`${override}=${OVERRIDE_REASON}`],
    })
  );
  if (result.missing) return { missing: true };
  return {
    missing: false,
    exit: result.code,
    reported: result.json.exit,
    limits: result.json.limits.map(({ name, now, add, limit, answer, override: reason, used }) => ({
      name,
      now,
      add,
      limit,
      answer,
      override: reason,
      used,
    })),
  };
}

defineTableTest<PreflightObservation>({
  name: '[先に赤] table A: the state of each limit x the override (#4368)',
  axes: {
    wip: { values: STATES, neutral: 'under' },
    workers: { values: STATES, neutral: 'under' },
    heavy: { values: STATES, neutral: 'under' },
    override: { values: OVERRIDES, neutral: 'none' },
  },
  oracle: preflightOracle,
  run: observe,
});

// ---------------------------------------------------------------------------
// Table B
// ---------------------------------------------------------------------------

describe('the lanes are added up (#4368)', () => {
  const CASES: { id: string; name: LimitName; world: () => World; each: Declared; add: number }[] = [
    { id: 'B1', name: 'wip', world: () => makeWorld({ branches: 6 }), each: { branches: 1 }, add: 3 },
    { id: 'B2', name: 'workers', world: () => makeWorld({ seats: 3 }), each: { workers: 1 }, add: 3 },
    { id: 'B3', name: 'heavy', world: () => makeWorld(), each: { heavy: 2 }, add: 6 },
  ];

  it.each(CASES)('[先に赤] $id $name: three lanes that each fit alone are over together', async ({ name, world, each, add }) => {
    const names = ['alpha', 'beta', 'gamma'];
    const together = await run(world(), request({ lanes: names.map((lane_) => lane(lane_, each)) }));
    expect(together.code).toBe(60);
    expect(limitOf(together, name)).toMatchObject({ add, answer: 'over' });
    for (const lane_ of names) expect(JSON.stringify(together.json.lanes)).toContain(lane_);
  });

  it.each(CASES)('[先に赤] $id $name: one of those lanes alone is 0', async ({ name, world, each, add }) => {
    const alone = await run(world(), request({ lanes: [lane('alpha', each)] }));
    expect(alone.code).toBe(0);
    expect(limitOf(alone, name)).toMatchObject({ add: add / 3, answer: 'ok' });
  });

  it('[先に赤] B30 workers and subagents are both added: 4 seats and 2 subagents are over, 1 is not', async () => {
    const over = await run(makeWorld({ seats: 4 }), request({ lanes: [lane('alpha', { subagents: 2 })] }));
    expect(over.code).toBe(60);
    expect(limitOf(over, 'workers')).toMatchObject({ now: 4, add: 2, limit: 5, answer: 'over' });
    const fits = await run(makeWorld({ seats: 4 }), request({ lanes: [lane('alpha', { subagents: 1 })] }));
    expect(fits.code).toBe(0);
  });
});

describe('the unmerged branches (#4368)', () => {
  it('[先に赤] B4 already 9 of 8, and no branch is added: 60', async () => {
    const r = await run(makeWorld({ branches: 9 }), request());
    expect(r.code).toBe(60);
    expect(limitOf(r, 'wip')).toMatchObject({ now: 9, add: 0, limit: 8, answer: 'over' });
  });

  it('[先に赤] B28 8 of 8 and no branch is added: ok, though flow-wip itself says full', async () => {
    const r = await run(makeWorld({ branches: 8 }), request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'wip')).toMatchObject({ now: 8, add: 0, limit: 8, answer: 'ok' });
  });

  it('[先に赤] B29 the limit is the one flow.yaml has', async () => {
    const yaml = 'wip:\n  total: 3\n';
    const over = await run(makeWorld({ yaml, branches: 3 }), request({ lanes: [lane('alpha', { branches: 1 })] }));
    expect(over.code).toBe(60);
    expect(limitOf(over, 'wip')).toMatchObject({ now: 3, add: 1, limit: 3, answer: 'over' });
    const fits = await run(makeWorld({ yaml, branches: 2 }), request({ lanes: [lane('alpha', { branches: 1 })] }));
    expect(fits.code).toBe(0);
    expect(limitOf(fits, 'wip')).toMatchObject({ now: 2, limit: 3, answer: 'ok' });
  });

  const UNUSABLE: { title: string; world: () => World }[] = [
    { title: 'there is no limit in flow.yaml (off, 0)', world: () => makeWorld({ yaml: 'base: develop\n' }) },
    { title: 'flow.yaml is wrong (2)', world: () => makeWorld({ yaml: 'wip:\n  total: 0\n' }) },
    {
      title: 'the merge proof of one branch failed (complete: false, 61)',
      world: () =>
        makeWorld({ branches: 1, answer: (cmd, args) => (cmd === 'gh' && args.includes('--head') ? FAILED : undefined) }),
    },
    { title: 'GitHub did not answer in time (61)', world: () => makeWorld({ answer: failing('gh', TIMED_OUT) }) },
    {
      title: 'flow-wip itself broke (1)',
      world: () =>
        makeWorld({
          answer: (cmd, args) =>
            cmd === 'git' && args[0] === 'worktree'
              ? ok({
                  toString() {
                    throw new Error('broken output');
                  },
                })
              : undefined,
        }),
    },
  ];
  it.each(UNUSABLE)('[先に赤] B5 $title: unreadable, not room', async ({ world }) => {
    const r = await run(world(), request());
    expect(r.code).toBe(61);
    expect(limitOf(r, 'wip')).toMatchObject({ now: null, add: 0, answer: 'unreadable' });
    expect(limitOf(r, 'wip').reason).toMatch(/\S/);
    expect(limitOf(r, 'workers').answer).toBe('ok');
    expect(limitOf(r, 'heavy').answer).toBe('ok');
  });

  it('[先に赤] B25 branches without a commit are not in the count: declared they are added, and the note is always there', async () => {
    const note = 'コミットの無い枝は今の数に入らない';
    const world = makeWorld({ branches: 6, uncommitted: 3 });
    const declared = await run(world, request({ lanes: [lane('alpha', { branches: 3 })] }));
    expect(declared.code).toBe(60);
    expect(limitOf(declared, 'wip')).toMatchObject({ now: 6, add: 3, answer: 'over' });
    expect(declared.err).toContain(note);

    const forgotten = await run(world, request());
    expect(forgotten.code).toBe(0);
    expect(limitOf(forgotten, 'wip')).toMatchObject({ now: 6, add: 0, answer: 'ok' });
    expect(forgotten.err).toContain(note);

    const unreadable = await run(makeWorld({ answer: githubDown }), request());
    expect(unreadable.code).toBe(61);
    expect(unreadable.err).toContain(note);
  });
});

describe('the worker seats (#4368)', () => {
  const lsAnswer = (change: (rows: Record<string, unknown>[]) => unknown) => (): World => {
    const world = makeWorld({ seats: 1 });
    const text = JSON.stringify(change(world.trees.map(lsRow)));
    return { ...world, answer: failing('commandmate', ok(text)) };
  };
  /** The rows, with one field of the last one replaced. */
  const lastWith = (field: string, value: unknown) =>
    lsAnswer((rows) => rows.map((row, i) => (i === rows.length - 1 ? { ...row, [field]: value } : row)));

  const LS_UNUSABLE: { title: string; world: () => World }[] = [
    { title: 'timed out', world: () => makeWorld({ answer: failing('commandmate', TIMED_OUT) }) },
    { title: 'could not start', world: () => makeWorld({ answer: failing('commandmate', NOT_FOUND) }) },
    { title: 'is not JSON', world: () => makeWorld({ answer: failing('commandmate', ok('ID  NAME  STATUS\n')) }) },
    { title: 'is an empty list', world: lsAnswer(() => []) },
    { title: 'is not a list', world: lsAnswer((rows) => ({ worktrees: rows })) },
    { title: 'has a seat without isRunning', world: lastWith('sessionStatusByInstance', { claude: { isProcessing: false } }) },
    { title: 'has a row without a path', world: lastWith('path', undefined) },
    { title: 'has a row without a repositoryPath', world: lastWith('repositoryPath', undefined) },
    { title: 'has a row whose tmuxSession is not a string', world: lastWith('tmuxSession', null) },
  ];
  it.each(LS_UNUSABLE)('[先に赤] B6 the list of worktrees $title: unreadable', async ({ world }) => {
    const r = await run(world(), request());
    expect(r.code).toBe(61);
    expect(limitOf(r, 'workers')).toMatchObject({ now: null, answer: 'unreadable' });
    expect(limitOf(r, 'workers').reason).toMatch(/\S/);
    expect(limitOf(r, 'wip').answer).toBe('ok');
    expect(limitOf(r, 'heavy').answer).toBe('ok');
  });

  const LS_BROKEN: { title: string; world: () => World; says: string }[] = [
    { title: 'a row has no state of its seats', world: lastWith('sessionStatusByInstance', undefined), says: '席の状態が無い行' },
    { title: 'two rows have one place', world: lastWith('path', '/work/thing'), says: '同じ場所の作業木が 2 つ' },
    {
      title: 'the tool of a seat that is up is told by neither the roster nor its id',
      world: lsAnswer((rows) =>
        rows.map((row, i) =>
          i === rows.length - 1 ? { ...row, agentInstances: [], sessionStatusByInstance: { mystery: { isRunning: true } } } : row
        )
      ),
      says: '起きている席の道具が分からない',
    },
    {
      title: 'no row has a namespace',
      world: lsAnswer((rows) => rows.map((row) => ({ ...row, tmuxSession: `mcbd-claude-${String(row.id)}` }))),
      says: '名前空間が 1 つに決まらない',
    },
  ];
  it.each(LS_BROKEN)('B48 $title: unreadable, with its own reason', async ({ world, says }) => {
    const r = await run(world(), request());
    expect(r.code).toBe(61);
    expect(limitOf(r, 'workers')).toMatchObject({ now: null, answer: 'unreadable' });
    expect(limitOf(r, 'workers').reason).toContain(says);
  });

  it('[先に赤] B7 resting seats and other repositories count; the main checkout and a seat tmux has not do not', async () => {
    const world = makeWorld({
      trees: [
        tree('thing', [instance('claude', 'claude'), instance('claude-2', 'claude')]),
        tree('thing-issue-1', [instance('claude', 'claude')]),
        tree('thing-issue-2', [instance('codex', 'codex', false)]),
        tree('other', [], '/work/other'),
        tree('other-issue-7', [instance('gemini', 'gemini')], '/work/other'),
      ],
      tmux: [
        PRIMARY_LINE,
        `mcbd-${OWN}-claude-thing-2:/work/thing`,
        `mcbd-${OWN}-claude-thing-issue-1:/work/thing-issue-1`,
        `mcbd-${OWN}-gemini-other-issue-7:/work/other-issue-7`,
        'my-shell:/work/thing-issue-1',
      ],
    });
    const r = await run(world, request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 2, answer: 'ok' });
    expect(seatsOf(r)).toStrictEqual([
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-claude-thing-issue-1', lsSaysStopped: false },
      { tool: 'gemini', worktree: 'other-issue-7', session: 'mcbd-0a1b2c3d-gemini-other-issue-7', lsSaysStopped: false },
    ]);
    expect(r.json.notCounted).toStrictEqual({ primary: 2, otherServers: 0 });
    expect(r.err).toContain('primary の席 2（数えていない）');
  });

  it.each([
    { state: 'fits', workers: 0, code: 0 },
    { state: 'is over', workers: 4, code: 60 },
  ])('[先に赤] B18 when it $state, the workers line names every counted seat and no other', async ({ workers, code }) => {
    const world = makeWorld({
      trees: [
        PRIMARY,
        tree('thing-issue-1', [instance('claude', 'claude'), instance('claude-2', 'claude')]),
      ],
      tmux: [
        PRIMARY_LINE,
        `mcbd-${OWN}-claude-thing-issue-1:/work/thing-issue-1`,
        `mcbd-${OWN}-claude-thing-issue-1-2:/work/thing-issue-1`,
        `mcbd-${FOREIGN}-codex-far-issue-9:/far/issue-9`,
      ],
    });
    const r = await run(world, request({ lanes: [lane('alpha', { workers })] }));
    expect(r.code).toBe(code);
    const named = [
      'claude thing-issue-1（mcbd-0a1b2c3d-claude-thing-issue-1）',
      'claude thing-issue-1（mcbd-0a1b2c3d-claude-thing-issue-1-2）',
    ];
    const line = r.err.split('\n').find((text) => named.every((seat) => text.includes(seat))) ?? '(no such line)';
    expect(line).toContain('workers');
    expect(r.err).not.toContain('mcbd-0a1b2c3d-claude-thing）');
    expect(r.err).not.toContain('mcbd-deadbeef');
  });

  it('[先に赤] B21 a seat the list does not know, in a worktree, counts: 4 + 1 was the limit, and it is over', async () => {
    const world = makeWorld({ seats: 4 });
    const plan = request({ lanes: [lane('alpha', { workers: 1 })] });
    expect((await run(world, plan)).code).toBe(0);
    const r = await run({ ...world, tmux: [...world.tmux, `mcbd-${OWN}-codex-thing-issue-1:/work/thing-issue-1`] }, plan);
    expect(r.code).toBe(60);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 5, add: 1, answer: 'over' });
    expect(seatsOf(r)).toStrictEqual([
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-claude-thing-issue-1', lsSaysStopped: false },
      { tool: 'claude', worktree: 'thing-issue-2', session: 'mcbd-0a1b2c3d-claude-thing-issue-2', lsSaysStopped: false },
      { tool: 'claude', worktree: 'thing-issue-3', session: 'mcbd-0a1b2c3d-claude-thing-issue-3', lsSaysStopped: false },
      { tool: 'claude', worktree: 'thing-issue-4', session: 'mcbd-0a1b2c3d-claude-thing-issue-4', lsSaysStopped: false },
      { tool: 'codex', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-codex-thing-issue-1', lsSaysStopped: false },
    ]);
  });

  it.each([0, 27])('[先に赤] B22 %i seats of another server: said every time, not counted', async (count) => {
    // The first one even sits in a worktree of ours: the name decides whose it is.
    const foreign = Array.from({ length: count }, (_, i) =>
      i === 0 ? `mcbd-${FOREIGN}-claude-thing-issue-1:/work/thing-issue-1` : `mcbd-${FOREIGN}-claude-far-issue-${i}:/far/issue-${i}`
    );
    const world = makeWorld({ seats: 1 });
    const r = await run({ ...world, tmux: [...world.tmux, ...foreign] }, request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 1, answer: 'ok' });
    expect(seatsOf(r)).toStrictEqual([
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-claude-thing-issue-1', lsSaysStopped: false },
    ]);
    expect(r.json.notCounted).toStrictEqual({ primary: 1, otherServers: count });
    expect(r.err).toContain(`別のサーバーの席 ${count}（数えていない）`);
    expect(r.err).toContain('primary の席 1（数えていない）');
  });

  const withLine = (line: string) => (): World => {
    const world = makeWorld({ seats: 1 });
    return { ...world, tmux: [...world.tmux, line] };
  };
  const SEATS_UNUSABLE: { title: string; world: () => World }[] = [
    { title: 'tmux fails', world: () => makeWorld({ seats: 1, answer: failing('tmux', FAILED) }) },
    { title: 'tmux times out', world: () => makeWorld({ seats: 1, answer: failing('tmux', TIMED_OUT) }) },
    { title: 'tmux cannot start', world: () => makeWorld({ seats: 1, answer: failing('tmux', NOT_FOUND) }) },
    { title: 'a seat of ours is in no known worktree', world: withLine(`mcbd-${OWN}-claude-gone-issue-3:/work/gone-issue-3`) },
    { title: 'the name of a seat of ours has no known tool', world: withLine(`mcbd-${OWN}-mystery-thing-issue-1:/work/thing-issue-1`) },
    {
      title: 'the list names two namespaces',
      world: () => {
        const world = makeWorld({ seats: 1 });
        const [primary, seated] = world.trees.map(lsRow);
        const rows = [primary, { ...seated, tmuxSession: `mcbd-${FOREIGN}-claude-thing-issue-1` }];
        return { ...world, answer: failing('commandmate', ok(JSON.stringify(rows))) };
      },
    },
    {
      title: 'the list says a seat is up and tmux does not have it',
      world: () => ({ ...makeWorld({ seats: 1 }), tmux: [PRIMARY_LINE] }),
    },
  ];
  it.each(SEATS_UNUSABLE)('[先に赤] B23 $title: unreadable', async ({ world }) => {
    const r = await run(world(), request());
    expect(r.code).toBe(61);
    expect(limitOf(r, 'workers')).toMatchObject({ now: null, answer: 'unreadable' });
    expect(limitOf(r, 'workers').reason).toMatch(/\S/);
    expect(seatsOf(r)).toBeNull();
  });

  describe('B24 names that share a beginning', () => {
    const trees = [
      tree('x', [instance('claude', 'claude'), instance('issue-9', 'claude')], '/work/x'),
      tree('x-issue-1', [instance('opencode', 'opencode'), instance('opencode-v2', 'opencode-v2')], '/work/x'),
    ];
    const tmux = [
      `mcbd-${OWN}-claude-x:/work/x`,
      `mcbd-${OWN}-claude-x-issue-9:/work/x`,
      `mcbd-${OWN}-opencode-x-issue-1:/work/x-issue-1`,
      `mcbd-${OWN}-opencode-v2-x-issue-1:/work/x-issue-1`,
    ];

    it('[先に赤] B24 the place decides the worktree, and the longer tool name is read first', async () => {
      const r = await run(makeWorld({ cwd: '/work/x', trees, tmux }), request());
      expect(r.code).toBe(0);
      expect(seatsOf(r)).toStrictEqual([
        { tool: 'opencode-v2', worktree: 'x-issue-1', session: 'mcbd-0a1b2c3d-opencode-v2-x-issue-1', lsSaysStopped: false },
        { tool: 'opencode', worktree: 'x-issue-1', session: 'mcbd-0a1b2c3d-opencode-x-issue-1', lsSaysStopped: false },
      ]);
      expect(r.json.notCounted).toStrictEqual({ primary: 2, otherServers: 0 });
    });

    it('[先に赤] B24 the same name in a place the list does not know is unreadable, not a seat of the main checkout', async () => {
      const known = [tree('x', [instance('claude', 'claude')], '/work/x'), trees[1]];
      const moved = tmux.map((line) => (line.includes('x-issue-9') ? `mcbd-${OWN}-claude-x-issue-9:/work/x-issue-9` : line));
      const r = await run(makeWorld({ cwd: '/work/x', trees: known, tmux: moved }), request());
      expect(r.code).toBe(61);
      expect(limitOf(r, 'workers')).toMatchObject({ now: null, answer: 'unreadable' });
      expect(seatsOf(r)).toBeNull();
    });
  });

  it('[先に赤] B26 a seat tmux has and the list calls stopped counts, and only that one is marked', async () => {
    const world = makeWorld({ seats: 2 });
    const trees = [PRIMARY, world.trees[1], tree('thing-issue-2', [instance('claude', 'claude', false)])];
    const r = await run({ ...world, trees }, request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 2, answer: 'ok' });
    expect(seatsOf(r)).toStrictEqual([
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-claude-thing-issue-1', lsSaysStopped: false },
      { tool: 'claude', worktree: 'thing-issue-2', session: 'mcbd-0a1b2c3d-claude-thing-issue-2', lsSaysStopped: true },
    ]);
    const parts = r.err.split('は止まっていると言う');
    expect(parts).toHaveLength(2);
    // The seat named last before the mark is the stopped one.
    expect(parts[0].slice(parts[0].lastIndexOf('（mcbd-'))).toContain('mcbd-0a1b2c3d-claude-thing-issue-2');
  });

  it('[先に赤] B32 claude and claude-2 in one worktree are two seats', async () => {
    const world = makeWorld({
      trees: [PRIMARY, tree('thing-issue-1', [instance('claude', 'claude'), instance('claude-2', 'claude')])],
      tmux: [
        PRIMARY_LINE,
        `mcbd-${OWN}-claude-thing-issue-1:/work/thing-issue-1`,
        `mcbd-${OWN}-claude-thing-issue-1-2:/work/thing-issue-1`,
      ],
    });
    const r = await run(world, request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers').now).toBe(2);
    expect(seatsOf(r)).toStrictEqual([
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-claude-thing-issue-1', lsSaysStopped: false },
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-claude-thing-issue-1-2', lsSaysStopped: false },
    ]);
  });

  it.each([
    { title: 'the list does not know it', roster: [] },
    { title: 'the server took it over and the list says it is up', roster: [instance('claude', 'claude')] },
  ])('[先に赤] B34 an old name without a namespace, in a worktree of ours, counts as ours: $title', async ({ roster }) => {
    const world = makeWorld({
      trees: [PRIMARY, tree('thing-issue-1', roster)],
      tmux: [PRIMARY_LINE, 'mcbd-claude-thing-issue-1:/work/thing-issue-1'],
    });
    const r = await run(world, request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 1, answer: 'ok' });
    expect(seatsOf(r)).toStrictEqual([
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-claude-thing-issue-1', lsSaysStopped: false },
    ]);
    expect(r.json.notCounted).toStrictEqual({ primary: 1, otherServers: 0 });
  });

  it('[先に赤] B35 a place that holds a colon is read whole', async () => {
    const world = makeWorld({
      trees: [PRIMARY, tree('thing-issue-1', [instance('claude', 'claude')], '/work/thing', '/work/a:b/thing-issue-1')],
      tmux: [PRIMARY_LINE, `mcbd-${OWN}-claude-thing-issue-1:/work/a:b/thing-issue-1`],
    });
    const r = await run(world, request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 1, answer: 'ok' });
  });

  it('[先に赤] B35 a list of more than 1 MiB is read', async () => {
    const world = makeWorld({ seats: 1 });
    const rows = world.trees.map((entry) => ({ ...lsRow(entry), description: 'x'.repeat(MIB) }));
    const r = await run({ ...world, answer: failing('commandmate', ok(JSON.stringify(rows))) }, request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 1, answer: 'ok' });
    expect(r.calls.find((call) => call.cmd === 'commandmate')?.maxBuffer).toBe(32 * MIB);
  });

  it.each([
    { title: 'the only lane', lanes: [lane('beta', { subagents: null })] },
    { title: 'one lane of three', lanes: [lane('alpha'), lane('beta', { subagents: null }), lane('gamma')] },
  ])('[先に赤] B17 subagents left out of $title: unreadable, and the lane is named', async ({ lanes }) => {
    const r = await run(makeWorld(), request({ lanes }));
    expect(r.code).toBe(61);
    expect(limitOf(r, 'workers')).toMatchObject({ add: null, answer: 'unreadable' });
    expect(limitOf(r, 'workers').reason).toContain('beta');
    expect(limitOf(r, 'workers').reason).not.toMatch(/alpha|gamma/);
  });

  it('[先に赤] B17 subagents=0 in every lane is a declaration: 0', async () => {
    const r = await run(makeWorld(), request({ lanes: [lane('alpha'), lane('beta'), lane('gamma')] }));
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 0, add: 0, answer: 'ok' });
  });
});

describe('the heavy runs (#4368)', () => {
  it('[先に赤] B8 a vitest and its six workers are one run', async () => {
    const r = await run(makeWorld({ ps: PS_ONE_RUN }), request({ lanes: [lane('alpha', { heavy: 2 })] }));
    expect(r.code).toBe(0);
    expect(r.json.heavy).toMatchObject({ running: 1, planned: 2, needed: 90, left: 120 });
  });

  it.each([
    { heavy: 0, ps: PS_IDLE, running: 0, needed: 0, code: 0 },
    { heavy: 1, ps: PS_IDLE, running: 0, needed: 30, code: 60 },
    { heavy: 0, ps: PS_ONE_RUN, running: 1, needed: 30, code: 60 },
  ])('[先に赤] B9 the end has passed, $heavy planned and $running running: $code', async ({ heavy, ps, running, needed, code }) => {
    const r = await run(makeWorld({ ps }), request({ minutes: -30, lanes: [lane('alpha', { heavy })] }));
    expect(r.code).toBe(code);
    expect(r.json.heavy).toMatchObject({ running, planned: heavy, needed, left: 0 });
  });

  it('[先に赤] B19 the formula is printed, and the report holds the same values', async () => {
    const formula = '(1 走行中 + 4) × 30 分 = 150 分 > 残り 120 分';
    const r = await run(makeWorld({ ps: PS_ONE_RUN }), request({ lanes: [lane('alpha', { heavy: 4 })] }));
    expect(r.code).toBe(60);
    expect(r.err).toContain(formula);
    expect(r.json.heavy).toStrictEqual({ running: 1, planned: 4, minutesEach: 30, needed: 150, left: 120, formula });
  });

  it('[先に赤] B19 the minutes of a run are one constant: changed there, the formula and the report both follow', async () => {
    const source = fs.existsSync(PRODUCT) ? fs.readFileSync(PRODUCT, 'utf8') : '';
    const constant = /\bconst ([A-Z][A-Z0-9_]*) = 30;/g;
    expect([...source.matchAll(constant)]).toHaveLength(1);
    const copy = path.join(mkTemp('preflight-4368-copy-'), 'flow-preflight-45.mjs');
    const changed = source
      .replace(constant, 'const $1 = 45;')
      .replace(/(['"])\.\/(flow-wip|heavy-runs)\.mjs\1/g, (_, _quote: string, tool: string) =>
        JSON.stringify(pathToFileURL(path.join(TOOLS_DIR, `${tool}.mjs`)).href)
      );
    fs.writeFileSync(copy, changed);
    const formula = '(1 走行中 + 4) × 45 分 = 225 分 > 残り 120 分';
    const r = await run(makeWorld({ ps: PS_ONE_RUN }), request({ lanes: [lane('alpha', { heavy: 4 })] }), copy);
    expect(r.code).toBe(60);
    expect(r.err).toContain(formula);
    expect(r.json.heavy).toStrictEqual({ running: 1, planned: 4, minutesEach: 45, needed: 225, left: 120, formula });
  });

  it.each([
    { title: 'answers 0 with nothing', answer: ok('') },
    { title: 'answers 0 without this process', answer: ok('    1     0 launchd /sbin/launchd\n') },
    { title: 'times out', answer: TIMED_OUT },
    { title: 'cannot start', answer: NOT_FOUND },
  ])('[先に赤] B27 the process table $title: unreadable, not zero runs', async ({ answer }) => {
    const r = await run(makeWorld({ answer: failing('ps', answer) }), request());
    expect(r.code).toBe(61);
    expect(limitOf(r, 'heavy')).toMatchObject({ now: null, add: 0, answer: 'unreadable' });
    expect(limitOf(r, 'heavy').reason).toMatch(/\S/);
    expect(r.json.heavy.running).toBeNull();
  });

  it('[先に赤] B33 the minutes left are not rounded: four runs do not fit in 119.5', async () => {
    const r = await run(makeWorld(), request({ minutes: 119.5, lanes: [lane('alpha', { heavy: 4 })] }));
    expect(r.code).toBe(60);
    expect(r.json.heavy).toMatchObject({ needed: 120, left: 119.5 });
  });
});

describe('the arguments (#4368)', () => {
  it.each([
    { title: 'no reason', overrides: ['wip='] },
    { title: 'no equals sign', overrides: ['wip'] },
    { title: 'a blank reason', overrides: ['wip=   '] },
    { title: 'a reason of full-width blanks', overrides: ['wip=\u3000\u3000'] },
    { title: 'a reason with LF', overrides: ['wip=approved\nwip ok'] },
    { title: 'a reason with CR', overrides: ['wip=approved\rwip ok'] },
    { title: 'an unknown name', overrides: ['disk=approved'] },
    { title: 'the same name twice', overrides: ['wip=approved', 'wip=approved again'] },
    { title: 'all', overrides: ['all=approved'] },
  ])('[先に赤] B10 an override with $title: 2, and nothing is read', async ({ overrides }) => {
    const r = await run(makeWorld(), request({ overrides }));
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.fsCalls).toEqual([]);
  });

  const END = ['--until', until(120), '--urgent', 'none'];
  it.each([
    { title: 'a lane without branches', argv: ['--lane', 'a:workers=0,heavy=0,subagents=0', ...END] },
    { title: 'a lane without workers', argv: ['--lane', 'a:branches=0,heavy=0,subagents=0', ...END] },
    { title: 'a lane without heavy', argv: ['--lane', 'a:branches=0,workers=0,subagents=0', ...END] },
    { title: 'a negative number', argv: ['--lane', 'a:branches=-1,workers=0,heavy=0,subagents=0', ...END] },
    { title: 'a fraction', argv: ['--lane', 'a:branches=0,workers=1.5,heavy=0,subagents=0', ...END] },
    { title: 'a key with no number', argv: ['--lane', 'a:branches=,workers=0,heavy=0,subagents=0', ...END] },
    { title: 'the same key twice', argv: ['--lane', 'a:branches=0,branches=1,workers=0,heavy=0,subagents=0', ...END] },
    { title: 'an unknown key', argv: ['--lane', 'a:branches=0,workers=0,heavy=0,subagents=0,lanes=1', ...END] },
    { title: 'two lanes of one name', argv: ['--lane', lane('a'), '--lane', lane('a'), ...END] },
    { title: 'no lane', argv: END },
    { title: 'no --urgent', argv: ['--lane', lane('a'), '--until', until(120)] },
    { title: 'no --until', argv: ['--lane', lane('a'), '--urgent', 'none'] },
    { title: 'a time without an offset', argv: ['--lane', lane('a'), '--until', '2026-12-27T11:00:00', '--urgent', 'none'] },
  ])('[先に赤] B11 $title: 2, and nothing is read', async ({ argv }) => {
    const r = await run(makeWorld(), argv);
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.fsCalls).toEqual([]);
  });

  it.each([
    { state: 'fits', branches: 0, code: 0 },
    { state: 'is over', branches: 9, code: 60 },
  ])('[先に赤] B12 urgent Issues change the output only, when it $state', async ({ branches, code }) => {
    const world = makeWorld({ branches });
    const none = await run(world, request());
    const urgent = await run(world, request({ urgent: '#4918,#5002' }));
    expect([none.code, urgent.code]).toEqual([code, code]);
    for (const issue of ['4918', '5002']) {
      expect(urgent.err).toContain(`#${issue}`);
      expect(JSON.stringify(urgent.json.urgent)).toContain(issue);
      expect(none.err).not.toContain(`#${issue}`);
    }
    expect({ ...urgent.json, urgent: null }).toStrictEqual({ ...none.json, urgent: null });
  });
});

describe('several limits at once, and the overrides (#4368)', () => {
  it.each([
    {
      title: 'the first is over and the second unreadable',
      world: () => makeWorld({ branches: 9, answer: failing('commandmate', FAILED) }),
      heavy: 0,
      answers: ['over', 'unreadable', 'ok'],
    },
    {
      title: 'the first is unreadable and the last over',
      world: () => makeWorld({ answer: githubDown }),
      heavy: 5,
      answers: ['unreadable', 'ok', 'over'],
    },
  ])('[先に赤] B13 $title: 61, and every limit is still read and shown', async ({ world, heavy, answers }) => {
    const r = await run(world(), request({ lanes: [lane('alpha', { heavy })] }));
    expect(r.code).toBe(61);
    expect(r.json.limits.map((limit) => limit.answer)).toEqual(answers);
    for (const [i, name] of ['wip', 'workers', 'heavy'].entries()) {
      const shown = r.err.split('\n').some((line) => line.includes(name) && line.includes(answers[i]));
      expect(shown, `a line with ${name} and ${answers[i]}`).toBe(true);
    }
  });

  it('[先に赤] B20 an override lets it pass, but the answers and the reasons stay', async () => {
    const world = makeWorld({ branches: 9, answer: failing('commandmate', FAILED) });
    const overrides = ['wip=PM approved the ninth', 'workers=PM counted by hand', 'heavy=PM thought it was long'];
    const r = await run(world, request({ overrides }));
    expect(r.code).toBe(0);
    expect(limitOf(r, 'wip')).toMatchObject({ answer: 'over', override: 'PM approved the ninth', used: true });
    expect(limitOf(r, 'workers')).toMatchObject({ now: null, answer: 'unreadable', override: 'PM counted by hand', used: true });
    expect(limitOf(r, 'heavy')).toMatchObject({ answer: 'ok', override: 'PM thought it was long', used: false });
    for (const [name, answer, reason] of [
      ['wip', 'over', 'PM approved the ninth'],
      ['workers', 'unreadable', 'PM counted by hand'],
    ]) {
      expect(r.err).toContain(reason);
      expect(r.err.split('\n').some((line) => line.includes(name) && line.includes(answer))).toBe(true);
    }
  });

  it.each([
    { title: 'both', overrides: ['wip=PM approved', 'workers=PM approved'], code: 0 },
    { title: 'only the first', overrides: ['wip=PM approved'], code: 60 },
    { title: 'only the second', overrides: ['workers=PM approved'], code: 60 },
  ])('[先に赤] B31 two limits are over and $title overridden: $code', async ({ overrides, code }) => {
    const r = await run(makeWorld({ branches: 9, seats: 6 }), request({ overrides }));
    expect(r.code).toBe(code);
    expect(r.json.limits.map((limit) => limit.answer)).toEqual(['over', 'over', 'ok']);
  });
});

describe('it only reads (#4368)', () => {
  it('[先に赤] B14 the calls are these and no other, each with a time limit, and no file is written', async () => {
    const world = makeWorld({ branches: 1, seats: 1 });
    const scratch = mkTemp('preflight-4368-scratch-');
    const listing = () =>
      [home, lockRoot, scratch, world.root, path.join(world.root, '.commandmate')].map((dir) => fs.readdirSync(dir).sort());
    // Loaded first: only what the run itself writes may land in the scratch directory.
    await loadMain(PRODUCT);
    const before = listing();
    process.env.TMPDIR = scratch;
    const r = await run(world, request());
    expect(r.code).toBe(0);

    const tip = '1'.padStart(40, '0');
    const mergedFields = 'number,headRefName,headRefOid,baseRefName,isCrossRepository,mergedAt';
    expect(r.calls.map(({ cmd, args }) => [cmd, ...args].join(' ')).sort()).toEqual(
      [
        'git rev-parse --path-format=absolute --git-common-dir',
        'git rev-parse --path-format=absolute --git-common-dir',
        'git remote get-url origin',
        'git rev-parse --verify refs/remotes/origin/develop',
        'git worktree list --porcelain',
        'gh pr list --repo Owner/Thing --state open --base develop --limit 1000 --json number,headRefName,headRefOid,headRepositoryOwner,isCrossRepository,baseRefName',
        `gh pr list --repo Owner/Thing --state merged --base develop --limit 300 --json ${mergedFields}`,
        'git rev-parse --verify refs/remotes/origin/develop',
        'gh api repos/Owner/Thing/branches/develop --jq .commit.sha',
        'git rev-parse HEAD',
        `gh pr list --repo Owner/Thing --head feature/1 --base develop --state merged --limit 100 --json ${mergedFields}`,
        `git merge-base --is-ancestor ${tip} refs/remotes/origin/develop`,
        'git rev-parse HEAD',
        'commandmate ls --json',
        'tmux list-sessions -F #{session_name}:#{session_path}',
        'ps -axo pid=,ppid=,comm=,args=',
      ].sort()
    );
    for (const call of r.calls) {
      const shown = `${call.cmd} ${call.args.join(' ')}`;
      expect(Number.isInteger(call.timeout) && Number(call.timeout) >= 1, `the time limit of ${shown}`).toBe(true);
      expect(call.maxBuffer, `the output limit of ${shown}`).toBe(32 * MIB);
    }
    expect(r.fsCalls.filter((name) => !/^(?:readFile|stat|lstat|exists|access|realpath|readdir)(?:Sync)?$/.test(name))).toEqual([]);
    expect(listing()).toEqual(before);
    expect(fs.readFileSync(path.join(world.root, '.commandmate', 'flow.yaml'), 'utf8')).toBe('wip:\n  total: 8\n');
  });

  it('[先に赤] B16 as a real child without a lane it exits 2 and names the option', () => {
    const child = spawnSync(process.execPath, [PRODUCT, '--until', until(120), '--urgent', 'none'], {
      cwd: home,
      encoding: 'utf8',
      timeout: 30_000,
      // No command can be found, and the home is empty: even a wrong product reaches nothing.
      env: { NODE_ENV: 'test', HOME: home, PATH: lockRoot },
    });
    expect(child.status).toBe(2);
    expect(child.stderr).toContain('--lane');
  });
});

describe('where it is run from, and whose list it reads (#4368)', () => {
  it('B36 the list of another server, while our own seats are in tmux: unreadable, not zero seats; and no reason shows a whole path', async () => {
    const far = [tree('far', [instance('claude', 'claude')], '/far/far', '/far/far'), tree('far-issue-1', [], '/far/far', '/far/far-issue-1')];
    const rows = far.map((entry) => ({ ...lsRow(entry), tmuxSession: `mcbd-deadbeef-claude-${entry.id}` }));
    const world = makeWorld({ seats: 1, cwd: '/work/thing/docs', answer: failing('commandmate', ok(JSON.stringify(rows))) });
    const r = await run({ ...world, tmux: [...world.tmux, 'mcbd-deadbeef-claude-far:/far/far'] }, request());
    expect(r.code).toBe(61);
    expect(limitOf(r, 'workers')).toMatchObject({ now: null, answer: 'unreadable' });
    expect(limitOf(r, 'workers').reason).toContain('CM_PORT');
    expect(limitOf(r, 'workers').reason).toContain('流した場所（docs）');
    expect(r.json.namespace).toBe('deadbeef');
    expect(lineOf(r, 'workers')).toContain('数えた名前空間 deadbeef');
    expect(r.json.seats).toBeNull();
    expect(limitOf(r, 'wip')).toMatchObject({ now: 0, answer: 'ok' });
    expect(limitOf(r, 'heavy')).toMatchObject({ now: 0, answer: 'ok' });
    expect(limitOf(r, 'workers').reason).not.toContain('/work');
    expect(r.err).not.toContain('/work');

    // What a child says, and what is left of it: the last name of a path, and all that is not a path.
    const said = "cannot open '/private/tmp/tmux-501/default' or /work/thing/x.json: feature/1 https://api.github.com/repos/x";
    const kept = "cannot open 'default' or x.json: feature/1 https://api.github.com/repos/x";
    const broken: Answer = { status: 1, stdout: '', stderr: `${said}\n` };
    const samePlace = [PRIMARY, tree('thing-issue-1', [instance('claude', 'claude')], '/work/thing', '/work/thing')];
    const cases: { world: World; limit: LimitName; says: string }[] = [
      { world: makeWorld({ trees: samePlace }), limit: 'workers', says: '同じ場所の作業木が 2 つ在る（thing）' },
      { world: makeWorld({ answer: failing('commandmate', broken) }), limit: 'workers', says: kept },
      { world: makeWorld({ answer: failing('tmux', broken) }), limit: 'workers', says: kept },
      { world: makeWorld({ answer: failing('ps', broken) }), limit: 'heavy', says: kept },
      {
        world: makeWorld({ answer: (cmd, args) => (cmd === 'gh' && args.includes('open') ? broken : undefined) }),
        limit: 'wip',
        says: kept,
      },
    ];
    for (const { world: failed, limit, says } of cases) {
      const shown = await run(failed, request());
      expect(shown.code).toBe(61);
      expect(limitOf(shown, limit).reason).toContain(says);
      expect(`${shown.err}\n${shown.out.join('\n')}`).not.toMatch(/\/work|\/private/);
    }

    const printed: string[] = [];
    const crashing = makeWorld();
    const code = (productMain as Main)(request(), {
      spawnSync: fakeSpawn(crashing, []),
      monoNow: () => 0,
      wallNow: () => {
        throw new Error("no clock at '/private/tmp/clock'");
      },
      cwd: crashing.cwd,
      env: {},
      fs: recordingFs(crashing, []),
      selfPid: SELF_PID,
      stdout: (line: string) => printed.push(line),
      stderr: (line: string) => printed.push(line),
    });
    expect(code).toBe(1);
    expect(printed.join('\n')).toContain("unexpected error: no clock at 'clock'");
    expect(printed.join('\n')).not.toMatch(/\/work|\/private/);
  });

  type Start = { title: string; cwd: string; realpaths: Record<string, string | null> };
  const INSIDE: Start[] = [
    { title: 'a folder in a worktree', cwd: '/work/thing-issue-1/src/lib', realpaths: {} },
    { title: 'the root of a worktree', cwd: '/work/thing-issue-1', realpaths: {} },
    { title: 'a symlink into a worktree', cwd: '/links/here', realpaths: { '/links/here': '/work/thing-issue-1/docs' } },
    { title: 'a folder in the main checkout', cwd: '/work/thing/docs', realpaths: {} },
  ];
  it.each(INSIDE)('B37 run from $title: the seats are counted as ever', async ({ cwd, realpaths }) => {
    const r = await run(makeWorld({ seats: 1, cwd, realpaths }), request());
    expect(r.code).toBe(0);
    expect(limitOf(r, 'workers')).toMatchObject({ now: 1, answer: 'ok' });
    expect(seatsOf(r)).toStrictEqual([
      { tool: 'claude', worktree: 'thing-issue-1', session: 'mcbd-0a1b2c3d-claude-thing-issue-1', lsSaysStopped: false },
    ]);
  });

  const OUTSIDE: Start[] = [
    { title: 'only shares its beginning with a worktree', cwd: '/work/thing-issue-10', realpaths: {} },
    { title: 'has no real path', cwd: '/work/thing-issue-1', realpaths: { '/work/thing-issue-1': null } },
  ];
  it.each(OUTSIDE)('B38 the place it is run from $title: unreadable', async ({ cwd, realpaths }) => {
    const world = makeWorld({ cwd, realpaths, trees: seatedTrees(1), tmux: seatedLines(1) });
    const r = await run(world, request());
    expect(r.code).toBe(61);
    expect(limitOf(r, 'workers')).toMatchObject({ now: null, answer: 'unreadable' });
    expect(limitOf(r, 'workers').reason).toContain('流した場所');
    expect(limitOf(r, 'workers').reason).not.toContain('/work');
  });

  it('B39 the namespace that was counted is in the line and in the report', async () => {
    const r = await run(makeWorld(), request());
    expect(r.code).toBe(0);
    expect(r.json.namespace).toBe('0a1b2c3d');
    expect(lineOf(r, 'workers')).toContain('数えた名前空間 0a1b2c3d');
  });

  it('B39 when the list cannot be read, the namespace is not known', async () => {
    const r = await run(makeWorld({ answer: failing('commandmate', FAILED) }), request());
    expect(r.code).toBe(61);
    expect(r.json.namespace).toBeNull();
    expect(lineOf(r, 'workers')).toContain('数えた名前空間 不明');
  });
});

describe('the lines for people (#4368)', () => {
  const NEXT_STEP = '始めない。対応は docs/orchestrate/exit-codes.md の flow-preflight の節';

  it('B43 at 0 there is no next step', async () => {
    const r = await run(makeWorld(), request());
    expect(r.code).toBe(0);
    expect(r.err).not.toContain('始めない');
  });

  it.each([
    { code: 60, world: () => makeWorld({ branches: 9 }) },
    { code: 61, world: () => makeWorld({ answer: failing('commandmate', FAILED) }) },
  ])('B43 at $code the last line is the next step', async ({ code, world }) => {
    const r = await run(world(), request());
    expect(r.code).toBe(code);
    expect(r.err.split('\n').pop()).toBe(NEXT_STEP);
  });

  it.each([
    { title: 'two', world: () => makeWorld({ branches: 2 }), text: '数えた枝: feature/1、feature/2', unmerged: ['feature/1', 'feature/2'] },
    { title: 'none', world: () => makeWorld(), text: '数えた枝: 無し', unmerged: [] },
    { title: 'unreadable', world: () => makeWorld({ branches: 2, answer: githubDown }), text: '数えた枝: 読めない', unmerged: null },
  ])('B44 the branches that were counted are named: $title', async ({ world, text, unmerged }) => {
    const r = await run(world(), request());
    expect(lineOf(r, 'wip')).toContain(text);
    expect(r.json.unmerged).toStrictEqual(unmerged);
  });

  it('B45 what became of each override is said in the line of its own limit', async () => {
    const world = makeWorld({ branches: 9, answer: failing('commandmate', FAILED) });
    const overrides = ['wip=PM approved the ninth', 'workers=PM counted by hand', 'heavy=PM thought it was long'];
    const r = await run(world, request({ overrides }));
    expect(r.code).toBe(0);
    expect(lineOf(r, 'wip')).toContain('overridden: PM approved the ninth');
    expect(lineOf(r, 'workers')).toContain('overridden: PM counted by hand');
    expect(lineOf(r, 'heavy')).toContain('heavy の上書きは使われなかった（PM thought it was long）');
    expect(lineOf(r, 'heavy')).not.toContain('overridden');
  });

  it('B46 it says it is advice, and repeats what every lane declared', async () => {
    const lanes = [lane('alpha', { branches: 1, workers: 2, heavy: 3 }), lane('beta', { subagents: null })];
    const r = await run(makeWorld(), request({ lanes }));
    const lines = r.err.split('\n');
    expect(lines).toContain('flow-preflight: 着手前の検査（全レーンの合計）。助言で、許可・予約ではない');
    expect(lines).toContain('レーン alpha: branches 1・workers 2・heavy 3・subagents 0');
    expect(lines).toContain('レーン beta: branches 0・workers 0・heavy 0・subagents 申告なし');
  });

  it.each([
    { code: 0, branches: 0 },
    { code: 60, branches: 9 },
  ])('B47 without --json stdout is empty and all else is the same: $code', async ({ code, branches }) => {
    const world = makeWorld({ branches, seats: 1 });
    const withJson = await run(world, request());
    const without = await run(world, request(), PRODUCT, false);
    expect([withJson.code, without.code]).toEqual([code, code]);
    expect(withJson.out).toHaveLength(1);
    expect(without.out).toEqual([]);
    expect(without.err).toBe(withJson.err);
    expect(without.err).toContain('flow-preflight: exit');
  });
});

describe('more of the arguments (#4368)', () => {
  it.each([
    { title: 'ESC', char: '\u001b' },
    { title: 'VT', char: '\u000b' },
    { title: 'FF', char: '\u000c' },
    { title: 'NEL', char: '\u0085' },
    { title: 'NUL', char: '\u0000' },
  ])('B40 a reason with $title: 2, and nothing is read', async ({ char }) => {
    const r = await run(makeWorld(), request({ overrides: [`wip=approved${char}wip ok`] }));
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.fsCalls).toEqual([]);
  });

  it.each([
    { title: 'ESC', char: '\u001b' },
    { title: 'NEL', char: '\u0085' },
  ])('B40 a lane name with $title: 2, nothing is read, and the character is not printed', async ({ char }) => {
    const r = await run(makeWorld(), request({ lanes: [lane(`al${char}pha`)] }));
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.fsCalls).toEqual([]);
    expect(r.err).not.toContain(char);
  });

  it.each([
    { title: '--until twice', argv: [...request(), '--until', until(60)] },
    { title: '--urgent twice', argv: [...request(), '--urgent', 'none'] },
    { title: 'a day the month does not have', argv: ['--lane', lane('a'), '--until', '2026-02-30T18:00:00+09:00', '--urgent', 'none'] },
    { title: 'an urgent Issue without its mark', argv: request({ urgent: '4918' }) },
    { title: 'an unknown argument', argv: [...request(), '--force'] },
  ])('B49 $title: 2, and nothing is read', async ({ argv }) => {
    const r = await run(makeWorld(), argv);
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.fsCalls).toEqual([]);
  });

  it('B41 the tools it can read are those CommandMate has', () => {
    expect([...TOOLS].sort()).toEqual([...CLI_TOOL_IDS].sort());
    expect(new Set(TOOLS).size).toBe(TOOLS.length);
  });
});

describe('as a real child (#4368)', () => {
  /** Only what is in `bin` can be found, and the home is empty: nothing real is reached. */
  function start(file: string, argv: string[], bin: string) {
    return spawnSync(process.execPath, [file, ...argv], {
      cwd: home,
      encoding: 'utf8',
      timeout: 30_000,
      env: { NODE_ENV: 'test', HOME: home, PATH: bin },
    });
  }

  it.each([
    { title: 'the file', target: PRODUCT, inside: '' },
    { title: 'its folder', target: TOOLS_DIR, inside: 'flow-preflight.mjs' },
  ])('B42 started through a symlink to $title it still runs: 2, not a silent 0', ({ target, inside }) => {
    const link = path.join(mkTemp('preflight-4368-link-'), 'linked.mjs');
    fs.symlinkSync(target, link);
    const child = start(path.join(link, inside), ['--until', until(120), '--urgent', 'none'], lockRoot);
    expect(child.status).toBe(2);
    expect(child.stderr).toContain('--lane');
  });

  const PAST = ['--until', '2020-01-01T00:00:00+09:00', '--urgent', 'none'];

  it('B50 with its own defaults and no command to find: 61', () => {
    const child = start(PRODUCT, ['--lane', lane('alpha'), ...PAST, '--json'], mkTemp('preflight-4368-bin-'));
    expect(child.status).toBe(61);
    const report = JSON.parse(child.stdout) as Report;
    expect(report.limits.map((limit) => limit.answer)).toEqual(['unreadable', 'unreadable', 'unreadable']);
  });

  it('B50 with its own defaults, a process table that holds it, and no time left: 60', () => {
    const bin = mkTemp('preflight-4368-bin-');
    // The parent of the script is the product itself.
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\necho "$PPID 1 node node flow-preflight.mjs"\n', { mode: 0o755 });
    const argv = ['--lane', lane('alpha', { heavy: 1 }), ...PAST, '--override', 'wip=no git here', '--override', 'workers=no seats here', '--json'];
    const child = start(PRODUCT, argv, bin);
    expect(child.status).toBe(60);
    const report = JSON.parse(child.stdout) as Report;
    expect(report.limits.map((limit) => limit.answer)).toEqual(['unreadable', 'unreadable', 'over']);
    expect(report.heavy).toMatchObject({ running: 0, planned: 1, needed: 30, left: 0 });
  });
});

describe('the limit of the workers is the one the team document states (#4368)', () => {
  /** The number in the sentence that sets the limit. */
  function statedLimit(text: string): number {
    const found = [...text.matchAll(/合わせて、リーダーの数によらずマシンで (\d+) 本まで/g)];
    expect(found).toHaveLength(1);
    return Number(found[0][1]);
  }
  /** The one comparison both rows use. */
  function expectStated(limit: number | null, text: string): void {
    expect(limit).toBe(statedLimit(text));
  }

  it('[先に赤] B15 the report and the document agree', async () => {
    const r = await run(makeWorld(), request());
    expect(r.code).toBe(0);
    expectStated(limitOf(r, 'workers').limit, fs.readFileSync(QUEUE_DOC, 'utf8'));
  });

  it('[対照] B15 the comparison is green on the document and red on a copy with another number', () => {
    const text = fs.readFileSync(QUEUE_DOC, 'utf8');
    const copy = text.replace(/(?<=マシンで )\d+(?= 本まで)/, '6');
    expect(copy).not.toBe(text);
    expect(() => expectStated(5, text)).not.toThrow();
    expect(() => expectStated(5, copy)).toThrow();
  });
});

describe('the fake world (#4368)', () => {
  it('[対照] the time helper writes the offset of Japan, and halves of a minute', () => {
    expect(until(120)).toBe('2026-12-27T11:00:00+09:00');
    expect(until(119.5)).toBe('2026-12-27T10:59:30+09:00');
    expect(until(-30)).toBe('2026-12-27T08:30:00+09:00');
  });

  it('[対照] the fake child ends past its output limit, as the real one does', () => {
    const world = makeWorld({ answer: failing('commandmate', ok('x'.repeat(MIB + 1))) });
    const spawn = fakeSpawn(world, []);
    expect(spawn('commandmate', ['ls', '--json']).error).toEqual({ code: 'ENOBUFS' });
    expect(spawn('commandmate', ['ls', '--json'], { maxBuffer: 32 * MIB }).status).toBe(0);
  });
});
