/**
 * The reference reading of the table gate r4 / r4.2 (Issue #4664 PR-2b; design-4664-pr2b-r4.md §2〜§4,
 * r4.1, design-4664-pr2b-r42.md §1〜§4). It imports nothing from scripts/ or src/: every answer is
 * written out here as the design states it.
 *
 * 1. The sidecar's shape (r4.2 §3). Four keys are required and never null: `version`, `issue`, `key`,
 *    `scopeAreas`. Four fields may be left out or be null, and both read as null: `item`, `risk`,
 *    `table`, `table.writers`. Every key inside a mapping that is there (`scopeAreas[]`'s `area` /
 *    `pattern`, `risk.areas` / `risk.none`, `table.test` / `table.oracle`, `writers.grep` /
 *    `writers.under`) is required. A key the declaration does not name, a value of another type, a
 *    null where null is not allowed, a required key deleted → `malformed`. Whatever reads is handed
 *    back with the four nullable fields as null when they were left out.
 *
 * 2. The checkpoints of merge-pr.mjs `main` and publish-pr.mjs `main` (r4 §4, r4.1 P1-2 / P2-1, r4.2
 *    §1 / §2). At each point the table input is read again and compared with what the precheck
 *    recorded (`tin:<digest>`); the HEAD is read again and held to the pin; merge-pr holds the PR's
 *    base to the pin. A difference, a read that fails, a record without `tin` or with another one →
 *    the command stops: exit 1, a reason with `table:` in it, and nothing after the point (no push,
 *    no `gh pr create`, no `gh pr merge`, no ok record of the merge / the PR). The precheck is not run
 *    again for the table's sake (Q1). The base's ref moving on is not a difference: the reads are
 *    made on the pinned OIDs and the base's OID is not in the fingerprint (r4.2 §2) — that row reaches
 *    the operation like the row without a fault.
 *
 * 3. The precheck's verdict on the sidecar's four states (r4.2 §4, Q6): unreadable and malformed fail
 *    whatever the marker and the areas say; absent and read are steps 1〜6 as before (a branch without
 *    the marker, or whose root has none, is not-applicable).
 */

import type { TableRow } from '@tests/helpers/table-test';

// ---------------------------------------------------------------------------------------------
// 1. the sidecar's shape
// ---------------------------------------------------------------------------------------------

/** The keys a sidecar must have, never null (r4.2 §3). */
export const REQUIRED_SIDECAR_KEYS = ['version', 'issue', 'key', 'scopeAreas'] as const;
/** The fields that may be left out or null, both read as null (r4.2 §3). Dotted from the root. */
export const NULLABLE_SIDECAR_PATHS = ['item', 'risk', 'table', 'table.writers'] as const;

export type ShapeMutation = 'none' | 'delete' | 'null' | 'wrongType' | 'extraKey';
export interface ShapeObservation {
  state: 'read' | 'malformed' | 'absent' | 'unreadable';
}

/** The answer of the read layer for the writer's output with `mutation` applied at `path`. */
export function shapeOracle(row: TableRow): ShapeObservation {
  const mutation = row.mutation as ShapeMutation;
  const path = row.path as string;
  if (mutation === 'none') return { state: 'read' };
  if (mutation === 'wrongType' || mutation === 'extraKey') return { state: 'malformed' };
  // delete / null: only the nullable fields take either.
  return { state: (NULLABLE_SIDECAR_PATHS as readonly string[]).includes(path) ? 'read' : 'malformed' };
}

export const SHAPE_ISSUE = 3477;
export const SHAPE_KEY = '3477-x';
export const SHAPE_SCOPE_AREAS = [{ area: 'gate', pattern: 'scripts/orchestrate/**' }];
export const SHAPE_RISK = { areas: { areas: ['gate'] }, none: { none: 'the wording only' } } as const;
export const SHAPE_TABLE = {
  plain: { test: 'tests/unit/x/t.test.ts', oracle: 'tests/unit/x/t.oracle.ts', writers: null },
  writers: { test: 'tests/unit/x/t.test.ts', oracle: 'tests/unit/x/t.oracle.ts', writers: { grep: 'appendRecord\\(', under: 'scripts' } },
} as const;

export interface WrittenObservation {
  state: string;
  value?: unknown;
}

/**
 * The writer's output (contract.mjs tableSidecar) for `item` × `risk` × `table`, a field left out
 * where the axis says `omit` (`writersOmitted`: a table whose `writers` key is left out): read, with
 * every field left out handed back as null.
 */
export function writtenOracle(row: TableRow): WrittenObservation {
  const item = row.item === 'omit' || row.item === null ? null : row.item;
  const risk = row.risk === 'areas' ? SHAPE_RISK.areas : row.risk === 'none' ? SHAPE_RISK.none : null;
  const table =
    row.table === 'plain' || row.table === 'writersOmitted' ? SHAPE_TABLE.plain : row.table === 'writers' ? SHAPE_TABLE.writers : null;
  return {
    state: 'read',
    value: { version: 1, issue: SHAPE_ISSUE, key: SHAPE_KEY, item, scopeAreas: SHAPE_SCOPE_AREAS, risk, table },
  };
}

// ---------------------------------------------------------------------------------------------
// 2. the checkpoints of merge-pr main and publish-pr main
// ---------------------------------------------------------------------------------------------

/** Where the fault starts. `start`: before the command; the others at the event named. */
export type Trigger = 'start' | 'push-retry' | 'before-merge' | 'before-create';
export type Fault =
  | 'none'
  | 'base-advances'
  | 'sidecar-absent'
  | 'sidecar-unreadable'
  | 'sidecar-malformed'
  | 'sidecar-changed'
  | 'ls-tree-fails'
  | 'rev-list-fails'
  | 'diff-fails'
  | 'spawn-throws'
  | 'head-moves'
  | 'pr-base-differs'
  | 'record-other-tin'
  | 'record-no-tin';

/** The faults after which the command still reaches its operation. */
export const REACHING_FAULTS: readonly Fault[] = ['none', 'base-advances'];

export interface CheckpointObservation {
  exit: number;
  /** The side effects after the trigger, each once, sorted: push / merge / create / record. */
  after: string[];
  /** Whether the error output names `table:`. */
  table: boolean;
  /** How often the precheck was run (merge-pr only; publish-pr runs none). */
  prechecks: number;
}

const MERGE_REACHES: Record<string, string[]> = {
  start: ['merge', 'push', 'record'],
  'push-retry': ['merge', 'push', 'record'],
  'before-merge': ['merge', 'record'],
};
const PUBLISH_REACHES: Record<string, string[]> = {
  start: ['create', 'push', 'record'],
  'push-retry': ['create', 'push', 'record'],
  'before-create': ['create', 'record'],
};

function checkpoint(reaches: Record<string, string[]>, row: TableRow): CheckpointObservation {
  const fault = row.fault as Fault;
  if (REACHING_FAULTS.includes(fault)) return { exit: 0, after: reaches[row.trigger as string], table: false, prechecks: 0 };
  return { exit: 1, after: [], table: true, prechecks: 0 };
}

export function mergeCheckpointOracle(row: TableRow): CheckpointObservation {
  return checkpoint(MERGE_REACHES, row);
}

export function publishCheckpointOracle(row: TableRow): CheckpointObservation {
  return checkpoint(PUBLISH_REACHES, row);
}

// ---------------------------------------------------------------------------------------------
// 3. the precheck's verdict on the sidecar's four states
// ---------------------------------------------------------------------------------------------

export type MarkerAt = 'present' | 'root-absent' | 'absent';
export type SidecarState = 'absent' | 'read-waiver' | 'unreadable' | 'malformed';

export interface VerdictObservation {
  verdict: 'not-applicable' | 'ok' | 'fail';
  code: string | null;
}

export function sidecarStateOracle(row: TableRow): VerdictObservation {
  const sidecar = row.sidecar as SidecarState;
  if (sidecar === 'unreadable') return { verdict: 'fail', code: 'sidecar-unreadable' };
  if (sidecar === 'malformed') return { verdict: 'fail', code: 'sidecar-malformed' };
  if (row.marker !== 'present') return { verdict: 'not-applicable', code: null };
  if (sidecar === 'read-waiver') return { verdict: 'ok', code: null };
  // absent, the gate on: a change in an area with no contract fails, none in an area is step 1's.
  return row.areas === 'gate' ? { verdict: 'fail', code: 'no-contract' } : { verdict: 'not-applicable', code: null };
}
