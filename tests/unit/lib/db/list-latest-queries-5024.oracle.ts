/**
 * Oracle for the Issue #5024 table test of the worktree list's two "latest row
 * per group" answers: the latest message time per agent instance, and the
 * latest user message per CLI tool.
 *
 * Written from the rules alone. This module imports nothing (no `src/` values
 * or types) and holds no SQL: it folds the stored rows by hand.
 */

export type KeysAxis = 'instance' | 'cli-only' | 'none' | 'empty';
export type WhenAxis = 'newer' | 'same' | 'older';
export type ArchivedAxis = 'neither' | 'B' | 'both';
export type RoleAxis = 'user' | 'assistant';
export type AfterAxis = 'keep' | 'delete-B';

/** The axis values, in order; the first of each is the neutral one. */
export const KEYS_VALUES: readonly KeysAxis[] = ['instance', 'cli-only', 'none', 'empty'];
export const WHEN_VALUES: readonly WhenAxis[] = ['newer', 'same', 'older'];
export const ARCHIVED_VALUES: readonly ArchivedAxis[] = ['neither', 'B', 'both'];
export const ROLE_VALUES: readonly RoleAxis[] = ['user', 'assistant'];
export const AFTER_VALUES: readonly AfterAxis[] = ['keep', 'delete-B'];

/** One stored message, as far as the two answers can see it. */
export interface StoredRow {
  id: string;
  role: RoleAxis;
  timestamp: number;
  cli: string | null;
  instance: string | null;
  archived: 0 | 1;
  content: string;
}

/** Both answers for one worktree, as entries in the order the object lists them. */
export interface Observation {
  times: [string, number][];
  previews: [string, string][];
}

const KEY_COLUMNS: Record<KeysAxis, { cli: string | null; instance: string | null }> = {
  instance: { cli: 'codex', instance: 'codex-2' },
  'cli-only': { cli: 'codex', instance: null },
  none: { cli: null, instance: null },
  empty: { cli: 'codex', instance: '' },
};

const B_TIMESTAMP: Record<WhenAxis, number> = { newer: 2000, same: 1000, older: 500 };

/** The rows a table row stores, in insertion order. */
export function storedRows(row: Record<string, unknown>): StoredRow[] {
  const keys = KEY_COLUMNS[row.keys as KeysAxis];
  const archived = row.archived as ArchivedAxis;
  return [
    { id: 'F1', role: 'user', timestamp: 100, cli: 'claude', instance: 'claude', archived: 0, content: 'claude base' },
    { id: 'F2', role: 'user', timestamp: 150, cli: 'codex', instance: 'codex', archived: 0, content: 'codex base' },
    { id: 'A', role: 'user', timestamp: 1000, ...keys, archived: archived === 'both' ? 1 : 0, content: 'A text' },
    {
      id: 'B',
      role: row.role as RoleAxis,
      timestamp: B_TIMESTAMP[row.when as WhenAxis],
      ...keys,
      archived: archived === 'neither' ? 0 : 1,
      content: 'B text',
    },
  ];
}

/** Ascending by character code, not by locale. */
function ascending(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Every row counts, whatever its role and archived or not. A row belongs to its
 * instance; with none, to its tool; with neither, to `claude`. An empty string
 * is an instance of its own.
 */
function expectedTimes(rows: readonly StoredRow[]): [string, number][] {
  const latest = new Map<string, number>();
  for (const { instance, cli, timestamp } of rows) {
    const key = instance ?? cli ?? 'claude';
    latest.set(key, Math.max(latest.get(key) ?? timestamp, timestamp));
  }
  return [...latest].sort(([a], [b]) => ascending(a, b));
}

/**
 * Only user rows that are not archived count. The group is the tool; rows with
 * no tool are one group, listed first under the name `null`. The newest row
 * wins, and among equal times the one stored first. At most 50 UTF-16 units.
 */
function expectedPreviews(rows: readonly StoredRow[]): [string, string][] {
  const winners = new Map<string | null, StoredRow>();
  for (const row of rows) {
    if (row.role !== 'user' || row.archived === 1) continue;
    const current = winners.get(row.cli);
    if (current === undefined || row.timestamp > current.timestamp) winners.set(row.cli, row);
  }
  return [...winners]
    .sort(([a], [b]) => {
      if (a === null) return b === null ? 0 : -1;
      if (b === null) return 1;
      return ascending(a, b);
    })
    .map(([cli, { content }]): [string, string] => [cli ?? 'null', content.slice(0, 50)]);
}

export function expectedObservation(row: Record<string, unknown>): Observation {
  const rows = storedRows(row).filter(({ id }) => !(row.after === 'delete-B' && id === 'B'));
  return { times: expectedTimes(rows), previews: expectedPreviews(rows) };
}
