/**
 * Issue #4673 T-E5 (design v2 §4・§5 I3, R2): the composer's confirmed resend of a send whose outcome
 * is unknown is a new send — its `/send` carries a key other than the first one's, so the server
 * types it (+1) instead of answering the first one's replay. The hook wired as the panes wire it,
 * over the real `worktreeApi.sendMessage` and a stubbed `fetch`.
 *
 * Red before the fix: neither body carries a key. The confirmation itself (no resend without it) is
 * pinned, unchanged, by `usePendingMessages-unknown-4503.test.tsx`.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { isSendOutcomeUnknown, usePendingMessages, type PendingConnectivity, type SendFn } from '@/hooks/usePendingMessages';
import { worktreeApi } from '@/lib/api-client';

const OPERATION_KEY = /^[A-Za-z0-9_-]{16,128}$/;
const ONLINE: PendingConnectivity = { offline: false, reachable: true };
const GRACE_MS = 5;
const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, GRACE_MS * 5)));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('[#4673 T-E5] a confirmed resend after unknown carries a new operationKey', () => {
  it('unknown → retry({ confirmedResend: true }): two /send POSTs, two keys of the agreed shape', async () => {
    const answers = [
      json(500, { error: 'submit could not be confirmed', sendOutcome: 'unknown' }),
      json(201, { id: 'm-2', worktreeId: 'w1', role: 'user', content: 'hello', timestamp: '2026-11-29T00:00:00.000Z' }),
    ];
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answers.shift() ?? json(201, {}));
    vi.stubGlobal('fetch', fetchMock);
    const sendFn: SendFn = (content, options) => worktreeApi.sendMessage('w1', content, options);

    const { result } = renderHook(() =>
      usePendingMessages({
        worktreeId: 'w1',
        serverMessages: [],
        sendFn,
        connectivity: ONLINE,
        resendGraceMs: GRACE_MS,
        isOutcomeUnknown: isSendOutcomeUnknown,
        holdInFlightOnTimeout: true,
      }),
    );
    act(() => result.current.sendOptimistic('hello', { cliToolId: 'claude' }));
    await flush();
    expect(result.current.messages[0].optimisticState).toBe('unknown');

    act(() => result.current.retry(result.current.pending[0].tempId, { confirmedResend: true }));
    await flush();

    const keys = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/send'))
      .map(([, init]) => (JSON.parse(String(init?.body)) as Record<string, unknown>).operationKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(keys[1]).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(keys[1]).not.toBe(keys[0]);
  });
});
