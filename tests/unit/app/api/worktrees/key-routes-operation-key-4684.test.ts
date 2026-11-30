/**
 * Issue #4684 PR1 (design `design-4684-pr1-s15.md` v2 §3・§6): `POST /api/worktrees/:id/direct-input`,
 * `/special-keys` and `/interrupt` with the body's `operationKey` — the same press arriving twice
 * (Chromium's network layer resends a POST on a dead pooled socket with the same body) is typed
 * once, and the second request is answered with the first one's answer. The key, its memory
 * (`__sendOperationKeys`) and its answers are #4673's; the fingerprint carries the route's name.
 *
 * Every row compares the answer's shape (status, `code`, `sendOutcome`, `replayed`, the body),
 * never one true/false, and counts the typing (`sendDirectInput`, `sendSpecialKeysAndInvalidate`,
 * `ICLITool.interrupt`). Only the typing is faked; ownership, the tool policy, `isRunning` and the
 * broadcast are spies (the policy is the real one behind its spy).
 *
 * - Negative controls (green before the fix): T-K1 (no key → as today), T-K2 (a new key's first
 *   answer is today's), T-K6 after 10 min, T-K14 (another worktree), T-K15 (two keys → two typings),
 *   T-I1 (`/interrupt`'s order: ownership → `isRunning` → `interrupt`, per target), T-S5 `/send`'s
 *   whitespace row (the trimmed content stays in the fingerprint).
 * - Red before the fix: T-K3〜T-K5, T-K6 before 10 min, T-K7〜T-K13, T-I2, T-S5 `/send`'s source row.
 *
 * Not in `tests/unit/special-keys-route.test.ts` (E9): that file mocks `@/lib/cli-tools/types` down to
 * `isCliToolType`, and a wait on the first request reads `getSendTimeoutMs()` → `CLI_TOOL_IDS`.
 *
 * @vitest-environment node
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextResponse, type NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree, addAgentInstance } from '@/lib/db';
import { getSendTimeoutMs } from '@/config/api-timeout-config';
import type { Worktree } from '@/types/models';

/** Every call the requests make that the order rows read, in the order they were made. */
const callLog: string[] = [];

const isRunning = vi.fn(async (_worktreeId: string, instanceId?: string): Promise<boolean> => {
  callLog.push(`isRunning ${instanceId}`);
  return true;
});
const interrupt = vi.fn(async (_worktreeId: string, instanceId?: string): Promise<void> => {
  callLog.push(`interrupt ${instanceId}`);
});

vi.mock('@/lib/cli-tools/manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/manager')>();
  const real = actual.CLIToolManager.getInstance();
  return {
    CLIToolManager: {
      getInstance: () => ({
        getTool: (id: string) => ({
          id,
          name: id,
          command: id,
          async isInstalled() { return true; },
          isRunning: (worktreeId: string, instanceId?: string) => isRunning(worktreeId, instanceId),
          interrupt: (worktreeId: string, instanceId?: string) => interrupt(worktreeId, instanceId),
          async startSession() {},
          async sendMessage() {},
          async killSession() {},
          // `/special-keys` validates against the tool's own vocabulary: the real one.
          navigationKeys: () => real.getTool(id as Parameters<typeof real.getTool>[0]).navigationKeys(),
          getSessionName(worktreeId: string, instanceId?: string) {
            return `mcbd-${id}-${worktreeId}${instanceId && instanceId !== id ? `-${instanceId}` : ''}`;
          },
        }),
      }),
    },
  };
});
vi.mock('@/lib/cli-tools/base', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/base')>()),
  probeRunningSessionHookUrl: vi.fn(),
}));

const checkSessionOwnership = vi.fn(
  async (sessionName: string, _path: string): Promise<{ verdict: string; sessionPath?: string | null }> => {
    callLog.push(`ownership ${sessionName}`);
    return { verdict: 'owned', sessionPath: '/path/to/wt' };
  },
);
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: (sessionName: string, path: string) => checkSessionOwnership(sessionName, path),
}));

// The typing of the two key routes: faked (nothing reaches tmux).
const sendDirectInput = vi.fn(async (..._args: unknown[]): Promise<string> => 'sent');
vi.mock('@/lib/cli-tools/direct-input', () => ({
  sendDirectInput: (...args: unknown[]) => sendDirectInput(...args),
}));
const sendSpecialKeysAndInvalidate = vi.fn(async (..._args: unknown[]): Promise<void> => undefined);
vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  hasSession: vi.fn(async () => true),
  sendSpecialKeysAndInvalidate: (...args: unknown[]) => sendSpecialKeysAndInvalidate(...args),
}));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
  broadcastTerminalSnapshotAfterInteraction: vi.fn(async () => undefined),
}));
// The real policy, counted.
vi.mock('@/app/api/worktrees/[id]/send/send-tool-policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-tool-policy')>();
  return { ...actual, findToolPolicyDenial: vi.fn(actual.findToolPolicyDenial) };
});

// `/send` (T-K11's `/send` row, T-S5): the 4673 harness's fakes.
vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({ isPaneBackAtShell: vi.fn(async () => false) }));
const sendUserMessage = vi.fn();
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessage(...args),
}));
vi.mock('@/lib/relay/relay-delivery', () => ({ evaluateRelayAfterSend: vi.fn() }));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));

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

import { POST as directInputRoute } from '@/app/api/worktrees/[id]/direct-input/route';
import { POST as specialKeysRoute } from '@/app/api/worktrees/[id]/special-keys/route';
import { POST as interruptRoute } from '@/app/api/worktrees/[id]/interrupt/route';
import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { setMockDb } from '@/lib/db/db-instance';
import { findToolPolicyDenial } from '@/app/api/worktrees/[id]/send/send-tool-policy';
import { broadcastTerminalSnapshotAfterInteraction } from '@/lib/realtime/terminal-broadcast';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { claimSendOperation, clearSendOperationKeys, SEND_OPERATION_KEYS_MAX } from '@/lib/session/send-operation-keys';
import { finishRouteOperation } from '@/lib/session/send-operation-route';
import { setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';

let db: Database.Database;

const WT = 'wt-4684-keys';
const WT_OTHER = 'wt-4684-other';
const REPO_ROOT = join(__dirname, '../../../../..');

/** A key of the agreed shape (`/^[A-Za-z0-9_-]{16,128}$/`), new for every call. */
const newKey = (): string => `op-${randomUUID().replace(/-/g, '')}`;

type Route = 'direct-input' | 'special-keys' | 'interrupt';
const ROUTE_NAMES: readonly Route[] = ['direct-input', 'special-keys', 'interrupt'];

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<unknown>;

interface RouteRow {
  handler: Handler;
  /** The body of one press (no key). */
  body: Record<string, unknown>;
  /** Another body for the same destination (T-K12). */
  otherBody: Record<string, unknown>;
  /** How many times this route typed. */
  typings: () => number;
  /** The typing function, to hold or fail one call. */
  typing: ReturnType<typeof vi.fn>;
  /** The answer of a first press that typed. */
  typedAnswer: Record<string, unknown>;
  /** The 500 of a typing that threw. */
  thrownAnswer: Record<string, unknown>;
}

const ROUTES: Record<Route, RouteRow> = {
  'direct-input': {
    handler: directInputRoute as unknown as Handler,
    body: { cliToolId: 'claude', events: [{ type: 'key', key: 'Enter' }] },
    otherBody: { cliToolId: 'claude', events: [{ type: 'text', text: 'y' }] },
    typings: () => sendDirectInput.mock.calls.length,
    typing: sendDirectInput,
    typedAnswer: { success: true },
    thrownAnswer: { error: 'Failed to send direct input to terminal' },
  },
  'special-keys': {
    handler: specialKeysRoute as unknown as Handler,
    body: { cliToolId: 'claude', keys: ['Escape'] },
    otherBody: { cliToolId: 'claude', keys: ['Enter'] },
    typings: () => sendSpecialKeysAndInvalidate.mock.calls.length,
    typing: sendSpecialKeysAndInvalidate,
    typedAnswer: { success: true },
    thrownAnswer: { error: 'Failed to send special keys to terminal' },
  },
  interrupt: {
    handler: interruptRoute as unknown as Handler,
    body: { cliToolId: 'claude' },
    otherBody: { cliToolId: 'claude', instanceId: 'claude-2' },
    typings: () => interrupt.mock.calls.length,
    typing: interrupt,
    typedAnswer: {
      success: true,
      message: 'Interrupt sent to 1 session(s)',
      interrupted: [{ cliToolId: 'claude', instanceId: 'claude', sessionName: `mcbd-claude-${WT}` }],
    },
    thrownAnswer: { error: 'Failed to send interrupt' },
  },
};

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function post(route: Route, body: Record<string, unknown>, worktreeId: string = WT): Promise<Answer> {
  const req = new Request(`http://localhost:3000/api/worktrees/${worktreeId}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const response = (await ROUTES[route].handler(req as unknown as NextRequest, {
    params: Promise.resolve({ id: worktreeId }),
  })) as Response;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function postSend(body: Record<string, unknown>): Promise<Answer> {
  const req = new Request(`http://localhost:3000/api/worktrees/${WT}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const response = (await sendRoute(req as unknown as NextRequest, {
    params: Promise.resolve({ id: WT }),
  })) as unknown as Response;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** A pending answer whose settling can be looked at without awaiting it. */
function track(promise: Promise<Answer>): { promise: Promise<Answer>; done: () => boolean } {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  return { promise, done: () => done };
}

/** The route's next typing waits until released; `entered` says it got there. */
function holdNextTyping(route: Route): { entered: Promise<void>; release: () => void } {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const typing = ROUTES[route].typing;
  const base = typing.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined;
  typing.mockImplementationOnce(async (...args: unknown[]) => {
    enter();
    await gate;
    return base ? base(...args) : undefined;
  });
  return { entered, release: () => open() };
}

/** Real timers: let a request that is not waiting on anything run to its answer. */
const ticks = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

/** Fake timers: move the clock, and let the I/O callbacks that are not timers run. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
}

/** The keys #4673's memory holds right now (T-K13: a malformed key leaves none). */
function keysInMemory(): number {
  return (globalThis as { __sendOperationKeys?: Map<string, unknown> }).__sendOperationKeys?.size ?? 0;
}

/** The steps a second request of the key must not reach (T-K10・T-I2). */
function stepsReached(route: Route): Record<string, number> {
  const steps: Record<string, number> = {
    ownership: checkSessionOwnership.mock.calls.length,
    typing: ROUTES[route].typings(),
  };
  if (route === 'interrupt') {
    steps.isRunning = isRunning.mock.calls.length;
  } else {
    steps.policy = vi.mocked(findToolPolicyDenial).mock.calls.length;
    steps.broadcast = vi.mocked(broadcastTerminalSnapshotAfterInteraction).mock.calls.length;
  }
  return steps;
}

function clearStepSpies(): void {
  checkSessionOwnership.mockClear();
  isRunning.mockClear();
  vi.mocked(findToolPolicyDenial).mockClear();
  vi.mocked(broadcastTerminalSnapshotAfterInteraction).mockClear();
  callLog.length = 0;
}

const NOTHING_REACHED: Record<Route, Record<string, number>> = {
  'direct-input': { ownership: 0, typing: 0, policy: 0, broadcast: 0 },
  'special-keys': { ownership: 0, typing: 0, policy: 0, broadcast: 0 },
  interrupt: { ownership: 0, typing: 0, isRunning: 0 },
};

const CONFLICT_ANSWER = { error: expect.any(String), code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' };
const IN_PROGRESS_ANSWER = { error: expect.any(String), code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' };

/** `/send`'s typed outcome (the route answers 201), as the 4673 harness's. */
let seq = 0;
function sendTypes(): void {
  sendUserMessage.mockImplementation(async (_db: unknown, params: {
    worktreeId: string; content: string; cliToolId: string; instanceId?: string;
    onAttempt?: (attempt: { state: string; reason: string }) => void;
  }) => {
    seq += 1;
    params.onAttempt?.({ state: 'sent', reason: 'submitted' });
    return {
      ok: true,
      message: {
        id: `m-4684-${seq}`,
        worktreeId: params.worktreeId,
        role: 'user',
        content: params.content,
        cliToolId: params.cliToolId,
        instanceId: params.instanceId ?? params.cliToolId,
      },
    };
  });
}

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  setMockDb(db);
  vi.clearAllMocks();
  clearSendAttempts();
  clearSendOperationKeys();
  callLog.length = 0;
  sendDirectInput.mockImplementation(async () => 'sent');
  sendSpecialKeysAndInvalidate.mockImplementation(async () => undefined);
  interrupt.mockImplementation(async (_worktreeId: string, instanceId?: string) => {
    callLog.push(`interrupt ${instanceId}`);
  });
  isRunning.mockImplementation(async (_worktreeId: string, instanceId?: string) => {
    callLog.push(`isRunning ${instanceId}`);
    return true;
  });
  checkSessionOwnership.mockImplementation(async (sessionName: string) => {
    callLog.push(`ownership ${sessionName}`);
    return { verdict: 'owned', sessionPath: '/path/to/wt' };
  });
  sendTypes();
  for (const id of [WT, WT_OTHER]) {
    upsertWorktree(db, {
      id, name: id, path: `/path/to/${id}`, repositoryPath: '/path/to/repo', repositoryName: 'repo', cliToolId: 'claude',
    } as Worktree);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setAskVersionProbeForTest(null);
  setMockDb(null);
  db.close();
  clearSendAttempts();
  clearSendOperationKeys();
});

// ---------------------------------------------------------------------------
// I3・I2: no key, and a new key's first answer (negative controls)
// ---------------------------------------------------------------------------

describe('[#4684 I3] a request with no key is answered as today (negative controls)', () => {
  it.each(ROUTE_NAMES)('T-K1: /%s — the same body twice with no key is typed twice; no answer grows replayed', async (route) => {
    const first = await post(route, ROUTES[route].body);
    const second = await post(route, ROUTES[route].body);

    expect(ROUTES[route].typings()).toBe(2);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.body).toEqual(ROUTES[route].typedAnswer);
    expect(second.body).toEqual(ROUTES[route].typedAnswer);
  });
});

describe('[#4684 I2] a new key\'s first request is today\'s answer (negative control)', () => {
  it.each(ROUTE_NAMES)('T-K2: /%s — one request with a new key: typed once, the keyless answer (no replayed)', async (route) => {
    const keyless = await post(route, ROUTES[route].body);
    const keyed = await post(route, { ...ROUTES[route].body, operationKey: newKey() });

    expect(keyed.status).toBe(keyless.status);
    expect(keyed.body).toEqual(keyless.body);
    expect(keyed.body).not.toHaveProperty('replayed');
    expect(ROUTES[route].typings()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// I2: the same key again
// ---------------------------------------------------------------------------

describe('[#4684 I2] the same key after the first one settled is not typed again', () => {
  it.each(ROUTE_NAMES)('T-K3: /%s — the same key twice in a row: typed once, the second is 200 { ...first, replayed: true }', async (route) => {
    const key = newKey();
    const first = await post(route, { ...ROUTES[route].body, operationKey: key });
    const second = await post(route, { ...ROUTES[route].body, operationKey: key });

    expect(first).toEqual({ status: 200, body: ROUTES[route].typedAnswer });
    expect(second).toEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect(ROUTES[route].typings()).toBe(1);
  });
});

describe('[#4684 I2] the same key while the first one is in flight waits for its answer', () => {
  it.each(ROUTE_NAMES)('T-K4: /%s — the second waits, is not typed, and gets the first answer as 200 replayed', async (route) => {
    const key = newKey();
    const hold = holdNextTyping(route);
    const first = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await hold.entered;

    const second = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await ticks();
    expect(second.done()).toBe(false);
    expect(ROUTES[route].typings()).toBe(1);

    hold.release();
    const [a, b] = [await first.promise, await second.promise];
    expect(a).toEqual({ status: 200, body: ROUTES[route].typedAnswer });
    expect(b).toEqual({ status: 200, body: { ...a.body, replayed: true } });
    expect(ROUTES[route].typings()).toBe(1);
  });

  it.each(ROUTE_NAMES)('T-K5: /%s — past getSendTimeoutMs() the second is 409 SEND_OPERATION_IN_PROGRESS unknown, never typed', async (route) => {
    useFakeClock();
    const key = newKey();
    const hold = holdNextTyping(route);
    const first = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await advance(0);
    await hold.entered;

    const second = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await advance(getSendTimeoutMs() - 1);
    expect(second.done()).toBe(false);
    await advance(2);
    expect(second.done()).toBe(true);
    expect(await second.promise).toEqual({ status: 409, body: IN_PROGRESS_ANSWER });
    expect(ROUTES[route].typings()).toBe(1);

    hold.release();
    await advance(0);
    expect((await first.promise).status).toBe(200);
    expect(ROUTES[route].typings()).toBe(1);
  });
});

describe('[#4684 I2] T-K6: a settled key is kept 10 minutes from when it settled', () => {
  it.each(ROUTE_NAMES)('/%s — 1 ms before 10 min the same key replays, not typed', async (route) => {
    useFakeClock();
    const key = newKey();
    const first = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await advance(0);
    expect((await first.promise).status).toBe(200);

    await advance(10 * 60_000 - 1);
    const before = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await advance(0);
    expect(await before.promise).toEqual({ status: 200, body: { ...ROUTES[route].typedAnswer, replayed: true } });
    expect(ROUTES[route].typings()).toBe(1);
  });

  it.each(ROUTE_NAMES)('(control) /%s — 1 ms after 10 min the same key is typed again, as a new first', async (route) => {
    useFakeClock();
    const key = newKey();
    const first = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await advance(0);
    expect((await first.promise).status).toBe(200);

    await advance(10 * 60_000 + 1);
    const after = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await advance(0);
    expect(await after.promise).toEqual({ status: 200, body: ROUTES[route].typedAnswer });
    expect(ROUTES[route].typings()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// I2 (the human's decision 11-30): a first that typed nothing keeps the key
// ---------------------------------------------------------------------------

type NotSentCase = {
  name: string;
  route: Route;
  /** The body of both requests. */
  body: Record<string, unknown>;
  /** Make the first request refuse before typing; the second would type today. */
  arm: () => void;
  /** Lift the refusal before the second request. */
  lift?: () => void;
  status: number;
};

const NOT_SENT_CASES: NotSentCase[] = [
  ...(['direct-input', 'special-keys'] as const).flatMap((route): NotSentCase[] => [
    {
      name: 'a foreign session (409)',
      route,
      body: ROUTES[route].body,
      arm: () => { checkSessionOwnership.mockResolvedValueOnce({ verdict: 'foreign', sessionPath: '/elsewhere' }); },
      status: 409,
    },
    {
      name: 'the tool policy (409 TOOL_POLICY_DENIED)',
      route,
      body: { ...ROUTES[route].body, cliToolId: 'antigravity', origin: 'agent' },
      arm: () => {},
      lift: () => { vi.stubEnv('CM_ANTIGRAVITY_USAGE', 'enterprise'); },
      status: 409,
    },
    {
      name: 'Session not found (404)',
      route,
      body: ROUTES[route].body,
      arm: () => { checkSessionOwnership.mockResolvedValueOnce({ verdict: 'absent' }); },
      status: 404,
    },
  ]),
  {
    name: 'every target foreign (409)',
    route: 'interrupt',
    body: ROUTES.interrupt.body,
    arm: () => { checkSessionOwnership.mockResolvedValueOnce({ verdict: 'foreign', sessionPath: '/elsewhere' }); },
    status: 409,
  },
  {
    name: 'No active sessions found (404)',
    route: 'interrupt',
    body: ROUTES.interrupt.body,
    arm: () => { isRunning.mockResolvedValueOnce(false); },
    status: 404,
  },
];

describe('[#4684 I2] T-K7: a first that typed nothing keeps the key; the same key is its answer again (human 11-30)', () => {
  it.each(NOT_SENT_CASES.map((c) => [c.route, c.name, c] as const))(
    '/%s — %s: the second is the same answer + replayed, typed 0',
    async (route, _name, c) => {
      const key = newKey();
      c.arm();
      const first = await post(route, { ...c.body, operationKey: key });
      expect(first.status).toBe(c.status);
      c.lift?.();

      const second = await post(route, { ...c.body, operationKey: key });

      expect(second).toEqual({ status: c.status, body: { ...first.body, replayed: true } });
      expect(ROUTES[route].typings()).toBe(0);
    },
  );
});

describe('[#4684 I2] T-K8: a typing that threw is kept as its 500', () => {
  it.each(ROUTE_NAMES)('/%s — the first is today\'s 500; the second is the same 500 + replayed, typed once', async (route) => {
    ROUTES[route].typing.mockImplementationOnce(async () => { throw new Error('tmux went away'); });
    const key = newKey();
    const first = await post(route, { ...ROUTES[route].body, operationKey: key });
    const second = await post(route, { ...ROUTES[route].body, operationKey: key });

    expect(first).toEqual({ status: 500, body: ROUTES[route].thrownAnswer });
    expect(second).toEqual({ status: 500, body: { ...ROUTES[route].thrownAnswer, replayed: true } });
    expect(ROUTES[route].typing).toHaveBeenCalledTimes(1);
  });
});

describe('[#4684 I2] T-K9: the same key twice at once', () => {
  it.each(ROUTE_NAMES)('/%s — Promise.all of the same key: typed once, 200 and 200 replayed', async (route) => {
    const key = newKey();
    const answers = await Promise.all([
      post(route, { ...ROUTES[route].body, operationKey: key }),
      post(route, { ...ROUTES[route].body, operationKey: key }),
    ]);

    expect(ROUTES[route].typings()).toBe(1);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    const replays = answers.filter((a) => a.body.replayed === true);
    const firsts = answers.filter((a) => !('replayed' in a.body));
    expect(firsts).toEqual([{ status: 200, body: ROUTES[route].typedAnswer }]);
    expect(replays).toEqual([{ status: 200, body: { ...ROUTES[route].typedAnswer, replayed: true } }]);
  });
});

describe('[#4684 I2] T-K10: the second request of the key reaches none of the route (the key is taken before them)', () => {
  it.each(ROUTE_NAMES)('/%s — settled: no ownership, policy, broadcast (isRunning) and no typing', async (route) => {
    const key = newKey();
    expect((await post(route, { ...ROUTES[route].body, operationKey: key })).status).toBe(200);
    clearStepSpies();
    ROUTES[route].typing.mockClear();

    await post(route, { ...ROUTES[route].body, operationKey: key });

    expect(stepsReached(route)).toEqual(NOTHING_REACHED[route]);
  });

  it.each(ROUTE_NAMES)('/%s — in flight: the waiting second reaches none of them', async (route) => {
    const key = newKey();
    const hold = holdNextTyping(route);
    const first = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await hold.entered;
    clearStepSpies();
    ROUTES[route].typing.mockClear();

    const second = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await ticks();
    expect(stepsReached(route)).toEqual(NOTHING_REACHED[route]);

    hold.release();
    await first.promise;
    await second.promise;
  });

  it.each(ROUTE_NAMES)('/%s — a conflict (another body): reaches none of them', async (route) => {
    const key = newKey();
    expect((await post(route, { ...ROUTES[route].body, operationKey: key })).status).toBe(200);
    clearStepSpies();
    ROUTES[route].typing.mockClear();

    await post(route, { ...ROUTES[route].otherBody, operationKey: key });

    expect(stepsReached(route)).toEqual(NOTHING_REACHED[route]);
  });
});

describe('[#4684 I2] T-K11: the same key on another route is a conflict (the route is in the fingerprint)', () => {
  it('/direct-input first, then /special-keys and /interrupt with its key: 409 KEY_CONFLICT not_sent, nothing typed; /direct-input still replays', async () => {
    const key = newKey();
    const first = await post('direct-input', { ...ROUTES['direct-input'].body, operationKey: key });
    expect(first.status).toBe(200);

    const sk = await post('special-keys', { ...ROUTES['special-keys'].body, operationKey: key });
    const ir = await post('interrupt', { ...ROUTES.interrupt.body, operationKey: key });
    const again = await post('direct-input', { ...ROUTES['direct-input'].body, operationKey: key });

    expect(sk).toEqual({ status: 409, body: CONFLICT_ANSWER });
    expect(ir).toEqual({ status: 409, body: CONFLICT_ANSWER });
    expect(again).toEqual({ status: 200, body: { success: true, replayed: true } });
    expect(sendSpecialKeysAndInvalidate).not.toHaveBeenCalled();
    expect(interrupt).not.toHaveBeenCalled();
    expect(sendDirectInput).toHaveBeenCalledTimes(1);
  });

  it('/send first (201), then /special-keys with its key: 409 KEY_CONFLICT not_sent, nothing typed', async () => {
    checkSessionOwnership.mockResolvedValueOnce({ verdict: 'absent' });
    const key = newKey();
    const sent = await postSend({ content: 'hello 4684', cliToolId: 'claude', operationKey: key });
    expect(sent.status).toBe(201);

    const sk = await post('special-keys', { ...ROUTES['special-keys'].body, operationKey: key });

    expect(sk).toEqual({ status: 409, body: CONFLICT_ANSWER });
    expect(sendSpecialKeysAndInvalidate).not.toHaveBeenCalled();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

const OTHER_BODIES: Array<readonly [Route, string, Record<string, unknown>]> = [
  ['direct-input', 'other events', { ...ROUTES['direct-input'].body, events: [{ type: 'text', text: 'y' }] }],
  ['direct-input', 'another instanceId', { ...ROUTES['direct-input'].body, instanceId: 'claude-2' }],
  ['special-keys', 'other keys', { ...ROUTES['special-keys'].body, keys: ['Enter'] }],
  ['special-keys', 'another instanceId', { ...ROUTES['special-keys'].body, instanceId: 'claude-2' }],
  ['interrupt', 'another instanceId', { ...ROUTES.interrupt.body, instanceId: 'claude-2' }],
];

describe('[#4684 I2] T-K12: the same key with another body on the same route is a conflict', () => {
  it.each(OTHER_BODIES)('/%s — %s: 409 KEY_CONFLICT not_sent, not typed', async (route, _name, other) => {
    const key = newKey();
    expect((await post(route, { ...ROUTES[route].body, operationKey: key })).status).toBe(200);

    const second = await post(route, { ...other, operationKey: key });

    expect(second).toEqual({ status: 409, body: CONFLICT_ANSWER });
    expect(ROUTES[route].typings()).toBe(1);
  });
});

describe('[#4684 I2] T-K13: a malformed key is 400 and nothing is typed or kept', () => {
  it.each(ROUTE_NAMES.flatMap((route) => [
    [route, 'too short', 'short'],
    [route, 'a character outside the set', 'op-4684-aaaaaaaaaaaaaaaa/'],
    [route, 'not a string', 4684],
  ] as const))('/%s — %s: 400 OPERATION_KEY_FIELD_INVALID', async (route, _name, operationKey) => {
    const before = keysInMemory();
    const answer = await post(route, { ...ROUTES[route].body, operationKey });

    expect(answer).toEqual({
      status: 400,
      body: { error: 'operationKey must be a string of 16-128 characters: A-Z a-z 0-9 _ -' },
    });
    expect(ROUTES[route].typings()).toBe(0);
    expect(keysInMemory()).toBe(before);
  });
});

describe('[#4684 I5] T-K14・T-K15: the key stops only its own press (negative controls)', () => {
  it.each(ROUTE_NAMES)('T-K14: /%s — the same key in another worktree: both typed', async (route) => {
    const key = newKey();
    const a = await post(route, { ...ROUTES[route].body, operationKey: key });
    const b = await post(route, { ...ROUTES[route].body, operationKey: key }, WT_OTHER);

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body).not.toHaveProperty('replayed');
    expect(ROUTES[route].typings()).toBe(2);
  });

  it.each(ROUTE_NAMES)('T-K15 (I1): /%s — two presses of the same body, two keys: typed twice', async (route) => {
    const a = await post(route, { ...ROUTES[route].body, operationKey: newKey() });
    const b = await post(route, { ...ROUTES[route].body, operationKey: newKey() });

    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body).toEqual(ROUTES[route].typedAnswer);
    expect(b.body).toEqual(ROUTES[route].typedAnswer);
    expect(ROUTES[route].typings()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// I5 (`/interrupt`): `isRunning` stays right before `interrupt`, in the first request only (Q7)
// ---------------------------------------------------------------------------

describe('[#4684 I5] T-I1: /interrupt\'s first request keeps ownership → isRunning → interrupt per target (negative control)', () => {
  it('one target, with a key: ownership, isRunning, interrupt in that order', async () => {
    const answer = await post('interrupt', { ...ROUTES.interrupt.body, operationKey: newKey() });

    expect(answer).toEqual({ status: 200, body: ROUTES.interrupt.typedAnswer });
    expect(callLog).toEqual([`ownership mcbd-claude-${WT}`, 'isRunning claude', 'interrupt claude']);
  });

  it('two targets (claude and claude-2 in the roster), with a key, past the wait limit: each target in order, both interrupted', async () => {
    addAgentInstance(db, WT, { id: 'claude-2', cliTool: 'claude', alias: '', order: 1 } as never);
    useFakeClock();
    const answer = track(post('interrupt', { ...ROUTES.interrupt.body, operationKey: newKey() }));
    await advance(getSendTimeoutMs() + 1);

    expect(await answer.promise).toEqual({
      status: 200,
      body: {
        success: true,
        message: 'Interrupt sent to 2 session(s)',
        interrupted: [
          { cliToolId: 'claude', instanceId: 'claude', sessionName: `mcbd-claude-${WT}` },
          { cliToolId: 'claude', instanceId: 'claude-2', sessionName: `mcbd-claude-${WT}-claude-2` },
        ],
      },
    });
    expect(callLog).toEqual([
      `ownership mcbd-claude-${WT}`, 'isRunning claude', 'interrupt claude',
      `ownership mcbd-claude-${WT}-claude-2`, 'isRunning claude-2', 'interrupt claude-2',
    ]);
  });

  it('isRunning false: not interrupted, today\'s 404', async () => {
    isRunning.mockResolvedValueOnce(false);
    const answer = await post('interrupt', { ...ROUTES.interrupt.body, operationKey: newKey() });

    expect(answer).toEqual({ status: 404, body: { error: 'No active sessions found' } });
    expect(interrupt).not.toHaveBeenCalled();
  });
});

describe('[#4684 I5] T-I2: the second request of the key does not read isRunning', () => {
  it('settled: the second reads isRunning 0 times', async () => {
    const key = newKey();
    await post('interrupt', { ...ROUTES.interrupt.body, operationKey: key });
    isRunning.mockClear();

    await post('interrupt', { ...ROUTES.interrupt.body, operationKey: key });

    expect(isRunning).not.toHaveBeenCalled();
  });

  it('in flight: the waiting second reads isRunning 0 times', async () => {
    const key = newKey();
    const hold = holdNextTyping('interrupt');
    const first = track(post('interrupt', { ...ROUTES.interrupt.body, operationKey: key }));
    await hold.entered;
    isRunning.mockClear();

    const second = track(post('interrupt', { ...ROUTES.interrupt.body, operationKey: key }));
    await ticks();
    expect(isRunning).not.toHaveBeenCalled();

    hold.release();
    await first.promise;
    await second.promise;
    expect(isRunning).not.toHaveBeenCalled();
  });

  it('(control) two keyless requests read isRunning twice, as today', async () => {
    await post('interrupt', ROUTES.interrupt.body);
    await post('interrupt', ROUTES.interrupt.body);

    expect(isRunning).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// I4: `/send` stays #4673's — its fingerprint goes through the shared one with route 'send' (Q3, E2)
// ---------------------------------------------------------------------------

describe('[#4684 I4] T-S5: /send\'s fingerprint', () => {
  it('(control) /send with the same key and a content that differs only in surrounding whitespace: replayed, typed once', async () => {
    checkSessionOwnership.mockResolvedValue({ verdict: 'absent' });
    const key = newKey();
    const first = await postSend({ content: 'hello 4684', cliToolId: 'claude', operationKey: key });
    const second = await postSend({ content: '  hello 4684 \n', cliToolId: 'claude', operationKey: key });

    expect(first.status).toBe(201);
    expect(second).toEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('send/route.ts builds its fingerprint with routeOperationFingerprint(\'send\', …)', () => {
    const source = readFileSync(join(REPO_ROOT, 'src/app/api/worktrees/[id]/send/route.ts'), 'utf8');

    expect(source).toMatch(/\brouteOperationFingerprint\(\s*'send'\s*,/);
  });
});

// ---------------------------------------------------------------------------
// t3 (review b P3 P05・P12, F09, F13, A12; review a P3): the rows the review found unbound
// ---------------------------------------------------------------------------

type RefusalCase = readonly [Route, string, Record<string, unknown>, string, Answer];

const REFUSED_BEFORE_THE_KEY: RefusalCase[] = [
  ['direct-input', 'an unknown worktree (404)', ROUTES['direct-input'].body, 'wt-4684-ghost',
    { status: 404, body: { error: 'Worktree not found' } }],
  ['special-keys', 'an unknown worktree (404)', ROUTES['special-keys'].body, 'wt-4684-ghost',
    { status: 404, body: { error: 'Worktree not found' } }],
  ['interrupt', 'an unknown worktree (404)', ROUTES.interrupt.body, 'wt-4684-ghost',
    { status: 404, body: { error: "Worktree 'wt-4684-ghost' not found" } }],
  ['interrupt', 'an instance that resolves to no CLI tool (400)', { instanceId: 'ghost-1' }, WT,
    { status: 400, body: { error: 'Could not resolve CLI tool for the specified instance. Provide cliToolId.' } }],
];

describe('[#4684 I2] t3 (P05・P12): a refusal before the key is taken keeps nothing; the resend is refused again, not replayed', () => {
  it.each(REFUSED_BEFORE_THE_KEY)('/%s — %s: the same answer twice, no replayed, nothing kept or typed', async (route, _name, body, worktreeId, expected) => {
    const key = newKey();
    const before = keysInMemory();

    const first = await post(route, { ...body, operationKey: key }, worktreeId);
    expect(keysInMemory()).toBe(before);
    const second = await post(route, { ...body, operationKey: key }, worktreeId);

    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(keysInMemory()).toBe(before);
    expect(ROUTES[route].typings()).toBe(0);
  });
});

describe('[#4684 I2] t3 (F09, E5): /interrupt\'s fingerprint has no resolved targets', () => {
  it('the roster grows between the first and its resend: the resend is 200 { ...first, replayed: true }, interrupted once', async () => {
    const key = newKey();
    const first = await post('interrupt', { cliToolId: 'claude', operationKey: key });
    expect(first).toEqual({ status: 200, body: ROUTES.interrupt.typedAnswer });

    addAgentInstance(db, WT, { id: 'claude-2', cliTool: 'claude', alias: '', order: 1 } as never);
    const second = await post('interrupt', { cliToolId: 'claude', operationKey: key });

    expect(second).toEqual({ status: 200, body: { ...first.body, replayed: true } });
    expect(interrupt).toHaveBeenCalledTimes(1);
  });
});

describe('[#4684 I2] t3 (F13): the body\'s origin is in the fingerprint', () => {
  it.each(ROUTE_NAMES)('/%s — the same key, then the same body with origin: \'agent\': 409 KEY_CONFLICT not_sent, typed once', async (route) => {
    const key = newKey();
    expect((await post(route, { ...ROUTES[route].body, operationKey: key })).status).toBe(200);

    const second = await post(route, { ...ROUTES[route].body, origin: 'agent', operationKey: key });

    expect(second).toEqual({ status: 409, body: CONFLICT_ANSWER });
    expect(ROUTES[route].typings()).toBe(1);
  });
});

describe('[#4684 I1・I3] t3 (A12): with the memory full of keys in flight, a keyed press is typed as a keyless one', () => {
  it.each(ROUTE_NAMES)('/%s — 1000 keys in flight: a new key is typed once, today\'s answer (no replayed), not kept', async (route) => {
    for (let i = 0; i < SEND_OPERATION_KEYS_MAX; i += 1) {
      expect(claimSendOperation({ worktreeId: WT_OTHER, operationKey: newKey() }, 'fp-4684').kind).toBe('first');
    }
    expect(keysInMemory()).toBe(SEND_OPERATION_KEYS_MAX);

    const keyed = await post(route, { ...ROUTES[route].body, operationKey: newKey() });

    expect(keyed).toEqual({ status: 200, body: ROUTES[route].typedAnswer });
    expect(ROUTES[route].typings()).toBe(1);
    expect(keysInMemory()).toBe(SEND_OPERATION_KEYS_MAX);
  });
});

describe('[#4684 I2] t3 (review a P3): the key a request took is finished even when its answer cannot be made', () => {
  it.each(ROUTE_NAMES)('/%s — the typing throws and so does the catch\'s answer: the resend is replayed 500 unknown at once, typed once', async (route) => {
    const original = NextResponse.json.bind(NextResponse);
    const jsonSpy = vi.spyOn(NextResponse, 'json').mockImplementation(((body: unknown, init?: ResponseInit) => {
      if ((body as { error?: unknown } | null)?.error === ROUTES[route].thrownAnswer.error) {
        throw new Error('the answer could not be made');
      }
      return original(body as never, init);
    }) as typeof NextResponse.json);
    ROUTES[route].typing.mockImplementationOnce(async () => { throw new Error('tmux went away'); });
    useFakeClock();
    const key = newKey();

    const first = post(route, { ...ROUTES[route].body, operationKey: key });
    const firstFailure = first.then(() => null, (error: unknown) => error);
    await advance(0);
    expect(await firstFailure).toBeInstanceOf(Error);
    jsonSpy.mockRestore();

    const second = track(post(route, { ...ROUTES[route].body, operationKey: key }));
    await advance(0);
    expect(second.done()).toBe(true);
    expect(await second.promise).toEqual({
      status: 500,
      body: { error: 'The request ended with no answer', sendOutcome: 'unknown', replayed: true },
    });
    expect(ROUTES[route].typing).toHaveBeenCalledTimes(1);
  });

  it('finishRouteOperation: an answer that cannot be read finishes the key as a 500 unknown', async () => {
    const claim = claimSendOperation({ worktreeId: WT, operationKey: newKey() }, 'fp-4684-unreadable', { keepWhenNotSent: true });
    if (claim.kind !== 'first') throw new Error(`expected a first, got ${claim.kind}`);
    const finish = vi.spyOn(claim, 'finish');
    // `readAnswer` reads the body from a copy inside its own try; what is left to throw is the status.
    const unreadable = {
      get status(): number { throw new Error('the answer went away'); },
      clone: () => new Response('{}'),
    } as unknown as Response;

    await expect(finishRouteOperation({ first: claim }, unreadable)).resolves.toBeUndefined();

    expect(finish).toHaveBeenCalledWith({
      status: 500,
      body: { error: 'The request ended with no answer', sendOutcome: 'unknown' },
    });
  });
});
