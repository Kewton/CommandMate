/**
 * Chat message database operations
 * CRUD operations for chat_messages table
 *
 * Issue #479: Extracted from db.ts for single-responsibility separation
 */

import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { liveWorktreeSql } from './migrations/worktree-archive';
import type { ChatMessage, MessageType, PromptAnsweredBy, PromptData } from '@/types/models';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { isSendOperationKey } from '@/types/send-operation-key';
import { createLogger } from '@/lib/logger';

const logger = createLogger('chat-db');

/** Active (non-archived) message filter clause. Single point of change for archived filtering. */
export const ACTIVE_FILTER = 'AND archived = 0';

/** Options for getMessages query */
export interface GetMessagesOptions {
  before?: Date;
  limit?: number;
  cliToolId?: CLIToolType;
  /** Issue #868: scope to a single agent instance (overrides cliToolId filtering when set). */
  instanceId?: string;
  /**
   * Issue #2219: match {@link instanceId} against the instance a row *reads as*
   * rather than against the raw column.
   *
   * Off by default, so no existing caller changes behaviour. On, the filter
   * becomes `COALESCE(instance_id, cli_tool_id, 'claude') = ?` — the same
   * expression {@link findUnkeyedUserMessages} uses (#2196) and the same
   * default `mapChatMessage` applies when it reads a row back. Rows written
   * before #868 carry `instance_id IS NULL` and are the primary instance's; a
   * bare `instance_id = ?` makes them invisible while the UI still shows them.
   *
   * The `cliToolId` filter is *also* applied when both are given (again as
   * #2196 does), because a resolved instance id is only unique inside its
   * tool — `instanceId` alone would let a row belonging to another tool match.
   *
   * The caller must pass an already-resolved id (`instanceId ?? cliToolId`):
   * this option changes how the column is read, not what "omitted" means.
   */
  matchResolvedInstance?: boolean;
  includeArchived?: boolean;
  /**
   * Issue #1685: restrict results to a single message_type. Used with 'prompt'
   * by the CLI prompt-audit listing (`capture --prompts`). Note that legacy rows
   * store NULL for 'normal', so filtering on 'normal' misses pre-#565 rows —
   * only the 'prompt' filter has a consumer today.
   */
  messageType?: MessageType;
  /**
   * Issue #1407: unit that `limit` counts.
   * - 'messages' (default): bounds the number of raw chat rows returned (legacy behavior).
   * - 'pairs': bounds the number of conversation turns. The newest `limit` user
   *   messages in scope are located and every row at or after the oldest of them is
   *   returned, so grouping into conversation pairs yields up to `limit` cards
   *   regardless of how many assistant rows each turn produced (e.g. codex prompts).
   */
  limitUnit?: 'messages' | 'pairs';
}

type ChatMessageRow = {
  id: string;
  worktree_id: string;
  role: 'user' | 'assistant';
  content: string;
  summary: string | null;
  timestamp: number;
  log_file_name: string | null;
  request_id: string | null;
  message_type: string | null;
  prompt_data: string | null;
  cli_tool_id: string | null;
  instance_id: string | null;
  archived: number;
  operation_keys: string | null;
};

function parseOperationKeys(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split(/\s+/).filter(isSendOperationKey);
}

function mapChatMessage(row: ChatMessageRow): ChatMessage {
  const cliToolId = (row.cli_tool_id as CLIToolType | null) ?? 'claude';
  const operationKeys = parseOperationKeys(row.operation_keys);
  return {
    id: row.id,
    worktreeId: row.worktree_id,
    role: row.role,
    content: row.content,
    summary: row.summary || undefined,
    timestamp: new Date(row.timestamp),
    logFileName: row.log_file_name || undefined,
    requestId: row.request_id || undefined,
    messageType: (row.message_type as MessageType | null) || 'normal',
    promptData: row.prompt_data ? JSON.parse(row.prompt_data) : undefined,
    cliToolId,
    instanceId: row.instance_id ?? cliToolId,
    archived: row.archived === 1,
    ...(operationKeys.length > 0 ? { operationKeys } : {}),
  };
}

/**
 * Update worktree's updated_at timestamp
 * @private
 */
function updateWorktreeTimestamp(
  db: Database.Database,
  worktreeId: string,
  timestamp: Date
): void {
  const stmt = db.prepare(`
    UPDATE worktrees
    SET updated_at = ?
    WHERE id = ?
  `);

  stmt.run(timestamp.getTime(), worktreeId);
}

/**
 * Get the timestamp of the most recent assistant message for a worktree
 * Used for unread tracking (Issue #31)
 */
export function getLastAssistantMessageAt(
  db: Database.Database,
  worktreeId: string
): Date | null {
  const stmt = db.prepare(`
    SELECT MAX(timestamp) as last_assistant_message_at
    FROM chat_messages
    WHERE worktree_id = ? AND role = 'assistant' ${ACTIVE_FILTER}
  `);

  const row = stmt.get(worktreeId) as { last_assistant_message_at: number | null } | undefined;

  if (!row || row.last_assistant_message_at === null) {
    return null;
  }

  return new Date(row.last_assistant_message_at);
}

/**
 * Latest message time per worktree and agent instance (Issue #2838).
 *
 * The sidebar's session rows need a time of their own: `worktrees.updated_at`
 * moves on a message from ANY instance, so every row of one worktree used to
 * share it. One statement for the whole server — the list polls it, so a query
 * per worktree would multiply every poll.
 *
 * It must not visit every message either (Issue #5024): it runs on the main
 * thread, and history only grows. So it starts from `worktrees` and seeks in
 * `idx_messages_instance`: from one instance id to the next, then to the newest
 * time of each. The first id is a `MIN` as well, because an empty string is an
 * instance id too and a walk that began at `> ''` would lose it.
 *
 * A row belongs to `COALESCE(instance_id, cli_tool_id, 'claude')`, the instance
 * `getMessages` reads it as, so pre-#868 rows (`instance_id IS NULL`) count
 * toward the primary instance. Role and `archived` are not filtered, matching
 * what moves `updated_at` (`createMessage` touches it for every row).
 *
 * @returns worktreeId → (instanceId → latest message time); worktrees without
 *   messages are absent, and so is the kept history of a deleted worktree
 */
export function getLastMessageAtByInstance(
  db: Database.Database
): Map<string, Record<string, Date>> {
  // CROSS JOIN fixes the order: with a plain JOIN, SQLite reads every message first.
  const rows = db.prepare(`
    WITH RECURSIVE instance_keys(worktree_id, instance_id) AS (
      SELECT w.id,
             (SELECT MIN(c1.instance_id) FROM chat_messages c1
              WHERE c1.worktree_id = w.id)
      FROM worktrees w
      UNION ALL
      SELECT k.worktree_id,
             (SELECT MIN(c2.instance_id) FROM chat_messages c2
              WHERE c2.worktree_id = k.worktree_id AND c2.instance_id > k.instance_id)
      FROM instance_keys k
      WHERE k.instance_id IS NOT NULL
    )
    SELECT worktree_id, resolved_instance_id, MAX(message_at) AS last_message_at
    FROM (
      SELECT k.worktree_id AS worktree_id,
             k.instance_id AS resolved_instance_id,
             (SELECT MAX(c3.timestamp) FROM chat_messages c3
              WHERE c3.worktree_id = k.worktree_id AND c3.instance_id = k.instance_id) AS message_at
      FROM instance_keys k
      WHERE k.instance_id IS NOT NULL
      UNION ALL
      SELECT c.worktree_id, COALESCE(c.cli_tool_id, 'claude'), c.timestamp
      FROM worktrees w CROSS JOIN chat_messages c
      WHERE c.worktree_id = w.id AND c.instance_id IS NULL
    )
    GROUP BY worktree_id, resolved_instance_id
  `).all() as Array<{ worktree_id: string; resolved_instance_id: string; last_message_at: number | null }>;

  const result = new Map<string, Record<string, Date>>();
  for (const row of rows) {
    if (row.last_message_at === null) continue;
    let byInstance = result.get(row.worktree_id);
    if (!byInstance) {
      byInstance = {};
      result.set(row.worktree_id, byInstance);
    }
    byInstance[row.resolved_instance_id] = new Date(row.last_message_at);
  }
  return result;
}

/**
 * Create a new chat message
 */
export function createMessage(
  db: Database.Database,
  message: Omit<ChatMessage, 'id' | 'archived'>
): ChatMessage {
  const id = randomUUID();

  const cliToolId = message.cliToolId || 'claude';
  // Issue #868: instance_id defaults to the primary instance (=== cliToolId).
  const instanceId = message.instanceId || cliToolId;
  const operationKeysValue =
    message.operationKeys && message.operationKeys.length > 0
      ? message.operationKeys.join(' ')
      : null;

  const stmt = db.prepare(`
    INSERT INTO chat_messages
    (id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, operation_keys)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    message.worktreeId,
    message.role,
    message.content,
    message.summary || null,
    message.timestamp.getTime(),
    message.logFileName || null,
    message.requestId || null,
    message.messageType || 'normal',
    message.promptData ? JSON.stringify(message.promptData) : null,
    cliToolId,
    instanceId,
    operationKeysValue
  );

  // Update worktree's updated_at timestamp
  updateWorktreeTimestamp(db, message.worktreeId, message.timestamp);

  // If this is a user message, update last_user_message
  if (message.role === 'user') {
    updateLastUserMessage(db, message.worktreeId, message.content, message.timestamp);
  }

  const { operationKeys, ...fields } = message;
  return {
    id,
    ...fields,
    ...(operationKeys && operationKeys.length > 0 ? { operationKeys } : {}),
    archived: false,
  };
}

/**
 * Update the content of an existing message
 */
interface MessageUpdateOptions {
  summary?: string;
  logFileName?: string;
  requestId?: string;
}

export function updateMessageContent(
  db: Database.Database,
  messageId: string,
  content: string,
  options?: MessageUpdateOptions
): void {
  const assignments: string[] = ['content = ?'];
  const params: (string | null)[] = [content];

  if (options?.summary !== undefined) {
    assignments.push('summary = ?');
    params.push(options.summary ?? null);
  }

  if (options?.logFileName !== undefined) {
    assignments.push('log_file_name = ?');
    params.push(options.logFileName ?? null);
  }

  if (options?.requestId !== undefined) {
    assignments.push('request_id = ?');
    params.push(options.requestId ?? null);
  }

  const stmt = db.prepare(`
    UPDATE chat_messages
    SET ${assignments.join(', ')}
    WHERE id = ?
  `);

  stmt.run(...params, messageId);
}

/**
 * Get messages for a worktree, optionally filtered by CLI tool
 */
export function getMessages(
  db: Database.Database,
  worktreeId: string,
  options: GetMessagesOptions = {}
): ChatMessage[] {
  const { before, limit = 50, cliToolId, instanceId, includeArchived = false, messageType, limitUnit = 'messages', matchResolvedInstance = false } = options;

  // Build the shared scope clause (worktree + before cursor + archived + instance/cli
  // filter) and its bound params. Used for both the message-unit and pair-unit paths
  // so their filtering stays identical.
  const buildScope = (): { clause: string; params: (string | number | null)[] } => {
    let clause = `FROM chat_messages
    WHERE worktree_id = ? AND (? IS NULL OR timestamp < ?)`;
    const params: (string | number | null)[] = [worktreeId, before?.getTime() || null, before?.getTime() || null];

    // archived filter (default: non-archived only)
    if (!includeArchived) {
      clause += ` ${ACTIVE_FILTER}`;
    }

    // Issue #868: instance filter takes precedence; otherwise fall back to CLI tool filter.
    // Issue #2219: `matchResolvedInstance` reads both columns through the same
    // COALESCE defaults `mapChatMessage` applies, so pre-#868 rows
    // (`instance_id IS NULL`) count as the primary instance instead of
    // vanishing. See the option's doc comment for why the tool filter joins in.
    if (instanceId && matchResolvedInstance) {
      if (cliToolId) {
        clause += ` AND COALESCE(cli_tool_id, 'claude') = ?`;
        params.push(cliToolId);
      }
      clause += ` AND COALESCE(instance_id, cli_tool_id, 'claude') = ?`;
      params.push(instanceId);
    } else if (instanceId) {
      clause += ` AND instance_id = ?`;
      params.push(instanceId);
    } else if (cliToolId) {
      clause += ` AND cli_tool_id = ?`;
      params.push(cliToolId);
    }

    // Issue #1685: message-type filter (prompt audit listing)
    if (messageType) {
      clause += ` AND message_type = ?`;
      params.push(messageType);
    }

    return { clause, params };
  };

  const SELECT_COLS = `SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys`;

  // Issue #1407: pair-unit paging. Resolve a timestamp cutoff so the newest `limit`
  // user turns are fully included (with all their assistant rows). This keeps the
  // rendered conversation-pair count equal to `limit` even when a single turn emits
  // many assistant rows (codex prompts/intermediate outputs). Falls back to
  // message-unit paging when no user messages exist in scope.
  if (limitUnit === 'pairs') {
    const scope = buildScope();
    const cutoffRow = db
      .prepare(
        `SELECT MIN(timestamp) AS cutoff FROM (
          SELECT timestamp ${scope.clause} AND role = 'user'
          ORDER BY timestamp DESC LIMIT ?
        )`
      )
      .get(...scope.params, limit) as { cutoff: number | null } | undefined;

    const cutoff = cutoffRow?.cutoff ?? null;
    if (cutoff !== null) {
      const full = buildScope();
      const rows = db
        .prepare(`${SELECT_COLS} ${full.clause} AND timestamp >= ? ORDER BY timestamp DESC`)
        .all(...full.params, cutoff) as ChatMessageRow[];
      return rows.map(mapChatMessage);
    }
    // No user messages in scope → fall through to message-unit behavior below.
  }

  const scope = buildScope();
  const rows = db
    .prepare(`${SELECT_COLS} ${scope.clause} ORDER BY timestamp DESC LIMIT ?`)
    .all(...scope.params, limit) as ChatMessageRow[];

  return rows.map(mapChatMessage);
}

/**
 * Fetch the most recent user-authored message for a worktree.
 */
export function getLastUserMessage(
  db: Database.Database,
  worktreeId: string
): ChatMessage | null {
  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ? AND role = 'user' ${ACTIVE_FILTER}
    ORDER BY timestamp DESC
    LIMIT 1
  `);

  const row = stmt.get(worktreeId) as ChatMessageRow | undefined;

  return row ? mapChatMessage(row) : null;
}

/**
 * Fetch the message a producer wrote under this `request_id`, if any.
 *
 * Issue #2041: the idempotency probe for a history writer that can be asked to
 * save the same turn twice — once from the event stream and once from the
 * `GET /session/:id/message` backfill that runs on every reconnect. Both derive
 * the id from the agent's own message id, so "already there" is the whole test.
 *
 * `ACTIVE_FILTER` is deliberately **not** applied. An archived row is still a
 * row that was written, and skipping it here would make "kill the session"
 * (which archives) into "re-save every turn on the next attach", which is the
 * duplication this is for.
 *
 * Scoped by worktree because `request_id` is unique per producer, not globally:
 * two worktrees talking to the same `opencode.db` see the same session, and a
 * global lookup would let the first one to save a turn suppress it for the
 * second.
 *
 * @param requestId - The producer's own id for this row
 * @returns The row, or null when nothing has been written under it
 */
export function findMessageByRequestId(
  db: Database.Database,
  worktreeId: string,
  requestId: string
): ChatMessage | null {
  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ? AND request_id = ?
    ORDER BY timestamp DESC
    LIMIT 1
  `);

  const row = stmt.get(worktreeId, requestId) as ChatMessageRow | undefined;

  return row ? mapChatMessage(row) : null;
}

/**
 * Find the user message that recorded `operationKey` (Issue #4962).
 *
 * `ACTIVE_FILTER` is deliberately not applied: an archived row is still the row
 * a send wrote, and skipping it would make a resend after recreating a session
 * type twice. `LIKE` is not used because `_` in a key matches any single
 * character there. Spaces are added on both sides so the whole key is compared,
 * never a part of another key.
 *
 * @param operationKey - The send operation key to find
 * @returns The user message row, or null when no row recorded the key
 */
export function findUserMessageByOperationKey(
  db: Database.Database,
  worktreeId: string,
  operationKey: string
): ChatMessage | null {
  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ? AND role = 'user' AND operation_keys IS NOT NULL
      AND instr(' ' || operation_keys || ' ', ' ' || ? || ' ') > 0
    ORDER BY timestamp DESC
    LIMIT 1
  `);

  const row = stmt.get(worktreeId, operationKey) as ChatMessageRow | undefined;

  return row ? mapChatMessage(row) : null;
}

/** Which rows {@link findUnkeyedUserMessages} will consider. */
export interface UserTurnCandidateQuery {
  readonly worktreeId: string;
  readonly cliToolId: CLIToolType;
  /** The agent instance; the primary instance's id equals `cliToolId`. */
  readonly instanceId: string;
  /** Oldest `timestamp` accepted, inclusive, as epoch ms. */
  readonly fromMs: number;
  /** Newest `timestamp` accepted, inclusive, as epoch ms. */
  readonly toMs: number;
  /** Cap on rows returned. Defaults to {@link USER_TURN_CANDIDATE_LIMIT}. */
  readonly limit?: number;
  /**
   * Also return the rows a RELAY delivery wrote (Issue #2392).
   *
   * Off by default, and the widening is an `OR` rather than a replacement, so a
   * caller that omits it gets #2196's query byte for byte. On, the answer may
   * contain rows that carry `relay:<ledgerId>` — see
   * {@link findUnkeyedUserMessages} for why the caller must read `requestId`
   * before it does anything to a row it got back.
   */
  readonly includeRelayDelivered?: boolean;
}

/**
 * How many candidate rows a user-row candidate lookup returns.
 *
 * The caller compares content in JavaScript, so this bounds the work rather than
 * the correctness. Twenty is far above the number of user rows one instance can
 * accumulate inside the caller's few-minute window and still small enough that
 * the query is never the expensive part of a poll.
 */
export const USER_TURN_CANDIDATE_LIMIT = 20;

/**
 * User rows for one instance that no producer has claimed yet (Issue #2196) —
 * and, on request, the one keyed row that is a duplicate of one (Issue #2392).
 *
 * The lookup behind "the operator's input is already in History — `/send` put it
 * there". A row qualifies when it is this instance's, is a `user` row, sits in
 * the caller's time window, and has **no `request_id`**: that last condition is
 * what makes the query safe to answer a *claim* with, because a row that already
 * carries a key belongs to whoever wrote it and must not be re-pointed at
 * another turn.
 *
 * Content is deliberately not compared here. "The same text" is a normalisation
 * question (trailing whitespace, `\r\n`, a composer that reflowed the body), and
 * SQL is the wrong place to decide it — see `normalizeUserTurnContent` in
 * `lib/history/user-turn-recorder`, which owns that rule and is the only thing
 * that has to change when the rule does.
 *
 * `COALESCE` on both tool columns is not defensive noise: rows written before
 * Issue #868 carry `instance_id IS NULL`, and `mapChatMessage` reads those as
 * the primary instance. A bare `instance_id = ?` would make those rows
 * invisible here while the UI still shows them, so the operator would see their
 * `/send` row *and* a second row this Issue inserted.
 *
 * `ACTIVE_FILTER` applies: an archived row has been cleared out of History, and
 * adopting one would key a turn to a row nobody can see.
 *
 * ## The one keyed row this will hand back, and only when asked
 *
 * Issue #2392. `relay-delivery` writes the answer it types into the requesting
 * session's composer as a `relay` user row keyed `relay:<ledgerId>`, and that
 * session's own transcript reader then reads the delivered body back as a prompt
 * it was handed — 662ms later, measured — and duplicated it, because the row it
 * should have recognised was keyed and therefore invisible here.
 *
 * `includeRelayDelivered` widens the predicate to `request_id IS NULL OR (a
 * relay row keyed `relay:…`)`. It is an OR and an opt-in, so no existing caller
 * sees a row it did not see before; `message_type` and the key prefix are both
 * required, because a relay *prompt* delivery is a `relay` row with no key at
 * all and stays an ordinary unkeyed candidate, while a `relay-sys:` row is
 * transcript furniture that is not the delivery.
 *
 * **A row that comes back with a `requestId` must not be claimed.** That key is
 * how `relay-service`'s `findParentRelayHops` reads the ledger back out of the
 * row (#2387), so re-pointing one at a transcript key would silently un-chain
 * every relay opened from the session. {@link setMessageRequestId}'s
 * `request_id IS NULL` predicate refuses the write in any case; the caller is
 * expected to branch on `requestId` rather than rely on that.
 *
 * @returns Candidate rows, newest first
 */
export function findUnkeyedUserMessages(
  db: Database.Database,
  query: UserTurnCandidateQuery
): ChatMessage[] {
  const keyFilter = query.includeRelayDelivered
    ? `AND (request_id IS NULL OR (message_type = 'relay' AND request_id LIKE ?))`
    : 'AND request_id IS NULL';

  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ?
      AND role = 'user'
      ${keyFilter}
      AND COALESCE(cli_tool_id, 'claude') = ?
      AND COALESCE(instance_id, cli_tool_id, 'claude') = ?
      AND timestamp >= ? AND timestamp <= ?
      ${ACTIVE_FILTER}
    ORDER BY timestamp DESC
    LIMIT ?
  `);

  const rows = stmt.all(
    query.worktreeId,
    ...(query.includeRelayDelivered ? [`${RELAY_REQUEST_ID_PREFIX}%`] : []),
    query.cliToolId,
    query.instanceId,
    query.fromMs,
    query.toMs,
    query.limit ?? USER_TURN_CANDIDATE_LIMIT
  ) as ChatMessageRow[];

  // A bare `relay:` names no ledger entry and so is not a delivery — the rule
  // `parseRelayRequestId` already states for the loop guard, applied here so the
  // two readers cannot disagree about what counts as one. A no-op without the
  // option, where nothing that comes back is keyed at all.
  return rows
    .map(mapChatMessage)
    .filter((message) => !message.requestId || parseRelayRequestId(message.requestId) !== null);
}

/**
 * Claim an unkeyed row for a producer, without touching anything else on it
 * (Issue #2196).
 *
 * A compare-and-set and not an `UPDATE … WHERE id = ?`: the `request_id IS NULL`
 * in the predicate is what makes two pollers racing on the same row safe, since
 * the loser changes nothing and is told so. {@link updateMessageContent} could
 * set the column too, but it also rewrites `content`, and rewriting the
 * operator's own words as a side effect of keying their row is exactly the
 * failure this Issue is trying not to introduce.
 *
 * @returns Whether this call is the one that claimed the row
 */
export function setMessageRequestId(
  db: Database.Database,
  messageId: string,
  requestId: string
): boolean {
  const stmt = db.prepare(`
    UPDATE chat_messages
    SET request_id = ?
    WHERE id = ? AND request_id IS NULL
  `);

  return stmt.run(requestId, messageId).changes > 0;
}

/**
 * Fetch the most recent message for a worktree (any role).
 * Used to determine if waiting for Claude's response.
 */
export function getLastMessage(
  db: Database.Database,
  worktreeId: string
): ChatMessage | null {
  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ? ${ACTIVE_FILTER}
    ORDER BY timestamp DESC
    LIMIT 1
  `);

  const row = stmt.get(worktreeId) as ChatMessageRow | undefined;

  return row ? mapChatMessage(row) : null;
}

/**
 * Archive all active messages for a worktree (logical deletion)
 * Used when killing a session to clear message history while retaining for future viewing.
 * Note: Log files are preserved for historical reference
 *
 * Issue #168: Changed from physical DELETE to logical UPDATE (archived=1)
 * Function name maintained for backward compatibility (DR1-003)
 *
 * @returns Number of archived messages
 */
export function deleteAllMessages(
  db: Database.Database,
  worktreeId: string
): number {
  const stmt = db.prepare(`
    UPDATE chat_messages
    SET archived = 1
    WHERE worktree_id = ? ${ACTIVE_FILTER}
  `);

  const result = stmt.run(worktreeId);
  logger.info('archived-all-messages', { worktreeId, count: result.changes });
  return result.changes;
}

/**
 * Delete a single message by its ID
 * Used to clean up orphaned user messages (e.g., when a user re-sends a message
 * after the previous one received no response).
 *
 * @param db - Database instance
 * @param messageId - ID of the message to delete
 * @returns True if a message was deleted, false otherwise
 *
 * Issue #4490: a row of a deleted worktree (archive ID) is history; a delete by
 * id does not reach it.
 */
export function deleteMessageById(
  db: Database.Database,
  messageId: string
): boolean {
  const stmt = db.prepare(`
    DELETE FROM chat_messages
    WHERE id = ? AND ${liveWorktreeSql('worktree_id')}
  `);

  const result = stmt.run(messageId);
  return result.changes > 0;
}

/**
 * Archive messages for a specific CLI tool in a worktree (logical deletion)
 * Issue #4: T4.2 - Individual CLI tool session termination (MF3-001)
 * Issue #168: Changed from physical DELETE to logical UPDATE (archived=1)
 *
 * Used when killing only a specific CLI tool's session to archive its message history
 * while preserving messages from other CLI tools.
 * Note: Log files are preserved for historical reference
 * Function name maintained for backward compatibility (DR1-003)
 *
 * @param db - Database instance
 * @param worktreeId - Worktree ID
 * @param cliTool - CLI tool ID to archive messages for
 * @returns Number of archived messages
 */
export function deleteMessagesByCliTool(
  db: Database.Database,
  worktreeId: string,
  cliTool: CLIToolType
): number {
  const stmt = db.prepare(`
    UPDATE chat_messages
    SET archived = 1
    WHERE worktree_id = ? AND cli_tool_id = ? ${ACTIVE_FILTER}
  `);

  const result = stmt.run(worktreeId, cliTool);
  logger.info('archived-messages-by-cli-tool', { worktreeId, cliTool, count: result.changes });
  return result.changes;
}

/**
 * Archive messages for a specific agent instance in a worktree (logical deletion).
 * Issue #868: instance-scoped counterpart of deleteMessagesByCliTool, used when
 * killing a single agent instance while preserving other instances' history.
 *
 * @param db - Database instance
 * @param worktreeId - Worktree ID
 * @param instanceId - Agent instance ID to archive messages for
 * @returns Number of archived messages
 */
export function deleteMessagesByInstance(
  db: Database.Database,
  worktreeId: string,
  instanceId: string
): number {
  const stmt = db.prepare(`
    UPDATE chat_messages
    SET archived = 1
    WHERE worktree_id = ? AND instance_id = ? ${ACTIVE_FILTER}
  `);

  const result = stmt.run(worktreeId, instanceId);
  logger.info('archived-messages-by-instance', { worktreeId, instanceId, count: result.changes });
  return result.changes;
}

/**
 * Update worktree's last user message
 */
export function updateLastUserMessage(
  db: Database.Database,
  worktreeId: string,
  message: string,
  timestamp: Date
): void {
  const stmt = db.prepare(`
    UPDATE worktrees
    SET last_user_message = ?,
        last_user_message_at = ?
    WHERE id = ?
  `);

  // Truncate message to 200 characters
  const truncatedMessage = message.substring(0, 200);
  stmt.run(truncatedMessage, timestamp.getTime(), worktreeId);
}

/**
 * Clear worktree's last user message fields
 * Issue #168: Called after archiving messages to prevent stale data in sidebar
 */
export function clearLastUserMessage(
  db: Database.Database,
  worktreeId: string
): void {
  const stmt = db.prepare(`
    UPDATE worktrees
    SET last_user_message = NULL,
        last_user_message_at = NULL
    WHERE id = ?
  `);

  stmt.run(worktreeId);
}

/**
 * Recompute worktree's last_user_message from the remaining active (non-archived)
 * user messages (Issue #1171).
 *
 * A targeted (single-instance / single-CLI) kill archives only that scope's
 * messages, so other instances' un-archived user messages may still exist. In
 * that case the sidebar's last_user_message must reflect the newest *remaining*
 * message rather than being wiped — unconditionally clearing it (the pre-#1171
 * behavior) would drop metadata that belongs to a still-running instance.
 *
 * When no active user message remains (e.g. a kill-all, or the last message was
 * the archived one), this falls back to clearing the fields — matching the old
 * behavior for that case.
 */
export function recomputeLastUserMessage(
  db: Database.Database,
  worktreeId: string
): void {
  const latest = getLastUserMessage(db, worktreeId);
  if (latest) {
    updateLastUserMessage(db, worktreeId, latest.content, latest.timestamp);
  } else {
    clearLastUserMessage(db, worktreeId);
  }
}

/** Options for getMessagesByDateRange query */
export interface GetMessagesByDateRangeOptions {
  after: Date;
  before: Date;
  includeArchived?: boolean;
}

/**
 * Get messages across all worktrees within a date range.
 * Used for daily summary generation.
 *
 * Issue #607: Cross-worktree message retrieval for daily summary
 *
 * Issue #4490: messages of a deleted worktree (archive ID) are left out, as
 * before #4490 when they went with their worktree (the daily summary's input
 * and the day's message count stay what they were).
 *
 * @param db - Database instance
 * @param options - Date range and filter options
 * @returns ChatMessage[] sorted by timestamp ASC
 */
export function getMessagesByDateRange(
  db: Database.Database,
  options: GetMessagesByDateRangeOptions
): ChatMessage[] {
  const { after, before, includeArchived = false } = options;

  let query = `
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE timestamp >= ? AND timestamp < ?
      AND ${liveWorktreeSql('worktree_id')}
  `;

  if (!includeArchived) {
    query += ` ${ACTIVE_FILTER}`;
  }

  query += ` ORDER BY timestamp ASC`;

  const stmt = db.prepare(query);
  const rows = stmt.all(after.getTime(), before.getTime()) as ChatMessageRow[];

  return rows.map(mapChatMessage);
}

/**
 * Get message by ID
 */
export function getMessageById(
  db: Database.Database,
  messageId: string
): ChatMessage | null {
  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE id = ?
  `);

  const row = stmt.get(messageId) as ChatMessageRow | undefined;

  if (!row) {
    return null;
  }

  return mapChatMessage(row);
}

/**
 * Update prompt data for a message
 */
export function updatePromptData(
  db: Database.Database,
  messageId: string,
  promptData: Record<string, unknown>
): void {
  const stmt = db.prepare(`
    UPDATE chat_messages
    SET prompt_data = ?
    WHERE id = ?
  `);

  stmt.run(JSON.stringify(promptData), messageId);
}

/**
 * Mark all pending prompts as answered for a worktree/CLI tool
 * This is called when we detect Claude has started processing (new response detected)
 * which means any pending prompts must have been answered via terminal
 *
 * @param onUpdated - Issue #2195. Invoked once per row that was actually
 *   stamped, with the row as it now reads. This sweep is the one prompt-status
 *   writer that produced no realtime frame, so a prompt card stayed "pending"
 *   in every open pane until the next history poll — up to 15s once #2195
 *   demoted that poll to a fallback. The caller supplies the broadcast rather
 *   than this module reaching for `ws-server`: the DB layer has no business
 *   importing the socket, and the two sweep callers that are *not* a poller
 *   (the worktree list/detail routes) have no room to broadcast into anyway.
 *   Throwing from the callback is the caller's problem; it is not caught here.
 */
export function markPendingPromptsAsAnswered(
  db: Database.Database,
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string,
  onUpdated?: (message: ChatMessage) => void
): number {
  // Find all pending prompt messages for this worktree/CLI tool.
  // Issue #868: When instanceId is provided, scope to that instance only;
  // otherwise fall back to the legacy cli_tool_id scoping.
  const resolvedInstanceId = instanceId ?? cliToolId;
  // Issue #2195: the full column set, not just (id, prompt_data) — `onUpdated`
  // publishes a `ChatMessage`, and re-reading each row afterwards would be a
  // second query per prompt for data this statement already has to visit.
  const selectStmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ?
      AND instance_id = ?
      AND message_type = 'prompt'
      AND json_extract(prompt_data, '$.status') = 'pending'
      ${ACTIVE_FILTER}
    ORDER BY timestamp DESC
  `);

  const rows = selectStmt.all(worktreeId, resolvedInstanceId) as ChatMessageRow[];

  if (rows.length === 0) {
    return 0;
  }

  // Update each pending prompt to answered
  const updateStmt = db.prepare(`
    UPDATE chat_messages
    SET prompt_data = ?
    WHERE id = ?
  `);

  let updatedCount = 0;
  const updated: ChatMessage[] = [];
  for (const row of rows) {
    try {
      const promptData = JSON.parse(row.prompt_data ?? 'null');
      if (!promptData || typeof promptData !== 'object') continue;
      promptData.status = 'answered';
      promptData.answer = '(answered via terminal)';
      promptData.answeredAt = new Date().toISOString();
      // Issue #1685: attribution for the audit trail. This sweep only sees
      // prompts nothing else claimed, so all that is known is that the agent
      // moved on — i.e. someone acted in the terminal.
      promptData.answeredBy = 'terminal';
      const serialized = JSON.stringify(promptData);
      updateStmt.run(serialized, row.id);
      updatedCount++;
      if (onUpdated) {
        updated.push(mapChatMessage({ ...row, prompt_data: serialized }));
      }
    } catch {
      // Skip if prompt_data is invalid JSON
    }
  }

  // Published after every write lands, so a listener that reacts by reading the
  // table back cannot observe a half-swept instance.
  for (const message of updated) {
    onUpdated?.(message);
  }

  return updatedCount;
}

/** Parameters for {@link recordAnsweredPrompt} (Issue #1685). */
export interface RecordAnsweredPromptParams {
  worktreeId: string;
  cliToolId: CLIToolType;
  /** Agent instance that was asked. Defaults to the primary instance (=== cliToolId). */
  instanceId?: string;
  /** The prompt as detected on screen at answer time. */
  promptData: PromptData;
  /** The answer that was sent to the terminal. */
  answer: string;
  /** Who resolved the prompt. */
  answeredBy: PromptAnsweredBy;
  /** Content for a newly created row; defaults to the prompt's question. */
  content?: string;
  /**
   * Epoch ms: only pending rows saved at or before it may be marked answered
   * (Issue #3706). Auto-Yes passes the start of its tick when the session was
   * relaunched while the answer was being sent — the keys went to the old
   * process, so a pending row the new process's prompt produced is not theirs.
   * Omitted, any pending row may be, as before.
   */
  pendingSavedAtOrBefore?: number;
}

/** Result of {@link recordAnsweredPrompt} (Issue #1685). */
export interface RecordAnsweredPromptResult {
  message: ChatMessage;
  /** True when no pending prompt row existed and a new (already-answered) row was created. */
  created: boolean;
}

/**
 * Persist "this prompt was just answered" to chat history (Issue #1685).
 *
 * The answer paths (Auto-Yes poller, /prompt-response) act on what is on
 * screen, not on a stored message, so the prompt they resolve may or may not
 * have been saved by the response poller yet:
 *
 * - If a pending prompt row exists for the instance, it is marked answered in
 *   place — preferring the row whose question matches the screen, falling back
 *   to the newest pending row (the two capture paths can clean text slightly
 *   differently).
 * - If none exists (the answer landed inside the response poller's interval —
 *   the exact case Issue #1685 is about), a new already-answered prompt row is
 *   created so the question/options/answer survive for the audit trail.
 */
export function recordAnsweredPrompt(
  db: Database.Database,
  params: RecordAnsweredPromptParams
): RecordAnsweredPromptResult {
  const { worktreeId, cliToolId, promptData, answer, answeredBy } = params;
  const resolvedInstanceId = params.instanceId ?? cliToolId;

  const rows = db
    .prepare(
      `
    SELECT id, prompt_data
    FROM chat_messages
    WHERE worktree_id = ?
      AND instance_id = ?
      AND message_type = 'prompt'
      AND json_extract(prompt_data, '$.status') = 'pending'
      ${ACTIVE_FILTER}
      ${params.pendingSavedAtOrBefore !== undefined ? 'AND timestamp <= ?' : ''}
    ORDER BY timestamp DESC
  `
    )
    .all(
      worktreeId,
      resolvedInstanceId,
      ...(params.pendingSavedAtOrBefore !== undefined ? [params.pendingSavedAtOrBefore] : []),
    ) as { id: string; prompt_data: string }[];

  let target: { id: string; parsed: Record<string, unknown> } | null = null;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.prompt_data) as Record<string, unknown>;
      if (!target) {
        target = { id: row.id, parsed };
      }
      if (parsed.question === promptData.question) {
        target = { id: row.id, parsed };
        break;
      }
    } catch {
      // Skip if prompt_data is invalid JSON
    }
  }

  const answeredAt = new Date().toISOString();

  if (target) {
    // Issue #3881 (review P2-2): the row keeps the reading it was saved with;
    // one saved without a reading (before #3881) takes the answerer's, so a
    // row's classification does not depend on which writer came first.
    const reading =
      target.parsed.reading === undefined && promptData.reading !== undefined ? { reading: promptData.reading } : {};
    const updated = { ...target.parsed, ...reading, status: 'answered', answer, answeredAt, answeredBy };
    updatePromptData(db, target.id, updated);
    return { message: getMessageById(db, target.id)!, created: false };
  }

  const message = createMessage(db, {
    worktreeId,
    role: 'assistant',
    content: params.content || promptData.question || '[prompt]',
    messageType: 'prompt',
    promptData: { ...promptData, status: 'answered', answer, answeredAt, answeredBy },
    timestamp: new Date(),
    cliToolId,
    instanceId: resolvedInstanceId,
  });
  return { message, created: true };
}

// ============================================================================
// Model change rows (Issue #2357)
// ============================================================================

/**
 * The `request_id` prefix a model-change row carries (Issue #2357).
 *
 * `chat_messages` has no `system` role — `role` is `user | assistant` and every
 * reader of the column branches on exactly those two — so the sentence "the
 * model changed" is stored as an assistant row and *identified* by its request
 * id instead: `model-changed:<epoch ms>`. A reader that wants to style these
 * rows differently, or a `capture --prompts`-style audit that wants to list
 * them, matches on this prefix rather than on the wording, which is localized
 * at write time and would otherwise have to be matched in every language.
 */
export const MODEL_CHANGE_REQUEST_ID_PREFIX = 'model-changed:';

/** What {@link createModelChangeMessage} needs to write one row. */
export interface CreateModelChangeMessageParams {
  worktreeId: string;
  cliToolId: CLIToolType;
  /** Resolved instance id; defaults to the primary (`=== cliToolId`). */
  instanceId?: string;
  /** The already-localized sentence the transcript shows. */
  content: string;
  /** Epoch ms of the report that carried the new model. */
  at: number;
}

/**
 * Persist "the model changed" into the instance's history (Issue #2357).
 *
 * One row per transition, written by the model edge's subscriber and nothing
 * else — the chat transcript and the History tab both read this table, so one
 * write reaches both, and the same row is what the `message` frame pushes to a
 * transcript that is open at the time.
 *
 * An assistant row, on purpose: the transcript groups an assistant row that
 * follows no user row as a standalone reply, which is the closest the schema
 * comes to a system line without a migration. The row is a `normal` message
 * (not a `prompt`), so nothing that scans for open dialogs will mistake it for
 * one, and the request id (see {@link MODEL_CHANGE_REQUEST_ID_PREFIX}) is what
 * marks it.
 */
export function createModelChangeMessage(
  db: Database.Database,
  params: CreateModelChangeMessageParams
): ChatMessage {
  return createMessage(db, {
    worktreeId: params.worktreeId,
    role: 'assistant',
    content: params.content,
    messageType: 'normal',
    timestamp: new Date(params.at),
    requestId: `${MODEL_CHANGE_REQUEST_ID_PREFIX}${params.at}`,
    cliToolId: params.cliToolId,
    instanceId: params.instanceId ?? params.cliToolId,
  });
}

// ===========================================================================
// Rowid-ordered reads for the receiving-side parent lookup (Issue #4492)
// ===========================================================================

/**
 * A chat row with the rowid SQLite assigned it.
 *
 * `rowid` is the insertion order of `chat_messages` — the one order the
 * receiving-side parent lookup may use (Issue #4492, design §2.1). A timestamp
 * is what the transcript reader copies off the agent's own file, and it can sit
 * on either side of the row written after it: a send's user row is written after
 * the body was typed, and a pulled transcript row carries the agent's time. So
 * "the rows after this request" is `rowid > ?`, never `timestamp > ?`.
 */
export interface ChatMessageWithRowId {
  rowid: number;
  message: ChatMessage;
}

/** The columns every rowid read returns, with the rowid in front. */
const ROWID_SELECT_COLS = `SELECT rowid AS rowid, id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys`;

type ChatMessageRowWithRowId = ChatMessageRow & { rowid: number };

function mapChatMessageWithRowId(row: ChatMessageRowWithRowId): ChatMessageWithRowId {
  return { rowid: row.rowid, message: mapChatMessage(row) };
}

/**
 * One active row by id, with its rowid (Issue #4492).
 *
 * `getMessageById` answers the row but not its place in the insertion order, and
 * the receiving-side lookup needs both: the request a relay delivered is the
 * rowid every "later" row is measured from. `ACTIVE_FILTER` applies — an
 * archived request is out of the History the asker can see, and a lookup that
 * still answered from it would read a conversation nobody has in front of them.
 *
 * @returns The row and its rowid, or null when there is no active row under `messageId`
 */
export function getActiveMessageWithRowId(
  db: Database.Database,
  messageId: string
): ChatMessageWithRowId | null {
  const stmt = db.prepare(`
    ${ROWID_SELECT_COLS}
    FROM chat_messages
    WHERE id = ? ${ACTIVE_FILTER}
  `);

  const row = stmt.get(messageId) as ChatMessageRowWithRowId | undefined;
  return row ? mapChatMessageWithRowId(row) : null;
}

/**
 * The read behind the receiving-side scan (Issue #4492, design §2.1): every row
 * of `worktreeId` inserted after `afterRowId`, oldest insertion first.
 *
 * Exported for the suite that pins its query plan to `idx_chat_messages_worktree`
 * (that index puts the rowid behind `worktree_id`, so this is one index range);
 * parameters `@worktreeId`, `@afterRowId`, `@limit`.
 *
 * ## Why the whole worktree and not the instance
 *
 * The scan needs to see the rows of the OTHER sessions sharing the worktree: a
 * row that belongs to another instance is what proves the asker has moved on,
 * and a query that dropped them could not tell "nobody typed" from "somebody
 * else typed". Which of the rows belong to the session is decided in JavaScript,
 * with the same `COALESCE` expression every other reader uses
 * ({@link mapChatMessage}), so the two agree about what "this instance" means.
 *
 * ## Why the cap is on rows READ
 *
 * `limit` bounds the rows this returns, not the rows of the session: a busy
 * worktree can insert thousands of another instance's rows in one turn. The
 * caller asks for one more than its own cap
 * ({@link RELAY_PARENT_SCAN_LIMIT}) so it can tell "exactly the cap" from
 * "more than the cap" — a scan that stopped early cannot answer "answering",
 * because the row that would have broken it may be the next one.
 *
 * No filter on `archived`, either: an archived row still occupies its place in
 * the order, and skipping it here would silently change what "the rows after the
 * request" means. The caller skips archived rows its own way.
 *
 * @param worktreeId - The worktree whose rows to read
 * @param afterRowId - Return rows strictly after this rowid
 * @param limit - Maximum rows to return
 * @returns The rows, ascending by rowid
 */
export function getMessagesAfterRowId(
  db: Database.Database,
  worktreeId: string,
  afterRowId: number,
  limit: number
): ChatMessageWithRowId[] {
  const stmt = db.prepare(RELAY_PARENT_RANGE_SQL);
  const rows = stmt.all({
    worktreeId,
    afterRowId,
    limit,
  }) as ChatMessageRowWithRowId[];
  return rows.map(mapChatMessageWithRowId);
}

/**
 * The one statement behind {@link getMessagesAfterRowId} (Issue #4492).
 *
 * `ORDER BY rowid` is not decoration: it is the order the answer is stated in,
 * and it is what lets SQLite walk the index instead of sorting. Exported so the
 * suite can pin the query plan.
 */
export const RELAY_PARENT_RANGE_SQL = `
  ${ROWID_SELECT_COLS}
  FROM chat_messages
  WHERE worktree_id = @worktreeId AND rowid > @afterRowId
  ORDER BY rowid
  LIMIT @limit
`;

// ===========================================================================
// Relay rows (Issue #2377)
// ===========================================================================

/**
 * The `request_id` prefix a RELAYED message carries.
 *
 * The delivered body is an ordinary user row — session B's answer, typed into
 * session A's composer — and `relay:<relayId>` is what turns that row back into
 * a pointer at the ledger entry that produced it. Two readers depend on that
 * direction:
 *
 *  - the ledger's own idempotency, because the id is also
 *    `session_relays.sent_request_id` and that column carries a UNIQUE index;
 *  - the loop guard, which asks "was the last thing this session was told a
 *    relayed message, and if so, whose?" — the answer is the parent relay, and
 *    its `hops` is what the new relay's depth is measured from.
 *
 * Same shape and same reasoning as {@link MODEL_CHANGE_REQUEST_ID_PREFIX}: a
 * prefix rather than a wording, because the wording is localized at write time.
 */
export const RELAY_REQUEST_ID_PREFIX = 'relay:';

/** The `request_id` prefix a relay SYSTEM row carries (`relay-sys:<relayId>:<kind>`). */
export const RELAY_SYSTEM_REQUEST_ID_PREFIX = 'relay-sys:';

/**
 * The request id of a relay SYSTEM row (Issue #4082): `relay-sys:<relayId>:<kind>`,
 * or `relay-sys:<relayId>:<kind>:<scope>` for a line written once per payload
 * attempt (`held`: `<payloadId>:<attemptId>`). The probe that keeps a line from
 * being written twice and the write itself both build it here, so the two
 * cannot key the same line differently. The `relay-sys:` prefix is what the
 * reply readers step over.
 */
export function relaySystemRequestId(relayId: string, kind: string, scope: string | null = null): string {
  const base = `${RELAY_SYSTEM_REQUEST_ID_PREFIX}${relayId}:${kind}`;
  return scope === null ? base : `${base}:${scope}`;
}

/** Build the relay message's request id from the ledger id. */
export function relayRequestId(relayId: string): string {
  return `${RELAY_REQUEST_ID_PREFIX}${relayId}`;
}

/**
 * The ledger id inside a relayed row's request id, or null.
 *
 * Null for every other row, including a relay SYSTEM row: those are transcript
 * furniture, not the delivery, and treating one as the delivery would let a
 * session's own "delegated, waiting" line count as an inbound relay.
 */
export function parseRelayRequestId(requestId: string | undefined | null): string | null {
  if (!requestId || !requestId.startsWith(RELAY_REQUEST_ID_PREFIX)) return null;
  const id = requestId.slice(RELAY_REQUEST_ID_PREFIX.length);
  return id === '' ? null : id;
}

/**
 * The newest user-authored row for ONE agent instance.
 *
 * {@link getLastUserMessage} answers the same question for a whole worktree,
 * which is the wrong scope for the loop guard: a worktree runs several sessions
 * and "was I asked this by a relay?" is a question about one of them.
 *
 * `matchResolvedInstance`'s expression is spelled out here rather than reused
 * through `getMessages` because this read wants the newest USER row and
 * `getMessages` bounds by rows of every role — a turn with thirty assistant
 * rows in it would push the user row out of any sane limit.
 */
export function getLastUserMessageForInstance(
  db: Database.Database,
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId: string
): ChatMessage | null {
  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ? AND role = 'user' ${ACTIVE_FILTER}
      AND COALESCE(cli_tool_id, 'claude') = ?
      AND COALESCE(instance_id, cli_tool_id, 'claude') = ?
    ORDER BY timestamp DESC
    LIMIT 1
  `);

  const row = stmt.get(worktreeId, cliToolId, instanceId) as ChatMessageRow | undefined;
  return row ? mapChatMessage(row) : null;
}

/**
 * The newest unanswered prompt row for one agent instance, or null.
 *
 * What the confirmation notice is written from. `promptData.status` is the
 * only thing consulted — the row's own wording is what the notice quotes — and
 * a row whose data is one of #1738's degraded records simply yields no options,
 * which the notice renders as a question with no choices rather than dropping.
 */
export function getLatestOpenPromptMessage(
  db: Database.Database,
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId: string
): ChatMessage | null {
  const stmt = db.prepare(`
    SELECT id, worktree_id, role, content, summary, timestamp, log_file_name, request_id, message_type, prompt_data, cli_tool_id, instance_id, archived, operation_keys
    FROM chat_messages
    WHERE worktree_id = ? AND message_type = 'prompt' ${ACTIVE_FILTER}
      AND COALESCE(cli_tool_id, 'claude') = ?
      AND COALESCE(instance_id, cli_tool_id, 'claude') = ?
    ORDER BY timestamp DESC
    LIMIT 1
  `);

  const row = stmt.get(worktreeId, cliToolId, instanceId) as ChatMessageRow | undefined;
  if (!row) return null;
  const message = mapChatMessage(row);
  return message.promptData?.status === 'answered' ? null : message;
}

/** What {@link createRelaySystemMessage} needs to write one row. */
export interface CreateRelaySystemMessageParams {
  worktreeId: string;
  cliToolId: CLIToolType;
  /** Resolved instance id; defaults to the primary (`=== cliToolId`). */
  instanceId?: string;
  /** The already-localized sentence the transcript shows. */
  content: string;
  /** The ledger row this line is about. */
  relayId: string;
  /** Which line it is; part of the request id so the four cannot collide. */
  kind: string;
  /**
   * Issue #4082: what makes this line one of several of the same kind on one
   * relay (`<payloadId>:<attemptId>` for `held`). See {@link relaySystemRequestId}.
   */
  scope?: string | null;
  /** Epoch ms. */
  at: number;
}

/**
 * Persist "this session delegated / got an answer" into the transcript (#2377).
 *
 * An assistant row with a marker request id, exactly as
 * {@link createModelChangeMessage} writes the model-change line, and for the
 * same reasons: `chat_messages` has no `system` role, the transcript groups a
 * leading assistant row as a standalone reply, and the row is `normal` so
 * nothing scanning for open dialogs mistakes it for one. Writing it here rather
 * than inventing a fourth history surface is what puts the line in the chat
 * pane AND the History tab from one write.
 *
 * Idempotent by construction at the call site: the request id is
 * `relay-sys:<relayId>:<kind>` and the callers probe
 * {@link findMessageByRequestId} before writing, so a retried delivery does not
 * leave two "waiting for the reply" lines in one transcript.
 */
export function createRelaySystemMessage(
  db: Database.Database,
  params: CreateRelaySystemMessageParams
): ChatMessage {
  return createMessage(db, {
    worktreeId: params.worktreeId,
    role: 'assistant',
    content: params.content,
    messageType: 'normal',
    timestamp: new Date(params.at),
    requestId: relaySystemRequestId(params.relayId, params.kind, params.scope ?? null),
    cliToolId: params.cliToolId,
    instanceId: params.instanceId ?? params.cliToolId,
  });
}
