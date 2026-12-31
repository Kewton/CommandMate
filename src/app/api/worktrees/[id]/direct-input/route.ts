/**
 * Direct Input API endpoint (Issue #2765)
 *
 * Sends what the user typed straight to an agent's tmux pane — named keys
 * (`Enter`, `Up`, `C-a` …) and literal text — WITHOUT consulting the detection
 * layer. `special-keys` answers "which of the buttons this tool publishes did
 * you press?"; this route answers "the screen is one nobody can read, and the
 * key it wants is not a button".
 *
 * Same defence order as `special-keys/route.ts`: the request's shape, the
 * worktree row, then who owns the session — a same-named tmux session another
 * CommandMate server created is answered 409 and nothing is typed into it
 * (Issue #2865's check; this route went without it until Issue #3290, because
 * it reaches tmux through `sendDirectInput` and the search that listed the
 * routes to guard looked for the tmux functions by name). What is deliberately
 * absent:
 *
 * - no per-tool vocabulary (`navigationKeys()`): the whole point is a key the
 *   tool did not declare. The vocabulary is the fixed `DIRECT_INPUT_KEY_VALUES`.
 * - no `prompt_waiting` guard: `/send` refuses while a dialog is up so a message
 *   is not typed into it, and direct input exists to type into exactly that.
 *
 * The authority is the one `/send` already grants an authenticated caller —
 * arbitrary text to an agent that runs shell commands — so nothing here widens
 * what a session can be made to do.
 *
 * Issue #4480: and so it asks the same tool policy `/send` asks (#4437), as a
 * `send` (any text can be typed), with the body's `origin`, before the session
 * is read or typed into. The screen sends no origin (`legacy`) and goes through.
 *
 * Issue #4684: the body's optional `operationKey` (#4673's key, one per press) is taken right
 * after the body and the worktree are checked, before the policy, the session and the typing —
 * with no `await` between. The same key again is not typed: it is answered with the first one's
 * answer (`replayed: true`; a 2xx as 200), or 409 `SEND_OPERATION_IN_PROGRESS` past the wait.
 * The key is kept even when the first typed nothing. A body with no key is answered as before.
 */

import { NextRequest, NextResponse } from 'next/server';
import { isCliToolType, isValidInstanceId } from '@/lib/cli-tools/types';
import { sendDirectInput } from '@/lib/cli-tools/direct-input';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { checkSessionOwnership, foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';
import { getWorktreeById } from '@/lib/db';
import { getDbInstance } from '@/lib/db/db-instance';
import { createLogger } from '@/lib/logger';
import { broadcastTerminalSnapshotAfterInteraction } from '@/lib/realtime/terminal-broadcast';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { MAX_DIRECT_INPUT_EVENTS, isDirectInputEvent } from '@/types/direct-input';
import { readJsonObjectBody } from '@/lib/api/read-json-body';
import { findToolPolicyDenial, readBodyOrigin, toolPolicyDeniedResponse } from '../send/send-tool-policy';
import { claimSendOperation } from '@/lib/session/send-operation-keys';
import {
  answerClaimedOperation,
  finishRouteOperation,
  readOperationKeyField,
  routeOperationFingerprint,
  withoutOperationKey,
  type KeyRouteOperationState,
} from '@/lib/session/send-operation-route';

const logger = createLogger('api/direct-input');

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: requestedWorktreeId } = await params;
  const id = canonicalWorktreeId(requestedWorktreeId);
  const parsedBody = await readJsonObjectBody<Record<string, unknown>>(req);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.body;

  const operation: KeyRouteOperationState = { first: null };
  let response: NextResponse | undefined;
  try {
    try {
      response = await answerDirectInput(id, body, operation);
    } catch (error) {
      logger.error('direct-input-api-error:', { error: error instanceof Error ? error.message : String(error) });
      response = NextResponse.json({ error: 'Failed to send direct input to terminal' }, { status: 500 });
    }
    return response;
  } finally {
    // Issue #4684: the key this request took is kept with its final answer — also when making
    // the answer threw (none, then: kept as a 500 whose delivery is unknown).
    await finishRouteOperation(operation, response);
  }
}

async function answerDirectInput(
  id: string,
  body: Record<string, unknown>,
  operation: KeyRouteOperationState,
): Promise<NextResponse> {
  const { cliToolId, events, instanceId, origin: rawOrigin, originEvidence } = body;

  if (!cliToolId || typeof cliToolId !== 'string' || !isCliToolType(cliToolId)) {
    return NextResponse.json({ error: 'Invalid cliToolId parameter' }, { status: 400 });
  }

  if (instanceId !== undefined && (typeof instanceId !== 'string' || !isValidInstanceId(instanceId))) {
    return NextResponse.json({ error: 'Invalid instanceId parameter' }, { status: 400 });
  }

  if (
    !Array.isArray(events) ||
    events.length === 0 ||
    events.length > MAX_DIRECT_INPUT_EVENTS ||
    !events.every(isDirectInputEvent)
  ) {
    return NextResponse.json({ error: 'Invalid events parameter' }, { status: 400 });
  }

  // Issue #4480: who started the request, read as `/send` reads it.
  const origin = readBodyOrigin(rawOrigin);
  if (!origin.ok) {
    return NextResponse.json({ error: origin.error }, { status: 400 });
  }

  // Issue #4684: the key's shape, before anything is read (nothing kept).
  const operationKey = readOperationKeyField(body);
  if (!operationKey.ok) return operationKey.response;

  const db = getDbInstance();
  const worktree = getWorktreeById(db, id);
  if (!worktree) {
    return NextResponse.json({ error: 'Worktree not found' }, { status: 404 });
  }

  // Issue #4684: the key, taken here — after the body and the worktree, before the policy, the
  // session, the typing. No `await` between the look and the take.
  if (operationKey.operationKey !== undefined) {
    const claim = claimSendOperation(
      { worktreeId: id, operationKey: operationKey.operationKey },
      routeOperationFingerprint('direct-input', withoutOperationKey(body), {
        cliToolId,
        instanceId: instanceId ?? cliToolId,
      }),
      { keepWhenNotSent: true },
    );
    if (claim.kind === 'first') operation.first = claim;
    else if (claim.kind !== 'untracked') return answerClaimedOperation(claim);
  }

  // Issue #4480: the tool policy, before the session is read or typed into.
  // The session typed into is named after `cliToolId`, so that is the tool asked.
  const toolPolicyDenial = findToolPolicyDenial({
    tool: cliToolId,
    operation: 'send',
    origin: origin.origin,
    originEvidence,
    worktreeId: id,
    instanceId: instanceId as string | undefined,
  });
  if (toolPolicyDenial) return toolPolicyDeniedResponse(toolPolicyDenial);

  // Issue #3290: a same-named session another CommandMate server created is
  // not ours to type into. The name is the one `sendDirectInput` sends to —
  // `ICLITool.getSessionName` is this same function.
  const sessionName = resolveSessionName(cliToolId, id, instanceId as string | undefined);
  const ownership = await checkSessionOwnership(sessionName, worktree.path);
  if (ownership.verdict === 'foreign') {
    return NextResponse.json(foreignSessionErrorBody(sessionName, ownership.sessionPath, ownership.unreadable), { status: 409 });
  }
  if (ownership.verdict === 'absent') {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  const result = await sendDirectInput(cliToolId, id, events, instanceId as string | undefined);
  // The session can still go away between the check above and the send.
  if (result === 'session-not-found') {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  void broadcastTerminalSnapshotAfterInteraction(id, cliToolId, instanceId as string | undefined);
  return NextResponse.json({ success: true });
}
