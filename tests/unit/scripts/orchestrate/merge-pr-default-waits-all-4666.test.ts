/**
 * merge-pr.mjs waits for the whole CI by default (Issue #4666).
 *
 * The table: how merge-pr is called (no flag / `--last`) × what CI answers (6 states) × where the PR
 * stands (alone / in the middle of a `--queue` / at its end). The answer depends on the checks only
 * (merge-pr-default-waits-all-4666.oracle.ts): `--last` is the default, and a queue's middle entry
 * waits like its last one.
 *
 * Every row runs the real `main`. A lone PR goes through the fake `gh` / `git` of ./pr-fake.ts; a
 * queue gets one fake per worktree behind a router, and the PR the row is about is told apart by
 * `deps.mergeOne` wrapping the real `mergeOne` (the options it was handed and its exit). The run
 * record says what both did: verify ran the full unit gate and precheck built like CI (the record
 * that exempted Build and Unit Tests before #4666), so only the default decides what is waited for.
 * Nothing is pushed or merged; every directory is under os.tmpdir() and removed after each row.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { main, mergeOne } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { HEAD_A, type Check, fakeGit, jobWithFailedStep, openPr } from './pr-fake';
import { type CheckState, type MergeOutcome, checksOf, defaultWaitsAllOracle } from './merge-pr-default-waits-all-4666.oracle';

const RUN_LINK = 'https://github.com/Kewton/CommandMate/actions/runs/555/job/1';
/** What exempted Build and Unit Tests without `--last` before #4666. */
const FULL_VERIFY = 'exit=0(passed) passed=lint,typecheck,unit failed=-';
const BUILT_LIKE_CI = 'tsc=ok build=ok build-cli=ok build-server=ok';
const WAIT_FLAGS = ['--ci-timeout', '60', '--poll', '30'];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-merge-default-4666-'));
  dirs.push(dir);
  return dir;
}

const withLink = (state: CheckState): Check[] => checksOf(state).map((check) => ({ ...check, link: RUN_LINK }));

function recordReady(runDir: string, issues: string, issue: number): void {
  appendRecord(runDir, issues, { issue, stage: 'verify', result: 'ok', head: HEAD_A, note: FULL_VERIFY });
  appendRecord(runDir, issues, { issue, stage: 'review', result: 'ok', head: HEAD_A });
  appendRecord(runDir, issues, { issue, stage: 'findings', result: 'ok', head: HEAD_A });
  appendRecord(runDir, issues, { issue, stage: 'precheck', result: 'ok', head: HEAD_A, note: BUILT_LIKE_CI });
}

function waitingOf(err: string): string[] {
  const line = /CI did not settle within \d+s \(waiting for (.*)\)$/m.exec(err);
  return line ? line[1].split(', ') : [];
}

function ciLastOf(runDir: string, issues: string, issue: number): string | null {
  const ok = readRecords(runDir, issues).records.filter(
    (r: { issue: number; stage: string; result: string }) => r.issue === issue && r.stage === 'ci' && r.result === 'ok'
  );
  if (ok.length === 0) return null;
  return /(?:^| )last=(\S+)/.exec(ok[ok.length - 1].note ?? '')?.[1] ?? '-';
}

function deps(run: unknown, tmp: string, err: string[], extra: Record<string, unknown> = {}) {
  let clock = Date.UTC(2026, 10, 30, 3, 0);
  return {
    run,
    sleep: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
    findTestsNaming: () => [],
    lockRoot: path.join(tmp, 'locks'),
    repoDir: tmp,
    log: () => {},
    error: (line: string) => err.push(line),
    ...extra,
  };
}

/** One PR, `main` with --issue. */
function runSingle(flags: string[], state: CheckState): MergeOutcome {
  const tmp = tempDir();
  const runDir = path.join(tmp, 'runs', '2026-11-30');
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
  recordReady(runDir, '3477', 3477);
  const fake = fakeGit({
    prs: [openPr()],
    checks: [withLink(state)],
    runJobs: { '555': [jobWithFailedStep(1, 'Security Audit', 'Run security audit')] },
  });
  const err: string[] = [];
  const exit = main(
    ['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', worktree, ...flags, ...WAIT_FLAGS],
    deps(fake.run, tmp, err)
  );
  if (state === 'one-fail') {
    const said = err.join('\n');
    expect(said).toContain('no-rerun=stage:step-name');
    expect(said).toContain('Security Audit');
    expect(said).toContain('Run security audit');
    expect(said).not.toContain('unexpected gh');
    expect(said).not.toContain('unexpected git');
    expect(fake.unexpected).toEqual([]);
    expect(fake.ghCalls('run rerun')).toHaveLength(0);
    expect(fake.ghCalls('api')).toHaveLength(2);
  }
  return {
    merged: fake.ghCalls('pr merge').length > 0,
    exit,
    waiting: waitingOf(err.join('\n')),
    ciLast: ciLastOf(runDir, '3477', 3477),
  };
}

const QUEUE = [
  { issue: 4701, pr: 4801 },
  { issue: 4702, pr: 4802 },
  { issue: 4703, pr: 4803 },
];
const QUEUE_ISSUES = '4701-4703';

/** Three PRs in one `--queue`; the row's checks are those of the PR at `position`, the others pass. */
function runQueued(flags: string[], state: CheckState, position: 'middle' | 'last'): MergeOutcome {
  const tmp = tempDir();
  const runDir = path.join(tmp, 'runs', '2026-11-30');
  const target = QUEUE[position === 'middle' ? 1 : 2];
  const units = QUEUE.map((unit) => {
    const branch = `feature/${unit.issue}-queue`;
    const wt = path.join(tmp, `wt-${unit.issue}`);
    fs.mkdirSync(path.join(wt, 'dev-reports', 'module-reference'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'dev-reports', 'module-reference', `issue-${unit.issue}.md`), '追記なし\n');
    recordReady(runDir, QUEUE_ISSUES, unit.issue);
    const fake = fakeGit({
      branch,
      prs: [openPr({ number: unit.pr, headRefName: branch, title: `fix: #${unit.issue}`, url: `https://github.com/Kewton/CommandMate/pull/${unit.pr}` })],
      checks: [unit === target ? withLink(state) : withLink('all-pass')],
      changelogStatus: `A\tchangelog.d/${unit.issue}.md`,
      changed: [`changelog.d/${unit.issue}.md`, 'scripts/orchestrate/merge-pr.mjs'],
      runJobs: { '555': [jobWithFailedStep(1, 'Security Audit', 'Run security audit')] },
    });
    return { ...unit, branch, wt, fake };
  });
  const byWt = (wt: string) => units.find((u) => u.wt === wt);
  const byNumber = (n: string) => units.find((u) => String(u.pr) === n || String(u.issue) === n);
  const targetFake = units.find((u) => u.issue === target.issue)!.fake;
  const run = (command: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
    if (command === 'git' && args[2] === 'worktree') {
      return { status: 0, stdout: units.map((u) => `worktree ${u.wt}\nHEAD ${HEAD_A}\nbranch refs/heads/${u.branch}\n`).join('\n'), stderr: '' };
    }
    if (command === 'git') {
      const owner = byWt(args[1]);
      if (!owner) throw new Error(`git in an unknown worktree ${args[1]}`);
      return owner.fake.run(command, args, opts);
    }
    if (command === 'gh' && ['pr', 'issue'].includes(args[0])) {
      const owner = byNumber(args[2]);
      if (!owner) throw new Error(`gh ${args.join(' ')}: unknown number`);
      return owner.fake.run(command, args, opts);
    }
    if (command === 'gh' && args[0] === 'api') {
      const owner = byNumber(/issues\/(\d+)$/.exec(args[1] ?? '')?.[1] ?? '');
      if (owner) return owner.fake.run(command, args, opts);
    }
    // `gh run …` and the rest: only the row's PR has a failed run to re-run.
    return targetFake.run(command, args, opts);
  };
  let seen: { exit: number } | null = null;
  const err: string[] = [];
  main(
    ['--run-dir', runDir, '--issues', QUEUE_ISSUES, '--queue', QUEUE.map((u) => `${u.issue}@${u.pr}`).join(','), ...flags, ...WAIT_FLAGS],
    deps(run, tmp, err, {
      mergeOne: (options: { issue: string }, inner: unknown) => {
        const exit = mergeOne(options, inner);
        if (options.issue === String(target.issue)) seen = { exit };
        return exit;
      },
    })
  );
  if (seen === null) throw new Error(`the queue never ran #${target.issue}:\n${err.join('\n')}`);
  const { exit } = seen as { exit: number };
  const targetUnit = units.find((u) => u.issue === target.issue)!;
  if (state === 'one-fail') {
    const said = err.join('\n');
    expect(said).toContain('no-rerun=stage:step-name');
    expect(said).toContain('Security Audit');
    expect(said).toContain('Run security audit');
    expect(said).not.toContain('unexpected gh');
    expect(said).not.toContain('unexpected git');
    expect(targetFake.unexpected).toEqual([]);
    expect(targetFake.ghCalls('run rerun')).toHaveLength(0);
    expect(targetFake.ghCalls('api')).toHaveLength(2);
  }
  return {
    merged: targetUnit.fake.ghCalls('pr merge').length > 0,
    exit,
    waiting: waitingOf(err.join('\n')),
    ciLast: ciLastOf(runDir, QUEUE_ISSUES, target.issue),
  };
}

const CALL_DOES_NOT_MATTER = 'I1・I2・I5: 待つ範囲は呼び方によらない';

defineTableTest<MergeOutcome>({
  name: 'merge-pr waits for the whole CI by default, alone or in a queue (#4666)',
  axes: {
    args: {
      values: ['none', '--last'],
      neutral: 'none',
      label: (value) => String(value),
      alike: [{ value: '--last', reason: CALL_DOES_NOT_MATTER }],
    },
    checks: {
      values: ['all-pass', 'some-pending', 'one-fail', 'e2e-pending', 'required-unregistered', 'pass-and-skipping'],
      neutral: 'all-pass',
      label: (value) => String(value),
      alike: [{ value: 'pass-and-skipping', reason: 'I1: skipping は pass と同じく決着とみなす（全 pass と同じ答えが正しい）' }],
    },
    position: {
      values: ['single', 'middle', 'last'],
      neutral: 'single',
      label: (value) => String(value),
      alike: [
        { value: 'middle', reason: CALL_DOES_NOT_MATTER },
        { value: 'last', reason: CALL_DOES_NOT_MATTER },
      ],
    },
  },
  oracle: defaultWaitsAllOracle,
  run: (row: TableRow) => {
    const flags = row.args === '--last' ? ['--last'] : [];
    const state = row.checks as CheckState;
    return row.position === 'single' ? runSingle(flags, state) : runQueued(flags, state, row.position as 'middle' | 'last');
  },
});
