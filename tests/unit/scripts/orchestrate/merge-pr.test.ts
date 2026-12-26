/**
 * scripts/orchestrate/merge-pr.mjs — refresh, wait for CI, merge once (Issue #3477, PR 3).
 *
 * `git`, `gh` and `npx` are the fake of ./pr-fake.ts: nothing is pushed,
 * re-run or merged. The run record and dev-reports/ are under os.tmpdir().
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { appendRecord, readRecords, summarize } from '../../../../scripts/orchestrate/run-log.mjs';
import { LAST_REQUIRED_CHECKS, judgeChecks, judgedByUnitRelated, main, parseArgs, runIdsOf, squashSubject, validate } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { bucketOf, judgeTrain } from '../../../../scripts/orchestrate/merge-train.mjs';
import { workHeads } from '../../../../scripts/orchestrate/pr-common.mjs';
import { DEVELOP, HEAD_A, HEAD_B, HEAD_M, type Check, fakeGit, jobWithFailedStep, openPr } from './pr-fake';

let tmp: string;
let runDir: string;
let worktree: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-orchestrate-merge-'));
  runDir = path.join(tmp, 'runs', '2026-10-09');
  worktree = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const RUN_LINK = 'https://github.com/Kewton/CommandMate/actions/runs/555/job/1';
const pass = (name: string): Check => ({ name, bucket: 'pass', link: RUN_LINK });
const pending = (name: string): Check => ({ name, bucket: 'pending', link: RUN_LINK });
const fail = (name: string): Check => ({ name, bucket: 'fail', link: RUN_LINK });
/** The whole CI as `--last` needs it: every job passed, except the ones named with another bucket. */
const fullCi = (others: Record<string, string> = {}): Check[] =>
  LAST_REQUIRED_CHECKS.map((name) => ({ name, bucket: others[name] ?? 'pass', link: RUN_LINK }));
/** The checks as written, with every other check of the whole CI passed (#4666: merge-pr waits for every check). */
const fillCi = (checks: Check[]): Check[] => [...checks, ...LAST_REQUIRED_CHECKS.filter((name) => !checks.some((check) => check.name === name)).map(pass)];
const GREEN = fullCi();

/** The check names ci-pr.yml registers: each job's `name`, once per combination of its matrix. */
function checkNamesOfWorkflow(): string[] {
  const workflow = parse(fs.readFileSync(path.resolve(__dirname, '../../../../.github/workflows/ci-pr.yml'), 'utf-8'));
  const names: string[] = [];
  for (const [id, job] of Object.entries<{ name?: string; strategy?: { matrix?: Record<string, unknown[]> } }>(workflow.jobs)) {
    const matrix = job.strategy?.matrix ?? {};
    if ('include' in matrix || 'exclude' in matrix) throw new Error(`${id}: matrix include / exclude is not expanded here`);
    let expanded = [job.name ?? id];
    for (const [key, values] of Object.entries(matrix)) {
      expanded = expanded.flatMap((name) => values.map((value) => name.replaceAll(`\${{ matrix.${key} }}`, String(value))));
    }
    names.push(...expanded);
  }
  return names;
}

const argv = (...extra: string[]) => ['--run-dir', runDir, '--issues', '3477', '--issue', '3477', '--worktree', worktree, ...extra];

function recordReady(
  head = HEAD_A,
  { verifyNote = 'exit=0(passed) passed=lint,typecheck failed=-', review = 'ok', precheckNote = 'tsc=ok tests=ok' } = {}
) {
  appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head, note: verifyNote });
  appendRecord(runDir, '3477', { issue: 3477, stage: 'review', result: review, head });
  appendRecord(runDir, '3477', { issue: 3477, stage: 'findings', result: 'ok', head });
  appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head, note: precheckNote });
}

function runMain(fake: ReturnType<typeof fakeGit>, ...extra: string[]) {
  return runMainWith(fake, {}, ...extra);
}

function runMainWith(fake: ReturnType<typeof fakeGit>, extraDeps: Record<string, unknown>, ...extra: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let clock = Date.UTC(2026, 9, 9, 3, 0);
  const code = main(argv(...extra), {
    run: fake.run,
    sleep: (ms: number) => {
      clock += ms;
    },
    now: () => new Date(clock),
    findTestsNaming: () => ['tests/unit/scripts/orchestrate/orchestrate-md-calls.test.ts'],
    log: (l: string) => out.push(l),
    error: (l: string) => err.push(l),
    ...extraDeps,
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const stages = () => readRecords(runDir, '3477').records.map((r) => `${r.stage}=${r.result}`);

describe('judgeChecks (6-3)', () => {
  it('names required checks that are not registered only when given them (#4135)', () => {
    const need = { needBuild: false, needUnit: false, last: true };
    expect(judgeChecks([pass('Lint')], need).state).toBe('ok');
    expect(judgeChecks([pass('Lint')], { ...need, required: ['Lint', 'Build', 'Unit Tests'] }).waiting).toEqual(['Build (not registered)', 'Unit Tests (not registered)']);
    expect(judgeChecks([pass('Lint')], { ...need, last: false, required: LAST_REQUIRED_CHECKS }).state).toBe('ok');
    expect(judgeChecks(fullCi(), { ...need, required: LAST_REQUIRED_CHECKS }).state).toBe('ok');
    // One that registered and is running is waited for once, under its own name.
    expect(judgeChecks(fullCi({ Build: 'pending' }), { ...need, required: LAST_REQUIRED_CHECKS }).waiting).toEqual(['Build']);
    // A check outside the list is waited for once it has registered.
    expect(judgeChecks([...fullCi(), pending('Other')], { ...need, required: LAST_REQUIRED_CHECKS }).waiting).toEqual(['Other']);
  });

  describe('LAST_REQUIRED_CHECKS and ci-pr.yml are the same list (#4135)', () => {
    it('every check the workflow registers is required, matrix shards and the aggregate included', () => {
      const names = checkNamesOfWorkflow();
      expect(names).toEqual(expect.arrayContaining(['Unit Tests (shard 1/12)', 'Unit Tests (shard 12/12)', 'Unit Tests', 'Build']));
      expect(names.filter((name) => !LAST_REQUIRED_CHECKS.includes(name))).toEqual([]);
    });

    it('the E2E shards and their aggregate `E2E Tests` are required (#4308)', () => {
      const names = checkNamesOfWorkflow();
      expect(names).toEqual(expect.arrayContaining(['E2E Tests (shard 1/3)', 'E2E Tests (shard 2/3)', 'E2E Tests (shard 3/3)', 'E2E Tests']));
      expect(LAST_REQUIRED_CHECKS).toEqual(expect.arrayContaining(['E2E Tests (shard 1/3)', 'E2E Tests (shard 2/3)', 'E2E Tests (shard 3/3)', 'E2E Tests']));
    });

    it('every required check is one the workflow registers, or --last would wait for it until the timeout', () => {
      const names = checkNamesOfWorkflow();
      expect(LAST_REQUIRED_CHECKS.filter((name) => !names.includes(name))).toEqual([]);
      expect(new Set(LAST_REQUIRED_CHECKS).size).toBe(LAST_REQUIRED_CHECKS.length);
    });
  });

  const need = { needBuild: true, needUnit: false, last: false };

  it('fails on fail or cancel in bucket', () => {
    expect(judgeChecks([pass('Build'), fail('Lint')], need).state).toBe('fail');
    expect(judgeChecks([pass('Build'), { name: 'Lint', bucket: 'cancel' }], need).state).toBe('fail');
  });

  it('waits for Build, and for Unit Tests only when the test gate was unit-related', () => {
    expect(judgeChecks([pending('Build'), pending('Unit Tests')], need)).toMatchObject({ state: 'pending', waiting: ['Build'] });
    expect(judgeChecks([pass('Build'), pending('Unit Tests')], need).state).toBe('ok');
    expect(judgeChecks([pass('Build'), pending('Unit Tests')], { ...need, needUnit: true }).waiting).toEqual(['Unit Tests']);
    expect(judgeChecks([pending('Build')], { ...need, needBuild: false }).state).toBe('ok');
  });

  it('waits for every check of the last PR, and a skipped one is a failure, not a settled one (#4926)', () => {
    const checks = [pass('Build'), { name: 'E2E', bucket: 'skipping' }, pending('Integration Tests')];
    expect(judgeChecks([pass('Build'), pending('Integration Tests')], { ...need, last: true }).waiting).toEqual(['Integration Tests']);
    expect(judgeChecks(checks, { ...need, last: true })).toMatchObject({ state: 'fail', failed: [{ name: 'E2E' }], waiting: [] });
    expect(judgeChecks([pass('Build'), { name: 'E2E', bucket: 'skipping' }], { ...need, last: true }).state).toBe('fail');
  });

  it('the train reads a skip the same way: red, and nothing left for a re-run to change (#4926)', () => {
    const run = { id: 1, attempt: 1, checkSuiteId: 1, status: 'completed' };
    const evidence = (jobs: Check[], others: Check[] = []) => ({ run, jobs, others, statuses: [] });
    const train = (jobs: Check[], others: Check[] = []) => judgeTrain(evidence(jobs, others), { required: LAST_REQUIRED_CHECKS });
    expect(train(fullCi())).toMatchObject({ state: 'ok', failed: [], ownFailed: [] });
    expect(train(fullCi({ Lint: 'skipping' }))).toMatchObject({ state: 'fail', failed: [{ name: 'Lint' }], ownFailed: [] });
    expect(train(fullCi({ Lint: 'skipping', Build: 'fail' }))).toMatchObject({ state: 'fail', ownFailed: [] });
    // `neutral` of another check suite is `skipping` too (bucketOf).
    const neutral = { name: 'Other', bucket: bucketOf({ status: 'completed', conclusion: 'neutral' }) };
    expect(train(fullCi(), [neutral])).toMatchObject({ state: 'fail', failed: [{ name: 'Other' }], ownFailed: [] });
    expect(train(fullCi({ Build: 'fail' }))).toMatchObject({ state: 'fail', ownFailed: [{ name: 'Build' }] });
  });

  it('treats no checks yet as pending', () => {
    expect(judgeChecks([], need).state).toBe('pending');
  });

  it('reads run ids and the unit-related verdict', () => {
    expect(runIdsOf([fail('A'), fail('B'), { name: 'C', bucket: 'fail' }])).toEqual(['555']);
    expect(judgedByUnitRelated({ result: 'ok', note: 'passed=lint,unit-related@contract failed=-' })).toBe(true);
    expect(judgedByUnitRelated({ result: 'ok', note: 'passed=lint,typecheck failed=-' })).toBe(false);
  });
});

describe('workHeads', () => {
  it('walks back over merges of develop and the module-reference fold to the worker commit', () => {
    const fold = 'e'.repeat(40);
    const fake = fakeGit({
      firstParent: [`${fold} ${HEAD_M}`, `${HEAD_M} ${HEAD_A} ${DEVELOP}`, `${HEAD_A} ${HEAD_B}`, `${HEAD_B} ${DEVELOP}`],
      commitFiles: { [fold]: ['docs/module-reference.md'], [HEAD_A]: ['src/a.ts'] },
    });
    expect(workHeads(fake.run, worktree, fold)).toEqual([fold, HEAD_M, HEAD_A]);
  });
});

describe('parseArgs', () => {
  it('closes the Issue by default, - keeps it open', () => {
    const base = ['--run-dir', 'r', '--issues', '1', '--issue', '3477', '--worktree', '/w'];
    expect(parseArgs(base).options?.close).toBe('3477');
    expect(parseArgs([...base, '--close', '-']).options?.close).toBe('-');
    expect(validate(parseArgs([...base, '--close', 'x']).options)).toMatch(/--close/);
    expect(validate(parseArgs([...base, '--ci-timeout', '1h']).options)).toMatch(/--ci-timeout/);
    expect(main([...base, '--close', 'x'], { error: () => {} })).toBe(2);
    expect(parseArgs([...base, '--last', '--unit-related']).options).toMatchObject({ last: true, unitRelated: true });
  });
});

describe('main: stops before merging', () => {
  it('stops when the review record is missing for this HEAD (positive control)', () => {
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_A });
    appendRecord(runDir, '3477', { issue: 3477, stage: 'findings', result: 'ok', head: HEAD_A });
    appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_A });
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN] });
    const { code, err } = runMain(fake);
    expect(code).toBe(1);
    expect(err).toContain('review: no result for aaaaaaa (5-2b)');
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(fake.gitCalls('fetch')).toHaveLength(0);
  });

  it('accepts review=skip for an Issue 5-2b does not cover', () => {
    recordReady(HEAD_A, { review: 'skip' });
    expect(runMain(fakeGit({ prs: [openPr()], checks: [GREEN] })).code).toBe(0);
  });

  it('stops on verify=fail recorded after verify=ok', () => {
    recordReady();
    appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'fail', head: HEAD_A });
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN] });
    const { code, err } = runMain(fake);
    expect(code).toBe(1);
    expect(err).toContain('verify: fail at aaaaaaa');
  });

  it('does not merge with fail in the checks after one re-run of the failed jobs', () => {
    recordReady();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [[pass('Build'), fail('Lint')]],
      runJobs: { '555': [jobWithFailedStep(1, 'Lint', 'Install dependencies')] },
    });
    const { code, err } = runMain(fake);
    expect(code).toBe(1);
    expect(err).toContain('Lint:fail');
    expect(fake.ghCalls('run rerun')).toHaveLength(1);
    expect(fake.ghCalls('run rerun')[0].args).toEqual(['run', 'rerun', '555', '--failed', '--repo', 'Kewton/CommandMate']);
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(stages()).toEqual(['verify=ok', 'review=ok', 'findings=ok', 'precheck=ok', 'ci=fail', 'ci=fail']);
  });

  it('does not re-run again when run again after the re-run was recorded', () => {
    recordReady();
    const e3 = { '555': [jobWithFailedStep(1, 'Lint', 'Install dependencies')] };
    const first = fakeGit({ prs: [openPr()], checks: [[fail('Lint')]], runJobs: e3 });
    runMain(first);
    const second = fakeGit({ prs: [openPr()], checks: [[fail('Lint')]], runJobs: e3 });
    expect(runMain(second).code).toBe(1);
    expect(second.ghCalls('run rerun')).toHaveLength(0);
  });

  it('merges when the re-run passes', () => {
    recordReady();
    const fake = fakeGit({
      prs: [openPr()],
      checks: [[pass('Build'), fail('Lint')], fillCi([pass('Build'), pending('Lint')]), GREEN],
      runJobs: { '555': [jobWithFailedStep(1, 'Lint', 'Install dependencies')] },
    });
    expect(runMain(fake).code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
  });

  it('waits for Build, and gives up with 124 at the CI timeout', () => {
    recordReady();
    const fake = fakeGit({ prs: [openPr()], checks: [fillCi([pending('Build'), pass('Lint')])] });
    const { code, err } = runMain(fake, '--ci-timeout', '120', '--poll', '30');
    expect(code).toBe(124);
    expect(err).toContain('waiting for Build');
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
  });

  it('waits for Build by default even when the precheck of this HEAD has build=ok (#4666: the default waits for every check)', () => {
    // #3477 review 3c-2: build=ok counts only with build-cli and build-server, CI's Build job one for one.
    // #4666 B1: that waiver acted only without --last; the default now waits for every check.
    recordReady(HEAD_A, { verifyNote: 'exit=0(passed) passed=lint,typecheck,unit failed=-' });
    appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_A, note: 'tsc=ok build=ok build-cli=ok build-server=ok' });
    const fake = fakeGit({ prs: [openPr()], checks: [fillCi([pending('Build'), pass('Lint')])] });
    const { code, err } = runMain(fake, '--ci-timeout', '60');
    expect(code).toBe(124);
    expect(err).toContain('(waiting for Build)');
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
  });

  it('waits for Build when the precheck built only the Next.js part (build=ok alone)', () => {
    recordReady(HEAD_A, { verifyNote: 'exit=0(passed) passed=lint,typecheck,unit failed=-' });
    appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_A, note: 'tsc=ok build=ok' });
    const fake = fakeGit({ prs: [openPr()], checks: [fillCi([pending('Build'), pass('Lint')])] });
    const { code, err } = runMain(fake, '--ci-timeout', '60');
    expect(code).toBe(124);
    expect(err).toContain('waiting for Build');
  });

  it('waits for Unit Tests on a refactor contract (lint / typecheck only), and by default after a full unit gate too (#4666)', () => {
    // #3477 review 3c-1: 2-4-3 says a refactor merges after CI's Unit Tests passes.
    recordReady(HEAD_A, { verifyNote: 'exit=0(passed) passed=work-evidence,scope,lint,typecheck failed=-' });
    const refactor = fakeGit({ prs: [openPr()], checks: [fillCi([pass('Build'), pending('Unit Tests')])] });
    const { code, err } = runMain(refactor, '--ci-timeout', '60');
    expect(code).toBe(124);
    expect(err).toContain('waiting for Unit Tests');
    // #4666 B2: the full unit gate's waiver acted only without --last; the default now waits for every check.
    recordReady(HEAD_A, { verifyNote: 'exit=0(passed) passed=lint,typecheck,unit failed=-' });
    const full = fakeGit({ prs: [openPr()], checks: [fillCi([pass('Build'), pending('Unit Tests')])] });
    const afterFull = runMain(full, '--ci-timeout', '60');
    expect(afterFull.code).toBe(124);
    expect(afterFull.err).toContain('(waiting for Unit Tests)');
    expect(full.ghCalls('pr merge')).toHaveLength(0);
  });

  it('a contract-defined unit gate does not stand in for CI Unit Tests', () => {
    recordReady(HEAD_A, { verifyNote: 'exit=0(passed) passed=lint,typecheck,unit@contract failed=-' });
    const fake = fakeGit({ prs: [openPr()], checks: [fillCi([pass('Build'), pending('Unit Tests')])] });
    expect(runMain(fake, '--ci-timeout', '60').code).toBe(124);
  });

  it('waits for Unit Tests when verify passed unit-related', () => {
    recordReady(HEAD_A, { verifyNote: 'exit=0(passed) passed=lint,typecheck,unit-related@contract failed=-' });
    const fake = fakeGit({ prs: [openPr()], checks: [fillCi([pass('Build'), pending('Unit Tests')])] });
    expect(runMain(fake, '--ci-timeout', '60').code).toBe(124);
  });

  it('aborts a conflicting refresh and leaves it to the orchestrator', () => {
    recordReady();
    const fake = fakeGit({ prs: [openPr()], behind: true, mergeConflict: ['src/a.ts'], checks: [GREEN] });
    const { code, err } = runMain(fake);
    expect(code).toBe(1);
    expect(err).toContain('conflicts in src/a.ts');
    expect(fake.calls.some((c) => c.command === 'git' && c.args.includes('--abort'))).toBe(true);
    expect(fake.gitCalls('push')).toHaveLength(0);
  });

  it('does not push a refresh with conflict markers or a tsc failure', () => {
    recordReady();
    const marked = fakeGit({ prs: [openPr()], behind: true, markers: 'src/lib/x.ts\n', checks: [GREEN] });
    expect(runMain(marked).code).toBe(1);
    expect(marked.gitCalls('push')).toHaveLength(0);
    const broken = fakeGit({ prs: [openPr()], behind: true, failCommands: ['npx tsc'], checks: [GREEN] });
    expect(runMain(broken).code).toBe(1);
    expect(broken.gitCalls('push')).toHaveLength(0);
    // The markers stop the merge; the tsc failure is the precheck of the refreshed HEAD.
    expect(stages().filter((s) => s.startsWith('merge') || s.startsWith('precheck')).slice(-2)).toEqual(['merge=fail', 'precheck=fail']);
    const failed = readRecords(runDir, '3477').records.at(-1);
    expect(failed).toMatchObject({ stage: 'precheck', head: HEAD_M, workHead: HEAD_A });
  });

  it('checks a refreshed HEAD that publish-pr.mjs already pushed (local HEAD = PR head) — positive control for 3c-3', () => {
    recordReady();
    const fake = fakeGit({
      head: HEAD_M,
      firstParent: [`${HEAD_M} ${HEAD_A} ${DEVELOP}`, `${HEAD_A} ${DEVELOP}`],
      prs: [openPr({ headRefOid: HEAD_M })],
      failCommands: ['npx tsc'],
      checks: [GREEN],
    });
    const { code, err } = runMain(fake);
    expect(code).toBe(1);
    expect(err).toContain('the precheck of ccccccc did not pass');
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
  });

  it('returns exit 3 and says "on hold" when the refresh precheck exits 3; exit 1 stays a failure', () => {
    recordReady();
    const held = fakeGit({ prs: [openPr()], behind: true, checks: [GREEN] });
    const r = runMainWith(held, { runPrecheck: () => 3 });
    expect(r.code).toBe(3);
    expect(r.err).toContain('on hold');
    expect(r.err).not.toContain('did not pass');
    expect(held.ghCalls('pr merge')).toHaveLength(0);
    const failed = fakeGit({ prs: [openPr()], behind: true, checks: [GREEN] });
    const f = runMainWith(failed, { runPrecheck: () => 1 });
    expect(f.code).toBe(1);
    expect(f.err).toContain('did not pass');
  });

  it('does not run the precheck again for a HEAD that already passed it (negative control)', () => {
    recordReady();
    appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_M, workHead: HEAD_A, note: 'tsc=ok' });
    const fake = fakeGit({
      head: HEAD_M,
      firstParent: [`${HEAD_M} ${HEAD_A} ${DEVELOP}`, `${HEAD_A} ${DEVELOP}`],
      prs: [openPr({ headRefOid: HEAD_M })],
      checks: [GREEN],
    });
    expect(runMain(fake).code).toBe(0);
    expect(fake.calls.some((c) => c.command === 'npx')).toBe(false);
  });
});

describe('main: squash subject over a fold is still the PR title', () => {
  it("passes the PR's title, not the worker's subject, as --subject", () => {
    recordReady();
    appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_M, workHead: HEAD_A, note: 'tsc=ok' });
    const fake = fakeGit({
      head: HEAD_M,
      firstParent: [`${HEAD_M} ${HEAD_A} ${DEVELOP}`, `${HEAD_A} ${DEVELOP}`],
      commitFiles: { [HEAD_A]: ['scripts/orchestrate/merge-pr.mjs'] },
      subjects: { [HEAD_M]: 'docs(module-reference): 一本化', [HEAD_A]: 'fix(orchestrate): worker subject' },
      prs: [openPr({ headRefOid: HEAD_M })],
      checks: [GREEN],
    });
    expect(runMain(fake).code).toBe(0);
    const args = fake.ghCalls('pr merge')[0].args;
    expect(args.slice(-2)).toEqual(['--subject', 'feat(orchestrate): publish and merge (#3477) (#4242)']);
  });
});

describe('main: squash subject is the PR title', () => {
  const run = (title: string) => {
    recordReady();
    const fake = fakeGit({ head: HEAD_A, prs: [openPr({ title })], checks: [GREEN] });
    expect(runMain(fake).code).toBe(0);
    return fake.ghCalls('pr merge')[0].args;
  };

  it('passes the PR title with (#<PR>) as --subject', () => {
    expect(run('feat: 題名').slice(-2)).toEqual(['--subject', 'feat: 題名 (#4242)']);
  });

  it('does not repeat (#<PR>) when the title already ends with it', () => {
    expect(run('feat: 題名 (#4242)').slice(-2)).toEqual(['--subject', 'feat: 題名 (#4242)']);
  });

  it('uses the title read while waiting for CI, not the one at the start', () => {
    recordReady();
    const fake = fakeGit({ head: HEAD_A, prs: [openPr({ title: 'feat: 古い題名' })], checks: [fillCi([pending('Lint')]), GREEN] });
    const inner = fake.run;
    fake.run = (command: string, args: string[], opts?: unknown) => {
      const out = inner(command, args, opts as never);
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'checks') fake.state.prs[0].title = 'feat: 新しい題名';
      return out;
    };
    expect(runMain(fake, '--ci-timeout', '120', '--poll', '30').code).toBe(0);
    expect(fake.ghCalls('pr merge')[0].args.slice(-2)).toEqual(['--subject', 'feat: 新しい題名 (#4242)']);
  });

  it('names the commit by the PR title also when the PR is given with --pr', () => {
    recordReady();
    const fake = fakeGit({ head: HEAD_A, prs: [openPr({ title: 'feat: 題名' })], checks: [GREEN] });
    expect(runMain(fake, '--pr', '4242').code).toBe(0);
    expect(fake.ghCalls('pr merge')[0].args.slice(-2)).toEqual(['--subject', 'feat: 題名 (#4242)']);
  });

  it('keeps the other issue number in a title and still appends the PR number', () => {
    expect(squashSubject('feat: x (#3477)', 4242)).toBe('feat: x (#3477) (#4242)');
    expect(squashSubject('', 4242)).toBe('');
  });
});

describe('main: merges once', () => {
  it('merges the HEAD with --squash and closes the Issue (negative control)', () => {
    recordReady();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN] });
    expect(runMain(fake).code).toBe(0);
    const merge = fake.ghCalls('pr merge');
    expect(merge).toHaveLength(1);
    expect(merge[0].args).toEqual(['pr', 'merge', '4242', '--repo', 'Kewton/CommandMate', '--squash', '--match-head-commit', HEAD_A, '--subject', 'feat(orchestrate): publish and merge (#3477) (#4242)']);
    expect(merge[0].args).not.toContain('--auto');
    expect(fake.ghCalls('issue close')).toHaveLength(1);
    expect(fake.gitCalls('push')).toHaveLength(0);
    expect(summarize(readRecords(runDir, '3477').records)[0]).toMatchObject({ reached: 'merge', next: null });
  });

  it('keeps the Issue open with --close -', () => {
    recordReady();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN] });
    expect(runMain(fake, '--close', '-').code).toBe(0);
    expect(fake.ghCalls('issue')).toHaveLength(0);
  });

  it('does not merge twice: a rerun records the merge once and only closes the Issue', () => {
    recordReady();
    const fake = fakeGit({ prs: [openPr()], checks: [GREEN] });
    expect(runMain(fake).code).toBe(0);
    fake.state.issueState = 'OPEN'; // the first run died before closing
    expect(runMain(fake).code).toBe(0);
    expect(runMain(fake).code).toBe(0);
    expect(fake.ghCalls('pr merge')).toHaveLength(1);
    expect(fake.ghCalls('issue close')).toHaveLength(2);
    expect(stages().filter((s) => s === 'merge=ok')).toHaveLength(1);
  });

  it('records a merge it finds done (a crash after gh pr merge) without merging', () => {
    const fake = fakeGit({ prs: [openPr({ state: 'MERGED' })] });
    const { code, out } = runMain(fake);
    expect(code).toBe(0);
    expect(out).toContain('already merged');
    expect(fake.ghCalls('pr merge')).toHaveLength(0);
    expect(stages()).toEqual(['merge=ok']);
  });

  it('refreshes a PR behind develop: sweep, tsc, the PR tests with CI=true, push, then merges the new HEAD', () => {
    recordReady(HEAD_A, { precheckNote: 'tsc=ok opts=base:origin/develop,kind:refactor,metrics:false,allow-removed:false,build:false' });
    const fake = fakeGit({ prs: [openPr()], behind: true, checks: [GREEN] });
    const { code } = runMain(fake);
    expect(code).toBe(0);
    expect(fake.calls.find((c) => c.command === 'git' && c.args[2] === 'grep')?.args).toEqual(
      ['-C', worktree, 'grep', '-l', '-E', '^(<<<<<<< |>>>>>>> |={7}$)', '--', '.']
    );
    // #3477 review 3c-4: the refreshed HEAD gets precheck.mjs — `vitest related` follows the imports.
    const npx = fake.calls.filter((c) => c.command === 'npx').map((c) => c.args.slice(0, 2).join(' '));
    expect(npx).toEqual(expect.arrayContaining(['tsc --noEmit', 'vitest related', 'vitest run']));
    const related = fake.calls.find((c) => c.command === 'npx' && c.args[1] === 'related');
    expect(related?.args).toEqual(expect.arrayContaining(['--dir', 'tests/unit', 'scripts/orchestrate/merge-pr.mjs']));
    const vitest = fake.calls.find((c) => c.command === 'npx' && c.args[0] === 'vitest' && c.args[1] === 'run');
    expect(vitest?.args).toEqual(expect.arrayContaining(['tests/unit/scripts/orchestrate/merge-pr.test.ts', 'tests/unit/guards']));
    // The same options as the work HEAD's precheck (here: a refactor counts suppressions).
    expect(fake.calls.some((c) => c.command === 'node' && c.args[0] === 'scripts/count-suppressions.mjs')).toBe(true);
    const precheck = readRecords(runDir, '3477').records.filter((r) => r.stage === 'precheck').at(-1);
    expect(precheck).toMatchObject({ result: 'ok', head: HEAD_M, workHead: HEAD_A });
    expect(fake.gitCalls('push')[0].args).toEqual(['-C', worktree, 'push', 'origin', `${HEAD_M}:refs/heads/feature/3477-worktree`]);
    expect(fake.ghCalls('pr merge')[0].args).toContain(HEAD_M);
  });

  describe('options of the refresh precheck (#3527)', () => {
    const REFACTOR = 'tsc=ok opts=base:origin/develop,kind:refactor,metrics:false,allow-removed:false,build:false';
    const recordWork = () => {
      appendRecord(runDir, '3477', { issue: 3477, stage: 'verify', result: 'ok', head: HEAD_A, note: 'exit=0(passed) passed=lint,typecheck failed=-' });
      appendRecord(runDir, '3477', { issue: 3477, stage: 'review', result: 'ok', head: HEAD_A });
      appendRecord(runDir, '3477', { issue: 3477, stage: 'findings', result: 'ok', head: HEAD_A });
    };
    const kinds = (fake: ReturnType<typeof fakeGit>) =>
      fake.calls.some((c) => c.command === 'node' && c.args[0] === 'scripts/count-suppressions.mjs');

    it('stops when the only precheck=ok is of a HEAD that is neither the work HEAD nor the published HEAD (#4617)', () => {
      recordWork();
      appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_B, note: REFACTOR });
      const fake = fakeGit({ prs: [openPr()], behind: true, checks: [GREEN] });
      const { code, err } = runMain(fake);
      expect(code).toBe(1);
      expect(err).toContain('no precheck=ok record to take the options from');
      expect(kinds(fake)).toBe(false);
      expect(fake.gitCalls('push')).toHaveLength(0);
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
    });

    it('keeps using the precheck of the work HEAD when there is one (negative control)', () => {
      recordWork();
      appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_B, note: REFACTOR });
      appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_A, note: 'tsc=ok opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false' });
      const fake = fakeGit({ prs: [openPr()], behind: true, checks: [GREEN] });
      expect(runMain(fake).code).toBe(0);
      expect(kinds(fake)).toBe(false);
    });

    it('stops without pushing when no precheck=ok exists to take the options from', () => {
      recordWork();
      const fake = fakeGit({ prs: [openPr()], behind: true, checks: [GREEN] });
      const { code, err } = runMain(fake);
      expect(code).toBe(1);
      expect(err).toContain('no precheck=ok record');
      expect(fake.gitCalls('push')).toHaveLength(0);
    });
  });

  it('a precheck build=ok of the pre-refresh HEAD does not waive Build for the merged HEAD', () => {
    recordReady();
    appendRecord(runDir, '3477', { issue: 3477, stage: 'precheck', result: 'ok', head: HEAD_A, note: 'build=ok' });
    const fake = fakeGit({ prs: [openPr()], behind: true, checks: [fillCi([pending('Build')])] });
    expect(runMain(fake, '--ci-timeout', '60').code).toBe(124);
  });

  it('waits for every check with --last', () => {
    recordReady();
    const running = fullCi({ 'Integration Tests': 'pending' });
    const fake = fakeGit({ prs: [openPr()], checks: [running] });
    expect(runMain(fake, '--last', '--ci-timeout', '60').code).toBe(124);
    const done = fakeGit({ prs: [openPr()], checks: [running, fullCi()] });
    expect(runMain(done, '--last').code).toBe(0);
  });

  describe('a permission that says "if CI passes" (#4135: PR #4125 merged at checks=pending:16)', () => {
    const FULL = { verifyNote: 'exit=0(passed) passed=lint,typecheck,unit failed=-', precheckNote: 'tsc=ok build=ok build-cli=ok build-server=ok' };
    const allPending = LAST_REQUIRED_CHECKS.map(pending);

    it('without --last, a full unit gate and a --build precheck wait for every check too: #4666 removed the path that rule replaced', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({ prs: [openPr()], checks: [allPending] });
      const { code, err } = runMain(fake, '--ci-timeout', '60');
      expect(code).toBe(124);
      expect(err).toContain(`(waiting for ${LAST_REQUIRED_CHECKS.join(', ')})`);
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
    });

    it('with --last, the same PR waits for every check and does not merge', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({ prs: [openPr()], checks: [allPending] });
      expect(runMain(fake, '--last', '--ci-timeout', '60').code).toBe(124);
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
    });

    it('with --last, passing means pass alone, and a job CI skipped is not merged past (#4926)', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({
        prs: [openPr()],
        checks: [fullCi({ 'E2E Tests': 'skipping' })],
        runJobs: { '555': [jobWithFailedStep(1, 'E2E Tests', 'Install dependencies')] },
      });
      const { code, err } = runMain(fake, '--last');
      expect(code).toBe(1);
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
      expect(err).toContain('skip は合格に数えない: E2E Tests');
      // A re-run would skip it again: none is sent, though this job's red step is one that is re-run (#4974),
      // so only the look at the skipped check holds it back.
      expect(fake.ghCalls('run rerun')).toHaveLength(0);
      expect(stages()).toContain('ci=fail');
    });

    it('a skipped check beside a failed one stops the run too, without the re-run (#4926)', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({ prs: [openPr()], checks: [fullCi({ Lint: 'fail', 'Unit Tests (shard 4/12)': 'skipping' })] });
      const { code, err } = runMain(fake);
      expect(code).toBe(1);
      expect(err).toContain('skip は合格に数えない: Unit Tests (shard 4/12)');
      expect(fake.ghCalls('run rerun')).toHaveLength(0);
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
    });

    it('with --last, a required check that is not registered yet is waited for: all registered and green is not enough', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({ prs: [openPr()], checks: [[pass('Lint')]] });
      const { code, err } = runMain(fake, '--last', '--ci-timeout', '60');
      expect(code).toBe(124);
      expect(err).toContain('Build (not registered)');
      expect(err).toContain('Unit Tests (not registered)');
      expect(err).toContain('Unit Tests (shard 1/12) (not registered)');
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
    });

    it('with --last, any one job that registers late holds it: the rest green is not the full CI', () => {
      recordReady(HEAD_A, FULL);
      for (const late of ['Security Audit', 'Unit Tests (shard 3/12)', 'Legacy tmux (<3.2) reading-mode no-op']) {
        const fake = fakeGit({ prs: [openPr()], checks: [fullCi().filter((check) => check.name !== late)] });
        const { code, err } = runMain(fake, '--last', '--ci-timeout', '60');
        expect(code).toBe(124);
        expect(err).toContain(`${late} (not registered)`);
        expect(fake.ghCalls('pr merge')).toHaveLength(0);
      }
    });

    it('with --last, does not merge when a required check settles as skipped (#4926)', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({
        prs: [openPr()],
        checks: [[pass('Lint')], fullCi({ Build: 'pending', 'Unit Tests': 'pending' }), fullCi({ 'Unit Tests': 'skipping' })],
      });
      expect(runMain(fake, '--last').code).toBe(1);
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
    });

    it('with --last, merges once the required checks have registered and passed', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({
        prs: [openPr()],
        checks: [[pass('Lint')], fullCi({ Build: 'pending', 'Unit Tests': 'pending' }), fullCi()],
      });
      expect(runMain(fake, '--last').code).toBe(0);
      expect(fake.ghCalls('pr merge')).toHaveLength(1);
    });

    it('without --last, a check that is not registered is waited for too (#4666)', () => {
      recordReady(HEAD_A, FULL);
      const fake = fakeGit({ prs: [openPr()], checks: [[pass('Lint')]] });
      const { code, err } = runMain(fake, '--ci-timeout', '60');
      expect(code).toBe(124);
      expect(err).toContain('Build (not registered)');
      expect(err).toContain('E2E Tests (not registered)');
      expect(fake.ghCalls('pr merge')).toHaveLength(0);
    });
  });
});
