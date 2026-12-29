/**
 * What each reader of tmux has to say about each answer tmux can give
 * (Issue #5027): the axes and the expectations of the table.
 *
 * Written by hand from the decided specification. Nothing here is computed from
 * the product, and nothing under `src/` is imported.
 *
 * The rule the table states: "it is not there" is said only when tmux said so.
 * A tmux that did not answer (it was too slow, refused the connection, or broke
 * off) is a third thing, and it neither ends a session nor forgets the legacy
 * name a session is reached by.
 */

import type { AxisSpec, TableRow } from '@tests/helpers/table-test';

/** The function of the product a row asks. */
export type Entry = 'list' | 'has' | 'probe' | 'owner' | 'alive' | 'start';

/** What tmux does when it is asked. */
export type Answer =
  | 'present'
  | 'missing'
  | 'empty'
  | 'no-server'
  | 'no-socket'
  | 'refused'
  | 'timeout-exit0'
  | 'timeout-signal'
  | 'not-installed'
  | 'other';

export interface Observed {
  /** The entry's own answer, spelled out. */
  answer: string;
  /** Whether the legacy alias registered before the row is still there. */
  alias: 'kept' | 'dropped';
  /** `kill-session` calls. */
  kills: number;
  /** `new-session` calls. */
  creates: number;
  /** Calls that type or paste into a pane. */
  keys: number;
}

export const ENTRIES: readonly Entry[] = ['list', 'has', 'probe', 'owner', 'alive', 'start'];

export const ANSWERS: readonly Answer[] = [
  'present',
  'missing',
  'empty',
  'no-server',
  'no-socket',
  'refused',
  'timeout-exit0',
  'timeout-signal',
  'not-installed',
  'other',
];

export const AXES: Record<string, AxisSpec> = {
  entry: { values: ENTRIES, neutral: 'list' },
  answer: { values: ANSWERS, neutral: 'present' },
};

/** A read that left the legacy alias alone. */
function kept(answer: string): Observed {
  return { answer, alias: 'kept', kills: 0, creates: 0, keys: 0 };
}

/** A read that was told the session is gone, and forgot its legacy name. */
function dropped(answer: string): Observed {
  return { answer, alias: 'dropped', kills: 0, creates: 0, keys: 0 };
}

/** A start that saw the agent had ended: kill, then create (the table's create always fails). */
const REBUILT: Observed = { answer: 'threw', alias: 'dropped', kills: 1, creates: 1, keys: 0 };

const UNREADABLE_OWNER = 'foreign+unreadable';
const BLANK_UNREADABLE = 'exited: empty output+unreadable';
const CAPTURE_FAILED = 'exited: capture error';
const CAPTURE_UNREADABLE = 'exited: capture error+unreadable';

const EXPECTED: Record<Answer, Record<Entry, Observed>> = {
  present: {
    list: kept('1 session'),
    has: kept('true'),
    probe: kept('present'),
    owner: kept('owned'),
    alive: kept('alive'),
    start: kept('returned'),
  },
  missing: {
    list: kept('none'),
    has: dropped('false'),
    probe: dropped('absent'),
    owner: dropped('absent'),
    alive: kept(CAPTURE_FAILED),
    start: REBUILT,
  },
  empty: {
    list: kept('none'),
    has: kept('true'),
    probe: kept('present'),
    owner: kept(UNREADABLE_OWNER),
    alive: kept(BLANK_UNREADABLE),
    start: kept('threw'),
  },
  'no-server': {
    list: kept('none'),
    has: dropped('false'),
    probe: dropped('absent'),
    owner: dropped('absent'),
    alive: kept(CAPTURE_FAILED),
    start: REBUILT,
  },
  'no-socket': {
    list: kept('none'),
    has: dropped('false'),
    probe: dropped('absent'),
    owner: dropped('absent'),
    alive: kept(CAPTURE_FAILED),
    start: REBUILT,
  },
  refused: {
    list: kept('threw'),
    has: kept('false'),
    probe: kept('unknown'),
    owner: kept(UNREADABLE_OWNER),
    alive: kept(CAPTURE_UNREADABLE),
    start: kept('threw'),
  },
  'timeout-exit0': {
    list: kept('threw'),
    has: kept('true'),
    probe: kept('unknown'),
    owner: kept(UNREADABLE_OWNER),
    alive: kept(BLANK_UNREADABLE),
    start: kept('threw'),
  },
  'timeout-signal': {
    list: kept('threw'),
    has: kept('false'),
    probe: kept('unknown'),
    owner: kept(UNREADABLE_OWNER),
    alive: kept(CAPTURE_UNREADABLE),
    start: kept('threw'),
  },
  'not-installed': {
    list: kept('none'),
    has: kept('false'),
    probe: kept('unknown'),
    owner: kept('absent'),
    alive: kept(CAPTURE_UNREADABLE),
    start: kept('threw'),
  },
  other: {
    list: kept('threw'),
    has: kept('false'),
    probe: kept('unknown'),
    owner: kept(UNREADABLE_OWNER),
    alive: kept(CAPTURE_UNREADABLE),
    start: kept('threw'),
  },
};

export function expectedFor(row: TableRow): Observed {
  return EXPECTED[row.answer as Answer][row.entry as Entry];
}
