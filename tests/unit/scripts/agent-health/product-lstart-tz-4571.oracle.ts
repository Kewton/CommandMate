/**
 * The reference reading of "is this pid still the process the ledger recorded, and what may the deadline guard
 * do about it" (Issue #4571, the time-zone part). It imports neither src/ nor scripts/: the answers are written
 * out from the approved tables A, B and C.
 *
 *   A1  new record, the supervisor alive: before the deadline left alone (75), after it stopped, then reclaimed —
 *       in every pair of time zones
 *   A2  old record (no mark), the same time zone: as A1
 *   A3  old record, another time zone: held
 *   A4  empty record, the supervisor alive: held
 *   A5  the start time cannot be read, the pid still running: held, in every pair of time zones
 *   A5b the read fails because the supervisor ended meanwhile: reclaimed and finalized, as A6
 *   A6  the supervisor gone or a zombie: reclaimed and finalized, whatever the record
 *   A7  new record, the pid reused: shown to be another process — it is not stopped, the ledger is reclaimed
 *   A8  old record, the pid reused: held (a time zone and a reuse cannot be told apart)
 *
 * Held: nothing stopped, nothing reclaimed, nothing finalized, exit 1 — before the deadline too, never 75.
 */

export const ZONES = ['UTC0', 'Asia/Tokyo', 'America/New_York'] as const;

type Row = Record<string, unknown>;

export interface GuardOutcome {
  exit: number;
  /** the process under the recorded pid, after the guard */
  supervisor: 'alive' | 'dead';
  ledger: 'open' | 'closed';
  /** the run's one resource: its state in the ledger, and its process */
  runner: 'acquired' | 'released';
  runnerProcess: 'alive' | 'dead';
  published: 'no' | 'deadline-guard';
  /** what the guard said about the supervisor */
  says: 'nothing' | 'within-deadline' | 'stopping' | 'held:legacy-record' | 'held:empty-record' | 'held:unreadable';
  /** ledger, run.state, publish directory and the resource's process as they were */
  untouched: boolean;
  /** how many times the start time under the pid was read */
  reads: number;
}

const RECLAIMED = {
  exit: 0,
  ledger: 'closed',
  runner: 'released',
  runnerProcess: 'dead',
  published: 'deadline-guard',
  untouched: false,
} as const;

const LEFT = {
  supervisor: 'alive',
  ledger: 'open',
  runner: 'acquired',
  runnerProcess: 'alive',
  published: 'no',
  untouched: true,
} as const;

/** Table A. */
export function guardOracle(row: Row): GuardOutcome {
  // A6
  if (row.target === 'gone' || row.target === 'zombie') {
    return { ...RECLAIMED, supervisor: 'dead', says: 'nothing', reads: 0 };
  }
  // A4
  if (row.record === 'empty') return { ...LEFT, exit: 1, says: 'held:empty-record', reads: 0 };
  // A5, A5b
  if (row.ps === 'fails') return { ...LEFT, exit: 1, says: 'held:unreadable', reads: 1 };
  if (row.ps === 'ends') return { ...RECLAIMED, supervisor: 'dead', says: 'nothing', reads: 1 };
  if (row.target === 'reused') {
    // A7, A8
    if (row.record === 'new') return { ...RECLAIMED, supervisor: 'alive', says: 'nothing', reads: 1 };
    return { ...LEFT, exit: 1, says: 'held:legacy-record', reads: 1 };
  }
  // A3
  if (row.record === 'legacy' && row.writer !== row.reader) {
    return { ...LEFT, exit: 1, says: 'held:legacy-record', reads: 1 };
  }
  // A1, A2
  if (row.when === 'before') return { ...LEFT, exit: 75, says: 'within-deadline', reads: 1 };
  return { ...RECLAIMED, supervisor: 'dead', says: 'stopping', reads: 1 };
}

export interface ReclaimOutcome {
  state: 'released' | 'unknown';
  note: 'stopped' | 'gone' | 'does not match';
  process: 'alive' | 'dead';
}

/** Table B: reclaim_server and reclaim_runner. What does not match is left running, `unknown`. */
export function reclaimOracle(row: Row): ReclaimOutcome {
  if (row.target === 'gone') return { state: 'released', note: 'gone', process: 'dead' };
  const matches =
    row.target === 'recorded' && (row.record === 'new' || (row.record === 'legacy' && row.writer === row.reader));
  if (matches) return { state: 'released', note: 'stopped', process: 'dead' };
  return { state: 'unknown', note: 'does not match', process: 'alive' };
}

export interface LockOutcome {
  identity: 'alive' | 'reused' | 'unknown:lstart:EMISMATCH';
  lock: 'kept' | 'removed';
  /** the lstart= line product_lock_acquire wrote: the holder's local time, no mark (C4) */
  written: 'local';
}

/** Table C: supervisor.lock's record and its reading stay as they were. */
export function lockOracle(row: Row): LockOutcome {
  if (row.target === 'holder') {
    // C1, C2
    const known = row.startedAt === 'yes' || row.writer === row.reader;
    return { identity: known ? 'alive' : 'unknown:lstart:EMISMATCH', lock: 'kept', written: 'local' };
  }
  // C3
  if (row.startedAt === 'yes') return { identity: 'reused', lock: 'removed', written: 'local' };
  return { identity: 'unknown:lstart:EMISMATCH', lock: 'kept', written: 'local' };
}
