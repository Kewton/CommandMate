/**
 * The startup opens and migrates the database before it opens the port, and
 * stops with a reason when it cannot (Issue #5002).
 *
 * Five groups: how each failure is reported (A), when the database is opened
 * again (B), what the database modules throw (C), the look at the port (D), and
 * the fences and texts (E).
 * The real `server.ts` is run by `tests/integration/server-startup-db-5002.test.ts`.
 *
 * Row names start with `[先に赤]` (red before the product changed) or `[対照]`
 * (green before and after).
 *
 * Databases live under `CM_TEST_DB_ROOT`: the real `getEnv()` refuses the OS
 * temp directory. No schema version of the product is written here; the rows
 * take the last entries of the migration list.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import { installRealServerFence } from '@tests/helpers/real-server-fence';
import {
  connectTargetOf,
  expectStartupFencesClean,
  failConnect,
  installCleanupFence,
  installConnectFence,
  installStartupFences,
  replaceChildSpawn,
  replaceSocketConnect,
  resolveOnPath,
  startupFencePorts,
  type ConnectTarget,
  type StartupFences,
} from '@tests/helpers/startup-fence';
import { defineTableTest } from '@tests/helpers/table-test';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { closeOpenTestDatabases } from '@tests/helpers/test-db-isolation';
import {
  BLOCK_LIMITS,
  COPIES_ROWS,
  ERROR_CODES,
  FAILURE_ROWS,
  HEADLINE,
  LEAST_LOCK_WAIT_MS,
  MIGRATION_FAILED_TEXT,
  ONE_FITTING_LINE,
  ONE_LONG_LINE,
  OPENED_ROW,
  ORIGINAL_TEXT_LIMIT,
  REAL_LOCK_ROW,
  RETRY_ROWS,
  SKIP_VARIABLE,
  TWO_LINES_AS_PRINTED,
  TWO_LINES_WITH_CONTROLS,
  backupNotWrittenText,
  newerSchemaText,
  wrappedFailureOracle,
  type CopiesView,
  type DiskView,
  type FailureRow,
  type FailureView,
  type NextStep,
  type RetryView,
} from './startup-db-5002.oracle';

const h = vi.hoisted(() => ({
  /** Replaces the open of the database file while set. */
  open: null as ((dbPath: string) => unknown) | null,
}));

vi.mock('@/lib/db/abi-recovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/abi-recovery')>();
  return {
    ...actual,
    openDatabaseWithAbiRecovery: (dbPath: string) =>
      h.open ? (h.open(dbPath) as Database.Database) : actual.openDatabaseWithAbiRecovery(dbPath),
  };
});

import { getDbInstance } from '@/lib/db/db-instance';
import { migrations } from '@/lib/db/migrations';
import { createPreMigrationBackup } from '@/lib/db/migrations/pre-migration-backup';
import { getCurrentVersion, runMigrations } from '@/lib/db/migrations/runner';
import * as startup from '@/lib/server/startup-db';
import type { StartupDbDeps, StartupDbResult } from '@/lib/server/startup-db';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// ---------------------------------------------------------------------------
// The step under test
// ---------------------------------------------------------------------------

type StartupDbModule = typeof startup;

const TARGET = { host: '127.0.0.1', port: 51953 };

let fences: StartupFences;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  fences = installStartupFences();
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  expectStartupFencesClean(fences);
});

afterEach(() => {
  try {
    closeOpenTestDatabases();
    for (const undo of cleanups.splice(0).reverse()) undo();
    expectStartupFencesClean(fences);
  } finally {
    h.open = null;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fences.restore();
  }
});

// ---------------------------------------------------------------------------
// Databases
// ---------------------------------------------------------------------------

function newDirectory(): string {
  const root = process.env.CM_TEST_DB_ROOT;
  if (!root) throw new Error('tests/setup.ts sets CM_TEST_DB_ROOT');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'startup-5002-'));
}

function tempDir(): string {
  const dir = newDirectory();
  cleanups.push(() => removeTempDir(dir));
  return dir;
}

/** A connection that is closed after the test, whatever happens in it. */
function connect(file: string, options?: Database.Options): Database.Database {
  const db = new Database(file, options);
  cleanups.push(() => {
    if (db.open) db.close();
  });
  return db;
}

let templates: string | null = null;
afterAll(() => {
  removeTempDir(templates);
});

/** A database that `pending` migrations are still missing from, with a row of the user's. */
function databaseAt(file: string, pending: 0 | 1 | 2): void {
  templates ??= newDirectory();
  const template = path.join(templates, `${pending}.db`);
  if (!fs.existsSync(template)) {
    const db = new Database(template);
    try {
      db.pragma('foreign_keys = ON');
      runMigrations(db, migrations.slice(0, migrations.length - pending));
      db.exec("CREATE TABLE kept_5002 (note TEXT); INSERT INTO kept_5002 VALUES ('kept')");
    } finally {
      db.close();
    }
  }
  fs.copyFileSync(template, file);
}

function edit(file: string, change: (db: Database.Database) => void): void {
  const db = new Database(file);
  try {
    change(db);
  } finally {
    db.close();
  }
}

function versionOf(file: string): number {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as { version: number }).version;
  } finally {
    db.close();
  }
}

function rowsOf(file: string): string {
  const db = new Database(file, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  } finally {
    db.close();
  }
}

function shaOf(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Migrations between two schema versions; plain subtraction outside the list. */
function stepsBetween(from: number, to: number): number {
  const at = (version: number) => migrations.findIndex((migration) => migration.version === version);
  return at(from) >= 0 && at(to) >= 0 ? at(to) - at(from) : to - from;
}

/** Refuse the row that records `version`, so that migration rolls back. */
function refuseVersion(file: string, version: number): void {
  edit(file, (db) =>
    db.exec(`
      CREATE TRIGGER refuse_5002 BEFORE INSERT ON schema_version WHEN NEW.version = ${version}
      BEGIN SELECT RAISE(ABORT, 'refused by the test'); END;
    `)
  );
}

function diskAfter(file: string, before: { version: number; rows: string | null }): DiskView {
  const steps = stepsBetween(before.version, versionOf(file));
  const backups = path.join(path.dirname(file), 'db-backups');
  const names = fs.existsSync(backups) ? fs.readdirSync(backups) : [];
  return {
    version: steps === 0 ? 'same' : `+${steps}`,
    rows: before.rows === null ? 'not compared' : rowsOf(file) === before.rows ? 'same' : 'changed',
    copies: names
      .map((name) => /\.v(\d+)-to-v\d+\..*\.sqlite$/.exec(name)?.[1])
      .filter((from): from is string => from !== undefined)
      .map((from) => `+${stepsBetween(before.version, Number(from))}`)
      .sort(),
  };
}

/** Leave the copies of earlier starts, one per source version, oldest first; their names. */
function leaveCopies(file: string, sources: number[]): string[] {
  const backups = path.join(path.dirname(file), 'db-backups');
  fs.mkdirSync(backups);
  return sources.map((from, i) => {
    const name = `${path.basename(file)}.v${from}-to-v${from + 1}.2026010${i + 1}T000000000Z.0000000${i + 1}.sqlite`;
    fs.writeFileSync(path.join(backups, name), 'a copy of an earlier start');
    return name;
  });
}

/** Compare the copies by name with those `leaveCopies` left. */
function copiesAfter(file: string, earlier: string[]): CopiesView {
  const names = fs.readdirSync(path.join(path.dirname(file), 'db-backups'));
  return {
    lost: earlier.filter((name) => !names.includes(name)),
    added: names.filter((name) => name.endsWith('.sqlite') && !earlier.includes(name)).length,
    partial: names.filter((name) => name.endsWith('.partial')).length,
  };
}

// ---------------------------------------------------------------------------
// Running the step on a clock of its own
// ---------------------------------------------------------------------------

/** Past this many opens the fake database gives in, so a loop ends in a value. */
const MAX_OPENS = 200;

interface Run {
  result: StartupDbResult | { rejected: string };
  opens: number;
  portLooks: number;
  /** Start of each try, in milliseconds after the first. */
  starts: number[];
  waits: number[];
  notices: string[];
}

interface Given {
  getDb: (clock: { elapsed: number }) => unknown;
  getEnv?: StartupDbDeps['getEnv'];
  readSchemaVersion?: StartupDbDeps['readSchemaVersion'];
  onSleep?: () => void;
}

async function run(step: StartupDbModule, given: Given): Promise<Run> {
  const clock = { elapsed: 0 };
  const seen: Run = { result: { rejected: '' }, opens: 0, portLooks: 0, starts: [], waits: [], notices: [] };
  const deps: Partial<StartupDbDeps> = {
    isPortAnswering: async () => {
      seen.portLooks += 1;
      return false;
    },
    getDb: () => {
      seen.opens += 1;
      seen.starts.push(clock.elapsed);
      if (seen.opens > MAX_OPENS) return {};
      return given.getDb(clock);
    },
    now: () => 5_000_000 + clock.elapsed,
    sleep: async (ms) => {
      seen.waits.push(ms);
      clock.elapsed += ms;
      given.onSleep?.();
    },
    log: (line) => {
      seen.notices.push(line);
    },
  };
  if (given.getEnv) deps.getEnv = given.getEnv;
  if (given.readSchemaVersion) deps.readSchemaVersion = given.readSchemaVersion;
  try {
    seen.result = await step.openStartupDatabase(TARGET, deps);
  } catch (error) {
    seen.result = { rejected: String(error) };
  }
  return seen;
}

/** `readSchemaVersion` that answers the list in turn and then repeats its last. */
function versions(...answers: Array<number | null>): (dbPath: string) => number | null {
  let next = 0;
  return () => answers[Math.min(next++, answers.length - 1)];
}

// ---------------------------------------------------------------------------
// Reading what a stopped start printed
// ---------------------------------------------------------------------------

interface Block {
  lines: string[];
  before: string;
  reason: string;
  database: string;
  nextStep: string;
  schemaLines: string[];
  problems: string[];
}

const NOT_APPLIED = 'No migration was applied.';
const MOVED = /^The database is now at schema v(\d+)\.(?: A copy from before the migration is kept in (.+)\.)?$/;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Split the message and check the rules every closing block must keep. */
function readBlock(message: string, exitCode: number): Block {
  const all = message.replace(/\n$/, '').split('\n');
  const start = all.lastIndexOf(HEADLINE);
  const lines = start === -1 ? [] : all.slice(start);
  const at = (test: (line: string) => boolean) => lines.findIndex(test);
  const count = (label: string) => lines.filter((line) => line.startsWith(label)).length;
  const isSchemaLine = (line: string) => line === NOT_APPLIED || line.startsWith('The database is now at schema');

  const reasonAt = at((line) => line.startsWith('Reason: '));
  const databaseAt = at((line) => line.startsWith('Database: '));
  const nextAt = at((line) => line.startsWith('Next step: '));
  const exitAt = at((line) => line === `Exit code: ${exitCode}`);
  const nextEnd = lines.findIndex((line, i) => i > nextAt && (isSchemaLine(line) || line.startsWith('Exit code: ')));
  const nextLines = nextAt === -1 || nextEnd === -1 ? [] : lines.slice(nextAt, nextEnd);

  const rules: Array<[string, boolean]> = [
    ['one headline', all.filter((line) => line === HEADLINE).length === 1],
    ['12 lines at most', lines.length <= BLOCK_LIMITS.lines],
    ['400 characters a line at most', lines.every((line) => line.length <= BLOCK_LIMITS.width)],
    ['whole block in the last 20 lines', start !== -1 && all.length - start <= BLOCK_LIMITS.tail],
    ['one Reason line with a text', count('Reason: ') === 1 && lines[reasonAt].trim() !== 'Reason:'],
    ['one Database line', count('Database: ') === 1],
    ['1 to 3 next step lines', nextLines.length >= 1 && nextLines.length <= BLOCK_LIMITS.nextStepLines],
    ['ends with the exit code', exitAt !== -1 && exitAt === lines.length - 1],
    ['order of the lines', 0 < reasonAt && reasonAt < databaseAt && databaseAt < nextAt && nextAt < exitAt],
    ['never says "not changed"', !/not changed/i.test(message)],
    ['no control characters', lines.every((line) => !CONTROL_CHARACTERS.test(line))],
  ];
  return {
    lines,
    before: start === -1 ? message : all.slice(0, start).join('\n'),
    reason: lines[reasonAt] ?? '',
    database: (lines[databaseAt] ?? '').slice('Database: '.length),
    nextStep: nextLines.join('\n'),
    schemaLines: lines.filter(isSchemaLine),
    problems: rules.filter(([, kept]) => !kept).map(([rule]) => rule),
  };
}

/** Sort a next step by the words it must contain; the first match names it. */
function sortNextStep(text: string): NextStep {
  if (/commandmate update/.test(text)) return 'update';
  if (/\breport\b/i.test(text)) return 'report';
  if (/\bstop\b/i.test(text) && /\bother\b/i.test(text) && /\bservers?\b/i.test(text)) return 'stop others';
  if (/\bpermissions?\b/i.test(text) && /\bspace\b/i.test(text)) return 'storage';
  if (/\brestore\b/i.test(text)) return 'restore';
  if (/\bReason\b/.test(text) && /\blog\b/i.test(text)) return 'reason and log';
  if (/\b(value|setting)\b/i.test(text) && /\bstart\b/i.test(text)) return 'setting';
  return 'unclear';
}

function sortSchema(lines: string[], dbPath: string, first: number): string {
  if (lines.length === 0) return 'absent';
  if (lines.length > 1) return `several: ${lines.join(' / ')}`;
  if (lines[0] === NOT_APPLIED) return 'same';
  const moved = MOVED.exec(lines[0]);
  if (!moved) return `unreadable: ${lines[0]}`;
  const step = `moved +${stepsBetween(first, Number(moved[1]))}`;
  if (moved[2] === undefined) return step;
  return moved[2] === path.join(path.dirname(dbPath), 'db-backups') ? `${step}, copy named` : `${step}, wrong place`;
}

function sortBefore(before: string, original: string | undefined): FailureView['before'] {
  if (before.trim() === '') return 'nothing';
  if (original === undefined) return 'other';
  if (before.trimEnd() === original.trimEnd()) return 'full text';
  const head = original.slice(0, ORIGINAL_TEXT_LIMIT);
  const beyond = original.slice(0, ORIGINAL_TEXT_LIMIT + 1);
  const rest = before.slice(head.length).split('\n').filter((line) => line.trim() !== '');
  return before.startsWith(head) && !before.startsWith(beyond) && rest.length === 1 ? 'cut text' : 'other';
}

interface Context {
  dbPath: string;
  /** Schema version before the start. */
  first?: number;
  reason?: string;
  /** Text of the thrown error, when the test wrote it. */
  original?: string;
}

function failureView(seen: Run, context: Context): FailureView | { unexpected: unknown } {
  const { result } = seen;
  if ('rejected' in result || result.ok) return { unexpected: result };
  const block = readBlock(result.message, result.exitCode);
  const next = sortNextStep(block.nextStep);
  return {
    ok: false,
    exitCode: result.exitCode,
    opens: seen.opens,
    portLooks: seen.portLooks,
    next,
    skipAdvice: block.nextStep.includes(SKIP_VARIABLE),
    overclaims:
      next === 'reason and log' && /instructions|steps above|full (text|message|error)/i.test(block.nextStep),
    reasonMatches: block.reason.includes(context.reason ?? ''),
    reasonCode: /\((SQLITE_[A-Z_]+)\)$/.exec(block.reason)?.[1] ?? null,
    database:
      block.database === context.dbPath ? 'path' : block.database === 'not resolved' ? 'not resolved' : 'other',
    schema: sortSchema(block.schemaLines, context.dbPath, context.first ?? 0),
    before: sortBefore(block.before, context.original),
    problems: block.problems,
  };
}

// ---------------------------------------------------------------------------
// A: how each failure is reported
// ---------------------------------------------------------------------------

/** Start on a real database file, through the real settings and the real open. */
async function startOn(step: StartupDbModule, file: string): Promise<Run> {
  vi.stubEnv('CM_DB_PATH', file);
  return run(step, { getDb: () => getDbInstance() });
}

function expectFailure(observed: unknown, row: FailureRow): void {
  const { view, disk } = row;
  expect(observed).toEqual(disk === undefined ? { view } : { view, disk });
}

const INJECTED_PATH = '/nonexistent-5002/data/cm.db';

/** Start with an open that always throws `error`. */
async function startWith(
  error: unknown,
  row: FailureRow,
  readVersion: (dbPath: string) => number | null = versions(7),
  original?: string
): Promise<unknown> {
  const seen = await run(startup, {
    getEnv: () => ({ CM_DB_PATH: INJECTED_PATH }),
    readSchemaVersion: readVersion,
    getDb: () => {
      throw error;
    },
  });
  return { view: failureView(seen, { dbPath: INJECTED_PATH, first: 7, reason: row.reason, original }) };
}

function failure(message: string, code?: string, cause?: unknown): Error {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause });
  return code === undefined ? error : Object.assign(error, { code });
}

const runsAsRoot = process.getuid?.() === 0;

describe('A: a start that cannot use its database says why and how to go on (Issue #5002)', () => {
  it('[先に赤] A1 a database of a newer version: update, and nothing in it changes', async () => {
    const row = FAILURE_ROWS.A1;
    const observe = async (): Promise<unknown> => {
      const file = path.join(tempDir(), 'cm.db');
      databaseAt(file, 0);
      const newer = versionOf(file) + 1;
      edit(file, (db) => db.prepare('INSERT INTO schema_version VALUES (?, ?, ?)').run(newer, 'newer', 0));
      const before = { version: newer, rows: rowsOf(file) };
      const seen = await startOn(startup, file);
      return {
        view: failureView(seen, { dbPath: file, first: newer, reason: row.reason }),
        disk: diskAfter(file, before),
      };
    };
    expectFailure(await observe(), row);
  });

  it.skipIf(runsAsRoot)(
    '[先に赤] A2 a copy folder that cannot be written: storage, with the way to start without the copy',
    async () => {
      const row = FAILURE_ROWS.A2;
      const observe = async (): Promise<unknown> => {
        // Long, so that the error, which names it twice, overflows the Reason line in any checkout.
        const file = path.join(tempDir(), 'long-folder-name-'.padEnd(100, 'x'), 'cm.db');
        fs.mkdirSync(path.dirname(file));
        databaseAt(file, 2);
        const backups = path.join(path.dirname(file), 'db-backups');
        fs.mkdirSync(backups);
        fs.chmodSync(backups, 0o500);
        cleanups.push(() => fs.chmodSync(backups, 0o700));
        const before = { version: versionOf(file), rows: rowsOf(file) };
        vi.stubEnv('CM_DB_PATH', file);
        let original = '';
        const seen = await run(startup, {
          getDb: () => {
            try {
              return getDbInstance();
            } catch (error) {
              original = (error as Error).message;
              throw error;
            }
          },
        });
        return {
          view: failureView(seen, { dbPath: file, first: before.version, reason: row.reason, original }),
          disk: diskAfter(file, before),
        };
      };
      expectFailure(await observe(), row);
    }
  );

  it('[先に赤] A3 a copy that fails its check: restore, without the way to start without the copy', async () => {
    const text =
      'Could not back up the database before migrating it (v7 -> v8). No migration was run. ' +
      'Backup directory: /nonexistent-5002/data/db-backups. Reason: integrity_check returned ' +
      '*** in database main ***\nTree 5 page 5: btreeInitPage() returns error code 11.';
    const row = FAILURE_ROWS.A3;
    expectFailure(await startWith(failure(text, ERROR_CODES.backupDamaged), row, versions(7), text), row);
  });

  it('[先に赤] A3b a copy of another version while the schema stands still: exit 1, stop the other server', async () => {
    const row = FAILURE_ROWS.A3b;
    const text = 'Could not back up the database before migrating it (v7 -> v8). Reason: copy is at schema v8, expected v7.';
    expectFailure(await startWith(failure(text, ERROR_CODES.backupChanged), row), row);
  });

  it('[先に赤] A4 copying a damaged database: restore, without the way to start without the copy', async () => {
    const row = FAILURE_ROWS.A4;
    const observe = async (): Promise<unknown> => {
      const file = path.join(tempDir(), 'cm.db');
      databaseAt(file, 2);
      let offset = 0;
      let size = 0;
      edit(file, (db) => {
        db.exec("CREATE TABLE damaged_5002 (note TEXT); INSERT INTO damaged_5002 VALUES ('x')");
        const page = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'damaged_5002'").get() as {
          rootpage: number;
        };
        size = db.pragma('page_size', { simple: true }) as number;
        offset = (page.rootpage - 1) * size;
      });
      const handle = fs.openSync(file, 'r+');
      try {
        fs.writeSync(handle, Buffer.alloc(size, 0xff), 0, size, offset);
      } finally {
        fs.closeSync(handle);
      }
      const before = { version: versionOf(file), rows: null };
      const seen = await startOn(startup, file);
      return {
        view: failureView(seen, { dbPath: file, first: before.version, reason: row.reason }),
        disk: diskAfter(file, before),
      };
    };
    expectFailure(await observe(), row);
  });

  /** A database two migrations old whose migration `fromEnd` places from the last is refused. */
  async function startWithRefusedMigration(row: FailureRow, fromEnd: 1 | 2): Promise<unknown> {
    const file = path.join(tempDir(), 'cm.db');
    databaseAt(file, 2);
    refuseVersion(file, migrations[migrations.length - fromEnd].version);
    const before = { version: versionOf(file), rows: rowsOf(file) };
    const seen = await startOn(startup, file);
    return {
      view: failureView(seen, { dbPath: file, first: before.version, reason: row.reason }),
      disk: diskAfter(file, before),
    };
  }

  it('[先に赤] A5 the first migration fails: report, no migration applied, one copy', async () => {
    const row = FAILURE_ROWS.A5;
    expectFailure(await startWithRefusedMigration(row, 2), row);
  });

  it('[先に赤] A6 the second migration fails: report, the version it stands at and where the copy is', async () => {
    const row = FAILURE_ROWS.A6;
    expectFailure(await startWithRefusedMigration(row, 1), row);
  });

  it('[先に赤] A6b the same without a copy, beside the copy of an earlier start: that one is not named', async () => {
    const row = FAILURE_ROWS.A6b;
    const observe = async (): Promise<unknown> => {
      const file = path.join(tempDir(), 'cm.db');
      databaseAt(file, 2);
      refuseVersion(file, migrations[migrations.length - 1].version);
      const before = { version: versionOf(file), rows: rowsOf(file) };
      const earlier = leaveCopies(file, [before.version]);
      vi.stubEnv(SKIP_VARIABLE, '1');
      const seen = await startOn(startup, file);
      return {
        view: failureView(seen, { dbPath: file, first: before.version, reason: row.reason }),
        disk: diskAfter(file, before),
        copies: copiesAfter(file, earlier),
      };
    };
    expect(await observe()).toEqual({ view: row.view, disk: row.disk, copies: COPIES_ROWS.A6b });
  });

  it('[先に赤] A7 a file that is not a database: restore, and the file keeps its bytes', async () => {
    const row = FAILURE_ROWS.A7;
    const observe = async (): Promise<unknown> => {
      const file = path.join(tempDir(), 'cm.db');
      fs.writeFileSync(file, 'this is not a database\n'.repeat(200));
      const sha = shaOf(file);
      const seen = await startOn(startup, file);
      return { view: failureView(seen, { dbPath: file, reason: row.reason }), bytes: shaOf(file) === sha ? 'same' : 'changed' };
    };
    expect(await observe()).toEqual({ view: row.view, bytes: 'same' });
  });

  it('[先に赤] A8b a damaged database behind an I/O failure in the causes: restore', async () => {
    const row = FAILURE_ROWS.A8b;
    const inner = failure('inner failure', 'SQLITE_CORRUPT');
    const error = failure('outer failure', undefined, failure('middle failure', 'SQLITE_IOERR', inner));
    const observed = (await startWith(error, row)) as { view?: Partial<FailureView> };
    if (observed.view && ['SQLITE_IOERR', 'SQLITE_CORRUPT'].includes(observed.view.reasonCode ?? '')) {
      observed.view.reasonCode = 'one of the two';
    }
    expectFailure(observed, row);
  });

  it('[先に赤] A9 a path that names a folder: storage', async () => {
    const row = FAILURE_ROWS.A9;
    const observe = async (): Promise<unknown> => {
      const file = path.join(tempDir(), 'cm.db');
      fs.mkdirSync(file);
      return { view: failureView(await startOn(startup, file), { dbPath: file, reason: row.reason }) };
    };
    expectFailure(await observe(), row);
  });

  it.skipIf(runsAsRoot)('[先に赤] A10 a folder that cannot be made: storage', async () => {
    const row = FAILURE_ROWS.A10;
    const observe = async (): Promise<unknown> => {
      const locked = path.join(tempDir(), 'locked');
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o500);
      cleanups.push(() => fs.chmodSync(locked, 0o700));
      const file = path.join(locked, 'data', 'cm.db');
      return { view: failureView(await startOn(startup, file), { dbPath: file, reason: row.reason }) };
    };
    expectFailure(await observe(), row);
  });

  /** Start with one wrong setting; the real settings reader refuses it. */
  async function startWithSetting(row: FailureRow, name: string, value: string): Promise<unknown> {
    const file = path.join(tempDir(), 'cm.db');
    vi.stubEnv('CM_DB_PATH', file);
    vi.stubEnv(name, value);
    const seen = await run(startup, { getDb: () => getDbInstance() });
    return { view: failureView(seen, { dbPath: file, reason: row.reason }) };
  }

  it('[先に赤] A11 CM_DB_PATH outside the allowed places: the setting, with the database not opened', async () => {
    const row = FAILURE_ROWS.A11;
    expectFailure(await startWithSetting(row, 'CM_DB_PATH', '/etc/commandmate-5002/cm.db'), row);
  });

  it('[先に赤] A12 CM_BIND=::1: the setting, with neither the port nor the database touched', async () => {
    const row = FAILURE_ROWS.A12bind;
    expectFailure(await startWithSetting(row, 'CM_BIND', '::1'), row);
  });

  it('[先に赤] A12 CM_PORT=0: the setting, with neither the port nor the database touched', async () => {
    const row = FAILURE_ROWS.A12zero;
    expectFailure(await startWithSetting(row, 'CM_PORT', '0'), row);
  });

  it('[先に赤] A12 CM_PORT=70000: the setting, with neither the port nor the database touched', async () => {
    const row = FAILURE_ROWS.A12large;
    expectFailure(await startWithSetting(row, 'CM_PORT', '70000'), row);
  });

  it('[先に赤] A12 CM_PORT=abc: the setting, with neither the port nor the database touched', async () => {
    const row = FAILURE_ROWS.A12text;
    expectFailure(await startWithSetting(row, 'CM_PORT', 'abc'), row);
  });

  it('[先に赤] A13 a failed rebuild of the module (15 lines): the whole text first, then the block', async () => {
    const row = FAILURE_ROWS.A13;
    const text = [
      'better-sqlite3 could not be loaded: it was built for a different Node.js version.',
      ...Array.from({ length: 14 }, (_, i) => `rebuild detail ${i + 1}`),
    ].join('\n');
    expectFailure(await startWith(failure(text), row, versions(null), text), row);
  });

  it('[先に赤] A13b an error of 200,000 characters: its first 8,000, one line that says so, then the block', async () => {
    const row = FAILURE_ROWS.A13b;
    const firstLine = `first line of a long error ${'x'.repeat(4000)}\n`;
    const text = firstLine + 'y'.repeat(200_000 - firstLine.length);
    expectFailure(await startWith(failure(text), row, versions(7), text), row);
  });

  it('[先に赤] A13c an error of one line of 1,000 characters: the whole text first, then the block', async () => {
    const row = FAILURE_ROWS.A13c;
    expectFailure(await startWith(failure(ONE_LONG_LINE), row, versions(7), ONE_LONG_LINE), row);
  });

  it('[対照] A13c an error of one line that just fits the Reason line: nothing before the block', async () => {
    const row = FAILURE_ROWS.A13cFits;
    expectFailure(await startWith(failure(ONE_FITTING_LINE), row, versions(7), ONE_FITTING_LINE), row);
  });

  it('[先に赤] A14 a module without its binary (a list of 12 paths): the whole text first, then the block', async () => {
    const row = FAILURE_ROWS.A14;
    const text = [
      'Could not locate the bindings file. Tried:',
      ...Array.from({ length: 12 }, (_, i) => ` → /nonexistent-5002/build/${i}/better_sqlite3.node`),
    ].join('\n');
    expectFailure(await startWith(failure(text), row, versions(null), text), row);
  });

  it("[先に赤] A15 an unknown Error('x'): the Reason line and the log above it", async () => {
    const row = FAILURE_ROWS.A15error;
    expectFailure(await startWith(new Error('x'), row), row);
  });

  it('[先に赤] A15 a thrown string: the Reason line and the log above it', async () => {
    const row = FAILURE_ROWS.A15string;
    expectFailure(await startWith('a thrown string', row), row);
  });

  it('[先に赤] A15 a thrown undefined: the Reason line and the log above it', async () => {
    const row = FAILURE_ROWS.A15undefined;
    expectFailure(await startWith(undefined, row), row);
  });

  it('[先に赤] A15 control characters in the error do not reach the block', async () => {
    const row = FAILURE_ROWS.A15control;
    expectFailure(await startWith(new Error('bad \u001b[31mvalue\u0007 here'), row), row);
  });

  it('[先に赤] A15b control characters in an error of two lines: a space for each, the lines and tabs kept', async () => {
    const row = FAILURE_ROWS.A15b;
    const error = failure(TWO_LINES_WITH_CONTROLS);
    expectFailure(await startWith(error, row, versions(7), TWO_LINES_AS_PRINTED), row);
  });

  it('[先に赤] A16 a lock that never goes away: exit 1, stop the other server', async () => {
    const row = FAILURE_ROWS.A16;
    expectFailure(await startWith(failure('simulated lock', 'SQLITE_BUSY'), row), row);
  });

  /** A start that works, on the database `prepare` leaves at the path. */
  async function startThatWorks(place: string[], prepare: (file: string) => void): Promise<unknown> {
    const file = path.join(tempDir(), ...place, 'cm.db');
    prepare(file);
    const seen = await startOn(startup, file);
    closeOpenTestDatabases();
    const latest = migrations[migrations.length - 1].version;
    return {
      result: seen.result,
      opens: seen.opens,
      notices: seen.notices.length,
      version: versionOf(file) === latest ? 'latest' : 'other',
    };
  }

  it('[先に赤] A17 no database and no folder yet: opens and says nothing', async () => {
    expect(await startThatWorks(['new', 'folder'], () => {})).toEqual(OPENED_ROW);
  });

  it('[先に赤] A17 a database at the latest version: opens and says nothing', async () => {
    expect(await startThatWorks([], (file) => databaseAt(file, 0))).toEqual(OPENED_ROW);
  });

  it('[先に赤] A17 a database one migration old: opens and says nothing', async () => {
    expect(await startThatWorks([], (file) => databaseAt(file, 1))).toEqual(OPENED_ROW);
  });

  it.skipIf(runsAsRoot)('[対照] A18 a database file that can only be read: storage, nothing in it changes', async () => {
    const row = FAILURE_ROWS.A18;
    const observe = async (): Promise<unknown> => {
      const file = path.join(tempDir(), 'cm.db');
      databaseAt(file, 1);
      // As a server leaves it; otherwise the switch to WAL fails before the migrations are reached.
      edit(file, (db) => db.pragma('journal_mode = WAL'));
      const before = { version: versionOf(file), rows: rowsOf(file) };
      fs.chmodSync(file, 0o444);
      cleanups.push(() => fs.chmodSync(file, 0o600));
      const seen = await startOn(startup, file);
      return {
        view: failureView(seen, { dbPath: file, first: before.version, reason: row.reason }),
        disk: diskAfter(file, before),
      };
    };
    expectFailure(await observe(), row);
  });
});

/** The failure of one table row: bare, or inside the error that wraps it. */
function wrappedFailure(code: string, wrap: string): Error {
  const inner = failure('simulated SQLite failure', code);
  if (wrap === 'migration') {
    return failure(`Migration 8 (simulated) failed: ${inner.message}`, ERROR_CODES.migrationFailed, inner);
  }
  if (wrap === 'backup') {
    return failure(`Could not back up the database (simulated): ${inner.message}`, ERROR_CODES.backupFailed, inner);
  }
  return inner;
}

const wrappedTable = defineTableTest<unknown>({
  name: '[先に赤] A8 a SQLite code decides the next step however it is wrapped',
  axes: {
    code: {
      values: ['SQLITE_IOERR', 'SQLITE_IOERR_WRITE', 'SQLITE_FULL', 'SQLITE_READONLY', 'SQLITE_CORRUPT'],
      neutral: 'SQLITE_IOERR',
    },
    wrap: { values: ['bare', 'migration', 'backup'], neutral: 'bare' },
  },
  oracle: wrappedFailureOracle,
  run: async (row) => {
    const seen = await run(startup, {
      getEnv: () => ({ CM_DB_PATH: INJECTED_PATH }),
      readSchemaVersion: versions(7),
      getDb: () => {
        throw wrappedFailure(String(row.code), String(row.wrap));
      },
    });
    const { result } = seen;
    const message = 'message' in result ? result.message : '';
    return {
      reasonLine: message.split('\n').find((line) => line.startsWith('Reason: ')) ?? '',
      view: failureView(seen, { dbPath: INJECTED_PATH, first: 7 }),
    };
  },
});

describe('A8: the table itself', () => {
  it('[対照] A8 has 15 rows', () => {
    expect(wrappedTable.rows).toHaveLength(15);
  });
});

// ---------------------------------------------------------------------------
// B: when the database is opened again
// ---------------------------------------------------------------------------

/** One try: how long it takes, the version it leaves, and what it throws. */
interface Try {
  takes?: number;
  leaves?: number | null;
  error?: unknown;
}

/** Tries in order; the last one repeats. `first` is the version before them. */
async function retry(first: number | null, tries: Try[], movedTimes = 0): Promise<unknown> {
  let version = first;
  let next = 0;
  const seen = await run(startup, {
    getEnv: () => ({ CM_DB_PATH: INJECTED_PATH }),
    readSchemaVersion: () => version,
    getDb: (clock) => {
      const attempt = tries[Math.min(next++, tries.length - 1)];
      clock.elapsed += attempt.takes ?? 0;
      if (attempt.leaves !== undefined) version = attempt.leaves;
      if ('error' in attempt) throw attempt.error;
      return {};
    },
  });
  return retryView(seen, INJECTED_PATH, first ?? 0, 7 + movedTimes);
}

function retryView(seen: Run, dbPath: string, first: number, few: number): RetryView | { unexpected: unknown } {
  const { result } = seen;
  if ('rejected' in result) return { unexpected: result };
  const block = result.ok ? null : readBlock(result.message, result.exitCode);
  const notices = seen.notices.length;
  return {
    ok: result.ok,
    exitCode: result.ok ? null : result.exitCode,
    opens: seen.opens,
    lastStart: seen.starts[seen.starts.length - 1] ?? -1,
    waits: seen.waits.length,
    waitsAreOneSecond: seen.waits.every((ms) => ms === 1000),
    next: block ? sortNextStep(block.nextStep) : null,
    schema: block ? sortSchema(block.schemaLines, dbPath, first) : null,
    // Exact while there is little to say; a long lock may say less than it could.
    notices: notices > 2 && notices <= few ? 'few' : notices,
    problems: block ? block.problems : [],
  };
}

const LOCK = failure('simulated failure', 'SQLITE_BUSY');
const LOCKED: Try = { error: LOCK };
const OPENS: Try = {};
const migrationLost = (message: string) => failure(message, ERROR_CODES.migrationFailed);
const FIRST_LOST = migrationLost('Migration 6 (simulated) failed: schema version changed from v5 to v6');
const LATER_LOST = migrationLost('Migration 7 (simulated) failed: UNIQUE constraint failed: schema_version.version');

describe('B: the database is opened again only for a lock or a schema that moved (Issue #5002)', () => {
  it('[先に赤] B1 a lock, then it opens: one second later', async () => {
    expect(await retry(5, [LOCKED, OPENS])).toEqual(RETRY_ROWS.B1);
  });

  it('[先に赤] B2 a try that starts exactly 60 seconds after the first lock still counts', async () => {
    expect(await retry(5, [...Array.from({ length: 60 }, () => LOCKED), OPENS])).toEqual(RETRY_ROWS.B2);
  });

  it('[先に赤] B3 a lock that stays: no try starts after 60 seconds, and no wait follows the last', async () => {
    expect(await retry(5, [LOCKED])).toEqual(RETRY_ROWS.B3);
  });

  it('[先に赤] B3b a lock that stays, 5 seconds a try: no try starts after 60 seconds', async () => {
    expect(await retry(5, [{ takes: 5000, error: LOCK }])).toEqual(RETRY_ROWS.B3b);
  });

  it('[先に赤] B4 a lock one cause down is a lock', async () => {
    expect(await retry(5, [{ error: failure('outer', undefined, LOCK) }, OPENS])).toEqual(RETRY_ROWS.B4one);
  });

  it('[先に赤] B4 a lock two causes down is a lock', async () => {
    const error = failure('outer', undefined, failure('middle', undefined, LOCK));
    expect(await retry(5, [{ error }, OPENS])).toEqual(RETRY_ROWS.B4two);
  });

  it('[先に赤] B5 SQLITE_BUSY_RECOVERY is a lock', async () => {
    const error = failure('simulated failure', 'SQLITE_BUSY_RECOVERY');
    expect(await retry(5, [{ error }, OPENS])).toEqual(RETRY_ROWS.B5recovery);
  });

  it('[先に赤] B5 SQLITE_BUSY_SNAPSHOT is a lock', async () => {
    const error = failure('simulated failure', 'SQLITE_BUSY_SNAPSHOT');
    expect(await retry(5, [{ error }, OPENS])).toEqual(RETRY_ROWS.B5snapshot);
  });

  it('[先に赤] B5 SQLITE_PROTOCOL is a lock', async () => {
    const error = failure('simulated failure', 'SQLITE_PROTOCOL');
    expect(await retry(5, [{ error }, OPENS])).toEqual(RETRY_ROWS.B5protocol);
  });

  it('[先に赤] B6 the words "database is locked" without a code are not a lock', async () => {
    expect(await retry(5, [{ error: failure('database is locked') }, OPENS])).toEqual(RETRY_ROWS.B6);
  });

  it('[先に赤] B7 SQLITE_BUSYX is not a lock', async () => {
    const error = failure('simulated failure', 'SQLITE_BUSYX');
    expect(await retry(5, [{ error }, OPENS])).toEqual(RETRY_ROWS.B7busyx);
  });

  it('[先に赤] B7 SQLITE_LOCKED is not a lock', async () => {
    const error = failure('simulated failure', 'SQLITE_LOCKED');
    expect(await retry(5, [{ error }, OPENS])).toEqual(RETRY_ROWS.B7locked);
  });

  it('[先に赤] B8 causes in a circle come to an end', async () => {
    const one = new Error('one') as Error & { cause?: unknown };
    const two = new Error('two') as Error & { cause?: unknown };
    one.cause = two;
    two.cause = one;
    expect(await retry(5, [{ error: one }, OPENS])).toEqual(RETRY_ROWS.B8);
  });

  it('[先に赤] B9 another process won the first migration: opened again at once', async () => {
    expect(await retry(5, [{ leaves: 7, error: FIRST_LOST }, OPENS])).toEqual(RETRY_ROWS.B9first);
  });

  it('[先に赤] B9 another process won a later migration: opened again at once', async () => {
    expect(await retry(5, [{ leaves: 7, error: LATER_LOST }, OPENS])).toEqual(RETRY_ROWS.B9later);
  });

  it('[先に赤] B9 another process migrated while the copy was made: opened again at once', async () => {
    const error = failure('Could not back up the database (simulated)', ERROR_CODES.backupChanged);
    expect(await retry(5, [{ leaves: 7, error }, OPENS])).toEqual(RETRY_ROWS.B9copy);
  });

  it('[先に赤] B10 the schema moved twice in a row: opened again both times', async () => {
    const tries = [{ leaves: 6, error: FIRST_LOST }, { leaves: 7, error: LATER_LOST }, OPENS];
    expect(await retry(5, tries)).toEqual(RETRY_ROWS.B10);
  });

  it('[先に赤] B11 the same failure with the schema standing still: not opened again', async () => {
    expect(await retry(5, [{ error: LATER_LOST }, OPENS])).toEqual(RETRY_ROWS.B11);
  });

  it('[先に赤] B12 locks and moves in turn: a move does not wait, and the 60 seconds run from the first lock', async () => {
    const tries = [
      LOCKED,
      { takes: 20_000, leaves: 6, error: FIRST_LOST },
      LOCKED,
      { takes: 20_000, leaves: 7, error: LATER_LOST },
      LOCKED,
    ];
    expect(await retry(5, tries, 2)).toEqual(RETRY_ROWS.B12);
  });

  it('[先に赤] B13 the schema moves after the 60 seconds: still opened again', async () => {
    const tries = [LOCKED, { takes: 100_000, leaves: 6, error: FIRST_LOST }, OPENS];
    expect(await retry(5, tries)).toEqual(RETRY_ROWS.B13);
  });

  it('[先に赤] B14 a version that becomes readable: opened again once, and it opens', async () => {
    expect(await retry(null, [{ leaves: 7, error: LATER_LOST }, OPENS])).toEqual(RETRY_ROWS.B14opens);
  });

  it('[先に赤] B14 a version that becomes readable: opened again only once, and nothing is said of the schema', async () => {
    expect(await retry(null, [{ leaves: 7, error: LATER_LOST }])).toEqual(RETRY_ROWS.B14fails);
  });

  it('[先に赤] B15 a version that stays unknown: not opened again', async () => {
    expect(await retry(null, [{ error: LATER_LOST }, OPENS])).toEqual(RETRY_ROWS.B15);
  });

  it('[先に赤] B16 the other process was newer than this build: opened again once, then update', async () => {
    const newer = failure('This database (simulated) is newer', ERROR_CODES.newerSchema);
    expect(await retry(5, [{ leaves: 9, error: FIRST_LOST }, { error: newer }])).toEqual(RETRY_ROWS.B16);
  });

  it('[先に赤] B17 a real connection holds the write lock: read as a lock, and it opens once released', async () => {
    const observe = async (): Promise<unknown> => {
      const file = path.join(tempDir(), 'cm.db');
      databaseAt(file, 0);
      const holder = connect(file);
      holder.exec('BEGIN IMMEDIATE');
      const seen = await run(startup, {
        getEnv: () => ({ CM_DB_PATH: file }),
        getDb: () => {
          const db = connect(file, { timeout: 20 });
          db.exec('BEGIN IMMEDIATE');
          db.exec('ROLLBACK');
          return db;
        },
        onSleep: () => {
          if (holder.inTransaction) holder.exec('ROLLBACK');
        },
      });
      return retryView(seen, file, 0, 7);
    };
    expect(await observe()).toEqual(RETRY_ROWS.B17);
  });

  /** A WAL database one migration old, two copies of earlier starts, and a held write lock. */
  function lockedOldDatabase(): { file: string; first: number; earlier: string[]; holder: Database.Database } {
    const file = path.join(tempDir(), 'cm.db');
    databaseAt(file, 1);
    edit(file, (db) => db.pragma('journal_mode = WAL'));
    const earlier = leaveCopies(file, migrations.slice(-4, -2).map((migration) => migration.version));
    const holder = connect(file);
    holder.exec('BEGIN IMMEDIATE');
    return { file, first: versionOf(file), earlier, holder };
  }

  it(
    '[先に赤] B18 a real lock and the real parts: waits a second, opens, and takes one copy',
    async () => {
      const observe = async (): Promise<unknown> => {
        const { file, earlier, holder } = lockedOldDatabase();
        let notices = 0;
        let noticedAt = Infinity;
        let nextOpenAt = -Infinity;
        vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
          if (!String(line).startsWith('Opening the database again')) return;
          notices += 1;
          if (notices > 1) return;
          holder.exec('ROLLBACK');
          noticedAt = performance.now();
        });
        // The first line each open prints, before it takes a copy or migrates.
        vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
          if (notices === 0 || nextOpenAt > 0) return;
          if (String(line).startsWith('Current schema version:')) nextOpenAt = performance.now();
        });
        vi.stubEnv('CM_DB_PATH', file);
        const result = await startup.openStartupDatabase(TARGET, { isPortAnswering: async () => false });
        closeOpenTestDatabases();
        holder.close();
        return {
          result,
          notices,
          waited: nextOpenAt - noticedAt >= LEAST_LOCK_WAIT_MS,
          version: versionOf(file) === migrations[migrations.length - 1].version ? 'latest' : 'other',
          copies: copiesAfter(file, earlier),
        };
      };
      expect(await observe()).toEqual(REAL_LOCK_ROW);
    },
    30_000
  );

  it('[先に赤] B19 a real lock that stays, on the real migrations: no copy is added and none is lost', async () => {
    const observe = async (): Promise<unknown> => {
      const { file, first, earlier } = lockedOldDatabase();
      const seen = await run(startup, {
        getEnv: () => ({ CM_DB_PATH: file }),
        getDb: () => {
          const db = connect(file, { timeout: 20 });
          try {
            runMigrations(db, migrations);
          } catch (error) {
            db.close();
            throw error;
          }
          return db;
        },
      });
      return {
        view: retryView(seen, file, first, 7),
        version: versionOf(file) === first ? 'same' : 'changed',
        copies: copiesAfter(file, earlier),
      };
    };
    expect(await observe()).toEqual({ view: RETRY_ROWS.B19, version: 'same', copies: COPIES_ROWS.B19 });
  });
});

// ---------------------------------------------------------------------------
// C: what the database modules throw
// ---------------------------------------------------------------------------

function thrownBy(action: () => unknown): { threw: false; value: unknown } | { threw: true; error: unknown } {
  try {
    return { threw: false, value: action() };
  } catch (error) {
    return { threw: true, error };
  }
}

function errorOf(action: () => unknown): Error & { code?: unknown; cause?: unknown } {
  const outcome = thrownBy(action);
  return outcome.threw && outcome.error instanceof Error ? outcome.error : new Error('nothing was thrown');
}

/** `getCurrentVersion` on `db`: its answer, or the code it threw. */
function currentVersion(db: Database.Database): unknown {
  const outcome = thrownBy(() => getCurrentVersion(db));
  if (!outcome.threw) return { answered: outcome.value };
  return { threw: (outcome.error as { code?: string }).code ?? 'no code' };
}

/** Run one migration that throws `original` on an empty in-memory database. */
function migrationError(original: Error): Error & { code?: unknown; cause?: unknown } {
  const db = connect(':memory:');
  return errorOf(() =>
    runMigrations(db, [
      {
        version: 1,
        name: 'simulated',
        up: () => {
          throw original;
        },
      },
    ])
  );
}

/** Take the copy (v1 -> v2) of a database whose `VACUUM INTO` is `write`. */
function backupError(dir: string, write: (target: string) => void): Error & { code?: unknown; cause?: unknown } {
  const db = {
    name: path.join(dir, 'cm.db'),
    prepare: () => ({ run: (target: string) => write(target) }),
  } as unknown as Database.Database;
  return errorOf(() => createPreMigrationBackup(db, 1, 2));
}

const refuseWith = (error: Error) => (): void => {
  throw error;
};

const notWritten = () => Object.assign(failure('EACCES: permission denied, open', 'EACCES'), { syscall: 'open' });

/** A small database at `version`; `damaged` = its integrity check does not answer ok. */
function smallDatabase(file: string, version: number, damaged = false): void {
  edit(file, (db) => {
    db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY)');
    db.prepare('INSERT INTO schema_version VALUES (?)').run(version);
  });
  if (!damaged) return;
  const handle = fs.openSync(file, 'r+');
  try {
    // The header now counts one free page that does not exist; the version stays readable.
    fs.writeSync(handle, Buffer.from([0, 0, 0, 1]), 0, 4, 36);
  } finally {
    fs.closeSync(handle);
  }
}

/** Take a copy that turns out to be a small database at `version`. */
function backupErrorOfCopy(version: number, damaged: boolean): Error & { code?: unknown } {
  const dir = tempDir();
  const copy = path.join(dir, 'prepared.db');
  smallDatabase(copy, version, damaged);
  return backupError(dir, (target) => fs.copyFileSync(copy, target));
}

describe('C: the database modules say what failed (Issue #5002)', () => {
  it('[対照] C1 getCurrentVersion without the table is 0', () => {
    expect(currentVersion(connect(':memory:'))).toEqual({ answered: 0 });
  });

  it('[先に赤] C2 getCurrentVersion throws on a file that is not a database', () => {
    const file = path.join(tempDir(), 'cm.db');
    fs.writeFileSync(file, 'this is not a database\n'.repeat(200));
    expect(currentVersion(connect(file))).toEqual({ threw: 'SQLITE_NOTADB' });
  });

  it('[先に赤] C2 getCurrentVersion throws on a locked database', () => {
    const file = path.join(tempDir(), 'cm.db');
    smallDatabase(file, 1);
    connect(file).exec('BEGIN EXCLUSIVE');
    expect(currentVersion(connect(file, { timeout: 0 }))).toEqual({ threw: 'SQLITE_BUSY' });
  });

  it('[先に赤] C2 getCurrentVersion throws on a closed connection', () => {
    const db = connect(':memory:');
    db.close();
    expect(currentVersion(db)).toEqual({ threw: 'no code' });
  });

  it('[先に赤] C3 the cause of a failed migration is the original error itself', () => {
    const original = new Error('simulated failure');
    const error = migrationError(original);
    expect({ message: error.message, sameCause: error.cause === original }).toEqual({
      message: MIGRATION_FAILED_TEXT,
      sameCause: true,
    });
  });

  it('[先に赤] C3 the cause of a failed copy is the original error itself', () => {
    const dir = tempDir();
    const original = notWritten();
    const error = backupError(dir, refuseWith(original));
    expect({ message: error.message, sameCause: error.cause === original }).toEqual({
      message: backupNotWrittenText(path.join(dir, 'db-backups')),
      sameCause: true,
    });
  });

  /** Migrate a database one version newer than this build. */
  function newerSchemaError(): { error: Error & { code?: unknown }; found: number } {
    const db = connect(':memory:');
    const found = migrations[migrations.length - 1].version + 1;
    db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER)');
    db.prepare('INSERT INTO schema_version VALUES (?, ?, ?)').run(found, 'newer', 0);
    return { error: errorOf(() => runMigrations(db, migrations)), found };
  }

  it('[先に赤] C4 the code of a newer database', () => {
    expect(newerSchemaError().error.code).toBe(ERROR_CODES.newerSchema);
  });

  it('[先に赤] C4 the code of a failed migration', () => {
    expect(migrationError(new Error('simulated failure')).code).toBe(ERROR_CODES.migrationFailed);
  });

  it('[先に赤] C4 the code of a copy that cannot be written', () => {
    expect(backupError(tempDir(), refuseWith(notWritten())).code).toBe(ERROR_CODES.backupFailed);
  });

  it('[先に赤] C4 the code of a copy that fails its check', () => {
    expect(backupErrorOfCopy(1, true).code).toBe(ERROR_CODES.backupDamaged);
  });

  it('[先に赤] C4 the code of a copy at another version', () => {
    expect(backupErrorOfCopy(2, false).code).toBe(ERROR_CODES.backupChanged);
  });

  it('[対照] C5 the text of a newer database', () => {
    const { error, found } = newerSchemaError();
    expect(error.message).toBe(newerSchemaText(found, found - 1));
  });

  it('[対照] C5 the text of a failed migration', () => {
    expect(migrationError(new Error('simulated failure')).message).toBe(MIGRATION_FAILED_TEXT);
  });

  it('[対照] C5 the text of a copy that cannot be written, with the way to start without it', () => {
    const dir = tempDir();
    expect(backupError(dir, refuseWith(notWritten())).message).toBe(backupNotWrittenText(path.join(dir, 'db-backups')));
  });

  /** Whether a failed copy's text starts as one and carries `reason`. */
  function copyFailure(error: Error, reason: string): unknown {
    return {
      copyFailed: error.message.startsWith('Could not back up the database before migrating it'),
      saysReason: error.message.includes(reason),
    };
  }

  it('[対照] C5 the text of a copy that fails its check names the check', () => {
    expect(copyFailure(backupErrorOfCopy(1, true), 'integrity_check returned')).toEqual({
      copyFailed: true,
      saysReason: true,
    });
  });

  it('[対照] C5 the text of a copy at another version names both versions', () => {
    expect(copyFailure(backupErrorOfCopy(2, false), 'copy is at schema v2, expected v1')).toEqual({
      copyFailed: true,
      saysReason: true,
    });
  });

  /** Whether a failed copy offers to start without it, beside the start of its text. */
  function skipOffer(error: Error): unknown {
    return {
      copyFailed: error.message.startsWith('Could not back up the database before migrating it'),
      offersSkip: error.message.includes(SKIP_VARIABLE),
    };
  }
  const NO_SKIP = { copyFailed: true, offersSkip: false };

  it('[先に赤] C6 a copy that fails its check does not offer to start without it', () => {
    expect(skipOffer(backupErrorOfCopy(1, true))).toEqual(NO_SKIP);
  });

  it('[先に赤] C6 a damaged database does not offer to start without the copy', () => {
    const error = failure('database disk image is malformed', 'SQLITE_CORRUPT');
    expect(skipOffer(backupError(tempDir(), refuseWith(error)))).toEqual(NO_SKIP);
  });

  it('[先に赤] C6 a locked database does not offer to start without the copy', () => {
    const error = failure('database is locked', 'SQLITE_BUSY');
    expect(skipOffer(backupError(tempDir(), refuseWith(error)))).toEqual(NO_SKIP);
  });

  /** Open a database whose `journal_mode` fails, and whose close may fail too. */
  function openWithFailingJournal(closeFails: boolean): unknown {
    vi.stubEnv('CM_DB_PATH', path.join(tempDir(), 'cm.db'));
    const original = failure('journal_mode failed', 'SQLITE_IOERR');
    let closed = 0;
    h.open = () => ({
      pragma: (text: string) => {
        if (/journal_mode/.test(text)) throw original;
        return [];
      },
      close: () => {
        closed += 1;
        if (closeFails) throw new Error('close failed');
      },
    });
    const outcome = thrownBy(() => getDbInstance());
    return { closed, error: outcome.threw && outcome.error === original ? 'the original' : 'another' };
  }

  it('[先に赤] C7 a failing journal_mode closes the connection and passes its error on', () => {
    expect(openWithFailingJournal(false)).toEqual({ closed: 1, error: 'the original' });
  });

  it('[先に赤] C7 a close that fails as well does not hide the error of journal_mode', () => {
    expect(openWithFailingJournal(true)).toEqual({ closed: 1, error: 'the original' });
  });
});

/** Every connection used from here on; undone after the test. */
function trackConnections(): Set<{ open: boolean }> {
  const used = new Set<{ open: boolean }>();
  const prototype = Database.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ['prepare', 'pragma', 'exec']) {
    const previous = prototype[name];
    prototype[name] = function tracked(this: { open: boolean }, ...args: unknown[]): unknown {
      used.add(this);
      return Reflect.apply(previous, this, args);
    };
    cleanups.push(() => {
      prototype[name] = previous;
    });
  }
  return used;
}

/** Files and folders under `dir`, without the two WAL companions SQLite may leave. */
function entriesOf(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((name) => !/-(wal|shm)$/.test(name)).sort();
}

describe('C: reading the schema version changes nothing (Issue #5002)', () => {
  /** Read the version at `file` and look at what that left behind. */
  function read(dir: string, file: string): unknown {
    const before = entriesOf(dir);
    const sha = fs.existsSync(file) ? shaOf(file) : null;
    const used = trackConnections();
    const version = startup.readSchemaVersion(file);
    return {
      version: version ?? 'unknown',
      created: entriesOf(dir).filter((name) => !before.includes(name)),
      bytes: (fs.existsSync(file) ? shaOf(file) : null) === sha ? 'same' : 'changed',
      leftOpen: [...used].filter((db) => db.open).length,
    };
  }
  const readAs = (version: number | 'unknown') => ({ version, created: [], bytes: 'same', leftOpen: 0 });

  it('[先に赤] C8 no folder: 0, and no folder is made', () => {
    const dir = tempDir();
    expect(read(dir, path.join(dir, 'none', 'cm.db'))).toEqual(readAs(0));
  });

  it('[先に赤] C8 no file: 0, and no file is made', () => {
    const dir = tempDir();
    expect(read(dir, path.join(dir, 'cm.db'))).toEqual(readAs(0));
  });

  it('[先に赤] C8 no schema_version table: 0', () => {
    const dir = tempDir();
    const file = path.join(dir, 'cm.db');
    edit(file, (db) => db.exec('CREATE TABLE other_5002 (n INTEGER)'));
    expect(read(dir, file)).toEqual(readAs(0));
  });

  it('[先に赤] C8 a file that is not a database: unknown, not 0', () => {
    const dir = tempDir();
    const file = path.join(dir, 'cm.db');
    fs.writeFileSync(file, 'this is not a database\n'.repeat(200));
    expect(read(dir, file)).toEqual(readAs('unknown'));
  });

  it('[先に赤] C8b a WAL database that was closed properly', () => {
    const dir = tempDir();
    const file = path.join(dir, 'cm.db');
    edit(file, (db) => db.pragma('journal_mode = WAL'));
    smallDatabase(file, 2);
    expect(read(dir, file)).toEqual(readAs(2));
  });

  /** A WAL database at 1 whose version 2 stands only in `-wal`; the writer stays open. */
  function walOnly(file: string): void {
    const writer = connect(file);
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY); INSERT INTO schema_version VALUES (1)');
    writer.pragma('wal_checkpoint(TRUNCATE)');
    writer.exec('INSERT INTO schema_version VALUES (2)');
  }

  it('[先に赤] C8c a version that stands only in the -wal of an open writer', () => {
    const dir = tempDir();
    const file = path.join(dir, 'cm.db');
    walOnly(file);
    expect(read(dir, file)).toEqual(readAs(2));
  });

  it('[先に赤] C8d a version that stands only in the -wal a crashed server left', () => {
    const dir = tempDir();
    const running = path.join(dir, 'running.db');
    walOnly(running);
    const left = path.join(dir, 'left');
    fs.mkdirSync(left);
    const file = path.join(left, 'cm.db');
    fs.copyFileSync(running, file);
    fs.copyFileSync(`${running}-wal`, `${file}-wal`);
    expect(read(left, file)).toEqual(readAs(2));
  });

  it('[先に赤] C9 a path outside the test databases is refused, not read as unknown', () => {
    const observe = (): unknown => {
      const used = trackConnections();
      const outcome = thrownBy(() => startup.readSchemaVersion('/nonexistent-5002/cm.db'));
      return {
        refused: outcome.threw && /Refusing to open database/.test(String(outcome.error)),
        opened: used.size,
      };
    };
    expect(observe()).toEqual({ refused: true, opened: 0 });
  });
});

// ---------------------------------------------------------------------------
// D: the look at the port
// ---------------------------------------------------------------------------

/** How long the look waits for an answer. */
const LOOK_MS = 1000;
/** Longer than the look, so its timer is due before the answer can be read. */
const HOLD_MS = 1200;

/** A listener on a port the system picks, never a fenced one; closed after the test. */
async function listenSomewhere(): Promise<{ port: number; server: net.Server }> {
  const accepted: net.Socket[] = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    accepted.push(socket);
  });
  cleanups.push(() => {
    for (const socket of accepted) socket.destroy();
    if (server.listening) server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;
  // The refused one stays open until the test ends, so the next one differs.
  return startupFencePorts().includes(port) ? listenSomewhere() : { port, server };
}

/** A port that was open a moment ago and is closed now. */
async function closedPort(): Promise<number> {
  const { port, server } = await listenSomewhere();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

/** Hand each connect to `port` to `instead` until the test ends; other ports pass through. */
function replaceConnectTo(
  port: number,
  instead: (socket: net.Socket, real: () => net.Socket, target: ConnectTarget) => net.Socket
): void {
  cleanups.push(
    replaceSocketConnect(
      (previous) =>
        function replaced(this: net.Socket, ...args: unknown[]): net.Socket {
          const real = (): net.Socket => Reflect.apply(previous, this, args) as net.Socket;
          const target = connectTargetOf(args);
          if (target === null || target.port !== port) return real();
          cleanups.push(() => {
            this.destroy();
          });
          return instead(this, real, target);
        }
    )
  );
}

/** Keep this thread busy, as loading modules does; how long it really took. */
function holdThread(): number {
  const start = performance.now();
  let held = 0;
  while (held < HOLD_MS) held = performance.now() - start;
  return held;
}

/** Hold the thread right after each connect to `port`; the list says for how long. */
function holdAfterConnect(port: number, connects: 'really' | 'never'): number[] {
  const holds: number[] = [];
  replaceConnectTo(port, (socket, real) => {
    if (connects === 'really') real();
    holds.push(holdThread());
    return socket;
  });
  return holds;
}

/** One hold, and it outlasted the look. */
const heldOnce = (holds: number[]): boolean => holds.length === 1 && holds[0] > LOOK_MS;

describe('D: the look at the port (Issue #5002)', () => {
  it('[先に赤] D13 a listener is seen although the thread is held right after the connect', async () => {
    const { port } = await listenSomewhere();
    const holds = holdAfterConnect(port, 'really');
    const answering = await startup.isPortAnswering('127.0.0.1', port);
    expect({ answering, held: heldOnce(holds) }).toEqual({ answering: true, held: true });
  });

  it('[先に赤] D13b the same through the whole step: exit 1, and the database is not touched', async () => {
    const { port } = await listenSomewhere();
    const holds = holdAfterConnect(port, 'really');
    const file = path.join(tempDir(), 'cm.db');
    vi.stubEnv('CM_DB_PATH', file);
    let opens = 0;
    const result = await startup.openStartupDatabase(
      { host: '127.0.0.1', port },
      {
        getDb: () => {
          opens += 1;
          return {};
        },
      }
    );
    expect({ result, opens, file: fs.existsSync(file), held: heldOnce(holds) }).toEqual({
      result: { ok: false, exitCode: 1, message: `Port ${port} is already in use` },
      opens: 0,
      file: false,
      held: true,
    });
  });

  it('[先に赤] D13c a listener is seen although the connect really starts only after the thread was held', async () => {
    const { port } = await listenSomewhere();
    const holds: number[] = [];
    let realConnects = 0;
    replaceConnectTo(port, (socket, real) => {
      holds.push(holdThread());
      const timer = setTimeout(() => {
        // A look that has given up already must not leave a connection behind.
        if (socket.destroyed) return;
        realConnects += 1;
        real();
      }, 50);
      cleanups.push(() => clearTimeout(timer));
      return socket;
    });
    const answering = await startup.isPortAnswering('127.0.0.1', port);
    expect({ answering, held: heldOnce(holds), realConnects }).toEqual({
      answering: true,
      held: true,
      realConnects: 1,
    });
  });

  it('[対照] D14 a closed port is not in use, with the thread held in the same way', async () => {
    const port = await closedPort();
    const holds = holdAfterConnect(port, 'really');
    const answering = await startup.isPortAnswering('127.0.0.1', port);
    expect({ answering, held: heldOnce(holds) }).toEqual({ answering: false, held: true });
  });

  it('[対照] D15 no answer at all: waits about a second, then not in use', async () => {
    let connects = 0;
    replaceConnectTo(TARGET.port, (socket) => {
      connects += 1;
      return socket;
    });
    const start = performance.now();
    const answering = await startup.isPortAnswering(TARGET.host, TARGET.port);
    // No upper limit: a busy machine would break it.
    const waited = performance.now() - start >= 950;
    expect({ answering, connects, waited }).toEqual({ answering: false, connects: 1, waited: true });
  });

  it('[対照] D15b no answer at all, with the thread held: the look still ends, not in use', async () => {
    const holds = holdAfterConnect(TARGET.port, 'never');
    const answering = await startup.isPortAnswering(TARGET.host, TARGET.port);
    expect({ answering, held: heldOnce(holds) }).toEqual({ answering: false, held: true });
  });

  it('[先に赤] D16 a slow name lookup does not use up the time of the look', async () => {
    const { port } = await listenSomewhere();
    const lookup = vi.spyOn(dns.promises, 'lookup').mockImplementation((async () => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, HOLD_MS);
        cleanups.push(() => clearTimeout(timer));
      });
      return { address: '127.0.0.1', family: 4 };
    }) as unknown as typeof dns.promises.lookup);
    const answering = await startup.isPortAnswering('localhost', port);
    expect({ answering, lookups: lookup.mock.calls.length }).toEqual({ answering: true, lookups: 1 });
  });

  it('[先に赤] D17 a connection that is reset while it is made: in use', async () => {
    let connects = 0;
    replaceConnectTo(TARGET.port, (socket, _real, target) => {
      connects += 1;
      return failConnect(socket, 'ECONNRESET', target);
    });
    const answering = await startup.isPortAnswering(TARGET.host, TARGET.port);
    expect({ answering, connects }).toEqual({ answering: true, connects: 1 });
  });

  it('[対照] D18 an error after the connection is made: in use, and the error is not left uncaught', async () => {
    const { port } = await listenSomewhere();
    let uncaught = 0;
    const count = (): void => {
      uncaught += 1;
    };
    process.on('uncaughtException', count);
    cleanups.push(() => {
      process.off('uncaughtException', count);
    });
    let errors = 0;
    replaceConnectTo(port, (socket, real) => {
      // Runs after the listener of the look, which was added before the connect.
      socket.once('connect', () => {
        errors += 1;
        socket.emit('error', failure('simulated late failure', 'ECONNRESET'));
      });
      return real();
    });
    const answering = await startup.isPortAnswering('127.0.0.1', port);
    // One more turn, so that an uncaught error has been reported by now.
    await new Promise<void>((resolve) => {
      setImmediate(() => resolve());
    });
    expect({ answering, errors, uncaught }).toEqual({ answering: true, errors: 1, uncaught: 0 });
  });
});

// ---------------------------------------------------------------------------
// E: the fences and the texts
// ---------------------------------------------------------------------------

const CONNECT_FORMS: Record<string, (port: number) => net.Socket> = {
  'an options object': (port) => new net.Socket().connect({ port, host: '127.0.0.1' }),
  'port and host': (port) => new net.Socket().connect(port, '127.0.0.1'),
  createConnection: (port) => net.createConnection({ port, host: '127.0.0.1' }),
};

/** Connect through a fence of its own; below it a recorder stands for the real connect. */
async function throughFence(form: string, port: number, ports: readonly number[]): Promise<unknown> {
  let reachedReal = 0;
  const restoreReal = replaceSocketConnect(
    () =>
      function recorder(this: net.Socket) {
        reachedReal += 1;
        return this;
      }
  );
  const fence = installConnectFence(ports);
  try {
    const socket = CONNECT_FORMS[form](port);
    const code = await new Promise<string>((resolve) => {
      socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'no code'));
      setTimeout(() => resolve('no error'), 100);
    });
    socket.destroy();
    return { code, recorded: fence.refused.map((target) => target.port), reachedReal };
  } finally {
    fence.restore();
    restoreReal();
  }
}

describe('E: the fences of these tests (Issue #5002)', () => {
  // The port a suite was started with, kept by a fence of its own target.
  const KEPT_PORT = 51954;
  const ports = startupFencePorts(installRealServerFence({ CM_PORT: String(KEPT_PORT) }, [], () => '', {}));

  for (const port of [3000, 60301, KEPT_PORT]) {
    for (const form of Object.keys(CONNECT_FORMS)) {
      it(`[対照] E1 a connect to ${port} (${form}) is refused before the real connect, and recorded`, async () => {
        expect(await throughFence(form, port, ports)).toEqual({
          code: 'ECONNREFUSED',
          recorded: [port],
          reachedReal: 0,
        });
      });
    }
  }

  it('[対照] E1 the ports kept from the start of this worker are fenced', () => {
    const kept = installRealServerFence(process.env);
    expect(kept.filter((port) => !startupFencePorts().includes(port))).toEqual([]);
  });

  for (const form of Object.keys(CONNECT_FORMS)) {
    it(`[対照] E2 a connect to another port (${form}) goes through, and nothing is recorded`, async () => {
      expect(await throughFence(form, 51955, ports)).toEqual({ code: 'no error', recorded: [], reachedReal: 1 });
    });
  }

  /** Whether a file that boots server.ts puts the fences up and compares them. */
  function usesFences(file: string): unknown {
    const text = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
    return {
      installs: /\binstallStartupFences\(\)/.test(text),
      compares: /afterEach\([\s\S]*\bexpectStartupFencesClean\(/.test(text),
    };
  }
  const FENCED = { installs: true, compares: true };

  it('[対照] E3 server-startup-db-5002 compares the fences after every test', () => {
    expect(usesFences('tests/integration/server-startup-db-5002.test.ts')).toEqual(FENCED);
  });

  it('[先に赤] E3 server-shutdown-remote-ingress-2489 compares the fences after every test', () => {
    expect(usesFences('tests/integration/server-shutdown-remote-ingress-2489.test.ts')).toEqual(FENCED);
  });

  it('[先に赤] E3 startup-ghost-repository-reclaim-2165 compares the fences after every test', () => {
    expect(usesFences('tests/unit/lib/startup-ghost-repository-reclaim-2165.test.ts')).toEqual(FENCED);
  });

  it('[先に赤] E3 startup-excluded-repository-purge compares the fences after every test', () => {
    expect(usesFences('tests/unit/lib/startup-excluded-repository-purge.test.ts')).toEqual(FENCED);
  });

  it('[対照] E6 another tmux placed first on PATH is not taken for the fake', () => {
    const dir = path.join(fences.root, 'another');
    fs.mkdirSync(dir);
    const another = path.join(dir, 'tmux');
    fs.writeFileSync(another, 'another fake\n', { mode: 0o755 });
    const before = fences.report().tmuxIsFake;
    const saved = process.env.PATH;
    try {
      process.env.PATH = [dir, saved].join(path.delimiter);
      expect({ before, resolved: resolveOnPath('tmux'), during: fences.report().tmuxIsFake }).toEqual({
        before: true,
        resolved: another,
        during: false,
      });
    } finally {
      process.env.PATH = saved;
    }
  });

  /** Start a process through a fence of its own; below it a recorder starts nothing. */
  function startThroughFence(file: string, args: string[]): unknown {
    let started = 0;
    const restoreReal = replaceChildSpawn(
      () =>
        function recorder() {
          started += 1;
          return 0;
        }
    );
    const fence = installCleanupFence();
    try {
      const outcome = thrownBy(() => spawn(file, args));
      return { refused: outcome.threw, recorded: fence.processLists.length, started };
    } finally {
      fence.restore();
      restoreReal();
    }
  }

  it('[対照] E7 the listing of every process is refused before it starts, and recorded', () => {
    expect(startThroughFence('ps', ['-eo', 'pid,ppid,command'])).toEqual({ refused: true, recorded: 1, started: 0 });
  });

  it('[対照] E7 another ps goes through, and nothing is recorded', () => {
    expect(startThroughFence('ps', ['-o', 'tpgid=', '-p', '1'])).toEqual({ refused: false, recorded: 0, started: 1 });
  });

  /** Signal a process this test did not start; a recorder stands for the real call. */
  function signalThroughFence(signal: string | number): unknown {
    const real = process.kill;
    let sent = 0;
    process.kill = (() => {
      sent += 1;
      return true;
    }) as typeof process.kill;
    const fence = installCleanupFence();
    try {
      const outcome = thrownBy(() => process.kill(424242, signal));
      return { refused: outcome.threw, recorded: fence.signals, sent };
    } finally {
      fence.restore();
      process.kill = real;
    }
  }

  it('[対照] E8 a signal to a process the test did not start is refused unsent, and recorded', () => {
    expect(signalThroughFence('SIGTERM')).toEqual({
      refused: true,
      recorded: [{ pid: 424242, signal: 'SIGTERM' }],
      sent: 0,
    });
  });

  it('[対照] E8 signal 0 goes through, and nothing is recorded', () => {
    expect(signalThroughFence(0)).toEqual({ refused: false, recorded: [], sent: 1 });
  });

  it('[対照] E8 a signal to a child the test started goes through, and nothing is recorded', () => {
    const childPid = 424243;
    const sent: unknown[] = [];
    let started = 0;
    // Recorders stand for the real start and the real signal: no child exists.
    const restoreReal = replaceChildSpawn(
      () =>
        function recorder(this: unknown) {
          started += 1;
          (this as { pid?: number }).pid = childPid;
          return 0;
        }
    );
    const realKill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      sent.push({ pid, signal });
      return true;
    }) as typeof process.kill;
    const fence = installCleanupFence();
    try {
      spawn('child-5002', []);
      const outcome = thrownBy(() => process.kill(childPid, 'SIGTERM'));
      expect({ started, refused: outcome.threw, recorded: fence.signals, sent }).toEqual({
        started: 1,
        refused: false,
        recorded: [],
        sent: [{ pid: childPid, signal: 'SIGTERM' }],
      });
    } finally {
      fence.restore();
      process.kill = realKill;
      restoreReal();
    }
  });

  /** Whether the comparison made after every test accepts this file's report with `records` in it. */
  function comparisonAccepts(records: Partial<ReturnType<StartupFences['report']>>): boolean {
    const report = { ...fences.report(), ...records };
    return !thrownBy(() => expectStartupFencesClean({ ...fences, report: () => report })).threw;
  }
  const ONE_RECORD_FAILS = { acceptedBefore: true, records: 1, reachedReal: 0, acceptedAfter: false };

  it('[対照] E9 one refused connect makes the comparison after a test fail', async () => {
    let reachedReal = 0;
    const restoreReal = replaceSocketConnect(
      () =>
        function recorder(this: net.Socket) {
          reachedReal += 1;
          return this;
        }
    );
    const fence = installConnectFence(ports);
    try {
      const acceptedBefore = comparisonAccepts({ connects: [...fence.refused] });
      const socket = new net.Socket();
      const closed = new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
      });
      socket.on('error', () => {});
      socket.connect({ port: 3000, host: '127.0.0.1' });
      // Ends the socket in case the fence let it through.
      setTimeout(() => socket.destroy(), 100);
      await closed;
      expect({
        acceptedBefore,
        records: fence.refused.length,
        reachedReal,
        acceptedAfter: comparisonAccepts({ connects: [...fence.refused] }),
      }).toEqual(ONE_RECORD_FAILS);
    } finally {
      fence.restore();
      restoreReal();
    }
  });

  it('[対照] E9 one refused listing of every process makes the comparison after a test fail', () => {
    let reachedReal = 0;
    const restoreReal = replaceChildSpawn(
      () =>
        function recorder() {
          reachedReal += 1;
          return 0;
        }
    );
    const fence = installCleanupFence();
    try {
      const acceptedBefore = comparisonAccepts({ processLists: [...fence.processLists] });
      thrownBy(() => spawn('ps', ['-eo', 'pid,ppid,command']));
      expect({
        acceptedBefore,
        records: fence.processLists.length,
        reachedReal,
        acceptedAfter: comparisonAccepts({ processLists: [...fence.processLists] }),
      }).toEqual(ONE_RECORD_FAILS);
    } finally {
      fence.restore();
      restoreReal();
    }
  });

  it('[対照] E9 one refused signal makes the comparison after a test fail', () => {
    let reachedReal = 0;
    const realKill = process.kill;
    process.kill = (() => {
      reachedReal += 1;
      return true;
    }) as typeof process.kill;
    const fence = installCleanupFence();
    try {
      const acceptedBefore = comparisonAccepts({ signals: [...fence.signals] });
      thrownBy(() => process.kill(424242, 'SIGTERM'));
      expect({
        acceptedBefore,
        records: fence.signals.length,
        reachedReal,
        acceptedAfter: comparisonAccepts({ signals: [...fence.signals] }),
      }).toEqual(ONE_RECORD_FAILS);
    } finally {
      fence.restore();
      process.kill = realKill;
    }
  });

  it('[対照] E9 server-startup-db-5002 mocks resource-cleanup without importOriginal', () => {
    const text = fs.readFileSync(
      path.join(process.cwd(), 'tests/integration/server-startup-db-5002.test.ts'),
      'utf8'
    );
    const mocks = text.match(/^vi\.mock\('@\/lib\/resource-cleanup',[\s\S]*?^\}\)\);$/gm) ?? [];
    expect({
      mocks: mocks.length,
      usesOriginal: mocks.some((mock) => mock.includes('importOriginal')),
    }).toEqual({ mocks: 1, usesOriginal: false });
  });
});

describe('E: server.ts and the documents (Issue #5002)', () => {
  const readText = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
  const serverCode = () =>
    readText('server.ts')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');

  it('[対照] E4 server.ts does not import startup-db statically', () => {
    expect(serverCode().match(/(^|\n)\s*(import|export)\s[^;]*?startup-db['"]/g) ?? []).toEqual([]);
  });

  it('[先に赤] E4 server.ts loads startup-db dynamically and calls it, each in one place', () => {
    const code = serverCode();
    expect({
      loads: (code.match(/\bimport\(\s*['"]\.\/src\/lib\/server\/startup-db['"]\s*\)/g) ?? []).length,
      calls: (code.match(/\bopenStartupDatabase\(/g) ?? []).length,
    }).toEqual({ loads: 1, calls: 1 });
  });

  it('[先に赤] E5 the Japanese troubleshooting no longer says the server stays up', () => {
    expect(readText('docs/user-guide/troubleshooting.md').match(/起動したまま/g) ?? []).toEqual([]);
  });

  it('[先に赤] E5 the English troubleshooting no longer says the server stays up', () => {
    expect(readText('docs/en/user-guide/troubleshooting.md').match(/stays up/g) ?? []).toEqual([]);
  });

  /** Whether the paragraph naming both settings for exit code 78 also says `untested`. */
  function saysUntested(file: string, untested: RegExp): boolean {
    return readText(file)
      .split(/\n\s*\n/)
      .some(
        (paragraph) =>
          paragraph.includes('RestartPreventExitStatus=78') &&
          paragraph.includes('--stop-exit-codes 78') &&
          untested.test(paragraph)
      );
  }

  it('[先に赤] E5 the Japanese deployment guide says the settings for 78 are untested, in the same paragraph', () => {
    expect(saysUntested('docs/DEPLOYMENT.md', /確かめていない|確かめていません/)).toBe(true);
  });

  it('[先に赤] E5 the English deployment guide says the settings for 78 are untested, in the same paragraph', () => {
    expect(saysUntested('docs/en/DEPLOYMENT.md', /\bnot (been )?(tested|verified|checked)\b/i)).toBe(true);
  });
});
