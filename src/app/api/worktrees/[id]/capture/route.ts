/**
 * Terminal Capture API endpoint
 * Captures current tmux session output
 *
 * Issue #393: Security hardening
 * - isCliToolType() validation (D1-001)
 * - getWorktreeById() DB existence check (D1-002)
 * - CLIToolManager-based session name (D1-003)
 * - Session auto-creation removed; 404 on missing session (D1-004, R4F007)
 * - lines parameter 4-stage validation (D1-005, R1F010)
 * - Fixed-string error responses (D1-007, R4F002/R4F006/R4F007)
 */

import { NextRequest, NextResponse } from 'next/server';
import { readJsonObjectBody } from '@/lib/api/read-json-body';
import { isCliToolType, isValidInstanceId } from '@/lib/cli-tools/types';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { getWorktreeById } from '@/lib/db';
import { getDbInstance } from '@/lib/db/db-instance';
import { capturePane } from '@/lib/tmux/tmux';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';
import { createLogger } from '@/lib/logger';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';

const logger = createLogger('api/capture');

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    const parsed = await readJsonObjectBody(req);
    if (!parsed.ok) return parsed.response;
    const { cliToolId, lines = 1000, instanceId } = parsed.body;

    // Validate cliToolId against known CLI tool types
    if (!cliToolId || typeof cliToolId !== 'string' || !isCliToolType(cliToolId)) {
      return NextResponse.json(
        { error: 'Invalid cliToolId parameter' },
        { status: 400 }
      );
    }

    // Issue #868: optional instanceId selects a specific agent instance. When
    // omitted, the primary instance (=== cliToolId) is used. Validate format
    // since it is embedded in the tmux session name.
    if (instanceId !== undefined && (typeof instanceId !== 'string' || !isValidInstanceId(instanceId))) {
      return NextResponse.json(
        { error: 'Invalid instanceId parameter' },
        { status: 400 }
      );
    }

    // Validate lines parameter: type, integer, range [1, 100000]
    if (typeof lines !== 'number' || !Number.isInteger(lines) || lines < 1 || lines > 100000) {
      return NextResponse.json(
        { error: 'Invalid lines parameter: must be an integer between 1 and 100000' },
        { status: 400 }
      );
    }
    const safeLines = Math.floor(lines); // redundant after isInteger check; kept as defense-in-depth

    // Verify worktree exists in DB
    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json(
        { error: 'Worktree not found' },
        { status: 404 }
      );
    }

    // Derive session name via CLIToolManager (validates via BaseCLITool.getSessionName)
    const manager = CLIToolManager.getInstance();
    const cliTool = manager.getTool(cliToolId);
    const sessionName = cliTool.getSessionName(id, instanceId);

    // Issue #2865: a same-named session another server created is not ours to read.
    const ownership = await checkSessionOwnership(sessionName, worktree.path);
    if (ownership.verdict === 'foreign') {
      return NextResponse.json(foreignSessionErrorBody(sessionName, ownership.sessionPath, ownership.unreadable), { status: 409 });
    }

    // No auto-creation; return 404 if session does not exist
    if (ownership.verdict === 'absent') {
      return NextResponse.json(
        { error: 'Session not found. Start one first, for example with `commandmate send <worktree-id> "message"`.' },
        { status: 404 }
      );
    }

    // Capture current output
    const output = await capturePane(sessionName, safeLines);

    return NextResponse.json({ output });
  } catch (error) {
    // Fixed-string error response (no internal details exposed to client)
    logger.error('capture-api-error:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: 'Failed to capture terminal output' },
      { status: 500 }
    );
  }
}
