/**
 * Issue #4673 T-E1・T-E4 (design v2 §4, R2): the composer's `worktreeApi.sendMessage` puts one
 * `operationKey` on each `/send` it posts — every surface that types into the pane (the PC and
 * mobile composer, the `/sessions` tile, the hand-off page's composer) goes through it.
 *
 * - T-E1 (red before the fix): the body carries a key of the agreed shape; two calls carry two keys
 *   (never one per module); a caller's own key is the one sent.
 * - T-E4 (negative control, green before the fix): one call is one `fetch`, on a 5xx and on a
 *   dropped connection too — `fetchApiResponse` never retries a POST, which is what makes "one call,
 *   one key" the same as "one request, one key".
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { worktreeApi } from '@/lib/api-client';

/** The agreed shape (PM 11-29 Q1), the same as the instance creation key (#4132). */
const OPERATION_KEY = /^[A-Za-z0-9_-]{16,128}$/;

const CREATED_ROW = {
  id: 'msg-4673', worktreeId: 'wt-1', role: 'user', content: 'ship it', timestamp: '2026-11-29T00:00:00.000Z',
  messageType: 'normal', archived: false, cliToolId: 'claude', instanceId: 'claude',
};

function stubFetch(answer: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answer());
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const created = () => new Response(JSON.stringify(CREATED_ROW), { status: 201, headers: { 'content-type': 'application/json' } });
const bodyOf = (fetchMock: ReturnType<typeof stubFetch>, n = 0): Record<string, unknown> =>
  JSON.parse(String((fetchMock.mock.calls[n][1] as RequestInit).body)) as Record<string, unknown>;

type SendOptions = Parameters<typeof worktreeApi.sendMessage>[2];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('[#4673 T-E1] worktreeApi.sendMessage puts an operationKey on each /send', () => {
  it('the body carries a key of the agreed shape, beside the fields it had', async () => {
    const fetchMock = stubFetch(created);
    await worktreeApi.sendMessage('wt-1', 'ship it', { cliToolId: 'claude', instanceId: 'claude' });

    const body = bodyOf(fetchMock);
    expect(body.operationKey).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(body).toMatchObject({ content: 'ship it', cliToolId: 'claude', instanceId: 'claude' });
  });

  it('two calls (two presses) carry two keys', async () => {
    const fetchMock = stubFetch(created);
    await worktreeApi.sendMessage('wt-1', 'ship it', { cliToolId: 'claude' });
    await worktreeApi.sendMessage('wt-1', 'ship it', { cliToolId: 'claude' });

    const [first, second] = [bodyOf(fetchMock, 0).operationKey, bodyOf(fetchMock, 1).operationKey];
    expect(first).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).not.toBe(first);
  });

  it('a key the caller gives is the one sent', async () => {
    const fetchMock = stubFetch(created);
    const given = 'caller-given-key-4673';
    await worktreeApi.sendMessage('wt-1', 'ship it', { cliToolId: 'claude', operationKey: given } as unknown as SendOptions);

    expect(bodyOf(fetchMock).operationKey).toBe(given);
  });
});

describe('[#4673 T-E4] one call is one fetch (negative control: a POST is never retried)', () => {
  it.each([
    ['a 500', () => new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'content-type': 'application/json' } })],
    ['a 502 page', () => new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })],
    ['a dropped connection', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('%s: one fetch, and the call fails', async (_name, answer) => {
    const fetchMock = stubFetch(answer);
    await expect(worktreeApi.sendMessage('wt-1', 'ship it', { cliToolId: 'claude' })).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
