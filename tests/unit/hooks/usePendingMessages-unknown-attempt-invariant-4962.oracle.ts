/**
 * Issue #4962 — the expectation of the table `usePendingMessages-unknown-attempt-invariant-4962.test.tsx`,
 * written by hand from the invariant (the issue's decision, brief-4962), never read from the product: nothing
 * here imports `src/`.
 *
 * The invariant: while one attempt of a text to a target may have arrived, its row is never `error` and is never
 * sent (an automatic resend included) without a confirmation. It ends only by an echo in THAT target's
 * transcript, past the attempt's baseline, or by the person's discard.
 *
 * Row A is the row under test. It is sent (or pressed) at the seconds 1, 2, 3 — its last attempt is the one
 * `result` answers. With `rows = 2`, row B is another row of the same text to the same target, `unknown`, sent at
 * second 1.5 (0.5 when A's only attempt is the composer's). `since` is the second whose send time the row
 * carries, and the baseline is the transcript of that second (`old-1` … `old-<since>`).
 */

export type Prior = 'none' | 'row-unknown-1' | 'row-unknown-2' | 'composer-mark' | 'gate-held-unknown';
export type Entry = 'row-retry' | 'composer-send' | 'auto-resend' | 'retry-after-gate';
export type Result =
  | 'not_sent' | 'role-409' | 'target-409' | 'page-gate' | 'held' | 'offline' | 'unknown' | 'created' | 'echo';
export type Seat = 'same' | 'switched';

export interface UnknownAttemptRow {
  prior: Prior;
  entry: Entry;
  result: Result;
  seat: Seat;
  rows: 1 | 2;
}

export interface UnknownAttemptObservation {
  /** Row A once its last attempt was answered (`gone`: it left `pending`). */
  status: 'error' | 'unknown' | 'sending' | 'gone';
  /** What its bubble is drawn as (`optimisticState`). */
  shown: 'error' | 'unknown' | 'sending' | 'held' | null;
  queued: boolean | null;
  since: number | null;
  baseline: string[] | null;
  /** POSTs of A that left, once answered. */
  posts: number;
  /** … after the connection is back (an automatic resend is one more). */
  postsAfterRecovery: number;
  /** Whether A's plain [retry] sends nothing until the person confirms; null when A offers no [retry]. */
  asks: boolean | null;
  postsAfterPlainRetry: number | null;
  postsAfterConfirmedRetry: number | null;
  /** The rows left while another seat, whose transcript holds the same text, is shown; null: never switched. */
  leftWhileAway: string[] | null;
  /** The rows left after ONE echo in their own seat (and, when switched, one more trip away and back). */
  leftAfterEcho: string[];
}

type Line = readonly [
  status: UnknownAttemptObservation['status'],
  shown: UnknownAttemptObservation['shown'],
  queued: boolean | null,
  since: 1 | 2 | 3 | null,
  posts: number,
  postsAfterRecovery: number,
  asks: boolean | null,
  leftOfOne: '' | 'A',
  leftOfTwo: '' | 'A' | 'B',
];

const F = false;
const T = true;

/** The entrances a row can come by: every pair of `prior` and `entry` the table keeps. */
export const ENTRANCES = {
  // No earlier attempt that may have arrived: as before (the controls).
  'none/composer-send': {
    not_sent: ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'role-409': ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'target-409': ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'page-gate': ['gone', null, null, null, 0, 0, null, '', ''],
    held: ['sending', 'held', T, 1, 0, 0, F, 'A', 'A'],
    offline: ['sending', 'sending', T, 1, 0, 1, null, '', 'B'],
    unknown: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'A'],
    created: ['sending', 'sending', F, 1, 1, 1, null, '', 'B'],
    echo: ['gone', null, null, null, 1, 1, null, '', 'B'],
  },
  'none/row-retry': {
    not_sent: ['error', 'error', F, 2, 2, 2, F, 'A', 'A'],
    'role-409': ['error', 'error', F, 2, 2, 2, F, 'A', 'A'],
    'target-409': ['error', 'error', F, 2, 2, 2, F, 'A', 'A'],
    'page-gate': ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    held: ['sending', 'held', T, 2, 1, 1, F, 'A', 'A'],
    offline: ['sending', 'sending', T, 2, 1, 2, null, '', 'B'],
    unknown: ['unknown', 'unknown', F, 2, 2, 2, T, '', 'A'],
    created: ['sending', 'sending', F, 2, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
  // The automatic resend keeps the first send's time and baseline.
  'none/auto-resend': {
    not_sent: ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'role-409': ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'target-409': ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'page-gate': ['sending', 'error', T, 1, 0, 0, F, '', 'B'],
    held: ['sending', 'held', T, 1, 0, 0, F, 'A', 'A'],
    offline: ['error', 'error', F, 1, 0, 0, F, 'A', 'A'],
    unknown: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    created: ['sending', 'sending', F, 1, 1, 1, null, '', 'B'],
    echo: ['gone', null, null, null, 1, 1, null, '', 'B'],
  },
  'none/retry-after-gate': {
    not_sent: ['error', 'error', F, 3, 2, 2, F, 'A', 'A'],
    'role-409': ['error', 'error', F, 3, 2, 2, F, 'A', 'A'],
    'target-409': ['error', 'error', F, 3, 2, 2, F, 'A', 'A'],
    'page-gate': ['sending', 'held', T, 2, 1, 1, F, 'A', 'A'],
    held: ['sending', 'held', T, 3, 1, 1, F, 'A', 'A'],
    offline: ['sending', 'sending', T, 3, 1, 2, null, '', 'B'],
    unknown: ['unknown', 'unknown', F, 3, 2, 2, T, '', 'A'],
    created: ['sending', 'sending', F, 3, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
  // An earlier attempt may have arrived: never `error`, never sent unasked, back to the FIRST such attempt.
  'row-unknown-1/row-retry': {
    not_sent: ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'role-409': ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'target-409': ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'page-gate': ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    held: ['unknown', 'held', F, 1, 1, 1, F, '', 'B'],
    offline: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    unknown: ['unknown', 'unknown', F, 2, 2, 2, T, '', 'A'],
    created: ['sending', 'sending', F, 2, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
  // `page-gate` and `held` put the row back as it was before this press: its second attempt's.
  'row-unknown-2/row-retry': {
    not_sent: ['unknown', 'unknown', F, 1, 3, 3, T, '', 'B'],
    'role-409': ['unknown', 'unknown', F, 1, 3, 3, T, '', 'B'],
    'target-409': ['unknown', 'unknown', F, 1, 3, 3, T, '', 'B'],
    'page-gate': ['unknown', 'unknown', F, 2, 2, 2, T, '', 'A'],
    held: ['unknown', 'held', F, 2, 2, 2, F, '', 'A'],
    offline: ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    unknown: ['unknown', 'unknown', F, 3, 3, 3, T, '', 'A'],
    created: ['sending', 'sending', F, 3, 3, 3, null, '', 'B'],
    echo: ['gone', null, null, null, 3, 3, null, '', 'B'],
  },
  // The composer's confirmed resend is a new row: it has its own time and baseline only.
  'composer-mark/composer-send': {
    not_sent: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'A'],
    'role-409': ['unknown', 'unknown', F, 1, 1, 1, T, '', 'A'],
    'target-409': ['unknown', 'unknown', F, 1, 1, 1, T, '', 'A'],
    'page-gate': ['gone', null, null, null, 0, 0, null, '', ''],
    held: ['sending', 'held', T, 1, 0, 0, F, 'A', 'A'],
    offline: ['unknown', 'unknown', F, 1, 0, 0, T, '', 'A'],
    unknown: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'A'],
    created: ['sending', 'sending', F, 1, 1, 1, null, '', 'B'],
    echo: ['gone', null, null, null, 1, 1, null, '', 'B'],
  },
  'composer-mark/row-retry': {
    not_sent: ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'role-409': ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'target-409': ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'page-gate': ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    held: ['unknown', 'held', F, 1, 1, 1, F, '', 'B'],
    offline: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    unknown: ['unknown', 'unknown', F, 2, 2, 2, T, '', 'A'],
    created: ['sending', 'sending', F, 2, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
  // The held attempt was the confirmed one and sent nothing: the press after the gate asks nothing (#4622).
  'composer-mark/retry-after-gate': {
    not_sent: ['unknown', 'unknown', F, 2, 1, 1, T, '', 'A'],
    'role-409': ['unknown', 'unknown', F, 2, 1, 1, T, '', 'A'],
    'target-409': ['unknown', 'unknown', F, 2, 1, 1, T, '', 'A'],
    'page-gate': ['sending', 'held', T, 1, 0, 0, F, 'A', 'A'],
    held: ['sending', 'held', T, 2, 0, 0, F, 'A', 'A'],
    offline: ['unknown', 'unknown', F, 2, 0, 0, T, '', 'A'],
    unknown: ['unknown', 'unknown', F, 2, 1, 1, T, '', 'A'],
    created: ['sending', 'sending', F, 2, 1, 1, null, '', 'B'],
    echo: ['gone', null, null, null, 1, 1, null, '', 'B'],
  },
  'gate-held-unknown/retry-after-gate': {
    not_sent: ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'role-409': ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'target-409': ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    'page-gate': ['unknown', 'held', F, 1, 1, 1, F, '', 'B'],
    held: ['unknown', 'held', F, 1, 1, 1, F, '', 'B'],
    offline: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    unknown: ['unknown', 'unknown', F, 3, 2, 2, T, '', 'A'],
    created: ['sending', 'sending', F, 3, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
} as const satisfies Record<string, Record<Result, Line>>;

const BASELINE = { 1: ['old-1'], 2: ['old-1', 'old-2'], 3: ['old-1', 'old-2', 'old-3'] } as const;

/** Takes a table row as the mouth hands it; its axes are {@link UnknownAttemptRow}. */
export function unknownAttemptOracle(table: Record<string, unknown>): UnknownAttemptObservation {
  const row = table as unknown as UnknownAttemptRow;
  const lines: Record<Result, Line> = ENTRANCES[`${row.prior}/${row.entry}` as keyof typeof ENTRANCES];
  const away = row.seat === 'switched';
  // An echo that lands while another seat is shown is not seen yet: until the way back the row waits, as after a 201.
  const [status, shown, queued, since, posts, postsAfterRecovery] = lines[away && row.result === 'echo' ? 'created' : row.result];
  const [, , , , , , asks, leftOfOne, leftOfTwo] = lines[row.result];
  return {
    status,
    shown,
    queued,
    since,
    baseline: since === null ? null : [...BASELINE[since]],
    posts,
    postsAfterRecovery,
    asks,
    postsAfterPlainRetry: asks === null ? null : asks ? postsAfterRecovery : postsAfterRecovery + 1,
    postsAfterConfirmedRetry: asks === true ? postsAfterRecovery + 1 : null,
    leftWhileAway: away ? [...(status === 'gone' ? [] : ['A']), ...(row.rows === 2 ? ['B'] : [])] : null,
    leftAfterEcho: [...(row.rows === 1 ? leftOfOne : leftOfTwo)],
  };
}

/**
 * The second table: what the seat's transcript was when the attempt under test left — `loaded`, not read yet since
 * the screen opened (`first-open`), or emptied by a switch away and back (`switched`). The seat always held an OLD
 * message of the same text, from before every attempt: it is nobody's echo, whenever it is read.
 */
export interface UnreadTranscriptRow {
  entry: 'composer-send' | 'row-retry';
  transcript: 'loaded' | 'first-open' | 'switched';
  result: 'not_sent' | 'unknown' | 'created';
}

export interface UnreadTranscriptObservation {
  /** Row A once answered, before the transcript is read. */
  status: 'error' | 'unknown' | 'sending';
  posts: number;
  /** The rows left once the transcript (the old message only) is read, then after the attempt's own echo. */
  leftAfterLoad: string[];
  leftAfterEcho: string[];
}

const UNREAD: Record<UnreadTranscriptRow['entry'], Record<UnreadTranscriptRow['result'], UnreadTranscriptObservation>> = {
  'composer-send': {
    not_sent: { status: 'error', posts: 1, leftAfterLoad: ['A'], leftAfterEcho: ['A'] },
    unknown: { status: 'unknown', posts: 1, leftAfterLoad: ['A'], leftAfterEcho: [] },
    created: { status: 'sending', posts: 1, leftAfterLoad: ['A'], leftAfterEcho: [] },
  },
  // Its first attempt is `unknown`.
  'row-retry': {
    not_sent: { status: 'unknown', posts: 2, leftAfterLoad: ['A'], leftAfterEcho: [] },
    unknown: { status: 'unknown', posts: 2, leftAfterLoad: ['A'], leftAfterEcho: [] },
    created: { status: 'sending', posts: 2, leftAfterLoad: ['A'], leftAfterEcho: [] },
  },
};

export function unreadTranscriptOracle(table: Record<string, unknown>): UnreadTranscriptObservation {
  const row = table as unknown as UnreadTranscriptRow;
  return UNREAD[row.entry][row.result];
}

/** Every caller of the pending layer under `src/`, and the seat it names (the seat its transcript is of). */
export const SEATS_NAMED: Readonly<Record<string, string>> = {
  'src/components/sessions/SessionTile.tsx usePendingMessages': 'seat: resolvedInstanceId',
  'src/components/worktree/MobileTerminalTab.tsx useOptimisticPaneMessages': 'seat: instanceId ?? cliToolId',
  'src/components/worktree/TerminalSplitPaneContent.tsx useOptimisticPaneMessages': 'seat: resolvedInstanceId',
  'src/hooks/useOptimisticPaneMessages.ts usePendingMessages': 'seat',
};
