/**
 * The reference reading of "which two bodies are the same send" for #4673's send operation keys
 * (Issue #4714 項目 1). Written from the Issue and the brief alone, never from the product: it imports
 * nothing from `src/` (`tests/unit/guards/table-oracle-independence.test.ts`). The value sets are held
 * here; the test only hands them to the product.
 *
 * One row is one atomic item of the spec (S1〜S10, and the string `'Infinity'` against the number). Each
 * item names, first, the mutation of the product that takes it away or negates it (`mutation`) — the
 * change a row has to turn red.
 *
 * - The fingerprint rows (S1〜S8, `str`) read `{ v: <value> }` through `sendOperationFingerprint`: the
 *   object branch, then the value's own branch. They observe the digest of `a` and whether `a` and `b`
 *   are one fingerprint.
 * - The claim rows (S9, S10) take a key with `routeOperationFingerprint(route, a)` as the route would,
 *   finish it with a typed answer, then claim the same key with `b` and answer it as the route does
 *   (`answerClaimedOperation`). They observe the second answer's status, `code`, `sendOutcome` and
 *   `replayed`. One row per route of the six (I4).
 *
 * A number that is not finite is written as JSON cannot write it — `Infinity`, `-Infinity` — so it is
 * never another value's text (the brief's method). `-0` is `0` (the brief's decision: JSON gives no way
 * to tell them apart that matters to a send). NaN is not a row: `JSON.parse` never gives it (a body is
 * JSON), so no request can carry it — written in the PR body.
 *
 * Invariant (1): the digest of a body of ordinary values is the one written down in {@link KNOWN_DIGESTS}
 * (taken from the product before the fix): the fix must not change one character of it, or every key
 * the running server holds would stop matching its resend.
 */

import { createHash } from 'node:crypto';

export type Item =
  | 'S1-finite'
  | 'S2-infinity-vs-null'
  | 'S3-minus-infinity-vs-infinity'
  | 'S4-null'
  | 'S5-array'
  | 'S6-object-value'
  | 'S6-key-order'
  | 'S7-minus-zero'
  | 'S8-undefined-field'
  | 'str-infinity-vs-number'
  | 'S9-replay'
  | 'S10-conflict';

export type Route = 'send' | 'prompt-response' | 'respond' | 'direct-input' | 'special-keys' | 'interrupt';

export const ROUTES: readonly Route[] = ['send', 'prompt-response', 'respond', 'direct-input', 'special-keys', 'interrupt'];

/** `JSON.parse` of a number past the double range: what a body carrying `1e400` holds. */
const INF = (): number => JSON.parse('1e400') as number;
const MINUS_INF = (): number => JSON.parse('-1e400') as number;

export interface ItemSpec {
  /** The mutation that takes the item away or negates it (first, as the brief asks). */
  mutation: string;
  /** What the item says. */
  spec: string;
  /** The two bodies, built fresh (S9・S10: the route body; the others: `{ v: … }` and its partner). */
  a: () => Record<string, unknown>;
  b: () => Record<string, unknown>;
  /** Whether `a` and `b` are one fingerprint. */
  same: boolean;
  /** Whether the row goes through a route's claim (S9・S10) rather than the fingerprint alone. */
  claim: boolean;
}

export const ITEMS: Record<Item, ItemSpec> = {
  'S1-finite': {
    mutation: 'the number branch writes a finite number otherwise than JSON.stringify (e.g. n.toFixed(), or every number as "Infinity")',
    spec: 'a finite number is written as JSON.stringify writes it (unchanged)',
    a: () => ({ v: -1.5e-7 }),
    b: () => ({ v: -0.00000015 }),
    same: true,
    claim: false,
  },
  'S2-infinity-vs-null': {
    mutation: 'Infinity is written "null" again (the non-finite branch removed)',
    spec: 'Infinity is not null',
    a: () => ({ v: INF() }),
    b: () => ({ v: null }),
    same: false,
    claim: false,
  },
  'S3-minus-infinity-vs-infinity': {
    mutation: '-Infinity is written as Infinity is (the sign dropped), or "null"',
    spec: '-Infinity is neither Infinity nor null',
    a: () => ({ v: MINUS_INF() }),
    b: () => ({ v: INF() }),
    same: false,
    claim: false,
  },
  'S4-null': {
    mutation: 'null is written otherwise than "null"',
    spec: 'null is "null" (unchanged)',
    a: () => ({ v: null }),
    b: () => ({ v: null }),
    same: true,
    claim: false,
  },
  'S5-array': {
    mutation: 'an array element goes through JSON.stringify, not the number branch',
    spec: '[Infinity] is not [null]',
    a: () => ({ v: [INF()] }),
    b: () => ({ v: [null] }),
    same: false,
    claim: false,
  },
  'S6-object-value': {
    mutation: 'an object value goes through JSON.stringify, not the number branch',
    spec: '{ a: Infinity } is not { a: null }',
    a: () => ({ v: { a: INF() } }),
    b: () => ({ v: { a: null } }),
    same: false,
    claim: false,
  },
  'S6-key-order': {
    mutation: 'the keys are not sorted',
    spec: 'the order of an object\'s keys does not count',
    a: () => ({ v: { a: INF(), b: 'x' } }),
    b: () => ({ v: { b: 'x', a: INF() } }),
    same: true,
    claim: false,
  },
  'S7-minus-zero': {
    mutation: '-0 is written "-0" (Object.is in the number branch)',
    spec: '-0 is 0 (the brief\'s decision)',
    a: () => ({ v: -0 }),
    b: () => ({ v: 0 }),
    same: true,
    claim: false,
  },
  'S8-undefined-field': {
    mutation: 'a field whose value is undefined is kept (written "null")',
    spec: 'a field whose value is undefined is dropped (unchanged)',
    a: () => ({ v: 1, u: undefined }),
    b: () => ({ v: 1 }),
    same: true,
    claim: false,
  },
  'str-infinity-vs-number': {
    mutation: 'Infinity is written "\\"Infinity\\"" (as the string is)',
    spec: 'the string "Infinity" is not the number Infinity',
    a: () => ({ v: 'Infinity' }),
    b: () => ({ v: INF() }),
    same: false,
    claim: false,
  },
  'S9-replay': {
    mutation: 'two reads of the same body give two fingerprints (the second is refused, not replayed)',
    spec: 'the same key and the same body (1e400) again: the first one\'s answer, replayed',
    a: () => ({ cliToolId: 'claude', note: INF() }),
    b: () => ({ cliToolId: 'claude', note: INF() }),
    same: true,
    claim: true,
  },
  'S10-conflict': {
    mutation: 'Infinity is written "null" again: the body with null replays the body with 1e400',
    spec: 'the same key, the body differing only by 1e400 against null: 409 SEND_OPERATION_KEY_CONFLICT, not_sent',
    a: () => ({ cliToolId: 'claude', note: INF() }),
    b: () => ({ cliToolId: 'claude', note: null }),
    same: false,
    claim: true,
  },
};

export const ITEM_NAMES = Object.keys(ITEMS) as Item[];

/**
 * The digests of `a`'s fingerprint for the rows of ordinary values, taken from the product before the
 * fix (invariant (1)). The rows with a non-finite number have none: their text is the fix's own.
 */
export const KNOWN_DIGESTS: Partial<Record<Item, string>> = {
  'S1-finite': '5acd0e5939727455',
  'S4-null': 'aae9e223dcdc02df',
  'S7-minus-zero': 'ec4f95abcb4e2e3d',
  'S8-undefined-field': 'afbf9d0f3560b0fd',
  'str-infinity-vs-number': '889a345db83481f2',
};

/** This reading's own text of a value: JSON with sorted keys, a non-finite number as JS writes it. */
export function referenceText(value: unknown): string {
  if (typeof value === 'number') {
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(referenceText).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((name) => record[name] !== undefined)
      .sort()
      .map((name) => `${JSON.stringify(name)}:${referenceText(record[name])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digestOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/** The second request's answer, as the claim rows read it. */
export interface SecondAnswer {
  status: number;
  code: string | null;
  sendOutcome: string | null;
  replayed: boolean | null;
}

export interface FingerprintObservation {
  /** `a`'s digest (fingerprint rows); null on the claim rows (their digest carries the route). */
  digest: string | null;
  /** Whether `a` and `b` are one fingerprint. */
  same: boolean;
  /** The second request's answer (claim rows); null on the fingerprint rows. */
  second: SecondAnswer | null;
}

/** The first request's answer on every claim row: a typed press. */
export const FIRST_ANSWER = { status: 200, body: { success: true } } as const;

/** The oracle: from the row's axes alone. */
export function expectedFingerprintObservation(row: Record<string, unknown>): FingerprintObservation {
  const item = ITEMS[row.item as Item];
  if (!item.claim) {
    return {
      digest: KNOWN_DIGESTS[row.item as Item] ?? digestOf(referenceText(item.a())),
      same: item.same,
      second: null,
    };
  }
  return {
    digest: null,
    same: item.same,
    second: item.same
      ? { status: 200, code: null, sendOutcome: null, replayed: true }
      : { status: 409, code: 'SEND_OPERATION_KEY_CONFLICT', sendOutcome: 'not_sent', replayed: null },
  };
}
