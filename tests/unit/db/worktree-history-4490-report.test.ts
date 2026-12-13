/**
 * Issue #4490 PR1 — reports and deletes by id on records of a deleted worktree
 * (design `design-4490-pr1-v4.md` §4c・§6).
 *
 * - The daily summary's cost section keeps counting the deleted worktree's
 *   sessions, named by the branch the archive recorded with "（削除済み）" —
 *   never the raw `archived:<n>`.
 * - The opencode export leaves those sessions out (as before, when the row
 *   went with its worktree).
 * - A delete by id (memo, todo, chat message) does not reach an archived row.
 *
 * Negative controls: the live counterpart is named / deleted as before.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';
import { getAgentSessionCostsByDate, getDailyAgentCostSummary } from '@/lib/db/agent-session-cost-db';
import { archivedWorktreeNames, DELETED_WORKTREE_SUFFIX } from '@/lib/db/archived-record';
import { buildAgentCostSection, collectOpencodeExportEntries } from '@/lib/daily-summary-generator';
import { deleteMemo, getMemoById } from '@/lib/db/memo-db';
import { deleteTodo, getTodoById } from '@/lib/db/worktree-todo-db';
import { deleteMessageById, getMessageById } from '@/lib/db/chat-db';

const DATE = '2027-01-15';
const T0 = 1_800_000_000_000;
let db: Database.Database;

function seed(wt: string): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch) VALUES (?, ?, ?, '/cm-4490', 'repo', ?)`
  ).run(wt, wt, `/cm-4490/${wt}`, `feature/${wt}`);
  db.prepare(
    `INSERT INTO agent_session_costs (session_id, worktree_id, cli_tool_id, date, cost, first_seen_at, observed_at)
     VALUES (?, ?, 'opencode', ?, 1.25, ?, ?)`
  ).run(`ses-${wt}`, wt, DATE, T0, T0);
  db.prepare(`INSERT INTO worktree_memos (id, worktree_id, position, created_at, updated_at) VALUES (?, ?, 0, ?, ?)`).run(
    `memo-${wt}`,
    wt,
    T0,
    T0
  );
  db.prepare(`INSERT INTO worktree_todos (id, worktree_id, content, created_at, updated_at) VALUES (?, ?, 'x', ?, ?)`).run(
    `todo-${wt}`,
    wt,
    T0,
    T0
  );
  db.prepare(`INSERT INTO chat_messages (id, worktree_id, role, content, timestamp) VALUES (?, ?, 'user', 'c', ?)`).run(
    `msg-${wt}`,
    wt,
    T0
  );
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  seed('wt-gone');
  seed('wt-live');
  deleteWorktreesByIds(db, ['wt-gone']);
});

afterEach(() => {
  db.close();
});

describe('#4490 §6: the daily summary on a deleted worktree', () => {
  it('the cost section counts it under its branch with （削除済み）, never archived:<n>', () => {
    const summary = getDailyAgentCostSummary(db, DATE);
    expect(summary.worktrees).toHaveLength(2);
    const names = new Map([['wt-live', 'wt-live'], ...archivedWorktreeNames(db, summary.worktrees.map((row) => row.worktreeId))]);
    const section = buildAgentCostSection(summary, names) ?? '';

    expect(section).toContain(`feature/wt-gone${DELETED_WORKTREE_SUFFIX}`);
    expect(section).not.toMatch(/archived:\d+/);
    expect(section).toContain('| wt-live |');
    // negative control: without the names the raw archive ID is what would show
    expect(buildAgentCostSection(summary, new Map())).toMatch(/archived:\d+/);
  });

  it('archivedWorktreeNames leaves live IDs out', () => {
    expect([...archivedWorktreeNames(db, ['wt-live']).keys()]).toEqual([]);
  });

  it('the opencode export leaves the deleted worktree’s session out', async () => {
    db.prepare("DELETE FROM agent_session_costs WHERE worktree_id = 'wt-live'").run();
    // negative control: the archived session is in the ledger for the date
    expect(getAgentSessionCostsByDate(db, DATE)).toHaveLength(1);
    expect(await collectOpencodeExportEntries(db, DATE)).toEqual({ entries: [], skipped: 0 });
  });
});

describe('#4490 §4c: a delete by id does not reach an archived row', () => {
  it('memo, todo and chat message of the deleted worktree stay; the live ones are deleted', () => {
    deleteMemo(db, 'memo-wt-gone');
    deleteTodo(db, 'todo-wt-gone');
    expect(deleteMessageById(db, 'msg-wt-gone')).toBe(false);
    expect(getMemoById(db, 'memo-wt-gone')).not.toBeNull();
    expect(getTodoById(db, 'todo-wt-gone')).not.toBeNull();
    expect(getMessageById(db, 'msg-wt-gone')).not.toBeNull();

    deleteMemo(db, 'memo-wt-live');
    deleteTodo(db, 'todo-wt-live');
    expect(deleteMessageById(db, 'msg-wt-live')).toBe(true);
    expect(getMemoById(db, 'memo-wt-live')).toBeNull();
    expect(getTodoById(db, 'todo-wt-live')).toBeNull();
    expect(getMessageById(db, 'msg-wt-live')).toBeNull();
  });
});
