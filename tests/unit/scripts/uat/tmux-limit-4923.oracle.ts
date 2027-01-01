/**
 * The reference reading of "what `run-server.sh` and `product/lib.sh` do when tmux does not answer" (Issue #4923; the
 * specification: the Issue's acceptance conditions and spec-4923.md, sections 1-7 and the section 8 added after review).
 *
 * It imports nothing: every answer is written out by hand from the statements below, not from the implementation.
 *
 * ## The statements
 *   L1  a tmux call that does not end is given up once the limit passed on the clock (CM_UAT_TMUX_LIMIT_SEC, a whole
 *       number of 1 or more; else 30 s), and the command fails with a line that says so.
 *   L2  nothing is signalled: the client is left. That line carries its pid, the socket and how to clean up by hand.
 *   L3  while a call on a socket is not seen to end, its directory is not removed (also after an INT / TERM, and also
 *       when a later `kill-server` on it answers).
 *   L4  a client that is left holds neither of the caller's pipes.
 *   L5  a slow call within the limit and a normal one read the same as before; so does a call that ends with another
 *       status than 0 (no server, a stale socket: the directory goes).
 *   L6  `up` keeps what an earlier run left when its `kill-server` does not answer, writes no `cleaned` and goes on;
 *       `cleanup` looks at all of them and then fails; `down` fails, with what it did before the call as it was.
 *   L7  the ledger's state stays as it was (`acquired` / `planned`), so the next reclaim tries again; the resource's note
 *       says the socket, that the directory is kept and how many reclaims so far got no answer; the log line says the
 *       same count and socket. It stays in `ledger_unknown_ids`, and the reclaim answers 1.
 *   L8  a call not seen to end is also written into the socket directory, so a later process (the reclaim, the next
 *       `up` / `cleanup`) keeps the directory while that client is there: alive, with the socket's path in its command
 *       line (a command line that cannot be read counts). Gone, or a pid now another program's: removed as before.
 *   L9  past the limit the wait looks once more 1 s later, so a clock that jumped does not fail a call about to end.
 *   L10 a limit of 6 digits or more reads as 30 (it would overflow the clock's sum).
 *
 * ## The sites (SITES) and the calls they make
 *   up-new            T1: `up`'s new-session
 *   up-display        T2: `up`'s display-message
 *   up-after          T3 in the clean-up after a failed `up` (its server ends at once)
 *   up-leftover       T3 in the clean-up at the start of `up` (a leftover whose owners are gone)
 *   cleanup           T3 by `cleanup`: two leftovers, only the first one's tmux is affected
 *   down              T3 by `down`
 *   down-refused      T4: `down` that refuses to stop the recorded pid (the tmux server alone is stopped)
 *   reclaim-acquired  T5, the ledger has the socket
 *   reclaim-planned   T5, the ledger has the run dir only
 *
 * ## Behaviours of the affected call (TMUXES)
 *   normal  the real tmux
 *   slow    1 s, then the real tmux (the limit is 3 s)
 *   fails   status 1: new-session says why on stderr and makes nothing, display-message answers nothing, kill-server
 *           did its work
 *   hang    it never answers (the limit is 2 s): a new-session that made its server first, a display-message and a
 *           kill-server that did nothing. The row's `sleep` takes 0.6 s for any fraction, so a wait that counts sleeps
 *           instead of reading the clock is late. The client that is left has the socket's path in its command line.
 *
 * Every pair of a site and a behaviour can be reached: nothing is excluded.
 */

export const SITES = [
  'up-new',
  'up-display',
  'up-after',
  'up-leftover',
  'cleanup',
  'down',
  'down-refused',
  'reclaim-acquired',
  'reclaim-planned',
] as const;
export type Site = (typeof SITES)[number];

export const TMUXES = ['normal', 'slow', 'fails', 'hang'] as const;
export type Tmux = (typeof TMUXES)[number];

/** The limit of the rows that hang, in seconds. */
export const HANG_LIMIT_SEC = 2;

export interface LedgerRow {
  id: string;
  kind: string;
  state: string;
  note: string;
  /** `<sock>`; absent for a resource only planned. */
  sock?: string;
  /** `<run_dir>` */
  run_dir: string;
}

export interface LimitOutcome {
  /** The command's status; `cut` when the test had to end it (it never ends by itself). */
  exit: number | 'cut';
  /** It ended within the test's bound (END_SEC). */
  intime: boolean;
  /** The caller's stdout and stderr, after the command ended. */
  pipes: 'closed' | 'held';
  /** The socket directory of the affected call. */
  dir: 'kept' | 'gone';
  /** A real tmux server still answers on that socket. */
  tmux: 'answers' | 'gone';
  /** `status` of that run's state (lib.sh: there is none). */
  status: string;
  /** The run lock. */
  lock: 'held' | 'free';
  /** Lines that say a call did not answer; -1 when one of them lacks the pid, the socket or the way by hand. */
  told: number;
  /** tmux's own words on stderr. */
  tmuxSaid: boolean;
  /** `cleanup`'s second leftover. */
  other: 'cleaned' | 'left' | 'n/a';
  /** lib.sh: the whole row of the ledger. */
  row: LedgerRow | null;
}

function ledgerRow(site: Site, state: string, note: string): LedgerRow {
  const sock = site === 'reclaim-acquired' ? { sock: '<sock>' } : {};
  return { id: 'tmux', kind: 'tmux', state, note, run_dir: '<run_dir>', ...sock };
}

/** Today's answer for each site with a tmux that works. */
function normal(site: Site): LimitOutcome {
  const base: LimitOutcome = {
    exit: 0,
    intime: true,
    pipes: 'closed',
    dir: 'gone',
    tmux: 'gone',
    status: '',
    lock: 'free',
    told: 0,
    tmuxSaid: false,
    other: 'n/a',
    row: null,
  };
  switch (site) {
    case 'up-new':
    case 'up-display':
      return { ...base, dir: 'kept', tmux: 'answers', status: 'up', lock: 'held' };
    case 'up-after':
      return { ...base, exit: 1, status: 'failed' };
    case 'up-leftover':
      return { ...base, status: 'cleaned', lock: 'held' };
    case 'cleanup':
      return { ...base, status: 'cleaned', other: 'cleaned' };
    case 'down':
      return { ...base, status: 'stopped' };
    case 'down-refused': // the lock was never taken by this crafted run
      return { ...base, exit: 1, dir: 'kept', status: 'stop-refused' };
    case 'reclaim-acquired':
      return { ...base, row: ledgerRow(site, 'released', 'stopped') };
    case 'reclaim-planned':
      return { ...base, row: ledgerRow(site, 'released', '') };
  }
}

/** The ledger's note after <times> reclaims that got no answer from `kill-server` (L7). */
export const unanswered = (times: number): string =>
  `tmux -S <sock> kill-server did not answer in 2 s: the directory is kept (unanswered reclaims: ${times})`;

/** … after <times> reclaims that found a client of an earlier process still there (L7, L8). */
export const stillThere = (times: number): string =>
  `a tmux client of <sock> was not seen to end: the directory is kept (unanswered reclaims: ${times})`;

function hang(site: Site): LimitOutcome {
  const was = normal(site);
  const kept: LimitOutcome = { ...was, dir: 'kept', tmux: 'answers', told: 1 };
  switch (site) {
    case 'up-new': // L3: the clean-up's kill-server answers (the server is gone), the directory stays
    case 'up-display':
      return { ...kept, exit: 1, tmux: 'gone', status: 'failed', lock: 'free' };
    case 'up-after':
      return kept;
    case 'up-leftover': // L6: kept, no `cleaned`, `up` goes on
      return { ...kept, status: 'up' };
    case 'cleanup': // L6: the second one is still cleaned
      return { ...kept, exit: 1, status: 'up' };
    case 'down': // L6: the server is stopped, the lock released and `status` written before the call
      return { ...kept, exit: 1 };
    case 'down-refused':
      return kept;
    case 'reclaim-acquired':
    case 'reclaim-planned': // L7
      return { ...kept, exit: 1, row: ledgerRow(site, site === 'reclaim-acquired' ? 'acquired' : 'planned', unanswered(1)) };
  }
}

export function limitOracle(row: Record<string, unknown>): LimitOutcome {
  const site = row.site as Site;
  switch (row.tmux as Tmux) {
    case 'normal':
    case 'slow': // L5
      return normal(site);
    case 'fails': // L5: only a call `up` cannot go on without changes anything
      if (site === 'up-new') return { ...normal(site), exit: 1, dir: 'gone', tmux: 'gone', status: 'failed', lock: 'free', tmuxSaid: true };
      if (site === 'up-display') return { ...normal(site), exit: 1, dir: 'gone', tmux: 'gone', status: 'failed', lock: 'free' };
      return normal(site);
    case 'hang':
      return hang(site);
  }
}

// ------------------------------------------------------------------ a TERM during the wait (L3)

/** The calls of `up` a TERM is sent during; the limit is 30 s, so the TERM ends the wait and not the limit. */
export const TERM_CALLS = ['new-session', 'display-message'] as const;

export interface TermOutcome {
  exit: number | 'cut';
  pipes: 'closed' | 'held';
  dir: 'kept' | 'gone';
  tmux: 'answers' | 'gone';
  status: string;
  lock: 'held' | 'free';
  /** The clean-up said it keeps the directory. */
  keptSaid: boolean;
}

export const TERM_EXPECTED: TermOutcome = {
  exit: 143,
  pipes: 'closed',
  dir: 'kept',
  tmux: 'gone',
  status: 'failed',
  lock: 'free',
  keptSaid: true,
};

// ------------------------------------------------------------------ the reclaims after one that got no answer (L7)

export const RECLAIMS = ['acquired', 'planned'] as const;

export interface ReclaimOutcome {
  /** What `reclaim_ledger` answered. */
  rc: number;
  state: string;
  note: string;
  /** `ledger_unknown_ids`. */
  left: string;
  dir: 'kept' | 'gone';
  /** The log line says the same count and the socket; 'n/a' when nothing was kept. */
  said: boolean | 'n/a';
}

/** Two reclaims in a row with a tmux that does not answer. */
export function unansweredTwice(state: (typeof RECLAIMS)[number]): ReclaimOutcome[] {
  return [1, 2].map((times) => ({ rc: 1, state, note: unanswered(times), left: 'tmux', dir: 'kept', said: true }));
}

/** The reclaim after an unanswered one, with a tmux that answers. */
export function answeredNext(state: (typeof RECLAIMS)[number]): ReclaimOutcome {
  return { rc: 0, state: 'released', note: state === 'acquired' ? 'stopped' : '', left: '', dir: 'gone', said: 'n/a' };
}

// ------------------------------------------------------------------ the processes after an `up` that left a client (L8)

/** A new-session that never answers and made no server, no socket: the directory is all there is. */
export const BARE_EXPECTED = { exit: 1, pipes: 'closed', dir: 'kept', tmux: 'gone', status: 'failed', lock: 'free', told: 1, keptLines: 1 } as const;

/** L3 where L8 has nowhere to write: the process that left the client still keeps the directory. */
export const UNWRITABLE_EXPECTED = { exit: 1, dir: 'kept', tmux: 'gone' } as const;

/** How `up` ended before the later process: the limit passed (no socket), or a TERM during a call (L3). */
export const LEFT_BY = ['the limit', ...['new-session', 'display-message'].map((call) => `a TERM during ${call}`)] as const;

export interface FollowOutcome {
  exit: number;
  dir: 'kept' | 'gone';
  /** The ledger's state (reclaim) or the run state's `status` (cleanup). */
  state: string;
  /** The ledger's note ('' for cleanup). */
  note: string;
}

/** While the client is there, then after it ended. */
export const FOLLOW_EXPECTED: Readonly<Record<'reclaim' | 'cleanup', readonly FollowOutcome[]>> = {
  reclaim: [
    { exit: 1, dir: 'kept', state: 'planned', note: stillThere(1) },
    { exit: 0, dir: 'gone', state: 'released', note: '' },
  ],
  cleanup: [
    { exit: 1, dir: 'kept', state: 'failed', note: '' },
    { exit: 0, dir: 'gone', state: 'cleaned', note: '' },
  ],
};

/**
 * A directory whose tmux.unfinished names a live process of this test's.
 *   another    its command line has no socket path: a pid used again, the directory goes
 *   unreadable its command line cannot be read: kept
 */
export const WRITTEN = ['another', 'unreadable'] as const;

export const WRITTEN_EXPECTED: Readonly<Record<(typeof WRITTEN)[number], Readonly<Record<'reclaim' | 'cleanup', FollowOutcome>>>> = {
  another: {
    reclaim: { exit: 0, dir: 'gone', state: 'released', note: '' },
    cleanup: { exit: 0, dir: 'gone', state: 'cleaned', note: '' },
  },
  unreadable: {
    reclaim: { exit: 1, dir: 'kept', state: 'planned', note: stillThere(1) },
    cleanup: { exit: 1, dir: 'kept', state: 'up', note: '' },
  },
};

/** A child that ends 0.3 s after the clock jumped past the limit: its own status (L9). */
export const JUMP_EXPECTED = 'rc=3 limit=30';

// ------------------------------------------------------------------ the wait for CM_DB_PATH

/**
 * D1: the wait ends 5 s after it began, by the clock, and reads at least once.
 *   slow-ps   the environment reads as unreadable, each read takes 0.5 s: E8 between 5 and 8 s after E1
 *   quick-ps  the same with the machine's own ps (control)
 *   one-read  one read of 6 s, readable: `up` succeeds
 */
export const DB_ROWS = ['slow-ps', 'quick-ps', 'one-read'] as const;
export type DbRow = (typeof DB_ROWS)[number];
export const DB_MIN_SEC = 5;
export const DB_MAX_SEC = 8;

export interface DbOutcome {
  exit: number | 'cut';
  /** The way out of `up` after E1. */
  way: string;
  waited: 'in-window' | 'early' | 'late' | 'n/a';
}

export const DB_EXPECTED: Readonly<Record<DbRow, DbOutcome>> = {
  'slow-ps': { exit: 1, way: 'E8', waited: 'in-window' },
  'quick-ps': { exit: 1, way: 'E8', waited: 'in-window' },
  'one-read': { exit: 0, way: 'OK', waited: 'n/a' },
};

// ------------------------------------------------------------------ the wait itself, the same in both files

/**
 * `tmux_await <pid>` of each file, with a child of its own: `value` is CM_UAT_TMUX_LIMIT_SEC (null: not set), `child`
 * what is waited for, `rc` what the wait answers and `limit` what it says the limit was (TMUX_AWAIT_LIMIT).
 */
export const AWAIT_ROWS: readonly { value: string | null; child: string; rc: number; limit: number }[] = [
  { value: null, child: 'exit 3', rc: 3, limit: 30 },
  { value: null, child: '/bin/sleep 2.2', rc: 0, limit: 30 },
  { value: '', child: '/bin/sleep 2.2', rc: 0, limit: 30 },
  { value: 'abc', child: '/bin/sleep 2.2', rc: 0, limit: 30 },
  { value: '0', child: '/bin/sleep 2.2', rc: 0, limit: 30 },
  { value: '-1', child: '/bin/sleep 2.2', rc: 0, limit: 30 },
  { value: '08', child: '/bin/sleep 2.2', rc: 0, limit: 8 },
  { value: '1', child: '/bin/sleep 6', rc: 124, limit: 1 },
  { value: '100000', child: '/bin/sleep 2.2', rc: 0, limit: 30 },
  { value: '9223372036854775807', child: '/bin/sleep 2.2', rc: 0, limit: 30 },
];

/** The tmux calls of each file: every one put in the background and waited for. */
export const CALLS_PER_FILE: Readonly<Record<string, number>> = {
  'scripts/uat/run-server.sh': 4,
  'scripts/agent-health/product/lib.sh': 1,
};
