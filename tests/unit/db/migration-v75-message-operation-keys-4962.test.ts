/**
 * Issue #4962: migration v75 adds chat_messages.operation_keys and its index.
 * All databases are in-memory.
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  CURRENT_SCHEMA_VERSION,
  getCurrentVersion,
  rollbackMigrations,
  runMigrations,
} from '@/lib/db/db-migrations';
import { migrations } from '@/lib/db/migrations';
import { runMigrations as runMigrationList } from '@/lib/db/migrations/runner';
import { v75_migrations } from '@/lib/db/migrations/v75-message-operation-keys';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';

function createV74Db(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrationList(db, migrations.filter((m) => m.version <= 74));
  return db;
}

function createLatestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function insertWorktree(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO worktrees
      (id, name, path, repository_path, repository_name, branch, cli_tool_id)
      VALUES (?, ?, ?, '/cm-4962', 'repo', ?, 'claude')`
  ).run(id, id, `/cm-4962/${id}`, 'main');
}

function insertMessage(
  db: Database.Database,
  id: string,
  worktreeId: string,
  content: string,
  timestamp: number
): void {
  db.prepare(
    `INSERT INTO chat_messages
      (id, worktree_id, role, content, timestamp, message_type, cli_tool_id, instance_id, archived)
      VALUES (?, ?, 'user', ?, ?, 'normal', 'claude', 'claude', 0)`
  ).run(id, worktreeId, content, timestamp);
}

function tableColumns(db: Database.Database): unknown[] {
  return db.prepare('PRAGMA table_info(chat_messages)').all();
}

function operationKeysIndexSql(db: Database.Database): string | undefined {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_chat_messages_operation_keys'"
    )
    .get() as { sql?: string } | undefined;
  return row?.sql;
}

describe('migration v75: chat_messages.operation_keys', () => {
  it('starts at schema version 75 and adds a nullable TEXT column', () => {
    const db = createLatestDb();
    try {
      expect(CURRENT_SCHEMA_VERSION).toBe(75);
      expect(getCurrentVersion(db)).toBe(75);

      const columns = tableColumns(db) as Array<{
        name: string;
        type: string;
        notnull: number;
        pk: number;
      }>;
      const operationKeys = columns.find((c) => c.name === 'operation_keys');
      expect(operationKeys).toBeDefined();
      expect(operationKeys?.type).toBe('TEXT');
      expect(operationKeys?.notnull).toBe(0);
      expect(operationKeys?.pk).toBe(0);

      insertWorktree(db, 'wt-v75');
      insertMessage(db, 'm-v75', 'wt-v75', 'hello', 1);
      const row = db
        .prepare('SELECT operation_keys FROM chat_messages WHERE id = ?')
        .get('m-v75') as { operation_keys: string | null };
      expect(row.operation_keys).toBeNull();
    } finally {
      db.close();
    }
  });

  it('upgrades a populated v74 database without changing existing rows or rowids', () => {
    const db = createV74Db();
    try {
      insertWorktree(db, 'wt-v74');
      insertMessage(db, 'm1', 'wt-v74', 'first', 1);
      insertMessage(db, 'm2', 'wt-v74', 'second', 2);

      const before = db
        .prepare('SELECT rowid AS __rowid, * FROM chat_messages ORDER BY rowid')
        .all() as Array<Record<string, unknown>>;

      runMigrations(db);

      expect(getCurrentVersion(db)).toBe(75);
      const after = db
        .prepare('SELECT rowid AS __rowid, * FROM chat_messages ORDER BY rowid')
        .all() as Array<Record<string, unknown>>;

      expect(after).toHaveLength(2);
      expect(after.every((row) => row.operation_keys === null)).toBe(true);
      const withoutOperationKeys = after.map(({ operation_keys: _operationKeys, ...rest }) => rest);
      expect(withoutOperationKeys).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('creates the index when only the column already exists', () => {
    const db = createV74Db();
    try {
      db.prepare('ALTER TABLE chat_messages ADD COLUMN operation_keys TEXT').run();

      expect(() => runMigrations(db)).not.toThrow();
      expect(getCurrentVersion(db)).toBe(75);

      const sql = operationKeysIndexSql(db);
      expect(sql).toBeDefined();
      expect(sql).toContain('worktree_id');
      expect(sql).toContain('WHERE operation_keys IS NOT NULL');
    } finally {
      db.close();
    }
  });

  it('is idempotent when the v75 up migration and runMigrations run again', () => {
    const db = createLatestDb();
    try {
      const columnsBefore = tableColumns(db);
      const indexBefore = operationKeysIndexSql(db);
      expect(indexBefore).toBeDefined();

      expect(() => v75_migrations[0].up(db)).not.toThrow();
      expect(() => runMigrations(db)).not.toThrow();

      expect(tableColumns(db)).toEqual(columnsBefore);
      expect(operationKeysIndexSql(db)).toBe(indexBefore);
    } finally {
      db.close();
    }
  });

  it('rolls back to schema version 74 and restores columns and rows', () => {
    const db = createV74Db();
    try {
      insertWorktree(db, 'wt-rollback');
      insertMessage(db, 'm1', 'wt-rollback', 'first', 1);
      insertMessage(db, 'm2', 'wt-rollback', 'second', 2);

      const columnsBefore = tableColumns(db);
      const rowsBefore = db
        .prepare('SELECT * FROM chat_messages ORDER BY rowid')
        .all();

      runMigrations(db);
      db.prepare(
        "UPDATE chat_messages SET operation_keys = 'op4962-key-0001' WHERE id = 'm1'"
      ).run();

      rollbackMigrations(db, 74);

      expect(getCurrentVersion(db)).toBe(74);
      expect(operationKeysIndexSql(db)).toBeUndefined();
      expect(tableColumns(db)).toEqual(columnsBefore);
      expect(
        db.prepare('SELECT * FROM chat_messages ORDER BY rowid').all()
      ).toEqual(rowsBefore);
    } finally {
      db.close();
    }
  });

  it('keeps operation_keys frozen for archived worktrees', () => {
    const db = createLatestDb();
    try {
      insertWorktree(db, 'wt-a');
      insertMessage(db, 'm1', 'wt-a', 'hello', 1);
      db.prepare(
        "UPDATE chat_messages SET operation_keys = 'op4962-first-key-0001' WHERE id = 'm1'"
      ).run();

      deleteWorktreesByIds(db, ['wt-a']);

      const archived = db
        .prepare('SELECT worktree_id, operation_keys FROM chat_messages WHERE id = ?')
        .get('m1') as { worktree_id: string; operation_keys: string | null };
      expect(archived.worktree_id).toMatch(/^archived:/);
      expect(archived.operation_keys).toBe('op4962-first-key-0001');

      db.prepare(
        "UPDATE chat_messages SET operation_keys = 'op4962-second-key-0002' WHERE id = 'm1'"
      ).run();
      const afterUpdate = db
        .prepare('SELECT operation_keys FROM chat_messages WHERE id = ?')
        .get('m1') as { operation_keys: string | null };
      expect(afterUpdate.operation_keys).toBe('op4962-first-key-0001');
    } finally {
      db.close();
    }
  });
});
