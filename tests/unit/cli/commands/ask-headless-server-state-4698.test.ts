/**
 * `ask --headless` leaves the server's state as it was (Issue #4698 t4, rca-4698-ab §2 #3 /
 * brief 「追加」: I11's addition — before and after a refusal (2・33・35) the server's
 * state, the DB's prompt rows and the waiting observations, is the same).
 *
 * The CLI runs in this process against the REAL route handlers (`GET /api/worktrees`,
 * `GET /api/worktrees/:id`, `GET /api/worktrees/:id/resolve-target`) over an in-memory
 * SQLite with the migrations (the setMockDb pattern of tests/integration/api-worktrees.test.ts).
 * Two things the routes reach are stood in for, so nothing outside the test is touched:
 * `listSessions` answers no tmux session, and the status probe sweeps the worktree's pending
 * prompts as the real one does for an instance it finds no prompt on (rca §2 #3: a pending
 * prompt not on screen is marked answered), then answers as the real one. The waiting
 * observations' start (`startWorktreeWaitingObservations`) is counted.
 *
 * The positive control: one direct `GET /api/worktrees/wt1` flips the pending row and counts
 * an observation — the probe this test would see if the CLI made it.
 *
 * @vitest-environment node
 */

import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '@/lib/db/db-migrations';
import { createMessage, upsertWorktree } from '@/lib/db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { GET as getWorktrees } from '@/app/api/worktrees/route';
import { GET as getWorktree } from '@/app/api/worktrees/[id]/route';
import { GET as getResolveTarget } from '@/app/api/worktrees/[id]/resolve-target/route';
import { spawnLiveHolder } from '../../../helpers/agy-headless-fake';
import { isAllowedHeadlessRead, type FakeRequest } from '../../../helpers/agy-headless-fake-server';
import { env, headlessArgs, installHeadlessHarness, runAsk, setOrigin, WT } from './ask-headless-harness-4698';

const observed = vi.hoisted(() => ({ starts: 0 }));

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: import('better-sqlite3').Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: import('better-sqlite3').Database) => {
      mockDb = db;
    },
    closeDbInstance: () => {
      mockDb = null;
    },
  };
});

vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  listSessions: vi.fn(async () => []),
}));

vi.mock('@/lib/git/git-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/git/git-utils')>()),
  getGitStatus: vi.fn(async () => null),
}));

vi.mock('@/lib/session/waiting-episode-binding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/waiting-episode-binding')>();
  return {
    ...actual,
    startWorktreeWaitingObservations: (worktreeId: string) => {
      observed.starts += 1;
      return actual.startWorktreeWaitingObservations(worktreeId);
    },
  };
});

vi.mock('@/lib/session/worktree-status-helper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/worktree-status-helper')>();
  return {
    ...actual,
    detectWorktreeSessionStatus: async (...args: Parameters<typeof actual.detectWorktreeSessionStatus>) => {
      const [worktreeId, , db, , markPendingPromptsAsAnswered, getAgentInstances] = args;
      for (const instance of getAgentInstances(db, worktreeId)) markPendingPromptsAsAnswered(db, worktreeId, instance.cliTool, instance.id);
      return actual.detectWorktreeSessionStatus(...args);
    },
  };
});

installHeadlessHarness();

let db: Database.Database;

/** The prompt rows as the DB holds them. */
function promptRows(): Array<{ id: string; status: string }> {
  return (db.prepare("SELECT id, json_extract(prompt_data, '$.status') AS status FROM chat_messages WHERE message_type = 'prompt' ORDER BY id").all() as Array<{
    id: string;
    status: string;
  }>);
}

/** The server's state a refusal must leave: the prompt rows and how many observations were started. */
function serverState(): { prompts: Array<{ id: string; status: string }>; observationStarts: number } {
  return { prompts: promptRows(), observationStarts: observed.starts };
}

async function dispatch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), 'http://127.0.0.1:3999');
  const method = (init?.method ?? 'GET').toUpperCase();
  requests.push({ method, path: url.pathname, search: url.search });
  const request = new NextRequest(url, { method, headers: init?.headers as HeadersInit | undefined });
  const params = { params: Promise.resolve({ id: WT }) };
  if (method === 'GET' && url.pathname === '/api/worktrees') return getWorktrees(request);
  if (method === 'GET' && url.pathname === `/api/worktrees/${WT}`) return getWorktree(request, params);
  if (method === 'GET' && url.pathname === `/api/worktrees/${WT}/resolve-target`) return getResolveTarget(request, params);
  if (method === 'GET' && url.pathname === '/api/capabilities') {
    return Response.json({ serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] });
  }
  return Response.json({ error: `not routed in this test: ${method} ${url.pathname}` }, { status: 500 });
}

let requests: FakeRequest[] = [];

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  const { setMockDb } = (await import('@/lib/db/db-instance')) as unknown as { setMockDb: (d: Database.Database) => void };
  setMockDb(db);
  upsertWorktree(db, { id: WT, name: WT, path: env.worktree, repositoryPath: env.worktree, repositoryName: 'Repo', cliToolId: 'antigravity' });
  setAgentInstances(db, WT, [
    { id: 'antigravity', cliTool: 'antigravity', alias: 'Antigravity', order: 0 },
    { id: 'agy', cliTool: 'antigravity', alias: 'agy-main', order: 1 },
    { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 2 },
  ]);
  for (const [instanceId, cliToolId] of [['agy', 'antigravity'], ['claude', 'claude']] as const) {
    createMessage(db, {
      worktreeId: WT,
      role: 'assistant',
      content: `Proceed (${instanceId})?`,
      messageType: 'prompt',
      promptData: { type: 'yes_no', question: `Proceed (${instanceId})?`, status: 'pending', options: ['yes', 'no'] },
      timestamp: new Date(Date.now() - 5_000),
      cliToolId,
      instanceId,
    });
  }
  observed.starts = 0;
  requests = [];
  global.fetch = vi.fn(dispatch) as unknown as typeof fetch;
});

afterEach(() => {
  db.close();
});

describe('the positive control: the status read writes (rca §2 #3)', () => {
  it('one GET /api/worktrees/wt1 marks the pending prompts answered and starts the observations', async () => {
    const before = serverState();
    expect(before.prompts.map((row) => row.status)).toEqual(['pending', 'pending']);
    const response = await dispatch(`http://127.0.0.1:3999/api/worktrees/${WT}`);
    expect(response.status).toBe(200);
    const after = serverState();
    expect(after.prompts.map((row) => row.status)).toEqual(['answered', 'answered']);
    expect(after.observationStarts).toBeGreaterThan(before.observationStarts);
  });
});

describe('ask --headless: the server\'s state is the same before and after (I11, rca §2 #3)', () => {
  const cases: Array<{ name: string; exit: number; prepare: () => Promise<string[]> }> = [
    { name: 'exit 2: an instance id not on the roster (#8)', exit: 2, prepare: async () => headlessArgs('x').map((a) => (a === 'agy' ? 'no-such-instance' : a)) },
    { name: 'exit 2: an instance of another tool', exit: 2, prepare: async () => headlessArgs('x').map((a) => (a === 'agy' ? 'claude' : a)) },
    {
      name: 'exit 33: refused by the policy (a Schedule)',
      exit: 33,
      prepare: async () => {
        setOrigin('schedule');
        return headlessArgs('x');
      },
    },
    {
      name: 'exit 35: the seat is held',
      exit: 35,
      prepare: async () => {
        await spawnLiveHolder(env.lockRoot);
        return headlessArgs('x');
      },
    },
    { name: 'exit 0: agy ran', exit: 0, prepare: async () => headlessArgs('x') },
  ];

  it.each(cases)('$name', async ({ exit, prepare }) => {
    const args = await prepare();
    const before = serverState();
    const result = await runAsk(args);
    expect(result.exit).toBe(exit);
    expect(serverState()).toEqual(before);
    expect(requests.filter((request) => request.path === `/api/worktrees/${WT}`)).toEqual([]);
    expect(requests.filter((request) => !isAllowedHeadlessRead(request, WT))).toEqual([]);
    // #4698 t5 (I11-a, rca-4698-r2 §1-3 (a)): 33 is decided before any request.
    if (exit === 33) expect(requests).toEqual([]);
    else expect(requests.length).toBeGreaterThan(0);
  });
});
