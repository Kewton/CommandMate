/**
 * Migration v75: keep the send operation keys on the chat_messages row (Issue #4962).
 *
 * `operation_keys` holds send operation keys (each matching the agreed shape,
 * with no whitespace) separated by one space, or NULL for a row with none. It
 * is plural because a resend of the same body inherits the earlier row's key(s)
 * when #379 replaces the row. Rows that existed before this migration are not
 * backfilled: they read NULL.
 *
 * The column and its index are checked separately: a database that already has
 * the column (without the index) still gets the partial index in `up`. `down`
 * drops the index first and then the column, because SQLite refuses to drop a
 * column an index names. v73's archive guard on `chat_messages` has one
 * worktree column and a condition that names no other column, so it need not
 * be rebuilt here and the new column is frozen on archived rows as well.
 */

import type Database from 'better-sqlite3';
import type { Migration } from './runner';

/** The v75 column on `chat_messages`. */
export const V75_CHAT_MESSAGE_COLUMN = 'operation_keys';

/** The partial index over rows that carry at least one key. */
export const V75_OPERATION_KEYS_INDEX = 'idx_chat_messages_operation_keys';

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
    (row) => row.name
  );
}

export const v75_migrations: Migration[] = [
  {
    version: 75,
    name: 'message-operation-keys',
    up: (db) => {
      if (!columnNames(db, 'chat_messages').includes(V75_CHAT_MESSAGE_COLUMN)) {
        db.exec(`ALTER TABLE chat_messages ADD COLUMN ${V75_CHAT_MESSAGE_COLUMN} TEXT DEFAULT NULL`);
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS ${V75_OPERATION_KEYS_INDEX} ON chat_messages(worktree_id) WHERE ${V75_CHAT_MESSAGE_COLUMN} IS NOT NULL`
      );
    },
    down: (db) => {
      db.exec(`DROP INDEX IF EXISTS ${V75_OPERATION_KEYS_INDEX}`);
      if (columnNames(db, 'chat_messages').includes(V75_CHAT_MESSAGE_COLUMN)) {
        db.exec(`ALTER TABLE chat_messages DROP COLUMN ${V75_CHAT_MESSAGE_COLUMN}`);
      }
    },
  },
];
