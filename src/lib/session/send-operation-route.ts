/**
 * Issue #4684: the routes' side of #4673's send operation keys (`send-operation-keys`), shared by
 * `POST /api/worktrees/:id/send` and the three key routes (`/direct-input`, `/special-keys`,
 * `/interrupt`). The memory stays route-blind in `send-operation-keys`; what needs `NextResponse`
 * or a route's name lives here:
 *
 * - {@link readOperationKeyField}: the body's optional `operationKey`, or the 400 for a malformed one.
 * - {@link routeOperationFingerprint}: the route's name is in the fingerprint, so the same key on
 *   another route is a conflict (409 `SEND_OPERATION_KEY_CONFLICT`, not sent), never its replay.
 * - {@link answerClaimedOperation}: the answer of a request whose key was not its own to take.
 * - {@link readSendOperationRow}: read the user row that recorded a key and tell whether it is
 *   the same send or another body/tool/instance (Issue #4962).
 * - {@link answerFromSendOperationRow}: the answer from that row — the 200 replay, the 409
 *   conflict, or null when no row recorded the key.
 * - {@link finishRouteOperation}: the key routes finish their first request's key with its answer.
 *   They claim with `{ keepWhenNotSent: true }` (the human's decision 11-30): a first that typed
 *   nothing is kept too, and the resend of the same press is that answer again.
 * - {@link answerWithRouteOperation}: the prompt-answer routes (`/prompt-response`, `/respond`)
 *   hand their whole POST body to it, and it finishes the key in its own `finally`.
 */

import type Database from 'better-sqlite3';
import { NextResponse } from 'next/server';
import { createLogger } from '@/lib/logger';
import { findUserMessageByOperationKey } from '@/lib/db/chat-db';
import { afterDeliveredBrief, normalizeUserTurnContent } from '@/lib/history/user-turn-recorder';
import { classifySendAnswer } from '@/lib/send-outcome/classify-send-answer';
import {
  replayedSendAnswer,
  sendOperationFingerprint,
  type SendOperationAnswer,
  type SendOperationClaim,
} from '@/lib/session/send-operation-keys';
import {
  isSendOperationKey,
  SEND_OPERATION_IN_PROGRESS_CODE,
  SEND_OPERATION_KEY_CONFLICT_CODE,
  type SendOperationKey,
} from '@/types/send-operation-key';
import type { ChatMessage } from '@/types/models';
import type { CLIToolType } from '@/lib/cli-tools/types';

const logger = createLogger('send-operation-route');

/** The routes that take a send operation key; the name goes into the fingerprint. */
export type SendOperationRoute =
  | 'send'
  | 'direct-input'
  | 'special-keys'
  | 'interrupt'
  | 'prompt-response'
  | 'respond';

/** Issue #4673: the 400 for a malformed `operationKey`. */
export const OPERATION_KEY_FIELD_INVALID = 'operationKey must be a string of 16-128 characters: A-Z a-z 0-9 _ -';

/** The body's `operationKey`, read: absent, a key of the agreed shape, or the 400 (nothing kept). */
export type OperationKeyField =
  | { ok: true; operationKey: SendOperationKey | undefined }
  | { ok: false; response: NextResponse };

/** Read the body's optional `operationKey`: anything but a key of the agreed shape is 400. */
export function readOperationKeyField(body: Record<string, unknown>): OperationKeyField {
  const value = body.operationKey;
  if (value === undefined) return { ok: true, operationKey: undefined };
  if (!isSendOperationKey(value)) {
    return { ok: false, response: NextResponse.json({ error: OPERATION_KEY_FIELD_INVALID }, { status: 400 }) };
  }
  return { ok: true, operationKey: value };
}

/**
 * The fingerprint of one request under a key: the route's name, the body as the route reads it
 * (without `operationKey`; the caller normalises it — `/send` passes its trimmed content) and the
 * resolved destination when the route has one (`/interrupt` has none: its body names it).
 */
export function routeOperationFingerprint(
  route: SendOperationRoute,
  normalizedBody: Record<string, unknown>,
  target?: Record<string, unknown>,
): string {
  return sendOperationFingerprint({ route, body: normalizedBody, target });
}

/** The body without `operationKey`, for {@link routeOperationFingerprint}. */
export function withoutOperationKey(body: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...body };
  delete fields.operationKey;
  return fields;
}

function keyConflictAnswer(): NextResponse {
  return NextResponse.json(
    {
      error: 'This operationKey was used for another message or another agent; nothing was sent',
      code: SEND_OPERATION_KEY_CONFLICT_CODE,
      sendOutcome: 'not_sent',
    },
    { status: 409 },
  );
}

export interface SendOperationRowQuery {
  worktreeId: string;
  operationKey: SendOperationKey;
  cliToolId: CLIToolType;
  /** The resolved instance; the primary one is the tool's own id. */
  instanceId: string;
  content: string;
}

export type SendOperationRow =
  | { kind: 'none' }
  | { kind: 'same'; message: ChatMessage }
  | { kind: 'conflict'; operationKey: SendOperationKey; messageId: string };

/** Read the row that recorded the key and tell whether it is this send, another one, or absent. */
export function readSendOperationRow(
  db: Database.Database,
  query: SendOperationRowQuery,
): SendOperationRow {
  const row = findUserMessageByOperationKey(db, query.worktreeId, query.operationKey);
  if (!row) return { kind: 'none' };
  if (row.cliToolId !== query.cliToolId || row.instanceId !== query.instanceId) {
    return { kind: 'conflict', operationKey: query.operationKey, messageId: row.id };
  }
  const wanted = normalizeUserTurnContent(query.content);
  const written = normalizeUserTurnContent(row.content);
  if (written !== wanted && afterDeliveredBrief(written) !== wanted) {
    return { kind: 'conflict', operationKey: query.operationKey, messageId: row.id };
  }
  return { kind: 'same', message: row };
}

/** The answer for a row that recorded the key: the 200 replay, the 409 conflict, or null. */
export function answerFromSendOperationRow(row: SendOperationRow): NextResponse | null {
  if (row.kind === 'none') return null;
  if (row.kind === 'same') {
    return NextResponse.json({ ...row.message, replayed: true }, { status: 200 });
  }
  return keyConflictAnswer();
}

/**
 * Issue #4673 (design §2-4): the answer of a request whose key was not its own to take — another
 * body under it (409, not sent), the first one's answer (`replayed`), or the first one still in
 * flight past the wait (409, unknown). Nothing of the flow runs for it.
 * The operation key is only for the warning that the row could not be read.
 */
export async function answerClaimedOperation(
  claim: Exclude<SendOperationClaim, { kind: 'first' } | { kind: 'untracked' }>,
  recheckUnknown?: () => SendOperationRow,
  operationKey?: SendOperationKey,
): Promise<NextResponse> {
  if (claim.kind === 'conflict') {
    return keyConflictAnswer();
  }
  const answer = claim.kind === 'replay' ? claim.answer : await claim.answer;
  if (!answer) {
    return NextResponse.json(
      {
        error: 'The first request of this operationKey has not answered yet; whether it was sent is not known',
        code: SEND_OPERATION_IN_PROGRESS_CODE,
        sendOutcome: 'unknown',
      },
      { status: 409 },
    );
  }
  if (
    recheckUnknown &&
    !(answer.status >= 200 && answer.status < 300) &&
    classifySendAnswer({
      kind: 'response',
      status: answer.status,
      contentType: 'application/json',
      bodyText: JSON.stringify(answer.body),
    }).fact === 'unknown'
  ) {
    let rechecked: SendOperationRow | null = null;
    try {
      rechecked = recheckUnknown();
    } catch (error) {
      logger.warn('send-operation-row-read-failed', {
        ...(operationKey !== undefined ? { operationKey } : {}),
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (rechecked?.kind === 'same') {
      const fromRow = answerFromSendOperationRow(rechecked);
      if (fromRow) return fromRow;
    }
    if (rechecked?.kind === 'conflict') {
      // The first send may have been typed; never answer a conflict here with "not sent".
      logger.warn('send-operation-row-mismatch', {
        operationKey: rechecked.operationKey,
        messageId: rechecked.messageId,
      });
    }
  }
  const replayed = replayedSendAnswer(answer);
  return NextResponse.json(replayed.body, { status: replayed.status });
}

/** The answer's status and JSON body, read from a copy (the answer itself is kept as is). */
export async function readAnswer(response: Response): Promise<{ status: number; body: Record<string, unknown> }> {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await response.clone().json();
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // Every answer of these routes is JSON; an unreadable one is read as an empty body.
  }
  return { status: response.status, body };
}

/** Issue #4684: the key a key route's request took (its first), finished by {@link finishRouteOperation}. */
export interface KeyRouteOperationState {
  first: Extract<SendOperationClaim, { kind: 'first' }> | null;
}

/** Issue #4684: what a first request is kept as when it ended with no answer that can be read. */
const UNANSWERED_ROUTE_OPERATION: SendOperationAnswer = {
  status: 500,
  body: { error: 'The request ended with no answer', sendOutcome: 'unknown' },
};

/**
 * Issue #4684 (design §3-2): finish the key a key route's request took with its final answer. No
 * first, nothing to do. The routes call it from `finally`, so it runs also when making the answer
 * threw (`response` is then `undefined`). Never throws: finishing the key must not replace the
 * request's answer. A request with no answer, or one whose answer cannot be read, is kept as a 500
 * whose delivery is unknown — the key always settles, and no resend waits on it for nothing.
 */
export async function finishRouteOperation(
  operation: KeyRouteOperationState,
  response: Response | undefined,
): Promise<void> {
  const first = operation.first;
  if (!first) return;
  let answer: SendOperationAnswer = UNANSWERED_ROUTE_OPERATION;
  let readFailure: { error: unknown } | null = null;
  if (response) {
    try {
      answer = await readAnswer(response);
    } catch (error) {
      readFailure = { error };
    }
  }
  try {
    first.finish(answer);
    if (readFailure) {
      const { error } = readFailure;
      logger.error('send-operation-answer-unreadable', { error: error instanceof Error ? error.message : String(error) });
    }
  } catch (error) {
    logger.error('send-operation-finish-failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Issue #4684 PR2 (design §2): run a prompt-answer route's request and finish the key it took
 * (`operation.first`, set by `run` when it claims) with the final answer, in `finally` — also when
 * `run` threw (kept then as a 500 whose delivery is unknown; the error goes out as it was). No
 * catch here: the route's own catch makes its 500, as before. With no first, `run`'s answer goes
 * out and nothing is kept.
 */
export async function answerWithRouteOperation(
  operation: KeyRouteOperationState,
  run: () => Promise<NextResponse>,
): Promise<NextResponse> {
  let response: NextResponse | undefined;
  try {
    response = await run();
    return response;
  } finally {
    await finishRouteOperation(operation, response);
  }
}
