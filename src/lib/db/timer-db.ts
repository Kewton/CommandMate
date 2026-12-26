/**
 * Timer database operations
 * Issue #534: CRUD operations for timer_messages table
 *
 * [DP-002] Located in src/lib/db/ alongside other DB modules.
 * Follows same patterns as memo-db.ts, chat-db.ts, session-db.ts.
 */

import { liveWorktreeSql } from './migrations/worktree-archive';
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import type { TimerStatus } from '@/config/timer-constants';
import {
  DEFAULT_TIMER_HISTORY_LIMIT,
  TIMER_DELIVERY_UNKNOWN_PREFIX,
  TIMER_STUCK_SENDING_RECOVERY_ERROR_LEGACY,
} from '@/config/timer-constants';

// =============================================================================
// Types
// =============================================================================

/** Timer message model (camelCase for API/client use) */
export interface TimerMessage {
  id: string;
  worktreeId: string;
  cliToolId: string;
  /**
   * Agent instance the timer targets (Issue #942). For the primary instance and
   * legacy rows this equals `cliToolId` (the primary anchor: `id === cliTool`).
   */
  instanceId: string;
  message: string;
  delayMs: number;
  scheduledSendTime: number;
  status: TimerStatus;
  createdAt: number;
  sentAt: number | null;
  /**
   * Failure reason for `failed` timers (Issue #1107). NULL for every other
   * status and for rows created before the v40 migration.
   */
  error: string | null;
}

/** Parameters for creating a new timer */
export interface CreateTimerParams {
  worktreeId: string;
  cliToolId: string;
  /** Target agent instance (Issue #942). Defaults to the primary (`cliToolId`). */
  instanceId?: string;
  message: string;
  delayMs: number;
}

/** Options for getTimersByWorktree query (Issue #540) */
export interface GetTimerOptions {
  /** Cursor: return timers with created_at < before (millisecond timestamp) */
  before?: number;
  /** Maximum number of timers to return (default: DEFAULT_TIMER_HISTORY_LIMIT) */
  limit?: number;
}

// =============================================================================
// Internal Types
// =============================================================================

/** Database row type (snake_case) */
interface TimerMessageRow {
  id: string;
  worktree_id: string;
  cli_tool_id: string;
  /** Nullable for rows created before the v35 migration (Issue #942). */
  instance_id: string | null;
  message: string;
  delay_ms: number;
  scheduled_send_time: number;
  status: string;
  created_at: number;
  sent_at: number | null;
  /** Nullable failure reason (Issue #1107). NULL for pre-v40 rows. */
  error: string | null;
}

// =============================================================================
// SQL Constants (DRY: single source for column list)
// =============================================================================

/** SELECT column list for timer_messages queries */
const TIMER_COLUMNS = 'id, worktree_id, cli_tool_id, instance_id, message, delay_ms, scheduled_send_time, status, created_at, sent_at, error';

/**
 * Fixed reason stored on timers recovered from a stuck 'sending' state after a
 * server restart (Issue #1107). The original failure reason is unknowable at
 * recovery time, so a stable English marker is used (shown verbatim in the UI,
 * mirroring the Schedule side's raw `result`). The send was in flight across the
 * restart, so Issue #4732 marks its delivery as unknown.
 */
export const STUCK_SENDING_RECOVERY_ERROR =
  `${TIMER_DELIVERY_UNKNOWN_PREFIX}${TIMER_STUCK_SENDING_RECOVERY_ERROR_LEGACY}`;

// =============================================================================
// Row Mapping
// =============================================================================

/** Map database row to TimerMessage model */
function mapRow(row: TimerMessageRow): TimerMessage {
  return {
    id: row.id,
    worktreeId: row.worktree_id,
    cliToolId: row.cli_tool_id,
    // Legacy rows (pre-v35) have NULL instance_id → fall back to the primary
    // instance anchor (instanceId === cliToolId).
    instanceId: row.instance_id ?? row.cli_tool_id,
    message: row.message,
    delayMs: row.delay_ms,
    scheduledSendTime: row.scheduled_send_time,
    status: row.status as TimerStatus,
    createdAt: row.created_at,
    sentAt: row.sent_at,
    error: row.error ?? null,
  };
}

// =============================================================================
// CRUD Operations
// =============================================================================

/**
 * Create a new timer entry.
 * Generates UUID, computes scheduledSendTime = now + delayMs.
 */
export function createTimer(
  db: Database.Database,
  params: CreateTimerParams
): TimerMessage {
  const id = randomUUID();
  const now = Date.now();
  const scheduledSendTime = now + params.delayMs;
  // Default to the primary instance anchor when no instance is specified.
  const instanceId = params.instanceId ?? params.cliToolId;

  const stmt = db.prepare(`
    INSERT INTO timer_messages (id, worktree_id, cli_tool_id, instance_id, message, delay_ms, scheduled_send_time, status, created_at, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
  `);

  stmt.run(
    id,
    params.worktreeId,
    params.cliToolId,
    instanceId,
    params.message,
    params.delayMs,
    scheduledSendTime,
    now
  );

  return {
    id,
    worktreeId: params.worktreeId,
    cliToolId: params.cliToolId,
    instanceId,
    message: params.message,
    delayMs: params.delayMs,
    scheduledSendTime,
    status: 'pending',
    createdAt: now,
    sentAt: null,
    // error column defaults to NULL (not listed in the INSERT above).
    error: null,
  };
}

/**
 * Get timers for a worktree (all statuses), ordered by created_at DESC.
 * Issue #540: Supports optional pagination via GetTimerOptions.
 * Returns up to limit+1 rows for hasMore detection by the caller.
 */
export function getTimersByWorktree(
  db: Database.Database,
  worktreeId: string,
  options?: GetTimerOptions
): TimerMessage[] {
  const { before, limit = DEFAULT_TIMER_HISTORY_LIMIT } = options ?? {};

  let sql = `SELECT ${TIMER_COLUMNS} FROM timer_messages WHERE worktree_id = ?`;
  const params: (string | number)[] = [worktreeId];

  if (before !== undefined) {
    sql += ` AND created_at < ?`;
    params.push(before);
  }

  sql += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(limit + 1); // fetch limit+1 for hasMore detection

  const stmt = db.prepare(sql);
  const rows = stmt.all(...params) as TimerMessageRow[];
  return rows.map(mapRow);
}

/**
 * Get a single timer by ID.
 */
export function getTimerById(
  db: Database.Database,
  id: string
): TimerMessage | undefined {
  const stmt = db.prepare(`
    SELECT ${TIMER_COLUMNS}
    FROM timer_messages
    WHERE id = ?
  `);

  const row = stmt.get(id) as TimerMessageRow | undefined;
  return row ? mapRow(row) : undefined;
}

/**
 * Get all pending timers (for server restart recovery).
 */
export function getPendingTimers(
  db: Database.Database
): TimerMessage[] {
  const stmt = db.prepare(`
    SELECT ${TIMER_COLUMNS}
    FROM timer_messages
    WHERE status = 'pending'
    ORDER BY scheduled_send_time ASC
  `);

  const rows = stmt.all() as TimerMessageRow[];
  return rows.map(mapRow);
}

/**
 * Update timer status. Optionally set sentAt timestamp and/or a failure reason.
 *
 * Issue #1107: `error` is a trailing optional argument so existing 3-arg
 * (status-only) and 4-arg (status + sentAt) call sites are unchanged. Only the
 * `failed` transition passes a reason; it is written to the `error` column.
 */
export function updateTimerStatus(
  db: Database.Database,
  id: string,
  status: TimerStatus,
  sentAt?: number,
  error?: string
): void {
  const sets: string[] = ['status = ?'];
  const params: (string | number)[] = [status];

  if (sentAt !== undefined) {
    sets.push('sent_at = ?');
    params.push(sentAt);
  }
  if (error !== undefined) {
    sets.push('error = ?');
    params.push(error);
  }

  params.push(id);
  db.prepare(`UPDATE timer_messages SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

/**
 * Cancel a pending timer (set status to 'cancelled').
 * Returns true if timer was cancelled, false if not found or not pending.
 */
export function cancelTimer(
  db: Database.Database,
  id: string
): boolean {
  const result = db.prepare(`
    UPDATE timer_messages SET status = 'cancelled' WHERE id = ? AND status = 'pending'
  `).run(id);

  return result.changes > 0;
}

/**
 * Cancel all pending timers for a worktree.
 * Returns the number of cancelled timers.
 */
export function cancelTimersByWorktree(
  db: Database.Database,
  worktreeId: string
): number {
  const result = db.prepare(`
    UPDATE timer_messages SET status = 'cancelled' WHERE worktree_id = ? AND status = 'pending'
  `).run(worktreeId);

  return result.changes;
}

/**
 * Get count of pending timers for a worktree (for MAX_TIMERS_PER_WORKTREE check).
 */
export function getPendingTimerCountByWorktree(
  db: Database.Database,
  worktreeId: string
): number {
  const result = db.prepare(`
    SELECT COUNT(*) as count FROM timer_messages WHERE worktree_id = ? AND status = 'pending'
  `).get(worktreeId) as { count: number };

  return result.count;
}

// =============================================================================
// Cleanup Operations (Issue #540)
// =============================================================================

/**
 * Delete non-pending, non-sending timers older than retentionDays.
 * [SF-001] Pure DB function for testability.
 * @param now - The time (ms) the cutoff is counted back from; defaults to Date.now() (Issue #4544).
 * @returns Number of deleted timers.
 */
export function cleanupOldTimers(
  db: Database.Database,
  retentionDays: number,
  now: number = Date.now()
): number {
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  // Issue #4490 (Q7): a timer of a deleted worktree is history, kept until the
  // archive's own retention (PR2) decides; this sweep leaves it.
  const result = db.prepare(`
    DELETE FROM timer_messages
    WHERE status NOT IN ('pending', 'sending')
      AND created_at < ?
      AND ${liveWorktreeSql('worktree_id')}
  `).run(cutoff);

  return result.changes;
}

/**
 * Delete all non-pending timers for a worktree (manual clear).
 * Pending timers are preserved.
 * @returns Number of deleted timers.
 */
export function clearTimerHistory(
  db: Database.Database,
  worktreeId: string
): number {
  const result = db.prepare(`
    DELETE FROM timer_messages
    WHERE worktree_id = ?
      AND status NOT IN ('pending', 'sending')
  `).run(worktreeId);

  return result.changes;
}

/**
 * Recover stuck 'sending' timers to 'failed' (server crash recovery).
 * @returns Number of recovered timers.
 */
export function recoverStuckSendingTimers(
  db: Database.Database
): number {
  // Issue #1107: record a stable recovery reason so the failure is explainable
  // in the detail modal (the true cause is lost across the restart).
  const result = db.prepare(`
    UPDATE timer_messages SET status = 'failed', error = ? WHERE status = 'sending'
  `).run(STUCK_SENDING_RECOVERY_ERROR);

  return result.changes;
}
