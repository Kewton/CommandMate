/**
 * The CI re-run decision of merge-pr.mjs (#4974, hole 1; goal-4974-b §1-2, disposition §A).
 *
 * I2..I6 and the judgement's part of I9 are tables over `judgeRerun`: the diff, the red checks'
 * links, every run's metadata, the attempt-1 jobs and their steps. Each table's expectation is
 * hand-written in merge-pr-rerun-reason-4974.oracle.ts (never built from the product).
 *
 * Row names: in the tables (I2..I6, I9) `先に赤:` marks the rows a provisional
 * "always send" judge would send (wrong for them), and `対照:` the rows where
 * sending is right even for it. In the main tests `先に赤:` marks the rows that
 * are red on the main before the fix. The controls for a stage name and for the
 * premise that the lower layers are not read (I11, I12) read the real workflow /
 * package files and show red on copies under os.tmpdir(), removed after each
 * test. No real file is written.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { LAST_REQUIRED_CHECKS, judgeRerun, main as mergeMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { type Check, type Job, fakeGit, jobWithFailedStep, openPr } from './pr-fake';
import {
  i1Oracle,
  i2Oracle,
  i3Oracle,
  i4Oracle,
  i5Oracle,
  i6Oracle,
  i9Oracle,
  type MainOutcome,
  type Outcome,
} from './merge-pr-rerun-reason-4974.oracle';

const HEAD = 'a'.repeat(40);
const RUN = '555';
const WORKFLOW = '.github/workflows/ci-pr.yml';
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');
const LOCK_PATH = path.join(REPO_ROOT, 'package-lock.json');
const CI_PATH = path.join(REPO_ROOT, WORKFLOW);

const dirs: string[] = [];
const savedEnvs: Array<string | undefined> = [];
afterEach(() => {
  for (const value of savedEnvs.splice(0).reverse()) {
    if (value === undefined) delete process.env.CM_VERIFY_LOCK_ROOT;
    else process.env.CM_VERIFY_LOCK_ROOT = value;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type Step = { name: string; conclusion: string };
type Raw = { status: number; stdout: string; stderr: string };

const raw = (value: unknown): Raw => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
const linkOf = (run: string, jobId: number | string) =>
  `https://github.com/Kewton/CommandMate/actions/runs/${run}/job/${jobId}`;

function metaOf(runId = RUN, overrides: Record<string, unknown> = {}) {
  return {
    id: Number(runId),
    status: 'completed',
    head_sha: HEAD,
    path: WORKFLOW,
    event: 'pull_request',
    run_attempt: 1,
    ...overrides,
  };
}

const STEP_NAMES = ['Set up job', 'Checkout', 'Setup Node.js', 'Install dependencies'];

/** The setup steps, all success except the red ones named; other steps are appended in order. */
function stepsOf(red: Array<{ name: string; conclusion?: string }> = []): Step[] {
  const steps: Step[] = STEP_NAMES.map((name) => {
    const hit = red.find((item) => item.name === name);
    return { name, conclusion: hit?.conclusion ?? (hit ? 'failure' : 'success') };
  });
  for (const item of red) {
    if (!STEP_NAMES.includes(item.name)) steps.push({ name: item.name, conclusion: item.conclusion ?? 'failure' });
  }
  return steps;
}

function jobOf(
  id: number,
  name: string,
  red: Array<{ name: string; conclusion?: string }> = [{ name: 'Install dependencies' }],
  conclusion = 'failure'
): Job {
  return { id, name, conclusion, steps: stepsOf(red) };
}

function runRead(
  runId: string,
  metaOverrides: Record<string, unknown> | null,
  jobs: Job[],
  totalCount = jobs.length
): { info: Raw; jobs: Raw } {
  return {
    info: raw(metaOf(runId, metaOverrides ?? {})),
    jobs: raw({ total_count: totalCount, jobs }),
  };
}

const E3_JOB = () => jobOf(1, 'Unit Tests (shard 1/12)', [{ name: 'Install dependencies' }]);

function inputWith(
  overrides: {
    diff?: { status: number; stdout: string } | null;
    failed?: Array<{ name?: string; link?: string | null }>;
    runs?: Parameters<typeof judgeRerun>[0]['runs'];
  } = {}
) {
  return {
    head: HEAD,
    diff: { status: 0, stdout: 'scripts/orchestrate/merge-pr.mjs\0docs/x.md\0' },
    failed: [{ name: 'Unit Tests (shard 1/12)', link: linkOf(RUN, 1) }],
    runs: { [RUN]: runRead(RUN, {}, [E3_JOB()]) },
    ...overrides,
  };
}

/** Project the product's answer onto the oracle's small shape. */
function outcomeOf(result: unknown): Outcome {
  const r = result as {
    send: boolean;
    why?: string[];
    runIds?: string[];
    condition?: string;
    reason?: string;
  };
  return r.send
    ? { send: true, why: (r.why ?? []).join(','), runs: (r.runIds ?? []).join(',') }
    : { send: false, stop: `${r.condition}:${r.reason}` };
}

// ------------------------------------------------------------------ the fixed main, through fake git/gh (I1, I7-I10)

type Fake = ReturnType<typeof fakeGit>;
type RunFn = Fake['run'];

interface World {
  tmp: string;
  runDir: string;
  worktree: string;
  lockRoot: string;
}

function world(): World {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-rerun-main-4974-'));
  dirs.push(tmp);
  const runDir = path.join(tmp, 'runs', '2026-12-25');
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
  savedEnvs.push(process.env.CM_VERIFY_LOCK_ROOT);
  process.env.CM_VERIFY_LOCK_ROOT = path.join(tmp, 'verify-locks');
  for (const stage of ['verify', 'review', 'findings', 'precheck']) {
    appendRecord(runDir, '3477', {
      issue: 3477,
      stage,
      result: 'ok',
      head: HEAD,
      note:
        stage === 'verify'
          ? 'exit=0(passed) passed=lint,typecheck failed=-'
          : stage === 'precheck'
            ? 'tsc=ok tests=ok'
            : undefined,
    });
  }
  return { tmp, runDir, worktree, lockRoot: path.join(tmp, 'locks') };
}

function runMerge(w: World, fake: Fake, options: { run?: RunFn; onSleep?: (look: number) => void; args?: string[] } = {}) {
  const errors: string[] = [];
  const logs: string[] = [];
  let clock = Date.UTC(2026, 11, 25, 0, 0);
  let looks = 0;
  const code = mergeMain(
    ['--run-dir', w.runDir, '--issues', '3477', '--issue', '3477', '--worktree', w.worktree, '--ci-timeout', '120', '--poll', '30', ...(options.args ?? [])],
    {
      run: options.run ?? fake.run,
      sleep: (ms: number) => {
        clock += ms;
        looks += 1;
        options.onSleep?.(looks);
      },
      now: () => new Date(clock),
      findTestsNaming: () => [],
      log: (line: string) => logs.push(line),
      error: (line: string) => errors.push(line),
      lockRoot: w.lockRoot,
      repoDir: w.tmp,
    }
  );
  return { code, err: errors.join('\n'), errors, log: logs.join('\n') };
}

/** How the run last ended, for the I1 table: '' when merged, else the stop in the last record. */
function stoppedOf(w: World, merged: boolean): string {
  if (merged) return '';
  const last = readRecords(w.runDir, '3477').records.at(-1) as { note?: string } | undefined;
  const note = last?.note ?? '';
  const noRerun = /(?:^|\s)no-rerun=([^\s]+)/.exec(note);
  if (noRerun) return noRerun[1];
  if (/(?:^|\s)after-rerun(?:\s|$)/.test(note)) return 'after-rerun';
  if (note.includes('base-moved')) return 'base-moved';
  return `unknown:${note}`;
}

const RUN_LINK = linkOf(RUN, 1);
const OTHER_RUN_LINK = linkOf('777', 2);

function fullChecks(
  overrides: Record<string, Partial<Check>> = {},
  linkFor: (name: string) => string = () => RUN_LINK
): Check[] {
  return LAST_REQUIRED_CHECKS.map((name) => ({
    name,
    bucket: 'pass',
    link: linkFor(name),
    ...(overrides[name] ?? {}),
  }));
}

function jobsFor(entry: Record<string, Array<{ id: number; name: string; step: string }>>): Record<string, Job[]> {
  return Object.fromEntries(
    Object.entries(entry).map(([runId, jobs]) => [
      runId,
      jobs.map((job) => jobWithFailedStep(job.id, job.name, job.step)),
    ])
  );
}

const GREEN_CHECKS = fullChecks();
const E3_LINT = { '555': [{ id: 1, name: 'Lint', step: 'Install dependencies' }] };

// ------------------------------------------------------------------ I1: the combination table on the fixed main

defineTableTest<MainOutcome>({
  name: '#4974 I1: failure x diff x prior re-run x attempt x develop move on the fixed main',
  axes: {
    failure: { values: ['e3', 'test-red', 'cancelled', 'cancel', 'green'], neutral: 'e3' },
    diff: { values: ['safe', 'package'], neutral: 'safe' },
    priorRerun: { values: [false, true], neutral: false },
    attempt: { values: [1, 2], neutral: 1 },
    developMove: { values: ['stay', 'moves'], neutral: 'stay' },
    next: { values: ['red', 'green'], neutral: 'red' },
  },
  oracle: i1Oracle,
  run: (row: TableRow): MainOutcome => {
    const w = world();
    const failure = String(row.failure);
    const checks =
      failure === 'green' ? GREEN_CHECKS : fullChecks({ Lint: { bucket: failure === 'cancel' ? 'cancel' : 'fail' } });
    let runJobs: Record<string, Job[]> =
      failure === 'e3'
        ? jobsFor(E3_LINT)
        : failure === 'test-red'
          ? jobsFor({ '555': [{ id: 1, name: 'Lint', step: 'Run unit tests' }] })
          : {};
    if (failure === 'cancelled' || failure === 'cancel') {
      runJobs = { '555': [{ ...jobWithFailedStep(1, 'Lint', 'Install dependencies'), conclusion: 'cancelled' }] };
    }
    const answers = failure !== 'green' && row.next === 'green' ? [checks, GREEN_CHECKS] : [checks];
    const fake = fakeGit({
      prs: [openPr()],
      checks: answers,
      rangeFiles: row.diff === 'package' ? ['package.json', 'src/x.ts'] : ['src/x.ts'],
      runJobs,
      ...(row.attempt === 2 ? { runAttempt: { '555': 2 } } : {}),
    });
    if (row.priorRerun === true) {
      appendRecord(w.runDir, '3477', {
        issue: 3477,
        stage: 'ci',
        result: 'fail',
        head: HEAD,
        note: 'checks=fail:1 failed=Lint:fail rerun=555 why=E3',
      });
    }
    const result = runMerge(w, fake, {
      onSleep: row.developMove === 'moves' ? () => {
        fake.state.behind = true;
      } : undefined,
    });
    expect(fake.unexpected).toEqual([]);
    const merged = fake.ghCalls('pr merge').length > 0;
    return {
      exit: result.code,
      merged,
      reruns: fake.ghCalls('run rerun').length,
      stopped: stoppedOf(w, merged),
    };
  },
});

// ------------------------------------------------------------------ I2: the diff the re-run must not touch

type DiffValue = { label: string; diff: { status: number; stdout: string } | null };

const I2_NEUTRAL: DiffValue = {
  label: '対照: scripts/ と docs/ だけ',
  diff: { status: 0, stdout: 'scripts/orchestrate/merge-pr.mjs\0docs/x.md\0' },
};

const I2_GUARDED: Array<{ label: string; path: string }> = [
  { label: '直下の package.json', path: 'package.json' },
  { label: '直下の package-lock.json', path: 'package-lock.json' },
  { label: '直下の npm-shrinkwrap.json（package-lock.json より優先される）', path: 'npm-shrinkwrap.json' },
  { label: '直下の .npmrc', path: '.npmrc' },
  { label: '直下の binding.gyp（package.json を変えなくても npm ci が node-gyp を走らせる）', path: 'binding.gyp' },
  { label: '.github/ の下', path: '.github/workflows/ci-pr.yml' },
];

const I2_OPS = ['足す', '変える', '消す', '改名（前）', '改名（後）'] as const;

function diffOf(pathName: string, op: string): { status: number; stdout: string } {
  const paths =
    op === '改名（前）' ? [pathName, 'docs/moved.txt'] : op === '改名（後）' ? ['docs/moved.txt', pathName] : [pathName];
  return { status: 0, stdout: paths.map((file) => `${file}\0`).join('') };
}

const I2_NEGATIVE: DiffValue[] = [
  {
    label: '対照（陰性）: 下の階層の package.json',
    diff: { status: 0, stdout: 'docs/package.json\0' },
  },
  {
    label: '対照（陰性）: 下の階層の npm-shrinkwrap.json',
    diff: { status: 0, stdout: 'docs/npm-shrinkwrap.json\0' },
  },
  {
    label: '対照（陰性）: 下の階層の binding.gyp（例 docs/ の下）',
    diff: { status: 0, stdout: 'docs/binding.gyp\0' },
  },
];

const I2_VALUES: DiffValue[] = [
  I2_NEUTRAL,
  ...I2_GUARDED.flatMap(({ label, path: target }) =>
    I2_OPS.map((op) => ({ label: `先に赤: ${label}（${op}）`, diff: diffOf(target, op) }))
  ),
  { label: '先に赤: 差分が読めない（git の失敗）', diff: { status: 1, stdout: '' } },
  { label: '先に赤: 差分が読めない（答えがない）', diff: null },
  ...I2_NEGATIVE,
];

const NEGATIVE_REASON =
  '下の階層は npm ci に読まれない（ci-pr.yml の npm ci は working-directory が無く、workspaces も file: の依存も無い）';

defineTableTest<Outcome>({
  name: '#4974 I2: the PR diff must not touch what npm ci reads',
  axes: {
    change: {
      values: I2_VALUES,
      neutral: I2_NEUTRAL,
      label: (value) => (value as DiffValue).label,
      alike: I2_NEGATIVE.map((value) => ({ value, reason: NEGATIVE_REASON })),
    },
  },
  oracle: i2Oracle,
  run: (row: TableRow) => outcomeOf(judgeRerun(inputWith({ diff: (row.change as DiffValue).diff }))),
});

// ------------------------------------------------------------------ I3: red checks and failed jobs, 1:1

const I3_LABELS: Record<string, string> = {
  'ok-one': '対照: 赤 1 件と落ちた job 1 件が 1 対 1',
  'two-checks-one-run': '対照: 同じ run の赤 2 件と落ちた job 2 件が 1 対 1',
  'no-job-in-link': '先に赤: 赤のチェックの link に job の番号が無い',
  'no-run-in-link': '先に赤: 赤のチェックの link に run の番号が無い',
  'no-link': '先に赤: 赤のチェックに link が無い',
  'extra-failed-job': '先に赤: 読んだ落ちた job に赤のチェックに無い物が余る',
  'missing-failed-job': '先に赤: 赤のチェックの job が読んだ落ちた job に無い（不足）',
  'same-job-twice-in-checks': '先に赤: 同じ job を 2 本の赤のチェックが指す',
  'same-job-twice-in-jobs': '先に赤: 同じ job が jobs に 2 回在る',
  'continuation-page': '先に赤: total_count と受け取った数が違い続きのページが在る',
};

function i3Input(id: string) {
  const first = jobOf(1, 'Unit Tests (shard 1/12)', [{ name: 'Install dependencies' }]);
  const second = jobOf(2, 'Unit Tests (shard 2/12)', [{ name: 'Install dependencies' }]);
  const check = (jobId: number | string, name = 'Unit Tests (shard 1/12)') => ({ name, link: linkOf(RUN, jobId) });
  const answer = (jobs: Job[], totalCount = jobs.length) => ({ [RUN]: runRead(RUN, {}, jobs, totalCount) });
  switch (id) {
    case 'ok-one':
      return inputWith({ failed: [check(1)], runs: answer([first]) });
    case 'two-checks-one-run':
      return inputWith({
        failed: [check(1), check(2, 'Unit Tests (shard 2/12)')],
        runs: answer([first, second]),
      });
    case 'no-job-in-link':
      return inputWith({
        failed: [{ name: 'Lint', link: `https://github.com/Kewton/CommandMate/actions/runs/${RUN}` }],
        runs: answer([first]),
      });
    case 'no-run-in-link':
      return inputWith({
        failed: [{ name: 'Lint', link: 'https://github.com/Kewton/CommandMate/job/1' }],
        runs: answer([first]),
      });
    case 'no-link':
      return inputWith({ failed: [{ name: 'Lint', link: null }], runs: answer([first]) });
    case 'extra-failed-job':
      return inputWith({ failed: [check(1)], runs: answer([first, second]) });
    case 'missing-failed-job':
      return inputWith({
        failed: [check(1), check(2, 'Unit Tests (shard 2/12)')],
        runs: answer([first], 1),
      });
    case 'same-job-twice-in-checks':
      return inputWith({
        failed: [check(1, 'Unit Tests (shard 1/12)'), check(1, 'Unit Tests (shard 2/12)')],
        runs: answer([first]),
      });
    case 'same-job-twice-in-jobs':
      return inputWith({ failed: [check(1)], runs: answer([first, { ...first }], 2) });
    case 'continuation-page':
      return inputWith({ failed: [check(1)], runs: answer([first], 2) });
    default:
      throw new Error(`unknown I3 case: ${id}`);
  }
}

defineTableTest<Outcome>({
  name: '#4974 I3: every red check names a run and a job once, 1:1 with the failed jobs read',
  axes: {
    link: {
      values: Object.keys(I3_LABELS),
      neutral: 'ok-one',
      label: (value) => I3_LABELS[String(value)],
      alike: [
        {
          value: 'two-checks-one-run',
          reason: '対照: 赤 2 件と落ちた job 2 件が 1 対 1 で合う（答えは同じ）',
        },
      ],
    },
  },
  oracle: i3Oracle,
  run: (row: TableRow) => outcomeOf(judgeRerun(i3Input(String(row.link)))),
});

// ------------------------------------------------------------------ I4: every run involved

const I4_LABELS: Record<string, string> = {
  'one-ok': '対照: run 1 本が 5 条件とも合う',
  'two-runs-ok': '対照: run 2 本とも 5 条件に合う',
  'status-in-progress': '先に赤: run の status が completed でない',
  'head-wrong': '先に赤: run の head_sha が待っている HEAD と違う',
  'path-other': '先に赤: run の path が ci-pr.yml でない',
  'event-push': '先に赤: run の event が pull_request でない',
  'attempt-2': '先に赤: run の run_attempt が 2',
  'two-runs-second-attempt-2': '先に赤: run 2 本のうち 2 本目だけ run_attempt が 2',
};

function i4Input(id: string) {
  const first = jobOf(1, 'Unit Tests (shard 1/12)', [{ name: 'Install dependencies' }]);
  const second = jobOf(2, 'Unit Tests (shard 2/12)', [{ name: 'Install dependencies' }]);
  const one = (metaOverrides: Record<string, unknown>) => ({
    failed: [{ name: first.name, link: linkOf(RUN, first.id) }],
    runs: { [RUN]: runRead(RUN, metaOverrides, [first]) },
  });
  const two = (secondMeta: Record<string, unknown>) => ({
    failed: [
      { name: first.name, link: linkOf('555', first.id) },
      { name: second.name, link: linkOf('777', second.id) },
    ],
    runs: {
      '555': runRead('555', {}, [first]),
      '777': runRead('777', secondMeta, [second]),
    },
  });
  switch (id) {
    case 'one-ok':
      return inputWith();
    case 'two-runs-ok':
      return inputWith(two({}));
    case 'status-in-progress':
      return inputWith(one({ status: 'in_progress' }));
    case 'head-wrong':
      return inputWith(one({ head_sha: 'b'.repeat(40) }));
    case 'path-other':
      return inputWith(one({ path: '.github/workflows/other.yml' }));
    case 'event-push':
      return inputWith(one({ event: 'push' }));
    case 'attempt-2':
      return inputWith(one({ run_attempt: 2 }));
    case 'two-runs-second-attempt-2':
      return inputWith(two({ run_attempt: 2 }));
    default:
      throw new Error(`unknown I4 case: ${id}`);
  }
}

defineTableTest<Outcome>({
  name: '#4974 I4: every run involved is completed, at the head, ci-pr.yml, pull_request and attempt 1',
  axes: {
    runs: {
      values: Object.keys(I4_LABELS),
      neutral: 'one-ok',
      label: (value) => I4_LABELS[String(value)],
    },
  },
  oracle: i4Oracle,
  run: (row: TableRow) => outcomeOf(judgeRerun(i4Input(String(row.runs)))),
});

// ------------------------------------------------------------------ I5: failed jobs and their red steps

const I5_LABELS: Record<string, string> = {
  'ok-e1': '対照: E1 Set up job',
  'ok-e2-checkout': '対照: E2 Checkout',
  'ok-e2-setup-node': '対照: E2 Setup Node.js',
  'ok-e3-install': '対照: E3 Install dependencies',
  'ok-e1-and-e3': '対照: E1 と E3 の job が混在（全部 E1〜E3）',
  'test-red': '先に赤: 試験の赤（Run unit tests）',
  'test-e2e-red': '先に赤: 試験の赤（Run E2E tests）',
  'cancelled-job': '先に赤: job の conclusion が cancelled',
  'unknown-job-word': '先に赤: job の conclusion が知らない字',
  'no-red-step': '先に赤: failure の job に赤の段が無い',
  'two-red-steps': '先に赤: 赤の段が 2 つ',
  'unknown-step-word': '先に赤: 段の conclusion が failure でない知らない字',
  'e3-plus-test-red-job': '先に赤: E3 の job と試験の赤の job が混在',
  'playwright-install': '先に赤: Install Playwright browser の赤',
  'security-audit-body': '先に赤: Security Audit の本体の赤',
  'summary-only-failed': '先に赤: まとめの job だけが Require every shard to pass で赤（対応する shard の落ちた物なし）',
  'summary-unit-with-e3-shard': '対照: Unit Tests のまとめ + 対応する shard が E3',
  'summary-unit-with-e2-shard': '対照: Unit Tests のまとめ + 対応する shard が E2',
  'summary-e2e-with-e3-shard': '対照: E2E Tests のまとめ + 対応する shard が E3',
  'summary-wrong-group': '先に赤: まとめと別の組の shard（E2E の shard だけ）',
  'summary-shard-test-red': '先に赤: まとめ + 対応する shard が試験の赤',
  'summary-step-other': '先に赤: まとめの job の赤の段が Require every shard to pass でない',
  'two-runs-e3-and-e2': '対照: run 2 本が E3 と E2',
};

function i5Input(id: string) {
  const fromJobs = (jobs: Job[]) => {
    const failed = jobs.map((item) => ({ name: item.name, link: linkOf(RUN, item.id) }));
    return inputWith({ failed, runs: { [RUN]: runRead(RUN, {}, jobs) } });
  };
  const one = (name: string, red: Array<{ name: string; conclusion?: string }>, conclusion = 'failure') =>
    fromJobs([jobOf(1, name, red, conclusion)]);
  switch (id) {
    case 'ok-e1':
      return one('Lint', [{ name: 'Set up job' }]);
    case 'ok-e2-checkout':
      return one('Lint', [{ name: 'Checkout' }]);
    case 'ok-e2-setup-node':
      return one('Lint', [{ name: 'Setup Node.js' }]);
    case 'ok-e3-install':
      return one('Lint', [{ name: 'Install dependencies' }]);
    case 'ok-e1-and-e3':
      return fromJobs([
        jobOf(1, 'Lint', [{ name: 'Set up job' }]),
        jobOf(2, 'Build', [{ name: 'Install dependencies' }]),
      ]);
    case 'test-red':
      return one('Unit Tests (shard 1/12)', [{ name: 'Run unit tests' }]);
    case 'test-e2e-red':
      return one('E2E Tests (shard 1/3)', [{ name: 'Run E2E tests' }]);
    case 'cancelled-job':
      return one('Lint', [{ name: 'Install dependencies', conclusion: 'cancelled' }], 'cancelled');
    case 'unknown-job-word':
      return one('Lint', [{ name: 'Install dependencies' }], 'weird');
    case 'no-red-step':
      return fromJobs([jobOf(1, 'Lint', [], 'failure')]);
    case 'two-red-steps':
      return one('Lint', [{ name: 'Install dependencies' }, { name: 'Run unit tests' }]);
    case 'unknown-step-word':
      return one('Lint', [{ name: 'Install dependencies', conclusion: 'mystery' }]);
    case 'e3-plus-test-red-job':
      return fromJobs([
        jobOf(1, 'Lint', [{ name: 'Install dependencies' }]),
        jobOf(2, 'Unit Tests (shard 1/12)', [{ name: 'Run unit tests' }]),
      ]);
    case 'playwright-install':
      return one('E2E Tests (shard 1/3)', [{ name: 'Install Playwright browser' }]);
    case 'security-audit-body':
      return one('Security Audit', [{ name: 'Run security audit' }]);
    case 'summary-only-failed':
      return fromJobs([jobOf(1, 'Unit Tests', [{ name: 'Require every shard to pass' }])]);
    case 'summary-unit-with-e3-shard':
      return fromJobs([
        jobOf(1, 'Unit Tests', [{ name: 'Require every shard to pass' }]),
        jobOf(2, 'Unit Tests (shard 1/12)', [{ name: 'Install dependencies' }]),
      ]);
    case 'summary-unit-with-e2-shard':
      return fromJobs([
        jobOf(1, 'Unit Tests', [{ name: 'Require every shard to pass' }]),
        jobOf(2, 'Unit Tests (shard 1/12)', [{ name: 'Setup Node.js' }]),
      ]);
    case 'summary-e2e-with-e3-shard':
      return fromJobs([
        jobOf(1, 'E2E Tests', [{ name: 'Require every shard to pass' }]),
        jobOf(2, 'E2E Tests (shard 1/3)', [{ name: 'Install dependencies' }]),
      ]);
    case 'summary-wrong-group':
      return fromJobs([
        jobOf(1, 'Unit Tests', [{ name: 'Require every shard to pass' }]),
        jobOf(2, 'E2E Tests (shard 1/3)', [{ name: 'Install dependencies' }]),
      ]);
    case 'summary-shard-test-red':
      return fromJobs([
        jobOf(1, 'Unit Tests', [{ name: 'Require every shard to pass' }]),
        jobOf(2, 'Unit Tests (shard 1/12)', [{ name: 'Run unit tests' }]),
      ]);
    case 'summary-step-other':
      return one('Unit Tests', [{ name: 'Run unit tests' }]);
    case 'two-runs-e3-and-e2': {
      const a = jobOf(1, 'Build', [{ name: 'Install dependencies' }]);
      const b = jobOf(2, 'Lint', [{ name: 'Setup Node.js' }]);
      return inputWith({
        failed: [
          { name: a.name, link: linkOf('555', a.id) },
          { name: b.name, link: linkOf('777', b.id) },
        ],
        runs: { '555': runRead('555', {}, [a]), '777': runRead('777', {}, [b]) },
      });
    }
    default:
      throw new Error(`unknown I5 case: ${id}`);
  }
}

defineTableTest<Outcome>({
  name: '#4974 I5: every failed job is a failure at one red step named E1, E2 or E3',
  axes: {
    job: {
      values: Object.keys(I5_LABELS),
      neutral: 'ok-e1',
      label: (value) => I5_LABELS[String(value)],
    },
  },
  oracle: i5Oracle,
  run: (row: TableRow) => outcomeOf(judgeRerun(i5Input(String(row.job)))),
});

// ------------------------------------------------------------------ I6: the summary jobs and their own shards

const I6_LABELS: Record<string, string> = {
  'unit-e3': '対照: Unit Tests × shard E3',
  'unit-two-e3-shards': '対照: Unit Tests × shard E3 が 2 本',
  'e2e-e3': '対照: E2E Tests × shard E3',
  'unit-test-red': '先に赤: Unit Tests × shard が試験の赤',
  'unit-none': '先に赤: Unit Tests × 落ちた shard なし',
  'unit-wrong-group': '先に赤: Unit Tests × 別の組（E2E）の shard だけ',
  'unit-two-red-mix': '先に赤: Unit Tests × shard 1 本は E3・1 本は試験の赤',
  'e2e-test-red': '先に赤: E2E Tests × shard が試験の赤',
  'e2e-none': '先に赤: E2E Tests × 落ちた shard なし',
  'e2e-wrong-group': '先に赤: E2E Tests × 別の組（Unit）の shard だけ',
};

type Group = 'Unit Tests' | 'E2E Tests';

function i6Input(id: string) {
  const group: Group = id.startsWith('unit') ? 'Unit Tests' : 'E2E Tests';
  const other: Group = group === 'Unit Tests' ? 'E2E Tests' : 'Unit Tests';
  const kind = id.replace(/^(unit|e2e)-/, '');
  const shardName = (g: Group, n: number) => (g === 'Unit Tests' ? `Unit Tests (shard ${n}/12)` : `E2E Tests (shard ${n}/3)`);
  const redStep = (g: Group) => (g === 'Unit Tests' ? 'Run unit tests' : 'Run E2E tests');
  const e3 = () => [{ name: 'Install dependencies' }];
  const summary = jobOf(1, group, [{ name: 'Require every shard to pass' }]);
  let jobs: Job[];
  switch (kind) {
    case 'e3':
      jobs = [summary, jobOf(2, shardName(group, 1), e3())];
      break;
    case 'test-red':
      jobs = [summary, jobOf(2, shardName(group, 1), [{ name: redStep(group) }])];
      break;
    case 'none':
      jobs = [summary];
      break;
    case 'wrong-group':
      jobs = [summary, jobOf(2, shardName(other, 1), e3())];
      break;
    case 'two-e3-shards':
      jobs = [
        summary,
        jobOf(2, shardName(group, 1), e3()),
        jobOf(3, shardName(group, 2), e3()),
      ];
      break;
    case 'two-red-mix':
      jobs = [
        summary,
        jobOf(2, shardName(group, 1), e3()),
        jobOf(3, shardName(group, 2), [{ name: redStep(group) }]),
      ];
      break;
    default:
      throw new Error(`unknown I6 case: ${id}`);
  }
  const failed = jobs.map((item) => ({ name: item.name, link: linkOf(RUN, item.id) }));
  return inputWith({ failed, runs: { [RUN]: runRead(RUN, {}, jobs) } });
}

defineTableTest<Outcome>({
  name: '#4974 I6: a failed summary job is left out only for Require every shard to pass with its own failed shards',
  axes: {
    summary: {
      values: Object.keys(I6_LABELS),
      neutral: 'unit-e3',
      label: (value) => I6_LABELS[String(value)],
      alike: [
        {
          value: 'unit-two-e3-shards',
          reason: '対照: 対応する shard が 1 つ以上なら数える（件数は答えを変えない）',
        },
        {
          value: 'e2e-e3',
          reason: '対照: E2E Tests の組も Unit Tests と同じ規則（組の名前は答えを変えない）',
        },
      ],
    },
  },
  oracle: i6Oracle,
  run: (row: TableRow) => outcomeOf(judgeRerun(i6Input(String(row.summary)))),
});

// ------------------------------------------------------------------ I9 (judgement's part): unreadable / not JSON / other shape

const I9_LABELS: Record<string, string> = {
  ok: '対照: 両方の API が正常な JSON で形も合う',
  'run-http-504': '先に赤: run API が HTTP 504 のまま',
  'run-not-json': '先に赤: run API が JSON でない',
  'run-json-array': '先に赤: run API が配列（形が違う）',
  'run-json-null': '先に赤: run API が null（形が違う）',
  'run-missing-field': '先に赤: run API に field が無い',
  'run-wrong-type': '先に赤: run API の run_attempt が文字列',
  'jobs-http-504': '先に赤: jobs API が HTTP 504 のまま',
  'jobs-not-json': '先に赤: jobs API が JSON でない',
  'jobs-json-array': '先に赤: jobs API が配列（形が違う）',
  'jobs-total-missing': '先に赤: jobs API に total_count が無い',
  'jobs-total-string': '先に赤: jobs API の total_count が文字列',
  'jobs-not-array': '先に赤: jobs API の jobs が配列でない',
  'job-missing-steps': '先に赤: job に steps が無い',
  'step-missing-name': '先に赤: step に name が無い',
};

function i9Input(id: string) {
  const job = E3_JOB();
  const withRunInfo = (info: Raw) =>
    inputWith({ runs: { [RUN]: { info, jobs: raw({ total_count: 1, jobs: [job] }) } } });
  const withJobs = (jobsRead: Raw) =>
    inputWith({ runs: { [RUN]: { info: raw(metaOf()), jobs: jobsRead } } });
  switch (id) {
    case 'ok':
      return inputWith();
    case 'run-http-504':
      return withRunInfo({ status: 1, stdout: '', stderr: 'gh: HTTP 504 Gateway Timeout' });
    case 'run-not-json':
      return withRunInfo({ status: 0, stdout: '<html>bad gateway</html>', stderr: '' });
    case 'run-json-array':
      return withRunInfo(raw([]));
    case 'run-json-null':
      return withRunInfo(raw(null));
    case 'run-missing-field': {
      const meta = { ...metaOf() } as Record<string, unknown>;
      delete meta.event;
      return withRunInfo(raw(meta));
    }
    case 'run-wrong-type':
      return withRunInfo(raw({ ...metaOf(), run_attempt: '1' }));
    case 'jobs-http-504':
      return withJobs({ status: 1, stdout: '', stderr: 'gh: HTTP 504 Gateway Timeout' });
    case 'jobs-not-json':
      return withJobs({ status: 0, stdout: 'not json', stderr: '' });
    case 'jobs-json-array':
      return withJobs(raw([]));
    case 'jobs-total-missing':
      return withJobs(raw({ jobs: [job] }));
    case 'jobs-total-string':
      return withJobs(raw({ total_count: '1', jobs: [job] }));
    case 'jobs-not-array':
      return withJobs(raw({ total_count: 1, jobs: {} }));
    case 'job-missing-steps':
      return withJobs(raw({ total_count: 1, jobs: [{ id: 1, name: 'Lint', conclusion: 'failure' }] }));
    case 'step-missing-name':
      return withJobs(
        raw({ total_count: 1, jobs: [{ id: 1, name: 'Lint', conclusion: 'failure', steps: [{ conclusion: 'failure' }] }] })
      );
    default:
      throw new Error(`unknown I9 case: ${id}`);
  }
}

defineTableTest<Outcome>({
  name: '#4974 I9 (judgement): unreadable, not JSON and other shapes stop the re-run',
  axes: {
    read: {
      values: Object.keys(I9_LABELS),
      neutral: 'ok',
      label: (value) => I9_LABELS[String(value)],
    },
  },
  oracle: i9Oracle,
  run: (row: TableRow) => outcomeOf(judgeRerun(i9Input(String(row.read)))),
});

// ------------------------------------------------------------------ I2 (main), I7-I10: through the real main and the fake GitHub

function lastCiNote(w: World): string {
  const notes = readRecords(w.runDir, '3477')
    .records.filter((r: { stage: string }) => r.stage === 'ci')
    .map((r: { note?: string }) => r.note ?? '');
  return notes.at(-1) ?? '';
}

function lastCiOkNote(w: World): string {
  const ok = readRecords(w.runDir, '3477').records.filter(
    (r: { stage: string; result: string }) => r.stage === 'ci' && r.result === 'ok'
  );
  return (ok.at(-1) as { note?: string } | undefined)?.note ?? '';
}

describe('#4974 I2 (main): the diff read pins --no-renames, -z and the waited SHA', () => {
  it('先に赤: main reads git diff --no-renames --name-only -z origin/develop...<head>', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } })],
      runJobs: jobsFor(E3_LINT),
    });
    runMerge(w, fake);
    const diffs = fake.gitCalls('diff').filter((c) => c.args.includes('-z') && c.args.includes('--name-only'));
    expect(diffs).toHaveLength(1);
    expect(diffs[0].args).toEqual(['-C', w.worktree, 'diff', '--no-renames', '--name-only', '-z', `origin/develop...${HEAD}`]);
  });
});

describe('#4974 I2 (main): real git rename and deletion of package.json stop as diff:guarded', () => {
  it('先に赤: git diff --no-renames lists the old path on a rename and the path on a deletion', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-rerun-rename-4974-'));
    dirs.push(repo);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    env.GIT_CONFIG_GLOBAL = '/dev/null';
    env.GIT_CONFIG_NOSYSTEM = '1';
    const runGit = (args: string[]) => {
      const out = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], {
        cwd: repo,
        encoding: 'utf8',
        env,
      });
      return { status: out.status ?? 1, stdout: String(out.stdout ?? ''), stderr: String(out.stderr ?? '') };
    };
    const git = (args: string[]): string => {
      const out = runGit(args);
      if (out.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${out.stderr}`);
      return out.stdout;
    };

    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"fixture"}\n');
    git(['add', 'package.json']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']).trim();

    git(['checkout', '-q', '-b', 'renamed']);
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    git(['mv', 'package.json', 'docs/moved.json']);
    git(['commit', '-q', '-m', 'rename to docs/moved.json']);
    const renamed = git(['rev-parse', 'HEAD']).trim();

    git(['checkout', '-q', '-b', 'deleted', base]);
    fs.rmSync(path.join(repo, 'package.json'));
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'delete package.json']);
    const deleted = git(['rev-parse', 'HEAD']).trim();

    const renameDiff = runGit(['diff', '--no-renames', '--name-only', '-z', `${base}...${renamed}`]);
    const deleteDiff = runGit(['diff', '--no-renames', '--name-only', '-z', `${base}...${deleted}`]);
    expect(renameDiff.status).toBe(0);
    expect(deleteDiff.status).toBe(0);
    expect(judgeRerun({ head: renamed, diff: renameDiff, failed: [], runs: {} })).toEqual({
      send: false,
      condition: 'diff',
      reason: 'guarded',
      paths: ['package.json'],
    });
    expect(judgeRerun({ head: deleted, diff: deleteDiff, failed: [], runs: {} })).toEqual({
      send: false,
      condition: 'diff',
      reason: 'guarded',
      paths: ['package.json'],
    });

    const detected = runGit(['diff', '-M', '--name-only', '-z', `${base}...${renamed}`]);
    expect(detected.status).toBe(0);
    expect(detected.stdout.split('\0')).toContain('docs/moved.json');
    expect(detected.stdout.split('\0')).not.toContain('package.json');
  });
});

describe('#4974 I7: all runs are judged before sending, and the attempt is read again right before sending', () => {
  it('先に赤: two runs, the second one not allowed — nothing is sent', () => {
    const w = world();
    const checks = fullChecks({
      Lint: { bucket: 'fail' },
      'Integration Tests': { bucket: 'fail', link: OTHER_RUN_LINK },
    });
    const fake = fakeGit({
      prs: [openPr()],
      checks: [checks, GREEN_CHECKS],
      runJobs: {
        '555': [jobWithFailedStep(1, 'Lint', 'Install dependencies')],
        '777': [jobWithFailedStep(2, 'Integration Tests', 'Run integration tests')],
      },
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(fake.ghCalls('api')).toHaveLength(4);
    expect(r.err).toContain('no-rerun=stage:step-name');
    expect(lastCiNote(w)).toContain('no-rerun=stage:step-name');
    expect(r.err).toContain('a red of the code is fixed, not re-run');
    expect(fake.unexpected).toEqual([]);
  });

  it('先に赤: the attempt moves to 2 after the judgement and before sending — nothing is sent', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
      runJobs: jobsFor(E3_LINT),
    });
    let moved = false;
    const run: RunFn = (command, args, opts) => {
      const out = fake.run(command, args, opts);
      if (!moved && command === 'gh' && args[0] === 'api' && String(args[1]).includes('/attempts/1/jobs')) {
        moved = true;
        fake.state.runAttempt['555'] = 2;
      }
      return out;
    };
    const r = runMerge(w, fake, { run });
    expect(moved).toBe(true);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('no-rerun=attempt:2');
    expect(lastCiNote(w)).toContain('no-rerun=attempt:2');
    expect(r.err).toContain('Lint(Install dependencies:failure)');
    expect(fake.unexpected).toEqual([]);
  });

  it('先に赤: after already running is refused, the next look sees a test failure — no extra send, exit 1', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [
        fullChecks({ Lint: { bucket: 'fail' } }),
        fullChecks({ Lint: { bucket: 'fail' } }),
        GREEN_CHECKS,
      ],
      runJobs: jobsFor(E3_LINT),
      rerunFailures: ['run 555 cannot be rerun; This workflow is already running'],
    });
    const r = runMerge(w, fake, {
      onSleep: () => {
        fake.state.runJobs = jobsFor({ '555': [{ id: 1, name: 'Lint', step: 'Run unit tests' }] });
      },
    });
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(1);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('no-rerun=stage:step-name');
    expect(lastCiNote(w)).toContain('no-rerun=stage:step-name');
    expect(r.err).toContain('a red of the code is fixed, not re-run');
    expect(readRecords(w.runDir, '3477').records.some((r: { note?: string }) => /(^| )rerun=/.test(r.note ?? ''))).toBe(false);
    expect(fake.unexpected).toEqual([]);
  });
});

describe('#4974 I8: after a re-run was sent, another execution on the same HEAD sends nothing', () => {
  it('対照: second execution reads no run and sends no re-run', () => {
    const w = world();
    const first = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } })],
      runJobs: jobsFor(E3_LINT),
    });
    expect(runMerge(w, first).code).toBe(1);
    expect(first.ghCalls('run rerun')).toHaveLength(1);
    const second = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
      runJobs: jobsFor(E3_LINT),
    });
    const r = runMerge(w, second);
    expect(r.code).toBe(1);
    expect(second.ghCalls('run rerun')).toHaveLength(0);
    expect(second.ghCalls('api')).toHaveLength(0);
    expect(second.ghCalls('pr merge')).toHaveLength(0);
    expect(second.ghCalls('pr checks')).toHaveLength(1);
    const afterRerun = readRecords(w.runDir, '3477').records.filter(
      (record: { stage: string; note?: string }) =>
        record.stage === 'ci' && /(^| )after-rerun( |$)/.test(record.note ?? '')
    );
    expect(afterRerun).toHaveLength(2);
    expect(first.unexpected).toEqual([]);
    expect(second.unexpected).toEqual([]);
  });
});

describe('#4974 I7 (added) / fix 2: first of two runs is sent, the second stops', () => {
  it('先に赤: first of two E3 runs is sent, the second attempt moves to 2 before sending — only 555 is sent and recorded, exit 1, no merge, and a later execution sends nothing', () => {
    const w = world();
    const checks = fullChecks({
      Lint: { bucket: 'fail' },
      'Integration Tests': { bucket: 'fail', link: OTHER_RUN_LINK },
    });
    const jobs = {
      '555': [jobWithFailedStep(1, 'Lint', 'Install dependencies')],
      '777': [jobWithFailedStep(2, 'Integration Tests', 'Install dependencies')],
    };
    const fake = fakeGit({ prs: [openPr()], checks: [checks, GREEN_CHECKS], runJobs: jobs });
    const run: RunFn = (command, args, opts) => {
      if (command === 'gh' && args[0] === 'run' && args[1] === 'view' && args[2] === '777') {
        return { status: 0, stdout: JSON.stringify({ status: 'completed', attempt: 2 }), stderr: '' };
      }
      return fake.run(command, args, opts);
    };
    const r = runMerge(w, fake, { run });
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(1);
    expect(fake.ghCalls('run rerun')[0].args[2]).toBe('555');
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('sent rerun=555; failed jobs: Lint(Install dependencies:failure)');
    const rerun = readRecords(w.runDir, '3477').records.filter(
      (record: { stage: string; note?: string }) => record.stage === 'ci' && /(^| )rerun=/.test(record.note ?? '')
    );
    expect(rerun).toHaveLength(1);
    expect(rerun[0].note).toContain('rerun=555 why=E3');
    const second = fakeGit({ prs: [openPr()], checks: [checks, GREEN_CHECKS], runJobs: jobs });
    const later = runMerge(w, second);
    expect(later.code).toBe(1);
    expect(second.ghCalls('run rerun')).toHaveLength(0);
    expect(second.ghCalls('api')).toHaveLength(0);
    expect(lastCiNote(w)).toContain('after-rerun');
    expect(fake.unexpected).toEqual([]);
    expect(second.unexpected).toEqual([]);
  });

  it('対照: first of two E3 runs is sent, the second send fails with 403 — 555 is recorded, exit 1, no merge, and a later execution with only 777 red sends nothing', () => {
    const w = world();
    const checks = fullChecks({
      Lint: { bucket: 'fail' },
      'Integration Tests': { bucket: 'fail', link: OTHER_RUN_LINK },
    });
    const jobs = {
      '555': [jobWithFailedStep(1, 'Lint', 'Install dependencies')],
      '777': [jobWithFailedStep(2, 'Integration Tests', 'Install dependencies')],
    };
    const fake = fakeGit({ prs: [openPr()], checks: [checks, GREEN_CHECKS], runJobs: jobs });
    let sends777 = 0;
    const run: RunFn = (command, args, opts) => {
      if (command === 'gh' && args[0] === 'run' && args[1] === 'rerun' && args[2] === '777') {
        sends777 += 1;
        return { status: 1, stdout: '', stderr: 'HTTP 403: Resource not accessible' };
      }
      return fake.run(command, args, opts);
    };
    const r = runMerge(w, fake, { run });
    expect(sends777).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(1);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('gh run rerun 777 failed: HTTP 403');
    const rerun = readRecords(w.runDir, '3477').records.filter(
      (record: { stage: string; note?: string }) => record.stage === 'ci' && /(^| )rerun=/.test(record.note ?? '')
    );
    expect(rerun).toHaveLength(1);
    expect(rerun[0].note).toContain('rerun=555 why=E3');

    const second = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ 'Integration Tests': { bucket: 'fail', link: OTHER_RUN_LINK } }), GREEN_CHECKS],
      runJobs: { '777': [jobWithFailedStep(2, 'Integration Tests', 'Install dependencies')] },
    });
    const later = runMerge(w, second);
    expect(later.code).toBe(1);
    expect(second.ghCalls('run rerun')).toHaveLength(0);
    expect(second.ghCalls('api')).toHaveLength(0);
    expect(second.ghCalls('pr merge')).toHaveLength(0);
    expect(lastCiNote(w)).toContain('after-rerun');
    expect(fake.unexpected).toEqual([]);
    expect(second.unexpected).toEqual([]);
  });

  it('対照: first of two E3 runs is sent, the second is refused already running, then the PR head moves — no "not re-run", one rerun=555 record', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [
        fullChecks({
          Lint: { bucket: 'fail' },
          'Integration Tests': { bucket: 'fail', link: OTHER_RUN_LINK },
        }),
        GREEN_CHECKS,
      ],
      runJobs: {
        '555': [jobWithFailedStep(1, 'Lint', 'Install dependencies')],
        '777': [jobWithFailedStep(2, 'Integration Tests', 'Install dependencies')],
      },
    });
    let refusals = 0;
    const run: RunFn = (command, args, opts) => {
      if (command === 'gh' && args.slice(0, 2).join(' ') === 'run rerun' && args[2] === '777') {
        refusals += 1;
        return { status: 1, stdout: '', stderr: 'run 777 cannot be rerun; This workflow is already running' };
      }
      return fake.run(command, args, opts);
    };
    const r = runMerge(w, fake, {
      run,
      onSleep: () => {
        fake.state.prs[0].headRefOid = 'e'.repeat(40);
      },
    });
    expect(refusals).toBe(1);
    expect(r.err).not.toContain('not re-run');
    const rerun = readRecords(w.runDir, '3477').records.filter(
      (record: { stage: string; note?: string }) => record.stage === 'ci' && /(^| )rerun=/.test(record.note ?? '')
    );
    expect(rerun).toHaveLength(1);
    expect(rerun[0].note).toContain('rerun=555 why=E3');
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.code).toBe(124);
    expect(fake.unexpected).toEqual([]);
  });
});

describe('#4974 I7 (main): stopped messages show the failed jobs and steps', () => {
  it('先に赤: diff:guarded names the failed job and step, without the manual re-run warning', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
      rangeFiles: ['package.json'],
      runJobs: jobsFor(E3_LINT),
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('no-rerun=diff:guarded');
    expect(r.err).toContain('failed jobs: Lint(Install dependencies:failure)');
    expect(r.err).not.toContain('a red of the code is fixed, not re-run');
    expect(fake.unexpected).toEqual([]);
  });

  it('先に赤: run:attempt names the failed job and step and run=555', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
      runJobs: jobsFor(E3_LINT),
      runAttempt: { '555': 2 },
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('no-rerun=run:attempt');
    expect(r.err).toContain('failed jobs of attempt 1 (the red now may differ): Lint(Install dependencies:failure)');
    expect(r.err).toContain('run=555');
    expect(fake.unexpected).toEqual([]);
  });

  it('先に赤: run:attempt with another red at attempt 1 says the names are of attempt 1', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
      runJobs: jobsFor({
        '555': [
          { id: 1, name: 'Lint', step: 'Install dependencies' },
          { id: 2, name: 'Integration Tests', step: 'Install dependencies' },
        ],
      }),
      runAttempt: { '555': 2 },
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(fake.unexpected).toEqual([]);
    expect(r.err).toContain('no-rerun=run:attempt');
    expect(r.err).toContain(
      'failed jobs of attempt 1 (the red now may differ): Lint(Install dependencies:failure); Integration Tests(Install dependencies:failure)'
    );
  });

  it('先に赤: a red check without a run id stops with no-rerun=checks:link, no send, exit 1', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [
        fullChecks({
          Lint: { bucket: 'fail', link: 'https://github.com/Kewton/CommandMate/actions/runs/no-number/job/1' },
        }),
        GREEN_CHECKS,
      ],
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('no-rerun=checks:link');
    expect(lastCiNote(w)).toContain('no-rerun=checks:link');
    expect(fake.unexpected).toEqual([]);
  });

  it('先に赤: a rerun answered 504 whose confirmation read is also 5xx says it could not read whether it went through', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
      runJobs: jobsFor(E3_LINT),
    });
    let sends = 0;
    let views = 0;
    const run: RunFn = (command, args, opts) => {
      if (command === 'gh' && args[0] === 'run' && args[1] === 'view' && args[2] === '555') {
        views += 1;
        if (views > 1) return { status: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
      }
      if (command === 'gh' && args[0] === 'run' && args[1] === 'rerun' && args[2] === '555') {
        sends += 1;
        return { status: 1, stdout: '', stderr: 'HTTP 504: Gateway Timeout' };
      }
      return fake.run(command, args, opts);
    };
    const r = runMerge(w, fake, { run });
    expect(r.code).toBe(1);
    expect(sends).toBe(1);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('could not read whether it went through');
    expect(r.err).not.toContain('it did not go through');
    expect(fake.unexpected).toEqual([]);
  });

  it('先に赤: stage:job-conclusion lists every failed job', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [
        fullChecks({
          Lint: { bucket: 'fail', link: linkOf(RUN, 1) },
          'Integration Tests': { bucket: 'fail', link: linkOf(RUN, 2) },
        }),
        GREEN_CHECKS,
      ],
      runJobs: {
        '555': [
          jobWithFailedStep(1, 'Lint', 'Install dependencies'),
          { ...jobWithFailedStep(2, 'Integration Tests', 'Install dependencies'), conclusion: 'cancelled' },
        ],
      },
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(fake.unexpected).toEqual([]);
    expect(r.err).toContain('no-rerun=stage:job-conclusion');
    expect(r.err).toContain(
      'failed jobs: Lint(Install dependencies:failure); Integration Tests(Install dependencies:failure)'
    );
  });
});

describe('#4974 I13: no added gh/git read after the last base check on the way to a merge', () => {
  it('先に赤: a green merge reads run view before the last merge-base --is-ancestor, and has no run view / api / diff after it', () => {
    const w = world();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN_CHECKS] });
    const r = runMerge(w, fake);
    expect(r.code).toBe(0);
    const calls = fake.calls;
    const lastBase = calls
      .map((call, i) => ({ call, i }))
      .filter(({ call }) => call.command === 'git' && call.args.includes('merge-base') && call.args.includes('--is-ancestor'))
      .at(-1)?.i;
    expect(lastBase).toBeDefined();
    expect(
      calls.slice(0, lastBase).some((call) => call.command === 'gh' && call.args[0] === 'run' && call.args[1] === 'view')
    ).toBe(true);
    const after = calls.slice((lastBase as number) + 1);
    const added = after.filter(
      (call) =>
        (call.command === 'gh' && ((call.args[0] === 'run' && call.args[1] === 'view') || call.args[0] === 'api')) ||
        (call.command === 'git' && call.args.includes('diff') && call.args.includes('--name-only') && call.args.includes('-z'))
    );
    expect(added).toEqual([]);
    expect(after.some((call) => call.command === 'gh' && call.args[0] === 'pr' && call.args[1] === 'merge')).toBe(true);
  });

  it('先に赤: a green look whose run view stays 5xx moves develop during the retry wait — exit 4 and no merge', () => {
    const w = world();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN_CHECKS] });
    let views = 0;
    const run: RunFn = (command, args, opts) => {
      if (command === 'gh' && args[0] === 'run' && args[1] === 'view') {
        views += 1;
        return { status: 1, stdout: '', stderr: 'HTTP 504: Gateway Timeout' };
      }
      return fake.run(command, args, opts);
    };
    const r = runMerge(w, fake, {
      run,
      onSleep: () => {
        fake.state.behind = true;
      },
    });
    expect(views).toBe(4);
    expect(r.code).toBe(4);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(r.err).toContain('moved during the CI wait');
  });
});

type I9MainCase = { id: string; expected: string; makeRun: (fake: Fake) => RunFn };

const I9_MAIN_CASES: I9MainCase[] = [
  {
    id: 'git diff fails with non-zero',
    expected: 'diff:unreadable',
    makeRun: (fake) => (command, args, opts) =>
      command === 'git' && args.includes('diff') && args.includes('--name-only') && args.includes('-z')
        ? { status: 1, stdout: '', stderr: 'fatal: bad revision' }
        : fake.run(command, args, opts),
  },
  {
    id: 'git diff throws (unexpected git is caught)',
    expected: 'diff:unreadable',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'git' && args.includes('diff') && args.includes('--name-only') && args.includes('-z')) {
        throw new Error(`unexpected git ${args.join(' ')}`);
      }
      return fake.run(command, args, opts);
    },
  },
  {
    id: 'run API stays 5xx',
    expected: 'run:unreadable',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'gh' && args[0] === 'api' && /\/actions\/runs\/\d+$/.test(String(args[1]))) {
        return { status: 1, stdout: '', stderr: 'HTTP 504: Gateway Timeout' };
      }
      return fake.run(command, args, opts);
    },
  },
  {
    id: 'run API is not JSON',
    expected: 'run:unreadable',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'gh' && args[0] === 'api' && /\/actions\/runs\/\d+$/.test(String(args[1]))) {
        return { status: 0, stdout: '<html>502 Bad Gateway</html>', stderr: '' };
      }
      return fake.run(command, args, opts);
    },
  },
  {
    id: 'run API throws (unexpected gh is caught)',
    expected: 'run:unreadable',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'gh' && args[0] === 'api' && /\/actions\/runs\/\d+$/.test(String(args[1]))) {
        throw new Error(`unexpected gh ${args.join(' ')}`);
      }
      return fake.run(command, args, opts);
    },
  },
  {
    id: 'jobs API stays 5xx',
    expected: 'jobs:unreadable',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'gh' && args[0] === 'api' && String(args[1]).includes('/attempts/1/jobs')) {
        return { status: 1, stdout: '', stderr: 'HTTP 503: Service Unavailable' };
      }
      return fake.run(command, args, opts);
    },
  },
  {
    id: 'jobs API is not JSON',
    expected: 'jobs:unreadable',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'gh' && args[0] === 'api' && String(args[1]).includes('/attempts/1/jobs')) {
        return { status: 0, stdout: 'not json', stderr: '' };
      }
      return fake.run(command, args, opts);
    },
  },
  {
    id: 'jobs API throws (unexpected gh is caught)',
    expected: 'jobs:unreadable',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'gh' && args[0] === 'api' && String(args[1]).includes('/attempts/1/jobs')) {
        throw new Error(`unexpected gh ${args.join(' ')}`);
      }
      return fake.run(command, args, opts);
    },
  },
  {
    id: 'jobs API has the wrong shape',
    expected: 'jobs:shape',
    makeRun: (fake) => (command, args, opts) => {
      if (command === 'gh' && args[0] === 'api' && String(args[1]).includes('/attempts/1/jobs')) {
        return {
          status: 0,
          stdout: JSON.stringify({ total_count: 1, jobs: [{ id: 1, name: 'Lint', conclusion: 'failure' }] }),
          stderr: '',
        };
      }
      return fake.run(command, args, opts);
    },
  },
];

describe('#4974 I9 (main): unreadable or malformed reads stop with no-rerun and never leak fake errors', () => {
  for (const testCase of I9_MAIN_CASES) {
    it(`先に赤: ${testCase.id} → no-rerun=${testCase.expected}`, () => {
      const w = world();
      const fake = fakeGit({
        prs: [openPr()],
        checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
        runJobs: jobsFor(E3_LINT),
      });
      const r = runMerge(w, fake, { run: testCase.makeRun(fake) });
      expect(r.code).toBe(1);
      expect(fake.ghCalls('run rerun')).toHaveLength(0);
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
      expect(r.err).toContain(`no-rerun=${testCase.expected}`);
      expect(lastCiNote(w)).toContain(`no-rerun=${testCase.expected}`);
      expect(r.err).not.toContain('unexpected gh');
      expect(r.err).not.toContain('unexpected git');
      if (testCase.expected === 'jobs:unreadable') expect(r.err).toContain('jobs unreadable');
      expect(fake.unexpected).toEqual([]);
    });
  }
});

describe('#4974 I10: the green record carries attempt= and after-rerun=', () => {
  it('先に赤: first green records attempt=1 and no after-rerun', () => {
    const w = world();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN_CHECKS] });
    const r = runMerge(w, fake);
    expect(r.code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
    const note = lastCiOkNote(w);
    expect(note).toContain('attempt=1');
    expect(note).not.toContain('after-rerun');
  });

  it('先に赤: after the tool re-ran, the green records after-rerun=555 and attempt=2', () => {
    const w = world();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [fullChecks({ Lint: { bucket: 'fail' } }), GREEN_CHECKS],
      runJobs: jobsFor(E3_LINT),
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
    const rerun = readRecords(w.runDir, '3477').records.filter(
      (record: { stage: string; note?: string }) => record.stage === 'ci' && /(^| )rerun=/.test(record.note ?? '')
    );
    expect(rerun).toHaveLength(1);
    expect(rerun[0].note).toContain(' rerun=555');
    expect(rerun[0].note).toContain(' why=E3');
    const note = lastCiOkNote(w);
    expect(note).toContain('attempt=2');
    expect(note).toContain('after-rerun=555');
  });

  it('先に赤: a green on a HEAD an earlier execution re-ran records after-rerun=555', () => {
    const w = world();
    appendRecord(w.runDir, '3477', {
      issue: 3477,
      stage: 'ci',
      result: 'fail',
      head: HEAD,
      note: 'checks=fail:1 failed=Lint:fail rerun=555 why=E3',
    });
    appendRecord(w.runDir, '3477', {
      issue: 3477,
      stage: 'ci',
      result: 'fail',
      head: HEAD,
      note: 'checks=fail:1 failed=Lint:fail rerun=555 why=E3',
    });
    const fake = fakeGit({
      prs: [openPr()],
      checks: [GREEN_CHECKS],
      runAttempt: { '555': 2 },
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    const note = lastCiOkNote(w);
    expect(note).toContain('after-rerun=555');
    expect(note).toContain('attempt=2');
    expect(/after-rerun=([^\s]+)/.exec(note)?.[1]).toBe('555');
    expect(fake.unexpected).toEqual([]);
  });

  it('対照: an earlier re-run on another HEAD does not add after-rerun', () => {
    const w = world();
    appendRecord(w.runDir, '3477', {
      issue: 3477,
      stage: 'ci',
      result: 'fail',
      head: 'b'.repeat(40),
      note: 'checks=fail:1 failed=Lint:fail rerun=555 why=E3',
    });
    const fake = fakeGit({
      prs: [openPr()],
      checks: [GREEN_CHECKS],
      runAttempt: { '555': 2 },
    });
    const r = runMerge(w, fake);
    expect(r.code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    const note = lastCiOkNote(w);
    expect(note).not.toContain('after-rerun');
    expect(note).toContain('attempt=2');
  });

  it('先に赤: a manually re-run green has attempt=2 only', () => {
    const w = world();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN_CHECKS], runAttempt: { '555': 2 } });
    const r = runMerge(w, fake);
    expect(r.code).toBe(0);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    const note = lastCiOkNote(w);
    expect(note).toContain('attempt=2');
    expect(note).not.toContain('after-rerun');
  });

  it('先に赤: an unreadable attempt is unknown and does not stop the merge', () => {
    const w = world();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN_CHECKS] });
    const run: RunFn = (command, args, opts) => {
      if (command === 'gh' && args[0] === 'run' && args[1] === 'view') {
        return { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' };
      }
      return fake.run(command, args, opts);
    };
    const r = runMerge(w, fake, { run });
    expect(r.code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
    const note = lastCiOkNote(w);
    expect(note).toContain('attempt=unknown');
    expect(note).not.toContain('after-rerun');
  });

  it('先に赤: two runs record attempt=555:1,777:1', () => {
    const w = world();
    const checks = LAST_REQUIRED_CHECKS.map((name, i) => ({
      name,
      bucket: 'pass',
      link: i % 2 === 0 ? RUN_LINK : OTHER_RUN_LINK,
    }));
    const fake = fakeGit({ prs: [openPr()], checks: [checks] });
    const r = runMerge(w, fake);
    expect(r.code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
    expect(lastCiOkNote(w)).toContain('attempt=555:1,777:1');
    expect(fake.ghCalls('run view')).toHaveLength(2);
    expect(fake.ghCalls('run view').map((c) => c.args[2])).toEqual(['555', '777']);
  });
});

// ------------------------------------------------------------------ I11: the stage names in ci-pr.yml

type WorkflowStep = { name?: string; run?: string; 'working-directory'?: string; uses?: string };
type WorkflowJob = {
  name?: string;
  needs?: string | string[];
  defaults?: { run?: { 'working-directory'?: string } };
  strategy?: { matrix?: Record<string, unknown[]> };
  steps?: WorkflowStep[];
};
type WorkflowDoc = {
  defaults?: { run?: { 'working-directory'?: string } };
  jobs?: Record<string, WorkflowJob>;
};

/** Independent reading of ci-pr.yml for I11 (the stage names the rule matches must be the workflow's own). */
function workflowProblems(text: string): string[] {
  const workflow = parse(text) as WorkflowDoc;
  const problems: string[] = [];
  const jobs = workflow.jobs ?? {};
  if (workflow.defaults?.run?.['working-directory']) problems.push('workflow defaults.run.working-directory');
  let npmCiJobs = 0;
  for (const [id, job] of Object.entries(jobs)) {
    if (job.defaults?.run?.['working-directory']) problems.push(`${id}: defaults.run.working-directory`);
    const steps = job.steps ?? [];
    if (steps.some((step) => step.name === 'Set up job')) problems.push(`${id}: authors a step named Set up job`);
    const npmCi = steps.findIndex((step) => typeof step.run === 'string' && /\bnpm ci\b/.test(step.run));
    if (npmCi < 0) continue;
    npmCiJobs += 1;
    const at = (name: string) => steps.findIndex((step) => step.name === name);
    const checkout = at('Checkout');
    const setup = at('Setup Node.js');
    const install = at('Install dependencies');
    if (install !== npmCi || steps[npmCi].name !== 'Install dependencies') {
      problems.push(`${id}: the npm ci step is not named Install dependencies`);
    }
    if (!(checkout >= 0 && setup >= 0 && checkout < setup && setup < install)) {
      problems.push(`${id}: Checkout / Setup Node.js / Install dependencies are not in this order before npm ci`);
    }
    if (!steps.slice(npmCi + 1).some((step) => typeof step.run === 'string')) {
      problems.push(`${id}: no run step after the install (the test / build the stage precedes)`);
    }
  }
  if (npmCiJobs === 0) problems.push('no npm ci step in ci-pr.yml');

  const byName = (name: string) => Object.entries(jobs).find(([, job]) => (job.name ?? '') === name);
  for (const group of ['Unit Tests', 'E2E Tests']) {
    const found = byName(group);
    if (!found) {
      problems.push(`${group}: aggregate job name not in ci-pr.yml`);
      continue;
    }
    const required = (found[1].steps ?? []).filter((step) => step.name === 'Require every shard to pass');
    if (required.length !== 1) {
      problems.push(`${group}: aggregate job needs exactly one Require every shard to pass`);
    }
  }
  const shardDef = (prefix: string, count: number) => {
    const found = Object.values(jobs).find((job) => (job.name ?? '').startsWith(prefix));
    const shards = found?.strategy?.matrix?.shard;
    if (!found) return `${prefix}: shard job not in ci-pr.yml`;
    if (!Array.isArray(shards) || shards.length !== count) return `${prefix}: matrix.shard is not ${count}`;
    return null;
  };
  for (const problem of [
    shardDef('Unit Tests (shard ', 12),
    shardDef('E2E Tests (shard ', 3),
  ]) {
    if (problem) problems.push(problem);
  }
  return problems;
}

describe('#4974 I11: the stage names the re-run rule reads are in ci-pr.yml, before its test steps', () => {
  it('ci-pr.yml has Checkout / Setup Node.js / Install dependencies in order before each run step, and the summary step', () => {
    const problems = workflowProblems(fs.readFileSync(CI_PATH, 'utf8'));
    expect(problems).toEqual([]);
  });

  it('対照: a parse -> stringify copy with no word changed is []', () => {
    const base = fs.readFileSync(CI_PATH, 'utf8');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-rerun-stage-4974-'));
    dirs.push(dir);
    const copy = path.join(dir, 'ci-pr.yml');
    fs.writeFileSync(copy, stringify(parse(base)));
    expect(workflowProblems(fs.readFileSync(copy, 'utf8'))).toEqual([]);
  });

  it('対照（陰性）: copies of ci-pr.yml with one stage name changed are red', () => {
    const base = fs.readFileSync(CI_PATH, 'utf8');
    const mutations: Array<{ from: string; to: string }> = [
      { from: 'Checkout', to: 'CheckouT' },
      { from: 'Setup Node.js', to: 'Setup Node.jz' },
      { from: 'Install dependencies', to: 'Install dependencieS' },
      { from: 'Require every shard to pass', to: 'Require every shard to pas' },
    ];
    for (const { from, to } of mutations) {
      const workflow = parse(base) as WorkflowDoc;
      let changed = false;
      for (const job of Object.values(workflow.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.name === from) {
            step.name = to;
            changed = true;
          }
        }
      }
      if (!changed) throw new Error(`no step named ${from}`);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-rerun-stage-4974-'));
      dirs.push(dir);
      const copy = path.join(dir, 'ci-pr.yml');
      fs.writeFileSync(copy, stringify(workflow));
      const problems = workflowProblems(fs.readFileSync(copy, 'utf8'));
      expect(problems.length, `mutation ${from} -> ${to}`).toBeGreaterThan(0);
    }
  });
});

// ------------------------------------------------------------------ I12: the premise that the lower layers are not read

const LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  // `npm ci`'s arborist reify also runs these; not confirmed for the npm version in CI.
  'predependencies',
  'dependencies',
  'postdependencies',
] as const;
const LIFECYCLE_NAMES_BY_HAND = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'predependencies',
  'dependencies',
  'postdependencies',
] as const;
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const isFileOrLink = (value: unknown): boolean =>
  typeof value === 'string' && (value.startsWith('file:') || value.startsWith('link:'));

function hasFileOrLinkDeps(holder: Record<string, unknown>): boolean {
  return DEP_SECTIONS.some((section) => {
    const deps = holder[section];
    if (!deps || typeof deps !== 'object') return false;
    return Object.values(deps as Record<string, unknown>).some(isFileOrLink);
  });
}

function workflowHasNpmCiWorkingDirectory(workflow: WorkflowDoc): boolean {
  if (workflow.defaults?.run?.['working-directory']) return true;
  for (const job of Object.values(workflow.jobs ?? {})) {
    if (job.defaults?.run?.['working-directory']) return true;
    for (const step of job.steps ?? []) {
      if (typeof step.run === 'string' && /\bnpm ci\b/.test(step.run) && step['working-directory'] !== undefined) {
        return true;
      }
    }
  }
  return false;
}

function countNpmCiSteps(workflow: WorkflowDoc): number {
  let count = 0;
  for (const job of Object.values(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === 'string' && /\bnpm ci\b/.test(step.run)) count += 1;
    }
  }
  return count;
}

/** What breaks the premise (written from the goal): [] when the lower layers are not read by npm ci. */
function premiseProblems(
  pkgText: string,
  lockText: string,
  workflowText: string,
  rootFiles: { bindingGyp: boolean; npmShrinkwrap: boolean }
): string[] {
  const pkg = JSON.parse(pkgText) as Record<string, unknown>;
  const lock = JSON.parse(lockText) as {
    packages?: Record<string, Record<string, unknown>>;
    dependencies?: Record<string, Record<string, unknown>>;
  };
  const workflow = parse(workflowText) as WorkflowDoc;
  const problems: string[] = [];
  if (rootFiles.bindingGyp) problems.push('root-binding-gyp');
  if (rootFiles.npmShrinkwrap) problems.push('root-npm-shrinkwrap');
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? (pkg.scripts as Record<string, unknown>) : {};
  if (LIFECYCLE_SCRIPTS.some((name) => name in scripts)) problems.push('lifecycle-script');
  if (hasFileOrLinkDeps(pkg)) problems.push('file-link-dependency');
  const lockPackages = Object.values(lock.packages ?? {});
  if (
    lockPackages.some(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        (entry.link === true ||
          isFileOrLink(entry.resolved) ||
          isFileOrLink(entry.version) ||
          hasFileOrLinkDeps(entry))
    ) ||
    Object.values(lock.dependencies ?? {}).some(
      (entry) => entry !== null && typeof entry === 'object' && (isFileOrLink(entry.version) || isFileOrLink(entry.resolved))
    )
  ) {
    problems.push('file-link-dependency');
  }
  if (pkg.workspaces !== undefined || lock.packages?.['']?.workspaces !== undefined) problems.push('workspaces');
  if (workflowHasNpmCiWorkingDirectory(workflow)) problems.push('npm-ci-working-directory');
  if (countNpmCiSteps(workflow) === 0) problems.push('no-npm-ci');
  return [...new Set(problems)];
}

function rootFilesOf(dir: string): { bindingGyp: boolean; npmShrinkwrap: boolean } {
  return {
    bindingGyp: fs.existsSync(path.join(dir, 'binding.gyp')),
    npmShrinkwrap: fs.existsSync(path.join(dir, 'npm-shrinkwrap.json')),
  };
}

function readPremiseCopies(dir: string): string[] {
  return premiseProblems(
    fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
    fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'),
    fs.readFileSync(path.join(dir, 'ci-pr.yml'), 'utf8'),
    rootFilesOf(dir)
  );
}

function premiseCopies(edit: {
  pkg?: (pkg: Record<string, unknown>) => void;
  lock?: (lock: Record<string, unknown>) => void;
  workflow?: (text: string) => string;
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-premise-4974-'));
  dirs.push(dir);
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8')) as Record<string, unknown>;
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8')) as Record<string, unknown>;
  const workflowText =
    edit.workflow?.(fs.readFileSync(CI_PATH, 'utf8')) ?? fs.readFileSync(CI_PATH, 'utf8');
  edit.pkg?.(pkg);
  edit.lock?.(lock);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(dir, 'ci-pr.yml'), workflowText);
  return dir;
}

describe('#4974 I12: the premise that only the root is read by npm ci', () => {
  it('package.json, package-lock.json and ci-pr.yml hold the four premises and no root binding.gyp / npm-shrinkwrap.json', () => {
    const problems = premiseProblems(
      fs.readFileSync(PKG_PATH, 'utf8'),
      fs.readFileSync(LOCK_PATH, 'utf8'),
      fs.readFileSync(CI_PATH, 'utf8'),
      rootFilesOf(REPO_ROOT)
    );
    expect(problems).toEqual([]);
  });

  it('対照（陰性）: breaking each premise in a copy under os.tmpdir() turns it red', () => {
    for (const name of LIFECYCLE_NAMES_BY_HAND) {
      const dir = premiseCopies({
        pkg: (pkg) => {
          const scripts = (pkg.scripts ??= {}) as Record<string, string>;
          scripts[name] = 'echo hi';
        },
      });
      expect(readPremiseCopies(dir), `lifecycle script ${name}`).toContain('lifecycle-script');
    }
    for (const spec of ['file:./local-x', 'link:../local-x']) {
      const pkgDir = premiseCopies({
        pkg: (pkg) => {
          const deps = (pkg.dependencies ??= {}) as Record<string, string>;
          deps['local-x'] = spec;
        },
      });
      expect(readPremiseCopies(pkgDir), `package.json ${spec}`).toContain('file-link-dependency');
      const lockDir = premiseCopies({
        lock: (lock) => {
          const packages = lock.packages as Record<string, Record<string, unknown>>;
          const root = (packages[''].dependencies ??= {}) as Record<string, string>;
          root['local-x'] = spec;
        },
      });
      expect(readPremiseCopies(lockDir), `package-lock.json ${spec}`).toContain('file-link-dependency');
    }
    const workspacesDir = premiseCopies({
      pkg: (pkg) => {
        pkg.workspaces = ['packages/*'];
      },
    });
    expect(readPremiseCopies(workspacesDir)).toContain('workspaces');
    const workingDir = premiseCopies({
      workflow: (text) => {
        const workflow = parse(text) as WorkflowDoc & {
          jobs: Record<string, { steps?: Array<Record<string, unknown>> }>;
        };
        const step = Object.values(workflow.jobs)
          .flatMap((job) => job.steps ?? [])
          .find((item) => typeof item.run === 'string' && /\bnpm ci\b/.test(item.run as string));
        if (!step) throw new Error('no npm ci step in the copy');
        step['working-directory'] = 'scripts';
        return stringify(workflow);
      },
    });
    expect(readPremiseCopies(workingDir)).toContain('npm-ci-working-directory');
    const bindingDir = premiseCopies({});
    fs.writeFileSync(path.join(bindingDir, 'binding.gyp'), '{"targets":[]}\n');
    expect(readPremiseCopies(bindingDir), 'root binding.gyp').toContain('root-binding-gyp');
    const shrinkwrapDir = premiseCopies({});
    fs.writeFileSync(path.join(shrinkwrapDir, 'npm-shrinkwrap.json'), '{}\n');
    expect(readPremiseCopies(shrinkwrapDir), 'root npm-shrinkwrap.json').toContain('root-npm-shrinkwrap');
  });
});
