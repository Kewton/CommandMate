/**
 * [Issue #4691] CI runs the unit suite as twelve shards, and merge-pr waits for those twelve.
 *
 * The number is written in four places — the job's name, its matrix, `--shard`, and
 * LAST_REQUIRED_CHECKS in merge-pr.mjs. Changing only some of them either drops tests from CI
 * without a red (a matrix short of the denominator) or makes merge-pr wait for a check that never
 * registers. The tables read the real ci-pr.yml and merge-pr.mjs; the expectations are written by
 * hand in `unit-shards-4691.oracle.ts`.
 *
 * The same change moved every job to GitHub's runners, on one pinned image, so the runner of every job is read too.
 *
 * Which files a shard runs is asked of vitest's own `BaseSequencer.shard()`, not copied here.
 *
 * @vitest-environment node
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BaseSequencer, type TestSpecification, type Vitest } from 'vitest/node';
import { parse } from 'yaml';
import { defineTableTest } from '@tests/helpers/table-test';
import { LAST_REQUIRED_CHECKS, judgeChecks } from '../../../../scripts/orchestrate/merge-pr.mjs';
import {
  AGGREGATE_RESULTS,
  GH_BUCKETS,
  LAYOUT_PARTS,
  ORACLE_SHARDS,
  RUNNER_LAYOUTS,
  SHARD_STATES,
  SKIP_RULES,
  SPLIT_LAYOUTS,
  UNLISTED_CHECK,
  aggregateOracle,
  layoutOracle,
  oneShardOracle,
  runnerOracle,
  skipRuleOracle,
  splitOracle,
  versionsOracle,
  type LayoutPart,
  type RunnerLayout,
  type ShardState,
  type SplitLayout,
} from './unit-shards-4691.oracle';

const REPO = path.resolve(__dirname, '../../../..');

interface Step {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  if?: unknown;
  'continue-on-error'?: unknown;
}
interface Job {
  name?: string;
  needs?: unknown;
  if?: unknown;
  'continue-on-error'?: unknown;
  'runs-on'?: unknown;
  container?: unknown;
  'timeout-minutes'?: number;
  strategy?: { 'fail-fast'?: boolean; matrix?: Record<string, unknown[]> };
  steps?: Step[];
}

const jobs: Record<string, Job> = parse(fs.readFileSync(path.join(REPO, '.github/workflows/ci-pr.yml'), 'utf-8')).jobs;
const unitJob = jobs['test-unit'];
const aggregateJob = jobs['test-unit-result'];
const unitStep = unitJob.steps?.find((step) => step.name === 'Run unit tests');
const aggregateStep = aggregateJob.steps?.[0];

/** The check names the workflow registers, each matrix expanded. */
function workflowNames(): string[] {
  return Object.entries(jobs).flatMap(([id, job]) => {
    let names = [job.name ?? id];
    for (const [key, values] of Object.entries(job.strategy?.matrix ?? {})) {
      names = names.flatMap((name) => values.map((value) => name.replaceAll(`\${{ matrix.${key} }}`, String(value))));
    }
    return names;
  });
}

const isUnitShard = (name: string): boolean => name.startsWith('Unit Tests (shard ');
const FOUR = [1, 2, 3, 4].map((shard) => `Unit Tests (shard ${shard}/4)`);
/** The same list as it was before #4691: the unit shards replaced by the four old names. */
const withFour = (names: readonly string[]): string[] => [...names.filter((name) => !isUnitShard(name)), ...FOUR];

const judge = (checks: { name: string; bucket: string }[], required: string[]) =>
  judgeChecks(checks, { needBuild: false, needUnit: false, last: true, required });

/** What could let `it` be skipped, or fail without a red. `missing` when there is no such job or step. */
const conditionsOf = (it: Job | Step | undefined): unknown =>
  it ? { if: it.if ?? null, continueOnError: it['continue-on-error'] ?? null } : 'missing';

function observeLayout(part: LayoutPart): unknown {
  switch (part) {
    case 'job name':
      return unitJob.name;
    case 'command':
      return (unitJob.steps ?? []).flatMap((step) => (step.run?.includes('test:unit') ? [step.run.trim()] : []));
    case 'matrix':
      return unitJob.strategy?.matrix;
    case 'unit job settings':
      return {
        timeoutMinutes: unitJob['timeout-minutes'],
        failFast: unitJob.strategy?.['fail-fast'],
        nodeOptions: unitStep?.env?.NODE_OPTIONS,
      };
    case 'skip or forgive':
      return {
        unitJob: conditionsOf(unitJob),
        unitStep: conditionsOf(unitStep),
        aggregateJob: conditionsOf(aggregateJob),
        aggregateStep: conditionsOf(aggregateStep),
      };
    case 'aggregate job':
      return { name: aggregateJob.name, needs: aggregateJob.needs, if: aggregateJob.if, result: aggregateStep?.env?.RESULT };
    case 'e2e matrix':
      return jobs['test-e2e'].strategy?.matrix;
    case 'required names': {
      const registered = workflowNames();
      return {
        unit: LAST_REQUIRED_CHECKS.filter(isUnitShard),
        onlyInWorkflow: registered.filter((name) => !LAST_REQUIRED_CHECKS.includes(name)),
        onlyInRequired: LAST_REQUIRED_CHECKS.filter((name) => !registered.includes(name)),
        ofFour: [...registered, ...LAST_REQUIRED_CHECKS].filter((name) => FOUR.includes(name)),
      };
    }
  }
}

/** The `runs-on` ci-pr.yml used from #1863 until #4691. */
const OLD_RUNS_ON =
  "${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && 'self-hosted' || 'ubuntu-latest' }}";

function observeRunners(layout: RunnerLayout): unknown {
  const moved: Partial<Record<RunnerLayout, [id: string, runsOn: string]>> = {
    'build on ubuntu-latest': ['build', 'ubuntu-latest'],
    'build on the old expression': ['build', OLD_RUNS_ON],
    'container job on ubuntu-24.04': ['legacy-tmux-readmode', 'ubuntu-24.04'],
    'aggregate on ubuntu-24.04': ['test-unit-result', 'ubuntu-24.04'],
  };
  const [movedId, movedTo] = moved[layout] ?? [];
  const runners = (layout === 'no jobs' ? [] : Object.entries(jobs)).map(([id, job]) => ({
    id,
    container: job.container !== undefined,
    runsOn: id === movedId ? movedTo : job['runs-on'],
  }));
  const idsWhere = (keep: (runner: (typeof runners)[number]) => boolean) => runners.filter(keep).map(({ id }) => id);
  return {
    sawJobs: runners.length > 0,
    notOnArm: idsWhere(({ runsOn }) => runsOn !== 'ubuntu-24.04-arm'),
    containerJobs: idsWhere(({ container }) => container),
  };
}

/** Every tracked file `vitest run tests/unit` collects (vitest's default `include`). */
function unitTestFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', 'tests/unit'], { cwd: REPO, encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 })
    .split('\0')
    .filter((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file))
    .map((file) => path.join(REPO, file));
}

async function observeSplit(layout: SplitLayout): Promise<unknown> {
  const count = Number(unitStep?.run?.match(/--shard=\$\{\{ matrix\.shard \}\}\/(\d+)$/m)?.[1]);
  const matrix = (unitJob.strategy?.matrix?.shard ?? []) as number[];
  const indexes = {
    workflow: matrix,
    'matrix without 12': matrix.filter((index) => index !== 12),
    'matrix with 11 twice': [...matrix, 11],
  }[layout];

  const files = unitTestFiles();
  const specs = files.map((moduleId) => ({ moduleId }) as TestSpecification);
  const shards: string[][] = [];
  for (const index of indexes) {
    // shard() reads nothing of the context but `config.root` and `config.shard`.
    const sequencer = new BaseSequencer({ config: { root: REPO, shard: { index, count } } } as unknown as Vitest);
    shards.push((await sequencer.shard(specs)).map((spec) => spec.moduleId));
  }
  const ran = shards.flat();
  const distinct = new Set(ran);
  return {
    shards: shards.length,
    emptyShards: shards.filter((shard) => shard.length === 0).length,
    everyFileRuns: files.length > 0 && files.every((file) => distinct.has(file)),
    noFileRunsTwice: distinct.size === ran.length,
  };
}

function observeOneShard(shard: number, state: ShardState): unknown {
  const name = `Unit Tests (shard ${shard}/12)`;
  const checks = workflowNames()
    .filter((registered) => !(state === 'unregistered' && registered === name))
    .map((registered) => ({ name: registered, bucket: registered === name ? state : 'pass' }));
  const verdict = judge(checks, LAST_REQUIRED_CHECKS);
  return { state: verdict.state, failed: verdict.failed.map((check: { name: string }) => check.name), waiting: verdict.waiting };
}

/** The whole CI green but for one check; a name the workflow does not have is one more check beside it. */
function observeSkip(name: string, bucket: string): unknown {
  const names = workflowNames();
  const checks = [...names, ...(names.includes(name) ? [] : [name])].map((each) => ({ name: each, bucket: each === name ? bucket : 'pass' }));
  const verdict = judge(checks, LAST_REQUIRED_CHECKS);
  return { state: verdict.state, failed: verdict.failed.map((check: { name: string }) => check.name), waiting: verdict.waiting };
}

defineTableTest<unknown>({
  name: 'the unit suite is twelve shards wherever the number is written (#4691)',
  axes: { part: { values: LAYOUT_PARTS, neutral: 'job name' } },
  oracle: layoutOracle,
  run: (row) => observeLayout(row.part as LayoutPart),
});

defineTableTest<unknown>({
  name: "every job of ci-pr.yml runs on the one pinned GitHub image (#4691)",
  axes: { layout: { values: RUNNER_LAYOUTS, neutral: 'workflow' } },
  oracle: runnerOracle,
  run: (row) => observeRunners(row.layout as RunnerLayout),
});

defineTableTest<unknown>({
  name: "the workflow's shards run every unit test file exactly once (#4691)",
  axes: { layout: { values: SPLIT_LAYOUTS, neutral: 'workflow' } },
  oracle: splitOracle,
  run: (row) => observeSplit(row.layout as SplitLayout),
});

defineTableTest<unknown>({
  name: '`Unit Tests` passes only when every shard succeeded (#4691)',
  axes: { result: { values: AGGREGATE_RESULTS, neutral: 'success' } },
  oracle: aggregateOracle,
  // `bash -e` is how GitHub runs a `run:` step on Linux.
  run: (row) => {
    const { status } = spawnSync('bash', ['-e', '-c', aggregateStep?.run ?? 'exit 99'], {
      env: { PATH: process.env.PATH, RESULT: String(row.result) } as unknown as NodeJS.ProcessEnv,
    });
    return { passes: status === 0 };
  },
});

defineTableTest<unknown>({
  name: 'an old merge-pr on the new CI, and a new one on the old CI, wait rather than merge (#4691)',
  axes: {
    required: { values: ['twelve', 'four'], neutral: 'twelve' },
    registered: { values: ['twelve', 'four'], neutral: 'twelve' },
  },
  oracle: versionsOracle,
  run: (row) => {
    const required = row.required === 'four' ? withFour(LAST_REQUIRED_CHECKS) : LAST_REQUIRED_CHECKS;
    const registered = row.registered === 'four' ? withFour(workflowNames()) : workflowNames();
    const verdict = judge(registered.map((name) => ({ name, bucket: 'pass' })), required);
    return { state: verdict.state, waiting: verdict.waiting };
  },
});

defineTableTest<unknown>({
  name: 'any one unit shard that is red, running or not registered holds the merge (#4691)',
  axes: {
    shard: { values: ORACLE_SHARDS, neutral: 1 },
    state: { values: SHARD_STATES, neutral: 'pass' },
  },
  oracle: oneShardOracle,
  run: (row) => observeOneShard(row.shard as number, row.state as ShardState),
});

defineTableTest<unknown>({
  name: 'a skipped check is not a passed one, whichever it is (#4926)',
  axes: {
    name: { values: SKIP_RULES.map(({ name }) => name), neutral: 'Unit Tests' },
    bucket: { values: ['pass', 'skipping'], neutral: 'pass' },
  },
  oracle: skipRuleOracle,
  run: (row) => observeSkip(row.name as string, row.bucket as string),
});

describe('the tables above leave nothing out (#4926)', () => {
  it('the shard states are every bucket GitHub gives, and not registered', () => {
    expect([...SHARD_STATES].sort()).toEqual([...GH_BUCKETS, 'unregistered'].sort());
  });

  it('every check the workflow registers has its own skip rule with a reason, and one name stands for the rest', () => {
    expect(SKIP_RULES.map(({ name }) => name).sort()).toEqual([...workflowNames(), UNLISTED_CHECK].sort());
    expect(SKIP_RULES.filter(({ why }) => why.trim() === '')).toEqual([]);
  });
});
