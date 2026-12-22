/**
 * Issue #4839 (PR-2a) — what the record of a codex conversation answers about
 * its turn, written out by hand from the Issue's section 2-2 (never from src/).
 *
 * PR-2a answers three things only: open, waiting, no record. Where section 2-2 says
 * "closed" or "unknown" the answer here is `no_record`, and the row says what PR-2b
 * puts back (`turn: 'closed'`, `in2b`). No row was dropped for it.
 *
 * Only kinds, times and ids: no conversation text, and every id is made up.
 */

export const NOW = 1_800_000_000_000;

/** One line of a synthetic rollout. `text` is a line that is not a mark. */
export type RecordLine =
  /** `s: null` — a start that names no turn. */
  | { s: string | null; root?: string; ago: number; startedAgo?: number }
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
  /** What 2-2 says of the marks alone. PR-2a never answers `closed`: see {@link CLOSED}. */
  turn: 'open' | 'closed' | 'no_record';
  why: string;
}

/** Turn A started 300 s ago and ended 200 s ago; B is the turn after it. */
export const FORMS = {
  'S(A) E(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { content: 'reasoning', ago: 250_000 }, { complete: 'A', ago: 200_000 }],
    turn: 'closed',
    why: 'the same id',
  },
  'S(A) aborted(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { aborted: 'A', ago: 200_000 }],
    turn: 'closed',
    why: 'an abort is an end',
  },
  'review: S(C root A) E(A)': {
    lines: [{ s: 'C', root: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    turn: 'closed',
    why: 'the end names the root, whose own start is not in the file',
  },
  'S(A) E(A) E(X)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { complete: 'X', ago: 199_000 }],
    turn: 'closed',
    why: 'an unrelated end changes nothing',
  },
  'S(A) E(A) + S(B) without a newline': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 1_000 }],
    unterminated: 'whole-line',
    turn: 'closed',
    why: 'a last line without its newline is not there yet',
  },
  'S(A) E(A) + half of S(B)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 1_000 }],
    unterminated: 'half-line',
    turn: 'closed',
    why: 'the same, cut inside the line',
  },
  'tail: S(A) E(A)': {
    lines: [{ content: 'reasoning', ago: 400_000 }, { s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    whole: false,
    turn: 'closed',
    why: 'the marks are in the part that was read',
  },
  'S(A) E(A) + a broken line': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { raw: '{"type":"event_msg","payload":' }],
    turn: 'closed',
    why: 'a line that is not JSON is skipped',
  },
  'S(A) E(A) + the words quoted in content': {
    lines: [
      { s: 'A', ago: 300_000 },
      { complete: 'A', ago: 200_000 },
      { raw: '{"type":"response_item","payload":{"type":"task_started","turn_id":"Q"}}' },
    ],
    turn: 'closed',
    why: 'only an event_msg is a mark',
  },
  'S(A)': { lines: [{ s: 'A', ago: 300_000 }], turn: 'open', why: 'no end' },
  'S(A) E(X)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'X', ago: 200_000 }],
    turn: 'open',
    why: 'the last record is an end, of another turn',
  },
  'S(A) S(C root A) E(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { s: 'C', root: 'A', ago: 290_000 }, { complete: 'A', ago: 200_000 }],
    turn: 'open',
    why: 'the root has its own start in the file, so its end is not the child’s',
  },
  'S(A) E(A) S(B)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 100_000 }],
    turn: 'open',
    why: 'the last start has no end',
  },
  'S(A) S(B) E(A)': {
    lines: [{ s: 'A', ago: 300_000 }, { s: 'B', ago: 100_000 }, { complete: 'A', ago: 90_000 }],
    turn: 'open',
    why: 'the end of the turn before, written late',
  },
  'E(A) S(A)': {
    lines: [{ complete: 'A', ago: 300_000 }, { s: 'A', ago: 200_000 }],
    turn: 'open',
    why: 'an end before the start is not its end, though the id is the same',
  },
  'S(A) + E(A) without a newline': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 1_000 }],
    unterminated: 'whole-line',
    turn: 'open',
    why: 'the end is not there yet',
  },
  'tail: content only': {
    lines: [{ content: 'function_call', ago: 5_000 }, { content: 'function_call_output', ago: 1_000 }],
    whole: false,
    turn: 'open',
    why: 'the start is before the part that was read',
  },
  'tail: custom tool content only': {
    lines: [{ content: 'custom_tool_call', ago: 5_000 }, { content: 'custom_tool_call_output', ago: 1_000 }],
    whole: false,
    turn: 'open',
    why: 'the same, for the other tool lines',
  },
  'tail: reasoning only': {
    lines: [{ content: 'reasoning', ago: 5_000 }],
    whole: false,
    turn: 'open',
    why: 'the same, before the first tool',
  },
  'tail: a message only': {
    lines: [{ content: 'message', ago: 5_000 }],
    whole: false,
    turn: 'no_record',
    why: 'a message is written outside a turn too',
  },
  'tail: item_completed only': {
    lines: [{ raw: '{"type":"event_msg","payload":{"type":"item_completed","turn_id":"A"}}' }],
    whole: false,
    turn: 'no_record',
    why: 'a background command that ends after its turn writes one',
  },
  'tail: S(C root A) E(A), S(A) cut off': {
    lines: [{ s: 'C', root: 'A', ago: 290_000 }, { complete: 'A', ago: 200_000 }],
    whole: false,
    turn: 'closed',
    why: 'whole, this is open (the root started); the end of the file cannot tell, and PR-2a answers no record',
  },
  'whole file: content only': {
    lines: [{ content: 'function_call', ago: 5_000 }, { content: 'function_call_output', ago: 1_000 }],
    turn: 'no_record',
    why: 'the whole file was read and holds no mark',
  },
  'E(A) only': { lines: [{ complete: 'A', ago: 200_000 }], turn: 'no_record', why: 'an end with no start' },
  'S(A) E(A) S(no id)': {
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: null, ago: 100_000 }],
    turn: 'no_record',
    why: 'the last start names no turn, so its end could not be told',
  },
  'an empty file': { lines: [], turn: 'no_record', why: 'nothing in it' },
  'only S(A), without a newline': {
    lines: [{ s: 'A', ago: 1_000 }],
    unterminated: 'whole-line',
    turn: 'no_record',
    why: 'nothing is there yet',
  },
  'no file': { lines: null, turn: 'no_record', why: 'nothing to read' },
} as const satisfies Record<string, RecordForm>;

export type FormName = keyof typeof FORMS;
export const FORM_NAMES = Object.keys(FORMS) as FormName[];

/** `done`: turn A's, 301 s ago. A number: turn B's, that many ms ago (B never starts in a closed form). */
export type Pending = 'none' | 'done' | 59_999 | 60_000 | 60_001;
export const PENDING: readonly Pending[] = ['none', 'done', 59_999, 60_000, 60_001];

export type Answer = 'open' | 'waiting' | 'no_record';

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

export function codexTurnOracle(row: Record<string, unknown>): Answer {
  const { turn } = FORMS[row.record as FormName];
  if (turn === 'no_record') return 'no_record';
  // A hook without a turn id: the seat does not use the record.
  if (row.u !== 'none' && row.uTurnId === 'absent') return 'no_record';
  if (turn === 'open') return 'open';
  return CLOSED[row.u as Pending][PENDING.indexOf(row.p as Pending)];
}

/** Orders of S / U / P / E that the grid cannot spell, each with its literal answer. */
export interface Scenario {
  name: string;
  lines: readonly RecordLine[];
  u: { turnId: string; ago: number } | null;
  p: number | null;
  answer: Answer;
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
  },
  {
    name: 'the same order, 60 s after P(B): only P is left',
    lines: [{ s: 'A', ago: 90_000 }, { complete: 'A', ago: 10_000 }],
    u: { turnId: 'A', ago: 30_000 },
    p: 60_000,
    answer: 'no_record',
    in2b: 'closed',
  },
  {
    name: 'P → S(B) → E(B): the turn that began after the send settles it',
    lines: [{ s: 'B', ago: 39_000 }, { complete: 'B', ago: 10_000 }],
    u: null,
    p: 40_000,
    answer: 'no_record',
    in2b: 'closed',
  },
  {
    name: 'a turn that began in the very ms of the send is not after it',
    lines: [{ s: 'B', ago: 40_000 }, { complete: 'B', ago: 10_000 }],
    u: null,
    p: 40_000,
    answer: 'waiting',
  },
  {
    name: 'U(B) aborted before it started, then a later turn ended: settled',
    lines: [{ s: 'D', ago: 39_000 }, { complete: 'D', ago: 10_000 }],
    u: { turnId: 'B', ago: 40_000 },
    p: null,
    answer: 'no_record',
    in2b: 'closed',
  },
  {
    name: 'an end of another turn after U(B) does not settle it',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 5_000 }],
    u: { turnId: 'B', ago: 40_000 },
    p: null,
    answer: 'waiting',
  },
  {
    name: 'a turn that began before the send and never ended does not hold P once a later one ended',
    lines: [{ s: 'A', ago: 30_000 }, { s: 'B', ago: 20_000 }, { complete: 'B', ago: 10_000 }],
    u: null,
    p: 25_000,
    answer: 'no_record',
    in2b: 'closed',
  },
  {
    name: 'review: the parent’s end settles U(child)',
    lines: [{ s: 'C', root: 'A', ago: 50_000 }, { complete: 'A', ago: 10_000 }],
    u: { turnId: 'C', ago: 50_001 },
    p: null,
    answer: 'no_record',
    in2b: 'closed',
  },
  {
    name: 'E(A) → U(B) → 60 s, S(B) not written',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    u: { turnId: 'B', ago: 90_000 },
    p: 91_000,
    answer: 'no_record',
    in2b: 'unknown',
  },
  {
    name: '… S(B): open',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }, { s: 'B', ago: 20_000 }],
    u: { turnId: 'B', ago: 90_000 },
    p: 91_000,
    answer: 'open',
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
    in2b: 'closed',
  },
  {
    name: 'the newer of the two decides: U 61 s ago, P 10 s ago',
    lines: [{ s: 'A', ago: 300_000 }, { complete: 'A', ago: 200_000 }],
    u: { turnId: 'B', ago: 61_000 },
    p: 10_000,
    answer: 'waiting',
  },
  {
    name: 'a settled U does not extend the wait of an old P',
    lines: [{ s: 'A', ago: 100_000 }, { complete: 'A', ago: 5_000 }],
    u: { turnId: 'A', ago: 10_000 },
    p: 70_000,
    answer: 'no_record',
    in2b: 'closed',
  },
  {
    name: 'a history copied after the send (started_at is the old one): A is not a turn after P',
    lines: [{ s: 'A', ago: 5_000, startedAgo: 300_000 }, { complete: 'A', ago: 4_000 }],
    u: null,
    p: 10_000,
    answer: 'waiting',
  },
  {
    name: 'the same copy after U(B)',
    lines: [{ s: 'A', ago: 5_000, startedAgo: 300_000 }, { complete: 'A', ago: 4_000 }],
    u: { turnId: 'B', ago: 10_000 },
    p: null,
    answer: 'waiting',
  },
  {
    name: 'started_at is cut to the second: a turn that began after the send in the same second still settles it',
    lines: [{ s: 'B', ago: 9_500, startedAgo: 10_000 }, { complete: 'B', ago: 4_000 }],
    u: null,
    p: 9_700,
    answer: 'no_record',
    in2b: 'closed',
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
}

const A_DONE = 'start c1 startup; U c1 A; S c1 A; E c1 A';

export const SEQUENCES: readonly Sequence[] = [
  // check-4839-planA-codex.md
  { from: 'planA P1-1', name: 'a message typed after A, before B is seen', steps: `${A_DONE}; P`, answer: 'waiting', atWork: 'B' },
  { from: 'planA P1-1', name: 'the same, 60 s later', steps: `${A_DONE}; P; wait 60000`, answer: 'no_record', atWork: 'B' },
  { from: 'planA P1-2', name: 'typed in the terminal in the second of an attach: nothing shows it', steps: `${A_DONE}; wait 500`, answer: 'no_record', atWork: 'B' },
  { from: 'planA P1-3', name: 'another seat in the same conversation ends its B while A runs', steps: 'start c1 resume; U c1 A; S c1 A; 2: U c1 B; S c1 B; E c1 B', answer: 'no_record', atWork: 'A' },
  { from: 'planA P2-1', name: 'a part of the body went in, then the send failed', steps: `launch; ${A_DONE}; P; wait 59999`, answer: 'waiting', atWork: 'unknown' },
  { from: 'planA P2-2', name: 'relaunched after the record was read', steps: `${A_DONE}; launch`, answer: 'no_record', atWork: null },
  // check2-4839-planA-codex.md
  { from: 'planA r2 P1-1a', name: 'a queued Q runs before the message K that was sent', steps: 'start c1 startup; U c1 A; S c1 A; P; E c1 A; U c1 Q; S c1 Q; E c1 Q', answer: 'no_record', atWork: 'K' },
  { from: 'planA r2 P1-1b', name: 'the send said "not entered", the body arrives late', steps: `${A_DONE}; P; wait 61000`, answer: 'no_record', atWork: 'K' },
  { from: 'planA r2 P1-1c', name: 'K is queued, a later send joins A, A ends', steps: 'start c1 startup; U c1 A; S c1 A; P; P; E c1 A', answer: 'waiting', atWork: 'K' },
  { from: 'planA r2 P1-1c', name: 'the same, 60 s later', steps: 'start c1 startup; U c1 A; S c1 A; P; P; E c1 A; wait 60000', answer: 'no_record', atWork: 'K' },
  { from: 'planA r2 P1-1d', name: 'the Enter of an answer lands after A and starts B', steps: 'start c1 startup; U c1 A; S c1 A; E c1 A; stop c1 A; wait 2000', answer: 'no_record', atWork: 'B' },
  { from: 'planA r2 P1-2', name: 'two monitors type outside CommandMate', steps: `${A_DONE}; stop c1 A; wait 3000`, answer: 'no_record', atWork: 'B' },
  { from: 'planA r2 P1-3', name: 'the other seat’s B is older than this seat’s resume, and still open', steps: '2: U c1 B; S c1 B; launch; start c1 resume; U c1 A; S c1 A; E c1 A', answer: 'no_record', atWork: 'B' },
  // close-planB-v2-fresh.md
  { from: 'W1', name: '/cd, /new, a request; both hooks lost', steps: `launch; ${A_DONE}; S c2 B`, answer: 'no_record', atWork: 'B' },
  { from: 'W2', name: '/resume of a conversation begun today in another folder', steps: `S c3 Z; E c3 Z; launch; ${A_DONE}; S c3 B`, answer: 'no_record', atWork: 'B' },
  { from: 'W3', name: '/resume of a conversation `codex exec` began', steps: `S c4 Z; E c4 Z; launch; ${A_DONE}; stop c1 A; S c4 B`, answer: 'no_record', atWork: 'B' },
  { from: 'W4', name: '/resume of a conversation another seat named', steps: `2: start c3 startup; 2: U c3 Z; S c3 Z; E c3 Z; ${A_DONE}; S c3 B`, answer: 'no_record', atWork: 'B' },
  { from: 'W5', name: 'a record nobody named, not written to for 30 minutes', steps: `${A_DONE}; S c2 B; wait 1800000`, answer: 'no_record', atWork: 'B' },
  { from: 'W6', name: 'a side conversation with no file, past 30 minutes', steps: `${A_DONE}; start side startup; U side T; wait 1800000`, answer: 'no_record', atWork: 'T' },
  { from: 'W7', name: 'its second turn, 20 s in, after a restart', steps: `${A_DONE}; start side startup; U side T; stop side T; restart; wait 20000`, answer: 'no_record', atWork: 'T2' },
  // review-planB-fresh.md
  { from: 'M1', name: 'a side with no file runs beside a main that ends', steps: 'start c1 startup; start side startup; U side T; S c1 A; U c1 A; E c1 A', answer: 'no_record', atWork: 'T' },
  { from: 'M2', name: 'main and side, a restart, one hook of main', steps: 'start c1 startup; U c1 A; S c1 A; start c2 startup; U c2 T; S c2 T; restart; E c1 A; stop c1 A', answer: 'open', atWork: 'T' },
  { from: 'M2', name: '/new whose start is lost, then a restart', steps: `${A_DONE}; reset; U c2 B; S c2 B; restart`, answer: 'no_record', atWork: 'B' },
  { from: 'M3', name: 'a side, a restart, then main goes on', steps: `${A_DONE}; start side startup; U side T; stop side T; restart; S c1 B; E c1 B`, answer: 'no_record', atWork: null },
  { from: 'M4', name: 'back to main after a side that ended; the prompt is lost', steps: `${A_DONE}; start c2 startup; U c2 T; S c2 T; E c2 T; S c1 B`, answer: 'no_record', atWork: 'B' },
  { from: 'M5', name: 'codex started again by hand', steps: `launch; ${A_DONE}; wait 5000; S c2 B`, answer: 'no_record', atWork: 'B' },
  { from: 'M5', name: 'the same, the one before died in the middle of A (2-3 R3 takes this one back)', steps: 'launch; start c1 startup; U c1 A; S c1 A; S c2 B; E c2 B', answer: 'open', atWork: null },
  { from: 'M6', name: '/review: the prompt is the child’s, the end the parent’s', steps: 'start c1 startup; U c1 C; S c1 C R; E c1 R; wait 60000', answer: 'no_record', atWork: null },
  { from: 'M7', name: 'a new conversation whose hooks are lost until its stop', steps: `${A_DONE}; S c2 B; stop c2 B`, answer: 'no_record', atWork: null },
  { from: 'M7', name: 'the same, sent from CommandMate, past 60 s', steps: `${A_DONE}; P; S c2 B; wait 60000`, answer: 'no_record', atWork: 'B' },
  // table-4839-pr2a-planB-v2.md, section 4
  { from: 'L1', name: 'a side whose hooks are both lost', steps: `${A_DONE}; wait 10000`, answer: 'no_record', atWork: 'T' },
  { from: 'L2', name: '/resume of a conversation older than the launch, both hooks lost', steps: `S c3 Z; E c3 Z; wait 86400000; launch; ${A_DONE}; S c3 B`, answer: 'no_record', atWork: 'B' },
  { from: 'L3', name: 'one turn of a side longer than 30 minutes', steps: 'start side startup; U side T; wait 1800001', answer: 'no_record', atWork: 'T' },
  { from: 'L4', name: 'the start is not written for 60 s after the send', steps: 'start c1 startup; P; U c1 A; wait 60000', answer: 'no_record', atWork: 'A' },
  // The reviews of the version before (99e4d9683): late hooks
  { from: 'claude-5 P2-2', name: 'a late stop after a relaunch', steps: `${A_DONE}; launch; stop c1 A`, answer: 'no_record', atWork: null },
  { from: 'claude-5 P2-2', name: 'a late stop of c1 after a restart in c2', steps: 'start c1 startup; U c1 A; S c1 A; start c2 clear; S c2 B; E c2 B; restart; stop c1 A', answer: 'no_record', atWork: null },
  { from: 'claude-14 P2-1', name: 'a late prompt of a process killed in the middle of A', steps: 'start c1 startup; U c1 A; S c1 A; launch; U c1 A; P', answer: 'no_record', atWork: null },
  { from: 'claude-5 close P2-1', name: 'back in the retired c1 without its start', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; S c1 D; U c1 D`, answer: 'no_record', atWork: 'D' },
  { from: 'claude-5 close P2-1', name: 'the same, sent from CommandMate', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; P; S c1 D; U c1 D`, answer: 'waiting', atWork: 'D' },
  { from: 'codex P2-2', name: 'a late start of c1, of a compaction, during B', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; start c1 compact`, answer: 'open', atWork: 'B' },
  { from: 'codex P2-2', name: 'a prompt of two launches ago during D', steps: `${A_DONE}; launch; start c2 startup; U c2 B; S c2 B; E c2 B; launch; start c3 startup; U c3 D; S c3 D; U c1 A`, answer: 'no_record', atWork: 'D' },
  // … copies
  { from: 'codex P2-3', name: 'a late copy of U(A) after U(B)', steps: `${A_DONE}; U c1 B; dup U c1 A`, answer: 'no_record', atWork: 'B' },
  { from: 'codex P2-1', name: 'the history of A written again after a send', steps: `${A_DONE}; P; S c1 A; E c1 A`, answer: 'waiting', atWork: 'B' },
  { from: 'codex P2-1', name: 'the start of A written again after a send', steps: 'start c1 startup; U c1 A; S c1 A; P; S c1 A; E c1 A', answer: 'waiting', atWork: 'B' },
  { from: 'claude-14 P3-1', name: 'a copy that names no turn, after the one that does', steps: 'start c1 startup; U c1 A; dup U c1 -; S c1 A', answer: 'open', atWork: 'A' },
  { from: 'claude-14 P3-1', name: 'and before it', steps: 'start c1 startup; U c1 -; dup U c1 A; S c1 A', answer: 'open', atWork: 'A' },
  { from: 'P2-3 of the old relay', name: 'only a copy that names no turn', steps: 'start c1 startup; U c1 -; S c1 A', answer: 'no_record', atWork: 'A' },
  // … and a resume, which must still work
  { from: 'claude-14 P2-1', name: 'a resume after a relaunch', steps: `${A_DONE}; launch; start c1 resume; U c1 B; S c1 B`, answer: 'open', atWork: 'B' },
  { from: 'claude-5 close', name: 'a resume whose prompt came before its start', steps: `${A_DONE}; launch; U c1 B; start c1 resume; S c1 B`, answer: 'no_record', atWork: 'B' },
];

/** How many rows, by hand: a row that goes missing is seen. */
export const SEQUENCE_COUNTS = { rows: 49, open: 6, waiting: 6, no_record: 37, atWork: 41 };

// ---------------------------------------------------------------------------
// Every order of two turns and a send, with hooks lost
// ---------------------------------------------------------------------------

/** Turn A, a send, turn B. The place in the order is the second it happens. */
export const SWEEP_EVENTS = ['UA', 'SA', 'EA', 'P', 'UB', 'SB', 'EB'] as const;
export type SweepEvent = (typeof SWEEP_EVENTS)[number];
/** Hooks that never arrive. */
export const SWEEP_LOST: ReadonlyArray<readonly SweepEvent[]> = [[], ['UA'], ['UB'], ['UA', 'UB']];
/** Marks the record does not show yet. */
export const SWEEP_UNSEEN: ReadonlyArray<readonly SweepEvent[]> = [[], ['SB', 'EB']];
/** Read right after the last event, and when even the last one is 60 s old. */
export const SWEEP_AFTER = [0, 60_000] as const;

/** Section 2-2 as it is written, with all of its answers. `missing`: hooks lost and marks unseen. */
export function section22(
  order: readonly SweepEvent[],
  missing: readonly SweepEvent[],
  afterMs: number
): 'open' | 'waiting' | 'unknown' | 'closed' {
  const place = (event: SweepEvent): number => order.indexOf(event);
  const turns = [
    { u: 'UA', start: place('SA'), end: place('EA') },
    { u: 'UB', start: place('SB'), end: place('EB') },
  ].filter((turn) => turn.u === 'UA' || !missing.includes('SB'));
  const lastTurn = turns.reduce((a, b) => (a.start > b.start ? a : b));
  if (lastTurn.end < lastTurn.start) return 'open';
  const laterTurnEnded = (at: number) => turns.some((turn) => turn.start > at && turn.end > turn.start);
  const lastU = order.filter((event) => (event === 'UA' || event === 'UB') && !missing.includes(event)).pop();
  // The end of U's own turn settles it wherever it stands: a hook may arrive after it.
  const uLeft = lastU !== undefined && !turns.some((turn) => turn.u === lastU) && !laterTurnEnded(place(lastU));
  const pLeft = !laterTurnEnded(place('P'));
  const newest = Math.max(uLeft && lastU ? place(lastU) : -Infinity, pLeft ? place('P') : -Infinity);
  if ((order.length - 1 - newest) * 1_000 + afterMs < 60_000) return 'waiting';
  return uLeft ? 'unknown' : 'closed';
}

/**
 * 7! orders × 4 × 2 × 2, and how section 2-2 divides them. PR-2a answers `no_record`
 * for the last two, so they also say how often a "closed" was there to be given.
 */
export const SWEEP_COUNTS = { rows: 80_640, open: 47_040, waiting: 10_794, unknown: 2_730, closed: 20_076 };
