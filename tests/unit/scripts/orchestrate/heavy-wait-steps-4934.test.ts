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
 * merge-train real repositories under os.tmpdir(), removed after each test. The changelog step is made to
 * fail, so that every caller stops after its precheck: nothing is pushed.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import { appendRecord, readRecords } from '../../../../scripts/orchestrate/run-log.mjs';
import { main as precheckMain, parseNote } from '../../../../scripts/orchestrate/precheck.mjs';
import { LAST_REQUIRED_CHECKS, main as mergePrMain } from '../../../../scripts/orchestrate/merge-pr.mjs';
import { main as mergeTrainMain } from '../../../../scripts/orchestrate/merge-train.mjs';
import { type Caller, type HeavyStepsObservation, type Related, type StepEvent, heavyStepsOracle } from './heavy-wait-steps-4934.oracle';
import { HEAD_A, fakeGit, openPr } from './pr-fake';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-heavy-wait-steps-4934-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 11, 22, 0, 0);
const OPTS = 'opts=base:origin/develop,kind:-,metrics:false,allow-removed:false,build:false';
const SOURCES: Record<Related, number> = { none: 0, narrow: 1, wide: 20 };

const sourceFiles = (related: Related) => Array.from({ length: SOURCES[related] }, (_, i) => `scripts/fixture/m${i}.mjs`);
const testFiles = (named: number) => Array.from({ length: named }, (_, i) => `tests/unit/many/t${i}.test.ts`);

/** The fakes every caller is given, and what they saw. */
function recorder() {
  const events: StepEvent[] = [];
  let clock = T0;
  return {
    events,
    /** Called for each command that is not git / gh. The changelog step fails; every other one passes. */
    step(command: string, args: string[]) {
      if (command === 'npx' && args[0] === 'tsc') events.push('tsc');
      if (command === 'npx' && args[0] === 'vitest') events.push(`vitest ${args[1]}` as StepEvent);
      return { status: args.includes('scripts/changelog-fragments.mjs') ? 1 : 0, stdout: '', stderr: '' };
    },
    deps: {
      waitHeavy: () => {
        events.push('wait');
      },
      acquireHeavyLock: () => {
        events.push('lock');
        return {
          acquired: true,
          waitedMs: 0,
          heldBy: null,
          release: () => {
            events.push('release');
          },
        };
      },
      sleep: (ms: number) => {
        clock += ms;
      },
      now: () => new Date(clock),
      log: () => {},
      error: () => {},
    },
  };
}

function observe(events: StepEvent[], runDir: string, issues: string): HeavyStepsObservation {
  const precheck = readRecords(runDir, issues).records.filter((r: { stage: string }) => r.stage === 'precheck').at(-1);
  const steps = parseNote(precheck?.note);
  if (steps.changelog !== 'fail') throw new Error(`the precheck of this row did not run: ${precheck?.note}`);
  return { events, related: steps.related, tests: steps.tests };
}

// --- alone and merge-pr: git is the fake ------------------------------------

function fakeRun(caller: Caller, related: Related, named: number): HeavyStepsObservation {
  const issues = '3477';
  const runDir = path.join(tmp, 'runs', '2026-12-22');
  const worktree = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(worktree, 'dev-reports', 'module-reference'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dev-reports', 'module-reference', 'issue-3477.md'), '追記なし\n');
  const rec = recorder();
  const fake = fakeGit({
    changed: ['docs/x.md', 'changelog.d/3477.md', ...sourceFiles(related)],
    prs: [openPr()],
    behind: caller === 'merge-pr-refresh',
  });
  const deps = {
    ...rec.deps,
    run: (command: string, args: string[], opts?: Parameters<typeof fake.run>[2]) =>
      command === 'git' || command === 'gh' ? fake.run(command, args, opts) : rec.step(command, args),
    findTestsNaming: () => testFiles(named),
    estimateRelatedTests: () => 0,
    home: tmp,
  };
  const argv = ['--run-dir', runDir, '--issues', issues, '--issue', issues, '--worktree', worktree];
  if (caller === 'alone') {
    precheckMain(argv, deps);
  } else {
    // Without a refresh, only a HEAD whose precheck did not pass is prechecked again; its line gives the options (#4617).
    const before = caller === 'merge-pr' ? 'fail' : 'ok';
    for (const stage of ['verify', 'review', 'findings']) {
      appendRecord(runDir, issues, { issue: 3477, stage, result: 'ok', head: HEAD_A, note: stage === 'verify' ? 'exit=0(passed) passed=lint failed=-' : '' });
    }
    appendRecord(runDir, issues, { issue: 3477, stage: 'precheck', result: before, head: HEAD_A, note: `tsc=${before} tests=ok ${OPTS}` });
    mergePrMain(argv, { ...deps, lockRoot: path.join(tmp, 'locks') } as Parameters<typeof mergePrMain>[1]);
    if (fake.gitCalls('push').length > 0) throw new Error('merge-pr pushed: its precheck was to fail');
  }
  return observe(rec.events, runDir, issues);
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
function trainRun(related: Related, named: number): HeavyStepsObservation {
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
  const rec = recorder();
  mergeTrainMain(['--run-dir', runDir, '--issues', issues, '--queue', String(issue), '--poll', '30'], {
    ...rec.deps,
    run: (command: string, args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => {
      if (command === 'git') return realGit(args, opts);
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
  if (g(repo, 'ls-remote', 'origin', 'refs/heads/train/*') !== '') throw new Error('merge-train pushed: its precheck was to fail');
  return observe(rec.events, path.join(runDir, 'train'), issues);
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
