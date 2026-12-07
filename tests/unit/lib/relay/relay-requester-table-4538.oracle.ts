/**
 * The reference reading of "which session a relay's reply is typed into, once the requester's
 * roster row may have changed" (Issue #4538, brief-4538 I2・S6〜S11). Written from the invariants,
 * never from the product: it imports nothing from `src/`.
 *
 * The world of every row: the requester `wt-c/reg-9` in a worktree whose own tool is claude; when it
 * is on the roster it was registered as codex when the relay was opened. The relay carries a reply.
 * Between the open and the delivery the roster may change, a first pump may have been held (the
 * requester busy) and the server may have restarted (every in-memory state forgotten). Then one pump
 * delivers or holds.
 *
 * The writer of `session_relays.requester_tool` is the relay's INSERT alone (`createRelay`); the row
 * keeps what was written (I1). The table sets it per row (`record`), so the rule is read against
 * every value it may hold, a pre-v74 row's NULL included.
 *
 * The rule (I2): the requester is resolved again at the delivery.
 *  - resolved from the roster (`kept`, `retooled`) → typed into that session, whatever the record says
 *    (a row registered again under another tool is the operator's intent; S10);
 *  - resolved otherwise (`adhoc`: never on the roster; `removed`: its row went away) to the worktree's
 *    own tool (claude) → held when the record names another tool (S6・S7), else typed into it (S9).
 * Neither a restart nor an earlier held pump changes the answer: the record is on the row, not in
 * memory (I6).
 */

/** The roster at the delivery. */
export type RosterState = 'kept' | 'adhoc' | 'removed' | 'retooled';
/** What the relay row records, relative to the tool the requester resolves to at the delivery. */
export type RecordState = 'null' | 'resolved' | 'other';
/**
 * What ran before the delivering pump: nothing (`none`); a first pump held by the requester's
 * readiness while the roster was as at the open (`held`); that, then a server restart (`restarted`).
 */
export type History = 'none' | 'held' | 'restarted';

export const ROSTER_STATES: readonly RosterState[] = ['kept', 'adhoc', 'removed', 'retooled'];
export const RECORD_STATES: readonly RecordState[] = ['null', 'resolved', 'other'];
export const HISTORIES: readonly History[] = ['none', 'held', 'restarted'];

export type Tool = 'claude' | 'codex' | 'gemini';

/** The requester worktree's own tool. */
export const WORKTREE_TOOL: Tool = 'claude';
/** The tool the requester was registered as when the relay was opened. */
export const REGISTERED_TOOL: Tool = 'codex';
/** The tool the row is registered again as (`retooled`). */
export const RETOOLED_TOOL: Tool = 'gemini';

/** Whether the delivery resolves the requester from a roster row. */
export function resolvesFromRoster(roster: RosterState): boolean {
  return roster === 'kept' || roster === 'retooled';
}

/** The tool the requester resolves to at the delivery. */
export function resolvedTool(roster: RosterState): Tool {
  if (roster === 'kept') return REGISTERED_TOOL;
  if (roster === 'retooled') return RETOOLED_TOOL;
  return WORKTREE_TOOL;
}

/** The value the row records for `record` (null = NULL). */
export function recordedTool(roster: RosterState, record: RecordState): Tool | null {
  if (record === 'null') return null;
  const resolved = resolvedTool(roster);
  if (record === 'resolved') return resolved;
  return resolved === 'codex' ? 'gemini' : 'codex';
}

/** What one row shows after the delivering pump. */
export interface Observation {
  /** Every tool a reply was typed into, in order. */
  sent: Tool[];
  /** Whether the reply is still waiting in the relay's slot. */
  pending: boolean;
}

export function expectedObservation(row: Record<string, unknown>): Observation {
  const roster = row.roster as RosterState;
  const record = row.record as RecordState;
  const resolved = resolvedTool(roster);
  if (resolvesFromRoster(roster)) return { sent: [resolved], pending: false };
  const recorded = recordedTool(roster, record);
  if (recorded !== null && recorded !== resolved) return { sent: [], pending: true };
  return { sent: [resolved], pending: false };
}
