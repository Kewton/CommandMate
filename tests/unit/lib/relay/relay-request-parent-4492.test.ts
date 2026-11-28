/**
 * Issue #4492 PR1 (案 R, observation only): the parent a session has on the
 * RECEIVING side — "is B answering the request of a bound relay opened TO B?" —
 * computed and logged, and never used to judge (I8).
 *
 * The design is `workspace/orchestration/runs/2026-11-21/s9/design-4492-v2.md`
 * §2.1; the develop-time readings are `.commandmate/tasks/brief-4492-pr1.md` §2.
 *
 * What this file pins:
 *
 *  - `findRequestParent` / `computeParentHops`: the answer for every branch of the
 *    pseudocode. The named rows (D1…D16) state their expectation in place; the
 *    generated axes compare against `expectedFor`, the reference implementation in
 *    `relay-request-parent-4492-reference.ts` — design §2.1 transcribed over plain
 *    data, with neither the product nor the database in it;
 *  - `judgeRelayCreation`'s observation and `openRelay`'s one
 *    `relay-request-parent` line, on both an allowed and a refused creation;
 *  - I8: the answer, the ledger and the system line are the same with the
 *    observation, with `findRequestParent` replaced by "no parent" over the SAME
 *    rows, with the observation's reads throwing, and with a log that throws;
 *  - the one read's query plan (`idx_chat_messages_worktree`, a rowid range) on a
 *    few thousand rows, and how long one pass took (printed, not asserted).
 *
 * The named rows are written out on purpose: a reference implementation and the
 * product agreeing is only evidence when a reader can see, at least once, what the
 * answer is supposed to be in words.
 *
 * @vitest-environment node
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inject = vi.hoisted(() => ({
  rowReadThrows: false,
  rangeReadThrows: false,
  listThrows: false,
  bindingThrows: false,
  relayReadThrows: false,
  listReturnsEmpty: false,
  requestParentLogThrows: false,
}));

const logs = vi.hoisted(() => ({
  entries: [] as Array<{ action: string; level: 'info' | 'warn' | 'error' | 'debug'; data?: Record<string, unknown> }>,
}));

vi.mock('@/lib/logger', () => {
  const makeLogger = (): Record<string, unknown> => ({
    debug: (action: string, data?: Record<string, unknown>) => {
      logs.entries.push({ action, level: 'debug', data });
    },
    info: (action: string, data?: Record<string, unknown>) => {
      logs.entries.push({ action, level: 'info', data });
      if (inject.requestParentLogThrows && action === 'relay-request-parent') {
        throw new Error('relay-request-parent log injected');
      }
    },
    warn: (action: string, data?: Record<string, unknown>) => {
      // Recorded, not swallowed: the observation promises no warn of its own (I8).
      logs.entries.push({ action, level: 'warn', data });
    },
    error: (action: string, data?: Record<string, unknown>) => {
      logs.entries.push({ action, level: 'error', data });
    },
    withContext: () => makeLogger(),
  });
  return { createLogger: () => makeLogger() };
});

vi.mock('@/lib/db/chat-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/chat-db')>();
  return {
    ...actual,
    getActiveMessageWithRowId: (...args: Parameters<typeof actual.getActiveMessageWithRowId>) => {
      if (inject.rowReadThrows) throw new Error('request row read injected');
      return actual.getActiveMessageWithRowId(...args);
    },
    getMessagesAfterRowId: (...args: Parameters<typeof actual.getMessagesAfterRowId>) => {
      if (inject.rangeReadThrows) throw new Error('range read injected');
      return actual.getMessagesAfterRowId(...args);
    },
  };
});

vi.mock('@/lib/db/relay-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/relay-db')>();
  return {
    ...actual,
    listOpenRelaysTo: (...args: Parameters<typeof actual.listOpenRelaysTo>) => {
      if (inject.listThrows) throw new Error('candidate list injected');
      // "The observation finds no parent, over the same rows": no candidates at all.
      if (inject.listReturnsEmpty) return [];
      return actual.listOpenRelaysTo(...args);
    },
    getRelayBinding: (...args: Parameters<typeof actual.getRelayBinding>) => {
      if (inject.bindingThrows) throw new Error('binding read injected');
      return actual.getRelayBinding(...args);
    },
    getRelayById: (...args: Parameters<typeof actual.getRelayById>) => {
      if (inject.relayReadThrows) throw new Error('relay read injected');
      return actual.getRelayById(...args);
    },
  };
});

vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));

import * as chatDb from '@/lib/db/chat-db';
import type { ChatMessageWithRowId } from '@/lib/db/chat-db';
import { runMigrations } from '@/lib/db/db-migrations';
import {
  createMessage,
  relayRequestId,
  RELAY_PARENT_RANGE_SQL,
} from '@/lib/db/chat-db';
import {
  cancelRelay,
  createRelay,
  markRelayDelivered,
  recordRelayInputBoundary,
  reserveRelayBind,
  settleRelaySendState,
} from '@/lib/db/relay-db';
import {
  computeParentHops,
  findRequestParent,
  judgeRelayCreation,
  openRelay,
} from '@/lib/relay/relay-service';
import { MAX_RELAY_HOPS, MAX_RELAY_ROUNDS, RELAY_ROUNDS_WINDOW_MS } from '@/lib/relay/relay-policy';
import type { RelayBindMode, RelaySendState, SessionRelay } from '@/lib/relay/types';
import { OPEN_RELAY_STATES } from '@/lib/relay/types';
import type { MessageType } from '@/types/models';

const NOW = Date.parse('2026-11-29T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const A = { worktreeId: 'wt-a', instanceId: 'claude' };
const B = { worktreeId: 'wt-b', instanceId: 'codex' };
const C = { worktreeId: 'wt-c', instanceId: 'copilot' };
const D = { worktreeId: 'wt-d', instanceId: 'gemini' };

type AssertNever<T extends never> = T;

/** Every `RelaySendState`, with the compile-time check that the list is whole. */
const RELAY_SEND_STATES = [
  'awaiting',
  'input_started',
  'sent',
  'failed',
  'unknown',
] as const satisfies readonly RelaySendState[];
type _SendStatesNoneLeft = AssertNever<Exclude<RelaySendState, (typeof RELAY_SEND_STATES)[number]>>;

/** Every `RelayBindMode`, held whole the same way. */
const RELAY_BIND_MODES = ['legacy', 'bound'] as const satisfies readonly RelayBindMode[];
type _BindModesNoneLeft = AssertNever<Exclude<RelayBindMode, (typeof RELAY_BIND_MODES)[number]>>;

/** Every row type the receiving-side scan can meet, held whole. */
const MESSAGE_TYPES = [
  'normal',
  'prompt',
  'prompt_response',
  'relay',
] as const satisfies readonly MessageType[];
type _MessageTypesNoneLeft = AssertNever<Exclude<MessageType, (typeof MESSAGE_TYPES)[number]>>;

/** One candidate relay, as the table states it. */
export interface RefCandidate {
  id: string;
  /** `pending` or `prompt` — the ledger's own state. Not consulted. */
  relayState: string;
  bindMode: 'legacy' | 'bound';
  /** Null on a legacy row. */
  sendState: string | null;
  hops: number;
  /** The send's own user row id, or null when none was recorded. */
  inputMessageId: string | null;
}

/** One row of B's history, as the table states it. */
export interface RefRow {
  id: string;
  /**
   * Where the row sits in the insertion order. `null` for a request row that is
   * not in the table's row list (the candidate's `requestRowId` is used then).
   */
  rowId: number | null;
  role: 'user' | 'assistant';
  messageType: string;
  requestId: string | null;
  content: string;
  /** Epoch ms. */
  timestamp: number;
  instanceId: string;
  cliToolId: string;
  archived: boolean;
}

/** What the reference implementation is told about the session and the world. */
export interface RefFixture {
  /** The asking session's instance and tool. */
  session: { instanceId: string; cliToolId: string };
  candidates: RefCandidate[];
  /** The rowid of each candidate's request row, by candidate id. */
  requestRowIds: Record<string, number>;
  /** Every row after every request, in any order; ordered by rowId here. */
  rows: RefRow[];
  /** Ids of rows that are a request row of some open bound relay. */
  openInputIds: string[];
  /** Relay id → its `from`, for reading a `relay` row's key. */
  relayFrom: Record<string, { worktreeId: string; instanceId: string }>;
  /** The asking session's own endpoint, for "is this relay B's own?". */
  self: { worktreeId: string; instanceId: string };
  /** How many rows one scan may read. */
  scanLimit: number;
  /** True when the request row of this candidate is missing or archived. */
  requestRowMissing: Record<string, boolean>;
}

/** What one candidate came out as. */
export interface RefResult {
  id: string;
  state: 'answering' | 'broken' | 'indeterminate';
  reason: string | null;
}

/** The reference answer. */
export interface RefAnswer {
  results: RefResult[];
  parentHops: number | null;
  parentRelayId: string | null;
}

/** #2387's rule, restated (this file must not import the product). */
function normalize(content: string): string {
  return content
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t　]+$/u, ''))
    .join('\n')
    .trim();
}

function isEcho(candidate: RefRow, anchor: RefRow): boolean {
  if (candidate.timestamp < anchor.timestamp) return false;
  return normalize(candidate.content) === normalize(anchor.content);
}

function isOwnRelayRow(fixture: RefFixture, requestId: string | null): boolean {
  if (!requestId) return true;
  if (requestId.startsWith('relay-sys:')) return true;
  if (!requestId.startsWith('relay:')) return false;
  const relayId = requestId.slice('relay:'.length);
  const from = fixture.relayFrom[relayId];
  if (!from) return false;
  return from.worktreeId === fixture.self.worktreeId && from.instanceId === fixture.self.instanceId;
}

/**
 * Design §2.1, transcribed. Pure: the fixture is the whole world.
 */
export function expectedFor(fixture: RefFixture): RefAnswer {
  const results: RefResult[] = [];
  const answering: Array<{ result: RefResult; rowId: number; hops: number; order: number }> = [];

  fixture.candidates.forEach((candidate, order) => {
    const push = (state: RefResult['state'], reason: string | null) => {
      const result: RefResult = { id: candidate.id, state, reason };
      results.push(result);
      return result;
    };
    if (candidate.bindMode !== 'bound') {
      push('indeterminate', 'legacy');
      return;
    }
    if (candidate.sendState !== 'sent') {
      push('indeterminate', candidate.sendState === 'input_started'
        || candidate.sendState === 'failed'
        || candidate.sendState === 'unknown'
        ? candidate.sendState
        : 'awaiting');
      return;
    }
    if (!candidate.inputMessageId) {
      push('indeterminate', 'awaiting');
      return;
    }
    const requestRowId = fixture.requestRowIds[candidate.id];
    const anchorRow = fixture.rows.find((row) => row.rowId === requestRowId);
    // An archived request is out of the History the asker can see, so the shipped
    // lookup answers "missing" for it (ACTIVE_FILTER). Stated here, not inferred.
    if (fixture.requestRowMissing[candidate.id] || !anchorRow || anchorRow.archived) {
      push('indeterminate', 'input_row_missing');
      return;
    }

    const after = fixture.rows
      .filter((row) => row.rowId !== null && row.rowId > requestRowId)
      .sort((a, b) => (a.rowId as number) - (b.rowId as number));
    if (after.length > fixture.scanLimit) {
      push('indeterminate', 'scan_limit');
      return;
    }

    let anchor = anchorRow;
    for (const row of after) {
      if (row.archived) continue;
      if (row.role !== 'user') continue;
      if (row.instanceId !== fixture.session.instanceId || row.cliToolId !== fixture.session.cliToolId) continue;
      if (row.messageType === 'relay') {
        if (isOwnRelayRow(fixture, row.requestId)) {
          anchor = row;
          continue;
        }
        push('broken', 'other_relay');
        return;
      }
      if (fixture.openInputIds.includes(row.id)) {
        push('broken', 'other_input');
        return;
      }
      if (isEcho(row, anchor)) continue;
      push('broken', 'ordinary_row');
      return;
    }
    const result = push('answering', null);
    answering.push({ result, rowId: requestRowId, hops: candidate.hops, order });
  });

  if (answering.length === 0) return { results, parentHops: null, parentRelayId: null };
  let best = answering[0];
  for (const candidate of answering.slice(1)) {
    if (candidate.rowId > best.rowId) best = candidate;
    else if (candidate.rowId === best.rowId && candidate.hops > best.hops) best = candidate;
  }
  return { results, parentHops: best.hops, parentRelayId: best.result.id };
}

let db: Database.Database;

function insertWorktree(id: string, cliToolId: string): void {
  db.prepare(
    `INSERT INTO worktrees (id, name, path, cli_tool_id, updated_at) VALUES (?, ?, ?, ?, ?)`
  ).run(id, id, `/tmp/${id}`, cliToolId, NOW);
}

/** The row a send puts in B's history (the request itself): ordinary, unkeyed. */
function requestRow(
  options: {
    content?: string;
    at?: number;
    archived?: boolean;
    instanceId?: string;
    cliToolId?: string;
  } = {}
): string {
  const message = createMessage(db, {
    worktreeId: B.worktreeId,
    role: 'user',
    content: options.content ?? '[from Claude / wt-a] do the work',
    messageType: 'normal',
    timestamp: new Date(options.at ?? NOW),
    cliToolId: (options.cliToolId ?? 'codex') as 'codex',
    instanceId: options.instanceId ?? 'codex',
  });
  if (options.archived === true) {
    db.prepare(`UPDATE chat_messages SET archived = 1 WHERE id = ?`).run(message.id);
  }
  return message.id;
}

/** A row B's history gets after the request, as production writes it. */
function rowAfter(
  at: number,
  options: {
    role?: 'user' | 'assistant';
    messageType?: MessageType;
    content?: string;
    requestId?: string;
    instanceId?: string;
    cliToolId?: string;
  } = {}
): string {
  const message = createMessage(db, {
    worktreeId: B.worktreeId,
    role: options.role ?? 'user',
    content: options.content ?? 'something later',
    messageType: options.messageType ?? 'normal',
    timestamp: new Date(at),
    requestId: options.requestId,
    cliToolId: (options.cliToolId ?? 'codex') as 'codex',
    instanceId: options.instanceId ?? 'codex',
  });
  return message.id;
}

/**
 * A relay TO `to`, open and `bound`, moved to `sendState` the way production
 * does (`reserveRelayBind` → `recordRelayInputBoundary` → `settleRelaySendState`),
 * with `inputMessageId` as the send's own user row.
 */
function boundRelay(
  from: { worktreeId: string; instanceId: string },
  to: { worktreeId: string; instanceId: string },
  options: {
    hops?: number;
    sendState?: Exclude<RelaySendState, 'awaiting'>;
    inputMessageId?: string;
    now?: number;
  } = {}
): SessionRelay {
  const now = options.now ?? NOW - 1_000;
  const relay = createRelay(db, {
    from,
    to,
    hops: options.hops ?? 1,
    expiresAt: now + DAY_MS,
    now,
    bindMode: 'bound',
  });
  const attemptId = `att-${relay.id}`;
  const sendState = options.sendState ?? 'sent';
  reserveRelayBind(db, {
    relayId: relay.id,
    attemptId,
    owner: 'boot-1',
    worktreeId: to.worktreeId,
    instanceId: to.instanceId,
    now,
  });
  recordRelayInputBoundary(db, {
    relayId: relay.id,
    attemptId,
    at: now + 1,
    kind: 'input_start',
    turnOpenAtSend: false,
    obsState: 'valid',
    obsSource: 'boot-1#-',
    replaceDispatch: false,
    now: now + 1,
  });
  if (sendState !== 'input_started') {
    settleRelaySendState(db, {
      relayId: relay.id,
      attemptId,
      from: ['input_started'],
      to: sendState,
      ...(sendState === 'sent' ? { inputMessageId: options.inputMessageId } : {}),
      ...(sendState === 'failed' || sendState === 'unknown' ? { holdReason: 'test' } : {}),
      now: now + 2,
    });
  }
  return relay;
}

/** A legacy relay TO `to`, as a CLI older than #3957 opens one. */
function legacyRelay(
  from: { worktreeId: string; instanceId: string },
  to: { worktreeId: string; instanceId: string },
  hops = 1
): SessionRelay {
  return createRelay(db, { from, to, hops, expiresAt: NOW + DAY_MS, now: NOW - 1_000 });
}

/** The relay row a delivery of a relay from `from` writes into B's history. */
function deliveredRow(
  from: { worktreeId: string; instanceId: string },
  hops: number,
  options: { content?: string; at?: number } = {}
): { relay: SessionRelay; messageId: string } {
  const relay = createRelay(db, {
    from,
    to: B,
    hops,
    expiresAt: NOW + DAY_MS,
    now: NOW - 2_000,
  });
  markRelayDelivered(db, relay.id, relayRequestId(relay.id), NOW - 500);
  const message = createMessage(db, {
    worktreeId: B.worktreeId,
    role: 'user',
    content: options.content ?? '[from Copilot / wt-c] the answer',
    messageType: 'relay',
    timestamp: new Date(options.at ?? NOW - 400),
    requestId: relayRequestId(relay.id),
    cliToolId: 'codex',
    instanceId: 'codex',
  });
  return { relay, messageId: message.id };
}

type ResultRow = { relayId: string; state: string; reason: string | null; brokenBy?: unknown };

function stateOf(results: ResultRow[], relayId: string) {
  const found = results.find((candidate) => candidate.relayId === relayId);
  expect(found, `candidate ${relayId} in results`).toBeDefined();
  return { state: found!.state, reason: found!.reason };
}

function requestParentLog(): Record<string, unknown> {
  const entry = [...logs.entries]
    .reverse()
    .find((candidate) => candidate.action === 'relay-request-parent');
  expect(entry, 'one relay-request-parent line').toBeDefined();
  return (entry!.data ?? {}) as Record<string, unknown>;
}

function requestParentLogs(): Array<Record<string, unknown>> {
  return logs.entries
    .filter((entry) => entry.action === 'relay-request-parent')
    .map((entry) => (entry.data ?? {}) as Record<string, unknown>);
}

/** Every line the module logged, of any level — the observation owes none of its own (I8). */
function allLogs(): typeof logs.entries {
  return logs.entries;
}

function clearInjections(): void {
  inject.rowReadThrows = false;
  inject.rangeReadThrows = false;
  inject.listThrows = false;
  inject.bindingThrows = false;
  inject.relayReadThrows = false;
  inject.listReturnsEmpty = false;
  inject.requestParentLogThrows = false;
}

function resetData(): void {
  db.exec('DELETE FROM session_relays');
  db.exec('DELETE FROM chat_messages');
  logs.entries.length = 0;
  clearInjections();
}

/** The ledger and the transcript, without the ids and times that differ per run. */
function dataSnapshot(): string {
  const relays = (
    db
      .prepare(
        `SELECT from_worktree_id AS fw, from_instance_id AS fi, to_worktree_id AS tw, to_instance_id AS ti,
                state, hops, bind_mode, send_state, sent_request_id, pending_kind, expires_at
         FROM session_relays`
      )
      .all() as Record<string, unknown>[]
  )
    .map((row) => JSON.stringify(row))
    .sort();
  const chat = (
    db
      .prepare(
        `SELECT worktree_id, role, content, message_type, request_id, cli_tool_id, instance_id, archived
         FROM chat_messages`
      )
      .all() as Record<string, unknown>[]
  )
    .map((row) => JSON.stringify(row))
    .sort();
  return JSON.stringify({ relays, chat });
}

/**
 * The whole answer, for I8 — every field of `result.relay` (review r1 §1-7).
 *
 * Ids and times are minted per run, so they are replaced with one token: "the
 * same relay" is the claim, not "the same random id". The refusal side carries
 * its code, its sentence and (when present) the tool-policy detail.
 */
function answerOf(result: ReturnType<typeof openRelay>): unknown {
  if (result.ok) {
    return {
      ok: true,
      relay: anonymize(JSON.stringify(result.relay)),
    };
  }
  return {
    ok: false,
    code: result.refusal.code,
    message: result.refusal.message,
    ceiling: 'ceiling' in result.refusal ? result.refusal.ceiling : null,
    toolPolicy: 'toolPolicy' in result.refusal ? result.refusal.toolPolicy ?? null : null,
  };
}

/** Every minted id and expiry turned into one token, so runs are comparable. */
function anonymize(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '«id»')
    .replace(/"(expiresAt|createdAt|updatedAt|inputBoundaryAt)":\d+/g, '"$1":«at»')
    .replace(/"expires_at":\d+/g, '"expires_at":«at»');
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  insertWorktree('wt-a', 'claude');
  insertWorktree('wt-b', 'codex');
  insertWorktree('wt-c', 'copilot');
  insertWorktree('wt-d', 'gemini');
  logs.entries.length = 0;
  clearInjections();
});

afterEach(() => {
  if (db.open) db.close();
});

describe('findRequestParent: the parent on the receiving side (#4492 §2.1)', () => {
  it('D1: a bound relay that arrived as a sent request, nothing after it, is the parent', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { hops: 1, inputMessageId: request });

    const found = findRequestParent(db, B);

    expect(found.parentHops).toBe(1);
    expect(found.parentRelayId).toBe(relay.id);
    expect(found.error).toBeNull();
    expect(stateOf(found.results, relay.id)).toEqual({ state: 'answering', reason: null });
  });

  it('D3 (negative): an ordinary human row after the request ends it', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { inputMessageId: request });
    rowAfter(NOW + 10_000, { content: 'never mind, do this instead' });

    const found = findRequestParent(db, B);

    expect(found.parentHops).toBeNull();
    expect(stateOf(found.results, relay.id)).toEqual({ state: 'broken', reason: 'ordinary_row' });
    expect(found.results[0].brokenBy).toEqual({
      messageType: 'normal',
      requestIdPrefix: null,
      headKind: 'other',
    });
  });

  it('D4: an echo of the request is not a later row — the parent stays', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { inputMessageId: request });
    rowAfter(NOW + 662, {
      content: '[from Claude / wt-a] do the work',
      requestId: 'codex-prompt:bbc5c6d9-ea0f-4c3b-9d21-6a5f0e2c1d47',
    });

    expect(findRequestParent(db, B).parentHops).toBe(1);
    expect(stateOf(findRequestParent(db, B).results, relay.id)).toEqual({
      state: 'answering',
      reason: null,
    });
  });

  it('D5: B\'s own reply and notice are anchors, and so are their echoes', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { inputMessageId: request });

    // B's own relay (B → D): the reply lands in B's history keyed relay:<id>.
    const own = createRelay(db, { from: B, to: D, hops: 2, expiresAt: NOW + DAY_MS, now: NOW - 3_000 });
    markRelayDelivered(db, own.id, relayRequestId(own.id), NOW + 5_000);
    rowAfter(NOW + 6_000, {
      messageType: 'relay',
      content: '[from Gemini / wt-d] sub-work done',
      requestId: relayRequestId(own.id),
    });
    // Its echo — a DIFFERENT body from row0, so only the anchor rule can skip it.
    rowAfter(NOW + 6_662, {
      content: '[from Gemini / wt-d] sub-work done',
      requestId: 'codex-prompt:11111111-2222-4333-8444-555555555555',
    });
    // A prompt notice to B about its own relay: a `relay` row with no ledger key.
    rowAfter(NOW + 7_000, { messageType: 'relay', content: 'your relay stopped on a confirmation' });
    rowAfter(NOW + 7_662, {
      content: 'your relay stopped on a confirmation',
      requestId: 'codex-prompt:66666666-7777-4888-8999-000000000000',
    });

    const found = findRequestParent(db, B);

    expect(found.parentHops).toBe(1);
    expect(stateOf(found.results, relay.id)).toEqual({ state: 'answering', reason: null });
  });

  it('D6: every way a candidate is indeterminate, with its own reason', () => {
    // The table's axis: every RelaySendState but `sent`, and both RelayBindModes.
    // The list is the type's own, so a value added to the union fails to compile
    // here rather than going unexercised.
    const missing = boundRelay(A, B, { sendState: 'sent', inputMessageId: 'no-such-row' });
    const archived = boundRelay(A, B, { inputMessageId: requestRow({ archived: true }) });
    const bySendState = new Map<Exclude<RelaySendState, 'sent' | 'awaiting'>, SessionRelay>();
    for (const sendState of RELAY_SEND_STATES) {
      if (sendState === 'sent') continue;
      if (sendState === 'awaiting') continue;
      bySendState.set(sendState, boundRelay(A, B, { sendState }));
    }
    // A relay nothing tied to a send (`legacy`), and one still waiting for one (`awaiting`).
    const legacy = legacyRelay(A, B);
    const awaiting = createRelay(db, {
      from: A,
      to: B,
      hops: 1,
      expiresAt: NOW + DAY_MS,
      now: NOW - 1_000,
      bindMode: 'bound',
    });
    expect(RELAY_BIND_MODES).toEqual(['legacy', 'bound']);

    const found = findRequestParent(db, B);

    expect(found.parentHops).toBeNull();
    expect(found.parentRelayId).toBeNull();
    expect(stateOf(found.results, missing.id)).toEqual({ state: 'indeterminate', reason: 'input_row_missing' });
    expect(stateOf(found.results, archived.id)).toEqual({ state: 'indeterminate', reason: 'input_row_missing' });
    for (const [sendState, relay] of bySendState) {
      expect(stateOf(found.results, relay.id)).toEqual({ state: 'indeterminate', reason: sendState });
    }
    expect(stateOf(found.results, legacy.id)).toEqual({ state: 'indeterminate', reason: 'legacy' });
    expect(stateOf(found.results, awaiting.id)).toEqual({ state: 'indeterminate', reason: 'awaiting' });
  });

  it('D6b: a read that throws is no parent, and says so', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { inputMessageId: request });

    inject.rowReadThrows = true;
    const found = findRequestParent(db, B);

    expect(found.parentHops).toBeNull();
    // Issue #4492 (review a P3-6): a token, not the exception's message — the
    // message of a database error quotes the statement and its values.
    expect(found.error).toBe(`Error@candidate:${relay.id}`);
    expect(found.results).toHaveLength(1);
    expect(found.results[0]).toMatchObject({
      relayId: relay.id,
      state: 'indeterminate',
      reason: 'error',
    });
  });

  it('D7: two answering candidates — the larger request rowid is the parent (review r1 §1-4)', () => {
    // Getting two to stay `answering` at once is the hard part, and it is what the
    // product's rules leave open: the later request would break the earlier one
    // (`other_input`) unless the scan cannot see it as "this session's row". The
    // second request is written for ANOTHER instance of the same tool, which the
    // scan skips — while `openInputIds` still holds its id, and the ledger lists it.
    // So both requests are open, both are read, and (from the first one's point of
    // view) nothing after it is this session's: both answer.
    const firstRequest = requestRow({ content: 'the first request' });
    const secondRequest = requestRow({
      content: 'the second request',
      instanceId: 'codex-2',
      cliToolId: 'codex',
    });
    const first = boundRelay(A, B, { hops: 1, inputMessageId: firstRequest, now: NOW - 5_000 });
    const second = boundRelay(A, B, { hops: 2, inputMessageId: secondRequest, now: NOW - 4_000 });

    const found = findRequestParent(db, B);

    expect(stateOf(found.results, first.id)).toEqual({ state: 'answering', reason: null });
    expect(stateOf(found.results, second.id)).toEqual({ state: 'answering', reason: null });
    // Both answer; the parent is the one whose request row is the later of the two.
    expect(found.parentRelayId).toBe(second.id);
    expect(found.parentHops).toBe(2);
    const rowids = found.results.map((candidate) => candidate.requestRowId ?? -1);
    expect(rowids[1]).toBeGreaterThan(rowids[0]);

    // The reference implementation, over the same rows, agrees — including the choice.
    const fixture = observeFixture();
    expect({
      parentHops: found.parentHops,
      parentRelayId: found.parentRelayId,
      results: found.results.map((result) => ({ id: result.relayId, state: result.state, reason: result.reason })),
    }).toEqual({
      parentHops: expectedFor(fixture).parentHops,
      parentRelayId: expectedFor(fixture).parentRelayId,
      results: expectedFor(fixture).results,
    });
  });

  it('D7: the request with the largest rowid wins; the same body takes the larger hops', () => {
    // Created FIRST, its input row written LAST: creation order is not the order.
    const later = boundRelay(A, B, {
      hops: 1,
      inputMessageId: requestRow({ content: 'first created' }),
      now: NOW - 5_000,
    });
    const earlier = boundRelay(A, B, {
      hops: 2,
      inputMessageId: requestRow({ content: 'second created' }),
      now: NOW - 4_000,
    });
    // Another instance's row and an old tool's row sit between them.
    rowAfter(NOW + 1, { instanceId: 'codex-2' });
    rowAfter(NOW + 2, { cliToolId: 'claude', instanceId: 'claude' });

    const found = findRequestParent(db, B);

    expect(found.parentRelayId).toBe(earlier.id);
    expect(found.parentHops).toBe(2);
    // The first one's "later row" is the second request: it was answered.
    expect(stateOf(found.results, later.id)).toEqual({ state: 'broken', reason: 'other_input' });
    expect(stateOf(found.results, earlier.id)).toEqual({ state: 'answering', reason: null });

    // Two relays pointing at the SAME request row (a re-send bound twice): the
    // requests cannot be told apart at all, so the larger hops answers.
    resetData();
    const sharedRequest = requestRow({ content: 'identical' });
    const sameA = boundRelay(A, B, { hops: 1, inputMessageId: sharedRequest, now: NOW - 5_000 });
    const sameB = boundRelay(A, B, { hops: 3, inputMessageId: sharedRequest, now: NOW - 4_000 });

    const tied = findRequestParent(db, B);

    expect(tied.parentHops).toBe(3);
    expect(tied.parentRelayId).toBe(sameB.id);
    expect(stateOf(tied.results, sameA.id).state).toBe('answering');
  });

  it('D7: time does not order the rows — a later timestamp on an earlier rowid does not win', () => {
    // The first request's row carries a LATER timestamp than the second's, but an
    // earlier rowid. Insertion order is the order; the timestamps say the opposite.
    const first = boundRelay(A, B, {
      hops: 1,
      inputMessageId: requestRow({ content: 'older rowid', at: NOW + 50_000 }),
      now: NOW - 5_000,
    });
    const second = boundRelay(A, B, {
      hops: 2,
      inputMessageId: requestRow({ content: 'newer rowid', at: NOW }),
      now: NOW - 4_000,
    });

    const found = findRequestParent(db, B);

    expect(found.parentRelayId).toBe(second.id);
    expect(found.parentHops).toBe(2);
    // The older rowid was answered by the newer request, as an insertion order says.
    expect(stateOf(found.results, first.id)).toEqual({ state: 'broken', reason: 'other_input' });
  });

  it('D7b: a later request\'s own input row is evidence, not an echo of this one', () => {
    const first = boundRelay(A, B, {
      hops: 1,
      inputMessageId: requestRow({ content: 'the same words' }),
      now: NOW - 5_000,
    });
    const second = boundRelay(A, B, {
      hops: 2,
      inputMessageId: requestRow({ content: 'the same words' }),
      now: NOW - 4_000,
    });

    const found = findRequestParent(db, B);

    // The first relay's "later row" is the second request itself: it ends the first.
    expect(stateOf(found.results, first.id)).toEqual({ state: 'broken', reason: 'other_input' });
    expect(found.parentRelayId).toBe(second.id);
    expect(found.parentHops).toBe(2);
  });

  it('D9: a delivered, cancelled or expired relay is not a candidate at all', () => {
    const deliveredRequest = requestRow();
    const delivered = boundRelay(A, B, { inputMessageId: deliveredRequest });
    markRelayDelivered(db, delivered.id, relayRequestId(delivered.id), NOW + 1);
    const cancelled = boundRelay(A, B, { inputMessageId: requestRow() });
    cancelRelay(db, cancelled.id, NOW + 1);
    const expired = boundRelay(A, B, { inputMessageId: requestRow() });
    db.prepare(`UPDATE session_relays SET state = 'expired' WHERE id = ?`).run(expired.id);

    const found = findRequestParent(db, B);

    expect(found.parentHops).toBeNull();
    expect(found.results).toEqual([]);
  });

  it('D10: the answer is the larger of the two sides', () => {
    // The requester-side lookup sees a delivery into B (C → B, hops 3) as the
    // newest user row: that is the requester's parent.
    const request = requestRow();
    const receiverSide = boundRelay(A, B, { hops: 1, inputMessageId: request, now: NOW - 5_000 });
    deliveredRow(C, 3, { at: NOW + 100 });

    const both = computeParentHops(db, B);
    expect(both.requesterSide).toBe(3);
    expect(both.parentHops).toBe(3);
    expect(both.requestParent.parentHops).toBeNull();
    expect(stateOf(both.requestParent.results, receiverSide.id)).toEqual({
      state: 'broken',
      reason: 'other_relay',
    });

    // The other direction: no requester-side parent, the receiver side answers.
    resetData();
    boundRelay(A, B, { hops: 2, inputMessageId: requestRow() });

    const receiver = computeParentHops(db, B);
    expect(receiver.requesterSide).toBeNull();
    expect(receiver.parentHops).toBe(2);
  });

  it('D15: a relay opened as another session counts that session\'s own parent only', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { hops: 1, inputMessageId: request });

    // The command names C as its requester while B is the session that opened it.
    const result = openRelay(db, {
      from: C,
      to: D,
      now: NOW + 1_000,
      openedBy: { ...B },
    });

    expect(result.ok).toBe(true);
    const line = requestParentLog();
    expect(line.openedBy).toBe(`${B.worktreeId}/${B.instanceId}`);
    expect(line.from).toBe(`${C.worktreeId}/${C.instanceId}`);
    expect(line.parentRelayId).toBeNull();
    expect((line.withRequestParent as { code: string | null }).code).toBeNull();
    expect(findRequestParent(db, C).results.some((candidate) => candidate.relayId === relay.id)).toBe(false);
  });

  it('D16: a row of any message type is described by its type, never by its words', () => {
    // The table's other axis: every MessageType, as a row of this session that is
    // not a relay and not the anchor. All of them break the scan (that is L1 for
    // the ones that are not a person's), and the answer keeps only three tokens.
    for (const messageType of MESSAGE_TYPES) {
      resetData();
      const relay = boundRelay(A, B, { inputMessageId: requestRow() });
      rowAfter(NOW + 10_000, {
        messageType,
        content: 'a row nobody keyed, with words the log must not keep',
        ...(messageType === 'relay' ? { requestId: undefined } : {}),
      });

      const found = findRequestParent(db, B);
      const candidate = found.results.find((entry) => entry.relayId === relay.id);

      if (messageType === 'relay') {
        // A `relay` row with no key is this session's own notice: an anchor, not a break.
        expect(candidate?.state).toBe('answering');
      } else {
        expect(found.parentHops).toBeNull();
        expect(candidate?.brokenBy).toEqual({
          messageType,
          requestIdPrefix: null,
          headKind: 'other',
        });
      }
      expect(JSON.stringify(found)).not.toContain('words the log must not keep');
    }
  });

  it('D16: the head of the row that broke it tells a tick, a send and a notice apart', () => {
    const heads: Array<[string, 'from' | 'task-notification' | 'other']> = [
      ['tick 2026-11-29T00:00:00Z', 'other'],
      ['[from Claude / wt-a] another request', 'from'],
      ['<task-notification>subagent finished', 'task-notification'],
    ];
    for (const [content, headKind] of heads) {
      resetData();
      const relay = boundRelay(A, B, { inputMessageId: requestRow() });
      rowAfter(NOW + 10_000, { content });

      const found = findRequestParent(db, B);

      expect(found.parentHops).toBeNull();
      const candidate = found.results.find((entry) => entry.relayId === relay.id);
      expect(candidate?.brokenBy).toEqual({
        messageType: 'normal',
        requestIdPrefix: null,
        headKind,
      });
      // The row's body is not in the answer (the log carries a prefix, never the words).
      expect(JSON.stringify(found)).not.toContain('tick 2026');
      expect(JSON.stringify(found)).not.toContain('subagent finished');
    }
  });

  it('D16: only the head of a keyed row is kept — 32 characters, never the key', () => {
    // Review a P3-5: the prefix is cut by length, not at the first `:`. A producer's
    // namespace may contain a colon, and a prefix that ran to the end of a long key
    // would put most of a key into the server's log.
    const relay = boundRelay(A, B, { inputMessageId: requestRow() });
    const longKey = `codex-turn:${'a'.repeat(200)}`;
    rowAfter(NOW + 10_000, { content: 'a row a producer keyed', requestId: longKey });

    const found = findRequestParent(db, B);

    expect(found.parentHops).toBeNull();
    const brokenBy = found.results.find((entry) => entry.relayId === relay.id)?.brokenBy;
    expect(brokenBy).toEqual({
      messageType: 'normal',
      requestIdPrefix: longKey.slice(0, 32),
      headKind: 'other',
    });
    // Nothing of the long key's tail is anywhere in the answer.
    expect(JSON.stringify(found)).not.toContain('a'.repeat(50));
  });

  it('the cap counts rows READ, not rows of this session (review r1 §1-5)', () => {
    // 300 rows of ANOTHER instance, then 200 echoes of the request: 500 rows read,
    // all of them skipped by the scan (the other instance's rows are not this
    // session's; the echoes are ignored). One more row of either kind tips it.
    const content = '[from Claude / wt-a] do the work';
    const request = requestRow({ content });
    db.transaction(() => {
      for (let index = 0; index < 300; index += 1) {
        rowAfter(NOW + 1_000 + index, { content: `another session's row ${index}`, instanceId: 'codex-2' });
      }
      for (let index = 0; index < 200; index += 1) {
        rowAfter(NOW + 2_000 + index, { content, requestId: `codex-prompt:echo-${index}` });
      }
    })();
    const relay = boundRelay(A, B, { inputMessageId: request });

    // 300 + 200 = 500 rows: exactly the cap, all of them skippable, so still answering.
    expect(findRequestParent(db, B).parentHops).toBe(1);

    // One more row of another instance is still just a row: the READ passes the cap.
    rowAfter(NOW + 9_000, { content: 'one row too many', instanceId: 'codex-2' });

    const over = findRequestParent(db, B);
    expect(over.parentHops).toBeNull();
    expect(stateOf(over.results, relay.id)).toEqual({ state: 'indeterminate', reason: 'scan_limit' });
  });

  it('the read is one index range over chat_messages, and one pass is quick', () => {
    const request = requestRow({ content: 'the request' });
    boundRelay(A, B, { inputMessageId: request });
    // A few thousand rows across the worktree, as a live History holds.
    db.transaction(() => {
      for (let index = 0; index < 3_000; index += 1) {
        rowAfter(NOW + 1_000 + index, {
          content: `filler ${index}`,
          instanceId: index % 2 === 0 ? 'codex' : 'codex-2',
        });
      }
    })();

    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${RELAY_PARENT_RANGE_SQL}`)
      .all({ worktreeId: B.worktreeId, afterRowId: 0, limit: 501 }) as Array<{ detail: string }>;
    const detail = plan.map((row) => row.detail).join('\n');

    // Review r1 §1-6: the plan itself is pinned, `rowid>?` included — not just the
    // index's name. A plan that sorted, or that filtered by anything but the range,
    // is a different answer than the one this lookup's cost was measured with.
    expect(detail).toBe(
      'SEARCH chat_messages USING INDEX idx_chat_messages_worktree (worktree_id=? AND rowid>?)'
    );

    const started = process.hrtime.bigint();
    findRequestParent(db, B);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    // Printed for the report, deliberately not asserted: a slow machine is not a broken change.
    console.log(`[#4492] EXPLAIN QUERY PLAN:\n${detail}`);
    console.log(`[#4492] findRequestParent over 3000 rows: ${elapsedMs.toFixed(2)} ms`);
  });
});

describe('the observation the creation carries (#4492 §4.3)', () => {
  it('D1: the relay is opened as it is today, and the line says what would have been refused', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { hops: 1, inputMessageId: request });

    const result = openRelay(db, { from: B, to: C, now: NOW + 1_000 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // I8: the current judgment is untouched — no flag, no parent, hops 1.
    expect(result.relay.hops).toBe(1);
    const line = requestParentLog();
    expect(line.current).toEqual({ code: null, hops: 1 });
    expect(line.withRequestParent).toEqual({ code: 'RELAY_CHAIN_BLOCKED', hops: null, reason: 'chain' });
    expect(line.parentRelayId).toBe(relay.id);
    expect(line.error).toBeNull();
    expect(line.candidateCount).toBe(1);
    expect((line.results as unknown[]).length).toBe(1);
    expect(line.openedBy).toBeNull();
  });

  it('D2: with the flag, the line says the depth the observation would have written', () => {
    const request = requestRow();
    boundRelay(A, B, { hops: 1, inputMessageId: request });

    const result = openRelay(db, { from: B, to: C, allowRelayChain: true, now: NOW + 1_000 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.relay.hops).toBe(1);
    const line = requestParentLog();
    expect(line.withRequestParent).toEqual({ code: null, hops: 2, reason: null });
  });

  it('D8: the depth the observation would have refused is named as depth, not as a chain', () => {
    const request = requestRow();
    boundRelay(A, B, { hops: MAX_RELAY_HOPS, inputMessageId: request });

    const result = openRelay(db, { from: B, to: C, allowRelayChain: true, now: NOW + 1_000 });

    expect(result.ok).toBe(true);
    const line = requestParentLog();
    expect(line.withRequestParent).toEqual({ code: 'RELAY_HOPS_EXCEEDED', hops: null, reason: 'depth' });
  });

  it('a refusal of the present rules still gets the one line, with `current` naming it', () => {
    // The round-trip ceiling refuses before anything is written.
    for (let index = 0; index < MAX_RELAY_ROUNDS; index += 1) {
      const relay = createRelay(db, {
        from: A,
        to: C,
        hops: 1,
        expiresAt: NOW + DAY_MS,
        now: NOW - RELAY_ROUNDS_WINDOW_MS / 2,
      });
      markRelayDelivered(db, relay.id, relayRequestId(relay.id), NOW - 1_000);
    }

    const result = openRelay(db, { from: A, to: C, now: NOW });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.code).toBe('RELAY_HOPS_EXCEEDED');
    expect(requestParentLogs()).toHaveLength(1);
    expect(requestParentLog().current).toEqual({ code: 'RELAY_HOPS_EXCEEDED', hops: null });
  });

  it('a missing worktree is answered before any observation, and leaves no line', () => {
    const judgment = judgeRelayCreation(db, {
      from: A,
      to: { worktreeId: 'wt-missing', instanceId: 'claude' },
      now: NOW,
    });

    expect(judgment.ok).toBe(false);
    expect(requestParentLogs()).toHaveLength(0);

    const result = openRelay(db, {
      from: A,
      to: { worktreeId: 'wt-missing', instanceId: 'claude' },
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(requestParentLogs()).toHaveLength(0);
  });

  it('judgeRelayCreation still writes nothing and logs nothing of its own', () => {
    boundRelay(A, B, { inputMessageId: requestRow() });

    const judgment = judgeRelayCreation(db, { from: B, to: C, now: NOW + 1_000 });

    expect(judgment.ok).toBe(true);
    if (!judgment.ok) return;
    expect(judgment.observation.withRequestParent).toEqual({
      code: 'RELAY_CHAIN_BLOCKED',
      hops: null,
      reason: 'chain',
    });
    expect(logs.entries.filter((entry) => entry.action === 'relay-request-parent')).toHaveLength(0);
    const written = db
      .prepare(
        `SELECT COUNT(*) AS n FROM session_relays WHERE from_worktree_id = ? AND from_instance_id = ?`
      )
      .get(B.worktreeId, B.instanceId) as { n: number };
    expect(written.n).toBe(0);
  });
});

describe('I8: the observation changes no answer, no row and no line (#4492)', () => {
  /**
   * The one fixture every I8 run uses: a bound relay A→B that arrived as a sent
   * request, and B answering it. Nothing about the DATA changes between runs —
   * only what the observation is allowed to read (review r1 §1-7). The control is
   * therefore not "a different situation": it is the same rows with the
   * observation's candidate list emptied, which is exactly "findRequestParent
   * answered no parent".
   */
  function seedScenario(refused: boolean, allowRelayChain: boolean): void {
    resetData();
    const request = requestRow();
    boundRelay(A, B, { hops: 1, inputMessageId: request });
    if (refused) {
      // A refusal the present rules give, so `current` is a refusal too: the
      // round-trip ceiling (the flag does not lift it).
      for (let index = 0; index < MAX_RELAY_ROUNDS; index += 1) {
        const relay = createRelay(db, {
          from: B,
          to: C,
          hops: 1,
          expiresAt: NOW + DAY_MS,
          now: NOW - RELAY_ROUNDS_WINDOW_MS / 2,
        });
        markRelayDelivered(db, relay.id, relayRequestId(relay.id), NOW - 1_000);
      }
    }
    void allowRelayChain;
  }

  /** What to make the observation's reads do; nothing changes the seeded rows. */
  type Scenario = { break?: 'range' | 'row' | 'list' | 'binding' | 'relay' | 'log' };

  function run(refused: boolean, allowRelayChain: boolean, scenario: Scenario) {
    seedScenario(refused, allowRelayChain);
    // "No parent, same rows": the candidate list is emptied, which is the closest
    // the test can get to replacing findRequestParent's answer without replacing
    // the data it is given.
    if (scenario.break === 'list') inject.listReturnsEmpty = true;
    if (scenario.break === 'range') inject.rangeReadThrows = true;
    if (scenario.break === 'row') inject.rowReadThrows = true;
    if (scenario.break === 'binding') inject.bindingThrows = true;
    if (scenario.break === 'relay') inject.relayReadThrows = true;
    if (scenario.break === 'log') inject.requestParentLogThrows = true;

    const result = openRelay(db, { from: B, to: C, allowRelayChain, now: NOW + 1_000 });

    const systemLines = (
      db
        .prepare(
          `SELECT content, request_id FROM chat_messages WHERE request_id LIKE 'relay-sys:%' ORDER BY content`
        )
        .all() as Array<{ content: string; request_id: string }>
    ).map((row) => anonymize(`${row.request_id}|${row.content}`));

    return {
      answer: answerOf(result),
      data: anonymize(dataSnapshot()),
      systemLines,
      // The observation's own lines, by level: judgeRelayCreation owes none at all.
      warns: logs.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.action),
      infos: logs.entries.filter((entry) => entry.level === 'info').map((entry) => entry.action),
    };
  }

  it.each<[string, boolean, boolean]>([
    ['an allowed creation', false, false],
    ['an allowed creation with the flag', false, true],
    ['a creation the present rules refuse', true, false],
  ])('%s: same answer, same rows, same system lines however the observation reads', (label, refused, allow) => {
    const observing = run(refused, allow, {});
    const noParent = run(refused, allow, { break: 'list' });
    for (const broken of ['range', 'row', 'binding', 'relay', 'log'] as const) {
      const other = run(refused, allow, { break: broken });

      expect(other.answer, `${label}: answer with ${broken} broken`).toEqual(observing.answer);
      expect(other.data, `${label}: rows with ${broken} broken`).toBe(observing.data);
      expect(other.systemLines, `${label}: system lines with ${broken} broken`).toEqual(observing.systemLines);
    }

    // The control names no parent and still answers exactly the same.
    expect(noParent.answer).toEqual(observing.answer);
    expect(noParent.data).toBe(observing.data);
    expect(noParent.systemLines).toEqual(observing.systemLines);

    // A refused creation writes no system line; an allowed one writes exactly one.
    if (refused) {
      expect(observing.answer).toMatchObject({ ok: false });
      expect(observing.systemLines).toEqual([]);
    } else {
      expect(observing.answer).toMatchObject({ ok: true });
      expect(observing.systemLines).toHaveLength(1);
    }
  });

  it('judgeRelayCreation logs nothing at all, on either answer (#4492 review a P2-1)', () => {
    seedScenario(false, false);
    logs.entries.length = 0;
    const allowed = judgeRelayCreation(db, { from: B, to: C, now: NOW + 1_000 });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.observation.withRequestParent.code).toBe('RELAY_CHAIN_BLOCKED');
    expect(allLogs()).toEqual([]);

    // And through openRelay, the only line either answer adds is the observation's own.
    seedScenario(true, false);
    logs.entries.length = 0;
    openRelay(db, { from: B, to: C, now: NOW + 1_000 });
    expect(allLogs().map((entry) => entry.action)).not.toContain('relay-request-parent-lookup-failed');
    expect(allLogs().filter((entry) => entry.level === 'warn')).toEqual([]);
  });
});

// --- The reference comparison, usable from any row of this file ---

const OPEN_STATES = [...OPEN_RELAY_STATES];

/**
 * Build the whole scenario in the database, then read it back as the plain-data
 * fixture the reference implementation takes. Reading back (rather than building
 * the fixture by hand) is what makes the two sides describe the same rows.
 */
function observeFixture(): RefFixture {
  const candidates = db
    .prepare(
      `SELECT id, state, bind_mode, send_state, hops, input_message_id
       FROM session_relays
       WHERE to_worktree_id = ? AND to_instance_id = ?
       ORDER BY created_at ASC`
    )
    .all(B.worktreeId, B.instanceId) as Array<{
    id: string;
    state: string;
    bind_mode: 'legacy' | 'bound';
    send_state: string | null;
    hops: number;
    input_message_id: string | null;
  }>;
  const rows = (
    db
      .prepare(
        `SELECT rowid AS rowId, id, role, message_type, request_id, content, timestamp,
                instance_id, cli_tool_id, archived
         FROM chat_messages WHERE worktree_id = ? ORDER BY rowid`
      )
      .all(B.worktreeId) as Array<{
      rowId: number;
      id: string;
      role: 'user' | 'assistant';
      message_type: string | null;
      request_id: string | null;
      content: string;
      timestamp: number;
      instance_id: string | null;
      cli_tool_id: string | null;
      archived: number;
    }>
  ).map<RefRow>((row) => ({
    id: row.id,
    rowId: row.rowId,
    role: row.role,
    messageType: row.message_type ?? 'normal',
    requestId: row.request_id,
    content: row.content,
    timestamp: row.timestamp,
    instanceId: row.instance_id ?? (row.cli_tool_id ?? 'claude'),
    cliToolId: row.cli_tool_id ?? 'claude',
    archived: row.archived === 1,
  }));
  const relayFrom: Record<string, { worktreeId: string; instanceId: string }> = {};
  for (const row of db.prepare(`SELECT id, from_worktree_id, from_instance_id FROM session_relays`).all() as Array<{
    id: string;
    from_worktree_id: string;
    from_instance_id: string;
  }>) {
    relayFrom[row.id] = { worktreeId: row.from_worktree_id, instanceId: row.from_instance_id };
  }
  const requestRowIds: Record<string, number> = {};
  const requestRowMissing: Record<string, boolean> = {};
  for (const candidate of candidates) {
    const row = candidate.input_message_id
      ? rows.find((entry) => entry.id === candidate.input_message_id)
      : undefined;
    if (row) requestRowIds[candidate.id] = row.rowId as number;
    if (!row) requestRowMissing[candidate.id] = true;
  }
  return {
    session: { instanceId: B.instanceId, cliToolId: 'codex' },
    candidates: candidates.map<RefCandidate>((candidate) => ({
      id: candidate.id,
      relayState: candidate.state,
      bindMode: candidate.bind_mode,
      sendState: candidate.send_state,
      hops: candidate.hops,
      inputMessageId: candidate.input_message_id,
    })),
    requestRowIds,
    rows,
    openInputIds: candidates
      .filter((candidate) => candidate.bind_mode === 'bound' && candidate.input_message_id)
      .map((candidate) => candidate.input_message_id as string),
    relayFrom,
    self: { worktreeId: B.worktreeId, instanceId: B.instanceId },
    scanLimit: 500,
    requestRowMissing,
  };
}

/** Both answers, as the two things the table compares. */
function compareWithReference(): { product: unknown; reference: unknown } {
  const fixture = observeFixture();
  const found = findRequestParent(db, B);
  const expected = expectedFor(fixture);
  return {
    product: {
      parentHops: found.parentHops,
      parentRelayId: found.parentRelayId,
      results: found.results.map((result) => ({ id: result.relayId, state: result.state, reason: result.reason })),
    },
    reference: {
      parentHops: expected.parentHops,
      parentRelayId: expected.parentRelayId,
      results: expected.results,
    },
  };
}

describe('the generated axes agree with the reference implementation (#4492 §2.1)', () => {
it('every open state × send state × bind mode', () => {
  for (const relayState of OPEN_STATES) {
    for (const sendState of RELAY_SEND_STATES) {
      for (const bindMode of RELAY_BIND_MODES) {
        resetData();
        const request = requestRow();
        const relay = boundRelay(A, B, {
          sendState: sendState === 'awaiting' ? undefined : sendState === 'sent' ? 'sent' : sendState,
          inputMessageId: sendState === 'sent' ? request : undefined,
        });
        // The bind mode and the ledger state are set directly: `boundRelay` always
        // makes a bound one, and `bindMode: 'legacy'` is a row a CLI before #3957 wrote.
        db.prepare(`UPDATE session_relays SET bind_mode = ?, state = ? WHERE id = ?`).run(
          bindMode,
          relayState,
          relay.id
        );
        if (bindMode === 'legacy') {
          db.prepare(`UPDATE session_relays SET send_state = NULL WHERE id = ?`).run(relay.id);
        } else if (sendState === 'awaiting') {
          db.prepare(`UPDATE session_relays SET send_state = 'awaiting', input_message_id = NULL WHERE id = ?`).run(
            relay.id
          );
        }

        const { product, reference } = compareWithReference();
        expect(product, `${relayState}/${sendState}/${bindMode}`).toEqual(reference);
      }
    }
  }
});

it('the row shapes after the request: assistant, archived, other tool, system line', () => {
  const shapes: Array<[string, () => void]> = [
    // (a) an assistant row of this session: not a user row, so not a break
    ['assistant', () => rowAfter(NOW + 1_000, { role: 'assistant', content: 'thinking out loud' })],
    // (b) an archived human row: out of History, so not a break
    ['archived-human', () => {
      const id = rowAfter(NOW + 1_000, { content: 'a human row, since archived' });
      db.prepare(`UPDATE chat_messages SET archived = 1 WHERE id = ?`).run(id);
    }],
    // (c) the same instance under another tool: another session's row, not a break
    ['other-tool', () => rowAfter(NOW + 1_000, { cliToolId: 'claude', content: 'another tool typing' })],
    // (d) a `relay-sys:` line: B's own notice, so an anchor rather than a break
    ['relay-sys', () => rowAfter(NOW + 1_000, { messageType: 'relay', content: 'a notice', requestId: 'relay-sys:x:requested' })],
    // control: an ordinary human row of this session IS a break
    ['human', () => rowAfter(NOW + 1_000, { content: 'never mind, do this instead' })],
  ];
  for (const [label, addRow] of shapes) {
    resetData();
    const request = requestRow();
    boundRelay(A, B, { inputMessageId: request });
    addRow();

    const { product, reference } = compareWithReference();
    expect(product, label).toEqual(reference);
    // The control is only meaningful if the shape really was read: the human row
    // must break it, the others must not.
    if (label === 'human') {
      expect((product as { parentHops: number | null }).parentHops).toBeNull();
    }
  }
});
});

describe('the readings the scan depends on (#4492)', () => {
  it('the request row is read with its rowid, and only while it is active', () => {
    const present = requestRow();
    const archived = requestRow({ archived: true });

    const row = db
      .prepare(`SELECT rowid AS rowid FROM chat_messages WHERE id = ?`)
      .get(present) as { rowid: number };
    const found: ChatMessageWithRowId | null = chatDb.getActiveMessageWithRowId(db, present);
    expect(found).toEqual(expect.objectContaining({ rowid: row.rowid }));
    expect(chatDb.getActiveMessageWithRowId(db, archived)).toBeNull();
    expect(chatDb.getActiveMessageWithRowId(db, 'no-such-row')).toBeNull();
  });

  it('the range read answers in rowid order, from the row after the one named', () => {
    const first = requestRow({ content: 'one' });
    rowAfter(NOW + 1, { content: 'two' });
    rowAfter(NOW + 2, { content: 'three' });

    const firstRow = chatDb.getActiveMessageWithRowId(db, first)!;
    const rows = chatDb.getMessagesAfterRowId(db, B.worktreeId, firstRow.rowid, 10);

    expect(rows.map((row) => row.message.content)).toEqual(['two', 'three']);
    expect(rows[0].rowid).toBeGreaterThan(firstRow.rowid);
    expect(chatDb.getMessagesAfterRowId(db, 'wt-nowhere', 0, 10)).toEqual([]);
  });
});
