/**
 * Issue #4538: migration v74 adds `session_relays.requester_tool` (TEXT, NULL
 * allowed, no default), keeps every existing row as it was (NULL, no backfill),
 * can be re-run, and rolls back to exactly the v73 table. The column survives
 * the archive of a deleted worktree and a worktree-id rename (#4490), and v73's
 * UPDATE guard on an archived relay names it.
 *
 * Every database is `:memory:`; no file DB is opened.
 *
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
import {
  rollbackMigrations as rollbackMigrationList,
  runMigrations as runMigrationList,
  type Migration,
} from '@/lib/db/migrations/runner';
import { v74_migrations } from '@/lib/db/migrations/v74-relay-requester-tool';
import { renameWorktreeIdPreservingChildren } from '@/lib/db/migrations/worktree-id-rename';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';

const T0 = 1_800_000_000_000;
const FROZEN = 'trg_v73_session_relays_archived_frozen';

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: unknown;
  pk: number;
}

function columns(db: Database.Database): ColumnInfo[] {
  return db.prepare('PRAGMA table_info(session_relays)').all() as ColumnInfo[];
}

function v73Db(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrationList(db, migrations.filter((m) => m.version <= 73));
  return db;
}

function insertWorktree(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch, cli_tool_id)
     VALUES (?, ?, ?, '/cm-4538', 'repo', ?, 'claude')`
  ).run(id, id, `/cm-4538/${id}`, `b-${id}`);
}

function insertRelay(db: Database.Database, id: string, from: string, to: string): void {
  db.prepare(
    `INSERT INTO session_relays
       (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id, state, hops,
        created_at, updated_at, expires_at, bind_mode)
     VALUES (?, ?, 'reg-9', ?, 'codex', 'pending', 1, ?, ?, ?, 'legacy')`
  ).run(id, from, to, T0, T0, T0 + 1000);
}

function rows(db: Database.Database): Array<Record<string, unknown>> {
  return db.prepare('SELECT rowid AS __rowid, * FROM session_relays ORDER BY rowid').all() as Array<
    Record<string, unknown>
  >;
}

function triggerSql(db: Database.Database): string | undefined {
  return (
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(FROZEN) as
      | { sql: string }
      | undefined
  )?.sql;
}

describe('Issue #4538 S1: v74 adds requester_tool', () => {
  it('4538 S1 a new database: TEXT, NULL allowed, no default, not a key', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const column = columns(db).find((c) => c.name === 'requester_tool');
    expect(column).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 });
    db.close();
  });

  it('4538 S1 a v73 database with rows: the rows read NULL, every other column as before', () => {
    const db = v73Db();
    insertWorktree(db, 'wt-a');
    insertWorktree(db, 'wt-b');
    insertRelay(db, 'r1', 'wt-a', 'wt-b');
    insertRelay(db, 'r2', 'wt-b', 'wt-a');
    const before = rows(db);
    runMigrations(db);
    expect(getCurrentVersion(db)).toBe(75);
    const after = rows(db);
    expect(after.map((row) => row.requester_tool)).toEqual([null, null]);
    expect(after.map(({ requester_tool: _ignored, ...rest }) => rest)).toEqual(before);
    db.close();
  });

  it('4538 S1 a re-run of v74 (and of the runner) does not fail and changes nothing', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const shape = columns(db);
    const trigger = triggerSql(db);
    expect(() => v74_migrations[0].up(db)).not.toThrow();
    expect(() => runMigrations(db)).not.toThrow();
    expect(columns(db)).toEqual(shape);
    expect(triggerSql(db)).toBe(trigger);
    db.close();
  });
});

describe('Issue #4538 S2: v74 rolls back to the v73 table', () => {
  it('4538 S2 the head is v74', () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(75); // #4962: v75 since
  });

  it('4538 S2 down drops the column alone: every other column and row as at v73', () => {
    const db = v73Db();
    insertWorktree(db, 'wt-a');
    insertWorktree(db, 'wt-b');
    insertRelay(db, 'r1', 'wt-a', 'wt-b');
    const shape = columns(db);
    const before = rows(db);
    runMigrations(db);
    db.prepare("UPDATE session_relays SET requester_tool = 'codex' WHERE id = 'r1'").run();
    rollbackMigrations(db, 73);
    expect(getCurrentVersion(db)).toBe(73);
    expect(columns(db)).toEqual(shape);
    expect(rows(db)).toEqual(before);
    db.close();
  });

  it('4538 S2 after down, the archived-relay guard is there and names every v73 column', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    rollbackMigrations(db, 73);
    const sql = triggerSql(db) ?? '';
    expect(sql).not.toBe('');
    const names = columns(db).map((c) => c.name);
    expect(names).not.toContain('requester_tool');
    expect(names.filter((name) => !/worktree_id$/.test(name) && !sql.includes(`NEW."${name}" IS OLD."${name}"`))).toEqual([]);
    expect(sql).not.toContain('requester_tool');
    db.close();
  });
});

describe('Issue #4538 S2: down restores v73\'s archived-relay guard exactly', () => {
  /** The trigger's SQL with every run of whitespace made one space. */
  const normalized = (sql: string | undefined): string => (sql ?? '').replace(/\s+/g, ' ').trim();

  it('4538 S2 the guard\'s SQL after v74 up → down equals the SQL v73 created (whitespace normalized)', () => {
    const v73 = v73Db();
    const expected = normalized(triggerSql(v73));
    v73.close();
    expect(expected).toContain('BEFORE UPDATE ON session_relays');

    const db = v73Db();
    v74_migrations[0].up(db);
    expect(normalized(triggerSql(db))).not.toBe(expected);
    v74_migrations[0].down!(db);
    expect(normalized(triggerSql(db))).toBe(expected);
    db.close();
  });
});

describe('Issue #4538 S3: the column survives the archive and the rename (#4490)', () => {
  it('4538 S3 the guard on an archived relay names requester_tool: an UPDATE of it is ignored', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    expect(triggerSql(db)).toContain('NEW."requester_tool" IS OLD."requester_tool"');
    insertWorktree(db, 'wt-a');
    insertWorktree(db, 'wt-b');
    insertRelay(db, 'r1', 'wt-a', 'wt-b');
    db.prepare("UPDATE session_relays SET requester_tool = 'codex' WHERE id = 'r1'").run();
    deleteWorktreesByIds(db, ['wt-b']);
    const archived = db.prepare("SELECT to_worktree_id, requester_tool FROM session_relays WHERE id = 'r1'").get() as {
      to_worktree_id: string;
      requester_tool: string | null;
    };
    expect(archived.to_worktree_id).toMatch(/^archived:/);
    expect(archived.requester_tool).toBe('codex');
    db.prepare("UPDATE session_relays SET requester_tool = 'gemini' WHERE id = 'r1'").run();
    expect(db.prepare("SELECT requester_tool FROM session_relays WHERE id = 'r1'").get()).toEqual({ requester_tool: 'codex' });
    db.close();
  });

  it('4538 S3 a worktree-id rename keeps the record and moves the end', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    insertWorktree(db, 'wt-a');
    insertWorktree(db, 'wt-b');
    insertRelay(db, 'r1', 'wt-a', 'wt-b');
    db.prepare("UPDATE session_relays SET requester_tool = 'codex' WHERE id = 'r1'").run();
    db.transaction(() => renameWorktreeIdPreservingChildren(db, 'wt-a', 'wt-new', T0))();
    expect(db.prepare("SELECT from_worktree_id, requester_tool FROM session_relays WHERE id = 'r1'").get()).toEqual({
      from_worktree_id: 'wt-new',
      requester_tool: 'codex',
    });
    db.close();
  });
});

// ---------------------------------------------------------------------------
// The rollback as a whole (reinstruct 2): the outer wrap and defer_foreign_keys
// ---------------------------------------------------------------------------

/** Every table of the main schema, every row (rowid where there is one), and the schema itself. */
function wholeImage(db: Database.Database): Record<string, unknown> {
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((t) => t.name);
  const out: Record<string, unknown> = {
    schema: db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
  };
  for (const table of tables) out[table] = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
  return out;
}

describe('Issue #4538: a refused rollback is wrapped and changes nothing', () => {
  it('4538 rollback to v72 with an archived worktree: "Rollback to v72 failed:" around the step\'s error, cause kept, the DB as it was', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    insertWorktree(db, 'wt-a');
    insertWorktree(db, 'wt-b');
    insertRelay(db, 'r1', 'wt-a', 'wt-b');
    db.prepare("UPDATE session_relays SET requester_tool = 'codex' WHERE id = 'r1'").run();
    deleteWorktreesByIds(db, ['wt-b']);
    const before = wholeImage(db);

    let thrown: unknown = null;
    try {
      rollbackMigrations(db, 72);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message.startsWith('Rollback to v72 failed: ')).toBe(true);
    expect(error.message).toContain('Rollback of migration 73 failed: ');
    expect(error.message).toContain('cannot be rolled back');
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toContain('Rollback of migration 73 failed: ');

    expect(getCurrentVersion(db)).toBe(75);
    expect(wholeImage(db)).toEqual(before);
    db.close();
  });
});

describe('Issue #4538: defer_foreign_keys turned on by one step does not reach the next', () => {
  it('4538 v74\'s down turns it on; v73\'s down (the next step) reads 0', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const seen: number[] = [];
    // Copies of the two entries; the shared `migrations` array and its objects are not touched.
    const list: Migration[] = migrations.map((migration) => {
      if (migration.version === 74) {
        return {
          ...migration,
          down: (d: Database.Database) => {
            migration.down!(d);
            d.pragma('defer_foreign_keys = ON');
          },
        };
      }
      if (migration.version === 73) {
        return {
          ...migration,
          down: (d: Database.Database) => {
            seen.push(d.pragma('defer_foreign_keys', { simple: true }) as number);
            migration.down!(d);
          },
        };
      }
      return migration;
    });
    rollbackMigrationList(db, list, 72);
    expect(seen).toEqual([0]);
    expect(getCurrentVersion(db)).toBe(72);
    expect(migrations.find((m) => m.version === 74)?.down).toBe(v74_migrations[0].down);
    db.close();
  });
});
