/**
 * The reference reading of "`mem update` takes the destination and the quote" (Issue #4354 PR1b,
 * design `docs/design/mem-approval-4354.md` §3.1 (the update rows), §4.4, §7 PR1b).
 *
 * It does not import src/: every expectation is written out from the row alone, as the design
 * and the brief of PR1b state them —
 *
 *   - `mem update` (CLI) and `PATCH /api/worktrees/:id/mem/items/:itemId` (API, `memUpdateItem`)
 *     take `promoteTo`, `quote` and `quoteAt`, checked by the same functions as the creation
 *     (`validatePromoteTo` — a `path:` goes through `checkPromoteToPath` —, `validateQuote`,
 *     `validateQuoteAt`), in the order text → the quote pair → evidence → promoteTo → closeWhen (D2).
 *     What is stored is the checked value: the normalized path, the quote trimmed with LF, the time
 *     as epoch;
 *   - a destination taken away (`promoteTo: ''` or `null`) is refused from the input alone:
 *     400 `invalid_promote_to`, `reason: destination_removal`, exit 2, whatever the row holds (D3・K1);
 *   - `quote` and `quoteAt` go together: one of them alone is `invalid_request` naming the missing
 *     one (K3); only `undefined` is "not given": a `null` is given and refused by its own check
 *     (`quote: null` → `invalid_request` field quote, `quoteAt: null` → `invalid_quote_at`); a
 *     `quoteAt` in the future is `invalid_quote_at`; a quote that looks like a secret is
 *     `secret_like` with its rule, as the creation answers;
 *   - **the three new fields are a decision's only** (design §4.4 "`open` の decision だけ"; the
 *     re-instruction 1 corrects the brief's D4): any other kind (`now` included) given one of them
 *     is `invalid_request` naming the first new field given (quote → quoteAt → promoteTo); its
 *     existing fields (text, closeWhen, evidence) are taken as before;
 *   - the fields are judged before the store; the store then refuses in its order
 *     `not_owner` → `state_forbids` (anything but an `open` item) → `version_conflict` (D5・K6);
 *   - an accepted write answers 201 (the write's answer, as `mem add` and `mem close` do);
 *   - a refusal leaves the whole database as it was (K1, S19: no effect, not even a write rolled
 *     back); an accepted update writes the checked values in one write of the item's row and raises
 *     the version by one (D6・K1・K6): its effect names every column that moves and its value (a
 *     `now`'s slot and its version ledger, `last_version` + 1, with it). The one exception is
 *     inherited: when a field left behind is withheld under the current rules, `settleCheckedVersion`
 *     writes the checked version back once more in the same transaction (one declared rewrite);
 *   - `statementRuns` (S19-1, r4 P2-3; PM's exception to S19 §2-3 "remove `writes: number`"): develop's
 *     expectation kept as it was — the runs of an UPDATE / INSERT / DELETE / REPLACE statement of
 *     `mem_items` or `session_notes` by the entrance (the hand-off: its approval), whatever rows they
 *     changed: a refusal runs none (not even one that changes no row), an acceptance one, a withheld
 *     field kept two (the write back). It goes with K1's comparison (`expectDbAfter`), never instead of
 *     it: K1 holds the rows, this the statements that changed none;
 *   - the screen's update (`memWriteFromScreen`, a person) and the hand-off's update (a proposal a
 *     person approves) do not carry the new fields: they are not read, the rest of the update is
 *     written as before and the stored destination and quote stay; the screen refuses a `now`
 *     (`invalid_request`, field `kind`), and a person passes the author check.
 *
 * The writers the table reaches (`/updateMemItem\(/` under src): `src/lib/db/mem-db.ts`
 * (`updateMemItem`, the store) and `src/lib/mem/service.ts` (`memUpdateItem` — CLI and API — and
 * `memWriteFromScreen` — the screen and the hand-off —).
 */

import type { TableRow } from '@tests/helpers/table-test';
import { bound, json, type Cell, type Effect } from './db-diff-4354';
import { handoffEffects, itemChanged, RULES_VERSION } from './effects-4354';

/** The worktree of the tables and the clock every entrance reads (`Date.now`, fixed by the test). */
export const WT = 'wt-4354-update';
export const CLOCK = Date.parse('2031-01-01T00:00:00.000Z');

export type Entrance = 'api' | 'cli' | 'screen';
export type Change =
  | 'text'
  | 'closeWhen'
  | 'evidence'
  | 'promoteTo:issue:#7'
  | 'promoteTo:path:docs/ok.md'
  | 'promoteTo:path:docs/./ok.md'
  | 'promoteTo:path:CLAUDE.md'
  | 'promoteTo:path:docs/x.txt'
  | 'promoteTo:path:.git/x.md'
  | "promoteTo:''"
  | 'promoteTo:null'
  | 'quote+quoteAt'
  | 'quote-normalized'
  | 'quote-secret'
  | 'quote-only'
  | 'quoteAt-only'
  | 'quoteAt-future'
  | 'quote+quoteAt:null'
  | 'quote:null+quoteAt:null';
export type State = 'open' | 'recorded' | 'promoted' | 'closed';
export type Dest = 'none' | 'issue:#3' | 'issue:#3+quote';
export type Kind = 'decision' | 'next' | 'now';
export type Actor = 'author' | 'stale-version' | 'other-instance';

export const ENTRANCES: readonly Entrance[] = ['api', 'cli', 'screen'];
export const CHANGES: readonly Change[] = [
  'text',
  'closeWhen',
  'evidence',
  'promoteTo:issue:#7',
  'promoteTo:path:docs/ok.md',
  'promoteTo:path:docs/./ok.md',
  'promoteTo:path:CLAUDE.md',
  'promoteTo:path:docs/x.txt',
  'promoteTo:path:.git/x.md',
  "promoteTo:''",
  'promoteTo:null',
  'quote+quoteAt',
  'quote-normalized',
  'quote-secret',
  'quote-only',
  'quoteAt-only',
  'quoteAt-future',
  'quote+quoteAt:null',
  'quote:null+quoteAt:null',
];
/** The changes no CLI flag can express (a JSON `null`): the API's and the screen's only. */
export const NULL_CHANGES: ReadonlySet<Change> = new Set<Change>(['promoteTo:null', 'quote+quoteAt:null', 'quote:null+quoteAt:null']);
export const STATES: readonly State[] = ['open', 'recorded', 'promoted', 'closed'];
export const DESTS: readonly Dest[] = ['none', 'issue:#3', 'issue:#3+quote'];
export const KINDS: readonly Kind[] = ['decision', 'next', 'now'];
export const ACTORS: readonly Actor[] = ['author', 'stale-version', 'other-instance'];

/** The fixture's values, shared with the test that builds the rows. */
export const ORIGINAL_TEXT = '元の本文';
export const NEW_TEXT = '新しい本文';
export const NEW_CLOSE_WHEN = 'issue:#9';
export const NEW_EVIDENCE = 'issue:#5';
export const QUOTE = '言ったこと';
export const QUOTE_AT = '2026-01-15T09:00:00+09:00';
/** The quote and time already stored on a `issue:#3+quote` row. */
export const OLD_QUOTE = '前に言ったこと';
export const OLD_QUOTE_AT = '2025-12-01T10:00:00Z';
/** A quote that needs normalizing: spaces around, CRLF inside. */
export const RAW_QUOTE = ' 引用\r\n二行目 ';
export const NORMALIZED_QUOTE = '引用\n二行目';
/** The origin the mocked git answers (`git@github.com:o/r.git`). */
export const ORIGIN = { host: 'github.com', owner: 'o', repo: 'r' } as const;
/** A secret-looking quote is built by the test (`ghp_` and 36 characters); its rule: */
export const SECRET_RULE = 'github-token';

export interface UpdateRow extends TableRow {
  entrance: Entrance;
  change: Change;
  state: State;
  dest: Dest;
  kind: Kind;
  actor: Actor;
}

/** What the entrance answered: the CLI's exit, or the status of the API and the screen. */
export interface Answer {
  status: number | null;
  exit: number | null;
  code: string | null;
  field: string | null;
  reason: string | null;
  rule: string | null;
}

/** The stored row, read again after the update. */
export interface Stored {
  promoteTo: string | null;
  quote: string | null;
  quoteAt: number | null;
  text: string;
  state: State;
  /** The stored condition, parsed (null: none, a decision's "until promoted"). */
  closeWhen: Record<string, unknown> | null;
  evidence: string[];
  /** Version after minus version before. */
  versionDelta: number;
  /** Every column of the item's rows (`mem_items`, `session_notes`) equal before and after. */
  unchanged: boolean;
}

export interface UpdateOutcome {
  answer: Answer;
  stored: Stored;
  /** K1 (S19): the rows the row changes on the whole database, with every moving column's value. */
  effects: Effect[];
  /** Changes beyond the effects (a withheld field's checked version written back). */
  rewrites: number;
  /** develop's count of the item's write statements run (S19-1 P2-3, the header): 0 refused, 1 taken. */
  statementRuns: number;
}

const isNewField = (change: Change): boolean => change.startsWith('promoteTo:') || change.startsWith('quote');

/** The new field a change gives first (quote → quoteAt → promoteTo, as D2 orders them). */
function firstNewField(change: Change): string {
  if (change.startsWith('promoteTo:')) return 'promoteTo';
  return change === 'quoteAt-only' ? 'quoteAt' : 'quote';
}

type Refusal = { code: string; field: string | null; reason: string | null; rule: string | null; status: number; exit: number };

const fieldRefusal = (code: string, field: string, extra: { reason?: string; rule?: string } = {}): Refusal => ({
  code,
  field,
  reason: extra.reason ?? null,
  rule: extra.rule ?? null,
  status: 400,
  exit: 2,
});
const storeRefusal = (code: string, exit: number): Refusal => ({ code, field: null, reason: null, rule: null, status: 409, exit });

/** The check of the new fields of a decision (the old fields here are all valid). null: accepted. */
function refusalOfNewFields(change: Change): Refusal | null {
  switch (change) {
    case 'promoteTo:path:CLAUDE.md':
      return fieldRefusal('invalid_promote_to', 'promoteTo', { reason: 'agent_instructions' });
    case 'promoteTo:path:docs/x.txt':
      return fieldRefusal('invalid_promote_to', 'promoteTo', { reason: 'not_markdown' });
    case 'promoteTo:path:.git/x.md':
      return fieldRefusal('sensitive_path', 'promoteTo');
    case "promoteTo:''":
    case 'promoteTo:null':
      return fieldRefusal('invalid_promote_to', 'promoteTo', { reason: 'destination_removal' });
    case 'quote-only':
      return fieldRefusal('invalid_request', 'quoteAt');
    case 'quoteAt-only':
      return fieldRefusal('invalid_request', 'quote');
    case 'quoteAt-future':
    case 'quote+quoteAt:null':
      return fieldRefusal('invalid_quote_at', 'quoteAt');
    case 'quote:null+quoteAt:null':
      return fieldRefusal('invalid_request', 'quote');
    case 'quote-secret':
      return fieldRefusal('secret_like', 'quote', { rule: SECRET_RULE });
    default:
      return null;
  }
}

/** The check of the fields, before the store (D2). null: accepted. */
function refusalOfFields(row: UpdateRow): Refusal | null {
  if (row.entrance === 'screen') {
    // The screen refuses a `now` (#2427's path) and does not read the new fields.
    return row.kind === 'now' ? fieldRefusal('invalid_request', 'kind') : null;
  }
  if (!isNewField(row.change)) return null;
  if (row.kind !== 'decision') return fieldRefusal('invalid_request', firstNewField(row.change));
  return refusalOfNewFields(row.change);
}

/** The store's refusals, in its order (D5・K6). A person on the screen passes the author check. */
function refusalOfStore(row: { entrance: string; actor: Actor; state: State }): Refusal | null {
  if (row.actor === 'other-instance' && row.entrance !== 'screen') return storeRefusal('not_owner', 55);
  if (row.state !== 'open') return storeRefusal('state_forbids', 55);
  if (row.actor === 'stale-version') return storeRefusal('version_conflict', 51);
  return null;
}

const DEFAULT_CLOSE_WHEN: Record<Kind, Record<string, unknown> | null> = {
  decision: null,
  next: { schema: 1, type: 'manual' },
  now: { schema: 1, type: 'replaced' },
};
const ISSUE_9 = { schema: 1, type: 'issue', ...ORIGIN, number: 9 };

function before(kind: Kind, state: State, dest: Dest): Omit<Stored, 'versionDelta' | 'unchanged'> {
  const quoted = dest === 'issue:#3+quote';
  return {
    promoteTo: dest === 'none' ? null : 'issue:#3',
    quote: quoted ? OLD_QUOTE : null,
    quoteAt: quoted ? Date.parse(OLD_QUOTE_AT) : null,
    text: ORIGINAL_TEXT,
    state,
    closeWhen: DEFAULT_CLOSE_WHEN[kind],
    evidence: [],
  };
}

/** The fields an accepted update writes, by the entrance and the change. */
function written(entrance: Entrance, change: Change): Partial<Stored> {
  switch (change) {
    case 'text':
      return { text: NEW_TEXT };
    case 'closeWhen':
      return { closeWhen: ISSUE_9 };
    case 'evidence':
      return { evidence: [NEW_EVIDENCE] };
    default:
      break;
  }
  if (entrance === 'screen') return {};
  switch (change) {
    case 'promoteTo:issue:#7':
      return { promoteTo: 'issue:#7' };
    case 'promoteTo:path:docs/ok.md':
    case 'promoteTo:path:docs/./ok.md':
      return { promoteTo: 'path:docs/ok.md' };
    case 'quote+quoteAt':
      return { quote: QUOTE, quoteAt: Date.parse(QUOTE_AT) };
    case 'quote-normalized':
      return { quote: NORMALIZED_QUOTE, quoteAt: Date.parse(QUOTE_AT) };
    default:
      return {};
  }
}

const answerOf = (cli: boolean, refusal: Refusal | null): Answer => {
  if (!refusal) return { status: cli ? null : 201, exit: cli ? 0 : null, code: null, field: null, reason: null, rule: null };
  return {
    status: cli ? null : refusal.status,
    exit: cli ? refusal.exit : null,
    code: refusal.code,
    field: refusal.field,
    reason: refusal.reason,
    rule: refusal.rule,
  };
};

/** The stored columns of the fields an update writes (`mem_items`, or a `now`'s slot). */
function columnsOf(fields: Partial<Stored>, slot: boolean): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  if (fields.text !== undefined) out[slot ? 'note' : 'text'] = fields.text;
  if (fields.closeWhen !== undefined) out[slot ? 'mem_close_when' : 'close_when'] = fields.closeWhen === null ? null : json(fields.closeWhen);
  if (fields.evidence !== undefined) out[slot ? 'mem_evidence' : 'evidence'] = json(fields.evidence);
  if (fields.promoteTo !== undefined) out.promote_to = fields.promoteTo;
  if (fields.quote !== undefined) out.quote = fields.quote;
  if (fields.quoteAt !== undefined) out.quote_at = fields.quoteAt;
  return out;
}

/**
 * An accepted update's effects (the item made at version 1 by the fixture): the item's row — or a
 * `now`'s slot (`session_notes`, its version from the ledger) and the ledger (`session_note_versions`,
 * `last_version` 1 → 2) — with the fields, the version, the writer and the clock.
 */
function acceptedEffects(kind: Kind, entrance: Entrance, fields: Partial<Stored>): Effect[] {
  const by = entrance === 'screen' ? 'human' : 'agent';
  if (kind !== 'now') return [itemChanged({ values: columnsOf(fields, false), version: 2, by, instanceId: 'claude', at: CLOCK })];
  const key = { worktree_id: WT, instance_id: 'claude' };
  return [
    {
      table: 'session_notes',
      op: 'changed',
      key,
      values: { ...columnsOf(fields, true), updated_at: CLOCK, version: 2, updated_by: by, mem_checked_rules_version: RULES_VERSION },
    },
    { table: 'session_note_versions', op: 'changed', key, values: { last_version: 2 } },
  ];
}

/**
 * The rule of a decision's destination (Issue #4354 PR1c, design §3.1, D2; STOP 1 ②, a person's answer
 * 12-05), after the store's own refusals: an update that touches the condition of an open decision with
 * no destination (and no marked expiry: this table has none) is judged on the values after it and
 * refused, `destination_required` (400, exit 2), nothing written. Only `closeWhen` touches the rule here
 * without giving a destination (a new destination is taken; its removal is refused before).
 */
function refusalOfRule(row: UpdateRow): Refusal | null {
  if (row.kind !== 'decision' || row.dest !== 'none' || row.change !== 'closeWhen') return null;
  return fieldRefusal('destination_required', 'promoteTo');
}

/** The expectation of one row of the main table. */
export function updateFieldsOracle(input: TableRow): UpdateOutcome {
  const row = input as UpdateRow;
  const refusal = refusalOfFields(row) ?? refusalOfStore(row) ?? refusalOfRule(row);
  const answer = answerOf(row.entrance === 'cli', refusal);
  const old = before(row.kind, row.state, row.dest);
  if (refusal) return { answer, stored: { ...old, versionDelta: 0, unchanged: true }, effects: [], rewrites: 0, statementRuns: 0 };
  const fields = written(row.entrance, row.change);
  return { answer, stored: { ...old, ...fields, versionDelta: 1, unchanged: false }, effects: acceptedEffects(row.kind, row.entrance, fields), rewrites: 0, statementRuns: 1 };
}

/** Row-name fragment: the value as it is (no JSON quotes). */
export const plainLabel = (value: unknown): string => String(value);

// ---------------------------------------------------------------------------
// The order of the refusals (codex P2-6 ＝ claude P2-3): bodies that are wrong in more than one place
// ---------------------------------------------------------------------------

/** A body wrong in more than one place. `BAD_CLOSE` is a condition a decision does not take. */
export const BAD_CLOSE = 'manual';
export const ABSOLUTE_EVIDENCE = '/etc/x';

export interface OrderCase {
  kind: Kind;
  state: State;
  actor: Actor;
  /** The body's fields (with `instanceId` and `ifVersion` added by the test). */
  body: Record<string, unknown>;
}

export const ORDER_CASES: Readonly<Record<string, OrderCase>> = {
  'all-valid': {
    kind: 'decision',
    state: 'open',
    actor: 'author',
    body: { text: NEW_TEXT, quote: QUOTE, quoteAt: QUOTE_AT, evidence: [NEW_EVIDENCE], promoteTo: 'issue:#7', closeWhen: NEW_CLOSE_WHEN },
  },
  'text-empty+quote': { kind: 'decision', state: 'open', actor: 'author', body: { text: '', quote: QUOTE } },
  'quote+evidence-42+removal+bad-close': {
    kind: 'decision',
    state: 'open',
    actor: 'author',
    body: { quote: QUOTE, evidence: 42, promoteTo: '', closeWhen: BAD_CLOSE },
  },
  'evidence-42+removal+bad-close': { kind: 'decision', state: 'open', actor: 'author', body: { evidence: 42, promoteTo: '', closeWhen: BAD_CLOSE } },
  'evidence-absolute+claude-md': { kind: 'decision', state: 'open', actor: 'author', body: { evidence: [ABSOLUTE_EVIDENCE], promoteTo: 'path:CLAUDE.md' } },
  'evidence-valid+removal+bad-close': {
    kind: 'decision',
    state: 'open',
    actor: 'author',
    body: { evidence: [NEW_EVIDENCE], promoteTo: '', closeWhen: BAD_CLOSE },
  },
  'quote+removal': { kind: 'decision', state: 'open', actor: 'author', body: { quote: QUOTE, promoteTo: '' } },
  'promote-valid+bad-close': { kind: 'decision', state: 'open', actor: 'author', body: { promoteTo: 'issue:#7', closeWhen: BAD_CLOSE } },
  'now:quoteAt+promoteTo': { kind: 'now', state: 'open', actor: 'author', body: { quoteAt: QUOTE_AT, promoteTo: 'issue:#7' } },
  'next:quoteAt+promoteTo': { kind: 'next', state: 'open', actor: 'author', body: { quoteAt: QUOTE_AT, promoteTo: 'issue:#7' } },
  'next:quote+promoteTo': { kind: 'next', state: 'open', actor: 'author', body: { quote: QUOTE, promoteTo: 'issue:#7' } },
  'recorded:other-instance+stale': { kind: 'decision', state: 'recorded', actor: 'other-instance', body: { promoteTo: 'issue:#7' } },
  'recorded:author+stale': { kind: 'decision', state: 'recorded', actor: 'author', body: { promoteTo: 'issue:#7' } },
};
export const ORDER_CASE_NAMES: readonly string[] = Object.keys(ORDER_CASES);

/** Whether the case sends a version older than the stored one (the store's version check). */
export const ORDER_STALE: ReadonlySet<string> = new Set(['recorded:other-instance+stale', 'recorded:author+stale']);

const ORDER_REFUSALS: Readonly<Record<string, Refusal | null>> = {
  'all-valid': null,
  'text-empty+quote': fieldRefusal('invalid_request', 'text'),
  'quote+evidence-42+removal+bad-close': fieldRefusal('invalid_request', 'quoteAt'),
  'evidence-42+removal+bad-close': fieldRefusal('invalid_evidence', 'evidence'),
  'evidence-absolute+claude-md': fieldRefusal('absolute_path', 'evidence'),
  'evidence-valid+removal+bad-close': fieldRefusal('invalid_promote_to', 'promoteTo', { reason: 'destination_removal' }),
  'quote+removal': fieldRefusal('invalid_request', 'quoteAt'),
  'promote-valid+bad-close': fieldRefusal('invalid_close_when', 'closeWhen', { reason: 'kind_forbids_type' }),
  'now:quoteAt+promoteTo': fieldRefusal('invalid_request', 'quoteAt'),
  'next:quoteAt+promoteTo': fieldRefusal('invalid_request', 'quoteAt'),
  'next:quote+promoteTo': fieldRefusal('invalid_request', 'quote'),
  'recorded:other-instance+stale': storeRefusal('not_owner', 55),
  'recorded:author+stale': storeRefusal('state_forbids', 55),
};

/** The expectation of one row of the order table (API, the stored row `issue:#3+quote` for a decision). */
export function updateOrderOracle(input: TableRow): UpdateOutcome {
  const name = String(input.case);
  const spec = ORDER_CASES[name];
  const refusal = ORDER_REFUSALS[name];
  const old = before(spec.kind, spec.state, spec.kind === 'decision' ? 'issue:#3+quote' : 'none');
  const answer = answerOf(false, refusal);
  if (refusal) return { answer, stored: { ...old, versionDelta: 0, unchanged: true }, effects: [], rewrites: 0, statementRuns: 0 };
  const fields = { text: NEW_TEXT, quote: QUOTE, quoteAt: Date.parse(QUOTE_AT), evidence: [NEW_EVIDENCE], promoteTo: 'issue:#7', closeWhen: ISSUE_9 };
  return {
    answer,
    stored: { ...old, ...fields, versionDelta: 1, unchanged: false },
    effects: acceptedEffects(spec.kind, 'api', fields),
    rewrites: 0,
    statementRuns: 1,
  };
}

// ---------------------------------------------------------------------------
// The hand-off's update (codex P2-3): a proposal a person approves carries none of the new fields
// ---------------------------------------------------------------------------

export type HandoffChange = 'text' | 'promoteTo:issue:#7' | "promoteTo:''" | 'quote+quoteAt' | 'quote-only';
export const HANDOFF_CHANGES: readonly HandoffChange[] = ['text', 'promoteTo:issue:#7', "promoteTo:''", 'quote+quoteAt', 'quote-only'];

export interface HandoffOutcome {
  /** The status of the proposal's creation, and the decide's result for it. */
  proposed: number;
  result: string;
  code: string | null;
  stored: Stored;
  /**
   * K1 (S19): the whole hand-off in one window — the request and the proposal with their last values
   * (and their rewrites), the item's change, and the row's own input (the state set straight while the
   * proposal waits, version kept).
   */
  effects: Effect[];
  rewrites: number;
  /** develop's count of the item's write statements the approval ran (S19-1 P2-3): 0 refused, 1 applied. */
  statementRuns: number;
}

/**
 * A decision stored with `issue:#3` and a quote; the proposal is made while it is open, with the
 * new text and the new fields; the state is then set (its version kept, so the state is the one
 * refusal) and the proposal approved.
 */
export function handoffUpdateOracle(input: TableRow): HandoffOutcome {
  const state = input.state as State;
  const old = before('decision', state, 'issue:#3+quote');
  const proposal = { op: 'update' as const, itemId: bound('item'), kind: 'decision', baseVersion: 1, payload: { text: NEW_TEXT } };
  const run = (outcome: Parameters<typeof handoffEffects>[0]['outcome']) => handoffEffects({ worktreeId: WT, instanceId: 'claude', at: CLOCK, proposal, outcome });
  if (state !== 'open') {
    const settled = run({ state: 'conflict', reason: 'state_forbids' });
    const stateSet: Effect = {
      table: 'mem_items',
      op: 'changed',
      key: { id: bound('item') },
      values: state === 'closed' ? { state, closed_at: CLOCK, close_reason: 'withdrawn' } : { state },
    };
    return {
      proposed: 201,
      result: 'conflict',
      code: 'state_forbids',
      stored: { ...old, versionDelta: 0, unchanged: true },
      effects: [stateSet, ...settled.effects],
      rewrites: settled.rewrites,
      statementRuns: 0,
    };
  }
  const applied = run({ state: 'applied', itemId: bound('item'), version: 2 });
  return {
    proposed: 201,
    result: 'applied',
    code: null,
    stored: { ...old, text: NEW_TEXT, versionDelta: 1, unchanged: false },
    // An approved proposal's update is a person's (D6).
    effects: [itemChanged({ values: { text: NEW_TEXT }, version: 2, by: 'human', instanceId: 'claude', at: CLOCK }), ...applied.effects],
    rewrites: applied.rewrites,
    statementRuns: 1,
  };
}

// ---------------------------------------------------------------------------
// The checked version and the withheld quote (codex P2-5 ②③)
// ---------------------------------------------------------------------------

export type HeldStore = 'clean' | 'withheld';
export type HeldChange = 'promoteTo:issue:#7' | 'quote+quoteAt';

export interface HeldOutcome {
  status: number;
  versionDelta: number;
  /** `checked_rules_version` is the current rules' version after the update. */
  checkedCurrent: boolean;
  /** The answer's item, and the item as listed, are withheld. */
  returnedWithheld: boolean;
  listedWithheld: boolean;
  promoteTo: string | null;
  /** Which quote is stored: the old one (clean or the secret-looking one), or the new one. */
  quote: 'old' | 'new';
  /** K1 (S19): the item's row with every moving column's value; a withheld quote kept: its checked version written back (one rewrite). */
  effects: Effect[];
  rewrites: number;
  /** develop's count of the item's write statements (S19-1 P2-3): the update, and the write back when still withheld. */
  statementRuns: number;
}

/**
 * An open decision with `issue:#3` and a stored quote, checked under the current rules (`clean`) or
 * stored before them with a quote the current rules withhold (`withheld`, `checked_rules_version`
 * 0). Changing only the destination keeps the withheld quote: the checked version stays old and
 * is written back after the update (the inherited second write). Replacing the quote with a clean
 * one lets the checked version rise and the item be shown.
 */
export function heldOracle(input: TableRow): HeldOutcome {
  const held = input.stored === 'withheld';
  const replacesQuote = input.change === 'quote+quoteAt';
  const stillHeld = held && !replacesQuote;
  return {
    status: 201,
    versionDelta: 1,
    checkedCurrent: !stillHeld,
    returnedWithheld: stillHeld,
    listedWithheld: stillHeld,
    promoteTo: replacesQuote ? 'issue:#3' : 'issue:#7',
    quote: replacesQuote ? 'new' : 'old',
    effects: [
      itemChanged({
        values: replacesQuote ? { quote: QUOTE, quote_at: Date.parse(QUOTE_AT) } : { promote_to: 'issue:#7' },
        version: 2,
        by: 'agent',
        instanceId: 'claude',
        at: CLOCK,
        checkedRulesVersion: stillHeld ? 0 : RULES_VERSION,
      }),
    ],
    rewrites: stillHeld ? 1 : 0,
    statementRuns: stillHeld ? 2 : 1,
  };
}
