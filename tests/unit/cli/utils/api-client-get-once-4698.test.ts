/**
 * `ApiClient.getOnce` (Issue #4698 t7, I11 the fourth time; pm-answer-4698-t5-r3 「r4 の STOP への答え」,
 * enabler-4698-transport): ONE GET on node:http — never `fetch`, whose undici resends a body-less
 * GET answered 421 on a new connection even under `redirect: 'manual'`.
 *
 *  - Every status comes back as it is: a 2xx is the body; 30x / 401 / 407 / 408 / 421 / 5xx are the
 *    `ApiError` `get` throws (status and payload kept) — nothing is followed, nothing resent.
 *  - `agent: false`: no connection is kept or reused (two calls, two connections).
 *  - The bound is `remainingMs` (the caller's monotonic deadline) and nothing else: no wall clock
 *    (the wall clock moved an hour ahead or back changes nothing), past it the request is destroyed
 *    (`DeadlineExceededError`, 124); spent before the call, nothing is dialled at all.
 *  - A connection closed on accept or in the middle of the answer is a network failure (exit 1, as
 *    `fetch failed` is for the other methods), never a second request.
 *  - The other methods are unchanged: `get` still goes through `fetch`.
 *
 * A real HTTP server on 127.0.0.1 and an ephemeral port (never 3000) counts the TCP connections
 * (`connection`) and the HTTP requests (`request`) apart. fccdac8ee has no `getOnce` (red).
 *
 * @vitest-environment node
 */

import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, DeadlineExceededError, isDeadlineExceeded } from '../../../../src/cli/utils/api-client';

vi.setConfig({ testTimeout: 15_000 });

type Mode = 'json' | 'silent' | 'close-on-accept' | 'close-mid-response' | 'huge' | number;

let server: http.Server;
let port = 0;
let mode: Mode = 'json';
let tcp = 0;
let requests: Array<{ method?: string; url?: string; authorization?: string; connection?: string }> = [];
const sockets: Socket[] = [];
let socketClosed = 0;
/** Each test's own server: a socket of an earlier test closing late is not counted. */
let generation = 0;

beforeEach(async () => {
  mode = 'json';
  tcp = 0;
  requests = [];
  socketClosed = 0;
  generation += 1;
  const own = generation;
  server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, connection: req.headers.connection });
    if (mode === 'silent') return;
    if (mode === 'close-mid-response') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
      res.write('{"inst');
      setTimeout(() => res.socket?.destroy(), 20);
      return;
    }
    if (mode === 'huge') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(`{"x":"${'a'.repeat(3 * 1024 * 1024)}"}`);
      return;
    }
    if (typeof mode === 'number') {
      res.writeHead(mode, { 'Content-Type': 'application/json', Location: '/api/worktrees?includeStatus=0' });
      res.end(JSON.stringify({ error: `answered ${mode}` }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  server.on('connection', (socket: Socket) => {
    tcp += 1;
    sockets.push(socket);
    socket.on('close', () => {
      if (own === generation) socketClosed += 1;
    });
    if (mode === 'close-on-accept') socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
  if (port === 3000) throw new Error('the ephemeral port came out as 3000');
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const client = (token?: string): ApiClient => new ApiClient({ baseUrl: `http://127.0.0.1:${port}`, ...(token ? { token } : {}) });
type Once = { getOnce: <T>(path: string, remainingMs: number) => Promise<T> };
const once = (c: ApiClient): Once['getOnce'] => {
  const method = (c as unknown as Partial<Once>).getOnce;
  if (typeof method !== 'function') throw new Error('ApiClient has no getOnce');
  return method.bind(c);
};
const settle = (ms = 50): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('getOnce: one GET, every status as it is (I11)', () => {
  it('(red) 200: the body, one TCP connection, one request, the token sent, fetch never called', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const answer = await once(client('t0k'))<{ ok: boolean; path: string }>('/api/x?y=1', 5_000);
    await settle();
    expect(answer).toEqual({ ok: true, path: '/api/x?y=1' });
    expect({ tcp, requests: requests.map((r) => `${r.method} ${r.url}`), auth: requests[0]?.authorization }).toEqual({
      tcp: 1,
      requests: ['GET /api/x?y=1'],
      auth: 'Bearer t0k',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('(red) agent:false — two calls are two connections (nothing kept or reused)', async () => {
    const c = client();
    await once(c)('/a', 5_000);
    await once(c)('/b', 5_000);
    await settle();
    expect({ tcp, requests: requests.length, connection: requests.map((r) => r.connection) }).toEqual({ tcp: 2, requests: 2, connection: ['close', 'close'] });
  });

  it.each([301, 307, 308, 421, 401, 407, 408, 500])('(red) %i: the ApiError with that status, one connection, one request, nothing followed', async (status) => {
    mode = status;
    const error = await once(client())('/api/worktrees/wt1/resolve-target?instance=agy&with=path', 5_000).catch((e: unknown) => e);
    await settle();
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).statusCode).toBe(status);
    expect({ tcp, requests: requests.map((r) => r.url) }).toEqual({ tcp: 1, requests: ['/api/worktrees/wt1/resolve-target?instance=agy&with=path'] });
  });

  it('(red) the payload of a failure is read as get reads it (the server\'s error)', async () => {
    mode = 500;
    const error = (await once(client())('/x', 5_000).catch((e: unknown) => e)) as ApiError;
    expect(error.message).toBe('Server error: answered 500');
    expect(error.payload).toEqual({ error: 'answered 500' });
  });
});

describe('getOnce: closed connections are failures, never a second request', () => {
  it('(red) closed on accept: a network failure (exit 1), one connection, no request', async () => {
    mode = 'close-on-accept';
    const error = await once(client())('/x', 5_000).catch((e: unknown) => e);
    await settle();
    expect(error).toBeInstanceOf(ApiError);
    expect(isDeadlineExceeded(error)).toBe(false);
    expect((error as ApiError).exitCode).toBe(1);
    expect({ tcp, requests: requests.length }).toEqual({ tcp: 1, requests: 0 });
  });

  it('(red) closed in the middle of the answer: a network failure (exit 1), one connection, one request', async () => {
    mode = 'close-mid-response';
    const error = await once(client())('/x', 5_000).catch((e: unknown) => e);
    await settle();
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).exitCode).toBe(1);
    expect({ tcp, requests: requests.length }).toEqual({ tcp: 1, requests: 1 });
  });

  it('(red) a body over the limit is a failure, not held whole', async () => {
    mode = 'huge';
    const error = await once(client())('/x', 5_000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(requests).toHaveLength(1);
  });
});

describe('getOnce: bounded by remainingMs only (S8)', () => {
  it('(red) no answer: DeadlineExceededError at remainingMs, and the connection is closed', async () => {
    mode = 'silent';
    const started = performance.now();
    const error = await once(client())('/x', 300).catch((e: unknown) => e);
    const took = performance.now() - started;
    await settle(100);
    expect(error).toBeInstanceOf(DeadlineExceededError);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(2_000);
    expect({ tcp, requests: requests.length, socketClosed }).toEqual({ tcp: 1, requests: 1, socketClosed: 1 });
  });

  it('(red) spent before the call: DeadlineExceededError, nothing dialled', async () => {
    const error = await once(client())('/x', 0).catch((e: unknown) => e);
    await settle();
    expect(error).toBeInstanceOf(DeadlineExceededError);
    expect({ tcp, requests: requests.length }).toEqual({ tcp: 0, requests: 0 });
  });

  it('(red) the wall clock an hour ahead or behind changes nothing (answered, and bounded on time)', async () => {
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 3_600_000);
    await expect(once(client())('/x', 5_000)).resolves.toMatchObject({ ok: true });
    vi.mocked(Date.now).mockImplementation(() => real() - 3_600_000);
    mode = 'silent';
    const started = performance.now();
    await expect(once(client())('/x', 300)).rejects.toBeInstanceOf(DeadlineExceededError);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('the other methods are unchanged', () => {
  it('get still goes through fetch (one call), getOnce through none', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await client().get('/x');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(typeof (client() as unknown as Partial<Once>).getOnce).toBe('function');
  });
});
