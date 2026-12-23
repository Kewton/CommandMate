/**
 * The reference reading of "CI runs the unit suite as twelve shards" (Issue #4691).
 *
 * Everything here is written by hand from the brief: no value is read from ci-pr.yml or
 * merge-pr.mjs, so a slip in either one cannot move the expectation with it.
 */

const SHARDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

const unitName = (shard: number, of: number): string => `Unit Tests (shard ${shard}/${of})`;

/** What each named part of the workflow (and of the list merge-pr waits for) says. */
export type LayoutPart =
  | 'job name'
  | 'command'
  | 'matrix'
  | 'unit job settings'
  | 'skip or forgive'
  | 'aggregate job'
  | 'e2e matrix'
  | 'required names';

export const LAYOUT_PARTS: readonly LayoutPart[] = [
  'job name',
  'command',
  'matrix',
  'unit job settings',
  'skip or forgive',
  'aggregate job',
  'e2e matrix',
  'required names',
];

export function layoutOracle(row: Record<string, unknown>): unknown {
  switch (row.part as LayoutPart) {
    case 'job name':
      return 'Unit Tests (shard ${{ matrix.shard }}/12)';
    case 'command':
      return ['npm run test:unit -- --shard=${{ matrix.shard }}/12'];
    case 'matrix':
      return { shard: SHARDS };
    // The part #4691 must not touch.
    case 'unit job settings':
      return {
        timeoutMinutes: 30,
        failFast: false,
        nodeOptions: '--max-old-space-size=6144',
      };
    // An `if` that is false, or a forgiven failure, turns a shard green without its tests. Only the
    // aggregate job has a condition, and it is the one that makes it run after a red shard.
    case 'skip or forgive':
      return {
        unitJob: { if: null, continueOnError: null },
        unitStep: { if: null, continueOnError: null },
        aggregateJob: { if: 'always()', continueOnError: null },
        aggregateStep: { if: null, continueOnError: null },
      };
    case 'aggregate job':
      return { name: 'Unit Tests', needs: 'test-unit', if: 'always()', result: '${{ needs.test-unit.result }}' };
    case 'e2e matrix':
      return { shard: [1, 2, 3] };
    case 'required names':
      return { unit: SHARDS.map((shard) => unitName(shard, 12)), onlyInWorkflow: [], onlyInRequired: [], ofFour: [] };
  }
}

/** Which runner the jobs ask for: the workflow's own, and one job moved off the pinned name as controls. */
export type RunnerLayout =
  | 'workflow'
  | 'build on ubuntu-latest'
  | 'build on the old expression'
  | 'container job on ubuntu-24.04'
  | 'aggregate on ubuntu-24.04'
  | 'no jobs';
export const RUNNER_LAYOUTS: readonly RunnerLayout[] = [
  'workflow',
  'build on ubuntu-latest',
  'build on the old expression',
  'container job on ubuntu-24.04',
  'aggregate on ubuntu-24.04',
  'no jobs',
];

/**
 * One pinned name for every job, the container job included. `ubuntu-24.04` is not allowed either:
 * the self-hosted runners carry a label of that name and take the job. `sawJobs` keeps a workflow
 * with no job from passing.
 */
export function runnerOracle(row: Record<string, unknown>): unknown {
  switch (row.layout as RunnerLayout) {
    case 'workflow':
      return { sawJobs: true, notOnArm: [], containerJobs: ['legacy-tmux-readmode'] };
    case 'build on ubuntu-latest':
    case 'build on the old expression':
      return { sawJobs: true, notOnArm: ['build'], containerJobs: ['legacy-tmux-readmode'] };
    case 'container job on ubuntu-24.04':
      return { sawJobs: true, notOnArm: ['legacy-tmux-readmode'], containerJobs: ['legacy-tmux-readmode'] };
    case 'aggregate on ubuntu-24.04':
      return { sawJobs: true, notOnArm: ['test-unit-result'], containerJobs: ['legacy-tmux-readmode'] };
    case 'no jobs':
      return { sawJobs: false, notOnArm: [], containerJobs: [] };
  }
}

/** How a set of shards covers the suite: the workflow's own, and two broken ones as controls. */
export type SplitLayout = 'workflow' | 'matrix without 12' | 'matrix with 11 twice';
export const SPLIT_LAYOUTS: readonly SplitLayout[] = ['workflow', 'matrix without 12', 'matrix with 11 twice'];

export function splitOracle(row: Record<string, unknown>): unknown {
  switch (row.layout as SplitLayout) {
    case 'workflow':
      return { shards: 12, emptyShards: 0, everyFileRuns: true, noFileRunsTwice: true };
    case 'matrix without 12':
      return { shards: 11, emptyShards: 0, everyFileRuns: false, noFileRunsTwice: true };
    case 'matrix with 11 twice':
      return { shards: 13, emptyShards: 0, everyFileRuns: true, noFileRunsTwice: false };
  }
}

/** `needs.test-unit.result` as GitHub writes it. Only `success` lets the required check pass. */
export const AGGREGATE_RESULTS = ['success', 'failure', 'cancelled', 'skipped', ''] as const;

export function aggregateOracle(row: Record<string, unknown>): unknown {
  return { passes: row.result === 'success' };
}

/**
 * merge-pr of one version against the CI of the other, every registered check green. A name that
 * is waited for and never registers holds the merge; it is never merged early.
 */
export function versionsOracle(row: Record<string, unknown>): unknown {
  if (row.required === row.registered) return { state: 'ok', waiting: [] };
  const of = row.required === 'four' ? 4 : 12;
  return {
    state: 'pending',
    waiting: SHARDS.slice(0, of).map((shard) => `${unitName(shard, of)} (not registered)`),
  };
}

/** Every value `gh pr checks --json bucket` can give (its help: pass, fail, pending, skipping, or cancel). */
export const GH_BUCKETS = ['pass', 'fail', 'pending', 'skipping', 'cancel'] as const;

export type ShardState = 'pass' | 'fail' | 'cancel' | 'pending' | 'skipping' | 'unregistered';
export const SHARD_STATES: readonly ShardState[] = ['pass', 'fail', 'cancel', 'pending', 'skipping', 'unregistered'];
export const ORACLE_SHARDS: readonly number[] = SHARDS;

/** One shard differs, every other check of the run is green. */
export function oneShardOracle(row: Record<string, unknown>): unknown {
  const name = unitName(row.shard as number, 12);
  switch (row.state as ShardState) {
    case 'pass':
      return { state: 'ok', failed: [], waiting: [] };
    // #4926: a skipped shard ran no test, and waiting does not change that: not a pass, not a wait.
    case 'fail':
    case 'cancel':
    case 'skipping':
      return { state: 'fail', failed: [name], waiting: [] };
    case 'pending':
      return { state: 'pending', failed: [], waiting: [name] };
    case 'unregistered':
      return { state: 'pending', failed: [], waiting: [`${name} (not registered)`] };
  }
}

/** A check of another workflow: it is in no list, so nothing says it may be skipped. */
export const UNLISTED_CHECK = 'Some other workflow';

const RAN_NO_TEST = 'a shard that was skipped ran none of its tests';
const NO_CONDITION = 'its job has no `if` in ci-pr.yml, so a skip means it did not check anything';

/**
 * Whether each check may be `skipping` and still count as passed, by name (#4926). Today none may:
 * the only `if` on a job of ci-pr.yml is the two aggregates' `always()`. A job given a condition
 * later gets its own line here and in merge-pr's list.
 */
export const SKIP_RULES: readonly { name: string; maySkip: boolean; why: string }[] = [
  ...SHARDS.map((shard) => ({ name: unitName(shard, 12), maySkip: false, why: RAN_NO_TEST })),
  { name: 'E2E Tests (shard 1/3)', maySkip: false, why: RAN_NO_TEST },
  { name: 'E2E Tests (shard 2/3)', maySkip: false, why: RAN_NO_TEST },
  { name: 'E2E Tests (shard 3/3)', maySkip: false, why: RAN_NO_TEST },
  { name: 'Unit Tests', maySkip: false, why: 'the aggregate runs always(); skipped, it judged no shard' },
  { name: 'E2E Tests', maySkip: false, why: 'the aggregate runs always(); skipped, it judged no shard' },
  { name: 'Build', maySkip: false, why: "required by main's branch protection, and has no `if`" },
  { name: 'Integration Tests', maySkip: false, why: NO_CONDITION },
  { name: 'Lint', maySkip: false, why: NO_CONDITION },
  { name: 'Type Check', maySkip: false, why: NO_CONDITION },
  { name: 'CLAUDE.md size check', maySkip: false, why: NO_CONDITION },
  { name: 'orchestrate.md size check', maySkip: false, why: NO_CONDITION },
  { name: 'Control character check', maySkip: false, why: NO_CONDITION },
  { name: 'Token discipline (raw palette guard + token existence)', maySkip: false, why: NO_CONDITION },
  { name: 'Route export guard', maySkip: false, why: NO_CONDITION },
  { name: 'Legacy tmux (<3.2) reading-mode no-op', maySkip: false, why: NO_CONDITION },
  { name: 'Security Audit', maySkip: false, why: NO_CONDITION },
  { name: UNLISTED_CHECK, maySkip: false, why: 'a name outside the list is not allowed to be skipped' },
];

/** One check is as the row says, every other check of the run is green. */
export function skipRuleOracle(row: Record<string, unknown>): unknown {
  const rule = SKIP_RULES.find(({ name }) => name === row.name);
  if (!rule) throw new Error(`no skip rule for ${String(row.name)}`);
  if (row.bucket === 'pass' || rule.maySkip) return { state: 'ok', failed: [], waiting: [] };
  return { state: 'fail', failed: [rule.name], waiting: [] };
}
