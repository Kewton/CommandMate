/** Migration runner: schema versioning, execution, rollback, and validation logic. */

import Database from 'better-sqlite3';
import path from 'path';
import {
  createPreMigrationBackup,
  isMigrationBackupSkipped,
  needsPreMigrationBackup,
  recordLastCompleteVersion,
  SKIP_MIGRATION_BACKUP_ENV,
} from './pre-migration-backup';

/**
 * Migration definition
 */
export interface Migration {
  /** Migration version number (sequential) */
  version: number;

  /** Migration name/description */
  name: string;

  /** Forward migration function */
  up: (db: Database.Database) => void;

  /** Backward migration function (optional, for rollback) */
  down?: (db: Database.Database) => void;
}

/**
 * Current schema version
 * Increment this when adding new migrations
 */
export const CURRENT_SCHEMA_VERSION = 75;

/** `code` of the error for a database written by a newer build (Issue #5002). */
export const NEWER_SCHEMA_CODE = 'CM_DB_NEWER_SCHEMA';

/** `code` of the error for a migration that failed; its `cause` is the original error (Issue #5002). */
export const MIGRATION_FAILED_CODE = 'CM_DB_MIGRATION_FAILED';

/**
 * Get current schema version from database
 *
 * @returns The version, or 0 when the `schema_version` table does not exist yet
 * @throws The SQLite error when the database cannot be read (Issue #5002): a
 *   locked or damaged database is not one at version 0
 */
export function getCurrentVersion(db: Database.Database): number {
  const table = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'"
  ).get();
  if (!table) return 0;

  const result = db.prepare(
    'SELECT MAX(version) as version FROM schema_version'
  ).get() as { version: number | null } | undefined;

  return result?.version ?? 0;
}

/**
 * Initialize schema_version table
 */
export function initSchemaVersionTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
}

/**
 * Run all pending migrations
 *
 * @param db - Database instance
 * @param migrations - Array of migration definitions
 * @throws Error if migration fails
 */
export function runMigrations(db: Database.Database, migrations: Migration[]): void {
  // Initialize schema_version table
  initSchemaVersionTable(db);

  // Get current version
  const currentVersion = getCurrentVersion(db);

  console.log(`Current schema version: ${currentVersion}`);

  // Issue #1353: refuse a database written by a newer build.
  // Migrations only move forward, so this build has no definition for the
  // schema it is looking at: queries still written against renamed/dropped
  // columns would fail at runtime, long after startup reported success.
  // The check sits after the version read but before any migration writes.
  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    throw Object.assign(
      new Error(
        `This database (schema v${currentVersion}) was created by a newer version of CommandMate ` +
        `(this build supports up to v${CURRENT_SCHEMA_VERSION}). ` +
        `Please update: commandmate update`
      ),
      { code: NEWER_SCHEMA_CODE }
    );
  }

  // Find pending migrations
  const pendingMigrations = migrations.filter(
    migration => migration.version > currentVersion
  );

  if (pendingMigrations.length === 0) {
    console.log('Schema is up to date');
    return;
  }

  console.log(`Found ${pendingMigrations.length} pending migration(s)`);

  // Issue #3985: a restore point before the first migration. An older build
  // refuses the migrated schema (#1353 above), so rolling back the executable
  // needs this copy. Failing to take it stops startup before any migration.
  const targetVersion = pendingMigrations[pendingMigrations.length - 1].version;
  if (needsPreMigrationBackup(db, currentVersion)) {
    if (isMigrationBackupSkipped()) {
      console.warn(`${SKIP_MIGRATION_BACKUP_ENV}=1: migrating without a pre-migration backup`);
    } else {
      // Issue #5002: meet another process's write lock before the copy is made.
      // VACUUM INTO succeeds under that lock and the migration does not, so each
      // new try at a locked database would add a copy and push out older ones.
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
      const backup = createPreMigrationBackup(db, currentVersion, targetVersion);
      console.log(`Pre-migration backup: ${backup.path}`);
    }
  }

  // Run each pending migration in a transaction
  let isFirstMigration = true;
  for (const migration of pendingMigrations) {
    console.log(`Applying migration ${migration.version}: ${migration.name}...`);

    try {
      // Run migration in transaction
      const apply = db.transaction(() => {
        // Issue #3985: VACUUM INTO cannot run inside a transaction, so the copy
        // and the first migration cannot share one lock. Take the write lock
        // (IMMEDIATE) for the first migration and confirm nobody migrated
        // since the version read the copy was checked against (#1360).
        if (isFirstMigration && getCurrentVersion(db) !== currentVersion) {
          throw new Error(
            `schema version changed from v${currentVersion} to v${getCurrentVersion(db)} ` +
            `while starting migrations (another process migrated this database)`
          );
        }

        // Execute migration
        migration.up(db);

        // Record migration in schema_version table
        db.prepare(`
          INSERT INTO schema_version (version, name, applied_at)
          VALUES (?, ?, ?)
        `).run(migration.version, migration.name, Date.now());
      });
      if (isFirstMigration) {
        apply.immediate();
      } else {
        apply();
      }
      isFirstMigration = false;

      console.log(`Migration ${migration.version} applied successfully`);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(`Migration ${migration.version} failed:`, errorMessage);
      throw Object.assign(
        new Error(
          `Migration ${migration.version} (${migration.name}) failed: ${errorMessage}`,
          { cause: error }
        ),
        { code: MIGRATION_FAILED_CODE }
      );
    }
  }

  const completedVersion = getCurrentVersion(db);
  // Issue #3985: the next upgrade's original restore point is a copy taken from here.
  recordLastCompleteVersion(db, completedVersion);
  console.log(`All migrations completed. Current version: ${completedVersion}`);
}

/**
 * Rollback migrations to a specific version
 *
 * @param db - Database instance
 * @param migrations - Array of migration definitions
 * @param targetVersion - Version to rollback to
 * @throws Error if rollback is not supported or fails
 */
export function rollbackMigrations(
  db: Database.Database,
  migrations: Migration[],
  targetVersion: number
): void {
  const currentVersion = getCurrentVersion(db);

  if (targetVersion >= currentVersion) {
    console.log('No rollback needed');
    return;
  }

  console.log(`Rolling back from version ${currentVersion} to ${targetVersion}...`);

  // Get migrations to rollback (in reverse order)
  const migrationsToRollback = migrations
    .filter(m => m.version > targetVersion && m.version <= currentVersion)
    .sort((a, b) => b.version - a.version);

  // Issue #4538: all or nothing. A rollback that one migration refuses (v73
  // with an archived worktree) leaves the database exactly as it found it —
  // not with the migrations above the refusing one already undone. Each step
  // keeps its own transaction (a savepoint inside this one), so a step's
  // "applied" is not yet committed: only the outer COMMIT (which also runs the
  // deferred foreign-key check) makes the whole rollback stick.
  try {
    db.transaction(() => {
      for (const migration of migrationsToRollback) {
        if (!migration.down) {
          throw new Error(
            `Cannot rollback migration ${migration.version} (${migration.name}): ` +
            `no down() function defined`
          );
        }

        console.log(`Rolling back migration ${migration.version}: ${migration.name}...`);

        // A step that turns `defer_foreign_keys` on must not leave it on for the
        // next one: inside the outer transaction it would otherwise persist.
        const deferBefore = db.pragma('defer_foreign_keys', { simple: true }) as number;
        try {
          db.transaction(() => {
            // Execute rollback
            migration.down!(db);

            // Remove from schema_version table
            db.prepare('DELETE FROM schema_version WHERE version = ?')
              .run(migration.version);
          })();

          console.log(
            `Migration ${migration.version} rollback applied (committed with the whole rollback)`
          );
        } catch (error: unknown) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          console.error(`Rollback ${migration.version} failed:`, errorMessage);
          throw new Error(
            `Rollback of migration ${migration.version} failed: ${errorMessage}`
          );
        } finally {
          db.pragma(`defer_foreign_keys = ${deferBefore ? 'ON' : 'OFF'}`);
        }
      }
    })();
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Rollback to v${targetVersion} failed; nothing was rolled back`);
    throw new Error(`Rollback to v${targetVersion} failed: ${errorMessage}`, { cause: error });
  }

  console.log(`Rollback completed. Current version: ${getCurrentVersion(db)}`);
}

/**
 * Get migration history
 *
 * @param db - Database instance
 * @returns Array of applied migrations
 */
export function getMigrationHistory(db: Database.Database): Array<{
  version: number;
  name: string;
  appliedAt: Date;
}> {
  try {
    const rows = db.prepare(`
      SELECT version, name, applied_at
      FROM schema_version
      ORDER BY version ASC
    `).all() as Array<{
      version: number;
      name: string;
      applied_at: number;
    }>;

    return rows.map(row => ({
      version: row.version,
      name: row.name,
      appliedAt: new Date(row.applied_at)
    }));
  } catch {
    return [];
  }
}

/**
 * Validate database schema
 * Checks if all required tables exist
 *
 * @param db - Database instance
 * @returns true if schema is valid
 */
export function validateSchema(db: Database.Database): boolean {
  try {
    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type='table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all() as Array<{ name: string }>;

    const tableNames = tables.map(t => t.name);
    const requiredTables = [
      'worktrees',
      'chat_messages',
      'session_states',
      'schema_version',
      'worktree_memos',
      'worktree_todos',
      'external_apps',
      'repositories',
      'clone_jobs',
      'scheduled_executions',
      'execution_logs',
      'daily_reports',
      'report_templates',
      'app_settings',
      'assistant_conversations',
      'assistant_messages',
      'assistant_session_states',
      'agent_instances',
    ];

    const missingTables = requiredTables.filter(t => !tableNames.includes(t));

    if (missingTables.length > 0) {
      console.error('Missing required tables:', missingTables.join(', '));
      return false;
    }

    return true;
  } catch (schemaError) {
    console.error('Schema validation failed:', schemaError);
    return false;
  }
}

/**
 * Helper function to find repository root from a worktree path
 * Walks up the directory tree to find .git directory
 * Handles both regular repos (.git directory) and worktrees (.git file)
 */
export function findRepositoryRoot(worktreePath: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('fs') as typeof import('fs');
  let currentPath = worktreePath;

  // Walk up the directory tree
  while (currentPath !== path.dirname(currentPath)) {
    const gitPath = path.join(currentPath, '.git');

    if (fs.existsSync(gitPath)) {
      const stats = fs.statSync(gitPath);

      if (stats.isDirectory()) {
        // This is a regular repository
        return currentPath;
      } else if (stats.isFile()) {
        // This is a git worktree - read the gitdir reference
        const gitFileContent = fs.readFileSync(gitPath, 'utf-8').trim();
        // Format: "gitdir: /path/to/main/repo/.git/worktrees/branch-name"
        const match = gitFileContent.match(/^gitdir:\s*(.+)$/);
        if (match) {
          // Extract main repo path from: /path/to/repo/.git/worktrees/branch-name
          const gitDir = match[1];
          // Remove "/.git/worktrees/branch-name" to get repo root
          const repoRoot = gitDir.split('/.git/')[0];
          return repoRoot;
        }
      }
    }

    currentPath = path.dirname(currentPath);
  }

  // If no .git found, return the worktree path itself
  return worktreePath;
}
