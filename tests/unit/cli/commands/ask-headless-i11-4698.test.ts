/**
 * I11, the second time (Issue #4698 t5, rca-4698-r2 §1-4・§1-5): a headless ask changes nothing
 * on the server — by sending nothing before its refusal 33 and by reading through one route
 * whose call tree writes no business state.
 *
 *  - I11-a  the 33 path sends no HTTP at all;
 *  - I11-b  the CLI's HTTP is `GET /api/worktrees/:id/resolve-target?…&with=path`, once, or none;
 *  - I11-d  before and after 2・33・35 (and a run), the server's state is the same.
 *
 * The CLI runs in this process against the REAL route handlers over an in-memory SQLite
 * (setMockDb), with the watch of #4223's I8 (`tests/unit/lib/brief/brief-side-effects.test.ts`):
 * every table's rows hashed, `peekAutoYesState` of each planted key compared by identity, the
 * latches, the waiting episodes, the waiting subscribers' transitions, and the calls of the
 * forbidden functions (`getAutoYesState`, `disableAutoYes`, `markPendingPromptsAsAnswered`,
 * `startWorktreeWaitingObservations`, `observeStatusEvidence`) — and the requests in order.
 *
 * Planted (each something a careless read rewrites): an enabled Auto-Yes of another worktree
 * past its deadline, a restart notice (`server-restart`) past its deadline, a pending prompt of
 * the worktree that is on no screen, an open waiting episode and a latch.
 *
 * The positive controls: one direct `GET /api/worktrees?includeStatus=0` (t4's read) rewrites
 * the grant to `expired` and drops the notice; one `GET /api/worktrees/wt1` answers the prompt.
 * The negative control is the 33 row against fa83674db (two requests before 33, the grant
 * rewritten). Also the API's compatibility: without `with` the route answers as before, to
 * the byte, for the callers' shapes (capture's `?instance=`, send's `?instance=&cliTool=`).
 *
 * @vitest-environment node
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('@/lib/auto-yes-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auto-yes-state')>();
  return { ...actual, getAutoYesState: vi.fn(actual.getAutoYesState), disableAutoYes: vi.fn(actual.disableAutoYes) };
});
vi.mock('@/lib/session/status-evidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/status-evidence')>();
  return { ...actual, observeStatusEvidence: vi.fn(actual.observeStatusEvidence) };
});
vi.mock('@/lib/db/chat-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/chat-db')>();
  return { ...actual, markPendingPromptsAsAnswered: vi.fn(actual.markPendingPromptsAsAnswered) };
});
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
    // As the real probe does for an instance it finds no prompt on (rca-4698-ab §2 #3).
    detectWorktreeSessionStatus: async (...args: Parameters<typeof actual.detectWorktreeSessionStatus>) => {
      const [worktreeId, , db, , markPendingPromptsAsAnswered, getAgentInstances] = args;
      for (const instance of getAgentInstances(db, worktreeId)) markPendingPromptsAsAnswered(db, worktreeId, instance.cliTool, instance.id);
      return actual.detectWorktreeSessionStatus(...args);
    },
  };
});

import * as autoYes from '@/lib/auto-yes-state';
import * as evidence from '@/lib/session/status-evidence';
import * as chatDb from '@/lib/db/chat-db';
import { runMigrations } from '@/lib/db/db-migrations';
import { createMessage, upsertWorktree } from '@/lib/db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { recordWorktreeAlias } from '@/lib/db/worktree-alias-db';
import { clearWaitingEpisodes, episodes, onWaitingEpisodeTransition, onWaitingTransition } from '@/lib/session/waiting-episode-state-store';
import { observeWaitingEdge } from '@/lib/session/waiting-episode-state';
import { GET as getWorktrees } from '@/app/api/worktrees/route';
import { GET as getWorktree } from '@/app/api/worktrees/[id]/route';
import { GET as getResolveTarget } from '@/app/api/worktrees/[id]/resolve-target/route';
import { launchesOf, spawnLiveHolder, writeState } from '../../../helpers/agy-headless-fake';
import type { FakeRequest } from '../../../helpers/agy-headless-fake-server';
import { env, installHeadlessHarness, runAsk, setOrigin, WT } from './ask-headless-harness-4698';

installHeadlessHarness();

const OTHER = 'wt-other';
const OLD_ID = 'wt-old-4698';
const HOUR = 3_600_000;

let db: Database.Database;
let requests: FakeRequest[] = [];
/** The route answers like an older server: no `worktreeId` / `worktreePath`. */
let oldServer = false;
let transitions: unknown[] = [];
let unsubscribe: Array<() => void> = [];

async function dispatch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), 'http://127.0.0.1:3999');
  const method = (init?.method ?? 'GET').toUpperCase();
  requests.push({ method, path: url.pathname, search: url.search });
  const request = new NextRequest(url, { method, headers: init?.headers as HeadersInit | undefined });
  const one = /^\/api\/worktrees\/([^/]+)(\/resolve-target)?$/.exec(url.pathname);
  if (method === 'GET' && url.pathname === '/api/worktrees') return getWorktrees(request);
  if (method === 'GET' && one && one[2]) {
    const response = await getResolveTarget(request, { params: Promise.resolve({ id: decodeURIComponent(one[1]) }) });
    if (!oldServer) return response;
    const { worktreeId: _id, worktreePath: _path, ...rest } = (await response.json()) as Record<string, unknown>;
    return Response.json(rest, { status: response.status });
  }
  if (method === 'GET' && one) return getWorktree(request, { params: Promise.resolve({ id: decodeURIComponent(one[1]) }) });
  return Response.json({ error: `not routed in this test: ${method} ${url.pathname}` }, { status: 500 });
}

const latches = (): Map<string, unknown> => (globalThis as { __lastKnownStatusByKey?: Map<string, unknown> }).__lastKnownStatusByKey ?? new Map();
const GRANT = [OTHER, 'claude', 'claude'] as const;
const NOTICE = [OTHER, 'codex', 'codex'] as const;
const FORBIDDEN = (): number =>
  [autoYes.getAutoYesState, autoYes.disableAutoYes, evidence.observeStatusEvidence, chatDb.markPendingPromptsAsAnswered].reduce(
    (sum, fn) => sum + vi.mocked(fn).mock.calls.length,
    0,
  ) + observed.starts;

function tableHashes(): Record<string, string> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  const out: Record<string, string> = {};
  for (const { name } of tables) out[name] = createHash('sha256').update(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).digest('hex');
  return out;
}

interface Watch {
  tables: Record<string, string>;
  grant: unknown;
  notice: unknown;
  latches: number;
  episodes: number;
}

function watch(): Watch {
  return { tables: tableHashes(), grant: autoYes.peekAutoYesState(...GRANT), notice: autoYes.peekAutoYesState(...NOTICE), latches: latches().size, episodes: episodes.size };
}

/** What changed between two watches (identity for the auto-yes states), and the calls since the clear. */
function changes(before: Watch, after: Watch): string[] {
  const out: string[] = [];
  for (const name of Object.keys(after.tables)) if (before.tables[name] !== after.tables[name]) out.push(`table ${name}`);
  if (before.grant !== after.grant) out.push('the expired grant');
  if (before.notice !== after.notice) out.push('the restart notice');
  if (before.latches !== after.latches) out.push('latches');
  if (before.episodes !== after.episodes) out.push('episodes');
  if (transitions.length > 0) out.push(`${transitions.length} transition(s)`);
  if (FORBIDDEN() > 0) out.push(`${FORBIDDEN()} forbidden call(s)`);
  return out;
}

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  const { setMockDb } = (await import('@/lib/db/db-instance')) as unknown as { setMockDb: (d: Database.Database) => void };
  setMockDb(db);
  autoYes.clearAllAutoYesStates();
  evidence.clearLastKnownStatuses();
  clearWaitingEpisodes();
  upsertWorktree(db, { id: WT, name: WT, path: env.worktree, repositoryPath: env.worktree, repositoryName: 'Repo', cliToolId: 'antigravity' });
  upsertWorktree(db, { id: OTHER, name: OTHER, path: env.home, repositoryPath: env.home, repositoryName: 'Other', cliToolId: 'claude' });
  setAgentInstances(db, WT, [
    { id: 'antigravity', cliTool: 'antigravity', alias: 'Antigravity', order: 0 },
    { id: 'agy', cliTool: 'antigravity', alias: 'agy-main', order: 1 },
    { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 2 },
  ]);
  recordWorktreeAlias(db, OLD_ID, WT);
  createMessage(db, {
    worktreeId: WT,
    role: 'assistant',
    content: 'Proceed?',
    messageType: 'prompt',
    promptData: { type: 'yes_no', question: 'Proceed?', status: 'pending', options: ['yes', 'no'] },
    timestamp: new Date(Date.now() - 5_000),
    cliToolId: 'antigravity',
    instanceId: 'agy',
  });
  const past = Date.now() - 10 * HOUR;
  vi.spyOn(Date, 'now').mockReturnValue(past);
  autoYes.setAutoYesEnabled(...(GRANT.slice(0, 2) as [string, 'claude']), true, HOUR, undefined, 'claude');
  vi.mocked(Date.now).mockRestore();
  autoYes.seedServerRestartNotice({ worktreeId: OTHER, cliToolId: 'codex', instanceId: 'codex', enabledAt: past, expiresAt: past + HOUR }, past);
  evidence.observeStatusEvidence(autoYes.buildCompositeKey(OTHER, 'claude', 'claude'), { status: 'running', reason: 'x', evidence: 'positive' }, past);
  observeWaitingEdge({ worktreeId: OTHER, cliToolId: 'claude', instanceId: 'claude', waiting: true, now: past });
  transitions = [];
  unsubscribe = [onWaitingTransition((t) => transitions.push(t)), onWaitingEpisodeTransition((t) => transitions.push(t))];
  for (const fn of [autoYes.getAutoYesState, autoYes.disableAutoYes, evidence.observeStatusEvidence, chatDb.markPendingPromptsAsAnswered]) vi.mocked(fn).mockClear();
  observed.starts = 0;
  requests = [];
  oldServer = false;
  global.fetch = vi.fn(dispatch) as unknown as typeof fetch;
});

afterEach(() => {
  for (const off of unsubscribe) off();
  autoYes.clearAllAutoYesStates();
  evidence.clearLastKnownStatuses();
  clearWaitingEpisodes();
  db.close();
});

const args = (worktreeId: string, instance: string): string[] => [worktreeId, 'summarize README.md', '--instance', instance, '--headless'];
const RESOLVE = (id: string, instance: string): FakeRequest => ({
  method: 'GET',
  path: `/api/worktrees/${id}/resolve-target`,
  search: `?instance=${instance}&with=path`,
});

describe('the planted state is what a careless read rewrites (positive controls)', () => {
  it('the planted state is there: the grant enabled past its deadline, the notice past its deadline', () => {
    expect(autoYes.peekAutoYesState(...GRANT)).toMatchObject({ enabled: true });
    expect(autoYes.peekAutoYesState(...NOTICE)).toMatchObject({ enabled: false, stopReason: 'server-restart' });
    expect(latches().size).toBeGreaterThan(0);
    expect(episodes.size).toBeGreaterThan(0);
  });

  it('t4\'s read, GET /api/worktrees?includeStatus=0, rewrites the grant to expired and drops the notice', async () => {
    const before = watch();
    expect((await dispatch('http://127.0.0.1:3999/api/worktrees?includeStatus=0')).status).toBe(200);
    expect(autoYes.peekAutoYesState(...GRANT)).toMatchObject({ enabled: false, stopReason: 'expired' });
    expect(autoYes.peekAutoYesState(...NOTICE)).toBeNull();
    expect(changes(before, watch())).toEqual(expect.arrayContaining(['the expired grant', 'the restart notice']));
  });

  it('GET /api/worktrees/wt1 answers the pending prompt', async () => {
    const before = watch();
    expect((await dispatch(`http://127.0.0.1:3999/api/worktrees/${WT}`)).status).toBe(200);
    expect(changes(before, watch())).toContain('table chat_messages');
  });

  it('the watch itself: resolve-target with=path changes nothing', async () => {
    const before = watch();
    expect((await dispatch(`http://127.0.0.1:3999/api/worktrees/${WT}/resolve-target?instance=agy&with=path`)).status).toBe(200);
    expect(changes(before, watch())).toEqual([]);
  });
});

describe('ask --headless: I11-a・b・d (rca-4698-r2 §1-5)', () => {
  interface Row {
    name: string;
    exit: number;
    agy: number;
    requests: (wt: string) => FakeRequest[];
    prepare: () => Promise<string[]>;
  }
  const rows: Row[] = [
    {
      name: '33: a Schedule — no request at all',
      exit: 33,
      agy: 0,
      requests: () => [],
      prepare: async () => {
        setOrigin('schedule');
        return args(WT, 'agy');
      },
    },
    {
      name: '33 × a wrong target too: 33, not 2, and no request',
      exit: 33,
      agy: 0,
      requests: () => [],
      prepare: async () => {
        setOrigin('schedule');
        return args(WT, 'claude');
      },
    },
    { name: '2: an id not on the roster', exit: 2, agy: 0, requests: () => [RESOLVE(WT, 'no-such-instance')], prepare: async () => args(WT, 'no-such-instance') },
    { name: '2: an instance of another tool', exit: 2, agy: 0, requests: () => [RESOLVE(WT, 'claude')], prepare: async () => args(WT, 'claude') },
    {
      name: '2: the worktree\'s path is not a directory here',
      exit: 2,
      agy: 0,
      requests: () => [RESOLVE(WT, 'agy')],
      prepare: async () => {
        db.prepare('UPDATE worktrees SET path = ? WHERE id = ?').run(`${env.worktree}-gone`, WT);
        return args(WT, 'agy');
      },
    },
    {
      name: '2: an older server (no worktreePath) — refused, the list is not read',
      exit: 2,
      agy: 0,
      requests: () => [RESOLVE(WT, 'agy')],
      prepare: async () => {
        oldServer = true;
        return args(WT, 'agy');
      },
    },
    {
      name: '35: the seat is held by another process',
      exit: 35,
      agy: 0,
      requests: () => [RESOLVE(WT, 'agy')],
      prepare: async () => {
        await spawnLiveHolder(env.lockRoot);
        return args(WT, 'agy');
      },
    },
    {
      name: '35: the last run ended 10 s ago',
      exit: 35,
      agy: 0,
      requests: () => [RESOLVE(WT, 'agy')],
      prepare: async () => {
        writeState(env.lockRoot, { startedAt: Date.now() - 20_000, endedAt: Date.now() - 10_000 });
        return args(WT, 'agy');
      },
    },
    { name: '0: an earlier worktree id (codex r2 P2-4) runs in the worktree', exit: 0, agy: 1, requests: () => [RESOLVE(OLD_ID, 'agy')], prepare: async () => args(OLD_ID, 'agy') },
    { name: '0: a run', exit: 0, agy: 1, requests: () => [RESOLVE(WT, 'agy')], prepare: async () => args(WT, 'agy') },
  ];

  it.each(rows)('$name', async (row) => {
    const argv = await row.prepare();
    const before = watch();
    const result = await runAsk(argv);
    expect({ exit: result.exit, head: result.head }).toMatchObject({ exit: row.exit });
    expect({ requests, changed: changes(before, watch()) }).toEqual({ requests: row.requests(WT), changed: [] });
    expect(launchesOf(env.ctrl)).toHaveLength(row.agy);
    if (row.agy > 0) expect(launchesOf(env.ctrl)[0].cwd).toBe(fs.realpathSync(env.worktree));
  });

  it('an older server is said as such: exit 2, "the server is too old"', async () => {
    oldServer = true;
    const result = await runAsk(args(WT, 'agy'));
    expect(result.exit).toBe(2);
    expect(result.head).toBe(
      'Error: --headless: the server did not answer the worktree\'s path (resolve-target with=path); it is older than this CLI. Update and restart the server. Nothing was started.',
    );
  });
});

describe('the API: without `with` the route answers as before (rca-4698-r2 §1-6 2)', () => {
  const get = async (search: string): Promise<{ status: number; text: string }> => {
    const response = await getResolveTarget(new NextRequest(new URL(`http://127.0.0.1:3999/api/worktrees/${WT}/resolve-target${search}`)), {
      params: Promise.resolve({ id: WT }),
    });
    return { status: response.status, text: await response.text() };
  };

  it('capture\'s shape (?instance=): the four fields, nothing else, byte for byte', async () => {
    expect(await get('?instance=agy')).toEqual({ status: 200, text: '{"cliToolId":"antigravity","instanceId":"agy","resolvedBy":"roster","conflict":null}' });
  });

  it('send\'s shape (?instance=&cliTool=): unchanged', async () => {
    expect(await get('?instance=claude&cliTool=claude')).toEqual({ status: 200, text: '{"cliToolId":"claude","instanceId":"claude","resolvedBy":"roster","conflict":null}' });
  });

  it('with=path adds the canonical worktreeId and the row\'s path, also for an earlier id', async () => {
    const response = await getResolveTarget(new NextRequest(new URL(`http://127.0.0.1:3999/api/worktrees/${OLD_ID}/resolve-target?instance=agy&with=path`)), {
      params: Promise.resolve({ id: OLD_ID }),
    });
    expect(await response.json()).toEqual({ cliToolId: 'antigravity', instanceId: 'agy', resolvedBy: 'roster', conflict: null, worktreeId: WT, worktreePath: env.worktree });
  });

  it('another `with` value adds nothing', async () => {
    expect(await get('?instance=agy&with=other')).toEqual({ status: 200, text: '{"cliToolId":"antigravity","instanceId":"agy","resolvedBy":"roster","conflict":null}' });
  });
});

/**
 * I11 on the wire (t6, pm-answer-4698-t5-r3 §1; codex r3 P1-1): the invariant is the requests that
 * REACH the server — not the calls the CLI makes. A real HTTP server on 127.0.0.1 and an ephemeral
 * port (never 3000) answers resolve-target as the row says: 200 (the real route), a 307 / 301 / 308
 * whose Location is the list (`GET /api/worktrees?includeStatus=0`, t4's read that rewrites the
 * expired grant), or no answer at all. Whatever reaches it is counted, and anything other than
 * resolve-target is answered by the real routes, so a followed redirect shows in the watch. The
 * CLI dials it with the real `fetch` (the fence of tests/setup.ts lets an ephemeral port through).
 * 597ffe626 follows the redirects: two requests and the grant rewritten (red).
 */
describe('I11 on the wire: at most one request reaches the server, and nothing changes (t6)', () => {
  type Mode = '200' | '307' | '301' | '308' | 'silent';
  let wire: string[] = [];
  let mode: Mode = '200';
  let httpServer: import('node:http').Server | null = null;
  const held: import('node:http').ServerResponse[] = [];

  beforeEach(async () => {
    const { restoreFetch } = await import('../../../helpers/mock-api');
    restoreFetch();
    const http = await import('node:http');
    wire = [];
    mode = '200';
    httpServer = http.createServer((req, res) => {
      wire.push(`${req.method} ${req.url}`);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const resolving = url.pathname.endsWith('/resolve-target');
      if (resolving && mode === 'silent') {
        held.push(res);
        return;
      }
      if (resolving && mode !== '200') {
        res.writeHead(Number(mode), { Location: '/api/worktrees?includeStatus=0', 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      void dispatch(`http://127.0.0.1:3999${req.url}`, { method: req.method, headers: req.headers as Record<string, string> }).then(async (answer) => {
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(await answer.text());
      });
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as import('node:net').AddressInfo).port;
    if (port === 3000) throw new Error('the ephemeral port came out as 3000');
    vi.stubEnv('CM_PORT', String(port));
    vi.stubEnv('CM_BIND', '127.0.0.1');
  });

  afterEach(async () => {
    for (const res of held.splice(0)) res.destroy();
    httpServer?.closeAllConnections();
    await new Promise<void>((resolve) => (httpServer ? httpServer.close(() => resolve()) : resolve()));
    httpServer = null;
  });

  const rows: Array<{ name: string; mode: Mode; exit: number; agy: number; extra?: string[] }> = [
    { name: '200: the one read, then the run', mode: '200', exit: 0, agy: 1 },
    { name: '(red) 307 to the list: exit 2, the Location is not followed', mode: '307', exit: 2, agy: 0 },
    { name: '(red) 301 to the list: exit 2, the Location is not followed', mode: '301', exit: 2, agy: 0 },
    { name: '(red) 308 to the list: exit 2, the Location is not followed', mode: '308', exit: 2, agy: 0 },
    { name: 'no answer: 124 at --timeout (opus r3 P3: the pre-start 124 row)', mode: 'silent', exit: 124, agy: 0, extra: ['--timeout', '1'] },
  ];

  it.each(rows)('$name', async (row) => {
    mode = row.mode;
    const before = watch();
    const result = await runAsk([...args(WT, 'agy'), ...(row.extra ?? [])]);
    expect({ exit: result.exit, wire, changed: changes(before, watch()) }).toEqual({
      exit: row.exit,
      wire: [`GET /api/worktrees/${WT}/resolve-target?instance=agy&with=path`],
      changed: [],
    });
    expect(launchesOf(env.ctrl)).toHaveLength(row.agy);
    if (row.mode !== '200' && row.mode !== 'silent') {
      expect(result.head).toMatch(new RegExp(`^Error: --headless: the server answered resolve-target with a redirect \\(${row.mode}`));
    }
  });

  it('(red) the wall clock an hour ahead of the command\'s start: the read still has its --timeout (S8)', async () => {
    const { runHeadlessAsk } = await import('../../../../src/cli/commands/ask-headless');
    const { monotonicNow } = await import('@/lib/antigravity/headless-lock');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const startedAtMonotonic = monotonicNow();
    await runHeadlessAsk(WT, 'summarize README.md', { instance: 'agy', headless: true, timeout: '30' }, {
      startedAt: Date.now() - HOUR,
      startedAtMonotonic,
      parseTimeout: (raw) => Number(raw),
    });
    const exit = process.exitCode;
    process.exitCode = undefined;
    expect({ exit, wire }).toEqual({ exit: 0, wire: [`GET /api/worktrees/${WT}/resolve-target?instance=agy&with=path`] });
  });

  it('(red) the wall clock an hour behind the command\'s start, the server silent: 124 at --timeout, not an hour later (S8)', async () => {
    const { runHeadlessAsk } = await import('../../../../src/cli/commands/ask-headless');
    const { monotonicNow } = await import('@/lib/antigravity/headless-lock');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mode = 'silent';
    const startedAtMonotonic = monotonicNow();
    const outcome = await Promise.race([
      runHeadlessAsk(WT, 'summarize README.md', { instance: 'agy', headless: true, timeout: '1' }, {
        startedAt: Date.now() + HOUR,
        startedAtMonotonic,
        parseTimeout: (raw) => Number(raw),
      }).then(() => 'answered'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 4_000)),
    ]);
    const exit = process.exitCode;
    process.exitCode = undefined;
    expect({ outcome, exit }).toEqual({ outcome: 'answered', exit: 124 });
  });
});

/**
 * I11 on the wire, the fourth time (t7, pm-answer-4698-t5-r3 「r4 の STOP への答え」; codex r4 P1-1,
 * enabler-4698-transport): undici's `fetch` resends a body-less GET answered 421 on a new
 * connection, `redirect: 'manual'` or not. The headless read is therefore ONE `node:http` request
 * (`ApiClient.getOnce`, `agent: false`), every status answered as it is and judged by the CLI, no
 * automatic follow or resend. The server here counts TCP connections (`connection`) and HTTP
 * requests (`request`) apart; anything but resolve-target is answered by the real routes, so a
 * second request shows in the watch too. `fetch` is wrapped by a plain counting function (not a
 * mock): the headless path calls it 0 times.
 *
 * Which rows carry the negative control against fccdac8ee (its `fetch`): 421 (two HTTP requests and
 * two TCP connections), 407 (undici makes it a network error: exit 1, not the status' 99) and every
 * row's `fetch` count (1, not 0). 401 / 408 / the closed connections are one request under fetch too:
 * they are not "fixed" by this change, they pin that node:http keeps them so.
 */
describe('I11 on the wire, the fourth time: one node:http request whatever the answer (t7)', () => {
  type Mode = '200' | '421' | '401' | '407' | '408' | 'close-on-accept' | 'close-mid-response';
  let wire: string[] = [];
  let tcp = 0;
  let mode: Mode = '200';
  let fetchCalls = 0;
  let httpServer: import('node:http').Server | null = null;
  let realFetch: typeof fetch;

  beforeEach(async () => {
    const { restoreFetch } = await import('../../../helpers/mock-api');
    restoreFetch();
    realFetch = globalThis.fetch;
    fetchCalls = 0;
    globalThis.fetch = ((...a: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      return realFetch(...a);
    }) as typeof fetch;
    const http = await import('node:http');
    wire = [];
    tcp = 0;
    mode = '200';
    httpServer = http.createServer((req, res) => {
      wire.push(`${req.method} ${req.url}`);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const resolving = url.pathname.endsWith('/resolve-target');
      if (resolving && mode === 'close-mid-response') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
        res.write('{"cliToolId":"anti');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      if (resolving && mode !== '200') {
        res.writeHead(Number(mode), { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `answered ${mode}` }));
        return;
      }
      void dispatch(`http://127.0.0.1:3999${req.url}`, { method: req.method, headers: req.headers as Record<string, string> }).then(async (answer) => {
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(await answer.text());
      });
    });
    httpServer.on('connection', (socket) => {
      tcp += 1;
      if (mode === 'close-on-accept') socket.destroy();
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as import('node:net').AddressInfo).port;
    if (port === 3000) throw new Error('the ephemeral port came out as 3000');
    vi.stubEnv('CM_PORT', String(port));
    vi.stubEnv('CM_BIND', '127.0.0.1');
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    httpServer?.closeAllConnections();
    await new Promise<void>((resolve) => (httpServer ? httpServer.close(() => resolve()) : resolve()));
    httpServer = null;
  });

  const READ = `GET /api/worktrees/${WT}/resolve-target?instance=agy&with=path`;
  const rows: Array<{ name: string; mode: Mode; exit: number; agy: number; http: string[] }> = [
    { name: '(red: fetch 1) 200: the one read on node:http, then the run', mode: '200', exit: 0, agy: 1, http: [READ] },
    { name: '(red) 421: answered as it is (99), not resent — one request, one connection', mode: '421', exit: 99, agy: 0, http: [READ] },
    { name: '(red: fetch 1) 401: answered as it is (2)', mode: '401', exit: 2, agy: 0, http: [READ] },
    { name: '(red) 407: answered as it is (99), not a network error', mode: '407', exit: 99, agy: 0, http: [READ] },
    { name: '(red: fetch 1) 408: answered as it is (99), not resent', mode: '408', exit: 99, agy: 0, http: [READ] },
    { name: '(red: fetch 1) closed on accept: a network failure (1), no request, one connection', mode: 'close-on-accept', exit: 1, agy: 0, http: [] },
    { name: '(red: fetch 1) closed in the middle of the answer: a network failure (1), not resent', mode: 'close-mid-response', exit: 1, agy: 0, http: [READ] },
  ];

  it.each(rows)('$name', async (row) => {
    mode = row.mode;
    const before = watch();
    const result = await runAsk(args(WT, 'agy'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect({ exit: result.exit, http: wire, tcp, fetchCalls, changed: changes(before, watch()) }).toEqual({
      exit: row.exit,
      http: row.http,
      tcp: 1,
      fetchCalls: 0,
      changed: [],
    });
    expect(launchesOf(env.ctrl)).toHaveLength(row.agy);
  });
});
