/**
 * Issue #4704: two of the calls an interrupt makes to an OpenCode V2 server —
 * which conversations are running, and stop this one. The approvals it rejects in
 * between are in `tests/unit/cli-tools/opencode-v2-interrupt-4704.test.ts`.
 *
 * Only `fetch` and the clock are stubbed. The four answers below are the ones
 * OpenCode 2.4.4 gave when it was captured (2026-12-23), copied as they came.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fetchOpencodeV2ActiveSessions,
  fetchOpencodeV2PendingPermissions,
  interruptOpencodeV2Session,
  replyOpencodeV2Permission,
} from '@/lib/hooks/sources/opencode-v2/client';

const PORT = 4311;
const PASSWORD = 'pw-4704-client';
const AUTHORIZATION = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`;
const SESSION = 'ses_d5f8f2646ffevPF4thQgo981Nt';
const BASE = `http://127.0.0.1:${PORT}`;

/** Captured from OpenCode 2.4.4. */
const CAPTURED = {
  activeRunning: '{"data":{"ses_d5f8f2646ffevPF4thQgo981Nt":{"type":"running"}}}',
  activeIdle: '{"data":{}}',
  interruptRunning: '{"interrupted":true}',
  interruptIdle: '{"interrupted":false}',
};

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function answer(body: string, status = 200): void {
  fetchMock.mockImplementation(async () => new Response(body, { status }));
}

/** A server that takes the request and never answers it: only the signal ends it. */
function hang(): void {
  fetchMock.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      })
  );
}

/** What `call` settled with, and after how many milliseconds of the fake clock. */
async function settledAt<T>(call: () => Promise<T>): Promise<{ value: T; after: number }> {
  const startedAt = Date.now();
  let after = -1;
  const pending = call().then((value) => {
    after = Date.now() - startedAt;
    return value;
  });
  await vi.runAllTimersAsync();
  return { value: await pending, after };
}

beforeEach(() => {
  vi.useFakeTimers();
  // `AbortSignal.timeout` runs on a clock of its own; put it on the fake one.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('[#4704] fetchOpencodeV2ActiveSessions', () => {
  it('asks the instance’s own server, with its password', async () => {
    answer(CAPTURED.activeIdle);
    await fetchOpencodeV2ActiveSessions(PORT, PASSWORD);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/session/active`);
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('authorization')).toBe(AUTHORIZATION);
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('error');
  });

  it('reads the captured answer of a running conversation', async () => {
    answer(CAPTURED.activeRunning);
    expect(await fetchOpencodeV2ActiveSessions(PORT, PASSWORD)).toEqual([SESSION]);
  });

  it('reads the captured answer with nothing running as none, not as unreadable', async () => {
    answer(CAPTURED.activeIdle);
    expect(await fetchOpencodeV2ActiveSessions(PORT, PASSWORD)).toEqual([]);
  });

  it('returns every running conversation', async () => {
    answer('{"data":{"ses_a":{"type":"running"},"ses_b":{"type":"running"}}}');
    expect(await fetchOpencodeV2ActiveSessions(PORT, PASSWORD)).toEqual(['ses_a', 'ses_b']);
  });

  it.each([
    ['`data` is an array', '{"data":[]}', 200],
    ['`data` is null', '{"data":null}', 200],
    ['there is no `data`', '{}', 200],
    ['one entry is `idle`', '{"data":{"ses_a":{"type":"running"},"ses_b":{"type":"idle"}}}', 200],
    ['one entry has no `type`', '{"data":{"ses_a":{"type":"running"},"ses_b":{}}}', 200],
    ['one entry is a string', '{"data":{"ses_a":{"type":"running"},"ses_b":"running"}}', 200],
    ['one entry is null', '{"data":{"ses_a":{"type":"running"},"ses_b":null}}', 200],
    ['the body is an array', '[]', 200],
    ['the body is null', 'null', 200],
    ['the body is empty', '', 200],
    ['the body is not JSON', '<html>', 200],
    ['401, whatever the body', CAPTURED.activeIdle, 401],
    ['404, whatever the body', CAPTURED.activeIdle, 404],
    ['201, whatever the body', CAPTURED.activeIdle, 201],
  ])('is null when %s', async (_label, body, status) => {
    answer(body, status);
    expect(await fetchOpencodeV2ActiveSessions(PORT, PASSWORD)).toBeNull();
  });

  it('is null when nothing listens', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    expect(await fetchOpencodeV2ActiveSessions(PORT, PASSWORD)).toBeNull();
  });

  it('gives up after 2 seconds, with null', async () => {
    hang();
    expect(await settledAt(() => fetchOpencodeV2ActiveSessions(PORT, PASSWORD))).toEqual({ value: null, after: 2_000 });
  });
});

describe('[#4704] interruptOpencodeV2Session', () => {
  it('POSTs `{}` to that conversation, with the password', async () => {
    answer(CAPTURED.interruptRunning);
    await interruptOpencodeV2Session(PORT, PASSWORD, SESSION);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/api/session/${SESSION}/interrupt?resume=true`);
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(AUTHORIZATION);
    expect(headers.get('content-type')).toBe('application/json');
    expect(init.redirect).toBe('error');
  });

  it('encodes the ID into one path segment', async () => {
    answer(CAPTURED.interruptRunning);
    await interruptOpencodeV2Session(PORT, PASSWORD, 'ses/../a?b#c');
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE}/api/session/ses%2F..%2Fa%3Fb%23c/interrupt?resume=true`);
  });

  it('reads the captured answers: true stopped it, false found nothing running', async () => {
    answer(CAPTURED.interruptRunning);
    expect(await interruptOpencodeV2Session(PORT, PASSWORD, SESSION)).toBe(true);
    answer(CAPTURED.interruptIdle);
    expect(await interruptOpencodeV2Session(PORT, PASSWORD, SESSION)).toBe(false);
  });

  it.each([
    ['there is no `interrupted`', '{}', 200],
    ['`interrupted` is not a boolean', '{"interrupted":"true"}', 200],
    ['the value is wrapped in `data`', '{"data":{"interrupted":true}}', 200],
    ['the body is null', 'null', 200],
    ['the body is empty', '', 200],
    ['404, whatever the body', CAPTURED.interruptRunning, 404],
    ['500, whatever the body', CAPTURED.interruptRunning, 500],
  ])('is null when %s', async (_label, body, status) => {
    answer(body, status);
    expect(await interruptOpencodeV2Session(PORT, PASSWORD, SESSION)).toBeNull();
  });

  it('gives up after 2 seconds, with null', async () => {
    hang();
    expect(await settledAt(() => interruptOpencodeV2Session(PORT, PASSWORD, SESSION))).toEqual({ value: null, after: 2_000 });
  });
});

describe('[#4704] negative control: the calls that were there keep their wait', () => {
  it('a pending-approvals read still gives up after 5 seconds', async () => {
    hang();
    expect(await settledAt(() => fetchOpencodeV2PendingPermissions(PORT, PASSWORD))).toEqual({ value: null, after: 5_000 });
  });

  it.each<[string, string | undefined, string]>([
    ['without a message', undefined, '{"decision":"once"}'],
    ['with one', 'not that file', '{"decision":"once","message":"not that file"}'],
  ])('an approval’s answer %s still gives up after 5 seconds, and is sent as it was', async (_label, message, body) => {
    hang();
    expect(await settledAt(() => replyOpencodeV2Permission(PORT, PASSWORD, SESSION, 'per_a', 'once', message))).toEqual({
      value: false,
      after: 5_000,
    });
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.body])).toEqual([
      [`${BASE}/api/session/${SESSION}/permission/per_a/reply`, body],
    ]);
  });
});
