/**
 * Issue #4466 PR0: what the table observes — the snapshot of the tables a send operation
 * writes and of what it does outside the database, and their difference (design §6.1).
 * Rows are compared by content, not counted: a row rewritten in place is a change too. The
 * outside readers are passed in (the fakes that record them are the test file's mocks).
 */

import type Database from 'better-sqlite3';

/**
 * The tables of §6.1 (tasks, roster and roles, relays with `requester_tool`, the transcript,
 * mem and its incarnations), `worktree_archives` (§6.1 第 3.2 版, Z5: taken whole, not by
 * worktree id), and what a send or a roster write touches beside them (mem's `now`, the
 * roster's idempotency keys, the worktree row, the brief boundary, the role launch record,
 * the session state, the ask correlation).
 */
export const OBSERVED_TABLES = [
  'tasks', 'task_events', 'agent_instances', 'agent_instance_roles', 'agent_instance_creation_keys', 'session_relays',
  'chat_messages', 'session_notes', 'mem_items', 'mem_worktree_incarnations', 'mem_instance_incarnations', 'worktrees',
  'worktree_archives', 'session_brief_boundaries', 'agent_role_launch_records', 'session_states', 'ask_correlations',
] as const;
export type ObservedTable = (typeof OBSERVED_TABLES)[number];

/**
 * Outside the database (§6.1): every Auto-Yes state (`key=<JSON>`), pollers (`start:` / `stop:`), env
 * baselines (`name:sha256`), keys typed into the fake tmux (`tool:instance:message`), fake launches,
 * the fake WebSocket's broadcasts (N2).
 */
export interface OutsideObservation { grants: string[]; pollers: string[]; envSnapshots: string[]; typed: string[]; launched: string[]; broadcasts: string[] }
export interface OperationSnapshot { tables: Record<ObservedTable, string[]>; outside: OutsideObservation }

const tableExists = (db: Database.Database, table: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

export function takeSnapshot(db: Database.Database, outside: () => OutsideObservation): OperationSnapshot {
  const tables = {} as Record<ObservedTable, string[]>;
  for (const table of OBSERVED_TABLES) {
    // A renamed table must not read as "nothing changed": a test pins that all of them exist.
    tables[table] = tableExists(db, table)
      ? (db.prepare(`SELECT * FROM "${table}"`).all() as unknown[]).map((row) => JSON.stringify(row)).sort()
      : ['<missing table>'];
  }
  const seen = outside();
  return {
    tables,
    outside: { ...seen, grants: [...seen.grants].sort(), envSnapshots: [...seen.envSnapshots].sort(), pollers: [...seen.pollers], typed: [...seen.typed], launched: [...seen.launched], broadcasts: [...seen.broadcasts] },
  };
}

/** One part that differs: rows / items added and removed (a rewrite is both). */
export interface Change { part: ObservedTable | keyof OutsideObservation; added: string[]; removed: string[] }

function multisetDiff(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  const [left, added] = [new Map<string, number>(), [] as string[]];
  for (const item of before) left.set(item, (left.get(item) ?? 0) + 1);
  for (const item of after) {
    const n = left.get(item) ?? 0;
    if (n > 0) left.set(item, n - 1);
    else added.push(item);
  }
  const removed = [...left.entries()].flatMap(([item, n]) => Array.from({ length: n }, () => item));
  return { added, removed };
}

/** What changed between two snapshots; empty when nothing did (a refusal's I1). */
export function diffSnapshots(before: OperationSnapshot, after: OperationSnapshot): Change[] {
  const parts: Array<[Change['part'], readonly string[], readonly string[]]> = [
    ...OBSERVED_TABLES.map((table): [Change['part'], string[], string[]] => [table, before.tables[table], after.tables[table]]),
    ...(Object.keys(before.outside) as Array<keyof OutsideObservation>).map((part): [Change['part'], string[], string[]] => [part, before.outside[part], after.outside[part]]),
  ];
  return parts
    .map(([part, left, right]) => ({ part, ...multisetDiff(left, right) }))
    .filter(({ added, removed }) => added.length > 0 || removed.length > 0);
}

/** The changes left once the test's own (an interrupt's input) are taken out. */
export function withoutOwnChanges(changes: readonly Change[], own: readonly Change[]): Change[] {
  return changes
    .map(({ part, added, removed }) => {
      const mine = own.filter((change) => change.part === part);
      return { part, added: multisetDiff(mine.flatMap((m) => m.added), added).added, removed: multisetDiff(mine.flatMap((m) => m.removed), removed).added };
    })
    .filter(({ added, removed }) => added.length > 0 || removed.length > 0);
}

/** `part +a -r` per change, for a readable assertion message. */
export const summarizeChanges = (changes: readonly Change[]): string[] =>
  changes.map(({ part, added, removed }) => `${part} +${added.length} -${removed.length}`);
