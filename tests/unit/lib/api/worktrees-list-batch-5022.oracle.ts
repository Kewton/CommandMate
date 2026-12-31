/**
 * Oracle for the Issue #5022 table test: two `GET /api/worktrees` requests, which
 * reads of the list they cause, and which read each of them is answered from.
 *
 * Written from the rules alone. This module imports nothing:
 *
 *  - a request waits for a read that begins 20ms after it came. A request with the
 *    same question that comes within those 20ms shares that read;
 *  - while a read of the same question runs, the next one begins the moment it
 *    ends, or 15,000ms after the first request waiting for it came, whichever is
 *    earlier;
 *  - different questions never wait for each other;
 *  - a failure reaches only the requests that shared the read;
 *  - a read holds what was stored when it began.
 *
 * The first request comes at 0ms. Times are milliseconds of the fake clock.
 */

export type ArrivalAxis = 'idle' | 'gathering' | 'justClosed' | 'running' | 'overdue';
export type KeyAxis = 'same' | 'other';
export type FirstAxis = 'ok' | 'fails';
export type WriteAxis = 'none' | 'written';

/** The axis values, in order; the first of each is the neutral one. */
export const ARRIVAL_VALUES: readonly ArrivalAxis[] = ['idle', 'gathering', 'justClosed', 'running', 'overdue'];
export const KEY_VALUES: readonly KeyAxis[] = ['same', 'other'];
export const FIRST_VALUES: readonly FirstAxis[] = ['ok', 'fails'];
export const WRITE_VALUES: readonly WriteAxis[] = ['none', 'written'];

/** When the second request comes, and how long the first read takes. */
export const ARRIVALS: Readonly<Record<ArrivalAxis, { secondAt: number; firstReadMs: number }>> = {
  idle: { secondAt: 2_000, firstReadMs: 1_000 },
  gathering: { secondAt: 10, firstReadMs: 1_000 },
  // The first read has begun at this very millisecond, before the request came.
  justClosed: { secondAt: 20, firstReadMs: 1_000 },
  running: { secondAt: 500, firstReadMs: 1_000 },
  overdue: { secondAt: 500, firstReadMs: 40_000 },
};

/** How long every read after the first takes. */
export const LATER_READ_MS = 1_000;

const GATHER_MS = 20;
const LONGEST_WAIT_MS = 15_000;

export interface Observation {
  /** How many reads ran. */
  reads: number;
  /** The most reads that ran at the same time. */
  together: number;
  /** What each request received: `read <n> of <version>`, or `failed 500`. */
  first: string;
  second: string;
  /** Every successful answer comes from a read that began after its request came. */
  fresh: boolean;
}

export function expectedObservation(row: Record<string, unknown>): Observation {
  const { secondAt, firstReadMs } = ARRIVALS[row.arrival as ArrivalAxis];
  const sameQuestion = row.key === 'same';
  const firstStart = GATHER_MS;
  const firstEnd = firstStart + firstReadMs;

  // The write comes just before the second request, so a read that began at that
  // same millisecond began before it.
  const versionAt = (start: number): string => (row.write === 'written' && secondAt < start ? 'v1' : 'v0');
  const first = row.first === 'fails' ? 'failed 500' : `read 1 of ${versionAt(firstStart)}`;

  if (sameQuestion && secondAt < firstStart) {
    return { reads: 1, together: 1, first, second: first, fresh: true };
  }

  const mustWait = sameQuestion && secondAt < firstEnd;
  const secondStart = mustWait ? Math.min(firstEnd, secondAt + LONGEST_WAIT_MS) : secondAt + GATHER_MS;
  return {
    reads: 2,
    together: secondStart < firstEnd ? 2 : 1,
    first,
    second: `read 2 of ${versionAt(secondStart)}`,
    fresh: true,
  };
}
