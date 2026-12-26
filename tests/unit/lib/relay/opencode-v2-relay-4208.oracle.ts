/**
 * What one sync or recovery read of an OpenCode V2 session should do when a
 * bound relay is waiting on it (Issue #4208). Written by hand from the issue's
 * decisions; it imports nothing from src/ or tests/.
 *
 * The world of every row: a requester (claude) sent one request to an
 * OpenCode V2 instance over a bound relay whose send is already confirmed, and
 * the instance's document holds one turn (closed, open, or saying nothing).
 * The instance had been showing another model before the read. The chosen path
 * runs once (`first`), or twice (`second`), and `second` observes only what the
 * second run did.
 *
 * The decisions:
 *  - a run that wrote at least one row tells the relay once, after all the
 *    rows were written; a run that wrote none tells it zero times;
 *  - a turn closed by `idle`, or closed by the next `user` message with its
 *    last assistant message finished on `stop` or `error`, is written under
 *    `oc-turn:<user id>`;
 *  - a turn closed by the next `user` message whose last assistant message
 *    finished on `tool-calls` was cut short by that next message: its row is
 *    still written, under `oc-part:<user id>`;
 *  - a turn still open, and a closed turn whose rendered body is empty, write
 *    no row;
 *  - a relay selects only rows whose key carries `-turn:`, so an `oc-turn:`
 *    row is delivered and an `oc-part:` row is recorded and announced but
 *    never delivered;
 *  - a second run changes nothing: no row, no announcement, no delivery;
 *  - the read refreshes the displayed model, so a first read that names a
 *    different model gives one model-change notice, whether or not the turn
 *    wrote a row; the second read names the same model and notices nothing;
 *  - none of these rows logs a warning or an error.
 */

export const PATHS = ['sync', 'recovery'] as const;
export type Path = (typeof PATHS)[number];

export const ENDINGS = [
  'normal',
  'tool-calls-user',
  'stop-user',
  'rejected',
  'open',
  'empty',
] as const;
export type Ending = (typeof ENDINGS)[number];

export const ROUNDS = ['first', 'second'] as const;
export type Round = (typeof ROUNDS)[number];

export interface RecoveryAnswer {
  readonly written: number;
  readonly unreadable: boolean;
}

/** What one row observes. */
export interface Observation {
  /** Bodies typed into the requester's input field, in order. */
  readonly sent: readonly string[];
  /** Times `onRelayTurnCompleted` was called (passed through to the real relay). */
  readonly notified: number;
  /** Keys (`request_id`) of the history rows written, oldest first. */
  readonly rows: readonly string[];
  /** Assistant rows this run added: their bodies and timestamps relative to BASE. */
  readonly saved: readonly { readonly content: string; readonly at: number }[];
  /** Model-change notices emitted for the worker instance. */
  readonly modelNotices: number;
  /** Names of the warnings logged, in order. */
  readonly warns: readonly string[];
  /** Names of the error logs, in order. */
  readonly errors: readonly string[];
  /** The ordinary sync's answer, or null on the recovery path. */
  readonly syncAnswer: number | null;
  /** The recovery path's answer, or null on the ordinary sync path. */
  readonly recoveryAnswer: RecoveryAnswer | null;
}

const TURN_USER_ID = 'msg_4208u0001';
const SENDER_HEADER = '[from opencode-v2 / wt-b]';
const REPLY_IDLE_STOP = 'OK STEER1 done.';
const REPLY_NEXT_USER_STOP = 'OK SHORT12 done.';
const REPLY_REJECTED =
  '> **Tool calls (1)**\n>\n> - `write` _(error: The user declined this tool call)_';
const REPLY_TOOL_CALLS_USER =
  'first step 1\n\n> **Tool calls (1)**\n>\n> - `read` — read probe.txt';

export function expectedObservation(row: Record<string, unknown>): Observation {
  const path = row.path as Path;
  const ending = row.ending as Ending;
  const round = row.round as Round;

  const first = round === 'first';
  const closesWithRow =
    ending === 'normal' ||
    ending === 'tool-calls-user' ||
    ending === 'stop-user' ||
    ending === 'rejected';
  const wrote = first && closesWithRow;
  const writtenCount = wrote ? 1 : 0;

  // Only a turn cut short by the next user message (last finish tool-calls)
  // gets the key a relay does not select.
  const key =
    ending === 'tool-calls-user'
      ? `oc-part:${TURN_USER_ID}`
      : `oc-turn:${TURN_USER_ID}`;
  const rows = wrote ? [key] : [];
  const notified = wrote ? 1 : 0;

  let sent: readonly string[] = [];
  if (wrote && ending === 'normal') sent = [`${SENDER_HEADER} ${REPLY_IDLE_STOP}`];
  if (wrote && ending === 'stop-user') sent = [`${SENDER_HEADER} ${REPLY_NEXT_USER_STOP}`];
  if (wrote && ending === 'rejected') sent = [`${SENDER_HEADER} ${REPLY_REJECTED}`];

  let saved: readonly { readonly content: string; readonly at: number }[] = [];
  if (first) {
    if (ending === 'normal') saved = [{ content: REPLY_IDLE_STOP, at: 12_000 }];
    if (ending === 'stop-user') saved = [{ content: REPLY_NEXT_USER_STOP, at: 12_000 }];
    if (ending === 'rejected') saved = [{ content: REPLY_REJECTED, at: 12_000 }];
    if (ending === 'tool-calls-user') saved = [{ content: REPLY_TOOL_CALLS_USER, at: 12_000 }];
  }

  return {
    sent,
    notified,
    rows,
    saved,
    modelNotices: first ? 1 : 0,
    warns: [],
    errors: [],
    syncAnswer: path === 'sync' ? writtenCount : null,
    recoveryAnswer:
      path === 'recovery' ? { written: writtenCount, unreadable: false } : null,
  };
}

/**
 * The scenes of the second table (Issue #4208): one conversation, several
 * requests, a write failure, a throwing notification, a second instance, and
 * the shapes where several requests share a reply or a turn.
 *
 * The world is the same real bound relay ledger and fake V2 server as the first
 * table. Each request has its own real boundary and confirmed send; its own
 * user row is in the DB at its send time, and `readTurn` reports whether the
 * worker had a turn open when that request was sent. A scene with more than one
 * request reports the bodies delivered to each request separately as well as
 * the total send count.
 *
 * The expectations below are written by hand from Issue #4208's decisions:
 *  - a read that wrote a row notifies once, after the rows; a throw from the
 *    notification is caught and logged as
 *    `opencode-v2-history-relay-notify-failed`, leaving rows and answers;
 *  - a failed second write leaves the first row, notifies for it, and the path
 *    answers 0 (sync) or `{written: 0, unreadable: true}` (recovery), logging
 *    `opencode-v2-history-sync-failed`;
 *  - a row written before the send is confirmed is held until confirmation,
 *    then delivered once;
 *  - a turn cut short by the next user after `tool-calls` is `oc-part:`; every
 *    other closed turn is `oc-turn:`;
 *  - the earliest `oc-turn:` turn after a request's boundary is its reply;
 *  - overlap is `later` when a turn was open at the request's send, `earlier`
 *    when another request's DB user row is proven between the boundary and the
 *    reply, `both` when both hold, `unknown` when an identical user row cannot
 *    be told from the request's own echo, and `none` otherwise (no note);
 *  - some scenes are known limitations left by Issue #4208 (marked in their names): two
 *    requests can receive the reply of the earlier turn, a failed request can
 *    receive the next request's answer with a note, and a human input absent
 *    from the DB leaves no note.
 */
export const SCENES = [
  'before-and-after-boundary',
  'two-turns-after-boundary',
  'second-write-fails',
  'sync-and-recovery-together',
  'row-before-send-confirmed',
  'notify-throws',
  'second-instance',
  'idle-closes-tool-calls',
  'stop-after-tool-calls-then-user',
  'next-request-in-tool-calls',
  'third-request-in-tool-calls',
  'next-request-while-writing',
  'failed-then-other-request',
  'failed-then-same-text-request',
  'two-turns-one-read',
  'human-input-in-tool-calls',
  'missing-finish-after-tool-calls',
  'unknown-finish-then-user',
  'notify-never-settles',
] as const;
export type Scene = (typeof SCENES)[number];

/** What one scene row observes. */
export interface SceneObservation {
  /** Bodies sent to the requester for each request of the scene, in order. */
  readonly delivered: Readonly<Record<string, readonly string[]>>;
  /** Every body sent to the requester in the whole scene. */
  readonly sentCount: number;
  /** Sends before the bound send was confirmed (scene with a delayed confirm). */
  readonly sentBeforeConfirm: number | null;
  /** Keys (`request_id`) of the history rows written, oldest first. */
  readonly rows: readonly string[];
  /** Times `onRelayTurnCompleted` was called (passed through unless it throws). */
  readonly notified: number;
  /** The fourth argument of each `onRelayTurnCompleted` call, in order. */
  readonly notifySettled: readonly unknown[];
  /** The `instanceId` argument of each notification call. */
  readonly notifyInstances: readonly (string | null)[];
  /** Model-change notices emitted for the worker worktree. */
  readonly modelNotices: number;
  /** Names of the warnings logged, in order. */
  readonly warns: readonly string[];
  /** Names of the error logs, in order. */
  readonly errors: readonly string[];
  /** The ordinary sync's answer, or null when only recovery ran. */
  readonly syncAnswer: number | null;
  /** The recovery path's answer, or null when only sync ran. */
  readonly recoveryAnswer: RecoveryAnswer | null;
}

const HEADER = '[from opencode-v2 / wt-b]';
const HEADER_SECOND = '[from opencode-v2-2 / wt-b]';
const NOTE_EARLIER =
  '[CommandMate relay] Note: this reply may have been processed in the same turn as another request (overlap=earlier).';
const NOTE_LATER =
  '[CommandMate relay] Note: this reply may have been processed in the same turn as another request (overlap=later).';
const NOTE_BOTH =
  '[CommandMate relay] Note: this reply may have been processed in the same turn as another request (overlap=both).';
const NOTE_UNKNOWN =
  '[CommandMate relay] Note: this reply may have been processed in the same turn as another request (overlap=unknown).';

function plain(header: string, body: string): string {
  return `${header} ${body}`;
}

function noted(header: string, note: string, body: string): string {
  return `${header}\n${note}\n${body}`;
}

export function expectedSceneObservation(row: Record<string, unknown>): SceneObservation {
  const scene = row.scene as Scene;
  const path = row.path as Path;

  let delivered: Readonly<Record<string, readonly string[]>> = { A: [] };
  let rows: readonly string[] = [];
  let warns: readonly string[] = [];
  let errors: readonly string[] = [];
  let sentBeforeConfirm: number | null = null;
  let written = 0;
  let syncAnswer: number | null = null;
  let recoveryAnswer: RecoveryAnswer | null = null;
  const bothPaths = scene === 'sync-and-recovery-together';

  switch (scene) {
    case 'before-and-after-boundary':
      rows = ['oc-turn:msg_4208pre', 'oc-turn:msg_4208uA'];
      delivered = { A: [plain(HEADER, 'after boundary')] };
      written = 2;
      break;
    case 'two-turns-after-boundary':
      rows = ['oc-turn:msg_4208u1', 'oc-turn:msg_4208u2'];
      delivered = { A: [plain(HEADER, 'first after boundary')] };
      written = 2;
      break;
    case 'second-write-fails':
      rows = ['oc-turn:msg_4208u1'];
      delivered = { A: [plain(HEADER, 'first written')] };
      errors = ['opencode-v2-history-sync-failed'];
      written = 0;
      break;
    case 'sync-and-recovery-together':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [plain(HEADER, 'together answer')] };
      syncAnswer = 1;
      recoveryAnswer = { written: 0, unreadable: false };
      written = 1;
      break;
    case 'row-before-send-confirmed':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [plain(HEADER, 'before confirm answer')] };
      sentBeforeConfirm = 0;
      written = 1;
      break;
    case 'notify-throws':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [] };
      warns = ['opencode-v2-history-relay-notify-failed'];
      written = 1;
      break;
    case 'second-instance':
      rows = ['oc-turn:msg_4208inst2'];
      delivered = {
        'instance-1': [],
        'instance-2': [plain(HEADER_SECOND, 'second instance answer')],
      };
      written = 1;
      break;
    case 'idle-closes-tool-calls':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [plain(HEADER, 'idle keeps oc-turn')] };
      written = 1;
      break;
    case 'stop-after-tool-calls-then-user':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [plain(HEADER, 'step one\n\nfinal answer')] };
      written = 1;
      break;
    case 'next-request-in-tool-calls':
      rows = ['oc-part:msg_4208uA', 'oc-turn:msg_4208uB'];
      delivered = {
        A: [noted(HEADER, NOTE_EARLIER, 'continued answer')],
        B: [noted(HEADER, NOTE_LATER, 'continued answer')],
      };
      written = 2;
      break;
    case 'third-request-in-tool-calls':
      rows = ['oc-part:msg_4208uA', 'oc-part:msg_4208uB', 'oc-turn:msg_4208uC'];
      delivered = {
        A: [noted(HEADER, NOTE_EARLIER, 'continued answer')],
        B: [noted(HEADER, NOTE_BOTH, 'continued answer')],
        C: [noted(HEADER, NOTE_LATER, 'continued answer')],
      };
      written = 3;
      break;
    case 'next-request-while-writing':
      rows = ['oc-turn:msg_4208uA', 'oc-turn:msg_4208uB'];
      delivered = {
        A: [noted(HEADER, NOTE_EARLIER, 'A answer')],
        B: [noted(HEADER, NOTE_LATER, 'A answer')],
      };
      written = 2;
      break;
    case 'failed-then-other-request':
      rows = ['oc-turn:msg_4208uB'];
      delivered = {
        A: [noted(HEADER, NOTE_EARLIER, 'B answer')],
        B: [plain(HEADER, 'B answer')],
      };
      written = 1;
      break;
    case 'failed-then-same-text-request':
      rows = ['oc-turn:msg_4208uB'];
      delivered = {
        A: [noted(HEADER, NOTE_UNKNOWN, 'B answer')],
        B: [plain(HEADER, 'B answer')],
      };
      written = 1;
      break;
    case 'two-turns-one-read':
      rows = ['oc-turn:msg_4208uA', 'oc-turn:msg_4208uB'];
      delivered = {
        A: [plain(HEADER, 'A answer')],
        B: [plain(HEADER, 'B answer')],
      };
      written = 2;
      break;
    case 'human-input-in-tool-calls':
      rows = ['oc-part:msg_4208uA', 'oc-turn:msg_4208uHuman'];
      delivered = { A: [plain(HEADER, 'continued answer')] };
      written = 2;
      break;
    case 'missing-finish-after-tool-calls':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [plain(HEADER, 'step one\n\nfinal answer')] };
      written = 1;
      break;
    case 'unknown-finish-then-user':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [plain(HEADER, 'unknown finish answer')] };
      written = 1;
      break;
    case 'notify-never-settles':
      rows = ['oc-turn:msg_4208uA'];
      delivered = { A: [] };
      written = 1;
      break;
  }

  if (!bothPaths) {
    if (path === 'sync') {
      syncAnswer = written;
      recoveryAnswer = null;
    } else {
      syncAnswer = null;
      recoveryAnswer =
        scene === 'second-write-fails'
          ? { written: 0, unreadable: true }
          : { written, unreadable: false };
    }
  }

  const sentCount = Object.values(delivered).reduce((count, bodies) => count + bodies.length, 0);
  return {
    delivered,
    sentCount,
    sentBeforeConfirm,
    rows,
    notified: 1,
    notifySettled: [true],
    notifyInstances: scene === 'second-instance' ? ['opencode-v2-2'] : ['opencode-v2'],
    modelNotices: 1,
    warns,
    errors,
    syncAnswer,
    recoveryAnswer,
  };
}

/**
 * The third table (Issue #4208): child sessions and sessions that cannot be
 * read. One request A is waiting for the worker at boundary `timeAt(10_000)`
 * with no turn open at send. The root conversation holds the closed turn whose
 * reply is `parent answer`; child, grandchild and cycle conversations also
 * hold closed turns with their own words, so a reader that ignores `parentID`
 * would write them. Every reply is plain (no overlap note).
 *
 * The reading decisions of Issue #4208:
 *  - a session whose `parentID` is a non-empty string is a child: the ordinary
 *    sync stops there (no messages, no row, no model notice) and the recovery
 *    walks up to the root and recovers the root instead;
 *  - walking to the root does not move the model display; reading the root
 *    directly does;
 *  - a session that cannot be read writes nothing; the ordinary sync retries
 *    once after a short real wait, the recovery does not retry;
 *  - a parent chain cycle, a chain longer than the 10-edge traversal cap (this
 *    scene's chain has 12 edges) and an unreadable parent answer
 *    `{written: 0, unreadable: true}` with one
 *    `opencode-v2-history-unavailable` warning (whose reason names the kind:
 *    `parent-unreadable`, `parent-cycle`, `parent-depth-exceeded`, or
 *    `session-unreadable` when the called session itself cannot be read) and no
 *    reads of messages;
 *  - the 10-edge cap's boundary is pinned by two scenes: ten parent edges reach
 *    and recover the root, while eleven stop with `parent-depth-exceeded`
 *    without reading the eleventh parent;
 *  - an empty-string `parentID` is the root;
 *  - `sessionsRead` and `messagesRead` are first-seen order without repeats;
 *    `sessionReadCount` is kept only for the cycle, two-unreadable and
 *    one-unreadable scenes, and `sessionsRead` is null for the long chain.
 */
export const SESSION_SCENES = [
  'child-finished-parent-running',
  'parent-finished-while-disconnected',
  'child-then-root-same-path',
  'grandchild-to-root',
  'parent-session-500',
  'parent-cycle',
  'long-parent-chain',
  'ten-parent-edges',
  'eleven-parent-edges',
  'root-unreadable-twice',
  'root-unreadable-once',
  'root-messages-unreadable',
  'root-partial-pages-twice',
  'empty-parent-id',
] as const;
export type SessionScene = (typeof SESSION_SCENES)[number];

/** What one parent/child or unreadable-session row observes. */
export interface SessionObservation {
  /** Bodies sent to the requester A, in order (all with no overlap note). */
  readonly delivered: readonly string[];
  /** Keys (`request_id`) of the history rows written, oldest first. */
  readonly rows: readonly string[];
  /** Times `onRelayTurnCompleted` was called. */
  readonly notified: number;
  /** Model-change notices emitted for the worker instance. */
  readonly modelNotices: number;
  /** Names of the warnings logged, in order. */
  readonly warns: readonly string[];
  /** The `reason` argument of each `opencode-v2-history-unavailable` warning. */
  readonly unavailableReasons: readonly string[];
  /** Names of the error logs, in order. */
  readonly errors: readonly string[];
  /** Answers in the order the path was called: a number (sync) or recovery answer. */
  readonly answers: readonly (number | RecoveryAnswer)[];
  /** Session IDs read by `GET /api/session/{id}`, first-seen order; null for the long chain. */
  readonly sessionsRead: readonly string[] | null;
  /** Total session reads for the cycle and unreadable scenes; null elsewhere. */
  readonly sessionReadCount: number | null;
  /** Session IDs whose messages were read, first-seen order. */
  readonly messagesRead: readonly string[];
}

const SESSION_ROOT_ID = 'ses_4208root';
const SESSION_CHILD_ID = 'ses_4208child';
const SESSION_GRANDCHILD_ID = 'ses_4208grand';
const SESSION_CYCLE_A = 'ses_4208a';
const SESSION_CYCLE_B = 'ses_4208b';
const SESSION_CYCLE_C = 'ses_4208c';
const ROOT_TURN_KEY = 'oc-turn:msg_4208rootU';
const WARN_UNAVAILABLE = 'opencode-v2-history-unavailable';
const chainSessionIds = (last: number): string[] =>
  Array.from({ length: last + 1 }, (_value, index) => `ses_4208chain${index}`);

export function expectedSessionObservation(row: Record<string, unknown>): SessionObservation {
  const scene = row.scene as SessionScene;
  const path = row.path as Path;

  let delivered: readonly string[] = [];
  let rows: readonly string[] = [];
  let notified = 0;
  let modelNotices = 0;
  let warns: readonly string[] = [];
  let unavailableReasons: readonly string[] = [];
  let answers: readonly (number | RecoveryAnswer)[] = [];
  let sessionsRead: readonly string[] | null = [];
  let sessionReadCount: number | null = null;
  let messagesRead: readonly string[] = [];

  switch (scene) {
    case 'child-finished-parent-running':
      if (path === 'sync') {
        sessionsRead = [SESSION_CHILD_ID];
        messagesRead = [];
        answers = [0];
      } else {
        sessionsRead = [SESSION_CHILD_ID, SESSION_ROOT_ID];
        messagesRead = [SESSION_ROOT_ID];
        answers = [{ written: 0, unreadable: false }];
      }
      break;
    case 'parent-finished-while-disconnected':
      if (path === 'sync') {
        sessionsRead = [SESSION_CHILD_ID];
        messagesRead = [];
        answers = [0];
      } else {
        sessionsRead = [SESSION_CHILD_ID, SESSION_ROOT_ID];
        messagesRead = [SESSION_ROOT_ID];
        rows = [ROOT_TURN_KEY];
        notified = 1;
        delivered = [plain(HEADER, 'parent answer')];
        answers = [{ written: 1, unreadable: false }];
      }
      break;
    case 'child-then-root-same-path':
      sessionsRead = [SESSION_CHILD_ID, SESSION_ROOT_ID];
      messagesRead = [SESSION_ROOT_ID];
      rows = [ROOT_TURN_KEY];
      notified = 1;
      delivered = [plain(HEADER, 'parent answer')];
      modelNotices = 1;
      answers =
        path === 'sync'
          ? [0, 1]
          : [
              { written: 1, unreadable: false },
              { written: 0, unreadable: false },
            ];
      break;
    case 'grandchild-to-root':
      sessionsRead = [SESSION_GRANDCHILD_ID, SESSION_CHILD_ID, SESSION_ROOT_ID];
      messagesRead = [SESSION_ROOT_ID];
      rows = [ROOT_TURN_KEY];
      notified = 1;
      delivered = [plain(HEADER, 'parent answer')];
      answers = [{ written: 1, unreadable: false }];
      break;
    case 'parent-session-500':
      sessionsRead = [SESSION_CHILD_ID, SESSION_ROOT_ID];
      warns = [WARN_UNAVAILABLE];
      unavailableReasons = ['parent-unreadable'];
      answers = [{ written: 0, unreadable: true }];
      break;
    case 'parent-cycle':
      sessionsRead = [SESSION_CYCLE_A, SESSION_CYCLE_B, SESSION_CYCLE_C];
      sessionReadCount = 3;
      warns = [WARN_UNAVAILABLE];
      unavailableReasons = ['parent-cycle'];
      answers = [{ written: 0, unreadable: true }];
      break;
    case 'long-parent-chain':
      sessionsRead = null;
      messagesRead = [];
      warns = [WARN_UNAVAILABLE];
      unavailableReasons = ['parent-depth-exceeded'];
      answers = [{ written: 0, unreadable: true }];
      break;
    case 'ten-parent-edges':
      sessionsRead = chainSessionIds(10);
      messagesRead = ['ses_4208chain10'];
      rows = ['oc-turn:msg_4208chain10U'];
      notified = 1;
      delivered = [plain(HEADER, 'chain 10 answer')];
      answers = [{ written: 1, unreadable: false }];
      break;
    case 'eleven-parent-edges':
      sessionsRead = chainSessionIds(10);
      messagesRead = [];
      warns = [WARN_UNAVAILABLE];
      unavailableReasons = ['parent-depth-exceeded'];
      answers = [{ written: 0, unreadable: true }];
      break;
    case 'root-unreadable-twice':
      sessionsRead = [SESSION_ROOT_ID];
      warns = [WARN_UNAVAILABLE];
      unavailableReasons = ['session-unreadable'];
      if (path === 'sync') {
        sessionReadCount = 2;
        answers = [0];
      } else {
        sessionReadCount = 1;
        answers = [{ written: 0, unreadable: true }];
      }
      break;
    case 'root-unreadable-once':
      sessionsRead = [SESSION_ROOT_ID];
      if (path === 'sync') {
        sessionReadCount = 2;
        messagesRead = [SESSION_ROOT_ID];
        rows = [ROOT_TURN_KEY];
        notified = 1;
        delivered = [plain(HEADER, 'parent answer')];
        modelNotices = 1;
        answers = [1];
      } else {
        sessionReadCount = 1;
        warns = [WARN_UNAVAILABLE];
        unavailableReasons = ['session-unreadable'];
        answers = [{ written: 0, unreadable: true }];
      }
      break;
    case 'root-messages-unreadable':
      sessionsRead = [SESSION_CHILD_ID, SESSION_ROOT_ID];
      messagesRead = [SESSION_ROOT_ID];
      warns = [WARN_UNAVAILABLE];
      unavailableReasons = ['messages-unreadable'];
      answers = [{ written: 0, unreadable: true }];
      break;
    case 'root-partial-pages-twice':
      sessionsRead = [SESSION_CHILD_ID, SESSION_ROOT_ID];
      messagesRead = [SESSION_ROOT_ID];
      rows = ['oc-turn:msg_4208rootU'];
      notified = 1;
      delivered = [plain(HEADER, 'page zero answer')];
      answers = [
        { written: 1, unreadable: true },
        { written: 0, unreadable: true },
      ];
      break;
    case 'empty-parent-id':
      sessionsRead = [SESSION_ROOT_ID];
      messagesRead = [SESSION_ROOT_ID];
      rows = [ROOT_TURN_KEY];
      notified = 1;
      delivered = [plain(HEADER, 'parent answer')];
      modelNotices = 1;
      answers =
        path === 'sync' ? [1] : [{ written: 1, unreadable: false }];
      break;
  }

  return {
    delivered,
    rows,
    notified,
    modelNotices,
    warns,
    unavailableReasons,
    errors: [],
    answers,
    sessionsRead,
    sessionReadCount,
    messagesRead,
  };
}

/**
 * The saved-row table (Issue #4208): rows already in History, written by an
 * earlier version under `oc-turn:` or as the new `oc-part:`, must not be
 * written a second time, must not announce, must not be delivered, and must
 * not trigger the recovery truncation warning. The rows are placed before the
 * relay's boundary, with real `createMessage`.
 *
 * The first scene is a control that is green even before the fix: the old key
 * is `oc-turn:` and the ordinary resolver finds it. The other two measure the
 * recovery path's cap: the oldest page-read turn saved as `oc-part:` must count
 * as saved (no truncation warning), and the one turn over the 50-turn cap saved
 * as `oc-part:` must count as saved (no truncation warning).
 */
export const SAVED_SCENES = [
  'preexisting-old-key',
  'oldest-page-oc-part',
  'oldest-of-51-oc-part',
] as const;
export type SavedScene = (typeof SAVED_SCENES)[number];

/** What one saved-row scene observes. */
export interface SavedObservation {
  /** Bodies sent to the requester A, in order. */
  readonly delivered: readonly string[];
  /** Every assistant row key in the worker's History, oldest first. */
  readonly rows: readonly string[];
  /** Times `onRelayTurnCompleted` was called. */
  readonly notified: number;
  /** Names of the warnings logged, in order. */
  readonly warns: readonly string[];
  /** Names of the error logs, in order. */
  readonly errors: readonly string[];
  /** Answers in the order the path was called. */
  readonly answers: readonly (number | RecoveryAnswer)[];
}

const ROWS_PAGE_CAP = [
  'oc-turn:msg_4208pg1U',
  'oc-part:msg_4208pg2U',
  'oc-turn:msg_4208pg3U',
  'oc-turn:msg_4208pg4U',
  'oc-turn:msg_4208pg5U',
  'oc-turn:msg_4208pg6U',
];

const ROWS_51 = [
  'oc-part:msg_4208c1U',
  ...Array.from({ length: 50 }, (_value, index) => `oc-turn:msg_4208c${index + 2}U`),
];

export function expectedSavedObservation(row: Record<string, unknown>): SavedObservation {
  const scene = row.scene as SavedScene;
  const path = row.path as Path;

  let rows: readonly string[] = ['oc-turn:msg_4208s1u1'];
  if (scene === 'oldest-page-oc-part') rows = ROWS_PAGE_CAP;
  if (scene === 'oldest-of-51-oc-part') rows = ROWS_51;

  const answers: readonly (number | RecoveryAnswer)[] =
    path === 'sync' ? [0] : [{ written: 0, unreadable: false }];

  return {
    delivered: [],
    rows,
    notified: 0,
    warns: [],
    errors: [],
    answers,
  };
}

/**
 * The key-reader table (Issue #4208): `isAgentAuthoredMarkdown` and
 * `resolveAgentTurnKey` must read `oc-part:msg_x` exactly as `oc-turn:msg_x`:
 * the Markdown reader answers true for both, and the turn-key resolver returns
 * the whole key for both. Any other key is not agent-authored Markdown (false)
 * and names no turn (null).
 *
 * `reply-ledger` is the one exception: it must NOT read `oc-part:` — a turn cut
 * short mid-tool must not be taken as the answer to `ask` or `reply`, so only
 * the full `oc-turn:msg_x` is selected and both `oc-part:msg_x` and
 * `other:msg_x` select nothing (null).
 */
export const KEY_READERS = [
  'isAgentAuthoredMarkdown',
  'resolveAgentTurnKey',
  'reply-ledger',
] as const;
export type KeyReader = (typeof KEY_READERS)[number];

export const KEY_KINDS = ['oc-turn:msg_x', 'oc-part:msg_x', 'other:msg_x'] as const;
export type KeyKind = (typeof KEY_KINDS)[number];

export function expectedKeyReading(row: Record<string, unknown>): boolean | string | null {
  const reader = row.reader as KeyReader;
  const key = row.key as KeyKind;
  const isTurnKey = key === 'oc-turn:msg_x' || key === 'oc-part:msg_x';
  if (reader === 'isAgentAuthoredMarkdown') return isTurnKey;
  if (reader === 'reply-ledger') return key === 'oc-turn:msg_x' ? key : null;
  return isTurnKey ? key : null;
}

/**
 * The known-limitation row (Issue #4208): a child session ends before its
 * parent finishes writing; B is sent while the parent is still writing. The
 * child's stop closed the turn record, so B is recorded as sent while no turn
 * was open (`turnOpenAtSend: false`), and the overlap judgement does not add
 * `later`: B receives the earlier request's reply (`A answer`) with no overlap
 * note, while A receives it with `earlier`.
 *
 * 正しい動きではない。T2（#4208）で `later` に変える。
 * This row is fixed only after Issue #4208's next stage; it is pinned here as
 * the current limitation, not as the desired behaviour.
 */
export interface LimitObservation {
  /** Bodies sent to each request, A and B. */
  readonly delivered: Readonly<Record<string, readonly string[]>>;
  /** Whether the root started frame alone opened the turn (guards against no frame landing). */
  readonly turnOpenAfterRootStarted: boolean;
  /** The turnOpenAtSend recorded on B's bound relay. */
  readonly turnOpenAtSendB: boolean | null;
  /** Keys of the history rows written, oldest first. */
  readonly rows: readonly string[];
  /** Times `onRelayTurnCompleted` was called. */
  readonly notified: number;
  /** Names of the warnings logged, in order. */
  readonly warns: readonly string[];
  /** Names of the error logs, in order. */
  readonly errors: readonly string[];
  /** Answers in the order the path was called. */
  readonly answers: readonly (number | RecoveryAnswer)[];
}

export function expectedLimitObservation(row: Record<string, unknown>): LimitObservation {
  const path = row.path as Path;
  return {
    delivered: {
      A: [noted(HEADER, NOTE_EARLIER, 'A answer')],
      B: [plain(HEADER, 'A answer')],
    },
    // Without this reading, an ingest that dropped every frame would still give
    // turnOpenAtSendB: false and pass the row.
    turnOpenAfterRootStarted: true,
    turnOpenAtSendB: false,
    rows: ['oc-turn:msg_4208limAu', 'oc-turn:msg_4208limBu'],
    notified: 1,
    warns: [],
    errors: [],
    answers: path === 'sync' ? [2] : [{ written: 2, unreadable: false }],
  };
}

/**
 * The subscription-to-relay table (Issue #4208): a reply that ended while the
 * stream was down is recovered on reconnect, under the last frame delivered
 * before the drop.
 *
 *  - `root`: the root session's frame was last; the recovery reads the root and
 *    delivers `parent answer`, latches its model, and reads the root's messages
 *    once;
 *  - `child`: the child session's frame was last; the recovery walks to the root
 *    and delivers its answer without moving the model display, writes no child
 *    row, and reads the root's messages once;
 *  - `child-parent-unreadable`: the root session cannot be read; nothing is
 *    written or delivered, and the recovery's four attempts (one plus three
 *    retries) log four `opencode-v2-history-unavailable` warnings, all with
 *    reason `parent-unreadable` (the mark that it walked from the child to the
 *    root), followed by one `opencode-v2-history-recovery-failed`.
 */
export const SUBSCRIPTION_LASTS = ['root', 'child', 'child-parent-unreadable'] as const;
export type SubscriptionLast = (typeof SUBSCRIPTION_LASTS)[number];

/** What one subscription-to-relay row observes. */
export interface SubscriptionObservation {
  /** Bodies sent to the requester A, in order. */
  readonly delivered: readonly string[];
  /** Keys (`request_id`) of the history rows written, oldest first. */
  readonly rows: readonly string[];
  /** Times `onRelayTurnCompleted` was called. */
  readonly notified: number;
  /** Model-change notices emitted for the worker instance. */
  readonly modelNotices: number;
  /** Number of `/api/event` connections opened. */
  readonly connections: number;
  /** Number of reads of the root session's `/message`. */
  readonly rootMessageReads: number;
  /** Names of warnings starting with `opencode-v2-history-`, in order. */
  readonly historyWarns: readonly string[];
  /** The `reason` argument of each `opencode-v2-history-unavailable` warning, in order. */
  readonly unavailableReasons: readonly string[];
  /** Names of the error logs, in order. */
  readonly errors: readonly string[];
}

export function expectedSubscriptionObservation(
  row: Record<string, unknown>
): SubscriptionObservation {
  const last = row.last as SubscriptionLast;
  if (last === 'child-parent-unreadable') {
    return {
      delivered: [],
      rows: [],
      notified: 0,
      modelNotices: 0,
      connections: 2,
      rootMessageReads: 0,
      historyWarns: [
        'opencode-v2-history-unavailable',
        'opencode-v2-history-unavailable',
        'opencode-v2-history-unavailable',
        'opencode-v2-history-unavailable',
        'opencode-v2-history-recovery-failed',
      ],
      unavailableReasons: [
        'parent-unreadable',
        'parent-unreadable',
        'parent-unreadable',
        'parent-unreadable',
      ],
      errors: [],
    };
  }
  return {
    delivered: [plain(HEADER, 'parent answer')],
    rows: ['oc-turn:msg_4208rootU'],
    notified: 1,
    modelNotices: last === 'root' ? 1 : 0,
    connections: 2,
    rootMessageReads: 1,
    historyWarns: [],
    unavailableReasons: [],
    errors: [],
  };
}

/**
 * The known-limitation row (Issue #4208): when the recovery on reconnect can
 * read only the newer page, the older request's turn — on the unreadable page —
 * is skipped, so the next request's reply is delivered to the earlier request
 * as well: with the `earlier` overlap note to A and plain to B. Writing the
 * older turn on the next recovery does not take the wrong delivery back.
 *
 * This is a known limitation, not the desired behaviour.
 */
export interface StalePageLimitObservation {
  /** Bodies sent to each request, A and B. */
  readonly delivered: Readonly<Record<string, readonly string[]>>;
  /** Keys of the history rows written, oldest first. */
  readonly rows: readonly string[];
  /** Times `onRelayTurnCompleted` was called. */
  readonly notified: number;
  /** Names of the warnings logged, in order. */
  readonly warns: readonly string[];
  /** Names of the error logs, in order. */
  readonly errors: readonly string[];
  /** Answers in the order the path was called. */
  readonly answers: readonly (number | RecoveryAnswer)[];
}

export function expectedStalePageLimitObservation(): StalePageLimitObservation {
  return {
    delivered: {
      A: [noted(HEADER, NOTE_EARLIER, 'B answer')],
      B: [plain(HEADER, 'B answer')],
    },
    rows: ['oc-turn:msg_4208uB', 'oc-turn:msg_4208uA'],
    notified: 2,
    warns: [],
    errors: [],
    answers: [
      { written: 1, unreadable: true },
      { written: 1, unreadable: false },
    ],
  };
}
