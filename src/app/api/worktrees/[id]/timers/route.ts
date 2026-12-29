/**
 * Timer API endpoint
 * Issue #534: Timer-based delayed message sending
 *
 * POST   - Register a new timer
 * GET    - List timers for a worktree
 * DELETE - Cancel a timer (via ?timerId=xxx query param)
 *
 * Security:
 * - [SEC-SF-002] worktreeId typeof/non-empty check + DB existence
 * - [SEC-SF-001] timerId UUID v4 validation (DELETE)
 * - [SEC-MF-001] Fixed-string error responses in catch blocks
 * - [CON-C-002] MAX_TIMER_MESSAGE_LENGTH from timer-constants.ts
 */

import { NextRequest, NextResponse } from 'next/server';
import { readJsonObjectBody } from '@/lib/api/read-json-body';
import { isCliToolType, isValidInstanceId, isPrimaryInstance } from '@/lib/cli-tools/types';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { getWorktreeById } from '@/lib/db';
import { getAgentInstances } from '@/lib/db/agent-instances-db';
import { getDbInstance } from '@/lib/db/db-instance';
import {
  createTimer,
  getTimersByWorktree,
  getTimerById,
  getPendingTimerCountByWorktree,
} from '@/lib/db/timer-db';
import { isValidTimerDelay, MAX_TIMERS_PER_WORKTREE, MAX_TIMER_MESSAGE_LENGTH, DEFAULT_TIMER_HISTORY_LIMIT, MAX_TIMER_QUERY_LIMIT } from '@/config/timer-constants';
import { isValidUuidV4 } from '@/config/schedule-config';
import { scheduleTimer, cancelScheduledTimer } from '@/lib/timer-manager';
import { createLogger } from '@/lib/logger';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';

const logger = createLogger('api/timers');

// MAX_TIMER_MESSAGE_LENGTH imported from timer-constants.ts [CON-C-002]

/**
 * POST /api/worktrees/[id]/timers
 * Register a new timer
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);

    // [SEC-SF-002] Validate worktreeId
    if (typeof id !== 'string' || id.length === 0) {
      return NextResponse.json({ error: 'Invalid worktree ID' }, { status: 400 });
    }

    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json({ error: 'Worktree not found' }, { status: 404 });
    }

    const parsed = await readJsonObjectBody(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const { cliToolId, message, delayMs, instanceId } = body;

    // Validate cliToolId (the backing CLI tool is always a real tool type)
    if (!cliToolId || typeof cliToolId !== 'string' || !isCliToolType(cliToolId)) {
      return NextResponse.json({ error: 'Invalid agent' }, { status: 400 });
    }

    // [Issue #942] Resolve the target agent instance. When omitted (legacy
    // clients) the primary instance anchor (instanceId === cliToolId) is used.
    let resolvedInstanceId: string = cliToolId;
    if (instanceId !== undefined && instanceId !== null) {
      if (typeof instanceId !== 'string' || !isValidInstanceId(instanceId)) {
        return NextResponse.json({ error: 'Invalid agent instance' }, { status: 400 });
      }
      const registered = getAgentInstances(db, id);
      const match = registered.find((inst) => inst.id === instanceId);
      if (match) {
        // The instance must be backed by the declared CLI tool.
        if (match.cliTool !== cliToolId) {
          return NextResponse.json({ error: 'Invalid agent instance' }, { status: 400 });
        }
        resolvedInstanceId = instanceId;
      } else if (isPrimaryInstance(instanceId, cliToolId as CLIToolType)) {
        // Primary anchor (id === cliTool) is always valid even if no explicit
        // agent_instances row exists (backward compatibility).
        resolvedInstanceId = instanceId;
      } else {
        return NextResponse.json({ error: 'Invalid agent instance' }, { status: 400 });
      }
    }

    // Validate message
    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return NextResponse.json({ error: 'Invalid message' }, { status: 400 });
    }
    if (message.length > MAX_TIMER_MESSAGE_LENGTH) {
      return NextResponse.json({ error: 'Invalid message' }, { status: 400 });
    }

    // Validate delayMs [DP-001]
    if (!isValidTimerDelay(delayMs)) {
      return NextResponse.json({ error: 'Invalid delay' }, { status: 400 });
    }

    // Check pending timer limit
    const pendingCount = getPendingTimerCountByWorktree(db, id);
    if (pendingCount >= MAX_TIMERS_PER_WORKTREE) {
      return NextResponse.json({ error: 'Max timers reached' }, { status: 400 });
    }

    // Issue #2865: a timer aimed at a same-named session another CommandMate
    // server created would fire into that server's agent. Refused up front.
    const timerCliTool = CLIToolManager.getInstance().getTool(cliToolId as CLIToolType);
    const sessionName = timerCliTool.getSessionName(id, resolvedInstanceId);
    const ownership = await checkSessionOwnership(sessionName, worktree.path);
    if (ownership.verdict === 'foreign') {
      return NextResponse.json(foreignSessionErrorBody(sessionName, ownership.sessionPath, ownership.unreadable), { status: 409 });
    }

    // [Issue #539] Check if session is running (warning only, do not block registration)
    let warning: string | undefined;
    try {
      const cliTool = timerCliTool;
      const running = await cliTool.isRunning(id, resolvedInstanceId);
      if (!running) {
        warning = 'session_not_running';
      }
    } catch {
      // Session check failure is non-fatal
    }

    // Create timer in DB
    const timer = createTimer(db, {
      worktreeId: id,
      cliToolId,
      instanceId: resolvedInstanceId,
      message,
      delayMs,
    });

    // Schedule in-memory setTimeout
    const remaining = timer.scheduledSendTime - Date.now();
    scheduleTimer(timer.id, id, Math.max(0, remaining));

    return NextResponse.json({
      id: timer.id,
      worktreeId: timer.worktreeId,
      cliToolId: timer.cliToolId,
      instanceId: timer.instanceId,
      message: timer.message,
      delayMs: timer.delayMs,
      scheduledSendTime: timer.scheduledSendTime,
      status: timer.status,
      createdAt: timer.createdAt,
      ...(warning ? { warning } : {}),
    }, { status: 201 });
  } catch (error) {
    // [SEC-MF-001] Fixed-string error response
    logger.error('timer:post-error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * GET /api/worktrees/[id]/timers
 * List timers for a worktree
 * Issue #540: Supports before/limit query params for cursor-based pagination
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);

    // [SEC-SF-002] Validate worktreeId
    if (typeof id !== 'string' || id.length === 0) {
      return NextResponse.json({ error: 'Invalid worktree ID' }, { status: 400 });
    }

    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json({ error: 'Worktree not found' }, { status: 404 });
    }

    // [SEC-SF-001] Parse and validate before/limit query params (Issue #540)
    const searchParams = req.nextUrl.searchParams;

    let before: number | undefined;
    const beforeStr = searchParams.get('before');
    if (beforeStr != null) {
      const parsed = parseInt(beforeStr, 10);
      if (!isNaN(parsed) && parsed > 0 && Number.isSafeInteger(parsed)) {
        before = parsed;
      }
    }

    let limit = DEFAULT_TIMER_HISTORY_LIMIT;
    const limitStr = searchParams.get('limit');
    if (limitStr != null) {
      const parsed = parseInt(limitStr, 10);
      if (!isNaN(parsed) && parsed > 0 && Number.isSafeInteger(parsed)) {
        limit = Math.min(parsed, MAX_TIMER_QUERY_LIMIT);
      }
    }

    const allTimers = getTimersByWorktree(db, id, { before, limit });

    // hasMore detection: if DB returned limit+1 items, there are more
    const hasMore = allTimers.length > limit;
    const timers = hasMore ? allTimers.slice(0, limit) : allTimers;

    // [CON-SF-002] Omit worktreeId from GET response (client already knows it)
    return NextResponse.json({
      timers: timers.map(t => ({
        id: t.id,
        cliToolId: t.cliToolId,
        instanceId: t.instanceId,
        message: t.message,
        delayMs: t.delayMs,
        scheduledSendTime: t.scheduledSendTime,
        status: t.status,
        createdAt: t.createdAt,
        sentAt: t.sentAt,
        error: t.error,
      })),
      hasMore,
    });
  } catch (error) {
    // [SEC-MF-001] Fixed-string error response
    logger.error('timer:get-error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/worktrees/[id]/timers?timerId=xxx
 * Cancel a timer
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);

    // [SEC-SF-002] Validate worktreeId
    if (typeof id !== 'string' || id.length === 0) {
      return NextResponse.json({ error: 'Invalid worktree ID' }, { status: 400 });
    }

    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json({ error: 'Worktree not found' }, { status: 404 });
    }

    // [SEC-SF-001] Validate timerId UUID format
    const timerId = req.nextUrl.searchParams.get('timerId');
    if (!timerId || !isValidUuidV4(timerId)) {
      return NextResponse.json({ error: 'Invalid timer ID' }, { status: 400 });
    }

    // Check timer exists and belongs to this worktree [SEC-001]
    const timer = getTimerById(db, timerId);
    if (!timer || timer.worktreeId !== id) {
      return NextResponse.json({ error: 'Timer not found' }, { status: 404 });
    }

    // [SEC-MF-001] worktreeId ownership check (Issue #540)
    if (timer.worktreeId !== id) {
      return NextResponse.json({ error: 'Timer not found' }, { status: 404 });
    }

    // [CON-SF-004] Only pending timers can be cancelled
    if (timer.status !== 'pending') {
      return NextResponse.json({ error: 'Timer is not in pending status' }, { status: 409 });
    }

    // Cancel in-memory timer and update DB
    cancelScheduledTimer(timerId);

    return NextResponse.json({ success: true });
  } catch (error) {
    // [SEC-MF-001] Fixed-string error response
    logger.error('timer:delete-error', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
