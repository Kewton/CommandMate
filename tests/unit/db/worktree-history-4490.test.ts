/**
 * Table test of Issue #4490 PR1: what each of the five entries that delete a
 * worktree does to every worktree child table (design `design-4490-pr1-v4.md`
 * §1・§3・§8 I1〜I4).
 *
 * Rows: entry (sync / prune / repository-delete / v52 / rename-collision) ×
 * table of the database. Each row compares the WHOLE table after the entry
 * with the oracle's answer (`worktree-history-4490.oracle.ts`): the image
 * before, plus the oracle's effect. Every table of the database is a row, and
 * a per-entry `afterAll` checks at run time that every one of them was
 * compared (no table can drop out of the comparison silently).
 *
 * Fixtures are written for every worktree child table the schema reports, for
 * the deleted worktree W and for a worktree K that stays (I3: K's rows are part
 * of the compared image). A structural row pins that no child table is left
 * without a fixture row.
 *
 * I1 (structural): the schema's children and the product's lifetime registry
 * cover each other, and the registry agrees with the oracle's classification.
 * The registry is read through a namespace import so that this file compiles
 * before it exists.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { migrations } from '@/lib/db/migrations';
import { runMigrations as runMigrationList } from '@/lib/db/migrations/runner';
import { getWorktreeChildTables } from '@/lib/db/migrations/worktree-child-tables';
import * as childTablesModule from '@/lib/db/migrations/worktree-child-tables';
import {
  deleteRepositoryWorktrees,
  migrateWorktreeIdPreservingChildren,
} from '@/lib/db/worktree-db';
import { syncWorktreesToDB, pruneStaleRepositoryWorktrees } from '@/lib/git/worktrees';
import type { Worktree } from '@/types/models';
import {
  ORACLE_CASE_C,
  ORACLE_CASE_C_POINTS,
  ORACLE_CASE_C_TABLES,
  ORACLE_ENTRIES,
  ORACLE_LIFETIMES,
  oracleAfter,
  type OracleCaseCPoint,
  type OracleContext,
  type OracleEntry,
  type OracleImage,
  type OracleRow,
} from './worktree-history-4490.oracle';

// ---------------------------------------------------------------------------
// Worktrees of the scenario
// ---------------------------------------------------------------------------

/** Paths that do not exist on disk, so the prune's "repository is gone" holds. */
const GONE_REPO = '/cm-4490-not-on-disk/gone-repo';
const LIVE_REPO = '/cm-4490-not-on-disk/live-repo';

const W = 'wt-deleted';
const K = 'wt-kept';
const N = 'wt-destination';

interface WorktreeSpec {
  id: string;
  path: string;
  repositoryPath: string;
  branch: string;
}

function worktreeSpecs(entry: OracleEntry): WorktreeSpec[] {
  // W lives alone in its repository, so prune and repository-delete reach it
  // without reaching K.
  const specs: WorktreeSpec[] = [
    { id: W, path: `${GONE_REPO}/w`, repositoryPath: GONE_REPO, branch: 'feature/w' },
    { id: K, path: `${LIVE_REPO}/k`, repositoryPath: LIVE_REPO, branch: 'feature/k' },
  ];
  if (entry === 'sync') {
    // sync prunes within a repository that is still scanned: W shares K's.
    specs[0] = { id: W, path: `${LIVE_REPO}/w`, repositoryPath: LIVE_REPO, branch: 'feature/w' };
  }
  if (entry === 'rename-collision') {
    specs.push({ id: N, path: `${LIVE_REPO}/n`, repositoryPath: LIVE_REPO, branch: 'feature/n' });
  }
  return specs;
}

function scanned(spec: WorktreeSpec): Worktree {
  return {
    id: spec.id,
    name: spec.branch,
    branch: spec.branch,
    path: spec.path,
    repositoryPath: spec.repositoryPath,
    repositoryName: spec.repositoryPath.split('/').pop() ?? 'repo',
  };
}

// ---------------------------------------------------------------------------
// Schema reading (SQLite metadata only — no product code)
// ---------------------------------------------------------------------------

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: unknown;
  pk: number;
}

function listTables(db: Database.Database): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function columnsOf(db: Database.Database, table: string): ColumnInfo[] {
  return db.prepare(`PRAGMA table_info("${table}")`).all() as ColumnInfo[];
}

function tableSql(db: Database.Database, table: string): string {
  return (
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as {
      sql: string;
    }
  ).sql;
}

/** Columns that sit in a UNIQUE index (or PK) of `table` together with no worktree column. */
function labelledColumns(db: Database.Database, table: string, worktreeColumns: string[]): Set<string> {
  const out = new Set<string>();
  for (const column of columnsOf(db, table)) {
    if (column.pk > 0 && !worktreeColumns.includes(column.name)) out.add(column.name);
  }
  const indexes = db.prepare(`PRAGMA index_list("${table}")`).all() as Array<{
    name: string;
    unique: number;
  }>;
  for (const index of indexes) {
    if (!index.unique) continue;
    const cols = (db.prepare(`PRAGMA index_info("${index.name}")`).all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    if (cols.some((c) => worktreeColumns.includes(c))) continue;
    for (const c of cols) out.add(c);
  }
  return out;
}

/** The first allowed value of a `col IN (...)` CHECK, if the table declares one. */
function checkedValue(sql: string, column: string): unknown {
  const match = new RegExp(`\\b${column}\\b\\s+IN\\s*\\(([^)]*)\\)`, 'i').exec(sql);
  if (!match) return undefined;
  const first = match[1].split(',')[0].trim();
  if (/^'.*'$/.test(first)) return first.slice(1, -1);
  return Number(first);
}

// ---------------------------------------------------------------------------
// Fixtures: every child table, every worktree of the scenario
// ---------------------------------------------------------------------------

const T0 = 1_800_000_000_000;

/** Per-table rows to write for one worktree (each entry overrides the filler). */
function fixtureRows(table: string, label: string, others: string[]): Array<Record<string, unknown>> {
  const other = others[0];
  switch (table) {
    case 'verification_runs':
      return [
        { status: 'running', finished_at: null },
        { status: 'passed', finished_at: T0 + 5 },
      ];
    case 'tasks':
      return [
        { status: 'running', finished_at: null },
        { status: 'verifying', finished_at: null },
        { status: 'succeeded', finished_at: T0 + 7 },
      ];
    case 'execution_logs':
      return [
        { status: 'running', completed_at: null },
        { status: 'completed', completed_at: T0 + 9 },
      ];
    case 'timer_messages':
      return [{ status: 'pending' }, { status: 'sending' }, { status: 'sent', sent_at: T0 + 3 }];
    case 'session_relays':
      return [
        // self, open with a stashed reply
        { state: 'pending', pending_kind: 'reply', pending_body: `reply-${label}`, payload_id: `p-${label}` },
        // to another worktree, prompt notice owed, a delivery in flight
        {
          to_worktree_id: other,
          state: 'prompt',
          pending_kind: 'prompt',
          pending_body: `prompt-${label}`,
          delivery_state: 'attempting',
          delivery_attempt_id: `a-${label}`,
        },
        // closed, expiry notice not delivered yet
        { to_worktree_id: other, state: 'expired', pending_kind: 'expired', pending_body: `exp-${label}` },
        // closed, outcome of the last delivery unknown
        { state: 'delivered', delivery_state: 'uncertain', pending_kind: 'reply', pending_body: `u-${label}` },
        // open, a reply waiting in the second slot
        { from_worktree_id: other, state: 'pending', pending_reply: `{"candidateId":"c-${label}","body":"r"}` },
      ];
    case 'session_notes':
      // mem_item_id NULL: a mem `now` slot is archived to mem_items by #4221's
      // hook, which is outside this table (its own tests pin it).
      return [{ mem_item_id: null }];
    default:
      return [{}];
  }
}

interface Fixture {
  /** Child (table, column) pairs present in this schema. */
  children: Array<{ table: string; column: string }>;
  /** Rows written per table for each worktree label. */
  written: Map<string, Map<string, number>>;
}

function fillRow(
  db: Database.Database,
  table: string,
  worktreeColumns: string[],
  label: string,
  index: number,
  overrides: Record<string, unknown>
): void {
  const sql = tableSql(db, table);
  const labelled = labelledColumns(db, table, worktreeColumns);
  const values: Record<string, unknown> = {};
  for (const column of columnsOf(db, table)) {
    if (column.name in overrides) {
      values[column.name] = overrides[column.name];
      continue;
    }
    if (worktreeColumns.includes(column.name)) {
      values[column.name] = label;
      continue;
    }
    const isIntegerPk = column.pk === 1 && /^INTEGER$/i.test(column.type);
    if (isIntegerPk) continue;
    // A non-INTEGER PRIMARY KEY accepts NULL in SQLite; give it a value anyway.
    if (!column.notnull && column.pk === 0) continue;
    if (column.dflt_value !== null && column.dflt_value !== undefined) continue;
    const checked = checkedValue(sql, column.name);
    if (checked !== undefined) {
      values[column.name] = checked;
      continue;
    }
    if (/INT/i.test(column.type)) {
      values[column.name] = labelled.has(column.name) ? T0 + index + label.length * 1000 : T0 + 1;
    } else if (/REAL/i.test(column.type)) {
      values[column.name] = 1.25;
    } else {
      values[column.name] = labelled.has(column.name)
        ? `${table}.${column.name}.${label}.${index}`
        : `${column.name}-v`;
    }
  }

  // Parents of foreign keys other than `worktrees`.
  for (const fk of db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{
    table: string;
    from: string;
    to: string | null;
  }>) {
    if (fk.table === 'worktrees' || values[fk.from] === null || values[fk.from] === undefined) continue;
    if (fk.from in overrides) continue;
    const parent = db
      .prepare(`SELECT "${fk.to ?? 'id'}" AS id FROM "${fk.table}" WHERE worktree_id = ? LIMIT 1`)
      .get(label) as { id: unknown } | undefined;
    if (parent) values[fk.from] = parent.id;
  }
  // execution_logs.schedule_id names the worktree's schedule (FK before v73, a
  // guard after).
  if (table === 'execution_logs' && !('schedule_id' in overrides)) {
    const schedule = db
      .prepare('SELECT id FROM scheduled_executions WHERE worktree_id = ? LIMIT 1')
      .get(label) as { id: string } | undefined;
    if (schedule) values.schedule_id = schedule.id;
  }

  const names = Object.keys(values);
  db.prepare(
    `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names
      .map(() => '?')
      .join(', ')})`
  ).run(...names.map((n) => values[n] as never));
}

/** Parents first, so a child's FK finds its row. */
const PARENT_FIRST = ['scheduled_executions', 'verification_runs'];

function writeFixtures(db: Database.Database, labels: string[]): Fixture {
  const children = getWorktreeChildTablesFromSchema(db);
  const byTable = new Map<string, string[]>();
  for (const { table, column } of children) {
    byTable.set(table, [...(byTable.get(table) ?? []), column]);
  }
  const tables = [...byTable.keys()].sort(
    (a, b) =>
      (PARENT_FIRST.includes(a) ? 0 : 1) - (PARENT_FIRST.includes(b) ? 0 : 1) || a.localeCompare(b)
  );
  const written = new Map<string, Map<string, number>>();
  for (const table of tables) {
    const perLabel = new Map<string, number>();
    for (const label of labels) {
      const rows = fixtureRows(
        table,
        label,
        labels.filter((l) => l !== label)
      );
      rows.forEach((overrides, index) => {
        fillRow(db, table, byTable.get(table)!, label, index, overrides);
      });
      perLabel.set(label, rows.length);
    }
    written.set(table, perLabel);
  }

  // Gates follow their run: one running, one finished, in every run.
  if (byTable.has('verification_runs')) {
    const runs = db.prepare('SELECT id FROM verification_runs ORDER BY id').all() as Array<{ id: number }>;
    for (const { id } of runs) {
      for (const status of ['running', 'passed']) {
        db.prepare(
          `INSERT INTO verification_gate_results (run_id, gate_id, command, status, started_at, finished_at)
           VALUES (?, ?, 'npm run lint', ?, ?, ?)`
        ).run(id, `g-${status}`, status, T0, status === 'running' ? null : T0 + 2);
      }
    }
  }
  return { children, written };
}

/**
 * The schema's worktree children, read from SQLite's metadata: a
 * `worktree_id` column, a foreign key to `worktrees`, or a column the oracle
 * classifies. Independent of the product's enumeration on purpose.
 */
function getWorktreeChildTablesFromSchema(
  db: Database.Database
): Array<{ table: string; column: string }> {
  const out: Array<{ table: string; column: string }> = [];
  const seen = new Set<string>();
  const add = (table: string, column: string): void => {
    const key = `${table}.${column}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ table, column });
  };
  for (const table of listTables(db)) {
    if (table === 'worktrees') continue;
    const columns = columnsOf(db, table).map((c) => c.name);
    if (columns.includes('worktree_id')) add(table, 'worktree_id');
    for (const fk of db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{
      table: string;
      from: string;
    }>) {
      if (fk.table === 'worktrees') add(table, fk.from);
    }
    for (const key of Object.keys(ORACLE_LIFETIMES)) {
      const [t, c] = key.split('.');
      if (t === table && columns.includes(c)) add(table, c);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

function hasRowid(db: Database.Database, table: string): boolean {
  try {
    db.prepare(`SELECT rowid FROM "${table}" LIMIT 1`).all();
    return true;
  } catch {
    return false;
  }
}

/** Tables whose row identity is not their rowid in the comparison. */
const COMPARED_WITHOUT_ROWID = new Set(['worktree_archives', 'worktree_aliases', 'schema_version']);

function image(db: Database.Database): OracleImage {
  const out: OracleImage = {};
  for (const table of listTables(db)) {
    const rowid = hasRowid(db, table);
    out[table] = db
      .prepare(`SELECT ${rowid ? 'rowid AS __rowid, ' : ''}* FROM "${table}" ORDER BY ${rowid ? 'rowid' : '1'}`)
      .all() as OracleRow[];
  }
  return out;
}

function comparable(table: string, rows: OracleRow[] | undefined): OracleRow[] {
  const list = (rows ?? []).map((row) => {
    const copy = { ...row };
    if (COMPARED_WITHOUT_ROWID.has(table)) delete copy.__rowid;
    return copy;
  });
  if (COMPARED_WITHOUT_ROWID.has(table)) {
    return list.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return list;
}

/**
 * `<any>` in an expected row accepts the value of the actual row that agrees
 * with it on every other column (an alias's `created_at` is the clock's).
 */
function resolveAny(expected: OracleRow[], actual: OracleRow[]): OracleRow[] {
  return expected.map((row) => {
    const wild = Object.keys(row).filter((key) => row[key] === '<any>');
    if (wild.length === 0) return row;
    const match = actual.find((candidate) =>
      Object.keys(row).every((key) => wild.includes(key) || candidate[key] === row[key])
    );
    if (!match) return row;
    const out = { ...row };
    for (const key of wild) out[key] = match[key];
    return out;
  });
}

// ---------------------------------------------------------------------------
// Running an entry
// ---------------------------------------------------------------------------

interface Scenario {
  before: OracleImage;
  after: OracleImage;
  expected: OracleImage;
  fixture: Fixture;
  tables: string[];
}

function insertWorktree(db: Database.Database, spec: WorktreeSpec): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(spec.id, spec.branch, spec.path, spec.repositoryPath, spec.repositoryPath.split('/').pop(), spec.branch, T0);
}

/** A database at schema v51 (before the orphan sweep). */
function v51Database(): Database.Database {
  const db = new Database(':memory:');
  runMigrationList(
    db,
    migrations.filter((m) => m.version <= 51)
  );
  return db;
}

/**
 * Which of W's rows a move to N cannot take: SQLite's UNIQUE keys, measured on
 * a trigger-free copy of the database (no product code involved).
 */
function renameLeftovers(db: Database.Database, children: Array<{ table: string; column: string }>): Record<string, Set<number>> {
  const copy = new Database(db.serialize());
  copy.pragma('foreign_keys = OFF');
  for (const { name } of copy.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) {
    copy.exec(`DROP TRIGGER "${name}"`);
  }
  const out: Record<string, Set<number>> = {};
  for (const { table, column } of children) {
    if (ORACLE_LIFETIMES[`${table}.${column}`] === 'ledger') continue;
    copy.prepare(`UPDATE OR IGNORE "${table}" SET "${column}" = ? WHERE "${column}" = ?`).run(N, W);
  }
  for (const { table, column } of children) {
    if (!hasRowid(copy, table)) continue;
    const rows = copy.prepare(`SELECT rowid AS r FROM "${table}" WHERE "${column}" = ?`).all(W) as Array<{ r: number }>;
    if (ORACLE_LIFETIMES[`${table}.${column}`] === 'ledger') continue;
    for (const { r } of rows) (out[table] ??= new Set()).add(r);
  }
  copy.close();
  return out;
}

interface EntryRun {
  db: Database.Database;
  before: OracleImage;
  fixture: Fixture;
  leftovers: Record<string, Set<number>> | undefined;
  deletedRow: OracleRow | null;
}

/** Build the database for `entry`, write the fixtures, run the entry. The caller closes `db`. */
function runEntry(entry: OracleEntry): EntryRun {
  const specs = worktreeSpecs(entry);
  const labels = specs.map((s) => s.id);
  let db: Database.Database;

  if (entry === 'v52') {
    db = v51Database();
    for (const spec of specs.filter((s) => s.id !== W)) insertWorktree(db, spec);
    // W's rows are orphans already: written with the foreign keys off, as
    // the rows v52 was written to sweep were.
    db.pragma('foreign_keys = OFF');
  } else {
    db = new Database(':memory:');
    runMigrations(db);
    for (const spec of specs) insertWorktree(db, spec);
  }

  if (entry === 'sync') {
    // Steady state first: the scan of both, so the later scan changes only W.
    syncWorktreesToDB(db, specs.map(scanned));
  }

  const fixture = writeFixtures(db, labels);
  if (entry === 'v52') db.pragma('foreign_keys = ON');

  const before = image(db);
  const deletedRow = (before.worktrees ?? []).find((row) => row.id === W) ?? null;
  const leftovers = entry === 'rename-collision' ? renameLeftovers(db, fixture.children) : undefined;

  switch (entry) {
    case 'sync':
      syncWorktreesToDB(db, specs.filter((s) => s.id !== W).map(scanned));
      break;
    case 'prune':
      pruneStaleRepositoryWorktrees(db, specs.filter((s) => s.id !== W).map(scanned));
      break;
    case 'repository-delete':
      deleteRepositoryWorktrees(db, GONE_REPO);
      break;
    case 'v52':
      runMigrationList(
        db,
        migrations.filter((m) => m.version <= 52)
      );
      break;
    case 'rename-collision':
      db.transaction(() => migrateWorktreeIdPreservingChildren(db, W, N))();
      break;
  }
  return { db, before, fixture, leftovers, deletedRow };
}

function runScenario(entry: OracleEntry): Scenario {
  const { db, before, fixture, leftovers, deletedRow } = runEntry(entry);
  const after = image(db);
  const archiveRow = (after.worktree_archives ?? []).find((row) => row.original_worktree_id === W);
  const ctx: OracleContext = {
    entry,
    deleted: W,
    renamedTo: entry === 'rename-collision' ? N : undefined,
    leftovers,
    archive: archiveRow
      ? { archiveId: Number(archiveRow.archive_id), deletedAt: Number(archiveRow.deleted_at) }
      : null,
    deletedRow,
  };
  // schema_version moves with the v52 entry only; it is not a worktree's row.
  const expected = oracleAfter(before, ctx);
  if (entry === 'v52') expected.schema_version = after.schema_version;

  const tables = [...new Set([...Object.keys(after), ...Object.keys(expected)])].sort();
  db.close();
  return { before, after, expected, fixture, tables };
}

/** Tables of the database each entry runs against, known at collection time. */
function tablesAtCollection(entry: OracleEntry): string[] {
  const db = entry === 'v52' ? v51Database() : new Database(':memory:');
  if (entry !== 'v52') runMigrations(db);
  const tables = listTables(db);
  db.close();
  // The oracle may add a table the database lacks (worktree_archives before
  // the fix); it is a row as well.
  return [...new Set([...tables, ...(entry === 'v52' ? [] : ['worktree_archives'])])].sort();
}

// ---------------------------------------------------------------------------
// I1: the registry and the schema
// ---------------------------------------------------------------------------

type RegistryEntry = { table: string; column: string; lifetime: string };

function productRegistry(): RegistryEntry[] | undefined {
  return (childTablesModule as Record<string, unknown>).WORKTREE_CHILD_LIFETIMES as
    | RegistryEntry[]
    | undefined;
}

describe('#4490 I1: every worktree child has exactly one lifetime', () => {
  const db = new Database(':memory:');
  runMigrations(db);
  const discovered = getWorktreeChildTables(db).map(({ table, column }) => `${table}.${column}`);
  db.close();

  it('the product registry exists', () => {
    expect(Array.isArray(productRegistry())).toBe(true);
  });

  it.each(discovered)('%s is registered with the lifetime the oracle gives it', (key) => {
    const [table, column] = key.split('.');
    const entry = productRegistry()?.find((e) => e.table === table && e.column === column);
    expect(entry?.lifetime ?? '<unregistered>').toBe(ORACLE_LIFETIMES[key] ?? '<not in oracle>');
  });

  it('every registered (table, column) exists in the schema', () => {
    const missing = (productRegistry() ?? [])
      .map((e) => `${e.table}.${e.column}`)
      .filter((key) => !discovered.includes(key));
    expect(missing).toEqual([]);
  });

  it('every child the oracle classifies is discovered by the product enumeration', () => {
    const missing = Object.keys(ORACLE_LIFETIMES).filter((key) => !discovered.includes(key));
    expect(missing).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// I2・I3・I4: entry × table
// ---------------------------------------------------------------------------

for (const entry of ORACLE_ENTRIES) {
  describe(`#4490 I2/I3/I4: ${entry} — the whole database after = before + oracle`, () => {
    let scenario: Scenario;
    let failure: unknown = null;
    const compared = new Set<string>();
    let current: string | null = null;

    beforeAll(() => {
      try {
        scenario = runScenario(entry);
      } catch (error) {
        failure = error;
      }
    });

    afterEach(() => {
      if (current) compared.add(current);
      current = null;
    });

    afterAll(() => {
      // The gate: every table of the database (and of the oracle) was a row.
      if (!scenario) return;
      const notCompared = scenario.tables.filter((table) => !compared.has(table));
      expect(notCompared).toEqual([]);
    });

    it('the entry runs', () => {
      expect(failure).toBeNull();
    });

    it('every worktree child table has fixture rows for the deleted and the kept worktree', () => {
      expect(failure).toBeNull();
      const empty: string[] = [];
      for (const [table, perLabel] of scenario.fixture.written) {
        for (const label of [W, K]) {
          if ((perLabel.get(label) ?? 0) === 0) empty.push(`${table}:${label}`);
        }
      }
      expect(empty).toEqual([]);
      expect(scenario.fixture.written.size).toBeGreaterThan(0);
    });

    it.each(tablesAtCollection(entry))('%s', (table) => {
      current = table;
      expect(failure).toBeNull();
      const actual = comparable(table, scenario.after[table]);
      const expected = comparable(table, resolveAny(scenario.expected[table] ?? [], actual));
      expect(actual).toEqual(expected);
    });
  });
}

// ---------------------------------------------------------------------------
// 案 C: the INSERT guard of tasks / verification_runs (design §4, PM 12-06)
// ---------------------------------------------------------------------------

/** An ID that neither `worktrees` nor the ledger ever held (C-3). */
const NEVER = 'wt-never-existed';

/** The database at `point`, W deleted (or, for `v73-q8`, left parentless and archived by v73). */
function databaseAt(point: OracleCaseCPoint): { db: Database.Database; spec: WorktreeSpec } {
  if (point === 'v73-q8') {
    const db = new Database(':memory:');
    runMigrationList(
      db,
      migrations.filter((m) => m.version <= 72)
    );
    // tasks has no foreign key at v72: a row of a worktree that is not there.
    db.prepare(
      `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
       VALUES ('task-q8', ?, 'claude', 't', 'g', '{}', 'succeeded', ?, ?)`
    ).run(W, T0, T0);
    runMigrations(db);
    return { db, spec: worktreeSpecs('prune')[0] };
  }
  const { db } = runEntry(point);
  // v52 leaves W's history parentless; v73's Q8 step archives it.
  if (point === 'v52') runMigrations(db);
  return { db, spec: worktreeSpecs(point).find((s) => s.id === W)! };
}

let caseCSeq = 0;

/** INSERT one row of `table` naming `worktreeId`; what happened to it. */
function insertOutcome(db: Database.Database, table: string, worktreeId: string): 'refused' | 'accepted' {
  caseCSeq += 1;
  try {
    if (table === 'tasks') {
      db.prepare(
        `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
         VALUES (?, ?, 'claude', 't', 'g', '{}', 'pending', ?, ?)`
      ).run(`task-case-c-${caseCSeq}`, worktreeId, T0, T0);
    } else {
      db.prepare(
        `INSERT INTO verification_runs (worktree_id, trigger, status, started_at) VALUES (?, 'manual', 'running', ?)`
      ).run(worktreeId, T0);
    }
    return 'accepted';
  } catch (error) {
    // Only the guard counts as a refusal; any other failure fails the test.
    expect(String(error)).toMatch(/FOREIGN KEY constraint failed/);
    return 'refused';
  }
}

describe('#4490 案C: tasks / verification_runs refuse only an ID the ledger recorded as deleted', () => {
  const rows = ORACLE_CASE_C_POINTS.flatMap((point) => ORACLE_CASE_C_TABLES.map((table) => [point, table] as const));

  it.each(rows)('after %s: %s — C-1 / C-2 / C-3 as the oracle says', (point, table) => {
    const { db, spec } = databaseAt(point);
    try {
      // The ledger row the guard reads: W, by its original ID (C-1's premise).
      expect(
        db.prepare('SELECT original_worktree_id AS id FROM worktree_archives WHERE original_worktree_id = ?').all(W)
      ).toEqual([{ id: W }]);
      expect(db.prepare('SELECT 1 FROM worktrees WHERE id = ?').get(W)).toBeUndefined();

      const outcomes: Record<string, string> = {};
      outcomes['C-1'] = insertOutcome(db, table, W);
      outcomes['C-3'] = insertOutcome(db, table, NEVER);
      insertWorktree(db, spec);
      outcomes['C-2'] = insertOutcome(db, table, W);
      expect(outcomes).toEqual(ORACLE_CASE_C);
    } finally {
      db.close();
    }
  });

  it.each(rows)('control: after %s, without the %s guard C-1 is accepted', (point, table) => {
    const { db } = databaseAt(point);
    try {
      const trigger = `trg_v73_${table}_worktree_id_parent`;
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger)).toBeDefined();
      db.exec(`DROP TRIGGER "${trigger}"`);
      expect(insertOutcome(db, table, W)).toBe('accepted');
    } finally {
      db.close();
    }
  });
});
