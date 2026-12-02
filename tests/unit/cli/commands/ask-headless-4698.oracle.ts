/**
 * The reference reading of `commandmate ask <wt> "<message>" --instance <agy> --headless`
 * (Issue #4698, design-4698-v4 §1・§4-2・§11-2・§11-3・§11-7・§12), written from the
 * design alone (G4: it imports nothing from `src/`).
 *
 * The CLI judges in this order and stops at the first refusal (§4-2):
 *
 *   1. the arguments (exit 2, nothing asked of the server): a message that starts
 *      with `-`; a flag `--headless` does not combine with (`--agent`, `--async`,
 *      `--reply-to`, `--allow-relay-chain`, §11-7);
 *   2. the target (exit 2);
 *   3. the policy (exit 33, `Error [TOOL_POLICY_DENIED]`): only terminal, session and
 *      agent may ask headless (§12);
 *   4. the seat (exit 35, `Error [HEADLESS_BUSY]`): the lock is held by a live process,
 *      or its owner is gone but the agy it started is still alive — the same pid with
 *      the same start time (§11-2). A recorded child whose pid now names another
 *      process (a different start time) is as good as gone;
 *   5. the interval (exit 35, `Error [HEADLESS_COOLDOWN]`): less than 60 s since the
 *      later of the last run's start and end (§11-3). 60 s exactly is enough;
 *   6. otherwise agy is started once and its answer is the run's: exit 0.
 *
 * A refusal starts nothing, leaves no live ticket of this process and does not write
 * the state file (I11); a run that started agy writes it. Nothing is ever written to
 * the server.
 */

export const EXIT = { ok: 0, args: 2, policy: 33, seat: 35, failed: 36, timeout: 124 } as const;

/** What a row of the seat table observes. */
export interface SeatObservation {
  exit: number;
  /** Starts of the fake agy. */
  launches: number;
  /** stderr's first line, as its code (`TOOL_POLICY_DENIED`, `HEADLESS_BUSY`, …) or `Error:`; null on exit 0. */
  head: string | null;
  /** Live tickets left in `agy-headless.queue` by this process. */
  ownLiveTickets: number;
  /** Whether `agy-headless.state` changed. */
  stateChanged: boolean;
  /** Requests to the server that were not GETs. */
  writes: number;
}

export const POLICIES = ['allow', 'deny'] as const;
export const LOCKS = ['empty', 'held', 'gone-owner-child-alive', 'gone-owner-child-gone'] as const;
export const INTERVALS = ['none', '59s', '60s'] as const;
export const BODIES = ['plain', 'dash'] as const;

const refused = (exit: number, head: string): SeatObservation => ({
  exit,
  launches: 0,
  head,
  ownLiveTickets: 0,
  stateChanged: false,
  writes: 0,
});

/** §4-2: policy × lock × interval × body. */
export function expectedSeat(row: Record<string, unknown>): SeatObservation {
  if (row.body === 'dash') return refused(EXIT.args, 'Error:');
  if (row.policy === 'deny') return refused(EXIT.policy, 'TOOL_POLICY_DENIED');
  if (row.lock === 'held' || row.lock === 'gone-owner-child-alive') return refused(EXIT.seat, 'HEADLESS_BUSY');
  if (row.interval === '59s') return refused(EXIT.seat, 'HEADLESS_COOLDOWN');
  return { exit: EXIT.ok, launches: 1, head: null, ownLiveTickets: 0, stateChanged: true, writes: 0 };
}

/** What a row of the holder table (I8, §11-2) observes. */
export interface HolderObservation {
  exit: number;
  launches: number;
  head: string | null;
}

export const OWNERS = ['alive', 'gone'] as const;
export const CHILDREN = ['alive', 'alive-pid-reused', 'gone'] as const;

/** I8: the lock's owner alive or gone × the recorded agy alive (same start), its pid reused, or gone. */
export function expectedHolder(row: Record<string, unknown>): HolderObservation {
  if (row.owner === 'alive') return { exit: EXIT.seat, launches: 0, head: 'HEADLESS_BUSY' };
  // #4698 t4 (rca-4698-ab S1・S2): any pid or group member that answers alive holds the seat; start times are not read.
  if (row.child === 'alive' || row.child === 'alive-pid-reused') return { exit: EXIT.seat, launches: 0, head: 'HEADLESS_BUSY' };
  return { exit: EXIT.ok, launches: 1, head: null };
}

/** What a row of the flag table (I10, §11-7) observes. */
export interface FlagObservation {
  exit: number;
  launches: number;
  /** Whether any request reached the server. */
  requested: boolean;
}

/** `ask`'s own flags (§11-7), each next to `--instance agy --headless`; `none` adds nothing. */
export const EXTRA_FLAGS = [
  'none',
  '--agent antigravity',
  '--timeout 30',
  '--json',
  '--async',
  '--reply-to self',
  '--allow-relay-chain',
  '--token t0ken',
] as const;

const REFUSED_WITH_HEADLESS: readonly string[] = ['--agent', '--async', '--reply-to', '--allow-relay-chain'];

/** I10: a flag `--headless` does not combine with is refused before anything is asked or started. */
export function expectedFlag(row: Record<string, unknown>): FlagObservation {
  const flag = String(row.extra).split(' ')[0];
  if (REFUSED_WITH_HEADLESS.includes(flag)) return { exit: EXIT.args, launches: 0, requested: false };
  return { exit: EXIT.ok, launches: 1, requested: true };
}
