/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §3・§6): `POST /api/worktrees/:id/prompt-response`
 * and `/respond` with the body's `operationKey` — the same press arriving twice (Chromium's network
 * layer resends a POST on a dead pooled socket with the same body) reaches the agent once, and the
 * second request is answered with the first one's answer. The key, its memory (`__sendOperationKeys`)
 * and its answers are #4673's; the fingerprint carries the route's name and the body (no resolved
 * destination, Q6).
 *
 * T-P1 is the direct product (defineTableTest; oracle `./prompt-answer-routes-operation-key-4684.oracle`):
 * shape (§6-1, 11) × keyState (5) × first (2), less `refused × dup-in-flight` = 99 rows. Each row runs
 * its two requests twice: as the row says, and as its keyless twin (the same shape and first, the
 * second request without a key). The observation compares the two (the human's decision Q9).
 *
 * Mocks (§6, P2-2): everything that would reach tmux, an agent's API or `ps` is a `vi.fn` whose answer
 * the fixture sets — the deliveries (`sendPromptAnswer`, `answerCommandCodePlanReview`,
 * `answerStructuredDecision`, `answerPendingDecisionWithReceipt`), the readings before them (the
 * ownership checks, `isRunning`, the capture and its reading `assessPromptAnswerability`, the plan
 * review's reading, `screenAtSend`, the source's `listPending`, the tool policy) and the records (the
 * ledger, the manual-answer ticket, the poller, the broadcasts). The real ones are never called. The DB
 * is a fresh in-memory better-sqlite3 per run. A fixture is never put back after the first request:
 * the second sees the world the first left (a decision delivered is gone; a stored prompt answered is
 * answered).
 *
 * Red before the fix: T-P1's rows other than `none` (77) — the `dup-settled`/`dup-in-flight` rows on
 * the replay, and the `new`/`dup-expired` rows on `keysKept` alone (the oracle of §6-2 keeps 2 and 1
 * keys; today keeps none. §6-3 expected those rows green: the two readings of the design disagree,
 * reported), T-P1c, T-P2〜T-P5, T-P7〜T-P9, the keyed row of T-P11, T-P12. Green before the fix: T-P1's
 * `none` rows (22), T-P1b, T-P6, T-P10, T-P11's control, T-P13, T-P14.
 *
 * @vitest-environment node
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  expectedPromptAnswerKeyObservation,
  FIRSTS,
  KEY_STATES,
  SHAPES,
  type First,
  type KeyState,
  type PromptAnswerKeyObservation,
  type Shape,
} from './prompt-answer-routes-operation-key-4684.oracle';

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
import { createMessage, getWorktreeById, upsertWorktree } from '@/lib/db';
import { POST as promptResponseRoute } from '@/app/api/worktrees/[id]/prompt-response/route';
import { POST as respondRoute } from '@/app/api/worktrees/[id]/respond/route';
import {
  claimSendOperation,
  clearSendOperationKeys,
  SEND_OPERATION_KEYS_MAX,
  SEND_OPERATION_SETTLED_TTL_MS,
  sendOperationWaiterCountForTest,
} from '@/lib/session/send-operation-keys';
import { getSendTimeoutMs } from '@/config/api-timeout-config';
import { OPERATION_KEY_FIELD_INVALID } from '@/lib/session/send-operation-route';
import { sendOperationFingerprint } from '@/lib/session/send-operation-keys';
import { decideToolPolicy, TOOL_POLICY_DENIED } from '@/lib/tool-policy/policy';
import type { Worktree } from '@/types/models';

// ---------------------------------------------------------------------------
// The world: one worktree, and the fixtures of §6-1.
// ---------------------------------------------------------------------------

const WT = 'wt-4684-answers';
const WT_OTHER = 'wt-4684-answers-other';

type Route = 'prompt-response' | 'respond';
const routeOf = (shape: Shape): Route => (shape.startsWith('pr:') ? 'prompt-response' : 'respond');

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** A key of the agreed shape (`/^[A-Za-z0-9_-]{16,128}$/`), new for every call. */
const newKey = (): string => `op-${randomUUID().replace(/-/g, '')}`;

/** A refusal as the policy table makes it (antigravity, `respond`, from a session), handed back by the stubbed check. */
const DENIAL = decideToolPolicy({ tool: 'antigravity', operation: 'respond', origin: 'session', declaration: 'personal' });

function worktree(id: string): Worktree {
  return { id, name: id, path: `/tmp/${id}`, repositoryPath: '/tmp/repo', repositoryName: 'repo', cliToolId: 'opencode' };
}

/** What a frame reads as: the reading `assessPromptAnswerability` would give, by the frame's name. */
const MULTIPLE_CHOICE = {
  type: 'multiple_choice',
  question: 'Do you want to proceed?',
  status: 'pending',
  options: [
    { number: 1, label: 'Yes', isDefault: true },
    { number: 2, label: 'No', isDefault: false },
  ],
};
const NEXT_MULTIPLE_CHOICE = {
  ...MULTIPLE_CHOICE,
  question: 'Do you want to run the next command?',
};
const YES_NO = { type: 'yes_no', question: 'Allow?', options: ['yes', 'no'], status: 'pending' };
const FREE_TEXT = {
  type: 'multiple_choice',
  question: 'Which approach?',
  status: 'pending',
  options: [
    { number: 1, label: 'Approach A', isDefault: true },
    { number: 2, label: 'Type something.', isDefault: false, requiresTextInput: true },
  ],
};
const CHECKBOX = {
  type: 'multiple_choice',
  question: 'Which files?',
  status: 'pending',
  multiSelect: true,
  options: [
    { number: 1, label: 'a.ts', isDefault: true },
    { number: 2, label: 'b.ts', isDefault: false },
    { number: 3, label: 'c.ts', isDefault: false },
    { number: 4, label: 'Submit', isDefault: false },
  ],
};

const FRAMES: Record<string, unknown> = {
  'FRAME:multiple-choice': MULTIPLE_CHOICE,
  'FRAME:next-multiple-choice': NEXT_MULTIPLE_CHOICE,
  'FRAME:yes-no': YES_NO,
  'FRAME:free-text': FREE_TEXT,
  'FRAME:checkbox': CHECKBOX,
};

function readingOf(frame: string): unknown {
  const promptData = FRAMES[frame];
  if (!promptData) {
    return {
      promptCheck: { isPrompt: false, cleanContent: frame },
      isCommandCodeQuestion: false,
      refusal: { reason: 'prompt_no_longer_active', message: 'No active prompt' },
      presence: { present: false, dialog: null, mode: 'legacy', gated: false },
    };
  }
  return {
    promptCheck: { isPrompt: true, promptData, cleanContent: frame, rawContent: frame },
    isCommandCodeQuestion: false,
    refusal: null,
    presence: { present: true, dialog: null, mode: 'legacy', gated: false },
  };
}

const PLAN_REVIEW_STATE = { phase: 'review', pendingComments: 0, approveChoice: null };

/** The decisions the agent holds (the source's `listPending`); a delivered one leaves. */
let pending: Array<Record<string, unknown>> = [];

function approval(id: string): Record<string, unknown> {
  return {
    kind: 'permission',
    id,
    conversationId: 'ses_4684',
    subject: { kind: 'permission', toolName: 'edit', toolInput: { filePath: 'hello.txt' } },
    raw: {},
    askedAt: 1,
  };
}

function question(id: string): Record<string, unknown> {
  return {
    kind: 'question',
    id,
    conversationId: 'ses_4684',
    subject: {
      kind: 'question',
      spec: {
        questions: [{
          question: 'Which one?',
          header: 'Pick',
          multiSelect: false,
          choices: [{ label: '選択肢 A', description: null }, { label: '選択肢 B', description: null }],
        }],
        promptId: null,
      },
    },
    raw: {},
    askedAt: 1,
  };
}

/** The stored prompt row the `messageId` shape answers. */
function storedPrompt(worktreeId: string = WT): string {
  return createMessage(db, {
    worktreeId,
    role: 'assistant',
    content: 'Allow?',
    timestamp: new Date(),
    messageType: 'prompt',
    promptData: { type: 'yes_no', question: 'Allow?', options: ['yes', 'no'], status: 'pending' },
    cliToolId: 'claude',
  }).id;
}

/**
 * How many times the answer reached the agent (the four delivering mouths), counted when the mouth is
 * entered (a held mouth has been reached). `answerStructuredDecision` is asked on every
 * `/prompt-response`; it delivers only where the fixture made it (`structuredDelivers`).
 */
let structuredDelivering = false;
function deliveries(): number {
  return sendPromptAnswer.mock.calls.length
    + answerCommandCodePlanReview.mock.calls.length
    + (structuredDelivering ? answerStructuredDecision.mock.calls.length : 0)
    + answerPendingDecisionWithReceipt.mock.calls.length;
}

/** The shapes' world, fresh: DB, fixtures and every mock's calls. */
function resetWorld(): void {
  db = new Database(':memory:');
  runMigrations(db);
  upsertWorktree(db, worktree(WT));
  upsertWorktree(db, worktree(WT_OTHER));
  clearSendOperationKeys();
  structuredDelivering = false;
  pending = [];
  for (const fn of [
    isRunning, checkSessionOwnership, checkWorktreeSessionOwnership, captureSessionOutputFresh, assessPromptAnswerability,
    readCommandCodePlanReviewState, answerCommandCodePlanReview, answerStructuredDecision, sendPromptAnswer, screenAtSend,
    listPending, answerPendingDecisionWithReceipt, findToolPolicyDenial, recordLedgerPromptResponse, noteManualAnswerStarted,
  ]) fn.mockClear();
  isRunning.mockReset().mockImplementation(async () => true);
  checkSessionOwnership.mockReset().mockImplementation(async () => ({ verdict: 'owned', sessionPath: '/tmp/wt' }));
  checkWorktreeSessionOwnership.mockReset().mockImplementation(async () => ({ verdict: 'owned', sessionPath: null }));
  captureSessionOutputFresh.mockReset().mockImplementation(async () => 'FRAME:none');
  assessPromptAnswerability.mockReset().mockImplementation((_tool: unknown, frame: unknown) => readingOf(String(frame)));
  readCommandCodePlanReviewState.mockReset().mockImplementation(() => null);
  answerCommandCodePlanReview.mockReset().mockImplementation(async (args: { action?: string }) => ({
    sent: true,
    action: args.action ?? 'comment',
    body: { success: true, answer: '', planReview: { action: args.action ?? 'comment' } },
  }));
  answerStructuredDecision.mockReset().mockImplementation(async () => ({ kind: 'not-applicable', reason: 'no-pending-decision' }));
  sendPromptAnswer.mockReset().mockImplementation(async () => undefined);
  screenAtSend.mockReset().mockImplementation(async () => ({ frame: 'FRAME:yes-no', promptData: null, readMark: 0 }));
  listPending.mockReset().mockImplementation(async () => pending.map((decision) => ({ ...decision })));
  answerPendingDecisionWithReceipt.mockReset().mockImplementation(async (_source: unknown, _target: unknown, decision: { id: string }) => {
    pending = pending.filter((candidate) => candidate.id !== decision.id);
    return { body: {}, delivery: { delivered: true, reason: 'ok' } };
  });
  findToolPolicyDenial.mockReset().mockImplementation(() => null);
  recordLedgerPromptResponse.mockReset();
  noteManualAnswerStarted.mockClear();
}

/** The structured answer of `/prompt-response` (opencode): a verdict delivered over the agent's API. */
function structuredDelivers(): void {
  structuredDelivering = true;
  answerStructuredDecision.mockImplementation(async () => {
    return {
      kind: 'answered',
      decisionId: 'per_pr_1',
      option: { number: 1, label: 'Allow once', reply: 'once' },
      delivered: true,
      receipt: { delivered: true, reason: 'ok' },
    };
  });
}

/** The fixture of §6-1 for a shape: what makes its first request reach the agent. Returns the body. */
function arrangeShape(shape: Shape, worktreeId: string = WT): Record<string, unknown> {
  switch (shape) {
    case 'pr:number':
      captureSessionOutputFresh.mockImplementation(async () => 'FRAME:multiple-choice');
      return { answer: '1', cliTool: 'claude', promptType: 'multiple_choice', defaultOptionNumber: 1 };
    case 'pr:yes-no':
      captureSessionOutputFresh.mockImplementation(async () => 'FRAME:yes-no');
      return { answer: 'yes', cliTool: 'claude', promptType: 'yes_no' };
    case 'pr:free-text':
      captureSessionOutputFresh.mockImplementation(async () => 'FRAME:free-text');
      return { answer: 'テキスト', cliTool: 'claude' };
    case 'pr:default':
      captureSessionOutputFresh.mockImplementation(async () => 'FRAME:multiple-choice');
      return { useDefault: true, cliTool: 'claude' };
    case 'pr:checkbox':
      captureSessionOutputFresh.mockImplementation(async () => 'FRAME:checkbox');
      return { answers: [1, 3], cliTool: 'claude' };
    case 'pr:plan-review':
      captureSessionOutputFresh.mockImplementation(async () => 'FRAME:plan-review');
      readCommandCodePlanReviewState.mockImplementation((frame: unknown) => (frame === 'FRAME:plan-review' ? { ...PLAN_REVIEW_STATE } : null));
      return { planReviewAction: 'approve', cliTool: 'command-code' };
    case 'pr:structured':
      structuredDelivers();
      return { answer: '1', cliTool: 'opencode' };
    case 'rs:decision-approval':
      pending = [approval('per_1')];
      return { decisionId: 'per_1', answer: '1', cliTool: 'opencode' };
    case 'rs:decision-question':
      pending = [question('que_1')];
      return { decisionId: 'que_1', answer: '選択肢 A', cliTool: 'opencode' };
    case 'rs:sole-pending':
      pending = [approval('per_1')];
      return { answer: '1', cliTool: 'opencode' };
    case 'rs:message-id':
      return { messageId: storedPrompt(worktreeId), answer: 'yes' };
  }
}

/** The delivering mouth of a shape (to hold or fail its next call). */
function mouthOf(shape: Shape): ReturnType<typeof vi.fn> {
  if (shape === 'pr:plan-review') return answerCommandCodePlanReview;
  if (shape === 'pr:structured') return answerStructuredDecision;
  if (shape.startsWith('rs:decision') || shape === 'rs:sole-pending') return answerPendingDecisionWithReceipt;
  return sendPromptAnswer;
}

async function post(route: Route, body: Record<string, unknown>, worktreeId: string = WT): Promise<Answer> {
  const request = new Request(`http://localhost:3000/api/worktrees/${worktreeId}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const handler = route === 'prompt-response' ? promptResponseRoute : respondRoute;
  const response = (await handler(request as unknown as NextRequest, { params: Promise.resolve({ id: worktreeId }) })) as unknown as Response;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const withKey = (body: Record<string, unknown>, key: string | undefined): Record<string, unknown> =>
  (key === undefined ? { ...body } : { ...body, operationKey: key });

/** The mouth's next call waits until released; `entered` says it got there. */
function holdNext(mouth: ReturnType<typeof vi.fn>): { entered: Promise<void>; release: () => void } {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const base = mouth.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined;
  mouth.mockImplementationOnce(async (...args: unknown[]) => {
    enter();
    await gate;
    return base ? base(...args) : undefined;
  });
  return { entered, release: () => open() };
}

/** Let what is not waiting on anything run (bounded: a request that never waits ends the loop). */
async function settleWhile(condition: () => boolean, rounds = 200): Promise<void> {
  for (let i = 0; i < rounds && condition(); i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function keysInMemory(): number {
  return (globalThis as { __sendOperationKeys?: Map<string, unknown> }).__sendOperationKeys?.size ?? 0;
}

/** Fields that differ between two runs of the same request (a fresh row's id, a time). */
const VOLATILE = new Set(['id', 'answeredAt', 'timestamp', 'createdAt', 'updatedAt']);
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([name, field]) => [name, VOLATILE.has(name) ? '<volatile>' : stable(field)]));
  }
  return value;
}

function withoutReplayed(body: Record<string, unknown>): Record<string, unknown> {
  const { replayed: _replayed, ...rest } = body;
  return rest;
}

// ---------------------------------------------------------------------------
// T-P1: the direct product.
// ---------------------------------------------------------------------------

interface PairRun {
  first: Answer;
  second: Answer;
  firstDeliveries: number;
  secondDeliveries: number;
  keysKept: number;
}

/** One pair of requests in a fresh world: the row's, or its twin's (the second without a key). */
async function runPair(shape: Shape, keyState: KeyState, first: First, twin: boolean): Promise<PairRun> {
  resetWorld();
  const route = routeOf(shape);
  const body = arrangeShape(shape);
  if (first === 'refused') findToolPolicyDenial.mockImplementationOnce(() => DENIAL);
  const firstKey = keyState === 'none' ? undefined : newKey();
  const secondKey = twin || keyState === 'none' ? undefined : keyState === 'new' ? newKey() : firstKey;

  const useClock = keyState === 'dup-expired';
  if (useClock) vi.useFakeTimers({ toFake: ['Date'] });
  try {
    if (keyState === 'dup-in-flight') {
      const hold = holdNext(mouthOf(shape));
      const firstRequest = post(route, withKey(body, firstKey));
      await hold.entered;
      const firstDeliveries = deliveries();
      let secondDone = false;
      const secondRequest = post(route, withKey(body, secondKey)).finally(() => { secondDone = true; });
      await settleWhile(() => !secondDone
        && (secondKey === undefined || sendOperationWaiterCountForTest({ worktreeId: WT, operationKey: secondKey }) === 0));
      hold.release();
      const [a1, a2] = await Promise.all([firstRequest, secondRequest]);
      return { first: a1, second: a2, firstDeliveries, secondDeliveries: deliveries() - firstDeliveries, keysKept: keysInMemory() };
    }
    const a1 = await post(route, withKey(body, firstKey));
    const firstDeliveries = deliveries();
    if (useClock) vi.setSystemTime(Date.now() + SEND_OPERATION_SETTLED_TTL_MS + 1);
    const a2 = await post(route, withKey(body, secondKey));
    return { first: a1, second: a2, firstDeliveries, secondDeliveries: deliveries() - firstDeliveries, keysKept: keysInMemory() };
  } finally {
    if (useClock) vi.useRealTimers();
  }
}

async function observeRow(row: Record<string, unknown>): Promise<PromptAnswerKeyObservation> {
  const shape = row.shape as Shape;
  const keyState = row.keyState as KeyState;
  const first = row.first as First;
  const real = await runPair(shape, keyState, first, false);
  const twin = await runPair(shape, keyState, first, true);
  const okFirst = real.first.status >= 200 && real.first.status < 300;
  return {
    firstDelivered: real.firstDeliveries === 1,
    secondAsTwin: real.secondDeliveries === twin.secondDeliveries
      && real.second.status === twin.second.status
      && !('replayed' in twin.second.body)
      && isDeepStrictEqual(stable(withoutReplayed(real.second.body)), stable(twin.second.body)),
    secondIsReplayOfFirst: real.second.status === (okFirst ? 200 : real.first.status)
      && isDeepStrictEqual(real.second.body, { ...real.first.body, replayed: true }),
    keysKept: real.keysKept,
  };
}

beforeEach(() => resetWorld());
afterEach(() => {
  vi.useRealTimers();
  clearSendOperationKeys();
});

defineTableTest<PromptAnswerKeyObservation>({
  name: '[#4684 PR2 I1・I2・I3] T-P1: the same press twice on the two prompt-answer routes',
  axes: {
    shape: {
      values: SHAPES,
      neutral: 'pr:number',
      alike: SHAPES.filter((shape) => shape !== 'pr:number').map((value) => ({
        value,
        reason: 'the key does not read the answer: the shape axis shows the fingerprint, the replay and the twin hold for every shape',
      })),
    },
    keyState: { values: KEY_STATES, neutral: 'new' },
    first: { values: FIRSTS, neutral: 'delivered' },
  },
  exclude: [{
    when: (row) => row.first === 'refused' && row.keyState === 'dup-in-flight',
    reason: 'the policy refusal is synchronous: no await holds the first in flight (an in-flight refusal is T-P12\'s ownership row)',
  }],
  oracle: expectedPromptAnswerKeyObservation,
  run: observeRow,
});

// ---------------------------------------------------------------------------
// T-P1b・T-P1c: the first answer is today's; the 10 minutes.
// ---------------------------------------------------------------------------

describe('[#4684 PR2 I2・I3] T-P1b: a keyless request, and a new key\'s first, answer as today (negative control)', () => {
  it.each(SHAPES)('%s: two keyless requests carry no replayed, and keep nothing', async (shape) => {
    const body = arrangeShape(shape);
    const a1 = await post(routeOf(shape), body);
    const a2 = await post(routeOf(shape), body);

    expect([a1.body, a2.body].map((b) => 'replayed' in b)).toEqual([false, false]);
    expect(keysInMemory()).toBe(0);
  });

  it.each(SHAPES)('%s: a new key\'s first answer is the keyless first answer (status and body)', async (shape) => {
    const plain = await post(routeOf(shape), arrangeShape(shape));
    const plainDeliveries = deliveries();
    resetWorld();
    const keyed = await post(routeOf(shape), withKey(arrangeShape(shape), newKey()));

    expect({ status: keyed.status, body: stable(keyed.body), deliveries: deliveries() })
      .toEqual({ status: plain.status, body: stable(plain.body), deliveries: plainDeliveries });
  });
});

describe('[#4684 PR2 I2] T-P1c: a settled key is kept 10 minutes', () => {
  it.each(['pr:number', 'rs:decision-approval', 'rs:message-id'] as const)('%s: 10 min − 1 ms after the first, its resend is the replay', async (shape) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const body = withKey(arrangeShape(shape), newKey());
    const first = await post(routeOf(shape), body);
    vi.setSystemTime(Date.now() + SEND_OPERATION_SETTLED_TTL_MS - 1);
    const second = await post(routeOf(shape), body);

    expect(second).toEqual({ status: first.status >= 200 && first.status < 300 ? 200 : first.status, body: { ...first.body, replayed: true } });
    expect(deliveries()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// T-P2〜T-P14.
// ---------------------------------------------------------------------------

const CONFLICT = { error: expect.any(String), code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' };
const IN_PROGRESS = { error: expect.any(String), code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' };

const ROUTE_SHAPES = [
  ['prompt-response', 'pr:number'],
  ['respond', 'rs:decision-approval'],
  ['respond', 'rs:message-id'],
] as const;

describe('[#4684 PR2 I2] T-P2: the same key twice at once (Promise.all)', () => {
  it.each(ROUTE_SHAPES)('%s (%s): one delivery; the answers are the first one\'s and its 200 replay', async (route, shape) => {
    const body = withKey(arrangeShape(shape), newKey());

    const [a, b] = await Promise.all([post(route, body), post(route, body)]);

    expect(deliveries()).toBe(1);
    const [firstOne, replay] = 'replayed' in a.body ? [b, a] : [a, b];
    expect(replay).toEqual({ status: firstOne.status >= 200 && firstOne.status < 300 ? 200 : firstOne.status, body: { ...firstOne.body, replayed: true } });
  });
});

describe('[#4684 PR2 I2] T-P3: the same key on another route is a conflict, never a replay (F02)', () => {
  /** A body both routes take: `/prompt-response`'s structured answer and `/respond`'s sole decision. */
  const SHARED = { answer: '1', cliTool: 'opencode' };

  it.each([
    ['prompt-response', 'respond'],
    ['respond', 'prompt-response'],
  ] as const)('the same body and key, %s then %s: 409 conflict, not sent', async (firstRoute, secondRoute) => {
    structuredDelivers();
    pending = [approval('per_1')];
    const key = newKey();

    const first = await post(firstRoute, withKey(SHARED, key));
    const delivered = deliveries();
    const second = await post(secondRoute, withKey(SHARED, key));

    expect(first.status).toBe(200);
    expect(delivered).toBe(1);
    expect(second).toEqual({ status: 409, body: CONFLICT });
    expect(deliveries()).toBe(1);
  });

  it.each([
    ['send', 'prompt-response', 'pr:number'],
    ['send', 'respond', 'rs:decision-approval'],
    ['direct-input', 'prompt-response', 'pr:number'],
    ['direct-input', 'respond', 'rs:message-id'],
  ] as const)('a key a %s request settled, then %s (%s) with it: 409 conflict, not sent', async (earlier, route, shape) => {
    const key = newKey();
    const claim = claimSendOperation(
      { worktreeId: WT, operationKey: key },
      sendOperationFingerprint({ route: earlier, body: { content: 'hello' }, target: { cliToolId: 'claude', instanceId: 'claude' } }),
    );
    expect(claim.kind).toBe('first');
    if (claim.kind === 'first') claim.finish({ status: 201, body: { success: true } });

    const answer = await post(route, withKey(arrangeShape(shape), key));

    expect(answer).toEqual({ status: 409, body: CONFLICT });
    expect(deliveries()).toBe(0);
  });
});

describe('[#4684 PR2 I2] T-P4: the same key with another body on the same route is a conflict', () => {
  it.each([
    ['prompt-response', 'pr:number', { answer: '2' }],
    ['prompt-response', 'pr:number', { instanceId: 'claude-2' }],
    ['prompt-response', 'pr:number', { origin: 'terminal' }],
    ['prompt-response', 'pr:plan-review', { planReviewAction: 'cancel' }],
    ['respond', 'rs:decision-approval', { answer: '2' }],
    ['respond', 'rs:decision-approval', { instanceId: 'opencode-2' }],
    ['respond', 'rs:decision-approval', { origin: 'terminal' }],
  ] as const)('%s (%s), the second with %j: 409 conflict, one delivery', async (route, shape, change) => {
    const key = newKey();
    const body = arrangeShape(shape);

    await post(route, withKey(body, key));
    const second = await post(route, withKey({ ...body, ...change }, key));

    expect(second).toEqual({ status: 409, body: CONFLICT });
    expect(deliveries()).toBe(1);
  });
});

describe('[#4684 PR2 I2・Q6] T-P4b: the fingerprint holds no resolved destination (review b P2-1)', () => {
  it('prompt-response, a body with no cliTool: the worktree\'s cliToolId changed between the first and its resend → the 200 replay, one delivery', async () => {
    const key = newKey();
    const { cliTool: _cliTool, ...body } = arrangeShape('pr:number');
    expect(getWorktreeById(db, WT)?.cliToolId).toBe('opencode');

    const first = await post('prompt-response', withKey(body, key));
    const delivered = deliveries();
    upsertWorktree(db, { ...worktree(WT), cliToolId: 'claude' });
    expect(getWorktreeById(db, WT)?.cliToolId).toBe('claude');
    const second = await post('prompt-response', withKey(body, key));

    expect(first.status).toBe(200);
    expect(delivered).toBe(1);
    expect(second).toEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect(deliveries()).toBe(1);
  });
});

describe('[#4684 PR2 I2] T-P5: a malformed key is 400, nothing delivered, nothing kept', () => {
  it.each(ROUTE_SHAPES)('%s (%s): operationKey "short" → 400', async (route, shape) => {
    const answer = await post(route, withKey(arrangeShape(shape), 'short'));

    expect(answer).toEqual({ status: 400, body: { error: OPERATION_KEY_FIELD_INVALID } });
    expect(deliveries()).toBe(0);
    expect(keysInMemory()).toBe(0);
  });
});

describe('[#4684 PR2 I2] T-P6: a refusal before the key is taken is not kept (P05・P12; negative control)', () => {
  it.each([
    ['prompt-response', 'a worktree that does not exist', () => ({ worktreeId: 'wt-4684-nowhere', body: { answer: '1', cliTool: 'claude' } })],
    ['prompt-response', 'a stale tab\'s Auto-Yes (409)', () => ({ worktreeId: WT, body: { answer: '1', cliTool: 'claude', origin: 'auto-yes-browser' } })],
    ['prompt-response', 'a body with no answer (400)', () => ({ worktreeId: WT, body: { cliTool: 'claude' } })],
    ['respond', 'no answer (400)', () => ({ worktreeId: WT, body: { decisionId: 'per_1' } })],
    ['respond', 'a non-string origin (400)', () => ({ worktreeId: WT, body: { decisionId: 'per_1', answer: '1', origin: 7 } })],
  ] as const)('%s, %s: the same key twice is answered twice as today, no replayed, nothing kept', async (route, _name, make) => {
    const { worktreeId, body } = make();
    const key = newKey();

    const a1 = await post(route, withKey(body, key), worktreeId);
    const a2 = await post(route, withKey(body, key), worktreeId);
    const plain = await post(route, body, worktreeId);

    expect(a2).toEqual(a1);
    expect(a1).toEqual(plain);
    expect('replayed' in a2.body).toBe(false);
    expect(keysInMemory()).toBe(0);
  });

  it('respond, a worktree id of another shape (\'../x\') with a well-formed key: today\'s answer, nothing kept (P3-1)', async () => {
    const body = { messageId: 'm-4684-none', answer: 'yes' };

    const keyed = await post('respond', withKey(body, newKey()), '../x');
    const plain = await post('respond', body, '../x');

    expect(keyed).toEqual(plain);
    expect(keysInMemory()).toBe(0);
  });
});

/** The steps a second request of the key must not reach (T-P7). */
function stepsReached(): Record<string, number> {
  return {
    policy: findToolPolicyDenial.mock.calls.length,
    ownership: checkSessionOwnership.mock.calls.length + checkWorktreeSessionOwnership.mock.calls.length,
    isRunning: isRunning.mock.calls.length,
    capture: captureSessionOutputFresh.mock.calls.length,
    ledger: recordLedgerPromptResponse.mock.calls.length,
    manualAnswer: noteManualAnswerStarted.mock.calls.length,
    listPending: listPending.mock.calls.length,
    screenAtSend: screenAtSend.mock.calls.length,
    deliveries: deliveries(),
  };
}

function clearStepSpies(): void {
  for (const fn of [findToolPolicyDenial, checkSessionOwnership, checkWorktreeSessionOwnership, isRunning,
    captureSessionOutputFresh, recordLedgerPromptResponse, noteManualAnswerStarted, listPending, screenAtSend,
    sendPromptAnswer, answerCommandCodePlanReview, answerStructuredDecision, answerPendingDecisionWithReceipt]) fn.mockClear();
}

const NOTHING_REACHED = {
  policy: 0, ownership: 0, isRunning: 0, capture: 0, ledger: 0, manualAnswer: 0, listPending: 0, screenAtSend: 0, deliveries: 0,
};

describe('[#4684 PR2 I2] T-P7: the second request of a key touches nothing of the flow', () => {
  it.each(ROUTE_SHAPES)('%s (%s), settled: nothing reached; the answer is the replay', async (route, shape) => {
    const body = withKey(arrangeShape(shape), newKey());
    const first = await post(route, body);
    clearStepSpies();

    const second = await post(route, body);

    expect(stepsReached()).toEqual(NOTHING_REACHED);
    expect(second).toEqual({ status: first.status >= 200 && first.status < 300 ? 200 : first.status, body: { ...first.body, replayed: true } });
  });

  it.each(ROUTE_SHAPES)('%s (%s), in flight: nothing reached while it waits', async (route, shape) => {
    const key = newKey();
    const body = withKey(arrangeShape(shape), key);
    const hold = holdNext(mouthOf(shape));
    const first = post(route, body);
    await hold.entered;
    clearStepSpies();

    let done = false;
    const second = post(route, body).finally(() => { done = true; });
    await settleWhile(() => !done && sendOperationWaiterCountForTest({ worktreeId: WT, operationKey: key }) === 0);
    const reached = stepsReached();
    hold.release();
    await Promise.all([first, second]);

    expect(reached).toEqual(NOTHING_REACHED);
  });

  it.each(ROUTE_SHAPES)('%s (%s), a conflict: nothing reached', async (route, shape) => {
    const key = newKey();
    const body = arrangeShape(shape);
    await post(route, withKey(body, key));
    clearStepSpies();

    // Another body that today's flow would carry on with (the messageId shape: another stored prompt).
    const other = shape === 'rs:message-id' ? { ...body, messageId: storedPrompt() } : { ...body, answer: '2' };
    await post(route, withKey(other, key));

    expect(stepsReached()).toEqual(NOTHING_REACHED);
  });

  it('respond, the messageId shape settled: the resend is the replay, not 400 "Prompt already answered"', async () => {
    const body = withKey(arrangeShape('rs:message-id'), newKey());
    const first = await post('respond', body);

    const second = await post('respond', body);

    expect(first.status).toBe(200);
    expect(second).toEqual({ status: 200, body: { ...first.body, replayed: true } });
  });
});

describe('[#4684 PR2 I2] T-P8: a delivery that threw: the resend is the same 500, replayed', () => {
  it.each(ROUTE_SHAPES)('%s (%s)', async (route, shape) => {
    const mouth = mouthOf(shape);
    mouth.mockImplementationOnce(async () => { throw new Error('tmux went away'); });
    const body = withKey(arrangeShape(shape), newKey());

    const first = await post(route, body);
    const second = await post(route, body);

    expect(first.status).toBe(500);
    expect(second).toEqual({ status: 500, body: { ...first.body, replayed: true } });
    expect(mouth.mock.calls).toHaveLength(1);
  });
});

describe('[#4684 PR2 I2] T-P9: a first past the wait: the resend is 409 in progress, not sent', () => {
  it.each(ROUTE_SHAPES)('%s (%s)', async (route, shape) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const key = newKey();
    const body = withKey(arrangeShape(shape), key);
    const hold = holdNext(mouthOf(shape));
    const first = post(route, body);
    await hold.entered;

    let done = false;
    const second = post(route, body).finally(() => { done = true; });
    await settleWhile(() => !done && sendOperationWaiterCountForTest({ worktreeId: WT, operationKey: key }) === 0);
    await vi.advanceTimersByTimeAsync(getSendTimeoutMs() + 1);
    await settleWhile(() => !done);
    const answer = done ? await second : null;
    const delivered = deliveries();
    hold.release();
    vi.useRealTimers();
    await first;
    await second;

    expect(answer).toEqual({ status: 409, body: IN_PROGRESS });
    expect(delivered).toBe(1);
  });
});

describe('[#4684 PR2 I3] T-P10: with every slot in flight a new key goes on as a keyless request (negative control)', () => {
  it.each(ROUTE_SHAPES)('%s (%s): today\'s answer, one delivery', async (route, shape) => {
    for (let i = 0; i < SEND_OPERATION_KEYS_MAX; i += 1) {
      claimSendOperation({ worktreeId: WT_OTHER, operationKey: `fill-${String(i).padStart(12, '0')}` }, `fp-${i}`);
    }
    const body = arrangeShape(shape);
    const keyed = await post(route, withKey(body, newKey()));

    expect('replayed' in keyed.body).toBe(false);
    expect(deliveries()).toBe(1);
  });
});

describe('[#4684 PR2 I2] T-P11: one press is one ledger record and one manual-answer mark', () => {
  it('the same key twice: recordLedgerPromptResponse once, noteManualAnswerStarted once', async () => {
    const body = withKey(arrangeShape('pr:number'), newKey());

    await post('prompt-response', body);
    await post('prompt-response', body);

    expect({ ledger: recordLedgerPromptResponse.mock.calls.length, manual: noteManualAnswerStarted.mock.calls.length })
      .toEqual({ ledger: 1, manual: 1 });
  });

  it('(control) two keyless requests: twice each, as today', async () => {
    const body = arrangeShape('pr:number');

    await post('prompt-response', body);
    await post('prompt-response', body);

    expect({ ledger: recordLedgerPromptResponse.mock.calls.length, manual: noteManualAnswerStarted.mock.calls.length })
      .toEqual({ ledger: 2, manual: 2 });
  });
});

describe('[#4684 PR2 I2] T-P12: a first that typed nothing keeps its key (Q3): the resend is its refusal, replayed', () => {
  it.each([
    ['prompt-response', 'pr:number', '409 foreign session', () => {
      checkSessionOwnership.mockImplementationOnce(async () => ({ verdict: 'foreign', sessionPath: '/elsewhere' }));
    }],
    ['prompt-response', 'pr:number', '200 prompt_no_longer_active', () => {
      captureSessionOutputFresh.mockImplementationOnce(async () => 'FRAME:none');
    }],
    ['respond', 'rs:decision-approval', '404 decision_not_found', () => {
      listPending.mockImplementationOnce(async () => []);
    }],
    ['respond', 'rs:message-id', '409 foreign session', () => {
      checkSessionOwnership.mockImplementationOnce(async () => ({ verdict: 'foreign', sessionPath: '/elsewhere' }));
    }],
  ] as const)('%s (%s), the first refused with %s; the world is answerable again; the resend is the refusal', async (route, shape, _refusal, refuseOnce) => {
    const body = withKey(arrangeShape(shape), newKey());
    refuseOnce();

    const first = await post(route, body);
    const second = await post(route, body);

    expect(deliveries()).toBe(0);
    expect(second).toEqual({ status: first.status >= 200 && first.status < 300 ? 200 : first.status, body: { ...first.body, replayed: true } });
  });

  it.each([
    ['prompt-response', 'pr:number'],
    ['respond', 'rs:message-id'],
  ] as const)('%s (%s), in flight: the ownership held, then foreign; the waiting resend is that refusal', async (route, shape) => {
    const key = newKey();
    const body = withKey(arrangeShape(shape), key);
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    checkSessionOwnership.mockImplementationOnce(async () => {
      enter();
      await gate;
      return { verdict: 'foreign', sessionPath: '/elsewhere' };
    });

    const first = post(route, body);
    await entered;
    let done = false;
    const second = post(route, body).finally(() => { done = true; });
    await settleWhile(() => !done && sendOperationWaiterCountForTest({ worktreeId: WT, operationKey: key }) === 0);
    open();
    const [a1, a2] = await Promise.all([first, second]);

    expect(a1.status).toBe(409);
    expect(a2).toEqual({ status: 409, body: { ...a1.body, replayed: true } });
    expect(deliveries()).toBe(0);
  });
});

describe('[#4684 PR2 I1] T-P13: a second answer that can still be given reaches the agent (negative control)', () => {
  it.each(ROUTE_SHAPES)('%s (%s), the first refused by the policy: a new key\'s second is delivered', async (route, shape) => {
    const body = arrangeShape(shape);
    findToolPolicyDenial.mockImplementationOnce(() => DENIAL);

    const first = await post(route, withKey(body, newKey()));
    const second = await post(route, withKey(body, newKey()));

    expect(first.body.code).toBe(TOOL_POLICY_DENIED);
    expect(second.status).toBe(200);
    expect(deliveries()).toBe(1);
  });

  it('prompt-response, another prompt after the first: the same body with a new key is delivered again (2)', async () => {
    const body = arrangeShape('pr:number');
    await post('prompt-response', withKey(body, newKey()));
    captureSessionOutputFresh.mockImplementation(async () => 'FRAME:next-multiple-choice');

    const second = await post('prompt-response', withKey(body, newKey()));

    expect(second.body.success).toBe(true);
    expect(deliveries()).toBe(2);
  });

  it('respond, the next decision after the first: its id with a new key is delivered (2)', async () => {
    const body = arrangeShape('rs:decision-approval');
    await post('respond', withKey(body, newKey()));
    pending = [approval('per_2')];

    const second = await post('respond', withKey({ ...body, decisionId: 'per_2' }, newKey()));

    expect(second.body.success).toBe(true);
    expect(deliveries()).toBe(2);
  });

  it('respond, another stored prompt after the first: its messageId with a new key is delivered (2)', async () => {
    const body = arrangeShape('rs:message-id');
    await post('respond', withKey(body, newKey()));

    const second = await post('respond', withKey({ messageId: storedPrompt(), answer: 'yes' }, newKey()));

    expect(second.body.success).toBe(true);
    expect(deliveries()).toBe(2);
  });
});

describe('[#4684 I5] T-P14: the same key on another worktree is another operation (negative control)', () => {
  it.each(ROUTE_SHAPES)('%s (%s): both delivered', async (route, shape) => {
    const key = newKey();
    const here = await post(route, withKey(arrangeShape(shape), key));
    if (shape.startsWith('rs:decision')) pending = [approval('per_1')];
    const there = await post(route, withKey(arrangeShape(shape, WT_OTHER), key), WT_OTHER);

    expect([here.status, there.status]).toEqual([200, 200]);
    expect('replayed' in there.body).toBe(false);
    expect(deliveries()).toBe(2);
  });
});
