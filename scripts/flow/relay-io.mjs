#!/usr/bin/env node
/**
 * The relay watch's only contact with the CommandMate server (Issue #4418,
 * docs/design/flow-relay-watch-4418.md §3). `tick` runs it as a child through the shared runner
 * (`node relay-io.mjs read|notify '<json>'`), so its whole time is bounded by the runner's
 * SIGKILL; each request also has its own timeout.
 *
 * - `read` only reads (GET): the PM's relays (`GET /api/relays?worktree&instance`), the relay ids
 *   the PM's history names (`relay:<id>` / `relay-sys:<id>:…` request ids) and those the caller
 *   asks for (`GET /api/relays/:id`), the receivers' recent messages, and a hash of each watched
 *   screen (`current-output`; the screen itself is not passed on).
 * - `notify` sends one line to the PM's composer (`POST /api/worktrees/:pm/send`), pinned to the
 *   PM process that is running now (`expectedRole` with its `sessionGeneration`, read from
 *   `GET /api/worktrees/:pm/instances/roles`), so the send API refuses instead of starting a
 *   stopped PM (design §5.2). Nothing else is written; the relay, API and DB are not changed.
 *
 * The token is `CM_AUTH_TOKEN` from the environment (never an argument). Prints one JSON line
 * on stdout and exits 0; a failure is `{ "error": … }` in that line.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUEST_TIMEOUT_MS = 10_000;
export const MESSAGES_LIMIT = 100;
export const PM_MESSAGES_LIMIT = 200;
export const LOOKUP_MAX = 50;
export const SCREENS_MAX = 16;
const RELAY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^relay(?:-sys)?:([0-9a-f-]{36})(?::|$)/i;
// ANSI escapes and digit runs do not count as a change of the screen: a clock or an elapsed
// counter in the footer alone is not progress (design §4.2).
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/** The hash the watch compares between ticks (design §4.2). */
export function screenHash(text) {
  const normal = String(text ?? '')
    .replace(ANSI, '')
    .split('\n')
    .map((line) => line.replace(/\d+/g, '#').trimEnd())
    .join('\n')
    .trim();
  return crypto.createHash('sha256').update(normal).digest('hex').slice(0, 32);
}

/** The detail a claude `stop` carries when it leaves background work to resume by itself (`SELF_RESUME_PENDING_DETAIL`). */
export const SELF_RESUME_PENDING = 'self_resume_pending';
export const FOOTER_LINES = 6;
// Claude Code's footer while background shells / tasks run ("2 shells", "1 background task").
const BACKGROUND_FOOTER = /\b\d+\s+(?:background\s+)?(?:bash\s+)?(?:shells?|tasks?)\b/i;

/**
 * Whether the bottom of the screen shows background shells or tasks (design §4.2 (A)).
 * Only the last `FOOTER_LINES` non-empty lines: a count of tasks in the transcript is not a footer.
 */
export function footerShowsBackground(text) {
  const lines = String(text ?? '')
    .replace(ANSI, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-FOOTER_LINES);
  return lines.some((l) => BACKGROUND_FOOTER.test(l));
}

/**
 * What the receiver's own state says about being busy, from `current-output` (design §4.2 (A)).
 * Only fields the existing API publishes; the screen itself is not passed on.
 */
export function activityOf(body) {
  const events = body?.structuredEvents ?? null;
  return {
    sessionStatus: typeof body?.sessionStatus === 'string' ? body.sessionStatus : null,
    thinking: body?.thinking === true,
    lastEventType: typeof events?.lastEventType === 'string' ? events.lastEventType : null,
    lastEventDetail: typeof events?.lastEventDetail === 'string' ? events.lastEventDetail : null,
    lastEventAt: Number.isFinite(events?.lastEventAt) ? events.lastEventAt : null,
    backgroundFooter: footerShowsBackground(body?.fullOutput ?? body?.content ?? ''),
  };
}

/** The relay id a history row points at, or null. */
export function relayIdOfRequest(requestId) {
  const m = REQUEST_ID.exec(String(requestId ?? ''));
  return m && RELAY_ID.test(m[1]) ? m[1].toLowerCase() : null;
}

function baseUrl(input, env) {
  if (typeof input.url === 'string' && input.url !== '') return input.url.replace(/\/+$/, '');
  const port = /^\d{1,5}$/.test(String(env.CM_PORT ?? '')) ? env.CM_PORT : '3000';
  return `http://localhost:${port}`;
}

function client(input, deps) {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const root = baseUrl(input, env);
  const headers = { Accept: 'application/json' };
  if (env.CM_AUTH_TOKEN) headers.Authorization = `Bearer ${env.CM_AUTH_TOKEN}`;
  /** @returns {Promise<{ ok: true, body: any } | { ok: false, why: string }>} */
  return async function call(method, pathname, body) {
    let response;
    try {
      response = await fetchImpl(`${root}${pathname}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      // `error`: what the request threw, kept for the send's reading (N7 is a refused connection only).
      return { ok: false, why: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'server-down', error: e };
    }
    // The body as text first, so the send's answer is read as it came off the wire (status,
    // content-type, text); `body` is that text parsed, as `response.json()` gave it before.
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch {
      bodyText = '';
    }
    let parsed = null;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
    const answer = { status: response.status, contentType: response.headers?.get?.('content-type') ?? null, bodyText };
    if (!response.ok) return { ok: false, why: `http-${response.status}`, body: parsed, answer };
    return { ok: true, body: parsed, answer };
  };
}

const q = encodeURIComponent;
const sessionKey = (s) => `${s.worktreeId}/${s.instanceId}`;

function compactMessage(m) {
  return {
    id: String(m.id ?? ''),
    role: m.role,
    messageType: m.messageType ?? 'normal',
    instanceId: m.instanceId ?? null,
    at: typeof m.timestamp === 'string' ? m.timestamp : new Date(m.timestamp).toISOString(),
    requestId: m.requestId ?? null,
    head: String(m.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    startsWithFrom: String(m.content ?? '').trimStart().startsWith('[from '),
    startsWithSlash: String(m.content ?? '').trimStart().startsWith('/'),
  };
}

/**
 * `read`: one snapshot of what the watch needs (design §3).
 * `lookupIds`: relays the caller saw open before (read by id when no longer listed);
 * `skipIds`: closed relays the caller already knows (not read again).
 * @param {{ url?: string, pm: { worktreeId: string, instanceId: string }, receivers: { worktreeId: string, instanceId: string }[], lookupIds?: string[], skipIds?: string[] }} input
 * @param {{ fetch?: typeof fetch, env?: Record<string, string | undefined> }} [deps]
 */
export async function readSnapshot(input, deps = {}) {
  const call = client(input, deps);
  const pm = input.pm;
  const list = await call('GET', `/api/relays?worktree=${q(pm.worktreeId)}&instance=${q(pm.instanceId)}`);
  if (!list.ok) return { error: list.why };
  const body = list.body ?? {};
  if (!Array.isArray(body.awaiting)) return { error: 'schema' };
  const known = new Set([...(body.awaiting ?? []), ...(body.held ?? []), ...(body.closedBlocked ?? [])].map((r) => r.id));
  for (const id of input.skipIds ?? []) known.add(id);

  const lookup = new Set((input.lookupIds ?? []).filter((id) => RELAY_ID.test(id) && !known.has(id)));
  const pmHistory = await call('GET', `/api/worktrees/${q(pm.worktreeId)}/messages?instance=${q(pm.instanceId)}&limit=${PM_MESSAGES_LIMIT}`);
  if (pmHistory.ok && Array.isArray(pmHistory.body)) {
    for (const m of pmHistory.body) {
      const id = relayIdOfRequest(m?.requestId);
      if (id && !known.has(id)) lookup.add(id);
    }
  }
  const lookedUp = [];
  const lookupFailed = [];
  const ids = [...lookup];
  for (const id of ids.slice(0, LOOKUP_MAX)) {
    const one = await call('GET', `/api/relays/${q(id)}`);
    if (one.ok && one.body?.relay) lookedUp.push(one.body.relay);
    else lookupFailed.push(id);
  }
  // Past the cap: not read this tick, which the watch treats as a failed read (undecided).
  lookupFailed.push(...ids.slice(LOOKUP_MAX));

  const receivers = [];
  for (const r of input.receivers) {
    const got = await call('GET', `/api/worktrees/${q(r.worktreeId)}/messages?instance=${q(r.instanceId)}&limit=${MESSAGES_LIMIT}`);
    receivers.push({
      worktreeId: r.worktreeId,
      instanceId: r.instanceId,
      messages: got.ok && Array.isArray(got.body) ? got.body.map(compactMessage) : null,
      why: got.ok ? (Array.isArray(got.body) ? null : 'schema') : got.why,
    });
  }

  const screenTargets = new Map();
  for (const s of [pm, ...input.receivers, ...body.awaiting.map((r) => r.to).filter(Boolean)]) screenTargets.set(sessionKey(s), s);
  const screens = {};
  for (const [key, s] of [...screenTargets].slice(0, SCREENS_MAX + 1)) {
    const got = await call('GET', `/api/worktrees/${q(s.worktreeId)}/current-output?instance=${q(s.instanceId)}`);
    screens[key] = got.ok
      ? { isRunning: got.body?.isRunning === true, hash: screenHash(got.body?.fullOutput ?? got.body?.content ?? ''), activity: activityOf(got.body) }
      : { isRunning: null, hash: null, why: got.why };
  }

  // A verification run in progress in a watched worktree is work going on (design §4.2 (A)).
  const verifyRunning = {};
  for (const wt of new Set([...input.receivers, ...body.awaiting.map((r) => r.to).filter(Boolean)].map((s) => s.worktreeId))) {
    const got = await call('GET', `/api/worktrees/${q(wt)}/verify/runs?limit=5`);
    verifyRunning[wt] = got.ok && Array.isArray(got.body?.runs) ? got.body.runs.some((r) => r?.status === 'running') : null;
  }

  return {
    awaiting: body.awaiting,
    held: Array.isArray(body.held) ? body.held : null,
    closedBlocked: Array.isArray(body.closedBlocked) ? body.closedBlocked : null,
    lookedUp,
    lookupFailed,
    pmHistory: pmHistory.ok ? 'ok' : pmHistory.why,
    receivers,
    screens,
    verifyRunning,
  };
}

/** The PM tools whose send path never starts or relaunches a session once the route found it running (design §5.2). */
export const PINNABLE_TOOLS = new Set(['claude']);

/**
 * `notify`: one line to the PM's composer (design §5), never starting the PM (§5.2).
 *
 * The send is pinned to the running PM process: `expectedRole: { injectionFingerprint,
 * sessionGeneration }` from the roles API's `application.launched`. The send API then refuses a
 * stopped PM before it would start one (`refuseGonePinnedProcess`), and a replaced one before the
 * first key (`roleConditionBoundary`) — `not_sent`, nothing typed, nothing started. Without that
 * evidence (after a server restart, or a tool whose send may relaunch) nothing is sent.
 * @param {{ url?: string, pm: { worktreeId: string, instanceId: string }, text: string }} input
 * @param {{ fetch?: typeof fetch, env?: Record<string, string | undefined> }} [deps]
 */
export async function sendNotice(input, deps = {}) {
  const call = client(input, deps);
  const text = String(input.text ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (text === '') return { error: 'empty' };
  const pm = input.pm;
  const roles = await call('GET', `/api/worktrees/${q(pm.worktreeId)}/instances/roles`);
  if (!roles.ok) return { outcome: 'not_sent', why: `pin-${roles.why}` };
  const entry = Array.isArray(roles.body?.instances) ? roles.body.instances.find((i) => i?.instanceId === pm.instanceId) : undefined;
  if (!entry) return { outcome: 'not_sent', why: 'pm-not-in-roster' };
  if (!PINNABLE_TOOLS.has(entry.cliToolId)) return { outcome: 'not_sent', why: 'pm-tool-not-pinnable' };
  const launched = entry.application?.launched;
  if (!launched || typeof launched.sessionGeneration !== 'string' || launched.sessionGeneration === '') {
    return { outcome: 'not_sent', why: 'pm-launch-unknown' };
  }
  const expectedRole = {
    injectionFingerprint: typeof launched.injectionFingerprint === 'string' ? launched.injectionFingerprint : null,
    sessionGeneration: launched.sessionGeneration,
  };
  const sent = await call('POST', `/api/worktrees/${q(pm.worktreeId)}/send`, { content: text, instanceId: pm.instanceId, expectedRole });
  return sendAnswerOutcome(sent);
}

/**
 * What the send API's answer says about the notice (design §5.2; Issue #4638 K1-I1). Read by
 * `classifySendAnswer` below — the canon's table (design send-outcome-4535 §2.2), so the watch
 * reads an answer to the fact the CLI reads it to. Only `not_sent` (a typed refusal before any
 * key, or a connection never made) is sent again on the next tick; everything else that is not
 * `sent` is `unknown` and never repeated (K1-I2): a 2xx not shaped as the server's message, a
 * 4xx/5xx without a typed refusal, a timeout or a dropped connection.
 * `why` (when not sent): `answered` for a 2xx; else the answer's `code`, or `http-<status>`, or the
 * request's own failure (`timeout` / `server-down`).
 * @param {{ ok: boolean, why?: string, body?: any, answer?: { status: number, contentType: string | null, bodyText: string }, error?: unknown }} sent
 * @returns {{ outcome: 'sent' | 'not_sent' | 'unknown', why?: string }}
 */
export function sendAnswerOutcome(sent) {
  const classified = sent.answer
    ? classifySendAnswer({ kind: 'response', ...sent.answer })
    : classifySendAnswer({ kind: 'error', error: sent.error });
  if (classified.fact === 'sent') return { outcome: 'sent' };
  if (sent.ok) return { outcome: classified.fact, why: 'answered' };
  const body = sent.body && typeof sent.body === 'object' && !Array.isArray(sent.body) ? sent.body : null;
  const code = typeof body?.code === 'string' ? body.code : null;
  return { outcome: classified.fact, why: code ?? sent.why ?? 'unknown' };
}

// ---------------------------------------------------------------------------
// classifySendAnswer — a JS copy of the canon (Issue #4638, form (b))
// ---------------------------------------------------------------------------
// 正本は src/lib/send-outcome/classify-send-answer.ts。ここを直すときは正本と同じ表で一致を確かめる（#4638）。
// The canon is src/lib/send-outcome/classify-send-answer.ts. When this copy changes, check it
// against the canon on the same table (tests/unit/scripts/flow/relay-io-classify-copy-4638.test.ts:
// every row of send-answer-readers-k1, fact・row・relayOwned・consultRelay). This file imports
// nothing outside scripts/flow and node: (lane b stands alone), so the canon cannot be imported.
// BEGIN classifySendAnswer copy

const RELAY_BIND_CONFLICT_CODE = 'RELAY_BIND_CONFLICT';
const SEND_TARGET_CHANGED_CODE = 'SEND_TARGET_CHANGED';
const TOOL_POLICY_DENIED_CODE = 'TOOL_POLICY_DENIED';

/** N5: codes the send route answers only before the send service. */
const PRE_SEND_REFUSAL_CODES = new Set([
  'ASK_ID_CONFLICT',
  'RELAY_BIND_INVALID',
  'RELAY_BIND_FAILED',
  'model_refused',
  'INVALID_PATH',
  'PROMPT_WAITING',
  'session_owned_by_other_server',
  'ROSTER_CHANGED',
]);

/** N5: the role refusals are told by prefix. */
const PRE_SEND_REFUSAL_PREFIX = 'ROLE_';

/** N6: the middleware's own refusals, before any route. */
const MIDDLEWARE_REFUSAL_CODES = {
  AUTH_REQUIRED: 401,
  IP_DENIED: 403,
};

const MAX_CAUSE_DEPTH = 6;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonType(contentType) {
  if (contentType === null) return false;
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

function readJsonObject(input) {
  if (!isJsonType(input.contentType) || input.bodyText.length === 0) return null;
  try {
    const parsed = JSON.parse(input.bodyText);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function asFact(value) {
  return value === 'sent' || value === 'not_sent' || value === 'unknown' ? value : null;
}

function askFact(body) {
  const ask = body.ask;
  if (!isRecord(ask) || !('sendState' in ask)) return null;
  if (ask.sendState === 'sent') return 'sent';
  if (ask.sendState === 'not_sent') return 'not_sent';
  return 'unknown';
}

function weaker(a, b) {
  if (b === null || a === b) return a;
  return 'unknown';
}

function isChatMessage(body) {
  return typeof body.id === 'string' && body.id.length > 0 && body.role === 'user';
}

function result(fact, row, consultRelay = false) {
  return { fact, row, relayOwned: true, consultRelay };
}

function classifySuccess(body) {
  if (body === null) return result('unknown', 'S4', true);
  const fromAsk = askFact(body);
  if (isChatMessage(body)) {
    const reported = body.sendOutcome;
    if (reported === undefined || reported === 'sent') {
      const fact = weaker('sent', fromAsk);
      return result(fact, 'S1', fact === 'unknown');
    }
    if (reported === 'unknown') {
      const fact = weaker('sent', fromAsk);
      return result(fact, 'S2', fact === 'unknown');
    }
    return result('unknown', 'S4', true);
  }
  if (fromAsk !== null) return result(fromAsk, 'S3', fromAsk === 'unknown');
  return result('unknown', 'S4', true);
}

function classifyRefusal(status, body) {
  if (body === null) return result('unknown', 'U2', true);
  const code = typeof body.code === 'string' ? body.code : null;

  if (code === RELAY_BIND_CONFLICT_CODE) {
    return { fact: 'unknown', row: 'N4', relayOwned: false, consultRelay: true };
  }

  const fromAsk = askFact(body);
  if ('sendOutcome' in body) {
    const reported = asFact(body.sendOutcome);
    if (reported === null) return result('unknown', 'U2', true);
    if (reported !== 'not_sent') return result('unknown', 'U1');
    const fact = weaker('not_sent', fromAsk);
    if (fact !== 'not_sent') return result('unknown', 'U1');
    if (code === SEND_TARGET_CHANGED_CODE) return result('not_sent', 'N2');
    if (code === TOOL_POLICY_DENIED_CODE) return result('not_sent', 'N3');
    return result('not_sent', 'N1');
  }

  if (fromAsk === 'not_sent') return result('not_sent', 'N8');
  if (fromAsk !== null) return result('unknown', 'U1');

  if (code !== null && MIDDLEWARE_REFUSAL_CODES[code] === status) return result('not_sent', 'N6');
  if (code !== null && status >= 400 && status < 600
    && (PRE_SEND_REFUSAL_CODES.has(code) || code.startsWith(PRE_SEND_REFUSAL_PREFIX))) {
    return result('not_sent', 'N5');
  }
  return result('unknown', 'U2', true);
}

/** Whether an error is a refused TCP connection: nothing reached the far end (N7). */
export function isConnectionRefused(error) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== null && typeof current === 'object'; depth += 1) {
    if (seen.has(current)) return false;
    seen.add(current);
    const node = current;
    if (Array.isArray(node.errors)) {
      return node.errors.length > 0 && node.errors.every((inner) => isConnectionRefused(inner));
    }
    if (node.code === 'ECONNREFUSED') return true;
    current = node.cause;
  }
  return false;
}

/**
 * Classify one answer of `POST /api/worktrees/:id/send` (the canon's §2.2).
 * @param {{ kind: 'response', status: number, contentType: string | null, bodyText: string } | { kind: 'error', error: unknown }} input
 * @returns {{ fact: 'sent' | 'not_sent' | 'unknown', row: string, relayOwned: boolean, consultRelay: boolean }}
 */
export function classifySendAnswer(input) {
  if (input.kind === 'error') {
    return isConnectionRefused(input.error) ? result('not_sent', 'N7') : result('unknown', 'U3', true);
  }
  const body = readJsonObject(input);
  if (input.status >= 200 && input.status < 300) return classifySuccess(body);
  return classifyRefusal(input.status, body);
}

// END classifySendAnswer copy

async function cli(argv) {
  const [action, json] = argv;
  let input;
  try {
    input = JSON.parse(json);
  } catch {
    return { error: 'arguments' };
  }
  if (action === 'read') return readSnapshot(input);
  if (action === 'notify') return sendNotice(input);
  return { error: 'arguments' };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  cli(process.argv.slice(2))
    .catch((e) => ({ error: `unexpected: ${e instanceof Error ? e.message : String(e)}` }))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = 0;
    });
}
