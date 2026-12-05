/**
 * Live-schema introspection for "which tables reference a worktree".
 *
 * Lives under `migrations/` rather than next to `worktree-db.ts` because the
 * dependency has to point this way: migration v52 sweeps orphans with the same
 * enumeration the runtime uses, and a migration that imports `worktree-db.ts`
 * inherits every mock of it — `vi.mock('@/lib/db/worktree-db')` in an unrelated
 * suite made `runMigrations` throw `No "getDeletableWorktreeChildTables" export
 * is defined` (measured across 5 tests). Schema introspection is the more
 * foundational of the two, so it is what the other side imports.
 *
 * Issue #1621.
 */

import Database from 'better-sqlite3';

/** A table referencing `worktrees`, and the column that does the referencing. */
export interface WorktreeChildTable {
  table: string;
  column: string;
}

/**
 * How long a child row lives relative to its worktree (Issue #4490).
 *
 * - `state`: belongs to the live worktree and goes with it (sessions, roster,
 *   schedules, aliases, mem slots, …).
 * - `history`: a record of what happened; a delete re-points it to an archive
 *   ID instead of removing it (`worktree-archive.ts`).
 * - `ledger`: append-only and guarded by its own triggers; never written.
 */
export type WorktreeChildLifetime = 'state' | 'history' | 'ledger';

/** One registered `(table, column)` and its lifetime. */
export interface WorktreeChildLifetimeEntry extends WorktreeChildTable {
  lifetime: WorktreeChildLifetime;
}

/**
 * The one registry of child lifetimes (design §1, §2). Every `(table, column)`
 * the schema reports as a worktree child must appear here (pinned by
 * `tests/unit/db/worktree-history-4490.test.ts`); an unregistered child found
 * at runtime is kept as history, the side that loses nothing.
 */
export const WORKTREE_CHILD_LIFETIMES: readonly WorktreeChildLifetimeEntry[] = [
  { table: 'verification_runs', column: 'worktree_id', lifetime: 'history' },
  { table: 'tasks', column: 'worktree_id', lifetime: 'history' },
  { table: 'execution_logs', column: 'worktree_id', lifetime: 'history' },
  { table: 'session_relays', column: 'from_worktree_id', lifetime: 'history' },
  { table: 'session_relays', column: 'to_worktree_id', lifetime: 'history' },
  { table: 'chat_messages', column: 'worktree_id', lifetime: 'history' },
  { table: 'agent_session_costs', column: 'worktree_id', lifetime: 'history' },
  { table: 'agent_role_launch_records', column: 'worktree_id', lifetime: 'history' },
  { table: 'ask_correlations', column: 'worktree_id', lifetime: 'history' },
  { table: 'worktree_memos', column: 'worktree_id', lifetime: 'history' },
  { table: 'worktree_todos', column: 'worktree_id', lifetime: 'history' },
  { table: 'timer_messages', column: 'worktree_id', lifetime: 'history' },
  { table: 'skill_operations', column: 'worktree_id', lifetime: 'ledger' },
  { table: 'scheduled_executions', column: 'worktree_id', lifetime: 'state' },
  { table: 'session_states', column: 'worktree_id', lifetime: 'state' },
  { table: 'agent_instances', column: 'worktree_id', lifetime: 'state' },
  { table: 'skill_installations', column: 'worktree_id', lifetime: 'state' },
  { table: 'worktree_aliases', column: 'worktree_id', lifetime: 'state' },
  { table: 'opencode_instance_settings', column: 'worktree_id', lifetime: 'state' },
  { table: 'session_notes', column: 'worktree_id', lifetime: 'state' },
  { table: 'session_note_versions', column: 'worktree_id', lifetime: 'state' },
  { table: 'agent_instance_roles', column: 'worktree_id', lifetime: 'state' },
  { table: 'agent_instance_creation_keys', column: 'worktree_id', lifetime: 'state' },
  { table: 'mem_instance_incarnations', column: 'worktree_id', lifetime: 'state' },
  { table: 'mem_worktree_incarnations', column: 'worktree_id', lifetime: 'state' },
  { table: 'session_brief_boundaries', column: 'worktree_id', lifetime: 'state' },
  { table: 'suggestion_shown', column: 'worktree_id', lifetime: 'state' },
];

const LIFETIME_BY_KEY = new Map(
  WORKTREE_CHILD_LIFETIMES.map((entry) => [JSON.stringify([entry.table, entry.column]), entry.lifetime])
);

/**
 * The lifetime of `(table, column)`. Unregistered is `history`: a child the
 * registry does not know is kept rather than deleted (§2).
 */
export function lifetimeOf(table: string, column: string): WorktreeChildLifetime {
  return LIFETIME_BY_KEY.get(JSON.stringify([table, column])) ?? 'history';
}

/** Conventional name of the column holding a worktree reference. */
const WORKTREE_REFERENCE_COLUMN = 'worktree_id';

/**
 * Discover every table that references a worktree, along with the referencing
 * column. Derived dynamically from the live schema so it never drifts out of
 * sync with future migrations that add child tables.
 *
 * Two sources are unioned:
 *
 * 1. a `worktree_id` column, **whether or not** the table declares a foreign key
 * 2. a declared foreign key to `worktrees(id)`, whatever the column is named
 *
 * Source 1 is what Issue #1621 adds. FK metadata alone (all this did before)
 * silently skipped `tasks` (#1548), `verification_runs` (#1544) and
 * `skill_operations` (#1428): all three carry a `worktree_id` but declare no
 * constraint, so a rename left them pointing at an ID that no longer exists and
 * a delete left them behind as orphans — no CASCADE fires without a FK.
 *
 * Source 2 is kept so a future table whose FK column is *not* named
 * `worktree_id` keeps being followed; dropping it would be a regression for
 * every table #1151 already handled.
 *
 * Issue #1151, #1621.
 */
export function getWorktreeChildTables(db: Database.Database): WorktreeChildTable[] {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .all() as Array<{ name: string }>;

  const children: WorktreeChildTable[] = [];
  const seen = new Set<string>();
  const add = (table: string, column: string): void => {
    // JSON encoding keeps the pair unambiguous whatever the identifiers contain.
    const key = JSON.stringify([table, column]);
    if (seen.has(key)) return;
    seen.add(key);
    children.push({ table, column });
  };

  for (const { name: tableName } of tables) {
    if (tableName === 'worktrees') continue;

    // PRAGMA identifiers cannot be bound; `tableName` comes from sqlite_master,
    // not user input, so string interpolation here is safe.
    const columns = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{
      name: string;
    }>;
    if (columns.some((column) => column.name === WORKTREE_REFERENCE_COLUMN)) {
      add(tableName, WORKTREE_REFERENCE_COLUMN);
    }

    const fks = db.prepare(`PRAGMA foreign_key_list("${tableName}")`).all() as Array<{
      table: string;
      from: string;
      to: string | null;
    }>;
    for (const fk of fks) {
      if (fk.table === 'worktrees' && (fk.to === 'id' || fk.to === null)) {
        add(tableName, fk.from);
      }
    }

    // Source 3 (Issue #4490): the registry. v73 drops the foreign keys of the
    // history tables, after which `session_relays.from_worktree_id` /
    // `to_worktree_id` are named by nothing the schema says; a registered column
    // that exists in this schema is a child whatever it is called.
    const present = new Set(columns.map((column) => column.name));
    for (const entry of WORKTREE_CHILD_LIFETIMES) {
      if (entry.table === tableName && present.has(entry.column)) {
        add(tableName, entry.column);
      }
    }
  }
  return children;
}

/**
 * Tables the schema itself refuses to let us rewrite, per statement kind.
 *
 * An append-only ledger enforces itself with a `BEFORE UPDATE` / `BEFORE DELETE`
 * trigger that calls `RAISE(ABORT, ...)`; `skill_operations` declares both
 * (#1234, migrations v44/v48). Such a table carries a `worktree_id` yet is
 * deliberately *not* owned by its worktree's lifetime: `querySkillOperationAudit`
 * reads it across every worktree for the dashboard feed, exactly like v51 keeps
 * `task_events` alive after its task is gone. Sweeping it is not cleanup, it is
 * destroying audit history — and it does not even fail safely: the trigger
 * aborts the statement, which rolls back the whole enclosing transaction, so a
 * blind sweep breaks worktree deletion outright (measured: `deleteWorktreesByIds`
 * threw `skill_operations is append-only` and the worktree row survived; the
 * same sweep inside migration v52 fails startup).
 *
 * Detected from trigger SQL rather than by table name so a future ledger is
 * protected the moment it declares its guard (Issue #1621).
 */
export function getWriteGuardedTables(db: Database.Database): {
  noUpdate: Set<string>;
  noDelete: Set<string>;
} {
  const triggers = db
    .prepare("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger'")
    .all() as Array<{ tbl_name: string; sql: string | null }>;

  const noUpdate = new Set<string>();
  const noDelete = new Set<string>();
  for (const trigger of triggers) {
    if (!trigger.sql) continue;
    if (!/\bRAISE\s*\(\s*ABORT/i.test(trigger.sql)) continue;
    if (/\bBEFORE\s+UPDATE\b/i.test(trigger.sql)) noUpdate.add(trigger.tbl_name);
    if (/\bBEFORE\s+DELETE\b/i.test(trigger.sql)) noDelete.add(trigger.tbl_name);
  }
  return { noUpdate, noDelete };
}

/**
 * Child tables whose rows a worktree actually owns — the `state` children
 * getWorktreeChildTables reports, minus the append-only ledgers that outlive it.
 * This is the set a delete or an orphan sweep may delete from (Issue #1621).
 *
 * Issue #4490: `history` children are not in it — a delete re-points them to an
 * archive (`worktree-archive.ts`) and v52's orphan sweep leaves them for v73.
 */
export function getDeletableWorktreeChildTables(
  db: Database.Database
): WorktreeChildTable[] {
  const { noDelete } = getWriteGuardedTables(db);
  return getWorktreeChildTables(db).filter(
    ({ table, column }) => !noDelete.has(table) && lifetimeOf(table, column) === 'state'
  );
}
