/**
 * K1 of Issue #4354 PR1c, rewritten (re-instruction 1 and its addendum 1b, the PM's decision; the
 * enabler's survey `enabler-4354-k1-spy.md` §2・§3): what a refused write leaves behind is read off the
 * database itself, not off the SQL a spy saw.
 *
 *   - {@link dbImage}: every row of every table (`sqlite_master`'s tables but `sqlite_%`, every column,
 *     keyed by rowid), the schema (`sqlite_master.sql`), `PRAGMA user_version`, and `total_changes()`
 *     — the rows every completed INSERT / UPDATE / DELETE changed on the connection, triggers and FK
 *     actions included, through `prepare`, `exec` or `pragma`, and never taken back by a rollback.
 *   - {@link diffImages}: the rows added, removed and changed per table, whether the schema or the
 *     user version moved, and the `total_changes()` delta.
 *   - {@link refusalWrites}: a refusal's diff must be exactly the writes its contract needs, each named
 *     by its table and its rows (`expect`), and the `total_changes()` delta must be the number of rows
 *     in the diff — so a write rolled back, a write of the same value, a write through `exec`, a
 *     schema change all count. What is left over is returned (a refusal's expectation is 0).
 *   - {@link acceptedItemWrites}: an accepted write is counted, as before, by the writes of the item's
 *     rows (`mem_items`, `session_notes`): the `total_changes()` delta less the rows the other tables'
 *     diff holds.
 *
 * The contract-required writes so far: `lookupActor` (`src/lib/mem/service.ts`) records the worktree's
 * lifetime (one row of `mem_worktree_incarnations`) at every write entrance that reaches it when the
 * worktree has none yet, before any rule (PM's decision Q1): see {@link withLifetime}; and a hand-off's
 * approval, its proposal and request ({@link WriteContract}).
 */
import type Database from 'better-sqlite3';
import { expect } from 'vitest';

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
    let all: Array<Record<string, unknown>>;
    try {
      all = db.prepare(`SELECT rowid AS "__rowid__", * FROM "${name}"`).all() as Array<Record<string, unknown>>;
    } catch {
      // A table WITHOUT ROWID: its rows are keyed by their content.
      all = (db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>).map((row) => ({ __rowid__: JSON.stringify(row), ...row }));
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
  added: number;
  removed: number;
  changed: number;
}

export interface DbDiff {
  /** Only the tables with a difference. */
  tables: Record<string, TableDiff>;
  schemaChanged: boolean;
  userVersionChanged: boolean;
  /** The `total_changes()` delta. */
  changes: number;
}

export function diffImages(before: DbImage, after: DbImage): DbDiff {
  const tables: Record<string, TableDiff> = {};
  for (const name of new Set([...Object.keys(before.tables), ...Object.keys(after.tables)])) {
    const a = before.tables[name] ?? new Map<string, string>();
    const b = after.tables[name] ?? new Map<string, string>();
    const diff: TableDiff = { added: 0, removed: 0, changed: 0 };
    for (const [key, value] of b) {
      if (!a.has(key)) diff.added += 1;
      else if (a.get(key) !== value) diff.changed += 1;
    }
    for (const key of a.keys()) if (!b.has(key)) diff.removed += 1;
    if (diff.added + diff.removed + diff.changed > 0) tables[name] = diff;
  }
  return {
    tables,
    schemaChanged: before.schema !== after.schema,
    userVersionChanged: before.userVersion !== after.userVersion,
    changes: after.totalChanges - before.totalChanges,
  };
}

const rowsOf = (diff: TableDiff): number => diff.added + diff.removed + diff.changed;

export interface Observed<T> {
  value: T;
  diff: DbDiff;
}

/**
 * Run `send` between two images of the database. The queue is let run once after it (a write left to
 * `setImmediate` or to a promise not awaited is inside the window).
 */
export async function observe<T>(db: Database.Database, send: () => Promise<T> | T): Promise<Observed<T>> {
  const before = dbImage(db);
  const value = await send();
  await new Promise((resolve) => setImmediate(resolve));
  return { value, diff: diffImages(before, dbImage(db)) };
}

/**
 * What a call writes by contract, besides the item's rows: the rows each named table gains, loses or
 * changes, and `rewrites`, the row changes beyond them (a row written twice: a hand-off's approval
 * claims the proposal and the request, then settles them).
 */
export interface WriteContract {
  tables?: Readonly<Record<string, Partial<TableDiff>>>;
  rewrites?: number;
}

/** `lookupActor`'s record of the worktree's lifetime, as the diff shows it. */
export type LifetimeWrite = 'added' | 'kept' | 'other';

export function lifetimeOf(diff: DbDiff): LifetimeWrite {
  const table = diff.tables.mem_worktree_incarnations;
  if (!table) return 'kept';
  return table.added === 1 && table.removed === 0 && table.changed === 0 ? 'added' : 'other';
}

/**
 * The contract with `lookupActor`'s record of the worktree's lifetime (PM's decision Q1): one row of
 * `mem_worktree_incarnations` when the call made it (the table reads {@link lifetimeOf} as part of its
 * answer, so whether it may be made is the oracle's).
 */
export function withLifetime(diff: DbDiff, contract: WriteContract = {}): WriteContract {
  if (lifetimeOf(diff) !== 'added') return contract;
  return { ...contract, tables: { ...(contract.tables ?? {}), mem_worktree_incarnations: { added: 1 } } };
}

/**
 * The writes a refusal ran beyond its contract (expected 0 by the tables). The diff of the named
 * tables is expected exactly; every other table's rows, a schema or user-version change, and a
 * `total_changes()` delta other than the diff's rows plus the contract's rewrites (a write rolled
 * back, the same value written again) are returned.
 */
export function refusalWrites(observed: Pick<Observed<unknown>, 'diff'>, contract: WriteContract = {}): number {
  const { diff } = observed;
  const named: Record<string, TableDiff> = {};
  const expected: Record<string, TableDiff> = {};
  let stray = 0;
  let diffRows = 0;
  for (const [name, table] of Object.entries(diff.tables)) {
    diffRows += rowsOf(table);
    if (contract.tables && name in contract.tables) named[name] = table;
    else stray += rowsOf(table);
  }
  for (const [name, table] of Object.entries(contract.tables ?? {})) {
    const full = { added: 0, removed: 0, changed: 0, ...table };
    if (rowsOf(full) > 0) expected[name] = full;
  }
  expect(named, 'the writes the refusal’s contract needs (the whole database compared)').toEqual(expected);
  if (diff.schemaChanged) stray += 1;
  if (diff.userVersionChanged) stray += 1;
  // A write the diff does not show (rolled back, or the same value written again).
  stray += Math.abs(diff.changes - diffRows - (contract.rewrites ?? 0));
  return stray;
}

/**
 * An accepted write: the `total_changes()` delta less the rows the other tables' diff holds and the
 * contract's rewrites — the writes of the item's rows (`mem_items`, `session_notes`).
 */
export function acceptedItemWrites(observed: Pick<Observed<unknown>, 'diff'>, contract: WriteContract = {}): number {
  let other = 0;
  for (const [name, table] of Object.entries(observed.diff.tables)) {
    if (name !== 'mem_items' && name !== 'session_notes') other += rowsOf(table);
  }
  return observed.diff.changes - other - (contract.rewrites ?? 0);
}
