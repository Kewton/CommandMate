/**
 * K1 of Issue #4354 PR1c (re-instruction 1・1b, and 2 for its boundary): what a write leaves behind is
 * read off the database itself, against the writes its contract names.
 *
 * **The boundary (#4354 PR1c r2).** Only the writes of the same connection, run synchronously inside
 * the window (and the queue let run once after it), are seen. A write deferred to a later turn
 * (`setTimeout`, `setImmediate`), a TEMP table, another connection and the WAL are outside it: the
 * product's write paths of mem and handoff have none of them, and `mem-write-boundary-4354.test.ts`
 * holds that by the structure of the sources.
 *
 *   - {@link dbImage}: every row of every table (`sqlite_master`'s tables but `sqlite_%`, every column,
 *     keyed by rowid), the schema (`sqlite_master.sql`), `PRAGMA user_version`, and `total_changes()`
 *     — the rows every completed INSERT / UPDATE / DELETE changed on the connection, triggers and FK
 *     actions included, through `prepare`, `exec` or `pragma`, and never taken back by a rollback.
 *   - {@link RowWrite}: a write the contract allows, named before the call from the state before it
 *     (its table, its key columns and values, and for a change the columns that may move) — never
 *     picked from what the call did. {@link worktreeLifetimeWrite} and {@link instanceLifetimeWrite}
 *     build the entrances' existing writes (PM's decision Q1) from whether the lifetime is there.
 *   - {@link refusalWrites}: every named write must be there, exactly; what is left over (another
 *     row, another table, the schema, the user version, and a `total_changes()` delta beyond the rows
 *     the diff shows — a write rolled back or of the same value) is returned (expected 0).
 *   - {@link acceptedWrites}: the same named writes must be there; the rest of the `total_changes()`
 *     delta is returned — the item's rows (`mem_items`, `session_notes`) the table expects, and any
 *     row of another table the contract does not name on top of them.
 */
import type Database from 'better-sqlite3';
import { expect } from 'vitest';

type Row = Record<string, unknown>;

export interface DbImage {
  tables: Record<string, Map<string, string>>;
  schema: string;
  userVersion: number;
  totalChanges: number;
}

/** Every table, every column (by rowid), the schema, the user version and `total_changes()`. */
export function dbImage(db: Database.Database): DbImage {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  const tables: Record<string, Map<string, string>> = {};
  for (const { name } of names) {
    const rows = new Map<string, string>();
    let all: Row[];
    try {
      all = db.prepare(`SELECT rowid AS "__rowid__", * FROM "${name}"`).all() as Row[];
    } catch {
      // A table WITHOUT ROWID: its rows are keyed by their content.
      all = (db.prepare(`SELECT * FROM "${name}"`).all() as Row[]).map((row) => ({ __rowid__: JSON.stringify(row), ...row }));
    }
    for (const row of all) {
      const { __rowid__: key, ...rest } = row;
      rows.set(String(key), JSON.stringify(rest, (_k, v: unknown) => (Buffer.isBuffer(v) ? v.toString('hex') : v)));
    }
    tables[name] = rows;
  }
  const schema = JSON.stringify(db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all());
  const userVersion = db.pragma('user_version', { simple: true }) as number;
  const totalChanges = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  return { tables, schema, userVersion, totalChanges };
}

export interface TableDiff {
  added: Row[];
  removed: Row[];
  changed: Array<{ before: Row; after: Row }>;
}

export interface DbDiff {
  /** Only the tables with a difference. */
  tables: Record<string, TableDiff>;
  schemaChanged: boolean;
  userVersionChanged: boolean;
  /** The `total_changes()` delta. */
  changes: number;
}

const parse = (value: string): Row => JSON.parse(value) as Row;

export function diffImages(before: DbImage, after: DbImage): DbDiff {
  const tables: Record<string, TableDiff> = {};
  for (const name of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const a = before.tables[name] ?? new Map<string, string>();
    const b = after.tables[name] ?? new Map<string, string>();
    const diff: TableDiff = { added: [], removed: [], changed: [] };
    for (const [key, value] of b) {
      if (!a.has(key)) diff.added.push(parse(value));
      else if (a.get(key) !== value) diff.changed.push({ before: parse(a.get(key) as string), after: parse(value) });
    }
    for (const [key, value] of a) if (!b.has(key)) diff.removed.push(parse(value));
    if (diff.added.length + diff.removed.length + diff.changed.length > 0) tables[name] = diff;
  }
  return {
    tables,
    schemaChanged: before.schema !== after.schema,
    userVersionChanged: before.userVersion !== after.userVersion,
    changes: after.totalChanges - before.totalChanges,
  };
}

const rowsOf = (diff: TableDiff): number => diff.added.length + diff.removed.length + diff.changed.length;

export interface Observed<T> {
  value: T;
  diff: DbDiff;
}

/** Run `send` between two images of the database; the queue is let run once after it. */
export async function observe<T>(db: Database.Database, send: () => Promise<T> | T): Promise<Observed<T>> {
  const before = dbImage(db);
  const value = await send();
  await new Promise((resolve) => setImmediate(resolve));
  return { value, diff: diffImages(before, dbImage(db)) };
}

/**
 * One row a call writes by contract, named before the call: its table, what happens to it, the
 * columns that find it (`key`, compared on the row after — before, for a removal), and for a change
 * the columns that may move (every other column must be as it was).
 */
export interface RowWrite {
  table: string;
  op: 'added' | 'changed' | 'removed';
  key: Readonly<Row>;
  columns?: readonly string[];
}

export interface WriteContract {
  rows?: readonly RowWrite[];
  /** Row changes beyond the diff's rows: a row written twice (a hand-off's claim, then its settle). */
  rewrites?: number;
}

/** The contracts of the steps of one call, in one. */
export function both(...contracts: WriteContract[]): WriteContract {
  return {
    rows: contracts.flatMap((contract) => contract.rows ?? []),
    rewrites: contracts.reduce((sum, contract) => sum + (contract.rewrites ?? 0), 0),
  };
}

/**
 * `lookupActor`'s record of a worktree's lifetime (PM's decision Q1), and `bindCondition`'s for a
 * `worktree:<id>` condition (re-instruction 2): one row of `mem_worktree_incarnations` for that
 * worktree, made at `now`, when it has none before the call; nothing when it has one.
 */
export function worktreeLifetimeWrite(db: Database.Database, worktreeId: string, now?: number): WriteContract {
  const has = db.prepare('SELECT 1 FROM mem_worktree_incarnations WHERE worktree_id = ?').get(worktreeId) !== undefined;
  const key = now === undefined ? { worktree_id: worktreeId } : { worktree_id: worktreeId, created_at: now };
  return has ? {} : { rows: [{ table: 'mem_worktree_incarnations', op: 'added', key }] };
}

/** The settle of an accepted write: the instance's incarnation when it has none (a row older than v66). */
export function instanceLifetimeWrite(db: Database.Database, worktreeId: string, instanceId: string, now?: number): WriteContract {
  const has = db.prepare('SELECT 1 FROM mem_instance_incarnations WHERE worktree_id = ? AND instance_id = ?').get(worktreeId, instanceId) !== undefined;
  const key = now === undefined ? { worktree_id: worktreeId, instance_id: instanceId } : { worktree_id: worktreeId, instance_id: instanceId, created_at: now };
  return has ? {} : { rows: [{ table: 'mem_instance_incarnations', op: 'added', key }] };
}

const fits = (row: Row, key: Readonly<Row>): boolean => Object.entries(key).every(([column, value]) => row[column] === value);

/**
 * Match the contract's rows against the diff: each named row must be found once (an `expect`), and a
 * change may move only its columns. Returns the rows of the diff no contract row names.
 */
function matchContract(diff: DbDiff, contract: WriteContract): number {
  const left: Record<string, TableDiff> = {};
  for (const [name, table] of Object.entries(diff.tables)) left[name] = { added: [...table.added], removed: [...table.removed], changed: [...table.changed] };
  const missing: RowWrite[] = [];
  for (const write of contract.rows ?? []) {
    const table = left[write.table];
    let found = -1;
    if (table && write.op === 'added') found = table.added.findIndex((row) => fits(row, write.key));
    if (table && write.op === 'removed') found = table.removed.findIndex((row) => fits(row, write.key));
    if (table && write.op === 'changed') {
      found = table.changed.findIndex(({ before, after }) => {
        if (!fits(after, write.key)) return false;
        if (!write.columns) return true;
        return Object.keys(after).every((column) => write.columns?.includes(column) || before[column] === after[column]);
      });
    }
    if (found === -1) missing.push(write);
    else table[write.op].splice(found, 1);
  }
  expect(missing, 'the writes the contract names, each found in the whole database’s diff').toEqual([]);
  let stray = 0;
  for (const table of Object.values(left)) stray += rowsOf(table);
  if (diff.schemaChanged) stray += 1;
  if (diff.userVersionChanged) stray += 1;
  return stray;
}

const diffRows = (diff: DbDiff): number => Object.values(diff.tables).reduce((sum, table) => sum + rowsOf(table), 0);

/**
 * The writes a refusal ran beyond its contract (expected 0): rows no contract row names, a schema or
 * user-version change, and a `total_changes()` delta beyond the diff's rows and the contract's
 * rewrites (a write rolled back, the same value written again).
 */
export function refusalWrites(observed: Pick<Observed<unknown>, 'diff'>, contract: WriteContract = {}): number {
  const { diff } = observed;
  const stray = matchContract(diff, contract);
  return stray + Math.abs(diff.changes - diffRows(diff) - (contract.rewrites ?? 0));
}

/**
 * An accepted write: the contract's rows must be there; returned is the `total_changes()` delta less
 * them and the rewrites, plus a schema or user-version change — the writes of the item's rows, and of
 * any row of a table the contract does not name.
 */
export function acceptedWrites(observed: Pick<Observed<unknown>, 'diff'>, contract: WriteContract = {}): number {
  const { diff } = observed;
  matchContract(diff, contract);
  const named = (contract.rows ?? []).length;
  return diff.changes - named - (contract.rewrites ?? 0) + (diff.schemaChanged ? 1 : 0) + (diff.userVersionChanged ? 1 : 0);
}

/** Whether the contract's `mem_worktree_incarnations` row for the worktree was made (the table's `lifetime`). */
export function lifetimeMade(observed: Pick<Observed<unknown>, 'diff'>, worktreeId: string): 'added' | 'kept' {
  const table = observed.diff.tables.mem_worktree_incarnations;
  return table?.added.some((row) => row.worktree_id === worktreeId) ? 'added' : 'kept';
}
