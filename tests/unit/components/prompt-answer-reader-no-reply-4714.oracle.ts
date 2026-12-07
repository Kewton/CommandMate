/**
 * The table of Issue #4714 item 4 (i4): what each reader of a prompt answer's reply leaves the user
 * with, for each kind of reply — the oracle of `prompt-answer-reader-no-reply-4714.test.tsx`.
 *
 * An answer to a dialog (`/prompt-response`, `/respond`) whose POST is cut before the headers (the
 * acceptance's O-3 "drophead") has been typed by the server, yet every reader read the `fetch`
 * rejection as "failed — try again", inviting a second answer under a new key. The browser cannot
 * tell "cut before the headers (typed)" from "could not connect (not typed)": both are a rejected
 * `fetch`. So no reply is read on the safe side — "it may have arrived, look at the screen first",
 * the same words as an answer stopped part-way (`promptResponse.partial`, #4031) and as the 409
 * `SEND_OPERATION_IN_PROGRESS` (#4684). The plan review controls (R7d) did not read `partial` at
 * all, so their 409 is fixed here too.
 *
 * This file imports nothing from the product: the words are written as their message keys, and the
 * readers by their file names. One row is one (reader, reply) pair; the test turns each into one `it`.
 *
 * Not a test file: vitest collects `*.test.*` only.
 */

/** The four readers (count-4714-i4-readers.md §1). */
export type ReaderId = 'R7a' | 'R7b' | 'R7c' | 'R7d';

export interface ReaderSpec {
  id: ReaderId;
  /** The file under `src` that reads the reply (`readPromptResponseReply(`). */
  file: string;
  /** The function, by name. */
  fn: string;
  /** The route its POST goes to in this table. */
  route: 'prompt-response' | 'respond';
  /** How the user is told: a toast, or the controls' own error line. */
  says: 'toast' | 'inline';
}

export const READERS: readonly ReaderSpec[] = [
  {
    id: 'R7a', file: 'src/hooks/useWorktreeDetailController.ts', fn: 'handlePromptRespond',
    route: 'prompt-response', says: 'toast',
  },
  {
    id: 'R7b', file: 'src/components/worktree/WorktreeDetailRefactored.tsx', fn: 'handleMobilePromptRespond',
    route: 'respond', says: 'toast',
  },
  {
    id: 'R7c', file: 'src/components/worktree/TerminalSplitPaneContent.tsx', fn: 'handlePromptRespond',
    route: 'prompt-response', says: 'toast',
  },
  {
    id: 'R7d', file: 'src/components/worktree/PlanReviewControls.tsx', fn: 'post',
    route: 'prompt-response', says: 'inline',
  },
];

/**
 * Every file under `src` whose text matches /readPromptResponseReply\(/ (S8): the four readers, and
 * the module that defines it (its own `readPromptResponseOutcome` calls it; that one has no caller
 * under `src` today, only tests).
 */
export const READ_REPLY_FILES: readonly { file: string; role: 'reader' | 'definition' }[] = [
  ...READERS.map((reader) => ({ file: reader.file, role: 'reader' as const })),
  { file: 'src/lib/prompt-response-outcome.ts', role: 'definition' },
];

/** The one function every reader's `catch` calls to read "no reply" (S8). */
export const NO_REPLY_FUNCTION = 'noReplyPromptResponse';

/** The kinds of reply driven (S1〜S4, S7). */
export type ReplyKind =
  | 'no-reply'
  | 'gate-refused'
  | 'in-progress-409'
  | 'server-500'
  | 'not-found-404'
  | 'refused-200'
  | 'input-lost-no-keys-500'
  | 'input-lost-keys-sent-500'
  | 'known-refusal-200'
  | 'answered-200';

/** What the POST gets: a reply, a rejected fetch, or the page's gate refusing to send it. */
export type ReplySpec =
  | { kind: 'reply'; status: number; body: Record<string, unknown> }
  | { kind: 'reject' }
  | { kind: 'gate' };

export const REPLIES: Readonly<Record<ReplyKind, ReplySpec>> = {
  'no-reply': { kind: 'reject' },
  'gate-refused': { kind: 'gate' },
  'in-progress-409': {
    kind: 'reply', status: 409,
    body: { error: 'The same operation is still running', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' },
  },
  'server-500': { kind: 'reply', status: 500, body: { error: 'Failed to send answer to tmux: no server running' } },
  'not-found-404': { kind: 'reply', status: 404, body: { error: 'Worktree not found' } },
  'refused-200': { kind: 'reply', status: 200, body: { success: false, reason: 'prompt_no_longer_active' } },
  'input-lost-no-keys-500': {
    kind: 'reply', status: 500, body: { error: 'Failed to send answer to tmux', reason: 'answer_input_lost' },
  },
  'input-lost-keys-sent-500': {
    kind: 'reply', status: 500,
    body: { error: 'Failed to send answer to tmux', reason: 'answer_input_lost', keysSent: true },
  },
  'known-refusal-200': { kind: 'reply', status: 200, body: { success: false, reason: 'plan_review_busy' } },
  'answered-200': { kind: 'reply', status: 200, body: { success: true } },
};

/** What the user is left with once the reader is done. */
export interface Observed {
  /**
   * The notice: `toast:<message key>:<type>` for R7a〜c, `inline:<message key>` for R7d, or null
   * when nothing was said.
   */
  notice: string | null;
  /** The card / sheet (R7a〜c) or the comment typed (R7d) is still there. */
  kept: boolean;
  /** How many times the answer was POSTed for one press (S6: no resend of its own). */
  posts: number;
}

const TOAST_PARTIAL = 'toast:promptResponse.partial:warning';
const TOAST_FAILED = 'toast:promptResponse.failed:error';
const TOAST_REFUSED = 'toast:promptResponse.refused:warning';
const INLINE_MAY_HAVE_ARRIVED = 'inline:planReview.refusal.mayHaveArrived';
const INLINE_GENERIC = 'inline:planReview.refusal.generic';

/** The expected observation of one (reader, reply) pair. */
function expectedOf(reader: ReaderSpec, reply: ReplyKind): Observed {
  const toast = reader.says === 'toast';
  const posts = reply === 'gate-refused' ? 0 : 1;
  switch (reply) {
    case 'no-reply': // S1
    case 'in-progress-409': // S3
      return { notice: toast ? TOAST_PARTIAL : INLINE_MAY_HAVE_ARRIVED, kept: true, posts };
    case 'gate-refused': // S2: silent, as before
      return { notice: null, kept: true, posts };
    case 'server-500': // S4
    case 'not-found-404':
      return { notice: toast ? TOAST_FAILED : INLINE_GENERIC, kept: true, posts };
    case 'refused-200':
      return { notice: toast ? TOAST_REFUSED : INLINE_GENERIC, kept: true, posts };
    case 'input-lost-no-keys-500':
      // No `keysSent`: not part-way for the toast; the controls know the reason's own sentence (#4031).
      return { notice: toast ? TOAST_FAILED : 'inline:planReview.refusal.inputLost', kept: true, posts };
    case 'input-lost-keys-sent-500':
      // Part-way (`partial`) and a reason the controls know: the reason's own sentence comes first (#4031).
      return { notice: toast ? TOAST_PARTIAL : 'inline:planReview.refusal.inputLost', kept: true, posts };
    case 'known-refusal-200':
      return { notice: toast ? TOAST_REFUSED : 'inline:planReview.refusal.busy', kept: true, posts };
    case 'answered-200': // S7
      return { notice: null, kept: false, posts };
  }
}

export interface TableRow {
  reader: ReaderSpec;
  reply: ReplyKind;
  expected: Observed;
}

/** The rows: every reader against every reply kind. */
export const TABLE: readonly TableRow[] = READERS.flatMap((reader) =>
  (Object.keys(REPLIES) as ReplyKind[]).map((reply) => ({ reader, reply, expected: expectedOf(reader, reply) })),
);

/**
 * S9 (count G1): a POST URL that ends in `/` is still a site of its route for the guards' scanner
 * (`send-post-sites-k1.ts`), so a new mouth written that way is unlisted (red), not unseen.
 */
export const TRAILING_SLASH_SITE = {
  file: 'src/components/worktree/NewAnswerMouth4714.tsx',
  text: [
    'export function NewAnswerMouth4714({ id }: { id: string }) {',
    '  return fetch(`/api/worktrees/${id}/prompt-response/`, { method: "POST", body: "{}" });',
    '}',
  ].join('\n'),
  route: 'prompt-response',
  fn: 'NewAnswerMouth4714',
  callee: 'fetch',
} as const;
