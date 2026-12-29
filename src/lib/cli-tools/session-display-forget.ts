/**
 * Makes the last confirmed status of a session forgotten (Issue #5027).
 *
 * Apart from `session-display-snapshot`, which can also read it: what starts an
 * agent has to drop the status, and nothing that acts on a session may import a
 * module it could read a held status from. So this exports nothing else.
 *
 * @module lib/cli-tools/session-display-forget
 */

import { dropDisplayRecord } from '../tmux/session-display-record';

/** Reads that began before this call cannot bring the status back. */
export function forgetDisplayedStatus(sessionName: string): void {
  dropDisplayRecord(sessionName);
}
