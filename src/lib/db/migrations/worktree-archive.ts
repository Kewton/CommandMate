/**
 * What deleting a worktree does to its child rows (Issue #4490).
 *
 * Deleting a worktree used to delete every row that referenced it: the
 * verification runs, the tasks, the schedule runs, the relays, the chat, the
 * cost samples. Those are records of what happened, not state of the worktree,
 * and they went with a `git worktree remove` followed by any sync.
 *
 * Now a delete splits the children by the lifetime registered for them
 * (`WORKTREE_CHILD_LIFETIMES` in `worktree-child-tables.ts`):
 *
 * - `state` rows go, as before;
 * - `history` rows stay, re-pointed from the worktree's live ID to an archive
 *   ID (`archived:<archive_id>`), with the few columns that would otherwise
 *   claim something is still in flight closed (running → cancelled);
 * - `ledger` rows (append-only, guarded by their own triggers) are left alone.
 *
 * The archive ID is minted per delete, one `worktree_archives` row each, so a
 * worktree later re-created at the same path (same live ID) never sees the old
 * history, and two deletes of the same ID never merge (案 R). A live ID cannot
 * contain `:` (`path-validator.ts`, `api-client.ts`), so the prefix can never
 * collide with one.
 *
 * Lives under `migrations/` for the reason `worktree-id-rename.ts` does: the
 * rename's collision path and migration v73 need it, and neither may import
 * `worktree-db.ts`.
 */

import type Database from 'better-sqlite3';
import {
  getWorktreeChildTables,
  getWriteGuardedTables,
  lifetimeOf,
  type WorktreeChildTable,
} from './worktree-child-tables';

/** Prefix of every archive ID. The one definition of "this row's worktree is gone". */
export const ARCHIVED_WORKTREE_ID_PREFIX = 'archived:';

/** The archive ledger (v73). Not a child table: its column is not `worktree_id`. */
export const WORKTREE_ARCHIVES_TABLE = 'worktree_archives';

/** Whether `worktreeId` is an archive ID (the worktree it named was deleted). */
export function isArchivedWorktreeId(worktreeId: string | null | undefined): boolean {
  return typeof worktreeId === 'string' && worktreeId.startsWith(ARCHIVED_WORKTREE_ID_PREFIX);
}

/**
 * SQL predicate: `column` holds an archive ID. `column` is an identifier the
 * caller writes (never user input), optionally qualified (`r.worktree_id`).
 */
export function archivedWorktreeSql(column: string): string {
  return `(${column} LIKE '${ARCHIVED_WORKTREE_ID_PREFIX}%')`;
}

/** SQL predicate: `column` does not hold an archive ID. */
export function liveWorktreeSql(column: string): string {
  return `(${column} NOT LIKE '${ARCHIVED_WORKTREE_ID_PREFIX}%')`;
}

/**
 * A relay is archived when EITHER end is (the one definition, §3): its
 * delivery would type into, or report from, a worktree that is gone.
 */
export function archivedRelaySql(alias = ''): string {
  const prefix = alias ? `${alias}.` : '';
  return `(${archivedWorktreeSql(`${prefix}from_worktree_id`)} OR ${archivedWorktreeSql(`${prefix}to_worktree_id`)})`;
}

/** SQL predicate: neither end of the relay is archived. */
export function liveRelaySql(alias = ''): string {
  return `(NOT ${archivedRelaySql(alias)})`;
}

/** Whether a relay (by its two ends) is archived. */
export function isArchivedRelay(relay: { fromWorktreeId: string; toWorktreeId: string }): boolean {
  return isArchivedWorktreeId(relay.fromWorktreeId) || isArchivedWorktreeId(relay.toWorktreeId);
}

/**
 * The columns a delete closes on a history row that is still in flight (§1).
 * Only these and the worktree column change; everything else is the record.
 */
export interface HistoryTerminalRule {
  table: string;
  /** SQL `SET` list applied to the open rows (bound parameter `@now`). */
  set: string;
  /** SQL predicate selecting the open rows. */
  open: string;
}

/** Rows owned through a worktree column. Applied before the column is re-pointed. */
export const HISTORY_TERMINAL_RULES: readonly HistoryTerminalRule[] = [
  {
    table: 'verification_runs',
    set: "status = 'cancelled', finished_at = COALESCE(finished_at, @now)",
    open: "status = 'running'",
  },
  {
    table: 'tasks',
    set: "status = 'cancelled', updated_at = @now, finished_at = COALESCE(finished_at, @now)",
    open: "status IN ('pending','running','waiting_input','verifying')",
  },
  {
    table: 'execution_logs',
    set: "status = 'cancelled', completed_at = COALESCE(completed_at, @now)",
    open: "status = 'running'",
  },
  {
    // State only: the payload, its id, the reply slot and the delivery columns
    // are the record of what was owed, and stay (cancelRelay is NOT reused).
    table: 'session_relays',
    set: "state = 'cancelled'",
    open: "state IN ('pending','prompt')",
  },
  {
    table: 'timer_messages',
    set: "status = 'cancelled'",
    open: "status IN ('pending','sending')",
  },
];

function tableExists(db: Database.Database, table: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

function columnsOf(db: Database.Database, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
      (column) => column.name
    )
  );
}

/** One row of `worktree_archives`. */
export interface WorktreeArchive {
  archiveId: number;
  archivedWorktreeId: string;
  originalWorktreeId: string;
  path: string | null;
  branch: string | null;
  repositoryPath: string | null;
  deletedAt: number;
}

/**
 * Record that `worktreeId` is being deleted and mint its archive ID. Reads the
 * worktree row (when there still is one) for the path and branch the archive
 * keeps. Caller supplies the transaction.
 */
export function createWorktreeArchive(
  db: Database.Database,
  worktreeId: string,
  now: number
): string {
  const row = db
    .prepare('SELECT path, branch, repository_path FROM worktrees WHERE id = ?')
    .get(worktreeId) as
    | { path: string | null; branch?: string | null; repository_path: string | null }
    | undefined;
  const info = db
    .prepare(
      `INSERT INTO ${WORKTREE_ARCHIVES_TABLE}
         (original_worktree_id, path, branch, repository_path, deleted_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      worktreeId,
      row?.path ?? null,
      row?.branch ?? null,
      row?.repository_path ?? null,
      now
    );
  return `${ARCHIVED_WORKTREE_ID_PREFIX}${Number(info.lastInsertRowid)}`;
}

/** The archive behind an archive ID, or null. */
export function getWorktreeArchive(
  db: Database.Database,
  archivedWorktreeId: string
): WorktreeArchive | null {
  if (!isArchivedWorktreeId(archivedWorktreeId)) return null;
  const archiveId = Number(archivedWorktreeId.slice(ARCHIVED_WORKTREE_ID_PREFIX.length));
  if (!Number.isInteger(archiveId)) return null;
  if (!tableExists(db, WORKTREE_ARCHIVES_TABLE)) return null;
  const row = db
    .prepare(
      `SELECT archive_id, original_worktree_id, path, branch, repository_path, deleted_at
         FROM ${WORKTREE_ARCHIVES_TABLE} WHERE archive_id = ?`
    )
    .get(archiveId) as
    | {
        archive_id: number;
        original_worktree_id: string;
        path: string | null;
        branch: string | null;
        repository_path: string | null;
        deleted_at: number;
      }
    | undefined;
  if (!row) return null;
  return {
    archiveId: row.archive_id,
    archivedWorktreeId,
    originalWorktreeId: row.original_worktree_id,
    path: row.path,
    branch: row.branch,
    repositoryPath: row.repository_path,
    deletedAt: row.deleted_at,
  };
}

/**
 * How many worktree IDs one statement binds (r2 R5). The widest statement — a
 * relay's two columns re-pointed by `CASE` — binds 6 per ID, so 500 keeps it
 * at 3,000, far under SQLite's 32,766 variables. Every batch runs inside the
 * caller's one transaction.
 */
export const WORKTREE_ID_BATCH = 500;

/** `ids` cut into batches of {@link WORKTREE_ID_BATCH}. */
export function inBatches<T>(ids: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < ids.length; i += WORKTREE_ID_BATCH) batches.push(ids.slice(i, i + WORKTREE_ID_BATCH));
  return batches;
}

/**
 * Retire the child rows of `worktreeIds` (§3), without touching the worktree
 * rows themselves. Caller supplies the transaction and deletes the parents.
 *
 * Order: history rows still in flight are closed, history rows are re-pointed
 * to the archive ID, state rows are deleted. Ledgers are not written.
 *
 * Before v73 (a migration running an older step, e.g. the rename collision in
 * v54/v55) there is no archive table: history rows are then left on the old
 * ID, and v73 moves such parentless rows to an archive (Q8).
 *
 * @returns The archive ID minted for each worktree (empty before v73)
 */
export function retireWorktreeChildRows(
  db: Database.Database,
  worktreeIds: readonly string[],
  now: number = Date.now(),
  children: WorktreeChildTable[] = getWorktreeChildTables(db)
): Map<string, string> {
  const archives = new Map<string, string>();
  if (worktreeIds.length === 0) return archives;

  const { noUpdate, noDelete } = getWriteGuardedTables(db);
  const canArchive = tableExists(db, WORKTREE_ARCHIVES_TABLE);

  if (canArchive) {
    for (const worktreeId of worktreeIds) {
      archives.set(worktreeId, createWorktreeArchive(db, worktreeId, now));
    }
  }

  const history = children.filter(
    ({ table, column }) => lifetimeOf(table, column) === 'history'
  );
  const state = children.filter(({ table, column }) => lifetimeOf(table, column) === 'state');

  if (canArchive) {
    const byTable = new Map<string, string[]>();
    for (const { table, column } of history) {
      if (noUpdate.has(table)) continue;
      byTable.set(table, [...(byTable.get(table) ?? []), column]);
    }
    const batches = inBatches(worktreeIds);

    // 1. Close what is still in flight. Done for every worktree before any row
    //    is re-pointed: an archived row is frozen by its own trigger (v73), so
    //    nothing may be written to it after step 2.
    for (const ids of batches) {
      const inList = ids.map(() => '?').join(',');
      for (const rule of HISTORY_TERMINAL_RULES) {
        const columns = byTable.get(rule.table);
        if (!columns) continue;
        const owned = columns.map((column) => `"${column}" IN (${inList})`).join(' OR ');
        db.prepare(`UPDATE "${rule.table}" SET ${rule.set} WHERE (${owned}) AND ${rule.open}`).run(
          { now },
          ...columns.flatMap(() => ids)
        );
      }
      // A gate still running inside a run of these worktrees: the run is closed
      // above, and the reconciler only looks at running runs (P1-2 (c)).
      if (byTable.has('verification_runs') && tableExists(db, 'verification_gate_results')) {
        db.prepare(
          `UPDATE verification_gate_results
              SET status = 'error', finished_at = COALESCE(finished_at, @now)
            WHERE status = 'running'
              AND run_id IN (SELECT id FROM verification_runs WHERE worktree_id IN (${inList}))`
        ).run({ now }, ...ids);
      }
    }

    // 2. Re-point the history rows to their archive: one statement per table
    //    and batch, so a relay whose two ends are both in the batch moves both
    //    at once (ends in different batches move one by one, which the relay's
    //    frozen trigger allows for the end that is not yet archived, r2 R1).
    for (const ids of batches) {
      const inList = ids.map(() => '?').join(',');
      for (const [table, columns] of byTable) {
        const sets = columns
          .map(
            (column) =>
              `"${column}" = CASE "${column}" ${ids.map(() => 'WHEN ? THEN ?').join(' ')} ELSE "${column}" END`
          )
          .join(', ');
        const where = columns.map((column) => `"${column}" IN (${inList})`).join(' OR ');
        const mapping = ids.flatMap((id) => [id, archives.get(id)!]);
        db.prepare(`UPDATE "${table}" SET ${sets} WHERE ${where}`).run(
          ...columns.flatMap(() => mapping),
          ...columns.flatMap(() => ids)
        );
      }
    }
  }

  // 3. State goes, as before.
  for (const ids of inBatches(worktreeIds)) {
    const placeholders = ids.map(() => '?').join(',');
    for (const { table, column } of state) {
      if (noDelete.has(table)) continue;
      db.prepare(`DELETE FROM "${table}" WHERE "${column}" IN (${placeholders})`).run(...ids);
    }
  }

  return archives;
}

/** Whether `table` has every column in `columns` (used by the version-tolerant paths). */
export function hasColumns(db: Database.Database, table: string, columns: string[]): boolean {
  if (!tableExists(db, table)) return false;
  const present = columnsOf(db, table);
  return columns.every((column) => present.has(column));
}
