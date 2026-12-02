/**
 * The fence of `tests/setup.ts` in front of `node:http` / `node:https` too (Issue #4698 t7,
 * pm-answer-4698-t5-r3 「r4 の STOP への答え」: required once the headless read went to node:http).
 * The same rule as `fetch`'s (Issue #4176), not a new one: a request to a loopback host on a fenced
 * port (3000, the suite's `CM_PORT` / `MCBD_PORT`, a port the client's `.env` names) is refused
 * unsent, failing as a closed port does (`ECONNREFUSED`), and recorded
 * (`refusedRealServerRequests`, #4191); anything else goes to the real `request` / `get`.
 *
 *  - positive: a fenced port gets no connection (a server of this test's own on an ephemeral port,
 *    fenced by name), through `request` and `get`, with a URL or with options;
 *  - negative: an unfenced ephemeral port is reached, through both;
 *  - installed: the real `http` / `https` modules of this worker carry the fence (checked BEFORE
 *    anything is dialled, so a missing fence fails here instead of sending), and 3000 is refused
 *    and recorded through them.
 *
 * fccdac8ee has no node:http fence (red: the helpers do not exist, nothing is dialled).
 *
 * @vitest-environment node
 */
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fence from '../../helpers/real-server-fence';

interface NodeHttpFence {
  fenceNodeHttp: (
    module: { request: typeof http.request; get: typeof http.get },
    protocol: 'http:' | 'https:',
    ports: readonly number[],
    onRefused?: (request: fence.RefusedRequest) => void,
  ) => void;
  isFencedNodeHttp: (fn: unknown) => boolean;
}

const api = fence as unknown as Partial<NodeHttpFence>;
const need = <K extends keyof NodeHttpFence>(name: K): NodeHttpFence[K] => {
  const value = api[name];
  if (typeof value !== 'function') throw new Error(`real-server-fence has no ${name}`);
  return value as NodeHttpFence[K];
};

let server: http.Server;
let port = 0;
let connections = 0;

beforeEach(async () => {
  connections = 0;
  server = http.createServer((_req, res) => res.end('ok'));
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
  if (port === 3000) throw new Error('the ephemeral port came out as 3000');
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A private copy of the module's two functions, fenced (the real module is not touched). */
function fencedCopy(ports: readonly number[], refused: fence.RefusedRequest[]): { request: typeof http.request; get: typeof http.get } {
  const copy = { request: http.request, get: http.get };
  need('fenceNodeHttp')(copy, 'http:', ports, (r) => refused.push(r));
  return copy;
}

/** Settle one request: its status, or the error's code. */
function outcome(req: http.ClientRequest): Promise<string> {
  return new Promise((resolve) => {
    req.on('response', (res) => {
      res.resume();
      resolve(String(res.statusCode));
    });
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
  });
}

describe('fenceNodeHttp: the fetch fence\'s rule on node:http (t7)', () => {
  it('(red) positive: a fenced port gets nothing, through request and get, URL or options; each refusal recorded', async () => {
    const refused: fence.RefusedRequest[] = [];
    const copy = fencedCopy([port], refused);
    const byUrl = copy.request(`http://127.0.0.1:${port}/a`);
    const settledUrl = outcome(byUrl);
    byUrl.end();
    const byOptions = copy.request({ host: '127.0.0.1', port, path: '/b', method: 'GET' });
    const settledOptions = outcome(byOptions);
    byOptions.end();
    const got = outcome(copy.get({ hostname: 'localhost', port, path: '/c' }));
    expect(await Promise.all([settledUrl, settledOptions, got])).toEqual(['ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED']);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connections).toBe(0);
    expect(refused.map((r) => r.port)).toEqual([port, port, port]);
  });

  it('(red) negative: an unfenced port is reached, through request and get', async () => {
    const refused: fence.RefusedRequest[] = [];
    const copy = fencedCopy([3000], refused);
    // agent:false — a kept-alive connection would make the two requests one connection
    const req = copy.request(`http://127.0.0.1:${port}/a`, { agent: false });
    const settled = outcome(req);
    req.end();
    expect(await settled).toBe('200');
    expect(await outcome(copy.get({ host: '127.0.0.1', port, path: '/b', agent: false }))).toBe('200');
    expect(connections).toBe(2);
    expect(refused).toEqual([]);
  });

  it('(red) installed: http and https of this worker are fenced, and 3000 is refused unsent and recorded', async () => {
    const isFenced = need('isFencedNodeHttp');
    // Checked before anything is dialled: a missing fence fails here, it does not send to 3000.
    expect([http.request, http.get, https.request, https.get].map((fn) => isFenced(fn))).toEqual([true, true, true, true]);
    const before = fence.refusedRealServerRequests().length;
    const req = http.request('http://127.0.0.1:3000/api/health');
    const settled = outcome(req);
    req.end();
    expect(await settled).toBe('ECONNREFUSED');
    const fresh = fence.refusedRealServerRequests().slice(before);
    expect(fresh).toEqual([{ url: 'http://127.0.0.1:3000/api/health', port: 3000 }]);
    // Not left for keepOffTheRealServer() of another file in this worker.
    (fence.refusedRealServerRequests() as fence.RefusedRequest[]).splice(before);
  });
});
