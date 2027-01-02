/**
 * HTTP client for an OpenCode V2 server CommandMate started (Issue #2934).
 *
 * Three calls, all to the loopback server `scripts/opencode-v2/launch.sh` runs
 * in the instance's pane:
 *
 *  - {@link probeOpencodeV2Server}: `GET /openapi.json` — the same request the
 *    wrapper waits on before it starts the TUI;
 *  - {@link openOpencodeV2EventStream}: `GET /api/event`, the SSE stream the
 *    subscription reads its state from;
 *  - {@link fetchOpencodeV2SessionMessagesPage}: `GET /api/session/{id}/message`,
 *    the stored turns History is written from (Issue #2940);
 *  - the approval and question calls (Issue #2945): list what is pending
 *    (`GET /api/permission/request`, `GET /api/form`,
 *    `GET /api/session/{id}/form`) and answer it
 *    (`POST …/permission/{requestID}/reply`, `POST …/form/{formID}/reply`);
 *  - the interrupt calls (Issue #4704): which conversations are running
 *    (`GET /api/session/active`), what approvals one waits on
 *    (`GET /api/session/{id}/permission`) and stop one
 *    (`POST /api/session/{id}/interrupt?resume=true`).
 *
 * All authenticate with Basic `opencode:<password>`, the password read from
 * the instance's file (`./secrets`) at call time. The value is put into a
 * header and nowhere else — never into a URL, an error message or a log field.
 *
 * Wire format measured on 2.0.18 (#2370 Phase 0): every frame is one
 * `data: {id, created?, type, location?, data, durable?}` line, and between
 * frames the server sends `: heartbeat` comment lines. An unauthenticated
 * request to any route answers 401.
 *
 * @module lib/hooks/sources/opencode-v2/client
 */

import { isPlainObject } from '../event-mapper';

/** The only host OpenCode V2 servers are started on and dialled at. */
export const OPENCODE_V2_SERVER_HOST = '127.0.0.1';

/** The Basic-auth user name `opencode2 serve` expects. */
export const OPENCODE_V2_SERVER_USER = 'opencode';

/** How long one probe may take before it counts as unreachable. */
export const OPENCODE_V2_PROBE_TIMEOUT_MS = 2_000;

/**
 * Largest frame accepted off the stream, in characters.
 *
 * `permission.asked` carries a unified diff in `metadata.files[].patch`, so a
 * frame is not small; but a frame that never ends must not grow without bound
 * inside a long-lived server process either.
 */
export const MAX_OPENCODE_V2_SSE_FRAME_CHARS = 4 * 1024 * 1024;

/** One decoded frame: the envelope object, unvalidated beyond "is an object". */
export type OpencodeV2Frame = Record<string, unknown>;

/** Base URL of an instance's server. */
export function opencodeV2BaseUrl(port: number): string {
  return `http://${OPENCODE_V2_SERVER_HOST}:${port}`;
}

/** The `Authorization` header value for a password. */
export function opencodeV2AuthorizationHeader(password: string): string {
  return `Basic ${Buffer.from(`${OPENCODE_V2_SERVER_USER}:${password}`).toString('base64')}`;
}

/**
 * The query parameter naming the worktree, without the leading `?` (Issue #4754).
 * V2's GET routes take `location[directory]`. V1's `directory` was measured to
 * be ignored on `/api/config`, which then answers for the server's default
 * worktree; `/api/model` was sent the same form.
 */
export function opencodeV2LocationQuery(directory: string): string {
  return `${encodeURIComponent('location[directory]')}=${encodeURIComponent(directory)}`;
}

/** What {@link probeOpencodeV2Server} learned. */
export type OpencodeV2ProbeOutcome =
  | { kind: 'healthy' }
  | { kind: 'rejected'; status: number }
  | { kind: 'unreachable' };

/**
 * Whether the server on `port` is up and accepts `password`.
 *
 * `rejected` is the answer that matters for reattachment: something is
 * listening, but not a server holding this instance's password — a different
 * process took the port, and subscribing to it would read someone else's
 * events.
 */
export async function probeOpencodeV2Server(
  port: number,
  password: string
): Promise<OpencodeV2ProbeOutcome> {
  try {
    const response = await fetch(`${opencodeV2BaseUrl(port)}/openapi.json`, {
      headers: { Authorization: opencodeV2AuthorizationHeader(password) },
      redirect: 'error',
      signal: AbortSignal.timeout(OPENCODE_V2_PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    return response.status === 200
      ? { kind: 'healthy' }
      : { kind: 'rejected', status: response.status };
  } catch {
    return { kind: 'unreachable' };
  }
}

/**
 * The config sources, for the role's evidence (Issue #4115, §14): on 2.0.18 an array
 * in order of strength, not one merged object. Holds the role's text and possibly
 * secrets, so the caller compares it and keeps none of it. Null when the server did
 * not answer.
 */
export async function fetchOpencodeV2Config(port: number, password: string, directory: string): Promise<unknown> {
  try {
    const response = await fetch(
      `${opencodeV2BaseUrl(port)}/api/config?${opencodeV2LocationQuery(directory)}`,
      {
        headers: { Authorization: opencodeV2AuthorizationHeader(password) },
        redirect: 'error',
        signal: AbortSignal.timeout(OPENCODE_V2_PROBE_TIMEOUT_MS),
      }
    );
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}

/** Something the SSE parser produced. */
export type OpencodeV2SseItem = { kind: 'frame'; data: string } | { kind: 'heartbeat' };

/**
 * An incremental `text/event-stream` parser.
 *
 * Only what OpenCode V2 sends is interpreted: `data:` lines (joined with `\n`
 * when one event spans several) are dispatched on the blank line that ends the
 * event, and a comment line (`: heartbeat`) is reported as a heartbeat so the
 * subscription can tell a quiet stream from a dead one. `event:` / `id:` /
 * `retry:` fields are ignored — the type travels inside the JSON.
 */
export interface OpencodeV2SseParser {
  push(chunk: string): OpencodeV2SseItem[];
  flush(): OpencodeV2SseItem[];
  oversizedFrames(): number;
}

/** A fresh {@link OpencodeV2SseParser}. */
export function createOpencodeV2SseParser(): OpencodeV2SseParser {
  let buffer = '';
  let data: string[] = [];
  let dataChars = 0;
  let oversized = false;
  let oversizedCount = 0;

  const dispatch = (items: OpencodeV2SseItem[]): void => {
    if (oversized) oversizedCount += 1;
    else if (data.length > 0) items.push({ kind: 'frame', data: data.join('\n') });
    data = [];
    dataChars = 0;
    oversized = false;
  };

  const takeLine = (line: string, items: OpencodeV2SseItem[]): void => {
    if (line === '') {
      dispatch(items);
      return;
    }
    if (line.startsWith(':')) {
      items.push({ kind: 'heartbeat' });
      return;
    }
    if (!line.startsWith('data:')) return;
    if (oversized) return;
    const value = line.slice(5).replace(/^ /, '');
    dataChars += value.length;
    if (dataChars > MAX_OPENCODE_V2_SSE_FRAME_CHARS) {
      oversized = true;
      data = [];
      return;
    }
    data.push(value);
  };

  return {
    push(chunk: string): OpencodeV2SseItem[] {
      const items: OpencodeV2SseItem[] = [];
      buffer += chunk;
      let newline = buffer.search(/\r?\n|\r/);
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        const width = buffer.startsWith('\r\n', newline) ? 2 : 1;
        buffer = buffer.slice(newline + width);
        takeLine(line, items);
        newline = buffer.search(/\r?\n|\r/);
      }
      if (buffer.length > MAX_OPENCODE_V2_SSE_FRAME_CHARS) {
        // One unterminated line longer than any frame: drop it rather than
        // hold it. The event it belongs to is counted as oversized.
        buffer = '';
        oversized = true;
      }
      return items;
    },
    flush(): OpencodeV2SseItem[] {
      const items: OpencodeV2SseItem[] = [];
      if (buffer !== '') takeLine(buffer, items);
      buffer = '';
      dispatch(items);
      return items;
    },
    oversizedFrames(): number {
      return oversizedCount;
    },
  };
}

/** JSON object, or null for anything else. */
export function parseOpencodeV2Frame(raw: string): OpencodeV2Frame | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** What the event stream yields: a decoded frame, or proof the stream is alive. */
export type OpencodeV2StreamItem =
  | { kind: 'frame'; frame: OpencodeV2Frame }
  | { kind: 'heartbeat' };

/**
 * Open `GET /api/event`.
 *
 * Resolves once the response headers are in — the instant the server has
 * accepted the subscription — and rejects on anything but a `200
 * text/event-stream`, so the caller's reconnect loop is the only error path.
 *
 * @param port - The instance's server
 * @param password - The instance's password
 * @param signal - Aborted to close the stream
 */
export async function openOpencodeV2EventStream(
  port: number,
  password: string,
  signal: AbortSignal
): Promise<AsyncGenerator<OpencodeV2StreamItem>> {
  const response = await fetch(`${opencodeV2BaseUrl(port)}/api/event`, {
    signal,
    redirect: 'error',
    headers: {
      Accept: 'text/event-stream',
      Authorization: opencodeV2AuthorizationHeader(password),
    },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`opencode2 /api/event responded ${response.status}`);
  }
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'text/event-stream') {
    await response.body.cancel().catch(() => {});
    throw new Error(`opencode2 /api/event answered ${contentType ?? 'no content-type'}`);
  }
  return iterateOpencodeV2Stream(response.body.getReader());
}

/** Parse an open body into items until it ends. */
export async function* iterateOpencodeV2Stream(
  reader: ReadableStreamDefaultReader<Uint8Array>
): AsyncGenerator<OpencodeV2StreamItem> {
  const decoder = new TextDecoder();
  const parser = createOpencodeV2SseParser();
  const convert = function* (items: OpencodeV2SseItem[]): Generator<OpencodeV2StreamItem> {
    for (const item of items) {
      if (item.kind === 'heartbeat') {
        yield item;
        continue;
      }
      const frame = parseOpencodeV2Frame(item.data);
      if (frame) yield { kind: 'frame', frame };
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield* convert(parser.push(decoder.decode(value, { stream: true })));
    }
    yield* convert(parser.flush());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** How long one `GET /api/session/{id}/message` may take (Issue #2940). */
export const OPENCODE_V2_MESSAGES_TIMEOUT_MS = 5_000;

/** Largest `/message` response body accepted, in characters (Issue #2940). */
export const MAX_OPENCODE_V2_MESSAGES_BODY_CHARS = 8 * 1024 * 1024;

/** Messages asked for per page (Issue #2940). */
export const OPENCODE_V2_MESSAGES_PAGE_SIZE = 100;

/**
 * One page of `GET /api/session/{id}/message` (Issue #2940).
 *
 * Measured on 2.0.18: `{data: [...], cursor: {previous, next}}`, newest first
 * with `order=desc`. `cursor.next` walks towards older messages and must be
 * sent without `order`.
 *
 * @param cursor - `cursor.next` of the previous page, or null for the newest page
 * @returns The page, or null when the server did not answer it (any status but
 *   200, a timeout, a body that is not the expected object). Never throws.
 */
export async function fetchOpencodeV2SessionMessagesPage(
  port: number,
  password: string,
  sessionId: string,
  cursor: string | null
): Promise<{ data: unknown[]; next: string | null } | null> {
  const query = new URLSearchParams({ limit: String(OPENCODE_V2_MESSAGES_PAGE_SIZE) });
  if (cursor === null) query.set('order', 'desc');
  else query.set('cursor', cursor);
  try {
    const response = await fetch(
      `${opencodeV2BaseUrl(port)}/api/session/${encodeURIComponent(sessionId)}/message?${query}`,
      {
        headers: {
          Accept: 'application/json',
          Authorization: opencodeV2AuthorizationHeader(password),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(OPENCODE_V2_MESSAGES_TIMEOUT_MS),
      }
    );
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const text = await response.text();
    if (text.length > MAX_OPENCODE_V2_MESSAGES_BODY_CHARS) return null;
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed) || !Array.isArray(parsed.data)) return null;
    const next =
      isPlainObject(parsed.cursor) && typeof parsed.cursor.next === 'string'
        ? parsed.cursor.next
        : null;
    return { data: parsed.data, next };
  } catch {
    return null;
  }
}

// =============================================================================
// Approvals and questions (Issue #2945)
// =============================================================================

/** How long one approval / question request may take (Issue #2945). */
export const OPENCODE_V2_DECISION_TIMEOUT_MS = 5_000;

/** Largest approval / question response body accepted, in characters (Issue #2945). */
export const MAX_OPENCODE_V2_DECISION_BODY_CHARS = 4 * 1024 * 1024;

/** OpenCode V2's three approval replies (`Permission.Reply`, 2.0.18). */
export type OpencodeV2PermissionReply = 'once' | 'always' | 'reject';

/** What one request answered: the status, and the parsed body when there was one. */
interface OpencodeV2Response {
  status: number;
  body: unknown;
}

/**
 * One authenticated JSON request to an instance's server.
 *
 * @param timeoutMs - How long it may take, body included
 * @returns The status and parsed body, or null when nothing answered (refused
 *   connection, timeout, a body over the bound or not JSON). Never throws.
 */
async function requestOpencodeV2(
  port: number,
  password: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs: number = OPENCODE_V2_DECISION_TIMEOUT_MS
): Promise<OpencodeV2Response | null> {
  try {
    const response = await fetch(`${opencodeV2BaseUrl(port)}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: opencodeV2AuthorizationHeader(password),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (text.length > MAX_OPENCODE_V2_DECISION_BODY_CHARS) return null;
    return { status: response.status, body: text === '' ? null : JSON.parse(text) };
  } catch {
    return null;
  }
}

/** The `data` array of a 200 list response, or null. */
function listData(response: OpencodeV2Response | null): unknown[] | null {
  if (response === null || response.status !== 200) return null;
  return isPlainObject(response.body) && Array.isArray(response.body.data)
    ? response.body.data
    : null;
}

/**
 * `GET /api/permission/request` — every approval the server is waiting on
 * (`Permission.Request[]`). The server is the instance's own, so "every" is
 * this instance's.
 *
 * @returns The entries, or null when the server did not answer the list
 */
export async function fetchOpencodeV2PendingPermissions(
  port: number,
  password: string
): Promise<unknown[] | null> {
  return listData(await requestOpencodeV2(port, password, 'GET', '/api/permission/request'));
}

/**
 * `GET /api/form` — every question (`Form.Info[]`) the server is waiting on.
 *
 * @returns The entries, or null when the server did not answer the list
 */
export async function fetchOpencodeV2PendingForms(
  port: number,
  password: string
): Promise<unknown[] | null> {
  return listData(await requestOpencodeV2(port, password, 'GET', '/api/form'));
}

/**
 * `GET /api/session/{id}/form` — the questions one session is waiting on.
 *
 * Where a question's fields are read from when a `form.created` frame arrives
 * without them (2.0.18 sends the form in the frame as `data.form`).
 *
 * @returns The entries, or null when the server did not answer the list
 */
export async function fetchOpencodeV2SessionForms(
  port: number,
  password: string,
  sessionId: string
): Promise<unknown[] | null> {
  return listData(
    await requestOpencodeV2(
      port,
      password,
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/form`
    )
  );
}

/**
 * `POST /api/session/{sessionID}/permission/{requestID}/reply`.
 *
 * Measured on 2.0.18: 204, then `permission.replied` on the stream and the
 * TUI's dialog closes.
 *
 * @param timeoutMs - How long it may take ({@link OPENCODE_V2_DECISION_TIMEOUT_MS} when left out)
 * @returns Whether the server accepted the reply (2xx)
 */
export async function replyOpencodeV2Permission(
  port: number,
  password: string,
  sessionId: string,
  requestId: string,
  decision: OpencodeV2PermissionReply,
  message?: string,
  timeoutMs?: number
): Promise<boolean> {
  const response = await requestOpencodeV2(
    port,
    password,
    'POST',
    `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
    message === undefined ? { decision } : { decision, message },
    timeoutMs
  );
  return response !== null && response.status >= 200 && response.status < 300;
}

/**
 * `POST /api/session/{sessionID}/form/{formID}/reply` with `{answer}`.
 *
 * Measured on 2.0.18: 204, then `form.replied`. A value the form does not
 * accept answers 400 (`FormInvalidAnswerError`).
 *
 * @returns Whether the server accepted the answer (2xx)
 */
export async function replyOpencodeV2Form(
  port: number,
  password: string,
  sessionId: string,
  formId: string,
  answer: Record<string, unknown>
): Promise<boolean> {
  const response = await requestOpencodeV2(
    port,
    password,
    'POST',
    `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
    { answer }
  );
  return response !== null && response.status >= 200 && response.status < 300;
}

// =============================================================================
// Interrupt (Issue #4704)
// =============================================================================

/**
 * How long each request of an interrupt may take (Issue #4704), the rejection of
 * an approval included. Shorter than {@link OPENCODE_V2_DECISION_TIMEOUT_MS}:
 * somebody pressed stop, and the keyboard may still have to be tried.
 */
export const OPENCODE_V2_INTERRUPT_TIMEOUT_MS = 2_000;

/**
 * `GET /api/session/active` — the conversations that are running now. The
 * server is the instance's own, so they are all this instance's.
 *
 * Measured on 2.4.4: `{data: {<sessionID>: {type: 'running'}}}`, and
 * `{data: {}}` when nothing runs. `running` is the only type seen, so an entry
 * of any other makes the whole answer one this cannot read, not one to skip.
 *
 * @returns Their IDs, empty when nothing runs; null when the server did not
 *   answer that (any status but 200, a timeout, another shape or type)
 */
export async function fetchOpencodeV2ActiveSessions(
  port: number,
  password: string
): Promise<string[] | null> {
  const response = await requestOpencodeV2(
    port,
    password,
    'GET',
    '/api/session/active',
    undefined,
    OPENCODE_V2_INTERRUPT_TIMEOUT_MS
  );
  if (response === null || response.status !== 200) return null;
  if (!isPlainObject(response.body) || !isPlainObject(response.body.data)) return null;
  const { data } = response.body;
  return Object.values(data).every((entry) => isPlainObject(entry) && entry.type === 'running')
    ? Object.keys(data)
    : null;
}

/**
 * `GET /api/session/{id}/permission` — the approvals one conversation waits on.
 *
 * Not {@link fetchOpencodeV2PendingPermissions}: that list is one directory's,
 * and a running conversation may be in another. An entry without a string `id`
 * is left out, as there is nothing to answer it by.
 *
 * @returns Their IDs, empty when it waits on none; null when the server did not
 *   answer the list (any status but 200, a timeout, another shape)
 */
export async function fetchOpencodeV2SessionPermissionIds(
  port: number,
  password: string,
  sessionId: string
): Promise<string[] | null> {
  const entries = listData(
    await requestOpencodeV2(
      port,
      password,
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/permission`,
      undefined,
      OPENCODE_V2_INTERRUPT_TIMEOUT_MS
    )
  );
  if (entries === null) return null;
  return entries.flatMap((entry) => (isPlainObject(entry) && typeof entry.id === 'string' ? [entry.id] : []));
}

/**
 * `POST /api/session/{id}/interrupt?resume=true` — stop what that conversation
 * is running.
 *
 * Measured on 2.4.4, without the query: 200 either way, `{interrupted: true}`
 * when it stopped something and `{interrupted: false}` when nothing was running
 * — so the value is the answer, not the status. `false` is also the answer when
 * the turn was already being stopped (read in OpenCode's source at 2.6.7, not
 * measured).
 *
 * `resume=true` is what the TUI's own second Escape sends: a message that was
 * waiting for the turn to end runs next, where without it the message stays
 * waiting. In a conversation that was stopped by rejecting an approval, it can
 * stay waiting all the same (both read in that source, not measured).
 *
 * @returns The value, or null when the server did not give one (any status but
 *   200, a timeout, another shape)
 */
export async function interruptOpencodeV2Session(
  port: number,
  password: string,
  sessionId: string
): Promise<boolean | null> {
  const response = await requestOpencodeV2(
    port,
    password,
    'POST',
    `/api/session/${encodeURIComponent(sessionId)}/interrupt?resume=true`,
    {},
    OPENCODE_V2_INTERRUPT_TIMEOUT_MS
  );
  if (response === null || response.status !== 200) return null;
  return isPlainObject(response.body) && typeof response.body.interrupted === 'boolean'
    ? response.body.interrupted
    : null;
}

// =============================================================================
// Session usage (Issue #2981)
// =============================================================================

/** Messages asked for when only the newest assistant message is wanted (Issue #2981). */
export const OPENCODE_V2_CONTEXT_MESSAGE_WINDOW = 20;

/**
 * `GET /api/session/{id}` — the session's `Session.Info`, cumulative `cost` and
 * `tokens` included. Measured on 2.0.18: `{data: {...}}`.
 *
 * @returns The `data` object, or null when the server did not answer it
 */
export async function fetchOpencodeV2Session(
  port: number,
  password: string,
  sessionId: string
): Promise<Record<string, unknown> | null> {
  const response = await requestOpencodeV2(
    port,
    password,
    'GET',
    `/api/session/${encodeURIComponent(sessionId)}`
  );
  if (response === null || response.status !== 200) return null;
  return isPlainObject(response.body) && isPlainObject(response.body.data)
    ? response.body.data
    : null;
}

/**
 * The newest {@link OPENCODE_V2_CONTEXT_MESSAGE_WINDOW} entries of
 * `GET /api/session/{id}/message`, newest first.
 *
 * @returns The entries, or null when the server did not answer the list
 */
export async function fetchOpencodeV2RecentMessages(
  port: number,
  password: string,
  sessionId: string
): Promise<unknown[] | null> {
  const query = new URLSearchParams({
    limit: String(OPENCODE_V2_CONTEXT_MESSAGE_WINDOW),
    order: 'desc',
  });
  return listData(
    await requestOpencodeV2(
      port,
      password,
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/message?${query}`
    )
  );
}

/**
 * `GET /api/model` — the models the server offers, each with
 * `limit: { context, output, input? }` (2.0.18).
 *
 * @returns The entries, or null when the server did not answer the list
 */
export async function fetchOpencodeV2Models(
  port: number,
  password: string
): Promise<unknown[] | null> {
  return listData(await requestOpencodeV2(port, password, 'GET', '/api/model'));
}
