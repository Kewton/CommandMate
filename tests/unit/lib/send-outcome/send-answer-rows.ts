/**
 * The `/send` answer rows shared by the readers' tables (Issue #4638, K1 §4-2).
 *
 * Moved here unchanged from the tables that own them, so the K1 table
 * (`send-answer-readers-k1.test.ts`) reads the very same rows and not a copy:
 * - `WIRE_ROWS` / `TRANSPORT_ROWS` from `send-answer-parity-4535.test.ts` (#4535 INV-S3);
 * - `Q1_ROWS` from `tests/unit/lib/api-client-send-answer-shape-4603.test.ts` (#4603 INV-Q1');
 * - `K1_EXTRA_ROWS` from `send-answer-readers-k1.test.ts` (#4638: relay-io's copy table reads them too).
 * Each of those files imports them from here; their `it` / `describe` are where they were.
 */

import { ApiError } from '@/lib/api-client';
import type { SendAnswerRow, SendFact } from '@/lib/send-outcome/classify-send-answer';

// ---------------------------------------------------------------------------
// From send-answer-parity-4535.test.ts
// ---------------------------------------------------------------------------

export const JSON_TYPE = 'application/json; charset=utf-8';
export const HTML_TYPE = 'text/html; charset=utf-8';

/** One answer of `/send`, as it comes off the wire. */
export interface WireAnswer {
  /** The row of design §2.2 it falls into. */
  row: string;
  name: string;
  status: number;
  contentType: string | null;
  body: string;
  /** `fetch` followed the auth middleware's 307 to `/login` (the screen's `detectAuthRedirect`). */
  redirectedToLogin?: boolean;
}

export function json(row: string, name: string, status: number, body: unknown): WireAnswer {
  return { row, name, status, contentType: JSON_TYPE, body: JSON.stringify(body) };
}

export function page(row: string, name: string, status: number, contentType: string | null, body: string): WireAnswer {
  return { row, name, status, contentType, body };
}

/** Every failed answer the screen can receive, by design §2.2 (the route's shapes after PR-A2). */
export const WIRE_ROWS: WireAnswer[] = [
  // N1–N3: the route's typed refusals before anything was typed.
  json('N1', '400 sendOutcome not_sent', 400, { error: 'model refused', code: 'model_refused', sendOutcome: 'not_sent' }),
  json('N1', '404 sendOutcome not_sent (no code)', 404, { error: 'Worktree not found', sendOutcome: 'not_sent' }),
  json('N1', '503 sendOutcome not_sent', 503, { error: 'x', code: 'SESSION_START_FAILED', sendOutcome: 'not_sent' }),
  json('N2', '409 SEND_TARGET_CHANGED not_sent', 409, {
    error: 'target changed', code: 'SEND_TARGET_CHANGED', reason: 'target-gone', sendOutcome: 'not_sent',
  }),
  json('N3', '409 TOOL_POLICY_DENIED not_sent', 409, { error: 'denied', code: 'TOOL_POLICY_DENIED', sendOutcome: 'not_sent' }),
  // N4: another copy reserved the relay — unknown, with or without the A2 `sendOutcome`.
  json('N4', '409 RELAY_BIND_CONFLICT sendOutcome unknown (after A2)', 409, {
    error: 'relay reserved', code: 'RELAY_BIND_CONFLICT', sendOutcome: 'unknown',
  }),
  json('N4', '409 RELAY_BIND_CONFLICT without sendOutcome', 409, { error: 'relay reserved', code: 'RELAY_BIND_CONFLICT' }),
  // N6: the middleware's typed refusals before any route (C12).
  json('N6', '401 AUTH_REQUIRED', 401, { error: 'Unauthorized', code: 'AUTH_REQUIRED' }),
  json('N6', '403 IP_DENIED', 403, { error: 'Forbidden', code: 'IP_DENIED' }),
  // U1: a failed answer that says the text may be in.
  json('U1', '500 sendOutcome unknown', 500, { error: 'x', sendOutcome: 'unknown' }),
  json('U1', '500 sendOutcome sent (a failed answer that typed)', 500, { error: 'x', sendOutcome: 'sent' }),
  json('U1', '409 sendOutcome unknown (the fence, #4534)', 409, { error: 'x', code: 'SEND_TARGET_CHANGED', sendOutcome: 'unknown' }),
  // U2: anything else that is not a 2xx.
  page('U2', '502 bare HTML page (a proxy)', 502, HTML_TYPE, '<html>Bad Gateway</html>'),
  page('U2', '504 bare text page (a tunnel)', 504, 'text/plain', 'Gateway Timeout'),
  page('U2', '404 bare HTML page', 404, HTML_TYPE, '<html>Not Found</html>'),
  page('U2', '408 bare HTML page', 408, HTML_TYPE, '<html>Request Timeout</html>'),
  page('U2', '405 empty body, no content-type', 405, null, ''),
  page('U2', '400 not_sent JSON served as text/plain', 400, 'text/plain', JSON.stringify({ sendOutcome: 'not_sent' })),
  page('U2', '401 AUTH_REQUIRED served as HTML', 401, HTML_TYPE, '<html>AUTH_REQUIRED</html>'),
  json('U2', '400 JSON without code ({ error } only)', 400, { error: 'bad request' }),
  json('U2', '409 JSON with an unknown code', 409, { error: 'x', code: 'SOMETHING_ELSE' }),
  json('U2', '500 JSON without sendOutcome', 500, { error: 'Internal Server Error' }),
  json('U2', '502 JSON without sendOutcome', 502, { error: 'bad gateway' }),
  json('U2', '400 sendOutcome that is not one of the three', 400, { error: 'x', sendOutcome: 'maybe' }),
  json('U2', '500 sendOutcome that is not one of the three', 500, { error: 'x', sendOutcome: 'maybe' }),
  json('U2', '500 AUTH_REQUIRED on the wrong status', 500, { error: 'x', code: 'AUTH_REQUIRED' }),
  // U2: the session start's 503s without sendOutcome (human decision on C10: unknown on both sides).
  json('U2', '503 SESSION_STARTING without sendOutcome', 503, { error: 'starting', code: 'SESSION_STARTING' }),
  json('U2', '503 SESSION_START_FAILED without sendOutcome', 503, { error: 'failed', code: 'SESSION_START_FAILED' }),
  json('U2', '503 SESSION_START_UNAVAILABLE without sendOutcome', 503, { error: 'unavailable', code: 'SESSION_START_UNAVAILABLE' }),
  // Issue #4673 (design v2 §3 A2〜A4): the answers of a `/send` whose `operationKey` was seen before.
  // Each carries its own `sendOutcome` (or is the first one's answer again), so each falls on a row
  // above — none is a new code for `PRE_SEND_REFUSAL_CODES`. The two `not_sent` ones (A3, A4's
  // PROMPT_WAITING) are in `K1_EXTRA_ROWS`: the typed not_sent rows of this table are pinned by status.
  json('U1', '409 SEND_OPERATION_IN_PROGRESS sendOutcome unknown (#4673 A2)', 409, {
    error: 'the same send is still in progress', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown',
  }),
  json('U1', '500 sendOutcome unknown, replayed (#4673 A4)', 500, { error: 'x', sendOutcome: 'unknown', replayed: true }),
  json('U2', '500 JSON without sendOutcome, replayed (#4673 A4)', 500, { error: 'Internal Server Error', replayed: true }),
  // The auth middleware's 307 to /login, followed: the CLI reads the 200 page (S4), the screen its 401.
  { ...page('S4', '200 /login page after the auth redirect', 200, HTML_TYPE, '<html>login</html>'), redirectedToLogin: true },
];

/** A failure with no answer: what the CLI's request threw, and the `ApiError` the screen's threw. */
export interface TransportRow {
  row: string;
  name: string;
  cliError: unknown;
  screenError: ApiError;
}

/** The socket error `fetch` wraps, wrapped again by the CLI's api-client. */
export function cliTransportError(code: string): Error {
  const socket = Object.assign(new Error(`connect ${code} 127.0.0.1:1`), { code });
  return new Error('request failed', { cause: new TypeError('fetch failed', { cause: socket }) });
}

export const TRANSPORT_ROWS: TransportRow[] = [
  {
    row: 'N7',
    name: 'refused before it was sent (CLI ECONNREFUSED ↔ screen offline)',
    cliError: cliTransportError('ECONNREFUSED'),
    screenError: new ApiError('No network connection', 0, undefined, 'offline'),
  },
  {
    row: 'U3',
    name: 'connection dropped (CLI ECONNRESET ↔ screen network)',
    cliError: cliTransportError('ECONNRESET'),
    screenError: new ApiError('Failed to fetch', 0, new TypeError('Failed to fetch'), 'network'),
  },
  {
    row: 'U3',
    name: 'timed out (CLI deadline ↔ screen timeout)',
    cliError: Object.assign(new Error('Request timed out after 30000ms'), { name: 'DeadlineExceededError' }),
    screenError: new ApiError('Request timed out after 30000ms', 0, undefined, 'timeout'),
  },
  {
    row: 'U3',
    name: 'aborted in flight (CLI AbortError ↔ screen aborted)',
    cliError: Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
    screenError: new ApiError('Request aborted', 0, undefined, 'aborted'),
  },
];

// ---------------------------------------------------------------------------
// From api-client-send-answer-shape-4603.test.ts
// ---------------------------------------------------------------------------

export const enc = new TextEncoder();
export const ROW_TS = '2026-11-27T00:00:00.000Z';
export const MSG = { id: 'm', role: 'user', content: 'x', timestamp: ROW_TS };

export interface Wire {
  status: number;
  contentType: string | null;
  body: string;
  redirectedToLogin?: boolean;
}

export function wire(status: number, contentType: string | null, body: unknown, extra?: Partial<Wire>): Wire {
  return { status, contentType, body: typeof body === 'string' ? body : JSON.stringify(body), ...extra };
}

/** The `Response` a stubbed `fetch` hands the send: no content-type → bytes (so none is implied). */
export function toWireResponse(answer: Wire): Response {
  const headers = answer.contentType === null ? undefined : { 'content-type': answer.contentType };
  const body = answer.body.length === 0 ? null : answer.contentType === null ? enc.encode(answer.body) : answer.body;
  const response = new Response(body, { status: answer.status, headers });
  if (answer.redirectedToLogin) {
    Object.defineProperty(response, 'redirected', { value: true });
    Object.defineProperty(response, 'url', { value: 'http://localhost/login?redirect=%2F' });
  }
  return response;
}

/** A row on which the two readers are meant to (D6) or known to (#4632) differ. */
export type Mark = { intended: string } | { todo: string };

export interface Q1Row {
  name: string;
  answer: Wire;
  /** The CLI's reading (pinned, so a change on that side shows up here too). */
  cli: SendFact;
  cliRow: SendAnswerRow;
  /** The screen's, only on a marked row (otherwise it is `cli`). */
  screen?: 'sent' | 'unknown';
  mark?: Mark;
}

export const J = JSON_TYPE;

export const Q1_ROWS: Q1Row[] = [
  // ChatMessage, by `sendOutcome`
  { name: 'S1 ChatMessage', answer: wire(201, J, MSG), cli: 'sent', cliRow: 'S1' },
  { name: "S1 ChatMessage, sendOutcome 'sent'", answer: wire(201, J, { ...MSG, sendOutcome: 'sent' }), cli: 'sent', cliRow: 'S1' },
  { name: "S2 ChatMessage, sendOutcome 'unknown'", answer: wire(201, J, { ...MSG, sendOutcome: 'unknown' }), cli: 'sent', cliRow: 'S2' },
  // #4632: the screen reads the same table now, so these four are filled (no longer todo).
  {
    name: "ChatMessage, sendOutcome 'not_sent'", answer: wire(201, J, { ...MSG, sendOutcome: 'not_sent' }),
    cli: 'unknown', cliRow: 'S4',
  },
  {
    name: 'ChatMessage, sendOutcome not one of the three', answer: wire(201, J, { ...MSG, sendOutcome: 'maybe' }),
    cli: 'unknown', cliRow: 'S4',
  },
  // Issue #4673 (design v2 §3 A1): a settled 201 answered again — 200, the same body, `replayed: true`.
  { name: '200 ChatMessage, replayed: true (#4673 A1)', answer: wire(200, J, { ...MSG, replayed: true }), cli: 'sent', cliRow: 'S1' },
  // ChatMessage with an `ask`
  { name: "ChatMessage + ask.sendState 'sent'", answer: wire(201, J, { ...MSG, ask: { sendState: 'sent' } }), cli: 'sent', cliRow: 'S1' },
  {
    name: "ChatMessage + ask.sendState 'not_sent'", answer: wire(201, J, { ...MSG, ask: { sendState: 'not_sent' } }),
    cli: 'unknown', cliRow: 'S1',
  },
  {
    name: "ChatMessage + ask.sendState 'send_unknown'", answer: wire(201, J, { ...MSG, ask: { sendState: 'send_unknown' } }),
    cli: 'unknown', cliRow: 'S1',
  },
  // `ask` only
  {
    name: "S3 ask only, sendState 'sent'", answer: wire(201, J, { ask: { sendState: 'sent' } }),
    cli: 'sent', cliRow: 'S3', screen: 'unknown',
    mark: { intended: 'D6: the screen resolves on a ChatMessage only (human decision a); the screen never sends an ask' },
  },
  { name: "S3 ask only, sendState 'not_sent'", answer: wire(201, J, { ask: { sendState: 'not_sent' } }), cli: 'not_sent', cliRow: 'S3', screen: 'unknown',
    mark: { intended: 'D6: the screen resolves on a ChatMessage only; unknown is the safer side of not_sent' } },
  // Not a ChatMessage (S4): not JSON, empty, does not parse, another shape
  { name: 'D2 HTML 200', answer: wire(200, 'text/html; charset=utf-8', '<html>proxy</html>'), cli: 'unknown', cliRow: 'S4' },
  { name: 'D2 text/plain 201', answer: wire(201, 'text/plain', 'created'), cli: 'unknown', cliRow: 'S4' },
  { name: 'D2 a ChatMessage served as text/plain', answer: wire(201, 'text/plain', MSG), cli: 'unknown', cliRow: 'S4' },
  { name: 'D3 empty application/json', answer: wire(201, J, ''), cli: 'unknown', cliRow: 'S4' },
  { name: 'D3 application/json that does not parse', answer: wire(201, J, '{"id":'), cli: 'unknown', cliRow: 'S4' },
  { name: 'D4 {}', answer: wire(201, J, {}), cli: 'unknown', cliRow: 'S4' },
  { name: '{ id } only', answer: wire(201, J, { id: 'm' }), cli: 'unknown', cliRow: 'S4' },
  { name: "role 'assistant'", answer: wire(201, J, { ...MSG, role: 'assistant' }), cli: 'unknown', cliRow: 'S4' },
  { name: "id ''", answer: wire(201, J, { ...MSG, id: '' }), cli: 'unknown', cliRow: 'S4' },
  { name: 'an array of ChatMessages', answer: wire(201, J, [MSG]), cli: 'unknown', cliRow: 'S4' },
  { name: 'null', answer: wire(201, J, null), cli: 'unknown', cliRow: 'S4' },
  { name: '204 with no body', answer: wire(204, null, ''), cli: 'unknown', cliRow: 'S4' },
  // The CLI's media-type rule (`isJsonType`), each with a ChatMessage body
  { name: 'CT none', answer: wire(201, null, MSG), cli: 'unknown', cliRow: 'S4' },
  { name: 'CT text/plain; profile="application/json"', answer: wire(201, 'text/plain; profile="application/json"', MSG), cli: 'unknown', cliRow: 'S4' },
  { name: 'CT application/json-seq', answer: wire(201, 'application/json-seq', MSG), cli: 'unknown', cliRow: 'S4' },
  { name: 'CT application/jsonx', answer: wire(201, 'application/jsonx', MSG), cli: 'unknown', cliRow: 'S4' },
  { name: 'CT application/problem+json', answer: wire(201, 'application/problem+json', MSG), cli: 'sent', cliRow: 'S1' },
  { name: 'CT APPLICATION/JSON', answer: wire(201, 'APPLICATION/JSON', MSG), cli: 'sent', cliRow: 'S1' },
  { name: 'CT " application/json ;charset=utf-8"', answer: wire(201, ' application/json ;charset=utf-8', MSG), cli: 'sent', cliRow: 'S1' },
];

// ---------------------------------------------------------------------------
// From send-answer-readers-k1.test.ts (#4638)
// ---------------------------------------------------------------------------

const jsonWire = (status: number, body: unknown): Wire => ({ status, contentType: JSON_TYPE, body: JSON.stringify(body) });

/** §2.2 rows neither shared table has. */
export const K1_EXTRA_ROWS: Array<{ name: string; answer: Wire }> = [
  { name: 'N5 409 PROMPT_WAITING without sendOutcome', answer: jsonWire(409, { error: 'x', code: 'PROMPT_WAITING' }) },
  { name: 'N5 503 ROSTER_CHANGED without sendOutcome', answer: jsonWire(503, { error: 'x', code: 'ROSTER_CHANGED' }) },
  { name: 'U2 403 AUTH_REQUIRED (code on the wrong status)', answer: jsonWire(403, { error: 'x', code: 'AUTH_REQUIRED' }) },
  { name: "N8 409 ask.sendState 'not_sent' without sendOutcome", answer: jsonWire(409, { error: 'x', ask: { sendState: 'not_sent' } }) },
  { name: "U1 500 ask.sendState 'sent' without sendOutcome", answer: jsonWire(500, { error: 'x', ask: { sendState: 'sent' } }) },
  // Issue #4673 (design v2 §3 A3・A4): the `not_sent` answers of a `/send` whose `operationKey` was seen before.
  {
    name: 'N1 409 SEND_OPERATION_KEY_CONFLICT sendOutcome not_sent (#4673 A3)',
    answer: jsonWire(409, { error: 'the key names another send', code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent' }),
  },
  {
    name: 'N1 409 PROMPT_WAITING sendOutcome not_sent, replayed (#4673 A4)',
    answer: jsonWire(409, { error: 'x', code: 'PROMPT_WAITING', sendOutcome: 'not_sent', replayed: true }),
  },
  // #4638 review b P2-1 (M14): sendOutcome not_sent that the ask disagrees with — the weaker reading (unknown) wins.
  {
    name: "U1 409 sendOutcome not_sent, ask.sendState 'sent'",
    answer: jsonWire(409, { error: 'x', code: 'X', sendOutcome: 'not_sent', ask: { sendState: 'sent' } }),
  },
  {
    name: "U1 409 sendOutcome not_sent, ask.sendState 'send_unknown'",
    answer: jsonWire(409, { error: 'x', code: 'X', sendOutcome: 'not_sent', ask: { sendState: 'send_unknown' } }),
  },
];
