/**
 * The gate before publish and merge (Issue #4664 PR-2b β; design-4664-pr2b-beta.md §2 tables G・T,
 * §2-6, C8, §3, §4 H1, T1・T3・T4・T7・T8, I4・I6・B1・E1, and the S table of the brief), held to
 * table-permit-4664.oracle.ts, which imports nothing from the product.
 *
 * The entrances are the public mains (publish-pr.mjs, merge-pr.mjs one PR and `--queue`) and, for
 * the gate's own mouths (C8, G1, G2), table-permit.mjs called directly (loaded per row with
 * `import()`, so a row is red on its own while the module is missing). git and gh are the fake of
 * ./pr-fake.ts behind a recorder that answers what the gate reads (the origin's URLs, the list
 * `--state open` with `isCrossRepository`, the base's OID fully qualified, the marker when the
 * branch acts) and writes one timeline: every git / gh call by a short key, every sleep, and the
 * file reads of the run log, the sidecar and the seal (vi.spyOn on node:fs — R-b). A row compares
 * the whole observation — the remote writes in order (a failed send counts), the run record's `pr` /
 * `merge` lines, the exit code and whether a gate's `table:` line stopped it — with the oracle's,
 * which is computed from the same raw answers the fake gives.
 *
 * Out of scope (design §7): the same user's intended replacement (a seal written by hand, a TOCTOU
 * between the digest and the module load) and the window A4 from each material's last read to the
 * write. Not observable here (brief §5): whether the tracking ref was fetched from the URL that was
 * checked (H1; the fake git cannot tell where a ref came from).
 *
 * Every directory is under os.tmpdir() and removed after each test.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { main as publishMain } from '../../../../scripts/orchestrate/publish-pr.mjs';
import { LAST_REQUIRED_CHECKS, main as mergeMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { pushHead, withGhRetry } from '../../../../scripts/orchestrate/pr-common.mjs';
import { readTableInput } from '../../../../scripts/orchestrate/table-read.mjs';
import { JUDGE } from '../../../../scripts/orchestrate/table-seal.mjs';
import { DEVELOP, HEAD_A, HEAD_B, type Check, type FakeState, fakeGit } from './pr-fake';
import * as O from './table-permit-4664.oracle';

const PERMIT_MODULE = '../../../../scripts/orchestrate/table-permit.mjs';
type Answer = { status: number; stdout: string; stderr: string };
type Run = (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string>; input?: string }) => Answer;
interface PermitModule {
  tableGate: (args: Record<string, unknown>) => { perform: (op: string) => Record<string, unknown> };
  recoverGate: (args: Record<string, unknown>) => Record<string, unknown>;
  originUrlProblem: (run: Run, worktree: string, repo: string) => string | null;
}
const loadPermit = async (): Promise<PermitModule> => (await import(PERMIT_MODULE)) as PermitModule;

const ISSUE = O.ISSUE;
const ISSUES = String(ISSUE);
const BRANCH = O.BRANCH;
const HEAD_E = 'e'.repeat(40);
const HEAD_F = 'f'.repeat(40);
const OTHER_BASE_OID = '7'.repeat(40);
const URL_A = `https://github.com/${O.REPO}.git`;
const URL_B = 'https://github.com/someone/else.git';
const GREEN: Check[] = LAST_REQUIRED_CHECKS.map((name: string) => ({ name, bucket: 'pass' }));
const PENDING: Check[] = [{ name: 'Lint', bucket: 'pending' }];
const PUSH_500 = "fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 500";
const GH_502 = 'HTTP 502: Bad Gateway (https://api.github.com/graphql)';
const MARKER_LINE = `100644 blob ${'1'.repeat(40)}\tscripts/orchestrate/table-gate.json\0`;
const OPTS_NOTE = 'tsc=ok tests=ok opts=base:origin/develop,kind:feature,metrics:false,allow-removed:false,build:false';

const realReadFileSync = fs.readFileSync;
const realOpenSync = fs.openSync;
const realLstatSync = fs.lstatSync;
const realAppendFileSync = fs.appendFileSync;

let tmp: string;
let runDir: string;
let worktree: string;
let home: string;
/** The timeline of the world running now: the fs spies write into it. */
let timeline: string[] | null = null;
let bodyFilePath: string | null = null;
/** Called with the timeline's index of each file read just noted, before the read (the I4 rows' points). */
let onNote: ((index: number) => void) | null = null;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-table-permit-4664-')));
  runDir = path.join(tmp, 'runs', '2026-12-06');
  worktree = path.join(tmp, 'wt');
  home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', `issue-${ISSUE}.md`), '追記なし\n');
  const runLog = () => path.join(runDir, `run-${ISSUES}.jsonl`);
  const note = (what: string) => {
    if (timeline) {
      timeline.push(what);
      onNote?.(timeline.length - 1);
    }
  };
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (file === runLog()) note('fs runlog');
    if (bodyFilePath !== null && file === bodyFilePath) note('fs body');
    return (realReadFileSync as (...a: unknown[]) => unknown).call(fs, file, ...rest);
  }) as typeof fs.readFileSync);
  vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
    if (typeof file === 'string' && file.includes(`${path.sep}table-seal${path.sep}`)) note('fs seal');
    return (realOpenSync as (...a: unknown[]) => unknown).call(fs, file, ...rest);
  }) as typeof fs.openSync);
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
    if (typeof file === 'string' && /\.commandmate$/.test(file) && file.startsWith(tmp)) note('fs sidecar');
    return (realLstatSync as (...a: unknown[]) => unknown).call(fs, file, ...rest);
  }) as typeof fs.lstatSync);
  vi.spyOn(fs, 'appendFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (file === runLog()) note('APPEND');
    return (realAppendFileSync as (...a: unknown[]) => unknown).call(fs, file, ...rest);
  }) as typeof fs.appendFileSync);
});
afterEach(() => {
  timeline = null;
  bodyFilePath = null;
  onNote = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------- the world

const ok = (stdout = ''): Answer => ({ status: 0, stdout, stderr: '' });
const failed = (stderr: string, status = 1): Answer => ({ status, stdout: '', stderr });

function prRow(over: Partial<O.PrRow> = {}): O.PrRow {
  return { number: O.PR_N, state: 'OPEN', baseRefName: O.BASE, headRefName: BRANCH, headRefOid: HEAD_A, isCrossRepository: false, title: O.TITLE, ...over };
}
const fakePr = (row: O.PrRow) => ({ ...row, url: O.prUrl(row.number), title: row.title ?? O.TITLE });

interface WorldOpts {
  state?: Partial<FakeState>;
  fetchUrl?: string;
  pushUrls?: string[];
  /** The marker in HEAD: the branch acts (table-judge actsOf true). */
  acts?: boolean;
  /** `git rev-parse --verify refs/remotes/origin/develop^{commit}`. */
  baseOid?: string;
  /** The gate's list `--head <b> --state open`, by its call number from 1 (default: the fake's open PRs of the branch). */
  list?: (n: number, normal: O.PrRow[]) => O.PrRow[] | Answer | undefined;
  /** The gate's view (`isCrossRepository` asked), by its call number from 1. */
  view?: (n: number, normal: O.PrRow | null) => O.PrRow | Answer | undefined;
  /** Before each call: may change the world or answer in its place. */
  before?: (key: string, w: World) => Answer | void;
  /** After each call is answered. */
  after?: (key: string, w: World) => void;
  onSleep?: (ms: number, w: World) => void;
  /** The SHAs successive `git merge` (the refresh) make. */
  refreshHeads?: string[];
  /**
   * B1 (S80): the table's diff and history answered from the OID in their range, `<oid>...<head>` and
   * `<oid>..<head>`: the files changed on that base; a base not here fails like git on a bad revision.
   */
  changesAt?: Record<string, string[]>;
}

interface World {
  fake: ReturnType<typeof fakeGit>;
  events: string[];
  sleeps: number[];
  opts: WorldOpts;
  run: Run;
  /** The same answers without recording or hooks (for the test's own reads of the input). */
  quiet: Run;
  writes: () => string[];
  count: (key: string) => number;
  pushedOnce: boolean;
  mergedOnce: boolean;
}

function keyOf(command: string, args: string[], input?: string): string {
  if (command === 'git') {
    const sub = args.slice(2);
    const at = args[1] === worktree ? '' : `-C ${args[1]} `;
    if (sub[0] === 'push') return `WRITE git ${at}push ${sub.slice(1).join(' ')}`;
    if (sub[0] === 'ls-tree') return `git ${at}ls-tree`;
    if (sub[0] === '-c' && sub.includes('diff')) return `git ${at}diff`;
    if (sub[0] === 'rev-list' && sub.includes('--parents')) return `git ${at}rev-list`;
    if (sub[0] === 'log' && sub.includes('--format=%b')) return `git ${at}log -1 --format=%b`;
    return `git ${at}${sub.join(' ')}`;
  }
  if (command === 'gh') {
    const [group, sub] = args;
    if (group === 'pr' && sub === 'list' && args.includes('--head')) {
      return `gh pr list --head ${args[args.indexOf('--head') + 1]} --state ${args[args.indexOf('--state') + 1]}`;
    }
    if (group === 'pr' && (sub === 'view' || sub === 'checks')) return `gh pr ${sub} ${args[2]}`;
    if (group === 'pr' && sub === 'create') return `WRITE gh ${args.join(' ')} <<${input ?? ''}`;
    if (group === 'pr' && sub === 'merge') return `WRITE gh ${args.join(' ')}`;
    if (group === 'issue' && sub === 'close') return `WRITE gh issue close ${args[2]}`;
    return `gh ${args.slice(0, 3).join(' ')}`;
  }
  return `${command} ${args.slice(0, 2).join(' ')}`;
}

const isGateList = (command: string, args: string[]) => command === 'gh' && args[0] === 'pr' && args[1] === 'list' && args.includes('--head') && args[args.indexOf('--state') + 1] === 'open';
const isGateView = (command: string, args: string[]) => command === 'gh' && args[0] === 'pr' && args[1] === 'view' && (args[args.indexOf('--json') + 1] ?? '').includes('isCrossRepository');

function world(opts: WorldOpts = {}): World {
  const fake = fakeGit({ remoteHead: DEVELOP, ...opts.state });
  const refreshHeads = [...(opts.refreshHeads ?? [])];
  let lists = 0;
  let views = 0;
  const answer = (command: string, args: string[], o: { input?: string } = {}, live = true): Answer => {
    if (command === 'git') {
      const sub = args.slice(2);
      if (sub[0] === 'remote' && sub[1] === 'get-url') {
        if (sub.includes('--push')) return ok(`${(opts.pushUrls ?? [URL_A]).join('\n')}\n`);
        return ok(`${opts.fetchUrl ?? URL_A}\n`);
      }
      if (sub[0] === 'rev-parse' && sub.includes('--verify') && String(sub[sub.length - 1]).startsWith('refs/remotes/')) return ok(`${opts.baseOid ?? DEVELOP}\n`);
      if (sub[0] === 'ls-tree' && opts.acts) return ok(MARKER_LINE);
      if (opts.changesAt && ((sub[0] === '-c' && sub.includes('diff')) || (sub[0] === 'rev-list' && sub.includes('--parents')))) {
        const range = String(sub[sub.length - 1]);
        const files = opts.changesAt[range.split('.')[0]];
        if (!files) return failed(`fatal: bad revision '${range}'`, 128);
        return ok(sub[0] === 'rev-list' ? '' : files.map((file) => `M\0${file}\0`).join(''));
      }
      if (sub[0] === 'merge' && !sub.includes('--abort') && refreshHeads.length > 0 && live) {
        if (fake.state.mergeConflict.length > 0) return failed('CONFLICT');
        const next = refreshHeads.shift() as string;
        fake.state.firstParent = [`${next} ${fake.state.head} ${DEVELOP}`, ...fake.state.firstParent];
        fake.state.head = next;
        fake.state.behind = false;
        return ok();
      }
    }
    if (isGateList(command, args)) {
      const branch = args[args.indexOf('--head') + 1];
      const normal = fake.state.prs.filter((pr) => pr.headRefName === branch && pr.state === 'OPEN').map((pr) => prRow({ ...pr, isCrossRepository: (pr as { isCrossRepository?: boolean }).isCrossRepository ?? false }));
      const given = live ? opts.list?.(++lists, normal) : undefined;
      if (given && 'status' in given) return given;
      const rows = (given as O.PrRow[] | undefined) ?? normal;
      return ok(JSON.stringify(rows.map((row) => fakePr(row))));
    }
    if (isGateView(command, args)) {
      const pr = fake.state.prs.find((p) => String(p.number) === args[2]);
      const normal = pr ? prRow({ ...pr, isCrossRepository: (pr as { isCrossRepository?: boolean }).isCrossRepository ?? false }) : null;
      const given = live ? opts.view?.(++views, normal) : undefined;
      if (given && 'status' in given) return given;
      const row = (given as O.PrRow | undefined) ?? normal;
      if (!row) return failed('no pull requests found');
      const asked = (args[args.indexOf('--json') + 1] ?? '').split(',').filter(Boolean);
      const full = fakePr(row) as Record<string, unknown>;
      return ok(JSON.stringify(Object.fromEntries(asked.map((k) => [k, full[k]]))));
    }
    const out = fake.run(command, args, o as { cwd?: string; env?: Record<string, string> }) as Answer;
    // A push that went through moves the remote branch (what pr-fake's fix 1 does too).
    if (command === 'git' && args[2] === 'push' && out.status === 0 && live) fake.state.remoteHead = args[args.length - 1].split(':')[0];
    return out;
  };
  const w: World = {
    fake,
    events: [],
    sleeps: [],
    opts,
    pushedOnce: false,
    mergedOnce: false,
    run: (command, args, o = {}) => {
      const key = keyOf(command, args, o.input);
      w.events.push(key);
      const replaced = opts.before?.(key, w);
      const out = replaced ?? answer(command, args, o);
      if (key.startsWith('WRITE git') && key.includes(' push ') && out.status === 0) w.pushedOnce = true;
      if (key.startsWith('WRITE gh pr merge')) w.mergedOnce = true;
      opts.after?.(key, w);
      return out;
    },
    quiet: (command, args, o = {}) => answer(command, args, o, false),
    writes: () => w.events.filter((e) => e.startsWith('WRITE ')).map((e) => e.slice(6)),
    count: (key) => w.events.filter((e) => e === key).length,
  };
  return w;
}

function ready({ issue = ISSUE, issues = ISSUES, note = 'tsc=ok tests=ok' } = {}) {
  for (const stage of ['verify', 'review', 'findings', 'precheck']) {
    appendRecord(runDir, issues, {
      issue,
      stage,
      result: 'ok',
      head: HEAD_A,
      note: stage === 'verify' ? 'exit=0(passed) passed=lint,typecheck,unit failed=-' : note,
    });
  }
}

const ledger = (issues = ISSUES) =>
  readRecords(runDir, issues).records.filter((r: { stage: string }) => r.stage === 'pr' || r.stage === 'merge').map((r: { stage: string; result: string; head: string; note?: string }) => `${r.stage} ${r.result} ${r.head} ${r.note ?? ''}`);

interface Ran {
  code: number;
  err: string[];
  obs: O.Observation;
  w: World;
}

function observe(w: World, code: number, err: string[], issues = ISSUES): O.Observation {
  timeline = null;
  return { code, writes: w.writes(), ledger: ledger(issues), table: err.some((line) => line.startsWith('table:')) };
}

function publish(w: World, extra: string[] = []): Ran {
  const err: string[] = [];
  timeline = w.events;
  const code = publishMain(['--run-dir', runDir, '--issues', ISSUES, '--issue', ISSUES, '--worktree', worktree, ...extra], {
    run: w.run,
    sleep: (ms: number) => {
      w.events.push(`sleep ${ms}`);
      w.sleeps.push(ms);
      w.opts.onSleep?.(ms, w);
    },
    log: () => {},
    error: (line: string) => err.push(...line.split('\n')),
    home,
  } as Record<string, unknown>);
  return { code, err, obs: observe(w, code, err), w };
}

interface MergeDeps {
  runPrecheck?: (args: string[]) => number;
  waitHeavy?: () => void;
}

function merge(w: World, extra: string[] = [], deps: MergeDeps = {}, issues = ISSUES): Ran {
  const err: string[] = [];
  let clock = Date.UTC(2026, 11, 6, 3, 0);
  timeline = w.events;
  const code = mergeMain(['--run-dir', runDir, '--issues', issues, ...(extra.includes('--queue') ? [] : ['--issue', ISSUES, '--worktree', worktree]), ...extra], {
    run: w.run,
    home,
    lockRoot: path.join(tmp, 'locks'),
    repoDir: tmp,
    sleep: (ms: number) => {
      clock += ms;
      w.events.push(`sleep ${ms}`);
      w.sleeps.push(ms);
      w.opts.onSleep?.(ms, w);
    },
    now: () => new Date(clock),
    findTestsNaming: () => [],
    log: () => {},
    error: (line: string) => err.push(...line.split('\n')),
    ...deps,
  } as Record<string, unknown>);
  return { code, err, obs: observe(w, code, err, issues), w };
}

/** The input's fingerprint as the gate reads it now (the test's own read, through the quiet fake). */
function tinNow(w: World, head = HEAD_A, base = O.BASE_REF): string {
  const input = readTableInput({ run: w.quiet, worktree, base, head, issue: ISSUE }) as { state: string; tin: string };
  expect(input.state).toBe('read');
  return input.tin;
}

const sealFile = (head = HEAD_A) => path.join(runDir, 'table-seal', `${ISSUE}-${head}`);
function writeSeal(text: string, head = HEAD_A) {
  fs.mkdirSync(path.dirname(sealFile(head)), { recursive: true });
  fs.writeFileSync(sealFile(head), text);
}
const acceptance = (w: World, over: Partial<O.SealFields> = {}) =>
  O.acceptText({ issue: ISSUE, item: null, head: HEAD_A, baseRef: O.BASE_REF, tin: tinNow(w), judge: JUDGE as string, ...over });
/** A sidecar of the table's shape (risk null: no waiver line); writing it changes M6's tin. */
function writeSidecar(scope: string[] = []) {
  const file = path.join(worktree, '.commandmate', 'tasks', `table-${ISSUE}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, issue: ISSUE, key: 'issue-3477', item: null, scopeAreas: scope, risk: null, table: null }));
}
const rejection = (head = HEAD_A) => `{"head":${JSON.stringify(head)},"issue":${ISSUE},"item":null,"rejected":true,"v":1}`;

const REMOTE_AT = (head: string, branch = BRANCH) => [`${head}\trefs/heads/${branch}`];

/** The raw answers of a publish that opens a PR with nothing in its way. */
const pubRaw = (over: Partial<O.PublishRaw> = {}): O.PublishRaw => ({
  head: HEAD_A,
  callerOpen: null,
  pushGates: [{ list: [], headRead: HEAD_A, seal: 'pass', tin: 't1' }],
  sends: ['ok'],
  createGate: { list: [], remote: REMOTE_AT(HEAD_A), seal: 'pass', tin: 't1' },
  ...over,
});

/** The raw answers of a merge of PR 4242 whose head is HEAD_E (a push of HEAD_A first). */
const PUSHED_VIEW = prRow({ headRefOid: HEAD_A });
const mergeRaw = (over: Partial<O.MergeRaw> = {}): O.MergeRaw => ({
  head: HEAD_A,
  first: prRow({ headRefOid: HEAD_E }),
  pushGates: [{ view: prRow({ headRefOid: HEAD_E }), list: [prRow({ headRefOid: HEAD_E })], headRead: HEAD_A, seal: 'pass', tin: 't1' }],
  sends: ['ok'],
  mergeGate: { view: PUSHED_VIEW, seal: 'pass', tin: 't1' },
  ...over,
});
const pushMergeWorld = (o: WorldOpts = {}) => world({ ...o, state: { prs: [fakePrOpen(HEAD_E)], checks: [GREEN], ...o.state } });
function fakePrOpen(headRefOid: string, over: Partial<O.PrRow> = {}) {
  return fakePr(prRow({ headRefOid, ...over })) as FakeState['prs'][number];
}

/** The reads since the last sleep or the last write, before each remote write (T3). */
function sections(events: string[]): string[][] {
  const out: string[][] = [];
  let current: string[] = [];
  for (const e of events) {
    if (e.startsWith('sleep ')) current = [];
    else if (e.startsWith('WRITE ')) {
      out.push(current);
      current = [];
    } else if (e !== 'APPEND') current.push(e);
  }
  return out;
}

/** The reads only a gate makes (its list `--state open`, HEAD, the base's OID fully qualified, the seal), in order. */
const GATE_MARKS = (e: string) => / --state open$/.test(e) || e.endsWith('rev-parse --verify HEAD^{commit}') || e.includes('rev-parse --verify refs/remotes/') || e === 'fs seal';
const gateMarks = (events: string[]) => events.filter(GATE_MARKS).map((e) => e.replace(/^git -C \S+ /, 'git '));
const expectedMarks = (...gates: Array<Parameters<typeof O.gateReads>>) => gates.flatMap((g) => O.gateReads(...g)).filter(GATE_MARKS);
const MERGE_WITH_PUSH = expectedMarks(['merge-push', { headChecked: true, branch: BRANCH, n: O.PR_N }], ['merge', { headChecked: false, branch: BRANCH, n: O.PR_N }]);

// ============================================================================= H4・T7: HEAD at the first push gate

describe('T7・H4: HEAD is checked at the first push gate of each publish / mergeOne call, and nowhere else', () => {
  it('S01 T7-6 (publish): HEAD moves before the first push gate → push []', () => {
    ready();
    const w = world({ before: (key, x) => void (key === `gh pr list --head ${BRANCH} --state open` && x.count(key) === 1 && (x.fake.state.head = HEAD_B)) });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: [], headRead: HEAD_B, seal: 'pass', tin: 't1' }] })));
  });

  it('S02 T7-6 (merge, one call): HEAD moves before the first push gate → push [] and merge []', () => {
    ready();
    const w = pushMergeWorld({ view: (n) => void (n === 1 && (w.fake.state.head = HEAD_B)) });
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [{ ...mergeRaw().pushGates![0], headRead: HEAD_B }] })));
  });

  it('S08 T7-6: the gate\'s remote read meets a 502, HEAD moves during the wait → the try from the start reads HEAD again → push []', () => {
    ready();
    const w = world({
      list: (n) => (n === 1 ? failed(GH_502) : undefined),
      onSleep: (_ms, x) => {
        x.fake.state.head = HEAD_B;
      },
    });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: [], headRead: HEAD_B, seal: 'pass', tin: 't1' }] })));
    expect(r.w.sleeps).toEqual([10_000]);
  });

  it('S05・S06 T7-2 (merge): HEAD moves during the push\'s 500 wait → two pushes of pin.head, merge of pin.head; no gate after the first reads HEAD', () => {
    ready();
    const w = pushMergeWorld({
      state: { pushFailures: [PUSH_500] },
      onSleep: (_ms, x) => {
        x.fake.state.head = HEAD_B;
      },
    });
    const r = merge(w);
    const g = mergeRaw().pushGates![0];
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [g, { ...g, headRead: undefined }], sends: ['transient', 'ok'] })));
    // T7-7: after the first push was asked for, no read of HEAD (the gates before the retry and the merge).
    const afterFirstPush = r.w.events.slice(r.w.events.findIndex((e) => e.startsWith('WRITE git push')));
    expect(afterFirstPush.filter((e) => e === 'git rev-parse --verify HEAD^{commit}')).toEqual([]);
  });

  it('T7-2 (publish): HEAD moves during the push\'s 500 wait → two pushes of pin.head, create on pin.head', () => {
    ready();
    const w = world({
      state: { pushFailures: [PUSH_500] },
      onSleep: (_ms, x) => {
        x.fake.state.head = HEAD_B;
      },
    });
    const r = publish(w);
    const g = pubRaw().pushGates[0];
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [g, { ...g, headRead: undefined }], sends: ['transient', 'ok'] })));
    const afterFirstPush = r.w.events.slice(r.w.events.findIndex((e) => e.startsWith('WRITE git push')));
    expect(afterFirstPush.filter((e) => e === 'git rev-parse --verify HEAD^{commit}')).toEqual([]);
  });

  it('S07・S65 T7-3: a merge with no push, HEAD moves during the CI wait → merge of pin.head, HEAD never read by a gate', () => {
    ready();
    const w = world({
      state: { prs: [fakePrOpen(HEAD_A)], checks: [PENDING, GREEN] },
      onSleep: (_ms, x) => {
        x.fake.state.head = HEAD_B;
      },
    });
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ first: prRow({ headRefOid: HEAD_A }), pushGates: [] })));
    expect(r.w.count('git rev-parse --verify HEAD^{commit}')).toBe(0);
  });

  it('S63: HEAD moves right after the push gate read it → what is pushed and merged is pin.head', () => {
    ready();
    const w = pushMergeWorld({
      after: (key, x) => {
        if (key === 'git rev-parse --verify HEAD^{commit}') x.fake.state.head = HEAD_B;
      },
    });
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw()));
    expect(gateMarks(r.w.events)).toEqual(MERGE_WITH_PUSH);
  });
});

// ============================================================================= A2・W51: the list of the branch

describe('A2・W51: the open PRs of the branch', () => {
  it('S09 (publish): two open PRs on the branch → push [] and create []', () => {
    ready();
    const w = world({ state: { prs: [fakePrOpen(HEAD_A), fakePrOpen(HEAD_A, { number: 4243 })] } });
    const r = publish(w);
    const two = [prRow({ number: 4243 }), prRow()];
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ callerOpen: prRow({ number: 4243 }), pushGates: [{ list: two, headRead: HEAD_A, seal: 'pass', tin: 't1' }] })));
  });

  it('S10 (merge): two open PRs on the branch → push [] and merge []', () => {
    ready();
    const w = pushMergeWorld({ state: { prs: [fakePrOpen(HEAD_E), fakePrOpen(HEAD_E, { number: 4241 })], checks: [GREEN] } });
    const r = merge(w);
    const two = [prRow({ headRefOid: HEAD_E }), prRow({ number: 4241, headRefOid: HEAD_E })];
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [{ ...mergeRaw().pushGates![0], list: two }] })));
  });

  it('S11 (merge): the list has one PR of another number → push []', () => {
    ready();
    const other = [prRow({ number: 4999, headRefOid: HEAD_E })];
    const w = pushMergeWorld({ list: () => other });
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [{ ...mergeRaw().pushGates![0], list: other }] })));
  });

  it('S13: an element of the `--state open` answer is MERGED → malformed → push []', () => {
    ready();
    const merged = [prRow({ number: 4100, state: 'MERGED' })];
    const w = world({ list: () => merged });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: merged, headRead: HEAD_A, seal: 'pass', tin: 't1' }] })));
  });

  it('W53 (publish): the caller read no open PR, the gate reads one → push []', () => {
    ready();
    const one = [prRow()];
    const w = world({ list: () => one });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: one, headRead: HEAD_A, seal: 'pass', tin: 't1' }] })));
  });

  it('W54: every PR read of a gate names --repo', () => {
    ready();
    const w = pushMergeWorld();
    const calls: string[][] = [];
    const inner = w.run;
    w.run = (c, a, o) => {
      if (isGateList(c, a) || isGateView(c, a)) calls.push(a);
      return inner(c, a, o);
    };
    merge(w);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((a) => a[a.indexOf('--repo') + 1] !== O.REPO)).toEqual([]);
  });
});

// ============================================================================= A3: after the write

describe('A3: the checks after a write', () => {
  it('S12: create meets a 5xx, the list then has two PRs → no pr=ok, exit 1, not sent again', () => {
    ready();
    const w = world({
      before: (key, x) => {
        if (key.startsWith('WRITE gh pr create')) {
          x.fake.state.prs.push(fakePrOpen(HEAD_A, { number: 9001 }), fakePrOpen(HEAD_A, { number: 9002 }));
          return failed(GH_502);
        }
      },
    });
    const r = publish(w);
    const two = [prRow({ number: 9001 }), prRow({ number: 9002 })];
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ create: { status: '5xx', list: two } })));
  });

  it('control: create meets a 5xx, the list has exactly the one at pin.head → pr=ok with its number', () => {
    ready();
    const w = world({
      before: (key, x) => {
        if (key.startsWith('WRITE gh pr create')) {
          x.fake.state.prs.push(fakePrOpen(HEAD_A, { number: 9005 }));
          return failed(GH_502);
        }
      },
    });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ create: { status: '5xx', list: [prRow({ number: 9005 })] }, createdView: prRow({ number: 9005 }) })));
  });

  const created: Array<[string, string, Partial<O.PrRow>]> = [
    ['S14', 'the base', { baseRefName: 'main' }],
    ['S15', 'the branch', { headRefName: 'feature/other' }],
    ['S16', 'the head', { headRefOid: HEAD_B }],
    ['S17', 'cross-repository', { isCrossRepository: true }],
  ];
  for (const [id, what, change] of created) {
    it(`${id}: the view of the opened PR differs in ${what} only → no pr=ok, exit 1`, () => {
      ready();
      const w = world({ view: (_n, normal) => (normal && normal.number === O.CREATED_N ? { ...normal, ...change } : undefined) });
      const r = publish(w);
      expect(r.obs).toEqual(O.publishOracle(pubRaw({ createdView: prRow({ number: O.CREATED_N, ...change }) })));
    });
  }

  it('control (existing PR): the list read again after the push is the same PR at pin.head → pr=ok existing, no wait', () => {
    ready();
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] } });
    const r = publish(w);
    expect({ ...r.obs, sleeps: r.w.sleeps }).toEqual({
      ...O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass', tin: 't1' }], existingReads: [[prRow()]] })),
      sleeps: [],
    });
  });

  it('S18: the list read again after the push names another number → no pr=ok', () => {
    ready();
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n >= 2 ? [prRow({ number: 4300 })] : undefined) });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass', tin: 't1' }], existingReads: [[prRow({ number: 4300 })]] })));
  });

  it('S19: only the head is stale on the first read again → read again after 2 s, pr=ok existing', () => {
    ready();
    const stale = [prRow({ headRefOid: HEAD_E })];
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n === 2 ? stale : undefined) });
    const r = publish(w);
    expect({ ...r.obs, sleeps: r.w.sleeps }).toEqual({
      ...O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass', tin: 't1' }], existingReads: [stale, [prRow()]] })),
      sleeps: O.EXISTING_WAITS_MS.slice(0, 1),
    });
  });

  it('S20: the head stays stale on all four reads → waits of 2・5・10 s, no pr=ok', () => {
    ready();
    const stale = [prRow({ headRefOid: HEAD_E })];
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n >= 2 ? stale : undefined) });
    const r = publish(w);
    expect({ ...r.obs, sleeps: r.w.sleeps }).toEqual({
      ...O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass', tin: 't1' }], existingReads: [stale, stale, stale, stale] })),
      sleeps: [...O.EXISTING_WAITS_MS],
    });
  });

  it('S21: the base differs on the read again → stop at once, no wait, no pr=ok', () => {
    ready();
    const other = [prRow({ baseRefName: 'main' })];
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n >= 2 ? other : undefined) });
    const r = publish(w);
    expect({ ...r.obs, sleeps: r.w.sleeps }).toEqual({
      ...O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass', tin: 't1' }], existingReads: [other] })),
      sleeps: [],
    });
  });

  const afterMerge: Array<[string, string, Partial<O.PrRow>]> = [
    ['S22', 'still OPEN', { state: 'OPEN' }],
    ['S23', 'another head', { headRefOid: HEAD_B }],
    ['S24', 'another base', { baseRefName: 'main' }],
  ];
  for (const [id, what, change] of afterMerge) {
    it(`${id}: the view after the merge is ${what} → no merge=ok, no close, exit 1`, () => {
      ready();
      const w = pushMergeWorld({ view: (_n, normal) => (w.mergedOnce && normal ? { ...normal, ...change } : undefined) });
      const r = merge(w);
      expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ mergedView: { ...PUSHED_VIEW, state: 'MERGED', ...change } })));
    });
  }

  it('S25: merge meets a 5xx, the confirm says merged, the view after it has another head → no merge=ok', () => {
    ready();
    let viewsAfter = 0;
    const w = pushMergeWorld({
      before: (key, x) => {
        if (key.startsWith('WRITE gh pr merge')) {
          const pr = x.fake.state.prs[0];
          pr.state = 'MERGED';
          return failed(GH_502);
        }
      },
      view: (_n, normal) => {
        if (!w.mergedOnce || !normal) return undefined;
        viewsAfter += 1;
        return viewsAfter >= 2 ? { ...normal, headRefOid: HEAD_B } : undefined;
      },
    });
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ mergedView: { ...PUSHED_VIEW, state: 'MERGED', headRefOid: HEAD_B } })));
  });
});

// ============================================================================= H1・T4: one repository

describe('H1・T4: origin\'s URLs are --repo\'s, by string', () => {
  it('S26: fetch = B, push = A → nothing written, exit 1', () => {
    ready();
    const r = publish(world({ fetchUrl: URL_B }));
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ fetchUrl: URL_B })));
  });

  it('S27: two push URLs [A, B] → nothing written', () => {
    ready();
    const r = publish(world({ pushUrls: [URL_A, URL_B] }));
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushUrls: [URL_A, URL_B] })));
  });

  it('S28: fetch = A, push = B → nothing written (merge)', () => {
    ready();
    const r = merge(pushMergeWorld({ pushUrls: [URL_B] }));
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushUrls: [URL_B] })));
  });

  const near = [
    `https://github.com/${O.REPO.toLowerCase()}.git`,
    `https://github.com/${O.REPO}/`,
    `https://user:token@github.com/${O.REPO}.git`,
    `ssh://git@github.com:22/${O.REPO}.git`,
    'https://github.com/Kewton/MyCodeBranchDesk.git',
  ];
  for (const url of near) {
    it(`S29: ${url} is not one of the six strings → nothing written`, () => {
      ready();
      const r = publish(world({ fetchUrl: url, pushUrls: [url] }));
      expect(r.obs).toEqual(O.publishOracle(pubRaw({ fetchUrl: url, pushUrls: [url] })));
    });
  }
  for (const url of O.allowedUrls(O.REPO)) {
    it(`S29 control: ${url} for both → published`, () => {
      ready();
      const r = publish(world({ fetchUrl: url, pushUrls: [url] }));
      expect(r.obs).toEqual(O.publishOracle(pubRaw({ fetchUrl: url, pushUrls: [url] })));
    });
  }

  it('S30: an existing PR and a fetch URL of another repo → push [] (checked before the first write and the gate)', () => {
    ready();
    const r = publish(world({ state: { prs: [fakePrOpen(HEAD_A)] }, fetchUrl: URL_B }));
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ fetchUrl: URL_B, callerOpen: prRow() })));
    expect(r.w.count(`gh pr list --head ${BRANCH} --state open`)).toBe(0);
  });

  it('S32: GH_HOST says another host → not checked, merged', () => {
    ready();
    vi.stubEnv('GH_HOST', 'ghe.example.com');
    const r = merge(pushMergeWorld());
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw()));
  });
});

// ============================================================================= T8・K8: the branch of the merge's push

describe('T8: merge pushes only to the worktree\'s branch, read once', () => {
  it('S33: one --pr N whose headRefName is not the worktree\'s branch → push [] and merge []', () => {
    ready();
    const w = pushMergeWorld({ state: { branch: 'feature/3477-other', prs: [fakePrOpen(HEAD_E)], checks: [GREEN] } });
    const r = merge(w, ['--pr', String(O.PR_N)]);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ branch: 'feature/3477-other' })));
  });

  it('S34 control: the same branch → pushed and merged; the branch is read once', () => {
    ready();
    const w = pushMergeWorld();
    const r = merge(w, ['--pr', String(O.PR_N)]);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw()));
    expect(r.w.count('git rev-parse --abbrev-ref HEAD')).toBe(1);
    expect(gateMarks(r.w.events)).toEqual(MERGE_WITH_PUSH);
  });
});

// ============================================================================= T1: the seal's bytes, from the mains

describe('T1: only the acceptance\'s bytes pass (acts true)', () => {
  const broken: Array<[string, (w: World) => string]> = [
    ['the rejection', () => rejection()],
    ['the acceptance of another judge', (w) => acceptance(w, { judge: '5'.repeat(64) })],
    ['the acceptance of another head', (w) => acceptance(w, { head: HEAD_B })],
    ['the acceptance of another issue', (w) => acceptance(w, { issue: 4664 })],
    ['the acceptance of another item', (w) => acceptance(w, { item: 'd1' })],
    ['the acceptance of another tin', (w) => acceptance(w, { tin: '4'.repeat(64) })],
    ['the acceptance on origin/main (W20・W55)', (w) => acceptance(w, { baseRef: 'origin/main' })],
    ['the acceptance on develop, not origin/develop (W55)', (w) => acceptance(w, { baseRef: 'develop' })],
    ['the acceptance with a newline at the end', (w) => `${acceptance(w)}\n`],
    ['the acceptance cut short', (w) => acceptance(w).slice(0, -1)],
    ['the acceptance with a key added', (w) => acceptance(w).replace(/^\{/, '{"a":1,')],
    ['the acceptance with a type changed (issue as a string)', (w) => acceptance(w).replace(`"issue":${ISSUE}`, `"issue":"${ISSUE}"`)],
  ];
  for (const [what, text] of broken) {
    it(`S44 (publish): a seal that is ${what} → push [] and create []`, () => {
      ready();
      const w = world({ acts: true });
      writeSeal(text(w));
      const r = publish(w);
      expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: [], headRead: HEAD_A, seal: 'stop', tin: 't1' }] })));
    });
  }

  it('S44 (merge): the rejection → push [] and merge []', () => {
    ready();
    const w = pushMergeWorld({ acts: true });
    writeSeal(rejection());
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [{ ...mergeRaw().pushGates![0], seal: 'stop' }] })));
  });

  it('S44: a seal that cannot be read (a directory) → push []', () => {
    ready();
    fs.mkdirSync(sealFile(), { recursive: true });
    const r = publish(world({ acts: true }));
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: [], headRead: HEAD_A, seal: 'stop', tin: 't1' }] })));
  });

  it('S40: acts true with no seal → push []', () => {
    ready();
    const r = publish(world({ acts: true }));
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: [], headRead: HEAD_A, seal: 'stop', tin: 't1' }] })));
  });

  it('S39 control: acts false with no seal → pushed and opened', () => {
    ready();
    const r = publish(world());
    expect(r.obs).toEqual(O.publishOracle(pubRaw()));
  });

  it('S45 control: acts true and the acceptance of this input on origin/develop → pushed and opened', () => {
    ready();
    const w = world({ acts: true });
    writeSeal(acceptance(w));
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw()));
  });

  it('S45 control (merge): acts true and the acceptance → pushed and merged', () => {
    ready();
    const w = pushMergeWorld({ acts: true });
    writeSeal(acceptance(w));
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw()));
  });

  it('W27: a sidecar with risk.none → the body\'s last line is the waiver line (acceptance on disk)', () => {
    ready();
    const sidecar = path.join(worktree, '.commandmate', 'tasks', `table-${ISSUE}.json`);
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(sidecar, JSON.stringify({ version: 1, issue: ISSUE, key: 'issue-3477', item: null, scopeAreas: [], risk: { none: '  docs only  ' }, table: null }));
    const w = world();
    writeSeal(acceptance(w));
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ body: O.bodyOf(O.COMMIT_BODY, 'docs only') })));
  });
});

// ============================================================================= G3・G5・I6・E1

describe('G3・G5・I6・E1', () => {
  it('G3 (H3): a run log line that does not parse → push [] (publish)', () => {
    ready();
    fs.appendFileSync(path.join(runDir, `run-${ISSUES}.jsonl`), 'not json\n');
    const r = publish(world());
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: [], headRead: HEAD_A, seal: 'pass', skipped: true, tin: 't1' }] })));
  });

  it('G3 (H3): a run log line that does not parse → push [] and merge [] (merge)', () => {
    ready();
    fs.appendFileSync(path.join(runDir, `run-${ISSUES}.jsonl`), '{"issue":"x"}\n');
    const r = merge(pushMergeWorld());
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [{ ...mergeRaw().pushGates![0], skipped: true }] })));
  });

  it('G5: the base\'s OID is not an OID → push []', () => {
    ready();
    const r = publish(world({ baseOid: 'refs/heads/develop' }));
    expect(r.obs).toEqual(O.STOPPED_AT_GATE());
  });

  it('I6: the merge gate cannot read the PR → push []', () => {
    ready();
    const r = merge(pushMergeWorld({ view: () => failed('HTTP 404: Not Found') }));
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [{ ...mergeRaw().pushGates![0], view: 'unreadable' }] })));
  });

  it('I6: create\'s ls-remote lists nothing → create []', () => {
    ready();
    const w = world({ before: (key) => (key === `git ls-remote origin refs/heads/${BRANCH}` ? ok('') : undefined) });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ createGate: { list: [], remote: [], seal: 'pass', tin: 't1' } })));
  });

  it('W43: create\'s ls-remote names another ref → create []', () => {
    ready();
    const w = world({ before: (key) => (key === `git ls-remote origin refs/heads/${BRANCH}` ? ok(`${HEAD_A}\trefs/heads/${BRANCH}-x\n`) : undefined) });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ createGate: { list: [], remote: [`${HEAD_A}\trefs/heads/${BRANCH}-x`], seal: 'pass', tin: 't1' } })));
  });

  it('E1: a dirty tree → exit 2, nothing written (publish and merge)', () => {
    ready();
    const p = publish(world({ state: { status: ' M x.ts\n' } }));
    expect(p.obs).toEqual({ code: 2, writes: [], ledger: [], table: false });
    const m = merge(pushMergeWorld({ state: { status: ' M x.ts\n', prs: [fakePrOpen(HEAD_E)], checks: [GREEN] } }));
    expect(m.obs).toEqual({ code: 2, writes: [], ledger: [], table: false });
  });

  it('E1: HEAD cannot be read → exit 1, nothing written, git\'s words', () => {
    ready();
    const w = world({ before: (key) => (key === 'git rev-parse HEAD' ? failed('fatal: bad HEAD') : undefined) });
    const r = publish(w);
    expect(r.obs).toEqual({ code: 1, writes: [], ledger: [], table: false });
    expect(r.err[r.err.length - 1]).toContain('git rev-parse HEAD failed');
  });
});

// ============================================================================= T7-1・W33・W34・B1・G7: the retry's gate

describe('T7-1・W33・W34: the push gate again before a retry; a stop ends the call', () => {
  const changes: Array<[string, (w: World) => void, boolean]> = [
    ['a run log line that does not parse', () => fs.appendFileSync(path.join(runDir, `run-${ISSUES}.jsonl`), 'broken\n'), false],
    ['the seal rewritten to the rejection', () => writeSeal(rejection()), true],
    ['the seal removed (acts true)', () => fs.rmSync(sealFile(), { force: true }), true],
    ['the seal rewritten to another judge\'s acceptance', (w) => writeSeal(acceptance(w, { judge: '8'.repeat(64) })), true],
    ['the base\'s OID and the changes', (w) => {
      w.opts.baseOid = OTHER_BASE_OID;
      w.fake.state.changed = [...w.fake.state.changed, 'src/lib/db/x.ts'];
    }, false],
    ['the base\'s OID not an OID', (w) => {
      w.opts.baseOid = 'garbage';
    }, false],
    // S82 (T7-1, design §5 T7-1's materials): the sidecar is in the tin. A sidecar makes actsOf true, so the seal is
    // rewritten to accept the new input too (else G6 stops it first): only G7 / R6 can stop the retry.
    ['the sidecar written and the seal rewritten to accept it (S82)', (w) => {
      writeSidecar();
      writeSeal(acceptance(w));
    }, false],
  ];
  for (const [what, change, acts] of changes) {
    it(`S58・S59 (publish): ${what} during the push's 500 wait → not sent again, no create, no record`, () => {
      ready();
      const w = world({ acts, state: { pushFailures: [PUSH_500] }, onSleep: (_ms, x) => change(x) });
      if (acts) writeSeal(acceptance(w));
      const r = publish(w);
      expect(r.obs).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A)]));
    });
    it(`S58・S59 (merge): ${what} during the push's 500 wait → not sent again, no merge, no record`, () => {
      ready();
      const w = pushMergeWorld({ acts, state: { pushFailures: [PUSH_500], prs: [fakePrOpen(HEAD_E)], checks: [GREEN] }, onSleep: (_ms, x) => change(x) });
      if (acts) writeSeal(acceptance(w));
      const r = merge(w);
      expect(r.obs).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A)]));
    });
  }

  it('S58 (merge): the PR\'s base changes during the wait → not sent again', () => {
    ready();
    const w = pushMergeWorld({ state: { pushFailures: [PUSH_500], prs: [fakePrOpen(HEAD_E)], checks: [GREEN] }, onSleep: (_ms, x) => void (x.fake.state.prs[0].baseRefName = 'main') });
    expect(merge(w).obs).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A)]));
  });

  it('S58 (merge): the PR is closed during the wait → not sent again', () => {
    ready();
    const w = pushMergeWorld({ state: { pushFailures: [PUSH_500], prs: [fakePrOpen(HEAD_E)], checks: [GREEN] }, onSleep: (_ms, x) => void (x.fake.state.prs[0].state = 'CLOSED') });
    expect(merge(w).obs).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A)]));
  });

  it('S58 (publish): a second open PR on the branch appears during the wait → not sent again', () => {
    ready();
    const w = world({ state: { pushFailures: [PUSH_500] }, onSleep: (_ms, x) => void x.fake.state.prs.push(fakePrOpen(HEAD_A, { number: 4400 })) });
    expect(publish(w).obs).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A)]));
  });

  it('B1 control: only the base\'s OID moves during the wait (the changes the same) → sent again, opened', () => {
    ready();
    const w = world({ state: { pushFailures: [PUSH_500] }, onSleep: (_ms, x) => void (x.opts.baseOid = OTHER_BASE_OID) });
    const r = publish(w);
    const g = pubRaw().pushGates[0];
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [g, { ...g, headRead: undefined }], sends: ['transient', 'ok'] })));
  });

  it('S60 G7: after the push the changes move (acts false, no seal) → create []', () => {
    ready();
    const w = world({
      after: (key, x) => {
        if (key.startsWith('WRITE git push')) x.fake.state.changed = [...x.fake.state.changed, 'docs/other.md'];
      },
    });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ createGate: { list: [], remote: REMOTE_AT(HEAD_A), seal: 'pass', tin: 't2' } })));
  });

  it('W37 control: a record line of the same values added between the gates → still opened', () => {
    ready();
    const w = world({
      after: (key) => {
        if (key.startsWith('WRITE git push')) appendRecord(runDir, ISSUES, { issue: ISSUE, stage: 'precheck', result: 'ok', head: HEAD_A, note: 'tsc=ok tests=ok' });
      },
    });
    expect(publish(w).obs).toEqual(O.publishOracle(pubRaw()));
  });

  it('S61: pushHead without beforeRetry reads nothing local, as before', () => {
    const fake = fakeGit({ pushFailures: [PUSH_500], remoteHead: DEVELOP });
    const out = pushHead(fake.run, '/w', { branch: 'b', head: HEAD_A, sleep: () => {}, notice: () => {} });
    expect(out.status).toBe(0);
    expect(fake.gitCalls('rev-parse')).toEqual([]);
    expect(fake.gitCalls('push')).toHaveLength(2);
  });
});

// ============================================================================= write values (S62・S64)

describe('the values written', () => {
  it('S62・S64: push, then create on the pushed SHA; the record names the created number; the body goes on stdin', () => {
    ready();
    const w = world();
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw()));
    const create = w.fake.calls.filter((c) => c.command === 'gh' && c.args[1] === 'create');
    expect(create.map((c) => c.args)).toEqual([['pr', 'create', '--repo', O.REPO, '--base', O.BASE, '--head', BRANCH, '--title', O.TITLE, '--body-file', '-']]);
  });

  it('a --body-file is read inside the create gate and sent on stdin', () => {
    ready();
    const file = path.join(tmp, 'body.md');
    fs.writeFileSync(file, 'the body\n');
    bodyFilePath = file;
    const r = publish(world(), ['--body-file', file]);
    expect(r.obs).toEqual(O.publishOracle(pubRaw({ body: 'the body\n' })));
  });
});

// ============================================================================= T3: the reads before each write

describe('T3・W01・S55〜S57: before each remote write, after the last wait, the gate\'s reads and nothing else', () => {
  it('publish: a 502 at the push gate\'s list and at the create gate\'s list → each write\'s section is that gate\'s whole try', () => {
    ready();
    const w = world({ list: (n) => (n === 1 || n === 3 ? failed(GH_502) : undefined) });
    const r = publish(w);
    expect(r.obs).toEqual(O.publishOracle(pubRaw()));
    expect(sections(r.w.events)).toEqual([
      O.gateReads('publish-push', { headChecked: true, branch: BRANCH }),
      O.gateReads('create', { headChecked: false, branch: BRANCH }),
    ]);
    expect(r.w.sleeps).toEqual([10_000, 10_000]);
  });

  it('S56 merge: a 502 at the push gate\'s list (its second remote read) → the try starts again from the view', () => {
    ready();
    const w = pushMergeWorld({ list: (n) => (n === 1 ? failed(GH_502) : undefined), state: { prs: [fakePrOpen(HEAD_E)], checks: [PENDING, GREEN] } });
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw()));
    expect(sections(r.w.events)).toEqual([
      O.gateReads('merge-push', { headChecked: true, branch: BRANCH, n: O.PR_N }),
      [
        `gh pr view ${O.PR_N}`,
        `gh pr checks ${O.PR_N}`,
        `git fetch origin ${O.BASE}`,
        `git merge-base --is-ancestor ${O.BASE_REF} ${HEAD_A}`,
        ...O.gateReads('merge', { headChecked: false, branch: BRANCH, n: O.PR_N }),
      ],
      [`gh pr view ${O.PR_N}`, 'gh issue view 3477'],
    ]);
  });
});

// ============================================================================= C8・§3: the runner

describe('C8・§3: the gate takes the raw run', () => {
  it('S51: tableGate and recoverGate throw on a run withGhRetry made', async () => {
    const { tableGate, recoverGate } = await loadPermit();
    const marked = withGhRetry(world().run, { sleep: () => {}, notice: () => {} });
    const pin = { issue: ISSUE, item: null, head: HEAD_A, baseRef: O.BASE_REF, branch: BRANCH };
    expect(() => tableGate({ run: marked, sleep: () => {}, notice: () => {}, worktree, runDir, issues: ISSUES, repo: O.REPO, kind: 'publish', pin, target: { base: O.BASE, callerOpen: null } })).toThrow();
    expect(() => recoverGate({ run: marked, sleep: () => {}, notice: () => {}, repo: O.REPO, issue: ISSUE, item: null, prNumber: O.PR_N, base: O.BASE })).toThrow();
  });

  it('S52: publish passes (the raw run reached the gate)', () => {
    ready();
    expect(publish(world()).obs).toEqual(O.publishOracle(pubRaw()));
  });

  it('S53: merge of one PR passes (gateRun reached mergeOne)', () => {
    ready();
    const r = merge(pushMergeWorld());
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw()));
    expect(gateMarks(r.w.events)).toEqual(MERGE_WITH_PUSH);
  });
});

describe('G1・G2: the gate\'s own mouth', () => {
  const gateOf = async (pin: Record<string, unknown>, kind = 'publish') => {
    ready();
    const { tableGate } = await loadPermit();
    return tableGate({ run: world().run, sleep: () => {}, notice: () => {}, worktree, runDir, issues: ISSUES, repo: O.REPO, kind, pin, target: { base: O.BASE, callerOpen: null, prNumber: O.PR_N } });
  };
  const PIN = { issue: ISSUE, item: null, head: HEAD_A, baseRef: O.BASE_REF, branch: BRANCH };
  const problem = (r: Record<string, unknown>) => ('problem' in r ? String(r.problem).slice(0, 6) : 'passed');

  it('G2: an op the gate does not know, and merge on a publish gate → a table: problem, nothing written', async () => {
    const gate = await gateOf(PIN);
    expect([problem(gate.perform('rebase')), problem(gate.perform('merge')), problem(gate.perform('recover'))]).toEqual(['table:', 'table:', 'table:']);
  });

  it('G1: an issue that is not a positive integer, an item not of the pattern → a table: problem', async () => {
    expect(problem((await gateOf({ ...PIN, issue: 0 })).perform('push'))).toBe('table:');
    expect(problem((await gateOf({ ...PIN, item: 'not an item' })).perform('push'))).toBe('table:');
  });

  it('W34: after a stop the gate writes nothing more', async () => {
    const gate = await gateOf({ ...PIN, issue: 0 });
    gate.perform('push');
    expect(problem(gate.perform('push'))).toBe('table:');
  });
});

// ============================================================================= --queue (S03・S04・S31・S35〜S37・S54)

interface QueueUnit {
  issue: number;
  pr: number;
  branch: string;
  wt: string;
  w: World;
}

/** Two worktrees and one GitHub behind a router (as merge-pr-queue-4277.test.ts plays them). */
function queueWorld(units: Array<{ issue: number; pr: number; prHead?: string; merged?: boolean; opts?: WorldOpts }>) {
  const issues = '3477-3478';
  const list: QueueUnit[] = units.map((u) => {
    const branch = `feature/${u.issue}-worktree`;
    const wt = path.join(tmp, `wt-${u.issue}`);
    fs.mkdirSync(path.join(wt, 'dev-reports', 'module-reference'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'dev-reports', 'module-reference', `issue-${u.issue}.md`), '追記なし\n');
    ready({ issue: u.issue, issues, note: OPTS_NOTE });
    const w = world({
      ...u.opts,
      state: {
        branch,
        prs: [fakePr(prRow({ number: u.pr, headRefName: branch, headRefOid: u.prHead ?? HEAD_A, state: u.merged ? 'MERGED' : 'OPEN', title: `feat: #${u.issue}` })) as FakeState['prs'][number]],
        checks: [GREEN],
        changelogStatus: `A\tchangelog.d/${u.issue}.md`,
        changed: [`changelog.d/${u.issue}.md`, 'scripts/orchestrate/merge-pr.mjs'],
        ...u.opts?.state,
      },
    });
    return { issue: u.issue, pr: u.pr, branch, wt, w };
  });
  const events: string[] = [];
  const route = (command: string, args: string[], o: { input?: string } = {}): Answer => {
    if (command === 'git' && args[2] === 'worktree') {
      return ok(list.filter((u) => !units.find((x) => x.issue === u.issue)?.merged).map((u) => `worktree ${u.wt}\nHEAD ${HEAD_A}\nbranch refs/heads/${u.branch}\n`).join('\n'));
    }
    if (command === 'git') {
      const u = list.find((x) => x.wt === args[1]);
      events.push(keyOf(command, ['-C', worktree, ...args.slice(2)], o.input).replace(/^(WRITE )?git /, `$1git -C ${args[1] === '-' ? '-' : path.basename(args[1])} `));
      if (!u) throw new Error(`git in an unknown worktree ${args[1]}`);
      return u.w.run(command, ['-C', worktree, ...args.slice(2)], o);
    }
    if (command === 'gh') {
      events.push(keyOf(command, args, o.input));
      const head = args.includes('--head') ? args[args.indexOf('--head') + 1] : null;
      const n = ['view', 'checks', 'merge'].includes(args[1]) ? args[2] : null;
      const u = list.find((x) => (head !== null && x.branch === head) || (n !== null && String(x.pr) === n) || (args[0] === 'issue' && args[2] === String(x.issue))) ?? list[0];
      return u.w.run(command, args, o);
    }
    return list[0].w.run(command, args, o);
  };
  const writes = () => events.filter((e) => e.startsWith('WRITE ')).map((e) => e.slice(6));
  return { list, issues, route, events, writes };
}

function runQueue(q: ReturnType<typeof queueWorld>, entries: string, deps: MergeDeps = {}) {
  const shell = world();
  shell.run = q.route;
  shell.writes = q.writes;
  shell.events = q.events;
  return merge(shell, ['--queue', entries], deps, q.issues);
}

describe('--queue: a gate per mergeOne call', () => {
  it('S54: a queue of two pushes passes (gateRun reached the entries)', () => {
    const q = queueWorld([{ issue: 3477, pr: 4242, prHead: HEAD_E }, { issue: 3478, pr: 4243, prHead: HEAD_E }]);
    const r = runQueue(q, '3477@4242,3478@4243');
    expect(r.obs.code).toBe(0);
    expect(r.obs.writes).toEqual([
      `git -C wt-3477 push origin ${HEAD_A}:refs/heads/feature/3477-worktree`,
      `gh pr merge 4242 --repo ${O.REPO} --squash --match-head-commit ${HEAD_A} --subject feat: #3477 (#4242)`,
      'gh issue close 3477',
      `git -C wt-3478 push origin ${HEAD_A}:refs/heads/feature/3478-worktree`,
      `gh pr merge 4243 --repo ${O.REPO} --squash --match-head-commit ${HEAD_A} --subject feat: #3478 (#4243)`,
      'gh issue close 3478',
    ]);
    const marks = (branch: string) =>
      expectedMarks(['merge-push', { headChecked: true, branch, n: 0 }], ['merge', { headChecked: false, branch, n: 0 }]);
    expect(gateMarks(q.events)).toEqual([...marks('feature/3477-worktree'), ...marks('feature/3478-worktree')]);
  });

  it('S03 T7-4: the first entry had a retry; HEAD of the second moves before its first push gate → its push []', () => {
    const q = queueWorld([
      { issue: 3477, pr: 4242, prHead: HEAD_E, opts: { state: { pushFailures: [PUSH_500] } } },
      { issue: 3478, pr: 4243, prHead: HEAD_E },
    ]);
    q.list[1].w.opts.view = (n) => void (n === 1 && (q.list[1].w.fake.state.head = HEAD_B));
    const r = runQueue(q, '3477@4242,3478@4243');
    expect({ code: r.obs.code, writes: r.obs.writes, table: r.obs.table }).toEqual({
      code: 1,
      writes: [
        `git -C wt-3477 push origin ${HEAD_A}:refs/heads/feature/3477-worktree`,
        `git -C wt-3477 push origin ${HEAD_A}:refs/heads/feature/3477-worktree`,
        `gh pr merge 4242 --repo ${O.REPO} --squash --match-head-commit ${HEAD_A} --subject feat: #3477 (#4242)`,
        'gh issue close 3477',
      ],
      table: true,
    });
  });

  it('S31 (R-f): the second entry\'s worktree has another origin → its push and merge []', () => {
    const q = queueWorld([{ issue: 3477, pr: 4242, prHead: HEAD_E }, { issue: 3478, pr: 4243, prHead: HEAD_E, opts: { fetchUrl: URL_B } }]);
    const r = runQueue(q, '3477@4242,3478@4243');
    expect({ code: r.obs.code, writes: r.obs.writes, table: r.obs.table }).toEqual({
      code: 1,
      writes: [
        `git -C wt-3477 push origin ${HEAD_A}:refs/heads/feature/3477-worktree`,
        `gh pr merge 4242 --repo ${O.REPO} --squash --match-head-commit ${HEAD_A} --subject feat: #3477 (#4242)`,
        'gh issue close 3477',
      ],
      table: true,
    });
  });

  it('S35 (K5): a merged entry (worktree -) → origin not read, recorded and closed', () => {
    const q = queueWorld([{ issue: 3477, pr: 4242, merged: true }]);
    const r = runQueue(q, '3477@4242');
    expect({ code: r.obs.code, writes: r.obs.writes, table: r.obs.table, ledger: r.obs.ledger }).toEqual({
      code: 0,
      writes: ['gh issue close 3477'],
      table: false,
      ledger: [`merge ok ${HEAD_A} pr=#4242 already-merged`],
    });
    expect(q.events.filter((e) => e.includes('remote get-url'))).toEqual([]);
  });

  it('S36 (K5): worktree - but the PR reads OPEN at step 1 → a table: line, exit 1, nothing written, nothing local read', () => {
    const q = queueWorld([{ issue: 3477, pr: 4242, merged: true }]);
    let views = 0;
    const inner = q.list[0].w.run;
    q.list[0].w.run = (c, a, o) => {
      if (c === 'gh' && a[1] === 'view' && !(a[a.indexOf('--json') + 1] ?? '').includes('isCrossRepository') && ++views === 2) q.list[0].w.fake.state.prs[0].state = 'OPEN';
      return inner(c, a, o);
    };
    const r = runQueue(q, '3477@4242');
    expect({ code: r.obs.code, writes: r.obs.writes, table: r.obs.table }).toEqual({ code: 1, writes: [], table: true });
    expect(q.events.filter((e) => e.startsWith('git -C - ') || e.startsWith('WRITE git -C - '))).toEqual([]);
  });

  it('S37 (K5・W45): worktree - and MERGED on another base → no merge=ok, no close', () => {
    const q = queueWorld([{ issue: 3477, pr: 4242, merged: true }]);
    q.list[0].w.fake.state.prs[0].baseRefName = 'main';
    const r = runQueue(q, '3477@4242');
    expect({ code: r.obs.code, writes: r.obs.writes, table: r.obs.table, ledger: r.obs.ledger }).toEqual({ code: 1, writes: [], table: true, ledger: [] });
  });

  it('S04 T7-5: call 1 pushes, the base moves in the CI wait (exit 4); call 2 refreshes to another SHA and HEAD moves after its precheck → call 2\'s push []', () => {
    const HEAD_M1 = '3'.repeat(40);
    const HEAD_M2 = '4'.repeat(40);
    const q = queueWorld([{ issue: 3477, pr: 4242, prHead: HEAD_E, opts: { state: { behind: true }, refreshHeads: [HEAD_M1, HEAD_M2] } }]);
    const u = q.list[0];
    let pushes = 0;
    u.w.opts.after = (key, x) => {
      if (key.startsWith('WRITE git push') && pushes++ === 0) x.fake.state.behind = true;
    };
    const prechecks: string[] = [];
    const r = runQueue(q, '3477@4242', {
      runPrecheck: () => {
        prechecks.push(u.w.fake.state.head);
        appendRecord(runDir, q.issues, { issue: 3477, stage: 'precheck', result: 'ok', head: u.w.fake.state.head, workHead: HEAD_A, note: OPTS_NOTE });
        if (prechecks.length === 2) u.w.fake.state.head = HEAD_F;
        return 0;
      },
    });
    // The premises first: two prechecks on two refreshes of different SHAs, and call 2 had a push to make.
    expect(prechecks).toEqual([HEAD_M1, HEAD_M2]);
    expect({ code: r.obs.code, writes: r.obs.writes, table: r.obs.table }).toEqual({
      code: 1,
      writes: [`git -C wt-3477 push origin ${HEAD_M1}:refs/heads/feature/3477-worktree`],
      table: true,
    });
  });

  it('S04 control: the same two calls, HEAD does not move → call 2 pushes the second refresh and merges it', () => {
    const HEAD_M1 = '3'.repeat(40);
    const HEAD_M2 = '4'.repeat(40);
    const q = queueWorld([{ issue: 3477, pr: 4242, prHead: HEAD_E, opts: { state: { behind: true }, refreshHeads: [HEAD_M1, HEAD_M2] } }]);
    const u = q.list[0];
    let pushes = 0;
    u.w.opts.after = (key, x) => {
      if (key.startsWith('WRITE git push') && pushes++ === 0) x.fake.state.behind = true;
    };
    const r = runQueue(q, '3477@4242', {
      runPrecheck: () => {
        appendRecord(runDir, q.issues, { issue: 3477, stage: 'precheck', result: 'ok', head: u.w.fake.state.head, workHead: HEAD_A, note: OPTS_NOTE });
        return 0;
      },
    });
    expect({ code: r.obs.code, writes: r.obs.writes }).toEqual({
      code: 0,
      writes: [
        `git -C wt-3477 push origin ${HEAD_M1}:refs/heads/feature/3477-worktree`,
        `git -C wt-3477 push origin ${HEAD_M2}:refs/heads/feature/3477-worktree`,
        `gh pr merge 4242 --repo ${O.REPO} --squash --match-head-commit ${HEAD_M2} --subject feat: #3477 (#4242)`,
        'gh issue close 3477',
      ],
    });
  });
});

// ============================================================================= rows the mutation stage added (段 6)

describe('段 6: rows for the mutants that lived', () => {
  const HEAD_KEY = 'git rev-parse --verify HEAD^{commit}';
  const PIN = { issue: ISSUE, item: null, head: HEAD_A, baseRef: O.BASE_REF, branch: BRANCH };
  const gateOn = async (w: World, pin: Record<string, unknown> = PIN, kind = 'publish') => {
    const { tableGate } = await loadPermit();
    return tableGate({ run: w.run, sleep: (ms: number) => w.sleeps.push(ms), notice: () => {}, worktree, runDir, issues: ISSUES, repo: O.REPO, kind, pin, target: { base: O.BASE, callerOpen: null, title: O.TITLE, label: null, bodyFile: null, prNumber: O.PR_N } });
  };
  const named = (r: Record<string, unknown>) => ('problem' in r ? String(r.problem).split(' ').slice(0, 2).join(' ') : Object.keys(r).join(','));

  it('H1: origin\'s fetch URL that does not read (git answers 128, even with words on stdout) → nothing written', () => {
    ready();
    const w = world({ before: (key) => (key === 'git remote get-url origin' ? { status: 128, stdout: `${URL_A}\n`, stderr: 'fatal: No such remote' } : undefined) });
    expect(publish(w).obs).toEqual(O.STOPPED_AT_GATE());
  });

  it('A2: the gate\'s list that fails (gh exits 1, stdout `[]`) is not absent → push []', () => {
    ready();
    const w = world({ list: (n) => (n === 1 ? { status: 1, stdout: '[]', stderr: 'HTTP 403: Forbidden' } : undefined) });
    expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ pushGates: [{ list: 'unreadable', headRead: HEAD_A, seal: 'pass', tin: 't1' }] })));
  });

  it('S13 (the caller\'s PR): the gate\'s `--state open` answer names the caller\'s PR as MERGED → malformed → push []', () => {
    ready();
    const merged = [prRow({ state: 'MERGED' })];
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n === 1 ? merged : undefined) });
    expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: merged, headRead: HEAD_A, seal: 'pass', tin: 't1' }] })));
  });

  it('§2-3: the gate\'s list 502 on every try → the try ends after GH_ATTEMPTS (waits 10・30・60 s, each said once) → push []', () => {
    ready();
    const w = world({ list: (n) => (n <= 5 ? failed(GH_502) : undefined) });
    const r = publish(w);
    expect({ obs: r.obs, sleeps: r.w.sleeps, said: r.err.filter((line) => line.startsWith('table gate:')).length }).toEqual({ obs: O.STOPPED_AT_GATE(), sleeps: [10000, 30000, 60000], said: 3 });
  });

  it('§2-3 (merge): a 502 at the merge gate\'s view → the try starts again → merged', () => {
    ready();
    let given = false;
    const w = pushMergeWorld({
      view: () => {
        if (!w.pushedOnce || w.mergedOnce || given) return undefined;
        given = true;
        return failed(GH_502);
      },
    });
    const r = merge(w);
    expect(r.obs).toEqual(O.mergeOracle(mergeRaw()));
    expect(given).toBe(true);
  });

  it('T (merge): the merge gate reads the PR at another head → merge []', () => {
    ready();
    const moved = prRow({ headRefOid: HEAD_B });
    const w = pushMergeWorld({ view: () => (w.pushedOnce && !w.mergedOnce ? moved : undefined) });
    expect(merge(w).obs).toEqual(O.mergeOracle(mergeRaw({ mergeGate: { view: moved, seal: 'pass', tin: 't1' } })));
  });

  it('T (create): an open PR on the branch appears between the push and create → create []', () => {
    ready();
    const w = world({ list: (n) => (n === 2 ? [prRow()] : undefined) });
    expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ createGate: { list: [prRow()], remote: REMOTE_AT(HEAD_A), seal: 'pass', tin: 't1' } })));
  });

  it('create: the commit body cannot be read (git log fails) → create [], exit 1', () => {
    ready();
    const w = world({ before: (key) => (key === 'git log -1 --format=%b' ? failed('fatal: bad object') : undefined) });
    expect(publish(w).obs).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A, BRANCH)]));
  });

  it('S33 (reads): the merge gate does not read the list of a branch that is not the worktree\'s', () => {
    ready();
    const w = pushMergeWorld({ state: { branch: 'feature/3477-other', prs: [fakePrOpen(HEAD_E)], checks: [GREEN] } });
    const r = merge(w, ['--pr', String(O.PR_N)]);
    expect(r.w.events.filter((e) => / --state open$/.test(e))).toEqual([]);
  });

  it('push refused (not a 5xx) → exit 1, no create, no record', () => {
    ready();
    const w = world({ before: (key) => (key.startsWith('WRITE git push') ? failed(' ! [rejected]        x -> x (non-fast-forward)') : undefined) });
    expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ sends: ['refused'] })));
  });

  it('create refused (not a 5xx) → exit 1, no record', () => {
    ready();
    const w = world({ before: (key) => (key.startsWith('WRITE gh pr create') ? failed('a pull request for branch already exists') : undefined) });
    expect(publish(w).obs).toEqual({ code: 1, writes: [O.pushWrite(HEAD_A, BRANCH), O.createWrite({ body: O.bodyOf(O.COMMIT_BODY), repo: O.REPO, branch: BRANCH })], ledger: [], table: false });
  });

  it('S20 (the fifth read fresh): the head stale on the four reads and fresh after → still no pr=ok, waits 2・5・10 s', () => {
    ready();
    const stale = [prRow({ headRefOid: HEAD_E })];
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n >= 2 && n <= 5 ? stale : undefined) });
    const r = publish(w);
    expect({ ...r.obs, sleeps: r.w.sleeps }).toEqual({
      ...O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass', tin: 't1' }], existingReads: [stale, stale, stale, stale] })),
      sleeps: [...O.EXISTING_WAITS_MS],
    });
  });

  it('W34 (the cause gone): a gate that stopped stays stopped — the next perform reads and writes nothing', async () => {
    ready();
    let first = true;
    const w = world({
      before: (key) => {
        if (key !== HEAD_KEY || !first) return undefined;
        first = false;
        return ok(`${HEAD_B}\n`);
      },
    });
    const gate = await gateOn(w);
    const a = named(gate.perform('push'));
    const seen = w.events.length;
    const b = named(gate.perform('push'));
    expect({ a, b, more: w.events.slice(seen), writes: w.writes() }).toEqual({ a: 'table: G4', b: 'table: G4', more: [], writes: [] });
  });

  it('after a refused push / create the gate does nothing more', async () => {
    ready();
    const refusePush = world({ before: (key) => (key.startsWith('WRITE git push') ? failed(' ! [rejected]        x -> x (non-fast-forward)') : undefined) });
    const g1 = await gateOn(refusePush);
    const p = Object.keys(g1.perform('push'));
    const seen1 = refusePush.events.length;
    const c = named(g1.perform('create'));
    const refuseCreate = world({ before: (key) => (key.startsWith('WRITE gh pr create') ? failed('a pull request for branch already exists') : undefined) });
    const g2 = await gateOn(refuseCreate);
    g2.perform('push');
    const c1 = Object.keys(g2.perform('create'));
    const seen2 = refuseCreate.events.length;
    const c2 = 'problem' in g2.perform('create');
    expect({ p, c, more1: refusePush.events.slice(seen1), c1, c2, more2: refuseCreate.events.slice(seen2) }).toEqual({ p: ['failed'], c: 'the push', more1: [], c1: ['failed'], c2: true, more2: [] });
  });

  it('S06 (a second push on one gate): only the first push gate reads HEAD; HEAD moved after it → the second push still sends pin.head', async () => {
    ready();
    const w = world();
    const gate = await gateOn(w);
    const a = Object.keys(gate.perform('push'));
    w.fake.state.head = HEAD_B;
    const b = Object.keys(gate.perform('push'));
    expect({ a, b, heads: w.count(HEAD_KEY), writes: w.writes() }).toEqual({ a: ['done', 'permit'], b: ['done', 'permit'], heads: 1, writes: [O.pushWrite(HEAD_A, BRANCH), O.pushWrite(HEAD_A, BRANCH)] });
  });

  it('G1・G2・G5 are named, and G2 reads nothing', async () => {
    ready();
    const w = world();
    const g2 = named((await gateOn(w)).perform('rebase'));
    const reads = w.events.length;
    const g1 = named((await gateOn(world(), { ...PIN, issue: 0 })).perform('push'));
    const g5 = named((await gateOn(world({ baseOid: 'not-an-oid' }))).perform('push'));
    expect({ g1, g2, reads, g5 }).toEqual({ g1: 'table: G1', g2: 'table: G2', reads: 0, g5: 'table: G5' });
  });
});

describe('段 6: rows for the mutants that lived (2)', () => {
  const PIN = { issue: ISSUE, item: null, head: HEAD_A, baseRef: O.BASE_REF, branch: BRANCH };
  const named = (r: Record<string, unknown>) => ('problem' in r ? String(r.problem).split(' ').slice(0, 2).join(' ') : Object.keys(r).join(','));
  const gateOn = async (w: World, pin: Record<string, unknown> = PIN, kind = 'publish') => {
    const { tableGate } = await loadPermit();
    return tableGate({ run: w.run, sleep: (ms: number) => w.sleeps.push(ms), notice: () => {}, worktree, runDir, issues: ISSUES, repo: O.REPO, kind, pin, target: { base: O.BASE, callerOpen: null, title: O.TITLE, label: null, bodyFile: null, prNumber: O.PR_N } });
  };
  /** The observation, or what main threw: a throw is a difference in the observation, not an exception of the test. */
  const safely = (f: () => Ran): O.Observation | { threw: string } => {
    try {
      return f().obs;
    } catch (error) {
      return { threw: error instanceof Error ? error.message : String(error) };
    }
  };
  const sidecar = (risk: unknown) => {
    const file = path.join(worktree, '.commandmate', 'tasks', `table-${ISSUE}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, issue: ISSUE, key: 'issue-3477', item: null, scopeAreas: [], risk, table: null }));
  };

  const theirs: Array<[string, Partial<O.PrRow>]> = [
    ['another base', { baseRefName: 'main' }],
    ['another branch', { headRefName: 'feature/3477-other' }],
    ['another repository (cross)', { isCrossRepository: true }],
  ];
  for (const [what, change] of theirs) {
    it(`T (publish push): the gate's list names the caller's PR on ${what} → push []`, () => {
      ready();
      const row = [prRow(change)];
      const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n === 1 ? row : undefined) });
      expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: row, headRead: HEAD_A, seal: 'pass', tin: 't1' }] })));
    });
  }

  it('T (publish push): the caller read an open PR, the gate reads none → push []', () => {
    ready();
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n === 1 ? [] : undefined) });
    expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [], headRead: HEAD_A, seal: 'pass', tin: 't1' }] })));
  });

  it('W27 (no waiver): a sidecar whose risk is null, or names areas and no none → opened, no waiver line', () => {
    const answers = [null, { areas: ['gate'] }].map((risk) => {
      ready();
      sidecar(risk);
      const w = world();
      writeSeal(acceptance(w));
      const out = safely(() => publish(w));
      fs.rmSync(runDir, { recursive: true, force: true });
      fs.mkdirSync(runDir, { recursive: true });
      return out;
    });
    expect(answers).toEqual([O.publishOracle(pubRaw()), O.publishOracle(pubRaw())]);
  });

  const views: Array<[string, unknown]> = [
    ['null', ok('null')],
    ['another number', prRow({ number: 4300, headRefOid: HEAD_E })],
    ['CLOSED', prRow({ state: 'CLOSED', headRefOid: HEAD_E })],
    ['another repository (cross)', prRow({ isCrossRepository: true, headRefOid: HEAD_E })],
  ];
  for (const [what, view] of views) {
    it(`T (merge push): the push gate's view is ${what} → push [] and merge []`, () => {
      ready();
      const w = pushMergeWorld({ view: () => (w.pushedOnce ? undefined : (view as O.PrRow)) });
      expect(safely(() => merge(w))).toEqual(O.STOPPED_AT_GATE());
    });
  }

  it('T (merge): the merge gate reads the PR CLOSED → merge []', () => {
    ready();
    const closed = prRow({ state: 'CLOSED', headRefOid: HEAD_A });
    const w = pushMergeWorld({ view: () => (w.pushedOnce && !w.mergedOnce ? closed : undefined) });
    expect(merge(w).obs).toEqual(O.mergeOracle(mergeRaw({ mergeGate: { view: closed, seal: 'pass', tin: 't1' } })));
  });

  it('A3 (existing): the list read again after the push has two PRs → no pr=ok', () => {
    ready();
    const two = [prRow(), prRow({ number: 4300 })];
    const w = world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n >= 2 ? two : undefined) });
    expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass', tin: 't1' }], existingReads: [two] })));
  });

  it('I6: create\'s ls-remote fails → create [], a table: line', () => {
    ready();
    const w = world({ before: (key) => (key.startsWith('git ls-remote') ? failed('fatal: unable to access') : undefined) });
    expect(safely(() => publish(w))).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A, BRANCH)]));
  });

  it('G3 is not create\'s: a run log line that does not parse added after the push → still opened', () => {
    ready();
    const w = world({ after: (key) => (key.startsWith('WRITE git push') ? fs.appendFileSync(path.join(runDir, `run-${ISSUES}.jsonl`), 'not json\n') : undefined) });
    const r = publish(w);
    expect(r.w.writes()).toEqual(O.publishOracle(pubRaw()).writes);
  });

  it('G1: an issue that is not an integer, or not positive → table: G1', async () => {
    ready();
    const answers = [];
    for (const issue of [1.5, -3]) answers.push(named((await gateOn(world(), { ...PIN, issue })).perform('push')));
    expect(answers).toEqual(['table: G1', 'table: G1']);
  });

  it('recoverGate: G1 (issue 0) and G2 (op merge) are named', async () => {
    ready();
    const { recoverGate } = await loadPermit();
    const w = world();
    const at = { run: w.run, sleep: () => {}, notice: () => {}, repo: O.REPO, prNumber: O.PR_N, base: O.BASE };
    expect([named(recoverGate({ ...at, issue: 0 })), named(recoverGate({ ...at, issue: ISSUE, op: 'merge' })), w.events]).toEqual(['table: G1', 'table: G2', []]);
  });

  it('recoverGate: a 502 then MERGED → ok after one wait; 502 on every try → stops after GH_ATTEMPTS (10・30・60 s)', async () => {
    ready();
    const { recoverGate } = await loadPermit();
    const merged = prRow({ state: 'MERGED', headRefOid: HEAD_A });
    const viewWorld = (bad: number) => world({ state: { prs: [fakePr(merged) as FakeState['prs'][number]] }, view: (n) => (n <= bad ? failed(GH_502) : undefined) });
    const run = (w: World) => {
      const sleeps: number[] = [];
      const out = recoverGate({ run: w.run, sleep: (ms: number) => sleeps.push(ms), notice: () => {}, repo: O.REPO, issue: ISSUE, prNumber: O.PR_N, base: O.BASE });
      return { out: Object.keys(out), sleeps };
    };
    expect([run(viewWorld(1)), run(viewWorld(5))]).toEqual([
      { out: ['ok'], sleeps: [10000] },
      { out: ['problem'], sleeps: [10000, 30000, 60000] },
    ]);
  });

  it('merge: a PR with no title → no --subject', () => {
    ready();
    const w = pushMergeWorld({ state: { prs: [fakePrOpen(HEAD_E, { title: '' })], checks: [GREEN] } });
    const r = merge(w);
    expect(r.w.writes().filter((x) => x.startsWith('gh pr merge'))).toEqual([`gh pr merge ${O.PR_N} --repo ${O.REPO} --squash --match-head-commit ${HEAD_A}`]);
  });

  it('merge refused (not a 5xx) → exit 1, no merge=ok, no close; the gate does nothing more', async () => {
    ready();
    const refuse = (key: string) => (key.startsWith('WRITE gh pr merge') ? failed('GraphQL: Pull Request is not mergeable') : undefined);
    const r = merge(pushMergeWorld({ before: refuse }));
    const w = pushMergeWorld({ before: refuse });
    const gate = await gateOn(w, { ...PIN, head: HEAD_A }, 'merge');
    gate.perform('push');
    const m1 = Object.keys(gate.perform('merge'));
    const seen = w.events.length;
    const m2 = 'problem' in gate.perform('merge');
    expect({ code: r.obs.code, ledger: r.obs.ledger.filter((l) => l.startsWith('merge ok')), closes: r.obs.writes.filter((x) => x.startsWith('gh issue close')), m1, m2, more: w.events.slice(seen) }).toEqual({ code: 1, ledger: [], closes: [], m1: ['failed'], m2: true, more: [] });
  });
});

describe('段 6: rows for the mutants that lived (3)', () => {
  const PIN = { issue: ISSUE, item: null, head: HEAD_A, baseRef: O.BASE_REF, branch: BRANCH };
  const named = (r: Record<string, unknown>) => ('problem' in r ? String(r.problem).split(' ').slice(0, 2).join(' ') : Object.keys(r).join(','));
  const gateOn = async (w: World, pin: Record<string, unknown> = PIN, kind = 'publish') => {
    const { tableGate } = await loadPermit();
    return tableGate({ run: w.run, sleep: (ms: number) => w.sleeps.push(ms), notice: () => {}, worktree, runDir, issues: ISSUES, repo: O.REPO, kind, pin, target: { base: O.BASE, callerOpen: null, title: O.TITLE, label: null, bodyFile: null, prNumber: O.PR_N } });
  };
  const safely = (f: () => Ran): O.Observation | { threw: string } => {
    try {
      return f().obs;
    } catch (error) {
      return { threw: error instanceof Error ? error.message : String(error) };
    }
  };
  const existing = (reread: O.PrRow[] | Answer) => world({ state: { prs: [fakePrOpen(HEAD_A)] }, list: (n) => (n >= 2 ? reread : undefined) });
  const EXISTING_PUSH = { callerOpen: prRow(), pushGates: [{ list: [prRow()], headRead: HEAD_A, seal: 'pass' as const, tin: 't1' }] };

  it('A3 (existing): the list read again is empty, or the PR reads CLOSED → no pr=ok', () => {
    ready();
    const empty = safely(() => publish(existing([])));
    ready();
    const closed = safely(() => publish(existing([prRow({ state: 'CLOSED' })])));
    expect([empty, closed]).toEqual([
      O.publishOracle(pubRaw({ ...EXISTING_PUSH, existingReads: [[], [], [], []] })),
      O.publishOracle(pubRaw({ ...EXISTING_PUSH, existingReads: [[prRow({ state: 'CLOSED' })]] })),
    ]);
  });

  const confirms: Array<[string, Partial<O.PrRow>]> = [
    ['on another base', { baseRefName: 'main' }],
    ['at another head', { headRefOid: HEAD_B }],
  ];
  for (const [what, change] of confirms) {
    it(`S12 (one PR ${what}): create meets a 5xx, the list then has one PR ${what} → not created, no pr=ok`, () => {
      ready();
      const one = fakePrOpen(HEAD_A, { number: 9001, ...change });
      const w = world({
        before: (key, x) => {
          if (key.startsWith('WRITE gh pr create')) {
            x.fake.state.prs.push(one);
            return failed(GH_502);
          }
        },
      });
      expect(publish(w).obs).toEqual(O.publishOracle(pubRaw({ create: { status: '5xx', list: [prRow({ number: 9001, ...change })] } })));
    });
  }

  it('A3: the view of the opened PR, after the merge, at recover answers null → no ok', async () => {
    ready();
    const created = safely(() => publish(world({ view: () => ok('null') as unknown as O.PrRow })));
    ready();
    const w = pushMergeWorld({ view: () => (w.mergedOnce ? (ok('null') as unknown as O.PrRow) : undefined) });
    const merged = safely(() => merge(w));
    const { recoverGate } = await loadPermit();
    const r = world({ view: () => ok('null') as unknown as O.PrRow });
    let recovered: string;
    try {
      recovered = named(recoverGate({ run: r.run, sleep: () => {}, notice: () => {}, repo: O.REPO, issue: ISSUE, prNumber: O.PR_N, base: O.BASE }));
    } catch (error) {
      recovered = `threw ${String(error)}`;
    }
    expect({ created, merged, recovered }).toEqual({
      created: O.STOPPED_AT_GATE([O.pushWrite(HEAD_A, BRANCH), O.createWrite({ body: O.bodyOf(O.COMMIT_BODY), repo: O.REPO, branch: BRANCH })]),
      merged: O.mergeOracle(mergeRaw({ mergedView: 'unreadable' })),
      recovered: 'table: G8',
    });
  });

  const after5xx: Array<[string, Partial<O.PrRow>]> = [
    ['still OPEN at the head', {}],
    ['MERGED at another head', { state: 'MERGED', headRefOid: HEAD_B }],
  ];
  for (const [what, change] of after5xx) {
    it(`merge meets a 5xx and the PR reads ${what} → not confirmed: exit 1, gh-merge-failed, no table: line`, () => {
      ready();
      const w = pushMergeWorld({
        before: (key) => (key.startsWith('WRITE gh pr merge') ? failed(GH_502) : undefined),
        view: (_n, normal) => (w.mergedOnce && normal ? { ...normal, ...change } : undefined),
      });
      const r = merge(w);
      expect({ code: r.obs.code, table: r.obs.table, ledger: r.obs.ledger.map((l) => l.split(' ').slice(0, 2).join(' ') + (l.includes('gh-merge-failed') ? ' gh-merge-failed' : '')) }).toEqual({ code: 1, table: false, ledger: ['merge fail gh-merge-failed'] });
    });
  }

  it('recoverGate: an issue not an integer or not positive → G1; a view not MERGED, or from another repository → G8', async () => {
    ready();
    const { recoverGate } = await loadPermit();
    const at = (view: O.PrRow | null, issue: number = ISSUE) => {
      const w = world(view ? { state: { prs: [fakePr(view) as FakeState['prs'][number]] } } : {});
      return named(recoverGate({ run: w.run, sleep: () => {}, notice: () => {}, repo: O.REPO, issue, prNumber: O.PR_N, base: O.BASE }));
    };
    const merged = prRow({ state: 'MERGED', headRefOid: HEAD_A });
    expect([at(merged, 1.5), at(merged, -3), at(prRow({ headRefOid: HEAD_A })), at({ ...merged, isCrossRepository: true }), at(merged)]).toEqual(['table: G1', 'table: G1', 'table: G8', 'table: G8', 'ok']);
  });

  it('H1: the push URLs that do not read (128 with words), or a fetch URL of two lines → nothing written', () => {
    ready();
    const push = publish(world({ before: (key) => (key === 'git remote get-url --push --all origin' ? { status: 128, stdout: `${URL_A}\n`, stderr: 'fatal' } : undefined) })).obs;
    ready();
    const two = publish(world({ before: (key) => (key === 'git remote get-url origin' ? ok(`${URL_A}\n${URL_B}\n`) : undefined) })).obs;
    expect([push, two]).toEqual([O.STOPPED_AT_GATE(), O.STOPPED_AT_GATE()]);
  });

  it('A2: the gate\'s list answers an object, or an element null → malformed → push []', () => {
    ready();
    const object = safely(() => publish(world({ list: (n) => (n === 1 ? ok('{}') : undefined) })));
    ready();
    const nul = safely(() => publish(world({ list: (n) => (n === 1 ? ok('[null]') : undefined) })));
    expect([object, nul]).toEqual([O.STOPPED_AT_GATE(), O.STOPPED_AT_GATE()]);
  });

  it('G1: an item not of the pattern is named G1; a null item passes G1', async () => {
    ready();
    const bad = named((await gateOn(world(), { ...PIN, item: 'not an item' })).perform('push'));
    const fine = named((await gateOn(world())).perform('push'));
    expect([bad, fine]).toEqual(['table: G1', 'done,permit']);
  });

  it('G3 (merge, no push): a run log line that does not parse → merge []', () => {
    ready();
    fs.appendFileSync(path.join(runDir, `run-${ISSUES}.jsonl`), 'not json\n');
    const w = pushMergeWorld({ state: { prs: [fakePrOpen(HEAD_A)], checks: [GREEN] } });
    expect(merge(w).obs).toEqual(O.STOPPED_AT_GATE());
  });
});

describe('段 6: rows for the mutants that lived (4)', () => {
  const runPublish = (w: World) => {
    const err: string[] = [];
    const out: string[] = [];
    timeline = w.events;
    const code = publishMain(['--run-dir', runDir, '--issues', ISSUES, '--issue', ISSUES, '--worktree', worktree], {
      run: w.run,
      sleep: () => {},
      log: (line: string) => out.push(...line.split('\n')),
      error: (line: string) => err.push(...line.split('\n')),
      home,
    } as Record<string, unknown>);
    return { obs: observe(w, code, err), first: err[0] ?? null, out };
  };
  const refusing = (prefix: string, words: string) => world({ before: (key) => (key.startsWith(prefix) ? failed(words) : undefined) });

  it('stderr\'s first line and stdout: a refused push, a refused create, a create the gate stops, an opened PR', () => {
    ready();
    const push = runPublish(refusing('WRITE git push', ' ! [rejected]        x -> x (non-fast-forward)'));
    ready();
    const create = runPublish(refusing('WRITE gh pr create', 'a pull request for branch already exists'));
    ready();
    const stopped = runPublish(world({ list: (n) => (n === 2 ? [prRow()] : undefined) }));
    ready();
    const opened = runPublish(world());
    const short = HEAD_A.slice(0, 7);
    expect([push.first?.split(':')[0], create.first?.split(':')[0], stopped.first, opened.first, opened.out.filter((line) => line.startsWith(`publish #${ISSUE}:`))]).toEqual([
      `publish #${ISSUE}`,
      `publish #${ISSUE}`,
      `publish #${ISSUE}: pushed ${short}; not opened:`,
      null,
      [`publish #${ISSUE}: opened #${O.CREATED_N} ${O.prUrl(O.CREATED_N, O.REPO)}`],
    ]);
    expect([push.first?.includes('git push failed'), create.first?.includes('gh pr create failed')]).toEqual([true, true]);
  });

  it('recoverGate: an item not of the pattern → G1; null and undefined items pass', async () => {
    ready();
    const { recoverGate } = await loadPermit();
    const merged = prRow({ state: 'MERGED', headRefOid: HEAD_A });
    const at = (item: unknown) => {
      const w = world({ state: { prs: [fakePr(merged) as FakeState['prs'][number]] } });
      const r = recoverGate({ run: w.run, sleep: () => {}, notice: () => {}, repo: O.REPO, issue: ISSUE, item, prNumber: O.PR_N, base: O.BASE });
      return 'problem' in r ? String(r.problem).split(' ').slice(0, 2).join(' ') : 'ok';
    };
    expect([at('not an item'), at(null), at(undefined)]).toEqual(['table: G1', 'ok', 'ok']);
  });

  it('S61 (a retry): pushHead without beforeRetry sends again after a 500 and does not throw', () => {
    const fake = fakeGit({ pushFailures: [PUSH_500], remoteHead: DEVELOP });
    let out: { status: number } | { threw: string };
    try {
      out = { status: pushHead(fake.run, '/w', { branch: 'b', head: HEAD_A, sleep: () => {}, notice: () => {} }).status };
    } catch (error) {
      out = { threw: String(error) };
    }
    expect({ out, pushes: fake.gitCalls('push').length }).toEqual({ out: { status: 0 }, pushes: 2 });
  });
});

describe('段 6: rows for the mutants that lived (5)', () => {
  const refuse = (prefix: string, words: string) => (key: string) => (key.startsWith(prefix) ? failed(words) : undefined);

  it('merge: a refused push and a refused merge say so on stderr\'s first line (no table: line)', () => {
    ready();
    const push = merge(pushMergeWorld({ before: refuse('WRITE git push', ' ! [rejected]        x -> x (non-fast-forward)') }));
    ready();
    const m = merge(pushMergeWorld({ before: refuse('WRITE gh pr merge', 'GraphQL: Pull Request is not mergeable') }));
    const firstOf = (r: Ran) => r.err.find((line) => /failed/.test(line)) ?? null;
    expect([push.obs.code, push.obs.table, /git push failed/.test(firstOf(push) ?? ''), m.obs.code, m.obs.table, /gh pr merge failed/.test(firstOf(m) ?? '')]).toEqual([1, false, true, 1, false, true]);
  });

  const elsewhere: Array<[string, string, { code: number; mergeOk: number; table: boolean }]> = [
    ['on this base', O.BASE, { code: 0, mergeOk: 1, table: false }],
    ['on another base', 'main', { code: 1, mergeOk: 0, table: true }],
  ];
  for (const [what, base, want] of elsewhere) {
    it(`merged elsewhere during the CI wait, ${what} → recover gate decides the record`, () => {
      ready();
      const w = pushMergeWorld({
        after: (key, x) => {
          if (!key.startsWith('WRITE git push')) return;
          const pr = x.fake.state.prs[0];
          pr.state = 'MERGED';
          pr.baseRefName = base;
        },
      });
      const r = merge(w);
      expect({ code: r.obs.code, mergeOk: r.obs.ledger.filter((l) => l.startsWith('merge ok')).length, table: r.obs.table, merges: r.obs.writes.filter((x) => x.startsWith('gh pr merge')) }).toEqual({ ...want, merges: [] });
    });
  }
});

describe('段 6: rows for the mutants that lived (6)', () => {
  const named = (r: Record<string, unknown>) => ('problem' in r ? String(r.problem).split(' ').slice(0, 2).join(' ') : Object.keys(r).join(','));

  it('G1: an item of the pattern passes the gate and the recover gate', async () => {
    ready();
    const { tableGate, recoverGate } = await loadPermit();
    const w = world();
    const gate = tableGate({ run: w.run, sleep: () => {}, notice: () => {}, worktree, runDir, issues: ISSUES, repo: O.REPO, kind: 'publish', pin: { issue: ISSUE, item: 'a1', head: HEAD_A, baseRef: O.BASE_REF, branch: BRANCH }, target: { base: O.BASE, callerOpen: null } });
    const merged = prRow({ state: 'MERGED', headRefOid: HEAD_A });
    const r = world({ state: { prs: [fakePr(merged) as FakeState['prs'][number]] } });
    const recovered = recoverGate({ run: r.run, sleep: () => {}, notice: () => {}, repo: O.REPO, issue: ISSUE, item: 'a1', prNumber: O.PR_N, base: O.BASE });
    expect([named(gate.perform('push')), named(recovered)]).toEqual(['done,permit', 'ok']);
  });

  it('T (merge): the merge gate\'s view answers null → merge []', () => {
    ready();
    const w = pushMergeWorld({ view: () => (w.pushedOnce && !w.mergedOnce ? (ok('null') as unknown as O.PrRow) : undefined) });
    let obs: O.Observation | string;
    try {
      obs = merge(w).obs;
    } catch (error) {
      obs = `threw ${String(error)}`;
    }
    expect(obs).toEqual(O.STOPPED_AT_GATE([O.pushWrite(HEAD_A, BRANCH)]));
  });
});

// ============================================================================= β fix 1 (brief §5b: S66〜S84)

type GateOp = 'publish-push' | 'create' | 'merge-push' | 'merge';
type Kind = 'publish' | 'merge';
/** The gates of one publish and of one mergeOne call, in order; headChecked is the first push gate's (design §2-6). */
const GATE_OPS: Array<[Kind, GateOp[]]> = [
  ['publish', ['publish-push', 'create']],
  ['merge', ['merge-push', 'merge']],
];
/** T3's record of one gate's try: the reads, in order (the oracle's gateReads). The points of I4 are its entries. */
const seqOf = (op: GateOp) => O.gateReads(op, { headChecked: op.endsWith('push'), branch: BRANCH, n: O.PR_N });
const LIST_KEY = `gh pr list --head ${BRANCH} --state open`;
const VIEW_KEY = `gh pr view ${O.PR_N}`;
const runKind = (kind: Kind, w: World) => (kind === 'publish' ? publish(w) : merge(w));

/** Where `seq` stands whole in `events`. */
function startsOf(events: string[], seq: string[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + seq.length <= events.length; i++) if (seq.every((key, j) => events[i + j] === key)) out.push(i);
  return out;
}

interface Material {
  id: string;
  s: string;
  /** The reads of the record that read this material. */
  reads: (key: string) => boolean;
  /** One change that a gate reading it after the change must stop on (acts true, the acceptance of the input before). */
  change: (w: World, kind: Kind) => void;
}
/** design §2-2 M1〜M7, one change each (M6: the marker, the changes and the sidecar, each read on its own). */
const MATERIALS: Material[] = [
  {
    id: 'M1',
    s: 'S66 (I4-01)',
    reads: (k) => k === LIST_KEY || k === VIEW_KEY,
    change: (w, kind) => {
      if (kind === 'publish') w.fake.state.prs.push(fakePrOpen(HEAD_A, { number: 4400 }));
      else w.fake.state.prs[0].baseRefName = 'main';
    },
  },
  { id: 'M2', s: 'S67 (I4-02)', reads: (k) => k.startsWith('git ls-remote origin '), change: (w) => void (w.fake.state.remoteHead = HEAD_F) },
  { id: 'M3', s: 'S68 (I4-03)', reads: (k) => k === 'fs runlog', change: () => realAppendFileSync(path.join(runDir, `run-${ISSUES}.jsonl`), 'broken\n') },
  { id: 'M4', s: 'S69 (I4-04)', reads: (k) => k === 'git rev-parse --verify HEAD^{commit}', change: (w) => void (w.fake.state.head = HEAD_B) },
  { id: 'M5', s: 'S70 (I4-05)', reads: (k) => k.startsWith('git rev-parse --verify refs/remotes/'), change: (w) => void (w.opts.baseOid = 'garbage') },
  { id: 'M6 marker', s: 'S71 (I4-06)', reads: (k) => k === 'git ls-tree', change: (w) => void (w.opts.acts = false) },
  { id: 'M6 changes', s: 'S71 (I4-06)', reads: (k) => k === 'git diff', change: (w) => void (w.fake.state.changed = [...w.fake.state.changed, 'docs/other.md']) },
  { id: 'M6 sidecar', s: 'S71 (I4-06)', reads: (k) => k === 'fs sidecar', change: () => writeSidecar() },
  { id: 'M7', s: 'S72 (I4-07)', reads: (k) => k === 'fs seal', change: () => writeSeal(rejection()) },
];
const TIN_READS = (k: string) => k === 'git ls-tree' || k === 'git diff' || k === 'fs sidecar';

/**
 * I4's oracle: the change of `m` lands before the read `p` of the gate `target`; a read sees the new value when
 * it is at or after that point (the gates after `target` read it too). The raw answers follow from that time
 * line alone (design §2-2, §2-3); the observation from the publish / merge oracle.
 */
function i4Expected(kind: Kind, target: GateOp, p: number, m: Material): O.Observation {
  const gates = (GATE_OPS.find(([k]) => k === kind) as [Kind, GateOp[]])[1];
  const ti = gates.indexOf(target);
  const fresh = (gi: number, which: (k: string) => boolean) => seqOf(gates[gi]).some((k, i) => which(k) && m.reads(k) && (gi > ti || (gi === ti && i >= p)));
  const tin = (gi: number) => (fresh(gi, TIN_READS) ? 't2' : 't1');
  // The seal on disk is the acceptance of the input before the change: another tin, or the seal rewritten, stops.
  const seal = (gi: number): 'pass' | 'stop' => (fresh(gi, (k) => k === 'fs seal') || tin(gi) === 't2' ? 'stop' : 'pass');
  const base = (gi: number) => fresh(gi, (k) => k.startsWith('git rev-parse --verify refs/remotes/'));
  const headRead = (gi: number) => (fresh(gi, (k) => k.endsWith('HEAD^{commit}')) ? HEAD_B : HEAD_A);
  const skipped = (gi: number) => fresh(gi, (k) => k === 'fs runlog');
  if (kind === 'publish') {
    const list = (gi: number) => (fresh(gi, (k) => k === LIST_KEY) ? [prRow({ number: 4400 })] : []);
    return O.publishOracle(pubRaw({
      pushGates: [{ list: list(0), headRead: headRead(0), seal: seal(0), skipped: skipped(0), tin: tin(0), baseUnreadable: base(0) }],
      createGate: { list: list(1), remote: REMOTE_AT(fresh(1, (k) => k.startsWith('git ls-remote')) ? HEAD_F : HEAD_A), seal: seal(1), tin: tin(1), baseUnreadable: base(1) },
    }));
  }
  const moved = (row: O.PrRow): O.PrRow => ({ ...row, baseRefName: 'main' });
  const at = prRow({ headRefOid: HEAD_E });
  return O.mergeOracle(mergeRaw({
    pushGates: [{
      view: fresh(0, (k) => k === VIEW_KEY) ? moved(at) : at,
      list: [fresh(0, (k) => k === LIST_KEY) ? moved(at) : at],
      headRead: headRead(0),
      seal: seal(0),
      skipped: skipped(0),
      tin: tin(0),
      baseUnreadable: base(0),
    }],
    mergeGate: { view: fresh(1, (k) => k === VIEW_KEY) ? moved(PUSHED_VIEW) : PUSHED_VIEW, seal: seal(1), skipped: skipped(1), tin: tin(1), baseUnreadable: base(1) },
  }));
}

type Mode = 'once' | 'after a 502';
interface I4Row {
  kind: Kind;
  op: GateOp;
  p: number;
  key: string;
  m: Material;
  mode: Mode;
}
/** Every point of every gate's record × every material read at or after it (before its last read) × the two modes. */
const I4_ROWS: I4Row[] = GATE_OPS.flatMap(([kind, ops]) =>
  ops.flatMap((op) =>
    seqOf(op).flatMap((key, p) =>
      MATERIALS.filter((m) => seqOf(op).some((k, i) => m.reads(k) && i >= p)).flatMap((m) => (['once', 'after a 502'] as Mode[]).map((mode) => ({ kind, op, p, key, m, mode }))),
    ),
  ),
);

/** A fresh run log, worktree sidecar and seal, the records ready (between the runs of one row). */
function i4Reset() {
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.rmSync(path.join(worktree, '.commandmate'), { recursive: true, force: true });
  ready();
}
function i4World(kind: Kind, at: { failAt?: number; injectAt?: number; change?: (w: World) => void }, fired: { at: number | null }): World {
  const fire = (i: number, w: World) => {
    if (i === at.injectAt && fired.at === null) {
      fired.at = i;
      at.change?.(w);
    }
  };
  const opts: WorldOpts = {
    acts: true,
    before: (_key, x) => {
      const i = x.events.length - 1;
      fire(i, x);
      if (i === at.failAt) return failed(GH_502);
    },
  };
  const w = kind === 'publish' ? world(opts) : pushMergeWorld(opts);
  onNote = (i) => fire(i, w);
  writeSeal(acceptance(w));
  return w;
}
/** Where the gate's (last) try starts in the run, and the event that meets the 502 in the mode after a 502. */
const I4_STARTS = new Map<string, { start: number; failAt?: number }>();
function i4Start(kind: Kind, op: GateOp, mode: Mode): { start: number; failAt?: number } {
  const cached = I4_STARTS.get(`${op} ${mode}`);
  if (cached) return cached;
  const seq = seqOf(op);
  i4Reset();
  const once = startsOf(runKind(kind, i4World(kind, {}, { at: null })).w.events, seq);
  expect(once).toHaveLength(1);
  let found: { start: number; failAt?: number } = { start: once[0] };
  if (mode === 'after a 502') {
    const lastRemote = Math.max(...seq.map((k, i) => (k === LIST_KEY || k === VIEW_KEY ? i : -1)));
    const failAt = once[0] + lastRemote;
    i4Reset();
    const again = startsOf(runKind(kind, i4World(kind, { failAt }, { at: null })).w.events, seq);
    expect(again).toHaveLength(1);
    found = { start: again[0], failAt };
  }
  I4_STARTS.set(`${op} ${mode}`, found);
  return found;
}

describe('I4 (S66〜S72・S75): one change before each point of each gate\'s record, the oracle decides from the time line', () => {
  it('the points of each gate are the reads of its record (T3), not none; every material a gate reads has rows', () => {
    for (const [, ops] of GATE_OPS) {
      for (const op of ops) {
        const seq = seqOf(op);
        expect(seq.length).toBeGreaterThan(0);
        expect([...new Set(I4_ROWS.filter((r) => r.op === op).map((r) => r.p))]).toEqual(seq.map((_k, p) => p));
        for (const m of MATERIALS) expect(I4_ROWS.some((r) => r.op === op && r.m === m)).toBe(seq.some(m.reads));
      }
    }
    // HEAD is a material of the headChecked gates only (design §2-2 M4, H4).
    expect(GATE_OPS.flatMap(([, ops]) => ops).filter((op) => seqOf(op).some(MATERIALS[3].reads))).toEqual(['publish-push', 'merge-push']);
    expect(I4_ROWS.length).toBeGreaterThan(0);
  });

  for (const row of I4_ROWS) {
    const { kind, op, p, key, m, mode } = row;
    const label = mode === 'once' ? m.s : `S75 (I4-10)・${m.s}`;
    it(`${label} ${op}: ${m.id} changes before read ${p} (${key})${mode === 'once' ? '' : ' of the try after a 502'}`, () => {
      const { start, failAt } = i4Start(kind, op, mode);
      i4Reset();
      const fired = { at: null as number | null };
      const w = i4World(kind, { failAt, injectAt: start + p, change: (x) => m.change(x, kind) }, fired);
      const r = runKind(kind, w);
      expect(fired.at).toBe(start + p);
      expect(r.w.events[start + p]).toBe(key);
      expect(r.obs).toEqual(i4Expected(kind, op, p, m));
    });
  }
});

describe('S73・S74 (I4-08・I4-09): the values written and the stops before the gate', () => {
  it('S73: every write\'s arguments are the permit\'s (the whole write list against the oracle, publish and merge)', () => {
    ready();
    const p = publish(world());
    ready();
    const m = merge(pushMergeWorld());
    expect([p.obs.writes, m.obs.writes]).toEqual([
      [O.pushWrite(HEAD_A), O.createWrite({ body: O.bodyOf(O.COMMIT_BODY) })],
      [O.pushWrite(HEAD_A), O.mergeWrite({ head: HEAD_A, subject: O.subjectOf(O.TITLE, O.PR_N) }), O.closeWrite()],
    ]);
  });

  it('S74 (publish): the records missing → stopped before the gate: nothing written, no table: line', () => {
    const r = publish(world());
    expect(r.obs).toEqual({ code: 1, writes: [], ledger: [], table: false });
    expect(gateMarks(r.w.events)).toEqual([]);
  });

  it('S74 (merge): the base moves during the CI wait (the ancestor check) → stopped before the merge gate, no table: line', () => {
    ready();
    const w = pushMergeWorld({ after: (key, x) => void (key.startsWith('WRITE git push') && (x.fake.state.behind = true)) });
    const r = merge(w);
    expect({ code: r.obs.code, writes: r.obs.writes, table: r.obs.table, ledger: r.obs.ledger }).toEqual({
      code: 4,
      writes: [O.pushWrite(HEAD_A)],
      table: false,
      ledger: [`merge fail ${HEAD_A} pr=#${O.PR_N} base-moved`],
    });
  });
});

describe('G7 × op (S60・S81・S83・S84): after the push, the input changes (acts false, no seal) → the next gate stops', () => {
  const AFTER_PUSH: Array<[string, string, () => (w: World) => void]> = [
    ['S60・S81 (G7)', 'the changes', () => (x) => void (x.fake.state.changed = [...x.fake.state.changed, 'docs/other.md'])],
    // A sidecar makes actsOf true: the seal is rewritten to accept the new input, so G6 passes and G7 alone stops.
    ['S83・S84 (T7-1 sidecar)', 'the sidecar (the seal rewritten to accept it)', () => (x) => {
      writeSidecar();
      writeSeal(acceptance(x));
    }],
  ];
  const KINDS: Kind[] = GATE_OPS.map(([kind]) => kind);
  it('the rows are every kind × every change (not green on none)', () => {
    expect(KINDS.length * AFTER_PUSH.length).toBe(4);
  });
  for (const kind of KINDS) {
    for (const [s, what, change] of AFTER_PUSH) {
      it(`${s} (${kind}): ${what} change after the push → ${kind === 'publish' ? 'create' : 'merge'} []`, () => {
        ready();
        const moved = change();
        const opts: WorldOpts = { after: (key, x) => void (key.startsWith('WRITE git push') && moved(x)) };
        const r = runKind(kind, kind === 'publish' ? world(opts) : pushMergeWorld(opts));
        expect(r.obs).toEqual(
          kind === 'publish'
            ? O.publishOracle(pubRaw({ createGate: { list: [], remote: REMOTE_AT(HEAD_A), seal: 'pass', tin: 't2' } }))
            : O.mergeOracle(mergeRaw({ mergeGate: { view: PUSHED_VIEW, seal: 'pass', tin: 't2' } })),
        );
      });
    }
  }
});

describe('G7 × op (push): a second push on one gate after the input changed stops at G7 (mutant G7-push)', () => {
  for (const [kind] of GATE_OPS) {
    it(`G7 (${kind}, the push op): push, the changes move, push again on the same gate → table: G7, one push written`, async () => {
      ready();
      const w = kind === 'publish' ? world() : pushMergeWorld();
      const { tableGate } = await loadPermit();
      const gate = tableGate({ run: w.run, sleep: () => {}, notice: () => {}, worktree, runDir, issues: ISSUES, repo: O.REPO, kind, pin: { issue: ISSUE, item: null, head: HEAD_A, baseRef: O.BASE_REF, branch: BRANCH }, target: { base: O.BASE, callerOpen: null, prNumber: O.PR_N } });
      const first = Object.keys(gate.perform('push'));
      w.fake.state.changed = [...w.fake.state.changed, 'docs/other.md'];
      const second = gate.perform('push');
      expect({ first, second: String(second.problem ?? Object.keys(second)).split(' ').slice(0, 2).join(' '), writes: w.writes() }).toEqual({ first: ['done', 'permit'], second: 'table: G7', writes: [O.pushWrite(HEAD_A)] });
    });
  }
});

describe('B1 (S76〜S80): the base\'s OID moves; the gate stops when the changes read on it differ', () => {
  const NEW_BASE = '6'.repeat(40);
  const OLD_BASE = '5'.repeat(40);
  const CASES: Array<[string, string, string, (list: string[]) => string[], boolean]> = [
    ['S76 (B1-01)', 'fetch moves origin/develop on, the changes the same', NEW_BASE, (l) => l, true],
    ['S77 (B1-02)', 'origin/develop goes back before the merge-base, the changes grow', OLD_BASE, (l) => [...l, 'src/lib/db/older.ts'], false],
    ['S78 (B1-03)', 'origin/develop is replaced, the changes differ', OTHER_BASE_OID, (l) => [...l.slice(1), 'docs/replaced.md'], false],
    ['S79 (B1-04)', 'origin/develop is replaced, the changes the same', OTHER_BASE_OID, (l) => l, true],
  ];
  const WINDOWS = ['during the push\'s 500 wait', 'after the push'] as const;
  for (const [kind] of GATE_OPS) {
    for (const window of WINDOWS) {
      for (const [s, what, oid, changesOn, passes] of CASES) {
        it(`${s} (${kind}, ${window}): ${what} → ${passes ? 'written' : 'stopped'}`, () => {
          ready();
          const moveBase = (x: World) => void (x.opts.baseOid = oid);
          const opts: WorldOpts = window === 'after the push'
            ? { after: (key, x) => void (key.startsWith('WRITE git push') && moveBase(x)) }
            : { state: { pushFailures: [PUSH_500] }, onSleep: (_ms, x) => moveBase(x) };
          const w = kind === 'publish' ? world(opts) : pushMergeWorld({ ...opts, state: { prs: [fakePrOpen(HEAD_E)], checks: [GREEN], ...opts.state } });
          const list = [...w.fake.state.changed];
          w.opts.changesAt = { [DEVELOP]: list, [oid]: changesOn(list) };
          const r = runKind(kind, w);
          const tin = passes ? 't1' : 't2';
          if (window === 'after the push') {
            expect(r.obs).toEqual(
              kind === 'publish'
                ? O.publishOracle(pubRaw({ createGate: { list: [], remote: REMOTE_AT(HEAD_A), seal: 'pass', tin } }))
                : O.mergeOracle(mergeRaw({ mergeGate: { view: PUSHED_VIEW, seal: 'pass', tin } })),
            );
          } else if (kind === 'publish') {
            const g = pubRaw().pushGates[0];
            expect(r.obs).toEqual(O.publishOracle(pubRaw({ pushGates: [g, { ...g, headRead: undefined, tin }], sends: ['transient', 'ok'] })));
          } else {
            const g = mergeRaw().pushGates![0];
            expect(r.obs).toEqual(O.mergeOracle(mergeRaw({ pushGates: [g, { ...g, headRead: undefined, tin }], sends: ['transient', 'ok'] })));
          }
        });
      }
    }
  }

  it('S80 (B1-05): the fake answers the table\'s diff from the OID in its range (another OID, another answer; an unknown one fails)', () => {
    const w = world({ changesAt: { [DEVELOP]: ['a.ts'], [NEW_BASE]: ['b.ts'] } });
    const diff = (oid: string) => w.quiet('git', ['-C', worktree, '-c', 'core.quotePath=false', 'diff', '-z', '--name-status', '--no-renames', `${oid}...${HEAD_A}`]);
    expect([diff(DEVELOP).stdout, diff(NEW_BASE).stdout, diff(OLD_BASE).status]).toEqual(['M\0a.ts\0', 'M\0b.ts\0', 128]);
  });

  for (const [kind] of GATE_OPS) {
    it(`S80 (B1-05, ${kind}): origin/develop reads another OID from the start, the diff answers on that OID only → written (the gate reads the input on the OID it read)`, () => {
      ready();
      const opts: WorldOpts = { baseOid: NEW_BASE };
      const w = kind === 'publish' ? world(opts) : pushMergeWorld(opts);
      w.opts.changesAt = { [NEW_BASE]: [...w.fake.state.changed] };
      expect(runKind(kind, w).obs).toEqual(kind === 'publish' ? O.publishOracle(pubRaw()) : O.mergeOracle(mergeRaw()));
    });
  }
});

describe('P3-2: the confirm after a 5xx reads what the view answers', () => {
  it('merge meets a 5xx and the confirm\'s view answers null → "it did not go through" (not a TypeError), exit 1, no merge=ok', () => {
    ready();
    const w = pushMergeWorld({
      before: (key) => (key.startsWith('WRITE gh pr merge') ? failed(GH_502) : undefined),
      view: () => (w.mergedOnce ? (ok('null') as unknown as O.PrRow) : undefined),
    });
    const r = merge(w);
    expect(r.obs.code).toBe(1);
    expect(r.obs.ledger.filter((l) => l.startsWith('merge ok'))).toEqual([]);
    expect(r.err.filter((line) => line.startsWith('gh pr merge: '))).toEqual([`gh pr merge: ${GH_502} — not sent again; it did not go through`]);
  });
});
