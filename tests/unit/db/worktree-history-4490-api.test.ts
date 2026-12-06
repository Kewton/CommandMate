/**
 * Issue #4490 PR1 — the API on records of a deleted worktree (design
 * `design-4490-pr1-v4.md` §6).
 *
 * Every route that reads a verification run, task, relay or ask by id answers
 * 410 `{ error, code: 'worktree_deleted' }` for an archived record and writes
 * nothing (the database image, `task_events` included, is unchanged). The
 * lists (verification runs across worktrees, relays) do not show archived
 * rows. Negative control per route: the live record of the other worktree.
 *
 * @vitest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';
import { WORKTREE_DELETED_CODE, WORKTREE_DELETED_ERROR } from '@/lib/db/archived-record';
// Issue #4490 r5: the routes load with the file (vi.mock is hoisted above these), not inside an it,
// so a route module's first load is not counted in a test's time.
import { GET as getVerificationRunRoute } from '@/app/api/verification/runs/[runId]/route';
import { GET as getTaskRoute, PATCH as patchTaskRoute } from '@/app/api/tasks/[taskId]/route';
import { POST as cancelTaskRoute } from '@/app/api/tasks/[taskId]/cancel/route';
import { GET as getRelayRoute } from '@/app/api/relays/[relayId]/route';
import { POST as resolveRelayRoute } from '@/app/api/relays/[relayId]/resolve/route';
import { POST as cancelRelayRoute } from '@/app/api/relays/[relayId]/cancel/route';
import { GET as getAskRoute } from '@/app/api/asks/[askId]/route';
import { GET as listVerificationRunsRoute } from '@/app/api/verification/runs/route';
import { GET as listRelaysRoute } from '@/app/api/relays/route';

let db: Database.Database;
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));

const T0 = Date.now();
const DAY = 24 * 60 * 60 * 1000;

/** Per worktree: the ids of one record of each kind. */
const IDS = {
  'wt-gone': {
    task: '00000000-0000-4000-8000-000000000001',
    relay: '00000000-0000-4000-8000-0000000000a1',
    ask: '00000000-0000-4000-8000-0000000000b1',
  },
  'wt-live': {
    task: '00000000-0000-4000-8000-000000000002',
    relay: '00000000-0000-4000-8000-0000000000a2',
    ask: '00000000-0000-4000-8000-0000000000b2',
  },
} as const;
type Wt = keyof typeof IDS;
const runIds: Record<Wt, number> = { 'wt-gone': 0, 'wt-live': 0 };

const TABLES = [
  'verification_runs',
  'verification_gate_results',
  'tasks',
  'task_events',
  'session_relays',
  'ask_correlations',
  'worktree_archives',
];

function image(): unknown {
  return Object.fromEntries(
    TABLES.map((table) => [table, db.prepare(`SELECT rowid AS __rowid, * FROM "${table}" ORDER BY rowid`).all()])
  );
}

function seed(wt: Wt): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch) VALUES (?, ?, ?, '/cm-4490', 'repo', ?)`
  ).run(wt, wt, `/cm-4490/${wt}`, `b-${wt}`);
  const ids = IDS[wt];
  runIds[wt] = Number(
    db
      .prepare(`INSERT INTO verification_runs (worktree_id, trigger, status, started_at, finished_at) VALUES (?, 'manual', 'passed', ?, ?)`)
      .run(wt, T0, T0).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO tasks (id, worktree_id, cli_tool_id, title, goal, contract_json, status, created_at, updated_at)
     VALUES (?, ?, 'claude', 't', 'g', '{"version":1,"title":"t","goal":"g"}', 'running', ?, ?)`
  ).run(ids.task, wt, T0, T0);
  db.prepare(
    `INSERT INTO session_relays (id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id,
       state, pending_kind, pending_body, payload_id, delivery_state, delivery_attempt_id, delivery_reason, delivery_at,
       created_at, updated_at, expires_at)
     VALUES (?, ?, 'claude', ?, 'codex', 'pending', 'reply', 'body', 'p1', 'uncertain', 'att-1', 'send-error', ?, ?, ?, ?)`
  ).run(ids.relay, wt, wt, T0, T0, T0, T0 + DAY);
  db.prepare(
    `INSERT INTO ask_correlations (ask_id, worktree_id, instance_id, cli_tool_id, body_digest, created_at, updated_at)
     VALUES (?, ?, 'claude', 'claude', 'digest', ?, ?)`
  ).run(ids.ask, wt, T0, T0);
}

const req = (url: string, init?: RequestInit) => new Request(`http://localhost${url}`, init) as unknown as NextRequest;
const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** Each by-id route, called for the records of `wt`. */
const ROUTES: Array<[string, (wt: Wt) => Promise<Response>]> = [
  [
    'GET /api/verification/runs/[runId]',
    async (wt) => {
      const GET = getVerificationRunRoute;
      return GET(req(`/api/verification/runs/${runIds[wt]}`), { params: Promise.resolve({ runId: String(runIds[wt]) }) });
    },
  ],
  [
    'GET /api/tasks/[taskId]',
    async (wt) => {
      const GET = getTaskRoute;
      return GET(req(`/api/tasks/${IDS[wt].task}`), { params: Promise.resolve({ taskId: IDS[wt].task }) });
    },
  ],
  [
    'PATCH /api/tasks/[taskId]',
    async (wt) => {
      const PATCH = patchTaskRoute;
      return PATCH(req(`/api/tasks/${IDS[wt].task}`, { ...json({ status: 'failed' }), method: 'PATCH' }), {
        params: Promise.resolve({ taskId: IDS[wt].task }),
      });
    },
  ],
  [
    'POST /api/tasks/[taskId]/cancel',
    async (wt) => {
      const POST = cancelTaskRoute;
      return POST(req(`/api/tasks/${IDS[wt].task}/cancel`, { method: 'POST' }), {
        params: Promise.resolve({ taskId: IDS[wt].task }),
      });
    },
  ],
  [
    'GET /api/relays/[relayId]',
    async (wt) => {
      const GET = getRelayRoute;
      return GET(req(`/api/relays/${IDS[wt].relay}`), { params: Promise.resolve({ relayId: IDS[wt].relay }) });
    },
  ],
  [
    'POST /api/relays/[relayId]/resolve',
    async (wt) => {
      const POST = resolveRelayRoute;
      return POST(req(`/api/relays/${IDS[wt].relay}/resolve`, json({ payloadId: 'p1', attemptId: 'att-1', action: 'discard' })), {
        params: Promise.resolve({ relayId: IDS[wt].relay }),
      });
    },
  ],
  [
    'POST /api/relays/[relayId]/cancel',
    async (wt) => {
      const POST = cancelRelayRoute;
      return POST(req(`/api/relays/${IDS[wt].relay}/cancel`, { method: 'POST' }), {
        params: Promise.resolve({ relayId: IDS[wt].relay }),
      });
    },
  ],
  [
    'GET /api/asks/[askId]',
    async (wt) => {
      const GET = getAskRoute;
      return GET(req(`/api/asks/${IDS[wt].ask}`), { params: Promise.resolve({ askId: IDS[wt].ask }) });
    },
  ],
];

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

describe('#4490 §6: by-id routes answer 410 for a record of a deleted worktree, and write nothing', () => {
  it.each(ROUTES)('%s → 410 worktree_deleted, image unchanged', async (_name, call) => {
    const before = image();
    const response = await call('wt-gone');
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: WORKTREE_DELETED_ERROR, code: WORKTREE_DELETED_CODE });
    expect(image()).toEqual(before);
  });

  it.each(ROUTES)('negative control: %s on the live record is not 410', async (_name, call) => {
    const response = await call('wt-live');
    expect(response.status).not.toBe(410);
    expect(response.status).toBeLessThan(500);
  });

  it('an id that never existed is still 404', async () => {
    const GET = getTaskRoute;
    const missing = '00000000-0000-4000-8000-00000000ffff';
    const response = await GET(req(`/api/tasks/${missing}`), { params: Promise.resolve({ taskId: missing }) });
    expect(response.status).toBe(404);
  });
});

describe('#4490 §6: lists do not show archived rows', () => {
  it('GET /api/verification/runs (across worktrees) lists the live run only', async () => {
    const GET = listVerificationRunsRoute;
    const response = await GET(req('/api/verification/runs'));
    expect(response.status).toBe(200);
    const { runs } = (await response.json()) as { runs: Array<{ id: number; worktreeId: string }> };
    expect(runs.map((run) => run.worktreeId)).toEqual(['wt-live']);
  });

  it('GET /api/relays lists and counts the live relay only', async () => {
    const GET = listRelaysRoute;
    for (const query of ['', '?worktree=wt-gone', '?worktree=wt-live']) {
      const response = await GET(req(`/api/relays${query}`));
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      const listed = ['owed', 'awaiting', 'open', 'held', 'closedBlocked'].flatMap(
        (key) => (body[key] as Array<{ id: string }>).map((relay) => relay.id)
      );
      expect([query, listed.includes(IDS['wt-gone'].relay)]).toEqual([query, false]);
    }
    const scoped = (await (await GET(req('/api/relays?worktree=wt-live'))).json()) as { held: unknown[]; heldCount: number };
    expect(scoped.held).toHaveLength(1);
  });
});
