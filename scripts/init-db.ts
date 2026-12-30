#!/usr/bin/env tsx
/**
 * Database initialization script
 * Creates db.sqlite with the required schema
 *
 * Issue #5002: it writes only to a new database and to one at this build's
 * schema. A newer one is refused as the server refuses it, and one with
 * migrations to run is left to the server, which takes a copy first.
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

/** Read-only: whether the server has migrations to run on it, and so a copy to take. */
function isLeftToServer(): boolean {
  if (!fs.existsSync(dbPath)) return false;
  const existing = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const version = getCurrentVersion(existing);
    // Throws the server's own error for a newer schema, before it writes.
    if (version > CURRENT_SCHEMA_VERSION) runMigrations(existing, []);
    return version < CURRENT_SCHEMA_VERSION && needsPreMigrationBackup(existing, version);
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
    console.log('The database already exists. The server updates it when it starts, after taking a copy.');
    return;
  }
  const db = new Database(dbPath);
  try {
    initDatabase(db);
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
    process.exitCode = result.exitCode;
  }
}

void main();
