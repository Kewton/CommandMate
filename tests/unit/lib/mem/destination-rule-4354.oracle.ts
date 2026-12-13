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
 *   - K1 (S19): the whole database after a row is the image before it plus the effects named here —
 *     table, key, and the value of every column that moves (`effects-4354.ts`) — and the counter of
 *     changed rows moves by the effects plus the declared rewrites. A refusal names none but its
 *     contract's writes (the worktree's lifetime `lookupActor` records, PM's decision Q1; a
 *     hand-off's request and proposal); an acceptance names the item's row with its values. S19-1:
 *     every table of the file that opens a database holds it so (the reads too, with no effect), but
 *     the exclusion list's (Rule・Transition: no database; Suggest・Grant: `judgeSuggestions` is pure).
 *     A close by condition names the item's row, its end record and its notice (`closedByCondition`);
 *     a direct `closeMemItemByCondition` the item's row only. A row's own input written inside its
 *     window (the race's change, the roster's change, an update while the evaluation waits) is named
 *     as an effect, a row written twice by its last values and one rewrite. A statement that changes
 *     no row is outside K1's promise here (only update-fields keeps develop's count of statements);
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
import { bound, json, type Cell, type Effect } from './db-diff-4354';
import { closedByCondition, handoffEffects, instanceLifetimeAdded, itemAdded, itemChanged, itemClosedByCondition, worktreeLifetimeAdded } from './effects-4354';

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
/** The worktree of the tables, and the key the screen's add carries (shared with the test). */
export const WT = 'wt-4354-rule';
export const WT2 = 'wt-4354-rule-2';
export const SCREEN_KEY = 'k-4354';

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
  /** The stored JSON's `schema` (codex P2-5: compared on what is stored); null: no condition. */
  schema: number | null;
  /** The offset of an `at` as stored (`Z` is stored `+00:00`); null for any other type. */
  offset: string | null;
}

export const NO_CONDITION: StoredCondition = { type: null, expires: false, epochMs: null, schema: null, offset: null };
export const at = (epochMs: number, expires: boolean, offset = '+00:00'): StoredCondition => ({ type: 'at', expires, epochMs, schema: 1, offset });
const typed = (type: string): StoredCondition => ({ type, expires: false, epochMs: null, schema: 1, offset: null });
/** The offset an `expiresAt` input is stored with: `Z` → `+00:00`; {@link Y2099} carries `+09:00`. */
const offsetOfMs = (ms: number): string => (ms === Y2099_MS ? '+09:00' : '+00:00');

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
/**
 * Whether the worktree's lifetime is recorded before the add (PM's decision Q1, re-instruction 1b):
 * `lookupActor` records it at every write entrance that reaches the server (one row of
 * `mem_worktree_incarnations`) when there is none — a write the contract needs, refusal or not.
 */
export type Lifetime = 'none' | 'recorded' | 'old-db';
/** `old-db`: neither the worktree's lifetime nor the instance's incarnation (a store before v66's rows). */
export const LIFETIMES: readonly Lifetime[] = ['none', 'recorded', 'old-db'];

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
  lifetime: Lifetime;
}

export interface CreateOutcome {
  answer: Answer;
  /** The item the write stored, read again; null when nothing was stored. */
  stored: { kind: string; state: string; promoteTo: string | null; condition: StoredCondition } | null;
  /**
   * K1 (S19): the rows the row changes on the whole database, every column that moves with its value
   * (`db-diff-4354.ts`): a refusal names only its contract's writes (the worktree's lifetime
   * `lookupActor` records, PM's decision Q1; a hand-off's request and proposal), an acceptance the item.
   */
  effects: Effect[];
  /** The changes beyond the effects: a hand-off's request and proposal written again in the window. */
  rewrites: number;
}

/** Whether a creation's expiry lies in `[T0 + 5 min, T0 + 7 days]` (D1). */
function createExpiryInRange(expiry: Expiry): boolean {
  return expiry === '5m' || expiry === '7d';
}

function createExpiryMs(expiry: Expiry): number {
  return Date.parse(createExpiryInput(expiry) as string);
}

/** The stored JSON of a condition (`mem-close-when-4222.md` §2.2), `number` the issue's or the PR's. */
export function conditionJson(condition: StoredCondition, number?: number): Record<string, unknown> | null {
  switch (condition.type) {
    case null:
      return null;
    case 'at':
      return { schema: 1, type: 'at', epochMs: condition.epochMs, offset: condition.offset, ...(condition.expires ? { expires: true } : {}) };
    case 'issue':
      return { schema: 1, type: 'issue', ...ORIGIN, number: number ?? 7 };
    case 'pr':
      return { schema: 1, type: 'pr', ...ORIGIN, number: number ?? 8, state: 'merged' };
    case 'branch':
      // `branch:main?deleted`: the storage root, no tip (the mocked git has none), local.
      return { schema: 1, type: 'branch', repositoryId: bound('repo'), name: 'main', event: 'deleted', into: null, scope: 'local', tipAtCreate: '' };
    default:
      throw new Error(`conditionJson: ${condition.type}`);
  }
}

export function createOracle(input: TableRow): CreateOutcome {
  const row = input as CreateRow;
  // The screen and the hand-off carry no expiresAt: it is not read (D8).
  const expiry: Expiry = row.entrance === 'screen' || row.entrance === 'handoff' ? 'none' : row.expiry;
  // The lifetime is recorded by the first thing the server does for a write (`lookupActor`), whatever
  // the answer — for the hand-off by its request's creation, inside the row's window; the CLI sends
  // nothing it refuses itself.
  const reached = !(row.entrance === 'cli' && expiry !== 'none' && row.cond !== 'none');
  const lifetime: Effect[] = row.lifetime !== 'recorded' && reached ? [worktreeLifetimeAdded(WT, T0)] : [];
  const handoff = (proposal: Parameters<typeof handoffEffects>[0]['proposal'], outcome?: Parameters<typeof handoffEffects>[0]['outcome']) =>
    handoffEffects({ worktreeId: WT, instanceId: 'claude', at: T0, proposal, outcome });
  const payload = (): Record<string, unknown> => {
    const closeWhen = condInput(row.cond, T0);
    return { kind: row.kind, text: ORIGINAL_TEXT, ...(closeWhen !== null ? { closeWhen } : {}), ...(row.dest === 'none' ? {} : { promoteTo: row.dest }) };
  };
  const proposalOf = () => ({ op: 'add' as const, itemId: null, kind: row.kind, baseVersion: null, payload: payload() });
  const fail = (refused: Refusal, proposalRefused = false): CreateOutcome => {
    if (row.entrance !== 'handoff') return { answer: answerOf(row.entrance, refused, proposalRefused), stored: null, effects: lifetime, rewrites: 0 };
    const run = proposalRefused ? handoff(null) : handoff(proposalOf(), { state: refused.exit === 55 || refused.exit === 51 ? 'conflict' : 'failed', reason: refused.code });
    return { answer: answerOf(row.entrance, refused, proposalRefused), stored: null, effects: [...lifetime, ...run.effects], rewrites: run.rewrites };
  };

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
    if (expiry !== 'none') condition = at(createExpiryMs(expiry), true, offsetOfMs(createExpiryMs(expiry)));
    if (row.dest === 'none') {
      if (expiry === 'none') return fail(DESTINATION_REQUIRED);
      if (!createExpiryInRange(expiry)) return fail(OUT_OF_RANGE);
    }
  }
  const promoteTo = row.dest === 'none' ? null : 'issue:#3';
  const item = itemAdded({
    worktreeId: WT,
    kind: row.kind,
    text: ORIGINAL_TEXT,
    closeWhen: conditionJson(condition),
    promoteTo,
    by: row.entrance === 'screen' ? 'human' : 'agent',
    instanceId: 'claude',
    cliToolId: 'claude',
    // The screen's add carries its key; a hand-off's is its proposal's revision (`decide.ts`).
    key: row.entrance === 'screen' ? SCREEN_KEY : row.entrance === 'handoff' ? bound('proposal', 'handoff:', ':1') : null,
    at: T0,
  });
  // A store before v66's rows: the instance's incarnation is made by the accepted write's settle.
  const incarnation = row.lifetime === 'old-db' ? [instanceLifetimeAdded(WT, 'claude', 'claude', T0)] : [];
  const run = row.entrance === 'handoff' ? handoff(proposalOf(), { state: 'applied', itemId: bound('item'), version: 1 }) : { effects: [], rewrites: 0 };
  return {
    answer: answerOf(row.entrance, null),
    stored: { kind: row.kind, state: 'open', promoteTo, condition },
    effects: [...lifetime, ...incarnation, item, ...run.effects],
    rewrites: run.rewrites,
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
  /** K1 (S19): the rows the row changes, with their values; a refusal names none but a hand-off's records. */
  effects: Effect[];
  rewrites: number;
}

export const ORIGINAL_TEXT = '元の本文';

/**
 * #4354 PR1c STOP 1 ② (a person's answer, 12-05): `closeWhen` given to a decision with neither a
 * destination nor a marked expiry (`legacy`, `legacy-at`) is judged on the values after the update
 * (§3.1, D2): `destination_required` — here and in PR1b's table (`update-fields-4354.oracle.ts`).
 */
export const STOP1_2_ANSWER = 'legacy × closeWhen: destination_required';

/** The update's expectation. */
export function updateOracle(input: TableRow): UpdateOutcome {
  const row = input as UpdateRow;
  const shape = prevShape(row.prev);
  const reads = (touch: Touch): boolean =>
    row.entrance === 'screen' ? touch === 'text' || touch.startsWith('closeWhen:') : true;
  const unchanged = { promoteTo: shape.promoteTo, condition: shape.condition, text: ORIGINAL_TEXT, quote: null, versionDelta: 0, unchanged: true };
  const body = touchBody(row.touch);
  const proposal = { op: 'update' as const, itemId: bound('item'), kind: 'decision', baseVersion: 1, payload: body };
  const handoff = (outcome: Parameters<typeof handoffEffects>[0]['outcome']) =>
    row.entrance === 'handoff' ? handoffEffects({ worktreeId: WT, instanceId: 'claude', at: T1, proposal, outcome }) : { effects: [], rewrites: 0 };
  const fail = (refused: Refusal): UpdateOutcome => {
    const run = handoff({ state: refused.exit === 55 || refused.exit === 51 ? 'conflict' : 'failed', reason: refused.code });
    return { answer: answerOf(row.entrance, refused), stored: unchanged, effects: run.effects, rewrites: run.rewrites };
  };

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
  const written: Record<string, Cell> = {};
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
      condition = at(expiry, true, offsetOfMs(expiry));
    }
    if (promoteTo === null) {
      if (!condition.expires) return fail(DESTINATION_REQUIRED);
      // D1 (N1): from now + 5 minutes to the creation + 7 days.
      if (expiry !== null && (expiry < T1 + 5 * MINUTE || expiry > T0 + 7 * DAY)) return fail(OUT_OF_RANGE);
    }
  }
  if (text !== ORIGINAL_TEXT) written.text = text;
  if (quote !== null) {
    written.quote = quote;
    written.quote_at = Date.parse(QUOTE_AT);
  }
  if (promoteTo !== shape.promoteTo) written.promote_to = promoteTo;
  if (condition !== shape.condition) {
    const value = conditionJson(condition, 9);
    written.close_when = value === null ? null : json(value);
  }
  // A person writes the screen's update and an approved proposal's (D6); the CLI and the API the agent.
  const by = row.entrance === 'screen' || row.entrance === 'handoff' ? 'human' : 'agent';
  const run = handoff({ state: 'applied', itemId: bound('item'), version: 2 });
  return {
    answer: answerOf(row.entrance, null),
    stored: { promoteTo, condition, text, quote, versionDelta: 1, unchanged: false },
    effects: [itemChanged({ values: written, version: 2, by, instanceId: 'claude', at: T1 }), ...run.effects],
    rewrites: run.rewrites,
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
  /**
   * K1 (S19-1): the row's own change made during the await (version kept) is its input, named here;
   * the update taken writes its fields over it (the row written twice: one rewrite).
   */
  effects: Effect[];
  rewrites: number;
}

export function raceOracle(input: TableRow): RaceOutcome {
  const taken = (values: Record<string, Cell>) => itemChanged({ values, version: 2, by: 'agent', instanceId: 'claude', at: T1 });
  switch (input.case as RaceCase) {
    case 'untouched':
      return { status: 201, code: null, reason: null, versionDelta: 1, effects: [taken({ close_when: json(conditionJson(at(T1 + 5 * MINUTE, true))) })], rewrites: 0 };
    case 'mark-removed':
      return {
        status: 400,
        code: 'invalid_close_when',
        reason: 'expiry_not_allowed',
        versionDelta: 0,
        effects: [{ table: 'mem_items', op: 'changed', key: { id: bound('item') }, values: { close_when: json(conditionJson(at(GRANT_EXPIRY, false))) } }],
        rewrites: 0,
      };
    case 'destination-added':
      return {
        status: 201,
        code: null,
        reason: null,
        versionDelta: 1,
        effects: [taken({ promote_to: 'issue:#3', close_when: json(conditionJson(typed('issue'), 9)) })],
        rewrites: 1,
      };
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
  /** The close record's `outcome` (codex P2-5: `time-passed` is `unknown`), or null. */
  recordOutcome: string | null;
  /**
   * The write's evaluation shows the decision as met and not reflected (claude P3-5): `check` / `list`
   * only (null for the reads). A destination keeps a met decision open as `unreflected`; a grant closes.
   */
  unreflected: boolean | null;
  /** K1 (S19-1): a close names the item's row, its end record and its notice; anything else, none. */
  effects: Effect[];
}

/** The evaluation's clock of the expiry tables: an hour after {@link EXPIRE_AT}. */
export const EXPIRE_CLOCK = EXPIRE_AT + HOUR;

/** A close by the write's evaluation of `mem check` / `mem list` (no instance given) at `at`. */
export function evaluationClose(trigger: 'check' | 'list', condition: Record<string, unknown>, epochMs: number, at: number): Effect[] {
  return closedByCondition({
    evaluatedVersion: 1,
    condition,
    type: 'at',
    // `mem-close-when-4222.md` §3.2: `{ source, observedAt, facts }`, the facts of §1's table (an `at`: its time).
    observation: { source: 'at', observedAt: new Date(at).toISOString(), facts: { epochMs } },
    endReason: 'time-passed',
    outcome: 'unknown',
    trigger,
    triggeredBy: { worktreeId: WT, instanceId: null },
    owner: { worktreeId: WT, instanceId: 'claude', cliToolId: 'claude' },
    itemCreatedAt: T0,
    at,
  });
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
    recordOutcome: closes ? 'unknown' : null,
    unreflected: writes ? evaluable && !closes && (row.state === 'open' || row.state === 'recorded') : null,
    effects: closes
      ? evaluationClose(
          row.entrance as 'check' | 'list',
          { schema: 1, type: 'at', epochMs: EXPIRE_AT, offset: '+00:00', ...(row.mark === 'marked' ? { expires: true } : {}) },
          EXPIRE_AT,
          EXPIRE_CLOCK
        )
      : [],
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
  /** K1 (S19-1): called straight, the close writes the item's row only (no record, no notice). */
  effects: Effect[];
}

export function directOracle(input: TableRow): DirectOutcome {
  const closed = input.case === 'grant';
  return {
    closed,
    state: closed ? 'closed' : input.case === 'recorded-grant' ? 'recorded' : 'open',
    closeReason: closed ? 'condition' : null,
    effects: closed ? [itemClosedByCondition(2, EXPIRE_CLOCK)] : [],
  };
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

// ---------------------------------------------------------------------------
// 8. The rows of the first review (re-instruction 1: codex P1-1・P1-2・P2-1〜P2-4・P2-8・P2-9・P2-11,
//    claude P2-2・P3)
// ---------------------------------------------------------------------------

/**
 * A key's retry (codex P1-1 = claude P2-3): the key's match decides first, the rule judges only a
 * new row (design §3.1, the key of `mem-store-4221.md` §5.4). Through the API, at T0 + 1 s:
 *
 * - `grant-replay`: a grant made at T0 with `expiresAt = T0 + 5 min` and a key, sent again with the
 *   same body (the same absolute expiry, now less than 5 minutes ahead) → the first item, `replayed`;
 * - `legacy-replay`: a decision without a destination stored before PR1c with a key (direct INSERT,
 *   its fingerprint the one that request has), the same body sent again → `replayed` (I6);
 * - `conflict`: the key of the grant with another text and the same expiry → `duplicate_key` (409,
 *   exit 54) as before, not the rule's refusal;
 * - `new-refused`: a new key, no destination, no expiry → `destination_required`, nothing written.
 */
export type ReplayCase = 'grant-replay' | 'legacy-replay' | 'conflict' | 'conflict-expiry' | 'new-refused';
/**
 * `conflict-expiry` (S19-1, r4 P2-2): the key of the grant with the same text and another expiry in the
 * range (T0 + 1 h) → `duplicate_key` (409, exit 54), nothing written: the request's fingerprint holds
 * the expiry (changelog: "the same request's content, its expiry included").
 */
export const REPLAY_CASES: readonly ReplayCase[] = ['grant-replay', 'legacy-replay', 'conflict', 'conflict-expiry', 'new-refused'];

export interface ReplayOutcome {
  status: number;
  code: string | null;
  field: string | null;
  replayed: boolean | null;
  /** The answer's item is the stored one. */
  sameId: boolean;
  /** The stored item's row, every column, as before the retry. */
  rowUnchanged: boolean;
  /** K1 (S19): the rows the retry changes — none, whether it answers the first item or refuses. */
  effects: Effect[];
}

export function replayOracle(input: TableRow): ReplayOutcome {
  switch (input.case as ReplayCase) {
    case 'grant-replay':
    case 'legacy-replay':
      return { status: 200, code: null, field: null, replayed: true, sameId: true, rowUnchanged: true, effects: [] };
    case 'conflict':
    case 'conflict-expiry':
      return { status: 409, code: 'duplicate_key', field: null, replayed: null, sameId: false, rowUnchanged: true, effects: [] };
    case 'new-refused':
      return { status: 400, code: 'destination_required', field: 'promoteTo', replayed: null, sameId: false, rowUnchanged: true, effects: [] };
  }
}

/**
 * `closeMemItemByCondition` called straight on a grant (codex P1-2): the store asks the time itself.
 * The grant's expiry is {@link EXPIRE_AT}; the store's clock an hour after, at it, or a day before.
 */
export type DirectTiming = 'after' | 'exact' | 'before';
export const DIRECT_TIMINGS: readonly DirectTiming[] = ['after', 'exact', 'before'];

export interface DirectTimingOutcome {
  closed: boolean;
  state: string;
  /** Every column of the row as before. */
  unchanged: boolean;
  /** K1 (S19-1): the item's row closed at the store's clock, or nothing. */
  effects: Effect[];
}

export function directTimingOracle(input: TableRow): DirectTimingOutcome {
  // `decideAt`'s reading: the time has come when now >= epochMs.
  if (input.timing === 'before') return { closed: false, state: 'open', unchanged: true, effects: [] };
  return { closed: true, state: 'closed', unchanged: false, effects: [itemClosedByCondition(2, input.timing === 'exact' ? EXPIRE_AT : EXPIRE_CLOCK)] };
}

/**
 * One condition per item, judged before the condition's syntax (codex P2-1, claude P3-2・P3-3): the
 * API's add and update with `expiresAt` and `closeWhen`. On add a `null` of an optional field is "not
 * given" (as `expiresAt: null`); on update a `null` is given (PR1b's reading), so it makes a pair.
 */
export type PairCase =
  | 'add:expiresAt'
  | 'add:expiresAt+closeWhen-null'
  | 'add:expiresAt+bogus'
  | 'update:expiresAt'
  | 'update:expiresAt+bogus'
  | 'update:expiresAt+closeWhen-null';
export const PAIR_CASES: readonly PairCase[] = [
  'add:expiresAt',
  'add:expiresAt+closeWhen-null',
  'add:expiresAt+bogus',
  'update:expiresAt',
  'update:expiresAt+bogus',
  'update:expiresAt+closeWhen-null',
];

export interface PairOutcome {
  status: number;
  code: string | null;
  field: string | null;
  /** The item was stored (add) or changed (update). */
  written: boolean;
  /**
   * K1 (S19): an add reaches `lookupActor` in a world with no lifetime yet (its record, refused or
   * not), and a taken one stores the grant; an update (the grant made by the fixture) changes it.
   */
  effects: Effect[];
}

export function pairOracle(input: TableRow): PairOutcome {
  const name = input.case as PairCase;
  const add = name.startsWith('add:');
  const lifetime = add ? [worktreeLifetimeAdded(WT, T0)] : [];
  switch (name) {
    case 'add:expiresAt':
    case 'add:expiresAt+closeWhen-null':
      return {
        status: 201,
        code: null,
        field: null,
        written: true,
        effects: [
          ...lifetime,
          itemAdded({
            worktreeId: WT,
            kind: 'decision',
            text: ORIGINAL_TEXT,
            closeWhen: conditionJson(at(T0 + HOUR, true)),
            promoteTo: null,
            by: 'agent',
            instanceId: 'claude',
            cliToolId: 'claude',
            key: null,
            at: T0,
          }),
        ],
      };
    case 'update:expiresAt':
      return {
        status: 201,
        code: null,
        field: null,
        written: true,
        effects: [itemChanged({ values: { close_when: json(conditionJson(at(T1 + HOUR, true))) }, version: 2, by: 'agent', instanceId: 'claude', at: T1 })],
      };
    default:
      return { status: 400, code: 'invalid_request', field: 'expiresAt', written: false, effects: lifetime };
  }
}

/**
 * The count, the evaluation and a direct close read a stored expiry the same way (codex P2-2・r2
 * P2-6, claude r2 P2): an open decision without a destination, a marked `at` stored as raw JSON, the
 * clock an hour after {@link EXPIRE_AT}. Only `epochMs` a finite JSON number with `schema` the integer
 * 1 is an expiry: `false`, a string, `-1e999` (read as -Infinity) and `schema: true` are not.
 * `count`: `countOpenItems(decision)`; `check`: the write's evaluation; `direct`:
 * `closeMemItemByCondition` with the stored version and condition.
 */
export type EpochEntrance = 'count' | 'check' | 'direct';
export type EpochValue = 'number' | 'false' | 'string' | 'neg-inf' | 'schema-true' | 'int64-min' | 'int64-max' | 'schema-1.0';
export const EPOCH_ENTRANCES: readonly EpochEntrance[] = ['count', 'check', 'direct'];
/**
 * S19 §4 (r3 codex P2-3): `int64-min` (-9223372036854775808, past: an expiry that has come — the count
 * must not overflow on it), `int64-max` (9223372036854775807, ahead: not come), `schema-1.0` (the JSON
 * number 1 written `1.0`: read as 1, as `JSON.parse` reads it — the same as `number`).
 */
export const EPOCH_VALUES: readonly EpochValue[] = ['number', 'false', 'string', 'neg-inf', 'schema-true', 'int64-min', 'int64-max', 'schema-1.0'];

export interface EpochOutcome {
  count: number | null;
  state: string;
  /** K1 (S19-1): the count writes nothing; the evaluation's close names its three rows, the direct close the item's. */
  effects: Effect[];
}

/** The stored `epochMs` text of each value (raw JSON) and the number `JSON.parse` reads from it. */
export const EPOCH_TEXT: Readonly<Record<EpochValue, string>> = {
  number: String(EXPIRE_AT),
  false: 'false',
  string: '"soon"',
  'neg-inf': '-1e999',
  'schema-true': String(EXPIRE_AT),
  'int64-min': '-9223372036854775808',
  'int64-max': '9223372036854775807',
  'schema-1.0': String(EXPIRE_AT),
};
export const epochSchemaText = (epoch: EpochValue): string => (epoch === 'schema-true' ? 'true' : epoch === 'schema-1.0' ? '1.0' : '1');

export function epochOracle(input: TableRow): EpochOutcome {
  const epoch = input.epoch as EpochValue;
  // A finite number at or before the clock under the schema number 1 is an expiry that has come.
  const expired = epoch === 'number' || epoch === 'int64-min' || epoch === 'schema-1.0';
  if (input.entrance === 'count') return { count: expired ? 0 : 1, state: 'open', effects: [] };
  if (!expired) return { count: null, state: 'open', effects: [] };
  const epochMs = JSON.parse(EPOCH_TEXT[epoch]) as number;
  const effects =
    input.entrance === 'check'
      ? evaluationClose('check', { schema: 1, type: 'at', expires: true, epochMs, offset: '+00:00' }, epochMs, EXPIRE_CLOCK)
      : [itemClosedByCondition(2, EXPIRE_CLOCK)];
  return { count: null, state: 'closed', effects };
}

/**
 * The brief's read of the mem (`readMemSource`) never closes (codex P2-3, design §0・§3.2・§6): an open
 * grant past its expiry is shown `expired`, its row, version, close record and notices as they were,
 * and the whole database unwritten; a grant before its expiry is not `expired`.
 */
export type BriefCase = 'grant-expired' | 'grant-fresh';
export const BRIEF_CASES: readonly BriefCase[] = ['grant-expired', 'grant-fresh'];

export interface BriefOutcome {
  expired: boolean;
  state: string;
  /** K1 (S19): the rows the read changes on the whole database — none. */
  effects: Effect[];
}

export function briefOracle(input: TableRow): BriefOutcome {
  return { expired: input.case === 'grant-expired', state: 'open', effects: [] };
}

/**
 * I6 on the other ways (codex P2-4 = claude P2-4): a decision stored before PR1c without a destination
 * (direct INSERT: no condition, or an unmarked `at` past) is listed with its id and version, its
 * author's close withdraws it, and a person's purge 25 hours after deletes it.
 */
export type LegacyShape = 'legacy' | 'legacy-at';
export type LegacyOp = 'list' | 'close' | 'purge';
export const LEGACY_SHAPES: readonly LegacyShape[] = ['legacy', 'legacy-at'];
export const LEGACY_OPS: readonly LegacyOp[] = ['list', 'close', 'purge'];

export interface LegacyOutcome {
  /** `list`: the item listed with its stored version; null for the others. */
  listed: boolean | null;
  /** The state after, or null when the row is gone. */
  state: string | null;
  closeReason: string | null;
  gone: boolean;
  /**
   * K1 (S19-1): the list writes nothing (a decision without a destination is never closed by its
   * condition); the author's close writes the item's row (`withdrawn`, by the agent claude at T1); the
   * purge, in the same window after the close, removes it (its close written first: one rewrite).
   */
  effects: Effect[];
  rewrites: number;
}

export function legacyOracle(input: TableRow): LegacyOutcome {
  switch (input.op as LegacyOp) {
    case 'list':
      return { listed: true, state: 'open', closeReason: null, gone: false, effects: [], rewrites: 0 };
    case 'close':
      return {
        listed: null,
        state: 'closed',
        closeReason: 'withdrawn',
        gone: false,
        effects: [
          {
            table: 'mem_items',
            op: 'changed',
            key: { id: bound('item') },
            values: { state: 'closed', closed_at: T1, close_reason: 'withdrawn', close_note: null, updated_at: T1, version: 2, updated_by: 'agent', updated_by_instance: 'claude' },
          },
        ],
        rewrites: 0,
      };
    case 'purge':
      return { listed: null, state: null, closeReason: null, gone: true, effects: [{ table: 'mem_items', op: 'removed', key: { id: bound('item') } }], rewrites: 1 };
  }
}

/**
 * Design §5's first row, pure (codex P2-8, claude P3-6): `memTransition(kind, state, 'expire', facts)`
 * leads `open → closed` (`condition`) for a decision without a destination with a marked expiry only.
 */
export type TransitionKind = 'decision' | 'next' | 'waiting' | 'external' | 'note' | 'now';
export type TransitionState = 'open' | 'recorded' | 'promoted' | 'closed';
export const TRANSITION_KINDS: readonly TransitionKind[] = ['decision', 'next', 'waiting', 'external', 'note', 'now'];
export const TRANSITION_STATES: readonly TransitionState[] = ['open', 'recorded', 'promoted', 'closed'];
export const TRANSITION_DESTS: readonly ExpireDest[] = ['none', 'issue:#3'];

export interface TransitionOutcome {
  ok: boolean;
  next: string | null;
  reason: string | null;
}

export function transitionOracle(input: TableRow): TransitionOutcome {
  const grant = input.kind === 'decision' && input.state === 'open' && input.dest === 'none' && input.mark === 'marked';
  return grant ? { ok: true, next: 'closed', reason: 'condition' } : { ok: false, next: null, reason: null };
}

/**
 * An `expiresAt` given to a `next` (`open`, `manual`) through the API's update (codex P2-8): refused
 * (`invalid_request`, `field: expiresAt`), nothing written; its text is taken (the control).
 */
export type NextTouch = 'text' | 'expiresAt';
export const NEXT_TOUCHES: readonly NextTouch[] = ['text', 'expiresAt'];

export interface NextOutcome {
  status: number;
  code: string | null;
  field: string | null;
  unchanged: boolean;
  /** K1 (S19): the text taken changes the next (made at T0, updated an hour after); the refusal nothing. */
  effects: Effect[];
}

export function nextOracle(input: TableRow): NextOutcome {
  return input.touch === 'text'
    ? {
        status: 201,
        code: null,
        field: null,
        unchanged: false,
        effects: [itemChanged({ values: { text: NEXT_NEW_TEXT }, version: 2, by: 'agent', instanceId: 'claude', at: T0 + HOUR })],
      }
    : { status: 400, code: 'invalid_request', field: 'expiresAt', unchanged: true, effects: [] };
}

/** The text a next's update gives (shared with the test). */
export const NEXT_NEW_TEXT = 'a new text';

/**
 * A real update between the evaluation's read and its close (codex P2-9): an expired grant read at
 * version v by `mem check`; while the evaluation waits on another item's query, its author extends the
 * expiry (`mem update --expires-at`, v + 1). The evaluation then closes nothing of it: `open`, v + 1,
 * the new expiry, no close record, no notice. `untouched`: the same evaluation closes it.
 */
export type EvalRaceCase = 'untouched' | 'extended' | 'text-edited';
/**
 * `text-edited` (codex r2 P2-5 = claude r2 P3-5): the author changes the text only (v + 1), the
 * expiry as it was and past: the evaluation's read of v closes nothing — `open`, v + 1, the same
 * expiry, no close record, no notice.
 */
export const EVAL_RACE_CASES: readonly EvalRaceCase[] = ['untouched', 'extended', 'text-edited'];
/** The extended expiry: a day after the clock (within the creation + 7 days). */
export const EXTENDED_AT = EXPIRE_AT + HOUR + DAY;

export interface EvalRaceOutcome {
  state: string;
  versionDelta: number;
  epochMs: number | null;
  records: number;
  notices: number;
  /** K1 (S19-1): the author's update during the wait (the row's input, named), or the evaluation's close. */
  effects: Effect[];
}

/** The text the author writes while the evaluation waits (`text-edited`). */
export const EVAL_RACE_TEXT = 'edited while the evaluation waited';

export function evalRaceOracle(input: TableRow): EvalRaceOutcome {
  const updated = (values: Record<string, Cell>) => [itemChanged({ values, version: 2, by: 'agent', instanceId: 'claude', at: EXPIRE_CLOCK })];
  if (input.case === 'extended') {
    return { state: 'open', versionDelta: 1, epochMs: EXTENDED_AT, records: 0, notices: 0, effects: updated({ close_when: json(conditionJson(at(EXTENDED_AT, true))) }) };
  }
  if (input.case === 'text-edited') return { state: 'open', versionDelta: 1, epochMs: EXPIRE_AT, records: 0, notices: 0, effects: updated({ text: EVAL_RACE_TEXT }) };
  return {
    state: 'closed',
    versionDelta: 1,
    epochMs: EXPIRE_AT,
    records: 1,
    notices: 1,
    effects: evaluationClose('check', conditionJson(at(EXPIRE_AT, true)) as Record<string, unknown>, EXPIRE_AT, EXPIRE_CLOCK),
  };
}

/**
 * The store's read of the row it judges is inside its transaction (codex P2-9): the last read of the
 * item's row during the update ran with the transaction open, refused or not.
 */
export type TxnCase = 'refused' | 'accepted';
export const TXN_CASES: readonly TxnCase[] = ['refused', 'accepted'];

export interface TxnOutcome {
  status: number;
  lastReadInTransaction: boolean;
  /** K1 (S19-1): the refusal (a condition on a grant: destination_required) none; the expiry taken, the item's row. */
  effects: Effect[];
}

export function txnOracle(input: TableRow): TxnOutcome {
  if (input.case === 'refused') return { status: 400, lastReadInTransaction: true, effects: [] };
  return {
    status: 201,
    lastReadInTransaction: true,
    effects: [itemChanged({ values: { close_when: json(conditionJson(at(T1 + HOUR, true))) }, version: 2, by: 'agent', instanceId: 'claude', at: T1 })],
  };
}

/**
 * Whose prompt `decision_grant_expired` is (codex P2-11) and where (claude P2-2): one's own `open` grant
 * past its expiry, in the full list only (`mem check --suggest`); not quiet's line (it keeps its six
 * codes and its 280 bytes), not another instance's (another incarnation), not `recorded`, not `closed`.
 */
export type GrantCase = 'own-open' | 'other-caller' | 'recorded' | 'closed';
export type SuggestMode = 'full' | 'quiet';
export const GRANT_CASES: readonly GrantCase[] = ['own-open', 'other-caller', 'recorded', 'closed'];
export const SUGGEST_MODES: readonly SuggestMode[] = ['full', 'quiet'];

export interface GrantOutcome {
  grantExpired: boolean;
}

export function grantOracle(input: TableRow): GrantOutcome {
  return { grantExpired: input.case === 'own-open' && input.mode === 'full' };
}

// ---------------------------------------------------------------------------
// 9. The rows of the second review (re-instruction 2)
// ---------------------------------------------------------------------------

/**
 * The row the rule judges is the one its transaction reads (codex r2 P2-5): when the store is entered
 * (its transaction made) the grant's mark is taken away straight in the database (version kept); the
 * update giving it a new expiry is then refused as for a decision without one (`expiry_not_allowed`),
 * nothing written. `untouched`: the same update is taken.
 */
export type EntryCase = 'untouched' | 'mark-removed-at-entry';
export const ENTRY_CASES: readonly EntryCase[] = ['untouched', 'mark-removed-at-entry'];

export interface EntryOutcome {
  status: number;
  code: string | null;
  reason: string | null;
  /**
   * K1 (S19): the update taken writes the new expiry; the refused one nothing — the one change is the
   * row's own input, the mark taken away at the store's entry (version kept).
   */
  effects: Effect[];
}

export function entryOracle(input: TableRow): EntryOutcome {
  return input.case === 'untouched'
    ? {
        status: 201,
        code: null,
        reason: null,
        effects: [itemChanged({ values: { close_when: json(conditionJson(at(T1 + HOUR, true))) }, version: 2, by: 'agent', instanceId: 'claude', at: T1 })],
      }
    : {
        status: 400,
        code: 'invalid_close_when',
        reason: 'expiry_not_allowed',
        effects: [{ table: 'mem_items', op: 'changed', key: { id: bound('item') }, values: { close_when: json(conditionJson(at(GRANT_EXPIRY, false))) } }],
      };
}

/**
 * A key's retry by a derived primary that left the roster while the retry waited (claude r2 P3-6): the
 * store asks the roster again before the key (`instance_not_found`, `incarnation_changed`), as before
 * PR1c; `kept`: the same retry answers the first item (`replayed`).
 */
export type RosterCase = 'kept' | 'left-roster';
export const ROSTER_CASES: readonly RosterCase[] = ['kept', 'left-roster'];

export interface RosterOutcome {
  status: number;
  code: string | null;
  reason: string | null;
  replayed: boolean | null;
  added: number;
  /**
   * K1 (S19-1): the retry writes nothing, answered or refused; the change of WT2's agents while it waits
   * is the row's input, named (`worktrees.selected_agents`).
   */
  effects: Effect[];
}

/** WT2's agents after the change of `left-roster`: claude is no longer its derived primary. */
export const ROSTER_LEFT_AGENTS = JSON.stringify(['codex', 'gemini']);

export function rosterOracle(input: TableRow): RosterOutcome {
  return input.case === 'kept'
    ? { status: 200, code: null, reason: null, replayed: true, added: 0, effects: [] }
    : {
        status: 404,
        code: 'instance_not_found',
        reason: 'incarnation_changed',
        replayed: null,
        added: 0,
        effects: [{ table: 'worktrees', op: 'changed', key: { id: WT2 }, values: { selected_agents: ROSTER_LEFT_AGENTS } }],
      };
}

/**
 * A `worktree:<id>` condition names another worktree with no lifetime (re-instruction 2, claude r2
 * P3-1): the condition's binding records that worktree's lifetime before the store answers — an
 * existing write of the entrance, named in the contract (as Q1). With a stale `ifVersion` the update
 * is refused (`version_conflict`) and nothing else is written; with the current one it is taken.
 */
export type OtherWorktreeCase = 'fresh-version' | 'stale-version';
export const OTHER_WORKTREE_CASES: readonly OtherWorktreeCase[] = ['fresh-version', 'stale-version'];

export interface OtherWorktreeOutcome {
  status: number;
  code: string | null;
  /** The other worktree has its lifetime after the call. */
  otherLifetime: boolean;
  /**
   * K1 (S19): the binding records WT2's lifetime (an existing write of the entrance, as Q1), refused or
   * not; the update taken stores the condition naming it (`wt2Inc`: its incarnation as its row holds it).
   */
  effects: Effect[];
}

export function otherWorktreeOracle(input: TableRow): OtherWorktreeOutcome {
  const lifetime = worktreeLifetimeAdded(WT2, T1);
  return input.case === 'fresh-version'
    ? {
        status: 201,
        code: null,
        otherLifetime: true,
        effects: [
          lifetime,
          itemChanged({
            values: { close_when: json({ schema: 1, type: 'worktree', worktreeId: WT2, worktreeIncarnation: bound('wt2Inc') }) },
            version: 2,
            by: 'agent',
            instanceId: 'claude',
            at: T1,
          }),
        ],
      }
    : { status: 409, code: 'version_conflict', otherLifetime: true, effects: [lifetime] };
}
