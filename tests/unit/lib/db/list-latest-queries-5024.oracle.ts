/**
 * Oracle for the Issue #5024 table test of the worktree list's "latest row per
 * group" answer: the latest message time per agent instance.
 *
 * Written from the rules alone. This module imports nothing (no `src/` values
 * or types) and holds no SQL: it folds the stored rows by hand.
 */

export type KeysAxis = 'instance' | 'cli-only' | 'none' | 'empty';
export type WhenAxis = 'newer' | 'same' | 'older';
export type ArchivedAxis = 'neither' | 'B' | 'both';
export type AfterAxis = 'keep' | 'delete-B';

/** The axis values, in order; the first of each is the neutral one. */
export const KEYS_VALUES: readonly KeysAxis[] = ['instance', 'cli-only', 'none', 'empty'];
export const WHEN_VALUES: readonly WhenAxis[] = ['newer', 'same', 'older'];
export const ARCHIVED_VALUES: readonly ArchivedAxis[] = ['neither', 'B', 'both'];
export const AFTER_VALUES: readonly AfterAxis[] = ['keep', 'delete-B'];

/** One stored message. */
export interface StoredRow {
  id: string;
  role: 'user' | 'assistant';
  timestamp: number;
  cli: string | null;
  instance: string | null;
  archived: 0 | 1;
  content: string;
}

/** The answer for one worktree, as entries in the order the object lists them. */
export interface Observation {
  times: [string, number][];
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
      role: 'user',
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
 * Every row counts, archived or not. A row belongs to its instance; with none,
 * to its tool; with neither, to `claude`. An empty string is an instance of its
 * own.
 */
function expectedTimes(rows: readonly StoredRow[]): [string, number][] {
  const latest = new Map<string, number>();
  for (const { instance, cli, timestamp } of rows) {
    const key = instance ?? cli ?? 'claude';
    latest.set(key, Math.max(latest.get(key) ?? timestamp, timestamp));
  }
  return [...latest].sort(([a], [b]) => ascending(a, b));
}

export function expectedObservation(row: Record<string, unknown>): Observation {
  const rows = storedRows(row).filter(({ id }) => !(row.after === 'delete-B' && id === 'B'));
  return { times: expectedTimes(rows) };
}
