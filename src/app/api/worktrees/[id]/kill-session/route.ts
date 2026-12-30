/**
 * API Route: POST /api/worktrees/:id/kill-session
 * Kills CLI tool sessions for a worktree
 *
 * Query parameters:
 * - cliTool: Optional. If specified, kills only that CLI tool's session.
 *            If not specified, kills all sessions (backward compatible).
 *
 * Issue #4: Added individual session termination support
 * Issue #3182: disables Auto-Yes for the killed instances
 * Issue #3179: clears the "starting" record of the killed instances
 * Issue #1905: kills through `ICLITool.killSession`, not `lib/tmux` directly
 * Issue #3993: records each successful kill in the session-kill ledger
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById, deleteSessionState, deleteAllMessages, deleteMessagesByCliTool, deleteMessagesByInstance, recomputeLastUserMessage } from '@/lib/db';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { broadcast } from '@/lib/ws-server';
import { CLI_TOOL_IDS, isValidInstanceId, type CLIToolType } from '@/lib/cli-tools/types';
import {
  resolveSessionTargetStrict,
} from '@/lib/session/resolve-session-target';
import { collectFanOutTargets } from '@/lib/session/session-fan-out-targets';
import { sessionTargetConflictResponse } from '@/lib/session/session-target-conflict-response';
import { releaseAutoYes } from '@/lib/auto-yes-lifecycle';
import { clearSessionStarting } from '@/lib/session/session-starting-state';
import { createLogger } from '@/lib/logger';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { forgetLaunchRoleEvidence } from '@/lib/session/role-launch';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';
import {
  appendSessionKillRecord,
  SESSION_KILL_LEDGER_VERSION,
} from '@/lib/verification/session-kill-ledger';

const logger = createLogger('api/kill-session');

/**
 * Issue #4716: destination keys must travel in the query, never in the body.
 * Not exported: a route module only exports handlers and segment config.
 */
const KILL_SESSION_BODY_TARGET_KEYS = ['instanceId', 'instance', 'cliTool', 'cliToolId'] as const;
const KILL_SESSION_MAX_BODY_BYTES = 64 * 1024;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    const db = getDbInstance();

    // Check if worktree exists
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json(
        { error: `Worktree '${id}' not found` },
        { status: 404 }
      );
    }

    // Get cliTool from query parameter (Issue #4: individual session termination)
    const cliToolParam = request.nextUrl.searchParams.get('cliTool');
    const targetCliTool = cliToolParam as CLIToolType | null;

    // Validate cliTool parameter if provided
    if (targetCliTool && !CLI_TOOL_IDS.includes(targetCliTool)) {
      return NextResponse.json(
        { error: `Invalid cliTool: '${targetCliTool}'. Valid values: ${CLI_TOOL_IDS.join(', ')}` },
        { status: 400 }
      );
    }

    // Issue #868: optional instance query param scopes the kill to a single
    // agent instance. The primary instance uses instanceId === cliToolId.
    const instanceParam = request.nextUrl.searchParams.get('instance');
    if (instanceParam && !isValidInstanceId(instanceParam)) {
      return NextResponse.json(
        { error: 'Invalid instance parameter' },
        { status: 400 }
      );
    }

    // Issue #4716: the destination is read from the query only. The body check
    // runs after the query-shape checks and before destination resolution. An
    // absent or empty body (the CLI and the screen send `Content-Type:
    // application/json` with no body) stays as before. A body over 64 KiB, a
    // body that is not valid UTF-8, a non-empty body that is not a JSON object,
    // or a body that carries a destination key is refused before ownership,
    // isRunning, kill, Auto-Yes, starting-state, ledger, message or broadcast
    // side effects.
    const declaredLength = Number(request.headers.get('content-length'));
    if (declaredLength > KILL_SESSION_MAX_BODY_BYTES) {
      return NextResponse.json(
        { error: 'Invalid request body' },
        { status: 400 }
      );
    }
    const rawBytes = await request.arrayBuffer();
    if (rawBytes.byteLength > KILL_SESSION_MAX_BODY_BYTES) {
      return NextResponse.json(
        { error: 'Invalid request body' },
        { status: 400 }
      );
    }
    let rawBody: string;
    try {
      rawBody = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(rawBytes));
    } catch {
      return NextResponse.json(
        { error: 'Invalid request body' },
        { status: 400 }
      );
    }
    if (rawBody.trim().length > 0) {
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        return NextResponse.json(
          { error: 'Invalid request body' },
          { status: 400 }
        );
      }
      if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
        return NextResponse.json(
          { error: 'Invalid request body' },
          { status: 400 }
        );
      }
      if (
        KILL_SESSION_BODY_TARGET_KEYS.some((key) =>
          Object.prototype.hasOwnProperty.call(parsedBody, key)
        )
      ) {
        return NextResponse.json(
          { error: 'Session target must be specified in the query, not the request body' },
          { status: 400 }
        );
      }
    }

    // Get CLI tool manager
    const manager = CLIToolManager.getInstance();

    // Build the list of (cliToolId, instanceId) pairs to kill.
    const targets: Array<{ cliToolId: CLIToolType; instanceId: string }> = [];

    if (instanceParam) {
      // Issue #1925: single-instance kill resolves through the one shared
      // resolver (design §4 D5). This route used to inline its own chain with
      // the explicit `?cliTool` ahead of the roster and no contradiction check,
      // so `--instance codex --cliTool claude` silently killed (or failed to
      // find) a Claude session under an instance the roster calls codex. The
      // roster now wins and the contradiction is refused: killing is a side
      // effect, so guessing which of the two declarations was meant is not an
      // option (DR2-009 / DR3-015).
      const resolution = resolveSessionTargetStrict(db, id, {
        instanceId: instanceParam,
        requestedCliTool: targetCliTool ?? undefined,
      });
      if (!resolution.ok) {
        return sessionTargetConflictResponse(resolution.conflict);
      }
      targets.push({
        cliToolId: resolution.target.cliToolId,
        instanceId: resolution.target.instanceId,
      });
    } else {
      // Determine which tools to kill, seeding each tool's primary instance
      // (instanceId === cliToolId) for backward compatibility.
      const toolsToKill: CLIToolType[] = targetCliTool ? [targetCliTool] : [...CLI_TOOL_IDS];
      targets.push(...collectFanOutTargets(db, id, toolsToKill));
    }

    // Track killed sessions
    const killedSessions: string[] = [];
    const failedSessions: string[] = [];
    let anySessionRunning = false;
    // Issue #2865: same-named sessions another CommandMate server created
    // (`#{session_path}` is not this worktree) are never killed.
    const skippedForeignSessions: string[] = [];
    let firstForeignSessionPath: string | null = null;
    // Issue #5027: of that same first session, which is the one the 409 names.
    let firstForeignUnreadable = false;

    // Kill targeted sessions
    for (const { cliToolId, instanceId } of targets) {
      const cliTool = manager.getTool(cliToolId);
      // `getSessionName` is part of the gateway too; it is only used here to
      // name the pane in the response and the log, and to check ownership —
      // never to address tmux.
      const sessionName = cliTool.getSessionName(id, instanceId);
      const ownership = await checkSessionOwnership(sessionName, worktree.path);
      if (ownership.verdict === 'foreign') {
        if (skippedForeignSessions.length === 0) {
          firstForeignSessionPath = ownership.sessionPath;
          firstForeignUnreadable = ownership.unreadable === true;
        }
        skippedForeignSessions.push(sessionName);
        continue;
      }

      const isRunning = await cliTool.isRunning(id, instanceId);

      if (!isRunning) continue;

      anySessionRunning = true;

      try {
        // Issue #1905 (design §4 D4): go through the CLITool gateway instead of
        // `lib/tmux`'s `killSession`. The direct tmux kill skipped every
        // tool-specific shutdown step — most visibly OpenCode's, where the SSE
        // subscription was never closed and the allocated port never returned,
        // so the pane died while a reconnect loop kept retrying a server that
        // was gone. `CopilotTool.killSession` was reachable from nowhere else,
        // which is why its defects went unnoticed. tmux kill still happens: it
        // is the fallback inside each tool's `killSession`.
        await cliTool.killSession(id, instanceId);
      } catch (error: unknown) {
        // One tool failing must not abandon the sessions after it in the list.
        // The pane is likely still alive, so its poller and session state are
        // deliberately left in place rather than torn down to match a kill that
        // did not happen.
        failedSessions.push(sessionName);
        logger.error('kill-session-failed', {
          cliTool: cliToolId,
          instance: instanceId,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      killedSessions.push(sessionName);
      logger.info('killed-session:');

      // Stop poller if running (uses CLIToolManager.stopPollers for DIP compliance - MF1-001)
      //
      // Issue #1984: `stopPollers` は `await import('../polling/response-poller')` で
      // モジュールスコープの循環を切ったため async になった。この `await` を落とすと
      // poller の停止が下の `deleteSessionState()` より **後ろ**にずれ、
      // 「state を消してから止める」順序になる（型検査も lint も通ってしまう）。
      // 順序は tests/unit/api/kill-session-stop-pollers-order-1984.test.ts が固定する。
      await manager.stopPollers(id, cliToolId, instanceId);

      // Clean up session state for this instance
      deleteSessionState(db, id, cliToolId, instanceId);
    }

    // Issue #3182: Auto-Yes lives per worktree x instance with its own expiry,
    // independent of the session. Left alone it survives the kill and silently
    // approves the prompts of the next session started under the same instance.
    // It is disabled for exactly the `targets` set the loop above walked, and
    // for every one of them regardless of the kill outcome (no live session,
    // failed kill, foreign session): disabling a state that is not in use is
    // harmless, while skipping it would leave a stale grant behind. Instances
    // outside `targets` are untouched.
    //
    // Issue #3179: the same set also drops its "starting" record. A launch
    // killed mid-way keeps its `startSession` running until the tool's
    // readiness wait runs out (agy: 30 x 1 s), and only its `finally` cleared
    // the record — so the screen kept showing "starting" for a session that was
    // already gone. Clearing an instance that was not starting is a no-op.
    // Issue #3195: no token here — the record is dropped whichever launch wrote
    // it; the killed launch's own `finally` then clears only its own record.
    for (const { cliToolId, instanceId } of targets) {
      // Issue #3184: the table's `session-killed` row — disable with no reason,
      // stop the poller — which is exactly what #3188 wrote here.
      releaseAutoYes('session-killed', { scope: 'instance', worktreeId: id, cliToolId, instanceId });
      // Issue #4115: what was known about that process goes with it.
      forgetLaunchRoleEvidence({ worktreeId: id, cliToolId, instanceId });
      clearSessionStarting(id, cliToolId, instanceId);
    }

    if (!anySessionRunning && skippedForeignSessions.length > 0) {
      return NextResponse.json(
        {
          ...foreignSessionErrorBody(skippedForeignSessions[0], firstForeignSessionPath, firstForeignUnreadable),
          skippedForeignSessions,
        },
        { status: 409 }
      );
    }

    if (!anySessionRunning) {
      const targetMsg = instanceParam
        ? ` for instance ${instanceParam}`
        : (targetCliTool ? ` for ${targetCliTool}` : '');
      return NextResponse.json(
        { error: `No active sessions found${targetMsg} for this worktree` },
        { status: 404 }
      );
    }

    if (killedSessions.length === 0) {
      // Every live target refused to die. Reporting 200 here would archive the
      // messages and broadcast `isRunning: false` for panes that are still up,
      // which is the shape of failure Issue #1905 is about: a caller that has
      // no way to tell a completed kill from a skipped one.
      return NextResponse.json(
        {
          error: `Failed to kill sessions: ${failedSessions.join(', ')}`,
          failedSessions,
        },
        { status: 500 }
      );
    }

    // Issue #3993: record exactly which sessions this request stopped. A
    // same-origin browser request is marked as the UI, anything else (the CLI's
    // POST, curl) as `http`. Neither names a caller, so env-clean never excuses
    // a removal on this line — it only shows that a kill was recorded; the CLI
    // writes its own line with its cwd and tmux session. Best effort: never throws.
    appendSessionKillRecord({
      version: SESSION_KILL_LEDGER_VERSION,
      at: Date.now(),
      api: 'kill-session',
      origin: request.headers.get('sec-fetch-site') === 'same-origin' ? 'browser' : 'http',
      worktreeId: id,
      instanceId: instanceParam || null,
      sessionNames: [...killedSessions],
      callerCwd: null,
      callerSession: null,
    });

    // Archive messages based on scope (Issue #168: logical archive, archived=1).
    if (instanceParam) {
      // Issue #868: archive only the targeted instance's messages.
      deleteMessagesByInstance(db, id, instanceParam);
    } else if (targetCliTool) {
      // Issue #4: Archive only messages for the specific CLI tool
      deleteMessagesByCliTool(db, id, targetCliTool);
    } else {
      // Archive all messages (backward compatible)
      deleteAllMessages(db, id);
    }

    // Issue #168 / #1171: recompute last_user_message from the remaining active
    // messages after archiving. A targeted (instance / CLI) kill only archives
    // that scope's messages, so other instances' un-archived user messages must
    // keep driving the sidebar metadata; only when none remain is it cleared.
    recomputeLastUserMessage(db, id);

    // Broadcast session status change via WebSocket
    // Issue #4: Include cliTool in payload for targeted updates
    broadcast(id, {
      type: 'session_status_changed',
      worktreeId: id,
      isRunning: false,
      messagesCleared: true,
      cliTool: targetCliTool || null,
      instance: instanceParam || null,
    });

    return NextResponse.json(
      {
        success: true,
        message: (instanceParam || targetCliTool)
          ? `Session killed successfully: ${killedSessions.join(', ')}`
          : `All sessions killed successfully: ${killedSessions.join(', ')}`,
        killedSessions,
        ...(failedSessions.length > 0 ? { failedSessions } : {}),
        ...(skippedForeignSessions.length > 0 ? { skippedForeignSessions } : {}),
        cliTool: targetCliTool || null,
        instance: instanceParam || null,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    logger.error('error-killing-sessions:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: 'Failed to kill sessions' },
      { status: 500 }
    );
  }
}
