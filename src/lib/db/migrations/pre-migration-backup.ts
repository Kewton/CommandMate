/**
 * Pre-migration backup (Issue #3985).
 *
 * An older build refuses a database whose schema is newer than it knows
 * (runner.ts, Issue #1353), so rolling back the executable alone never
 * recovers from a bad migration — the database from before the migration is
 * needed too. This module takes that copy, right before the first pending
 * migration runs.
 *
 * The copy is made with `VACUUM INTO`, not by copying files: the connection is
 * in WAL mode, so committed updates may still live in `-wal` only, and copying
 * the main file (or the main file and `-wal` separately) gives no single point
 * in time. `VACUUM INTO` reads inside one read transaction and writes a
 * self-contained rollback-journal database. `db.backup()` is async and cannot
 * run inside the synchronous startup path.
 */

import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/** Directory (next to the database file) that holds the copies. */
export const MIGRATION_BACKUP_DIR_NAME = 'db-backups';

/** Completed copies kept per database file. */
export const MIGRATION_BACKUP_GENERATIONS = 3;

/** Set to `1` to start without the copy (e.g. not enough free disk space). */
export const SKIP_MIGRATION_BACKUP_ENV = 'CM_DB_SKIP_MIGRATION_BACKUP';

/** `code` of the error of {@link createPreMigrationBackup}: the copy could not be made (Issue #5002). */
export const BACKUP_FAILED_CODE = 'CM_DB_BACKUP_FAILED';

/** The same, when the copy was made and failed its integrity check. */
export const BACKUP_DAMAGED_CODE = 'CM_DB_BACKUP_DAMAGED';

/** The same, when the copy is at another version: another process migrated meanwhile. */
export const BACKUP_CHANGED_CODE = 'CM_DB_BACKUP_CHANGED';

const TEMP_SUFFIX = '.partial';

/** `<db file name><suffix>` in the copy directory holds the last fully migrated version. */
const LAST_COMPLETE_VERSION_SUFFIX = '.last-complete-version';

export interface PreMigrationBackupResult {
  /** Path of the verified copy */
  path: string;
  /** Completed copies removed by the generation limit */
  removed: string[];
}

/** True when the operator asked to start without the pre-migration copy. */
export function isMigrationBackupSkipped(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[SKIP_MIGRATION_BACKUP_ENV] ?? '').trim() === '1';
}

/**
 * Whether there is anything worth copying.
 *
 * An in-memory database has no file to restore into. A brand-new database
 * (version 0 and no table besides `schema_version`, which the runner has just
 * created) has nothing to lose, and is what every test database looks like.
 */
export function needsPreMigrationBackup(db: Database.Database, currentVersion: number): boolean {
  // `typeof` covers adapters without a file name (scripts/spike's node:sqlite wrapper).
  if (db.memory || typeof db.name !== 'string' || db.name === '' || db.name === ':memory:') return false;
  if (currentVersion > 0) return true;
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_version'
  `).get() as { count: number };
  return row.count > 0;
}

function utcStamp(date: Date): string {
  // 2026-10-29T01:02:03.456Z -> 20261029T010203456Z (sortable, filename-safe)
  return date.toISOString().replace(/[-:]/g, '').replace('.', '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Completed copies of `dbFileName` in `dir`, oldest first. */
export function listMigrationBackups(dir: string, dbFileName: string): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const pattern = new RegExp(
    `^${escapeRegExp(dbFileName)}\\.v\\d+-to-v\\d+\\.(\\d{8}T\\d{9}Z)\\.[0-9a-f]+\\.sqlite$`
  );
  return entries
    .map((name) => ({ name, stamp: pattern.exec(name)?.[1] }))
    .filter((entry): entry is { name: string; stamp: string } => entry.stamp !== undefined)
    .sort((a, b) => (a.stamp === b.stamp ? a.name.localeCompare(b.name) : a.stamp.localeCompare(b.stamp)))
    .map((entry) => path.join(dir, entry.name));
}

function parseVersions(copyPath: string): { from: number; to: number } | null {
  const match = /\.v(\d+)-to-v(\d+)\.\d{8}T\d{9}Z\.[0-9a-f]+\.sqlite$/.exec(path.basename(copyPath));
  return match ? { from: Number(match[1]), to: Number(match[2]) } : null;
}

/**
 * Completed copies to delete, given all of them oldest first.
 *
 * Keeps the newest {@link MIGRATION_BACKUP_GENERATIONS}, except that the
 * original restore point always survives: the newest copy whose source version
 * is `lastCompleteVersion`, whatever its target. A migration that half-succeeds
 * (v59 -> v60 applied, v61 fails) leaves the next attempt starting from v60,
 * possibly from another build aiming at v62; retrying it three times must not
 * push out the v59 copy, which is the only one the last working build can open.
 * That copy then takes one of the slots, so the total stays at the limit.
 *
 * With no usable record (`null`: never recorded, or older than a restored
 * database), the copy with the lowest source version (newest on a tie) is the
 * restore point — an intermediate version left by a half-applied run is never
 * taken for a completed one.
 */
export function selectBackupsToPrune(completed: string[], lastCompleteVersion: number | null): string[] {
  let original: string | undefined;
  let originalFrom = Infinity;
  for (const copy of completed) {
    const from = parseVersions(copy)?.from;
    if (from === undefined) continue;
    if (lastCompleteVersion === null ? from <= originalFrom : from === lastCompleteVersion) {
      original = copy;
      originalFrom = from;
    }
  }
  const newest = completed.slice(-MIGRATION_BACKUP_GENERATIONS);
  const keep = original === undefined || newest.includes(original)
    ? newest
    : [original, ...completed.slice(-(MIGRATION_BACKUP_GENERATIONS - 1))];
  return completed.filter((copy) => !keep.includes(copy));
}

function backupDirFor(dbName: string): { dir: string; dbFileName: string } {
  const dbPath = path.resolve(dbName);
  return { dir: path.join(path.dirname(dbPath), MIGRATION_BACKUP_DIR_NAME), dbFileName: path.basename(dbPath) };
}

/** The folder that holds a completed copy of `dbPath` taken at `fromVersion`, or null (Issue #5002). */
export function findMigrationBackupDir(dbPath: string, fromVersion: number): string | null {
  const { dir, dbFileName } = backupDirFor(dbPath);
  const taken = listMigrationBackups(dir, dbFileName).some((copy) => parseVersions(copy)?.from === fromVersion);
  return taken ? dir : null;
}

/**
 * Whether the error that stopped a copy says it could not be written: a failed
 * file operation, a full disk, or a file SQLite could not open (Issue #5002).
 *
 * Only then does starting without the copy help. A damaged or locked database
 * would be migrated with nothing to go back to.
 */
export function isCopyNotWritten(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  return typeof syscall === 'string' || code === 'SQLITE_FULL' || code === 'SQLITE_CANTOPEN';
}

function lastCompleteVersionPath(dir: string, dbFileName: string): string {
  return path.join(dir, `${dbFileName}${LAST_COMPLETE_VERSION_SUFFIX}`);
}

/** The schema version the last fully successful migration run ended at, or null when unrecorded. */
export function readLastCompleteVersion(dir: string, dbFileName: string): number | null {
  try {
    const text = fs.readFileSync(lastCompleteVersionPath(dir, dbFileName), 'utf8').trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

function writeLastCompleteVersion(dir: string, dbFileName: string, version: number): void {
  const target = lastCompleteVersionPath(dir, dbFileName);
  const temp = `${target}.${crypto.randomBytes(4).toString('hex')}${TEMP_SUFFIX}`;
  try {
    fs.writeFileSync(temp, `${version}\n`, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // best effort
    }
    throw error;
  }
}

/**
 * Record that every migration up to `version` completed (Issue #3985).
 *
 * Only once a copy directory exists: a database that never needed a copy has no
 * restore point to protect. A failure is logged and never stops startup; the
 * next copy then protects the copy with the lowest source version instead.
 */
export function recordLastCompleteVersion(db: Database.Database, version: number): void {
  if (db.memory || typeof db.name !== 'string' || db.name === '' || db.name === ':memory:') return;
  const { dir, dbFileName } = backupDirFor(db.name);
  if (!fs.existsSync(dir)) return;
  try {
    writeLastCompleteVersion(dir, dbFileName, version);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`Could not record the last completed schema version in ${dir}: ${reason}`);
  }
}

function verifyCopy(copyPath: string, expectedVersion: number): void {
  const copy = new Database(copyPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = copy.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw Object.assign(new Error(`integrity_check returned ${String(integrity)}`), { code: BACKUP_DAMAGED_CODE });
    }
    let version = 0;
    try {
      const row = copy.prepare('SELECT MAX(version) AS version FROM schema_version').get() as
        | { version: number | null }
        | undefined;
      version = row?.version ?? 0;
    } catch {
      version = 0;
    }
    if (version !== expectedVersion) {
      // Another process migrated between our version read and the copy (#1360).
      throw Object.assign(new Error(`copy is at schema v${version}, expected v${expectedVersion}`), {
        code: BACKUP_CHANGED_CODE,
      });
    }
  } finally {
    copy.close();
  }
}

/**
 * Take and verify the pre-migration copy, then prune old generations.
 *
 * @throws Error when the copy cannot be made or verified. The caller must not
 *   start migrating then; the message names the directory and the reason, and
 *   the `CM_DB_SKIP_MIGRATION_BACKUP=1` escape hatch when the copy could not be
 *   written. `code` is one of the three `BACKUP_*_CODE` values and `cause` is
 *   the original error (Issue #5002).
 */
export function createPreMigrationBackup(
  db: Database.Database,
  fromVersion: number,
  toVersion: number,
  now: Date = new Date()
): PreMigrationBackupResult {
  const { dir, dbFileName } = backupDirFor(db.name);
  const id = crypto.randomBytes(4).toString('hex');
  const finalPath = path.join(
    dir,
    `${dbFileName}.v${fromVersion}-to-v${toVersion}.${utcStamp(now)}.${id}.sqlite`
  );
  const tempPath = `${finalPath}${TEMP_SUFFIX}`;

  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }
    // VACUUM INTO accepts an empty existing file; creating it first fixes the mode.
    fs.closeSync(fs.openSync(tempPath, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(tempPath);
    fs.chmodSync(tempPath, 0o600);
    verifyCopy(tempPath, fromVersion);
    fs.renameSync(tempPath, finalPath);
  } catch (error: unknown) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // best effort: a leftover *.partial is never counted as a completed copy
    }
    const reason = error instanceof Error ? error.message : String(error);
    const skipAdvice = isCopyNotWritten(error)
      ? ` To start without the backup (e.g. when disk space is short), set ${SKIP_MIGRATION_BACKUP_ENV}=1.`
      : '';
    const originalCode = (error as { code?: unknown } | null | undefined)?.code;
    const code =
      originalCode === BACKUP_DAMAGED_CODE || originalCode === BACKUP_CHANGED_CODE ? originalCode : BACKUP_FAILED_CODE;
    throw Object.assign(
      new Error(
        `Could not back up the database before migrating it (v${fromVersion} -> v${toVersion}). ` +
        `No migration was run. Backup directory: ${dir}. Reason: ${reason}.${skipAdvice}`,
        { cause: error }
      ),
      { code }
    );
  }

  // Prune only after the new copy is verified and in place.
  const removed: string[] = [];
  // Unrecorded (first copy, or a directory from an older build) stays unrecorded:
  // the record is written only when every migration succeeds. A record newer
  // than the database means an older copy was restored by hand; it is ignored
  // (not deleted) until the next completed run overwrites it.
  let lastCompleteVersion = readLastCompleteVersion(dir, dbFileName);
  if (lastCompleteVersion !== null && lastCompleteVersion > fromVersion) {
    console.warn(
      `Ignoring the recorded last completed schema version v${lastCompleteVersion}: ` +
      `the database is at v${fromVersion} (restored from an older copy?)`
    );
    lastCompleteVersion = null;
  }
  const completed = listMigrationBackups(dir, dbFileName);
  for (const old of selectBackupsToPrune(completed, lastCompleteVersion)) {
    try {
      fs.rmSync(old, { force: true });
      removed.push(old);
    } catch {
      // a copy we could not delete is extra disk use, not a reason to stop startup
    }
  }

  return { path: finalPath, removed };
}
