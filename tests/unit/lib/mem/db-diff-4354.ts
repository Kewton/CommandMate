/**
 * K1 of Issue #4354 PR1c (S19, the enabler's plan A): what a row leaves behind is the **whole database
 * after it**, held to the image before it plus the effects its oracle names — never a count.
 *
 *   - {@link dbImage}: every row of every table (`sqlite_master`'s tables but `sqlite_%`, every column,
 *     keyed by rowid), the schema (`sqlite_master.sql`), `PRAGMA user_version`, and the connection's
 *     counter of changed rows (every completed INSERT / UPDATE / DELETE, triggers and FK actions
 *     included, through `prepare`, `exec` or `pragma`, never taken back by a rollback).
 *   - {@link Effect}: one row the oracle says the row changes — its table, `added` / `changed` /
 *     `removed`, the columns that find it (`key`) and the values of every column that moves (`values`;
 *     for `added`, every column of the new row). A value is a literal, {@link ANY} (only in the columns
 *     {@link ANY_COLUMNS} lists), a JSON value compared parsed ({@link json}), or a name bound from the
 *     answer or from the state the fixture made ({@link bound}).
 *   - {@link expectDbAfter}: the one comparison, for a refusal and an acceptance alike. The expected
 *     image is the image before with the effects applied; the image after must equal it in every
 *     table, row (a changed row keeps its rowid), column and value, in the schema and the user
 *     version; and the counter's delta must be the number of effects plus the rewrites the row
 *     declares (a row written twice: a hand-off's claim, then its settle). A refusal names no effect
 *     (or only its contract's writes: the worktree's lifetime, a hand-off's records), so a write rolled
 *     back, one of the same value, another table's row, or a row replaced under the same key is red.
 *   - {@link runRow}: the one window of a row. The images are taken after the fixture and after `act`;
 *     every step of the entrance (create, propose, done, approve; post, patch, the CLI) runs inside
 *     `act`, and the test's entrance wrappers call {@link inWindow}, which throws outside it.
 *
 * **The boundary (#4354 PR1c r2, unchanged).** Only the writes of the same connection, run
 * synchronously inside the window (and the queue let run once after it), are seen. A write deferred to
 * a later turn, a TEMP table, another connection and the WAL are outside it: the product's write paths
 * of mem and handoff have none of them, and `mem-write-boundary-4354.test.ts` holds that by the
 * structure of the sources. Fake timers and TEMP tables (the enabler's item 5) are not taken.
 */
import type Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { expect } from 'vitest';

type Row = Record<string, unknown>;

export interface DbImage {
  tables: Record<string, Map<string, Row>>;
  schema: string;
  userVersion: number;
  counter: number;
}

/** Every table, every column (by rowid), the schema, the user version and the counter of changed rows. */
export function dbImage(db: Database.Database): DbImage {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  const tables: Record<string, Map<string, Row>> = {};
  for (const { name } of names) {
    const rows = new Map<string, Row>();
    let all: Row[];
    try {
      all = db.prepare(`SELECT rowid AS "__rowid__", * FROM "${name}"`).all() as Row[];
    } catch {
      // A table WITHOUT ROWID: its rows are keyed by their content.
      all = (db.prepare(`SELECT * FROM "${name}"`).all() as Row[]).map((row) => ({ __rowid__: JSON.stringify(row), ...row }));
    }
    for (const row of all) {
      const { __rowid__: key, ...rest } = row;
      rows.set(String(key), Object.fromEntries(Object.entries(rest).map(([column, value]) => [column, Buffer.isBuffer(value) ? value.toString('hex') : value])));
    }
    tables[name] = rows;
  }
  const schema = JSON.stringify(db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all());
  const userVersion = db.pragma('user_version', { simple: true }) as number;
  const counter = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  return { tables, schema, userVersion, counter };
}

// ---------------------------------------------------------------------------
// The values of an effect
// ---------------------------------------------------------------------------

/** A column whose value is free (checked to be a non-empty string): only in {@link ANY_COLUMNS}. */
export const ANY = Object.freeze({ $any: true as const });

/**
 * The free columns, the one list (a column added here is a review item). Each is a random token the
 * product makes and never answers, so no oracle can name its value:
 *   - `mem_worktree_incarnations.incarnation`, `mem_instance_incarnations.incarnation`: `randomUUID()`
 *     of a lifetime (`getOrCreateWorktreeIncarnation`, `startInstanceIncarnation`). Where another row
 *     carries it (an item's `origin_*incarnation`, a request's `target_worktree_incarnation`), that
 *     column is not free: it is bound to the value the lifetime's row holds after the row ({@link bound}).
 *   - `mem_items.request_fingerprint`: the sha-256 of the request's fields, its incarnation (a random
 *     token above) among them; only when the write has a key (otherwise it is `null`, named as such).
 *     The key's retry table (`replay`, destination-rule-4354) holds what it is for: the same request
 *     answers the same item (`grant-replay`), and a request that differs in its text (`conflict`) or
 *     only in its expiry (`conflict-expiry`, S19-1 P2-2) is `duplicate_key`, nothing written.
 *   - `mem_notices.id`: `randomUUID()` of the notice a close by condition leaves (`closeItemByCondition`
 *     in `mem-close-db.ts`); no answer of the evaluation names it (`mem check` / `mem list` / the
 *     prompts answer the item, never its notice). Every other column of the notice is named: the item
 *     (`item_id`, the key), its owner's columns (`origin_*`, bound to the item's), its creation, `pending`.
 */
export const ANY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  mem_worktree_incarnations: ['incarnation'],
  mem_instance_incarnations: ['incarnation'],
  mem_items: ['request_fingerprint'],
  mem_notices: ['id'],
};

/** A JSON text compared parsed (key order is the serializer's). */
export const json = (value: unknown) => ({ $json: value });

/** A value bound by the run: from the answer (an item's id), or from the state its fixture made. */
export const bound = (name: string, prefix = '', suffix = '') => ({ $: name, prefix, suffix });

export type Cell = null | string | number | typeof ANY | { $json: unknown } | { $: string; prefix: string; suffix: string };

export interface Effect {
  table: string;
  op: 'added' | 'changed' | 'removed';
  /** The columns that find the row (on the image before for a change or a removal). */
  key: Readonly<Record<string, Cell>>;
  /** Every column that moves; for `added`, every column of the new row but the key's. */
  values?: Readonly<Record<string, Cell>>;
}

const isAny = (cell: unknown): boolean => typeof cell === 'object' && cell !== null && '$any' in cell;
const isJson = (cell: unknown): cell is { $json: unknown } => typeof cell === 'object' && cell !== null && '$json' in cell;
const isBound = (cell: unknown): cell is { $: string; prefix: string; suffix: string } => typeof cell === 'object' && cell !== null && '$' in cell;

function resolveDeep(value: unknown, bindings: Readonly<Record<string, unknown>>): unknown {
  if (isBound(value)) return resolveCell(value, bindings);
  if (Array.isArray(value)) return value.map((entry) => resolveDeep(entry, bindings));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveDeep(v, bindings)]));
  return value;
}

function resolveCell(cell: Cell, bindings: Readonly<Record<string, unknown>>): Cell {
  if (isJson(cell)) return { $json: resolveDeep(cell.$json, bindings) };
  if (!isBound(cell)) return cell;
  if (!(cell.$ in bindings) || bindings[cell.$] === undefined) throw new Error(`effect: the name ${cell.$} is not bound`);
  const value = bindings[cell.$];
  return cell.prefix === '' && cell.suffix === '' ? (value as Cell) : `${cell.prefix}${String(value)}${cell.suffix}`;
}

/** The effects with every bound name replaced by its value. */
export function resolveEffects(effects: readonly Effect[], bindings: Readonly<Record<string, unknown>>): Effect[] {
  const map = (cells: Readonly<Record<string, Cell>> | undefined) =>
    cells === undefined ? undefined : Object.fromEntries(Object.entries(cells).map(([column, cell]) => [column, resolveCell(cell, bindings)]));
  return effects.map((effect) => ({ table: effect.table, op: effect.op, key: map(effect.key) as Record<string, Cell>, values: map(effect.values) }));
}

function cellMatches(table: string, column: string, expected: unknown, actual: unknown, problems: string[]): boolean {
  if (isAny(expected)) {
    if (!(ANY_COLUMNS[table] ?? []).includes(column)) problems.push(`${table}.${column}: ANY outside ANY_COLUMNS`);
    return typeof actual === 'string' && actual.length > 0;
  }
  if (isJson(expected)) {
    if (typeof actual !== 'string') return false;
    try {
      return isDeepStrictEqual(JSON.parse(actual), expected.$json);
    } catch {
      return false;
    }
  }
  if (isBound(expected)) throw new Error(`effect: ${table}.${column} is not resolved`);
  return actual === expected;
}

function rowMatches(table: string, expected: Readonly<Record<string, unknown>>, actual: Row, problems: string[], whole: boolean): boolean {
  if (whole) {
    const a = Object.keys(actual).sort();
    const e = Object.keys(expected).sort();
    if (!isDeepStrictEqual(a, e)) return false;
  }
  return Object.entries(expected).every(([column, cell]) => column in actual && cellMatches(table, column, cell, actual[column], problems));
}

export interface DbAfterOptions {
  /** Row changes beyond the effects: a row written twice in the window (each further write is one). */
  rewrites?: number;
}

/**
 * The one comparison of a row (K1, S19): the image after equals the image before with the effects
 * applied — every table, row, column and value, the schema, the user version — and the counter's delta
 * is the number of effects plus the declared rewrites. A refusal and an acceptance go through it alike.
 */
export function expectDbAfter(before: DbImage, after: DbImage, effects: readonly Effect[], options: DbAfterOptions = {}): void {
  const problems: string[] = [];
  const tables = new Set([...Object.keys(before.tables), ...Object.keys(after.tables)]);
  for (const effect of effects) {
    if (!tables.has(effect.table)) problems.push(`effect on an unknown table ${effect.table}`);
  }
  for (const table of tables) {
    const was = before.tables[table] ?? new Map<string, Row>();
    const now = after.tables[table] ?? new Map<string, Row>();
    const expected = new Map<string, Readonly<Record<string, unknown>>>(was);
    const changedRowids = new Set<string>();
    const added: Array<Readonly<Record<string, unknown>>> = [];
    for (const effect of effects.filter((entry) => entry.table === table)) {
      if (effect.op === 'added') {
        added.push({ ...effect.key, ...(effect.values ?? {}) });
        continue;
      }
      const found = [...was.entries()].filter(([, row]) => rowMatches(table, effect.key, row, problems, false));
      if (found.length !== 1) {
        problems.push(`${table}: ${effect.op} ${JSON.stringify(effect.key)} finds ${found.length} rows before`);
        continue;
      }
      const [rowid, row] = found[0];
      if (effect.op === 'removed') expected.delete(rowid);
      else {
        expected.set(rowid, { ...row, ...(effect.values ?? {}) });
        changedRowids.add(rowid);
      }
    }
    for (const [rowid, row] of expected) {
      const actual = now.get(rowid);
      if (!actual) {
        problems.push(`${table}: row ${JSON.stringify(row)} is gone`);
        continue;
      }
      const ok = changedRowids.has(rowid) ? rowMatches(table, row, actual, problems, true) : isDeepStrictEqual(row, actual);
      if (!ok) problems.push(`${table}: row ${rowid} expected ${JSON.stringify(row)}, after ${JSON.stringify(actual)}`);
    }
    const left = [...now.entries()].filter(([rowid]) => !expected.has(rowid)).map(([, row]) => row);
    for (const want of added) {
      const index = left.findIndex((row) => rowMatches(table, want, row, problems, true));
      if (index === -1) problems.push(`${table}: added ${JSON.stringify(want)} not found among ${JSON.stringify(left)}`);
      else left.splice(index, 1);
    }
    for (const row of left) problems.push(`${table}: a row no effect names ${JSON.stringify(row)}`);
  }
  if (before.schema !== after.schema) problems.push('the schema changed');
  if (before.userVersion !== after.userVersion) problems.push('the user version changed');
  const delta = after.counter - before.counter;
  const declared = effects.length + (options.rewrites ?? 0);
  if (delta !== declared) problems.push(`changed rows ${delta}, the effects and rewrites name ${declared}`);
  const window = held?.find((entry) => entry.after === after);
  if (window) window.compared = true;
  expect(problems, 'the database after the row: the image before plus the oracle’s effects').toEqual([]);
}

// ---------------------------------------------------------------------------
// The one window of a row
// ---------------------------------------------------------------------------

let windowOpen = false;

/** Called by every entrance wrapper of a test: an entrance step outside {@link runRow}'s `act` throws. */
export function inWindow(entrance: string): void {
  if (!windowOpen) throw new Error(`${entrance} called outside the row’s window (runRow’s act)`);
}

/** Called by every fixture wrapper (`entrances-4354.ts` `fx`): a fixture step inside the window throws (S19-1 H2). */
export function outsideWindow(fixture: string): void {
  if (windowOpen) throw new Error(`${fixture} (a fixture) called inside the row’s window`);
}

/**
 * The held rows (S19-1 H3): while a held row runs ({@link beginHeldRow} … {@link endHeldRow}, by
 * `held-table-4354.ts`), every window {@link runRow} opens is noted, and {@link expectDbAfter} marks the
 * window whose images it compared. At the end: one window, compared, and no row changed after it.
 */
interface HeldWindow {
  world: Database.Database;
  after: DbImage;
  compared: boolean;
}
let held: HeldWindow[] | null = null;

export function beginHeldRow(): void {
  held = [];
}

export function endHeldRow(): void {
  const windows = held;
  held = null;
  if (windows === null) throw new Error('endHeldRow without beginHeldRow');
  const problems: string[] = [];
  if (windows.length !== 1) problems.push(`the row opened ${windows.length} windows (one runRow per row)`);
  windows.forEach((window, index) => {
    if (!window.compared) problems.push(`window ${index + 1} was not compared (expectDbAfter)`);
  });
  const last = windows[windows.length - 1];
  if (last && last.world.open) {
    const counter = (last.world.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    if (counter !== last.after.counter) problems.push(`${counter - last.after.counter} rows changed after the window`);
  }
  expect(problems, 'the held row: one window, compared, nothing written after it').toEqual([]);
}

export function abandonHeldRow(): void {
  held = null;
}

export interface RowRun<T> {
  value: T;
  before: DbImage;
  after: DbImage;
}

/** The row's one window: the image after the fixture, `act` (every step of the entrance), the queue let run once, the image after. */
export async function runRow<T>(world: Database.Database, act: () => Promise<T> | T): Promise<RowRun<T>> {
  if (windowOpen) throw new Error('runRow: a window is open already (one window per row)');
  const before = dbImage(world);
  windowOpen = true;
  let value: T;
  try {
    value = await act();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    windowOpen = false;
  }
  const after = dbImage(world);
  held?.push({ world, after, compared: false });
  return { value, before, after };
}
