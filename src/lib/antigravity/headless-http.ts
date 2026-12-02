/**
 * One HTTP GET and nothing else (Issue #4698 t7, I11 the fourth time; pm-answer-4698-t5-r3 「r4 の
 * STOP への答え」, enabler-4698-transport): the transport of `ApiClient.getOnce`, the one read of
 * `ask --headless`.
 *
 * ## Why not `fetch`
 *
 * undici's `fetch` sends a request again by itself after an answer: a body-less GET answered 421
 * (Misdirected Request) is resent on a new connection whatever `redirect` says
 * (`httpNetworkOrCacheFetch`, Node 22.23.2's undici 6.28.0 and Node 24.1.0's 7.8.0), so "at most
 * one request reaches the server" cannot be held with it. And its dispatcher is a global a user's
 * environment can replace (`NODE_USE_ENV_PROXY`).
 *
 * ## The one request
 *
 * `node:http` (or `node:https` for an `https:` URL, its certificate checked as before) with
 * `agent: false`: a new connection for this request only, never kept nor reused; node:http reads
 * no status, so nothing is followed, retried or resent — 30x, 401, 407, 408, 421, 4xx and 5xx all
 * come back as they are, for the caller to judge. A connection closed on accept or in the middle
 * of the answer is a failure, not a second try. The body is read whole up to
 * {@link ONCE_BODY_LIMIT} bytes (more is a failure).
 *
 * ## The bound (S8)
 *
 * `remainingMs` of the caller's ONE monotonic deadline, and nothing else: one timer (the event
 * loop's monotonic clock) from it destroys the request; the wall clock is not read, and
 * `http.request`'s `timeout` (a socket's idle time, not a deadline) is not used. Spent before the
 * call: nothing is dialled.
 *
 * ## Test seam
 *
 * {@link headlessHttpSeams}`.transport` stands in for {@link requestOnce} (fetch-shaped: a test may
 * hand it a stub of `fetch`); the bound and the read of the body stay here. The product never sets it.
 *
 * Imports node built-ins only (the CLI build has no `@/`).
 *
 * @module lib/antigravity/headless-http
 */

import http from 'node:http';
import https from 'node:https';

/** The most of an answer's body read (bytes); more is a failure. */
export const ONCE_BODY_LIMIT = 1024 * 1024;

/** What the one request needs: fetch-shaped, so a stub of `fetch` can stand in. */
export type OnceTransport = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

/** The test seam (see the module's header). */
export const headlessHttpSeams: { transport?: OnceTransport } = {};

/** Statuses whose answer has no body (a `Response` refuses one). */
const NULL_BODY = new Set([204, 205, 304]);

/** A fully read answer as a `Response`; a status a `Response` cannot hold is a failure. */
function answerOf(status: number, headers: Headers | Array<[string, string]>, body: string): Response {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new TypeError(`the server answered an HTTP status that cannot be read (${status})`);
  }
  return new Response(NULL_BODY.has(status) ? null : body, { status, headers });
}

/** node:http's headers as pairs (a repeated header once per value). */
function headerPairs(raw: http.IncomingHttpHeaders): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) pairs.push([name, one]);
  }
  return pairs;
}

/** A transport failure, classified as `fetch`'s are (a refused connection keeps its words). */
function transportFailure(error: unknown): TypeError {
  const message = error instanceof Error ? error.message : String(error);
  return new TypeError(`the request failed: ${message}`, { cause: error });
}

/**
 * ONE request on node:http / node:https (`agent: false`): the answer read whole, whatever its
 * status; ended (destroyed) when `init.signal` aborts. Never sent again.
 */
export function requestOnce(url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal }): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    const aborted = (): Error => (init.signal.reason instanceof Error ? init.signal.reason : transportFailure(init.signal.reason));
    if (init.signal.aborted) {
      settle(() => reject(aborted()));
      return;
    }
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    let req: http.ClientRequest;
    try {
      req = client.request(target, { method: init.method, headers: init.headers, agent: false });
    } catch (error) {
      settle(() => reject(transportFailure(error)));
      return;
    }
    const onAbort = (): void => {
      req.destroy();
      settle(() => reject(aborted()));
    };
    init.signal.addEventListener('abort', onAbort, { once: true });
    const done = (): void => init.signal.removeEventListener('abort', onAbort);
    req.on('error', (error) => {
      done();
      settle(() => reject(transportFailure(error)));
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > ONCE_BODY_LIMIT) {
          req.destroy();
          done();
          settle(() => reject(transportFailure(new Error(`the answer is over ${ONCE_BODY_LIMIT} bytes`))));
          return;
        }
        chunks.push(chunk);
      });
      res.on('aborted', () => {
        done();
        settle(() => reject(transportFailure(new Error('the connection closed in the middle of the answer'))));
      });
      res.on('error', (error) => {
        done();
        settle(() => reject(transportFailure(error)));
      });
      res.on('end', () => {
        done();
        if (!res.complete) {
          settle(() => reject(transportFailure(new Error('the connection closed in the middle of the answer'))));
          return;
        }
        settle(() => {
          try {
            resolve(answerOf(res.statusCode ?? 0, headerPairs(res.headers), Buffer.concat(chunks).toString('utf8')));
          } catch (error) {
            reject(error);
          }
        });
      });
    });
    req.end();
  });
}

/**
 * The one GET, bounded by `remainingMs` (S8): spent (0 or less), `deadlineError()` and nothing is
 * dialled; else one timer of what is left ends the request and its body's read with
 * `deadlineError()`. Answers the status as it came, with the body read whole.
 */
export async function sendOnce(url: string, headers: Record<string, string>, remainingMs: number, deadlineError: () => Error): Promise<Response> {
  if (!(remainingMs > 0)) throw deadlineError();
  const abort = new AbortController();
  let expired: (error: Error) => void = () => {};
  const ranOut = new Promise<never>((_resolve, reject) => {
    expired = reject;
  });
  const timer = setTimeout(() => {
    const error = deadlineError();
    expired(error);
    abort.abort(error);
  }, Math.ceil(remainingMs));
  timer.unref?.();
  const transport = headlessHttpSeams.transport ?? requestOnce;
  try {
    const answer = transport(url, { method: 'GET', headers, signal: abort.signal });
    answer.catch(() => {});
    const response = await Promise.race([answer, ranOut]);
    const body = response.text();
    body.catch(() => {});
    const text = await Promise.race([body, ranOut]);
    return answerOf(response.status, response.headers, text);
  } finally {
    clearTimeout(timer);
  }
}
