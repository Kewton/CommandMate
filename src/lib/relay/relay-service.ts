/**
 * Opening and withdrawing a relay (Issue #2377).
 *
 * The write half of the ledger's public surface: `POST /api/relays` and
 * `POST /api/relays/:id/cancel` are thin wrappers around the two functions
 * here, and `commandmate send --reply-to` reaches them through those routes.
 * The delivery half — what happens when B finishes — is `relay-delivery`.
 *
 * ## Why the loop guard is read here and not in the CLI
 *
 * "Was the last thing this session was told a relayed message?" is a question
 * about `chat_messages`, and the CLI has no database. Asking the server also
 * makes the answer the same one the delivery path will use, which matters:
 * the guard and the thing it guards must not have two ideas about which relay
 * is in play.
 *
 * @module lib/relay/relay-service
 */

import { liveWorktreeSql } from '@/lib/db/migrations/worktree-archive';
import type Database from 'better-sqlite3';
import {
  countOpenRelaysBetween,
  createRelay,
  cancelRelay as cancelRelayRow,
  getRelayBinding,
  getRelayById,
  getSessionRelaySummary,
  listOpenRelaysTo,
  resolveRelayDeliveryHold,
  type ResolveRelayDeliveryHoldResult,
} from '@/lib/db/relay-db';
import {
  getActiveMessageWithRowId,
  getMessages,
  getMessagesAfterRowId,
  parseRelayRequestId,
  RELAY_SYSTEM_REQUEST_ID_PREFIX,
  relayRequestId,
} from '@/lib/db/chat-db';
import { normalizeUserTurnContent } from '@/lib/history/user-turn-recorder';
import type { ChatMessage } from '@/types/models';
import {
  isOpenRelayState,
  type RelayEndpoint,
  type RelayHoldAction,
  type RelaySendState,
  type SessionRelay,
  type SessionRelaySummary,
} from '@/lib/relay/types';
import {
  decideRelayCreation,
  isRelayRefusal,
  isSameEndpoint,
  RELAY_ROUNDS_WINDOW_MS,
  resolveRelayTtlMs,
  type RelayCreationVerdict,
  type RelayEndpointTools,
  type RelayRefusal,
} from '@/lib/relay/relay-policy';
import { isRelayDeliveryClaimed } from '@/lib/relay/relay-delivery-claims';
import {
  relayWorktreeExists,
  resolveRelayEndpointTool,
  resolveRelaySession,
} from '@/lib/relay/relay-session-ref';
import { resolveSessionTarget } from '@/lib/session/resolve-session-target';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { writeRelaySystemLine } from '@/lib/relay/relay-system-line';
import { readUsageDeclaration } from '@/lib/tool-policy/declaration';
import { createLogger } from '@/lib/logger';

const logger = createLogger('relay-service');

/** What {@link openRelay} is asked for. */
export interface OpenRelayInput {
  /** The session that asked, and is owed the answer. */
  from: RelayEndpoint;
  /** The session that was asked. */
  to: RelayEndpoint;
  /** Whether the caller passed `--allow-relay-chain`. */
  allowRelayChain?: boolean;
  /** Requested lifetime in ms; clamped by {@link resolveRelayTtlMs}. */
  ttlMs?: number;
  /** Epoch ms; injectable so a suite does not race the wall clock. */
  now?: number;
  /**
   * Issue #3957: the caller will pass the relay id to the send that asks the
   * question (`bind: true`), and the relay is answered from that send only.
   */
  bind?: boolean;
  /**
   * Issue #4496: the tool the send asked the `to` end for (`send --agent`). An ad-hoc
   * id (not on the roster, not a tool name) is judged by it for rule 0 instead of the
   * worktree's default; a roster row and a tool-named id still decide by themselves.
   */
  toCliToolId?: CLIToolType;
  /**
   * Issue #4492 PR1: who opened the relay, when the caller knows it. The CLI sends
   * it on `--reply-to self` only, built from the `from` it resolved itself (the
   * `isSelf` marker in `relays.ts`), so from the CLI it is always `from` — "this
   * relay's `from` was the command's own session" (docs/design/relay-depth-4492.md
   * §5). The server only writes it to the `relay-request-parent` line: it is never
   * judged, stored, answered or compared with anything. A value a caller made up is
   * not verified: this is a note in a log, not an authorization.
   */
  openedBy?: RelayEndpoint;
}

/** A refusal that names which endpoint was not found. */
export interface RelayEndpointMissing {
  code: 'RELAY_WORKTREE_NOT_FOUND';
  message: string;
  worktreeId: string;
}

/** Everything {@link openRelay} can answer. */
export type OpenRelayResult =
  | { ok: true; relay: SessionRelay }
  | { ok: false; refusal: RelayRefusal | RelayEndpointMissing };

/**
 * How many of the requesting session's recent turns the parent lookup reads.
 *
 * Bounded in **user turns** rather than rows — `limitUnit: 'pairs'` — because a
 * single codex turn can emit dozens of assistant rows, and a row-counted window
 * would slide the user rows this lookup is entirely about out of range. Five is
 * far above the one echo a delivery actually produces (see
 * {@link isEchoOfRelayRow}) and small enough that an unrelated relay from
 * further back in the transcript can never be mistaken for the parent.
 */
const PARENT_RELAY_LOOKBACK_TURNS = 5;

/**
 * Whether `candidate` is a transcript reader's second copy of `relayRow`.
 *
 * Issue #2387. A delivery writes ONE `relay` user row, and then the agent's own
 * transcript reader writes the same prompt a second time — measured at 662ms
 * later — as an ordinary `normal` row keyed `<tool>-prompt:<id>`. The
 * de-duplication in `recordUserTurn` cannot suppress it: that path only claims
 * rows with **no** `request_id`, and a relay row carries `relay:<id>` precisely
 * so the ledger can be read back from it. Same worktree, same tool, same
 * instance, same body — the timestamp and the body are the whole signature.
 *
 * Compared through `normalizeUserTurnContent` because that is the function the
 * duplicating writer itself put the text through, so "the same body" means here
 * exactly what it meant there. A candidate that fails the comparison is a
 * genuinely different message and ends the chain, which is what keeps a human
 * taking the session over from being read as a relay still in flight.
 */
function isEchoOfRelayRow(candidate: ChatMessage, relayRow: ChatMessage): boolean {
  if (candidate.timestamp.getTime() < relayRow.timestamp.getTime()) return false;
  return (
    normalizeUserTurnContent(candidate.content) === normalizeUserTurnContent(relayRow.content)
  );
}

/**
 * The depth of the relay whose delivery this session is currently answering.
 *
 * Read from the newest USER rows of the requesting session: if the newest one
 * that is not a duplicate of a delivery, nor the reply to one of this session's
 * own relays, is the row a relay delivered (`request_id` = `relay:<id>`), then
 * whatever the session is doing now was set in motion by a relay, and a new
 * relay opened from here is a chain. An assistant row in between does not clear
 * it — the session replying is exactly the case the guard is about.
 *
 * ## Why this reads a window and not the single newest row
 *
 * Issue #2387: it used to ask `getLastUserMessageForInstance` for the one newest
 * user row and require *that* row to be a relay. The transcript reader's echo
 * (see {@link isEchoOfRelayRow}) becomes the newest row 662ms after every
 * delivery, so from then on the parent was invisible and every chained relay was
 * recorded at `hops = 1`. Both halves of #2377's guard went with it: the depth
 * ceiling never counted past one, and the default refusal only fired inside that
 * sub-second window — a chain blocked or permitted by how fast the operator was.
 *
 * So the window is scanned newest-first for the relay row, and every user row
 * NEWER than it must be an echo of it. Skipping unconditionally would be the
 * cheaper fix and the wrong one: an ordinary message typed after the delivery is
 * the operator taking the session over, and #2377 decided that ends the chain.
 *
 * ## Why the reply to this session's own relay is stepped over
 *
 * Issue #4420: `relay-delivery` writes a relay row into the REQUESTER's history
 * only, and the one keyed `relay:<id>` is the reply. Taking it for a parent made
 * "ask → read the reply → ask again" a chain on the second ask. A reply is the
 * answer to this session's question, not a request to it, so a relay row whose
 * relay this session opened (`relay.from`, worktree and instance id as the
 * ledger holds them) is stepped over together with its echoes, and the scan
 * goes on to what is behind it. The window stays the five turns it was: replies
 * and their echoes count against it, so a parent behind more of them than that
 * is not seen (the fail-open direction this lookup already had; known limit Q-4
 * of docs/design/relay-rounds-window-4420.md). The pace of such round trips is
 * capped elsewhere, from the ledger ({@link countRecentReplyRounds}).
 *
 * Each ordinary row is compared with the relay row right behind it only (the
 * next older one): an echo is never older than its own row, and a row that is
 * not an echo of that one is somebody typing.
 *
 * `getMessages` — already the reader `relay-delivery` uses for the other side of
 * the ledger — rather than a new query, so the two halves of the guard keep
 * reading `chat_messages` through one filter, `matchResolvedInstance` included.
 *
 * Null when the session was not asked by a relay, when the relay it names has
 * since been deleted, or when the ledger cannot be read: the fail-open direction
 * is "this is not a chain", because the alternative is refusing an ordinary
 * first delegation because a lookup failed.
 */
export function findParentRelayHops(
  db: Database.Database,
  from: RelayEndpoint
): number | null {
  try {
    const resolved = resolveRelaySession(db, from);
    // `getMessages` answers newest-first, and bounds by turns, so the user rows
    // survive however many assistant rows the turn in front of them emitted.
    const recentUserRows = getMessages(db, from.worktreeId, {
      limit: PARENT_RELAY_LOOKBACK_TURNS,
      limitUnit: 'pairs',
      cliToolId: resolved.cliToolId,
      instanceId: from.instanceId,
      matchResolvedInstance: true,
    }).filter((message) => message.role === 'user');

    // Ordinary rows newer than the next relay row: each must be its echo.
    let newer: ChatMessage[] = [];
    for (const row of recentUserRows) {
      if (row.messageType !== 'relay') {
        newer.push(row);
        continue;
      }
      if (newer.some((candidate) => !isEchoOfRelayRow(candidate, row))) return null;
      newer = [];

      // Stop at the first relay row that is not this session's own reply,
      // rather than searching on past it: a row that names a relay the ledger
      // no longer holds, or a notice with no key, is still the thing this
      // session was last told, and answering "no parent" for it is the
      // documented fail-open. Searching on would reach behind it for an older,
      // unrelated relay and report that one's depth instead.
      const relayId = parseRelayRequestId(row.requestId);
      if (!relayId) return null;
      const relay = getRelayById(db, relayId);
      // Issue #4420: the answer to this session's own question — step over it.
      if (relay && isSameEndpoint(relay.from, from)) continue;
      return relay?.hops ?? null;
    }
    return null;
  } catch (error) {
    logger.warn('relay-parent-lookup-failed', {
      worktreeId: from.worktreeId,
      instanceId: from.instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Issue #4492: the parent on the RECEIVING side (observed, not judged)
// ---------------------------------------------------------------------------

/**
 * How many rows one candidate's scan reads (Issue #4492, design §2.4).
 *
 * A cap on rows READ, not on rows of the asking session: in a worktree several
 * sessions share, another instance's turn can pour hundreds of rows into the
 * window, and a cap counted in the session's own rows would read an unbounded
 * number of them. Five hundred is far above a turn's worth of rows after a
 * request (a delivery, its echo, the reply B wrote, its echo) and small enough
 * that the read stays one index range.
 *
 * The scan asks for one more than this so "exactly the cap" and "more than the
 * cap" are different answers: a scan that stopped with rows left over is
 * `indeterminate` and never `answering`, because the row that would have broken
 * it may be the next one.
 */
export const RELAY_PARENT_SCAN_LIMIT = 500;

/** Why one candidate could not be answered (Issue #4492, design §2.2). */
export type RequestParentIndeterminateReason =
  /**
   * The relay's own `send_state` (design §2.1: `reason = R.send_state`): `awaiting`,
   * `input_started`, `failed`, `unknown` — and `sent` for a send that settled
   * without recording its input row, which is the same "nothing to start from".
   */
  | RelaySendState
  /** `input_message_id` names no active row (deleted, archived, or never written). */
  | 'input_row_missing'
  /** The scan hit {@link RELAY_PARENT_SCAN_LIMIT} with rows left over. */
  | 'scan_limit'
  /** A read threw. */
  | 'error';

/** Why one candidate was ruled out (Issue #4492, design §2.1). */
export type RequestParentBrokenReason =
  /** A row of the asking session this session did not write: a person, a tick, another send. */
  | 'ordinary_row'
  /** A relay into this session that is not its own relay's reply or notice. */
  | 'other_relay'
  /** Another open relay's request arrived after this one. */
  | 'other_input';

/**
 * What one row was, without its words (Issue #4492, §4.3; opus P3-B6).
 *
 * The body is never kept: three tokens are enough for a reader to tell a flow
 * tick from a relay-less send from an agent's own background notice, and keeping
 * the words would put a transcript into the server's log.
 */
export interface RequestParentBrokenBy {
  messageType: string;
  /**
   * The first {@link REQUEST_ID_PREFIX_MAX_CHARS} characters of the row's
   * `request_id`, or null when it had none — a length, not "up to the first `:`".
   */
  requestIdPrefix: string | null;
  /** `from` for `[from …]`, `task-notification` for `<task-notification>`, else `other`. */
  headKind: 'from' | 'task-notification' | 'other';
}

/** One candidate relay, and what the scan found (Issue #4492). */
export interface RequestParentCandidate {
  relayId: string;
  /** The ledger's own state: `pending` or `prompt` (`unknown` on the setup-error row). */
  relayState: string;
  /** What the scan found: answering, broken (with what broke it), or indeterminate (with why). */
  state: 'answering' | 'broken' | 'indeterminate';
  sendState: string | null;
  bindMode: string;
  hops: number;
  reason: RequestParentIndeterminateReason | RequestParentBrokenReason | null;
  /** The request row's rowid, once read. */
  requestRowId: number | null;
  /** Set on `broken`. */
  brokenBy?: RequestParentBrokenBy;
}

/** What {@link findRequestParent} answers (Issue #4492). */
export interface RequestParentObservation {
  /** The parent's `hops`, or null when nothing is being answered. */
  parentHops: number | null;
  parentRelayId: string | null;
  /**
   * Every candidate — every open `bound` relay to the session — in the order the
   * ledger lists them. A legacy relay is not a candidate (design §2.1) and is not
   * listed. On a setup failure, one synthetic `indeterminate('error')` row.
   */
  results: RequestParentCandidate[];
  /** The first read's error token (`<Name>@<where>`), when one threw. */
  error: string | null;
}

/**
 * How much of a row's `request_id` the observation keeps (Issue #4492, review a
 * P3-5): the first 32 characters. Enough to name the producer's namespace; a
 * `relay:<uuid>` key keeps 26 of its id's 36 characters, never the whole key.
 */
const REQUEST_ID_PREFIX_MAX_CHARS = 32;

/**
 * The three-token description of a row (Issue #4492): never its body.
 *
 * `requestIdPrefix` is cut at {@link REQUEST_ID_PREFIX_MAX_CHARS} rather than at
 * its first `:`: a producer's namespace can contain a colon of its own, and a
 * prefix that ran to the end of a long key would put most of a key into the log
 * (review a P3-5). Thirty-two characters is longer than every producer's
 * namespace the server writes.
 *
 * @param message - The row that ended the scan
 */
function describeRow(message: ChatMessage): RequestParentBrokenBy {
  const content = message.content;
  const headKind: RequestParentBrokenBy['headKind'] = content.startsWith('[from ')
    ? 'from'
    : content.startsWith('<task-notification>')
      ? 'task-notification'
      : 'other';
  return {
    messageType: message.messageType,
    requestIdPrefix: message.requestId
      ? message.requestId.slice(0, REQUEST_ID_PREFIX_MAX_CHARS)
      : null,
    headKind,
  };
}

/** Whether a row belongs to the session the relay was opened to. */
function isSameSession(message: ChatMessage, sync: { instanceId: string; cliToolId: string }): boolean {
  return message.instanceId === sync.instanceId && message.cliToolId === sync.cliToolId;
}

/**
 * The relay a `relay` row names: `relay:<id>` (a delivery) or
 * `relay-sys:<id>:<kind>[:<scope>]` (a system line about it), else null.
 */
function relayIdOfRow(requestId: string): string | null {
  const delivered = parseRelayRequestId(requestId);
  if (delivered) return delivered;
  if (!requestId.startsWith(RELAY_SYSTEM_REQUEST_ID_PREFIX)) return null;
  const id = requestId.slice(RELAY_SYSTEM_REQUEST_ID_PREFIX.length).split(':')[0];
  return id === '' ? null : id;
}

/**
 * Whether a `relay` row is this session's own sub-work (design §2.1): the reply to,
 * or a notice about, a relay this session itself opened (`rel.from = B`), or a
 * notice with no key at all — the rows #4420 established are B's own work, not a
 * request to B.
 *
 * A `relay-sys:` key is read for the relay it names, like a `relay:` key (Issue
 * #4492, PM 11-29): a system line about somebody else's relay is not B's notice,
 * and is cut like any other relay row. A key that names no relay the ledger holds,
 * or that is neither shape, is not B's either.
 */
function isOwnRelayRow(
  db: Database.Database,
  from: RelayEndpoint,
  requestId: string | undefined
): boolean {
  if (!requestId) return true;
  const relayId = relayIdOfRow(requestId);
  if (!relayId) return false;
  const relay = getRelayById(db, relayId);
  return relay !== null && isSameEndpoint(relay.from, from);
}

/**
 * The tool the session's rows are written under, or a throw (Issue #4492, review
 * a P2-1).
 *
 * The same authority {@link resolveRelaySession} asks (`resolveSessionTarget`),
 * without its catch: that one answers `claude` when the roster cannot be read and
 * warns, which is right for a display line and wrong here — a codex session read
 * as claude has none of its rows counted, and the scan would report `answering`
 * for a request it never looked past. Here a throw is a throw, and the caller
 * reports it as `indeterminate('error')`. No warn: the requester-side lookup's own
 * resolve already warns once for the same failure, and this lookup logs nothing.
 */
function readSessionToolStrict(db: Database.Database, from: RelayEndpoint): CLIToolType {
  return resolveSessionTarget(db, from.worktreeId, { instanceId: from.instanceId }).cliToolId;
}

/**
 * The token the observation reports a throw as (Issue #4492, review a P3-6).
 *
 * Not the exception's message: a SQLite error quotes the statement, and a
 * statement quotes the row's values — a body ends up in the server's log, which
 * is the one thing this observation promises never to do. The name and where it
 * was thrown name the fault without quoting it; the full error is still in the
 * throw for anyone who can attach a debugger, and the relay's own answer does
 * not depend on which read failed.
 */
function errorToken(error: unknown, where: string): string {
  const name = error instanceof Error ? error.name : typeof error;
  return `${name}@${where}`;
}

/**
 * The parent a session has on the RECEIVING side: the relay opened TO `from`
 * whose request this session is still answering (Issue #4492, 案 R, design §2.1).
 *
 * ## The question this answers that `findParentRelayHops` cannot
 *
 * A request arrives at B as an ORDINARY user row — `relay-delivery` writes a
 * `relay:<id>` row only for the *reply* it delivers back to A — so the
 * requester-side lookup, which reads `relay:<id>` keys, cannot see it: a leader
 * answering the PM's relay that opened a relay to a worker was recorded at
 * `hops = 1`, outside both the chain rule and the depth ceiling (design §1.4).
 * This lookup starts from the other end: the bound relays the ledger says are
 * open TO `from`, each with the id of the input row its send wrote, and asks
 * whether anything the session itself did not write came after it.
 *
 * ## The candidates
 *
 * Every open relay to `from` whose `bind_mode` is `bound` (design §2.1). A legacy
 * relay recorded nothing about where its input began, so it is not a candidate and
 * is not listed (PM 11-29). A bound one that is not `sent`, or is `sent` without an
 * input row id, is `indeterminate` with its own `send_state` as the reason.
 *
 * ## The scan
 *
 * For each candidate that is `sent` with an `input_message_id`, read the rows of
 * the worktree after that request, oldest insertion first (rowid, never the
 * timestamp: a pulled transcript row and the row written after it can carry
 * their times either way round). A row that is not this session's (instance and
 * tool), or is an assistant row, or is archived, is skipped. Then:
 *
 *  - a `relay` row that is this session's own reply or notice (no key, or a
 *    `relay:` / `relay-sys:` key naming a relay whose `from` is this session)
 *    becomes the new ANCHOR: it is B's own sub-work, and what follows it may be
 *    its echo. Any other `relay` row ends the scan (`other_relay`);
 *  - another open relay's request row ends the scan (`other_input`): a later
 *    request arrived, so this one was answered;
 *  - an echo of the anchor is skipped (the same rule as #2387 / #4420 I8,
 *    {@link isEchoOfRelayRow}, applied to the anchor rather than to row0);
 *  - anything else ends it (`ordinary_row`): a person, a flow tick, a send
 *    without a relay — the session has moved on, which is #2377's decision.
 *
 * The anchor rule is what keeps B's own round trips from erasing the parent
 * (codex B2): with only row0 as an anchor, the echo of B's reply would read as
 * somebody typing.
 *
 * ## How the answer is chosen
 *
 * Among the candidates still `answering`:
 *
 *  1. the one whose request row has the LARGEST rowid — the latest request is the
 *     one being answered;
 *  2. where two candidates point at the SAME request row (one row bound by two
 *     relays: the design's "the same body, not told apart", read as the one tie a
 *     rowid order can have — two different rows never share a rowid), the larger
 *     `hops`;
 *  3. where they are still equal, the earlier one in the ledger's own order
 *     (oldest first).
 *
 * ## Failing open
 *
 * Anything unanswerable is no parent (I4): a send that has not settled, a request
 * row that is gone or archived, a scan over its cap, and any throw. The relay is
 * still opened; this lookup must never be the reason an ordinary first delegation
 * is refused.
 *
 * ## Two layers of catch
 *
 * The SETUP reads — the session's tool ({@link readSessionToolStrict}),
 * `listOpenRelaysTo`, the binding reads that collect `openInputIds` — fail the
 * whole answer: nothing can be said about any candidate, and the answer is
 * `{ parentHops: null, results: [indeterminate('error')] }` — one synthetic row,
 * not an empty list that would read as "no candidates" — with `error`
 * `<Name>@resolve` or `<Name>@list`.
 *
 * Everything after that is inside a per-candidate try: the binding read, the
 * request row's read, the range read, AND the scan itself — including
 * `isOwnRelayRow`, which reads the ledger a second time. One candidate's read
 * failing leaves that candidate `indeterminate('error')` (`error`
 * `<Name>@candidate:<relayId>`, the first one), never half-answered, and the
 * others' answers stand.
 *
 * ## No logging here
 *
 * This function writes nothing and logs nothing (review a P2-1): `error` is
 * returned, and `openRelay`'s one `relay-request-parent` line carries it.
 *
 * **Observation only in PR1** (I8): nothing here is passed to
 * `decideRelayCreation`, and no row is written from it.
 */
export function findRequestParent(
  db: Database.Database,
  from: RelayEndpoint
): RequestParentObservation {
  const results: RequestParentCandidate[] = [];
  let error: string | null = null;

  let cliToolId: CLIToolType;
  let candidates: SessionRelay[];
  let openInputIds: Set<string>;
  let stage: 'resolve' | 'list' = 'resolve';
  try {
    cliToolId = readSessionToolStrict(db, from);
    stage = 'list';
    candidates = listOpenRelaysTo(db, from).filter((relay) => relay.bindMode === 'bound');
    openInputIds = new Set<string>();
    for (const relay of candidates) {
      const binding = getRelayBinding(db, relay.id);
      if (binding?.inputMessageId) openInputIds.add(binding.inputMessageId);
    }
  } catch (setupError: unknown) {
    return {
      parentHops: null,
      parentRelayId: null,
      results: [
        {
          relayId: '',
          relayState: 'unknown',
          state: 'indeterminate',
          sendState: null,
          bindMode: 'unknown',
          hops: 0,
          reason: 'error',
          requestRowId: null,
        },
      ],
      error: errorToken(setupError, stage),
    };
  }
  const session = { instanceId: from.instanceId, cliToolId };

  for (const relay of candidates) {
    const base = {
      relayId: relay.id,
      relayState: relay.state,
      sendState: relay.sendState,
      bindMode: relay.bindMode,
      hops: relay.hops,
    };
    if (relay.sendState !== 'sent') {
      // Every bound row starts `awaiting`; a null here is that state, unwritten.
      results.push({ ...base, state: 'indeterminate', reason: relay.sendState ?? 'awaiting', requestRowId: null });
      continue;
    }

    let requestRowId: number | null = null;
    try {
      const inputMessageId = getRelayBinding(db, relay.id)?.inputMessageId ?? null;
      if (!inputMessageId) {
        // Design §2.1: `reason = R.send_state` — `sent`, with nothing to start from.
        results.push({ ...base, state: 'indeterminate', reason: 'sent', requestRowId: null });
        continue;
      }
      const requestRow = getActiveMessageWithRowId(db, inputMessageId);
      if (!requestRow) {
        results.push({ ...base, state: 'indeterminate', reason: 'input_row_missing', requestRowId: null });
        continue;
      }
      requestRowId = requestRow.rowid;

      const rows = getMessagesAfterRowId(db, from.worktreeId, requestRow.rowid, RELAY_PARENT_SCAN_LIMIT + 1);
      let anchor = requestRow.message;
      let state: RequestParentCandidate['state'] =
        rows.length > RELAY_PARENT_SCAN_LIMIT ? 'indeterminate' : 'answering';
      let reason: RequestParentCandidate['reason'] =
        rows.length > RELAY_PARENT_SCAN_LIMIT ? 'scan_limit' : null;
      let brokenBy: RequestParentBrokenBy | undefined;

      if (state === 'answering') {
        for (const { message } of rows) {
          if (message.archived) continue;
          if (message.role !== 'user') continue;
          if (!isSameSession(message, session)) continue;
          if (message.messageType === 'relay') {
            if (isOwnRelayRow(db, from, message.requestId)) {
              anchor = message;
              continue;
            }
            state = 'broken';
            reason = 'other_relay';
            brokenBy = describeRow(message);
            break;
          }
          // Another open relay's request: a later request arrived, so this one was
          // answered. Compared by row id, not by `request_id` — a request arrives as
          // an ORDINARY unkeyed row, which is the whole reason this lookup exists.
          if (openInputIds.has(message.id)) {
            state = 'broken';
            reason = 'other_input';
            brokenBy = describeRow(message);
            break;
          }
          if (isEchoOfRelayRow(message, anchor)) continue;
          state = 'broken';
          reason = 'ordinary_row';
          brokenBy = describeRow(message);
          break;
        }
      }

      results.push({
        ...base,
        state,
        reason,
        requestRowId: requestRow.rowid,
        ...(brokenBy ? { brokenBy } : {}),
      });
    } catch (candidateError: unknown) {
      // The scan itself is inside the try: a ledger read from `isOwnRelayRow` that
      // throws leaves this candidate indeterminate, never half-answered.
      error ??= errorToken(candidateError, 'candidate') + `:${relay.id}`;
      results.push({ ...base, state: 'indeterminate', reason: 'error', requestRowId });
    }
  }

  const answering = results.filter((candidate) => candidate.state === 'answering');
  if (answering.length === 0) {
    return { parentHops: null, parentRelayId: null, results, error };
  }
  // Largest request rowid first, then the larger hops for two relays bound to the
  // same row, then the ledger's own order (`best` stays on a full tie).
  let best = answering[0];
  for (const candidate of answering.slice(1)) {
    const chosenRow = best.requestRowId ?? -1;
    const candidateRow = candidate.requestRowId ?? -1;
    if (candidateRow > chosenRow) best = candidate;
    else if (candidateRow === chosenRow && candidate.hops > best.hops) best = candidate;
  }
  return { parentHops: best.hops, parentRelayId: best.relayId, results, error };
}

/** The two sides' readings of one session's parent (Issue #4492, design §2.3). */
export interface ParentHopsComputation {
  /** What the ledger says was last relayed INTO the session (#2387, unchanged). */
  requesterSide: number | null;
  /** What the receiving side reads (this Issue). */
  requestParent: RequestParentObservation;
  /** The larger of the two, or null when neither found one. */
  parentHops: number | null;
}

/**
 * The depth a relay opened from `from` would have, counting BOTH sides
 * (Issue #4492, design §2.3): the requester-side lookup that has been there
 * since #2387, and the receiving-side one of this Issue, whichever is deeper.
 *
 * **Computed and not used in PR1** (I8). `decideRelayCreation` still receives
 * {@link findParentRelayHops}'s value alone; this is what the observation log
 * reports as the value the depth WOULD have been. PR2 hands this same function's
 * answer to the decision, which is why the two sides are joined here rather than
 * at the call site (opus P3-B5): there is to be one place that answers "how deep
 * is this relay".
 */
export function computeParentHops(db: Database.Database, from: RelayEndpoint): ParentHopsComputation {
  return computeWithRequesterSide(db, from, findParentRelayHops(db, from));
}

/**
 * {@link computeParentHops}, with the requester-side reading already taken.
 *
 * The judgment reads that side for the verdict it returns (I8: the value it has
 * always used), so the observation re-uses it instead of reading the same rows a
 * second time. One reading, one answer.
 */
function computeWithRequesterSide(
  db: Database.Database,
  from: RelayEndpoint,
  requesterSide: number | null
): ParentHopsComputation {
  const requestParent = findRequestParent(db, from);
  const present = [requesterSide, requestParent.parentHops].filter((hops): hops is number => hops !== null);
  return {
    requesterSide,
    requestParent,
    parentHops: present.length === 0 ? null : Math.max(...present),
  };
}

/**
 * The observation's reading of one verdict (Issue #4492, design §4.3): its code,
 * the depth it would have written, and which ceiling produced a refusal.
 *
 * `reason` separates the three things a reader of the log needs apart: a chain
 * the flag would lift (`chain`), the depth ceiling (`depth`), and the pace
 * ceiling that shares `RELAY_HOPS_EXCEEDED` (`rounds`, carried on the refusal as
 * `ceiling`). A refusal the parent did not cause is named by its own code and
 * carries no reason — null, because no ceiling of the depth produced it.
 */
function describeObservedVerdict(verdict: RelayCreationVerdict | RelayRefusal): RelayRequestParentVerdict {
  if (!isRelayRefusal(verdict)) return { code: null, hops: verdict.hops, reason: null };
  const reason: RelayRequestParentVerdict['reason'] =
    verdict.code === 'RELAY_CHAIN_BLOCKED'
      ? 'chain'
      : verdict.code === 'RELAY_HOPS_EXCEEDED'
        ? verdict.ceiling === 'rounds'
          ? 'rounds'
          : 'depth'
        : null;
  return { code: verdict.code, hops: null, reason };
}

/**
 * The one read behind {@link countRecentReplyRounds} (Issue #4420). Exported for
 * the suite that pins its query plan to `idx_session_relays_from`; parameters
 * `@since`, `@worktreeId`, `@instanceId`.
 */
export const RECENT_REPLY_ROUNDS_SQL = `
  SELECT COUNT(*) AS n, MIN(at) AS oldest, MAX(at) AS newest FROM (
    SELECT CASE WHEN sent_request_id IS NOT NULL AND delivered_at >= @since
                THEN delivered_at ELSE delivery_at END AS at
    FROM session_relays
    WHERE from_worktree_id = @worktreeId AND from_instance_id = @instanceId
      AND ${liveWorktreeSql('to_worktree_id')}
      AND ((sent_request_id IS NOT NULL AND delivered_at >= @since)
           OR (delivery_state = 'uncertain' AND pending_kind = 'reply'
               AND delivery_at >= @since))
  )
`;

/** What {@link countRecentReplyRounds} answers (Issue #4420). */
export interface RecentReplyRounds {
  /** Replies to this session's own relays within the window. */
  count: number;
  /** Epoch ms of the oldest and the newest of them, or null when there are none. */
  oldestAt: number | null;
  newestAt: number | null;
}

/**
 * How many replies to its own relays the session `from` has received within
 * {@link RELAY_ROUNDS_WINDOW_MS} before `now` — the input of the round-trip
 * ceiling, `relay-policy`'s `MAX_RELAY_ROUNDS` (Issue #4420, 案 Q,
 * docs/design/relay-rounds-window-4420.md §2.1).
 *
 * One synchronous COUNT over the ledger, and nothing else: a relay `from`
 * opened (worktree and instance id as written) whose reply was delivered —
 * `sent_request_id` is set only by a delivered reply, and `delivered_at` is in
 * the window — or whose reply's delivery is held `uncertain` (counted from
 * `delivery_at`, as if it had arrived: the strict side). Nothing in the history
 * is read, so no person's line, echo, notice, window edge or row order decides
 * it. Expired, cancelled and notice-only relays carry no `sent_request_id` and
 * are not counted; a held reply a person discards stops counting, and one they
 * confirm on an open relay counts from the confirmation, and one confirmed after
 * the relay was closed stops counting (known limits Q-8, Q-9, Q-12).
 *
 * Synchronous, so `openRelay` stays one synchronous stretch (#4466). A database
 * that cannot be read throws, and no relay is opened.
 */
export function countRecentReplyRounds(
  db: Database.Database,
  from: RelayEndpoint,
  now: number
): RecentReplyRounds {
  const since = now - RELAY_ROUNDS_WINDOW_MS;
  const row = db
    .prepare(RECENT_REPLY_ROUNDS_SQL)
    .get({ since, worktreeId: from.worktreeId, instanceId: from.instanceId }) as {
    n: number;
    oldest: number | null;
    newest: number | null;
  };
  return { count: row.n, oldestAt: row.oldest, newestAt: row.newest };
}

/** What the observation says the judgment would have been with the parent it read (#4492). */
export interface RelayRequestParentVerdict {
  /** The refusal it would have given, or null when it would have allowed. */
  code: RelayRefusal['code'] | null;
  /** The depth it would have written, or null when it would have refused. */
  hops: number | null;
  /** Which ceiling, for the two codes that have one: the chain rule or the depth. */
  reason: 'chain' | 'depth' | 'rounds' | null;
}

/**
 * The observation {@link judgeRelayCreation} hands back (Issue #4492 PR1).
 *
 * Computed from the same input as the judgment it rides with, and used by
 * nothing: `openRelay` writes it out and that is the whole of its effect (I8).
 */
export interface RelayRequestParentObservation {
  /** The judgment the present rules gave. */
  current: { code: RelayRefusal['code'] | null; hops: number | null };
  /** The judgment the same input would have given with {@link computeParentHops}'s parent. */
  withRequestParent: RelayRequestParentVerdict;
  /** The parent the receiving side read, if any. */
  parentRelayId: string | null;
  /** The receiving side's own answer (both sides' maximum is inside it). */
  computation: ParentHopsComputation;
  /** How many candidates the receiving side looked at. */
  candidateCount: number;
  /** The receiving side's read error, if one threw — already failed open. */
  error: string | null;
}

/**
 * What {@link judgeRelayCreation} answers (Issue #4466 PR1a): a missing worktree, or
 * the verdict of `decideRelayCreation` with the rounds it was given (for the log) and
 * the time it judged at (to write the relay at, {@link recordOpenedRelay}).
 */
export type RelayCreationJudgment =
  | { ok: false; refusal: RelayEndpointMissing }
  | {
      ok: true;
      verdict: RelayCreationVerdict | RelayRefusal;
      rounds: RecentReplyRounds;
      now: number;
      /** Issue #4492 PR1: what the receiving-side parent would have changed. Not used. */
      observation: RelayRequestParentObservation;
    };

/**
 * The judgment half of {@link openRelay} (Issue #4466 PR1a): everything it reads
 * before it writes, and nothing written — no row, no system line, no log of its own
 * (the resolvers' own warnings aside). Synchronous, so a caller can judge and then
 * write in one stretch; {@link openRelay} is exactly this followed by
 * {@link recordOpenedRelay}.
 *
 * The time (`input.now`, else the clock) is taken right after the worktrees are found,
 * where `openRelay` always took it — it bounds the round-trip window — and is answered as
 * `now` so the write uses the same one.
 *
 * Not yet the operation route's S2 judgment (PR1b): it still resolves the `from` end
 * itself and judges the `to` end both by the asked tool and the worktree default, as
 * `POST /api/relays` does; the S2 judgment takes the decided tools of both ends (I2a).
 */
export function judgeRelayCreation(
  db: Database.Database,
  input: OpenRelayInput
): RelayCreationJudgment {
  for (const worktreeId of [input.from.worktreeId, input.to.worktreeId]) {
    if (!relayWorktreeExists(db, worktreeId)) {
      return {
        ok: false,
        refusal: {
          code: 'RELAY_WORKTREE_NOT_FOUND',
          message: `Worktree '${worktreeId}' not found`,
          worktreeId,
        },
      };
    }
  }

  const now = input.now ?? Date.now();
  // Issue #4420: the pace of round trips, from the ledger (one COUNT).
  const rounds = countRecentReplyRounds(db, input.from, now);
  // Issue #4492 PR1 (I8): the requester-side parent the judgment uses is the one
  // it always was. The receiving side is read BESIDE it, and the judgment it would
  // give is computed but not returned as the verdict.
  const leading = findParentRelayHops(db, input.from);
  // Read once and handed to both judgments (review a P3): the observation's
  // judgment must differ from the verdict in the parent alone, and a second read
  // would be a second input (and a throw outside the observation's own catch).
  const openBetween = countOpenRelaysBetween(db, input.from, input.to);
  // In develop's order (o-r1 §2-1): the parent, the open relays, then the ends' tools —
  // the order the existing readers' warnings have always come in.
  // Issue #4437: rule 0 — each end's tool by the resolver the send route and
  // the delivery use, and the declaration as stated (no credentials read).
  // Issue #4496: the `to` end with the tool the send asked for (the one typed into
  // an ad-hoc id) AND the tool the delivery and the pump's sweep resolve it to (they
  // name no tool), refused when either is — so a relay opened here is never one the
  // pump withdraws next. An end that cannot be read is refused (null), not guessed.
  const tools: RelayEndpointTools = {
    from: resolveRelayEndpointTool(db, input.from),
    to: [
      resolveRelayEndpointTool(db, input.to, input.toCliToolId),
      resolveRelayEndpointTool(db, input.to),
    ],
    declaration: readUsageDeclaration(),
  };
  const verdict = decideRelayCreation({
    from: input.from,
    to: input.to,
    parentHops: leading,
    allowRelayChain: input.allowRelayChain === true,
    openBetween,
    replyRounds: rounds.count,
    tools,
  });
  const computation = computeWithRequesterSide(db, input.from, leading);
  const wouldBe = decideRelayCreation({
    from: input.from,
    to: input.to,
    parentHops: computation.parentHops,
    allowRelayChain: input.allowRelayChain === true,
    openBetween,
    replyRounds: rounds.count,
    tools,
  });
  const observation: RelayRequestParentObservation = {
    current: isRelayRefusal(verdict)
      ? { code: verdict.code, hops: null }
      : { code: null, hops: verdict.hops },
    withRequestParent: describeObservedVerdict(wouldBe),
    parentRelayId: computation.requestParent.parentRelayId,
    computation,
    candidateCount: computation.requestParent.results.length,
    error: computation.requestParent.error,
  };
  return { ok: true, verdict, rounds, now, observation };
}

/**
 * The write half of {@link openRelay} (Issue #4466 PR1a): the row, its log line and
 * the `requested` system line, for a relay {@link judgeRelayCreation} allowed at
 * `hops`. Synchronous.
 *
 * Call it only right after {@link judgeRelayCreation} allowed this very relay, in the
 * same synchronous stretch: it judges nothing (no rule 0, no ceiling). It also logs and
 * broadcasts the system line itself, so it cannot be used as is inside the operation
 * route's S2 transaction, which must not broadcast before its commit (I10): PR1b gives it
 * an entry that takes the judged ends and hands the broadcast and the log back for after
 * the commit.
 */
export function recordOpenedRelay(
  db: Database.Database,
  input: OpenRelayInput,
  hops: number,
  now: number
): SessionRelay {
  const relay = createRelay(db, {
    from: input.from,
    to: input.to,
    hops,
    expiresAt: now + resolveRelayTtlMs(input.ttlMs),
    now,
    bindMode: input.bind === true ? 'bound' : 'legacy',
  });

  logger.info('relay-opened', {
    relayId: relay.id,
    from: `${relay.from.worktreeId}/${relay.from.instanceId}`,
    to: `${relay.to.worktreeId}/${relay.to.instanceId}`,
    hops: relay.hops,
    bindMode: relay.bindMode,
    // Issue #4538: the requester's roster tool recorded on the row (a tool ID or null).
    requesterTool: relay.requesterTool,
  });

  writeRelaySystemLine(
    db,
    relay.id,
    'requested',
    resolveRelaySession(db, relay.from),
    resolveRelaySession(db, relay.to),
    now
  );

  return relay;
}

/**
 * The one line PR1's observation writes (Issue #4492, design §4.3).
 *
 * Called from {@link openRelay} after the judgment, on both answers — a refusal
 * is exactly the case the observation is being collected for, so a log that
 * disappeared on refusals would hide half of it. Never throws: the log is the
 * only effect the observation has, and an unloggable observation must not turn a
 * refused (or an opened) relay into a 500 (I8).
 */
function logRequestParent(input: OpenRelayInput, observation: RelayRequestParentObservation): void {
  try {
    const computation = observation.computation;
    logger.info('relay-request-parent', {
      from: `${input.from.worktreeId}/${input.from.instanceId}`,
      to: `${input.to.worktreeId}/${input.to.instanceId}`,
      openedBy: input.openedBy ? `${input.openedBy.worktreeId}/${input.openedBy.instanceId}` : null,
      current: observation.current,
      withRequestParent: observation.withRequestParent,
      parentRelayId: observation.parentRelayId,
      requesterSide: computation.requesterSide,
      candidateCount: observation.candidateCount,
      results: computation.requestParent.results,
      error: observation.error,
      // Issue #4492 PR1 does not carry the observation anywhere but this line, so
      // the scope of what it measured is stated with it rather than assumed.
      enforced: false,
    });
  } catch (error) {
    try {
      // Issue #4492 (review a P3-6): the same token, never the message — this is
      // still the server's log, and the rule does not depend on which throw it is.
      logger.warn('relay-request-parent-log-failed', {
        from: `${input.from.worktreeId}/${input.from.instanceId}`,
        error: errorToken(error, 'log'),
      });
    } catch {
      // A logger that throws twice leaves nothing to report to.
    }
  }
}

/**
 * Open a relay, or say why not.
 *
 * The system line is written on success and only on success — a refused relay
 * must not leave "delegated, waiting for the reply" in a transcript that will
 * never see a reply.
 *
 * Issue #4492 PR1: one `relay-request-parent` observation line, on both answers,
 * before this function returns either. It is the only thing the receiving-side
 * lookup changes: the verdict, the row, the hops and the system line are the
 * ones the rules have always produced (I8).
 */
export function openRelay(db: Database.Database, input: OpenRelayInput): OpenRelayResult {
  const judgment = judgeRelayCreation(db, input);
  if (!judgment.ok) return judgment;
  const { verdict, rounds, now, observation } = judgment;
  logRequestParent(input, observation);
  if (isRelayRefusal(verdict)) {
    if (verdict.toolPolicy) {
      logger.info('relay-tool-policy-denied', {
        from: `${input.from.worktreeId}/${input.from.instanceId}`,
        to: `${input.to.worktreeId}/${input.to.instanceId}`,
        endpoint: verdict.toolPolicy.endpoint,
        tool: verdict.toolPolicy.decision.tool,
      });
    }
    if (verdict.ceiling === 'rounds') {
      // Issue #4420 (Q-11): every refusal on the pace — and only those (a
      // depth refusal shares the code) — with what it saw: the material for
      // reviewing the window and the limit.
      logger.info('relay-rounds-refused', {
        session: `${input.from.worktreeId}/${input.from.instanceId}`,
        n: rounds.count,
        oldestReplyAt: rounds.oldestAt === null ? null : new Date(rounds.oldestAt).toISOString(),
        newestReplyAt: rounds.newestAt === null ? null : new Date(rounds.newestAt).toISOString(),
      });
    }
    return { ok: false, refusal: verdict };
  }

  return { ok: true, relay: recordOpenedRelay(db, input, verdict.hops, now) };
}

/** What {@link withdrawRelay} answers. */
export type WithdrawRelayResult =
  | { ok: true; relay: SessionRelay }
  | {
      ok: false;
      reason: 'not_found' | 'already_closed' | 'delivering';
      relay: SessionRelay | null;
    };

/**
 * Withdraw a relay.
 *
 * "Already closed" is reported rather than swallowed: telling a caller it
 * cancelled a relay that in fact delivered its reply an hour ago is the one
 * answer that would make them stop looking for it.
 *
 * "Delivering" (#3732) is the same honesty one step earlier: the payload is
 * being typed into the requester's composer right now, and a send cannot be
 * taken back, so a cancel reported as a success would be a lie. Once the
 * attempt ends the claim is released — closed if it delivered a reply, still
 * open and cancellable if it was held or failed.
 */
export function withdrawRelay(
  db: Database.Database,
  relayId: string,
  now = Date.now()
): WithdrawRelayResult {
  const existing = getRelayById(db, relayId);
  if (!existing) return { ok: false, reason: 'not_found', relay: null };
  if (isOpenRelayState(existing.state) && isRelayDeliveryClaimed(relayId)) {
    return { ok: false, reason: 'delivering', relay: existing };
  }
  if (!cancelRelayRow(db, relayId, now)) {
    return { ok: false, reason: 'already_closed', relay: existing };
  }
  logger.info('relay-cancelled', { relayId });
  return { ok: true, relay: getRelayById(db, relayId) ?? existing };
}

/**
 * Issue #4498: the sentence of a bound `/send` refused by rule 0 when withdrawing
 * the relay it was bound to could not be confirmed (the write failed, or the relay
 * was not withdrawn by it). Nothing was typed; the relay may still be open, so the
 * answer must not say it was withdrawn (`RELAY_TOOL_POLICY_WITHDRAWN_MESSAGE`).
 */
export const RELAY_TOOL_POLICY_WITHDRAW_UNCONFIRMED_MESSAGE =
  'A relay with antigravity at either end is refused by default under the Google Antigravity terms §6 '
  + '(consumer plans). The relay this send was bound to had been opened and nothing was typed, '
  + 'but its withdrawal could not be confirmed: it may still be open.';

/** What {@link resolveRelayHold} is asked (Issue #4082). */
export interface ResolveRelayHoldInput {
  relayId: string;
  payloadId: string;
  /** `deliveryHold.attemptId` as read; null never matches a hold. */
  attemptId: string | null;
  action: RelayHoldAction;
  now?: number;
}

/**
 * Settle an `uncertain` delivery hold: confirm it reached the requester, queue
 * it again, or discard it (Issue #4082). See `resolveRelayDeliveryHold` for the
 * state table and the refusals.
 *
 * Writes only. A retried payload or a promoted reply is sent by the pump — the
 * route asks for one — so the requester's readiness and input lock still
 * decide when, and only the delivery that takes it types it.
 *
 * @throws When the database refuses a write; nothing is committed then
 */
export function resolveRelayHold(
  db: Database.Database,
  input: ResolveRelayHoldInput
): ResolveRelayDeliveryHoldResult {
  const result = resolveRelayDeliveryHold(db, {
    relayId: input.relayId,
    payloadId: input.payloadId,
    attemptId: input.attemptId,
    action: input.action,
    sentRequestId: relayRequestId(input.relayId),
    now: input.now,
  });
  if (result.ok) {
    logger.info('relay-hold-resolved', {
      relayId: input.relayId,
      payloadId: input.payloadId,
      attemptId: input.attemptId,
      action: input.action,
      state: result.relay.state,
      requeued: result.requeued,
      promoted: result.promoted,
      replyDiscarded: result.discardedReply !== null,
      expired: result.expired,
    });
    // Issue #4082: a closed relay's waiting reply was dropped with the notice
    // in front of it. Told in the requester's history once (best-effort: the
    // settle is committed, and a failed line never undoes it).
    // Issue #4082: closed here because its deadline had passed — the same
    // `expired` line the sweep writes (same key, so never twice).
    if (result.expired) {
      const relay = result.relay;
      writeRelaySystemLine(
        db,
        relay.id,
        'expired',
        resolveRelaySession(db, relay.from),
        resolveRelaySession(db, relay.to),
        input.now ?? Date.now()
      );
    }
    if (result.discardedReply) {
      const relay = result.relay;
      const replyPayloadId = result.discardedReply.payloadId;
      writeRelaySystemLine(
        db,
        relay.id,
        'reply-discarded',
        resolveRelaySession(db, relay.from),
        resolveRelaySession(db, relay.to),
        input.now ?? Date.now(),
        { relayId: relay.id, payload: `reply:${replyPayloadId ?? '-'}` },
        replyPayloadId ?? input.payloadId
      );
    }
  } else {
    logger.info('relay-hold-resolve-refused', {
      relayId: input.relayId,
      action: input.action,
      refusal: result.refusal,
    });
  }
  return result;
}

/** The open relays at both ends of one session. */
export function readSessionRelays(
  db: Database.Database,
  endpoint: RelayEndpoint
): SessionRelaySummary {
  return getSessionRelaySummary(db, endpoint);
}
