/**
 * The reference reading of the search for a seat and an Issue in the records (Issue #5000).
 *
 * It imports nothing. The rule for `--seat claude-5 --issue 5002`, as the specification states it:
 *
 *   1. a file that cannot be read: 61, and whatever was found is still reported;
 *   2. else the seat, in any of its spellings, together with the number in one file: 65;
 *   3. else 0.
 *
 * One file is one hit, of the first kind that fits: `line` (both on one line), `name` (one of them in
 * the name of the file), `weak` (both in the file, on different lines).
 *
 * Each row is one note of four lines. The seat stands on line 2, and the number where `place` says:
 *
 *   | place      | where the number is                                   |
 *   |------------|-------------------------------------------------------|
 *   | same line  | `#5002` on line 2                                     |
 *   | file name  | the note is `note-5002.md`, and its text has no number |
 *   | other line | `#5002` on line 4                                     |
 *   | #50021     | another Issue, on line 2                              |
 *   | #15002     | another Issue, on line 2                              |
 *   | none       | nowhere                                               |
 *
 * Places are written from the folder of the records.
 */

export type SeatText =
  | 'claude-5'
  | 'claude5'
  | 'claude 5'
  | 'Claude 5'
  | 'claude-4・5'
  | 'claude-50'
  | 'claude-15'
  | 'none';
export type NumberPlace = 'same line' | 'file name' | 'other line' | '#50021' | '#15002' | 'none';
export type OtherFile = 'none' | 'unreadable';
export type Kind = 'line' | 'name' | 'weak';

export interface Counts {
  line: number;
  name: number;
  weak: number;
}

export interface HitObservation {
  file: string;
  kind: string;
  seatLines: number[];
  issueLines: number[];
}

export type SeatInvolvementObservation =
  | { missing: true }
  | {
      missing: false;
      exit: number | null;
      /** The `exit` field of the JSON. */
      reported: number | null;
      counts: Counts;
      hits: HitObservation[];
      unreadable: string[];
    };

export const NOTE = 'runs/2026-12-01/note.md';
export const NUMBERED_NOTE = 'runs/2026-12-01/note-5002.md';
/** It sorts before the note: a search that stops at it finds nothing. */
export const BLOCKED_NOTE = 'runs/2026-12-01/a-blocked.md';

const SPELLINGS_OF_THE_SEAT: readonly SeatText[] = ['claude-5', 'claude5', 'claude 5', 'Claude 5', 'claude-4・5'];

function hitOf(seat: SeatText, place: NumberPlace): HitObservation | null {
  if (!SPELLINGS_OF_THE_SEAT.includes(seat)) return null;
  if (place === 'same line') return { file: NOTE, kind: 'line', seatLines: [2], issueLines: [2] };
  if (place === 'file name') return { file: NUMBERED_NOTE, kind: 'name', seatLines: [2], issueLines: [] };
  if (place === 'other line') return { file: NOTE, kind: 'weak', seatLines: [2], issueLines: [4] };
  return null;
}

export function seatInvolvementOracle(row: Record<string, unknown>): SeatInvolvementObservation {
  const hit = hitOf(row.seat as SeatText, row.place as NumberPlace);
  const unreadable = row.other === 'unreadable';
  const exit = unreadable ? 61 : hit === null ? 0 : 65;
  return {
    missing: false,
    exit,
    reported: exit,
    counts: {
      line: hit?.kind === 'line' ? 1 : 0,
      name: hit?.kind === 'name' ? 1 : 0,
      weak: hit?.kind === 'weak' ? 1 : 0,
    },
    hits: hit === null ? [] : [hit],
    unreadable: unreadable ? [BLOCKED_NOTE] : [],
  };
}
