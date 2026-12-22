/**
 * The reference reading of "which open Issue already tracks this metrics key, and was this key
 * commented there today" (Issue #4578). It imports nothing from src/: every answer is written out by
 * hand from the invariants I1–I3 and I6 of the Issue's brief.
 *
 *   I1  a line of the body equals `<!-- key -->` exactly (only a trailing CR is dropped); a line inside a
 *       ``` or ~~~ fence is not counted
 *   I2  the first line wins, as it always did
 *   I3  several Issues: one matching on its first line, else a later line; the smallest number among equals; the rest are reported
 *   I6  never twice for the same key on the same day, but another key's comment does not silence this one
 */

type Row = Record<string, unknown>;

export type MatchedOn = 'first-line' | 'later-line';

/** The Issue whose body the `place` axis writes. */
export const TARGET = 4579;
/** A newer Issue that has the key on its first line. */
export const NEWER_FIRST = 5000;
/** An older Issue that has the key on its first line. */
export const OLDER_FIRST = 2000;
/** Older Issues that have the key on a later line. */
export const OLDER_LATER = 4000;
export const OLDEST_LATER = 3000;

/** Where the key stands in the target's body → what that body alone answers. */
export const PLACES = {
  'first line': 'first-line',
  'first line, CRLF body': 'first-line',
  'third line': 'later-line',
  'third line, CRLF body': 'later-line',
  'last line, no newline after it': 'later-line',
  'after a closed fence': 'later-line',
  'after a closed tilde fence': 'later-line',
  'after a line that only looks like a fence': 'later-line',
  absent: null,
  'trailing space': null,
  'leading space': null,
  'middle of a sentence': null,
  'quoted with >': null,
  'inside a fence': null,
  'inside a fence with a language': null,
  'inside a long fence that holds a short one': null,
  'inside a fence that never closes': null,
  'inside a tilde fence': null,
  // A fence is closed by its own character only.
  'inside a tilde fence, after a line of backticks': null,
  'inside a fence, after a line of tildes': null,
  'only a longer key that starts with it': null,
  'only a shorter key it starts with': null,
} as const satisfies Record<string, MatchedOn | null>;
export type Place = keyof typeof PLACES;

export const ISSUE_SETS = [
  'target only',
  'no issue',
  'target, and a newer one matching on its first line',
  'target, and an older one matching on its first line',
  'target, and two older ones matching on a later line',
] as const;
export type IssueSet = (typeof ISSUE_SETS)[number];

export interface FoundIssue {
  number: number;
  matchedOn: MatchedOn;
  others: number[];
}

export function findOracle(row: Row): FoundIssue | null {
  const target = PLACES[row.place as Place];
  switch (row.issues as IssueSet) {
    case 'no issue':
      return null;
    case 'target only':
      return target === null ? null : { number: 4579, matchedOn: target, others: [] };
    case 'target, and a newer one matching on its first line':
      if (target === 'first-line') return { number: 4579, matchedOn: 'first-line', others: [5000] };
      return { number: 5000, matchedOn: 'first-line', others: target === null ? [] : [4579] };
    case 'target, and an older one matching on its first line':
      return { number: 2000, matchedOn: 'first-line', others: target === null ? [] : [4579] };
    case 'target, and two older ones matching on a later line':
      if (target === 'first-line') return { number: 4579, matchedOn: 'first-line', others: [3000, 4000] };
      return { number: 3000, matchedOn: 'later-line', others: target === null ? [4000] : [4000, 4579] };
  }
}

/** The comments already on the Issue → commented today, for an Issue matched on [its first line, a later line]. */
export const COMMENTS = {
  'today, this key': [true, true],
  'today, this key, CRLF': [true, true],
  'today, another key, then today, this key': [true, true],
  // The form every comment had before #4578: a date and no key. On an individual Issue it can only be this key's.
  'today, no key': [true, false],
  // The date and the key must stand in one comment.
  'today, no key, and yesterday, this key': [true, false],
  none: [false, false],
  'today, another key': [false, false],
  'yesterday, this key': [false, false],
  'today quoted with >, this key': [false, false],
} as const satisfies Record<string, readonly [boolean, boolean]>;
export type Comments = keyof typeof COMMENTS;

export function commentedTodayOracle(row: Row): boolean {
  const [onFirstLine, onLaterLine] = COMMENTS[row.comments as Comments];
  return row.matchedOn === 'first-line' ? onFirstLine : onLaterLine;
}
