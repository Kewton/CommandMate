/**
 * Issue #4759: what a short message to codex does, written by hand from the Issue (no import of
 * `src/`, and none of the test's fakes).
 *
 * A body of 512 bytes or fewer is pasted unless its first character that is not a blank is `/` or
 * `!`, or it has no such character. A longer one was pasted before. Enter follows only
 * when the composer shows the whole body.
 */

export type Route = 'paste' | 'keys';

export interface Observation {
  /** How many calls typed text. */
  typed: number;
  /** How many times `paste-buffer` was called, a failed call included. */
  pasted: number;
  /** Every character the agent was given. */
  delivered: string;
  /** What the composer showed when the first Enter was pressed. */
  beforeEnter: string | null;
  enters: number;
  state: string;
  reason: string | null;
  /** Whether the next send is held off the composer. */
  mark: boolean;
  /** `via` of the log `typed-body-not-landed`; null when nothing was logged. */
  via: string | null;
}

function delivery(route: Route, body: string): Pick<Observation, 'typed' | 'pasted' | 'delivered'> {
  return { typed: route === 'keys' ? 1 : 0, pasted: route === 'paste' ? 1 : 0, delivered: body };
}

function sent(route: Route, body: string, beforeEnter: string): Observation {
  return { ...delivery(route, body), beforeEnter, enters: 1, state: 'sent', reason: null, mark: false, via: null };
}

function notLanded(route: Route, body: string, mark: boolean): Observation {
  return { ...delivery(route, body), beforeEnter: null, enters: 0, state: 'indeterminate', reason: 'body-not-landed', mark, via: route };
}

// ---------------------------------------------------------------------------
// 1. How the body goes in
// ---------------------------------------------------------------------------

export interface CarriedBody {
  /** `[先に赤]` fails before the change; `[対照]` holds before and after it. */
  name: string;
  body: string;
  route: Route;
  chars: number;
  bytes: number;
}

const plain = (bytes: number): string => 'a'.repeat(bytes);
/** `head` is one ASCII character; `あ` is three bytes. */
const wide = (head: string, count: number): string => head + 'あ'.repeat(count);

export const CARRIED: readonly CarriedBody[] = [
  { name: '[先に赤] 512 B', body: plain(512), route: 'paste', chars: 512, bytes: 512 },
  { name: '[先に赤] 1 B', body: 'a', route: 'paste', chars: 1, bytes: 1 },
  { name: '[対照] 513 B', body: plain(513), route: 'paste', chars: 513, bytes: 513 },
  { name: '[先に赤] 511 B in 171 characters', body: wide('a', 170), route: 'paste', chars: 171, bytes: 511 },
  { name: '[対照] 514 B in 172 characters', body: wide('a', 171), route: 'paste', chars: 172, bytes: 514 },
  { name: '[対照] 512 B, `/` first', body: `/${plain(511)}`, route: 'keys', chars: 512, bytes: 512 },
  { name: '[対照] 513 B, `/` first', body: `/${plain(512)}`, route: 'paste', chars: 513, bytes: 513 },
  { name: '[対照] 511 B in 171 characters, `/` first', body: wide('/', 170), route: 'keys', chars: 171, bytes: 511 },
  { name: '[対照] 514 B in 172 characters, `/` first', body: wide('/', 171), route: 'paste', chars: 172, bytes: 514 },
  { name: '[対照] 512 B, `!` first', body: `!${plain(511)}`, route: 'keys', chars: 512, bytes: 512 },
  { name: '[対照] 513 B, `!` first', body: `!${plain(512)}`, route: 'paste', chars: 513, bytes: 513 },
  { name: '[対照] `/` after a blank', body: ' /status', route: 'keys', chars: 8, bytes: 8 },
  { name: '[対照] `!` after a blank', body: ' !ls', route: 'keys', chars: 4, bytes: 4 },
  { name: '[先に赤] `@` first', body: '@README.md sum it up', route: 'paste', chars: 20, bytes: 20 },
  { name: '[先に赤] `-` first', body: '-l', route: 'paste', chars: 2, bytes: 2 },
  { name: '[先に赤] `;` last', body: 'echo a;', route: 'paste', chars: 7, bytes: 7 },
  { name: '[対照] `/` first and `;` last', body: '/status;', route: 'keys', chars: 8, bytes: 8 },
  { name: '[先に赤] a blank line between lines', body: 'one\ntwo\n\nthree', route: 'paste', chars: 14, bytes: 14 },
  { name: '[先に赤] `/` first on the second line', body: 'read\n/tmp/a', route: 'paste', chars: 11, bytes: 11 },
  { name: '[対照] `/` after a line break', body: '\n/status', route: 'keys', chars: 8, bytes: 8 },
  { name: '[対照] an empty message', body: '', route: 'keys', chars: 0, bytes: 0 },
  { name: '[対照] only blanks', body: '   ', route: 'keys', chars: 3, bytes: 3 },
];

export type CarriedObservation = Observation & { chars: number; bytes: number };

export function carriedOracle(row: Record<string, unknown>): CarriedObservation {
  const { body, route, chars, bytes } = row.body as CarriedBody;
  return { ...sent(route, body, body), chars, bytes };
}

// ---------------------------------------------------------------------------
// 2. How the screen draws it
// ---------------------------------------------------------------------------

export const DRAWN_BODIES = {
  '512 B': { body: plain(512), route: 'paste' },
  '`/` first': { body: '/review the last change', route: 'keys' },
  '513 B': { body: plain(513), route: 'paste' },
} as const satisfies Record<string, { body: string; route: Route }>;
export type DrawnBody = keyof typeof DRAWN_BODIES;

export const DRAWINGS = [
  'at once',
  'after 3 s',
  'after 4.9 s',
  'its beginning, then the whole after 1 s',
  'the message before it, then the whole after 1 s',
  'only its beginning',
  'a placeholder that counts as many characters',
  'the message before it',
  'never: the dim hint stays',
  'never: a bare prompt',
  'never: no composer',
] as const;
export type Drawing = (typeof DRAWINGS)[number];

/** The two drawings of a longer body kept here: its own check takes a placeholder for the body. */
export const LONG_BODY_DRAWINGS: readonly Drawing[] = ['at once', 'a placeholder that counts as many characters'];

/** `left` is what the composer holds when the send ends. */
export type DrawnObservation = Observation & { left: string | null };

/** Enter empties the composer, and a send that gives up takes out what is there: nothing is left. */
export function drawnOracle(row: Record<string, unknown>): DrawnObservation {
  return { ...drawnSend(row), left: null };
}

function drawnSend(row: Record<string, unknown>): Observation {
  const { body, route } = DRAWN_BODIES[row.body as DrawnBody];
  switch (row.drawing as Drawing) {
    case 'at once':
    case 'after 3 s':
    case 'after 4.9 s':
    case 'its beginning, then the whole after 1 s':
    case 'the message before it, then the whole after 1 s':
      return sent(route, body, body);
    case 'a placeholder that counts as many characters':
      return row.body === '513 B' ? sent(route, body, '[Pasted Content 513 chars]') : notLanded(route, body, false);
    case 'only its beginning':
    case 'the message before it':
    // Known limit: the hint is read as text, so the next send is not held off.
    case 'never: the dim hint stays':
      return notLanded(route, body, false);
    case 'never: a bare prompt':
    case 'never: no composer':
      return notLanded(route, body, true);
  }
}

// ---------------------------------------------------------------------------
// 3. Which tmux call fails
// ---------------------------------------------------------------------------

export const FAILING_BODIES = { short: 'hello 4759', '513 B': plain(513) } as const;
export const FAILURES = ['none', 'load-buffer', 'paste-buffer'] as const;
export type Failure = (typeof FAILURES)[number];

export function failureOracle(row: Record<string, unknown>): Observation {
  const body = FAILING_BODIES[row.body as keyof typeof FAILING_BODIES];
  const nothing = { typed: 0, delivered: '', beforeEnter: null, enters: 0, via: null };
  switch (row.failure as Failure) {
    case 'none':
      return sent('paste', body, body);
    case 'load-buffer':
      return { ...nothing, pasted: 0, state: 'not-sent', reason: 'paste-not-started', mark: false };
    case 'paste-buffer':
      return { ...nothing, pasted: 1, state: 'indeterminate', reason: 'send-error', mark: true };
  }
}

// ---------------------------------------------------------------------------
// 4. Known limit: a body drawn after the send gave up
// ---------------------------------------------------------------------------

export const LATE_BODY = 'hello 4759';
export const BEFORE_LATE = ['the dim hint', 'a bare prompt'] as const;

/** `left` is what the composer holds once the body was drawn: nobody takes it out. */
export function lateOracle(row: Record<string, unknown>): Observation & { left: string } {
  return { ...notLanded('paste', LATE_BODY, row.before === 'a bare prompt'), left: LATE_BODY };
}
