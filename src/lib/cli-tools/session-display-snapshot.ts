/**
 * Whether the last confirmed status of a session may still be shown while tmux
 * does not answer, and whether a screen from the cache may tell that its agent
 * is there (Issue #5027). This is the only place that decides either.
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
import { capturePane, readSessionIdentity, type TmuxSession } from '../tmux/tmux';
import { CACHE_MAX_CAPTURE_LINES, getOrFetchCapture, invalidateCache } from '../tmux/tmux-capture-cache';
import { stripAnsi } from '../detection/ansi';
import { resolveLivenessSpec } from './liveness-spec';
import {
  judgeLivenessCapture,
  probeToolSessionLiveness,
  type LivenessCapture,
} from './session-liveness';
import type { ToolLivenessVerdict } from '../../types/cli-tool-contracts';
import type { CLIToolType } from './types';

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
  /** Session name -> rows of its pane, for the sessions tmux told the height of. */
  readonly paneHeights: Map<string, number>;
}

/** Begin a reading. Call it before `listSessions()`, or a kill in between is missed. */
export function startSessionListReading(): SessionListReading {
  return {
    answered: false,
    startedAt: Date.now(),
    token: takeDisplayReadToken(),
    identities: new Map(),
    paneHeights: new Map(),
  };
}

/** Note what `listSessions()` answered. Not called when it threw. */
export function closeSessionListReading(reading: SessionListReading, sessions: readonly TmuxSession[]): void {
  for (const { name, sessionId, serverPid, path, paneHeight } of sessions) {
    if (sessionId !== undefined && serverPid !== undefined && path) {
      reading.identities.set(name, { sessionId, serverPid, path });
    }
    if (paneHeight !== undefined) reading.paneHeights.set(name, paneHeight);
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

/** Whether the agent is there, and the screen that was taken to find out. */
export interface DisplayLiveness {
  readonly verdict: ToolLivenessVerdict;
  /**
   * Epoch ms at which this read began the capture that the verdict rests on. Null
   * when that screen came from the cache or another reader, when the capture
   * failed, and when the height of the pane is not known (nothing is shared then).
   */
  readonly ownFrameAt: number | null;
}

/** The liveness from a screen the status can be read from as well. */
async function readSharedLiveness(
  sessionName: string,
  cliToolId: CLIToolType,
  paneHeight: number,
  isRetake = false
): Promise<DisplayLiveness> {
  const spec = resolveLivenessSpec(cliToolId);
  const own = { taken: false, at: null as number | null };
  let capture: LivenessCapture;
  try {
    // The rows a capture of `probeCaptureLines` has: that much of the history,
    // and every visible row.
    const output = await getOrFetchCapture(
      sessionName,
      spec.probeCaptureLines + paneHeight,
      () => {
        // Noted here too, because a capture that fails is never reported below.
        own.taken = true;
        return capturePane(sessionName, { startLine: -CACHE_MAX_CAPTURE_LINES });
      },
      ({ source, fetchStartedAt }) => {
        if (source === 'fetched') own.at = fetchStartedAt;
      }
    );
    capture = { output };
  } catch (error: unknown) {
    capture = { error };
  }

  const verdict = judgeLivenessCapture(capture, spec);
  const text = 'output' in capture && typeof capture.output === 'string' ? capture.output : '';
  // "It has ended" has to rest on a screen taken just now. When the first one this
  // read takes is blank, it may be a redraw caught half way, so it counts only if
  // the retake is blank as well. A retake is not taken again: after a screen from
  // the cache or another reader was turned down, a blank one counts as it is.
  // A failure of its own is not asked again: that could cost a second timeout.
  const isBlank = text !== '' && stripAnsi(text).trim() === '';
  const settled = own.taken ? verdict.alive || !isBlank : verdict.alive && text !== '';
  if (settled || isRetake) return { verdict, ownFrameAt: own.at };
  // Dropped, or the status and the next readers would go by the screen turned
  // down here. With no `await` before the retake begins, nothing can be cached or
  // joined in between, so the retake is a capture of its own.
  invalidateCache(sessionName);
  return readSharedLiveness(sessionName, cliToolId, paneHeight, true);
}

/**
 * Whether the agent of a listed session is there, for showing its status.
 *
 * One screen answers this and is then in the cache for the status to be read
 * from. So "it is there" can be as old as the cache allows; "it has ended" cannot.
 * Never throws.
 */
export async function readDisplayLiveness(
  sessionName: string,
  cliToolId: CLIToolType,
  reading: SessionListReading
): Promise<DisplayLiveness> {
  const paneHeight = reading.paneHeights.get(sessionName);
  let liveness: DisplayLiveness;
  if (paneHeight === undefined) {
    // How many rows of a cached screen to look at cannot be told.
    liveness = { verdict: await probeToolSessionLiveness(sessionName, cliToolId), ownFrameAt: null };
  } else {
    const record = peekDisplayRecord(sessionName);
    const listed = reading.identities.get(sessionName);
    if (record === null || listed === undefined || !isSameSession(listed, record)) {
      // What is cached, or being captured, may be of what had the name before.
      invalidateCache(sessionName);
    }
    liveness = await readSharedLiveness(sessionName, cliToolId, paneHeight);
  }
  // A start looks at the screen next, and must not find the shell of before it.
  if (!liveness.verdict.alive && !liveness.verdict.unreadable) invalidateCache(sessionName);
  return liveness;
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
