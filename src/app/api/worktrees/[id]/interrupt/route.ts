/**
 * API Route: POST /api/worktrees/:id/interrupt
 * Sends Escape key to interrupt CLI tool processing
 *
 * Issue #46: エスケープを入力可能にしたい
 *
 * Issue #4684: the body's optional `operationKey` (#4673's key, one per press) is taken once the
 * targets are resolved, before any target's ownership, `isRunning` or `interrupt` — with no
 * `await` between. The same key again interrupts nothing and reads no `isRunning`: it is answered
 * with the first one's answer (`replayed: true`; a 2xx as 200), or 409
 * `SEND_OPERATION_IN_PROGRESS` past the wait. The key is kept even when the first interrupted
 * nothing. A body with no key (the CLI's `commandmate interrupt`) is answered as before.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById, getAgentInstance } from '@/lib/db';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';
import { collectFanOutTargets } from '@/lib/session/session-fan-out-targets';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { createLogger, generateRequestId } from '@/lib/logger';
import { CLI_TOOL_IDS, isCliToolType, isValidInstanceId, type CLIToolType } from '@/lib/cli-tools/types';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { readOptionalJsonObjectBody } from '@/lib/api/read-json-body';
import { claimSendOperation } from '@/lib/session/send-operation-keys';
import {
  answerClaimedOperation,
  finishRouteOperation,
  readOperationKeyField,
  routeOperationFingerprint,
  withoutOperationKey,
  type KeyRouteOperationState,
} from '@/lib/session/send-operation-route';

const logger = createLogger('interrupt');

interface InterruptRequest {
  cliToolId?: CLIToolType;
  instanceId?: string;  // Issue #868: target a specific agent instance (defaults to primary)
  operationKey?: unknown;  // Issue #4684: one press's key (`types/send-operation-key`)
}

interface InterruptResult {
  cliToolId: CLIToolType;
  instanceId: string;
  sessionName: string;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: requestedWorktreeId } = await params;
  const worktreeId = canonicalWorktreeId(requestedWorktreeId);
  const requestId = generateRequestId();
  const log = logger.withContext({ worktreeId, requestId });

  log.info('interrupt:request');

  const operation: KeyRouteOperationState = { first: null };
  let response: NextResponse | undefined;
  try {
    try {
      response = await answerInterrupt(request, worktreeId, log, operation);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      log.error('interrupt:error', { error: errorMessage });

      response = NextResponse.json(
        { error: 'Failed to send interrupt' },
        { status: 500 }
      );
    }
    return response;
  } finally {
    // Issue #4684: the key this request took is kept with its final answer — also when making
    // the answer threw (none, then: kept as a 500 whose delivery is unknown).
    await finishRouteOperation(operation, response);
  }
}

async function answerInterrupt(
  request: NextRequest,
  worktreeId: string,
  log: ReturnType<typeof logger.withContext>,
  operation: KeyRouteOperationState,
): Promise<NextResponse> {
  const db = getDbInstance();

  // 1. Worktree存在確認
  const worktree = getWorktreeById(db, worktreeId);
  if (!worktree) {
    log.warn('interrupt:worktree_not_found');
    return NextResponse.json(
      { error: `Worktree '${worktreeId}' not found` },
      { status: 404 }
    );
  }

  // 2. リクエストボディを取得
  const parsed = await readOptionalJsonObjectBody<InterruptRequest>(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  // Issue #868: validate the optional instance selector (embedded in session names).
  if (body.instanceId !== undefined && !isValidInstanceId(body.instanceId)) {
    return NextResponse.json(
      { error: 'Invalid instanceId parameter' },
      { status: 400 }
    );
  }

  // Issue #4684: the key's shape, before the targets are resolved (nothing kept).
  const operationKey = readOperationKeyField(body as Record<string, unknown>);
  if (!operationKey.ok) return operationKey.response;

  const manager = CLIToolManager.getInstance();
  const interrupted: InterruptResult[] = [];

  // 3. 指定されたCLIツール/インスタンスまたは全てに中断を送信
  // Issue #868: build the (cliToolId, instanceId) target list. The primary
  // instance uses instanceId === cliToolId (backward compatible).
  const targets: Array<{ cliToolId: CLIToolType; instanceId: string }> = [];

  if (body.instanceId) {
    // Single-instance interrupt: resolve the backing CLI tool.
    const known = getAgentInstance(db, worktreeId, body.instanceId);
    const resolvedTool: CLIToolType | null =
      (body.cliToolId ?? null)
      ?? (known ? known.cliTool : null)
      ?? (isCliToolType(body.instanceId) ? body.instanceId : null);
    if (!resolvedTool) {
      return NextResponse.json(
        { error: 'Could not resolve CLI tool for the specified instance. Provide cliToolId.' },
        { status: 400 }
      );
    }
    targets.push({ cliToolId: resolvedTool, instanceId: body.instanceId });
  } else {
    // Issue #368: Use CLI_TOOL_IDS instead of hardcoded array (DRY)
    const targetToolIds: readonly CLIToolType[] = body.cliToolId
      ? [body.cliToolId]
      : CLI_TOOL_IDS;
    targets.push(...collectFanOutTargets(db, worktreeId, targetToolIds));
  }

  // Issue #4684: the key, taken here — after the targets, before any target's ownership,
  // `isRunning` and `interrupt` (Q7: the first request reads `isRunning` right before it
  // interrupts, as today; a second one reads none). No `await` between the look and the take.
  // The fingerprint is the body and the route: the resolved targets are not in it (E5).
  if (operationKey.operationKey !== undefined) {
    const claim = claimSendOperation(
      { worktreeId, operationKey: operationKey.operationKey },
      routeOperationFingerprint('interrupt', withoutOperationKey(body as Record<string, unknown>)),
      { keepWhenNotSent: true },
    );
    if (claim.kind === 'first') operation.first = claim;
    else if (claim.kind !== 'untracked') return answerClaimedOperation(claim);
  }

  // Issue #2865: a same-named session another CommandMate server created
  // (`#{session_path}` is not this worktree) is skipped, never interrupted.
  const skippedForeign: Array<{ sessionName: string; sessionPath: string | null; unreadable?: true }> = [];
  for (const { cliToolId, instanceId } of targets) {
    const cliTool = manager.getTool(cliToolId);
    const sessionName = cliTool.getSessionName(worktreeId, instanceId);
    const ownership = await checkSessionOwnership(sessionName, worktree.path);
    if (ownership.verdict === 'foreign') {
      skippedForeign.push({ sessionName, sessionPath: ownership.sessionPath, unreadable: ownership.unreadable });
      continue;
    }

    const isRunning = await cliTool.isRunning(worktreeId, instanceId);

    if (isRunning) {
      log.debug('interrupt:sending', { cliToolId, sessionName });

      await cliTool.interrupt(worktreeId, instanceId);

      interrupted.push({ cliToolId, instanceId, sessionName });
      log.info('interrupt:sent', { cliToolId, sessionName });
    }
  }

  // 4. 結果を返却
  if (interrupted.length === 0 && skippedForeign.length > 0) {
    const [first] = skippedForeign;
    return NextResponse.json(
      {
        ...foreignSessionErrorBody(first.sessionName, first.sessionPath, first.unreadable),
        skippedForeignSessions: skippedForeign.map((s) => s.sessionName),
      },
      { status: 409 }
    );
  }
  if (interrupted.length === 0) {
    log.warn('interrupt:no_active_sessions');
    return NextResponse.json(
      { error: 'No active sessions found' },
      { status: 404 }
    );
  }

  log.info('interrupt:success', { interruptedCount: interrupted.length });

  return NextResponse.json(
    {
      success: true,
      message: `Interrupt sent to ${interrupted.length} session(s)`,
      interrupted,
      ...(skippedForeign.length > 0
        ? { skippedForeignSessions: skippedForeign.map((s) => s.sessionName) }
        : {}),
    },
    { status: 200 }
  );
}
