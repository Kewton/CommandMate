/**
 * Issue #4962 R2a: claim state x message-row state for POST /api/worktrees/:id/send.
 *
 * The table's expectations live in send-operation-row-4962.oracle.ts.
 * It is red before the row-lookup fix.
 *
 * @vitest-environment node
 */

import { inspect } from 'node:util';
import { vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { defineTableTest } from '@tests/helpers/table-test';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import type { SendOperationAnswer, SendOperationClaim } from '@/lib/session/send-operation-keys';
import {
  CLAIM_STATES,
  ROW_STATES,
  REQUEST_KEY,
  ROW_ID,
  FIRST_ID,
  SENT_ID,
  expectedObservation,
  type ClaimState,
  type RowState,
  type RowWarning,
  type Observation,
} from './send-operation-row-4962.oracle';

const mockState = vi.hoisted(() => ({
  makeClaim: null as null | (() => unknown),
  row: 'none',
  logs: [] as { level: string; args: unknown[] }[],
  sent: 0,
}));

const mockTools = vi.hoisted(() => {
  const isRunning = vi.fn(async (..._args: unknown[]) => true);
  const checkSessionOwnership = vi.fn(
    async (..._args: unknown[]): Promise<{ verdict: string; sessionPath?: string }> => ({
      verdict: 'absent',
    })
  );
  function fakeTool(id: string) {
    return {
      id,
      name: id,
      command: id,
      async isInstalled() { return true; },
      async isRunning(...args: unknown[]) { return isRunning(...args); },
      async startSession() {},
      async sendMessage() {},
      async killSession() {},
      getSessionName(worktreeId: string, instanceId?: string) {
        return `mcbd-${id}-${worktreeId}${instanceId && instanceId !== id ? `-${instanceId}` : ''}`;
      },
    };
  }
  return { checkSessionOwnership, fakeTool };
});

const mockSendUserMessage = vi.hoisted(() => vi.fn());

vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: { getInstance: () => ({ getTool: (id: string) => mockTools.fakeTool(id) }) },
}));
vi.mock('@/lib/cli-tools/base', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/base')>()),
  probeRunningSessionHookUrl: vi.fn(),
}));
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: (...args: unknown[]) => mockTools.checkSessionOwnership(...args),
}));
vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({
  isPaneBackAtShell: vi.fn(async () => false),
}));
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => mockSendUserMessage(...args),
}));
vi.mock('@/lib/session/send-operation-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session/send-operation-keys')>()),
  claimSendOperation: (..._args: unknown[]) => {
    if (!mockState.makeClaim) throw new Error('no claim for this row');
    return mockState.makeClaim() as SendOperationClaim;
  },
}));
vi.mock('@/lib/db/chat-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/chat-db')>();
  const actualFind = (
    actual as unknown as Record<string, (...args: unknown[]) => unknown>
  ).findUserMessageByOperationKey;
  return {
    ...actual,
    findUserMessageByOperationKey: (...args: unknown[]) => {
      if (mockState.row === 'throws') {
        throw new Error('row read failed 4962');
      }
      if (typeof actualFind !== 'function') {
        throw new Error('findUserMessageByOperationKey is not available');
      }
      return actualFind(...args);
    },
  };
});
vi.mock('@/lib/relay/relay-delivery', () => ({ evaluateRelayAfterSend: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
}));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const record = (level: string) => (...args: unknown[]) => {
    mockState.logs.push({ level, args });
  };
  const makeLogger = () => ({
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
    withContext: () => makeLogger(),
  });
  return { createLogger: () => makeLogger() };
});

declare module '@/lib/db/db-instance' {
  export function setMockDb(db: Database.Database | null): void;
}
vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database | null) => {
      mockDb = db;
    },
  };
});

import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';

const WT = 'wt-4962-r2a';
const REQUEST_TEXT = 'first line 4962\nsecond line 4962';

const ANSWER_201: SendOperationAnswer = {
  status: 201,
  body: { id: FIRST_ID, role: 'user', content: REQUEST_TEXT },
};
const ANSWER_UNKNOWN: SendOperationAnswer = {
  status: 500,
  body: { error: 'submit could not be confirmed', sendOutcome: 'unknown' },
};
const ANSWER_BARE_500: SendOperationAnswer = {
  status: 500,
  body: { error: 'Failed to send message' },
};
const ANSWER_NOT_SENT: SendOperationAnswer = {
  status: 409,
  body: { error: 'waiting', code: 'PROMPT_WAITING', sendOutcome: 'not_sent' },
};

interface SendParams {
  worktreeId: string;
  content: string;
  cliToolId: string;
  instanceId?: string;
  onAttempt?: (attempt: { state: string; reason: string }) => void;
}

let openDb: Database.Database | null = null;
const finished: number[] = [];

beforeEach(() => {
  mockSendUserMessage.mockImplementation(async (_db: unknown, params: SendParams) => {
    mockState.sent += 1;
    params.onAttempt?.({ state: 'sent', reason: 'submitted' });
    return {
      ok: true,
      message: {
        id: SENT_ID,
        worktreeId: params.worktreeId,
        role: 'user',
        content: params.content,
        cliToolId: params.cliToolId,
        instanceId: params.instanceId ?? params.cliToolId,
      },
    };
  });
});

afterEach(async () => {
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(null);
  if (openDb) {
    openDb.close();
    openDb = null;
  }
  mockState.makeClaim = null;
  mockState.row = 'none';
});

function insertRow(db: Database.Database, rowState: RowState): void {
  if (rowState === 'none') return;

  let content = REQUEST_TEXT;
  let cliToolId = 'claude';
  let instanceId = 'claude';
  let archived = 0;

  switch (rowState) {
    case 'same':
    case 'throws':
      break;
    case 'archived':
      archived = 1;
      break;
    case 'normalized':
      content = 'first line 4962  \r\nsecond line 4962\n';
      break;
    case 'after-brief':
      content =
        '<<<cmate-brief:0123abcd\nbrief line\ncmate-brief:0123abcd>>>\n\n' + REQUEST_TEXT;
      break;
    case 'other-body':
      content = 'another body 4962';
      break;
    case 'other-instance':
      instanceId = 'claude-2';
      break;
    case 'other-tool':
      cliToolId = 'codex';
      break;
  }

  db.prepare(
    `INSERT INTO chat_messages
       (id, worktree_id, role, content, timestamp, message_type, operation_keys,
        cli_tool_id, instance_id, archived)
     VALUES (?, ?, 'user', ?, 5000, 'normal', ?, ?, ?, ?)`
  ).run(ROW_ID, WT, content, REQUEST_KEY, cliToolId, instanceId, archived);
}

function isWaitClaim(claim: ClaimState): boolean {
  return (
    claim === 'wait-201' ||
    claim === 'wait-unknown' ||
    claim === 'wait-not-sent' ||
    claim === 'wait-timeout'
  );
}

// The row is added after the route starts waiting, so a lookup before waiting is red.
function delayedAnswer(
  db: Database.Database,
  rowState: RowState,
  answer: SendOperationAnswer | null
): Promise<SendOperationAnswer | null> {
  return new Promise((resolve) => {
    setTimeout(() => {
      insertRow(db, rowState);
      resolve(answer);
    }, 0);
  });
}

function buildClaim(
  claim: ClaimState,
  rowState: RowState,
  db: Database.Database
): SendOperationClaim {
  switch (claim) {
    case 'first':
      return {
        kind: 'first',
        finish: (answer) => {
          finished.push(answer.status);
        },
      };
    case 'untracked':
      return { kind: 'untracked' };
    case 'conflict':
      return { kind: 'conflict' };
    case 'replay-201':
      return { kind: 'replay', answer: ANSWER_201 };
    case 'replay-unknown':
      return { kind: 'replay', answer: ANSWER_UNKNOWN };
    case 'replay-bare-500':
      return { kind: 'replay', answer: ANSWER_BARE_500 };
    case 'wait-201':
      return { kind: 'wait', answer: delayedAnswer(db, rowState, ANSWER_201) };
    case 'wait-unknown':
      return { kind: 'wait', answer: delayedAnswer(db, rowState, ANSWER_UNKNOWN) };
    case 'wait-not-sent':
      return { kind: 'wait', answer: delayedAnswer(db, rowState, ANSWER_NOT_SENT) };
    case 'wait-timeout':
      return { kind: 'wait', answer: delayedAnswer(db, rowState, null) };
    default: {
      const exhaustive: never = claim;
      throw new Error(`Unexpected claim state: ${String(exhaustive)}`);
    }
  }
}

// The message text is searched in every log of every level, whatever its event name.
function collectWarnings(): RowWarning[] {
  const warnings: RowWarning[] = [];
  for (const { level, args } of mockState.logs) {
    const serialized = inspect(args, { depth: null, maxStringLength: null });
    if (['first line 4962', 'second line 4962', 'another body 4962'].some((text) => serialized.includes(text))) {
      warnings.push({ event: `message text in a ${level} log`, operationKey: null, messageId: null });
      continue;
    }

    const event = args[0];
    if (typeof event !== 'string' || !event.startsWith('send-operation-row-')) continue;
    if (level !== 'warn') {
      warnings.push({ event: `${event} logged as ${level}`, operationKey: null, messageId: null });
      continue;
    }

    const data = (
      typeof args[1] === 'object' && args[1] !== null ? args[1] : {}
    ) as Record<string, unknown>;
    warnings.push({
      event,
      operationKey: (data.operationKey as string | null | undefined) ?? null,
      messageId: (data.messageId as string | null | undefined) ?? null,
    });
  }
  return warnings;
}

async function run(row: Record<string, unknown>): Promise<Observation> {
  mockState.logs.length = 0;
  mockState.sent = 0;
  mockState.makeClaim = null;
  finished.length = 0;
  mockSendUserMessage.mockClear();
  clearSendAttempts();

  const claimState = row.claim as ClaimState;
  const rowState = row.row as RowState;
  mockState.row = rowState;

  const db = new Database(':memory:');
  openDb = db;
  runMigrations(db);
  upsertWorktree(db, {
    id: WT,
    name: WT,
    path: `/path/${WT}`,
    repositoryPath: '/repo',
    repositoryName: 'Repo',
  });
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);

  if (!isWaitClaim(claimState)) {
    insertRow(db, rowState);
  }
  mockState.makeClaim = () => buildClaim(claimState, rowState, db);

  const response = await sendRoute(
    new Request(`http://localhost:3000/api/worktrees/${WT}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: REQUEST_TEXT,
        cliToolId: 'claude',
        operationKey: REQUEST_KEY,
      }),
    }) as unknown as NextRequest,
    { params: Promise.resolve({ id: WT }) }
  );

  const body = (await response.json()) as Record<string, unknown>;

  return {
    status: response.status,
    code: typeof body.code === 'string' ? body.code : null,
    sendOutcome: typeof body.sendOutcome === 'string' ? body.sendOutcome : null,
    replayed: typeof body.replayed === 'boolean' ? body.replayed : null,
    id: typeof body.id === 'string' ? body.id : null,
    sent: mockState.sent,
    finished: [...finished],
    warnings: collectWarnings(),
  };
}

defineTableTest<Observation>({
  name: '[#4962 R2a] same operation key replays from the message row',
  axes: {
    claim: { values: CLAIM_STATES, neutral: 'first' },
    row: { values: ROW_STATES, neutral: 'none' },
  },
  oracle: expectedObservation,
  run,
});
