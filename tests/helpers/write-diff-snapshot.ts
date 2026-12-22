/**
 * What a request wrote: a snapshot of every table of a SQLite database and of every
 * file under one directory, and the difference of two snapshots (Issue #4466).
 *
 * What is read is not named by hand, only what is left out: the tables come from
 * `sqlite_master` (`sqlite_sequence` included, so an AUTOINCREMENT row that was inserted and
 * deleted again still shows) and the files from a walk of the directory.
 * Rows are matched by primary key, so a rewrite is one item per column.
 * The permissions of a file (0600 and the like) are not compared.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import type Database from 'better-sqlite3';

export type SnapshotRow = Record<string, unknown>;

export interface WriteSnapshot {
  /** table → key → row. */
  tables: Record<string, Record<string, SnapshotRow>>;
  /** Relative path → `<size>:<sha256>` (a link: `link:<target>`; a directory: `dir`). */
  files: Record<string, string>;
}

/** One write. A rewritten row is one item per column. */
export type WriteItem =
  | { kind: 'row-added' | 'row-removed'; table: string; key: string; row: SnapshotRow }
  | { kind: 'column'; table: string; key: string; column: string; before: unknown; after: unknown; row: SnapshotRow }
  | { kind: 'file-added' | 'file-removed' | 'file-changed'; path: string; before?: string; after?: string };

export interface WriteSnapshotOptions {
  /** Relative paths left out of the walk (the database's own files). */
  skip?: readonly string[];
  /** `[text, name]`: read in a file as `name` before it is measured (a random directory, a port). */
  aliases?: ReadonlyArray<readonly [string, string]>;
}

const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Every table of the database, `sqlite_sequence` included. */
export function listTables(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
    ({ name }) => name
  );
}

function readTable(db: Database.Database, table: string): Record<string, SnapshotRow> {
  const columns = db.prepare(`PRAGMA table_info(${quoted(table)})`).all() as { name: string; pk: number }[];
  const key = columns.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk).map(({ name }) => name);
  const rows: Record<string, SnapshotRow> = {};
  const select = key.length > 0 ? '*' : 'rowid AS __rowid, *';
  for (const row of db.prepare(`SELECT ${select} FROM ${quoted(table)}`).all() as SnapshotRow[]) {
    const id = JSON.stringify(key.length > 0 ? key.map((name) => row[name]) : [row.__rowid]);
    if (rows[id]) throw new Error(`two rows of ${table} share the key ${id}`);
    rows[id] = row;
  }
  return rows;
}

/** `<size>:<sha256>` of a file, measured after the aliases are replaced. */
export function measureFile(path: string, aliases: WriteSnapshotOptions['aliases'] = []): string {
  // latin1 keeps every byte, so a binary file is measured as it is.
  let text = readFileSync(path).toString('latin1');
  for (const [from, to] of aliases) text = text.replaceAll(Buffer.from(from).toString('latin1'), to);
  return `${text.length}:${createHash('sha256').update(text, 'latin1').digest('hex')}`;
}

function readFiles(root: string, { skip = [], aliases = [] }: WriteSnapshotOptions): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const at = relative(root, path);
      if (skip.includes(at)) continue;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) files[at] = `link:${readlinkSync(path)}`;
      else if (stat.isDirectory()) {
        files[at] = 'dir';
        walk(path);
      } else if (stat.isFile()) files[at] = measureFile(path, aliases);
      else files[at] = 'other';
    }
  };
  walk(root);
  return files;
}

/** The whole database and every file under `root`, but for `options.skip`. */
export function takeWriteSnapshot(db: Database.Database, root: string, options: WriteSnapshotOptions = {}): WriteSnapshot {
  const snapshot: WriteSnapshot = { tables: {}, files: readFiles(root, options) };
  for (const table of listTables(db)) snapshot.tables[table] = readTable(db, table);
  return snapshot;
}

const keysOf = (...records: Record<string, unknown>[]): string[] => [...new Set(records.flatMap((record) => Object.keys(record)))].sort();

const same = (a: unknown, b: unknown): boolean => (Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : Object.is(a, b));

/**
 * Every write between two snapshots, tables first, in name and key order.
 *
 * `freshRows` names, per table, what an insert leaves in some columns: an added row is then
 * also compared with those, so opening a row and writing to it afterwards are separate items.
 */
export function diffWriteSnapshots(
  before: WriteSnapshot,
  after: WriteSnapshot,
  freshRows: Record<string, SnapshotRow> = {}
): WriteItem[] {
  const items: WriteItem[] = [];
  const columns = (table: string, key: string, was: SnapshotRow, now: SnapshotRow, names: string[]): void => {
    for (const column of names) {
      if (!same(was[column], now[column])) items.push({ kind: 'column', table, key, column, before: was[column], after: now[column], row: now });
    }
  };
  for (const table of keysOf(before.tables, after.tables)) {
    const [left, right] = [before.tables[table] ?? {}, after.tables[table] ?? {}];
    for (const key of keysOf(left, right)) {
      const [was, now] = [left[key], right[key]];
      if (!was) {
        items.push({ kind: 'row-added', table, key, row: now });
        const fresh = freshRows[table];
        if (fresh) columns(table, key, fresh, now, Object.keys(fresh));
      } else if (!now) items.push({ kind: 'row-removed', table, key, row: was });
      else columns(table, key, was, now, keysOf(was, now));
    }
  }
  for (const path of keysOf(before.files, after.files)) {
    const [was, now] = [before.files[path], after.files[path]];
    if (was === now) continue;
    items.push({ kind: was === undefined ? 'file-added' : now === undefined ? 'file-removed' : 'file-changed', path, before: was, after: now });
  }
  return items;
}
