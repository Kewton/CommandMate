/**
 * Database Migration Tests
 * Issue #136: Phase 2 - Task 2.2
 * Tests for Migration #16: issue_no column for external_apps
 * Issue #294: Migration #17: scheduled_executions and execution_logs
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  CURRENT_SCHEMA_VERSION,
  runMigrations,
  getCurrentVersion,
  getMigrationHistory,
  validateSchema,
  rollbackMigrations,
} from '../../../src/lib/db/db-migrations';
// Issue #4274: v68 lands before #4222's v67 (PM decision), so the history is counted
// against the migrations this build defines rather than the version number.
import { migrations as DEFINED_MIGRATIONS } from '../../../src/lib/db/migrations';
import { deleteWorktreesByIds } from '../../../src/lib/db/worktree-db';
import { getWorktreeArchive } from '../../../src/lib/db/migrations/worktree-archive';

describe('db-migrations', () => {
  let db: Database.Database;

  beforeEach(() => {
    // Create in-memory database for testing
    db = new Database(':memory:');
    // Enable foreign keys for CASCADE tests
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => {
    if (db) {
      db.close();
    }
  });

  describe('CURRENT_SCHEMA_VERSION', () => {
    it('should be 61 after Migration #61 (session notes, #2427)', () => {
      // #4962: v75 (the send operation keys on the chat_messages row) is the head.
      expect(CURRENT_SCHEMA_VERSION).toBe(75);
    });
  });

  describe('Migration #32: add-messages-role-composite-index (Issue #708)', () => {
    beforeEach(() => {
      runMigrations(db);
    });

    it('should create idx_messages_worktree_role_archived_time index', () => {
      const indexes = db.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND name='idx_messages_worktree_role_archived_time'"
      ).all() as Array<{ name: string; sql: string }>;

      expect(indexes).toHaveLength(1);
      expect(indexes[0].sql).toContain('chat_messages');
      expect(indexes[0].sql).toContain('worktree_id');
      expect(indexes[0].sql).toContain('role');
      expect(indexes[0].sql).toContain('archived');
      expect(indexes[0].sql).toContain('timestamp DESC');
    });

    it('should drop the old idx_messages_archived index', () => {
      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_messages_archived'"
      ).all() as Array<{ name: string }>;

      expect(indexes).toHaveLength(0);
    });

    it('should record migration in schema_version table', () => {
      const history = getMigrationHistory(db);
      expect(history.find(m => m.version === 32)?.name).toBe('add-messages-role-composite-index');
    });

    it('should rollback by dropping the new index and restoring idx_messages_archived', () => {
      rollbackMigrations(db, 31);
      expect(getCurrentVersion(db)).toBe(31);

      const newIndex = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_messages_worktree_role_archived_time'"
      ).all() as Array<{ name: string }>;
      expect(newIndex).toHaveLength(0);

      const oldIndex = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_messages_archived'"
      ).all() as Array<{ name: string }>;
      expect(oldIndex).toHaveLength(1);
    });
  });

  describe('Migration #31: add-repository-visible (Issue #690)', () => {
    beforeEach(() => {
      runMigrations(db);
    });

    it('should add visible column to repositories table', () => {
      const columns = db.prepare("PRAGMA table_info('repositories')").all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;

      const visibleColumn = columns.find(col => col.name === 'visible');
      expect(visibleColumn).toBeDefined();
      expect(visibleColumn?.type).toBe('INTEGER');
      expect(visibleColumn?.dflt_value).toBe('1');
    });

    it('should default visible to 1 for newly inserted repositories', () => {
      const now = Date.now();
      db.prepare(`
        INSERT INTO repositories (id, name, path, enabled, clone_source, is_env_managed, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('vis-1', 'visible-repo', '/tmp/visible-repo', 1, 'local', 0, now, now);

      const row = db.prepare('SELECT visible FROM repositories WHERE id = ?').get('vis-1') as { visible: number };
      expect(row.visible).toBe(1);
    });

    it('should record migration in schema_version table', () => {
      const history = getMigrationHistory(db);
      expect(history.find(m => m.version === 31)?.name).toBe('add-repository-visible');
    });

    it('should rollback by dropping the visible column', () => {
      rollbackMigrations(db, 30);
      expect(getCurrentVersion(db)).toBe(30);

      const columns = db.prepare("PRAGMA table_info('repositories')").all() as Array<{
        name: string;
      }>;
      const columnNames = columns.map(c => c.name);
      expect(columnNames).not.toContain('visible');
    });
  });

  describe('runMigrations', () => {
    it('should apply all migrations to an empty database', () => {
      runMigrations(db);

      const version = getCurrentVersion(db);
      expect(version).toBe(CURRENT_SCHEMA_VERSION);
    });

    it('should create schema_version table', () => {
      runMigrations(db);

      const result = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'"
      ).get() as { name: string } | undefined;

      expect(result?.name).toBe('schema_version');
    });

    it('should record migration history', () => {
      runMigrations(db);

      const history = getMigrationHistory(db);
      expect(history.length).toBe(DEFINED_MIGRATIONS.length);
      expect(history[history.length - 1].version).toBe(CURRENT_SCHEMA_VERSION);
      expect(history.find(m => m.version === 16)?.name).toBe('add-issue-no-to-external-apps');
      expect(history.find(m => m.version === 17)?.name).toBe('add-scheduled-executions-and-execution-logs');
    });

    it('keeps the repository_todos table (Issue #2650; dropped in #2657)', () => {
      runMigrations(db);

      const table = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='repository_todos'"
      ).get() as { name: string } | undefined;
      expect(table?.name).toBe('repository_todos');
    });

    it('should create assistant conversation tables', () => {
      runMigrations(db);

      const tables = db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'assistant_conversations',
            'assistant_messages',
            'assistant_session_states',
            'assistant_executions'
          )
        ORDER BY name
      `).all() as Array<{ name: string }>;

      expect(tables.map((table) => table.name)).toEqual([
        'assistant_conversations',
        'assistant_executions',
        'assistant_messages',
        'assistant_session_states',
      ]);
    });
  });

  describe('Migration #16: add-issue-no-to-external-apps', () => {
    beforeEach(() => {
      // Run all migrations
      runMigrations(db);
    });

    it('should add issue_no column to external_apps table', () => {
      // Check if issue_no column exists
      const columns = db.prepare("PRAGMA table_info('external_apps')").all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;

      const issueNoColumn = columns.find(col => col.name === 'issue_no');
      expect(issueNoColumn).toBeDefined();
      expect(issueNoColumn?.type).toBe('INTEGER');
      expect(issueNoColumn?.notnull).toBe(0); // Nullable
    });

    it('should create index on issue_no column', () => {
      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='external_apps'"
      ).all() as Array<{ name: string }>;

      const issueNoIndex = indexes.find(idx => idx.name === 'idx_external_apps_issue_no');
      expect(issueNoIndex).toBeDefined();
    });

    it('should preserve existing external_apps data with issue_no = NULL', () => {
      const insertStmt = db.prepare(`
        INSERT INTO external_apps (id, name, display_name, description, path_prefix, target_port, target_host, app_type, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      insertStmt.run(
        'test-app-id',
        'test-app',
        'Test App',
        'A test application',
        '/test',
        3001,
        'localhost',
        'other',
        1,
        Date.now(),
        Date.now()
      );

      const app = db.prepare('SELECT * FROM external_apps WHERE id = ?').get('test-app-id') as {
        id: string;
        issue_no: number | null;
      };

      expect(app.id).toBe('test-app-id');
      expect(app.issue_no).toBeNull();
    });

    it('should allow inserting external_apps with issue_no', () => {
      const insertStmt = db.prepare(`
        INSERT INTO external_apps (id, name, display_name, description, path_prefix, target_port, target_host, app_type, enabled, created_at, updated_at, issue_no)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      insertStmt.run(
        'worktree-app-id',
        'worktree-135',
        'Worktree #135',
        'Worktree for Issue #135',
        'commandmate_issue/135',
        3002,
        'localhost',
        'other',
        1,
        Date.now(),
        Date.now(),
        135
      );

      const app = db.prepare('SELECT * FROM external_apps WHERE id = ?').get('worktree-app-id') as {
        id: string;
        issue_no: number;
      };

      expect(app.issue_no).toBe(135);
    });

    it('should support querying by issue_no', () => {
      db.prepare(`
        INSERT INTO external_apps (id, name, display_name, path_prefix, target_port, target_host, app_type, enabled, created_at, updated_at)
        VALUES ('main-app', 'main', 'Main App', '/main', 3000, 'localhost', 'other', 1, ?, ?)
      `).run(Date.now(), Date.now());

      db.prepare(`
        INSERT INTO external_apps (id, name, display_name, path_prefix, target_port, target_host, app_type, enabled, created_at, updated_at, issue_no)
        VALUES ('worktree-135', 'wt-135', 'Worktree 135', '/wt135', 3001, 'localhost', 'other', 1, ?, ?, 135)
      `).run(Date.now(), Date.now());

      db.prepare(`
        INSERT INTO external_apps (id, name, display_name, path_prefix, target_port, target_host, app_type, enabled, created_at, updated_at, issue_no)
        VALUES ('worktree-200', 'wt-200', 'Worktree 200', '/wt200', 3002, 'localhost', 'other', 1, ?, ?, 200)
      `).run(Date.now(), Date.now());

      const mainApps = db.prepare(
        'SELECT * FROM external_apps WHERE enabled = 1 AND issue_no IS NULL'
      ).all() as Array<{ id: string }>;
      expect(mainApps).toHaveLength(1);
      expect(mainApps[0].id).toBe('main-app');

      const wt135Apps = db.prepare(
        'SELECT * FROM external_apps WHERE enabled = 1 AND issue_no = ?'
      ).all(135) as Array<{ id: string }>;
      expect(wt135Apps).toHaveLength(1);
      expect(wt135Apps[0].id).toBe('worktree-135');

      const allApps = db.prepare(
        'SELECT * FROM external_apps WHERE enabled = 1'
      ).all() as Array<{ id: string }>;
      expect(allApps).toHaveLength(3);
    });

    it('should maintain existing table structure', () => {
      const columns = db.prepare("PRAGMA table_info('external_apps')").all() as Array<{
        name: string;
      }>;
      const columnNames = columns.map(c => c.name);

      const expectedColumns = [
        'id', 'name', 'display_name', 'description', 'path_prefix',
        'target_port', 'target_host', 'app_type', 'websocket_enabled',
        'websocket_path_pattern', 'enabled', 'created_at', 'updated_at',
        'issue_no',
      ];

      for (const col of expectedColumns) {
        expect(columnNames).toContain(col);
      }
    });
  });

  describe('Migration #17: scheduled_executions and execution_logs', () => {
    beforeEach(() => {
      runMigrations(db);
    });

    it('should create scheduled_executions table', () => {
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduled_executions'"
      ).all();
      expect(tables).toHaveLength(1);
    });

    it('should create execution_logs table', () => {
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='execution_logs'"
      ).all();
      expect(tables).toHaveLength(1);
    });

    it('should have correct columns in scheduled_executions', () => {
      const columns = db.prepare("PRAGMA table_info('scheduled_executions')").all() as Array<{
        name: string;
        type: string;
      }>;
      const columnNames = columns.map(c => c.name);

      expect(columnNames).toContain('id');
      expect(columnNames).toContain('worktree_id');
      expect(columnNames).toContain('cli_tool_id');
      expect(columnNames).toContain('name');
      expect(columnNames).toContain('message');
      expect(columnNames).toContain('cron_expression');
      expect(columnNames).toContain('enabled');
      expect(columnNames).toContain('last_executed_at');
      expect(columnNames).toContain('next_execute_at');
      expect(columnNames).toContain('created_at');
      expect(columnNames).toContain('updated_at');
    });

    it('should have correct columns in execution_logs', () => {
      const columns = db.prepare("PRAGMA table_info('execution_logs')").all() as Array<{
        name: string;
        type: string;
      }>;
      const columnNames = columns.map(c => c.name);

      expect(columnNames).toContain('id');
      expect(columnNames).toContain('schedule_id');
      expect(columnNames).toContain('worktree_id');
      expect(columnNames).toContain('message');
      expect(columnNames).toContain('result');
      expect(columnNames).toContain('exit_code');
      expect(columnNames).toContain('status');
      expect(columnNames).toContain('started_at');
      expect(columnNames).toContain('completed_at');
      expect(columnNames).toContain('created_at');
    });

    it('should have UNIQUE constraint on (worktree_id, name) in scheduled_executions', () => {
      const now = Date.now();
      // Insert a worktree first
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-1', 'test-wt', '/tmp/test', now
      );

      // Insert first schedule
      db.prepare(`
        INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('sched-1', 'wt-1', 'daily', 'hello', now, now);

      // Inserting duplicate (worktree_id, name) should fail
      expect(() => {
        db.prepare(`
          INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run('sched-2', 'wt-1', 'daily', 'hello2', now, now);
      }).toThrow();
    });

    it('should enforce status CHECK constraint on execution_logs', () => {
      const now = Date.now();
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-1', 'test-wt', '/tmp/test', now
      );
      db.prepare(`
        INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('sched-1', 'wt-1', 'daily', 'hello', now, now);

      // Valid status should work
      expect(() => {
        db.prepare(`
          INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run('log-1', 'sched-1', 'wt-1', 'hello', 'running', now, now);
      }).not.toThrow();

      // Invalid status should fail
      expect(() => {
        db.prepare(`
          INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run('log-2', 'sched-1', 'wt-1', 'hello', 'invalid_status', now, now);
      }).toThrow();
    });

    it('should CREATE indexes for schedule tables', () => {
      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND (tbl_name='scheduled_executions' OR tbl_name='execution_logs')"
      ).all() as Array<{ name: string }>;
      const indexNames = indexes.map(i => i.name);

      expect(indexNames).toContain('idx_scheduled_executions_worktree');
      expect(indexNames).toContain('idx_scheduled_executions_enabled');
      expect(indexNames).toContain('idx_execution_logs_schedule');
      expect(indexNames).toContain('idx_execution_logs_worktree');
      expect(indexNames).toContain('idx_execution_logs_status');
    });
  });

  describe('Migration #21: add-scheduled-executions-worktree-enabled-index', () => {
    beforeEach(() => {
      runMigrations(db);
    });

    it('should create composite index on scheduled_executions(worktree_id, enabled)', () => {
      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='scheduled_executions'"
      ).all() as Array<{ name: string }>;
      const indexNames = indexes.map(i => i.name);

      expect(indexNames).toContain('idx_scheduled_executions_worktree_enabled');
    });

    it('should rollback by dropping the composite index', () => {
      rollbackMigrations(db, 20);
      expect(getCurrentVersion(db)).toBe(20);

      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_scheduled_executions_worktree_enabled'"
      ).all();
      expect(indexes).toHaveLength(0);
    });
  });

  describe('Migration #22: add-archived-column-to-chat-messages', () => {
    beforeEach(() => {
      runMigrations(db);
    });

    it('should add archived column to chat_messages table', () => {
      const columns = db.prepare("PRAGMA table_info('chat_messages')").all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;

      const archivedColumn = columns.find(col => col.name === 'archived');
      expect(archivedColumn).toBeDefined();
      expect(archivedColumn?.type).toBe('INTEGER');
      expect(archivedColumn?.dflt_value).toBe('0');
    });

    it('should create composite index idx_messages_archived (at v22; superseded by Migration #32)', () => {
      // Migration #22 created idx_messages_archived. Migration #32 (Issue #708) drops it
      // and replaces it with idx_messages_worktree_role_archived_time. Rolling back to v31
      // restores the v22-era idx_messages_archived index so we can assert its presence here.
      rollbackMigrations(db, 31);

      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='chat_messages'"
      ).all() as Array<{ name: string }>;

      const archivedIndex = indexes.find(idx => idx.name === 'idx_messages_archived');
      expect(archivedIndex).toBeDefined();
    });

    it('should default existing messages to archived = 0', () => {
      const now = Date.now();
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-archived-test', 'test-wt', '/tmp/test', now
      );
      db.prepare(`
        INSERT INTO chat_messages (id, worktree_id, role, content, timestamp)
        VALUES (?, ?, ?, ?, ?)
      `).run('msg-archived-test', 'wt-archived-test', 'user', 'hello', now);

      const msg = db.prepare('SELECT archived FROM chat_messages WHERE id = ?').get('msg-archived-test') as { archived: number };
      expect(msg.archived).toBe(0);
    });
  });

  describe('Migration #35: add-instance-id-to-timer-messages (Issue #942)', () => {
    beforeEach(() => {
      runMigrations(db);
    });

    it('should add a nullable instance_id column to timer_messages', () => {
      const columns = db.prepare("PRAGMA table_info('timer_messages')").all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;

      const instanceCol = columns.find(col => col.name === 'instance_id');
      expect(instanceCol).toBeDefined();
      expect(instanceCol?.type).toBe('TEXT');
      // Nullable so pre-v35 rows are accepted; the app layer falls back to cli_tool_id.
      expect(instanceCol?.notnull).toBe(0);
    });

    it('should backfill instance_id = cli_tool_id for rows created before the migration', async () => {
      // Build a pre-v35 timer_messages table (no instance_id) in an isolated DB,
      // seed a row, then run only the v35 up() to verify the backfill UPDATE.
      const legacyDb = new Database(':memory:');
      try {
        legacyDb.exec(`
          CREATE TABLE timer_messages (
            id TEXT PRIMARY KEY,
            worktree_id TEXT NOT NULL,
            cli_tool_id TEXT NOT NULL,
            message TEXT NOT NULL,
            delay_ms INTEGER NOT NULL,
            scheduled_send_time INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at INTEGER NOT NULL,
            sent_at INTEGER
          );
          INSERT INTO timer_messages (id, worktree_id, cli_tool_id, message, delay_ms, scheduled_send_time, status, created_at, sent_at)
          VALUES ('legacy-1', 'wt-1', 'codex', 'hi', 300000, 9999999999999, 'pending', 1, NULL);
        `);

        const { v35_migrations } = await import('../../../src/lib/db/migrations/v35-timer-instance-id');
        v35_migrations[0].up(legacyDb);

        const row = legacyDb.prepare('SELECT instance_id FROM timer_messages WHERE id = ?').get('legacy-1') as { instance_id: string };
        expect(row.instance_id).toBe('codex');
      } finally {
        legacyDb.close();
      }
    });
  });

  describe('CASCADE delete tests (with PRAGMA foreign_keys = ON)', () => {
    beforeEach(() => {
      runMigrations(db);
    });

    it('should CASCADE delete scheduled_executions when worktree is deleted', () => {
      const now = Date.now();
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-cascade', 'cascade-wt', '/tmp/cascade', now
      );
      db.prepare(`
        INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('sched-cascade', 'wt-cascade', 'daily', 'hello', now, now);

      // Verify schedule exists
      const before = db.prepare('SELECT COUNT(*) as count FROM scheduled_executions WHERE worktree_id = ?').get('wt-cascade') as { count: number };
      expect(before.count).toBe(1);

      // Delete worktree
      db.prepare('DELETE FROM worktrees WHERE id = ?').run('wt-cascade');

      // Verify schedule was CASCADE deleted
      const after = db.prepare('SELECT COUNT(*) as count FROM scheduled_executions WHERE worktree_id = ?').get('wt-cascade') as { count: number };
      expect(after.count).toBe(0);
    });

    it('should CASCADE delete execution_logs when worktree is deleted (double CASCADE path)', () => {
      const now = Date.now();
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-double', 'double-wt', '/tmp/double', now
      );
      db.prepare(`
        INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('sched-double', 'wt-double', 'daily', 'hello', now, now);
      db.prepare(`
        INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('log-double', 'sched-double', 'wt-double', 'hello', 'running', now, now);

      // Verify log exists
      const before = db.prepare('SELECT COUNT(*) as count FROM execution_logs WHERE worktree_id = ?').get('wt-double') as { count: number };
      expect(before.count).toBe(1);

      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-double-keep', 'double-keep-wt', '/tmp/double-keep', now
      );
      db.prepare(`
        INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('sched-double-keep', 'wt-double-keep', 'daily', 'hello', now, now);
      db.prepare(`
        INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('log-double-keep', 'sched-double-keep', 'wt-double-keep', 'hello', 'running', now, now);
      const keptBefore = db.prepare('SELECT * FROM execution_logs WHERE id = ?').get('log-double-keep');

      // #4490: v73 removed the CASCADE to worktrees and from the schedule. Deleting
      // through the product (deleteWorktreesByIds) removes the schedule (state) and
      // keeps the log (history), moved to `archived:<n>`; the running log is cancelled.
      deleteWorktreesByIds(db, ['wt-double']);

      // No log is left under the deleted ID ...
      const after = db.prepare('SELECT COUNT(*) as count FROM execution_logs WHERE worktree_id = ?').get('wt-double') as { count: number };
      expect(after.count).toBe(0);
      expect(db.prepare('SELECT COUNT(*) as count FROM scheduled_executions WHERE id = ?').get('sched-double')).toEqual({ count: 0 });
      // ... it stays under the archive ID of the deleted worktree
      const log = db.prepare('SELECT worktree_id, status FROM execution_logs WHERE id = ?').get('log-double') as {
        worktree_id: string;
        status: string;
      };
      expect(log.worktree_id).toMatch(/^archived:\d+$/);
      expect(log.status).toBe('cancelled');
      expect(getWorktreeArchive(db, log.worktree_id)?.originalWorktreeId).toBe('wt-double');
      // another worktree's log is unchanged
      expect(db.prepare('SELECT * FROM execution_logs WHERE id = ?').get('log-double-keep')).toEqual(keptBefore);
    });

    it('should CASCADE delete execution_logs when schedule is deleted', () => {
      const now = Date.now();
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-sched-del', 'sched-del-wt', '/tmp/sched-del', now
      );
      db.prepare(`
        INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run('sched-del', 'wt-sched-del', 'daily', 'hello', now, now);
      db.prepare(`
        INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('log-sched-del', 'sched-del', 'wt-sched-del', 'hello', 'completed', now, now);

      // #4490: v73 removed the CASCADE from the schedule. A raw DELETE of the
      // schedule leaves its log; the schedule DELETE route deletes the logs in
      // the same transaction (what the CASCADE did).
      db.prepare('DELETE FROM scheduled_executions WHERE id = ?').run('sched-del');

      const raw = db.prepare('SELECT COUNT(*) as count FROM execution_logs WHERE schedule_id = ?').get('sched-del') as { count: number };
      expect(raw.count).toBe(1);

      // Worktree should still exist
      const wt = db.prepare('SELECT COUNT(*) as count FROM worktrees WHERE id = ?').get('wt-sched-del') as { count: number };
      expect(wt.count).toBe(1);

      const routeScheduleId = '6a0f3c2e-8b1d-4e5f-9a7c-1d2e3f4a5b6c';
      db.prepare(`
        INSERT INTO scheduled_executions (id, worktree_id, name, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(routeScheduleId, 'wt-sched-del', 'nightly', 'hello', now, now);
      db.prepare(`
        INSERT INTO execution_logs (id, schedule_id, worktree_id, message, status, started_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('log-route-del', routeScheduleId, 'wt-sched-del', 'hello', 'completed', now, now);

      return (async () => {
        vi.resetModules();
        vi.doMock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));
        try {
          const { DELETE } = await import('@/app/api/worktrees/[id]/schedules/[scheduleId]/route');
          const response = await DELETE(new Request('http://localhost/x', { method: 'DELETE' }) as never, {
            params: Promise.resolve({ id: 'wt-sched-del', scheduleId: routeScheduleId }),
          });
          expect(response.status).toBe(200);
        } finally {
          vi.doUnmock('@/lib/db/db-instance');
        }

        // Verify execution log was deleted with its schedule
        const after = db.prepare('SELECT COUNT(*) as count FROM execution_logs WHERE schedule_id = ?').get(routeScheduleId) as { count: number };
        expect(after.count).toBe(0);
        expect(db.prepare('SELECT COUNT(*) as count FROM scheduled_executions WHERE id = ?').get(routeScheduleId)).toEqual({ count: 0 });
        // the raw case's log is not touched by the route
        expect(db.prepare('SELECT COUNT(*) as count FROM execution_logs WHERE schedule_id = ?').get('sched-del')).toEqual({ count: 1 });
        expect(db.prepare('SELECT COUNT(*) as count FROM worktrees WHERE id = ?').get('wt-sched-del')).toEqual({ count: 1 });
      })();
    });

    it('should CASCADE delete chat_messages when worktree is deleted', () => {
      const now = Date.now();
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-chat', 'chat-wt', '/tmp/chat', now
      );
      db.prepare(`
        INSERT INTO chat_messages (id, worktree_id, role, content, timestamp)
        VALUES (?, ?, ?, ?, ?)
      `).run('msg-1', 'wt-chat', 'user', 'hello', now);
      db.prepare(`INSERT INTO worktrees (id, name, path, updated_at) VALUES (?, ?, ?, ?)`).run(
        'wt-chat-keep', 'chat-keep-wt', '/tmp/chat-keep', now
      );
      db.prepare(`
        INSERT INTO chat_messages (id, worktree_id, role, content, timestamp)
        VALUES (?, ?, ?, ?, ?)
      `).run('msg-keep', 'wt-chat-keep', 'user', 'hello', now);
      const keptBefore = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get('msg-keep');

      // #4490: v73 removed the CASCADE to worktrees. Deleting through the product
      // (deleteWorktreesByIds) keeps the message, moved to `archived:<n>`.
      deleteWorktreesByIds(db, ['wt-chat']);

      const after = db.prepare('SELECT COUNT(*) as count FROM chat_messages WHERE worktree_id = ?').get('wt-chat') as { count: number };
      expect(after.count).toBe(0);
      const moved = db.prepare('SELECT worktree_id FROM chat_messages WHERE id = ?').get('msg-1') as { worktree_id: string };
      expect(moved.worktree_id).toMatch(/^archived:\d+$/);
      expect(getWorktreeArchive(db, moved.worktree_id)?.originalWorktreeId).toBe('wt-chat');
      expect(db.prepare('SELECT * FROM chat_messages WHERE id = ?').get('msg-keep')).toEqual(keptBefore);
    });
  });

  describe('rollbackMigrations', () => {
    it('should rollback Migration #17 and remove schedule tables', () => {
      runMigrations(db);
      expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

      rollbackMigrations(db, 16);
      expect(getCurrentVersion(db)).toBe(16);

      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('scheduled_executions', 'execution_logs')"
      ).all();
      expect(tables).toHaveLength(0);
    });

    it('should rollback Migration #16 and remove issue_no column', () => {
      runMigrations(db);
      expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);

      rollbackMigrations(db, 15);
      expect(getCurrentVersion(db)).toBe(15);

      const columns = db.prepare("PRAGMA table_info('external_apps')").all() as Array<{
        name: string;
      }>;
      const columnNames = columns.map(c => c.name);

      expect(columnNames).not.toContain('issue_no');
    });

    it('should remove idx_external_apps_issue_no index on rollback', () => {
      runMigrations(db);
      rollbackMigrations(db, 15);

      const indexes = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_external_apps_issue_no'"
      ).all();

      expect(indexes).toHaveLength(0);
    });
  });

  describe('validateSchema', () => {
    it('should return true after all migrations', () => {
      runMigrations(db);
      expect(validateSchema(db)).toBe(true);
    });

    it('should validate that all required tables exist', () => {
      runMigrations(db);

      const requiredTables = [
        'worktrees', 'chat_messages', 'session_states', 'schema_version',
        'worktree_memos', 'external_apps', 'repositories', 'clone_jobs',
        'scheduled_executions', 'execution_logs',
      ];

      for (const tableName of requiredTables) {
        const tables = db.prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name='${tableName}'`
        ).all();
        expect(tables).toHaveLength(1);
      }
    });
  });

  describe('Migration idempotency', () => {
    it('should not fail if run multiple times', () => {
      runMigrations(db);
      expect(() => runMigrations(db)).not.toThrow();

      expect(getCurrentVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    });
  });
});
