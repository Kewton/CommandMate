/**
 * The reference oracle for the mouth's pass-through test (Issue #4664 PR-1).
 *
 * A small, honest table: two independent axes, one exclusion, and an oracle
 * that — like a real product — only looks at one axis while another one is in
 * its "blocking" state. Its values come from nothing under `src/`, which is
 * also what gives the independence guard at least one real `*.oracle.ts` to
 * read (G3: an empty scan is red).
 *
 * The shape is deliberately the #4424 FileViewer one: while an outer modal is
 * open, the FileViewer's own value cannot change what is shown. `layer=inside`
 * does discriminate `viewer`, so this oracle needs no `alike`; the guard's own
 * controls cover the value that is alike on purpose.
 */

import type { TableRow } from '@tests/helpers/table-test';

export interface FixtureRow extends TableRow {
  /** Whether the outer modal is open. While it is, nothing inside renders. */
  layer: 'outside' | 'inside';
  /** Which viewer is mounted inside the modal. */
  viewer: 'none' | 'file';
}

export function fixtureLabel(value: unknown): string {
  return String(value);
}

/**
 * What the screen shows for a row. `layer=outside` wins: the outer modal hides
 * everything, so `viewer` makes no difference there. `layer=inside` renders the
 * active viewer.
 */
export function fixtureOracle(row: TableRow): string {
  if (row.layer === 'outside') return 'outer modal';
  return row.viewer === 'file' ? 'file viewer' : 'nothing';
}


/**
 * An oracle that answers every row the same. Only a table that declares its
 * other values `alike` (with a reason) can be built on it, and then every row
 * observes the same thing — the vacuity check's positive control.
 */
export function sameAnswerOracle(_row: TableRow): string {
  return 'same';
}
