/**
 * Issue #4684 PR1 (design v2 §5・§6 T-E1・T-H1): `useDirectInput` puts a new `operationKey` on each
 * request its `run()` sends — one request, one key. A request the browser's network layer resends
 * carries the same body (the same key); the next batch is a new call of `run()` (a new key).
 *
 * Every row runs for the primary instance (no `instanceId` in the body, #869) and for another
 * instance (E1): a key put in one branch of the body only is red on the other row.
 *
 * - Red before the fix (T-E1): every row that reads `operationKey`.
 * - Green before the fix: one call is one fetch, also on a 500 and a network failure (I1); the
 *   readers read the new answers as today (T-H1: a replayed 200 is a success, a 409 in progress a
 *   failure that drops the queue).
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useDirectInput, DIRECT_INPUT_ERROR_KEY } from '@/hooks/useDirectInput';
import { MAX_DIRECT_INPUT_EVENTS, type DirectInputEvent } from '@/types/direct-input';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';

const WORKTREE_ID = 'wt-4684-di';

interface PendingCall {
  url: string;
  body: Record<string, unknown> & { events: DirectInputEvent[] };
  settle: (init?: { ok?: boolean; status?: number; body?: Record<string, unknown> }) => void;
  fail: (error?: unknown) => void;
}

let calls: PendingCall[] = [];

/** A `fetch` that never resolves by itself: the test decides when each answer lands. */
function installManualFetch(): void {
  global.fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    let settle!: PendingCall['settle'];
    let fail!: PendingCall['fail'];
    const promise = new Promise<Response>((resolve, reject) => {
      settle = ({ ok = true, status = 200, body = { success: ok } } = {}) =>
        resolve({ ok, status, json: async () => body } as Response);
      fail = (error = new Error('network down')) => reject(error);
    });
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')), settle, fail });
    return promise;
  }) as unknown as typeof fetch;
}

function textEvents(n: number, offset = 0): DirectInputEvent[] {
  return Array.from({ length: n }, (_, i) => ({ type: 'text', text: `k${offset + i}` }) as const);
}

const INSTANCES = [
  ['the primary instance', undefined, undefined],
  ['another instance', 'claude-2', 'claude-2'],
] as const;

beforeEach(() => {
  calls = [];
  installManualFetch();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('[#4684 I1] T-E1: one request of run(), one new operationKey', () => {
  it.each(INSTANCES)('%s: one batch of two events is one request with one key of the agreed shape', async (_name, instanceId, expected) => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current.send([{ type: 'text', text: 'y' }, { type: 'key', key: 'Enter' }]));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`/api/worktrees/${WORKTREE_ID}/direct-input`);
    expect(calls[0].body).toEqual({
      cliToolId: 'claude',
      events: [{ type: 'text', text: 'y' }, { type: 'key', key: 'Enter' }],
      ...(expected ? { instanceId: expected } : {}),
      operationKey: expect.stringMatching(SEND_OPERATION_KEY_PATTERN),
    });
    await act(async () => calls[0].settle());
  });

  it.each(INSTANCES)('%s: the batch typed while the first is in flight is the next request, with another key', async (_name, instanceId) => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current.send([{ type: 'key', key: 'Enter' }]));
    act(() => result.current.send([{ type: 'key', key: 'Enter' }]));
    expect(calls).toHaveLength(1);
    await act(async () => calls[0].settle());

    expect(calls).toHaveLength(2);
    expect(calls[0].body.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(calls[1].body.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(calls[1].body.operationKey).not.toBe(calls[0].body.operationKey);
    expect(calls[1].body.events).toEqual([{ type: 'key', key: 'Enter' }]);
    await act(async () => calls[1].settle());
  });

  it.each(INSTANCES)('%s: a queue split by the cap is two requests with two keys', async (_name, instanceId) => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current.send(textEvents(1)));
    act(() => result.current.send(textEvents(MAX_DIRECT_INPUT_EVENTS + 1, 1)));
    await act(async () => calls[0].settle());
    await act(async () => calls[1].settle());

    expect(calls).toHaveLength(3);
    expect(calls[1].body.events).toHaveLength(MAX_DIRECT_INPUT_EVENTS);
    expect(calls[2].body.events).toHaveLength(1);
    const keys = calls.map((call) => call.body.operationKey);
    for (const key of keys) expect(key).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(new Set(keys).size).toBe(3);
    await act(async () => calls[2].settle());
  });

  it.each(INSTANCES)('%s: two presses of the same Enter (two calls, apart) carry two keys', async (_name, instanceId) => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current.send([{ type: 'key', key: 'Enter' }]));
    await act(async () => calls[0].settle());
    act(() => result.current.send([{ type: 'key', key: 'Enter' }]));
    await act(async () => calls[1].settle());

    expect(calls).toHaveLength(2);
    expect(calls[0].body.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(calls[1].body.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(calls[1].body.operationKey).not.toBe(calls[0].body.operationKey);
  });
});

describe('[#4684 I1] one call is one fetch, also when it fails (negative control)', () => {
  it.each([
    ['a 500', (call: PendingCall) => call.settle({ ok: false, status: 500, body: { error: 'x' } })],
    ['a network failure', (call: PendingCall) => call.fail()],
  ] as const)('%s: no second request is sent for it', async (_name, end) => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude'));

    act(() => result.current.send([{ type: 'key', key: 'Enter' }]));
    await act(async () => end(calls[0]));

    expect(calls).toHaveLength(1);
    expect(result.current.error).toBe(DIRECT_INPUT_ERROR_KEY);
  });
});

describe('[#4684 §4] T-H1: the new answers are read as today (negative control)', () => {
  it('a replayed 200 { success, replayed } is a success: sendAndWait resolves true and the next batch goes', async () => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude'));

    let verdict: Promise<boolean> | undefined;
    act(() => { verdict = result.current.sendAndWait([{ type: 'key', key: 'Enter' }]); });
    act(() => result.current.send([{ type: 'key', key: 'Down' }]));
    await act(async () => calls[0].settle({ ok: true, status: 200, body: { success: true, replayed: true } }));

    await expect(verdict).resolves.toBe(true);
    expect(calls).toHaveLength(2);
    expect(result.current.error).toBeNull();
    await act(async () => calls[1].settle());
  });

  it('a 409 SEND_OPERATION_IN_PROGRESS is a failure: sendAndWait resolves false, the queue is dropped', async () => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude'));

    let verdict: Promise<boolean> | undefined;
    act(() => { verdict = result.current.sendAndWait([{ type: 'key', key: 'Enter' }]); });
    act(() => result.current.send([{ type: 'key', key: 'Down' }]));
    await act(async () => calls[0].settle({
      ok: false,
      status: 409,
      body: { error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' },
    }));

    await expect(verdict).resolves.toBe(false);
    expect(calls).toHaveLength(1);
    expect(result.current.error).toBe(DIRECT_INPUT_ERROR_KEY);
  });
});

// ---------------------------------------------------------------------------
// t3 (review b P2, E14; enabler-repro-4684-r1 §4 R1〜R4): a press after a failed request is a new key.
// The first request may have typed before its answer was lost; the human's next press must reach
// the pane, so it must not carry the failed request's key (the server would replay that answer).
// ---------------------------------------------------------------------------

const FAILED_FIRSTS = [
  ['a network failure (R1)', (call: PendingCall) => call.fail()],
  ['a 500 (R2)', (call: PendingCall) => call.settle({ ok: false, status: 500, body: { error: 'x' } })],
  ['a 409 SEND_OPERATION_IN_PROGRESS (R3)', (call: PendingCall) => call.settle({
    ok: false,
    status: 409,
    body: { error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' },
  })],
] as const;

const FAILED_ROWS = INSTANCES.flatMap(([instance, instanceId]) =>
  FAILED_FIRSTS.map(([failure, end]) => [instance, failure, instanceId, end] as const));

describe('[#4684 I1] t3: the press after a failed request carries a new key (E14)', () => {
  it.each(FAILED_ROWS)('%s, after %s: the next send is another request with another key, the same events', async (_instance, _failure, instanceId, end) => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current.send([{ type: 'key', key: 'Enter' }]));
    await act(async () => end(calls[0]));
    expect(result.current.error).toBe(DIRECT_INPUT_ERROR_KEY);

    act(() => result.current.send([{ type: 'key', key: 'Enter' }]));
    await act(async () => calls[1].settle());

    expect(calls).toHaveLength(2);
    const [a, b] = calls.map((call) => call.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    expect(b.events).toEqual(a.events);
  });

  it.each(FAILED_ROWS)('%s, after %s through sendAndWait (R4): the resend of the same event is another key', async (_instance, _failure, instanceId, end) => {
    const { result } = renderHook(() => useDirectInput(WORKTREE_ID, 'claude', instanceId));

    let first: Promise<boolean> | undefined;
    act(() => { first = result.current.sendAndWait([{ type: 'key', key: 'Enter' }]); });
    await act(async () => end(calls[0]));
    await expect(first).resolves.toBe(false);

    let second: Promise<boolean> | undefined;
    act(() => { second = result.current.sendAndWait([{ type: 'key', key: 'Enter' }]); });
    await act(async () => calls[1].settle());
    await expect(second).resolves.toBe(true);

    expect(calls).toHaveLength(2);
    const [a, b] = calls.map((call) => call.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    expect(b.events).toEqual(a.events);
  });
});
