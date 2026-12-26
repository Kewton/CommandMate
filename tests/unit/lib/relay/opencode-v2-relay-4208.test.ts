/**
 * An OpenCode V2 reply reaches the relay that asked for it (Issue #4208).
 *
 * The checks run against the same world:
 *  - the first table: the path (ordinary sync, recovery) × how the turn ended ×
 *    the run (first, second);
 *  - the second table: the scene of requests and rows around the read × the path;
 *  - the third table: the parent/child sessions and unreadable-session scenes ×
 *    the path;
 *  - the saved-row table: rows already in History around the old key and the
 *    recovery caps × the path;
 *  - the key-visibility table: key readers × key kinds;
 *  - the known-limitation describe: child finished before the parent, then B
 *    sent while the parent still writes (both paths).
 *
 * Every row runs against the real relay ledger (an in-memory SQLite DB with the
 * real migrations), the real bound relay and delivery, the real history writer,
 * a loopback fake V2 server and a fake requester input field. The watch on
 * `onRelayTurnCompleted` passes every call straight through to the real
 * implementation and only counts them (a scene can make it throw).
 *
 * An observation is one value: the bodies sent to the requester, the watch's
 * call count, the keys of the rows written, the model-change notices, the warn
 * and error names, the answers, and for the third table which sessions and
 * messages were read. The expectations are in the oracle next door.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import { defineTableTest } from '@tests/helpers/table-test';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { runMigrations } from '@/lib/db/db-migrations';
import { createMessage, RELAY_REQUEST_ID_PREFIX } from '@/lib/db/chat-db';
import { createRelay, getRelayById } from '@/lib/db/relay-db';
import { reserveRelaySend, type RelaySendBinding } from '@/lib/relay/relay-bind';
import { resetRelayServerBootId } from '@/lib/relay/relay-boot';
import { opencodeV2AuthorizationHeader } from '@/lib/hooks/sources/opencode-v2/client';
import {
  recoverOpencodeV2History,
  resetOpencodeV2HistoryQueue,
  syncOpencodeV2History,
} from '@/lib/hooks/sources/opencode-v2/history';
import {
  OPENCODE_V2_DIR_ENV,
  readOpencodeV2Password,
  writeOpencodeV2Password,
} from '@/lib/hooks/sources/opencode-v2/secrets';
import {
  openOpencodeV2Subscription,
  resetOpencodeV2Subscriptions,
  setOpencodeV2HistoryRecoveryRetryDelaysForTests,
} from '@/lib/hooks/sources/opencode-v2/subscription';
import type { AgentInstanceRef } from '@/lib/hooks/sources/types';
import {
  clearAgentStopEvents,
  discardAgentEventState,
  onAgentModelChange,
  recordAgentReportedModel,
  type AgentModelChange,
} from '@/lib/session/agent-event-state';
import { clearWaitingEpisodes } from '@/lib/session/waiting-episode-state';
import { ingestOpencodeV2Event } from '@/lib/hooks/sources/opencode-v2/ingest';
import { opencodeV2AgentEventSource } from '@/lib/hooks/sources/opencode-v2/source';
import { getPublishedAgentTurn } from '@/lib/session/agent-event-turn';
import { isAgentAuthoredMarkdown, resolveAgentTurnKey } from '@/types/agent-transcript';
import { pickLatestReply, replyCandidates } from '@/cli/utils/reply-ledger';
import type { PromptMessageResponse } from '@/cli/types/api-responses';
import {
  ENDINGS,
  KEY_KINDS,
  KEY_READERS,
  PATHS,
  ROUNDS,
  SAVED_SCENES,
  SCENES,
  SESSION_SCENES,
  SUBSCRIPTION_LASTS,
  expectedKeyReading,
  expectedLimitObservation,
  expectedObservation,
  expectedSavedObservation,
  expectedSceneObservation,
  expectedSessionObservation,
  expectedStalePageLimitObservation,
  expectedSubscriptionObservation,
  type Ending,
  type KeyKind,
  type KeyReader,
  type LimitObservation,
  type Observation,
  type Path,
  type RecoveryAnswer,
  type Round,
  type SavedObservation,
  type SavedScene,
  type Scene,
  type SceneObservation,
  type SessionObservation,
  type SessionScene,
  type StalePageLimitObservation,
  type SubscriptionLast,
  type SubscriptionObservation,
} from './opencode-v2-relay-4208.oracle';

// Real sockets and a 500 ms reconnect backoff: room for a loaded machine.
vi.setConfig({ testTimeout: 15_000 });

let db: Database.Database;
const sendUserMessage = vi.fn();
const findRelayHoldReason = vi.fn();
const { mockLogger } = vi.hoisted(() => {
  const mockLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    withContext: vi.fn().mockReturnThis(),
  };
  return { mockLogger };
});
const relayWatch = vi.hoisted(() => ({
  calls: [] as unknown[][],
  throwOnCall: false,
  neverSettles: false,
}));

vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessage(...args),
}));
vi.mock('@/lib/relay/relay-readiness', () => ({
  findRelayHoldReason: (...args: unknown[]) => findRelayHoldReason(...args),
}));
vi.mock('@/lib/logger', () => ({ createLogger: vi.fn(() => mockLogger) }));
vi.mock('@/lib/relay/relay-triggers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/relay/relay-triggers')>();
  return {
    ...actual,
    onRelayTurnCompleted: (...args: Parameters<typeof actual.onRelayTurnCompleted>) => {
      relayWatch.calls.push(args);
      if (relayWatch.throwOnCall) throw new Error('watched relay trigger throws');
      if (relayWatch.neverSettles) return new Promise<void>(() => {});
      actual.onRelayTurnCompleted(...args);
    },
  };
});

const { evaluateRelayAfterSend, pumpRelayDeliveries, resetRelayDeliveryState } =
  await import('@/lib/relay/relay-delivery');
await import('@/lib/relay/relay-triggers');

const REQUESTER = { worktreeId: 'wt-a', instanceId: 'claude' };
const WORKER = { worktreeId: 'wt-b', instanceId: 'opencode-v2' };
const TARGET: AgentInstanceRef = {
  worktreeId: 'wt-b',
  cliToolId: 'opencode-v2',
  instanceId: 'opencode-v2',
};
const TARGET_SECOND: AgentInstanceRef = {
  worktreeId: 'wt-b',
  cliToolId: 'opencode-v2',
  instanceId: 'opencode-v2-2',
};

const SESSION = 'ses_4208root';
const SESSION_SECOND = 'ses_4208second';
const SESSION_CHILD = 'ses_4208child';
const SESSION_GRANDCHILD = 'ses_4208grand';
const SESSION_CYCLE_A = 'ses_4208a';
const SESSION_CYCLE_B = 'ses_4208b';
const SESSION_CYCLE_C = 'ses_4208c';
const chainSession = (index: number): string => `ses_4208chain${index}`;
const USER_ID = 'msg_4208u0001';
const NEXT_USER_ID = 'msg_4208u0002';
const BASE = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RELAY_OPENED_AT = BASE + 4_000;
const BOUNDARY_AT = BASE + 5_000;
const TURN_AT = BASE + 10_000;
const ASSISTANT_AT = BASE + 10_100;
const COMPLETED_AT = BASE + 12_000;
const NEXT_USER_AT = BASE + 12_100;
const IDLE_AT = BASE + 12_001;

/** One session as the fake V2 server answers it. */
interface Conversation {
  /** Newest-first pages; page k answers `cursor=p<k>`. */
  pages: Record<string, unknown>[][];
  /** Present on a child session. */
  parentID?: string;
  /** Statuses consumed by `GET /api/session/{id}`; exhausted leaves 200. */
  sessionStatuses?: number[];
  /** Statuses consumed by `GET /api/session/{id}/message`; exhausted leaves 200. */
  messageStatuses?: number[];
  /** A page index that answers 500, or null. */
  failPage?: number | null;
}

interface FakeV2Server {
  readonly port: number;
  readonly sessionReads: string[];
  readonly messageReads: Array<{ sessionId: string; cursor: string | null }>;
  readonly streams: ServerResponse[];
  close(): Promise<void>;
}

async function startFakeServer(
  target: AgentInstanceRef,
  conversationMap: Map<string, Conversation>
): Promise<FakeV2Server> {
  const sessionReads: string[] = [];
  const messageReads: Array<{ sessionId: string; cursor: string | null }> = [];
  const streams: ServerResponse[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const password = readOpencodeV2Password(target);
    if (password === null || req.headers.authorization !== opencodeV2AuthorizationHeader(password)) {
      res.writeHead(401);
      res.end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/openapi.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (url.pathname === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      streams.push(res);
      return;
    }
    if (url.pathname === '/api/permission/request' || url.pathname === '/api/form') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    const match = /^\/api\/session\/([^/]+)(\/message)?$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const sessionId = decodeURIComponent(match[1]);
    const conversation = conversationMap.get(sessionId);
    if (!conversation) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (match[2] !== '/message') {
      sessionReads.push(sessionId);
      const status = conversation.sessionStatuses?.shift() ?? 200;
      if (status !== 200) {
        res.writeHead(status);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            id: sessionId,
            ...(conversation.parentID !== undefined ? { parentID: conversation.parentID } : {}),
          },
        })
      );
      return;
    }
    const status = conversation.messageStatuses?.shift() ?? 200;
    if (status !== 200) {
      res.writeHead(status);
      res.end();
      return;
    }
    const cursor = url.searchParams.get('cursor');
    const pageIndex = cursor === null ? 0 : Number(cursor.slice(1));
    messageReads.push({ sessionId, cursor });
    if (conversation.failPage === pageIndex) {
      res.writeHead(500);
      res.end();
      return;
    }
    const next = pageIndex + 1 < conversation.pages.length ? `p${pageIndex + 1}` : null;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        data: conversation.pages[pageIndex] ?? [],
        cursor: { previous: 'p', next },
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const listenPort = typeof address === 'object' && address ? address.port : 0;
  return {
    port: listenPort,
    sessionReads,
    messageReads,
    streams,
    close: () =>
      new Promise<void>((resolve) => {
        for (const stream of streams) stream.destroy();
        server.close(() => resolve());
      }),
  };
}

function userMessage(id: string, text: string, created: number): Record<string, unknown> {
  return { id, type: 'user', time: { created }, text, files: [], agents: [] };
}

function assistantMessage(
  id: string,
  created: number,
  completed: number | null,
  finish: string | null,
  content: unknown[]
): Record<string, unknown> {
  return {
    id,
    type: 'assistant',
    time: completed === null ? { created } : { created, completed },
    agent: 'build',
    model: { id: 'scripted', providerID: 'probe', variant: 'low' },
    content,
    ...(finish === null ? {} : { finish }),
  };
}

function textAssistant(
  id: string,
  created: number,
  completed: number,
  finish: string,
  text: string
): Record<string, unknown> {
  return assistantMessage(id, created, completed, finish, [{ type: 'text', text }]);
}

function idleMessage(id: string, created: number, outcome: string): Record<string, unknown> {
  return { id, type: 'idle', time: { created }, outcome };
}

const timeAt = (offset: number): number => BASE + offset;

function messagesOldestFirst(ending: Ending): Record<string, unknown>[] {
  switch (ending) {
    case 'normal':
      return [
        userMessage(USER_ID, 'CASE STEER1', TURN_AT),
        assistantMessage('msg_4208a0001', ASSISTANT_AT, COMPLETED_AT, 'stop', [
          { type: 'text', text: 'OK STEER1 done.' },
        ]),
        idleMessage('msg_4208i0001', IDLE_AT, 'succeeded'),
      ];
    case 'tool-calls-user':
      return [
        userMessage(USER_ID, 'CASE LOOP', TURN_AT),
        assistantMessage('msg_4208a0001', ASSISTANT_AT, COMPLETED_AT, 'tool-calls', [
          { type: 'text', text: 'first step 1' },
          {
            type: 'tool',
            id: 'call_4208',
            name: 'read',
            executed: false,
            state: {
              status: 'completed',
              title: 'read probe.txt',
              input: { path: 'probe.txt' },
            },
          },
        ]),
        userMessage(NEXT_USER_ID, 'CASE STEER1', NEXT_USER_AT),
      ];
    case 'stop-user':
      return [
        userMessage(USER_ID, 'CASE SHORT12', TURN_AT),
        assistantMessage('msg_4208a0001', ASSISTANT_AT, COMPLETED_AT, 'stop', [
          { type: 'text', text: 'OK SHORT12 done.' },
        ]),
        userMessage(NEXT_USER_ID, 'CASE STEER2', NEXT_USER_AT),
      ];
    case 'rejected':
      return [
        userMessage(USER_ID, 'CASE EDIT', TURN_AT),
        assistantMessage('msg_4208a0001', ASSISTANT_AT, COMPLETED_AT, 'error', [
          {
            type: 'tool',
            id: 'call_4208',
            name: 'write',
            executed: false,
            state: {
              status: 'error',
              input: { path: 'probe.txt', content: 'hello' },
              error: { type: 'aborted', message: 'The user declined this tool call' },
            },
          },
        ]),
        userMessage(NEXT_USER_ID, 'CASE AFTERREJECT', NEXT_USER_AT),
      ];
    case 'open':
      return [
        userMessage(USER_ID, 'CASE LOOP', TURN_AT),
        assistantMessage('msg_4208a0001', ASSISTANT_AT, null, 'tool-calls', [
          { type: 'text', text: 'still working' },
        ]),
      ];
    case 'empty':
      return [
        userMessage(USER_ID, 'CASE FAIL', TURN_AT),
        assistantMessage('msg_4208a0001', ASSISTANT_AT, COMPLETED_AT, 'error', []),
        idleMessage('msg_4208i0001', IDLE_AT, 'failed'),
      ];
    default:
      throw new Error(`unknown ending: ${String(ending)}`);
  }
}

function configureConversation(ending: Ending): void {
  conversations.set(SESSION, {
    pages: [messagesOldestFirst(ending).reverse()],
  });
}

function insertWorktree(id: string, cliToolId: string): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`
  ).run(id, id, `/cm-4208/${id}`, cliToolId, BASE);
}

function seedBoundRelaySend(): void {
  const relay = createRelay(db, {
    from: REQUESTER,
    to: WORKER,
    hops: 1,
    expiresAt: BASE + DAY_MS,
    now: RELAY_OPENED_AT,
    bindMode: 'bound',
  });
  const reserved = reserveRelaySend(
    db,
    {
      relayId: relay.id,
      worktreeId: WORKER.worktreeId,
      cliToolId: TARGET.cliToolId,
      instanceId: WORKER.instanceId,
      hooksReportTurns: true,
      readTurn: () => ({ open: false, generation: null }),
    },
    BOUNDARY_AT
  );
  if (!reserved.ok) throw new Error(`relay reservation refused: ${reserved.refusal.code}`);
  const binding = reserved.binding;
  binding.begin(null);
  binding.hooks().beforeInput(new Date(BOUNDARY_AT), 'input_start');
  const ownRow = createMessage(db, {
    worktreeId: WORKER.worktreeId,
    role: 'user',
    content: 'please review',
    messageType: 'normal',
    timestamp: new Date(BOUNDARY_AT + 50),
    cliToolId: TARGET.cliToolId,
    instanceId: WORKER.instanceId,
  });
  if (binding.finish({ kind: 'sent', messageId: ownRow.id, generationAfter: null }) !== 'sent') {
    throw new Error('relay send did not settle as sent');
  }
  evaluateRelayAfterSend(relay.id);
}

function assistantRowKeys(): string[] {
  const rows = db
    .prepare(
      `SELECT request_id AS requestId FROM chat_messages
       WHERE worktree_id = ? AND role = 'assistant'
       ORDER BY rowid ASC`
    )
    .all(WORKER.worktreeId) as Array<{ requestId: string | null }>;
  return rows.map((row) => row.requestId ?? '');
}

function assistantSavedRows(): Array<{ content: string; at: number }> {
  const rows = db
    .prepare(
      `SELECT content, timestamp FROM chat_messages
       WHERE worktree_id = ? AND role = 'assistant'
       ORDER BY rowid ASC`
    )
    .all(WORKER.worktreeId) as Array<{ content: string; timestamp: number }>;
  return rows.map((row) => ({ content: row.content, at: row.timestamp - BASE }));
}

const SETTLE_ROUNDS = 20;

async function settle(): Promise<void> {
  for (let i = 0; i < SETTLE_ROUNDS; i += 1) {
    await vi.dynamicImportSettled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await pumpRelayDeliveries();
  }
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readUnavailableReasons(): string[] {
  return mockLogger.warn.mock.calls
    .filter(([event]) => String(event) === 'opencode-v2-history-unavailable')
    .map(([, data]) => {
      if (typeof data !== 'object' || data === null) return '';
      const reason = (data as { reason?: unknown }).reason;
      return typeof reason === 'string' ? reason : '';
    });
}

let dir = '';
let port = 0;
let conversations = new Map<string, Conversation>();
let servers: FakeV2Server[] = [];
let fake: FakeV2Server | null = null;
let modelChanges: AgentModelChange[] = [];
let unsubscribeModel: (() => void) | null = null;

beforeEach(async () => {
  dir = makeTempDir('cm-4208-relay-');
  vi.stubEnv(OPENCODE_V2_DIR_ENV, `${dir}/opencode-v2`);
  writeOpencodeV2Password(TARGET);
  writeOpencodeV2Password(TARGET_SECOND);
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  insertWorktree('wt-a', 'claude');
  insertWorktree('wt-b', 'opencode-v2');
  resetRelayDeliveryState();
  resetRelayServerBootId();
  resetOpencodeV2HistoryQueue();
  resetOpencodeV2Subscriptions();
  setOpencodeV2HistoryRecoveryRetryDelaysForTests([50, 50, 50]);
  clearWaitingEpisodes();
  clearAgentStopEvents();
  discardAgentEventState(TARGET.worktreeId, TARGET.cliToolId, TARGET.instanceId);
  discardAgentEventState(
    TARGET_SECOND.worktreeId,
    TARGET_SECOND.cliToolId,
    TARGET_SECOND.instanceId
  );
  discardAgentEventState('wt-a', 'claude', 'claude');
  relayWatch.calls.length = 0;
  relayWatch.throwOnCall = false;
  relayWatch.neverSettles = false;
  modelChanges = [];
  unsubscribeModel = onAgentModelChange((change) => {
    if (change.worktreeId === TARGET.worktreeId) modelChanges.push(change);
  });
  recordAgentReportedModel(
    TARGET.worktreeId,
    TARGET.cliToolId,
    TARGET.instanceId,
    'earlier-model',
    BASE - 1_000
  );
  recordAgentReportedModel(
    TARGET_SECOND.worktreeId,
    TARGET_SECOND.cliToolId,
    TARGET_SECOND.instanceId,
    'earlier-model',
    BASE - 1_000
  );
  modelChanges = [];
  sendUserMessage.mockReset();
  sendUserMessage.mockResolvedValue({ ok: true, message: { id: 'delivered-1' } });
  findRelayHoldReason.mockReset();
  findRelayHoldReason.mockResolvedValue(null);
  mockLogger.debug.mockClear();
  mockLogger.info.mockClear();
  mockLogger.warn.mockClear();
  mockLogger.error.mockClear();
  conversations = new Map();
  servers = [];
  fake = await startFakeServer(TARGET, conversations);
  servers.push(fake);
  port = fake.port;
});

afterEach(async () => {
  unsubscribeModel?.();
  unsubscribeModel = null;
  resetOpencodeV2HistoryQueue();
  resetOpencodeV2Subscriptions();
  setOpencodeV2HistoryRecoveryRetryDelaysForTests(null);
  for (const server of servers) await server.close();
  resetRelayDeliveryState();
  clearWaitingEpisodes();
  clearAgentStopEvents();
  discardAgentEventState(TARGET.worktreeId, TARGET.cliToolId, TARGET.instanceId);
  discardAgentEventState(
    TARGET_SECOND.worktreeId,
    TARGET_SECOND.cliToolId,
    TARGET_SECOND.instanceId
  );
  discardAgentEventState('wt-a', 'claude', 'claude');
  relayWatch.throwOnCall = false;
  relayWatch.neverSettles = false;
  vi.unstubAllEnvs();
  removeTempDir(dir);
  db.close();
});

async function run(row: Record<string, unknown>): Promise<Observation> {
  const path = row.path as Path;
  const ending = row.ending as Ending;
  const round = row.round as Round;

  configureConversation(ending);
  seedBoundRelaySend();

  const invoke = async (): Promise<number | RecoveryAnswer> =>
    path === 'sync'
      ? syncOpencodeV2History(TARGET, port, SESSION)
      : recoverOpencodeV2History(TARGET, port, SESSION);

  if (round === 'second') {
    await invoke();
    await settle();
    relayWatch.calls.length = 0;
    sendUserMessage.mockClear();
    mockLogger.warn.mockClear();
    mockLogger.error.mockClear();
    modelChanges = [];
  }

  const beforeRows = assistantRowKeys().length;
  const answer = await invoke();
  await settle();

  return {
    sent: sendUserMessage.mock.calls.map((call) => String((call[1] as { content: string }).content)),
    notified: relayWatch.calls.length,
    rows: assistantRowKeys().slice(beforeRows),
    saved: assistantSavedRows().slice(beforeRows),
    modelNotices: modelChanges.length,
    warns: mockLogger.warn.mock.calls.map(([event]) => String(event)),
    errors: mockLogger.error.mock.calls.map(([event]) => String(event)),
    syncAnswer: path === 'sync' ? (answer as number) : null,
    recoveryAnswer: path === 'recovery' ? (answer as RecoveryAnswer) : null,
  };
}

defineTableTest<Observation>({
  name: '[#4208] an OpenCode V2 sync or recovery × how the turn ended × a second run',
  axes: {
    path: {
      values: PATHS,
      neutral: 'sync',
      label: (value) => (value === 'recovery' ? 'recovery' : 'sync'),
    },
    ending: {
      values: ENDINGS,
      neutral: 'normal',
      label: (value) => {
        switch (value) {
          case 'normal':
            return 'idle-stop';
          case 'tool-calls-user':
            return 'next-user-after-tool-calls';
          case 'stop-user':
            return 'next-user-after-stop';
          case 'rejected':
            return 'next-user-after-error';
          case 'open':
            return 'open（対照）';
          case 'empty':
            return 'empty（対照）';
          default:
            return String(value);
        }
      },
    },
    round: {
      values: ROUNDS,
      neutral: 'first',
      label: (value) => (value === 'second' ? 'second（対照）' : 'first'),
    },
  },
  oracle: expectedObservation,
  run: (row) => run(row),
});

interface BoundRequestOptions {
  label: string;
  target?: AgentInstanceRef;
  prompt: string;
  at: number;
  openAtSend: boolean;
  confirm?: boolean;
  readTurn?: () => { open: boolean; generation: number | null };
}

interface BoundRequest {
  label: string;
  relayId: string;
  requestId: string;
  ownRowId: string;
  target: AgentInstanceRef;
  binding: RelaySendBinding | null;
}

function completeBoundRequest(request: BoundRequest): void {
  if (request.binding === null) return;
  const outcome = request.binding.finish({
    kind: 'sent',
    messageId: request.ownRowId,
    generationAfter: null,
  });
  if (outcome !== 'sent') throw new Error(`relay send settled as ${outcome}`);
  request.binding = null;
  evaluateRelayAfterSend(request.relayId);
}

function createBoundRequest(options: BoundRequestOptions): BoundRequest {
  const target = options.target ?? TARGET;
  const instanceId = target.instanceId ?? target.cliToolId;
  const relay = createRelay(db, {
    from: REQUESTER,
    to: { worktreeId: target.worktreeId, instanceId },
    hops: 1,
    expiresAt: BASE + DAY_MS,
    now: options.at - 1_000,
    bindMode: 'bound',
  });
  const reserved = reserveRelaySend(
    db,
    {
      relayId: relay.id,
      worktreeId: target.worktreeId,
      cliToolId: target.cliToolId,
      instanceId,
      hooksReportTurns: true,
      readTurn: options.readTurn ?? (() => ({ open: options.openAtSend, generation: null })),
    },
    options.at - 500
  );
  if (!reserved.ok) throw new Error(`relay reservation refused: ${reserved.refusal.code}`);
  const binding = reserved.binding;
  binding.begin(null);
  binding.hooks().beforeInput(new Date(options.at), 'input_start');
  const ownRow = createMessage(db, {
    worktreeId: target.worktreeId,
    role: 'user',
    content: options.prompt,
    messageType: 'normal',
    timestamp: new Date(options.at + 50),
    cliToolId: target.cliToolId,
    instanceId,
  });
  const request: BoundRequest = {
    label: options.label,
    relayId: relay.id,
    requestId: `${RELAY_REQUEST_ID_PREFIX}${relay.id}`,
    ownRowId: ownRow.id,
    target,
    binding,
  };
  if (options.confirm !== false) completeBoundRequest(request);
  return request;
}

function configureSession(
  map: Map<string, Conversation>,
  sessionId: string,
  oldestFirst: Record<string, unknown>[],
  extra: Partial<Conversation> = {}
): void {
  map.set(sessionId, { pages: [[...oldestFirst].reverse()], ...extra });
}

async function invokeHistoryPath(
  path: Path,
  target: AgentInstanceRef,
  portToUse: number,
  sessionId: string
): Promise<number | RecoveryAnswer> {
  return path === 'sync'
    ? syncOpencodeV2History(target, portToUse, sessionId)
    : recoverOpencodeV2History(target, portToUse, sessionId);
}

async function runScene(row: Record<string, unknown>): Promise<SceneObservation> {
  const scene = row.scene as Scene;
  const path = row.path as Path;
  const labels: string[] = [];
  const requestIdToLabel = new Map<string, string>();
  let pendingConfirm: BoundRequest | null = null;
  let sentBeforeConfirm: number | null = null;
  let syncAnswer: number | null = null;
  let recoveryAnswer: RecoveryAnswer | null = null;
  let readTarget: AgentInstanceRef = TARGET;
  let readPort = port;
  let readSession = SESSION;

  const add = (options: BoundRequestOptions): BoundRequest => {
    const request = createBoundRequest(options);
    labels.push(options.label);
    requestIdToLabel.set(request.requestId, options.label);
    return request;
  };

  switch (scene) {
    case 'before-and-after-boundary': {
      add({ label: 'A', prompt: 'request A', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208pre', 'before request', timeAt(5_000)),
        textAssistant('msg_4208preA', timeAt(5_100), timeAt(7_000), 'stop', 'before boundary'),
        idleMessage('msg_4208preI', timeAt(7_001), 'succeeded'),
        userMessage('msg_4208uA', 'request A', timeAt(10_100)),
        textAssistant('msg_4208uAA', timeAt(10_200), timeAt(12_000), 'stop', 'after boundary'),
        idleMessage('msg_4208uAI', timeAt(12_001), 'succeeded'),
      ]);
      break;
    }
    case 'two-turns-after-boundary': {
      add({ label: 'A', prompt: 'request A', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208u1', 'request A', timeAt(10_100)),
        textAssistant('msg_4208a1', timeAt(10_200), timeAt(11_000), 'stop', 'first after boundary'),
        idleMessage('msg_4208i1', timeAt(11_001), 'succeeded'),
        userMessage('msg_4208u2', 'follow-up', timeAt(11_100)),
        textAssistant('msg_4208a2', timeAt(11_200), timeAt(12_000), 'stop', 'second after boundary'),
        idleMessage('msg_4208i2', timeAt(12_001), 'succeeded'),
      ]);
      break;
    }
    case 'second-write-fails': {
      add({ label: 'A', prompt: 'request A', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208u1', 'request A', timeAt(10_100)),
        textAssistant('msg_4208a1', timeAt(10_200), timeAt(11_000), 'stop', 'first written'),
        idleMessage('msg_4208i1', timeAt(11_001), 'succeeded'),
        userMessage('msg_4208u2', 'follow-up', timeAt(11_100)),
        textAssistant('msg_4208a2', timeAt(11_200), timeAt(12_000), 'stop', 'second fails'),
        idleMessage('msg_4208i2', timeAt(12_001), 'succeeded'),
      ]);
      db.exec(
        `CREATE TRIGGER fail_second_history_row BEFORE INSERT ON chat_messages
         WHEN NEW.request_id = 'oc-turn:msg_4208u2'
         BEGIN SELECT RAISE(ABORT, 'write failed'); END`
      );
      break;
    }
    case 'sync-and-recovery-together': {
      add({ label: 'A', prompt: 'request A', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'request A', timeAt(10_100)),
        textAssistant('msg_4208uAA', timeAt(10_200), timeAt(12_000), 'stop', 'together answer'),
        idleMessage('msg_4208uAI', timeAt(12_001), 'succeeded'),
      ]);
      break;
    }
    case 'row-before-send-confirmed': {
      pendingConfirm = add({
        label: 'A',
        prompt: 'request A',
        at: timeAt(10_000),
        openAtSend: false,
        confirm: false,
      });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'request A', timeAt(10_100)),
        textAssistant('msg_4208uAA', timeAt(10_200), timeAt(12_000), 'stop', 'before confirm answer'),
        idleMessage('msg_4208uAI', timeAt(12_001), 'succeeded'),
      ]);
      break;
    }
    case 'notify-throws': {
      add({ label: 'A', prompt: 'request A', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'request A', timeAt(10_100)),
        textAssistant('msg_4208uAA', timeAt(10_200), timeAt(12_000), 'stop', 'notify throws answer'),
        idleMessage('msg_4208uAI', timeAt(12_001), 'succeeded'),
      ]);
      break;
    }
    case 'second-instance': {
      db.prepare(
        `INSERT INTO agent_instances
          (worktree_id, instance_id, cli_tool_id, alias, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('wt-b', 'opencode-v2-2', 'opencode-v2', 'opencode-v2-2', 1, BASE);
      const conversations2 = new Map<string, Conversation>();
      const server2 = await startFakeServer(TARGET_SECOND, conversations2);
      servers.push(server2);
      add({
        label: 'instance-1',
        target: TARGET,
        prompt: 'first instance prompt',
        at: timeAt(10_000),
        openAtSend: false,
      });
      add({
        label: 'instance-2',
        target: TARGET_SECOND,
        prompt: 'second instance prompt',
        at: timeAt(10_500),
        openAtSend: false,
      });
      configureSession(conversations2, SESSION_SECOND, [
        userMessage('msg_4208inst2', 'second instance prompt', timeAt(10_600)),
        textAssistant(
          'msg_4208inst2A',
          timeAt(10_700),
          timeAt(12_000),
          'stop',
          'second instance answer'
        ),
        idleMessage('msg_4208inst2I', timeAt(12_001), 'succeeded'),
      ]);
      readTarget = TARGET_SECOND;
      readPort = server2.port;
      readSession = SESSION_SECOND;
      break;
    }
    case 'idle-closes-tool-calls': {
      add({ label: 'A', prompt: 'request A', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'request A', timeAt(10_100)),
        textAssistant('msg_4208uAA', timeAt(10_200), timeAt(11_000), 'tool-calls', 'idle keeps oc-turn'),
        idleMessage('msg_4208uAI', timeAt(11_001), 'succeeded'),
      ]);
      break;
    }
    case 'stop-after-tool-calls-then-user': {
      add({ label: 'A', prompt: 'request A', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'request A', timeAt(10_100)),
        textAssistant('msg_4208a1', timeAt(10_200), timeAt(10_300), 'tool-calls', 'step one'),
        textAssistant('msg_4208a2', timeAt(10_400), timeAt(11_000), 'stop', 'final answer'),
        userMessage('msg_4208uNext', 'next request', timeAt(11_100)),
      ]);
      break;
    }
    case 'next-request-in-tool-calls': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      add({ label: 'B', prompt: 'B prompt', at: timeAt(11_500), openAtSend: true });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208aA', timeAt(10_200), timeAt(11_000), 'tool-calls', 'A partial step'),
        userMessage('msg_4208uB', 'B prompt', timeAt(11_600)),
        textAssistant('msg_4208aB', timeAt(11_700), timeAt(13_500), 'stop', 'continued answer'),
        idleMessage('msg_4208iB', timeAt(13_501), 'succeeded'),
      ]);
      break;
    }
    case 'third-request-in-tool-calls': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      add({ label: 'B', prompt: 'B prompt', at: timeAt(11_500), openAtSend: true });
      add({ label: 'C', prompt: 'C prompt', at: timeAt(12_000), openAtSend: true });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208aA', timeAt(10_200), timeAt(11_000), 'tool-calls', 'A partial step'),
        userMessage('msg_4208uB', 'B prompt', timeAt(11_600)),
        textAssistant('msg_4208aB', timeAt(11_700), timeAt(12_500), 'tool-calls', 'B partial step'),
        userMessage('msg_4208uC', 'C prompt', timeAt(12_100)),
        textAssistant('msg_4208aC', timeAt(12_200), timeAt(13_500), 'stop', 'continued answer'),
        idleMessage('msg_4208iC', timeAt(13_501), 'succeeded'),
      ]);
      break;
    }
    case 'next-request-while-writing': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      add({ label: 'B', prompt: 'B prompt', at: timeAt(11_500), openAtSend: true });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208aA', timeAt(10_200), timeAt(12_000), 'stop', 'A answer'),
        userMessage('msg_4208uB', 'B prompt', timeAt(11_600)),
        textAssistant('msg_4208aB', timeAt(11_700), timeAt(13_000), 'stop', 'B answer'),
        idleMessage('msg_4208iB', timeAt(13_001), 'succeeded'),
      ]);
      break;
    }
    case 'failed-then-other-request': {
      add({ label: 'A', prompt: 'A failed prompt', at: timeAt(10_000), openAtSend: false });
      add({ label: 'B', prompt: 'B prompt', at: timeAt(11_500), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A failed prompt', timeAt(10_100)),
        assistantMessage('msg_4208aA', timeAt(10_200), timeAt(11_000), 'error', []),
        idleMessage('msg_4208iA', timeAt(11_001), 'failed'),
        userMessage('msg_4208uB', 'B prompt', timeAt(11_600)),
        textAssistant('msg_4208aB', timeAt(11_700), timeAt(13_000), 'stop', 'B answer'),
        idleMessage('msg_4208iB', timeAt(13_001), 'succeeded'),
      ]);
      break;
    }
    case 'failed-then-same-text-request': {
      add({ label: 'A', prompt: 'same prompt', at: timeAt(10_000), openAtSend: false });
      add({ label: 'B', prompt: 'same prompt', at: timeAt(11_500), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'same prompt', timeAt(10_100)),
        assistantMessage('msg_4208aA', timeAt(10_200), timeAt(11_000), 'error', []),
        idleMessage('msg_4208iA', timeAt(11_001), 'failed'),
        userMessage('msg_4208uB', 'same prompt', timeAt(11_600)),
        textAssistant('msg_4208aB', timeAt(11_700), timeAt(13_000), 'stop', 'B answer'),
        idleMessage('msg_4208iB', timeAt(13_001), 'succeeded'),
      ]);
      break;
    }
    case 'two-turns-one-read': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      add({ label: 'B', prompt: 'B prompt', at: timeAt(13_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208aA', timeAt(10_200), timeAt(12_000), 'stop', 'A answer'),
        idleMessage('msg_4208iA', timeAt(12_001), 'succeeded'),
        userMessage('msg_4208uB', 'B prompt', timeAt(13_100)),
        textAssistant('msg_4208aB', timeAt(13_200), timeAt(15_000), 'stop', 'B answer'),
        idleMessage('msg_4208iB', timeAt(15_001), 'succeeded'),
      ]);
      break;
    }
    case 'human-input-in-tool-calls': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208aA', timeAt(10_200), timeAt(11_000), 'tool-calls', 'A partial step'),
        userMessage('msg_4208uHuman', 'typed at the terminal', timeAt(11_600)),
        textAssistant('msg_4208aH', timeAt(11_700), timeAt(13_000), 'stop', 'continued answer'),
        idleMessage('msg_4208iH', timeAt(13_001), 'succeeded'),
      ]);
      break;
    }
    case 'missing-finish-after-tool-calls': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208aA', timeAt(10_200), timeAt(11_000), 'tool-calls', 'step one'),
        assistantMessage('msg_4208aB', timeAt(11_100), timeAt(12_000), null, [
          { type: 'text', text: 'final answer' },
        ]),
        userMessage('msg_4208uNext', 'next prompt', timeAt(12_100)),
      ]);
      break;
    }
    case 'unknown-finish-then-user': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant(
          'msg_4208aA',
          timeAt(10_200),
          timeAt(12_000),
          'paused-by-server',
          'unknown finish answer'
        ),
        userMessage('msg_4208uNext', 'next prompt', timeAt(12_100)),
      ]);
      break;
    }
    case 'notify-never-settles': {
      add({ label: 'A', prompt: 'A prompt', at: timeAt(10_000), openAtSend: false });
      configureSession(conversations, SESSION, [
        userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208aA', timeAt(10_200), timeAt(12_000), 'stop', 'A answer'),
        idleMessage('msg_4208iA', timeAt(12_001), 'succeeded'),
      ]);
      break;
    }
    default:
      throw new Error(`unknown scene: ${String(scene)}`);
  }

  relayWatch.throwOnCall = scene === 'notify-throws';
  relayWatch.neverSettles = scene === 'notify-never-settles';
  try {
    if (scene === 'sync-and-recovery-together') {
      const [syncResult, recoveryResult] = await Promise.all([
        syncOpencodeV2History(TARGET, port, SESSION),
        recoverOpencodeV2History(TARGET, port, SESSION),
      ]);
      syncAnswer = syncResult;
      recoveryAnswer = recoveryResult;
      await settle();
    } else if (scene === 'row-before-send-confirmed') {
      if (pendingConfirm === null) throw new Error('missing unconfirmed request');
      const answer = await invokeHistoryPath(path, readTarget, readPort, readSession);
      if (path === 'sync') syncAnswer = answer as number;
      else recoveryAnswer = answer as RecoveryAnswer;
      await settle();
      sentBeforeConfirm = sendUserMessage.mock.calls.length;
      completeBoundRequest(pendingConfirm);
      await settle();
    } else {
      const pending = invokeHistoryPath(path, readTarget, readPort, readSession);
      const answer =
        scene === 'notify-never-settles' ? await withDeadline(pending, 5_000) : await pending;
      if (path === 'sync') syncAnswer = answer as number | null;
      else recoveryAnswer = answer as RecoveryAnswer | null;
      await settle();
    }
  } finally {
    relayWatch.throwOnCall = false;
    relayWatch.neverSettles = false;
  }

  const delivered: Record<string, string[]> = {};
  for (const label of labels) delivered[label] = [];
  for (const call of sendUserMessage.mock.calls) {
    const params = call[1] as { content: string; requestId?: unknown };
    const label =
      typeof params.requestId === 'string' ? requestIdToLabel.get(params.requestId) : undefined;
    if (label !== undefined) delivered[label].push(String(params.content));
  }
  return {
    delivered,
    sentCount: sendUserMessage.mock.calls.length,
    sentBeforeConfirm,
    rows: assistantRowKeys(),
    notified: relayWatch.calls.length,
    notifySettled: relayWatch.calls.map((args) => args[3]),
    notifyInstances: relayWatch.calls.map((args) =>
      typeof args[2] === 'string' ? args[2] : null
    ),
    modelNotices: modelChanges.length,
    warns: mockLogger.warn.mock.calls.map(([event]) => String(event)),
    errors: mockLogger.error.mock.calls.map(([event]) => String(event)),
    syncAnswer,
    recoveryAnswer,
  };
}

const LIMIT_SCENES: ReadonlySet<string> = new Set([
  'next-request-while-writing',
  'failed-then-other-request',
  'failed-then-same-text-request',
  'human-input-in-tool-calls',
]);

defineTableTest<SceneObservation>({
  name: '[#4208] an OpenCode V2 history read × the scene of requests and rows around it',
  axes: {
    scene: {
      values: SCENES,
      neutral: 'before-and-after-boundary',
      label: (value) => `${String(value)}${LIMIT_SCENES.has(String(value)) ? '（限界）' : ''}`,
    },
    path: {
      values: PATHS,
      neutral: 'sync',
      label: (value) => (value === 'recovery' ? 'recovery' : 'sync'),
    },
  },
  exclude: [
    {
      when: (row) => row.scene === 'sync-and-recovery-together' && row.path === 'recovery',
      reason:
        'this scene calls the ordinary sync and the recovery together and is kept as one row',
    },
  ],
  oracle: expectedSceneObservation,
  run: (row) => runScene(row),
});

function closedSessionTurn(
  userId: string,
  assistantId: string,
  idleId: string,
  text: string
): Record<string, unknown>[] {
  return [
    userMessage(userId, 'A prompt', timeAt(10_100)),
    textAssistant(assistantId, timeAt(10_200), timeAt(12_000), 'stop', text),
    idleMessage(idleId, timeAt(12_001), 'succeeded'),
  ];
}

async function runSessionScene(row: Record<string, unknown>): Promise<SessionObservation> {
  const scene = row.scene as SessionScene;
  const path = row.path as Path;

  createBoundRequest({
    label: 'A',
    prompt: 'A prompt',
    at: timeAt(10_000),
    openAtSend: false,
  });
  if (fake === null) throw new Error('fake server not started');
  const primary = fake;
  const callIds: string[] = [];

  const configureRootClosed = (extra: Partial<Conversation> = {}): void => {
    configureSession(
      conversations,
      SESSION,
      closedSessionTurn('msg_4208rootU', 'msg_4208rootA', 'msg_4208rootI', 'parent answer'),
      extra
    );
  };
  const configureChildClosed = (extra: Partial<Conversation> = {}): void => {
    configureSession(
      conversations,
      SESSION_CHILD,
      closedSessionTurn('msg_4208childU', 'msg_4208childA', 'msg_4208childI', 'child answer'),
      extra
    );
  };
  const configureParentChain = (edges: number): void => {
    for (let index = 0; index <= edges; index += 1) {
      configureSession(
        conversations,
        chainSession(index),
        closedSessionTurn(
          `msg_4208chain${index}U`,
          `msg_4208chain${index}A`,
          `msg_4208chain${index}I`,
          `chain ${index} answer`
        ),
        index < edges ? { parentID: chainSession(index + 1) } : {}
      );
    }
    callIds.push(chainSession(0));
  };

  switch (scene) {
    case 'child-finished-parent-running': {
      configureSession(conversations, SESSION, [
        userMessage('msg_4208rootU', 'A prompt', timeAt(10_100)),
        textAssistant(
          'msg_4208rootA',
          timeAt(10_200),
          timeAt(11_000),
          'tool-calls',
          'parent still running'
        ),
      ]);
      configureChildClosed({ parentID: SESSION });
      callIds.push(SESSION_CHILD);
      break;
    }
    case 'parent-finished-while-disconnected': {
      configureRootClosed();
      configureChildClosed({ parentID: SESSION });
      callIds.push(SESSION_CHILD);
      break;
    }
    case 'child-then-root-same-path': {
      configureRootClosed();
      configureChildClosed({ parentID: SESSION });
      callIds.push(SESSION_CHILD, SESSION);
      break;
    }
    case 'grandchild-to-root': {
      configureRootClosed();
      configureChildClosed({ parentID: SESSION });
      configureSession(
        conversations,
        SESSION_GRANDCHILD,
        closedSessionTurn(
          'msg_4208grandU',
          'msg_4208grandA',
          'msg_4208grandI',
          'grandchild answer'
        ),
        { parentID: SESSION_CHILD }
      );
      callIds.push(SESSION_GRANDCHILD);
      break;
    }
    case 'parent-session-500': {
      configureRootClosed({ sessionStatuses: [500] });
      configureChildClosed({ parentID: SESSION });
      callIds.push(SESSION_CHILD);
      break;
    }
    case 'parent-cycle': {
      configureSession(
        conversations,
        SESSION_CYCLE_A,
        closedSessionTurn('msg_4208cycAU', 'msg_4208cycAA', 'msg_4208cycAI', 'cycle a answer'),
        { parentID: SESSION_CYCLE_B }
      );
      configureSession(
        conversations,
        SESSION_CYCLE_B,
        closedSessionTurn('msg_4208cycBU', 'msg_4208cycBA', 'msg_4208cycBI', 'cycle b answer'),
        { parentID: SESSION_CYCLE_C }
      );
      configureSession(
        conversations,
        SESSION_CYCLE_C,
        closedSessionTurn('msg_4208cycCU', 'msg_4208cycCA', 'msg_4208cycCI', 'cycle c answer'),
        { parentID: SESSION_CYCLE_A }
      );
      callIds.push(SESSION_CYCLE_A);
      break;
    }
    case 'long-parent-chain': {
      configureParentChain(12);
      break;
    }
    case 'ten-parent-edges': {
      configureParentChain(10);
      break;
    }
    case 'eleven-parent-edges': {
      configureParentChain(11);
      break;
    }
    case 'root-unreadable-twice': {
      configureRootClosed({ sessionStatuses: [500, 500] });
      callIds.push(SESSION);
      break;
    }
    case 'root-unreadable-once': {
      configureRootClosed({ sessionStatuses: [500] });
      callIds.push(SESSION);
      break;
    }
    case 'root-messages-unreadable': {
      configureRootClosed({ failPage: 0 });
      configureChildClosed({ parentID: SESSION });
      callIds.push(SESSION_CHILD);
      break;
    }
    case 'root-partial-pages-twice': {
      configureChildClosed({ parentID: SESSION });
      const newestPage = [
        userMessage('msg_4208rootU', 'A prompt', timeAt(10_100)),
        textAssistant('msg_4208rootA', timeAt(10_200), timeAt(12_000), 'stop', 'page zero answer'),
        idleMessage('msg_4208rootI', timeAt(12_001), 'succeeded'),
      ];
      const olderPage = [
        userMessage('msg_4208oldU', 'old prompt', timeAt(5_000)),
        textAssistant('msg_4208oldA', timeAt(5_100), timeAt(7_000), 'stop', 'old answer'),
        idleMessage('msg_4208oldI', timeAt(7_001), 'succeeded'),
      ];
      conversations.set(SESSION, {
        pages: [[...newestPage].reverse(), [...olderPage].reverse()],
        failPage: 1,
      });
      callIds.push(SESSION_CHILD, SESSION_CHILD);
      break;
    }
    case 'empty-parent-id': {
      configureRootClosed({ parentID: '' });
      callIds.push(SESSION);
      break;
    }
    default:
      throw new Error(`unknown session scene: ${String(scene)}`);
  }

  const answers: Array<number | RecoveryAnswer> = [];
  for (const sessionId of callIds) {
    answers.push(await invokeHistoryPath(path, TARGET, port, sessionId));
    await settle();
  }

  const sessionReadsRaw = [...primary.sessionReads];
  const sessionsRead = [...new Set(sessionReadsRaw)];
  const messageSessionIds = [...new Set(primary.messageReads.map((read) => read.sessionId))];
  const countScene =
    scene === 'parent-cycle' ||
    scene === 'root-unreadable-twice' ||
    scene === 'root-unreadable-once';
  return {
    delivered: sendUserMessage.mock.calls.map((call) =>
      String((call[1] as { content: string }).content)
    ),
    rows: assistantRowKeys(),
    notified: relayWatch.calls.length,
    modelNotices: modelChanges.length,
    warns: mockLogger.warn.mock.calls.map(([event]) => String(event)),
    unavailableReasons: readUnavailableReasons(),
    errors: mockLogger.error.mock.calls.map(([event]) => String(event)),
    answers,
    sessionsRead: scene === 'long-parent-chain' ? null : sessionsRead,
    sessionReadCount: countScene ? sessionReadsRaw.length : null,
    messagesRead: messageSessionIds,
  };
}

const SESSION_RECOVERY_ONLY: ReadonlySet<string> = new Set([
  'grandchild-to-root',
  'parent-session-500',
  'parent-cycle',
  'long-parent-chain',
  'ten-parent-edges',
  'eleven-parent-edges',
  'root-messages-unreadable',
  'root-partial-pages-twice',
]);

defineTableTest<SessionObservation>({
  name: '[#4208] parent/child and unreadable sessions × the path',
  axes: {
    scene: {
      values: SESSION_SCENES,
      neutral: 'parent-finished-while-disconnected',
      label: (value) => String(value),
    },
    path: {
      values: PATHS,
      neutral: 'sync',
      label: (value) => (value === 'recovery' ? 'recovery' : 'sync'),
    },
  },
  exclude: [
    {
      when: (row) => SESSION_RECOVERY_ONLY.has(String(row.scene)) && row.path === 'sync',
      reason:
        'the ordinary sync stops when the session is a child and never walks to the parent',
    },
  ],
  oracle: expectedSessionObservation,
  run: (row) => runSessionScene(row),
});

function sendSubscriptionFrame(stream: ServerResponse, frame: Record<string, unknown>): void {
  stream.write(`data: ${JSON.stringify(frame)}\n\n`);
}

async function runSubscriptionScene(
  row: Record<string, unknown>
): Promise<SubscriptionObservation> {
  const startedAt = Date.now();
  const last = row.last as SubscriptionLast;
  createBoundRequest({
    label: 'A',
    prompt: 'A prompt',
    at: timeAt(10_000),
    openAtSend: false,
  });
  if (fake === null) throw new Error('fake server not started');
  const primary = fake;

  configureSession(conversations, SESSION, [
    userMessage('msg_4208rootU', 'A prompt', timeAt(10_100)),
    textAssistant(
      'msg_4208rootA',
      timeAt(10_200),
      timeAt(11_000),
      'tool-calls',
      'parent still running'
    ),
  ]);
  if (last !== 'root') {
    configureSession(
      conversations,
      SESSION_CHILD,
      closedSessionTurn('msg_4208childU', 'msg_4208childA', 'msg_4208childI', 'child answer'),
      { parentID: SESSION }
    );
  }

  let events = 0;
  openOpencodeV2Subscription(
    TARGET,
    port,
    () => {
      events += 1;
    },
    (raw) => opencodeV2AgentEventSource.normalizeEvent(raw)
  );
  await waitFor('the first event stream', () => primary.streams.length >= 1);
  const stream = primary.streams[0];
  sendSubscriptionFrame(stream, {
    id: 'evt_4208sub_root_started',
    type: 'session.execution.started',
    data: { sessionID: SESSION },
  });
  if (last !== 'root') {
    sendSubscriptionFrame(stream, {
      id: 'evt_4208sub_child_started',
      type: 'session.execution.started',
      data: { sessionID: SESSION_CHILD },
    });
    sendSubscriptionFrame(stream, {
      id: 'evt_4208sub_child_succeeded',
      type: 'session.execution.succeeded',
      data: { sessionID: SESSION_CHILD },
    });
  }
  await waitFor('the frames sent before the drop', () => events >= (last === 'root' ? 1 : 3));

  configureSession(
    conversations,
    SESSION,
    closedSessionTurn('msg_4208rootU', 'msg_4208rootA', 'msg_4208rootI', 'parent answer'),
    last === 'child-parent-unreadable'
      ? { sessionStatuses: Array.from({ length: 100 }, () => 500) }
      : {}
  );
  primary.streams[0].end();

  // Do not throw here: on timeout return the current values so the row fails by value.
  const deadline = Math.min(Date.now() + 8_000, startedAt + 13_000);
  while (
    Date.now() < deadline &&
    sendUserMessage.mock.calls.length === 0 &&
    !mockLogger.warn.mock.calls.some(
      ([event]) => String(event) === 'opencode-v2-history-recovery-failed'
    )
  ) {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 400));
  await settle();

  return {
    delivered: sendUserMessage.mock.calls.map((call) =>
      String((call[1] as { content: string }).content)
    ),
    rows: assistantRowKeys(),
    notified: relayWatch.calls.length,
    modelNotices: modelChanges.length,
    connections: primary.streams.length,
    rootMessageReads: primary.messageReads.filter((read) => read.sessionId === SESSION).length,
    historyWarns: mockLogger.warn.mock.calls
      .map(([event]) => String(event))
      .filter((name) => name.startsWith('opencode-v2-history-')),
    unavailableReasons: readUnavailableReasons(),
    errors: mockLogger.error.mock.calls.map(([event]) => String(event)),
  };
}

defineTableTest<SubscriptionObservation>({
  name: '[#4208] a reply that ended while the stream was down × the last frame before the drop',
  axes: {
    last: {
      values: SUBSCRIPTION_LASTS,
      neutral: 'root',
      label: (value) => String(value),
    },
  },
  oracle: expectedSubscriptionObservation,
  run: (row) => runSubscriptionScene(row),
});

function seedSavedAssistantRow(requestId: string, text: string, timestamp: number): void {
  createMessage(db, {
    worktreeId: TARGET.worktreeId,
    role: 'assistant',
    content: text,
    messageType: 'normal',
    timestamp: new Date(timestamp),
    cliToolId: TARGET.cliToolId,
    instanceId: TARGET.instanceId,
    requestId,
  });
}

function savedTurnMessages(
  userId: string,
  assistantId: string,
  idleId: string,
  createdBase: number,
  text: string
): Record<string, unknown>[] {
  return [
    userMessage(userId, 'old prompt', createdBase),
    textAssistant(assistantId, createdBase + 100, createdBase + 400, 'stop', text),
    idleMessage(idleId, createdBase + 401, 'succeeded'),
  ];
}

async function runSavedScene(row: Record<string, unknown>): Promise<SavedObservation> {
  const scene = row.scene as SavedScene;
  const path = row.path as Path;

  createBoundRequest({
    label: 'A',
    prompt: 'A prompt',
    at: timeAt(10_000),
    openAtSend: false,
  });

  if (scene === 'preexisting-old-key') {
    configureSession(conversations, SESSION, [
      userMessage('msg_4208s1u1', 'old prompt', timeAt(2_000)),
      textAssistant('msg_4208s1a1', timeAt(2_100), timeAt(5_000), 'tool-calls', 'partial old'),
      userMessage('msg_4208s1u2', 'next prompt', timeAt(6_000)),
    ]);
    seedSavedAssistantRow('oc-turn:msg_4208s1u1', 'old row one', timeAt(5_000));
  } else if (scene === 'oldest-page-oc-part') {
    const t1 = savedTurnMessages('msg_4208pg1U', 'msg_4208pg1A', 'msg_4208pg1I', timeAt(500), 'old turn 1');
    const t2 = [
      userMessage('msg_4208pg2U', 'old prompt', timeAt(1_500)),
      textAssistant('msg_4208pg2A', timeAt(1_600), timeAt(2_000), 'tool-calls', 'old turn 2'),
    ];
    const t3 = savedTurnMessages('msg_4208pg3U', 'msg_4208pg3A', 'msg_4208pg3I', timeAt(2_500), 'old turn 3');
    const t4 = savedTurnMessages('msg_4208pg4U', 'msg_4208pg4A', 'msg_4208pg4I', timeAt(3_500), 'old turn 4');
    const t5 = savedTurnMessages('msg_4208pg5U', 'msg_4208pg5A', 'msg_4208pg5I', timeAt(4_500), 'old turn 5');
    const t6 = savedTurnMessages('msg_4208pg6U', 'msg_4208pg6A', 'msg_4208pg6I', timeAt(5_500), 'old turn 6');
    conversations.set(SESSION, {
      pages: [
        [...t6].reverse(),
        [...t5].reverse(),
        [...t4].reverse(),
        [...t3].reverse(),
        [...t2].reverse(),
        [...t1].reverse(),
      ],
    });
    seedSavedAssistantRow('oc-turn:msg_4208pg1U', 'old turn 1', timeAt(1_000));
    seedSavedAssistantRow('oc-part:msg_4208pg2U', 'old turn 2', timeAt(2_000));
    seedSavedAssistantRow('oc-turn:msg_4208pg3U', 'old turn 3', timeAt(3_000));
    seedSavedAssistantRow('oc-turn:msg_4208pg4U', 'old turn 4', timeAt(4_000));
    seedSavedAssistantRow('oc-turn:msg_4208pg5U', 'old turn 5', timeAt(5_000));
    seedSavedAssistantRow('oc-turn:msg_4208pg6U', 'old turn 6', timeAt(6_000));
  } else {
    const oldestFirst: Record<string, unknown>[] = [
      userMessage('msg_4208c1U', 'old prompt', timeAt(10)),
      textAssistant('msg_4208c1A', timeAt(20), timeAt(30), 'tool-calls', 'old turn 1'),
    ];
    seedSavedAssistantRow('oc-part:msg_4208c1U', 'old turn 1', timeAt(30));
    for (let n = 2; n <= 51; n += 1) {
      const start = timeAt(n * 100);
      oldestFirst.push(
        userMessage(`msg_4208c${n}U`, 'old prompt', start),
        textAssistant(`msg_4208c${n}A`, start + 10, start + 20, 'stop', `old turn ${n}`),
        idleMessage(`msg_4208c${n}I`, start + 21, 'succeeded')
      );
      seedSavedAssistantRow(`oc-turn:msg_4208c${n}U`, `old turn ${n}`, start + 20);
    }
    conversations.set(SESSION, { pages: [[...oldestFirst].reverse()] });
  }

  const answer = await invokeHistoryPath(path, TARGET, port, SESSION);
  await settle();
  return {
    delivered: sendUserMessage.mock.calls.map((call) =>
      String((call[1] as { content: string }).content)
    ),
    rows: assistantRowKeys(),
    notified: relayWatch.calls.length,
    warns: mockLogger.warn.mock.calls.map(([event]) => String(event)),
    errors: mockLogger.error.mock.calls.map(([event]) => String(event)),
    answers: [answer],
  };
}

const SAVED_RECOVERY_ONLY: ReadonlySet<string> = new Set([
  'oldest-page-oc-part',
  'oldest-of-51-oc-part',
]);

defineTableTest<SavedObservation>({
  name: '[#4208] already-saved rows around the recovery page and turn caps',
  axes: {
    scene: {
      values: SAVED_SCENES,
      neutral: 'preexisting-old-key',
      label: (value) =>
        value === 'preexisting-old-key' ? 'preexisting-old-key（対照）' : String(value),
    },
    path: {
      values: PATHS,
      neutral: 'sync',
      label: (value) => (value === 'recovery' ? 'recovery' : 'sync'),
    },
  },
  exclude: [
    {
      when: (row) => SAVED_RECOVERY_ONLY.has(String(row.scene)) && row.path === 'sync',
      reason: "these scenes measure the recovery path's page cap and 50-turn cap",
    },
  ],
  oracle: expectedSavedObservation,
  run: (row) => runSavedScene(row),
});

function runKeyReading(row: Record<string, unknown>): boolean | string | null {
  const reader = row.reader as KeyReader;
  const key = row.key as KeyKind;
  if (reader === 'reply-ledger') {
    const rows: PromptMessageResponse[] = [
      {
        id: 'row-reply-ledger',
        worktreeId: 'wt-a',
        role: 'assistant',
        content: 'old reply',
        timestamp: new Date(timeAt(10_000)).toISOString(),
        messageType: 'normal',
        requestId: key,
        archived: false,
      },
    ];
    return pickLatestReply(replyCandidates(rows, 0), true)?.requestId ?? null;
  }
  return reader === 'isAgentAuthoredMarkdown'
    ? isAgentAuthoredMarkdown(key)
    : resolveAgentTurnKey(key);
}

defineTableTest<boolean | string | null>({
  name: '[#4208] key readers × key kinds',
  axes: {
    reader: {
      values: KEY_READERS,
      neutral: 'isAgentAuthoredMarkdown',
      label: (value) =>
        value === 'reply-ledger' ? `${String(value)}（対照）` : String(value),
    },
    key: {
      values: KEY_KINDS,
      neutral: 'oc-turn:msg_x',
      label: (value) =>
        value === 'oc-part:msg_x' ? String(value) : `${String(value)}（対照）`,
    },
  },
  oracle: expectedKeyReading,
  run: (row) => runKeyReading(row),
});

function executionFrame(
  id: string,
  type: string,
  sessionID: string
): Record<string, unknown> {
  return { id, created: Date.now(), type, data: { sessionID } };
}

async function feedExecutionFrame(frame: Record<string, unknown>): Promise<void> {
  const event = opencodeV2AgentEventSource.normalizeEvent({
    payload: frame,
    receivedAt: Date.now(),
  });
  if (event === null) throw new Error(`frame did not normalize: ${String(frame.type)}`);
  await ingestOpencodeV2Event(TARGET, event, async () => {});
}

async function runLimitScene(path: Path): Promise<LimitObservation> {
  const readTurn = (): { open: boolean; generation: number | null } => {
    const turn = getPublishedAgentTurn(TARGET.worktreeId, TARGET.cliToolId, TARGET.instanceId);
    return {
      open: turn.openedAt !== null && turn.closedAt === null,
      generation: null,
    };
  };

  const requestA = createBoundRequest({
    label: 'A',
    prompt: 'A prompt',
    at: timeAt(10_000),
    openAtSend: false,
    readTurn,
  });
  await feedExecutionFrame(
    executionFrame('evt_4208_root_started', 'session.execution.started', SESSION)
  );
  const turnOpenAfterRootStarted = readTurn().open;
  await feedExecutionFrame(
    executionFrame('evt_4208_child_started', 'session.execution.started', SESSION_CHILD)
  );
  await feedExecutionFrame(
    executionFrame('evt_4208_child_succeeded', 'session.execution.succeeded', SESSION_CHILD)
  );
  const requestB = createBoundRequest({
    label: 'B',
    prompt: 'B prompt',
    at: timeAt(11_500),
    openAtSend: false,
    readTurn,
  });
  const turnOpenAtSendB = getRelayById(db, requestB.relayId)?.turnOpenAtSend ?? null;

  configureSession(conversations, SESSION, [
    userMessage('msg_4208limAu', 'A prompt', timeAt(10_100)),
    textAssistant('msg_4208limAa', timeAt(10_200), timeAt(13_000), 'stop', 'A answer'),
    userMessage('msg_4208limBu', 'B prompt', timeAt(11_600)),
    textAssistant('msg_4208limBa', timeAt(11_700), timeAt(15_000), 'stop', 'B answer'),
    idleMessage('msg_4208limBi', timeAt(15_001), 'succeeded'),
  ]);

  const answer = await invokeHistoryPath(path, TARGET, port, SESSION);
  await settle();

  const requestIdToLabel = new Map([
    [requestA.requestId, 'A'],
    [requestB.requestId, 'B'],
  ]);
  const delivered: Record<string, string[]> = { A: [], B: [] };
  for (const call of sendUserMessage.mock.calls) {
    const params = call[1] as { content: string; requestId?: unknown };
    const label =
      typeof params.requestId === 'string' ? requestIdToLabel.get(params.requestId) : undefined;
    if (label !== undefined) delivered[label].push(String(params.content));
  }
  return {
    delivered,
    turnOpenAfterRootStarted,
    turnOpenAtSendB,
    rows: assistantRowKeys(),
    notified: relayWatch.calls.length,
    warns: mockLogger.warn.mock.calls.map(([event]) => String(event)),
    errors: mockLogger.error.mock.calls.map(([event]) => String(event)),
    answers: [answer],
  };
}

describe('既知の限界。T2 で変える: 子が先に終わった後に B を送ると前の依頼の返事が断り書きなしで届く', () => {
  for (const path of PATHS) {
    it(`既知の限界。T2 で変える: ${path} でも B の turnOpenAtSend は false で、B に A answer が断り書きなしで届く`, async () => {
      const actual = await runLimitScene(path);
      expect(actual).toStrictEqual(expectedLimitObservation({ path }));
    });
  }
});

async function runStalePageLimitScene(): Promise<StalePageLimitObservation> {
  const requestA = createBoundRequest({
    label: 'A',
    prompt: 'A prompt',
    at: timeAt(10_000),
    openAtSend: false,
  });
  const requestB = createBoundRequest({
    label: 'B',
    prompt: 'B prompt',
    at: timeAt(11_500),
    openAtSend: false,
  });
  const pageOld = [
    userMessage('msg_4208uA', 'A prompt', timeAt(10_100)),
    textAssistant('msg_4208aA', timeAt(10_200), timeAt(11_000), 'stop', 'A answer'),
    idleMessage('msg_4208iA', timeAt(11_001), 'succeeded'),
  ];
  const pageNew = [
    userMessage('msg_4208uB', 'B prompt', timeAt(11_600)),
    textAssistant('msg_4208aB', timeAt(11_700), timeAt(13_000), 'stop', 'B answer'),
    idleMessage('msg_4208iB', timeAt(13_001), 'succeeded'),
  ];
  const conversation: Conversation = {
    pages: [[...pageNew].reverse(), [...pageOld].reverse()],
    failPage: 1,
  };
  conversations.set(SESSION, conversation);
  const answers: RecoveryAnswer[] = [];
  answers.push(await recoverOpencodeV2History(TARGET, port, SESSION));
  await settle();
  conversation.failPage = null;
  answers.push(await recoverOpencodeV2History(TARGET, port, SESSION));
  await settle();

  const requestIdToLabel = new Map([
    [requestA.requestId, 'A'],
    [requestB.requestId, 'B'],
  ]);
  const delivered: Record<string, string[]> = { A: [], B: [] };
  for (const call of sendUserMessage.mock.calls) {
    const params = call[1] as { content: string; requestId?: unknown };
    const label =
      typeof params.requestId === 'string' ? requestIdToLabel.get(params.requestId) : undefined;
    if (label !== undefined) delivered[label].push(String(params.content));
  }
  return {
    delivered,
    rows: assistantRowKeys(),
    notified: relayWatch.calls.length,
    warns: mockLogger.warn.mock.calls.map(([event]) => String(event)),
    errors: mockLogger.error.mock.calls.map(([event]) => String(event)),
    answers,
  };
}

describe('既知の限界: 回復で古いページだけ読めないと、前の依頼に次の依頼の返事が断り書きつきで届く', () => {
  it('既知の限界: 回復で古いページだけ読めないと、前の依頼に次の依頼の返事が断り書きつきで届く', async () => {
    const actual = await runStalePageLimitScene();
    expect(actual).toStrictEqual(expectedStalePageLimitObservation());
  });
});
