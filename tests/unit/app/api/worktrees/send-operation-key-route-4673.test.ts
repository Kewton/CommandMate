/**
 * Issue #4673 (design `design-4673-s14.md` v2 §2・§5): `POST /api/worktrees/:id/send` with the
 * body's `operationKey` — the same send arriving twice (Chromium's network layer resends a POST
 * on a dead pooled socket with the same body) is typed once, and the second request is answered
 * with the first one's answer.
 *
 * Every row compares the answer's shape (status, `code`, `sendOutcome`, `replayed`, the body),
 * never one true/false, and counts the send service's calls (`sendUserMessage`, the typing).
 *
 * - I1 (negative controls, green before the fix): no key → as today (T-R1); a first 201 with a
 *   key is the same answer as today (T-R10); two keys → two sends (T-R14); T-R15 rows 1・3.
 * - I2 (red before the fix): settled 2xx → 200 + `replayed` (T-R2), settled non-2xx → the same
 *   answer + `replayed`, never a `not_sent` added by the wrapper (T-R3・T-R7), in flight → waits for
 *   the first one's answer (T-R4・T-R5b), past the wait limit → 409 `SEND_OPERATION_IN_PROGRESS`
 *   unknown (T-R5), the limit is `getSendTimeoutMs()` (T-R5c, the two points around it), a second
 *   request cut by the screen still types nothing (T-R5d), two at once → one typing (T-R6), after a
 *   `not_sent` first the key is free and the next one takes it (T-R9), a waiter gets the first one's
 *   `not_sent` (T-R11), another body is 409 `SEND_OPERATION_KEY_CONFLICT` (T-R12), `lastSend` stays
 *   the first one's (T-R13), the second touches no reservation (T-R13b, spies), a first with no
 *   answer (T-R16), the key's expiry 10 min after it settled (T-R8・T-S3), a malformed key is 400.
 * - I5: the key is scoped by worktree, the instance is part of the fingerprint (T-R15).
 *
 * @vitest-environment node
 */

import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { createRelay, getRelayBinding } from '@/lib/db/relay-db';
import { getSendTimeoutMs } from '@/config/api-timeout-config';
import type { Worktree } from '@/types/models';

const isRunning = vi.fn(async (..._args: unknown[]) => true);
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
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: { getInstance: () => ({ getTool: (id: string) => fakeTool(id) }) },
}));
vi.mock('@/lib/cli-tools/base', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/base')>()),
  probeRunningSessionHookUrl: vi.fn(),
}));
const checkSessionOwnership = vi.fn(async (..._args: unknown[]): Promise<{ verdict: string; sessionPath?: string }> => ({
  verdict: 'absent',
}));
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: (...args: unknown[]) => checkSessionOwnership(...args),
}));
vi.mock('@/app/api/worktrees/[id]/send/pane-shell', () => ({ isPaneBackAtShell: vi.fn(async () => false) }));

const sendUserMessage = vi.fn();
vi.mock('@/lib/session/send-user-message', () => ({
  sendUserMessage: (...args: unknown[]) => sendUserMessage(...args),
}));
vi.mock('@/lib/relay/relay-delivery', () => ({ evaluateRelayAfterSend: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
}));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));

// T-R13b (E4): the steps the second request must not reach — the real ones, counted.
vi.mock('@/lib/ask/ask-send', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ask/ask-send')>();
  return { ...actual, planAskForSend: vi.fn(actual.planAskForSend) };
});
vi.mock('@/app/api/worktrees/[id]/send/send-relay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-relay')>();
  return { ...actual, reserveRelayForSend: vi.fn(actual.reserveRelayForSend) };
});
vi.mock('@/lib/session/session-brief', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/session-brief')>();
  return { ...actual, pinBriefRequest: vi.fn(actual.pinBriefRequest) };
});
vi.mock('@/app/api/worktrees/[id]/send/send-role', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-role')>();
  return { ...actual, readRoleRosterMark: vi.fn(actual.readRoleRosterMark) };
});
// T-R9 (a policy refusal) and T-R16 (a wrapper that throws, an image refusal): the real ones by default.
vi.mock('@/app/api/worktrees/[id]/send/send-tool-policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-tool-policy')>();
  return { ...actual, findToolPolicyDenial: vi.fn(actual.findToolPolicyDenial) };
});
vi.mock('@/app/api/worktrees/[id]/send/send-preflight-outcome', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-preflight-outcome')>();
  return { ...actual, preflightSendOutcome: vi.fn(actual.preflightSendOutcome) };
});
vi.mock('@/app/api/worktrees/[id]/send/send-image-path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/api/worktrees/[id]/send/send-image-path')>();
  return { ...actual, resolveSendImagePath: vi.fn(actual.resolveSendImagePath) };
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

import { NextResponse } from 'next/server';
import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';
import { planAskForSend } from '@/lib/ask/ask-send';
import { reserveRelayForSend } from '@/app/api/worktrees/[id]/send/send-relay';
import { pinBriefRequest } from '@/lib/session/session-brief';
import { readRoleRosterMark } from '@/app/api/worktrees/[id]/send/send-role';
import { findToolPolicyDenial } from '@/app/api/worktrees/[id]/send/send-tool-policy';
import { preflightSendOutcome } from '@/app/api/worktrees/[id]/send/send-preflight-outcome';
import { resolveSendImagePath } from '@/app/api/worktrees/[id]/send/send-image-path';

const WT = 'wt-4673-send';
const WT_OTHER = 'wt-4673-other';

let db: Database.Database;
let seq = 0;

/** A key of the agreed shape (`/^[A-Za-z0-9_-]{16,128}$/`), new for every call. */
const newKey = (): string => `op-${randomUUID().replace(/-/g, '')}`;

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

function request(body: Record<string, unknown>, worktreeId: string, signal?: AbortSignal): Request {
  return new Request(`http://localhost:3000/api/worktrees/${worktreeId}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

async function post(
  body: Record<string, unknown>,
  opts: { worktreeId?: string; signal?: AbortSignal } = {},
): Promise<Answer> {
  const worktreeId = opts.worktreeId ?? WT;
  const response = (await sendRoute(request(body, worktreeId, opts.signal) as unknown as NextRequest, {
    params: Promise.resolve({ id: worktreeId }),
  })) as unknown as Response;
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** A pending answer whose settling can be looked at without awaiting it. */
function track(promise: Promise<Answer>): { promise: Promise<Answer>; done: () => boolean } {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  return { promise, done: () => done };
}

interface SendParams {
  worktreeId: string;
  content: string;
  cliToolId: string;
  instanceId?: string;
  onAttempt?: (attempt: { state: string; reason: string }) => void;
  inputBoundary?: { beforeInput: (at: Date, kind: 'input_start' | 'dispatch') => void };
}

type SendResult = Record<string, unknown>;
type Outcome = (params: SendParams) => SendResult;

/** The send typed and saved the row (the route answers 201). */
const typed: Outcome = (params) => {
  seq += 1;
  params.onAttempt?.({ state: 'sent', reason: 'submitted' });
  return {
    ok: true,
    message: {
      id: `m-4673-${seq}`,
      worktreeId: params.worktreeId,
      role: 'user',
      content: params.content,
      cliToolId: params.cliToolId,
      instanceId: params.instanceId ?? params.cliToolId,
    },
  };
};
/** The session sits on a prompt: nothing typed (409 PROMPT_WAITING, `not_sent`). */
const promptWaiting: Outcome = (params) => {
  params.onAttempt?.({ state: 'not-sent', reason: 'prompt-waiting' });
  return { ok: false, stage: 'prompt_waiting', error: 'the session is waiting on a prompt' };
};
/** Typed, then the submit could not be confirmed (500 `sendOutcome: 'unknown'`). */
const unconfirmed: Outcome = (params) => {
  params.onAttempt?.({ state: 'indeterminate', reason: 'submit-unconfirmed' });
  return { ok: false, stage: 'send', error: 'submit could not be confirmed' };
};
/** The service failed after it was entered and recorded nothing (500 with no `sendOutcome`). */
const failedUnrecorded: Outcome = () => ({ ok: false, stage: 'send', error: 'boom' });

function sendsAs(outcome: Outcome): void {
  sendUserMessage.mockImplementation(async (_db: unknown, params: SendParams) => outcome(params));
}

/** The next send waits inside the service until released; `entered` says it got there. */
function holdNextSend(): { entered: Promise<void>; release: (outcome?: Outcome) => void } {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let open!: (outcome: Outcome) => void;
  const gate = new Promise<Outcome>((resolve) => { open = resolve; });
  sendUserMessage.mockImplementationOnce(async (_db: unknown, params: SendParams) => {
    enter();
    const outcome = await gate;
    return outcome(params);
  });
  return { entered, release: (outcome = typed) => open(outcome) };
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

const BODY = { content: 'hello 4673', cliToolId: 'claude' };

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);
  vi.clearAllMocks();
  clearSendAttempts();
  isRunning.mockResolvedValue(true);
  checkSessionOwnership.mockResolvedValue({ verdict: 'absent' });
  sendsAs(typed);
  for (const id of [WT, WT_OTHER]) {
    upsertWorktree(db, {
      id, name: id, path: `/path/to/${id}`, repositoryPath: '/path/to/repo', repositoryName: 'repo', cliToolId: 'claude',
    } as Worktree);
  }
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setAskVersionProbeForTest(null);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(null);
  db.close();
  clearSendAttempts();
});

// ---------------------------------------------------------------------------
// I1: no key, and the first answer with one (negative controls)
// ---------------------------------------------------------------------------

describe('[#4673 I1] a request with no key is answered as today (negative controls)', () => {
  it('T-R1: the same body twice with no key is typed twice, and neither answer grows a field', async () => {
    const first = await post(BODY);
    const second = await post(BODY);

    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.body).not.toHaveProperty('replayed');
    expect(second.body).not.toHaveProperty('replayed');
    expect(Object.keys(second.body).sort()).toEqual(Object.keys(first.body).sort());
    expect(second.body.id).not.toBe(first.body.id);
  });

  it('T-R10: the first 201 with a key is the answer a keyless send gets (no replayed, same fields)', async () => {
    const keyless = await post(BODY);
    const keyed = await post({ ...BODY, operationKey: newKey() });

    expect(keyed.status).toBe(201);
    expect(keyed.body).not.toHaveProperty('replayed');
    expect(keyed.body).not.toHaveProperty('operationKey');
    expect(Object.keys(keyed.body).sort()).toEqual(Object.keys(keyless.body).sort());
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it('T-R14: two keys for the same body are two sends (a confirmed resend is a new key)', async () => {
    const first = await post({ ...BODY, operationKey: newKey() });
    const second = await post({ ...BODY, operationKey: newKey() });

    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body).not.toHaveProperty('replayed');
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });
});

describe('[#4673 §2-3] the key is validated with the body', () => {
  it.each([
    ['too short', 'short'],
    ['a character outside the set', 'op-4673-aaaaaaaaaaaaaaaa/'],
    ['longer than 128', 'a'.repeat(129)],
    ['not a string', 4673],
  ])('a malformed key (%s) is 400 not_sent, nothing typed', async (_name, operationKey) => {
    const answer = await post({ ...BODY, operationKey });

    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ sendOutcome: 'not_sent' });
    expect(sendUserMessage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// I2: the same key again — settled
// ---------------------------------------------------------------------------

describe('[#4673 I2] the same key after the first one settled is not typed again', () => {
  it('T-R2: a settled 201 is answered 200 with the same body and replayed: true; typed once', async () => {
    const key = newKey();
    const first = await post({ ...BODY, operationKey: key });
    const second = await post({ ...BODY, operationKey: key });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ...first.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R3: a settled 500 sendOutcome unknown (typed, then failed) is the same 500 again, not typed', async () => {
    sendsAs(unconfirmed);
    const key = newKey();
    const first = await post({ ...BODY, operationKey: key });
    const second = await post({ ...BODY, operationKey: key });

    expect(first.status).toBe(500);
    expect(first.body.sendOutcome).toBe('unknown');
    expect(second.status).toBe(500);
    expect(second.body).toEqual({ ...first.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R7: a settled 500 with no sendOutcome stays without one (the replay is not passed through the wrapper)', async () => {
    sendsAs(failedUnrecorded);
    const key = newKey();
    const first = await post({ ...BODY, operationKey: key });
    const second = await post({ ...BODY, operationKey: key });

    expect(first.status).toBe(500);
    expect(first.body).not.toHaveProperty('sendOutcome');
    expect(second.status).toBe(500);
    expect(second.body).not.toHaveProperty('sendOutcome');
    expect(second.body).toEqual({ ...first.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R13: the second request leaves lastSend as the first one wrote it', async () => {
    const key = newKey();
    const first = await post({ ...BODY, operationKey: key });
    expect(first.status).toBe(201);
    const instance = { worktreeId: WT, cliToolId: 'claude', instanceId: 'claude' };
    const recorded = getLastSendAttempt(instance);

    // Were the second one to run the flow, the session's ownership would refuse it and record not-sent.
    checkSessionOwnership.mockResolvedValue({ verdict: 'foreign', sessionPath: '/elsewhere' });
    const second = await post({ ...BODY, operationKey: key });

    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ...first.body, replayed: true });
    expect(getLastSendAttempt(instance)).toEqual(recorded);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// I2: the same key while the first one is in flight
// ---------------------------------------------------------------------------

describe('[#4673 I2] the same key while the first one is in flight waits for its answer', () => {
  it('T-R4: the second waits, is not typed, and gets the first 201 as 200 replayed', async () => {
    const key = newKey();
    const hold = holdNextSend();
    const first = track(post({ ...BODY, operationKey: key }));
    await hold.entered;

    const second = track(post({ ...BODY, operationKey: key }));
    await ticks();
    expect(second.done()).toBe(false);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    hold.release(typed);
    const [a, b] = [await first.promise, await second.promise];
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body).toEqual({ ...a.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R6: the same key twice at once (Promise.all) is typed once: 201 and 200', async () => {
    const key = newKey();
    const answers = await Promise.all([post({ ...BODY, operationKey: key }), post({ ...BODY, operationKey: key })]);

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201]);
    const created = answers.find((answer) => answer.status === 201) as Answer;
    const replayed = answers.find((answer) => answer.status === 200) as Answer;
    expect(replayed.body).toEqual({ ...created.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R11: a waiter gets the first one\'s not_sent as it is (replayed), and runs none of the flow', async () => {
    const key = newKey();
    const hold = holdNextSend();
    const first = track(post({ ...BODY, operationKey: key }));
    await hold.entered;
    vi.mocked(planAskForSend).mockClear();
    vi.mocked(reserveRelayForSend).mockClear();

    const second = track(post({ ...BODY, operationKey: key }));
    await ticks();
    hold.release(promptWaiting);
    const [a, b] = [await first.promise, await second.promise];

    expect(a.status).toBe(409);
    expect(a.body.code).toBe('PROMPT_WAITING');
    expect(b.status).toBe(409);
    expect(b.body).toEqual({ ...a.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(planAskForSend).not.toHaveBeenCalled();
    expect(reserveRelayForSend).not.toHaveBeenCalled();
  });

  it('T-R5b: a first send that takes 40 s (a launch) is waited out: 200 replayed, typed once', async () => {
    useFakeClock();
    const key = newKey();
    const hold = holdNextSend();
    const first = track(post({ ...BODY, operationKey: key }));
    await advance(0);
    await hold.entered;

    const second = track(post({ ...BODY, operationKey: key }));
    await advance(40_000);
    expect(second.done()).toBe(false);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    hold.release(typed);
    await advance(0);
    const [a, b] = [await first.promise, await second.promise];
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body).toEqual({ ...a.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R5: past the wait limit the second is 409 SEND_OPERATION_IN_PROGRESS unknown, and never typed', async () => {
    useFakeClock();
    const key = newKey();
    const hold = holdNextSend();
    const first = track(post({ ...BODY, operationKey: key }));
    await advance(0);
    await hold.entered;

    const second = track(post({ ...BODY, operationKey: key }));
    await advance(getSendTimeoutMs() + 1);
    expect(second.done()).toBe(true);
    const b = await second.promise;
    expect(b.status).toBe(409);
    expect(b.body).toMatchObject({ code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    hold.release(typed);
    await advance(0);
    expect((await first.promise).status).toBe(201);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R5c: the wait limit is getSendTimeoutMs() — still waiting 1 ms before it, 409 1 ms after it', async () => {
    useFakeClock();
    const key = newKey();
    const hold = holdNextSend();
    const first = track(post({ ...BODY, operationKey: key }));
    await advance(0);
    await hold.entered;

    const second = track(post({ ...BODY, operationKey: key }));
    await advance(getSendTimeoutMs() - 1);
    expect(second.done()).toBe(false);
    await advance(2);
    expect(second.done()).toBe(true);
    expect((await second.promise).body).toMatchObject({ code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' });

    hold.release(typed);
    await advance(0);
    await first.promise;
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('T-R5d: the hand-off screen cuts its request at 30 s; the second still waits and types nothing, a third replays', async () => {
    useFakeClock();
    const key = newKey();
    const hold = holdNextSend();
    const first = track(post({ ...BODY, operationKey: key }));
    await advance(0);
    await hold.entered;

    const screen = new AbortController();
    const second = track(post({ ...BODY, operationKey: key }, { signal: screen.signal }));
    await advance(30_000);
    screen.abort();
    await advance(0);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    await advance(10_000);
    expect(second.done()).toBe(false);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    hold.release(typed);
    await advance(0);
    const a = await first.promise;
    await second.promise.catch(() => undefined);
    expect(a.status).toBe(201);

    const third = await post({ ...BODY, operationKey: key });
    expect(third.status).toBe(200);
    expect(third.body).toEqual({ ...a.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// I2: a first one that typed nothing frees the key
// ---------------------------------------------------------------------------

describe('[#4673 I2] T-R9: after a not_sent first, the same key is a new first attempt and takes the key', () => {
  const refusals: Array<[string, () => void, string]> = [
    ['409 PROMPT_WAITING', () => { sendUserMessage.mockImplementationOnce(async (_db: unknown, p: SendParams) => promptWaiting(p)); }, 'PROMPT_WAITING'],
    ['409 TOOL_POLICY_DENIED', () => {
      vi.mocked(findToolPolicyDenial).mockImplementationOnce((input) => {
        vi.stubEnv('CM_ANTIGRAVITY_USAGE', '');
        return vi.mocked(findToolPolicyDenial).getMockImplementation()!({ ...input, tool: 'antigravity', origin: 'agent' });
      });
    }, 'TOOL_POLICY_DENIED'],
    ['409 foreign session', () => { checkSessionOwnership.mockResolvedValueOnce({ verdict: 'foreign', sessionPath: '/elsewhere' }); }, ''],
  ];

  it.each(refusals)('%s: the second is typed (a new first), the third replays the second', async (_name, refuseOnce, code) => {
    refuseOnce();
    const key = newKey();
    const first = await post({ ...BODY, operationKey: key });
    expect(first.status).toBe(409);
    if (code) expect(first.body.code).toBe(code);
    expect(first.body.sendOutcome ?? 'not_sent').toBe('not_sent');
    const typedBefore = sendUserMessage.mock.calls.length;

    const second = await post({ ...BODY, operationKey: key });
    expect(second.status).toBe(201);
    expect(second.body).not.toHaveProperty('replayed');
    expect(sendUserMessage).toHaveBeenCalledTimes(typedBefore + 1);

    const third = await post({ ...BODY, operationKey: key });
    expect(third.status).toBe(200);
    expect(third.body).toEqual({ ...second.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(typedBefore + 1);
  });
});

// ---------------------------------------------------------------------------
// I2: another body under the same key
// ---------------------------------------------------------------------------

describe('[#4673 I2] T-R12: the same key with another body is 409 SEND_OPERATION_KEY_CONFLICT, not typed', () => {
  it.each([
    ['content', { content: 'something else' }],
    ['model', { model: 'sonnet' }],
    ['role', { role: 'reviewer' }],
    ['brief', { brief: 'skip' }],
    ['imagePath', { imagePath: '.commandmate/attachments/1-a.png' }],
  ])('another %s: 409 not_sent, nothing typed, the first answer kept', async (_name, change) => {
    const key = newKey();
    const first = await post({ ...BODY, operationKey: key });
    expect(first.status).toBe(201);

    const other = await post({ ...BODY, ...change, operationKey: key });
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' });
    expect(other.body).not.toHaveProperty('replayed');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    const again = await post({ ...BODY, operationKey: key });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...first.body, replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// I2 (E4): the second request touches nothing — the spies
// ---------------------------------------------------------------------------

describe('[#4673 I2 E4] T-R13b: the second request reaches no pin, no ask or relay reservation, no roster mark', () => {
  const ASK_PROBE = async (tool: string) => (tool === 'claude' ? '2.1.293 (Claude Code)' : null);

  function stepsTouched(): number[] {
    return [planAskForSend, reserveRelayForSend, pinBriefRequest, readRoleRosterMark].map(
      (step) => vi.mocked(step).mock.calls.length,
    );
  }
  function clearSteps(): void {
    for (const step of [planAskForSend, reserveRelayForSend, pinBriefRequest, readRoleRosterMark]) vi.mocked(step).mockClear();
  }
  function bodyWithAskAndRelay(): Record<string, unknown> & { relayId: string } {
    const relay = createRelay(db, {
      from: { worktreeId: WT_OTHER, instanceId: 'claude' },
      to: { worktreeId: WT, instanceId: 'claude' },
      hops: 1,
      expiresAt: Date.now() + 60_000,
      bindMode: 'bound',
    });
    return { ...BODY, ask: { id: randomUUID(), protocol: 1 }, relayId: relay.id };
  }
  const askRows = () => (db.prepare('SELECT COUNT(*) AS n FROM ask_correlations').get() as { n: number }).n;

  it('settled: nothing of the flow runs for the second; one ask row, the relay bound to the first message', async () => {
    setAskVersionProbeForTest(ASK_PROBE);
    const body = { ...bodyWithAskAndRelay(), operationKey: newKey() };
    // The sender records the bound relay's input boundary, as the real one does before the first key.
    sendUserMessage.mockImplementationOnce(async (_db: unknown, p: SendParams) => {
      p.inputBoundary?.beforeInput(new Date(), 'input_start');
      return typed(p);
    });
    const first = await post(body);
    expect(first.status).toBe(201);
    clearSteps();

    const second = await post(body);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ...first.body, replayed: true });
    expect(stepsTouched()).toEqual([0, 0, 0, 0]);
    expect(askRows()).toBe(1);
    expect(getRelayBinding(db, body.relayId)?.inputMessageId).toBe(first.body.id);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('in flight: nothing of the flow runs for the waiting second', async () => {
    setAskVersionProbeForTest(ASK_PROBE);
    const body = { ...bodyWithAskAndRelay(), operationKey: newKey() };
    const hold = holdNextSend();
    const first = track(post(body));
    await hold.entered;
    clearSteps();

    const second = track(post(body));
    await ticks();
    expect(stepsTouched()).toEqual([0, 0, 0, 0]);
    hold.release(typed);
    const [a, b] = [await first.promise, await second.promise];

    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(stepsTouched()).toEqual([0, 0, 0, 0]);
    expect(askRows()).toBe(1);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('a conflict: nothing of the flow runs for the other body', async () => {
    setAskVersionProbeForTest(ASK_PROBE);
    const body = { ...bodyWithAskAndRelay(), operationKey: newKey() };
    const first = await post(body);
    expect(first.status).toBe(201);
    clearSteps();

    const other = await post({ ...body, content: 'another text' });
    expect(other.body).toMatchObject({ code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' });
    expect(stepsTouched()).toEqual([0, 0, 0, 0]);
    expect(askRows()).toBe(1);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// I2 (E3): a first request whose wrapper threw — no final answer
// ---------------------------------------------------------------------------

describe('[#4673 I2 E3] T-R16: a first request that ended with no answer', () => {
  it('it had entered the send service: kept as 500 unknown, the second is not typed', async () => {
    sendUserMessage.mockImplementationOnce(async (_db: unknown, p: SendParams) => failedUnrecorded(p));
    vi.mocked(preflightSendOutcome).mockImplementationOnce(() => {
      throw new Error('the wrapper failed after the send');
    });
    const key = newKey();
    await post({ ...BODY, operationKey: key }).catch(() => undefined);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    const second = await post({ ...BODY, operationKey: key });
    expect(second.status).toBe(500);
    expect(second.body).toMatchObject({ sendOutcome: 'unknown', replayed: true });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('(control) it had not entered the send service: the key is freed, the same key is typed next', async () => {
    vi.mocked(resolveSendImagePath).mockImplementationOnce(() => ({
      ok: false,
      response: NextResponse.json({ error: 'image refused' }, { status: 400 }),
    }));
    vi.mocked(preflightSendOutcome).mockImplementationOnce(() => {
      throw new Error('the wrapper failed before the send');
    });
    const key = newKey();
    await post({ ...BODY, operationKey: key }).catch(() => undefined);
    expect(sendUserMessage).not.toHaveBeenCalled();

    const second = await post({ ...BODY, operationKey: key });
    expect(second.status).toBe(201);
    expect(second.body).not.toHaveProperty('replayed');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// I2: the key's lifetime (T-R8・T-S3, through the route)
// ---------------------------------------------------------------------------

describe('[#4673 I2] T-R8・T-S3: a settled key is kept 10 minutes from when it settled', () => {
  it('1 ms before 10 min it replays; 1 ms after, the same key is typed again', async () => {
    useFakeClock();
    const key = newKey();
    const hold = holdNextSend();
    const first = track(post({ ...BODY, operationKey: key }));
    await advance(0);
    await hold.entered;
    // Counted from the settle, not from the take: 5 s in flight first.
    await advance(5_000);
    hold.release(typed);
    await advance(0);
    expect((await first.promise).status).toBe(201);

    await advance(10 * 60_000 - 1);
    const before = track(post({ ...BODY, operationKey: key }));
    await advance(0);
    expect((await before.promise).status).toBe(200);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    await advance(2);
    const after = track(post({ ...BODY, operationKey: key }));
    await advance(0);
    const answer = await after.promise;
    expect(answer.status).toBe(201);
    expect(answer.body).not.toHaveProperty('replayed');
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// I5: the scope is (worktree, key); the instance is in the fingerprint
// ---------------------------------------------------------------------------

describe('[#4673 I5] T-R15: the key does not stop other worktrees, and does not reach another instance', () => {
  it('(control) another worktree with the same key: both typed', async () => {
    const key = newKey();
    const a = await post({ ...BODY, operationKey: key });
    const b = await post({ ...BODY, operationKey: key }, { worktreeId: WT_OTHER });

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body).not.toHaveProperty('replayed');
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it('the same worktree, claude then codex with the same key: the second is 409 KEY_CONFLICT, not typed', async () => {
    const key = newKey();
    const a = await post({ ...BODY, operationKey: key });
    const b = await post({ ...BODY, cliToolId: 'codex', operationKey: key });

    expect(a.status).toBe(201);
    expect(b.status).toBe(409);
    expect(b.body).toMatchObject({ code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('the same worktree and tool, codex then codex-2 with the same key: the second is 409 KEY_CONFLICT, not typed', async () => {
    const key = newKey();
    const a = await post({ ...BODY, cliToolId: 'codex', instanceId: 'codex', operationKey: key });
    const b = await post({ ...BODY, cliToolId: 'codex', instanceId: 'codex-2', operationKey: key });

    expect(a.status).toBe(201);
    expect(b.status).toBe(409);
    expect(b.body).toMatchObject({ code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' });
    expect(b.body).not.toHaveProperty('replayed');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('(control) the same worktree, two instances, two keys: both typed', async () => {
    const a = await post({ ...BODY, operationKey: newKey() });
    const b = await post({ ...BODY, cliToolId: 'codex', operationKey: newKey() });

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });
});
