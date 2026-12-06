/**
 * Migration v74: record the requester's tool on the relay row (Issue #4538).
 *
 * A reply is typed into the relay's `from` end, resolved again from the roster at
 * delivery. When that end was a registered instance and its roster row went away,
 * the same instance id resolves to the worktree's default tool — another session.
 * #4498 remembered the roster's tool in memory, which a restart (or a pump run
 * while no payload was listed) forgot. The tool is now written on the row, once,
 * when the relay is opened.
 *
 * - `requester_tool` — the `from` end's tool, only when the open resolved it from
 *   a roster row (`resolvedBy === 'roster'`); NULL for an ad-hoc id, a failed read
 *   or the resolver's fallback, and for every row that existed before this
 *   migration (no backfill: an old open row behaves as before, up to its TTL).
 *   Written by the INSERT only; nothing updates it.
 *
 * TEXT, NULL allowed, no default. Not indexed, part of a key or named in a CHECK.
 *
 * v73's UPDATE guard on an archived relay (`trg_v73_session_relays_archived_frozen`)
 * names every column of `session_relays` — a column it missed would be writable
 * on an archived row — so it is created again here with the new column, and the
 * rollback creates it again without it (dropping the column first needs the
 * trigger gone, as it names the column). The trigger keeps its v73 name: v73's
 * own rollback drops every `trg_v73_` trigger by that prefix. The condition is
 * v73's `frozenWhen`, written out here because a migration must not change once
 * shipped.
 *
 * `up` skips a column already present, so a re-run does not fail; `down` drops
 * exactly this column and leaves every other column and row as it was.
 */

import type Database from 'better-sqlite3';
import type { Migration } from './runner';
import { ARCHIVED_WORKTREE_ID_PREFIX } from './worktree-archive';

/** The v74 column on `session_relays`. */
export const V74_SESSION_RELAY_COLUMN = 'requester_tool';

/** v73's guard on an archived relay, created again with the table's columns. */
const FROZEN_TRIGGER = 'trg_v73_session_relays_archived_frozen';

/** The relay's worktree columns (v73's `V73_REBUILT_TABLES.session_relays`). */
const RELAY_WORKTREE_COLUMNS = ['from_worktree_id', 'to_worktree_id'] as const;

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
    (row) => row.name
  );
}

function hasTrigger(db: Database.Database, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) !==
    undefined
  );
}

function archivedSql(column: string): string {
  return `${column} LIKE '${ARCHIVED_WORKTREE_ID_PREFIX}%'`;
}

/**
 * v73's `frozenWhen` for `session_relays`: ignored when either end is archived,
 * except an UPDATE that moves a live end alone (the archive and the rename).
 */
function frozenWhen(db: Database.Database): string {
  const ends: readonly string[] = RELAY_WORKTREE_COLUMNS;
  const anyArchived = ends.map((column) => archivedSql(`OLD.${column}`)).join(' OR ');
  const archivedEndsKept = ends
    .map((column) => `(NOT (${archivedSql(`OLD.${column}`)}) OR NEW."${column}" IS OLD."${column}")`)
    .join(' AND ');
  const othersKept = columnNames(db, 'session_relays')
    .filter((column) => !ends.includes(column))
    .map((column) => `NEW."${column}" IS OLD."${column}"`)
    .join(' AND ');
  const liveEndMoved = ends
    .map((column) => `(NOT (${archivedSql(`OLD.${column}`)}) AND NEW."${column}" IS NOT OLD."${column}")`)
    .join(' OR ');
  return `(${anyArchived}) AND NOT ((${liveEndMoved}) AND ${archivedEndsKept} AND ${othersKept})`;
}

/** Change the table's columns with v73's guard dropped, then create it again over the result. */
function withFrozenTriggerRebuilt(db: Database.Database, change: () => void): void {
  const guarded = hasTrigger(db, FROZEN_TRIGGER);
  if (guarded) db.exec(`DROP TRIGGER "${FROZEN_TRIGGER}"`);
  change();
  if (!guarded) return;
  db.exec(`
    CREATE TRIGGER ${FROZEN_TRIGGER}
    BEFORE UPDATE ON session_relays
    WHEN ${frozenWhen(db)}
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);
}

export const v74_migrations: Migration[] = [
  {
    version: 74,
    name: 'relay-requester-tool',
    up: (db) => {
      if (columnNames(db, 'session_relays').includes(V74_SESSION_RELAY_COLUMN)) return;
      withFrozenTriggerRebuilt(db, () => {
        db.exec(`ALTER TABLE session_relays ADD COLUMN ${V74_SESSION_RELAY_COLUMN} TEXT`);
      });
    },
    down: (db) => {
      if (!columnNames(db, 'session_relays').includes(V74_SESSION_RELAY_COLUMN)) return;
      withFrozenTriggerRebuilt(db, () => {
        db.exec(`ALTER TABLE session_relays DROP COLUMN ${V74_SESSION_RELAY_COLUMN}`);
      });
    },
  },
];
