/**
 * Issue #4839 (PR-2a) — what the record of a codex conversation answers about
 * its turn, written out by hand from the Issue's section 2-2 (never from src/).
 *
 * PR-2a answers three things only: open, waiting, no record. Where section 2-2 says
 * "closed" or "unknown" the answer here is `no_record`, and the row says what PR-2b
 * puts back (`turn: 'closed'`, `in2b`). No row was dropped for it.
 *
 * The invariant every table here holds to (return 2, codex P2-2):
 *
 *   **A record without evidence moves nothing on (根拠の無い記録で状態を進めない).**
 *   Only a turn known to have begun after U or P settles it. A start with no `started_at`
 *   says only when it was written, and a copy is written late: it settles neither.
 *
 * Only kinds, times and ids: no conversation text, and every id is made up.
 */

export const NOW = 1_800_000_000_000;

/** One line of a synthetic rollout. `text` is a line that is not a mark. */
export type RecordLine =
  /**
   * `s: null` — a start that names no turn. `startedAgo` is its `started_at`, cut to the
   * second: when it was written if left out, and null for a start that does not say.
   * `startedRaw`: the value as it stands in the line.
   */
  | { s: string | null; root?: string; ago: number; startedAgo?: number | null; startedRaw?: unknown }
  | { complete: string; ago: number }
  | { aborted: string; ago: number }
  /** A `response_item` of this kind. */
  | { content: string; ago: number }
  | { raw: string };

export interface RecordForm {
  /** Null: there is no file. */
  lines: readonly RecordLine[] | null;
  /** False: only the end of the file was read. */
  whole?: boolean;
  /** Bytes of the last line that never got its newline. */
  unterminated?: 'whole-line' | 'half-line';
  /**
   * What 2-2 says of the marks alone. PR-2a never answers `closed`: see {@link CLOSED}.
   * `unnamed`: a mark names no turn, so nothing is settled for 60 s. Here U and P are the newest.
   */
  turn: 'open' | 'closed' | 'unnamed' | 'no_record';
  /** The turn of the last start, and how long ago it began (null: not said). Null: none is seen. */
  last: { turnId: string; startedAgo: number | null } | null;
  why: string;
}

/** Turn A started 300 s ago and ended 200 s ago; B is the turn after it. */
export const FORMS = {
  'S(A) E(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { content: 'reasoning', ago: 250_000 }, { complete: 'A', ago: 200_000 }],
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'the same id',
  },
  'S(A) E(A), no started_at': {
    lines: [{ s: 'A', ago: 300_000, startedAgo: null }, { complete: 'A', ago: 200_000 }],
    turn: 'closed',
    last: { turnId: 'A', startedAgo: null },
    why: 'its end is known by its id; when it began is not',
  },
  'S(A) aborted(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { aborted: 'A', ago: 200_000 }],
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'an abort is an end',
  },
  'review: S(C root A) E(A)': {
    lines: [{ s: 'C', root: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    turn: 'closed',
    last: { turnId: 'C', startedAgo: 300_000 },
    why: 'the end names the root, whose own start is not in the file',
  },
  'S(A) E(A) E(X)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { complete: 'X', ago: 199_000 }],
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'an unrelated end changes nothing',
  },
  'S(A) E(A) + S(B) without a newline': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 1_000 }],
    unterminated: 'whole-line',
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'a last line without its newline is not there yet',
  },
  'S(A) E(A) + half of S(B)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 1_000 }],
    unterminated: 'half-line',
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'the same, cut inside the line',
  },
  'tail: S(A) E(A)': {
    lines: [{ content: 'reasoning', ago: 400_000 }, { s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    whole: false,
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'the marks are in the part that was read',
  },
  'S(A) E(A) + a broken line': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { raw: '{"type":"event_msg","payload":' }],
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'a line that is not JSON may be any mark, but shows no turn that is open',
  },
  'S(A) E(A) + the words quoted in content': {
    lines: [
      { s: 'A', ago: 300_000 },
      { complete: 'A', ago: 200_000 },
      { raw: '{"type":"response_item","payload":{"type":"task_started","turn_id":"Q"}}' },
    ],
    turn: 'closed',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'only an event_msg is a mark',
  },
  'S(A)': { lines: [{ s: 'A', ago: 300_000 }], turn: 'open', last: { turnId: 'A', startedAgo: 300_000 }, why: 'no end' },
  'S(A), no started_at': {
    lines: [{ s: 'A', ago: 300_000, startedAgo: null }],
    turn: 'open',
    last: { turnId: 'A', startedAgo: null },
    why: 'the same, still open',
  },
  'S(A) E(X)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'X', ago: 200_000 }],
    turn: 'open',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'the last record is an end, of another turn',
  },
  'S(A) S(C root A) E(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { s: 'C', root: 'A', ago: 290_000 }, { complete: 'A', ago: 200_000 }],
    turn: 'open',
    last: { turnId: 'C', startedAgo: 290_000 },
    why: 'the root has its own start in the file, so its end is not the child’s',
  },
  'S(A) E(A) S(B)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 100_000 }],
    turn: 'open',
    last: { turnId: 'B', startedAgo: 100_000 },
    why: 'the last start has no end',
  },
  'S(A) S(B) E(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { s: 'B', ago: 100_000 }, { complete: 'A', ago: 90_000 }],
    turn: 'open',
    last: { turnId: 'B', startedAgo: 100_000 },
    why: 'the end of the turn before, written late',
  },
  'E(A) S(A)': {
    lines: [{ complete: 'A', ago: 300_000 }, { s: 'A', ago: 200_000 }],
    turn: 'open',
    last: { turnId: 'A', startedAgo: 200_000 },
    why: 'an end before the start is not its end, though the id is the same',
  },
  'S(A) + E(A) without a newline': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 1_000 }],
    unterminated: 'whole-line',
    turn: 'open',
    last: { turnId: 'A', startedAgo: 300_000 },
    why: 'the end is not there yet',
  },
  'tail: content only': {
    lines: [{ content: 'function_call', ago: 5_000 }, { content: 'function_call_output', ago: 1_000 }],
    whole: false,
    turn: 'open',
    last: null,
    why: 'the start is before the part that was read',
  },
  'tail: custom tool content only': {
    lines: [{ content: 'custom_tool_call', ago: 5_000 }, { content: 'custom_tool_call_output', ago: 1_000 }],
    whole: false,
    turn: 'open',
    last: null,
    why: 'the same, for the other tool lines',
  },
  'tail: reasoning only': {
    lines: [{ content: 'reasoning', ago: 5_000 }],
    whole: false,
    turn: 'open',
    last: null,
    why: 'the same, before the first tool',
  },
  'tail: a message only': {
    lines: [{ content: 'message', ago: 5_000 }],
    whole: false,
    turn: 'no_record',
    last: null,
    why: 'a message is written outside a turn too',
  },
  'tail: item_completed only': {
    lines: [{ raw: '{"type":"event_msg","payload":{"type":"item_completed","turn_id":"A"}}' }],
    whole: false,
    turn: 'no_record',
    last: null,
    why: 'a background command that ends after its turn writes one',
  },
  'tail: S(C root A) E(A), S(A) cut off': {
    lines: [{ s: 'C', root: 'A', ago: 290_000 }, { complete: 'A', ago: 200_000 }],
    whole: false,
    turn: 'open',
    last: { turnId: 'C', startedAgo: 290_000 },
    why: 'whole, this is open (the root started); the end of the file cannot show that the root did not start',
  },
  'whole file: content only': {
    lines: [{ content: 'function_call', ago: 5_000 }, { content: 'function_call_output', ago: 1_000 }],
    turn: 'no_record',
    last: null,
    why: 'the whole file was read and holds no mark',
  },
  'E(A) only': { lines: [{ complete: 'A', ago: 200_000 }], turn: 'no_record', last: null, why: 'an end with no start' },
  'S(A) E(A) S(no id)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: null, ago: 100_000 }],
    turn: 'unnamed',
    last: null,
    why: 'the last start names no turn, so its end could not be told: only what was asked is waited for',
  },
  'an empty file': { lines: [], turn: 'no_record', last: null, why: 'nothing in it' },
  'only S(A), without a newline': {
    lines: [{ s: 'A', ago: 1_000 }],
    unterminated: 'whole-line',
    turn: 'no_record',
    last: null,
    why: 'nothing is there yet',
  },
  'no file': { lines: null, turn: 'no_record', last: null, why: 'nothing to read' },
} as const satisfies Record<string, RecordForm>;

export type FormName = keyof typeof FORMS;
export const FORM_NAMES = Object.keys(FORMS) as FormName[];

/** `done`: turn A's, 301 s ago. A number: turn B's, that many ms ago (B never starts in a closed form). */
export type Pending = 'none' | 'done' | 59_999 | 60_000 | 60_001;
export const PENDING: readonly Pending[] = ['none', 'done', 59_999, 60_000, 60_001];

export type Answer = 'open' | 'waiting' | 'no_record';

/** The whole of what is answered. */
export interface Reading {
  answer: Answer;
  turnId: string | null;
  startedAt: number | null;
}
const NOTHING: Reading = { answer: 'no_record', turnId: null, startedAt: null };

/**
 * A record whose last turn ended. Rows: the prompt hook (U). Columns: the send (P), in
 * the order of {@link PENDING}. PR-2b turns `no_record` back into `closed` in the first
 * two rows and `unknown` in the last two.
 */
const CLOSED: Record<Pending, readonly Answer[]> = {
  //       P: none         done         59.999     60           60.001
  none: /*  */ ['no_record', 'no_record', 'waiting', 'no_record', 'no_record'],
  done: /*  */ ['no_record', 'no_record', 'waiting', 'no_record', 'no_record'],
  59_999: /**/ ['waiting', 'waiting', 'waiting', 'waiting', 'waiting'],
  60_000: /**/ ['no_record', 'no_record', 'waiting', 'no_record', 'no_record'],
  60_001: /**/ ['no_record', 'no_record', 'waiting', 'no_record', 'no_record'],
};

export function codexTurnOracle(row: Record<string, unknown>): Reading {
  const { turn, last } = FORMS[row.record as FormName];
  if (turn === 'no_record') return NOTHING;
  // A hook without a turn id: the seat does not use the record.
  if (row.u !== 'none' && row.uTurnId === 'absent') return NOTHING;
  const answer = turn === 'open' ? 'open' : CLOSED[row.u as Pending][PENDING.indexOf(row.p as Pending)];
  if (answer === 'no_record') return NOTHING;
  const startedAgo = last?.startedAgo ?? null;
  return { answer, turnId: last?.turnId ?? null, startedAt: startedAgo === null ? null : NOW - startedAgo };
}

/** Orders of S / U / P / E that the grid cannot spell, each with its literal answer. */
export interface Scenario {
  name: string;
  lines: readonly RecordLine[];
  /** False: only the end of the file was read. */
  whole?: boolean;
  u: { turnId: string; ago: number } | null;
  p: number | null;
  answer: Answer;
  /** The turn answered about and how long ago it began (null: not said); null for `no_record`, and when none is named. */
  turn: readonly [turnId: string, startedAgo: number | null] | null;
  /** What section 2-2 says where PR-2a says `no_record`: PR-2b puts it back. */
  in2b?: 'closed' | 'unknown';
}

export const SCENARIOS: readonly Scenario[] = [
  {
    name: 'S(A) → P(B) → U(A) → E(A): the end of A settles U(A), not P(B)',
    lines: [{ s: 'A', ago: 50_000 }, { complete: 'A', ago: 10_000 }],
    u: { turnId: 'A', ago: 30_000 },
    p: 40_000,
    answer: 'waiting',
    turn: ['A', 50_000],
  },
  {
    name: 'the same order, 60 s after P(B): only P is left',
    lines: [{ s: 'A', ago: 90_000 }, { complete: 'A', ago: 10_000 }],
    u: { turnId: 'A', ago: 30_000 },
    p: 60_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'P → S(B) → E(B): the turn that began after the send settles it',
    lines: [{ s: 'B', ago: 39_000 }, { complete: 'B', ago: 10_000 }],
    u: null,
    p: 40_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'a turn that began in the very ms of the send is not after it',
    lines: [{ s: 'B', ago: 40_000 }, { complete: 'B', ago: 10_000 }],
    u: null,
    p: 40_000,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: 'U(B) aborted before it started, then a later turn ended: settled',
    lines: [{ s: 'D', ago: 39_000 }, { complete: 'D', ago: 10_000 }],
    u: { turnId: 'B', ago: 40_000 },
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'an end of another turn after U(B) does not settle it',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 5_000 }],
    u: { turnId: 'B', ago: 40_000 },
    p: null,
    answer: 'waiting',
    turn: ['A', 300_000],
  },
  {
    name: 'a turn that began before the send and never ended does not hold P once a later one ended',
    lines: [{ s: 'A', ago: 30_000 }, { s: 'B', ago: 20_000 }, { complete: 'B', ago: 10_000 }],
    u: null,
    p: 25_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'review: the parent’s end settles U(child)',
    lines: [{ s: 'C', root: 'A', ago: 50_000 }, { complete: 'A', ago: 10_000 }],
    u: { turnId: 'C', ago: 50_001 },
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'E(A) → U(B) → 60 s, S(B) not written',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    u: { turnId: 'B', ago: 90_000 },
    p: 91_000,
    answer: 'no_record',
    turn: null,
    in2b: 'unknown',
  },
  {
    name: '… S(B): open',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 20_000 }],
    u: { turnId: 'B', ago: 90_000 },
    p: 91_000,
    answer: 'open',
    turn: ['B', 20_000],
  },
  {
    name: '… E(B): ended',
    lines: [
      { s: 'A', ago: 300_000 },
      { complete: 'A', ago: 200_000 },
      { s: 'B', ago: 20_000 },
      { complete: 'B', ago: 1_000 },
    ],
    u: { turnId: 'B', ago: 90_000 },
    p: 91_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'the newer of the two decides: U 61 s ago, P 10 s ago',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    u: { turnId: 'B', ago: 61_000 },
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 300_000],
  },
  {
    name: 'a settled U does not extend the wait of an old P',
    lines: [{ s: 'A', ago: 100_000 }, { complete: 'A', ago: 5_000 }],
    u: { turnId: 'A', ago: 10_000 },
    p: 70_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'a history copied after the send (started_at is the old one): A is not a turn after P',
    lines: [{ s: 'A', ago: 5_000, startedAgo: 300_000 }, { complete: 'A', ago: 4_000 }],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 300_000],
  },
  {
    name: 'the same copy after U(B)',
    lines: [{ s: 'A', ago: 5_000, startedAgo: 300_000 }, { complete: 'A', ago: 4_000 }],
    u: { turnId: 'B', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['A', 300_000],
  },
  // `started_at` is whole seconds, so it only says "not before". The second below begins 10 s ago.
  {
    name: 'started at .100, sent at .500, copied in the next second: not known to be after the send',
    lines: [{ s: 'A', ago: 8_900, startedAgo: 9_900 }, { complete: 'A', ago: 8_800 }],
    u: null,
    p: 9_500,
    answer: 'waiting',
    turn: ['A', 10_000],
  },
  {
    name: 'the same, copied at .900 of that very second',
    lines: [{ s: 'A', ago: 9_100, startedAgo: 9_900 }, { complete: 'A', ago: 9_050 }],
    u: null,
    p: 9_500,
    answer: 'waiting',
    turn: ['A', 10_000],
  },
  {
    name: 'started at .500, the very ms of the send, copied in the next second',
    lines: [{ s: 'A', ago: 8_900, startedAgo: 9_500 }, { complete: 'A', ago: 8_800 }],
    u: null,
    p: 9_500,
    answer: 'waiting',
    turn: ['A', 10_000],
  },
  {
    name: 'started at .100, U(B) at .500, copied in the next second',
    lines: [{ s: 'A', ago: 8_900, startedAgo: 9_900 }, { complete: 'A', ago: 8_800 }],
    u: { turnId: 'B', ago: 9_500 },
    p: null,
    answer: 'waiting',
    turn: ['A', 10_000],
  },
  {
    name: 'a turn that began in the second of the send is not told from such a copy: the send waits its 60 s',
    lines: [{ s: 'B', ago: 9_500, startedAgo: 9_500 }, { complete: 'B', ago: 4_000 }],
    u: null,
    p: 9_700,
    answer: 'waiting',
    turn: ['B', 10_000],
  },
  {
    name: 'started in the second after the send, copied later: after it for certain',
    lines: [{ s: 'B', ago: 7_000, startedAgo: 8_900 }, { complete: 'B', ago: 6_900 }],
    u: null,
    p: 9_500,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'the same, the start of that second and the last ms before it',
    lines: [{ s: 'B', ago: 7_000, startedAgo: 9_000 }, { complete: 'B', ago: 6_900 }],
    u: { turnId: 'D', ago: 9_001 },
    p: 9_001,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  // The invariant: a start that does not say when it began settles nothing.
  {
    name: 'no started_at, written after the send: it may be a copy, P is left',
    lines: [{ s: 'A', ago: 5_000, startedAgo: null }, { complete: 'A', ago: 4_000 }],
    u: null,
    p: 9_000,
    answer: 'waiting',
    turn: ['A', null],
  },
  {
    name: 'no started_at, written after U(B): U(B) is left',
    lines: [{ s: 'A', ago: 5_000, startedAgo: null }, { complete: 'A', ago: 4_000 }],
    u: { turnId: 'B', ago: 9_000 },
    p: null,
    answer: 'waiting',
    turn: ['A', null],
  },
  {
    name: 'a started_at after the line that says it is no evidence either',
    lines: [{ s: 'A', ago: 5_000, startedAgo: 3_000 }, { complete: 'A', ago: 2_000 }],
    u: { turnId: 'B', ago: 9_000 },
    p: 9_000,
    answer: 'waiting',
    turn: ['A', null],
  },
  {
    name: 'nor is one that is not a number',
    lines: [
      {
        raw: JSON.stringify({
          timestamp: new Date(NOW - 5_000).toISOString(),
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'A', started_at: String(NOW / 1_000 - 5) },
        }),
      },
      { complete: 'A', ago: 4_000 },
    ],
    u: null,
    p: 9_000,
    answer: 'waiting',
    turn: ['A', null],
  },
  {
    name: 'a start that says so first, then the same turn with no started_at: when it began is not known',
    lines: [{ s: 'A', ago: 300_000 }, { s: 'A', ago: 5_000, startedAgo: null }, { complete: 'A', ago: 4_000 }],
    u: null,
    p: 9_000,
    answer: 'waiting',
    turn: ['A', null],
  },
  {
    name: 'control: beside such a start, one that began after the send for certain settles it',
    lines: [
      { s: 'A', ago: 8_000, startedAgo: null },
      { complete: 'A', ago: 8_000 },
      { s: 'B', ago: 7_000 },
      { complete: 'B', ago: 6_000 },
    ],
    u: { turnId: 'D', ago: 9_000 },
    p: 9_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: 'control: U(A) is settled by the end of A, whatever its start says',
    lines: [{ s: 'A', ago: 5_000, startedAgo: null }, { complete: 'A', ago: 4_000 }],
    u: { turnId: 'A', ago: 5_100 },
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  // Return 3: what one line, or a line that cannot be read, is no evidence of. The number is the place in the sweep.
  {
    name: '1: a started_at that is no whole second is none: B may have begun before the send',
    lines: [
      { s: 'B', ago: 9_000, startedRaw: NOW / 1_000 - 9.1 },
      { complete: 'B', ago: 8_000 },
    ],
    u: null,
    p: 9_500,
    answer: 'waiting',
    turn: ['B', null],
  },
  {
    name: '1: nor is one before 1970',
    lines: [
      { s: 'B', ago: 9_000, startedRaw: -1 },
      { complete: 'B', ago: 8_000 },
    ],
    u: null,
    p: 9_500,
    answer: 'waiting',
    turn: ['B', null],
  },
  {
    name: '1 control: the next whole second',
    lines: [
      { s: 'B', ago: 8_000, startedAgo: 9_000 },
      { complete: 'B', ago: 7_000 },
    ],
    u: null,
    p: 9_500,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '2: a turn whose id is blank settles nothing, with a copy of A after it',
    lines: [
      { s: ' ', ago: 5_000 },
      { complete: ' ', ago: 4_000 },
      { s: 'A', ago: 3_000, startedAgo: 90_000 },
      { complete: 'A', ago: 2_000 },
    ],
    u: { turnId: 'B', ago: 10_000 },
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '2: a turn whose id is with a dot settles nothing, with a copy of A after it',
    lines: [
      { s: 'a.b', ago: 5_000 },
      { complete: 'a.b', ago: 4_000 },
      { s: 'A', ago: 3_000, startedAgo: 90_000 },
      { complete: 'A', ago: 2_000 },
    ],
    u: { turnId: 'B', ago: 10_000 },
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '2: a turn whose id is of 129 characters settles nothing, with a copy of A after it',
    lines: [
      { s: 'x'.repeat(129), ago: 5_000 },
      { complete: 'x'.repeat(129), ago: 4_000 },
      { s: 'A', ago: 3_000, startedAgo: 90_000 },
      { complete: 'A', ago: 2_000 },
    ],
    u: { turnId: 'B', ago: 10_000 },
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '2: nor is such an id a root whose end ends the child',
    lines: [
      { s: 'C', root: ' ', ago: 50_000 },
      { complete: ' ', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'open',
    turn: ['C', 50_000],
  },
  {
    name: '2 control: an id of 128 characters',
    lines: [
      { s: 'x'.repeat(128), ago: 5_000 },
      { complete: 'x'.repeat(128), ago: 4_000 },
      { s: 'A', ago: 3_000, startedAgo: 90_000 },
      { complete: 'A', ago: 2_000 },
    ],
    u: { turnId: 'B', ago: 10_000 },
    p: 10_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '3: the start of the parent is a broken line: its end is not the child’s',
    lines: [
      { raw: '{"type":"event_msg","payload":{"type":"task_started","turn_id":"R' },
      { s: 'C', root: 'R', ago: 50_000 },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'open',
    turn: ['C', 50_000],
  },
  {
    name: '3: the start of the parent is cut before the word of a mark: its end is not the child’s',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'C', root: 'R', ago: 50_000 },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'open',
    turn: ['C', 50_000],
  },
  {
    name: '3: the same, with a send',
    lines: [
      { raw: '{"type":"event_msg","payload":{"type":"task_started","turn_id":"R' },
      { s: 'C', root: 'R', ago: 50_000 },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'open',
    turn: ['C', 50_000],
  },
  {
    name: '3: a start that names no turn may be the parent’s',
    lines: [
      { s: null, ago: 60_000 },
      { s: 'C', root: 'R', ago: 50_000 },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'open',
    turn: ['C', 50_000],
  },
  {
    name: '4: two starts of A disagree, the later one first: the earlier one counts',
    lines: [
      { s: 'A', ago: 5_000 },
      { s: 'A', ago: 4_000, startedAgo: 90_000 },
      { complete: 'A', ago: 3_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '4: the same, the earlier one first',
    lines: [
      { s: 'A', ago: 90_000 },
      { s: 'A', ago: 5_000 },
      { complete: 'A', ago: 3_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '4: one of the two does not say: when A began is not known',
    lines: [
      { s: 'A', ago: 5_000, startedAgo: null },
      { s: 'A', ago: 4_000, startedAgo: 90_000 },
      { complete: 'A', ago: 3_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', null],
  },
  {
    name: '4 control: two starts that agree',
    lines: [
      { s: 'B', ago: 5_000 },
      { s: 'B', ago: 4_000, startedAgo: 5_000 },
      { complete: 'B', ago: 3_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '5: a copy of A written after the start of B does not hide B, which is open',
    lines: [
      { s: 'A', ago: 90_000 },
      { complete: 'A', ago: 80_000 },
      { s: 'B', ago: 70_000 },
      { s: 'A', ago: 60_000, startedAgo: 90_000 },
      { complete: 'A', ago: 60_000 },
    ],
    u: { turnId: 'B', ago: 70_000 },
    p: null,
    answer: 'open',
    turn: ['B', 70_000],
  },
  {
    name: '5: known by the id alone',
    lines: [
      { s: 'A', ago: 90_000, startedAgo: null },
      { complete: 'A', ago: 80_000 },
      { s: 'B', ago: 70_000 },
      { s: 'A', ago: 60_000, startedAgo: null },
      { complete: 'A', ago: 60_000 },
    ],
    u: { turnId: 'B', ago: 70_000 },
    p: null,
    answer: 'open',
    turn: ['B', 70_000],
  },
  {
    name: '5: known by the time alone',
    lines: [
      { s: 'B', ago: 70_000 },
      { s: 'A', ago: 60_000, startedAgo: 90_000 },
      { complete: 'A', ago: 60_000 },
    ],
    u: { turnId: 'B', ago: 70_000 },
    p: null,
    answer: 'open',
    turn: ['B', 70_000],
  },
  {
    name: '5: a copy without its end does not stay open once B ended',
    lines: [
      { s: 'B', ago: 70_000 },
      { s: 'A', ago: 60_000, startedAgo: 90_000 },
      { complete: 'B', ago: 50_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['B', 70_000],
  },
  {
    name: '5: a child whose root’s end is not its own is open too: the copy does not hide it',
    lines: [
      { s: 'R', ago: 60_000 },
      { s: 'C', root: 'R', ago: 50_000 },
      { complete: 'R', ago: 40_000 },
      { s: 'A', ago: 30_000, startedAgo: 90_000 },
      { complete: 'A', ago: 30_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'open',
    turn: ['C', 50_000],
  },
  {
    name: '5: nor when a line broken further down may be the start of the root',
    lines: [
      { s: 'C', root: 'R', ago: 50_000 },
      { complete: 'R', ago: 40_000 },
      { s: 'A', ago: 30_000, startedAgo: 90_000 },
      { complete: 'A', ago: 30_000 },
      { raw: '{"type":"event_msg","payload":{"type":"task_started","turn_id":"R' },
    ],
    u: null,
    p: 10_000,
    answer: 'open',
    turn: ['C', 50_000],
  },
  {
    name: '5 control: a child that its root’s end did end: the last start is the copy',
    lines: [
      { s: 'C', root: 'R', ago: 50_000 },
      { complete: 'R', ago: 40_000 },
      { s: 'A', ago: 30_000, startedAgo: 90_000 },
      { complete: 'A', ago: 30_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '5 control: neither the id nor the time tells: the place does',
    lines: [
      { s: 'B', ago: 70_000 },
      { s: 'A', ago: 60_000, startedAgo: null },
      { complete: 'A', ago: 50_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', null],
  },
  {
    name: '5 control: when B began is not known either',
    lines: [
      { s: 'B', ago: 70_000, startedAgo: null },
      { s: 'A', ago: 60_000, startedAgo: 90_000 },
      { complete: 'A', ago: 50_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '5 control: B had ended: the last start is the copy',
    lines: [
      { s: 'A', ago: 90_000 },
      { complete: 'A', ago: 80_000 },
      { s: 'B', ago: 70_000 },
      { complete: 'B', ago: 65_000 },
      { s: 'A', ago: 60_000, startedAgo: 90_000 },
      { complete: 'A', ago: 60_000 },
    ],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: ['A', 90_000],
  },
  {
    name: '7: a start later than now is not known to be after the send',
    lines: [
      { s: 'B', ago: -100_000 },
      { complete: 'B', ago: -101_000 },
    ],
    u: { turnId: 'D', ago: 10_000 },
    p: 10_000,
    answer: 'waiting',
    turn: ['B', -100_000],
  },
  {
    name: '7 control: a start of this very moment',
    lines: [
      { s: 'B', ago: 0 },
      { complete: 'B', ago: 0 },
    ],
    u: { turnId: 'D', ago: 10_000 },
    p: 10_000,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '8: an end of A before its start does not settle U(A)',
    lines: [
      { complete: 'A', ago: 60_000 },
      { s: 'A', ago: 50_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '8: nor does one before its last start',
    lines: [
      { s: 'A', ago: 90_000 },
      { complete: 'A', ago: 80_000 },
      { s: 'A', ago: 50_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '8: the start of A is a broken line: its end alone does not settle U(A)',
    lines: [
      { raw: '{"type":"event_msg","payload":{"type":"task_started","turn_id":"A' },
      { complete: 'A', ago: 60_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '8: nor when the broken line is after that end',
    lines: [
      { complete: 'A', ago: 60_000 },
      { raw: '{"type":"event_msg","payload":{"type":"task_started","turn_id":"A' },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '8: nor in the end of a long file, when a start there names no turn',
    lines: [
      { complete: 'A', ago: 60_000 },
      { s: null, ago: 50_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    whole: false,
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '8: nor does the end written twice',
    lines: [
      { raw: '{"type":"event_msg","payload":{"type":"task_started","turn_id":"A' },
      { complete: 'A', ago: 60_000 },
      { complete: 'A', ago: 59_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '8: nor when the start of A is cut before the word of a mark',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { complete: 'A', ago: 60_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '8 control: the start of A is before the part that was read: its end settles U(A)',
    lines: [
      { complete: 'A', ago: 60_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    whole: false,
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '9: a line cut before the word of a mark at the end of a long file, then content: not known to be open',
    lines: [{ raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' }, { content: 'function_call', ago: 5_000 }],
    whole: false,
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: null,
  },
  {
    name: '9: a broken end at the end of a long file, then content: not known to be open',
    lines: [
      { raw: '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"A' },
      { content: 'function_call', ago: 5_000 },
    ],
    whole: false,
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: null,
  },
  // Return 6: an end is after its turn's last start only if every line after that end was read.
  {
    name: '10: a line cut after the end of A may be a later start of A: U(A) is left',
    lines: [
      { s: 'A', ago: 90_000 },
      { complete: 'A', ago: 80_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '10: so may a start that names no turn, after the end of A',
    lines: [
      { s: 'A', ago: 90_000 },
      { complete: 'A', ago: 80_000 },
      { s: null, ago: 60_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    // Return 8: a control of what the cut line may have been; that is not asked any more.
    name: '10 control: the same line before the start of A: its end is after both',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 90_000 },
      { complete: 'A', ago: 80_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '10: a line cut before the start of B may be an earlier start of B: the send is left',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 39_000 },
      { complete: 'B', ago: 10_000 },
    ],
    u: null,
    p: 40_000,
    answer: 'waiting',
    turn: ['B', 39_000],
  },
  {
    name: '10: the same with U(D), whose turn never started',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 39_000 },
      { complete: 'B', ago: 10_000 },
    ],
    u: { turnId: 'D', ago: 40_000 },
    p: null,
    answer: 'waiting',
    turn: ['B', 39_000],
  },
  {
    // Return 8: the last line is 10 s old.
    name: '10 control: the same send, 60 s old',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 39_000 },
      { complete: 'B', ago: 10_000 },
    ],
    u: null,
    p: 60_000,
    answer: 'waiting',
    turn: ['B', 39_000],
  },
  {
    name: '10: a line cut before A, which never ended, may make B the copy: A is open',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 90_000 },
      { s: 'B', ago: 80_000 },
      { complete: 'B', ago: 70_000 },
    ],
    u: null,
    p: 60_000,
    answer: 'open',
    turn: ['A', 90_000],
  },
  {
    name: '10: and when A ended, B is open',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 90_000 },
      { s: 'B', ago: 80_000 },
      { complete: 'A', ago: 70_000 },
    ],
    u: null,
    p: 60_000,
    answer: 'open',
    turn: ['B', 80_000],
  },
  {
    name: '10 control: cut after the start of A, B is the later one either way',
    lines: [
      { s: 'A', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 80_000 },
      { complete: 'B', ago: 70_000 },
    ],
    u: null,
    p: 60_000,
    answer: 'no_record',
    turn: null,
    in2b: 'unknown',
  },
  // Return 7: the cut line may be an earlier start of B. Then this one is a copy, and A is open.
  {
    name: '12: a line cut after the start of A, which never ended, may make B the copy: 60 s are waited from the last line',
    lines: [
      { s: 'A', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    name: '12: the last line is 59.999 s old',
    lines: [
      { s: 'A', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 70_000 },
      { complete: 'B', ago: 59_999 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 70_000],
  },
  {
    name: '12 control: the last line is 60 s old',
    lines: [
      { s: 'A', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 70_000 },
      { complete: 'B', ago: 60_000 },
    ],
    u: null,
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '12: a prompt newer than the last line is waited from, its own turn ended or not',
    lines: [
      { s: 'A', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 80_000 },
      { complete: 'B', ago: 70_000 },
    ],
    u: { turnId: 'B', ago: 59_999 },
    p: null,
    answer: 'waiting',
    turn: ['B', 80_000],
  },
  {
    name: '12 control: that prompt is 60 s old',
    lines: [
      { s: 'A', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 80_000 },
      { complete: 'B', ago: 70_000 },
    ],
    u: { turnId: 'B', ago: 60_000 },
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '12: a start of A written again after the cut line leaves it before that line: nothing is open without end',
    lines: [
      { s: 'A', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 70_000, startedAgo: 90_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  {
    // Return 8: a control of what the cut line may have been; that is not asked any more.
    name: '12 control: one line makes one copy, and two turns began after X',
    lines: [
      { s: 'X', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 40_000 },
      { complete: 'A', ago: 30_000 },
      { s: 'B', ago: 20_000 },
      { complete: 'B', ago: 10_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 20_000],
  },
  {
    name: '12: two lines make two',
    lines: [
      { s: 'X', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 40_000 },
      { complete: 'A', ago: 30_000 },
      { s: 'B', ago: 20_000 },
      { complete: 'B', ago: 10_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 20_000],
  },
  {
    name: '12: so may two lines before the only turn: the start of an open one, and an earlier start of B',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'B', ago: 20_000 },
      { complete: 'B', ago: 10_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 20_000],
  },
  {
    name: '12: a start that says it is older than X needs no line to be a copy',
    lines: [
      { s: 'X', ago: 90_000 },
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 40_000 },
      { complete: 'A', ago: 30_000 },
      { s: 'B', ago: 20_000, startedAgo: 100_000 },
      { complete: 'B', ago: 10_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 100_000],
  },
  // Return 8: with a line that could not be read, nothing is settled for 60 s from the newest evidence.
  {
    name: '13: one cut line, and the only start says it is an old one: a turn that is not seen may be open',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 5_000, startedAgo: 300_000 },
      { complete: 'A', ago: 4_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['A', 300_000],
  },
  {
    name: '13 control: the same copy, its end 60 s old',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 61_000, startedAgo: 300_000 },
      { complete: 'A', ago: 60_000 },
    ],
    u: null,
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '13: a cut line, then only an end: no turn to name, and the send is left',
    lines: [{ raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' }, { complete: 'A', ago: 200_000 }],
    u: null,
    p: 10_000,
    answer: 'waiting',
    turn: null,
  },
  {
    name: '13 control: that send is 60 s old',
    lines: [{ raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' }, { complete: 'A', ago: 200_000 }],
    u: null,
    p: 60_000,
    answer: 'no_record',
    turn: null,
  },
  {
    name: '13: the last start names no turn: waited for from that line',
    lines: [{ s: 'A', ago: 90_000 }, { complete: 'A', ago: 80_000 }, { s: null, ago: 5_000 }],
    u: null,
    p: null,
    answer: 'waiting',
    turn: null,
  },
  {
    name: '13: a cut line at the end of a long file, then content: waited for from that content',
    lines: [{ raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' }, { content: 'function_call', ago: 5_000 }],
    whole: false,
    u: null,
    p: null,
    answer: 'waiting',
    turn: null,
  },
  {
    name: '13: of two open turns the one that was the last one last is open: A, written again after C',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 90_000 },
      { s: 'C', ago: 80_000 },
      { s: 'D', ago: 70_000 },
      { complete: 'D', ago: 65_000 },
      { s: 'A', ago: 50_000, startedAgo: 90_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: null,
    p: null,
    answer: 'open',
    turn: ['A', 90_000],
  },
  {
    name: '13: a turn that had ended when B took its place is not open for a start written again: nothing is open without end',
    lines: [
      { raw: '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl' },
      { s: 'A', ago: 90_000 },
      { complete: 'A', ago: 80_000 },
      { s: 'B', ago: 40_000 },
      { s: 'A', ago: 35_000, startedAgo: 90_000 },
      { complete: 'B', ago: 30_000 },
    ],
    u: null,
    p: null,
    answer: 'waiting',
    turn: ['B', 40_000],
  },
  // A line cut short is neither empty nor JSON: these are no mark, and hide none.
  {
    name: '11: an empty line hides no start of the parent: its end is the child’s',
    lines: [
      { s: 'C', root: 'R', ago: 50_000 },
      { raw: '' },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '11: null hides no start of the parent: its end is the child’s',
    lines: [
      { s: 'C', root: 'R', ago: 50_000 },
      { raw: 'null' },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '11: an array hides no start of the parent: its end is the child’s',
    lines: [
      { s: 'C', root: 'R', ago: 50_000 },
      { raw: '[]' },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '11: a number hides no start of the parent: its end is the child’s',
    lines: [
      { s: 'C', root: 'R', ago: 50_000 },
      { raw: '0' },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '11: a string hides no start of the parent: its end is the child’s',
    lines: [
      { s: 'C', root: 'R', ago: 50_000 },
      { raw: '"task_started"' },
      { complete: 'R', ago: 40_000 },
    ],
    u: null,
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '11: nor does an empty line hide the start of A: it is before the part that was read',
    lines: [
      { raw: '' },
      { complete: 'A', ago: 60_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    whole: false,
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '11: nor an end, before content at the end of a long file: an empty line',
    lines: [
      { raw: '' },
      { content: 'function_call', ago: 5_000 },
    ],
    whole: false,
    u: null,
    p: null,
    answer: 'open',
    turn: null,
  },
  {
    name: '11: nor does null hide the start of A: it is before the part that was read',
    lines: [
      { raw: 'null' },
      { complete: 'A', ago: 60_000 },
      { s: 'B', ago: 40_000 },
      { complete: 'B', ago: 30_000 },
    ],
    whole: false,
    u: { turnId: 'A', ago: 10_000 },
    p: null,
    answer: 'no_record',
    turn: null,
    in2b: 'closed',
  },
  {
    name: '11: nor an end, before content at the end of a long file: null',
    lines: [
      { raw: 'null' },
      { content: 'function_call', ago: 5_000 },
    ],
    whole: false,
    u: null,
    p: null,
    answer: 'open',
    turn: null,
  },
];

// ---------------------------------------------------------------------------
// Sequences: everything that once answered "closed" while the seat was at work
// ---------------------------------------------------------------------------

/**
 * Steps of one seat, `; ` between them, each 1 s after the one before:
 *
 *   launch            CommandMate starts codex in the seat
 *   restart           the server restarts: the memory is gone, the ledger is not
 *   reset             CommandMate sends `/new`: a ledger row with no id yet
 *   start <c> <src>   the SessionStart hook of conversation c
 *   U <c> <t>         the UserPromptSubmit hook (`-`: it names no turn); `dup U`: the duplicate window dropped it
 *   stop <c> <t>      the Stop hook
 *   P                 CommandMate types a message
 *   S <c> <t> [root]  task_started in the record of c; `E <c> <t>` task_complete
 *   copy <c> <t>      both, copied into the record of c from where they were written first
 *   bare <c> <t>      the same, from a codex that writes no `started_at`
 *   meta <c> <cwd> <source>   the first line of the record of c
 *   wait <ms>         nothing happens
 *   2: <hook>         the same hook, of the other seat of the worktree
 *
 * A conversation with no S has no file. What no hook, send or record shows (a key typed
 * in the terminal) is no step: the comment says where it was.
 */
export interface Sequence {
  /** Where it was reported. */
  from: string;
  name: string;
  steps: string;
  answer: Answer;
  /** What a "closed" here would have hidden, or null where the seat is really idle. */
  atWork: string | null;
  /**
   * The turn answered about, and the ms after the beginning at which it started (null: its
   * record does not say); null for `no_record`. An `open` one is the turn at work, unless `atWork` is null (a dead one);
   * a `waiting` one has ended, and the turn at work is the one not seen yet.
   */
  turn: readonly [turnId: string, startedAfter: number | null] | null;
}

const A_DONE = 'start c1 startup; U c1 A; S c1 A; E c1 A';

export const SEQUENCES: readonly Sequence[] = [
  // check-4839-planA-codex.md
  { from: 'planA P1-1', name: 'a message typed after A, before B is seen', steps: `${A_DONE}; P`, answer: 'waiting', atWork: 'B', turn: ['A', 3_000] },
  { from: 'planA P1-1', name: 'the same, 60 s later', steps: `${A_DONE}; P; wait 60000`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'planA P1-2', name: 'typed in the terminal in the second of an attach: nothing shows it', steps: `${A_DONE}; wait 500`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'planA P1-3', name: 'another seat in the same conversation ends its B while A runs', steps: 'start c1 resume; U c1 A; S c1 A; 2: U c1 B; S c1 B; E c1 B', answer: 'no_record', atWork: 'A', turn: null },
  { from: 'planA P2-1', name: 'a part of the body went in, then the send failed', steps: `launch; ${A_DONE}; P; wait 59999`, answer: 'waiting', atWork: 'unknown', turn: ['A', 4_000] },
  { from: 'planA P2-2', name: 'relaunched after the record was read', steps: `${A_DONE}; launch`, answer: 'no_record', atWork: null, turn: null },
  // check2-4839-planA-codex.md
  { from: 'planA r2 P1-1a', name: 'a queued Q runs before the message K that was sent', steps: 'start c1 startup; U c1 A; S c1 A; P; E c1 A; U c1 Q; S c1 Q; E c1 Q', answer: 'no_record', atWork: 'K', turn: null },
  { from: 'planA r2 P1-1b', name: 'the send said "not entered", the body arrives late', steps: `${A_DONE}; P; wait 61000`, answer: 'no_record', atWork: 'K', turn: null },
  { from: 'planA r2 P1-1c', name: 'K is queued, a later send joins A, A ends', steps: 'start c1 startup; U c1 A; S c1 A; P; P; E c1 A', answer: 'waiting', atWork: 'K', turn: ['A', 3_000] },
  { from: 'planA r2 P1-1c', name: 'the same, 60 s later', steps: 'start c1 startup; U c1 A; S c1 A; P; P; E c1 A; wait 60000', answer: 'no_record', atWork: 'K', turn: null },
  { from: 'planA r2 P1-1d', name: 'the Enter of an answer lands after A and starts B', steps: 'start c1 startup; U c1 A; S c1 A; E c1 A; stop c1 A; wait 2000', answer: 'no_record', atWork: 'B', turn: null },
  { from: 'planA r2 P1-2', name: 'two monitors type outside CommandMate', steps: `${A_DONE}; stop c1 A; wait 3000`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'planA r2 P1-3', name: 'the other seat’s B is older than this seat’s resume, and still open', steps: '2: U c1 B; S c1 B; launch; start c1 resume; U c1 A; S c1 A; E c1 A', answer: 'no_record', atWork: 'B', turn: null },
  // close-planB-v2-fresh.md
  { from: 'W1', name: '/cd, /new, a request; both hooks lost', steps: `launch; ${A_DONE}; meta c2 /elsewhere cli; S c2 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'W2', name: '/resume of a conversation begun today in another folder', steps: `meta c3 /elsewhere cli; S c3 Z; E c3 Z; launch; ${A_DONE}; S c3 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'W3', name: '/resume of a conversation `codex exec` began', steps: `meta c4 /wt-4839 exec; S c4 Z; E c4 Z; launch; ${A_DONE}; stop c1 A; S c4 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'W4', name: '/resume of a conversation another seat named', steps: `2: start c3 startup; 2: U c3 Z; S c3 Z; E c3 Z; ${A_DONE}; S c3 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'W5', name: 'a record nobody named, not written to for 30 minutes', steps: `${A_DONE}; S c2 B; wait 1800000`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'W6', name: 'a side conversation with no file, past 30 minutes', steps: `${A_DONE}; start side startup; U side T; wait 1800000`, answer: 'no_record', atWork: 'T', turn: null },
  { from: 'W7', name: 'its second turn, 20 s in, after a restart', steps: `${A_DONE}; start side startup; U side T; S side T; E side T; stop side T; restart; S side T2; wait 20000`, answer: 'open', atWork: 'T2', turn: ['T2', 11_000] },
  // review-planB-fresh.md
  { from: 'M1', name: 'a side with no file runs beside a main that ends', steps: 'start c1 startup; start side startup; U side T; S c1 A; U c1 A; E c1 A', answer: 'no_record', atWork: 'T', turn: null },
  { from: 'M2', name: 'main and side, a restart, one hook of main', steps: 'start c1 startup; U c1 A; S c1 A; start c2 startup; U c2 T; S c2 T; restart; E c1 A; stop c1 A', answer: 'open', atWork: 'T', turn: ['T', 6_000] },
  { from: 'M2', name: '/new whose start is lost, then a restart', steps: `${A_DONE}; reset; U c2 B; S c2 B; restart`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'M3', name: 'a side, a restart, then main goes on', steps: `${A_DONE}; start side startup; U side T; stop side T; restart; S c1 B; E c1 B`, answer: 'no_record', atWork: null, turn: null },
  { from: 'M4', name: 'back to main after a side that ended; the prompt is lost', steps: `${A_DONE}; start c2 startup; U c2 T; S c2 T; E c2 T; S c1 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'M5', name: 'codex started again by hand', steps: `launch; ${A_DONE}; wait 5000; S c2 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'M5', name: 'the same, the one before died in the middle of A (2-3 R3 takes this one back)', steps: 'launch; start c1 startup; U c1 A; S c1 A; S c2 B; E c2 B', answer: 'open', atWork: null, turn: ['A', 4_000] },
  { from: 'M6', name: '/review: the prompt is the child’s, the end the parent’s', steps: 'start c1 startup; U c1 C; S c1 C R; E c1 R; wait 60000', answer: 'no_record', atWork: null, turn: null },
  { from: 'M7', name: 'a new conversation whose hooks are lost until its stop', steps: `${A_DONE}; S c2 B; stop c2 B`, answer: 'no_record', atWork: null, turn: null },
  { from: 'M7', name: 'the same, sent from CommandMate, past 60 s', steps: `${A_DONE}; P; S c2 B; wait 60000`, answer: 'no_record', atWork: 'B', turn: null },
  // table-4839-pr2a-planB-v2.md, section 4
  { from: 'L1', name: 'a side whose hooks are both lost', steps: `${A_DONE}; wait 10000`, answer: 'no_record', atWork: 'T', turn: null },
  { from: 'L2', name: '/resume of a conversation older than the launch, both hooks lost', steps: `S c3 Z; E c3 Z; wait 86400000; launch; ${A_DONE}; S c3 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'L3', name: 'one turn of a side longer than 30 minutes', steps: 'start side startup; U side T; wait 1800001', answer: 'no_record', atWork: 'T', turn: null },
  { from: 'L4', name: 'the start is not written for 60 s after the send', steps: 'start c1 startup; P; U c1 A; wait 60000', answer: 'no_record', atWork: 'A', turn: null },
  // The reviews of the version before (99e4d9683): late hooks
  { from: 'claude-5 P2-2', name: 'a late stop after a relaunch', steps: `${A_DONE}; launch; stop c1 A`, answer: 'no_record', atWork: null, turn: null },
  { from: 'claude-5 P2-2', name: 'a late stop of c1 after a restart in c2', steps: 'start c1 startup; U c1 A; S c1 A; start c2 clear; S c2 B; E c2 B; restart; stop c1 A', answer: 'no_record', atWork: null, turn: null },
  { from: 'claude-14 P2-1', name: 'a late prompt of a process killed in the middle of A', steps: 'start c1 startup; U c1 A; S c1 A; launch; U c1 A; P', answer: 'no_record', atWork: null, turn: null },
  { from: 'claude-5 close P2-1', name: 'back in the retired c1 without its start', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; S c1 D; U c1 D`, answer: 'no_record', atWork: 'D', turn: null },
  { from: 'claude-5 close P2-1', name: 'the same, sent from CommandMate', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; P; S c1 D; U c1 D`, answer: 'waiting', atWork: 'D', turn: ['B', 8_000] },
  { from: 'codex P2-2', name: 'a late start of c1, of a compaction, during B', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; start c1 compact`, answer: 'open', atWork: 'B', turn: ['B', 8_000] },
  { from: 'codex P2-2', name: 'a prompt of two launches ago during D', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; launch; start c3 startup; U c3 D; S c3 D; U c1 A`, answer: 'open', atWork: 'D', turn: ['D', 13_000] },
  // … copies
  { from: 'codex P2-3', name: 'a late copy of U(A) after U(B)', steps: `${A_DONE}; U c1 B; dup U c1 A`, answer: 'waiting', atWork: 'B', turn: ['A', 3_000] },
  { from: 'codex P2-1', name: 'a fork: its record holds only the copy of A, written after the send', steps: `${A_DONE}; start c2 startup; P; copy c2 A`, answer: 'waiting', atWork: 'B', turn: ['A', 3_000] },
  { from: 'codex P2-1', name: 'the start of A written again after a send', steps: 'start c1 startup; U c1 A; S c1 A; P; S c1 A; E c1 A', answer: 'waiting', atWork: 'B', turn: ['A', 3_000] },
  { from: 'claude-14 P3-1', name: 'a copy that names no turn, after the one that does', steps: 'start c1 startup; U c1 A; dup U c1 -; S c1 A', answer: 'open', atWork: 'A', turn: ['A', 4_000] },
  { from: 'claude-14 P3-1', name: 'and before it', steps: 'start c1 startup; U c1 -; dup U c1 A; S c1 A', answer: 'open', atWork: 'A', turn: ['A', 4_000] },
  { from: 'P2-3 of the old relay', name: 'only a copy that names no turn', steps: 'start c1 startup; U c1 -; S c1 A', answer: 'no_record', atWork: 'A', turn: null },
  // … and a resume, which must still work
  { from: 'claude-14 P2-1', name: 'a resume after a relaunch', steps: `${A_DONE}; launch; start c1 resume; U c1 B; S c1 B`, answer: 'open', atWork: 'B', turn: ['B', 8_000] },
  { from: 'claude-5 close', name: 'a resume whose prompt came before its start', steps: `${A_DONE}; launch; U c1 B; start c1 resume; S c1 B`, answer: 'no_record', atWork: 'B', turn: null },
];

/** Hooks of the past that come late (return 1, codex P2-4): the seat and its prompt stay. */
export const LATE_HOOKS: readonly Sequence[] = [
  { from: 'startup', name: 'the start of the conversation a launch retired, during B', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; start c1 startup`, answer: 'open', atWork: 'B', turn: ['B', 8_000] },
  { from: 'startup', name: 'the start of the conversation before /clear, during B', steps: `${A_DONE}; start c2 clear; U c2 B; S c2 B; start c1 startup`, answer: 'open', atWork: 'B', turn: ['B', 7_000] },
  { from: 'startup', name: 'the same with D not seen yet: U(D) is kept', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; U c2 D; start c1 startup`, answer: 'waiting', atWork: 'D', turn: ['B', 8_000] },
  { from: 'three launches', name: 'a prompt of the first, after a restart: the ledger knows it', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; launch; start c3 startup; U c3 D; S c3 D; restart; U c1 A`, answer: 'open', atWork: 'D', turn: ['D', 13_000] },
  { from: 'copy', name: 'U(A) again after U(B), past the duplicate window', steps: `${A_DONE}; U c1 B; wait 9000; U c1 A`, answer: 'waiting', atWork: 'B', turn: ['A', 3_000] },
  { from: 'copy', name: 'U(B) again does not put its 60 s off', steps: `${A_DONE}; U c1 B; wait 59000; dup U c1 B`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'control', name: 'a resume of the first of three launches is taken', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; launch; start c1 resume; U c1 D; S c1 D`, answer: 'open', atWork: 'D', turn: ['D', 13_000] },
  { from: 'control', name: 'so is one without a launch', steps: `${A_DONE}; start c2 clear; U c2 B; S c2 B; E c2 B; start c1 resume; U c1 D; S c1 D`, answer: 'open', atWork: 'D', turn: ['D', 11_000] },
];

/** A record without evidence moves nothing on: the invariant above, from hook to answer. */
export const NO_EVIDENCE: readonly Sequence[] = [
  { from: 'P', name: 'a fork holds only a copy of A with no started_at', steps: `${A_DONE}; start c2 startup; P; bare c2 A`, answer: 'waiting', atWork: 'B', turn: ['A', null] },
  { from: 'P', name: 'the same, just before 60 s', steps: `${A_DONE}; start c2 startup; P; bare c2 A; wait 58999`, answer: 'waiting', atWork: 'B', turn: ['A', null] },
  { from: 'P', name: 'and at 60 s: the time settles it, not the copy', steps: `${A_DONE}; start c2 startup; P; bare c2 A; wait 59000`, answer: 'no_record', atWork: 'B', turn: null },
  { from: 'U', name: 'the same copy after U(B)', steps: `${A_DONE}; start c2 startup; U c2 B; bare c2 A`, answer: 'waiting', atWork: 'B', turn: ['A', null] },
  { from: 'U and P', name: 'the same copy after both', steps: `${A_DONE}; start c2 startup; P; U c2 B; bare c2 A`, answer: 'waiting', atWork: 'B', turn: ['A', null] },
  { from: 'control', name: 'a turn that says it began after P', steps: `${A_DONE}; start c2 startup; P; bare c2 A; S c2 B; E c2 B`, answer: 'no_record', atWork: null, turn: null },
  { from: 'control', name: 'a turn that says it began after U(B)', steps: `${A_DONE}; start c2 startup; U c2 B; bare c2 A; S c2 D; E c2 D`, answer: 'no_record', atWork: null, turn: null },
];

/** How many rows, by hand: a row that goes missing is seen. */
export const SEQUENCE_COUNTS = { rows: 49, open: 8, waiting: 7, no_record: 34, atWork: 41 };

// ---------------------------------------------------------------------------
// Every order of two turns and a send, with hooks lost
// ---------------------------------------------------------------------------

/** Turn A, a send, turn B. The place in the order is the second it happens. */
export const SWEEP_EVENTS = ['UA', 'SA', 'EA', 'P', 'UB', 'SB', 'EB'] as const;
export type SweepEvent = (typeof SWEEP_EVENTS)[number];
/** Hooks that never arrive. */
export const SWEEP_LOST: ReadonlyArray<readonly SweepEvent[]> = [[], ['UA'], ['UB'], ['UA', 'UB']];
/** Marks the record does not show yet. */
export const SWEEP_UNSEEN: ReadonlyArray<readonly SweepEvent[]> = [[], ['SB', 'EB'], ['EB'], ['SA', 'EA'], ['EA']];
/** Read right after the last event, and when even the last one is 60 s old. */
export const SWEEP_AFTER = [0, 60_000] as const;

export interface SweepReading {
  answer: 'open' | 'waiting' | 'unknown' | 'closed';
  /** The turn of the last start, and its place in the order. */
  turnId: string;
  place: number;
}

/** Whether the starts say when they began. When they do not, no turn is known to be later. */
export const SWEEP_SAID: readonly boolean[] = [true, false];

/**
 * Section 2-2 as it is written, with all of its answers. `missing`: hooks lost and marks
 * unseen. `said`: see {@link SWEEP_SAID}.
 */
export function section22(
  order: readonly SweepEvent[],
  missing: readonly SweepEvent[],
  afterMs: number,
  said: boolean
): SweepReading {
  /** Where the event stands, or -1 when it is missing. */
  const place = (event: SweepEvent): number => (missing.includes(event) ? -1 : order.indexOf(event));
  const turns = [
    { turnId: 'A', u: 'UA', start: place('SA'), end: place('EA') },
    { turnId: 'B', u: 'UB', start: place('SB'), end: place('EB') },
  ].filter((turn) => turn.start >= 0);
  const lastTurn = turns.reduce((a, b) => (a.start > b.start ? a : b));
  const read = (answer: SweepReading['answer']) => ({ answer, turnId: lastTurn.turnId, place: lastTurn.start });
  if (lastTurn.end < lastTurn.start) return read('open');
  const laterTurnEnded = (at: number) => said && turns.some((turn) => turn.start > at && turn.end > turn.start);
  const lastU = order.filter((event) => (event === 'UA' || event === 'UB') && !missing.includes(event)).pop();
  // The end of U's own turn settles it whenever U arrives, if it is the end of that start.
  const uLeft = lastU !== undefined && !turns.some((turn) => turn.u === lastU && turn.end > turn.start) && !laterTurnEnded(place(lastU));
  const pLeft = !laterTurnEnded(place('P'));
  const newest = Math.max(uLeft && lastU ? place(lastU) : -Infinity, pLeft ? place('P') : -Infinity);
  if ((order.length - 1 - newest) * 1_000 + afterMs < 60_000) return read('waiting');
  return read(uLeft ? 'unknown' : 'closed');
}

/**
 * 7! orders × 4 × 5 × 2 × 2, and how section 2-2 divides them. PR-2a answers `no_record`
 * for the last two, so they also say how often a "closed" was there to be given.
 *
 * What this sweep does not do, other rows do: two events of one second, a parent and
 * its child, and copied starts are in the forms and the scenarios.
 */
export const SWEEP_COUNTS = { rows: 403_200, open: 268_800, waiting: 55_926, unknown: 17_892, closed: 60_582 };

// ---------------------------------------------------------------------------
// The gate: a line that cannot be read, put into every record, and all it may have been
// ---------------------------------------------------------------------------

/** A line cut before the word of a mark. */
export const CUT_LINE = '{"timestamp":"2027-01-01T09:59:00.000Z","type":"event_msg","payl';

/** The turn a start line names; null for any other line. */
export function startedIn(line: string): string | null {
  if (!line.includes('"task_started"')) return null;
  try {
    const { type, payload } = JSON.parse(line);
    const named = type === 'event_msg' && payload.type === 'task_started' && /^[A-Za-z0-9_-]{1,128}$/.test(payload.turn_id ?? '');
    return named ? payload.turn_id : null;
  } catch {
    return null;
  }
}

/**
 * How a field of a mark is compared, which says the values that make a difference:
 *
 * - `fixed`: the same in every mark of the kind, or it would be none.
 * - `place`: when the line was written, so where it stands says it.
 * - `same`: an id, compared with other ids. None, each id there is, and one nobody has seen.
 * - `order`: a time, compared with other times. Before the first start that is read, when
 *   the line was written, after that, and none.
 */
export type FieldClass = 'fixed' | 'place' | 'same' | 'order';

/**
 * Every field of a line that is read, for each kind of mark. The lines the cut one may have
 * been are made from this, never listed by hand; a test holds it to the fields the source
 * reads, so a field read from now on is red until it has its class here.
 */
export const MARK_FIELDS: Readonly<Record<string, Readonly<Record<string, FieldClass>>>> = {
  task_started: {
    type: 'fixed',
    payload: 'fixed',
    'payload.type': 'fixed',
    timestamp: 'place',
    'payload.turn_id': 'same',
    'payload.root_turn_id': 'same',
    'payload.started_at': 'order',
  },
  task_complete: { type: 'fixed', payload: 'fixed', 'payload.type': 'fixed', timestamp: 'place', 'payload.turn_id': 'same' },
  turn_aborted: { type: 'fixed', payload: 'fixed', 'payload.type': 'fixed', timestamp: 'place', 'payload.turn_id': 'same' },
};

/** Whether nothing can be read of the line: it is not empty, and not JSON. */
export function isCut(line: string): boolean {
  if (line === '') return false;
  try {
    JSON.parse(line);
    return false;
  } catch {
    return true;
  }
}

/** A line that is no mark. */
const NO_MARK = 'token_count';

/** When the first start that is read says it began, or was written, in whole seconds. */
function firstStartSecond(lines: readonly string[]): number | null {
  const first = lines.find((line) => startedIn(line) !== null);
  if (first === undefined) return null;
  const { timestamp, payload } = JSON.parse(first);
  return Number.isSafeInteger(payload.started_at) ? payload.started_at : Math.floor(Date.parse(timestamp) / 1000);
}

/** Every line the cut one among `lines` may have been, written at `at`: all the values of all the fields. */
export function repairsOf(lines: readonly string[], ids: readonly string[], at: number): { name: string; line: string }[] {
  const first = firstStartSecond(lines);
  const written = Math.floor(at / 1000);
  const values: Record<'same' | 'order', readonly (readonly [string, unknown])[]> = {
    same: [undefined, ...new Set(ids), 'New'].map((id) => [id ?? '-', id]),
    order: [
      ...(first === null ? [] : [['before', Math.min(first, written) - 1] as const]),
      ['written', written],
      ['after', written + 1],
      ['-', undefined],
    ],
  };
  const lineWith = (payload: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload });
  const made = Object.entries(MARK_FIELDS).flatMap(([type, fields]) => {
    let payloads: { name: string; payload: Record<string, unknown> }[] = [{ name: type, payload: { type } }];
    for (const [field, compared] of Object.entries(fields)) {
      if (compared !== 'same' && compared !== 'order') continue;
      const key = field.replace('payload.', '');
      payloads = payloads.flatMap(({ name, payload }) =>
        values[compared].map(([said, value]) => ({ name: `${name} ${key}=${said}`, payload: { ...payload, [key]: value } }))
      );
    }
    return payloads.map(({ name, payload }) => ({ name, line: lineWith(payload) }));
  });
  return [{ name: 'no mark', line: lineWith({ type: NO_MARK }) }, ...made];
}

/** How long the invariant holds: nothing is waited for longer. */
export const GATE_MS = 60_000;

/** When the newest evidence is of: the last line of the record that says when it was written, U, or P. */
export function newestEvidence(lines: readonly string[], ...asked: readonly (number | null | undefined)[]): number {
  const times = lines.flatMap((line) => {
    const at = line === '' || isCut(line) ? NaN : Date.parse(JSON.parse(line)?.timestamp);
    return Number.isNaN(at) ? [] : [at];
  });
  return Math.max(times.at(-1) ?? -Infinity, ...asked.map((at) => at ?? -Infinity));
}

/**
 * The invariant: **within 60 s of the newest evidence, nothing is settled without evidence**
 * (最も新しい根拠から 60 秒の内では、根拠無しに済ませない). It is judged one way: "no record" with a line that cannot be read stands only if no
 * line it may have been answers `waiting`, or `open` about a turn whose start is read.
 * One way, because `no_record` is both "nothing to say" and what 2-2 calls closed.
 */
export function movedOn(answer: Reading, repaired: Reading, started: ReadonlySet<string>): boolean {
  if (answer.answer !== 'no_record') return false;
  return repaired.answer === 'waiting' || (repaired.answer === 'open' && repaired.turnId !== null && started.has(repaired.turnId));
}

/**
 * What the gate goes through, one count for each line put in × U and P × when it is read.
 *
 * `held`: put before the last start that is read, and read within {@link GATE_MS} of the
 * newest evidence. None of them may have moved on.
 * `past`: the same, read later. The invariant says nothing of them; `pastMovedOn` counts
 * those a line would have changed, so that they are seen.
 *
 * Left out, and counted so that nobody takes them for held:
 * - `after`: put after that last start. It may be the start of a turn that is open now, which
 *   PR-2b decides (P2-2 of the check, and 'S(A) E(A) + a broken line' above). `afterMovedOn`
 *   of them would not hold.
 * - `hooksAndSends`: the U and P of the rows. They are no line of a record, so no line that
 *   is cut may have been one.
 */
export interface GateCounts {
  held: number;
  movedOn: number;
  past: number;
  pastMovedOn: number;
  after: number;
  afterMovedOn: number;
  hooksAndSends: number;
}
/** `sweep`: one part for each entry of {@link SWEEP_UNSEEN}, in its order. */
export const GATE_COUNTS: { scenarios: GateCounts; sweep: readonly GateCounts[] } = {
  scenarios: { held: 192, movedOn: 0, past: 28, pastMovedOn: 6, after: 219, afterMovedOn: 9, hooksAndSends: 94 },
  sweep: [
    { held: 537_600, movedOn: 0, past: 268_800, pastMovedOn: 3_360, after: 403_200, afterMovedOn: 33_600, hooksAndSends: 302_400 },
    { held: 241_920, movedOn: 0, past: 120_960, pastMovedOn: 0, after: 362_880, afterMovedOn: 40_320, hooksAndSends: 302_400 },
    { held: 430_080, movedOn: 0, past: 215_040, pastMovedOn: 6_720, after: 322_560, afterMovedOn: 13_440, hooksAndSends: 302_400 },
    { held: 241_920, movedOn: 0, past: 120_960, pastMovedOn: 0, after: 362_880, afterMovedOn: 40_320, hooksAndSends: 302_400 },
    { held: 430_080, movedOn: 0, past: 215_040, pastMovedOn: 6_720, after: 322_560, afterMovedOn: 13_440, hooksAndSends: 302_400 },
  ],
};

// ---------------------------------------------------------------------------
// The gate for every shape: nothing is asked about what the line may have been
// ---------------------------------------------------------------------------

/** The two kinds of line that cannot be read, written at `at`: a cut one, and a mark that names no turn. */
export function unreadLines(at: number): { name: string; line: string }[] {
  const nameless = (type: string) =>
    JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type } });
  return [
    { name: 'a cut line', line: CUT_LINE },
    { name: 'a start with no id', line: nameless('task_started') },
    { name: 'an end with no id', line: nameless('task_complete') },
  ];
}

/** Every line a record of the third part is made of, written at `at`. */
export const SHORT_LINES: readonly ((at: number) => RecordLine)[] = [
  (at) => ({ s: 'A', ago: NOW - at }),
  (at) => ({ s: 'A', ago: NOW - at, startedAgo: NOW - at + 300_000 }),
  (at) => ({ s: 'A', ago: NOW - at, startedAgo: null }),
  (at) => ({ complete: 'A', ago: NOW - at }),
  (at) => ({ s: 'B', ago: NOW - at }),
  (at) => ({ complete: 'B', ago: NOW - at }),
  (at) => ({ s: 'C', root: 'A', ago: NOW - at }),
  (at) => ({ content: 'function_call', ago: NOW - at }),
];

/**
 * **A record with a line that cannot be read, put anywhere, settles nothing within
 * {@link GATE_MS} of the newest evidence, whatever its shape**: `noRecordInTime` is 0. After
 * that it waits no longer: `waitingPast` is 0. One count for each line put in × U and P × when
 * it is read; no place is left out.
 *
 * An `open` has no end in time, so the gate cannot tell a wrong one from a right one: in no
 * record may there be one that 707692c9c does not answer. `openHash` holds which record,
 * place, line and question are answered `open`, and about which turn; `open` counts them by
 * that turn, which alone would not see two mirrored records change places. Both are what the
 * source of 707692c9c answers. A row that is added changes them: take them from that source
 * again, never from the one under test.
 *
 * A cut line is put last too. When it was written cannot be read, so the 60 s are counted from
 * the last line before it that says when (or U or P), as for any last line whose `timestamp` is
 * missing or cannot be read. How far that is from when it was really written is not seen.
 */
export interface UnreadCounts {
  inTime: number;
  noRecordInTime: number;
  past: number;
  waitingPast: number;
  open: Record<string, number>;
  /** The first 16 digits of the SHA-256 of `<base> <place> <line put in> <question> <turn>`, one line for each `open`. */
  openHash: string;
}
export const UNREAD_COUNTS: { scenarios: UnreadCounts; short: UnreadCounts; sweep: readonly UnreadCounts[] } = {
  scenarios: {
    inTime: 1_186, noRecordInTime: 0, past: 131, waitingPast: 0,
    open: { A: 74, B: 69, C: 137, X: 9 },
    openHash: '45464565c2ccde11',
  },
  short: {
    inTime: 113_010, noRecordInTime: 0, past: 103_662, waitingPast: 0,
    open: { A: 82_272, B: 37_696, C: 42_592 },
    openHash: '8940f4f39a8fa54d',
  },
  // One part for each entry of SWEEP_UNSEEN, in its order.
  sweep: [
    {
      inTime: 2_327_040, noRecordInTime: 0, past: 1_301_760, waitingPast: 0,
      open: { A: 1_169_280, B: 1_169_280 },
      openHash: '6882acf0a89c2a21',
    },
    {
      inTime: 1_405_440, noRecordInTime: 0, past: 771_840, waitingPast: 0,
      open: { A: 967_680 },
      openHash: '80c0498a2e0dccba',
    },
    {
      inTime: 1_866_240, noRecordInTime: 0, past: 1_036_800, waitingPast: 0,
      open: { A: 887_040, B: 1_411_200 },
      openHash: '42b426373f37d8d7',
    },
    {
      inTime: 1_405_440, noRecordInTime: 0, past: 771_840, waitingPast: 0,
      open: { B: 967_680 },
      openHash: '43b556300e93bb42',
    },
    {
      inTime: 1_866_240, noRecordInTime: 0, past: 1_036_800, waitingPast: 0,
      open: { A: 1_411_200, B: 887_040 },
      openHash: '3ea1c7b362e11274',
    },
  ],
};
