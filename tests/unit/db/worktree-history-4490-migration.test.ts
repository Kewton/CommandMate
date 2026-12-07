/**
 * Issue #4490 PR1 — the delete transaction and migration v73 (design
 * `design-4490-pr1-v4.md` §3・§5・§7, invariants I7・I8・I9・I11・I15・I16).
 *
 * The per-entry, per-table effect of a delete is the table test
 * (`worktree-history-4490.test.ts`); this file pins what that test does not:
 * the INSERT guards that replace the dropped foreign keys, the atomicity of the
 * delete, the v73 rebuild (rowid, keys, constraints, and its rollback), the
 * archive ledger across re-creation, and parentless rows from older databases.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations, rollbackMigrations, getCurrentVersion } from '@/lib/db/db-migrations';
import { migrations } from '@/lib/db/migrations';
import { runMigrations as runMigrationList } from '@/lib/db/migrations/runner';
import { getWorktreeChildTables } from '@/lib/db/migrations/worktree-child-tables';
import { V73_REBUILT_TABLES } from '@/lib/db/migrations/v73-worktree-history';
import { deleteWorktreesByIds, upsertWorktree } from '@/lib/db/worktree-db';
import { listTasks } from '@/lib/db/tasks-db';
import { listVerificationRuns } from '@/lib/db/verification-db';
import { getTimersByWorktree } from '@/lib/db/timer-db';

const T0 = 1_800_000_000_000;

/** Every history (table, column) of design §1, written here independently. */
const HISTORY: ReadonlyArray<[string, string]> = [
  ['verification_runs', 'worktree_id'],
  ['tasks', 'worktree_id'],
  ['execution_logs', 'worktree_id'],
  ['session_relays', 'from_worktree_id'],
  ['session_relays', 'to_worktree_id'],
  ['chat_messages', 'worktree_id'],
  ['agent_session_costs', 'worktree_id'],
  ['agent_role_launch_records', 'worktree_id'],
  ['ask_correlations', 'worktree_id'],
  ['worktree_memos', 'worktree_id'],
  ['worktree_todos', 'worktree_id'],
  ['timer_messages', 'worktree_id'],
];

function insertWorktree(db: Database.Database, id: string, path = `/cm-4490/${id}`, branch = `b-${id}`): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch)
     VALUES (?, ?, ?, '/cm-4490', 'repo', ?)`
  ).run(id, id, path, branch);
}

/**
 * One row per history table for `worktreeId` (and, for the relay, from and to
 * the same worktree). `suffix` keeps primary keys apart; `at` is the timestamp.
 */
function insertHistory(db: Database.Database, worktreeId: string, suffix: string, at = T0): void {
  db.prepare(
    `INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
     VALUES (?, ?, ?, 'm', ?, ?)`
  ).run(`sch-${suffix}`, worktreeId, `name-${suffix}`, at, at);
  db.prepare(
    `INSERT INTO verification_runs (worktree_id, trigger, status, started_at) VALUES (?, 'manual', 'passed', ?)`
  ).run(worktreeId, at);
  db.prepare(
    `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
     VALUES (?, ?, 'claude', 't', 'g', '{}', 'succeeded', ?, ?)`
  ).run(`task-${suffix}`, worktreeId, at, at);
  db.prepare(
    `INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
     VALUES (?, ?, ?, 'm', 'completed', ?, ?)`
  ).run(`log-${suffix}`, `sch-${suffix}`, worktreeId, at, at);
  db.prepare(
    `INSERT INTO session_relays (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id,
       state, created_at, updated_at, expires_at)
     VALUES (?, ?, 'claude', ?, 'codex', 'delivered', ?, ?, ?)`
  ).run(`relay-${suffix}`, worktreeId, worktreeId, at, at, at + 1000);
  db.prepare(
    `INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES (?, ?, 'user', 'c', ?)`
  ).run(`msg-${suffix}`, worktreeId, at);
  db.prepare(
    `INSERT INTO agent_session_costs (session_id, worktree_id, cli_tool_id, date, first_seen_at, observed_at)
     VALUES (?, ?, 'opencode', '2027-01-15', ?, ?)`
  ).run(`ses-${suffix}`, worktreeId, at, at);
  db.prepare(
    `INSERT INTO agent_role_launch_records (id, worktree_id, instance_id, cli_tool_id, phase,
       session_generation, source, recorded_at)
     VALUES (?, ?, 'claude', 'claude', 'launched', ?, 'test', ?)`
  ).run(`launch-${suffix}`, worktreeId, `gen-${suffix}`, at);
  db.prepare(
    `INSERT INTO ask_correlations (ask_id, worktree_id, instance_id, cli_tool_id, body_digest, created_at, updated_at)
     VALUES (?, ?, 'claude', 'claude', 'd', ?, ?)`
  ).run(`ask-${suffix}`, worktreeId, at, at);
  db.prepare(
    `INSERT INTO worktree_memos (id, worktree_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`
  ).run(`memo-${suffix}`, worktreeId, Number(suffix.replace(/\D/g, '') || 0), at, at);
  db.prepare(
    `INSERT INTO worktree_todos (id, worktree_id, content, created_at, updated_at) VALUES (?, ?, 'x', ?, ?)`
  ).run(`todo-${suffix}`, worktreeId, at, at);
  db.prepare(
    `INSERT INTO timer_messages (id, worktree_id, cli_tool_id, message, delay_ms, scheduled_send_time, status, created_at)
     VALUES (?, ?, 'claude', 'm', 1, ?, 'sent', ?)`
  ).run(`timer-${suffix}`, worktreeId, at, at);
}

function countOwned(db: Database.Database, worktreeId: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [table, column] of HISTORY) {
    out[`${table}.${column}`] = (
      db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" = ?`).get(worktreeId) as { n: number }
    ).n;
  }
  return out;
}

function fullImage(db: Database.Database): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    out[name] = db.prepare(`SELECT rowid AS __rowid, * FROM "${name}" ORDER BY rowid`).all();
  }
  return out;
}

// ---------------------------------------------------------------------------
// I7: an INSERT naming a worktree that is not there is refused
// ---------------------------------------------------------------------------

describe('#4490 I7: the INSERT guards that replace the dropped foreign keys', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    insertWorktree(db, 'live');
  });
  afterEach(() => db.close());

  // tasks / verification_runs never had a foreign key: their guard refuses only
  // an ID the archive ledger names (案 C, pinned in worktree-history-4490.test.ts).
  const REBUILT = HISTORY.filter(([table]) => table !== 'tasks' && table !== 'verification_runs');

  it.each(REBUILT)('%s.%s refuses a worktree that does not exist', (table, column) => {
    insertHistory(db, 'live', '1');
    // Copy the live row, then point the guarded column at a worktree that is not there.
    const row = db.prepare(`SELECT * FROM "${table}" WHERE "${column}" = 'live' LIMIT 1`).get() as Record<string, unknown>;
    const copy = { ...row, [column]: 'ghost' };
    for (const key of ['id', 'session_id', 'ask_id']) {
      if (typeof copy[key] === 'string') copy[key] = `${copy[key]}-copy`;
    }
    if (table === 'verification_runs') delete copy.id;
    if (table === 'worktree_memos') copy.position = 99;
    const names = Object.keys(copy);
    const insert = (): unknown =>
      db
        .prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`)
        .run(...names.map((n) => copy[n] as never));
    expect(insert).toThrow(/FOREIGN KEY constraint failed/);

    // Negative control: without the guard the same INSERT goes through, so it
    // is the guard (not some other constraint) that refused it.
    const guard = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql LIKE '%BEFORE INSERT%' AND sql LIKE ?")
      .get(table, `%NEW.${column}%`) as { name: string } | undefined;
    expect(guard).toBeDefined();
    db.exec(`DROP TRIGGER "${guard!.name}"`);
    if (table === 'session_relays') {
      for (const { name } of db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'session_relays' AND sql LIKE '%BEFORE INSERT%'")
        .all() as Array<{ name: string }>) {
        db.exec(`DROP TRIGGER "${name}"`);
      }
    }
    expect(insert).not.toThrow();
  });

  it('execution_logs refuses a schedule that does not exist', () => {
    expect(() =>
      db
        .prepare(
          `INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
           VALUES ('l', 'no-such-schedule', 'live', 'm', 'running', 1, 1)`
        )
        .run()
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('a gate cannot be opened in an archived run', () => {
    insertHistory(db, 'live', '1');
    deleteWorktreesByIds(db, ['live']);
    const run = db.prepare('SELECT id FROM verification_runs LIMIT 1').get() as { id: number };
    expect(() =>
      db
        .prepare(
          `INSERT INTO verification_gate_results (run_id, gate_id, command, status, started_at)
           VALUES (?, 'lint', 'npm run lint', 'running', 1)`
        )
        .run(run.id)
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  it('negative control: a live worktree is accepted on every guarded table', () => {
    expect(() => insertHistory(db, 'live', '2')).not.toThrow();
    expect(Object.values(countOwned(db, 'live')).every((n) => n === 1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// I8: a person deleting a schedule still deletes its runs
// ---------------------------------------------------------------------------

describe('#4490 I8: deleting a schedule by hand keeps its old effect', () => {
  it('the DELETE route removes the schedule and its execution logs in one transaction', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    insertWorktree(db, 'wt1');
    insertHistory(db, 'wt1', '1');
    const scheduleId = '0d6f1b6c-4a1f-4c5e-9d3a-0e7f2a1b3c4d';
    db.prepare(
      `INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
       VALUES (?, 'wt1', 'nightly', 'm', 1, 1)`
    ).run(scheduleId);
    db.prepare(
      `INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
       VALUES ('run-of-nightly', ?, 'wt1', 'm', 'completed', 1, 1)`
    ).run(scheduleId);

    vi.resetModules();
    vi.doMock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));
    const { DELETE } = await import('@/app/api/worktrees/[id]/schedules/[scheduleId]/route');
    const response = await DELETE(new Request('http://localhost/x', { method: 'DELETE' }) as never, {
      params: Promise.resolve({ id: 'wt1', scheduleId }),
    });
    vi.doUnmock('@/lib/db/db-instance');

    expect(response.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM scheduled_executions WHERE id = ?').get(scheduleId)).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_logs WHERE schedule_id = ?").get(scheduleId)).toEqual({ n: 0 });
    // Another schedule's runs are untouched.
    expect(db.prepare("SELECT COUNT(*) AS n FROM execution_logs WHERE id = 'log-1'").get()).toEqual({ n: 1 });
    db.close();
  });
});

// ---------------------------------------------------------------------------
// I9: the delete is one transaction
// ---------------------------------------------------------------------------

describe('#4490 I9: a failure at any step of the delete leaves everything as it was', () => {
  // AFTER triggers: a BEFORE UPDATE / DELETE trigger that aborts is how a
  // table declares itself an append-only ledger (getWriteGuardedTables), and
  // the delete would then skip the table instead of failing in it.
  const steps: Array<[string, string]> = [
    ['closing a run still in flight', 'AFTER UPDATE OF status ON verification_runs'],
    ['re-pointing a history row', 'AFTER UPDATE OF worktree_id ON chat_messages'],
    ['minting the archive', 'AFTER INSERT ON worktree_archives'],
    ['deleting a state row', 'AFTER DELETE ON scheduled_executions'],
    ['deleting the worktree row', 'AFTER DELETE ON worktrees'],
  ];

  it.each(steps)('fails while %s', (_label, when) => {
    const db = new Database(':memory:');
    runMigrations(db);
    insertWorktree(db, 'wt1');
    insertWorktree(db, 'wt2');
    insertHistory(db, 'wt1', '1');
    insertHistory(db, 'wt2', '2');
    db.prepare("UPDATE verification_runs SET status = 'running' WHERE worktree_id = 'wt1'").run();
    const before = fullImage(db);

    db.exec(`CREATE TRIGGER inject_4490 ${when} BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    expect(() => deleteWorktreesByIds(db, ['wt1'])).toThrow(/injected/);
    db.exec('DROP TRIGGER inject_4490');

    expect(fullImage(db)).toEqual(before);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// I11: v73 up and down keep every row, its rowid and its key
// ---------------------------------------------------------------------------

/** A v72 database with gaps in rowid and rows whose insert order is the reverse of their key order. */
function v72WithRows(): Database.Database {
  const db = new Database(':memory:');
  runMigrationList(
    db,
    migrations.filter((m) => m.version <= 72)
  );
  insertWorktree(db, 'wt1');
  insertWorktree(db, 'wt2');
  // Reverse order, same timestamps: z before a.
  for (const suffix of ['z9', 'm5', 'a1']) insertHistory(db, 'wt1', suffix, T0);
  insertHistory(db, 'wt2', 'b2', T0);
  // Gaps: delete the middle rows.
  for (const [table] of Object.entries(V73_REBUILT_TABLES)) {
    const rowids = (db.prepare(`SELECT rowid AS r FROM "${table}" ORDER BY rowid`).all() as Array<{ r: number }>).map((x) => x.r);
    if (rowids.length > 2) db.prepare(`DELETE FROM "${table}" WHERE rowid = ?`).run(rowids[1]);
  }
  return db;
}

/** Rows with rowid of the rebuilt tables; `execution_logs.schedule_name` left out. */
function rebuiltImage(db: Database.Database): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const table of Object.keys(V73_REBUILT_TABLES)) {
    out[table] = (db.prepare(`SELECT rowid AS __rowid, * FROM "${table}" ORDER BY rowid`).all() as Array<
      Record<string, unknown>
    >).map(({ schedule_name: _ignored, ...rest }) => rest);
  }
  return out;
}

interface SchemaShape {
  columns: unknown[];
  indexes: unknown[];
  checks: string;
  triggers: unknown[];
  foreignKeys: unknown[];
}

/** The parts of a table's schema v73 must keep (FKs reported separately). */
function shape(db: Database.Database, table: string): SchemaShape {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string }).sql;
  const checks = (sql.match(/CHECK\s*\((?:[^()]|\([^()]*\))*\)/gi) ?? []).map((c) => c.replace(/\s+/g, ' ')).sort().join(' | ');
  const indexes = (db.prepare(`PRAGMA index_list("${table}")`).all() as Array<{ name: string; unique: number; partial: number }>)
    .map((index) => ({
      unique: index.unique,
      partial: index.partial,
      columns: (db.prepare(`PRAGMA index_info("${index.name}")`).all() as Array<{ name: string }>).map((c) => c.name),
      sql:
        (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(index.name) as { sql: string | null } | undefined)?.sql?.replace(/\s+/g, ' ') ?? null,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND name NOT LIKE 'trg_v73_%' ORDER BY name").all(table));
  const foreignKeys = (db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{ table: string; from: string; to: string; on_delete: string }>)
    .map((fk) => `${fk.from}->${fk.table}.${fk.to}/${fk.on_delete}`)
    .sort();
  const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<Record<string, unknown>>).filter(
    (c) => c.name !== 'schedule_name'
  );
  return { columns, indexes, checks, triggers, foreignKeys };
}

describe('#4490 I11: v73 rebuilds the nine tables without losing a row, a rowid or a constraint', () => {
  it('up keeps every row with its rowid and key; only the foreign keys to worktrees / schedules go', () => {
    const db = v72WithRows();
    const before = rebuiltImage(db);
    const shapes = Object.fromEntries(Object.keys(V73_REBUILT_TABLES).map((t) => [t, shape(db, t)]));

    // #4538: up to v73 itself (v74 adds a column to session_relays).
    runMigrationList(db, migrations.filter((m) => m.version <= 73));
    expect(getCurrentVersion(db)).toBe(73);
    expect(rebuiltImage(db)).toEqual(before);
    for (const table of Object.keys(V73_REBUILT_TABLES)) {
      const after = shape(db, table);
      const kept = shapes[table].foreignKeys.filter((fk) => !/->(worktrees|scheduled_executions)\./.test(String(fk)));
      expect({ ...after, foreignKeys: after.foreignKeys }).toEqual({ ...shapes[table], foreignKeys: kept });
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    // The schedule's name is copied onto its runs.
    expect(
      db.prepare("SELECT schedule_name FROM execution_logs WHERE id = 'log-a1'").get()
    ).toEqual({ schedule_name: 'name-a1' });
    db.close();
  });

  it('down (with no archive) restores the v72 shape and every row with its rowid', () => {
    const db = v72WithRows();
    const before = rebuiltImage(db);
    const shapes = Object.fromEntries(Object.keys(V73_REBUILT_TABLES).map((t) => [t, shape(db, t)]));
    runMigrations(db);
    rollbackMigrations(db, 72);
    expect(getCurrentVersion(db)).toBe(72);
    expect(rebuiltImage(db)).toEqual(before);
    for (const table of Object.keys(V73_REBUILT_TABLES)) {
      expect(shape(db, table)).toEqual(shapes[table]);
    }
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'worktree_archives' OR name LIKE 'trg_v73_%'").get()
    ).toEqual({ n: 0 });
    db.close();
  });

  it('down refuses once a worktree has been archived, and changes nothing', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    insertWorktree(db, 'wt1');
    insertHistory(db, 'wt1', '1');
    deleteWorktreesByIds(db, ['wt1']);
    const before = fullImage(db);
    expect(() => rollbackMigrations(db, 72)).toThrow(/cannot be rolled back/);
    expect(getCurrentVersion(db)).toBe(74);
    expect(fullImage(db)).toEqual(before);
    db.close();
  });

  it('negative control: a copy that leaves rowid out renumbers the rows, and the comparison sees it', () => {
    const db = v72WithRows();
    const before = rebuiltImage(db);
    db.pragma('foreign_keys = OFF');
    const columns = (db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>).map((c) => `"${c.name}"`).join(', ');
    db.exec(`CREATE TABLE cm_copy AS SELECT ${columns} FROM chat_messages ORDER BY id`);
    db.exec('DELETE FROM chat_messages');
    db.exec(`INSERT INTO chat_messages (${columns}) SELECT ${columns} FROM cm_copy`);
    db.exec('DROP TABLE cm_copy');
    expect(rebuiltImage(db)).not.toEqual(before);
    db.close();
  });
});

// ---------------------------------------------------------------------------
// I15: one archive per delete, append-only
// ---------------------------------------------------------------------------

describe('#4490 I15: the archive ledger', () => {
  it('create → delete → create → rename → delete leaves two archives, the first unchanged', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const path = '/cm-4490/same-path';
    upsertWorktree(db, { id: 'x', name: 'one', path, repositoryPath: '/cm-4490', repositoryName: 'repo', branch: 'one' });
    insertHistory(db, 'x', '1');
    deleteWorktreesByIds(db, ['x']);
    const first = db.prepare('SELECT * FROM worktree_archives').all();
    expect(first).toEqual([
      expect.objectContaining({ original_worktree_id: 'x', path, branch: 'one', repository_path: '/cm-4490' }),
    ]);

    upsertWorktree(db, { id: 'x', name: 'two', path, repositoryPath: '/cm-4490', repositoryName: 'repo', branch: 'two' });
    insertHistory(db, 'x', '2');
    upsertWorktree(db, { id: 'y', name: 'three', path, repositoryPath: '/cm-4490', repositoryName: 'repo', branch: 'three' });
    deleteWorktreesByIds(db, ['y']);

    const archives = db.prepare('SELECT * FROM worktree_archives ORDER BY archive_id').all() as Array<Record<string, unknown>>;
    expect(archives).toHaveLength(2);
    expect(archives[0]).toEqual(first[0]);
    expect(archives[1]).toEqual(expect.objectContaining({ original_worktree_id: 'y', path, branch: 'three' }));
    // Each delete's history sits under its own archive, never merged.
    expect(db.prepare("SELECT worktree_id FROM tasks WHERE id = 'task-1'").get()).toEqual({ worktree_id: `archived:${archives[0].archive_id}` });
    expect(db.prepare("SELECT worktree_id FROM tasks WHERE id = 'task-2'").get()).toEqual({ worktree_id: `archived:${archives[1].archive_id}` });
    db.close();
  });

  it('is append-only and is not itself a worktree child', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    insertWorktree(db, 'x');
    deleteWorktreesByIds(db, ['x']);
    expect(() => db.prepare("UPDATE worktree_archives SET path = 'p'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM worktree_archives').run()).toThrow(/append-only/);
    expect(getWorktreeChildTables(db).map((c) => c.table)).not.toContain('worktree_archives');
    db.close();
  });
});

// ---------------------------------------------------------------------------
// I16: parentless rows of an older database are archived by v73
// ---------------------------------------------------------------------------

function expectLiveReadersEmpty(db: Database.Database, id: string): void {
  expect(countOwned(db, id)).toEqual(Object.fromEntries(HISTORY.map(([t, c]) => [`${t}.${c}`, 0])));
  expect(listTasks(db, id)).toEqual([]);
  expect(listVerificationRuns(db, id)).toEqual([]);
  expect(getTimersByWorktree(db, id)).toEqual([]);
}

describe('#4490 I16: a worktree re-created under the ID of a parentless history does not inherit it', () => {
  it('from v72: the parentless rows move to an archive with no path', () => {
    const db = new Database(':memory:');
    runMigrationList(
      db,
      migrations.filter((m) => m.version <= 72)
    );
    db.pragma('foreign_keys = OFF');
    insertHistory(db, 'gone', '1');
    db.pragma('foreign_keys = ON');

    runMigrations(db);
    const archives = db.prepare('SELECT * FROM worktree_archives').all() as Array<Record<string, unknown>>;
    expect(archives).toEqual([
      expect.objectContaining({ original_worktree_id: 'gone', path: null, branch: null }),
    ]);
    expect(countOwned(db, `archived:${archives[0].archive_id}`)).toEqual(
      Object.fromEntries(HISTORY.map(([t, c]) => [`${t}.${c}`, 1]))
    );

    insertWorktree(db, 'gone');
    expectLiveReadersEmpty(db, 'gone');
    db.close();
  });

  it('from before v52: v52 keeps the history orphans (and a schedule with runs), v73 archives them', () => {
    const db = new Database(':memory:');
    runMigrationList(
      db,
      migrations.filter((m) => m.version <= 51)
    );
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
       VALUES ('sch-old', 'gone', 'nightly', 'm', 1, 1)`
    ).run();
    db.prepare(
      `INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
       VALUES ('log-old', 'sch-old', 'gone', 'm', 'completed', 1, 1)`
    ).run();
    db.prepare(
      `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
       VALUES ('task-old', 'gone', 'claude', 't', 'g', '{}', 'succeeded', 1, 1)`
    ).run();
    db.prepare(
      `INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES ('msg-old', 'gone', 'user', 'c', 1)`
    ).run();
    db.pragma('foreign_keys = ON');

    runMigrations(db);
    const archive = db.prepare('SELECT archive_id FROM worktree_archives').get() as { archive_id: number };
    const archived = `archived:${archive.archive_id}`;
    expect(db.prepare("SELECT worktree_id, schedule_name FROM execution_logs WHERE id = 'log-old'").get()).toEqual({
      worktree_id: archived,
      schedule_name: 'nightly',
    });
    expect(db.prepare("SELECT worktree_id FROM tasks WHERE id = 'task-old'").get()).toEqual({ worktree_id: archived });
    expect(db.prepare("SELECT worktree_id FROM chat_messages WHERE id = 'msg-old'").get()).toEqual({ worktree_id: archived });
    // The schedule is state: retired by v73 once its runs no longer cascade from it.
    expect(db.prepare("SELECT COUNT(*) AS n FROM scheduled_executions WHERE id = 'sch-old'").get()).toEqual({ n: 0 });

    insertWorktree(db, 'gone');
    expectLiveReadersEmpty(db, 'gone');
    db.close();
  });
});
