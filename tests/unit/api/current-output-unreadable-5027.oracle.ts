/**
 * What the two ways of handing out a session's screen have to say about each
 * way tmux can fail to answer (Issue #5027): the axes and the expectations of
 * the table.
 *
 * Written by hand from the decided specification. Nothing here is computed from
 * the product, and nothing under `src/` is imported.
 *
 * The rule the table states: a tmux that did not answer says nothing about the
 * session. The HTTP read says so with a 503 of its own, the push says nothing,
 * and neither forgets the last status that was confirmed.
 */

import type { AxisSpec, TableRow } from '@tests/helpers/table-test';

/** How the screen is handed out: read over HTTP, or pushed to a watching tab. */
export type Door = 'http' | 'push';

export type Tool = 'claude' | 'codex';

/** Which question tmux does not answer, and how; or what it truthfully answers. */
export type Fault =
  | 'none'
  | 'absent'
  | 'foreign'
  | 'owner-exit0'
  | 'owner-signal'
  | 'has-signal'
  | 'screen-exit0'
  | 'screen-signal'
  | 'screen-denied';

export interface Observed {
  /** The HTTP status, or `-` for a push. */
  status: number | '-';
  /** The body's `code`, or `-` when there is none. */
  code: string;
  /** `isRunning` as it was handed out, or `-` when it was not. */
  isRunning: boolean | '-';
  /** Frames pushed to the watching tab. */
  sent: number;
  /** Whether the status confirmed before the row is still remembered. */
  lastKnown: 'kept' | 'dropped';
}

export const DOORS: readonly Door[] = ['http', 'push'];

export const TOOLS: readonly Tool[] = ['claude', 'codex'];

export const FAULTS: readonly Fault[] = [
  'none',
  'absent',
  'foreign',
  'owner-exit0',
  'owner-signal',
  'has-signal',
  'screen-exit0',
  'screen-signal',
  'screen-denied',
];

export const AXES: Record<string, AxisSpec> = {
  door: { values: DOORS, neutral: 'http' },
  tool: {
    values: TOOLS,
    neutral: 'claude',
    alike: [
      {
        value: 'codex',
        reason:
          'The answer must not depend on the tool. The way there does: an unread screen stops claude at the ' +
          'liveness check, and codex only at the capture.',
      },
    ],
  },
  fault: { values: FAULTS, neutral: 'none' },
};

/** The HTTP read could not be answered. */
const UNREADABLE: Observed = {
  status: 503,
  code: 'session_state_unreadable',
  isRunning: '-',
  sent: 0,
  lastKnown: 'kept',
};

/** Nothing was pushed, and nothing was forgotten. */
const SILENT: Observed = { status: '-', code: '-', isRunning: '-', sent: 0, lastKnown: 'kept' };

const EXPECTED: Record<Fault, Record<Door, Observed>> = {
  none: {
    http: { status: 200, code: '-', isRunning: true, sent: 0, lastKnown: 'kept' },
    push: { status: '-', code: '-', isRunning: true, sent: 1, lastKnown: 'kept' },
  },
  absent: {
    http: { status: 200, code: '-', isRunning: false, sent: 0, lastKnown: 'dropped' },
    push: { status: '-', code: '-', isRunning: false, sent: 1, lastKnown: 'dropped' },
  },
  foreign: {
    http: { status: 409, code: 'session_owned_by_other_server', isRunning: '-', sent: 0, lastKnown: 'kept' },
    push: SILENT,
  },
  'owner-exit0': { http: UNREADABLE, push: SILENT },
  'owner-signal': { http: UNREADABLE, push: SILENT },
  'has-signal': { http: UNREADABLE, push: SILENT },
  'screen-exit0': { http: UNREADABLE, push: SILENT },
  'screen-signal': { http: UNREADABLE, push: SILENT },
  'screen-denied': { http: UNREADABLE, push: SILENT },
};

export function expectedFor(row: TableRow): Observed {
  return EXPECTED[row.fault as Fault][row.door as Door];
}
