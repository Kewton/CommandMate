/**
 * Issue #4492 PR1 (案 R, observation only): the parent a session has on the
 * RECEIVING side — "is B answering the request of a bound relay opened TO B?" —
 * computed and logged, and never used to judge (I8).
 *
 * The design is `workspace/orchestration/runs/2026-11-21/s9/design-4492-v2.md`
 * §2.1; the develop-time readings are `.commandmate/tasks/brief-4492-pr1.md` §2,
 * and the table rules (T1–T5) are `.commandmate/tasks/brief-4492-pr1-opus.md` §1.
 *
 * What this file pins:
 *
 *  - `findRequestParent` / `computeParentHops`: the named rows (D1…D16) state
 *    their expectation in place, in words;
 *  - four GENERATED tables (candidate states, the rows after the request, the
 *    scan cap, the injected throws), each the cartesian product of its axes
 *    (T1), compared row by row with `reference()` — design §2.1 written over
 *    plain data in THIS file, below, calling neither the product nor the
 *    database (T2). Each table also proves every axis value changes at least one
 *    answer (T3), that every injected throw was really reached (T4), and that the
 *    product's answers are not all the same (T5);
 *  - `judgeRelayCreation`'s observation and `openRelay`'s one
 *    `relay-request-parent` line, on both an allowed and a refused creation;
 *  - I8: the answer, the ledger and the system line are the same with the
 *    observation, with `findRequestParent` answering "no parent" over the SAME
 *    rows, with each of the observation's reads throwing, and with a log that throws;
 *  - the one read's query plan (`idx_chat_messages_worktree`, a rowid range) on a
 *    few thousand rows, and how long one pass took (printed, not asserted).
 *
 * @vitest-environment node
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const inject = vi.hoisted(() => ({
  rowReadThrows: false,
  rangeReadThrows: false,
  bindingThrows: false,
  /** How often each of the three flags above actually threw (T4 for the old I8 rows). */
  thrown: { row: 0, range: 0, binding: 0 } as Record<string, number>,
  /** Every caller's `resolveSessionTarget` throws — the judgment's own included (warn order). */
  resolveEverywhere: false,
  /** `countOpenRelaysBetween` throws (the warn-order row pins where it is read). */
  countOpenThrows: false,
  listReturnsEmpty: false,
  requestParentLogThrows: false,
  /**
   * The one read the generated tables make throw — only when it is the
   * OBSERVATION reading (the stack holds `findRequestParent`), so the judgment's
   * own reads of the same functions (the requester-side lookup, rule 0) are
   * untouched and an I8 comparison compares the observation alone.
   */
  point: null as null | 'resolve' | 'list' | 'binding' | 'row0' | 'range' | 'relayById',
  /** How often the observation made each read (T4: an injection that never fires is no test). */
  calls: { resolve: 0, list: 0, binding: 0, row0: 0, range: 0, relayById: 0 } as Record<string, number>,
}));

const gate = vi.hoisted(() => ({
  /** Count the read when the observation made it, and say whether to throw. */
  hit(point: 'resolve' | 'list' | 'binding' | 'row0' | 'range' | 'relayById'): boolean {
    if (!(new Error().stack ?? '').includes('findRequestParent')) return false;
    inject.calls[point] += 1;
    return inject.point === point;
  },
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
      if (gate.hit('row0')) throw new Error('request row read injected');
      if (inject.rowReadThrows) {
        inject.thrown.row += 1;
        throw new Error('request row read injected');
      }
      return actual.getActiveMessageWithRowId(...args);
    },
    getMessagesAfterRowId: (...args: Parameters<typeof actual.getMessagesAfterRowId>) => {
      if (gate.hit('range')) throw new Error('range read injected');
      if (inject.rangeReadThrows) {
        inject.thrown.range += 1;
        throw new Error('range read injected');
      }
      return actual.getMessagesAfterRowId(...args);
    },
  };
});

vi.mock('@/lib/db/relay-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/relay-db')>();
  return {
    ...actual,
    listOpenRelaysTo: (...args: Parameters<typeof actual.listOpenRelaysTo>) => {
      if (gate.hit('list')) throw new Error('candidate list injected');
      // "The observation finds no parent, over the same rows": no candidates at all.
      if (inject.listReturnsEmpty) return [];
      return actual.listOpenRelaysTo(...args);
    },
    getRelayBinding: (...args: Parameters<typeof actual.getRelayBinding>) => {
      if (gate.hit('binding')) throw new Error('binding read injected');
      if (inject.bindingThrows) {
        inject.thrown.binding += 1;
        throw new Error('binding read injected');
      }
      return actual.getRelayBinding(...args);
    },
    countOpenRelaysBetween: (...args: Parameters<typeof actual.countOpenRelaysBetween>) => {
      if (inject.countOpenThrows) throw new Error('open relay count injected');
      return actual.countOpenRelaysBetween(...args);
    },
    getRelayById: (...args: Parameters<typeof actual.getRelayById>) => {
      if (gate.hit('relayById')) throw new Error('relay read injected');
      return actual.getRelayById(...args);
    },
  };
});

vi.mock('@/lib/session/resolve-session-target', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/resolve-session-target')>();
  return {
    ...actual,
    resolveSessionTarget: (...args: Parameters<typeof actual.resolveSessionTarget>) => {
      if (inject.resolveEverywhere) throw new Error('session resolve injected everywhere');
      if (gate.hit('resolve')) throw new Error('session resolve injected');
      return actual.resolveSessionTarget(...args);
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
import type { RelayBindMode, RelaySendState, RelayState, SessionRelay } from '@/lib/relay/types';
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

/** Every `RelayState`, held whole; the open ones are read from `OPEN_RELAY_STATES` at run time. */
const RELAY_STATES = [
  'pending',
  'delivered',
  'prompt',
  'expired',
  'cancelled',
] as const satisfies readonly RelayState[];
type _RelayStatesNoneLeft = AssertNever<Exclude<RelayState, (typeof RELAY_STATES)[number]>>;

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
  inject.bindingThrows = false;
  inject.resolveEverywhere = false;
  inject.countOpenThrows = false;
  for (const key of Object.keys(inject.thrown)) inject.thrown[key] = 0;
  inject.listReturnsEmpty = false;
  inject.requestParentLogThrows = false;
  inject.point = null;
  for (const key of Object.keys(inject.calls)) inject.calls[key] = 0;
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
    // A legacy relay is not a candidate at all (design §2.1, PM 11-29): not listed.
    expect(found.results.some((candidate) => candidate.relayId === legacy.id)).toBe(false);
    expect(stateOf(found.results, awaiting.id)).toEqual({ state: 'indeterminate', reason: 'awaiting' });
  });

  it('D6b: a read that throws is no parent, and says so', () => {
    const request = requestRow();
    const relay = boundRelay(A, B, { inputMessageId: request });

    inject.rowReadThrows = true;
    const found = findRequestParent(db, B);

    // T4 (o-r2 §3): the injected read was made and threw.
    expect(inject.thrown.row).toBeGreaterThanOrEqual(1);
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

    // The reference implementation, over the same rows read back as data, agrees —
    // including the choice.
    const world = worldFromDb();
    expect(productAnswer(found, world)).toEqual(reference(world));
  });

  it('D7: the request with the largest rowid wins; the same body takes the larger hops', () => {
    // Created first, with the first-written input row: here the ledger's order and
    // the rowid order agree (each `requestRow` runs just before its relay). The
    // reversed case — created first, bound to the LATER row — is its own row below.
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
    // newest user row: that is the requester's parent. Its time is NOW+100, after
    // the request, because `findParentRelayHops` reads B's rows newest first: the
    // relay row has to be the newest user row to be the requester's parent.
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
  type Scenario = { break?: 'range' | 'row' | 'list' | 'binding' | 'log' };

  function run(refused: boolean, allowRelayChain: boolean, scenario: Scenario) {
    seedScenario(refused, allowRelayChain);
    // "No parent, same rows": the candidate list is emptied, which is the closest
    // the test can get to replacing findRequestParent's answer without replacing
    // the data it is given.
    if (scenario.break === 'list') inject.listReturnsEmpty = true;
    if (scenario.break === 'range') inject.rangeReadThrows = true;
    if (scenario.break === 'row') inject.rowReadThrows = true;
    if (scenario.break === 'binding') inject.bindingThrows = true;
    if (scenario.break === 'log') inject.requestParentLogThrows = true;

    const result = openRelay(db, { from: B, to: C, allowRelayChain, now: NOW + 1_000 });
    const thrown = { ...inject.thrown };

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
      // N0: the run's own observation line, so the control can be shown to be one.
      line: requestParentLog(),
      thrown,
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
    // o-r1 §1-1: the `relay` injection this list once had never reached the ledger
    // read (no relay row in this scenario) and is gone; the new I8 below injects it
    // where it is reached. Every injection left is asserted to have thrown (T4).
    for (const broken of ['range', 'row', 'binding', 'log'] as const) {
      const other = run(refused, allow, { break: broken });
      if (broken !== 'log') {
        expect(other.thrown[broken], `${label}: ${broken} was read and threw`).toBeGreaterThanOrEqual(1);
      }

      expect(other.answer, `${label}: answer with ${broken} broken`).toEqual(observing.answer);
      expect(other.data, `${label}: rows with ${broken} broken`).toBe(observing.data);
      expect(other.systemLines, `${label}: system lines with ${broken} broken`).toEqual(observing.systemLines);
    }

    // N0 (o-r1 §0): the control has a positive control of its own — the observing
    // run read a parent, the control's observation really read none, and the
    // judgment it would have given is a different one. Without this, an emptied
    // list that did not empty anything would compare a run with itself.
    expect(observing.line.parentRelayId, `${label}: observing reads a parent`).not.toBeNull();
    expect(noParent.line.parentRelayId, `${label}: the control reads none`).toBeNull();
    expect(noParent.line.withRequestParent, `${label}: the control would judge otherwise`).not.toEqual(
      observing.line.withRequestParent
    );
    if (!allow) {
      expect((observing.line.withRequestParent as { code: unknown }).code).toBe('RELAY_CHAIN_BLOCKED');
      expect((noParent.line.withRequestParent as { code: unknown }).code).toBe(
        (observing.line.current as { code: unknown }).code
      );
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

// ---------------------------------------------------------------------------
// T2: the reference implementation — design §2.1, over plain data
// ---------------------------------------------------------------------------
//
// Written from the design's pseudocode, not from the product: nothing below this
// line until the tables calls `findRequestParent`, a `chat-db` / `relay-db`
// function, or anything else the product exports. Where the product and the
// design said different things (review b P2-1, PM 11-29), the design's side is
// written here and the product was brought to it:
//  - the candidates are the open relays to B with `bind_mode = 'bound'` — a
//    legacy relay is not a candidate, and is not listed;
//  - a `sent` relay without an input row id is `indeterminate(R.send_state)`, `sent`;
//  - a `relay` row is B's own (an anchor) when it has no key, or its key names a
//    relay — `relay:<id>` or `relay-sys:<id>:…` alike — whose `from` is B;
//  - "the same body, not told apart" is read as one request row bound by two
//    relays: the larger hops (two rows never share a rowid; docs/design §2).
// Two things the design leaves to the brief are written as the brief has them:
// a throw while reading one candidate fails that candidate alone (`error`), and
// the error token is `<Name>@<where>`.

type Endpoint = { worktreeId: string; instanceId: string };

/** One relay of the world a table row describes. */
interface WorldRelay {
  /** The table's name for it. */
  key: string;
  /** Its ledger id, chosen by the table so a `request_id` can name it. */
  id: string;
  from: Endpoint;
  to: Endpoint;
  state: RelayState;
  bindMode: RelayBindMode;
  sendState: RelaySendState | null;
  hops: number;
  /** The key of the row its send recorded as its input, a key no row has, or null. */
  inputRow: string | null;
  createdAt: number;
}

/** One chat row of that world, in insertion order. */
interface WorldRow {
  key: string;
  worktreeId: string;
  role: 'user' | 'assistant';
  messageType: MessageType;
  requestId: string | null;
  content: string;
  timestamp: number;
  instanceId: string;
  cliToolId: string;
  archived: boolean;
  /** Its rowid when read back from a database; else its place in `rows` (1-based). */
  rowid?: number;
}

interface World {
  self: Endpoint;
  /** The tool B's rows are written under (what `resolveRelaySession` answers for B). */
  selfTool: string;
  relays: WorldRelay[];
  /** Insertion order: a row's rowid is its place here. */
  rows: WorldRow[];
}

type InjectPoint = 'resolve' | 'list' | 'binding' | 'row0' | 'range' | 'relayById';

interface RefBrokenBy {
  messageType: string;
  requestIdPrefix: string | null;
  headKind: 'from' | 'task-notification' | 'other';
}

interface RefCandidate {
  relay: string;
  state: 'answering' | 'broken' | 'indeterminate';
  reason: string | null;
  /** The ledger's columns the log carries per candidate (o-r1 §1-2, o-r2 §2): its state as it is. */
  relayState: string;
  sendState: string | null;
  bindMode: string;
  hops: number;
  /** The request row's rowid, once it was read. */
  requestRowId: number | null;
  brokenBy?: RefBrokenBy;
}

interface RefAnswer {
  results: RefCandidate[];
  parentHops: number | null;
  parent: string | null;
  error: string | null;
}

/** The open states, as the design names them (§2.1 "open"; D9 the closed ones). */
const DESIGN_OPEN_STATES: readonly string[] = ['pending', 'prompt'];
/** Design §2.1 / §2.4: the scan reads at most this many rows (it asks for one more). */
const DESIGN_SCAN_LIMIT = 500;

function sameEndpoint(left: Endpoint, right: Endpoint): boolean {
  return left.worktreeId === right.worktreeId && left.instanceId === right.instanceId;
}

/** The relay id a `relay` row's key names: `relay:<id>` or `relay-sys:<id>:<kind>…`. */
function relayIdNamedBy(requestId: string): string | null {
  if (requestId.startsWith('relay:')) return requestId.slice('relay:'.length) || null;
  if (requestId.startsWith('relay-sys:')) return requestId.slice('relay-sys:'.length).split(':')[0] || null;
  return null;
}

/**
 * #2387's echo: not older than the anchor, and the same words. The tables never
 * vary whitespace, so "the same words" is plain equality of the trimmed text here
 * (the normalization itself is #2387's and is pinned by that suite).
 */
function isEchoOf(row: WorldRow, anchor: WorldRow): boolean {
  return row.timestamp >= anchor.timestamp && row.content.trim() === anchor.content.trim();
}

/** §4.3 `brokenBy`: three tokens, never the body. */
function describeWorldRow(row: WorldRow): RefBrokenBy {
  return {
    messageType: row.messageType,
    requestIdPrefix: row.requestId === null ? null : row.requestId.slice(0, 32),
    headKind: row.content.startsWith('[from ')
      ? 'from'
      : row.content.startsWith('<task-notification>')
        ? 'task-notification'
        : 'other',
  };
}

/** Design §2.1 `findRequestParent(db, B)`, line by line, over a {@link World}. */
function reference(world: World, injected: InjectPoint | null = null): RefAnswer {
  // One synthetic row stands for "nothing could be read" (§2.4: results = [indeterminate('error')]).
  const setupError = (where: string): RefAnswer => ({
    results: [
      {
        relay: '',
        relayState: 'unknown',
        state: 'indeterminate',
        reason: 'error',
        sendState: null,
        bindMode: 'unknown',
        hops: 0,
        requestRowId: null,
      },
    ],
    parentHops: null,
    parent: null,
    error: `Error@${where}`,
  });
  // toolB = resolveRelaySession(db, B).cliToolId
  if (injected === 'resolve') return setupError('resolve');
  // candidates = listOpenRelaysTo(B) で bind_mode = 'bound'
  if (injected === 'list') return setupError('list');
  const candidates = world.relays
    .filter(
      (relay) =>
        sameEndpoint(relay.to, world.self) && DESIGN_OPEN_STATES.includes(relay.state) && relay.bindMode === 'bound'
    )
    .sort((left, right) => left.createdAt - right.createdAt);
  // openInputIds = { R.input_message_id | R ∈ candidates, R.input_message_id がある }
  // The binding is read here, to build the candidates' set of input rows — a read of
  // the CANDIDATE LIST, not of one candidate — so its failure is the setup's failure
  // (PM 11-29, o-r1 §1-3): `results: [indeterminate('error')]`, like the list itself.
  if (injected === 'binding' && candidates.length > 0) return setupError('list');
  const openInputIds = new Set(candidates.map((relay) => relay.inputRow).filter((key): key is string => key !== null));
  const rowidOf = (row: WorldRow): number => row.rowid ?? world.rows.indexOf(row) + 1;

  const results: RefCandidate[] = [];
  const answering: Array<{ relay: WorldRelay; rowid: number }> = [];
  let error: string | null = null;
  for (const relay of candidates) {
    const base = {
      relay: relay.key,
      relayState: relay.state,
      sendState: relay.sendState,
      bindMode: relay.bindMode,
      hops: relay.hops,
    };
    // The FIRST failing candidate names the error (o-r1 §1-5): later ones do not overwrite it.
    const failed = (requestRowId: number | null): void => {
      error ??= `Error@candidate:${relay.key}`;
      results.push({ ...base, state: 'indeterminate', reason: 'error', requestRowId });
    };
    // if R.send_state ≠ 'sent' or R.input_message_id が無い: indeterminate(R, R.send_state)
    if (relay.sendState !== 'sent' || relay.inputRow === null) {
      results.push({ ...base, state: 'indeterminate', reason: relay.sendState, requestRowId: null });
      continue;
    }
    // row0 = … WHERE id = R.input_message_id AND 有効（archived でない）
    if (injected === 'row0') {
      failed(null);
      continue;
    }
    const row0 = world.rows.find((row) => row.key === relay.inputRow && !row.archived);
    if (!row0) {
      results.push({ ...base, state: 'indeterminate', reason: 'input_row_missing', requestRowId: null });
      continue;
    }
    // rows = … WHERE worktree_id = B AND rowid > row0.rowid ORDER BY rowid LIMIT 501
    if (injected === 'range') {
      failed(rowidOf(row0));
      continue;
    }
    const rows = world.rows
      .filter((row) => row.worktreeId === world.self.worktreeId && rowidOf(row) > rowidOf(row0))
      .slice(0, DESIGN_SCAN_LIMIT + 1);
    // if rows が 501 行: indeterminate('scan_limit') — checked BEFORE the scan, not after
    // it (PM 11-29, o-r1 §1-4): the answer is `scan_limit` whatever the rows say, so
    // they are not read, and a read the scan would have made cannot fail it.
    if (rows.length > DESIGN_SCAN_LIMIT) {
      results.push({ ...base, state: 'indeterminate', reason: 'scan_limit', requestRowId: rowidOf(row0) });
      continue;
    }
    let anchor = row0;
    let state: RefCandidate['state'] = 'answering';
    let reason: string | null = null;
    let brokenBy: RefBrokenBy | undefined;
    let threw = false;
    for (const row of rows) {
      // B の行でない（instance・tool が違う）か assistant か archived: continue
      if (row.instanceId !== world.self.instanceId || row.cliToolId !== world.selfTool) continue;
      if (row.role === 'assistant' || row.archived) continue;
      if (row.messageType === 'relay') {
        // rel = relay(row.request_id); B 自身の relay の返事 or request_id の無い知らせ: 錨
        if (row.requestId === null) {
          anchor = row;
          continue;
        }
        const relayId = relayIdNamedBy(row.requestId);
        if (relayId !== null && injected === 'relayById') {
          threw = true;
          break;
        }
        const rel = world.relays.find((candidate) => candidate.id === relayId);
        if (rel && sameEndpoint(rel.from, world.self)) {
          anchor = row;
          continue;
        }
        state = 'broken';
        reason = 'other_relay';
        brokenBy = describeWorldRow(row);
        break;
      }
      // row.id ∈ openInputIds: broken
      if (openInputIds.has(row.key)) {
        state = 'broken';
        reason = 'other_input';
        brokenBy = describeWorldRow(row);
        break;
      }
      // isEchoOfRelayRow(row, anchor): continue
      if (isEchoOf(row, anchor)) continue;
      state = 'broken';
      reason = 'ordinary_row';
      brokenBy = describeWorldRow(row);
      break;
    }
    if (threw) {
      failed(rowidOf(row0));
      continue;
    }
    results.push({ ...base, state, reason, requestRowId: rowidOf(row0), ...(brokenBy ? { brokenBy } : {}) });
    if (state === 'answering') answering.push({ relay, rowid: rowidOf(row0) });
  }

  if (answering.length === 0) return { results, parentHops: null, parent: null, error };
  // best = row0.rowid が最大; 同じ行（同じ本文）は hops の最大; なお同じなら台帳の順の先
  let best = answering[0];
  for (const entry of answering.slice(1)) {
    if (entry.rowid > best.rowid) best = entry;
    else if (entry.rowid === best.rowid && entry.relay.hops > best.relay.hops) best = entry;
  }
  return { results, parentHops: best.relay.hops, parent: best.relay.key, error };
}

// ---------------------------------------------------------------------------
// T1 / T3 / T5: the table machinery (small, local; the shared one is another Issue)
// ---------------------------------------------------------------------------

type AxisValues = readonly (string | number | boolean | null)[];
type Axes = Record<string, AxisValues>;
type TableRow<A extends Axes> = { [K in keyof A]: A[K][number] };

interface TableSpec<A extends Axes> {
  axes: A;
  /** The value each axis is compared against by T3. */
  neutral: TableRow<A>;
  /** Combinations left out: each with the reason it is not built. */
  exclude?: Array<{ when: (row: TableRow<A>) => boolean; why: string }>;
  /**
   * Values the design does not tell apart from the neutral one, with why. Checked
   * (the reference must answer the same for them), so a declaration cannot hide a
   * value that does make a difference.
   */
  sameAsNeutral?: Array<{ axis: keyof A & string; value: A[keyof A][number]; why: string }>;
}

function rowName<A extends Axes>(axes: A, row: TableRow<A>): string {
  return Object.keys(axes)
    .map((axis) => `${axis}=${String(row[axis as keyof A])}`)
    .join(' ');
}

/** T1: the cartesian product of the axes, minus the declared exclusions, every name unique. */
function generateTable<A extends Axes>(spec: TableSpec<A>): Array<{ name: string; row: TableRow<A> }> {
  let all: Array<Record<string, unknown>> = [{}];
  for (const [axis, values] of Object.entries(spec.axes)) {
    if (values.length === 0) throw new Error(`axis ${axis} has no values`);
    all = all.flatMap((partial) => values.map((value) => ({ ...partial, [axis]: value })));
  }
  const rows = all as Array<TableRow<A>>;
  for (const rule of spec.exclude ?? []) {
    if (rule.why.trim() === '') throw new Error('an exclusion without a reason');
    if (!rows.some(rule.when)) throw new Error(`the exclusion "${rule.why}" excludes nothing`);
  }
  const kept = rows.filter((row) => !(spec.exclude ?? []).some((rule) => rule.when(row)));
  const named = kept.map((row) => ({ name: rowName(spec.axes, row), row }));
  if (new Set(named.map((entry) => entry.name)).size !== named.length) throw new Error('two rows share a name');
  const product = Object.values(spec.axes).reduce((size, values) => size * values.length, 1);
  const excluded = rows.length - kept.length;
  if (named.length !== product - excluded) throw new Error('row count is not product − excluded');
  return named;
}

/**
 * T3: every value of every axis changes the reference's answer on at least one row
 * against the same row with that axis at its neutral value — unless declared
 * `sameAsNeutral`, and then it must change none. The failures are returned, so a
 * caller asserts `[]` (and the self-test below asserts a broken table is caught).
 */
function axesThatDoNotDistinguish<A extends Axes>(
  spec: TableSpec<A>,
  rows: Array<{ name: string; row: TableRow<A> }>,
  oracle: (row: TableRow<A>) => unknown
): string[] {
  const byName = new Map(rows.map((entry) => [entry.name, entry.row]));
  const answer = new Map<string, string>();
  const answerOf = (row: TableRow<A>): string => {
    const name = rowName(spec.axes, row);
    let cached = answer.get(name);
    if (cached === undefined) {
      cached = JSON.stringify(oracle(row));
      answer.set(name, cached);
    }
    return cached;
  };
  const failures: string[] = [];
  for (const [axis, values] of Object.entries(spec.axes)) {
    const neutral = spec.neutral[axis as keyof A];
    for (const value of values) {
      if (value === neutral) continue;
      const declared = (spec.sameAsNeutral ?? []).find((entry) => entry.axis === axis && entry.value === value);
      let differs = false;
      let compared = 0;
      for (const { row } of rows) {
        if (row[axis as keyof A] !== value) continue;
        const neighbour = byName.get(rowName(spec.axes, { ...row, [axis]: neutral }));
        if (!neighbour) continue;
        compared += 1;
        if (answerOf(row) !== answerOf(neighbour)) {
          differs = true;
          break;
        }
      }
      if (compared === 0) failures.push(`${axis}=${String(value)}: no row to compare with ${String(neutral)}`);
      else if (declared && differs) failures.push(`${axis}=${String(value)}: declared same as neutral, but differs`);
      else if (!declared && !differs) failures.push(`${axis}=${String(value)}: never changes an answer`);
    }
  }
  return failures;
}

/** T5: the product's answers over a table are not all the same. */
function distinctAnswers(answers: unknown[]): number {
  return new Set(answers.map((answer) => JSON.stringify(answer))).size;
}

// ---------------------------------------------------------------------------
// Building a world in the database, and reading the product's answer back
// ---------------------------------------------------------------------------

/** Ledger ids the tables choose, so a `request_id` can name a relay before it exists. */
const RELAY_ID = {
  R: '44920000-0000-4000-8000-000000000001',
  R2: '44920000-0000-4000-8000-000000000002',
  R3: '44920000-0000-4000-8000-000000000003',
  own: '44920000-0000-4000-8000-000000000004',
  other: '44920000-0000-4000-8000-000000000005',
} as const;

const REQUEST_TEXT = '[from Claude / wt-a] do the work';

/** A row of B's own session (codex / codex), user, ordinary, active. */
function bRow(key: string, at: number, overrides: Partial<WorldRow> = {}): WorldRow {
  return {
    key,
    worktreeId: B.worktreeId,
    role: 'user',
    messageType: 'normal',
    requestId: null,
    content: REQUEST_TEXT,
    timestamp: at,
    instanceId: B.instanceId,
    cliToolId: 'codex',
    archived: false,
    ...overrides,
  };
}

function worldRelay(key: keyof typeof RELAY_ID, overrides: Partial<WorldRelay>): WorldRelay {
  return {
    key,
    id: RELAY_ID[key],
    from: A,
    to: B,
    state: 'pending',
    bindMode: 'bound',
    sendState: 'sent',
    hops: 1,
    inputRow: 'row0',
    createdAt: NOW - 5_000,
    ...overrides,
  };
}

/** Write the world: rows in their order, relays with their chosen ids and columns. */
function materialize(world: World): Map<string, string> {
  const messageIds = new Map<string, string>();
  db.transaction(() => {
    for (const row of world.rows) {
      const message = createMessage(db, {
        worktreeId: row.worktreeId,
        role: row.role,
        content: row.content,
        messageType: row.messageType,
        timestamp: new Date(row.timestamp),
        ...(row.requestId === null ? {} : { requestId: row.requestId }),
        cliToolId: row.cliToolId as 'codex',
        instanceId: row.instanceId,
      });
      if (row.archived) db.prepare(`UPDATE chat_messages SET archived = 1 WHERE id = ?`).run(message.id);
      messageIds.set(row.key, message.id);
    }
    for (const relay of world.relays) {
      const created = createRelay(db, {
        from: relay.from,
        to: relay.to,
        hops: relay.hops,
        expiresAt: NOW + DAY_MS,
        now: relay.createdAt,
        bindMode: relay.bindMode,
      });
      db.prepare(
        `UPDATE session_relays SET id = ?, state = ?, send_state = ?, input_message_id = ? WHERE id = ?`
      ).run(
        relay.id,
        relay.state,
        relay.sendState,
        relay.inputRow === null ? null : (messageIds.get(relay.inputRow) ?? `no-such-row-${relay.inputRow}`),
        created.id
      );
    }
  })();
  return messageIds;
}

/** The product's answer in the reference's terms (relay ids back to the table's keys). */
function productAnswer(found: ReturnType<typeof findRequestParent>, world: World): RefAnswer {
  const keyOf = new Map(world.relays.map((relay) => [relay.id, relay.key]));
  const key = (id: string | null): string | null => (id === null ? null : (keyOf.get(id) ?? id));
  return {
    results: found.results.map((candidate) => ({
      relay: key(candidate.relayId) ?? '',
      relayState: candidate.relayState,
      state: candidate.state,
      reason: candidate.reason,
      sendState: candidate.sendState,
      bindMode: candidate.bindMode,
      hops: candidate.hops,
      requestRowId: candidate.requestRowId,
      ...(candidate.brokenBy ? { brokenBy: candidate.brokenBy } : {}),
    })),
    parentHops: found.parentHops,
    parent: key(found.parentRelayId),
    error:
      found.error === null
        ? null
        : found.error.replace(/candidate:(.+)$/, (_, id: string) => `candidate:${key(id)}`),
  };
}

/** Run one world through the product, with `point` injected when given. */
function runWorld(world: World, point: InjectPoint | null = null): RefAnswer {
  resetData();
  materialize(world);
  inject.point = point;
  const found = findRequestParent(db, world.self);
  inject.point = null;
  return productAnswer(found, world);
}

/** The ledger and B's history as they are now, as a {@link World} (for the named rows). */
function worldFromDb(): World {
  const rows = (
    db
      .prepare(
        `SELECT rowid AS rowid, id, worktree_id, role, message_type, request_id, content, timestamp, instance_id,
                cli_tool_id, archived
         FROM chat_messages ORDER BY rowid`
      )
      .all() as Array<{
      rowid: number;
      id: string;
      worktree_id: string;
      role: 'user' | 'assistant';
      message_type: MessageType | null;
      request_id: string | null;
      content: string;
      timestamp: number;
      instance_id: string | null;
      cli_tool_id: string | null;
      archived: number;
    }>
  ).map<WorldRow>((row) => ({
    key: row.id,
    worktreeId: row.worktree_id,
    role: row.role,
    messageType: row.message_type ?? 'normal',
    requestId: row.request_id,
    content: row.content,
    timestamp: row.timestamp,
    instanceId: row.instance_id ?? row.cli_tool_id ?? 'claude',
    cliToolId: row.cli_tool_id ?? 'claude',
    archived: row.archived === 1,
    rowid: row.rowid,
  }));
  const relays = (
    db
      .prepare(
        `SELECT id, from_worktree_id, from_instance_id, to_worktree_id, to_instance_id, state, bind_mode,
                send_state, hops, input_message_id, created_at
         FROM session_relays`
      )
      .all() as Array<{
      id: string;
      from_worktree_id: string;
      from_instance_id: string;
      to_worktree_id: string;
      to_instance_id: string;
      state: RelayState;
      bind_mode: RelayBindMode;
      send_state: RelaySendState | null;
      hops: number;
      input_message_id: string | null;
      created_at: number;
    }>
  ).map<WorldRelay>((relay) => ({
    key: relay.id,
    id: relay.id,
    from: { worktreeId: relay.from_worktree_id, instanceId: relay.from_instance_id },
    to: { worktreeId: relay.to_worktree_id, instanceId: relay.to_instance_id },
    state: relay.state,
    bindMode: relay.bind_mode,
    sendState: relay.send_state,
    hops: relay.hops,
    inputRow: relay.input_message_id,
    createdAt: relay.created_at,
  }));
  return { self: B, selfTool: 'codex', relays, rows };
}

// ---------------------------------------------------------------------------
// The four tables
// ---------------------------------------------------------------------------

/** Table C — one candidate, every state it can be in (k9 9-2 (a)(b)). */
const CANDIDATE_TABLE: TableSpec<{
  relayState: typeof RELAY_STATES;
  bindMode: typeof RELAY_BIND_MODES;
  sendState: typeof RELAY_SEND_STATES;
  inputRow: readonly ['present', 'archived', 'no-such-row', 'none'];
}> = {
  axes: {
    relayState: RELAY_STATES,
    bindMode: RELAY_BIND_MODES,
    sendState: RELAY_SEND_STATES,
    inputRow: ['present', 'archived', 'no-such-row', 'none'],
  },
  neutral: { relayState: 'pending', bindMode: 'bound', sendState: 'sent', inputRow: 'present' },
  exclude: [
    {
      when: (row) => row.bindMode === 'legacy' && (row.sendState !== 'sent' || row.inputRow !== 'present'),
      why:
        'a legacy relay records neither a send state nor an input row; one legacy row per ledger state stands '
        + 'for all of them, written as the most answerable bound row would be (sent, input present), so the '
        + 'bind mode is the only thing it differs in',
    },
  ],
  // No `sameAsNeutral` for `prompt` any more (o-r2 §2): each candidate carries its
  // ledger state, so pending and prompt are told apart on every open row.
};

function candidateWorld(row: TableRow<typeof CANDIDATE_TABLE.axes>): World {
  return {
    self: B,
    selfTool: 'codex',
    rows: [bRow('row0', NOW, { archived: row.inputRow === 'archived' })],
    relays: [
      worldRelay('R', {
        state: row.relayState,
        bindMode: row.bindMode,
        sendState: row.sendState,
        inputRow: row.inputRow === 'none' ? null : row.inputRow === 'no-such-row' ? 'ghost' : 'row0',
      }),
    ],
  };
}

/** Table F — the row after the request, every shape (k9 9-2 (c)). */
const FOLLOW_TABLE: TableSpec<{
  messageType: typeof MESSAGE_TYPES;
  role: readonly ['user', 'assistant'];
  session: readonly ['same', 'otherInstance', 'otherTool'];
  key: readonly ['none', 'ownReply', 'otherReply', 'ownSys', 'otherSys', 'producer'];
  echo: readonly [false, true];
  archived: readonly [false, true];
  otherInput: readonly [false, true];
  then: readonly ['none', 'echoOfFirst'];
}> = {
  axes: {
    messageType: MESSAGE_TYPES,
    role: ['user', 'assistant'],
    session: ['same', 'otherInstance', 'otherTool'],
    key: ['none', 'ownReply', 'otherReply', 'ownSys', 'otherSys', 'producer'],
    echo: [false, true],
    archived: [false, true],
    otherInput: [false, true],
    then: ['none', 'echoOfFirst'],
  },
  neutral: {
    messageType: 'normal',
    role: 'user',
    session: 'same',
    key: 'none',
    echo: false,
    archived: false,
    otherInput: false,
    then: 'none',
  },
};

const FOLLOW_KEYS: Record<(typeof FOLLOW_TABLE.axes.key)[number], string | null> = {
  none: null,
  ownReply: `relay:${RELAY_ID.own}`,
  otherReply: `relay:${RELAY_ID.other}`,
  ownSys: `relay-sys:${RELAY_ID.own}:replied`,
  otherSys: `relay-sys:${RELAY_ID.other}:replied`,
  producer: 'codex-prompt:0f0e0d0c-0b0a-4908-8706-050403020100',
};

function followWorld(row: TableRow<typeof FOLLOW_TABLE.axes>): World {
  const follow = bRow('follow', NOW + 1_000, {
    role: row.role,
    messageType: row.messageType,
    requestId: FOLLOW_KEYS[row.key],
    content: row.echo ? REQUEST_TEXT : 'something said later',
    instanceId: row.session === 'otherInstance' ? 'codex-2' : B.instanceId,
    cliToolId: row.session === 'otherTool' ? 'claude' : 'codex',
    archived: row.archived,
  });
  const rows = [bRow('row0', NOW), follow];
  if (row.then === 'echoOfFirst') rows.push(bRow('then', NOW + 2_000, { content: follow.content }));
  return {
    self: B,
    selfTool: 'codex',
    rows,
    relays: [
      worldRelay('R', {}),
      // Another open bound relay to B: its own send never settled, and its input row
      // is the follow row only on `otherInput` (else a row that does not exist).
      worldRelay('R2', {
        from: D,
        sendState: 'unknown',
        hops: 2,
        inputRow: row.otherInput ? 'follow' : 'ghost',
        createdAt: NOW - 4_000,
      }),
      // B's own relay (its reply / its system line), and somebody else's: both closed.
      worldRelay('own', {
        from: B,
        to: D,
        state: 'delivered',
        bindMode: 'legacy',
        sendState: null,
        hops: 2,
        inputRow: null,
        createdAt: NOW - 3_000,
      }),
      worldRelay('other', {
        from: C,
        state: 'delivered',
        bindMode: 'legacy',
        sendState: null,
        hops: 3,
        inputRow: null,
        createdAt: NOW - 2_000,
      }),
    ],
  };
}

/** Table S — the cap: rows READ, 500 against 501 (k9 9-2 (d)). */
const SCAN_TABLE: TableSpec<{
  read: readonly [500, 501];
  filler: readonly ['otherInstance', 'echo'];
  last: readonly ['otherInstance', 'echo', 'human'];
}> = {
  axes: { read: [500, 501], filler: ['otherInstance', 'echo'], last: ['otherInstance', 'echo', 'human'] },
  neutral: { read: 500, filler: 'otherInstance', last: 'otherInstance' },
  sameAsNeutral: [
    {
      axis: 'filler',
      value: 'echo',
      why: 'an echo is skipped like another instance\'s row; it is here to show it counts against the cap all the same',
    },
    { axis: 'last', value: 'echo', why: 'the same: an echo of the request is skipped, never a break' },
  ],
};

function scanWorld(row: TableRow<typeof SCAN_TABLE.axes>): World {
  const shape = (kind: 'otherInstance' | 'echo' | 'human', key: string, at: number): WorldRow =>
    kind === 'otherInstance'
      ? bRow(key, at, { instanceId: 'codex-2', content: `another session's row ${key}` })
      : kind === 'echo'
        ? bRow(key, at, { requestId: `codex-prompt:${key}` })
        : bRow(key, at, { content: 'a person typed this' });
  const rows = [bRow('row0', NOW)];
  for (let index = 0; index < row.read - 1; index += 1) rows.push(shape(row.filler, `f${index}`, NOW + 1 + index));
  rows.push(shape(row.last, 'last', NOW + 10_000));
  return { self: B, selfTool: 'codex', rows, relays: [worldRelay('R', {})] };
}

/** Table I — each read the observation makes, throwing (k9 9-2 (e)). */
const INJECT_TABLE: TableSpec<{
  point: readonly ['none', 'resolve', 'list', 'binding', 'row0', 'range', 'relayById'];
  follow: readonly ['none', 'otherReply'];
}> = {
  axes: {
    point: ['none', 'resolve', 'list', 'binding', 'row0', 'range', 'relayById'],
    follow: ['none', 'otherReply'],
  },
  neutral: { point: 'none', follow: 'none' },
  exclude: [
    {
      when: (row) => row.point === 'relayById' && row.follow === 'none',
      why: 'the ledger is read for a relay row only; with none after the request the injection cannot fire (T4)',
    },
  ],
};

function injectWorld(row: TableRow<typeof INJECT_TABLE.axes>): World {
  const rows = [bRow('row0', NOW)];
  if (row.follow === 'otherReply') {
    rows.push(bRow('follow', NOW + 1_000, { messageType: 'relay', requestId: `relay:${RELAY_ID.other}`, content: 'x' }));
  }
  return {
    self: B,
    selfTool: 'codex',
    rows,
    relays: [
      worldRelay('R', {}),
      // A second candidate that is read from the ledger only: it must keep its own
      // answer when R's reads throw.
      worldRelay('R3', { from: D, sendState: 'failed', hops: 2, inputRow: null, createdAt: NOW - 4_000 }),
      worldRelay('other', {
        from: C,
        state: 'delivered',
        bindMode: 'legacy',
        sendState: null,
        hops: 3,
        inputRow: null,
        createdAt: NOW - 2_000,
      }),
    ],
  };
}

const injectedOf = (point: (typeof INJECT_TABLE.axes.point)[number]): InjectPoint | null =>
  point === 'none' ? null : point;

describe('the generated tables agree with the reference implementation (#4492 §2.1, T1–T5)', () => {
  it('the open states the reference names are the ledger\'s own', () => {
    expect([...OPEN_RELAY_STATES].sort()).toEqual([...DESIGN_OPEN_STATES].sort());
  });

  it('table C: ledger state × bind mode × send state × input row', () => {
    const table = generateTable(CANDIDATE_TABLE);
    // 5 × 2 × 5 × 4 = 200, less the 19 legacy combinations per ledger state.
    expect(table).toHaveLength(200 - 5 * 19);
    expect(axesThatDoNotDistinguish(CANDIDATE_TABLE, table, (row) => reference(candidateWorld(row)))).toEqual([]);

    const answers = table.map(({ name, row }) => {
      const world = candidateWorld(row);
      const product = runWorld(world);
      expect(product, name).toEqual(reference(world));
      return product;
    });
    expect(distinctAnswers(answers)).toBeGreaterThan(1);
  });

  // Table F is compared one `it` per message type (#5060): the time limit is per `it`, and
  // one `it` over the whole table came too close to it on a loaded machine.
  const followParts = FOLLOW_TABLE.axes.messageType.map((messageType) => ({ messageType }));
  const followPart = (messageType: (typeof MESSAGE_TYPES)[number]) =>
    generateTable(FOLLOW_TABLE).filter(({ row }) => row.messageType === messageType);

  it('table F: the whole table — its row count, every axis value changes an answer, and the parts hold it all', () => {
    const table = generateTable(FOLLOW_TABLE);
    expect(table).toHaveLength(4 * 2 * 3 * 6 * 2 * 2 * 2 * 2);
    expect(axesThatDoNotDistinguish(FOLLOW_TABLE, table, (row) => reference(followWorld(row)))).toEqual([]);

    const inParts = followParts.flatMap(({ messageType }) => followPart(messageType)).map(({ name }) => name);
    expect(inParts.sort()).toEqual(table.map(({ name }) => name).sort());
  });

  it.each(followParts)('table F: the row after the request — type × role × session × key × echo × archived × other input × its echo (messageType=$messageType)', ({ messageType }) => {
    const part = followPart(messageType);
    expect(part).toHaveLength(2 * 3 * 6 * 2 * 2 * 2 * 2);

    const answers = part.map(({ name, row }) => {
      const world = followWorld(row);
      const product = runWorld(world);
      expect(product, name).toEqual(reference(world));
      return product;
    });
    expect(distinctAnswers(answers)).toBeGreaterThan(1);
  });

  it('table S: the cap counts rows READ — 500 against 501, whatever they were', () => {
    const table = generateTable(SCAN_TABLE);
    expect(table).toHaveLength(2 * 2 * 3);
    expect(axesThatDoNotDistinguish(SCAN_TABLE, table, (row) => reference(scanWorld(row)))).toEqual([]);

    const answers = table.map(({ name, row }) => {
      const world = scanWorld(row);
      const product = runWorld(world);
      expect(product, name).toEqual(reference(world));
      return product;
    });
    expect(distinctAnswers(answers)).toBeGreaterThan(1);
  });

  it('table I: every read the observation makes, throwing — reached, failed open, and logged by nobody', () => {
    const table = generateTable(INJECT_TABLE);
    expect(table).toHaveLength(7 * 2 - 1);
    expect(
      axesThatDoNotDistinguish(INJECT_TABLE, table, (row) => reference(injectWorld(row), injectedOf(row.point)))
    ).toEqual([]);

    const answers = table.map(({ name, row }) => {
      const world = injectWorld(row);
      const point = injectedOf(row.point);
      const product = runWorld(world, point);
      expect(product, name).toEqual(reference(world, point));
      // T4: the injected read was made by the observation in this very row.
      if (point !== null) expect(inject.calls[point], `${name}: ${point} was read`).toBeGreaterThanOrEqual(1);
      if (point !== null) expect(product.parentHops, name).toBeNull();
      // Review a P2-1: the lookup itself warns about nothing — not even a resolve.
      expect(logs.entries.filter((entry) => entry.level === 'warn'), name).toEqual([]);
      return product;
    });
    expect(distinctAnswers(answers)).toBeGreaterThan(1);
  });
});

describe('the table machinery catches a table that proves nothing (positive controls)', () => {
  const spec: TableSpec<{ a: readonly [0, 1]; b: readonly ['x', 'y'] }> = {
    axes: { a: [0, 1], b: ['x', 'y'] },
    neutral: { a: 0, b: 'x' },
  };

  it('T3: an axis the answer ignores is named', () => {
    const table = generateTable(spec);
    expect(axesThatDoNotDistinguish(spec, table, (row) => row.a)).toEqual(['b=y: never changes an answer']);
    expect(axesThatDoNotDistinguish(spec, table, (row) => `${row.a}${row.b}`)).toEqual([]);
  });

  it('T3: a value declared alike that is not alike is named', () => {
    const declared = { ...spec, sameAsNeutral: [{ axis: 'b' as const, value: 'y' as const, why: 'test' }] };
    expect(axesThatDoNotDistinguish(declared, generateTable(declared), (row) => `${row.a}${row.b}`)).toEqual([
      'b=y: declared same as neutral, but differs',
    ]);
  });

  it('T1: an exclusion with no reason, or that excludes nothing, is refused; the count is the product less it', () => {
    expect(() => generateTable({ ...spec, exclude: [{ when: () => true, why: ' ' }] })).toThrow('without a reason');
    expect(() => generateTable({ ...spec, exclude: [{ when: () => false, why: 'never' }] })).toThrow('excludes nothing');
    expect(generateTable({ ...spec, exclude: [{ when: (row) => row.a === 1 && row.b === 'y', why: 'one' }] })).toHaveLength(3);
  });

  it('T5: a table whose answers are all the same is caught', () => {
    expect(distinctAnswers([{ a: 1 }, { a: 1 }])).toBe(1);
    expect(distinctAnswers([{ a: 1 }, { a: 2 }])).toBe(2);
  });
});

describe('the rows review b found unbound (#4492, opus brief §3)', () => {
  it('D7: created first but bound to the LATER row — the rowid decides, not the ledger\'s order (P1-3)', () => {
    // Both rows are written FIRST; then the relay created first is bound to the
    // second (larger) row and the one created second to the first. The second
    // request is another instance's row, so neither breaks the other's scan
    // (`openInputIds` still holds it) and both stay answering.
    const earlierRow = requestRow({ content: 'the first-written request' });
    const laterRow = requestRow({ content: 'the second-written request', instanceId: 'codex-2' });
    const createdFirst = boundRelay(A, B, { hops: 2, inputMessageId: laterRow, now: NOW - 5_000 });
    const createdSecond = boundRelay(A, B, { hops: 1, inputMessageId: earlierRow, now: NOW - 4_000 });

    const found = findRequestParent(db, B);

    // The ledger lists createdFirst first; its request row is the larger rowid.
    expect(found.results.map((candidate) => candidate.relayId)).toEqual([createdFirst.id, createdSecond.id]);
    expect(stateOf(found.results, createdFirst.id)).toEqual({ state: 'answering', reason: null });
    expect(stateOf(found.results, createdSecond.id)).toEqual({ state: 'answering', reason: null });
    expect(found.results[0].requestRowId).toBeGreaterThan(found.results[1].requestRowId ?? Infinity);
    // Not the last in the ledger (MM), not the smallest rowid (N7): the largest.
    expect(found.parentRelayId).toBe(createdFirst.id);
    expect(found.parentHops).toBe(2);
    const world = worldFromDb();
    expect(productAnswer(found, world)).toEqual(reference(world));
  });

  it('D10: both sides found a parent, with different depths — the larger, either way round (P1-1)', () => {
    for (const [requesterHops, receiverHops] of [
      [1, 2],
      [2, 1],
    ] as const) {
      resetData();
      // The requester side: a relay row delivered into B (C → B), newest-but-one,
      // and the request row right after it carrying the same words — an echo of
      // that relay row, so `findParentRelayHops` still names it.
      const intoB = createRelay(db, { from: C, to: B, hops: requesterHops, expiresAt: NOW + DAY_MS, now: NOW - 9_000 });
      markRelayDelivered(db, intoB.id, relayRequestId(intoB.id), NOW - 600);
      createMessage(db, {
        worktreeId: B.worktreeId,
        role: 'user',
        content: REQUEST_TEXT,
        messageType: 'relay',
        timestamp: new Date(NOW - 500),
        requestId: relayRequestId(intoB.id),
        cliToolId: 'codex',
        instanceId: 'codex',
      });
      // The receiving side: the same words are the request row of A → B.
      const request = requestRow({ content: REQUEST_TEXT, at: NOW });
      const relay = boundRelay(A, B, { hops: receiverHops, inputMessageId: request });

      const both = computeParentHops(db, B);
      expect(both.requesterSide, `${requesterHops}/${receiverHops}`).toBe(requesterHops);
      expect(both.requestParent.parentHops).toBe(receiverHops);
      expect(both.requestParent.parentRelayId).toBe(relay.id);
      expect(both.parentHops).toBe(Math.max(requesterHops, receiverHops));

      // And the line says the same: `requesterSide`, and the depth the max would write.
      logs.entries.length = 0;
      const opened = openRelay(db, { from: B, to: D, allowRelayChain: true, now: NOW + 1_000 });
      expect(opened.ok).toBe(true);
      if (!opened.ok) continue;
      expect(opened.relay.hops).toBe(requesterHops + 1);
      const line = requestParentLog();
      expect(line.requesterSide).toBe(requesterHops);
      expect(line.current).toEqual({ code: null, hops: requesterHops + 1 });
      expect(line.withRequestParent).toEqual({
        code: null,
        hops: Math.max(requesterHops, receiverHops) + 1,
        reason: null,
      });
    }
  });

  it('the observation takes the requester side the judgment read, not a null in its place (MD)', () => {
    // Only the requester side has a parent: the line's would-be depth is that one's.
    deliveredRow(C, 2, { at: NOW + 100 });

    const judgment = judgeRelayCreation(db, { from: B, to: D, allowRelayChain: true, now: NOW + 1_000 });

    expect(judgment.ok).toBe(true);
    if (!judgment.ok) return;
    expect(judgment.observation.computation.requesterSide).toBe(2);
    expect(judgment.observation.computation.parentHops).toBe(2);
    expect(judgment.observation.current).toEqual({ code: null, hops: 3 });
    expect(judgment.observation.withRequestParent).toEqual({ code: null, hops: 3, reason: null });
  });

  it('the would-be judgment keeps the rounds the judgment counted (ME)', () => {
    // The round-trip ceiling refuses now; with the receiving-side parent and the
    // flag, it still refuses for the same reason — the rounds are an input of both.
    boundRelay(A, B, { hops: 1, inputMessageId: requestRow() });
    for (let index = 0; index < MAX_RELAY_ROUNDS; index += 1) {
      const relay = createRelay(db, { from: B, to: C, hops: 1, expiresAt: NOW + DAY_MS, now: NOW - 60_000 });
      markRelayDelivered(db, relay.id, relayRequestId(relay.id), NOW - 1_000);
    }

    const result = openRelay(db, { from: B, to: D, allowRelayChain: true, now: NOW + 1_000 });

    expect(result.ok).toBe(false);
    const line = requestParentLog();
    expect(line.current).toEqual({ code: 'RELAY_HOPS_EXCEEDED', hops: null });
    expect(line.withRequestParent).toEqual({ code: 'RELAY_HOPS_EXCEEDED', hops: null, reason: 'rounds' });
    expect(line.parentRelayId).not.toBeNull();
  });

  it('the would-be judgment counts the same open relays the judgment did (one read, review a P3)', () => {
    // B → C is already open: the present rules refuse the second for the duplicate
    // direction. With the receiving-side parent and the flag the observation refuses
    // it for the same reason — `openBetween` is an input of both, read once.
    boundRelay(A, B, { hops: 1, inputMessageId: requestRow() });
    const first = openRelay(db, { from: B, to: C, allowRelayChain: true, now: NOW + 1_000 });
    expect(first.ok).toBe(true);
    logs.entries.length = 0;

    const again = openRelay(db, { from: B, to: C, allowRelayChain: true, now: NOW + 2_000 });

    expect(again.ok).toBe(false);
    const line = requestParentLog();
    expect(line.current).toEqual({ code: 'RELAY_DUPLICATE_PENDING', hops: null });
    expect(line.withRequestParent).toEqual({ code: 'RELAY_DUPLICATE_PENDING', hops: null, reason: null });
    expect(line.parentRelayId).not.toBeNull();
  });

  it('a session whose tool cannot be resolved is not read as claude: the answer is error (review a P2-1)', () => {
    // B is codex and has moved on (a person typed). Read as claude, none of its
    // rows would be counted and the stale request would read as `answering`.
    const relay = boundRelay(A, B, { inputMessageId: requestRow() });
    rowAfter(NOW + 10_000, { content: 'never mind' });
    inject.point = 'resolve';

    const found = findRequestParent(db, B);

    expect(inject.calls.resolve).toBe(1);
    expect(found.parentHops).toBeNull();
    expect(found.error).toBe('Error@resolve');
    expect(found.results).toEqual([expect.objectContaining({ relayId: '', state: 'indeterminate', reason: 'error' })]);
    expect(found.results.some((candidate) => candidate.relayId === relay.id)).toBe(false);
    expect(logs.entries).toEqual([]);
  });

  it('a system line about somebody else\'s relay is not B\'s notice: it ends the scan (PM 11-29)', () => {
    const relay = boundRelay(A, B, { inputMessageId: requestRow() });
    const someoneElses = createRelay(db, { from: C, to: B, hops: 1, expiresAt: NOW + DAY_MS, now: NOW - 9_000 });
    cancelRelay(db, someoneElses.id, NOW - 8_000);
    rowAfter(NOW + 1_000, {
      messageType: 'relay',
      content: 'a line about C\'s relay',
      requestId: `relay-sys:${someoneElses.id}:requested`,
    });

    const found = findRequestParent(db, B);

    expect(stateOf(found.results, relay.id)).toEqual({ state: 'broken', reason: 'other_relay' });
    // B's own relay's system line, by contrast, is an anchor.
    resetData();
    const again = boundRelay(A, B, { inputMessageId: requestRow() });
    const own = createRelay(db, { from: B, to: D, hops: 2, expiresAt: NOW + DAY_MS, now: NOW - 9_000 });
    rowAfter(NOW + 1_000, { messageType: 'relay', content: 'a line', requestId: `relay-sys:${own.id}:requested` });
    expect(stateOf(findRequestParent(db, B).results, again.id)).toEqual({ state: 'answering', reason: null });
  });

  it('a sent relay that recorded no input row is indeterminate for its send state, `sent` (PM 11-29)', () => {
    const relay = boundRelay(A, B, { sendState: 'sent' });

    const found = findRequestParent(db, B);

    expect(stateOf(found.results, relay.id)).toEqual({ state: 'indeterminate', reason: 'sent' });
    expect(found.parentHops).toBeNull();
  });
});

describe('the cap, the first error and the order of the existing warnings (#4492, o-r1)', () => {
  it('the cap is looked at before the scan: a throw the scan would have hit does not happen (o-r1 §1-4)', () => {
    // 501 rows after the request, one of them a relay row of somebody else's relay
    // (its read is the one made to throw). The cap answers first; the read is never made.
    const over: World = scanWorld({ read: 501, filler: 'otherInstance', last: 'otherInstance' });
    over.rows.splice(200, 0, bRow('relay-row', NOW + 150, { messageType: 'relay', requestId: `relay:${RELAY_ID.other}` }));
    over.rows.pop();
    over.relays.push(
      worldRelay('other', { from: C, state: 'delivered', bindMode: 'legacy', sendState: null, inputRow: null, hops: 3 })
    );
    const product = runWorld(over, 'relayById');
    expect(product).toEqual(reference(over, 'relayById'));
    expect(product.results[0]).toMatchObject({ state: 'indeterminate', reason: 'scan_limit' });
    expect(product.error).toBeNull();
    // Not reached, deliberately: this row pins the order, so the injection's silence IS the claim.
    expect(inject.calls.relayById).toBe(0);

    // The control, one row fewer: the same relay row is read, and the throw is reached (T4).
    const under: World = { ...over, rows: over.rows.slice(0, -1) };
    const read = runWorld(under, 'relayById');
    expect(read).toEqual(reference(under, 'relayById'));
    expect(inject.calls.relayById).toBeGreaterThanOrEqual(1);
    expect(read.results[0]).toMatchObject({ state: 'indeterminate', reason: 'error' });
  });

  it('two candidates failing: the error names the first one (o-r1 §1-5)', () => {
    const world: World = {
      self: B,
      selfTool: 'codex',
      rows: [bRow('row0', NOW), bRow('row1', NOW + 1, { instanceId: 'codex-2' })],
      relays: [
        worldRelay('R', { createdAt: NOW - 5_000 }),
        worldRelay('R2', { from: D, inputRow: 'row1', hops: 2, createdAt: NOW - 4_000 }),
      ],
    };
    const product = runWorld(world, 'range');
    expect(inject.calls.range).toBe(2);
    expect(product).toEqual(reference(world, 'range'));
    expect(product.results.map((candidate) => candidate.reason)).toEqual(['error', 'error']);
    expect(product.error).toBe('Error@candidate:R');
  });

  it('the open relays are counted before the ends\' tools are read: a count that throws leaves no tool warning (o-r2 §4)', () => {
    // develop reads the parent, then the open relays, then the tools. A count that
    // throws ends the judgment there: the parent lookup has warned, no tool has.
    boundRelay(A, B, { inputMessageId: requestRow() });
    inject.resolveEverywhere = true;
    inject.countOpenThrows = true;

    expect(() => openRelay(db, { from: B, to: C, now: NOW + 1_000 })).toThrow('open relay count injected');

    expect(logs.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.action)).toEqual([
      'relay-session-resolve-failed',
    ]);
  });

  it('the existing warnings come in develop\'s order: parent lookup, then the ends\' tools (o-r1 §2-1)', () => {
    // Every resolve throws — the judgment's own as well — so each existing reader warns.
    boundRelay(A, B, { inputMessageId: requestRow() });
    inject.resolveEverywhere = true;

    openRelay(db, { from: B, to: C, now: NOW + 1_000 });

    expect(logs.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.action)).toEqual([
      // findParentRelayHops → resolveRelaySession (the observation's own strict read adds none)
      'relay-session-resolve-failed',
      // rule 0: the from end, and the to end twice (#4496)
      'relay-endpoint-tool-unreadable',
      'relay-endpoint-tool-unreadable',
      'relay-endpoint-tool-unreadable',
    ]);
    expect(requestParentLog().error).toBe('Error@resolve');
  });
});

describe('the line carries the candidates as the lookup answered them (#4492, o-r2 §1)', () => {
  it('D1: `results` on the line is findRequestParent\'s, field for field, and the reference\'s', () => {
    const request = requestRow();
    boundRelay(A, B, { hops: 1, inputMessageId: request });
    // A second, unsettled candidate, so more than one shape is on the line.
    boundRelay(D, B, { hops: 2, sendState: 'unknown', now: NOW - 500 });

    const result = openRelay(db, { from: B, to: C, now: NOW + 1_000 });

    expect(result.ok).toBe(true);
    const line = requestParentLog();
    const found = findRequestParent(db, B);
    expect(line.results).toEqual(found.results);
    expect(line.candidateCount).toBe(2);
    // And against the reference, read back as data (the B→C relay is not to B).
    const world = worldFromDb();
    expect(productAnswer({ ...found, results: line.results as typeof found.results }, world)).toEqual(
      reference(world)
    );
  });
});

describe('I8 with every read of the observation throwing, one at a time (#4492, opus brief §3-4)', () => {
  type Variant = 'observing' | 'noParent' | InjectPoint | 'log';

  /** A→B answering, with B's own relay's reply after the request — so the ledger read is reached. */
  function seed(refused: boolean): { relayId: string } {
    resetData();
    const relay = boundRelay(A, B, { hops: 1, inputMessageId: requestRow() });
    const own = createRelay(db, { from: B, to: D, hops: 1, expiresAt: NOW + DAY_MS, now: NOW - 3_000 });
    markRelayDelivered(db, own.id, relayRequestId(own.id), NOW + 500);
    rowAfter(NOW + 600, { messageType: 'relay', content: '[from Gemini / wt-d] done', requestId: relayRequestId(own.id) });
    if (refused) {
      for (let index = 0; index < MAX_RELAY_ROUNDS; index += 1) {
        const round = createRelay(db, { from: B, to: C, hops: 1, expiresAt: NOW + DAY_MS, now: NOW - 60_000 });
        markRelayDelivered(db, round.id, relayRequestId(round.id), NOW - 1_000);
      }
    }
    return { relayId: relay.id };
  }

  function run(refused: boolean, allowRelayChain: boolean, variant: Variant) {
    const { relayId } = seed(refused);
    if (variant === 'noParent') inject.listReturnsEmpty = true;
    else if (variant === 'log') inject.requestParentLogThrows = true;
    else if (variant !== 'observing') inject.point = variant;

    const result = openRelay(db, { from: B, to: C, allowRelayChain, now: NOW + 1_000 });
    const calls = { ...inject.calls };
    clearInjections();

    const systemLines = (
      db
        .prepare(`SELECT content, request_id FROM chat_messages WHERE request_id LIKE 'relay-sys:%' ORDER BY content`)
        .all() as Array<{ content: string; request_id: string }>
    ).map((row) => anonymize(`${row.request_id}|${row.content}`));
    return {
      relayId,
      calls,
      answer: answerOf(result),
      data: anonymize(dataSnapshot()),
      systemLines,
      line: requestParentLog(),
      warns: logs.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.action),
      infos: logs.entries.filter((entry) => entry.level === 'info').map((entry) => entry.action),
    };
  }

  const expectedError = (point: InjectPoint, relayId: string): string =>
    point === 'resolve' ? 'Error@resolve' : point === 'list' || point === 'binding' ? 'Error@list' : `Error@candidate:${relayId}`;

  it.each<[string, boolean, boolean]>([
    ['an allowed creation', false, false],
    ['an allowed creation with the flag', false, true],
    ['a creation the present rules refuse', true, false],
  ])('%s: the same answer, rows, lines and log levels whichever read throws', (label, refused, allow) => {
    const observing = run(refused, allow, 'observing');
    // The scenario really is one the observation reads a parent in.
    expect(observing.line.parentRelayId, label).toBe(observing.relayId);
    expect(observing.line.error).toBeNull();
    expect(observing.warns).toEqual([]);
    expect(observing.systemLines).toHaveLength(refused ? 0 : 1);

    expect(observing.line.enforced, label).toBe(false);
    expect(observing.line.candidateCount, label).toBe(1);
    for (const variant of ['noParent', 'resolve', 'list', 'binding', 'row0', 'range', 'relayById', 'log'] as const) {
      const other = run(refused, allow, variant);
      const what = `${label}: ${variant}`;
      // o-r1 §1-2: PR1 says on every line that it judged nothing.
      expect(other.line.enforced, what).toBe(false);
      expect(other.answer, what).toEqual(observing.answer);
      expect(other.data, what).toBe(observing.data);
      expect(other.systemLines, what).toEqual(observing.systemLines);
      expect(other.infos, what).toEqual(observing.infos);
      expect(other.warns, what).toEqual(variant === 'log' ? ['relay-request-parent-log-failed'] : []);
      // The line still says what the present rules did, and names no parent.
      expect(other.line.current, what).toEqual(observing.line.current);
      if (variant === 'noParent') {
        // N0 (o-r1 §0): the control's positive control — it really read no parent,
        // and the judgment it would have given differs from the observing run's.
        expect(other.line.parentRelayId, what).toBeNull();
        expect(other.line.withRequestParent, what).not.toEqual(observing.line.withRequestParent);
        if (!allow) {
          expect((observing.line.withRequestParent as { code: unknown }).code, what).toBe('RELAY_CHAIN_BLOCKED');
          expect((other.line.withRequestParent as { code: unknown }).code, what).toBe(
            (observing.line.current as { code: unknown }).code
          );
        }
        continue;
      }
      if (variant === 'log') continue;
      // T4: this read was made by the observation, and its failure is on the line (MF).
      expect(other.calls[variant], what).toBeGreaterThanOrEqual(1);
      expect(other.line.error, what).toBe(expectedError(variant, other.relayId));
      // A setup failure is one synthetic candidate, and the count says so (o-r1 §1-2).
      if (variant === 'resolve' || variant === 'list' || variant === 'binding') {
        expect(other.line.candidateCount, what).toBe(1);
        expect(other.line.results, what).toEqual([expect.objectContaining({ relayId: '', reason: 'error' })]);
      }
      expect(other.line.parentRelayId, what).toBeNull();
      expect((other.line.withRequestParent as { code: unknown }).code, what).toBe(
        (observing.line.current as { code: unknown }).code
      );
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
