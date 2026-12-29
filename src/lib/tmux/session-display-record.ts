/**
 * The last status each tmux session was confirmed to have, for showing it while
 * tmux does not answer (Issue #5027).
 *
 * This only keeps the records and their order. How long one may be shown, and
 * for which session, is decided in `lib/cli-tools/session-display-snapshot`.
 *
 * Every read takes a number when it begins, and so does every kill, create and
 * rename, and every start of an agent, which can be in the pane it had before.
 * For each name the highest number that has had its say is kept, and a read with
 * a lower one changes nothing: a slow read can neither bring back what was killed
 * or replaced after it began, nor undo a newer read. Numbers rather than times,
 * so that two reads begun in the same millisecond still have an order (the one
 * that asked later wins), and a clock set back does not reverse it.
 *
 * @module lib/tmux/session-display-record
 */

import { getOrInitGlobal } from '../global-state';

/** What was confirmed about one session, and which session it was. */
export interface SessionDisplayRecord {
  /** The status object as it was answered then. Its shape is the caller's. */
  readonly status: object;
  /** `#{session_id}` */
  readonly sessionId: string;
  /** `#{pid}` of the tmux server. */
  readonly serverPid: number;
  /** `#{session_path}` */
  readonly path: string;
  /** Epoch ms: how old the oldest part of what was read is. */
  readonly confirmedAt: number;
}

interface SessionDisplayRecords {
  /** The last number given out. */
  last: number;
  /** Stands in for the number of a name that is not in {@link settled}. */
  floor: number;
  /** Session name -> the highest number that wrote or dropped its record. */
  settled: Map<string, number>;
  records: Map<string, SessionDisplayRecord>;
}

declare global {
  // eslint-disable-next-line no-var
  var __sessionDisplayRecords: SessionDisplayRecords | undefined;
}

/** Both maps are keyed by names that come and go, so neither may grow forever. */
const MAX_SETTLED = 4096;
const MAX_RECORDS = 1024;

function store(): SessionDisplayRecords {
  return getOrInitGlobal('__sessionDisplayRecords', () => ({
    last: 0,
    floor: 0,
    settled: new Map<string, number>(),
    records: new Map<string, SessionDisplayRecord>(),
  }));
}

/**
 * The number stays after the record is gone: without it an older read could put
 * the record back. A name pushed out by the cap raises the floor instead, which
 * may refuse a read that was in time but never lets a late one through.
 */
function settle(state: SessionDisplayRecords, sessionName: string, number: number): void {
  state.settled.delete(sessionName);
  state.settled.set(sessionName, number);
  for (const [oldest, itsNumber] of state.settled) {
    if (state.settled.size <= MAX_SETTLED) break;
    state.settled.delete(oldest);
    state.floor = Math.max(state.floor, itsNumber);
  }
}

function isLate(state: SessionDisplayRecords, sessionName: string, token: number): boolean {
  return token < (state.settled.get(sessionName) ?? state.floor);
}

/** Take the number of a read. Call it before asking tmux anything. */
export function takeDisplayReadToken(): number {
  const state = store();
  state.last += 1;
  return state.last;
}

/** Keep `record`, unless something newer than the read has been said about the name. */
export function writeDisplayRecord(sessionName: string, record: SessionDisplayRecord, token: number): boolean {
  const state = store();
  if (isLate(state, sessionName, token)) return false;
  settle(state, sessionName, token);
  state.records.delete(sessionName);
  state.records.set(sessionName, record);
  for (const oldest of state.records.keys()) {
    if (state.records.size <= MAX_RECORDS) break;
    state.records.delete(oldest);
  }
  return true;
}

/** Drop the record because of what a read saw, unless the read is late. */
export function dropDisplayRecordAsRead(sessionName: string, token: number): boolean {
  const state = store();
  if (isLate(state, sessionName, token)) return false;
  settle(state, sessionName, token);
  state.records.delete(sessionName);
  return true;
}

/**
 * Drop the record because the app is changing the session, or starting an agent
 * in it, whatever comes of it.
 * Every read that has begun by now is late from here on.
 */
export function dropDisplayRecord(sessionName: string): void {
  const state = store();
  state.last += 1;
  settle(state, sessionName, state.last);
  state.records.delete(sessionName);
}

export function peekDisplayRecord(sessionName: string): SessionDisplayRecord | null {
  return store().records.get(sessionName) ?? null;
}

/** Forget every record. For tests. */
export function clearDisplayRecordsForTests(): void {
  const state = store();
  state.last += 1;
  state.floor = state.last;
  state.settled.clear();
  state.records.clear();
}
