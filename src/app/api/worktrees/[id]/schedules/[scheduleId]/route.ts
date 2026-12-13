/**
 * API Route: /api/worktrees/:id/schedules/:scheduleId
 * GET: Get a specific schedule
 * PUT: Update a schedule
 * DELETE: Delete a schedule
 *
 * Issue #294: Schedule execution feature
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById } from '@/lib/db';
import { isValidWorktreeId } from '@/lib/security/path-validator';
import {
  isValidUuidV4,
  MAX_SCHEDULE_NAME_LENGTH,
  MAX_SCHEDULE_MESSAGE_LENGTH,
} from '@/config/schedule-config';
import { ALLOWED_CLI_TOOLS } from '@/lib/session/claude-executor';
import { isValidCronExpression } from '@/config/cmate-constants';
import { createLogger } from '@/lib/logger';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { readOptionalJsonObjectBody } from '@/lib/api/read-json-body';

const logger = createLogger('api/schedules');

/**
 * GET /api/worktrees/:id/schedules/:scheduleId
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; scheduleId: string }> }
) {
  try {
    const { id: requestedWorktreeId, scheduleId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    if (!isValidWorktreeId(id)) {
      return NextResponse.json({ error: 'Invalid worktree ID format' }, { status: 400 });
    }
    if (!isValidUuidV4(scheduleId)) {
      return NextResponse.json({ error: 'Invalid schedule ID format' }, { status: 400 });
    }

    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json({ error: `Worktree '${id}' not found` }, { status: 404 });
    }

    const schedule = db.prepare(
      'SELECT * FROM scheduled_executions WHERE id = ? AND worktree_id = ?'
    ).get(scheduleId, id);

    if (!schedule) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 });
    }

    return NextResponse.json({ schedule }, { status: 200 });
  } catch (error) {
    logger.error('error-fetching-schedule:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Failed to fetch schedule' }, { status: 500 });
  }
}

/**
 * PUT /api/worktrees/:id/schedules/:scheduleId
 * Updates a schedule
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; scheduleId: string }> }
) {
  try {
    const { id: requestedWorktreeId, scheduleId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    if (!isValidWorktreeId(id)) {
      return NextResponse.json({ error: 'Invalid worktree ID format' }, { status: 400 });
    }
    if (!isValidUuidV4(scheduleId)) {
      return NextResponse.json({ error: 'Invalid schedule ID format' }, { status: 400 });
    }

    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json({ error: `Worktree '${id}' not found` }, { status: 404 });
    }

    const existing = db.prepare(
      'SELECT * FROM scheduled_executions WHERE id = ? AND worktree_id = ?'
    ).get(scheduleId, id);

    if (!existing) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 });
    }

    const parsed = await readOptionalJsonObjectBody(request);

    if (!parsed.ok) return parsed.response;

    const body = parsed.body;
    const { cronExpression, cliToolId, enabled } = body;

    // Trim string fields if provided
    const name = body.name !== undefined ? (typeof body.name === 'string' ? body.name.trim() : '') : undefined;
    const message = body.message !== undefined ? (typeof body.message === 'string' ? body.message.trim() : '') : undefined;

    // Validate optional fields
    if (name !== undefined && (!name || name.length > MAX_SCHEDULE_NAME_LENGTH)) {
      return NextResponse.json({ error: `name must be a non-empty string of ${MAX_SCHEDULE_NAME_LENGTH} characters or less` }, { status: 400 });
    }
    if (message !== undefined && (!message || message.length > MAX_SCHEDULE_MESSAGE_LENGTH)) {
      return NextResponse.json({ error: `message must be a non-empty string of ${MAX_SCHEDULE_MESSAGE_LENGTH} characters or less` }, { status: 400 });
    }
    if (cronExpression !== undefined) {
      if (typeof cronExpression !== 'string' || !isValidCronExpression(cronExpression)) {
        return NextResponse.json({ error: 'Invalid cron expression format' }, { status: 400 });
      }
    }
    if (cliToolId !== undefined && !ALLOWED_CLI_TOOLS.has(cliToolId)) {
      return NextResponse.json({ error: 'Invalid CLI tool' }, { status: 400 });
    }

    const now = Date.now();

    // Build update fields
    const updates: string[] = [];
    const values: unknown[] = [];

    if (name !== undefined) { updates.push('name = ?'); values.push(name); }
    if (message !== undefined) { updates.push('message = ?'); values.push(message); }
    if (cronExpression !== undefined) { updates.push('cron_expression = ?'); values.push(cronExpression); }
    if (cliToolId !== undefined) { updates.push('cli_tool_id = ?'); values.push(cliToolId); }
    if (enabled !== undefined) { updates.push('enabled = ?'); values.push(enabled ? 1 : 0); }

    if (updates.length === 0) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    updates.push('updated_at = ?');
    values.push(now);
    values.push(scheduleId);
    values.push(id);

    db.prepare(
      `UPDATE scheduled_executions SET ${updates.join(', ')} WHERE id = ? AND worktree_id = ?`
    ).run(...values);

    const updated = db.prepare(
      'SELECT * FROM scheduled_executions WHERE id = ? AND worktree_id = ?'
    ).get(scheduleId, id);

    return NextResponse.json({ schedule: updated }, { status: 200 });
  } catch (error) {
    logger.error('error-updating-schedule:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Failed to update schedule' }, { status: 500 });
  }
}

/**
 * DELETE /api/worktrees/:id/schedules/:scheduleId
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; scheduleId: string }> }
) {
  try {
    const { id: requestedWorktreeId, scheduleId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    if (!isValidWorktreeId(id)) {
      return NextResponse.json({ error: 'Invalid worktree ID format' }, { status: 400 });
    }
    if (!isValidUuidV4(scheduleId)) {
      return NextResponse.json({ error: 'Invalid schedule ID format' }, { status: 400 });
    }

    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json({ error: `Worktree '${id}' not found` }, { status: 404 });
    }

    // Issue #4490: execution_logs no longer CASCADE from the schedule (a run is
    // history and outlives a deleted worktree), so a person deleting a schedule
    // deletes its runs here, in the same transaction — what the CASCADE did.
    const result = db.transaction(() => {
      const deleted = db.prepare(
        'DELETE FROM scheduled_executions WHERE id = ? AND worktree_id = ?'
      ).run(scheduleId, id);
      if (deleted.changes > 0) {
        db.prepare('DELETE FROM execution_logs WHERE schedule_id = ?').run(scheduleId);
      }
      return deleted;
    })();

    if (result.changes === 0) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    logger.error('error-deleting-schedule:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Failed to delete schedule' }, { status: 500 });
  }
}
