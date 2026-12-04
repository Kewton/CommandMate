/**
 * The reference reading of "a decision needs a destination or a short expiry, and an expired grant
 * is closed" (Issue #4354 PR1c, design `docs/design/mem-approval-4354.md` §2.1 (I1〜I7), §3.1, §3.2,
 * §3.4, §4.4, §5, §7 PR1c; the brief of PR1c D1〜D8・K1〜K7).
 *
 * It does not import src/: every expectation is written out from the row alone —
 *
 *   - **the rule lives in the store** (I7・K7): `createMemItem` and `updateMemItem` judge it inside
 *     their transaction, on the row they read there, so the CLI (`mem add` / `mem update`), the API
 *     (`memAddItem` / `memUpdateItem`), the screen (`memWriteFromScreen`) and the hand-off's application
 *     (a proposal a person approved, which goes through `memWriteFromScreen`) all answer alike;
 *   - a decision with a destination is taken, with or without an expiry (§3.1 row 1);
 *   - a decision without a destination needs a **marked** expiry (`--expires-at`, stored as
 *     `{ schema: 1, type: 'at', epochMs, offset, expires: true }`): on creation it lies in
 *     `[now + 5 min, now + 7 days]`; on an update in `[now + 5 min, created_at + 7 days]` (D1, N1).
 *     Outside: 400 `invalid_close_when`, `field: expiresAt`, `reason: expiry_out_of_range`, exit 2;
 *   - without a destination and without a marked expiry — no condition, an `at` written with
 *     `--close-when` (unmarked), `issue`, `pr`, `branch` — 400 `destination_required`,
 *     `field: promoteTo`, exit 2 (the one new code; its exit is `MEM_EXIT_BY_CODE`'s, K6);
 *   - an update gives `expiresAt` only to a decision whose stored row has a marked expiry; any other
 *     decision is 400 `invalid_close_when`, `reason: expiry_not_allowed` (D3, N2);
 *   - an update is judged only when it touches the destination, the condition or the expiry, and on
 *     the values after it (D2, I6): a text or a quote alone is taken whatever the row holds; a
 *     `closeWhen` given to a grant takes its mark away and so needs a destination;
 *   - `expiresAt` with `closeWhen` is `invalid_request` (`field: expiresAt`); `expiresAt` given to a
 *     kind other than decision is `invalid_request` (`field: expiresAt`), add and update (D3, K3);
 *   - the screen and the hand-off carry no `expiresAt` (it is not read: the brief's D8 and §0); their
 *     add of a decision without a destination is refused by the store, and the hand-off shows the
 *     proposal as `failed` with the code (§3.1);
 *   - a refusal leaves every column of the item's rows as it was and runs no write of them at all,
 *     not even one rolled back (K1); an accepted write runs one;
 *   - a stored row is never refused for what it already holds (I6・D7): reading it, listing it,
 *     closing it, purging it, or an update that does not touch the rule's fields;
 *   - an expired grant (a decision, `open`, no destination, a marked `at` whose time has come, the
 *     stored JSON readable with `schema: 1`) is closed by the write's evaluation (`mem check`,
 *     `mem list`, …) only, with `close_reason = 'condition'`, the end reason `time-passed`, and its
 *     notice; a destination, an unmarked `at`, `recorded`, a mode other than `on` (off, derived,
 *     ambiguous), an unreadable JSON or another schema never close it (I2・I3・I6・K4); a read
 *     (`countOpenItems`, `presentMemItem`) writes nothing (K5). A `promoted` decision closes on its
 *     met condition, as before;
 *   - `countOpenItems` leaves the expired grants out of the decision count (§3.4);
 *   - `decision_no_destination` holds for an `open` decision with neither a destination nor a
 *     marked expiry; `decision_grant_expired` for one's own grant whose expiry has passed (§4.4).
 *
 * The writers the table reaches (`/createMemItem\(|updateMemItem\(/` under src): `mem-db.ts`
 * (`createMemItem`, `updateMemItem`: the store, where the rule is judged) and `service.ts`
 * (`memAddItem`, `memUpdateItem` — CLI and API — and `memWriteFromScreen` — the screen and the
 * hand-off —).
 */

import type { TableRow } from '@tests/helpers/table-test';

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** The creation's clock (the store's `now`). */
export const T0 = Date.parse('2026-12-01T00:00:00.000Z');
/** The update's clock: six days after the creation (the row "extend to now + 7 days" of §5). */
export const T1 = T0 + 6 * DAY;
export const Y2099 = '2099-01-01T00:00:00+09:00';
export const Y2099_MS = Date.parse(Y2099);
/** The origin the mocked git answers (`git@github.com:o/r.git`). */
export const ORIGIN = { host: 'github.com', owner: 'o', repo: 'r' } as const;

/** Row-name fragment: the value as it is (no JSON quotes). */
export const plainLabel = (value: unknown): string => String(value);
const iso = (ms: number): string => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// What every entrance answers
// ---------------------------------------------------------------------------

/**
 * The answer of the entrance: the CLI's exit, the status of the API and the screen, or — for the
 * hand-off — the proposal's status and the decide's result for it (`result`).
 */
export interface Answer {
  status: number | null;
  exit: number | null;
  result: string | null;
  code: string | null;
  field: string | null;
  reason: string | null;
}

type Refusal = { code: string; field: string | null; reason: string | null; status: number; exit: number };

const refusal = (code: string, field: string | null, reason: string | null = null, status = 400, exit = 2): Refusal => ({
  code,
  field,
  reason,
  status,
  exit,
});
const DESTINATION_REQUIRED = refusal('destination_required', 'promoteTo');
const OUT_OF_RANGE = refusal('invalid_close_when', 'expiresAt', 'expiry_out_of_range');
const NOT_ALLOWED = refusal('invalid_close_when', 'expiresAt', 'expiry_not_allowed');
const EXPIRES_REQUEST = refusal('invalid_request', 'expiresAt');

type Entrance = 'api' | 'cli' | 'screen' | 'handoff';

function answerOf(entrance: Entrance, refused: Refusal | null, proposalRefused = false): Answer {
  const none: Answer = { status: null, exit: null, result: null, code: null, field: null, reason: null };
  if (entrance === 'handoff') {
    if (proposalRefused && refused) return { ...none, status: refused.status, result: 'refused', code: refused.code, field: refused.field, reason: refused.reason };
    // The proposal is stored (201); the store's refusal shows at its application as `failed` (§3.1).
    if (refused) return { ...none, status: 201, result: refused.exit === 55 || refused.exit === 51 ? 'conflict' : 'failed', code: refused.code };
    return { ...none, status: 201, result: 'applied' };
  }
  const cli = entrance === 'cli';
  if (!refused) return { ...none, status: cli ? null : 201, exit: cli ? 0 : null };
  return { ...none, status: cli ? null : refused.status, exit: cli ? refused.exit : null, code: refused.code, field: refused.field, reason: refused.reason };
}

/** The stored condition, as the table reads it. */
export interface StoredCondition {
  /** null: none (a decision's "until promoted"). */
  type: string | null;
  /** The mark of an expiry (`expires: true`). */
  expires: boolean;
  /** The time of an `at`; null for any other type. */
  epochMs: number | null;
}

const NO_CONDITION: StoredCondition = { type: null, expires: false, epochMs: null };
const at = (epochMs: number, expires: boolean): StoredCondition => ({ type: 'at', expires, epochMs });
const typed = (type: string): StoredCondition => ({ type, expires: false, epochMs: null });

// ---------------------------------------------------------------------------
// 1. The creation (add) over the four entrances
// ---------------------------------------------------------------------------

export type CreateKind = 'decision' | 'next';
export type CreateDest = 'none' | 'issue:#3';
export type Expiry = 'none' | 'past' | '4m' | '5m' | '7d' | '7d+1m' | '2099-01-01';
export type Cond = 'none' | 'at' | 'issue' | 'pr' | 'branch';

export const CREATE_ENTRANCES: readonly Entrance[] = ['api', 'cli', 'screen', 'handoff'];
export const CREATE_KINDS: readonly CreateKind[] = ['decision', 'next'];
export const CREATE_DESTS: readonly CreateDest[] = ['none', 'issue:#3'];
export const EXPIRIES: readonly Expiry[] = ['none', 'past', '4m', '5m', '7d', '7d+1m', '2099-01-01'];
export const CONDS: readonly Cond[] = ['none', 'at', 'issue', 'pr', 'branch'];

/** The `expiresAt` an expiry sends on creation (the clock is {@link T0}); null: not sent. */
export function createExpiryInput(expiry: Expiry): string | null {
  switch (expiry) {
    case 'none':
      return null;
    case 'past':
      return iso(T0 - HOUR);
    case '4m':
      return iso(T0 + 4 * MINUTE);
    case '5m':
      return iso(T0 + 5 * MINUTE);
    case '7d':
      return iso(T0 + 7 * DAY);
    case '7d+1m':
      return iso(T0 + 7 * DAY + MINUTE);
    case '2099-01-01':
      return Y2099;
  }
}

/** The `closeWhen` a condition sends; null: not sent. The `at` is an hour after the clock it is sent at. */
export function condInput(cond: Cond, clock: number): string | null {
  switch (cond) {
    case 'none':
      return null;
    case 'at':
      return `at:${iso(clock + HOUR)}`;
    case 'issue':
      return 'issue:#7';
    case 'pr':
      return 'pr:#8';
    case 'branch':
      return 'branch:main?deleted';
  }
}

function storedCond(cond: Cond, clock: number): StoredCondition {
  switch (cond) {
    case 'none':
      return NO_CONDITION;
    case 'at':
      return at(clock + HOUR, false);
    default:
      return typed(cond);
  }
}

export interface CreateRow extends TableRow {
  entrance: Entrance;
  kind: CreateKind;
  dest: CreateDest;
  expiry: Expiry;
  cond: Cond;
}

export interface CreateOutcome {
  answer: Answer;
  /** The item the write stored, read again; null when nothing was stored. */
  stored: { kind: string; state: string; promoteTo: string | null; condition: StoredCondition } | null;
  /** The rows of `mem_items` after minus before. */
  added: number;
  /** The writes (UPDATE / INSERT / DELETE) of `mem_items` or `session_notes` the entrance ran. */
  writes: number;
}

/** Whether a creation's expiry lies in `[T0 + 5 min, T0 + 7 days]` (D1). */
function createExpiryInRange(expiry: Expiry): boolean {
  return expiry === '5m' || expiry === '7d';
}

function createExpiryMs(expiry: Expiry): number {
  return Date.parse(createExpiryInput(expiry) as string);
}

export function createOracle(input: TableRow): CreateOutcome {
  const row = input as CreateRow;
  // The screen and the hand-off carry no expiresAt: it is not read (D8).
  const expiry: Expiry = row.entrance === 'screen' || row.entrance === 'handoff' ? 'none' : row.expiry;
  const fail = (refused: Refusal, proposalRefused = false): CreateOutcome => ({
    answer: answerOf(row.entrance, refused, proposalRefused),
    stored: null,
    added: 0,
    writes: 0,
  });

  // The fields, before the store.
  if (expiry !== 'none' && row.kind !== 'decision') return fail(EXPIRES_REQUEST);
  if (expiry !== 'none' && row.cond !== 'none') return fail(EXPIRES_REQUEST);
  if (row.kind === 'next' && row.cond === 'none') {
    // A `next` has no default condition (unchanged, K3); the hand-off refuses it at the proposal.
    return fail(refusal('invalid_close_when', 'closeWhen', 'required'), true);
  }

  // The store's rule (decision only).
  let condition = storedCond(row.cond, T0);
  if (row.kind === 'decision') {
    if (expiry !== 'none') condition = at(createExpiryMs(expiry), true);
    if (row.dest === 'none') {
      if (expiry === 'none') return fail(DESTINATION_REQUIRED);
      if (!createExpiryInRange(expiry)) return fail(OUT_OF_RANGE);
    }
  }
  return {
    answer: answerOf(row.entrance, null),
    stored: { kind: row.kind, state: 'open', promoteTo: row.dest === 'none' ? null : 'issue:#3', condition },
    added: 1,
    writes: 1,
  };
}

// ---------------------------------------------------------------------------
// 2. The update over the four entrances
// ---------------------------------------------------------------------------

/**
 * The stored decision before the update (made at {@link T0}, fixtures written straight into the
 * database: the shapes a store before PR1c could hold, I6):
 *
 * - `grant`: no destination, a marked expiry at T0 + 6 days + 1 hour (alive at {@link T1});
 * - `dest`: `issue:#3`, no condition;
 * - `dest+grant`: `issue:#3` and a marked expiry (made with both);
 * - `legacy`: neither (a decision written before PR1c);
 * - `legacy-at`: no destination, an unmarked `at` at T0 + 1 hour (passed).
 */
export type Prev = 'grant' | 'dest' | 'dest+grant' | 'legacy' | 'legacy-at';
export const PREVS: readonly Prev[] = ['grant', 'dest', 'dest+grant', 'legacy', 'legacy-at'];
export const GRANT_EXPIRY = T0 + 6 * DAY + HOUR;
export const LEGACY_AT = T0 + HOUR;

export function prevShape(prev: Prev): { promoteTo: string | null; condition: StoredCondition } {
  switch (prev) {
    case 'grant':
      return { promoteTo: null, condition: at(GRANT_EXPIRY, true) };
    case 'dest':
      return { promoteTo: 'issue:#3', condition: NO_CONDITION };
    case 'dest+grant':
      return { promoteTo: 'issue:#3', condition: at(GRANT_EXPIRY, true) };
    case 'legacy':
      return { promoteTo: null, condition: NO_CONDITION };
    case 'legacy-at':
      return { promoteTo: null, condition: at(LEGACY_AT, false) };
  }
}

export type Touch =
  | 'text'
  | 'quote'
  | 'promoteTo:issue:#7'
  | 'expiresAt:past'
  | 'expiresAt:+4m'
  | 'expiresAt:+5m'
  | 'expiresAt:created+7d'
  | 'expiresAt:created+7d+1m'
  | 'expiresAt:now+7d'
  | 'expiresAt:2099-01-01'
  | 'closeWhen:issue:#9'
  | 'closeWhen:at'
  | 'expiresAt+closeWhen';
export const TOUCHES: readonly Touch[] = [
  'text',
  'quote',
  'promoteTo:issue:#7',
  'expiresAt:past',
  'expiresAt:+4m',
  'expiresAt:+5m',
  'expiresAt:created+7d',
  'expiresAt:created+7d+1m',
  'expiresAt:now+7d',
  'expiresAt:2099-01-01',
  'closeWhen:issue:#9',
  'closeWhen:at',
  'expiresAt+closeWhen',
];
/** What the screen's update reads (text, closeWhen) and one field it does not (expiresAt). */
export const SCREEN_TOUCHES: ReadonlySet<Touch> = new Set<Touch>(['text', 'closeWhen:issue:#9', 'closeWhen:at', 'expiresAt:+5m']);
/** What a hand-off's proposal of an update carries. */
export const HANDOFF_TOUCHES: ReadonlySet<Touch> = new Set<Touch>(['text', 'closeWhen:issue:#9']);

export const NEW_TEXT = '新しい本文';
export const QUOTE = '言ったこと';
export const QUOTE_AT = '2026-11-30T09:00:00+09:00';

/** The update's `expiresAt` (the clock is {@link T1}); null: not sent. */
export function touchExpiryMs(touch: Touch): number | null {
  switch (touch) {
    case 'expiresAt:past':
      return T1 - HOUR;
    case 'expiresAt:+4m':
      return T1 + 4 * MINUTE;
    case 'expiresAt:+5m':
      return T1 + 5 * MINUTE;
    case 'expiresAt:created+7d':
      return T0 + 7 * DAY;
    case 'expiresAt:created+7d+1m':
      return T0 + 7 * DAY + MINUTE;
    case 'expiresAt:now+7d':
      return T1 + 7 * DAY;
    case 'expiresAt:2099-01-01':
      return Y2099_MS;
    case 'expiresAt+closeWhen':
      return T1 + HOUR;
    default:
      return null;
  }
}

/** The update's body, as the API, the screen and the hand-off receive it. */
export function touchBody(touch: Touch): Record<string, unknown> {
  const expiry = touchExpiryMs(touch);
  switch (touch) {
    case 'text':
      return { text: NEW_TEXT };
    case 'quote':
      return { quote: QUOTE, quoteAt: QUOTE_AT };
    case 'promoteTo:issue:#7':
      return { promoteTo: 'issue:#7' };
    case 'closeWhen:issue:#9':
      return { closeWhen: 'issue:#9' };
    case 'closeWhen:at':
      return { closeWhen: `at:${iso(T1 + HOUR)}` };
    case 'expiresAt+closeWhen':
      return { expiresAt: iso(expiry as number), closeWhen: 'issue:#9' };
    case 'expiresAt:2099-01-01':
      return { expiresAt: Y2099 };
    default:
      return { expiresAt: iso(expiry as number) };
  }
}

export type UpdateState = 'open' | 'recorded';
export const UPDATE_STATES: readonly UpdateState[] = ['open', 'recorded'];

export interface UpdateRow extends TableRow {
  entrance: Entrance;
  prev: Prev;
  touch: Touch;
  state: UpdateState;
}

export interface UpdateOutcome {
  answer: Answer;
  stored: { promoteTo: string | null; condition: StoredCondition; text: string; quote: string | null; versionDelta: number; unchanged: boolean };
  writes: number;
}

export const ORIGINAL_TEXT = '元の本文';

/**
 * #4354 PR1c STOP 1 ②（人の判断待ち）: `closeWhen` given to a decision with neither a destination nor
 * a marked expiry (`legacy`, `legacy-at`) is read here as the design reads it (§3.1: judged on the
 * values after the update, and only an update that does not touch the rule's fields is outside it,
 * D2): `destination_required`. The same reading for PR1b's table (`update-fields-4354.oracle.ts`,
 * change=closeWhen × kind=decision × dest=none × state=open) waits for a person's answer; if it is
 * otherwise, these rows change with it (`table-change`).
 */
export const PENDING_HUMAN_STOP1_2 = 'legacy × closeWhen';

/** The update's expectation. */
export function updateOracle(input: TableRow): UpdateOutcome {
  const row = input as UpdateRow;
  const shape = prevShape(row.prev);
  const reads = (touch: Touch): boolean =>
    row.entrance === 'screen' ? touch === 'text' || touch.startsWith('closeWhen:') : true;
  const unchanged = { promoteTo: shape.promoteTo, condition: shape.condition, text: ORIGINAL_TEXT, quote: null, versionDelta: 0, unchanged: true };
  const fail = (refused: Refusal): UpdateOutcome => ({ answer: answerOf(row.entrance, refused), stored: unchanged, writes: 0 });

  // The fields, before the store.
  if (row.touch === 'expiresAt+closeWhen') return fail(EXPIRES_REQUEST);
  // The store, in its order: the author (always the author here), the state, the version, the rule.
  if (row.state !== 'open') return fail(refusal('state_forbids', null, null, 409, 55));

  const touch = reads(row.touch) ? row.touch : null;
  let promoteTo = shape.promoteTo;
  let condition = shape.condition;
  let text = ORIGINAL_TEXT;
  let quote: string | null = null;
  const expiry = touch ? touchExpiryMs(touch) : null;
  if (touch === 'text') text = NEW_TEXT;
  if (touch === 'quote') quote = QUOTE;
  if (touch === 'promoteTo:issue:#7') promoteTo = 'issue:#7';
  if (touch === 'closeWhen:issue:#9') condition = typed('issue');
  if (touch === 'closeWhen:at') condition = at(T1 + HOUR, false);

  const touchesRule = touch !== null && touch !== 'text' && touch !== 'quote';
  if (touchesRule) {
    if (expiry !== null) {
      // D3 (N2): an expiry goes only to a decision stored with a marked one.
      if (!shape.condition.expires) return fail(NOT_ALLOWED);
      condition = at(expiry, true);
    }
    if (promoteTo === null) {
      if (!condition.expires) return fail(DESTINATION_REQUIRED);
      // D1 (N1): from now + 5 minutes to the creation + 7 days.
      if (expiry !== null && (expiry < T1 + 5 * MINUTE || expiry > T0 + 7 * DAY)) return fail(OUT_OF_RANGE);
    }
  }
  return {
    answer: answerOf(row.entrance, null),
    stored: { promoteTo, condition, text, quote, versionDelta: 1, unchanged: false },
    writes: 1,
  };
}

// ---------------------------------------------------------------------------
// 3. The race: the rule judges the row read inside the store's transaction (#14)
// ---------------------------------------------------------------------------

/**
 * The API's update of a grant; during the target's await (after the service read the row, before
 * the store's transaction) the stored row is changed straight in the database without its version:
 *
 * - `mark-removed`: the condition loses its mark → an `expiresAt` update is `expiry_not_allowed`
 *   (the row in the transaction), not taken (the row the service read);
 * - `destination-added`: the row gets `issue:#3` → a `closeWhen:issue:#9` update is taken (the row
 *   in the transaction has a destination), not `destination_required`;
 * - `untouched` (control): nothing changes → the expiry update is taken.
 */
export type RaceCase = 'untouched' | 'mark-removed' | 'destination-added';
export const RACE_CASES: readonly RaceCase[] = ['untouched', 'mark-removed', 'destination-added'];

export interface RaceOutcome {
  status: number;
  code: string | null;
  reason: string | null;
  versionDelta: number;
}

export function raceOracle(input: TableRow): RaceOutcome {
  switch (input.case as RaceCase) {
    case 'untouched':
      return { status: 201, code: null, reason: null, versionDelta: 1 };
    case 'mark-removed':
      return { status: 400, code: 'invalid_close_when', reason: 'expiry_not_allowed', versionDelta: 0 };
    case 'destination-added':
      return { status: 201, code: null, reason: null, versionDelta: 1 };
  }
}

// ---------------------------------------------------------------------------
// 4. The expiry: who closes, who only reads (K4・K5)
// ---------------------------------------------------------------------------

export type ExpireEntrance = 'check' | 'list' | 'count' | 'present';
export type ExpireState = 'open' | 'recorded' | 'promoted';
export type ExpireDest = 'none' | 'issue:#3';
export type Mark = 'marked' | 'unmarked';
export type Timing = 'before' | 'after';
export type Mode = 'on' | 'off' | 'derived' | 'ambiguous';
export type Json = 'ok' | 'unreadable' | 'schema2';

export const EXPIRE_ENTRANCES: readonly ExpireEntrance[] = ['check', 'list', 'count', 'present'];
export const EXPIRE_STATES: readonly ExpireState[] = ['open', 'recorded', 'promoted'];
export const EXPIRE_DESTS: readonly ExpireDest[] = ['none', 'issue:#3'];
export const MARKS: readonly Mark[] = ['marked', 'unmarked'];
export const TIMINGS: readonly Timing[] = ['before', 'after'];
export const MODES: readonly Mode[] = ['on', 'off', 'derived', 'ambiguous'];
export const JSONS: readonly Json[] = ['ok', 'unreadable', 'schema2'];
/** The time of the `at`; the clock is an hour before or after it. */
export const EXPIRE_AT = T0 + 2 * DAY;

export interface ExpireRow extends TableRow {
  entrance: ExpireEntrance;
  state: ExpireState;
  dest: ExpireDest;
  mark: Mark;
  timing: Timing;
  mode: Mode;
  json: Json;
}

export interface ExpireOutcome {
  state: string;
  closeReason: string | null;
  /** The end reason of its close record (`mem_close_records`), or null. */
  endReason: string | null;
  notices: number;
  versionDelta: number;
  /** `countOpenItems(decision)` for the `count` entrance; null for the others. */
  count: number | null;
}

export function expireOracle(input: TableRow): ExpireOutcome {
  const row = input as ExpireRow;
  const writes = row.entrance === 'check' || row.entrance === 'list';
  const evaluable = row.mode === 'on' && row.json === 'ok' && row.timing === 'after';
  const grant = row.state === 'open' && row.dest === 'none' && row.mark === 'marked';
  const closes = writes && evaluable && (grant || row.state === 'promoted');
  const expiredGrant = grant && row.json === 'ok' && row.timing === 'after';
  return {
    state: closes ? 'closed' : row.state,
    closeReason: closes ? 'condition' : null,
    endReason: closes ? 'time-passed' : null,
    notices: closes ? 1 : 0,
    versionDelta: closes ? 1 : 0,
    count: row.entrance === 'count' ? (row.state === 'promoted' || expiredGrant ? 0 : 1) : null,
  };
}

/**
 * `closeMemItemByCondition` called straight (A P2-6): the version and the condition passed are the
 * stored ones, so only the row's own shape can refuse.
 *
 * - `grant`: closes (the transition `expire`);
 * - `grant+promote_to`: a grant whose `promote_to` was set straight in the database (version kept) —
 *   not closed (the destination's check stands apart from the version's);
 * - `unmarked`: no destination, an `at` without the mark — not closed (I6);
 * - `recorded-grant`: a grant moved to `recorded` straight (version kept) — not closed;
 * - `stale-version`: a grant, the version passed one behind — not closed.
 */
export type DirectCase = 'grant' | 'grant+promote_to' | 'unmarked' | 'recorded-grant' | 'stale-version';
export const DIRECT_CASES: readonly DirectCase[] = ['grant', 'grant+promote_to', 'unmarked', 'recorded-grant', 'stale-version'];

export interface DirectOutcome {
  closed: boolean;
  state: string;
  closeReason: string | null;
}

export function directOracle(input: TableRow): DirectOutcome {
  const closed = input.case === 'grant';
  return { closed, state: closed ? 'closed' : input.case === 'recorded-grant' ? 'recorded' : 'open', closeReason: closed ? 'condition' : null };
}

// ---------------------------------------------------------------------------
// 5. The prompts and the count (§3.4・§4.4)
// ---------------------------------------------------------------------------

/**
 * One open decision of the caller's, at the clock {@link T1}:
 *
 * - `legacy`: neither destination nor condition; `legacy-at`: no destination, an unmarked `at` passed;
 * - `grant`: a marked expiry ahead; `grant-expired`: a marked expiry passed;
 * - `dest`: `issue:#3`; `dest+expired`: `issue:#3` with a marked expiry passed (not a grant).
 */
export type SuggestCase = 'legacy' | 'legacy-at' | 'grant' | 'grant-expired' | 'dest' | 'dest+expired';
export const SUGGEST_CASES: readonly SuggestCase[] = ['legacy', 'legacy-at', 'grant', 'grant-expired', 'dest', 'dest+expired'];

export interface SuggestOutcome {
  noDestination: boolean;
  grantExpired: boolean;
  /** `countOpenItems(decision)` at the clock. */
  count: number;
}

export function suggestOracle(input: TableRow): SuggestOutcome {
  switch (input.case as SuggestCase) {
    case 'legacy':
    case 'legacy-at':
      return { noDestination: true, grantExpired: false, count: 1 };
    case 'grant':
      return { noDestination: false, grantExpired: false, count: 1 };
    case 'grant-expired':
      return { noDestination: false, grantExpired: true, count: 0 };
    case 'dest':
    case 'dest+expired':
      return { noDestination: false, grantExpired: false, count: 1 };
  }
}

// ---------------------------------------------------------------------------
// 6. checkDecisionDestinationRule, pure (§5 row 2)
// ---------------------------------------------------------------------------

/** The stored row (`prev`) or the row after the write (`next`), as the rule reads it. */
export interface RuleRowSpec {
  promoteTo: string | null;
  /** The condition: none, a marked or unmarked `at` at the time, or another type. */
  condition: StoredCondition;
  createdAt: number;
}

export interface RuleCase {
  prev: RuleRowSpec | null;
  next: RuleRowSpec;
  /** The update touches the destination, the condition or the expiry (always on creation). */
  touchesRule: boolean;
  /** The write sends `expiresAt`. */
  expiresAtGiven: boolean;
  now: number;
}

const created = (promoteTo: string | null, condition: StoredCondition): RuleRowSpec => ({ promoteTo, condition, createdAt: T0 });
const grantAt = (ms: number) => at(ms, true);
const createCase = (promoteTo: string | null, condition: StoredCondition, expiresAtGiven: boolean): RuleCase => ({
  prev: null,
  next: created(promoteTo, condition),
  touchesRule: true,
  expiresAtGiven,
  now: T0,
});
const updateCase = (prev: RuleRowSpec, next: RuleRowSpec, touchesRule: boolean, expiresAtGiven: boolean): RuleCase => ({
  prev,
  next,
  touchesRule,
  expiresAtGiven,
  now: T1,
});
const GRANT_ROW = created(null, grantAt(GRANT_EXPIRY));
const LEGACY_ROW = created(null, NO_CONDITION);
const DEST_ROW = created('issue:#3', NO_CONDITION);

export const RULE_CASES: Readonly<Record<string, RuleCase>> = {
  'create:none': createCase(null, NO_CONDITION, false),
  'create:dest': createCase('issue:#3', NO_CONDITION, false),
  'create:dest+2099': createCase('issue:#3', grantAt(Y2099_MS), true),
  'create:grant-past': createCase(null, grantAt(T0 - HOUR), true),
  'create:grant-4m': createCase(null, grantAt(T0 + 4 * MINUTE), true),
  'create:grant-5m': createCase(null, grantAt(T0 + 5 * MINUTE), true),
  'create:grant-7d': createCase(null, grantAt(T0 + 7 * DAY), true),
  'create:grant-7d+1m': createCase(null, grantAt(T0 + 7 * DAY + MINUTE), true),
  'create:grant-2099': createCase(null, grantAt(Y2099_MS), true),
  'create:at-unmarked': createCase(null, at(T0 + HOUR, false), false),
  'create:issue': createCase(null, typed('issue'), false),
  'create:pr': createCase(null, typed('pr'), false),
  'create:branch': createCase(null, typed('branch'), false),
  'update:grant-text': updateCase(GRANT_ROW, GRANT_ROW, false, false),
  'update:legacy-text': updateCase(LEGACY_ROW, LEGACY_ROW, false, false),
  'update:grant-extend-now+7d': updateCase(GRANT_ROW, created(null, grantAt(T1 + 7 * DAY)), true, true),
  'update:grant-extend-created+7d': updateCase(GRANT_ROW, created(null, grantAt(T0 + 7 * DAY)), true, true),
  'update:grant-shorten-4m': updateCase(GRANT_ROW, created(null, grantAt(T1 + 4 * MINUTE)), true, true),
  'update:legacy-add-expiry': updateCase(LEGACY_ROW, created(null, grantAt(T1 + DAY / 2)), true, true),
  'update:dest-add-expiry': updateCase(DEST_ROW, created('issue:#3', grantAt(T1 + DAY / 2)), true, true),
  'update:grant-closeWhen-issue': updateCase(GRANT_ROW, created(null, typed('issue')), true, false),
  'update:grant-add-dest': updateCase(GRANT_ROW, created('issue:#7', grantAt(GRANT_EXPIRY)), true, false),
  'update:dest+grant-extend-2099': updateCase(created('issue:#3', grantAt(GRANT_EXPIRY)), created('issue:#3', grantAt(Y2099_MS)), true, true),
  'update:legacy-closeWhen-issue': updateCase(LEGACY_ROW, created(null, typed('issue')), true, false),
};
export const RULE_CASE_NAMES: readonly string[] = Object.keys(RULE_CASES);

export interface RuleOutcome {
  code: string | null;
  field: string | null;
  reason: string | null;
}

const ACCEPT: RuleOutcome = { code: null, field: null, reason: null };
const asRule = (refused: Refusal): RuleOutcome => ({ code: refused.code, field: refused.field, reason: refused.reason });

export function ruleOracle(input: TableRow): RuleOutcome {
  const spec = RULE_CASES[String(input.case)];
  if (spec.prev !== null && !spec.touchesRule) return ACCEPT;
  if (spec.prev !== null && spec.expiresAtGiven && !spec.prev.condition.expires) return asRule(NOT_ALLOWED);
  if (spec.next.promoteTo !== null) return ACCEPT;
  if (!spec.next.condition.expires) return asRule(DESTINATION_REQUIRED);
  if (!spec.expiresAtGiven) return ACCEPT;
  const expiry = spec.next.condition.epochMs as number;
  const ceiling = (spec.prev ?? spec.next).createdAt + 7 * DAY;
  return expiry < spec.now + 5 * MINUTE || expiry > ceiling ? asRule(OUT_OF_RANGE) : ACCEPT;
}
