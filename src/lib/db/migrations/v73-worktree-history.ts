/**
 * Migration v73: keep a deleted worktree's history (Issue #4490 PR1, design
 * `design-4490-pr1-v4.md` §2–§7).
 *
 * 1. `worktree_archives` — one append-only row per deleted worktree; its
 *    `archive_id` is what `archived:<archive_id>` names. The column holding the
 *    old ID is `original_worktree_id`, not `worktree_id`, so the table is not
 *    itself discovered as a child of a worktree (P1-4).
 * 2. `execution_logs.schedule_name` — the schedule's name copied onto each run,
 *    so a run outlives the schedule (which is state and goes with the worktree).
 * 3. The nine history tables that declared `ON DELETE CASCADE` to `worktrees`
 *    are rebuilt without it (and `execution_logs` without its CASCADE to
 *    `scheduled_executions`). The rebuild copies `rowid` explicitly, up and
 *    down: `chat_messages` and `agent_role_launch_records` are ordered by rowid
 *    and a copy by column list renumbers it (P1-1). No table references any of
 *    the nine, so `foreign_keys` stays on.
 * 4. Triggers, standing in for what the foreign keys did and adding the one
 *    rule they could not express:
 *    - BEFORE INSERT on the nine tables: the worktree (and for
 *      `execution_logs` the schedule) must exist, as the foreign key required.
 *    - BEFORE INSERT on `tasks` / `verification_runs`, which never had a
 *      foreign key (P2-4, 案 C): refused only when the worktree is gone AND
 *      the archive ledger names it (`original_worktree_id`) — a run or task
 *      started for a worktree that a delete has just archived. An ID the ledger
 *      never saw passes, as on develop (limit: an ID deleted before v73 with no
 *      history left behind is not in the ledger).
 *    - UPDATE is not guarded: re-pointing a row to its archive ID has to pass.
 *    - BEFORE UPDATE … RAISE(IGNORE) when the row is archived: an archived row
 *      is the record as it stood at the delete, and every later writer by id
 *      (a finishing gate, a timer that was mid-send, a cost upsert for the same
 *      session id, a relay delivery result) becomes a no-op in the same
 *      statement that would have written it (§4, I6, I12).
 *    - `verification_gate_results` has no worktree column: a gate may not be
 *      opened in an archived run (the runner then stops, as it did when the
 *      foreign key refused the row), and an archived run's gates are frozen.
 * 5. Rows already parentless (Q8) — left behind by `foreign_keys = OFF`, by
 *    `tasks` / `verification_runs` written in a window, or by v52 no longer
 *    sweeping history — move to an archive (path and branch unknown) so a
 *    worktree re-created under the same ID does not inherit them.
 *
 * Up and down each compare the database's foreign-key violations before and
 * after, row by row (table, rowid, parent, fkid): one they add fails them and
 * the runner's transaction rolls everything back; one already there, in any
 * table, does not (r2 R2).
 *
 * `down` refuses once any archive exists: it would have to drop the rows that
 * now point at one. Without archives it restores the v72 shape (constraints
 * included); the only way back from a database with archives is the
 * pre-migration backup.
 */

import type Database from 'better-sqlite3';
import type { Migration } from './runner';
import {
  ARCHIVED_WORKTREE_ID_PREFIX,
  WORKTREE_ARCHIVES_TABLE,
  retireWorktreeChildRows,
} from './worktree-archive';
import { getWorktreeChildTables, lifetimeOf } from './worktree-child-tables';

/** A foreign key v72 declares and v73 drops. All are ON DELETE CASCADE to `(id)`. */
interface DroppedForeignKey {
  column: string;
  parent: 'worktrees' | 'scheduled_executions';
}

/** The nine rebuilt tables and the foreign keys each loses. */
export const V73_REBUILT_TABLES: Readonly<Record<string, readonly DroppedForeignKey[]>> = {
  chat_messages: [{ column: 'worktree_id', parent: 'worktrees' }],
  worktree_memos: [{ column: 'worktree_id', parent: 'worktrees' }],
  execution_logs: [
    { column: 'schedule_id', parent: 'scheduled_executions' },
    { column: 'worktree_id', parent: 'worktrees' },
  ],
  timer_messages: [{ column: 'worktree_id', parent: 'worktrees' }],
  worktree_todos: [{ column: 'worktree_id', parent: 'worktrees' }],
  agent_session_costs: [{ column: 'worktree_id', parent: 'worktrees' }],
  session_relays: [
    { column: 'from_worktree_id', parent: 'worktrees' },
    { column: 'to_worktree_id', parent: 'worktrees' },
  ],
  agent_role_launch_records: [{ column: 'worktree_id', parent: 'worktrees' }],
  ask_correlations: [{ column: 'worktree_id', parent: 'worktrees' }],
};

/**
 * Tables that never had a foreign key but get an INSERT guard (P2-4): one that
 * refuses only an ID the archive ledger recorded as deleted (案 C).
 */
const GUARDED_WITHOUT_FK: Readonly<Record<string, readonly string[]>> = {
  tasks: ['worktree_id'],
  verification_runs: ['worktree_id'],
};

/** Prefix of every trigger this migration creates (down drops by it). */
const TRIGGER_PREFIX = 'trg_v73_';

const FK_ACTION = String.raw`(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))*`;
const PARENT = String.raw`"?(?:worktrees|scheduled_executions)"?\s*\(\s*"?id"?\s*\)`;
const TABLE_FK = new RegExp(
  String.raw`,\s*FOREIGN\s+KEY\s*\(\s*"?\w+"?\s*\)\s*REFERENCES\s+${PARENT}${FK_ACTION}`,
  'gi'
);
const COLUMN_FK = new RegExp(String.raw`\s+REFERENCES\s+${PARENT}${FK_ACTION}`, 'gi');
const CREATE_HEAD = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|'[^']+'|`[^`]+`|\[[^\]]+\]|\w+)/i;

interface ForeignKeyRow {
  table: string;
  from: string;
  to: string | null;
  on_delete: string;
}

function foreignKeys(db: Database.Database, table: string): ForeignKeyRow[] {
  return db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as ForeignKeyRow[];
}

function tableSql(db: Database.Database, table: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql: string } | undefined;
  if (!row) throw new Error(`v73: table ${table} is missing`);
  return row.sql;
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
    (column) => column.name
  );
}

/**
 * Rebuild `table` from `createSql` (whose head names `table`), copying every
 * row with its rowid and re-creating the table's indexes and triggers.
 */
function rebuildTable(db: Database.Database, table: string, createSql: string): void {
  const dependents = db
    .prepare(
      "SELECT type, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index','trigger') AND sql IS NOT NULL"
    )
    .all(table) as Array<{ type: string; sql: string }>;
  const columns = columnNames(db, table)
    .map((column) => `"${column}"`)
    .join(', ');
  const temp = `${table}__v73_rebuild`;

  db.exec(createSql.replace(CREATE_HEAD, `CREATE TABLE "${temp}"`));
  db.exec(`INSERT INTO "${temp}" (rowid, ${columns}) SELECT rowid, ${columns} FROM "${table}"`);
  db.exec(`DROP TABLE "${table}"`);
  db.exec(`ALTER TABLE "${temp}" RENAME TO "${table}"`);
  for (const { sql } of dependents) db.exec(sql);
}

/** The v73 form of `table`: its live CREATE without the dropped constraints. */
function stripForeignKeys(db: Database.Database, table: string): string {
  const expected = V73_REBUILT_TABLES[table];
  const actual = foreignKeys(db, table).filter(
    (fk) => fk.table === 'worktrees' || fk.table === 'scheduled_executions'
  );
  const describe = (fks: Array<{ column: string; parent: string }>): string =>
    fks
      .map((fk) => `${fk.column}->${fk.parent}`)
      .sort()
      .join(',');
  if (
    describe(actual.map((fk) => ({ column: fk.from, parent: fk.table }))) !== describe([...expected]) ||
    actual.some((fk) => fk.on_delete !== 'CASCADE')
  ) {
    throw new Error(`v73: unexpected foreign keys on ${table}`);
  }
  const sql = tableSql(db, table).replace(TABLE_FK, '').replace(COLUMN_FK, '');
  if (/\bREFERENCES\s+"?(?:worktrees|scheduled_executions)\b/i.test(sql)) {
    throw new Error(`v73: could not drop the foreign keys of ${table}`);
  }
  return sql;
}

/** The v72 form of `table`: its v73 CREATE with the constraints appended again. */
function restoreForeignKeys(db: Database.Database, table: string): string {
  const sql = tableSql(db, table).trimEnd();
  const close = sql.lastIndexOf(')');
  const clauses = V73_REBUILT_TABLES[table]
    .map(
      (fk) => `,\n  FOREIGN KEY (${fk.column}) REFERENCES ${fk.parent}(id) ON DELETE CASCADE`
    )
    .join('');
  return `${sql.slice(0, close)}${clauses}\n${sql.slice(close)}`;
}

/** `NEW.<column>` names an existing parent, on the nine rebuilt tables. */
function parentGuards(): Array<{ table: string; column: string; parent: string }> {
  const guards: Array<{ table: string; column: string; parent: string }> = [];
  for (const [table, fks] of Object.entries(V73_REBUILT_TABLES)) {
    for (const fk of fks) guards.push({ table, column: fk.column, parent: fk.parent });
  }
  return guards;
}

function archivedSql(column: string): string {
  return `${column} LIKE '${ARCHIVED_WORKTREE_ID_PREFIX}%'`;
}

/**
 * When an UPDATE of `table` is ignored. A row with one worktree column is
 * frozen as soon as that column holds an archive ID. A row with several (a
 * relay's `from_worktree_id` / `to_worktree_id`) is frozen as soon as any of
 * them does, except for the one change the delete and the rename still have to
 * make (r2 R1): moving a worktree column that is NOT archived (to an archive ID
 * on a delete, to the new ID on a rename) while the archived columns and every
 * other column stay as they are. An UPDATE that moves no live end (a relay
 * with both ends archived, or a write of the same values) is still ignored, so
 * a writer reading `changes` never sees an archived row as written. The other columns are listed from the schema
 * at v73; a column a later migration adds must be added here too (the r2 test
 * pins that every column is named).
 */
function frozenWhen(db: Database.Database, table: string, worktreeColumns: string[]): string {
  const anyArchived = worktreeColumns.map((column) => archivedSql(`OLD.${column}`)).join(' OR ');
  if (worktreeColumns.length < 2) return anyArchived;
  const archivedEndsKept = worktreeColumns
    .map((column) => `(NOT (${archivedSql(`OLD.${column}`)}) OR NEW."${column}" IS OLD."${column}")`)
    .join(' AND ');
  const othersKept = columnNames(db, table)
    .filter((column) => !worktreeColumns.includes(column))
    .map((column) => `NEW."${column}" IS OLD."${column}"`)
    .join(' AND ');
  const liveEndMoved = worktreeColumns
    .map((column) => `(NOT (${archivedSql(`OLD.${column}`)}) AND NEW."${column}" IS NOT OLD."${column}")`)
    .join(' OR ');
  return `(${anyArchived}) AND NOT ((${liveEndMoved}) AND ${archivedEndsKept} AND ${othersKept})`;
}

/**
 * r2 R2: the foreign-key violations of the whole database, one key per
 * violating row (table, rowid, parent, fkid). v73 compares the set before and
 * after: a violation already there (in any table) does not stop it; one it
 * adds does, even when it also removes another (same count).
 */
export function foreignKeyViolationKeys(db: Database.Database): Set<string> {
  const rows = db.prepare('PRAGMA foreign_key_check').all() as Array<{
    table: string;
    rowid: number | null;
    parent: string;
    fkid: number;
  }>;
  return new Set(rows.map((row) => JSON.stringify([row.table, row.rowid, row.parent, row.fkid])));
}

function assertNoAddedViolations(step: string, before: Set<string>, db: Database.Database): void {
  const added = [...foreignKeyViolationKeys(db)].filter((key) => !before.has(key));
  if (added.length > 0) {
    throw new Error(
      `v73 ${step} adds ${added.length} foreign key violation(s) [table, rowid, parent, fkid]: ` +
        added.slice(0, 5).join(', ')
    );
  }
}

function createTriggers(db: Database.Database): void {
  const archived = archivedSql;

  // INSERT: the parent must exist (what the foreign key did).
  for (const { table, column, parent } of parentGuards()) {
    db.exec(`
      CREATE TRIGGER ${TRIGGER_PREFIX}${table}_${column}_parent
      BEFORE INSERT ON ${table}
      WHEN NEW.${column} IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ${parent} WHERE id = NEW.${column})
      BEGIN
        SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: ${table}.${column} names no ${parent} row');
      END;
    `);
  }

  // INSERT on the two tables that never had a foreign key (案 C): refused only
  // for a worktree that is gone and that the ledger recorded as deleted, or
  // whose ID has the archive shape (r2 R3: `archived:<n>` names no worktree and
  // is in no ledger row's original_worktree_id, so the ledger test alone lets
  // it through).
  for (const [table, columns] of Object.entries(GUARDED_WITHOUT_FK)) {
    for (const column of columns) {
      db.exec(`
        CREATE TRIGGER ${TRIGGER_PREFIX}${table}_${column}_parent
        BEFORE INSERT ON ${table}
        WHEN NEW.${column} IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM worktrees WHERE id = NEW.${column})
          AND (
            ${archived(`NEW.${column}`)}
            OR EXISTS (SELECT 1 FROM ${WORKTREE_ARCHIVES_TABLE} WHERE original_worktree_id = NEW.${column})
          )
        BEGIN
          SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: ${table}.${column} names a deleted worktree');
        END;
      `);
    }
  }

  // r2 R4: a run naming a task of a deleted worktree. The worktree may have been
  // re-created at the same path (same ID) while the run's base ref resolved, so
  // the worktree guard above passes; the task's archive ID is what tells.
  db.exec(`
    CREATE TRIGGER ${TRIGGER_PREFIX}verification_runs_task_archived
    BEFORE INSERT ON verification_runs
    WHEN NEW.task_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM tasks WHERE id = NEW.task_id AND ${archived('worktree_id')})
    BEGIN
      SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: verification_runs.task_id names a task of a deleted worktree');
    END;
  `);

  // UPDATE: an archived row is frozen (one trigger per table, every column).
  const frozen: Record<string, string[]> = {};
  for (const [table, fks] of Object.entries(V73_REBUILT_TABLES)) {
    frozen[table] = fks.filter((fk) => fk.parent === 'worktrees').map((fk) => fk.column);
  }
  for (const [table, columns] of Object.entries(GUARDED_WITHOUT_FK)) frozen[table] = [...columns];
  for (const [table, columns] of Object.entries(frozen)) {
    db.exec(`
      CREATE TRIGGER ${TRIGGER_PREFIX}${table}_archived_frozen
      BEFORE UPDATE ON ${table}
      WHEN ${frozenWhen(db, table, columns)}
      BEGIN
        SELECT RAISE(IGNORE);
      END;
    `);
  }

  // Gates reach their worktree through the run.
  db.exec(`
    CREATE TRIGGER ${TRIGGER_PREFIX}verification_gate_results_archived_run
    BEFORE INSERT ON verification_gate_results
    WHEN EXISTS (SELECT 1 FROM verification_runs WHERE id = NEW.run_id AND ${archived('worktree_id')})
    BEGIN
      SELECT RAISE(ABORT, 'FOREIGN KEY constraint failed: verification_gate_results.run_id names an archived run');
    END;
  `);
  db.exec(`
    CREATE TRIGGER ${TRIGGER_PREFIX}verification_gate_results_archived_frozen
    BEFORE UPDATE ON verification_gate_results
    WHEN EXISTS (SELECT 1 FROM verification_runs WHERE id = OLD.run_id AND ${archived('worktree_id')})
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);
}

/**
 * Q8: every history row whose worktree is neither a live row nor an archive
 * moves to an archive of its own (one per distinct missing ID).
 */
function archiveParentlessHistory(db: Database.Database, now: number): void {
  const history = getWorktreeChildTables(db).filter(
    ({ table, column }) => lifetimeOf(table, column) === 'history'
  );
  const missing = new Set<string>();
  for (const { table, column } of history) {
    const rows = db
      .prepare(
        `SELECT DISTINCT "${column}" AS id FROM "${table}"
          WHERE "${column}" IS NOT NULL
            AND "${column}" NOT LIKE '${ARCHIVED_WORKTREE_ID_PREFIX}%'
            AND NOT EXISTS (SELECT 1 FROM worktrees WHERE worktrees.id = "${table}"."${column}")`
      )
      .all() as Array<{ id: string }>;
    for (const { id } of rows) missing.add(id);
  }
  if (missing.size === 0) return;
  retireWorktreeChildRows(db, [...missing].sort(), now);
  console.log(`Archived the history of ${missing.size} worktree(s) that no longer exist`);
}

export const v73_migrations: Migration[] = [
  {
    version: 73,
    name: 'worktree-history',
    up: (db) => {
      db.exec(`
        CREATE TABLE ${WORKTREE_ARCHIVES_TABLE} (
          archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
          original_worktree_id TEXT NOT NULL,
          path TEXT,
          branch TEXT,
          repository_path TEXT,
          deleted_at INTEGER NOT NULL
        );
        CREATE INDEX idx_worktree_archives_original
          ON ${WORKTREE_ARCHIVES_TABLE} (original_worktree_id);
        CREATE TRIGGER ${TRIGGER_PREFIX}worktree_archives_no_update
        BEFORE UPDATE ON ${WORKTREE_ARCHIVES_TABLE}
        BEGIN
          SELECT RAISE(ABORT, 'worktree_archives is append-only');
        END;
        CREATE TRIGGER ${TRIGGER_PREFIX}worktree_archives_no_delete
        BEFORE DELETE ON ${WORKTREE_ARCHIVES_TABLE}
        BEGIN
          SELECT RAISE(ABORT, 'worktree_archives is append-only');
        END;
      `);

      const violationsBefore = foreignKeyViolationKeys(db);

      db.exec('ALTER TABLE execution_logs ADD COLUMN schedule_name TEXT');
      db.exec(`
        UPDATE execution_logs
           SET schedule_name = (
             SELECT name FROM scheduled_executions WHERE scheduled_executions.id = execution_logs.schedule_id
           )
      `);

      for (const table of Object.keys(V73_REBUILT_TABLES)) {
        rebuildTable(db, table, stripForeignKeys(db, table));
      }

      createTriggers(db);
      archiveParentlessHistory(db, Date.now());

      assertNoAddedViolations('up', violationsBefore, db);
    },
    down: (db) => {
      const archives = db
        .prepare(`SELECT COUNT(*) AS n FROM ${WORKTREE_ARCHIVES_TABLE}`)
        .get() as { n: number };
      if (archives.n > 0) {
        throw new Error(
          `v73 cannot be rolled back: ${archives.n} deleted worktree(s) keep their history in ` +
            `${WORKTREE_ARCHIVES_TABLE}, and the v72 schema would drop it. ` +
            'Restore the pre-migration backup instead.'
        );
      }

      const violationsBefore = foreignKeyViolationKeys(db);

      const triggers = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE ?")
        .all(`${TRIGGER_PREFIX}%`) as Array<{ name: string }>;
      for (const { name } of triggers) db.exec(`DROP TRIGGER IF EXISTS "${name}"`);

      for (const table of Object.keys(V73_REBUILT_TABLES)) {
        rebuildTable(db, table, restoreForeignKeys(db, table));
      }
      db.exec('ALTER TABLE execution_logs DROP COLUMN schedule_name');
      db.exec(`DROP TABLE ${WORKTREE_ARCHIVES_TABLE}`);
      assertNoAddedViolations('down', violationsBefore, db);
    },
  },
];
