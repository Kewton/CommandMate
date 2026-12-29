/**
 * Whether the last confirmed status of a session may still be shown while tmux
 * does not answer (Issue #5027). This is the only place that decides it.
 *
 * For showing only. An operation has to be refused while tmux cannot be asked
 * whose session it is, so nothing that acts on a session may import this.
 *
 * It is in `lib/cli-tools` because the status helper and the routes may not
 * reach `lib/tmux` themselves (Issue #1922).
 *
 * @module lib/cli-tools/session-display-snapshot
 */

import {
  dropDisplayRecordAsRead,
  peekDisplayRecord,
  takeDisplayReadToken,
  writeDisplayRecord,
} from '../tmux/session-display-record';
import { readSessionIdentity, type TmuxSession } from '../tmux/tmux';
import { invalidateCache } from '../tmux/tmux-capture-cache';

/** How long a confirmed status may be shown without being confirmed again. */
const HOLD_LIMIT_MS = 60_000;

/** What tells a session from another one that had its name. */
interface ListedIdentity {
  readonly sessionId: string;
  readonly serverPid: number;
  readonly path: string;
}

/** One asking for the list of sessions, from before it was asked. */
export interface SessionListReading {
  /** False until the list has come back; still false when tmux gave no answer. */
  answered: boolean;
  /** Epoch ms at which the list was asked for. */
  readonly startedAt: number;
  /** The place of this read among the others, and among kills, creates, renames and agent starts. */
  readonly token: number;
  /** Session name -> identity, for the sessions tmux told all three parts of. */
  readonly identities: Map<string, ListedIdentity>;
}

/** Begin a reading. Call it before `listSessions()`, or a kill in between is missed. */
export function startSessionListReading(): SessionListReading {
  return { answered: false, startedAt: Date.now(), token: takeDisplayReadToken(), identities: new Map() };
}

/** Note what `listSessions()` answered. Not called when it threw. */
export function closeSessionListReading(reading: SessionListReading, sessions: readonly TmuxSession[]): void {
  for (const { name, sessionId, serverPid, path } of sessions) {
    if (sessionId !== undefined && serverPid !== undefined && path) {
      reading.identities.set(name, { sessionId, serverPid, path });
    }
  }
  reading.answered = true;
}

function isSameSession(
  a: ListedIdentity,
  b: { readonly sessionId: string; readonly serverPid: number; readonly path: string | null }
): boolean {
  return a.sessionId === b.sessionId && a.serverPid === b.serverPid && a.path === b.path;
}

/**
 * The status to go on showing, with the time it was confirmed, or null when
 * there is none to show. `S` is the type of what the caller had confirmed.
 *
 * A list that was answered has to name the same session. One that was not cannot
 * be checked; the time limit is what bounds that.
 */
export function heldStatus<S extends object>(
  sessionName: string,
  reading: SessionListReading,
  now: number = Date.now()
): (S & { heldSince: number }) | null {
  const record = peekDisplayRecord(sessionName);
  if (record === null) return null;
  if (reading.answered) {
    const listed = reading.identities.get(sessionName);
    if (listed === undefined || !isSameSession(listed, record)) return null;
  }
  const age = now - record.confirmedAt;
  if (age < 0) {
    // The clock was set back, and how old the status is cannot be told. Dropped,
    // or it would be shown again once the clock has caught up.
    dropDisplayRecordAsRead(sessionName, reading.token);
    return null;
  }
  if (age > HOLD_LIMIT_MS) return null;
  return { ...(structuredClone(record.status) as S), heldSince: record.confirmedAt };
}

/** The list, or the pane, said that the agent is not there. */
export function forgetEndedSession(sessionName: string, reading: SessionListReading): void {
  dropDisplayRecordAsRead(sessionName, reading.token);
}

/** Drop what belongs to the session that had the name before; false when this read is late. */
function forgetEarlierSession(sessionName: string, reading: SessionListReading): boolean {
  if (!dropDisplayRecordAsRead(sessionName, reading.token)) return false;
  // Kept by name, so the next capture would be answered with the old screen.
  invalidateCache(sessionName);
  return true;
}

/**
 * Forget the record when the list names another session than the one it is about.
 *
 * @returns True when it did; the caller then ends what it holds of the old one
 */
export function forgetReplacedSession(sessionName: string, reading: SessionListReading): boolean {
  const record = peekDisplayRecord(sessionName);
  const listed = reading.identities.get(sessionName);
  if (record === null || listed === undefined || isSameSession(listed, record)) return false;
  return forgetEarlierSession(sessionName, reading);
}

/**
 * Ask once more about a session whose screen could not be read: the failure may
 * be that it has just ended. Asked only when there is a record, because without
 * one the answer would change nothing that is shown.
 */
export async function recheckSession(
  sessionName: string,
  reading: SessionListReading
): Promise<'ended' | 'replaced' | 'not-known-to-have-changed'> {
  if (peekDisplayRecord(sessionName) === null) return 'not-known-to-have-changed';
  const found = await readSessionIdentity(sessionName);
  if (found.state === 'absent') {
    forgetEndedSession(sessionName, reading);
    return 'ended';
  }
  // Looked up again: it may have been dropped or renewed during the wait.
  const record = peekDisplayRecord(sessionName);
  if (found.state === 'unreadable' || record === null || isSameSession(record, found)) {
    return 'not-known-to-have-changed';
  }
  return forgetEarlierSession(sessionName, reading) ? 'replaced' : 'not-known-to-have-changed';
}

/** When the parts of a read that tmux answered in full were taken. */
export interface ConfirmedRead {
  /** Epoch ms the screen was captured at; 0 when that is not known. */
  readonly frameCapturedAt: number;
  /** The launch that was under way when the read began, or null. */
  readonly startingSince: number | null;
}

/**
 * Keep a status of which the list, the liveness and the screen were all read.
 *
 * Dated by its oldest part: a screen served from the cache is older than the
 * list. A launch confirms nothing, since its pane is not the agent's yet.
 */
export function confirmStatus(
  sessionName: string,
  reading: SessionListReading,
  status: object & { readonly startingSince?: number },
  { frameCapturedAt, startingSince }: ConfirmedRead
): void {
  if (startingSince !== null || status.startingSince !== undefined) return;
  const identity = reading.identities.get(sessionName);
  if (identity === undefined || frameCapturedAt === 0) return;
  const confirmedAt = Math.min(reading.startedAt, frameCapturedAt);
  // A copy, so that nothing done to the answer later changes what is kept.
  writeDisplayRecord(sessionName, { status: structuredClone(status), ...identity, confirmedAt }, reading.token);
}
