#!/usr/bin/env node
/**
 * `/orchestrate` 6-2 / 6-3: refresh the PR on develop, wait for the CI it
 * needs, squash-merge it and close the Issue (Issue #3477, PR 3).
 *
 * In order, stopping at the first that does not hold:
 *   1. the PR is not merged yet — a merged PR is not merged again; the run only
 *      records the merge (if missing) and closes the Issue (if still open), so a
 *      rerun after a crash ends where the first run would have;
 *   2. the tree is clean (exit 2);
 *   3. the run record has verify / review / findings for the work HEAD
 *      (pr-common.mjs REQUIRED_RECORDS, judged by run-log.mjs `unmetStage` like
 *      `status`) and the fragments are there (6-4);
 *   4. 6-2's refresh, when develop has moved: `git merge origin/develop` (a
 *      conflict is aborted and left to the orchestrator — 6-2 resolves it by
 *      meaning). Then, on whatever HEAD is to be merged — refreshed here, pushed
 *      by publish-pr.mjs after a refresh, or not pushed yet — the conflict-marker
 *      sweep over every tracked file, and precheck.mjs (tsc, `vitest related`
 *      over the imports, the tests naming a changed path, the guards …) unless
 *      the run record already has `precheck=ok` for that very HEAD. On the HEAD
 *      this run's own refresh made, precheck gets `--heavy-to-ci` (#4265): the
 *      wide steps are recorded `=ci` and left to the PR's CI on that HEAD
 *      (step 5), not waited for here; the light steps and the narrow `related` /
 *      `tests` run and stop the push as before. The precheck waits before each
 *      vitest step it runs, and each of them takes `cpu.heavy` (#4934).
 *      Without a refresh in this run the precheck takes the lock as before. Only then
 *      `git push`;
 *   5. the PR's checks (6-3): no `fail` / `cancel` in `bucket` — a red run is re-run
 *      at most once per HEAD, and only when the PR's diff is safe and every failed job is
 *      a failure at exactly one E1–E3 step (`judgeRerun`, #4974; prepare stages, not test
 *      reds). It is re-run only after its run has finished: GitHub refuses a run still
 *      going, and an early failure is always inside one (#4162). The rerun is recorded in
 *      the `ci` stage (`rerun=<id> why=<E1..E3>`), so an execution after a crash does not
 *      send a second one. That wait is under --ci-timeout, and a base or PR head that moves during it stops
 *      the run; a `skipping` check is not a passed one (#4926): it stops the run at once, before the re-run is
 *      judged, because a re-run would skip it again; every check is `pass` and LAST_REQUIRED_CHECKS have
 *      registered
 *      (`gh pr checks` lists only what has registered). This is the default of every call, a
 *      `--queue` entry included; `--last` is accepted and changes nothing, and there is no form
 *      that waits for less (#4666, docs/orchestrate/ci-merge.md 6-2). --register-timeout bounds the time until this
 *      HEAD has any check at all, and --ci-timeout runs from then (#4148). Every look reads the
 *      checks, judges them, reads green attempts and then fetches the base: a base that moved
 *      during the wait, that read included, stops the run with exit 4, because this HEAD no
 *      longer is the combination that would land (a rerun refreshes it, step 4). A fetch that
 *      fails is asked again at the next look and never merges on an unread base;
 *   6. `gh pr merge --squash --match-head-commit <HEAD>`, recorded in the
 *      `merge` stage, then `gh issue close` unless `--close -`.
 *
 * `--item <work item>` (#3883): one PR of an Issue that has several. Every
 * record it reads is that work item's, every record it writes (and the
 * precheck it runs) carries it, so the other PRs of the Issue neither stop
 * nor pass it — another PR's full `unit` gate does not spare this one's wait
 * for `Unit Tests`. An Issue with several PRs is not closed by the merge of
 * one: with `--item` the Issue stays open unless `--close <N>` is given (the
 * last PR's call).
 *
 * `git push` here and in publish-pr.mjs goes through pr-common.mjs pushHead (#4162), which sends the
 * checked SHA by itself, so a local HEAD that moved since does not go out.
 *
 * `--queue <entry,...>` (#4277): the entries `<issue>[/<item>][@<pr>]` one after another in this one
 * process, each through the same steps 1-6. Every entry is resolved (PR → branch → worktree) before
 * anything is written; exit 4 is retried (five times, at once), any other non-zero stops the queue — exit 3
 * too: the budget of its waits is the whole queue's (#4934 S1b). The queue's state is the run record's `queue` lines (run-log.mjs
 * LOG_STAGES: no HEAD, not progress). docs/orchestrate/ci-merge.md#6-2-マージの列--queue
 *
 * One merge at a time per base: every merge-pr — one PR or a queue — holds the merge lock
 * `merge.<owner>.<repo>.<base>` (machine-lock-sync.mjs: tickets, first come first served) for its
 * whole run. The process that holds it is a process group of its own (the command re-starts itself
 * detached, `CM_MERGE_PR_INNER`), and the lock is recovered only when no process of the group is
 * left, so a push or merge its dead parent left running is never overlapped. A holder that died
 * while writing (`phase` push / merge / close) leaves an unresolved record beside the lock: every
 * later merge-pr on that base stops until a run that names that PR has finished it.
 *
 * The waits for the machine's other heavy runs and for cpu.heavy share one budget of 120 s per holding of
 * the merge lock (resource-budget.mjs, #4934 S1b). When it runs out, or `ps` / cpu.heavy cannot be read,
 * nothing is checked, pushed or merged any more: exit 3, with `held=<stage> reason=…` on stderr and in the
 * queue's line.
 *
 * Exit code: 0 merged (or already merged), 1 a condition or a command failed,
 * 2 usage error or a dirty tree, 3 the precheck is on hold, 4 the base moved during the CI wait,
 * 124 no CI registered within --register-timeout, or it did not settle within --ci-timeout.
 *
 * Usage:
 *   node scripts/orchestrate/merge-pr.mjs --run-dir <dir> --issues <range> --issue <N> --worktree <path>
 *        [--pr <number>] [--branch <name>] [--base develop] [--repo Kewton/CommandMate]
 *        [--close <N|->] [--last] [--unit-related] [--ci-timeout <sec>] [--register-timeout <sec>] [--poll <sec>] [--item <work item>]
 *        [--merge-lock-timeout <sec>]
 *   node scripts/orchestrate/merge-pr.mjs --run-dir <dir> --issues <range> --queue <issue[/item][@pr],...>
 *        [--close -] [--last] [--unit-related] [--base …] [--repo …] [--ci-timeout …] [--register-timeout …] [--poll …] [--merge-lock-timeout <sec>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendRecord, findLatest, inItem, latestByStage, precheckFor, readRecords, unmetStage } from './run-log.mjs';
import { verifyEnvState } from './env-manifest.mjs';
import {
  UNNAMED_HOLD,
  askWait,
  budgetOf,
  budgetProblem,
  entryWaits,
  holdFields,
  rerunHint,
  waitHold,
  waitWithoutBudget,
} from './resource-budget.mjs';
import { itemProblem } from './execution-key.mjs';
import { acquireMachineLockSync, describeOwner, lockPathOf, readHolder } from './machine-lock-sync.mjs';
import { readTableInput } from './table-read.mjs';
import { readSeal, sealPath, sealStep4 } from './table-seal.mjs';
import { originUrlProblem, recoverGate, tableGate } from './table-permit.mjs';
import {
  BUILD_STEPS,
  TO_CI,
  budgetedPrecheckDeps,
  findTestsNaming,
  machineLockRoot,
  main as runPrecheck,
  optionsFromNote,
  parseNote,
  passedGates,
} from './precheck.mjs';
import {
  DEFAULT_BASE_BRANCH,
  DEFAULT_REPO,
  defaultRun,
  defaultSleep,
  dirtyPaths,
  fragmentProblems,
  ghJson,
  ghWrite,
  git,
  itemOption,
  lines,
  markerFiles,
  missingRecords,
  prsOfBranch,
  withGhRetry,
  workHeadOf,
} from './pr-common.mjs';

export const DEFAULT_CI_TIMEOUT_SEC = 3600;
/** Until a pushed HEAD has any check: GitHub creating the run is not the CI being slow (#4148). */
export const DEFAULT_REGISTER_TIMEOUT_SEC = 600;
export const DEFAULT_POLL_SEC = 30;
export const BASE_MOVED_EXIT = 4;
export const HELD_EXIT = 3;
/** The merge lock's wait (#4277): the default, and the cap a ticket's deadline may be given. */
export const DEFAULT_MERGE_LOCK_TIMEOUT_SEC = 14400;
export const MAX_MERGE_LOCK_TIMEOUT_SEC = 86400;
/** `--queue`'s retries of one entry (#4277): exit 4 five times, at once. A hold (exit 3) is not retried under the lock (#4934 S1b). */
export const QUEUE_RETRIES = { [BASE_MOVED_EXIT]: { max: 5, waitSec: 0 } };
/** The phases in which the merge lock's holder writes outside: a holder that died in one leaves the write unconfirmed. */
export const WRITE_PHASES = ['push', 'merge', 'close'];
/** Set in the inner process (its own process group) the command re-starts itself as (#4277). */
export const INNER_ENV = 'CM_MERGE_PR_INNER';
export const BUILD_CHECK = 'Build';
export const UNIT_CHECK = 'Unit Tests';
/**
 * What every merge waits to see registered (#4666: the default; `--last` is the same): every job of .github/workflows/ci-pr.yml, a matrix
 * expanded, because `gh pr checks` lists only what has registered and a job registered late
 * would otherwise be merged past (#4135). merge-pr.test.ts fails when this and the workflow differ.
 */
export const LAST_REQUIRED_CHECKS = [
  'CLAUDE.md size check',
  'orchestrate.md size check',
  'Control character check',
  'Token discipline (raw palette guard + token existence)',
  'Route export guard',
  'Legacy tmux (<3.2) reading-mode no-op',
  'Lint',
  'Type Check',
  'Unit Tests (shard 1/12)',
  'Unit Tests (shard 2/12)',
  'Unit Tests (shard 3/12)',
  'Unit Tests (shard 4/12)',
  'Unit Tests (shard 5/12)',
  'Unit Tests (shard 6/12)',
  'Unit Tests (shard 7/12)',
  'Unit Tests (shard 8/12)',
  'Unit Tests (shard 9/12)',
  'Unit Tests (shard 10/12)',
  'Unit Tests (shard 11/12)',
  'Unit Tests (shard 12/12)',
  UNIT_CHECK,
  'Integration Tests',
  'E2E Tests (shard 1/3)',
  'E2E Tests (shard 2/3)',
  'E2E Tests (shard 3/3)',
  'E2E Tests',
  BUILD_CHECK,
  'Security Audit',
];
/**
 * The checks that may be `skipping` and still count as passed, by name (#4926). None today: the only
 * `if` on a job of ci-pr.yml is the aggregates' `always()`, so a skipped check is one that did not
 * run. A job given a condition later is named here (docs/orchestrate/ci-merge.md 6-2).
 */
const MAY_SKIP = [];
export const SKIP_NOT_PASSED = 'skip は合格に数えない';

/** The squash commit's subject: the PR title ending in `(#<PR>)`, once. */
export function squashSubject(title, number) {
  const t = String(title ?? '').trim();
  if (!t) return '';
  return t.endsWith(`(#${number})`) ? t : `${t} (#${number})`;
}

/**
 * 6-3 over `gh pr checks --json name,bucket,link`. A check that was skipped is among `failed`
 * unless MAY_SKIP names it: waiting does not change it (#4926).
 *
 * @param {{ name: string, bucket: string, link?: string }[]} checks
 * @param {{ needBuild: boolean, needUnit: boolean, last: boolean, required?: string[] }} need
 * @returns {{ state: 'fail' | 'pending' | 'ok', failed: typeof checks, waiting: string[], summary: string }}
 */
export function judgeChecks(checks, { needBuild, needUnit, last, required = [] }) {
  const counts = {};
  for (const check of checks) counts[check.bucket] = (counts[check.bucket] ?? 0) + 1;
  const summary = Object.entries(counts).map(([bucket, n]) => `${bucket}:${n}`).join(',') || 'none';
  const settledOk = (check) => check.bucket === 'pass' || (check.bucket === 'skipping' && MAY_SKIP.includes(check.name));
  const failed = checks.filter((check) => ['fail', 'cancel', 'skipping'].includes(check.bucket) && !settledOk(check));
  if (failed.length > 0) return { state: 'fail', failed, waiting: [], summary };
  if (checks.length === 0) return { state: 'pending', failed, waiting: ['(no checks yet)'], summary };
  const waiting = [];
  const passed = (name) => checks.some((check) => check.name === name && check.bucket === 'pass');
  if (last) {
    waiting.push(...checks.filter((check) => !settledOk(check)).map((check) => check.name));
    waiting.push(...required.filter((name) => !checks.some((check) => check.name === name)).map((name) => `${name} (not registered)`));
  } else {
    if (needBuild && !passed(BUILD_CHECK)) waiting.push(BUILD_CHECK);
    if (needUnit && !passed(UNIT_CHECK)) waiting.push(UNIT_CHECK);
  }
  return { state: waiting.length > 0 ? 'pending' : 'ok', failed, waiting, summary };
}

/** Of judgeChecks' `failed`, the skipped ones: a re-run skips them again, so none is sent for them (#4926). */
export function skippedOf(failed) {
  return failed.filter((check) => check.bucket === 'skipping');
}

/** Workflow run ids in the checks' links (`…/actions/runs/<id>/job/<id>`). */
export function runIdsOf(checks) {
  return [...new Set(checks.map((check) => /\/actions\/runs\/(\d+)/.exec(check.link ?? '')?.[1]).filter(Boolean))];
}

/** GitHub's answer to a re-run of a run still going: not sent, so it is asked again once the run ends (#4162). */
const RUN_STILL_GOING = /already running/i;

/** Of the run ids, those a check still pending belongs to: GitHub would refuse their re-run (#4162). */
export function runsStillGoing(checks, ids) {
  const going = runIdsOf(checks.filter((check) => check.bucket === 'pending'));
  return ids.filter((id) => going.includes(id));
}

/**
 * The failed jobs and their red steps as read for `ids`, for the stop messages of 6-3
 * (#4974 review). No I/O; never throws, whatever shape the answers have.
 */
function describeFailedJobs(reads, ids) {
  const list = Array.isArray(ids) ? ids : [];
  const source = reads && typeof reads === 'object' ? reads : {};
  const out = [];
  for (const id of list) {
    const jobsRead = source[id]?.jobs;
    if (!jobsRead || typeof jobsRead !== 'object' || jobsRead.status !== 0 || typeof jobsRead.stdout !== 'string') {
      out.push(`run ${id}: jobs unreadable`);
      continue;
    }
    let page;
    try {
      page = JSON.parse(jobsRead.stdout);
    } catch {
      out.push(`run ${id}: jobs unreadable`);
      continue;
    }
    if (!page || typeof page !== 'object' || !Array.isArray(page.jobs)) {
      out.push(`run ${id}: jobs unreadable`);
      continue;
    }
    const failed = page.jobs.filter((job) => job?.conclusion !== 'success' && job?.conclusion !== 'skipped');
    if (failed.length === 0) {
      out.push(`run ${id}: no failed job`);
      continue;
    }
    for (const job of failed) {
      const name = typeof job?.name === 'string' ? job.name : '(unnamed)';
      if (!Array.isArray(job?.steps)) {
        out.push(`${name}(steps unreadable)`);
        continue;
      }
      const red = job.steps.filter((step) => step?.conclusion !== 'success' && step?.conclusion !== 'skipped');
      if (red.length === 0) {
        out.push(`${name}(no-red-step)`);
        continue;
      }
      const steps = red
        .map((step) => {
          const stepName = typeof step?.name === 'string' ? step.name : '(unnamed)';
          return `${stepName}:${String(step?.conclusion)}`;
        })
        .join(',');
      out.push(`${name}(${steps})`);
    }
  }
  return out.join('; ');
}

/**
 * 6-3's re-run decision (#4974, hole 1; disposition-plan-4974 §A, goal-4974-b §1).
 *
 * Takes what was read and answers whether one `gh run rerun --failed` may be sent, why
 * (`E1`..`E3`), or the condition that stops it. No I/O: the caller reads and sends.
 * All conditions must hold:
 *   1. the PR's diff (`git diff --no-renames --name-only -z <base>...<head>`) is readable
 *      and touches none of package.json, package-lock.json, npm-shrinkwrap.json, .npmrc,
 *      binding.gyp at the repository root nor anything under .github/;
 *   2. every red check names a run and a job (`…/actions/runs/<id>/job/<id>`), once, and
 *      those pairs are in 1:1 with the failed jobs read (conclusion neither success nor
 *      skipped);
 *   3. every run involved is `completed`, at `head`, `.github/workflows/ci-pr.yml`,
 *      `pull_request`, `run_attempt` 1;
 *   4. every run involved has at least one failed job, and its `total_count` equals the
 *      jobs received;
 *   5. every failed job is `failure`, with exactly one step whose conclusion is neither
 *      success nor skipped, that step is `failure`, and its name is E1 (`Set up job`),
 *      E2 (`Checkout` or `Setup Node.js`) or E3 (`Install dependencies`). A failed
 *      `Unit Tests` / `E2E Tests` summary job is left out only when its red step is
 *      `Require every shard to pass` and the same run has at least one failed shard of
 *      its own group, every one of them meeting 5.
 * Anything unreadable, not JSON, or of another shape stops it; never a reason to send.
 *
 * @param {{
 *   head: string,
 *   diff: { status: number, stdout: string } | null,
 *   failed: { name?: string, link?: string | null }[],
 *   runs: Record<string, { info?: { status: number, stdout: string } | null, jobs?: { status: number, stdout: string } | null } | undefined>,
 * }} input
 * @returns {{ send: true, why: string[], runIds: string[], jobs: { runId: string, jobId: string, name: string, step: string, why: string }[] }
 *   | { send: false, condition: string, reason: string, paths?: string[], check?: string, run?: string, job?: string,
 *       missing?: string[], extra?: string[], jobs?: object[] }}
 */
export function judgeRerun(input) {
  const stop = (condition, reason, extra = {}) => ({ send: false, condition, reason, ...extra });
  const brief = (job) => ({
    runId: job.runId,
    jobId: String(job.jobId),
    name: job.name,
    conclusion: job.conclusion,
    redSteps: job.steps
      .filter((step) => step.conclusion !== 'success' && step.conclusion !== 'skipped')
      .map((step) => ({ name: step.name, conclusion: step.conclusion })),
  });
  const { head, diff, failed, runs } = input ?? {};

  // 1. The diff, read with --no-renames: a rename shows both its old and its new path, and a deletion shows its path.
  if (!diff || typeof diff !== 'object' || diff.status !== 0 || typeof diff.stdout !== 'string') {
    return stop('diff', 'unreadable');
  }
  const guarded = diff.stdout
    .split('\0')
    .filter((file) => file !== '')
    .filter(
      (file) =>
        file === 'package.json' ||
        file === 'package-lock.json' ||
        file === 'npm-shrinkwrap.json' ||
        file === '.npmrc' ||
        file === 'binding.gyp' ||
        file.startsWith('.github/')
    );
  if (guarded.length > 0) return stop('diff', 'guarded', { paths: guarded });

  // 2a. Every red check names a run and a job, and no two name the same job.
  if (!Array.isArray(failed) || failed.length === 0) return stop('checks', 'none');
  const pairs = [];
  const pairKeys = new Set();
  const runIds = [];
  for (const check of failed) {
    const link =
      typeof check?.link === 'string'
        ? /\/actions\/runs\/(\d+)\/job\/(\d+)(?:[/?#]|$)/.exec(check.link)
        : null;
    if (!link) return stop('checks', 'link', { check: check?.name ?? '(unknown)' });
    const runId = link[1];
    const jobId = link[2];
    const key = `${runId}:${jobId}`;
    if (pairKeys.has(key)) {
      return stop('checks', 'duplicate', { check: check.name ?? '(unknown)', run: runId, job: jobId });
    }
    pairKeys.add(key);
    pairs.push({ runId, jobId });
    if (!runIds.includes(runId)) runIds.push(runId);
  }

  // 3 and 4. Each run involved, then its attempt-1 jobs.
  const runReads = runs && typeof runs === 'object' ? runs : {};
  const failedJobs = [];
  for (const runId of runIds) {
    const read = runReads[runId];
    const info = read?.info;
    if (!info || typeof info !== 'object' || info.status !== 0 || typeof info.stdout !== 'string') {
      return stop('run', 'unreadable', { run: runId });
    }
    let meta;
    try {
      meta = JSON.parse(info.stdout);
    } catch {
      return stop('run', 'unreadable', { run: runId });
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return stop('run', 'shape', { run: runId });
    if (
      typeof meta.status !== 'string' ||
      typeof meta.head_sha !== 'string' ||
      typeof meta.path !== 'string' ||
      typeof meta.event !== 'string' ||
      typeof meta.run_attempt !== 'number'
    ) {
      return stop('run', 'shape', { run: runId });
    }
    if (meta.status !== 'completed') return stop('run', 'status', { run: runId });
    if (meta.head_sha !== head) return stop('run', 'head', { run: runId });
    if (meta.path !== '.github/workflows/ci-pr.yml') return stop('run', 'path', { run: runId });
    if (meta.event !== 'pull_request') return stop('run', 'event', { run: runId });
    if (meta.run_attempt !== 1) return stop('run', 'attempt', { run: runId });

    const jobsRead = read?.jobs;
    if (!jobsRead || typeof jobsRead !== 'object' || jobsRead.status !== 0 || typeof jobsRead.stdout !== 'string') {
      return stop('jobs', 'unreadable', { run: runId });
    }
    let page;
    try {
      page = JSON.parse(jobsRead.stdout);
    } catch {
      return stop('jobs', 'unreadable', { run: runId });
    }
    if (!page || typeof page !== 'object' || Array.isArray(page)) return stop('jobs', 'shape', { run: runId });
    if (
      typeof page.total_count !== 'number' ||
      !Number.isInteger(page.total_count) ||
      page.total_count < 0 ||
      !Array.isArray(page.jobs)
    ) {
      return stop('jobs', 'shape', { run: runId });
    }
    if (page.total_count !== page.jobs.length) return stop('jobs', 'total-count', { run: runId });
    const ids = new Set();
    for (const job of page.jobs) {
      const shaped =
        job &&
        typeof job === 'object' &&
        !Array.isArray(job) &&
        typeof job.id === 'number' &&
        Number.isInteger(job.id) &&
        job.id > 0 &&
        typeof job.name === 'string' &&
        (typeof job.conclusion === 'string' || job.conclusion === null) &&
        Array.isArray(job.steps) &&
        job.steps.every(
          (step) =>
            step &&
            typeof step === 'object' &&
            !Array.isArray(step) &&
            typeof step.name === 'string' &&
            (typeof step.conclusion === 'string' || step.conclusion === null)
        );
      if (!shaped) return stop('jobs', 'shape', { run: runId });
      if (ids.has(job.id)) return stop('checks', 'pairing', { run: runId, job: String(job.id), jobs: [] });
      ids.add(job.id);
    }
    const runFailed = page.jobs.filter((job) => job.conclusion !== 'success' && job.conclusion !== 'skipped');
    if (runFailed.length === 0) return stop('jobs', 'none-failed', { run: runId });
    for (const job of runFailed) {
      failedJobs.push({
        runId,
        jobId: String(job.id),
        name: job.name,
        conclusion: job.conclusion,
        steps: job.steps,
      });
    }
  }

  // 2b. The red checks and the failed jobs read are in 1:1.
  const readPairKeys = new Set(failedJobs.map((job) => `${job.runId}:${job.jobId}`));
  const missing = pairs.filter((pair) => !readPairKeys.has(`${pair.runId}:${pair.jobId}`));
  const extra = failedJobs.filter((job) => !pairKeys.has(`${job.runId}:${job.jobId}`));
  if (missing.length > 0 || extra.length > 0) {
    return stop('checks', 'pairing', {
      missing: missing.map((pair) => `${pair.runId}:${pair.jobId}`),
      extra: extra.map((job) => `${job.runId}:${job.jobId}`),
      jobs: failedJobs.map(brief),
    });
  }

  // 5. Every failed job is a failure at exactly one red step, whose name is E1, E2 or E3.
  for (const job of failedJobs) {
    if (job.conclusion !== 'failure') {
      return stop('stage', 'job-conclusion', { jobs: [brief(job)] });
    }
  }
  const classified = [];
  for (const job of failedJobs) {
    const red = job.steps.filter((step) => step.conclusion !== 'success' && step.conclusion !== 'skipped');
    if (red.length !== 1) return stop('stage', 'step-count', { jobs: failedJobs.map(brief) });
    const step = red[0];
    if (step.conclusion !== 'failure') return stop('stage', 'step-conclusion', { jobs: failedJobs.map(brief) });
    let why = null;
    if (step.name === 'Set up job') why = 'E1';
    else if (step.name === 'Checkout' || step.name === 'Setup Node.js') why = 'E2';
    else if (step.name === 'Install dependencies') why = 'E3';
    if (why) {
      classified.push({ ...job, why, kind: 'stage', stepName: step.name });
    } else if ((job.name === 'Unit Tests' || job.name === 'E2E Tests') && step.name === 'Require every shard to pass') {
      classified.push({ ...job, why, kind: 'summary', stepName: step.name });
    } else {
      return stop('stage', 'step-name', { jobs: failedJobs.map(brief) });
    }
  }
  const shardPattern = {
    'Unit Tests': /^Unit Tests \(shard \d+\/\d+\)$/,
    'E2E Tests': /^E2E Tests \(shard \d+\/\d+\)$/,
  };
  for (const summary of classified.filter((job) => job.kind === 'summary')) {
    const shards = failedJobs.filter((job) => job.runId === summary.runId && shardPattern[summary.name].test(job.name));
    if (shards.length === 0) return stop('stage', 'summary', { jobs: failedJobs.map(brief) });
    const allStage = shards.every((shard) =>
      classified.some((job) => job.runId === shard.runId && job.jobId === shard.jobId && job.kind === 'stage')
    );
    if (!allStage) return stop('stage', 'summary', { jobs: failedJobs.map(brief) });
  }
  const stageJobs = classified.filter((job) => job.kind === 'stage');
  if (stageJobs.length === 0) return stop('stage', 'summary', { jobs: failedJobs.map(brief) });
  return {
    send: true,
    why: [...new Set(stageJobs.map((job) => job.why))].sort(),
    runIds,
    jobs: stageJobs.map((job) => ({
      runId: job.runId,
      jobId: job.jobId,
      name: job.name,
      step: job.stepName,
      why: job.why,
    })),
  };
}

/** Whether the contract's test gate was `unit-related` (verify.yaml's or the contract's, wait-verify.mjs's note). */
export function judgedByUnitRelated(verifyRecord) {
  return passedGates(verifyRecord).some((gate) => gate === 'unit-related' || gate === 'unit-related@contract');
}

/**
 * Whether the verification ran the whole unit suite: verify.yaml's `unit`
 * gate passed. A contract-defined `unit@contract` runs the contract's command,
 * not verify.yaml's, so it does not count; `unit-related` and a refactor's
 * lint / typecheck do not either. Anything short of it waits for CI's `Unit Tests`.
 */
export function ranFullUnit(verifyRecord) {
  return passedGates(verifyRecord).includes('unit');
}

/**
 * Whether a precheck record left a heavy step to the PR's CI (`<step>=ci`, `--heavy-to-ci`, #4265).
 * Such a HEAD waits for CI's `Unit Tests`: no local run tested its tree.
 */
export function leftHeavyToCi(precheckRecord) {
  if (!precheckRecord) return false;
  return Object.values(parseNote(precheckRecord.note)).includes(TO_CI);
}

/** Whether a precheck record built everything CI's `Build` builds (`build`, `build:cli`, `build:server`). */
export function builtLikeCi(precheckRecord) {
  if (!precheckRecord || precheckRecord.result !== 'ok') return false;
  const steps = parseNote(precheckRecord.note);
  return BUILD_STEPS.every((step) => steps[step] === 'ok');
}

const USAGE = `Usage:
  node scripts/orchestrate/merge-pr.mjs --run-dir <dir> --issues <range> --issue <N> --worktree <path>
       [--pr <number>] [--branch <name>] [--base ${DEFAULT_BASE_BRANCH}] [--repo ${DEFAULT_REPO}]
       [--close <N|->] [--last] [--unit-related] [--ci-timeout <sec>] [--register-timeout <sec>] [--poll <sec>] [--item <work item>]
       [--merge-lock-timeout <sec>]
  node scripts/orchestrate/merge-pr.mjs --run-dir <dir> --issues <range> --queue <issue[/item][@pr],...>
       [--close -] [--last] [--unit-related] [--base …] [--repo …] [--ci-timeout …] [--register-timeout …] [--poll …] [--merge-lock-timeout <sec>]`;

const FLAGS = {
  '--run-dir': 'runDir',
  '--issues': 'issues',
  '--issue': 'issue',
  '--worktree': 'worktree',
  '--pr': 'pr',
  '--branch': 'branch',
  '--base': 'base',
  '--repo': 'repo',
  '--close': 'close',
  '--ci-timeout': 'ciTimeout',
  '--register-timeout': 'registerTimeout',
  '--poll': 'poll',
  '--item': 'item',
  '--queue': 'queue',
  '--merge-lock-timeout': 'mergeLockTimeout',
};
/** The single-PR flags `--queue` replaces (each entry names its own). */
const SINGLE_ONLY = ['--issue', '--worktree', '--pr', '--branch', '--item'];
const ENTRY_PATTERN = /^(\d+)(?:\/([^@/,\s]+))?(?:@(\d+))?$/;

/**
 * `--queue`'s entries: `<issue>[/<item>][@<pr>]`, comma-separated (#4277).
 *
 * @returns {{ entries: { text: string, issue: number, item: string | null, pr: number | null }[] } | { error: string }}
 */
export function parseQueue(text) {
  const entries = [];
  for (const raw of String(text ?? '').split(',')) {
    const part = raw.trim();
    const m = ENTRY_PATTERN.exec(part);
    if (!m) return { error: `--queue: ${part || '(empty)'} is not <issue>[/<item>][@<pr>]` };
    const problem = itemProblem(m[2]);
    if (problem) return { error: `--queue: ${part}: ${problem}` };
    entries.push({ text: part, issue: Number(m[1]), item: m[2] ?? null, pr: m[3] ? Number(m[3]) : null });
  }
  // Two entries are one unit when nothing tells their PRs apart; two named PRs of one Issue are two (#4277, review 2 finding 4).
  const seen = new Set();
  for (const entry of entries) {
    const key = `${entry.issue}/${entry.item ?? ''}@${entry.pr ?? '?'}`;
    if (seen.has(key)) return { error: `--queue: ${entry.text} is given twice` };
    seen.add(key);
  }
  for (const entry of entries.filter((e) => e.pr === null)) {
    if (entries.some((other) => other !== entry && other.issue === entry.issue && other.item === entry.item)) {
      return { error: `--queue: ${entry.text} and another entry are the same unit — name each PR (${entry.issue}${entry.item ? `/${entry.item}` : ''}@<pr>)` };
    }
  }
  return { entries };
}
/** `--last` sets what is already the default (#4666): accepted so the callers that name it keep working. */
const SWITCHES = { '--last': 'last', '--unit-related': 'unitRelated' };

/** The merge lock of a base (#4277): `merge.<owner>.<repo>.<base>` in the lock name's alphabet, 64 characters at most. */
export function mergeLockName(repo, base) {
  const name = `merge.${repo}.${base}`.replace(/\//g, '.').replace(/[^A-Za-z0-9_.-]/g, '_');
  if (name.length <= 64) return name;
  return `${name.slice(0, 51)}.${crypto.createHash('sha1').update(name).digest('hex').slice(0, 12)}`;
}

export function parseArgs(argv) {
  const options = {
    base: DEFAULT_BASE_BRANCH,
    repo: DEFAULT_REPO,
    // Every merge waits for the whole CI (#4666, ci-merge.md 6-2); nothing turns it off.
    last: true,
    unitRelated: false,
    ciTimeout: String(DEFAULT_CI_TIMEOUT_SEC),
    registerTimeout: String(DEFAULT_REGISTER_TIMEOUT_SEC),
    poll: String(DEFAULT_POLL_SEC),
    mergeLockTimeout: String(DEFAULT_MERGE_LOCK_TIMEOUT_SEC),
    close: /** @type {string | undefined} */ (undefined),
    queue: /** @type {string | undefined} */ (undefined),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (SWITCHES[arg]) options[SWITCHES[arg]] = true;
    else if (FLAGS[arg] && i + 1 < argv.length) options[FLAGS[arg]] = argv[++i];
    else return { error: `unknown or incomplete argument: ${arg}` };
  }
  if (options.queue !== undefined) {
    for (const flag of ['--run-dir', '--issues']) {
      if (!options[FLAGS[flag]]) return { error: `${flag} is required` };
    }
    const combined = SINGLE_ONLY.find((flag) => options[FLAGS[flag]] !== undefined);
    if (combined) return { error: `--queue cannot be combined with ${combined} (each entry names its own)` };
    if (options.close !== undefined && options.close !== '-') return { error: `--queue takes --close - or none (got --close ${options.close})` };
    // The entries are read by main (parseQueue), so orchestrate.md's `--queue "$MERGE_ISSUES"` can be checked as written.
    options.item = null;
    return { options };
  }
  for (const flag of ['--run-dir', '--issues', '--issue', '--worktree']) {
    if (!options[FLAGS[flag]]) return { error: `${flag} is required` };
  }
  const item = itemOption(options);
  if ('error' in item) return { error: item.error };
  options.item = item.item;
  // One PR of several does not close the Issue; the last one's call names it (#3883).
  options.close = options.close ?? (options.item ? '-' : options.issue);
  return { options };
}

/** Values a shell would have expanded; parseArgs takes `$issue` as written so orchestrate.md's calls can be checked. */
export function validate(options) {
  if (!/^\d+$/.test(options.issue)) return `--issue must be an Issue number (got ${options.issue})`;
  if (options.close !== '-' && !/^\d+$/.test(options.close)) return `--close must be an Issue number or - (got ${options.close})`;
  if (options.pr !== undefined && !/^\d+$/.test(options.pr)) return `--pr must be a PR number (got ${options.pr})`;
  return validateShared(options);
}

/** What one PR and a queue check alike. */
function validateShared(options) {
  for (const flag of ['--ci-timeout', '--register-timeout', '--poll', '--merge-lock-timeout']) {
    if (!/^\d+$/.test(options[FLAGS[flag]])) return `${flag} must be seconds (got ${options[FLAGS[flag]]})`;
  }
  if (Number(options.mergeLockTimeout) > MAX_MERGE_LOCK_TIMEOUT_SEC) {
    return `--merge-lock-timeout must be at most ${MAX_MERGE_LOCK_TIMEOUT_SEC} (got ${options.mergeLockTimeout})`;
  }
  return null;
}

/**
 * @param {string[]} argv
 * @param {{
 *   run?: typeof defaultRun,
 *   sleep?: (ms: number) => void,
 *   now?: () => Date,
 *   findTestsNaming?: typeof findTestsNaming,
 *   acquireHeavyLock?: (timeoutMs: number) => { acquired: boolean, waitedMs: number, heldBy: string | null, release: () => void },
 *   estimateRelatedTests?: (worktree: string, sources: string[]) => number,
 *   home?: string,
 *   log?: (line: string) => void,
 *   error?: (line: string) => void,
 *   runPrecheck?: typeof runPrecheck,
 *   lockRoot?: string,   the directory of the merge locks (default: mergeLockRoot of the machine-lock root)
 *   repoDir?: string,
 *   pgid?: number,
 *   lockSleep?: (ms: number) => void,
 *   acquireMergeLock?: typeof acquireMachineLockSync,
 *   mergeOne?: (options: any, deps: any) => number,
 *   waitHeavy?: (budget?: object) => { state?: string, waitedMs?: number } | void,   before the inner precheck (#4631), asked with the budget when there is one (#4934 S1b); only the entry gives the real one (entryWaits)
 *   waitHeavyStep?: (limit: object | number) => { state?: string, timedOut?: boolean } | void,   before each heavy step in it (#4934); only the entry gives the real one (entryWaits). `limit`: the budget, which needs this wait — without it the precheck is not started; with no budget, the milliseconds, and waitHeavy stands in for it
 *   resourceBudgetMs?: number,   the budget of those waits and of cpu.heavy (#4934 S1b); only the entry gives it, and without it they wait as before
 *   resourceTimers?: { clock?: () => number, sleep?: (ms: number) => void },   a test's clock for that budget
 * }} [deps]
 * @returns {number} exit code
 */
export function main(argv, deps = {}) {
  const { sleep = defaultSleep } = deps;
  const error = deps.error ?? ((line) => console.error(line));
  // GitHub's 5xx and dropped connections are asked again for reads, and said so; writes
  // are sent once and read back through ghWrite (#3633 D).
  const run = withGhRetry(deps.run ?? defaultRun, { sleep, notice: error });

  const parsed = parseArgs(argv);
  if (parsed.error) {
    error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const noBudget = budgetProblem(deps);
  if (noBudget) { error(noBudget); return 1; }
  const o = parsed.options;
  if (o.queue !== undefined) {
    const queue = parseQueue(o.queue);
    if ('error' in queue) {
      error(`${queue.error}\n${USAGE}`);
      return 2;
    }
    o.entries = queue.entries;
  }
  const invalid = o.entries ? validateShared(o) : validate(o);
  if (invalid) {
    error(`${invalid}\n${USAGE}`);
    return 2;
  }
  // The table gate takes the raw run (#4664 PR-2b β, §3); runOne and runQueue pass it on in `...deps`.
  const inner = { ...deps, run, gateRun: deps.run ?? defaultRun, error, log: deps.log ?? ((line) => console.log(line)), now: deps.now ?? (() => new Date()) };
  return o.entries ? runQueue(o, inner) : runOne(o, inner);
}

/**
 * Step 4's decision: whether the precheck of `head` runs again, and the record its options come from
 * (#4664 PR-2b α, r6.5 §1-4: one function, called before the wait and again after it on the record
 * read again). The precheck is recorded per HEAD, so a HEAD pushed earlier (publish-pr.mjs after a
 * refresh) is checked here too unless it already passed — in this environment (#3883 N9: precheck.mjs
 * runs it again when the inputs moved).
 *
 * @param {object[]} records
 * @param {{ issue: number, item: string | null, head: string, workHead: string, unrefreshedHead: string,
 *   deferred: string[], where: { runDir: string, worktree: string, home: string } }} at
 */
function decidePrecheck(records, { issue, item, head, workHead, unrefreshedHead, deferred, where }) {
  // precheck.mjs's own latest record of this HEAD, never a line added by hand (#4589) nor one of
  // another HEAD (#4617): the same line missingRecords judges (run-log.mjs precheckFor, role gate).
  // precheck-reader: R2
  const headPrecheck = precheckFor(records, { issue, item, role: 'gate', head });
  const precheckEnv = headPrecheck ? verifyEnvState(headPrecheck, where) : null;
  const rerun = Boolean(
    unmetStage('precheck', headPrecheck, { head, workHead }) ||
      precheckEnv?.state === 'changed' ||
      precheckEnv?.state === 'missing' ||
      deferred.length > 0
  );
  if (!rerun) return { rerun, headPrecheck, precheckEnv, workPrecheck: null };
  // The options come from the latest tool precheck of the work HEAD; when a fold commit or a merge
  // of develop on top made the precheck run on the published HEAD only, from that HEAD's — the
  // HEAD before this run's refresh, which has no precheck yet — never another HEAD's, and of any
  // result: the line the worker last ran (#4617 run-log.mjs precheckFor, role options).
  // Without either the options would be guessed (kind lost → suppressions=skip): stop (#3527).
  // precheck-reader: R3
  const workPrecheck = precheckFor(records, { issue, item, role: 'options', head: unrefreshedHead, workHead });
  return { rerun, headPrecheck, precheckEnv, workPrecheck };
}

/**
 * Steps 1-6 for one PR (`o` is parseArgs' single-PR options). The caller holds the merge lock;
 * `deps.phase` is told before each write outside (push, merge, close) and `deps.beforeWrite`
 * may stop the PR before anything is written (an unresolved write of another PR, #4277).
 *
 * @returns {number} exit code
 */
export function mergeOne(o, deps) {
  const { sleep = defaultSleep, now = () => new Date(), run } = deps;
  // The raw run for the table gate (C8): main's, or the run of a direct call.
  const gateRun = deps.gateRun ?? deps.run;
  const findNaming = deps.findTestsNaming ?? findTestsNaming;
  const log = deps.log ?? ((line) => console.log(line));
  const error = deps.error ?? ((line) => console.error(line));
  const phase = deps.phase ?? (() => {});
  const issue = Number(o.issue);
  const item = o.item;
  const baseRef = `origin/${o.base}`;
  const started = now();

  const record = (stage, result, head, note, workHead = null) => {
    const durationSec = Math.round((now().getTime() - started.getTime()) / 1000);
    const { file } = appendRecord(o.runDir, o.issues, { issue, item, stage, result, head, workHead, durationSec, note }, now());
    log(`${stage} #${issue} ${head.slice(0, 7)} ${result}: ${note} -> ${file}`);
  };

  /** Close the Issue unless `--close -`; a closed one is left as it is. */
  const closeIssue = (prNumber) => {
    if (o.close === '-') return 'kept-open';
    const state = ghJson(run, ['issue', 'view', o.close, '--repo', o.repo, '--json', 'state']).state;
    if (state !== 'OPEN') return 'already-closed';
    const closed = ghWrite(run, ['issue', 'close', o.close, '--repo', o.repo, '--comment', `#${prNumber} でマージした。`], {
      notice: error,
      confirm: () => (ghJson(run, ['issue', 'view', o.close, '--repo', o.repo, '--json', 'state']).state === 'CLOSED' ? '' : null),
    });
    if (closed.status !== 0) throw new Error(`gh issue close ${o.close} failed: ${(closed.stderr || closed.stdout).trim()}`);
    return 'closed';
  };

  try {
    // H1 (#4664 PR-2b β, §4): origin is --repo's, once per call, before step 1. A queue's merged entry
    // (worktree `-`, K5) reads nothing local: only step 1's MERGED → recover goes through for it.
    const noWorktree = o.worktree === '-';
    if (!noWorktree) {
      const origin = originUrlProblem(gateRun, o.worktree, o.repo);
      if (origin) {
        error(origin);
        return 1;
      }
    }
    // pin.branch: read once, here (T8).
    const branch = o.branch ?? (noWorktree ? null : git(run, o.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim());
    const viewPr = (ref) =>
      ghJson(run, ['pr', 'view', String(ref), '--repo', o.repo, '--json', 'number,state,headRefOid,url,headRefName,title']);
    let pr;
    if (o.pr) pr = viewPr(o.pr);
    else {
      const { open, merged } = prsOfBranch(run, o.repo, branch);
      pr = open ?? merged;
      if (!pr) {
        error(`merge #${issue}: no PR for ${branch} — run publish-pr.mjs first`);
        return 1;
      }
    }

    const stop = deps.beforeWrite?.(pr.number);
    if (stop) {
      error(`merge #${issue}: ${stop}`);
      return 1;
    }
    phase('refresh', { pr: pr.number });

    // 1. Never merge twice: finish what a merged PR leaves (the record, the Issue).
    if (pr.state === 'MERGED') {
      // The merged way's gate (#4664 PR-2b β, W45): merged on this base in this repository, or no record and no close.
      const recovered = recoverGate({ run: gateRun, sleep, notice: error, repo: o.repo, issue, item, prNumber: pr.number, base: o.base });
      if ('problem' in recovered) {
        error(recovered.problem);
        return 1;
      }
      phase('close');
      const { records } = readRecords(o.runDir, o.issues);
      if (!findLatest(records, { issue, item, stage: 'merge', head: pr.headRefOid, result: 'ok' })) {
        record('merge', 'ok', pr.headRefOid, `pr=#${pr.number} already-merged`);
      }
      log(`merge #${issue}: #${pr.number} is already merged — issue ${o.close}: ${closeIssue(pr.number)}`);
      return 0;
    }
    if (pr.state !== 'OPEN') {
      error(`merge #${issue}: #${pr.number} is ${pr.state}, not open`);
      return 1;
    }
    if (noWorktree) {
      error(`table: K5 merge #${issue}: #${pr.number} is ${pr.state} and has no worktree (-) — only a merged entry goes through without one; nothing written`);
      return 1;
    }

    // 2. The tree is what the records and the PR describe.
    let head = git(run, o.worktree, ['rev-parse', 'HEAD']).trim();
    // The HEAD to publish as it stands, before step 4's refresh: the published HEAD the re-run's
    // options fall back to (#4617), the one the worker's or a fold's precheck ran on.
    const unrefreshedHead = head;
    const dirty = dirtyPaths(run, o.worktree);
    if (dirty.length > 0) {
      error(`merge #${issue}: uncommitted changes in ${o.worktree}:\n  ${dirty.join('\n  ')}`);
      return 2;
    }

    // 3. The records of the work, and the fragments. The precheck of the HEAD
    //    to merge is step 4's: that HEAD may not exist yet.
    let { records } = readRecords(o.runDir, o.issues);
    // pr-common.mjs workHeadOf, the rule publish-pr and precheck use: a merge the worker was verified on is the work HEAD (#4076).
    let workHead = workHeadOf(run, o.worktree, head, { records, issue, item });
    const envWhere = { runDir: o.runDir, worktree: o.worktree, home: deps.home ?? os.homedir() };
    // A verify of an earlier HEAD that differs only in the dependencies waits for step 4's precheck (#3883 N10).
    const deferred = [];
    const problems = [
      ...missingRecords(records, issue, { head, workHead }, item, {
        ...envWhere, warn: log, defer: (reason) => deferred.push(reason),
      }).filter((reason) => !reason.startsWith('precheck:')),
      ...fragmentProblems(run, { worktree: o.worktree, runDir: o.runDir, issue, baseRef, item }),
    ];
    if (problems.length > 0) {
      error(`merge #${issue} ${head.slice(0, 7)}: not merged — the run record or the PR lacks:\n  ${problems.join('\n  ')}`);
      return 1;
    }

    // 4. 6-2's refresh, then the local gate on the HEAD to merge.
    git(run, o.worktree, ['fetch', 'origin', o.base]);
    let refreshed = false;
    const behind = run('git', ['-C', o.worktree, 'merge-base', '--is-ancestor', baseRef, 'HEAD']).status !== 0;
    if (behind) {
      const merge = run('git', ['-C', o.worktree, 'merge', '--no-edit', baseRef]);
      if (merge.status !== 0) {
        const conflicts = lines(run('git', ['-C', o.worktree, 'diff', '--name-only', '--diff-filter=U']).stdout);
        run('git', ['-C', o.worktree, 'merge', '--abort']);
        record('merge', 'fail', head, `refresh=conflict ${conflicts.join(',') || '-'}`, workHead);
        error(`merge #${issue}: ${baseRef} conflicts in ${conflicts.join(', ') || '(see git)'} — resolve by meaning (6-2), commit, and run again`);
        return 1;
      }
      refreshed = true;
      head = git(run, o.worktree, ['rev-parse', 'HEAD']).trim();
      // The work HEAD under the refresh, by the same rule: a refresh whose own change cannot be
      // judged (merge-tree failed) is its own work HEAD, not the one step 3 judged (#4076).
      workHead = workHeadOf(run, o.worktree, head, { records, issue, item });
      // So the worker's stages are judged again at the HEADs now in hand, as publish-pr and
      // `status` would judge them; the deferred verify is the one of this work HEAD.
      deferred.length = 0;
      const again = missingRecords(records, issue, { head, workHead }, item, {
        ...envWhere, warn: log, defer: (reason) => deferred.push(reason),
      }).filter((reason) => !reason.startsWith('precheck:'));
      if (again.length > 0) {
        // The stop is recorded at the HEADs computed here (#4085): without it `status` (headsOf,
        // which reads only the record) keeps W and points past M's own verify. The work HEAD is
        // workHeadOf's answer, never `head` by default — a clean refresh stays on W. The stage is
        // the existing merge failure, not a precheck that did not run.
        record('merge', 'fail', head, `refresh=merged record=missing ${again.map((reason) => reason.split(':')[0]).join(',')}`, workHead);
        error(
          `merge #${issue} ${head.slice(0, 7)}: not merged — the refresh is the work HEAD ${workHead.slice(0, 7)} and the run record lacks:\n  ${again.join('\n  ')}\n` +
            `  (not pushed; the refresh is left committed in ${o.worktree})`
        );
        return 1;
      }
    }
    const markers = markerFiles(run, o.worktree);
    if (markers.length > 0) {
      record('merge', 'fail', head, `refresh=${refreshed ? 'merged' : '-'} marker=fail ${markers.join(',')}`, workHead);
      error(`merge #${issue}: conflict markers in ${markers.join(', ')} at ${head.slice(0, 7)} — not pushed`);
      return 1;
    }
    // Whether the precheck runs again and with which options: one function, before the wait and
    // after it (#4664 PR-2b α, r6.5 §1-4).
    const step4Where = { runDir: o.runDir, worktree: o.worktree, home: deps.home ?? os.homedir() };
    let decided = decidePrecheck(records, { issue, item, head, workHead, unrefreshedHead, deferred, where: step4Where });
    const precheckEnv = decided.precheckEnv;
    if (precheckEnv?.state === 'unrecorded') log(`merge #${issue}: warning: precheck at ${head.slice(0, 7)}: ${precheckEnv.detail}`);
    for (const reason of deferred) log(`merge #${issue}: ${reason}`);
    if (decided.rerun && !decided.workPrecheck) {
      error(`merge #${issue}: no precheck=ok record to take the options from (kind etc.) — run precheck.mjs on the work HEAD first; not pushed`);
      return 1;
    }
    if (decided.rerun) {
      phase('precheck');
      // No other heavy run on the machine before the precheck starts its own (#4631).
      const waited = deps.budget ? askWait(deps.budget, deps.waitHeavy) : waitWithoutBudget(deps.waitHeavy);
      // After the wait (#4664 PR-2b α, r6.5 §1-4): (a) the HEAD is still the one decided on — before a
      // hold, which would ask to run the same thing again (#4934 S1b); (b) the
      // record is read again and the decision made again (the same function); a decision not to run
      // goes the way it goes before the wait (R-e 7: (c)(d) are not applied).
      const headAfterWait = git(run, o.worktree, ['rev-parse', 'HEAD']).trim();
      if (headAfterWait !== head) {
        error(`merge #${issue}: HEAD moved from ${head.slice(0, 7)} to ${headAfterWait.slice(0, 7)} while the precheck waited — not pushed; run merge-pr again`);
        return 1;
      }
      if (waited.state !== 'free') {
        const cause = waitHold('outer', waited);
        deps.onHeld?.(cause);
        error(`merge #${issue}: on hold before the precheck of ${head.slice(0, 7)}: ${holdFields(cause)}; not pushed — ${rerunHint(cause, 'merge-pr', { refreshed })}`);
        return HELD_EXIT;
      }
      records = readRecords(o.runDir, o.issues).records;
      decided = decidePrecheck(records, { issue, item, head, workHead, unrefreshedHead, deferred, where: step4Where });
      if (decided.rerun && !decided.workPrecheck) {
        error(`merge #${issue}: no precheck=ok record to take the options from (kind etc.) — run precheck.mjs on the work HEAD first; not pushed`);
        return 1;
      }
    }
    if (decided.rerun) {
      const precheckOptions = optionsFromNote(decided.workPrecheck.note, baseRef);
      // (c)(d): the table's input and seal on the base the precheck will run on (R-e 6). The seal is
      // compared, never judged (Q3, table-seal.mjs sealStep4): an input that does not read, a seal
      // there that is not this input's acceptance (a rejection, another version of the judging code
      // included: J), or the latest precheck of this HEAD saying table=fail stop here — the precheck
      // is not run again by this command.
      const precheckBase = precheckOptions[precheckOptions.indexOf('--base') + 1];
      const tableStep = sealStep4({
        input: readTableInput({ run, worktree: o.worktree, base: precheckBase, head, issue, item }),
        issue,
        item,
        head,
        baseRef: precheckBase,
        seal: readSeal(sealPath(o.runDir, { issue, item, head })),
        tableFail: parseNote(decided.headPrecheck?.note).table === 'fail',
      });
      if (tableStep === 'stop') {
        error(
          `merge #${issue}: the table contract of ${head.slice(0, 7)} stops step 4 (its input does not read, its seal is not this input's, or the precheck said table=fail) — ` +
            `not pushed; run precheck.mjs on this HEAD by hand and read its table step`
        );
        return 1;
      }
      let held = null;
      const onHeld = (cause) => {
        held = cause;
      };
      const stepWaiter = deps.waitHeavyStep ?? deps.waitHeavy;
      const code = (deps.runPrecheck ?? runPrecheck)(
        [
          '--run-dir', o.runDir, '--issues', o.issues, '--issue', String(issue), '--worktree', o.worktree,
          ...precheckOptions,
          // The HEAD this run's refresh made: the heavy steps are the PR's CI's on this very HEAD,
          // which step 5 waits for before the merge — not cpu.heavy's here (#4265).
          ...(refreshed ? ['--heavy-to-ci'] : []),
          ...(item ? ['--item', item] : []),
        ],
        {
          run, now, log, error, findTestsNaming: findNaming, home: deps.home,
          // The wait above is over before the precheck's light steps are: a verify still in its lint
          // step then may be in its vitest by the first one here (#4934). So the precheck waits again
          // before each vitest step, and each of them holds cpu.heavy even with --heavy-to-ci.
          // With a budget, that wait and cpu.heavy take what the wait above left of it, and all of the
          // wiring is budgetedPrecheckDeps's (#4934 S1b): the entry's own step wait, never the one above.
          ...(deps.budget
            ? budgetedPrecheckDeps({
                budget: deps.budget, waiter: deps.waitHeavyStep, expectHead: head, onHeld,
                home: deps.home, sleep: deps.resourceTimers?.sleep, acquireHeavyLock: deps.acquireHeavyLock,
              })
            : {
                ...(stepWaiter ? { waitHeavy: stepWaiter } : {}),
                ...(deps.acquireHeavyLock ? { acquireHeavyLock: deps.acquireHeavyLock } : {}),
                lockNarrowTests: true, expectHead: head, onHeld,
              }),
          // A test seam of precheck.mjs main, passed through when given.
          ...(deps.estimateRelatedTests ? { estimateRelatedTests: deps.estimateRelatedTests } : {}),
        }
      );
      if (code === HELD_EXIT) {
        // precheck exit 3: a heavy step was not run — undecided, not failed.
        const cause = held ?? UNNAMED_HOLD;
        deps.onHeld?.(cause);
        error(`merge #${issue}: the precheck of ${head.slice(0, 7)} is on hold (a heavy step was not run): ${holdFields(cause)}; not pushed — ${rerunHint(cause, 'merge-pr', { refreshed })}`);
        return HELD_EXIT;
      }
      if (code !== 0) {
        if (held !== null) deps.onHeld?.(held);
        error(
          `merge #${issue}: the precheck of ${head.slice(0, 7)} did not pass${refreshed ? ' after the refresh' : ''} — not pushed` +
            `${held !== null ? `; also not run: ${holdFields(held)}` : ''}`
        );
        return 1;
      }
    }
    if (deferred.length > 0) {
      // The precheck of this HEAD passed in this environment: the verify's environment is judged again, now without deferring.
      records = readRecords(o.runDir, o.issues).records;
      const still = missingRecords(records, issue, { head, workHead }, item, { ...envWhere, warn: log }).filter((reason) => reason.startsWith('verify:'));
      if (still.length > 0) {
        error(`merge #${issue} ${head.slice(0, 7)}: not merged — after the precheck the run record still lacks:\n  ${still.join('\n  ')}`);
        return 1;
      }
    }
    // The gate of this call (#4664 PR-2b β, §2-1): made once pin.head is known; the push and the merge
    // are written with its permit's values only, and HEAD is checked at its first push only (H4).
    const gate = tableGate({
      run: gateRun,
      sleep,
      notice: error,
      worktree: o.worktree,
      runDir: o.runDir,
      issues: o.issues,
      repo: o.repo,
      kind: 'merge',
      pin: { issue, item: item ?? null, head, baseRef, branch },
      target: { base: o.base, prNumber: pr.number },
    });
    if (head !== pr.headRefOid) {
      phase('push');
      const push = gate.perform('push');
      if ('problem' in push) {
        error(push.problem);
        return 1;
      }
      if ('failed' in push) throw new Error(`git push failed: ${push.failed.stderr}`);
      log(`merge #${issue}: refresh=${refreshed ? 'merged' : 'unpushed'} marker=ok precheck=ok; pushed ${head.slice(0, 7)}`);
    }

    // 5. The checks of this HEAD.
    phase('ci-wait');
    records = readRecords(o.runDir, o.issues).records;
    // precheck-reader: R4
    const headPrecheckNow = precheckFor(records, { issue, item, role: 'gate', head });
    const needBuild = !builtLikeCi(headPrecheckNow);
    // The verify judged at the work HEAD (step 3, or again after the refresh): whether it ran the
    // full unit suite. A latest verify of another HEAD is not that one, and does not spare the wait (#4076).
    const latestVerify = latestByStage(records, issue, item).verify ?? null;
    const verify = latestVerify && unmetStage('verify', latestVerify, { head, workHead }) === null ? latestVerify : null;
    // A HEAD whose precheck left the heavy steps to CI (the refresh's, #4265) is the combination no
    // local test has seen: the worker's full unit ran on the work HEAD, not on it — wait for `Unit Tests`.
    const heavyToCi = leftHeavyToCi(headPrecheckNow);
    const need = {
      needBuild,
      needUnit: o.unitRelated || heavyToCi || !ranFullUnit(verify),
      last: o.last,
      required: o.last ? LAST_REQUIRED_CHECKS : [],
    };
    const rerunDone = records.some(
      (r) => r.issue === issue && inItem(r, item) && r.stage === 'ci' && r.head === head && /(^| )rerun=/.test(r.note ?? '')
    );
    const rerunIds = [];
    for (const r of records) {
      if (r.issue !== issue || !inItem(r, item) || r.stage !== 'ci' || r.head !== head) continue;
      if (!/(^| )rerun=/.test(r.note ?? '')) continue;
      const token = /(?:^| )rerun=([^\s]+)/.exec(r.note ?? '')?.[1] ?? '';
      for (const id of token.split(',').filter(Boolean)) if (!rerunIds.includes(id)) rerunIds.push(id);
    }
    let rerun = rerunDone;
    // The runs whose end the re-run is waiting for; only ever set at a look where current.headRefOid === head.
    let rerunWait = [];
    const registerDeadline = now().getTime() + Number(o.registerTimeout) * 1000;
    // Starts when this HEAD has its first check: until then the wait is GitHub's, not the CI's.
    let ciDeadline = null;
    let baseUnread = false;
    let verdict;
    let greenAttempt = 'unknown';
    const runAttemptText = (id) => {
      try {
        const n = Number(ghJson(run, ['run', 'view', id, '--repo', o.repo, '--json', 'attempt']).attempt);
        return Number.isInteger(n) && n > 0 ? String(n) : 'unknown';
      } catch {
        return 'unknown';
      }
    };
    const greenAttemptOf = (forChecks) => {
      const ids = runIdsOf(forChecks);
      if (ids.length === 0) return 'unknown';
      return ids.length === 1 ? runAttemptText(ids[0]) : ids.map((id) => `${id}:${runAttemptText(id)}`).join(',');
    };
    for (;;) {
      const current = viewPr(pr.number);
      if (current.state === 'MERGED') {
        const recovered = recoverGate({ run: gateRun, sleep, notice: error, repo: o.repo, issue, item, prNumber: pr.number, base: o.base });
        if ('problem' in recovered) {
          error(recovered.problem);
          return 1;
        }
        phase('close');
        record('merge', 'ok', current.headRefOid, `pr=#${pr.number} merged-elsewhere`, current.headRefOid === head ? workHead : null);
        log(`merge #${issue}: #${pr.number} was merged meanwhile — issue ${o.close}: ${closeIssue(pr.number)}`);
        return 0;
      }
      if (current.headRefOid !== head && rerunWait.length > 0) {
        record('ci', 'fail', head, `pr=#${pr.number} head-moved ${current.headRefOid.slice(0, 7)}`, workHead);
        error(`merge #${issue}: the PR head moved to ${current.headRefOid.slice(0, 7)} while run ${rerunWait.join(',')} was finishing — not re-run, not merged; run again on the new HEAD`);
        return 1;
      }
      if (current.headRefOid === head) {
        // gh pr checks exits 8 while checks are pending; the JSON is still on stdout.
        const out = run('gh', ['pr', 'checks', String(pr.number), '--repo', o.repo, '--json', 'name,bucket,link']);
        let checks = null;
        try {
          checks = JSON.parse(out.stdout);
        } catch {
          checks = out.stderr.includes('no checks') ? [] : null;
        }
        if (checks === null) throw new Error(`gh pr checks ${pr.number} failed: ${(out.stderr || out.stdout).trim()}`);
        verdict = judgeChecks(checks, need);
        // Reads added by this change are never placed after the base check; the gate's reads
        // (gate.perform) were already there (#4974 I13; judgeChecks has no I/O).
        if (verdict.state === 'ok') greenAttempt = greenAttemptOf(checks);
        // The HEAD being waited for was refreshed on the base as it was then (step 4). Read after the
        // checks, so nothing of the base goes unread between the last green answer and the merge:
        // --match-head-commit pins the PR's head, not the base. If the base has moved at the check,
        // no rerun is sent; if it moves during the reads that follow, one rerun may be sent, and the
        // next look stops with exit 4 without merging.
        // Asked of `head`, the SHA that merge names: the worktree's HEAD can move on its own during the wait.
        baseUnread = run('git', ['-C', o.worktree, 'fetch', 'origin', o.base]).status !== 0;
        if (!baseUnread && run('git', ['-C', o.worktree, 'merge-base', '--is-ancestor', baseRef, head]).status !== 0) {
          record('merge', 'fail', head, `pr=#${pr.number} base-moved`, workHead);
          error(`merge #${issue}: ${baseRef} moved during the CI wait — not merged; run again to refresh ${head.slice(0, 7)} on it (6-2)`);
          return BASE_MOVED_EXIT;
        }
        if (ciDeadline === null && checks.length > 0) ciDeadline = now().getTime() + Number(o.ciTimeout) * 1000;
        rerunWait = [];
        if (verdict.state === 'fail') {
          const names = verdict.failed.map((check) => `${check.name}:${check.bucket}`).join(',');
          const skipped = skippedOf(verdict.failed);
          if (skipped.length > 0) {
            record('ci', 'fail', head, `checks=${verdict.summary} failed=${names}${rerun ? ' after-rerun' : ''}`, workHead);
            error(`merge #${issue}: not merged — ${names} (6-3); ${SKIP_NOT_PASSED}: ${skipped.map((check) => check.name).join(', ')}`);
            return 1;
          }
          const ids = runIdsOf(verdict.failed);
          if (rerun || ids.length === 0) {
            const linkless = !rerun && ids.length === 0;
            record(
              'ci',
              'fail',
              head,
              `checks=${verdict.summary} failed=${names}${rerun ? ' after-rerun' : ''}${linkless ? ' no-rerun=checks:link' : ''}`,
              workHead
            );
            error(
              `merge #${issue}: not merged — ${names} (6-3)${linkless ? '; no-rerun=checks:link; no run id in the links of the failed checks' : ''}`
            );
            return 1;
          }
          rerunWait = runsStillGoing(checks, ids);
          if (rerunWait.length > 0) {
            log(`merge #${issue}: ${names} — waiting for run ${rerunWait.join(',')} to finish before re-running it (--ci-timeout ${o.ciTimeout}s)`);
          } else {
            // Read everything the decision needs (diff, every run involved, its attempt-1 jobs), then judge once (#4974).
            const readGh = (args) => {
              try {
                const out = run('gh', args);
                return { status: out.status, stdout: out.stdout };
              } catch {
                return null;
              }
            };
            let diffRead = null;
            try {
              const diff = run('git', ['-C', o.worktree, 'diff', '--no-renames', '--name-only', '-z', `${baseRef}...${head}`]);
              diffRead = { status: diff.status, stdout: diff.stdout };
            } catch {
              diffRead = null;
            }
            const reads = {};
            for (const id of ids) {
              reads[id] = {
                info: readGh(['api', `repos/${o.repo}/actions/runs/${id}`]),
                jobs: readGh(['api', `repos/${o.repo}/actions/runs/${id}/attempts/1/jobs?per_page=100`]),
              };
            }
            const decision = judgeRerun({ head, diff: diffRead, failed: verdict.failed, runs: reads });
            const commands = ids.map((id) => `gh run rerun ${id} --failed --repo ${o.repo}`).join(' ; ');
            const answerFields = decision.send
              ? ''
              : [
                  ['run', decision.run],
                  ['job', decision.job],
                  ['check', decision.check],
                  ['missing', decision.missing],
                  ['extra', decision.extra],
                  ['paths', decision.paths],
                ]
                  .filter(([, value]) =>
                    Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== ''
                  )
                  .map(([name, value]) => `; ${name}=${Array.isArray(value) ? value.join(',') : value}`)
                  .join('');
            const refuse = (condition, reason, detail = '') => {
              record('ci', 'fail', head, `checks=${verdict.summary} failed=${names} no-rerun=${condition}:${reason}`, workHead);
              const warning =
                condition === 'stage' && reason === 'step-name'
                  ? 'a red of the code is fixed, not re-run; only when the environment is confirmed as the cause, '
                  : '';
              const failedJobsLabel =
                condition === 'run' && reason === 'attempt'
                  ? 'failed jobs of attempt 1 (the red now may differ): '
                  : 'failed jobs: ';
              error(
                `merge #${issue}: not merged — ${names} (6-3); no-rerun=${condition}:${reason}; ${failedJobsLabel}${describeFailedJobs(reads, ids)}${detail}; ${warning}run by hand: ${commands}`
              );
              return 1;
            };
            if (!decision.send) return refuse(decision.condition, decision.reason, answerFields);
            const why = decision.why.join(',');
            const attemptOrThrow = (id) => {
              const n = Number(ghJson(run, ['run', 'view', id, '--repo', o.repo, '--json', 'attempt']).attempt);
              return Number.isInteger(n) && n > 0 ? n : null;
            };
            const attemptOf = (id) => {
              try {
                return attemptOrThrow(id);
              } catch {
                return null;
              }
            };
            const sent = [];
            for (const id of decision.runIds) {
              // Read the attempt again right before sending: only attempt 1 may be re-run.
              const before = attemptOf(id);
              if (before !== 1) {
                const shown = before === null ? 'unknown' : String(before);
                if (sent.length === 0) return refuse('attempt', shown, `; run ${id} is not at attempt 1 before sending`);
                record('ci', 'fail', head, `checks=${verdict.summary} failed=${names} rerun=${sent.join(',')} why=${why}`, workHead);
                error(`merge #${issue}: not merged — ${names} (6-3); run ${id} is not at attempt 1 before sending (attempt=${shown}); sent rerun=${sent.join(',')}; failed jobs: ${describeFailedJobs(reads, ids)}; run by hand: ${commands}`);
                return 1;
              }
              // A rerun that is accepted raises the run's attempt number, whatever
              // its status: `completed` is both "before the rerun" and "the rerun
              // already finished".
              const again = ghWrite(run, ['run', 'rerun', id, '--failed', '--repo', o.repo], {
                notice: error,
                confirm: () => {
                  const after = attemptOrThrow(id);
                  return after !== null && after > before ? '' : null;
                },
              });
              if (again.status !== 0) {
                // Not sent. A run this look did not see as going: asked again at a later look, under the same deadline.
                if (RUN_STILL_GOING.test(`${again.stderr}\n${again.stdout}`)) {
                  rerunWait = [id];
                  break;
                }
                if (sent.length > 0) record('ci', 'fail', head, `checks=${verdict.summary} failed=${names} rerun=${sent.join(',')} why=${why}`, workHead);
                throw new Error(`gh run rerun ${id} failed: ${(again.stderr || again.stdout).trim()}`);
              }
              sent.push(id);
            }
            // Once per HEAD, by what was sent: a run refused above does not count unless another was accepted.
            if (sent.length > 0) {
              rerun = true;
              rerunWait = [];
              for (const id of sent) if (!rerunIds.includes(id)) rerunIds.push(id);
              record('ci', 'fail', head, `checks=${verdict.summary} failed=${names} rerun=${sent.join(',')} why=${why}`, workHead);
            }
          }
        } else if (verdict.state === 'ok' && !baseUnread) {
          break;
        }
      }
      if (ciDeadline === null && now().getTime() >= registerDeadline) {
        error(`merge #${issue}: no CI registered on ${head.slice(0, 7)} within ${o.registerTimeout}s (--register-timeout; the PR head is ${current.headRefOid.slice(0, 7)})`);
        return 124;
      }
      if (ciDeadline !== null && now().getTime() >= ciDeadline) {
        const waitingFor = rerunWait.length > 0
          ? `run ${rerunWait.join(',')} to finish before re-running it`
          : verdict.state === 'ok' ? `git fetch origin ${o.base}` : verdict.waiting.join(', ');
        error(`merge #${issue}: CI did not settle within ${o.ciTimeout}s (waiting for ${waitingFor})`);
        return 124;
      }
      sleep(Number(o.poll) * 1000);
    }
    const afterRerun = rerunIds.length > 0 ? ` after-rerun=${rerunIds.join(',')}` : '';
    record('ci', 'ok', head, `checks=${verdict.summary} build=${needBuild ? 'pass' : 'precheck'} unit=${need.needUnit ? 'pass' : '-'}${o.last ? ' last=all-pass' : ''} attempt=${greenAttempt}${afterRerun}`, workHead);

    // 6. Merge exactly this HEAD, then the Issue.
    // The squash commit is named after the PR (publish-pr titles it), also over a fold or a refresh:
    // the subject is the PR's own title, as the merge gate reads it.
    phase('merge');
    const merged = gate.perform('merge');
    if ('failed' in merged) {
      record('merge', 'fail', head, `pr=#${pr.number} gh-merge-failed`, workHead);
      error(`merge #${issue}: gh pr merge failed: ${merged.failed.stderr}`);
      return 1;
    }
    if ('problem' in merged) {
      error(merged.problem);
      return 1;
    }
    record('merge', 'ok', head, `pr=#${pr.number} squash`, workHead);
    phase('close');
    log(`merge #${issue}: #${pr.number} merged — issue ${o.close}: ${closeIssue(pr.number)}`);
    return 0;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

// ---------------------------------------------------------------------------
// The merge lock, and what a dead holder left unresolved (#4277)
// ---------------------------------------------------------------------------

const unresolvedDir = (root, name) => path.join(root, `${name}.unresolved`);

/**
 * Where the merge locks live: a directory of their own under the machine-lock root (#4277, 5-2b review
 * P2-2). A verify.yaml `mutex` is a bare name in the root (`<root>/<name>.lock`, no `/` allowed), so
 * no gate — the product runner's recovery included, which knows nothing of `.unresolved/` — can take,
 * recover or delete a merge lock, whatever its `mutex` is called (`merge.Kewton.CommandMate.develop`
 * included). Only merge-pr reads and writes here.
 */
export const MERGE_LOCK_DIR_NAME = 'merge';
export function mergeLockRoot(machineRoot) {
  return path.join(machineRoot, MERGE_LOCK_DIR_NAME);
}

/**
 * The writes of dead merge lock holders that nobody has confirmed: one file per dead holder, kept
 * until a merge-pr that names that PR ends with 0. Read by every merge-pr on the base (Codex review 2
 * finding 2: the stop must not be lost to the one run that happened to recover the lock).
 *
 * @returns {{ file: string, owner: any }[]}
 */
export function readUnresolved(root, name) {
  const dir = unresolvedDir(root, name);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort();
  } catch {
    return [];
  }
  return names.flatMap((entry) => {
    const file = path.join(dir, entry);
    try {
      return [{ file, owner: JSON.parse(fs.readFileSync(file, 'utf8')) }];
    } catch {
      // Unreadable: still a stop, named by its file.
      return [{ file, owner: { phase: 'unknown', pr: null, issue: null } }];
    }
  });
}

/** Written before the dead holder's lock is removed, so a recoverer that dies here leaves the stop behind. */
function persistUnresolved(root, name, owner) {
  const dir = unresolvedDir(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${String(owner.token).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
  try {
    fs.writeFileSync(file, JSON.stringify({ ...owner, recoveredAt: new Date().toISOString(), recoveredBy: process.pid }), { flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
  return file;
}

const describeUnresolved = (owner) =>
  `#${owner.issue ?? '?'}${owner.item ? `/${owner.item}` : ''} (pr=#${owner.pr ?? '?'}) phase=${owner.phase ?? '?'}`;

/**
 * Take the merge lock of `o.repo` / `o.base` (machine-lock-sync.mjs, ticket order). The owner names
 * this process group, so the lock outlives a dead parent while its git / gh children still run.
 */
function takeMergeLock(o, deps, recovered) {
  const root = deps.lockRoot ?? mergeLockRoot(machineLockRoot(deps.home ?? os.homedir()));
  const name = mergeLockName(o.repo, o.base);
  const acquire = deps.acquireMergeLock ?? acquireMachineLockSync;
  const lock = acquire(name, {
    root,
    timeoutMs: Number(o.mergeLockTimeout) * 1000,
    ...(deps.pgid ? { pgid: deps.pgid } : {}),
    ...(deps.lockSleep ? { sleep: deps.lockSleep } : {}),
    ownerFields: { phase: 'idle', repo: o.repo, base: o.base },
    warn: (line) => deps.log(`merge lock: ${line}`),
    onStaleHolder: (owner) => {
      const write = WRITE_PHASES.includes(owner.phase);
      recovered.push({ owner, write, file: write ? persistUnresolved(root, name, owner) : null });
    },
  });
  return { lock, root, name };
}

function heldByLine(root, name, lock) {
  const owner = readHolder(lockPathOf(root, name));
  if (!owner) return lock.heldBy ?? 'nobody readable';
  return `${describeOwner(owner)}${owner.pgid ? ` (pgid ${owner.pgid})` : ''}, phase ${owner.phase ?? '-'}${owner.pr ? ` pr=#${owner.pr}` : ''}`;
}

/** One PR under the merge lock: the call before #4277, with the lock and the unresolved check around it. */
function runOne(o, deps) {
  const recovered = [];
  const { lock, root, name } = takeMergeLock(o, deps, recovered);
  if (lock.acquired !== true) {
    deps.error(`merge #${o.issue}: merge lock ${name} held by ${heldByLine(root, name, lock)} for ${Math.round(lock.waitedMs / 1000)}s (--merge-lock-timeout ${o.mergeLockTimeout}) — not started`);
    return 124;
  }
  try {
    for (const r of recovered) deps.log(`merge #${o.issue}: recovered the merge lock of a dead holder ${describeUnresolved(r.owner)}${r.write ? ' — its write is unconfirmed' : ''}`);
    let mine = [];
    const code = mergeOne(o, {
      ...deps,
      // One budget per holding of the merge lock (#4934 S1b).
      budget: budgetOf(deps),
      phase: (p, fields = {}) => lock.setOwnerFields({ phase: p, entry: o.item ? `${o.issue}/${o.item}` : String(o.issue), issue: Number(o.issue), item: o.item, ...fields }),
      beforeWrite: (prNumber) => {
        const pending = readUnresolved(root, name);
        const others = pending.filter((u) => u.owner.pr !== prNumber);
        if (others.length > 0) {
          return `not started — a merge-pr died while writing ${others.map((u) => describeUnresolved(u.owner)).join(', ')}; run merge-pr on that PR first (${others.map((u) => u.file).join(', ')})`;
        }
        mine = pending;
        return null;
      },
    });
    if (code === 0) for (const u of mine) fs.rmSync(u.file, { force: true });
    return code;
  } finally {
    lock.setOwnerFields({ phase: 'idle' });
    lock.release();
  }
}

/** `git worktree list --porcelain` → { path, branch } (branch without refs/heads/). */
export function parseWorktreeList(text) {
  const out = [];
  for (const block of String(text ?? '').split(/\n\s*\n/)) {
    const wt = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (wt) out.push({ path: wt.trim(), branch: branch ? branch.trim() : null });
  }
  return out;
}

/**
 * Every entry's PR → branch → worktree, before anything is written (#4277, design §3.1). Reads only:
 * the run record's `pr` stage, `gh pr view` and `git worktree list`.
 *
 * @returns {{ resolved: any[] } | { problems: string[] }}
 */
export function resolveEntries(o, deps) {
  const { run } = deps;
  const { records } = readRecords(o.runDir, o.issues);
  const problems = [];
  let worktrees = null;
  const listWorktrees = () => {
    if (worktrees === null) {
      const out = run('git', ['-C', deps.repoDir ?? process.cwd(), 'worktree', 'list', '--porcelain']);
      if (out.status !== 0) throw new Error(`git worktree list failed: ${out.stderr.trim()}`);
      worktrees = parseWorktreeList(out.stdout);
    }
    return worktrees;
  };
  const resolved = [];
  for (const entry of o.entries) {
    let prNumber = entry.pr;
    if (prNumber === null) {
      const named = new Set(
        records
          .filter((r) => r.issue === entry.issue && r.stage === 'pr' && inItem(r, entry.item))
          .map((r) => /(?:^|\s)pr=#(\d+)\b/.exec(r.note ?? '')?.[1])
          .filter(Boolean)
      );
      if (named.size === 0) {
        problems.push(`${entry.text}: the run record has no pr=#N for it — run publish-pr.mjs first, or name it ${entry.text}@<pr>`);
        continue;
      }
      if (named.size > 1) {
        problems.push(`${entry.text}: the run record names ${[...named].map((n) => `#${n}`).join(' and ')} — name each as ${entry.text}@<pr>`);
        continue;
      }
      prNumber = Number([...named][0]);
    }
    let pr;
    try {
      pr = ghJson(run, ['pr', 'view', String(prNumber), '--repo', o.repo, '--json', 'number,state,headRefOid,headRefName']);
    } catch (err) {
      problems.push(`${entry.text}: gh pr view ${prNumber}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (pr.state === 'MERGED') {
      // Recorded and closed only (step 1): a worktree cleaned up after the merge does not stop a resumed queue.
      resolved.push({ ...entry, pr: prNumber, branch: pr.headRefName ?? null, worktree: null, merged: true });
      continue;
    }
    if (pr.state !== 'OPEN') {
      problems.push(`${entry.text}: #${prNumber} is ${pr.state}`);
      continue;
    }
    const matches = listWorktrees().filter((wt) => wt.branch === pr.headRefName);
    if (matches.length !== 1) {
      problems.push(`${entry.text}: ${matches.length === 0 ? 'no worktree' : `${matches.length} worktrees`} on ${pr.headRefName} (#${prNumber})`);
      continue;
    }
    resolved.push({ ...entry, pr: prNumber, branch: pr.headRefName, worktree: matches[0].path, merged: false });
  }
  const numbers = resolved.map((e) => e.pr);
  for (const [i, n] of numbers.entries()) {
    if (numbers.indexOf(n) !== i) problems.push(`#${n} is named by two entries (${resolved.filter((e) => e.pr === n).map((e) => e.text).join(', ')})`);
  }
  if (problems.length > 0) return { problems };
  return { resolved: assignClose(resolved, o.close) };
}

/**
 * Which entry closes its Issue, decided on the order the entries RUN in: only the last of an Issue,
 * and only one without a work item (the rule of a single call, #3883) — earlier PRs of the Issue leave
 * it open (review 2 finding 4). runQueue calls it again after moving an unconfirmed write to the
 * front (5-2b review P2-1): `3883@3889,3883@3895` run as 3895, 3889 must close after 3889, not 3895.
 * A queue stops at the first failure, so the Issue is closed only once all its entries merged.
 */
export function assignClose(entries, close) {
  return entries.map((entry, i) => ({
    ...entry,
    close: close === '-' || entry.item !== null || entries.slice(i + 1).some((later) => later.issue === entry.issue) ? '-' : String(entry.issue),
  }));
}

/**
 * `--queue`: the entries one after another under one merge lock (#4277, design §3).
 *
 * @returns {number} exit code
 */
export function runQueue(o, deps) {
  const { now, log, error } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  let resolution;
  try {
    resolution = resolveEntries(o, deps);
  } catch (err) {
    error(`merge --queue: ${err instanceof Error ? err.message : String(err)} — nothing was changed`);
    return 1;
  }
  if ('problems' in resolution) {
    error(`merge --queue ${o.queue}: not started, nothing was changed:\n  ${resolution.problems.join('\n  ')}`);
    return 2;
  }
  const entries = resolution.resolved;
  const total = entries.length;
  const record = (entry, result, state, extra = '') => {
    // By PR (unique in a queue): the order that runs holds copies once the close is decided again.
    const pos = entries.findIndex((e) => e.pr === entry.pr) + 1;
    const note = `state=${state} queue=${o.queue} pos=${pos}/${total} pr=#${entry.pr}${extra ? ` ${extra}` : ''}`;
    appendRecord(o.runDir, o.issues, { issue: entry.issue, item: entry.item, stage: 'queue', result, note }, now());
    log(`queue #${entry.issue}${entry.item ? `/${entry.item}` : ''} ${state}: ${note}`);
  };
  for (const entry of entries) {
    record(entry, 'skip', 'waiting', `branch=${entry.branch ?? '-'} worktree=${entry.worktree ?? '-'}${entry.merged ? ' merged=yes' : ''}`);
  }

  const recovered = [];
  const { lock, root, name } = takeMergeLock(o, deps, recovered);
  if (lock.acquired !== true) {
    const holder = heldByLine(root, name, lock);
    record(entries[0], 'fail', 'lock-timeout', `waited=${Math.round(lock.waitedMs / 1000)}s`);
    error(`merge --queue: merge lock ${name} held by ${holder} for ${Math.round(lock.waitedMs / 1000)}s (--merge-lock-timeout ${o.mergeLockTimeout}) — not started`);
    return 124;
  }
  try {
    // One budget for the whole queue: it is one holding of the merge lock (#4934 S1b).
    const budget = budgetOf(deps);
    for (const r of recovered) {
      record(entries[0], r.write ? 'fail' : 'skip', 'recovered', `from=${describeUnresolved(r.owner).replace(/ /g, '_')} phase=${r.owner.phase ?? '-'}`);
    }
    // Every unconfirmed write on this base must be one of this queue's PRs; those go first (design §3.2).
    const pending = readUnresolved(root, name);
    let order = [...entries];
    for (const u of [...pending].reverse()) {
      const at = order.findIndex((entry) => entry.pr === u.owner.pr);
      if (at < 0) {
        record(entries[0], 'fail', 'recovered-stop', `from=#${u.owner.issue ?? '?'} phase=${u.owner.phase ?? '?'} unresolved-pr=#${u.owner.pr ?? '?'}`);
        error(
          `merge --queue: an earlier merge-pr died while writing ${describeUnresolved(u.owner)} — nothing was changed; ` +
            `run that entry first (add it to the queue: ${u.owner.issue}${u.owner.item ? `/${u.owner.item}` : ''}@${u.owner.pr}). Record: ${u.file}`
        );
        return 1;
      }
      order.unshift(...order.splice(at, 1));
    }
    if (pending.length > 0) {
      log(`merge --queue: finishing the unconfirmed write(s) first: ${pending.map((u) => describeUnresolved(u.owner)).join(', ')}`);
      // The close was decided on the given order; decide it again on the order that runs (P2-1).
      order = assignClose(order, o.close);
    }

    for (const [index, entry] of order.entries()) {
      const tries = { [BASE_MOVED_EXIT]: 0 };
      for (let attempt = 1; ; attempt++) {
        record(entry, 'skip', 'running', `attempt=${attempt}`);
        const options = {
          ...o,
          issue: String(entry.issue),
          item: entry.item,
          worktree: entry.worktree ?? '-',
          pr: String(entry.pr),
          branch: entry.branch ?? undefined,
          close: entry.close,
          last: o.last,
        };
        let held = null;
        const code = (deps.mergeOne ?? mergeOne)(options, {
          ...deps,
          budget,
          onHeld: (cause) => {
            held = cause;
          },
          phase: (p, fields = {}) => lock.setOwnerFields({ phase: p, entry: entry.text, issue: entry.issue, item: entry.item, pr: entry.pr, ...fields }),
        });
        lock.setOwnerFields({ phase: 'idle' });
        if (code === 0) {
          record(entry, 'ok', 'merged', `attempt=${attempt}`);
          for (const u of pending.filter((p) => p.owner.pr === entry.pr)) fs.rmSync(u.file, { force: true });
          break;
        }
        const retry = QUEUE_RETRIES[code];
        if (retry && tries[code] < retry.max) {
          tries[code] += 1;
          record(entry, 'skip', 'retry', `attempt=${attempt} exit=${code} next-in=${retry.waitSec}s`);
          if (retry.waitSec > 0) sleep(retry.waitSec * 1000);
          continue;
        }
        record(entry, 'fail', 'stopped', `attempt=${attempt} exit=${code}${held !== null ? ` ${holdFields(held)}` : ''}`);
        const rest = order.slice(index + 1).map((e) => e.text);
        error(`merge --queue: stopped at ${entry.text} (exit ${code}${retry ? `, after ${tries[code]} retr${tries[code] === 1 ? 'y' : 'ies'}` : ''})${rest.length > 0 ? ` — not started: ${rest.join(', ')}` : ''}`);
        return code;
      }
    }
    return 0;
  } finally {
    lock.setOwnerFields({ phase: 'idle' });
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// The command: an outer process that re-starts itself as the inner one (#4277)
// ---------------------------------------------------------------------------

/**
 * How the outer process starts the inner one: a new process group (detached) whose leader is the
 * inner process, with the parent's whole environment plus INNER_ENV — PATH, the gh login and
 * CM_VERIFY_LOCK_ROOT are inherited (Codex review 2 finding 3).
 */
/** @param {Record<string, string | undefined>} [env] */
export function innerSpawnOptions(env = process.env) {
  return { detached: true, stdio: 'inherit', env: { ...env, [INNER_ENV]: '1' } };
}

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Start the inner process and wait for it; INT / TERM / HUP go to its whole group.
 *
 * @param {string[]} argv
 * @param {{ spawnImpl?: typeof spawn, script?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<number>}
 */
export function runOuter(argv, { spawnImpl = spawn, script = fileURLToPath(import.meta.url), env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawnImpl(process.execPath, [script, ...argv], innerSpawnOptions(env));
    const handlers = FORWARDED_SIGNALS.map((signal) => {
      const handler = () => {
        try {
          process.kill(-child.pid, signal);
        } catch {
          // the group is gone already
        }
      };
      process.on(signal, handler);
      return [signal, handler];
    });
    const done = (code) => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      resolve(code);
    };
    child.on('error', (err) => {
      console.error(`merge-pr: could not start the inner process: ${err.message}`);
      done(1);
    });
    child.on('exit', (code, signal) => done(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1)));
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.env[INNER_ENV] === '1') {
    // Not inherited further: a merge-pr started by a child (a test) is an outer process of its own.
    delete process.env[INNER_ENV];
    process.exit(main(process.argv.slice(2), { pgid: process.pid, ...entryWaits('merge-pr') }));
  } else {
    runOuter(process.argv.slice(2)).then((code) => process.exit(code));
  }
}
