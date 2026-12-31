/**
 * The database step of the server's startup (Issue #5002).
 *
 * `server.ts` runs it before it opens any listener, so a listener that answers
 * means the database is open and at the latest schema. When that cannot be had,
 * the step returns an exit code and the text to print; it never ends the process
 * itself. Importing this module does nothing.
 *
 * Exit codes: 78 for what starting again does not fix (a wrong setting, a
 * damaged database, a failed migration, anything unknown), 1 for what it may fix
 * (the port or the database is in use by another process).
 *
 * @module lib/server/startup-db
 */

import Database from 'better-sqlite3';
import dns from 'dns';
import fs from 'fs';
import net from 'net';
import { assertTestDatabasePathIsolated, getDbInstance } from '@/lib/db/db-instance';
import {
  BACKUP_CHANGED_CODE,
  BACKUP_DAMAGED_CODE,
  BACKUP_FAILED_CODE,
  findMigrationBackupDir,
  isCopyNotWritten,
  isMigrationBackupSkipped,
  SKIP_MIGRATION_BACKUP_ENV,
} from '@/lib/db/migrations/pre-migration-backup';
import { getCurrentVersion, MIGRATION_FAILED_CODE, NEWER_SCHEMA_CODE } from '@/lib/db/migrations/runner';
import { getEnv } from '@/lib/env';

export type StartupDbResult = { ok: true } | { ok: false; exitCode: number; message: string };

export interface StartupDbDeps {
  getEnv(): { CM_DB_PATH: string };
  isPortAnswering(host: string, port: number): Promise<boolean>;
  /** Opens and migrates the database, or throws. */
  getDb(): unknown;
  /** The schema version in the file, or null when it cannot be read. */
  readSchemaVersion(dbPath: string): number | null;
  /** Milliseconds of a clock that never goes back. */
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

const EXIT_MAY_PASS = 1;
const EXIT_NEEDS_A_PERSON = 78;

/** The look at the port waits a second for an answer, counted in this many short waits. */
const PORT_LOOK_WAITS = 10;
const PORT_LOOK_WAIT_MS = 100;
/** How long the version read waits for a lock. */
const VERSION_READ_WAIT_MS = 1000;

const LOCK_RETRY_MS = 1000;
/** No try for a lock starts later than this after the first one failed. */
const LOCK_LIMIT_MS = 60_000;
const LOCK_NOTICE_EVERY_MS = 10_000;

/** How many `cause` links are followed below an error. */
const MAX_CAUSES = 5;
const MAX_LINE_LENGTH = 400;
const MAX_ORIGINAL_TEXT_LENGTH = 8000;

const UNPRINTABLE = /[\p{Cc}\u2028\u2029]+/gu;
/** One such character at a time, but for the line break and the tab. */
const UNPRINTABLE_IN_LINES = /(?![\n\t])[\p{Cc}\u2028\u2029]/gu;

// ---------------------------------------------------------------------------
// What went wrong
// ---------------------------------------------------------------------------

type FailureKind = 'setting' | 'lock' | 'damaged' | 'storage' | 'newer' | 'migration' | 'changed' | 'unknown';

const STORAGE_CODES = ['SQLITE_FULL', 'EACCES', 'ENOENT', 'ENOTDIR', 'EROFS', 'ENOSPC'];
const STORAGE_CODE_FAMILIES = ['SQLITE_CANTOPEN', 'SQLITE_READONLY', 'SQLITE_IOERR'];

/**
 * Which codes make which kind; the first rule that any code of the error or its
 * causes meets decides. The SQLite and file codes come first because they say
 * what to repair, while a `CM_DB_*` code only says which step met it.
 */
const KIND_RULES: ReadonlyArray<readonly [FailureKind, (code: string) => boolean]> = [
  ['lock', (code) => code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_') || code === 'SQLITE_PROTOCOL'],
  ['damaged', (code) => code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB'],
  [
    'storage',
    (code) => STORAGE_CODES.includes(code) || STORAGE_CODE_FAMILIES.some((family) => code.startsWith(family)),
  ],
  ['newer', (code) => code === NEWER_SCHEMA_CODE],
  ['migration', (code) => code === MIGRATION_FAILED_CODE],
  ['storage', (code) => code === BACKUP_FAILED_CODE],
  ['damaged', (code) => code === BACKUP_DAMAGED_CODE],
  ['changed', (code) => code === BACKUP_CHANGED_CODE],
];

const NEXT_STEPS: Readonly<Record<FailureKind, readonly string[]>> = {
  setting: ['Correct the value named in the Reason line, then start CommandMate again.'],
  lock: ['Stop every other CommandMate server or tool that uses this database, then start CommandMate again.'],
  changed: ['Stop every other CommandMate server or tool that uses this database, then start CommandMate again.'],
  damaged: [
    'The file is damaged or is not a CommandMate database.',
    'Restore it from a copy in db-backups (in the same folder) or from your own backup, as the troubleshooting guide describes.',
  ],
  storage: [
    'Check that the path is right, that its permissions allow writing, and that the disk is connected and has free space. Then start CommandMate again.',
  ],
  newer: [
    'Run `commandmate update`, then start CommandMate again.',
    'To keep using this version, see "Going Back to an Earlier Version" in the CLI setup guide.',
  ],
  migration: [
    'Starting again does not fix this. Please report it, with the log above: https://github.com/Kewton/CommandMate/issues',
    'With the copy taken before the migration, if there is one, you can go back to an earlier version (see the troubleshooting guide).',
  ],
  unknown: ['Read the Reason line and the log above it.'],
};

function propertyOf(value: unknown, key: 'cause' | 'code' | 'message'): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** The error and what caused it, outermost first. */
function withCauses(error: unknown): unknown[] {
  const chain = [error];
  let current = error;
  for (let followed = 0; followed < MAX_CAUSES; followed += 1) {
    current = propertyOf(current, 'cause');
    if (current === undefined) break;
    chain.push(current);
  }
  return chain;
}

interface Failure {
  kind: FailureKind;
  /** The SQLite code to show, the deciding one first. */
  sqliteCode: string | undefined;
  /** The copy before the migration could not be written, so skipping it helps. */
  copyNotWritten: boolean;
}

function examine(error: unknown): Failure {
  const chain = withCauses(error);
  const codes = chain.map((link) => propertyOf(link, 'code')).filter((code): code is string => typeof code === 'string');

  let kind: FailureKind = 'unknown';
  let deciding: string | undefined;
  for (const [candidate, matches] of KIND_RULES) {
    deciding = codes.find(matches);
    if (deciding !== undefined) {
      kind = candidate;
      break;
    }
  }

  const copyFailure = chain.find((link) => propertyOf(link, 'code') === BACKUP_FAILED_CODE);
  return {
    kind,
    sqliteCode: [deciding, ...codes].find((code) => code?.startsWith('SQLITE_')),
    copyNotWritten: isCopyNotWritten(propertyOf(copyFailure, 'cause')),
  };
}

// ---------------------------------------------------------------------------
// What is printed
// ---------------------------------------------------------------------------

function textOf(error: unknown): string {
  const message = propertyOf(error, 'message');
  return typeof message === 'string' ? message : String(error ?? '');
}

/** One line of the closing block: no control characters, and `cut` to the limit before `suffix`. */
function blockLine(prefix: string, text: string, suffix = ''): { line: string; cut: boolean } {
  const clean = text.replace(UNPRINTABLE, ' ').trim();
  const room = MAX_LINE_LENGTH - prefix.length - suffix.length;
  const cut = clean.length > room;
  return { line: `${prefix}${cut ? `${clean.slice(0, room - 3)}...` : clean}${suffix}`, cut };
}

function firstLineOf(text: string): string {
  const lines = text.split(/[\r\n]+/).map((line) => line.replace(UNPRINTABLE, ' ').trim());
  return lines.find((line) => line !== '') ?? 'an error without a message';
}

/** The whole text of an error the block cannot hold: it has several lines, or its `Reason` line was cut. */
function textBeforeBlock(text: string, reasonCut: boolean): string[] {
  if (!reasonCut && !/[\r\n]/.test(text.trim())) return [];
  // A space for each character, so the length and the place of the cut stay the same.
  const clean = text.replace(UNPRINTABLE_IN_LINES, ' ');
  if (text.length <= MAX_ORIGINAL_TEXT_LENGTH) return [clean];
  return [
    clean.slice(0, MAX_ORIGINAL_TEXT_LENGTH),
    `(cut here: this error has ${text.length} characters, and the first ${MAX_ORIGINAL_TEXT_LENGTH} are shown)`,
  ];
}

/** What became of the schema; nothing unless it was readable both before and after. */
function schemaLines(dbPath: string, first: number | null, current: number | null): string[] {
  if (first === null || current === null || current < first) return [];
  if (current === first) return ['No migration was applied.'];
  // A start that skips the copy may still find one: an earlier start's, with older data.
  const backupDir = isMigrationBackupSkipped() ? null : findMigrationBackupDir(dbPath, first);
  const copy = backupDir === null ? '' : ` A copy from before the migration is kept in ${backupDir}.`;
  return [blockLine('', `The database is now at schema v${current}.${copy}`).line];
}

interface StopContext {
  /** Null when the settings that name it could not be read. */
  dbPath: string | null;
  firstVersion: number | null;
  currentVersion: number | null;
}

/** The answer of a start that stops. The block is short, because `start` shows the end of the log. */
function stopped(error: unknown, failure: Failure, context: StopContext): StartupDbResult {
  const { dbPath, firstVersion, currentVersion } = context;
  const exitCode = failure.kind === 'lock' || failure.kind === 'changed' ? EXIT_MAY_PASS : EXIT_NEEDS_A_PERSON;
  const text = textOf(error);
  const reason = blockLine('Reason: ', firstLineOf(text), failure.sqliteCode === undefined ? '' : ` (${failure.sqliteCode})`);
  const nextStep = [...NEXT_STEPS[failure.kind]];
  if (failure.copyNotWritten) {
    nextStep.push(
      `If the copy still cannot be written, set ${SKIP_MIGRATION_BACKUP_ENV}=1 to migrate without it; there is then no copy to go back to.`
    );
  }
  const message = [
    ...textBeforeBlock(text, reason.cut),
    'CommandMate cannot use its database, so it stopped before opening the port.',
    reason.line,
    blockLine('Database: ', dbPath ?? 'not resolved').line,
    `Next step: ${nextStep.join('\n')}`,
    ...(dbPath === null ? [] : schemaLines(dbPath, firstVersion, currentVersion)),
    `Exit code: ${exitCode}`,
  ].join('\n');
  return { ok: false, exitCode, message };
}

// ---------------------------------------------------------------------------
// The port and the schema version
// ---------------------------------------------------------------------------

/** The one address a listener on `host` is reached at. */
async function addressOf(host: string): Promise<string> {
  if (host === '0.0.0.0') return '127.0.0.1';
  // `listen` takes the first address of a name, so only that one is looked at.
  if (host === 'localhost') return (await dns.promises.lookup(host)).address;
  return host;
}

/**
 * Whether something accepts connections on the port.
 *
 * Connects instead of listening: a listener opened only to look would tell
 * whoever waits for this server that it is up. An accepted connection counts as
 * yes, and so does a reset one: a closed port refuses, it does not reset.
 * Anything else counts as no; the real `listen` then reports what is wrong.
 *
 * One timer for the whole second is not enough: loading modules at startup can
 * hold this thread longer than that, and the timer then runs before an answer
 * that has already arrived. Of several short waits, a hold uses up only one.
 */
export function isPortAnswering(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let timer: NodeJS.Timeout | undefined;
    let lastWait: NodeJS.Immediate | undefined;
    const finish = (answering: boolean): void => {
      clearTimeout(timer);
      clearImmediate(lastWait);
      socket.destroy();
      resolve(answering);
    };
    const wait = (left: number): void => {
      if (left > 0) {
        timer = setTimeout(() => wait(left - 1), PORT_LOOK_WAIT_MS);
      } else {
        // An answer that came during the last wait is read before this runs.
        lastWait = setImmediate(() => finish(false));
      }
    };
    socket.once('connect', () => finish(true));
    // Never removed: an error that comes after the answer must find a listener.
    socket.on('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNRESET'));
    addressOf(host)
      .then((address) => {
        // Counted from here, so a slow name lookup does not use up the second.
        wait(PORT_LOOK_WAITS);
        socket.connect({ host: address, port });
      })
      .catch(() => finish(false));
  });
}

function isMissing(file: string): boolean {
  try {
    fs.statSync(file);
    return false;
  } catch (error) {
    return propertyOf(error, 'code') === 'ENOENT';
  }
}

/**
 * The schema version in the database file: 0 when there is no file or no
 * `schema_version` table yet, null when it cannot be read.
 *
 * Creates neither the file nor its folder. A WAL database may be left with an
 * empty `-wal` / `-shm` beside it; opening it as immutable would avoid that and
 * miss a version that stands only in the `-wal`.
 *
 * @throws Error when a test run does not own `dbPath`
 */
export function readSchemaVersion(dbPath: string): number | null {
  assertTestDatabasePathIsolated(dbPath);
  let db: Database.Database | undefined;
  try {
    if (isMissing(dbPath)) return 0;
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: VERSION_READ_WAIT_MS });
    return getCurrentVersion(db);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // The version is already known, or known to be unreadable.
    }
  }
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

const DEFAULT_DEPS: StartupDbDeps = {
  getEnv,
  isPortAnswering,
  getDb: getDbInstance,
  readSchemaVersion,
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (line) => console.warn(line),
};

/**
 * Read the settings, look at the port, then open and migrate the database.
 *
 * A port in use ends the step before the database is touched: the server that
 * holds it may be an older one on the same database.
 *
 * The database is opened again only when another process explains the failure:
 * its schema moved (at once, however late), or it is locked (a second after each
 * failed try, up to 60 seconds after the first lock).
 */
export async function openStartupDatabase(
  target: { host: string; port: number },
  deps: Partial<StartupDbDeps> = {}
): Promise<StartupDbResult> {
  const step: StartupDbDeps = { ...DEFAULT_DEPS, ...deps };

  let dbPath: string;
  try {
    dbPath = step.getEnv().CM_DB_PATH;
  } catch (error) {
    const failure: Failure = { kind: 'setting', sqliteCode: undefined, copyNotWritten: false };
    return stopped(error, failure, { dbPath: null, firstVersion: null, currentVersion: null });
  }

  if (await step.isPortAnswering(target.host, target.port)) {
    return { ok: false, exitCode: EXIT_MAY_PASS, message: `Port ${target.port} is already in use` };
  }

  // Two versions: the first one is what the closing block speaks of, and the
  // compared one follows the schema, so each move is answered with one more try.
  const firstVersion = step.readSchemaVersion(dbPath);
  let comparedVersion = firstVersion;
  let firstLockAt = Infinity;
  let lastLockNoticeAt = -Infinity;

  for (let attempt = 1; ; attempt += 1) {
    let error: unknown;
    try {
      step.getDb();
      return { ok: true };
    } catch (thrown) {
      error = thrown;
    }
    const failure = examine(error);
    if (failure.kind === 'lock') firstLockAt = Math.min(firstLockAt, step.now());
    const currentVersion = step.readSchemaVersion(dbPath);

    if (currentVersion !== null && (comparedVersion === null || currentVersion > comparedVersion)) {
      step.log(`Opening the database again (try ${attempt + 1}): its schema is now at v${currentVersion}`);
      comparedVersion = currentVersion;
      continue;
    }

    // Read again: the version read above may itself have waited for the lock.
    const now = step.now();
    if (failure.kind === 'lock' && now + LOCK_RETRY_MS - firstLockAt <= LOCK_LIMIT_MS) {
      if (now - lastLockNoticeAt >= LOCK_NOTICE_EVERY_MS) {
        step.log(`Opening the database again (try ${attempt + 1}): another process holds its lock`);
        lastLockNoticeAt = now;
      }
      await step.sleep(LOCK_RETRY_MS);
      continue;
    }

    return stopped(error, failure, { dbPath, firstVersion, currentVersion });
  }
}
