#!/usr/bin/env tsx
/**
 * Database initialization script
 * Creates db.sqlite with the required schema
 *
 * Issue #5002: it writes only to a new database and to one at this build's
 * schema. A newer one is refused as the server refuses it, and one with
 * migrations to run is left to the server, which copies it before it migrates.
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { initDatabase } from '../src/lib/db';
import { needsPreMigrationBackup } from '../src/lib/db/migrations/pre-migration-backup';
import { CURRENT_SCHEMA_VERSION, getCurrentVersion, runMigrations } from '../src/lib/db/migrations/runner';
import { openStartupDatabase } from '../src/lib/server/startup-db';

// Respect CM_DB_PATH so `db:init` (incl. build-and-start) prepares the same
// database the server uses; fall back to ./db.sqlite for local/dev defaults.
const dbPath = process.env.CM_DB_PATH || path.join(process.cwd(), 'db.sqlite');

const LEFT_TO_SERVER =
  'The database already exists, so nothing was changed here. The server updates it when it starts, if it needs to.';

/** Only a checkout has this script, and `commandmate update` does not update one. */
const UPDATE_CHECKOUT =
  'In a git checkout, update the checkout instead: git pull && npm install, then run this again.';

let isNewerSchema = false;

/**
 * Whether the server has migrations to run on it, and so a copy to take.
 *
 * @throws The server's own error for a newer schema, before it writes
 */
function hasMigrationsToRun(db: Database.Database): boolean {
  const version = getCurrentVersion(db);
  if (version > CURRENT_SCHEMA_VERSION) {
    isNewerSchema = true;
    runMigrations(db, []);
  }
  return version < CURRENT_SCHEMA_VERSION && needsPreMigrationBackup(db, version);
}

/** The first look, read-only: a database that is not for this script stays as it is. */
function isLeftToServer(): boolean {
  if (!fs.existsSync(dbPath)) return false;
  const existing = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return hasMigrationsToRun(existing);
  } catch (error) {
    // An interrupted write: only a connection that can write may undo it, and the server's does.
    if ((error as { code?: unknown }).code === 'SQLITE_READONLY_ROLLBACK') return true;
    throw error;
  } finally {
    existing.close();
  }
}

function listNames(db: Database.Database, type: 'table' | 'index'): void {
  const rows = db
    .prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name')
    .all(type) as Array<{ name: string }>;
  rows.forEach((row) => console.log(`  - ${row.name}`));
}

function initialize(): void {
  if (isLeftToServer()) {
    console.log(LEFT_TO_SERVER);
    return;
  }
  const db = new Database(dbPath);
  try {
    // Looked at again under the write lock: another process may have moved the
    // schema since. In one transaction, so a failure part way leaves nothing.
    const left = db.transaction(() => {
      if (hasMigrationsToRun(db)) return true;
      initDatabase(db);
      return false;
    }).immediate();
    if (left) {
      console.log(LEFT_TO_SERVER);
      return;
    }
    console.log('✅ Database initialized successfully');
    console.log('\nCreated tables:');
    listNames(db, 'table');
    console.log('\nCreated indexes:');
    listNames(db, 'index');
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  console.log('Initializing database...');
  console.log(`Database path: ${dbPath}`);
  // The server's own step, so a failure is told in the same words with the same
  // exit code, and a lock is waited for as long. No port is opened here.
  const result = await openStartupDatabase(
    { host: '127.0.0.1', port: 0 },
    { getEnv: () => ({ CM_DB_PATH: dbPath }), isPortAnswering: async () => false, getDb: initialize }
  );
  if (!result.ok) {
    console.error(result.message);
    if (isNewerSchema) console.error(UPDATE_CHECKOUT);
    process.exitCode = result.exitCode;
  }
}

void main();
