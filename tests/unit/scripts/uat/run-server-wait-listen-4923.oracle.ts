/**
 * The reference reading of "how long does `run-server.sh up --wait-listen N` wait, and for whom" (Issue #4953; the
 * specification: Issue #4953's acceptance conditions and design-4923-wait.md, third version, §2 and §4).
 *
 * It imports nothing: every answer is written out by hand from the statements below, not from the implementation.
 *
 * ## The statements
 *   W1  `up` ends with 0 only after the server it started was itself seen listening on the port. Somebody else's
 *       listening there is no success, nor is a number that only begins with the server's.
 *   W2  N is seconds by the clock, not a number of looks: a slow look does not multiply it. The clock is read in
 *       whole seconds, so E10 comes more than N s after the wait began. When it is late is said by the row:
 *       never-wide-slow (quick looks): after N + 3 s. never-slow: from the 4th look of the wait on, not by seconds.
 *       Each look sleeps 1 s or more, so the third ends over 3 s after the wait began, past N = 2 in whole seconds:
 *       a right wait makes at most 3, however slow the machine.
 *   W3  the looks of the wait ask about the server's pid alone (the narrow form). The look at the whole port (the
 *       wide form), which takes many seconds on a busy machine, is not made during the wait.
 *   W4  a server that ends while `up` waits is noticed within 3 s (E9).
 *   W5  E10's sentence says how long the last look took.
 *   W6  the clean-up's look at the port stays wide: when somebody else listens there nothing is stopped.
 *
 * ## The ways out of the wait: E9 (the server ended), E10 (the time is up), OK. All pass E1 (the receipt) first.
 *
 * ## The cells: the form of the look × what the server does (LOOK_CELLS)
 * A cell is reached by the rows named, or is `never` with the reason. The test counts them from what the rows did.
 * Not counted: the pairs of a look's seconds and N, and `--wait-listen 0` (up-ack-wait-4859 has it).
 */

/** never-slow・never-wide-slow・other-listens: N = 2; ends-wide-slow・listens-wide-slow: N = 30. */
export const ROW_VALUES = ['never-slow', 'never-wide-slow', 'ends-wide-slow', 'listens-wide-slow', 'other-listens'] as const;
export type RowName = (typeof ROW_VALUES)[number];

export type ServerDoes = 'never-listens' | 'ends' | 'listens' | 'other-listens';
export type LookForm = 'narrow' | 'wide';

export const WAYS_OUT = ['E9', 'E10', 'OK'] as const;
export const SERVERS: readonly ServerDoes[] = ['never-listens', 'ends', 'listens', 'other-listens'];
export const FORMS: readonly LookForm[] = ['narrow', 'wide'];

export interface RowSetup {
  server: ServerDoes;
  /** --wait-listen */
  wait: number;
  /** How long the stand-in for the look sleeps before the real one, by form. */
  narrowSec: number;
  wideSec: number;
  /** Until E10 the narrow form also answers the server's number with a 0 after it (the real answer is kept). */
  longerPid?: true;
}
export const ROW_SETUPS: Readonly<Record<RowName, RowSetup>> = {
  'never-slow': { server: 'never-listens', wait: 2, narrowSec: 1, wideSec: 1 },
  'never-wide-slow': { server: 'never-listens', wait: 2, narrowSec: 0, wideSec: 6 },
  'ends-wide-slow': { server: 'ends', wait: 30, narrowSec: 0, wideSec: 6 },
  'listens-wide-slow': { server: 'listens', wait: 30, narrowSec: 0, wideSec: 6 },
  'other-listens': { server: 'other-listens', wait: 2, narrowSec: 0, wideSec: 0, longerPid: true },
};

/** Which rows make a look of that form with that server (in the wait or after it), or why none does. */
export const LOOK_CELLS: Readonly<Record<`${LookForm} ${ServerDoes}`, { rows: readonly RowName[] } | { never: string }>> = {
  'narrow never-listens': { rows: ['never-slow', 'never-wide-slow'] },
  'narrow ends': { rows: ['ends-wide-slow'] },
  'narrow listens': { rows: ['listens-wide-slow'] },
  'narrow other-listens': { rows: ['other-listens'] },
  'wide never-listens': { rows: ['never-slow', 'never-wide-slow'] },
  'wide ends': { never: 'the server is gone, so the clean-up has nothing to stop and does not look at the port' },
  'wide listens': { never: 'up succeeds: there is no clean-up' },
  'wide other-listens': { rows: ['other-listens'] },
};

export interface WaitOutcome {
  /** The ways `up` marked, in order. */
  exits: string;
  exit: number;
  /**
   * W2, E1 → E10. early: under 2 s. late: no E10, or over 5 s (never-wide-slow) / 4 looks or more (never-slow).
   * n/a: not judged in this row.
   */
  waited: 'in-window' | 'early' | 'late' | 'n/a';
  /** W4: the server's end → E9, at most 3 s. */
  noticed: 'prompt' | 'late' | 'n/a';
  /** W3: a wide look between E1 and the way out. n/a in the control (it answers the same before the change). */
  wideInWait: 'none' | 'some' | 'n/a';
  /** W5. n/a in the control. */
  lookTook: 'shown' | 'absent' | 'wrong' | 'n/a';
  /** The server after `up` ended. */
  server: 'running' | 'gone';
  /** W6: the clean-up said that somebody else listens on the port. */
  refusedStop: boolean;
}

export function waitOracle(row: Record<string, unknown>): WaitOutcome {
  const timedOut: WaitOutcome = {
    exits: 'E1>E10',
    exit: 1,
    waited: 'in-window',
    noticed: 'n/a',
    wideInWait: 'none',
    lookTook: 'shown',
    server: 'gone',
    refusedStop: false,
  };
  switch (row.row as RowName) {
    case 'never-slow': // W2・W5: each look takes 1 s
    case 'never-wide-slow': // W2・W3: the wide form takes 6 s, longer than N
      return timedOut;
    case 'ends-wide-slow': // W3・W4
      return { ...timedOut, exits: 'E1>E9', waited: 'n/a', noticed: 'prompt', lookTook: 'n/a' };
    case 'listens-wide-slow': // W1 (the success)・W3
      return { ...timedOut, exits: 'E1>OK', exit: 0, waited: 'n/a', lookTook: 'n/a', server: 'running' };
    case 'other-listens': // W1 (no success)・W6
      return { ...timedOut, waited: 'n/a', wideInWait: 'n/a', lookTook: 'n/a', server: 'running', refusedStop: true };
  }
}
