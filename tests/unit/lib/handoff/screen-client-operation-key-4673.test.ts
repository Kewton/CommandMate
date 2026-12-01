/**
 * Issue #4673 T-E3 (design v2 §4, R4): the hand-off text send `handoffApi.sendText` puts one
 * `operationKey` on its `/send` — a key of the agreed shape, a new one for each call (red before
 * the fix). It takes no key from its caller (reinstruct t1b T-E3: no override argument), so none is
 * pinned here. The other hand-off writes carry none (negative control: green before the fix).
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { handoffApi } from '@/lib/handoff/screen-client';

const OPERATION_KEY = /^[A-Za-z0-9_-]{16,128}$/;
const TARGET = { cliToolId: 'claude', instanceId: 'claude' };
const SENT = { id: 'm-4673', role: 'user', content: 'the request text', timestamp: '2026-11-29T00:00:00.000Z' };

function stubFetch() {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
    new Response(JSON.stringify(url.endsWith('/send') ? SENT : { ok: true }), {
      status: url.endsWith('/send') ? 201 : 200,
      headers: { 'content-type': 'application/json' },
    }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const bodiesTo = (fetchMock: ReturnType<typeof stubFetch>, suffix: string): Array<Record<string, unknown>> =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith(suffix))
    .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('[#4673 T-E3] handoffApi.sendText puts an operationKey on its /send', () => {
  it('the body carries a key of the agreed shape, beside the fields it had', async () => {
    const fetchMock = stubFetch();
    expect(await handoffApi.sendText('wt-1', 'the request text', TARGET)).toMatchObject({ ok: true });

    const [body] = bodiesTo(fetchMock, '/send');
    expect(body.operationKey).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(body).toMatchObject({ content: 'the request text', cliToolId: 'claude', instanceId: 'claude', brief: 'skip' });
  });

  it('two calls (the first send and a confirmed resend) carry two keys', async () => {
    const fetchMock = stubFetch();
    await handoffApi.sendText('wt-1', 'the request text', TARGET);
    await handoffApi.sendText('wt-1', 'the request text', TARGET);

    const [first, second] = bodiesTo(fetchMock, '/send').map((body) => body.operationKey);
    expect(first).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).not.toBe(first);
  });

  it('(negative control) a hand-off write that is not the send carries no key', async () => {
    const fetchMock = stubFetch();
    await handoffApi.decide('wt-1', 'r1', { ifVersion: 1, decisions: [] });

    const [body] = bodiesTo(fetchMock, '/decide');
    expect(body).toBeDefined();
    expect(body).not.toHaveProperty('operationKey');
  });
});
