/**
 * The reference reading of "CI runs the unit suite as six shards" (Issue #4691).
 *
 * Everything here is written by hand from the brief: no value is read from ci-pr.yml or
 * merge-pr.mjs, so a slip in either one cannot move the expectation with it.
 */

const SHARDS = [1, 2, 3, 4, 5, 6];

const unitName = (shard: number, of: number): string => `Unit Tests (shard ${shard}/${of})`;

/** What each named part of the workflow (and of the list merge-pr waits for) says. */
export type LayoutPart =
  | 'job name'
  | 'command'
  | 'matrix'
  | 'unit job settings'
  | 'aggregate job'
  | 'e2e matrix'
  | 'required names';

export const LAYOUT_PARTS: readonly LayoutPart[] = [
  'job name',
  'command',
  'matrix',
  'unit job settings',
  'aggregate job',
  'e2e matrix',
  'required names',
];

export function layoutOracle(row: Record<string, unknown>): unknown {
  switch (row.part as LayoutPart) {
    case 'job name':
      return 'Unit Tests (shard ${{ matrix.shard }}/6)';
    case 'command':
      return ['npm run test:unit -- --shard=${{ matrix.shard }}/6'];
    case 'matrix':
      return { shard: SHARDS };
    // The part #4691 must not touch.
    case 'unit job settings':
      return {
        timeoutMinutes: 30,
        runsOn:
          "${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && 'self-hosted' || 'ubuntu-latest' }}",
        failFast: false,
        nodeOptions: '--max-old-space-size=6144',
      };
    case 'aggregate job':
      return { name: 'Unit Tests', needs: 'test-unit', if: 'always()', result: '${{ needs.test-unit.result }}' };
    case 'e2e matrix':
      return { shard: [1, 2, 3] };
    case 'required names':
      return { unit: SHARDS.map((shard) => unitName(shard, 6)), onlyInWorkflow: [], onlyInRequired: [], ofFour: [] };
  }
}

/** How a set of shards covers the suite: the workflow's own, and two broken ones as controls. */
export type SplitLayout = 'workflow' | 'matrix without 6' | 'matrix with 5 twice';
export const SPLIT_LAYOUTS: readonly SplitLayout[] = ['workflow', 'matrix without 6', 'matrix with 5 twice'];

export function splitOracle(row: Record<string, unknown>): unknown {
  switch (row.layout as SplitLayout) {
    case 'workflow':
      return { shards: 6, emptyShards: 0, everyFileRuns: true, noFileRunsTwice: true };
    case 'matrix without 6':
      return { shards: 5, emptyShards: 0, everyFileRuns: false, noFileRunsTwice: true };
    case 'matrix with 5 twice':
      return { shards: 7, emptyShards: 0, everyFileRuns: true, noFileRunsTwice: false };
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
  const of = row.required === 'four' ? 4 : 6;
  return {
    state: 'pending',
    waiting: SHARDS.slice(0, of).map((shard) => `${unitName(shard, of)} (not registered)`),
  };
}

export type ShardState = 'pass' | 'fail' | 'cancel' | 'pending' | 'unregistered';
export const SHARD_STATES: readonly ShardState[] = ['pass', 'fail', 'cancel', 'pending', 'unregistered'];
export const ORACLE_SHARDS: readonly number[] = SHARDS;

/** One shard differs, every other check of the run is green. */
export function oneShardOracle(row: Record<string, unknown>): unknown {
  const name = unitName(row.shard as number, 6);
  switch (row.state as ShardState) {
    case 'pass':
      return { state: 'ok', failed: [], waiting: [] };
    case 'fail':
    case 'cancel':
      return { state: 'fail', failed: [name], waiting: [] };
    case 'pending':
      return { state: 'pending', failed: [], waiting: [name] };
    case 'unregistered':
      return { state: 'pending', failed: [], waiting: [`${name} (not registered)`] };
  }
}
