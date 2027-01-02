/**
 * Issue #5050: `GET /api/worktrees` no longer answers `lastMessagesByCli`, which
 * nothing read and which ranked every user message on each poll. The rest of the
 * answer stays what it was, the message shown on Sessions and its time included.
 *
 * The database is real. The tmux module is mocked so nothing on the machine
 * running the suite takes part.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { createMessage } from '@/lib/db/chat-db';

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database) => { mockDb = db; },
    closeDbInstance: () => { mockDb?.close(); mockDb = null; },
  };
});

vi.mock('@/lib/tmux/tmux', () => ({ listSessions: vi.fn(async () => []) }));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/worktrees/route';

async function get(query: string) {
  const res = await GET(new NextRequest(new Request(`http://localhost:3000/api/worktrees${query}`)));
  return { status: res.status, body: await res.json() };
}

describe('[#5050] GET /api/worktrees without the last message of each CLI', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    const { setMockDb } = await import('@/lib/db/db-instance') as unknown as { setMockDb: (db: Database.Database) => void };
    setMockDb(db);

    upsertWorktree(db, { id: 'wt-a', name: 'wt-a', path: '/path/wt-a', repositoryPath: '/repo', repositoryName: 'Repo' });
    for (const [cliToolId, content, at] of [
      ['codex', 'to codex', '2026-12-01T10:00:00Z'],
      ['claude', 'to claude', '2026-12-01T11:00:00Z'],
    ] as const) {
      createMessage(db, { worktreeId: 'wt-a', role: 'user', content, timestamp: new Date(at), messageType: 'normal', cliToolId, instanceId: cliToolId });
    }
    createMessage(db, { worktreeId: 'wt-a', role: 'assistant', content: 'done', timestamp: new Date('2026-12-01T12:00:00Z'), messageType: 'normal', cliToolId: 'claude', instanceId: 'claude' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { closeDbInstance } = await import('@/lib/db/db-instance') as unknown as { closeDbInstance: () => void };
    closeDbInstance();
  });

  it('a row holds the keys it held, without lastMessagesByCli', async () => {
    const { status, body } = await get('?includeStatus=0');

    expect(status).toBe(200);
    expect(body.worktrees).toEqual([
      {
        id: 'wt-a',
        name: 'wt-a',
        path: '/path/wt-a',
        repositoryPath: '/repo',
        repositoryName: 'Repo',
        lastUserMessage: 'to claude',
        lastUserMessageAt: '2026-12-01T11:00:00.000Z',
        updatedAt: '2026-12-01T12:00:00.000Z',
        lastAssistantMessageAt: '2026-12-01T12:00:00.000Z',
        favorite: false,
        status: null,
        cliToolId: 'claude',
        selectedAgents: ['claude', 'codex', 'antigravity'],
        vibeLocalModel: null,
        vibeLocalContextWindow: null,
        agentInstances: [
          { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
          { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 1 },
          { id: 'antigravity', cliTool: 'antigravity', alias: 'Antigravity', order: 2 },
        ],
        sessionNotes: {},
        autoYesByInstance: {},
        lastActivityByInstance: { claude: '2026-12-01T12:00:00.000Z', codex: '2026-12-01T10:00:00.000Z' },
      },
    ]);
  });

  it.each([
    ['with status', ''],
    ['with ?includeStatus=0', '?includeStatus=0'],
    ['with ?include=review', '?include=review'],
  ])('no statement ranks the messages %s', async (_label, query) => {
    const prepare = vi.spyOn(db, 'prepare');
    const { status, body } = await get(query);
    const statements = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('chat_messages'));

    expect(status).toBe(200);
    expect(body.worktrees[0]).toMatchObject({ lastUserMessage: 'to claude', lastUserMessageAt: '2026-12-01T11:00:00.000Z' });
    expect(body.worktrees[0]).not.toHaveProperty('lastMessagesByCli');
    expect(statements).not.toEqual([]);
    expect(statements.filter((sql) => /\bOVER\s*\(/i.test(sql))).toEqual([]);
  });
});
