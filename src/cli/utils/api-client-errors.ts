/**
 * Error classification for the CLI API client (split out of api-client.ts, Issue #4058).
 * api-client.ts re-exports every exported name here; import from there.
 */

import { ExitCode, ExtraSessionExitCode, RoleExitCode, SendTargetExitCode } from '../types';

/**
 * Error result from API operations
 */
export interface ApiErrorResult {
  message: string;
  exitCode: number;
}

/**
 * The server's own explanation for a failure, when it sent one worth showing.
 *
 * Issue #1637: every 5xx used to be flattened into `Server error. Check server
 * logs for details.`, which is only useful to someone who has the server logs.
 * A cold-start `send` failed with an initialization timeout and told the
 * operator nothing but "go read the logs" — four orchestration runs in a row
 * then misdiagnosed it as a session-creation race and worked around it by
 * re-sending. Every route in this codebase already answers `{ error }`, so the
 * cause was always in the response body; nothing read it.
 *
 * Trimmed and length-capped because it is printed to a terminal, and an
 * unbounded server string is not something a CLI should paste verbatim.
 */
export const MAX_SERVER_ERROR_DETAIL = 2000;

function serverErrorDetail(payload?: ApiErrorPayload): string | undefined {
  const detail = typeof payload?.error === 'string' ? payload.error.trim() : '';
  if (detail === '') return undefined;
  return detail.length > MAX_SERVER_ERROR_DETAIL
    ? `${detail.slice(0, MAX_SERVER_ERROR_DETAIL)}…`
    : detail;
}

/**
 * What this function knows about the request, beyond its status (Issue #2404).
 *
 * `handleApiError` is a pure classifier over `(status, payload)` and has no way
 * to know which server answered — which is exactly the fact a 404 needs. The
 * caller's `Resource not found. Check the worktree ID.` sent an agent looking
 * for a typo in an id that was correct: the CLI was dialling a *different*
 * CommandMate server than the one that had started its session, and the id it
 * was asking about lived on the other one. Optional so the two callers that
 * classify without a client (`ApiClient` in api-client.ts aside, `server-capabilities.ts`)
 * keep compiling and keep their wording.
 */
export interface ApiErrorContext {
  /** The base URL the failing request was actually sent to. */
  serverUrl?: string;
}

/** Append `(server: <url>)` when the caller named one. */
export function withServerUrl(message: string, context?: ApiErrorContext): string {
  return context?.serverUrl ? `${message} (server: ${context.serverUrl})` : message;
}

/**
 * The `code` the server sends with the 409 for a tmux session another
 * CommandMate server created (Issue #2865). Spelled out rather than imported:
 * the server's constant lives next to the tmux gateway, which the CLI must not
 * load. `tests/unit/cli/utils/api-client-foreign-session-3334.test.ts` pins the
 * two to the same string.
 */
export const FOREIGN_SESSION_ERROR_CODE = 'session_owned_by_other_server';

/**
 * Issue #3334: what the operator reads for that 409. It has to say three
 * things the status alone does not: the session is another CommandMate
 * server's, this command therefore did nothing to it, and where to go instead.
 *
 * Issue #5027: the same 409 with `unreadable: true` only means that the server
 * could not ask who owns the session, so it names no other server and sends
 * nobody there. It speaks of this request alone: a command that stops a session
 * and then sends may have stopped it with an earlier one.
 */
export function foreignSessionMessage(payload?: ApiErrorPayload): string {
  if (payload?.unreadable === true) {
    const session = typeof payload.sessionName === 'string' && payload.sessionName !== ''
      ? `the session "${payload.sessionName}"`
      : 'the session';
    return (
      `There was no answer from tmux, so it could not be confirmed which CommandMate server ${session} belongs to. ` +
      'This request was refused: it sent nothing to that session, read nothing from it and did not stop it. ' +
      'Try again in a moment.'
    );
  }
  const name = typeof payload?.sessionName === 'string' && payload.sessionName !== ''
    ? `"${payload.sessionName}" `
    : '';
  const where = typeof payload?.sessionPath === 'string' && payload.sessionPath !== ''
    ? ` (it was started in ${payload.sessionPath})`
    : '';
  return (
    `The tmux session ${name}belongs to another CommandMate server${where}, ` +
    'so nothing was sent to it, read from it or stopped. ' +
    'Use the CommandMate server that started it, or stop that session there first.'
  );
}

/**
 * The `code` of the 503 for a session the server could not ask tmux about
 * (Issue #5027). Spelled out like {@link FOREIGN_SESSION_ERROR_CODE}; the
 * server's constant is in `src/lib/session/session-state-unreadable.ts`.
 */
export const SESSION_STATE_UNREADABLE_ERROR_CODE = 'session_state_unreadable';

/**
 * The `code` of the 409 for a roster that moved since it was read (Issue #4132).
 * Spelled out for the reason {@link FOREIGN_SESSION_ERROR_CODE} is: it comes from a route.
 */
export const ROSTER_CHANGED_ERROR_CODE = 'ROSTER_CHANGED';

/**
 * The `code` of the send route's 409 for a send its fence stopped (Issue #4534).
 * Spelled out for the reason {@link FOREIGN_SESSION_ERROR_CODE} is: the server's
 * constant lives beside the fence (`src/lib/session/terminal-fence.ts`).
 */
export const SEND_TARGET_CHANGED_ERROR_CODE = 'SEND_TARGET_CHANGED';

/**
 * Issue #4863: the `code` of the send route's 409 for a stopped session that is
 * not one of the worktree's open/pending task sessions.
 */
export const EXTRA_SESSION_REFUSED_ERROR_CODE = 'EXTRA_SESSION_REFUSED';

/**
 * Issue #4490: the `code` of the 410 the server answers for a record of a
 * deleted worktree. Mirrors `WORKTREE_DELETED_CODE` in src/lib/db/archived-record.ts
 * (the CLI does not import the server's db modules).
 */
export const WORKTREE_DELETED_ERROR_CODE = 'worktree_deleted';

/**
 * Issue #4534 (Q3 (a)): exit 34 only when the server says nothing was delivered
 * (`sendOutcome: not_sent`). `unknown`, a missing or an unknown value is no
 * proof, and stays the unexpected error it is today.
 */
function sendTargetChangedResult(payload: ApiErrorPayload): ApiErrorResult {
  return {
    message: serverErrorDetail(payload) ?? 'The send was stopped because its target changed or could not be confirmed.',
    exitCode: payload.sendOutcome === 'not_sent' ? SendTargetExitCode.CHANGED : ExitCode.UNEXPECTED_ERROR,
  };
}

/**
 * Issue #4863: exit 36 only when the server says `sendOutcome: not_sent`; any
 * other outcome is no proof and stays the unexpected error (same shape as
 * {@link sendTargetChangedResult}).
 */
function extraSessionRefusedResult(payload: ApiErrorPayload): ApiErrorResult {
  return {
    message: serverErrorDetail(payload) ?? 'The send was refused because another session owns this worktree.',
    exitCode: payload.sendOutcome === 'not_sent' ? ExtraSessionExitCode.REFUSED : ExitCode.UNEXPECTED_ERROR,
  };
}

/**
 * Classify API errors into user-friendly messages and exit codes.
 * [IA3-09] Covers: ECONNREFUSED, 400, 401/403, 404, 429, 500, timeout
 *
 * @param error - Error object or unknown
 * @param status - HTTP status code if available
 * @param payload - Parsed error body, when the response carried one (Issue #1637).
 *   Used for 5xx, and for the foreign-session 409 (Issue #3334): the other 4xx
 *   messages below are already specific, and are pinned by tests as the CLI's
 *   own wording. Issue #4149: the roster 409 is told apart by its code too.
 * @param context - Which server answered, when the caller knows (Issue #2404).
 *   Read by the 404 branch only; the other messages do not send anyone looking
 *   in the wrong place.
 * @returns User-friendly error message and exit code
 */
export function handleApiError(
  error: unknown,
  status?: number,
  payload?: ApiErrorPayload,
  context?: ApiErrorContext
): ApiErrorResult {
  // HTTP status-based errors
  if (status !== undefined) {
    switch (status) {
      case 400:
        return {
          message: 'Bad request. Check your input parameters.',
          exitCode: ExitCode.CONFIG_ERROR,
        };
      case 401:
      case 403:
        // Issue #2489: the second sentence is the one that matters during a
        // `commandmate remote` session. `remote` mints the token, hands its
        // plaintext to the phone once through the pairing handoff and deletes
        // it — so "set CM_AUTH_TOKEN" names a value the operator has no way to
        // obtain, and following that advice is a dead end (#2489's report spent
        // a session there). `--auth remote-only` is the exit: it leaves the
        // loopback listener this client dials unauthenticated while the
        // Provider's listener keeps demanding the token.
        return {
          message:
            'Authentication failed. Use --token <token> or set CM_AUTH_TOKEN environment variable. ' +
            'During a "commandmate remote" session the token is only ever shown to the paired phone — ' +
            'restart it with "commandmate remote --auth remote-only" to use the CLI from this machine without one.',
          exitCode: ExitCode.CONFIG_ERROR,
        };
      case 404:
        // Issue #2404: the sentence stays, so everything matching on it keeps
        // matching; the URL is appended because "check the worktree ID" is
        // advice about the wrong thing whenever the id is fine and the SERVER
        // is the one that is wrong.
        return {
          message: withServerUrl('Resource not found. Check the worktree ID.', context),
          exitCode: ExitCode.UNEXPECTED_ERROR,
        };
      case 409:
        // Issue #3334: the one 409 every session route shares (#2865 / #3290).
        // Without this it read "Unexpected HTTP status: 409", which does not say
        // that nothing was done, nor why. Same exit code as that default branch,
        // so a script branching on it sees no change. Every other 409 keeps the
        // default wording below — the commands that own one (send's
        // PROMPT_WAITING, verify's running run) already explain it themselves.
        if (payload?.code === FOREIGN_SESSION_ERROR_CODE) {
          return {
            message: foreignSessionMessage(payload),
            exitCode: ExitCode.UNEXPECTED_ERROR,
          };
        }
        // Issue #4534: the send's fence stopped it (exit 34 only for not_sent).
        if (payload?.code === SEND_TARGET_CHANGED_ERROR_CODE) return sendTargetChangedResult(payload);
        // Issue #4863: the extra-session refusal (exit 36 only for not_sent).
        if (payload?.code === EXTRA_SESSION_REFUSED_ERROR_CODE) return extraSessionRefusedResult(payload);
        // Issue #4149: exit 31, what the `instances` help gives for `roster_changed`.
        if (payload?.code === ROSTER_CHANGED_ERROR_CODE) {
          return {
            message: 'The roster changed since it was read, so nothing was saved to it. Run the command again.',
            exitCode: RoleExitCode.CONFLICT,
          };
        }
        return {
          message: `Unexpected HTTP status: ${status}`,
          exitCode: ExitCode.UNEXPECTED_ERROR,
        };
      case 410:
        // Issue #4490: a record (task, verification run, relay, ask) whose
        // worktree was deleted. The server's sentence says so; the default
        // "Unexpected HTTP status: 410" did not. Same exit code as that default.
        if (payload?.code === WORKTREE_DELETED_ERROR_CODE) {
          return {
            message: serverErrorDetail(payload) ?? 'The worktree of this record was deleted.',
            exitCode: ExitCode.UNEXPECTED_ERROR,
          };
        }
        return {
          message: `Unexpected HTTP status: ${status}`,
          exitCode: ExitCode.UNEXPECTED_ERROR,
        };
      case 429:
        return {
          message: 'Rate limited. Please retry after a moment.',
          exitCode: ExitCode.DEPENDENCY_ERROR,
        };
      case 500:
      default:
        if (status >= 500) {
          // Issue #1637: pass the server's own reason through. The prefix is
          // kept so "this came from the server, not from the CLI" survives, and
          // so does the log pointer when the body said nothing.
          const detail = serverErrorDetail(payload);
          return {
            message: detail
              ? `Server error: ${detail}`
              : 'Server error. Check server logs for details.',
            exitCode: ExitCode.UNEXPECTED_ERROR,
          };
        }
        return {
          message: `Unexpected HTTP status: ${status}`,
          exitCode: ExitCode.UNEXPECTED_ERROR,
        };
    }
  }

  // Network/connection errors
  if (error instanceof Error) {
    const msg = error.message || '';
    if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed')) {
      return {
        message: 'Server is not running. Start it with: commandmate start',
        exitCode: ExitCode.DEPENDENCY_ERROR,
      };
    }
    if (error.name === 'AbortError' || msg.includes('timeout') || msg.includes('Timeout')) {
      return {
        message: 'Server did not respond in time. Check server status.',
        exitCode: ExitCode.DEPENDENCY_ERROR,
      };
    }
    if (error.name === 'TypeError') {
      return {
        message: 'Network error. Check your connection and server status.',
        exitCode: ExitCode.DEPENDENCY_ERROR,
      };
    }
  }

  return {
    message: 'An unexpected error occurred.',
    exitCode: ExitCode.UNEXPECTED_ERROR,
  };
}

/**
 * Machine-readable part of a failed API response (Issue #1237).
 * Every Skill route answers `{ error, code }`; the uninstall routes add `blockers`.
 */
export interface ApiErrorPayload {
  code?: string;
  error?: string;
  blockers?: Array<{ code: string; path: string | null }>;
  /** Issue #1544: run already in flight, sent with the verify route's 409. */
  runningRunId?: number;
  /**
   * Issue #1545: every task-contract violation, sent with the tasks route's 400.
   * Printed in full so a broken contract is fixed in one pass, not one round
   * trip per mistake.
   */
  issues?: string[];
  /** Issue #2865: sent with the foreign-session 409 (`session_owned_by_other_server`). */
  sessionName?: string;
  sessionPath?: string | null;
  /** Issue #5027: sent as `true` with that 409 when the owner could not be read. Absent from older servers. */
  unreadable?: boolean;
  /**
   * Issue #3957/#3992: sent with the send route's errors after a bound relay
   * was reserved — `not_sent`: nothing reached the session, it may be sent
   * again; `unknown`: it may have, look before resending. Issue #4011: also
   * on a failure of a send with no bound relay that was recorded as its
   * attempt (`not-sent` → `not_sent`, otherwise `unknown`; no 400). Mirrors
   * src/lib/relay/relay-bind.ts RelaySendOutcome (and ChatMessage.sendOutcome).
   */
  sendOutcome?: 'sent' | 'not_sent' | 'unknown';
  /** Issue #4535 (design C6): the bound relay's outcome could not be recorded (see ChatMessage.relaySettled). */
  relaySettled?: false;
  /**
   * Issue #4534: sent with the 409 `SEND_TARGET_CHANGED` — why the fence stopped
   * the send (`worktree-gone` / `target-gone` / `tool-changed` / `dispatch-changed`
   * / `unreadable`), the request it was, where it was going and what resolves now.
   */
  reason?: string;
  requestId?: string | null;
  target?: { worktreeId: string; instanceId: string; cliToolId: string };
  current?: { cliToolId: string; resolvedBy: string } | null;
  /**
   * Issue #4116: the role routes answer `{ success: false, error: <code>, message }`,
   * so there `error` is the stable code and `message` the sentence.
   */
  success?: boolean;
  message?: string;
  /** `role_in_use`: what points at the role. */
  references?: unknown;
  /** `version_conflict`: the version the role is at now. */
  currentBodyVersion?: number;
  /** Issue #4115: a send refused because of its role says whether the setting stayed saved. */
  roleSettings?: { saved?: boolean; stored?: unknown };
  /** Issue #4115: why a launch was refused because of its role. */
  roleRefusal?: string;
  /** Issue #4863: the bound relay of a refused send, and whether its withdrawal took. */
  relayId?: string;
  relayWithdrawn?: boolean;
  /** Issue #4863: the task/session details of an extra-session refusal. */
  refusal?: Record<string, unknown>;
}

/**
 * This request's answer as it came off the wire (Issue #4535): what the send's
 * three outcomes are read from (`src/lib/send-outcome/classify-send-answer.ts`).
 * The parsed `payload` alone cannot tell a JSON body from an HTML page that
 * happens to parse, nor an empty body from a missing one.
 */
export interface WireAnswer {
  status: number;
  /** The `content-type` header, or null without one. */
  contentType: string | null;
  /** The body as text (empty for none, or when it could not be read). */
  bodyText: string;
}

/** Issue #4535: what `ApiClient.post` may be told besides the body. */
export interface PostInit {
  /** Told a 2xx as it came off the wire (status, `content-type`, body text), before it is parsed. */
  onAnswer?: (answer: WireAnswer) => void;
  /** Issue #4863: extra headers for this request only (merged over the client's own). */
  headers?: Record<string, string>;
}

/** The response's `content-type`, or null without one (or without headers at all). */
export function contentTypeOf(response: Response): string | null {
  const headers = (response as { headers?: Headers }).headers;
  return typeof headers?.get === 'function' ? headers.get('content-type') : null;
}

/**
 * API Error with exit code for CLI process.exit()
 */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
    public readonly statusCode?: number,
    /** Typed error body, when the server sent one (Issue #1237). */
    public readonly payload?: ApiErrorPayload,
    /**
     * The error `fetch` threw, when no HTTP response came back (Issue #3756):
     * the strict `respond` tells "never connected" (nothing can have been sent)
     * from "the connection broke" by its `cause.code`.
     */
    public readonly transportError?: unknown,
    /** Issue #4535: the failed response as it came, when one came. */
    public readonly answer?: WireAnswer,
  ) {
    // Issue #4535: `cause` too, so "never connected" is read the standard way
    // (this error → `fetch failed` → the socket's `ECONNREFUSED`).
    super(message, transportError !== undefined ? { cause: transportError } : undefined);
    this.name = 'ApiError';
  }

  /** Stable machine code the server assigned to this failure, if any. */
  get apiCode(): string | undefined {
    return this.payload?.code;
  }
}
