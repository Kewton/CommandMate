/**
 * "tmux could not be asked about this session" as an answer of its own
 * (Issue #5027): neither "it is not running" nor "it belongs to another server".
 *
 * No imports, on purpose: the routes and the realtime senders that give this
 * answer may not reach `lib/tmux`, where the fact is found out.
 *
 * @module lib/session/session-state-unreadable
 */

/** The stable `code` of the answer. The CLI spells the same string out. */
export const SESSION_STATE_UNREADABLE_CODE = 'session_state_unreadable';

/** What a person reads when the caller has nothing more specific to say. */
export const SESSION_STATE_UNREADABLE_MESSAGE =
  'tmux did not answer, so the state of this session is not known right now. The session was not stopped.';

/** Thrown instead of a state nobody read. */
export class SessionStateUnreadableError extends Error {
  /** @see SESSION_STATE_UNREADABLE_CODE */
  readonly code = SESSION_STATE_UNREADABLE_CODE;

  constructor(message: string = SESSION_STATE_UNREADABLE_MESSAGE) {
    super(message);
    this.name = 'SessionStateUnreadableError';
  }
}

/**
 * Whether `error` is a {@link SessionStateUnreadableError}.
 *
 * Read off `code`, not `instanceof`: the server and the route bundles each load
 * their own copy of this module, so the thrower's class and the reader's differ.
 */
export function isSessionStateUnreadableError(error: unknown): error is SessionStateUnreadableError {
  return error instanceof Error && (error as { code?: unknown }).code === SESSION_STATE_UNREADABLE_CODE;
}

/** The body of the 503. */
export function sessionStateUnreadableBody(
  message: string = SESSION_STATE_UNREADABLE_MESSAGE
): { error: string; code: typeof SESSION_STATE_UNREADABLE_CODE } {
  return { error: message, code: SESSION_STATE_UNREADABLE_CODE };
}
