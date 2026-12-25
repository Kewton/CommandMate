/**
 * Issue #4962 — the expectation of the table `usePendingMessages-unknown-attempt-invariant-4962.test.tsx`,
 * written by hand from the invariant (the issue's decision, brief-4962), never read from the product: nothing
 * here imports `src/`.
 *
 * The invariant: while one attempt of a text to a target may have arrived, its row is never `error` and is never
 * sent (an automatic resend included) without a confirmation. It ends only by a transcript row holding one of its
 * keys, or by the person's discard; text, seat and time are not looked at. A composer's confirmed resend of which
 * no POST left, or every one was answered not sent, also ends by the first send's key.
 *
 * The key of a send the server itself answered `unknown` is never attached to any transcript row: even when a row
 * of the same text arrives without a key, the row remains.
 *
 * Row A is the row under test. It is sent (or pressed) at the seconds 1, 2, 3 — its last attempt is the one
 * `result` answers. With `rows = 2`, row B is another row of the same text to the same target, `unknown`, sent at
 * second 1.5 (0.5 when A's only attempt is the composer's). `since` is the second whose send time the row
 * carries.
 *
 * `leftAfterEcho`'s one row is the one holding A's key when A may have arrived, the first send's key when nothing
 * of the composer's confirmed resend can have arrived, and B's key otherwise (a held gate included); for
 * `unknown-by-server` it holds no key.
 */

export type Prior = 'none' | 'row-unknown-1' | 'row-unknown-2' | 'composer-mark' | 'gate-held-unknown';
export type Entry = 'row-retry' | 'composer-send' | 'auto-resend' | 'retry-after-gate';
// `unknown` = the answer never reached the screen (a lost connection);
// `unknown-by-server` = the server itself answered `unknown` (HTTP 500).
export type Result =
  | 'not_sent' | 'role-409' | 'target-409' | 'page-gate' | 'held' | 'offline' | 'unknown' | 'unknown-by-server' | 'created' | 'echo';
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
  /** The keys row A holds, first first: `k1` is the key of its first send. Null: the row is gone. */
  keys: string[] | null;
  /** The key the pressed (and, when it asks, confirmed) POST carried: `k1` the same, `k2` a new one. Null: no [retry]. */
  retryKey: 'k1' | 'k2' | null;
  /** The keys row A holds after that press. Null: no [retry]. */
  keysAfterRetry: string[] | null;
  /** The rows left after two messages of the same text that are nobody's here: one with no key, one with a foreign key. */
  leftAfterForeign: string[];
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
  leftOfTwo: '' | 'A' | 'B' | 'AB',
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
    unknown: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 1, 1, 1, T, 'A', 'AB'],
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
    unknown: ['unknown', 'unknown', F, 2, 2, 2, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 2, 2, 2, T, 'A', 'AB'],
    created: ['sending', 'sending', F, 2, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
  // The automatic resend keeps the first send's time and key.
  'none/auto-resend': {
    not_sent: ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'role-409': ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'target-409': ['error', 'error', F, 1, 1, 1, F, 'A', 'A'],
    'page-gate': ['sending', 'error', T, 1, 0, 0, F, 'A', 'A'],
    held: ['sending', 'held', T, 1, 0, 0, F, 'A', 'A'],
    offline: ['error', 'error', F, 1, 0, 0, F, 'A', 'A'],
    unknown: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 1, 1, 1, T, 'A', 'AB'],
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
    unknown: ['unknown', 'unknown', F, 3, 2, 2, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 3, 2, 2, T, 'A', 'AB'],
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
    unknown: ['unknown', 'unknown', F, 2, 2, 2, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 2, 2, 2, T, 'A', 'AB'],
    created: ['sending', 'sending', F, 2, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
  // `page-gate` and `held` put the row back as it was before this press: its second attempt's.
  'row-unknown-2/row-retry': {
    not_sent: ['unknown', 'unknown', F, 1, 3, 3, T, '', 'B'],
    'role-409': ['unknown', 'unknown', F, 1, 3, 3, T, '', 'B'],
    'target-409': ['unknown', 'unknown', F, 1, 3, 3, T, '', 'B'],
    'page-gate': ['unknown', 'unknown', F, 2, 2, 2, T, '', 'B'],
    held: ['unknown', 'held', F, 2, 2, 2, F, '', 'B'],
    offline: ['unknown', 'unknown', F, 1, 2, 2, T, '', 'B'],
    unknown: ['unknown', 'unknown', F, 3, 3, 3, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 3, 3, 3, T, 'A', 'AB'],
    created: ['sending', 'sending', F, 3, 3, 3, null, '', 'B'],
    echo: ['gone', null, null, null, 3, 3, null, '', 'B'],
  },
  // The composer's confirmed resend is a new row: it has its own time, and the first send's key beside its own.
  'composer-mark/composer-send': {
    not_sent: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    'role-409': ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    'target-409': ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    'page-gate': ['gone', null, null, null, 0, 0, null, '', ''],
    held: ['sending', 'held', T, 1, 0, 0, F, 'A', 'A'],
    offline: ['unknown', 'unknown', F, 1, 0, 0, T, '', 'B'],
    unknown: ['unknown', 'unknown', F, 1, 1, 1, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 1, 1, 1, T, 'A', 'AB'],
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
    unknown: ['unknown', 'unknown', F, 2, 2, 2, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 2, 2, 2, T, 'A', 'AB'],
    created: ['sending', 'sending', F, 2, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
  // The held attempt was the confirmed one and sent nothing: the press after the gate asks nothing (#4622).
  'composer-mark/retry-after-gate': {
    not_sent: ['unknown', 'unknown', F, 2, 1, 1, T, '', 'B'],
    'role-409': ['unknown', 'unknown', F, 2, 1, 1, T, '', 'B'],
    'target-409': ['unknown', 'unknown', F, 2, 1, 1, T, '', 'B'],
    'page-gate': ['sending', 'held', T, 1, 0, 0, F, 'A', 'A'],
    held: ['sending', 'held', T, 2, 0, 0, F, 'A', 'A'],
    offline: ['unknown', 'unknown', F, 2, 0, 0, T, '', 'B'],
    unknown: ['unknown', 'unknown', F, 2, 1, 1, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 2, 1, 1, T, 'A', 'AB'],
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
    unknown: ['unknown', 'unknown', F, 3, 2, 2, T, '', 'B'],
    'unknown-by-server': ['unknown', 'unknown', F, 3, 2, 2, T, 'A', 'AB'],
    created: ['sending', 'sending', F, 3, 2, 2, null, '', 'B'],
    echo: ['gone', null, null, null, 2, 2, null, '', 'B'],
  },
} as const satisfies Record<string, Record<Result, Line>>;

/** Takes a table row as the mouth hands it; its axes are {@link UnknownAttemptRow}. */
export function unknownAttemptOracle(table: Record<string, unknown>): UnknownAttemptObservation {
  const row = table as unknown as UnknownAttemptRow;
  const lines: Record<Result, Line> = ENTRANCES[`${row.prior}/${row.entry}` as keyof typeof ENTRANCES];
  const away = row.seat === 'switched';
  // An echo that lands while another seat is shown is not seen yet: until the way back the row waits, as after a 201.
  const [status, shown, queued, since, posts, postsAfterRecovery] = lines[away && row.result === 'echo' ? 'created' : row.result];
  const [, , , , , , asks, leftOfOne, leftOfTwo] = lines[row.result];
  const byServer = row.result === 'unknown-by-server';
  const others = row.rows === 2 ? ['B'] : [];
  return {
    status,
    shown,
    queued,
    since,
    keys: status === 'gone' ? null : ['k1'],
    retryKey: asks === null ? null : byServer ? 'k2' : 'k1',
    keysAfterRetry: asks === null ? null : byServer ? ['k1', 'k2'] : ['k1'],
    leftAfterForeign: status === 'gone' || row.result === 'echo' ? others : ['A', ...others],
    posts,
    postsAfterRecovery,
    asks,
    postsAfterPlainRetry: asks === null ? null : asks ? postsAfterRecovery : postsAfterRecovery + 1,
    postsAfterConfirmedRetry: asks === true ? postsAfterRecovery + 1 : null,
    leftWhileAway: away ? [...(status === 'gone' ? [] : ['A']), ...(row.rows === 2 ? ['B'] : [])] : null,
    leftAfterEcho: [...(row.rows === 1 ? leftOfOne : leftOfTwo)],
  };
}
