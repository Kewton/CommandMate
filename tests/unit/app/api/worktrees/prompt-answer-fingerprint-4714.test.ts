/**
 * Issue #4714 項目 1 through the prompt-answer routes (invariant (2)・(3)・(4)): `POST
 * /api/worktrees/:id/prompt-response` and `/respond` with one `operationKey` and a body that differs only
 * by a field carrying `1e400` (`JSON.parse` gives Infinity) against `null`. Before the fix the two bodies
 * were one fingerprint and the second request was answered with the first one's answer (`replayed:
 * true`), reaching nothing — and not refused. After it: 409 `SEND_OPERATION_KEY_CONFLICT`,
 * `sendOutcome: "not_sent"`, nothing delivered. The same body twice (both `1e400`) is still the first
 * one's answer again.
 *
 * The harness (mocks and the two shapes `pr:yes-no`・`rs:message-id`) is
 * `prompt-answer-routes-operation-key-4684.test.ts`'s: everything that would reach tmux, an agent's API
 * or `ps` is a `vi.fn`. The four other routes are `key-routes-fingerprint-4714.test.ts`.
 *
 * Red before the fix: the conflict rows (2). Green before the fix: the replay rows (2).
 *
 * @vitest-environment node
 */

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';

// ---------------------------------------------------------------------------
// Mocks: the readings and the deliveries are vi.fn; the fixture sets their answers.
// ---------------------------------------------------------------------------

let db: Database.Database;
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));

const isRunning = vi.fn(async (..._args: unknown[]) => true);
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: (tool: string) => ({
        id: tool,
        name: tool,
        getSessionName: (id: string, instanceId?: string) => `mcbd-${tool}-${id}${instanceId && instanceId !== tool ? `-${instanceId}` : ''}`,
        isRunning: (...args: unknown[]) => isRunning(...args),
      }),
    }),
  },
}));

const checkSessionOwnership = vi.fn(async (..._args: unknown[]): Promise<{ verdict: string; sessionPath: string | null }> =>
  ({ verdict: 'owned', sessionPath: '/tmp/wt' }));
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: (...args: unknown[]) => checkSessionOwnership(...args),
}));
const checkWorktreeSessionOwnership = vi.fn(async (..._args: unknown[]): Promise<{ verdict: string; sessionPath: string | null } | null> =>
  ({ verdict: 'owned', sessionPath: null }));
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: (...args: unknown[]) => checkWorktreeSessionOwnership(...args),
}));

const captureSessionOutputFresh = vi.fn(async (..._args: unknown[]): Promise<string> => 'FRAME');
vi.mock('@/lib/session/cli-session', () => ({
  captureSessionOutput: vi.fn(async () => 'FRAME'),
  captureSessionOutputFresh: (...args: unknown[]) => captureSessionOutputFresh(...args),
}));

/** The reading of a captured frame: the fixture's table, by the frame's text. */
const assessPromptAnswerability = vi.fn();
vi.mock('@/lib/polling/auto-yes-dialog-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/polling/auto-yes-dialog-gate')>()),
  assessPromptAnswerability: (...args: unknown[]) => assessPromptAnswerability(...args),
}));
const readCommandCodePlanReviewState = vi.fn((..._args: unknown[]): unknown => null);
vi.mock('@/lib/detection/tools/command-code/plan-review-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/detection/tools/command-code/plan-review-state')>()),
  readCommandCodePlanReviewState: (...args: unknown[]) => readCommandCodePlanReviewState(...args),
}));

const answerCommandCodePlanReview = vi.fn();
vi.mock('@/app/api/worktrees/[id]/prompt-response/plan-review', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/api/worktrees/[id]/prompt-response/plan-review')>()),
  answerCommandCodePlanReview: (...args: unknown[]) => answerCommandCodePlanReview(...args),
}));
const answerStructuredDecision = vi.fn();
vi.mock('@/lib/hooks/structured-decision-response', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/structured-decision-response')>()),
  answerStructuredDecision: (...args: unknown[]) => answerStructuredDecision(...args),
}));
const sendPromptAnswer = vi.fn(async (..._args: unknown[]): Promise<void> => undefined);
vi.mock('@/lib/prompt-answer-sender', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/prompt-answer-sender')>()),
  sendPromptAnswer: (...args: unknown[]) => sendPromptAnswer(...args),
}));
const screenAtSend = vi.fn(async (..._args: unknown[]) => ({ frame: 'FRAME', promptData: null, readMark: 0 }));
vi.mock('@/app/api/worktrees/[id]/respond/screen-at-send', () => ({
  screenAtSend: (...args: unknown[]) => screenAtSend(...args),
}));

const listPending = vi.fn();
vi.mock('@/lib/hooks/sources', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources')>()),
  getAgentEventSource: (cliToolId: string) => ({
    cliToolId,
    capabilities: { eventIdentity: 'permission-id', permissionReplyReleasesPrompt: false },
    listPending: (...args: unknown[]) => listPending(...args),
  }),
}));
const answerPendingDecisionWithReceipt = vi.fn();
vi.mock('@/lib/hooks/sources/pending-decisions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/pending-decisions')>()),
  answerPendingDecisionWithReceipt: (...args: unknown[]) => answerPendingDecisionWithReceipt(...args),
}));

const findToolPolicyDenial = vi.fn((..._args: unknown[]): unknown => null);
vi.mock('@/app/api/worktrees/[id]/send/send-tool-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-tool-policy')>()),
  findToolPolicyDenial: (...args: unknown[]) => findToolPolicyDenial(...args),
}));

const recordLedgerPromptResponse = vi.fn();
vi.mock('@/lib/polling/auto-yes-confirmation-ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/polling/auto-yes-confirmation-ledger')>()),
  recordLedgerPromptResponse: (...args: unknown[]) => recordLedgerPromptResponse(...args),
}));
const noteManualAnswerStarted = vi.fn((compositeKey: string) => ({ compositeKey, seq: 0, startedAt: 0, screen: null, settled: false }));
vi.mock('@/lib/polling/auto-yes-manual-answer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/polling/auto-yes-manual-answer')>()),
  noteManualAnswerStarted: (compositeKey: string) => noteManualAnswerStarted(compositeKey),
  noteManualSendStarting: vi.fn(),
  settleManualAnswer: vi.fn(),
  abandonManualSend: vi.fn(),
}));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', () => ({
  broadcastTerminalSnapshotAfterInteraction: vi.fn(async () => undefined),
  broadcastSessionStatus: vi.fn(),
}));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/tasks/task-transition-service', () => ({ applyEventToActiveTask: vi.fn() }));

import { runMigrations } from '@/lib/db/db-migrations';
import { createMessage, upsertWorktree } from '@/lib/db';
import { POST as promptResponseRoute } from '@/app/api/worktrees/[id]/prompt-response/route';
import { POST as respondRoute } from '@/app/api/worktrees/[id]/respond/route';
import { clearSendOperationKeys } from '@/lib/session/send-operation-keys';
import type { Worktree } from '@/types/models';

const WT = 'wt-4714-answers';

type Route = 'prompt-response' | 'respond';

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** A key of the agreed shape (`/^[A-Za-z0-9_-]{16,128}$/`), new for every call. */
const newKey = (): string => `op-${randomUUID().replace(/-/g, '')}`;

const YES_NO = { type: 'yes_no', question: 'Allow?', options: ['yes', 'no'], status: 'pending' };

/** The reading of the captured frame: a yes/no prompt on the screen. */
const YES_NO_READING = {
  promptCheck: { isPrompt: true, promptData: YES_NO, cleanContent: 'FRAME:yes-no', rawContent: 'FRAME:yes-no' },
  isCommandCodeQuestion: false,
  refusal: null,
  presence: { present: true, dialog: null, mode: 'legacy', gated: false },
};

function worktree(id: string): Worktree {
  return { id, name: id, path: `/tmp/${id}`, repositoryPath: '/tmp/repo', repositoryName: 'repo', cliToolId: 'opencode' };
}

/** The stored prompt row the `/respond` `messageId` shape answers. */
function storedPrompt(): string {
  return createMessage(db, {
    worktreeId: WT,
    role: 'assistant',
    content: 'Allow?',
    timestamp: new Date(),
    messageType: 'prompt',
    promptData: { type: 'yes_no', question: 'Allow?', options: ['yes', 'no'], status: 'pending' },
    cliToolId: 'claude',
  }).id;
}

/** How many times an answer reached the agent (`sendPromptAnswer` on both shapes here). */
function deliveries(): number {
  return sendPromptAnswer.mock.calls.length
    + answerCommandCodePlanReview.mock.calls.length
    + answerPendingDecisionWithReceipt.mock.calls.length;
}

/** The route's body of one answer (no key, no `note`). */
function bodyOf(route: Route): Record<string, unknown> {
  return route === 'prompt-response'
    ? { answer: 'yes', cliTool: 'claude', promptType: 'yes_no' }
    : { messageId: storedPrompt(), answer: 'yes' };
}

/**
 * POST the body with `note` written as the raw JSON `note` (`1e400` or `null`): `JSON.stringify`
 * cannot write `1e400`, so the text is put together by hand.
 */
async function post(route: Route, body: Record<string, unknown>, operationKey: string, note: '1e400' | 'null'): Promise<Answer> {
  const text = `${JSON.stringify({ ...body, operationKey }).slice(0, -1)},"note":${note}}`;
  const request = new Request(`http://localhost:3000/api/worktrees/${WT}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: text,
  });
  const handler = route === 'prompt-response' ? promptResponseRoute : respondRoute;
  const response = (await handler(request as unknown as NextRequest, { params: Promise.resolve({ id: WT }) })) as unknown as Response;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  upsertWorktree(db, worktree(WT));
  clearSendOperationKeys();
  vi.clearAllMocks();
  isRunning.mockImplementation(async () => true);
  checkSessionOwnership.mockImplementation(async () => ({ verdict: 'owned', sessionPath: '/tmp/wt' }));
  checkWorktreeSessionOwnership.mockImplementation(async () => ({ verdict: 'owned', sessionPath: null }));
  captureSessionOutputFresh.mockImplementation(async () => 'FRAME:yes-no');
  assessPromptAnswerability.mockImplementation(() => YES_NO_READING);
  readCommandCodePlanReviewState.mockImplementation(() => null);
  answerStructuredDecision.mockImplementation(async () => ({ kind: 'not-applicable', reason: 'no-pending-decision' }));
  sendPromptAnswer.mockImplementation(async () => undefined);
  screenAtSend.mockImplementation(async () => ({ frame: 'FRAME:yes-no', promptData: null, readMark: 0 }));
  listPending.mockImplementation(async () => []);
  findToolPolicyDenial.mockImplementation(() => null);
});

afterEach(() => {
  db.close();
  clearSendOperationKeys();
});

const ROUTE_NAMES: readonly Route[] = ['prompt-response', 'respond'];

describe('[#4714 項目 1] the prompt-answer routes: a body with 1e400 is not the body with null', () => {
  it.each(ROUTE_NAMES)('S10: /%s — the same key, note 1e400 then note null: 409 KEY_CONFLICT not_sent, the second not delivered', async (route) => {
    const key = newKey();
    const body = bodyOf(route);
    const first = await post(route, body, key, '1e400');
    expect(first.status).toBe(200);
    expect(deliveries()).toBe(1);

    const second = await post(route, body, key, 'null');

    expect(second).toEqual({
      status: 409,
      body: { error: expect.any(String), code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' },
    });
    expect(deliveries()).toBe(1);
  });

  it.each(ROUTE_NAMES)('S9: /%s — the same key, note 1e400 twice: the first one\'s answer again (replayed), delivered once', async (route) => {
    const key = newKey();
    const body = bodyOf(route);
    const first = await post(route, body, key, '1e400');
    expect(first.status).toBe(200);

    const second = await post(route, body, key, '1e400');

    expect(second).toEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect(deliveries()).toBe(1);
  });
});
