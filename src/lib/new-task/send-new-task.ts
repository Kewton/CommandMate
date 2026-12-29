/**
 * Sending a New task (Issue #3511).
 *
 * Two existing routes, nothing new on the server:
 *
 * 1. `POST /api/worktrees/[id]/auto-yes` — only when the user chose to arm
 *    Auto-Yes and it is not armed already. Always armed BEFORE the send, so a
 *    dialog the agent raises on its first turn is already covered. (The CLI is
 *    not the same everywhere: `commandmate send --auto-yes` arms first too,
 *    except with `--model` on a non-claude agent, where it arms AFTER the send
 *    so Auto-Yes does not answer copilot's `/model` interaction —
 *    `deferAutoYes` in `src/cli/commands/send.ts`. New task does not defer.)
 *    The route arms ahead of a session that does not exist yet (its `absent`
 *    ownership verdict goes on). When arming succeeds and the send then fails,
 *    the result still carries the armed state, because the server keeps it.
 * 2. `POST /api/worktrees/[id]/send` — starts the session when it is not
 *    running, then types the request.
 *
 * Every refusal comes back as a {@link NewTaskSendResult} the dialog can name;
 * nothing here throws, and nothing here waits forever: each request — its
 * headers AND its JSON body — must finish within the transport's own timeout
 * for that request ({@link withinDeadline}). `fetchApiResponse` bounds only the
 * wait for headers, and the dialog cannot be closed until this returns.
 */

import { ApiError, fetchApiResponse, type ApiRequestOptions } from '@/lib/api-client';
import { getSendTimeoutMs, resolveDefaultTimeoutMs } from '@/config/api-timeout-config';
import type { AutoYesDuration } from '@/config/auto-yes-config';
import { DEFAULT_AUTO_YES_ANSWER_MODE, type AutoYesAnswerMode } from '@/types/auto-yes-answer-mode';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { NewTaskTarget } from './recent-targets';
import { classifySendAnswer } from '@/lib/send-outcome/classify-send-answer';
import { newSendOperationKey, type SendOperationKey } from '@/types/send-operation-key';
import {
  readSendTargetChangedBody,
  type SendTargetChangedReason,
} from '@/components/worktree/send-refusal-notice';

/**
 * The `code` values the send route answers with. Spelled here rather than
 * imported because their homes (`prompt-waiting-guard`, `resolve-session-target`)
 * pull in tmux and the database; `send-new-task-route-contract.test.ts` pins
 * them to the server's constants, and `send-new-task-unreadable-5027.test.ts`
 * reads `sessionStateUnreadable` off the server's own body.
 */
export const SEND_RESPONSE_CODES = {
  promptWaiting: 'PROMPT_WAITING',
  sessionStarting: 'SESSION_STARTING',
  sessionStateUnreadable: 'session_state_unreadable',
  instanceToolConflict: 'instance_tool_conflict',
} as const;

/** Why a send did not go out. */
export type NewTaskFailureKind =
  /** Arming Auto-Yes was refused, so nothing was sent. */
  | 'auto_yes_failed'
  /** 409 PROMPT_WAITING: the agent is on a prompt; nothing was typed. */
  | 'prompt_waiting'
  /** Any other 409 (a session another server owns). */
  | 'conflict'
  /** 503 SESSION_STARTING: the session is still coming up. */
  | 'starting'
  /** Any other 503 (not installed, exited to the shell) but `session_state_unreadable`. */
  | 'start_failed'
  /** 400 on a request that named a model. */
  | 'model_rejected'
  /** Any other 400. */
  | 'invalid'
  /**
   * 503 `session_state_unreadable` (Issue #5027: the agent is running and its screen could not be read, so
   * "could not be started" would be wrong),
   * a non-503 5xx that says `sendOutcome: 'not_sent'`, any other status, a request refused before it left.
   * (Issue #4535: a 5xx or a 4xx without it — but the middleware's 401 / 403 — no reply and a
   * timeout of the send are `unknown`.)
   */
  | 'failed';

/**
 * Issue #4535 (C9): the outcome of a send that did not say "sent" and did not say "not sent" either —
 * `sendOutcome: 'unknown'` (or `'sent'` on a failed answer: typed, then failed), a 5xx or a 4xx that
 * does not say `not_sent` (r5 H3: but the middleware's 401 / 403), a redirected answer, or the send request itself running out of time / losing its connection. The text
 * may already be in the agent's session, so the dialog never sends it again on a plain press. Kept apart from
 * {@link NewTaskFailureKind}, which names the ways a send did not go out.
 */
export type NewTaskOutcomeKind = NewTaskFailureKind | 'unknown';

/** Issue #4535 (段 2 §3.2): the send fence (#4534) stopped it — why, and the target it was going to. */
export interface NewTaskTargetChanged {
  reason: SendTargetChangedReason;
  /** The original target's instance, when the answer names it. */
  target: string | null;
}

/** Auto-Yes as this call left it armed on the server. */
export interface ArmedAutoYes {
  enabled: true;
  expiresAt: number;
}

export type NewTaskSendResult = (
  | { ok: true }
  | {
      ok: false;
      kind: NewTaskOutcomeKind;
      status: number;
      detail: string | null;
      /** Issue #4535: present only for the send fence's 409 `SEND_TARGET_CHANGED`. */
      targetChanged?: NewTaskTargetChanged;
    }
) & {
  /** Present only when this call armed Auto-Yes — whether or not the send then went out. */
  armedAutoYes?: ArmedAutoYes;
  /**
   * The auto-yes route answered 2xx, so the server holds Auto-Yes armed, but
   * the answer did not give its expiry. Not recorded as armed: a resend arms
   * again rather than skip on a guessed expiry. Arming again is safe but not a
   * no-op: the server sets enabledAt / expiresAt from its own clock on every
   * call, so a resend moves the expiry later.
   */
  autoYesStateUnknown?: true;
};

/**
 * The armed state the auto-yes route answered with, or null when the body does
 * not name an expiry. The server decides the expiry from when it enabled, so
 * it is never guessed from this side's clock (Issue #3563).
 */
async function readArmedState(response: Response): Promise<ArmedAutoYes | null> {
  try {
    const body: unknown = await response.json();
    const expiresAt = body && typeof body === 'object' ? (body as Record<string, unknown>).expiresAt : null;
    if (typeof expiresAt === 'number') return { enabled: true, expiresAt };
  } catch {
    // Unknown.
  }
  return null;
}

interface ErrorBody {
  error: string | null;
  code: string | null;
  /** Issue #4535: the route's `sendOutcome` (`sent` / `not_sent` / `unknown`), when it says one. */
  sendOutcome: string | null;
  /** Issue #4535: the body itself, for the readers of a typed refusal. */
  body: unknown;
}

/** Read `{ error, code, sendOutcome }` off an error body; anything else reads as empty. */
async function readErrorBody(response: Response): Promise<ErrorBody> {
  // Issue #4535 r5 (H3, design §2.2): only a JSON answer says anything — the same guard as the
  // screen's `fetchApi` (`detectNonJsonBody`: a stub without headers is read as before).
  const contentType = response.headers ? response.headers.get('content-type') ?? '' : 'application/json';
  if (!contentType.includes('application/json')) return { error: null, code: null, sendOutcome: null, body: null };
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object') {
      const { error, code, sendOutcome } = body as Record<string, unknown>;
      return {
        error: typeof error === 'string' && error !== '' ? error : null,
        code: typeof code === 'string' ? code : null,
        sendOutcome: typeof sendOutcome === 'string' ? sendOutcome : null,
        body,
      };
    }
  } catch {
    // An HTML page (an expired login) or an empty body.
  }
  return { error: null, code: null, sendOutcome: null, body: null };
}

/**
 * Issue #4535 r5 (H3, design §2.2 N6, C12): the middleware's typed refusals before any route (401 /
 * 403) — nothing reached the send route. Spelled here as in `isSendOutcomeUnknown`.
 */
const REFUSED_BEFORE_ROUTE_CODES: ReadonlySet<string> = new Set(['AUTH_REQUIRED', 'IP_DENIED']);

/**
 * Issue #4638 R3 (K1-I1): a 2xx of `/send` is read by the CLI's own table (`classifySendAnswer`), the
 * same rule as the hand-off dialog (#4632, `screen-client.ts` `sendText`): sent only for S1 / S2 (a
 * ChatMessage the route answered). Any other 2xx — not JSON, an empty or unparsable body, `{}`, a
 * body without `role`, an `ask` that is not sent — may or may not be in the session: `unknown`, the
 * path #4535 built (the dialog shows the unknown notice and asks before the same text goes again).
 * The body is read inside the send's deadline ({@link withinDeadline} in {@link sendNewTask}); a body
 * that fails while it is read (cut off) is the CLI's U3 — `unknown` too.
 */
async function readSuccessAnswer(response: Response): Promise<NewTaskSendResult> {
  const unknown: NewTaskSendResult = { ok: false, kind: 'unknown', status: response.status, detail: null };
  const contentType = response.headers?.get('content-type') ?? null;
  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch {
    return unknown;
  }
  const { fact, row } = classifySendAnswer({ kind: 'response', status: response.status, contentType, bodyText });
  return fact === 'sent' && (row === 'S1' || row === 'S2') ? { ok: true } : unknown;
}

/** Classify the send route's answer. */
export async function interpretSendResponse(
  response: Response,
  { modelRequested }: { modelRequested: boolean },
): Promise<NewTaskSendResult> {
  // A 200 that arrived through a redirect is the login page, not the route.
  if (response.ok && !response.redirected) return readSuccessAnswer(response);
  const { status } = response;
  const { error, code, sendOutcome, body } = await readErrorBody(response);
  const fence = readSendTargetChangedBody(status, body);
  const targetChanged = fence ? { targetChanged: { reason: fence.reason, target: fence.target?.instanceId ?? null } } : {};
  let kind: NewTaskOutcomeKind;
  // Issue #4535 (C9, design §2.2 U1): the answer says the text may already be in the session — a
  // failed answer's `sent` too (typed, then failed), and a fence refusal that does not say `not_sent`.
  // A 5xx that does not say `not_sent` (a proxy's page, a bare 500) is not the route's proof of a
  // refusal before any key either (design §3.4, INV-S10).
  // Issue #4535 r5 (H3, design §2.2 U2・§3.4, C10): a 4xx that does not say `not_sent` is not the
  // route's either (its own refusals say it) — a proxy's page, a JSON without `code`, an unknown
  // `code` — except the middleware's typed 401 `AUTH_REQUIRED` / 403 `IP_DENIED` (N6). So is the
  // login page a redirect led to (the composer's `detectAuthRedirect` 401). As the composer reads
  // them (`isSendOutcomeUnknown`).
  if (
    response.redirected ||
    sendOutcome === 'unknown' ||
    sendOutcome === 'sent' ||
    (fence !== null && fence.sendOutcome !== 'not_sent') ||
    (status >= 500 && status < 600 && sendOutcome !== 'not_sent') ||
    (status >= 400 && status < 500 && sendOutcome !== 'not_sent' && !(code !== null && REFUSED_BEFORE_ROUTE_CODES.has(code)))
  ) {
    kind = 'unknown';
  } else if (status === 409) {
    kind = code === SEND_RESPONSE_CODES.promptWaiting ? 'prompt_waiting' : 'conflict';
  } else if (status === 503) {
    kind = code === SEND_RESPONSE_CODES.sessionStarting
      ? 'starting'
      : code === SEND_RESPONSE_CODES.sessionStateUnreadable ? 'failed' : 'start_failed';
  } else if (status === 400) {
    kind = modelRequested && code !== SEND_RESPONSE_CODES.instanceToolConflict
      ? 'model_rejected'
      : 'invalid';
  } else {
    kind = 'failed';
  }
  return { ok: false, kind, status: response.ok ? 0 : status, detail: error, ...targetChanged };
}

export interface SendNewTaskInput {
  target: NewTaskTarget;
  /** The roster's tool for the instance, sent alongside it like the composer does. */
  cliToolId: CLIToolType;
  content: string;
  /** Omitted when empty. */
  model?: string;
  /** Arm Auto-Yes for this long first; null leaves it as it is. */
  autoYesDuration: AutoYesDuration | null;
  /**
   * Issue #3863: the answer mode to arm with; omitted is the default
   * (`recommended`). Always named in the arming request, because the route
   * reads an omitted mode on an instance already on as "keep the current one",
   * and the dialog's list may predate another tab arming it.
   */
  autoYesAnswerMode?: AutoYesAnswerMode;
  /** Issue #4673: the `/send`'s key; omitted, a new one is made for this call (not the Auto-Yes POST's). */
  operationKey?: SendOperationKey;
}

type Request = (url: string, options?: ApiRequestOptions) => Promise<Response>;

function transportFailure(error: unknown): NewTaskSendResult {
  const detail = error instanceof ApiError || error instanceof Error ? error.message : null;
  return { ok: false, kind: 'failed', status: 0, detail };
}

/**
 * Issue #4535 (C9, design §3.4, INV-S10): the send request (`/send`) did not finish. Its running out
 * of time (`timeout`, the transport's or {@link withinDeadline}'s — before the headers or while the
 * body is still being read), being cut off (`aborted`) or losing its connection (`network`) says
 * nothing about whether the server typed it: `unknown`. Only a refusal before it left (`offline`)
 * and anything that is not the client's `ApiError` stay `failed` as before.
 */
function sendTransportFailure(error: unknown): NewTaskSendResult {
  const failure = transportFailure(error);
  if (failure.ok) return failure;
  const unanswered = error instanceof ApiError && error.kind !== 'offline';
  return unanswered ? { ...failure, kind: 'unknown' } : failure;
}

/**
 * Run one request — the fetch and the reading of its body — under a single
 * deadline of `timeoutMs`, the same budget `fetchApiResponse` gives the fetch.
 * Past it the work is abandoned and this rejects with the client's own
 * `timeout` ApiError, so a body that never finishes arriving cannot hold the
 * caller (Issue #3511).
 */
export function withinDeadline<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ApiError(`Request timed out after ${timeoutMs}ms`, 0, undefined, 'timeout'));
    }, timeoutMs);
    work().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Arm Auto-Yes when asked, then send. */
export async function sendNewTask(
  input: SendNewTaskInput,
  request: Request = fetchApiResponse,
): Promise<NewTaskSendResult> {
  const { target, cliToolId } = input;
  const base = `/api/worktrees/${encodeURIComponent(target.worktreeId)}`;
  const headers = { 'Content-Type': 'application/json' };

  let armedAutoYes: ArmedAutoYes | undefined;
  // Armed on the server, but the answer gave no expiry.
  let stateUnknown = false;
  const duration = input.autoYesDuration;
  if (duration !== null) {
    // Set once the route has answered 2xx: from then on the server holds it armed.
    let armedOnServer = false;
    let refusal: NewTaskSendResult | null;
    try {
      refusal = await withinDeadline(async (): Promise<NewTaskSendResult | null> => {
        const response = await request(`${base}/auto-yes`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            enabled: true,
            cliToolId,
            instanceId: target.instanceId,
            duration,
            answerMode: input.autoYesAnswerMode ?? DEFAULT_AUTO_YES_ANSWER_MODE,
          }),
        });
        if (!response.ok) {
          const { error } = await readErrorBody(response);
          return { ok: false, kind: 'auto_yes_failed', status: response.status, detail: error };
        }
        armedOnServer = true;
        armedAutoYes = (await readArmedState(response)) ?? undefined;
        stateUnknown = armedAutoYes === undefined;
        return null;
      }, resolveDefaultTimeoutMs('POST'));
    } catch (error) {
      if (!armedOnServer) {
        const failure = transportFailure(error);
        return failure.ok ? failure : { ...failure, kind: 'auto_yes_failed' };
      }
      // Armed, but its body never finished: nothing is sent. The expiry is
      // unknown (the timeout's clock is not the server's enabling time), so
      // the state is reported unknown and a resend arms again.
      return { ...transportFailure(error), autoYesStateUnknown: true };
    }
    if (refusal) return refusal;
  }

  const withArmed = (result: NewTaskSendResult): NewTaskSendResult =>
    armedAutoYes ? { ...result, armedAutoYes } : stateUnknown ? { ...result, autoYesStateUnknown: true } : result;

  const model = input.model?.trim() || undefined;
  // With no session the server launches the agent inside this request (Issue #3194).
  const sendTimeoutMs = getSendTimeoutMs();
  // Issue #4673: one key per call (one press, or the confirmed resend): the same request resent by
  // the browser carries it, and the server types it once.
  const operationKey = input.operationKey ?? newSendOperationKey();
  try {
    return withArmed(
      await withinDeadline(async () => {
        const response = await request(`${base}/send`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            content: input.content,
            cliToolId,
            instanceId: target.instanceId,
            ...(model ? { model } : {}),
            operationKey,
          }),
          timeoutMs: sendTimeoutMs,
        });
        return interpretSendResponse(response, { modelRequested: model !== undefined });
      }, sendTimeoutMs),
    );
  } catch (error) {
    return withArmed(sendTransportFailure(error));
  }
}
