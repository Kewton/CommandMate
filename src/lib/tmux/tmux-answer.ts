/**
 * Did tmux answer, and was the answer "it is not there"? (Issue #5027)
 *
 * A read that got no answer used to have the shape of "absent": a live session
 * was then reported as gone, forgotten by its legacy name, or killed and started
 * again. Every read decides through {@link classifyTmuxAnswer}, so what counts as
 * tmux saying "absent" is written once.
 *
 * Its own module, with no imports, because the liveness probe needs it as well
 * and is tested with `tmux.ts` replaced as a whole.
 *
 * @module lib/tmux/tmux-answer
 */

/**
 * - `answered`      - the command ran to its end; its output can be read.
 * - `absent`        - tmux said that the session, or the server, is not there.
 * - `not-installed` - there is no tmux to ask.
 * - `unanswered`    - anything else. It says nothing about the session.
 */
export type TmuxAnswer = 'answered' | 'absent' | 'not-installed' | 'unanswered';

/** How a command ended: `killed` is the child's own flag, `error` what `execFile` rejected with. */
export type TmuxOutcome =
  | { readonly ok: true; readonly killed: boolean }
  | { readonly ok: false; readonly error: unknown };

/** What tmux prints when the session, or the whole server, does not exist. */
const ABSENT_TEXTS = [
  "can't find session",
  'no server running',
  // `error connecting to <socket> (No such file or directory)`: no server was ever started.
  'No such file or directory',
  'no sessions',
] as const;

/** Classify how a tmux command ended. The order of the checks matters. */
export function classifyTmuxAnswer(outcome: TmuxOutcome): TmuxAnswer {
  if (outcome.ok) {
    // On a timeout Node sends SIGTERM; a tmux client takes it and exits 0, so the
    // call resolves with whatever had arrived. Only `killed` tells.
    return outcome.killed ? 'unanswered' : 'answered';
  }

  const { killed, signal, code, stderr, message } = (outcome.error ?? {}) as {
    killed?: unknown;
    signal?: unknown;
    code?: unknown;
    stderr?: unknown;
    message?: unknown;
  };
  if (killed === true || (signal !== undefined && signal !== null)) return 'unanswered';
  if (code === 'ENOENT') return 'not-installed';

  const text = String(stderr || message || '');
  return ABSENT_TEXTS.some((absent) => text.includes(absent)) ? 'absent' : 'unanswered';
}

export const TMUX_UNANSWERED_CODE = 'TMUX_UNANSWERED';

/** Thrown by a read that has no other way to say "there was no answer". */
export class TmuxUnansweredError extends Error {
  readonly code = TMUX_UNANSWERED_CODE;

  constructor(command: string) {
    super(`No answer to ${command}`);
    this.name = 'TmuxUnansweredError';
  }
}

/** By `code`, not `instanceof`: thrower and reader can be bundled apart. */
export function isTmuxUnansweredError(error: unknown): error is TmuxUnansweredError {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === TMUX_UNANSWERED_CODE
  );
}
