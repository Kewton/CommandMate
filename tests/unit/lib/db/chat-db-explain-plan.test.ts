/**
 * EXPLAIN QUERY PLAN tests for chat-db queries (Issue #708)
 *
 * Verifies that role/archived/timestamp queries use the new composite index
 * idx_messages_worktree_role_archived_time after Migration #32.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../../../../src/lib/db/db-migrations';
import { getWorktrees, upsertWorktree } from '../../../../src/lib/db/worktree-db';

interface ExplainRow {
  id: number;
  parent: number;
  notused: number;
  detail: string;
}

const TARGET_INDEX = 'idx_messages_worktree_role_archived_time';

function explainContainsIndex(rows: ExplainRow[], indexName: string): boolean {
  return rows.map((r) => r.detail).join('\n').includes(indexName);
}

describe('chat-db EXPLAIN QUERY PLAN (Issue #708)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    if (db) {
      db.close();
    }
  });

  it('getWorktrees correlated subquery uses idx_messages_worktree_role_archived_time', () => {
    const sql = `
      SELECT MAX(timestamp)
      FROM chat_messages
      WHERE worktree_id = ? AND role = 'assistant' AND archived = 0
    `;
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('test-id') as ExplainRow[];
    expect(explainContainsIndex(rows, TARGET_INDEX)).toBe(true);
  });

  it('getLastAssistantMessageAt uses idx_messages_worktree_role_archived_time', () => {
    const sql = `
      SELECT MAX(timestamp) as last_assistant_message_at
      FROM chat_messages
      WHERE worktree_id = ? AND role = 'assistant' AND archived = 0
    `;
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('test-id') as ExplainRow[];
    expect(explainContainsIndex(rows, TARGET_INDEX)).toBe(true);
  });

  it('getLastUserMessage uses idx_messages_worktree_role_archived_time', () => {
    const sql = `
      SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, archived
      FROM chat_messages
      WHERE worktree_id = ? AND role = 'user' AND archived = 0
      ORDER BY timestamp DESC
      LIMIT 1
    `;
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('test-id') as ExplainRow[];
    expect(explainContainsIndex(rows, TARGET_INDEX)).toBe(true);
  });

  it('getLastMessagesByCliBatch ROW_NUMBER subquery uses idx_messages_worktree_role_archived_time', () => {
    // Issue #5024: the statement the product prepares, not a copy of it.
    upsertWorktree(db, {
      id: 'test-id',
      name: 'test-id',
      path: '/path/test-id',
      repositoryPath: '/repo',
      repositoryName: 'Repo',
    });
    const prepare = vi.spyOn(db, 'prepare');
    getWorktrees(db);
    const ranking = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('ROW_NUMBER'));
    prepare.mockRestore();

    const rows = ranking.flatMap((sql) => {
      const params = Array.from({ length: sql.split('?').length - 1 }, () => 'test-id');
      return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as ExplainRow[];
    });
    expect(explainContainsIndex(rows, TARGET_INDEX)).toBe(true);
  });
});
