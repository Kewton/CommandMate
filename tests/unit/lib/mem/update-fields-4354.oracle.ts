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
 *     `validateQuoteAt`), in the order text → the quote pair → evidence → promoteTo → closeWhen (D2);
 *   - a destination taken away (`promoteTo: ''` or `null`) is refused from the input alone:
 *     400 `invalid_promote_to`, `reason: destination_removal`, exit 2, whatever the row holds (D3・K1);
 *   - `quote` and `quoteAt` go together: one of them alone is `invalid_request` naming the missing
 *     one (K3); a `quoteAt` in the future is `invalid_quote_at`;
 *   - a `now` takes none of them: `invalid_request` naming the first new field given (D4);
 *   - the fields are judged before the store; the store then refuses in its order
 *     `not_owner` → `state_forbids` (anything but an `open` item) → `version_conflict` (D5・K6);
 *   - an accepted write answers 201 (the write's answer, as `mem add` and `mem close` do);
 *   - a refusal leaves the stored row byte for byte as it was; an accepted update writes the
 *     checked values and raises the version by one (D6・K1・K6);
 *   - the screen's update (`memWriteFromScreen`, a person) does not carry the new fields: they are
 *     not read, the rest of the update is written as before; it refuses a `now` (`invalid_request`,
 *     field `kind`), and a person passes the author check.
 *
 * The writers the table reaches (`/updateMemItem\(/` under src): `src/lib/db/mem-db.ts`
 * (`updateMemItem`, the store) and `src/lib/mem/service.ts` (`memUpdateItem` — CLI and API — and
 * `memWriteFromScreen` — the screen —).
 */

import type { TableRow } from '@tests/helpers/table-test';

export type Entrance = 'api' | 'cli' | 'screen';
export type Change =
  | 'text'
  | 'closeWhen'
  | 'evidence'
  | 'promoteTo:issue:#7'
  | 'promoteTo:path:docs/ok.md'
  | 'promoteTo:path:CLAUDE.md'
  | 'promoteTo:path:docs/x.txt'
  | 'promoteTo:path:.git/x.md'
  | "promoteTo:''"
  | 'promoteTo:null'
  | 'quote+quoteAt'
  | 'quote-only'
  | 'quoteAt-only'
  | 'quoteAt-future';
export type State = 'open' | 'recorded' | 'promoted' | 'closed';
export type Dest = 'none' | 'issue:#3';
export type Kind = 'decision' | 'next' | 'now';
export type Actor = 'author' | 'stale-version' | 'other-instance';

export const ENTRANCES: readonly Entrance[] = ['api', 'cli', 'screen'];
export const CHANGES: readonly Change[] = [
  'text',
  'closeWhen',
  'evidence',
  'promoteTo:issue:#7',
  'promoteTo:path:docs/ok.md',
  'promoteTo:path:CLAUDE.md',
  'promoteTo:path:docs/x.txt',
  'promoteTo:path:.git/x.md',
  "promoteTo:''",
  'promoteTo:null',
  'quote+quoteAt',
  'quote-only',
  'quoteAt-only',
  'quoteAt-future',
];
export const STATES: readonly State[] = ['open', 'recorded', 'promoted', 'closed'];
export const DESTS: readonly Dest[] = ['none', 'issue:#3'];
export const KINDS: readonly Kind[] = ['decision', 'next', 'now'];
export const ACTORS: readonly Actor[] = ['author', 'stale-version', 'other-instance'];

/** The fixture's values, shared with the test that builds the rows. */
export const ORIGINAL_TEXT = '元の本文';
export const NEW_TEXT = '新しい本文';
export const NEW_CLOSE_WHEN = 'issue:#9';
export const NEW_EVIDENCE = 'issue:#5';
export const QUOTE = '言ったこと';
export const QUOTE_AT = '2026-01-15T09:00:00+09:00';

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
}

/** The stored row, read again after the update. */
export interface Stored {
  promoteTo: string | null;
  quote: string | null;
  quoteAt: number | null;
  text: string;
  state: State;
  closeWhenType: string | null;
  evidence: string[];
  /** Version after minus version before. */
  versionDelta: number;
  /** Every column of the item's rows (`mem_items`, `session_notes`) equal before and after. */
  unchanged: boolean;
}

export interface UpdateOutcome {
  answer: Answer;
  stored: Stored;
}

const NEW_FIELDS: ReadonlySet<Change> = new Set(CHANGES.filter((change) => change.startsWith('promoteTo:') || change.startsWith('quote')));

/** The new field a change gives first (the quote pair before the destination, as D2 orders them). */
function firstNewField(change: Change): string {
  if (change.startsWith('promoteTo:')) return 'promoteTo';
  return change === 'quoteAt-only' ? 'quoteAt' : 'quote';
}

type Refusal = { code: string; field: string | null; reason: string | null; status: number; exit: number };

const fieldRefusal = (code: string, field: string, reason: string | null = null): Refusal => ({ code, field, reason, status: 400, exit: 2 });

/** The check of the fields, before the store (D2). null: accepted. */
function refusalOfFields(row: UpdateRow): Refusal | null {
  if (row.entrance === 'screen') {
    // The screen refuses a `now` (#2427's path) and does not read the new fields.
    return row.kind === 'now' ? fieldRefusal('invalid_request', 'kind') : null;
  }
  if (row.kind === 'now' && NEW_FIELDS.has(row.change)) return fieldRefusal('invalid_request', firstNewField(row.change));
  switch (row.change) {
    case 'promoteTo:path:CLAUDE.md':
      return fieldRefusal('invalid_promote_to', 'promoteTo', 'agent_instructions');
    case 'promoteTo:path:docs/x.txt':
      return fieldRefusal('invalid_promote_to', 'promoteTo', 'not_markdown');
    case 'promoteTo:path:.git/x.md':
      return fieldRefusal('sensitive_path', 'promoteTo');
    case "promoteTo:''":
    case 'promoteTo:null':
      return fieldRefusal('invalid_promote_to', 'promoteTo', 'destination_removal');
    case 'quote-only':
      return fieldRefusal('invalid_request', 'quoteAt');
    case 'quoteAt-only':
      return fieldRefusal('invalid_request', 'quote');
    case 'quoteAt-future':
      return fieldRefusal('invalid_quote_at', 'quoteAt');
    default:
      return null;
  }
}

/** The store's refusals, in its order (D5・K6). A person on the screen passes the author check. */
function refusalOfStore(row: UpdateRow): Refusal | null {
  if (row.actor === 'other-instance' && row.entrance !== 'screen') return { code: 'not_owner', field: null, reason: null, status: 409, exit: 55 };
  if (row.state !== 'open') return { code: 'state_forbids', field: null, reason: null, status: 409, exit: 55 };
  if (row.actor === 'stale-version') return { code: 'version_conflict', field: null, reason: null, status: 409, exit: 51 };
  return null;
}

const DEFAULT_CLOSE_WHEN_TYPE: Record<Kind, string | null> = { decision: null, next: 'manual', now: 'replaced' };

function before(row: UpdateRow): Omit<Stored, 'versionDelta' | 'unchanged'> {
  return {
    promoteTo: row.dest === 'none' ? null : row.dest,
    quote: null,
    quoteAt: null,
    text: ORIGINAL_TEXT,
    state: row.state,
    closeWhenType: DEFAULT_CLOSE_WHEN_TYPE[row.kind],
    evidence: [],
  };
}

/** The fields an accepted update writes, by the entrance and the change. */
function written(row: UpdateRow): Partial<Stored> {
  switch (row.change) {
    case 'text':
      return { text: NEW_TEXT };
    case 'closeWhen':
      return { closeWhenType: 'issue' };
    case 'evidence':
      return { evidence: [NEW_EVIDENCE] };
    default:
      break;
  }
  if (row.entrance === 'screen') return {};
  switch (row.change) {
    case 'promoteTo:issue:#7':
      return { promoteTo: 'issue:#7' };
    case 'promoteTo:path:docs/ok.md':
      return { promoteTo: 'path:docs/ok.md' };
    case 'quote+quoteAt':
      return { quote: QUOTE, quoteAt: Date.parse(QUOTE_AT) };
    default:
      return {};
  }
}

const answerOf = (row: UpdateRow, refusal: Refusal | null): Answer => {
  const cli = row.entrance === 'cli';
  if (!refusal) return { status: cli ? null : 201, exit: cli ? 0 : null, code: null, field: null, reason: null };
  return {
    status: cli ? null : refusal.status,
    exit: cli ? refusal.exit : null,
    code: refusal.code,
    field: refusal.field,
    reason: refusal.reason,
  };
};

/** The expectation of one row. */
export function updateFieldsOracle(input: TableRow): UpdateOutcome {
  const row = input as UpdateRow;
  const refusal = refusalOfFields(row) ?? refusalOfStore(row);
  const answer = answerOf(row, refusal);
  if (refusal) return { answer, stored: { ...before(row), versionDelta: 0, unchanged: true } };
  return { answer, stored: { ...before(row), ...written(row), versionDelta: 1, unchanged: false } };
}

/** Row-name fragment: the value as it is (no JSON quotes). */
export const plainLabel = (value: unknown): string => String(value);
