/**
 * Issue #4934 B(1): the precheck merge-pr and merge-train run inside waited once, before it started, and
 * not before its own vitest steps; and `tests` took cpu.heavy only from 50 named tests on, although it
 * always runs the guards and docs too. A verify still in its lint step at that one wait was then in its
 * own vitest beside the precheck's for 305 s, and a test timed out.
 *
 * The table: who runs the precheck × the `related` step × how many tests are named, observed as the order
 * of the waits, the lock and the vitest steps. The expectation is heavy-wait-steps-4934.oracle.ts.
 *
 * The precheck, merge-pr and merge-train are the real `main`s; the wait, cpu.heavy, vitest, tsc and gh are
 * fakes (no `ps` is read: inside vitest a real wait would never end). `git` is ./pr-fake.ts, and for
 * merge-train real repositories under os.tmpdir(), removed after each test. In the first table the changelog
 * step is made to fail, so that every caller stops after its precheck: nothing is pushed.
 *
 * The other tables hold what the review of the first version found: a HEAD that moves during the added waits,
 * another precheck counted by its body, and a wait with no end. `git push` and `gh` stay the fake's.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import * as precheckModule from '../../../../scripts/orchestrate/precheck.mjs';
import { LAST_REQUIRED_CHECKS, main as mergePrMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { main as mergeTrainMain } from '../../../../scripts/orchestrate/merge-train.mjs';
import {
  type AwayPlace,
  type BudgetObservation,
  type Caller,
  type HeadMove,
  type HeadMoveObservation,
  type HeavyStepsObservation,
  type OtherRun,
  type PrecheckResult,
  type RecordObservation,
  type RecordPoint,
  type Related,
  type Sight,
  type StepEvent,
  type UnreadObservation,
  type UnreadPlace,
  RECORD_POINTS,
  ROUND_TRIPS,
  UNREAD_PLACES,
  budgetOracle,
  headMoveOracle,
  heavyStepsOracle,
  peersOracle,
  recordOracle,
  roundTripOracle,
  unreadOracle,
} from './heavy-wait-steps-4934.oracle';
import { HEAD_A, HEAD_B, fakeGit, openPr } from './pr-fake';

const { main: precheckMain, parseNote } = precheckModule;

type StepWait = (timeoutMs: number) => { waitedMs: number; timedOut: boolean };
/** Read by name: before it exists, the rows that need it fail on their own (not the file at load). */
const stepHeavyWaiter = (deps: { label: string; readPs: () => { ok: boolean; text: string }; sleep: (ms: number) => void; now: () => number; error: (line: string) => void; selfPid: number }): StepWait =>
  (precheckModule as unknown as { stepHeavyWaiter: (d: typeof deps) => StepWait }).stepHeavyWaiter(deps);

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-heavy-wait-steps-4934-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 11, 22, 0, 0);
const OPTS = 'opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false';
const SOURCES: Record<Related, number> = { none: 0, narrow: 1, wide: 20 };

const sourceFiles = (related: Related) => Array.from({ length: SOURCES[related] }, (_, i) => `scripts/fixture/m${i}.mjs`);
const testFiles = (named: number) => Array.from({ length: named }, (_, i) => `tests/unit/many/t${i}.test.ts`);

interface Hooks {
  /** The changelog step's exit; 1 stops every caller after its precheck. */
  changelog?: number;
  /** Called after each event is recorded. */
  on?: (event: StepEvent, events: StepEvent[]) => void;
  /** The step wait, given the shared clock; without it the inner steps use the recorded `waitHeavy`. */
  stepWait?: (clock: { now: () => number; sleep: (ms: number) => void }) => StepWait;
  /** Whether cpu.heavy is given (default) or stays held for the whole budget. */
  lockFree?: boolean;
  /** Called with each line a tool logs, and before each time it is told. */
  onLog?: (line: string) => void;
  onNow?: () => void;
  /** merge-train only (its git is real): HEAD of the train's own tree, once it has moved. */
  headOfTrain?: () => string | null;
  /** Not merge-train: asked at each `rev-parse HEAD`; an answer is given (or thrown) in place of HEAD. */
  headRead?: () => { status: number; stdout: string; stderr: string } | null;
}

/** The fakes every caller is given, and what they saw. */
function recorder({ changelog = 1, on, stepWait, lockFree = true, onLog, onNow }: Hooks = {}) {
  const events: StepEvent[] = [];
  const errors: string[] = [];
  let clock = T0;
  const record = (event: StepEvent) => {
    events.push(event);
    on?.(event, events);
  };
  const sleep = (ms: number) => {
    clock += ms;
  };
  return {
    events,
    errors,
    /** Called for each command that is not git / gh. Every step but the changelog's passes. */
    step(command: string, args: string[]) {
      if (command === 'npx' && args[0] === 'tsc') record('tsc');
      if (command === 'npx' && args[0] === 'vitest') record(`vitest ${args[1]}` as StepEvent);
      return { status: args.includes('scripts/changelog-fragments.mjs') ? changelog : 0, stdout: '', stderr: '' };
    },
    deps: {
      waitHeavy: () => {
        record('wait');
      },
      ...(stepWait ? { waitHeavyStep: stepWait({ now: () => clock, sleep }) } : {}),
      acquireHeavyLock: () => {
        record('lock');
        return {
          acquired: lockFree,
          waitedMs: 0,
          heldBy: lockFree ? null : 'pid 1 on elsewhere',
          release: () => {
            record('release');
          },
        };
      },
      sleep,
      now: () => {
        onNow?.();
        return new Date(clock);
      },
      log: (line: string) => onLog?.(line),
      error: (line: string) => {
        errors.push(line);
      },
    },
  };
}

const lastPrecheck = (runDir: string, issues: string) =>
  readRecords(runDir, issues).records.filter((r: { stage: string }) => r.stage === 'precheck').at(-1);

function observe(events: StepEvent[], runDir: string, issues: string): HeavyStepsObservation {
  const precheck = lastPrecheck(runDir, issues);
  const steps = parseNote(precheck?.note);
  if (steps.changelog !== 'fail') throw new Error(`the precheck of this row did not run: ${precheck?.note}`);
  return { events, related: steps.related, tests: steps.tests };
}

// --- alone and merge-pr: git is the fake ------------------------------------

function fakeCall(caller: Caller, related: Related, named: number, hooks: (setHead: (sha: string) => void, headNow: () => string) => Hooks = () => ({})) {
  const issues = '3477';
  const runDir = path.join(tmp, 'runs', '2026-12-22');
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
  const given = hooks((sha) => {
    fake.state.head = sha;
  }, () => fake.state.head);
  const rec = recorder(given);
  const fake = fakeGit({
    checks: [LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: 'pass' }))],
    changed: ['docs/x.md', 'changelog.d/3477.md', ...sourceFiles(related)],
    prs: [openPr()],
    behind: caller === 'merge-pr-refresh',
  });
  const deps = {
    ...rec.deps,
    run: (command: string, args: string[], opts?: Parameters<typeof fake.run>[2]) => {
      const unread = command === 'git' && args.slice(-2).join(' ') === 'rev-parse HEAD' ? given.headRead?.() : null;
      if (unread) return unread;
      return command === 'git' || command === 'gh' ? fake.run(command, args, opts) : rec.step(command, args);
    },
    findTestsNaming: () => testFiles(named),
    estimateRelatedTests: () => 0,
    home: tmp,
  };
  const argv = ['--run-dir', runDir, '--issues', issues, '--issue', issues, '--worktree', worktree];
  let code: number;
  if (caller === 'alone') {
    code = precheckMain(argv, deps);
  } else {
    // Without a refresh, only a HEAD whose precheck did not pass is prechecked again; its line gives the options (#4617).
    const before = caller === 'merge-pr' ? 'fail' : 'ok';
    for (const stage of ['verify', 'review', 'findings']) {
      appendRecord(runDir, issues, { issue: 3477, stage, result: 'ok', head: HEAD_A, note: stage === 'verify' ? 'exit=0(passed) passed=lint failed=-' : '' });
    }
    appendRecord(runDir, issues, { issue: 3477, stage: 'precheck', result: before, head: HEAD_A, note: `tsc=${before} tests=ok ${OPTS}` });
    code = mergePrMain(argv, { ...deps, lockRoot: path.join(tmp, 'locks') } as Parameters<typeof mergePrMain>[1]);
  }
  return { code, fake, runDir, issues, events: rec.events, errors: rec.errors };
}

function fakeRun(caller: Caller, related: Related, named: number): HeavyStepsObservation {
  const { fake, events, runDir, issues } = fakeCall(caller, related, named);
  if (fake.gitCalls('push').length > 0) throw new Error('the caller pushed: its precheck was to fail');
  return observe(events, runDir, issues);
}

// --- merge-train: git is real, in repositories under tmp ----------------------

const GITHUB_URL = 'https://github.com/Kewton/CommandMate.git';
const GIT_ENV = { GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

function realGit(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const out = spawnSync('git', args, { cwd: opts.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, ...(opts.env ?? {}) } });
  return { status: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? '' };
}

function g(cwd: string, ...args: string[]): string {
  const out = realGit(args, { cwd });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${out.stderr}`);
  return out.stdout.trim();
}

function write(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

/** One PR of Issue 4401 over `develop`, and a train of that PR alone. */
function trainCall(related: Related, named: number, hooks: Hooks = {}) {
  const issue = 4401;
  const pr = 5401;
  const issues = '4401-4409';
  const branch = 'feature/4401-x';
  const [bare, repo, wt, home, tmpdir] = ['origin.git', 'repo', 'wt-4401', 'home', 'tmpdir'].map((name) => path.join(tmp, name));
  const runDir = path.join(tmp, 'runs', '2026-12-22');
  for (const dir of [home, tmpdir]) fs.mkdirSync(dir);
  g(tmp, 'init', '-q', '--bare', '-b', 'develop', bare);
  g(tmp, 'init', '-q', '-b', 'develop', repo);
  for (const [key, value] of [['user.name', 'fixture'], ['user.email', 'fixture@localhost'], ['commit.gpgsign', 'false'], [`url.${bare}.insteadOf`, GITHUB_URL]]) {
    g(repo, 'config', key, value);
  }
  g(repo, 'remote', 'add', 'origin', GITHUB_URL);
  write(repo, '.gitignore', '/node_modules\n/dev-reports/\n');
  write(repo, 'package.json', '{"name":"fixture"}\n');
  write(repo, 'package-lock.json', '{"lockfileVersion":3}\n');
  // The named tests: they name the fragment the PR changes, not its sources, so `related` stays as the row says.
  for (const file of testFiles(named)) write(repo, file, "const names = 'changelog.d/4401.md';\n");
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'base');
  g(repo, 'push', '-q', '-u', 'origin', 'develop');

  g(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'develop');
  write(wt, 'changelog.d/4401.md', '<!-- ### Added -->\n- **feat(x): y** (#4401): z\n');
  for (const file of sourceFiles(related)) write(wt, file, 'export const m = 1;\n');
  g(wt, 'add', '-A');
  g(wt, 'commit', '-q', '-m', 'feat: #4401');
  g(wt, 'push', '-q', 'origin', branch);
  write(wt, 'dev-reports/module-reference/issue-4401.md', '追記なし\n');
  fs.mkdirSync(path.join(wt, 'node_modules'));
  const head = g(wt, 'rev-parse', 'HEAD');
  for (const stage of ['verify', 'review', 'findings', 'precheck', 'pr']) {
    const note = { verify: 'exit=0(passed) passed=lint,typecheck,unit failed=-', precheck: `tsc=ok tests=ok ${OPTS}`, pr: `pr=#${pr} opened` }[stage] ?? '';
    appendRecord(runDir, issues, { issue, stage, result: 'ok', head, note });
  }

  const ok = (stdout: string) => ({ status: 0, stdout, stderr: '' });
  const gh = (args: string[]) => {
    const key = args.slice(0, 2).join(' ');
    if (key === 'pr view') {
      return ok(JSON.stringify({
        number: pr, state: 'OPEN', headRefOid: head, headRefName: branch, baseRefName: 'develop',
        headRepository: { name: 'CommandMate' }, headRepositoryOwner: { login: 'Kewton' }, isCrossRepository: false,
      }));
    }
    if (key === 'pr checks') return ok(JSON.stringify(LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: 'pass' }))));
    if (args[0] === 'api') {
      const apiPath = args[args.length - 1];
      if (apiPath.endsWith('/protection')) return { status: 1, stdout: '', stderr: 'gh: Branch not protected (HTTP 404)' };
      if (apiPath.includes('/rules/branches/')) return ok('[]');
      if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { mergeQueue: null } } }));
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const rec = recorder(hooks);
  const code = mergeTrainMain(['--run-dir', runDir, '--issues', issues, '--queue', String(issue), '--poll', '30'], {
    ...rec.deps,
    run: (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
      const moved = args[0] === '-C' && args[1] !== repo && args.slice(2).join(' ') === 'rev-parse HEAD' ? hooks.headOfTrain?.() : null;
      if (command === 'git') return moved ? ok(`${moved}\n`) : realGit(args, opts);
      return command === 'gh' ? gh(args) : rec.step(command, args);
    },
    random: () => '000001',
    pid: 4934,
    home,
    repoDir: repo,
    tmpdir,
    lockRoot: path.join(tmp, 'locks', 'train'),
    mergeLockRoot: path.join(tmp, 'locks', 'merge'),
    out: () => {},
  } as Parameters<typeof mergeTrainMain>[1]);
  if (g(repo, 'ls-remote', 'origin', 'refs/heads/train/*') !== '') throw new Error('merge-train pushed: its precheck was not to pass');
  return { code, events: rec.events, errors: rec.errors, runDir: path.join(runDir, 'train'), issues };
}

function trainRun(related: Related, named: number): HeavyStepsObservation {
  const { events, runDir, issues } = trainCall(related, named);
  return observe(events, runDir, issues);
}

defineTableTest<HeavyStepsObservation>({
  name: 'the waits, cpu.heavy and the vitest steps of a precheck, by who runs it (#4934)',
  axes: {
    caller: { values: ['alone', 'merge-pr', 'merge-pr-refresh', 'merge-train'], neutral: 'alone' },
    related: { values: ['none', 'narrow', 'wide'], neutral: 'none' },
    named: {
      values: [0, 1, 49, 50],
      neutral: 0,
      alike: [
        { value: 1, reason: 'the guards and docs alone already hold cpu.heavy: one named test changes nothing' },
        { value: 49, reason: 'just under the width that goes to CI: still the same as none' },
      ],
    },
  },
  oracle: heavyStepsOracle,
  run: (row) => {
    const related = row.related as Related;
    const named = row.named as number;
    return row.caller === 'merge-train' ? trainRun(related, named) : fakeRun(row.caller as Caller, related, named);
  },
});

const VITEST_STEPS: StepEvent[] = ['vitest related', 'vitest run'];
/** The precheck lines this run wrote, not the ones the row's work was recorded with (they have no `key=`). */
const writtenPrechecks = (runDir: string, issues: string): { result: string }[] =>
  readRecords(runDir, issues).records.filter(
    (rec: { stage: string; note?: string }) => rec.stage === 'precheck' && /(^| )key=/.test(rec.note ?? '')
  );
const stepsRunOf = (events: StepEvent[]) => events.filter((e) => VITEST_STEPS.includes(e));

/** The event at which HEAD moves: the last one of its kind before the step the move is named after. */
function movesAt(move: HeadMove, event: StepEvent, events: StepEvent[]): boolean {
  const relatedDone = events.includes('vitest related');
  if (move === 'related wait') return event === 'wait' && events.includes('tsc') && !relatedDone;
  if (move === 'tests wait') return event === 'wait' && relatedDone;
  if (move === 'tests lock') return event === 'lock' && relatedDone;
  return move === 'tests run' && event === 'vitest run';
}

defineTableTest<HeadMoveObservation>({
  name: 'a HEAD that moves while the precheck waits or runs (#4934, codex P1-2)',
  axes: {
    move: { values: ['never', 'related wait', 'tests wait', 'tests lock', 'tests run'], neutral: 'never' },
    caller: {
      values: ['alone', 'merge-pr', 'merge-pr-refresh'],
      neutral: 'alone',
      alike: ['merge-pr', 'merge-pr-refresh'].map((value) => ({ value, reason: 'the check is the precheck\'s own: whoever runs it, the answer is the same' })),
    },
  },
  oracle: headMoveOracle,
  run: (row) => {
    const move = row.move as HeadMove;
    const r = fakeCall(row.caller as Caller, 'narrow', 0, (setHead) => ({
      changelog: 0,
      on: (event, events) => {
        if (movesAt(move, event, events)) setHead(HEAD_B);
      },
    }));
    const written = writtenPrechecks(r.runDir, r.issues);
    return {
      exitZero: r.code === 0,
      okRecorded: written.some((rec: { result: string }) => rec.result === 'ok'),
      stepsRun: stepsRunOf(r.events),
      locksKept: r.events.filter((e) => e === 'lock').length - r.events.filter((e) => e === 'release').length,
      saidHeadMoved: r.errors.some((line) => line.includes('HEAD moved')),
    };
  },
});

/** A HEAD no fake gives by itself (the one a refresh makes may be HEAD_B). */
const ELSEWHERE = 'e'.repeat(40);
const SELF = 100;
const OWN_ROWS = '  90     1 node node /w/a/scripts/orchestrate/merge-pr.mjs --issue 1\n 100    90 node node /w/a/scripts/orchestrate/merge-pr.mjs --issue 1\n';
const OTHER_ROWS: Record<OtherRun, string> = {
  nothing: '',
  'a precheck in its light steps': ' 200     1 node node /w/b/scripts/orchestrate/precheck.mjs --issue 2\n 201   200 node node /w/b/node_modules/.bin/tsc --noEmit\n',
  'a precheck and its vitest child': ' 200     1 node node /w/b/scripts/orchestrate/precheck.mjs --issue 2\n 201   200 node node /w/b/node_modules/.bin/vitest run tests/unit/guards\n',
  "a verify's vitest": ' 300     1 node node /w/c/node_modules/.bin/vitest related --run src/a.ts\n',
  'the waiting merge-pr itself': '',
};

defineTableTest<{ waits: boolean }>({
  name: 'what the inner wait counts (#4934, codex P2-1 / claude-14 P3-1)',
  axes: {
    other: {
      values: Object.keys(OTHER_ROWS),
      neutral: 'nothing',
      alike: [
        { value: 'a precheck in its light steps', reason: 'the point: its body is not a run, so merge-pr does not hold its lock through it' },
        { value: 'the waiting merge-pr itself', reason: 'the waiter and its ancestors are never counted' },
      ],
    },
  },
  oracle: peersOracle,
  run: (row) => {
    let slept = 0;
    // The other run is there at the first read and gone at the next.
    const wait = stepHeavyWaiter({
      label: 't',
      readPs: () => ({ ok: true, text: OWN_ROWS + (slept === 0 ? OTHER_ROWS[row.other as OtherRun] : '') }),
      sleep: (ms) => {
        slept += ms;
      },
      now: () => slept,
      error: () => {},
      selfPid: SELF,
    });
    expect(wait(5_400_000).timedOut).toBe(false);
    return { waits: slept > 0 };
  },
});

/** A step wait that sees another vitest from its first read on, for `forMs`; `waited` adds up what it slept. */
function sightedWait(forMs: number, waited: { ms: number }): NonNullable<Hooks['stepWait']> {
  return ({ now, sleep }) => {
    let since: number | null = null;
    return stepHeavyWaiter({
      label: 't',
      readPs: () => {
        since ??= now();
        return { ok: true, text: OWN_ROWS + (now() - since < forMs ? OTHER_ROWS["a verify's vitest"] : '') };
      },
      sleep: (ms) => {
        waited.ms += ms;
        if (waited.ms > 20_000_000) throw new Error('the wait did not end');
        sleep(ms);
      },
      now,
      error: () => {},
      selfPid: SELF,
    });
  };
}

const SIGHT_MS: Record<Sight, number> = { none: 0, 'gone at 5385 s': 5_385_000, 'gone at 5400 s': 5_400_000, 'for ever': Infinity };

defineTableTest<BudgetObservation>({
  name: 'the inner wait ends at 5400 s with the steps held (#4934, codex P2-2)',
  axes: {
    sight: { values: ['none', 'gone at 5385 s', 'gone at 5400 s', 'for ever'], neutral: 'none' },
    caller: {
      values: ['merge-pr', 'merge-pr-refresh'],
      neutral: 'merge-pr',
      alike: [{ value: 'merge-pr-refresh', reason: 'the narrow steps run here either way, under the same wait' }],
    },
  },
  oracle: budgetOracle,
  run: (row) => {
    const waited = { ms: 0 };
    const r = fakeCall(row.caller as Caller, 'narrow', 0, () => ({ changelog: 0, stepWait: sightedWait(SIGHT_MS[row.sight as Sight], waited) }));
    const steps = parseNote(lastPrecheck(r.runDir, r.issues)?.note);
    return { exit: r.code, related: steps.related, tests: steps.tests, stepsRun: stepsRunOf(r.events), waitedSec: waited.ms / 1000 };
  },
});

it('merge-train: a vitest in sight for ever ends in held and exit 3 after 5400 s too', () => {
  const waited = { ms: 0 };
  const r = trainCall('narrow', 0, { changelog: 0, stepWait: sightedWait(Infinity, waited) });
  expect(r.code).toBe(3);
  expect(waited.ms).toBe(5_400_000);
  expect(stepsRunOf(r.events)).toEqual([]);
  expect(parseNote(lastPrecheck(r.runDir, r.issues)?.note)).toMatchObject({ related: 'held', tests: 'held' });
});

/**
 * Moves HEAD at one point after the last step. The points are read from what the precheck does on its way to
 * the line — its log of the last step, the first read of the end manifest, the write of `<log>.env.json`, and
 * the two times it asks for (the duration, once the note is put together, and the line's own `at`, last) —
 * so they do not depend on where the product looks at HEAD.
 */
function moveAt(point: RecordPoint, move: () => void): Pick<Hooks, 'onLog' | 'onNow'> & { reached: () => boolean } {
  const passed: RecordPoint[] = [];
  let ended = false;
  const pass = (at: RecordPoint) => {
    if (!ended || passed.includes(at)) return;
    passed.push(at);
    if (at === point) move();
  };
  const readFile = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file).endsWith(path.join('.claude', 'settings.json'))) pass('before the end manifest is taken');
    return (readFile as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync);
  const writeFile = fs.writeFileSync;
  vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const isManifest = String(file).endsWith('.env.json');
    if (isManifest) pass('after the end manifest is taken');
    (writeFile as (...args: unknown[]) => void)(file, ...rest);
    if (isManifest) pass('after its JSON is saved');
  }) as typeof fs.writeFileSync);
  return {
    onLog: (line) => {
      if (/^ {2}tests (ok|held|fail) /.test(line)) {
        ended = true;
        pass('the last step ended');
      }
    },
    onNow: () => {
      if (!passed.includes('after its JSON is saved')) return;
      pass(passed.includes('after the result is put together') ? 'right before the line is written' : 'after the result is put together');
    },
    reached: () => point === 'never' || passed.includes(point),
  };
}

defineTableTest<RecordObservation>({
  name: 'an ok line is written only right after a look at HEAD (#4934, codex P1-2 again)',
  axes: {
    point: { values: RECORD_POINTS, neutral: 'never' },
    result: { values: ['ok', 'fail', 'held'], neutral: 'ok' },
    caller: {
      values: ['alone', 'merge-pr', 'merge-pr-refresh', 'merge-train'],
      neutral: 'alone',
      alike: ['merge-pr', 'merge-pr-refresh', 'merge-train'].map((value) => ({ value, reason: 'the line is written by the precheck itself, whoever runs it' })),
    },
  },
  exclude: [
    {
      when: (row) => row.caller === 'merge-train' && row.point === 'never' && row.result === 'ok',
      reason: 'a train whose precheck passes goes on to its push and its CI, which this file does not play',
    },
  ],
  oracle: recordOracle,
  run: (row) => {
    const result = row.result as PrecheckResult;
    const caller = row.caller as Caller;
    const outcome = { changelog: result === 'fail' ? 1 : 0, lockFree: result !== 'held' };
    let reached = () => false;
    let trainHead: string | null = null;
    const hooksFor = (move: () => void): Hooks => {
      const at = moveAt(row.point as RecordPoint, move);
      reached = at.reached;
      return { ...outcome, onLog: at.onLog, onNow: at.onNow };
    };
    const r =
      caller === 'merge-train'
        ? trainCall('narrow', 0, {
            ...hooksFor(() => {
              trainHead = HEAD_B;
            }),
            headOfTrain: () => trainHead,
          })
        : fakeCall(caller, 'narrow', 0, (setHead) => hooksFor(() => setHead(HEAD_B)));
    if (!reached()) throw new Error(`HEAD was never moved: the precheck did not pass "${row.point}"`);
    return {
      recorded: writtenPrechecks(r.runDir, r.issues).at(-1)?.result ?? null,
      exit: r.code,
      saidHeadMoved: r.errors.some((line) => line.includes('HEAD moved')),
    };
  },
});

/** The event that is one of the places before the last step's end. */
function isPlace(place: AwayPlace, event: StepEvent, events: StepEvent[]): boolean {
  if (place === 'related lock') return event === 'lock' && !events.includes('vitest related');
  return movesAt(place, event, events);
}

defineTableTest<RecordObservation>({
  name: 'a HEAD that was seen elsewhere and came back leaves no ok (#4934, the flag that stays)',
  axes: {
    trip: { values: ['never', ...Object.keys(ROUND_TRIPS)], neutral: 'never' },
    caller: {
      values: ['alone', 'merge-pr', 'merge-pr-refresh', 'merge-train'],
      neutral: 'alone',
      alike: ['merge-pr', 'merge-pr-refresh', 'merge-train'].map((value) => ({ value, reason: 'the looks and the flag are the precheck\'s own, whoever runs it' })),
    },
  },
  exclude: [
    {
      when: (row) => row.caller === 'alone' && String(row.trip).includes('related lock'),
      reason: 'a narrow related takes no lock in a precheck run by itself, so there is no such place',
    },
    {
      when: (row) => row.caller === 'merge-train' && row.trip === 'never',
      reason: 'a train whose precheck passes goes on to its push and its CI, which this file does not play',
    },
    {
      when: (row) => row.caller === 'merge-train' && !String(row.trip).startsWith('tests run'),
      reason: 'real git, most of a second a row: the earlier places are merge-pr\'s rows, whose precheck is given the same waits and locks',
    },
  ],
  oracle: roundTripOracle,
  run: (row) => {
    const trip = row.trip === 'never' ? null : ROUND_TRIPS[row.trip as string];
    const seen = { away: false, back: false };
    const hooksFor = (leave: () => void, comeBack: () => void): Hooks => {
      const goBack = () => {
        seen.back = true;
        comeBack();
      };
      const endsAt = trip && RECORD_POINTS.includes(trip.back as RecordPoint) ? (trip.back as RecordPoint) : 'never';
      const at = moveAt(endsAt, goBack);
      return {
        changelog: 0,
        onLog: at.onLog,
        onNow: at.onNow,
        on: (event, events) => {
          if (!trip) return;
          if (!seen.away && isPlace(trip.away, event, events)) {
            seen.away = true;
            leave();
          } else if (seen.away && !seen.back && endsAt === 'never' && isPlace(trip.back as AwayPlace, event, events)) {
            goBack();
          }
        },
      };
    };
    let trainHead: string | null = null;
    const r =
      row.caller === 'merge-train'
        ? trainCall('narrow', 0, {
            ...hooksFor(
              () => {
                trainHead = HEAD_B;
              },
              () => {
                trainHead = null;
              }
            ),
            headOfTrain: () => trainHead,
          })
        : fakeCall(row.caller as Caller, 'narrow', 0, (setHead, headNow) => {
            let own = '';
            return hooksFor(
              () => {
                own = headNow();
                setHead(ELSEWHERE);
              },
              () => setHead(own)
            );
          });
    if (trip && !seen.away) throw new Error(`HEAD never left: the precheck did not pass "${trip.away}"`);
    // Seen in a wait or a lock, the precheck stops at once; seen after the last step, it goes on to its end.
    if (trip?.away === 'tests run' && !seen.back) throw new Error(`HEAD never came back: the precheck did not pass "${trip.back}"`);
    const other = row.caller === 'merge-train' ? HEAD_B : ELSEWHERE;
    return {
      recorded: writtenPrechecks(r.runDir, r.issues).at(-1)?.result ?? null,
      exit: r.code,
      // The HEAD it names is the one it saw, not the one it is back on.
      saidHeadMoved: r.errors.some((line) => line.includes('HEAD moved') && line.includes(`to ${other.slice(0, 7)}`)),
    };
  },
});

defineTableTest<UnreadObservation>({
  name: 'a look that cannot read HEAD raises the flag and loses no failed or held line (#4934, codex P2)',
  axes: {
    place: { values: UNREAD_PLACES, neutral: 'never' },
    how: {
      values: ['exit 128', 'throws'],
      neutral: 'exit 128',
      alike: [{ value: 'throws', reason: 'the point: git that cannot be started is a HEAD not read, as a non-zero exit is' }],
    },
    result: { values: ['ok', 'fail', 'held'], neutral: 'ok' },
    caller: {
      values: ['alone', 'merge-pr'],
      neutral: 'alone',
      alike: [{ value: 'merge-pr', reason: 'the looks are the precheck\'s own, whoever runs it' }],
    },
  },
  exclude: [
    {
      when: (row) => row.caller === 'alone' && row.place === 'related lock',
      reason: 'a narrow related takes no lock in a precheck run by itself, so there is no such place',
    },
    {
      when: (row) => row.result !== 'ok' && /wait|lock/.test(String(row.place)),
      reason: 'seen before a step, the precheck stops there as for a HEAD that moved: it has no result yet',
    },
    {
      when: (row) => row.result !== 'ok' && row.caller === 'merge-pr' && row.place === 'right before the line is written',
      reason: 'only an ok is looked at there: the next look would be merge-pr\'s own, after the precheck',
    },
  ],
  oracle: unreadOracle,
  run: (row) => {
    const place = row.place as UnreadPlace;
    const result = row.result as PrecheckResult;
    const afterSteps = RECORD_POINTS.includes(place as RecordPoint);
    // Only the first look after the place fails; the next one can read HEAD again.
    const look: { state: 'before' | 'armed' | 'failed' } = { state: 'before' };
    const arm = () => {
      if (look.state === 'before') look.state = 'armed';
    };
    const r = fakeCall(row.caller as Caller, 'narrow', 0, () => {
      const at = moveAt(afterSteps ? (place as RecordPoint) : 'never', arm);
      return {
        changelog: result === 'fail' ? 1 : 0,
        lockFree: result !== 'held',
        onLog: at.onLog,
        onNow: at.onNow,
        on: (event, events) => {
          if (!afterSteps && isPlace(place as AwayPlace, event, events)) arm();
        },
        headRead: () => {
          if (look.state !== 'armed') return null;
          look.state = 'failed';
          if (row.how === 'throws') throw new Error('spawnSync git EAGAIN');
          return { status: 128, stdout: '', stderr: 'fatal: cannot read HEAD' };
        },
      };
    });
    if (place !== 'never' && look.state === 'before') throw new Error(`the precheck did not pass "${place}"`);
    if (place !== 'never' && result === 'ok' && look.state !== 'failed') throw new Error(`no look at HEAD after "${place}"`);
    return {
      recorded: writtenPrechecks(r.runDir, r.issues).at(-1)?.result ?? null,
      exit: r.code,
      saidUnread: r.errors.some((line) => line.includes('HEAD could not be read')),
      locksKept: result === 'held' ? 0 : r.events.filter((e) => e === 'lock').length - r.events.filter((e) => e === 'release').length,
    };
  },
});

it('the run record is written in one place of precheck.mjs, and that function looks at HEAD itself first', () => {
  const text = fs.readFileSync(path.resolve(__dirname, '../../../../scripts/orchestrate/precheck.mjs'), 'utf8');
  const calls = [...text.matchAll(/(?<![\w$.])appendRecord\(/g)].map((m) => m.index);
  expect(calls).toHaveLength(1);
  // The top-level function around the call, from its first line to the call: not `main`, and the look is inside it.
  const start = text.lastIndexOf('\nfunction ', calls[0]);
  expect(start).toBeGreaterThan(text.lastIndexOf('\nexport function ', calls[0]));
  expect(text.slice(start, calls[0])).toContain("'rev-parse', 'HEAD'");
});
