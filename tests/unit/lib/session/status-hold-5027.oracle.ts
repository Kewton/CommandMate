/**
 * What the detail of a branch has to say while tmux does not answer
 * (Issue #5027): the axes and the expectations of the table.
 *
 * Written by hand from the decided specification. Nothing here is computed from
 * the product, and nothing under `src/` is imported.
 *
 * The rule the table states: the last confirmed status is shown for up to 60
 * seconds, for the same session only, with the time it was confirmed. While
 * tmux cannot be asked, nothing that belongs to the session is cleaned up, held
 * or not. A session that turned out to be another one takes its predecessor's
 * wait and last status with it.
 */

import type { AxisSpec, ExcludeSpec, TableRow } from '@tests/helpers/table-test';

/** Which read of tmux goes unanswered, and in which of its two shapes. */
export type Fault =
  | 'list, exit 0 and killed'
  | 'list, SIGTERM'
  | 'alive, exit 0 and killed'
  | 'alive, SIGTERM'
  | 'screen, exit 0 and killed'
  | 'screen, SIGTERM';

/** What was confirmed before the read that goes unanswered. */
export type Before =
  | '59 s ago'
  | 'exactly 60 s ago'
  | '60 s and 1 ms ago'
  | 'never'
  | 'before a kill'
  | 'under another ID'
  | 'under another pid'
  | 'under another path';

export interface Observed {
  state: 'running' | 'stopped' | 'exited';
  /** `at-confirm`, `none`, or `other: <difference in ms>`. */
  heldSince: string;
  wait: 'open' | 'closed';
  question: 'pending' | 'answered';
  lastKnown: 'kept' | 'dropped';
}

const FAULTS: readonly Fault[] = [
  'list, exit 0 and killed',
  'list, SIGTERM',
  'alive, exit 0 and killed',
  'alive, SIGTERM',
  'screen, exit 0 and killed',
  'screen, SIGTERM',
];

const BEFORES: readonly Before[] = [
  '59 s ago',
  'exactly 60 s ago',
  '60 s and 1 ms ago',
  'never',
  'before a kill',
  'under another ID',
  'under another pid',
  'under another path',
];

const OTHER_SESSION: readonly unknown[] = ['under another ID', 'under another pid', 'under another path'];

export const AXES: Record<string, AxisSpec> = {
  fault: {
    values: FAULTS,
    neutral: 'list, exit 0 and killed',
    alike: [
      { value: 'list, SIGTERM', reason: 'the other shape of the same missing answer' },
      { value: 'alive, exit 0 and killed', reason: 'a later read goes unanswered; what may be said is the same' },
      { value: 'alive, SIGTERM', reason: 'a later read goes unanswered; what may be said is the same' },
    ],
  },
  before: {
    values: BEFORES,
    neutral: '59 s ago',
    alike: [{ value: 'exactly 60 s ago', reason: 'the last moment on the same side of the limit' }],
  },
};

export const EXCLUDE: readonly ExcludeSpec[] = [
  {
    when: (row) => String(row.fault).startsWith('list, ') && OTHER_SESSION.includes(row.before),
    reason: 'a list that was not answered cannot tell that the session is another one',
  },
];

const HELD: Observed = {
  state: 'running',
  heldSince: 'at-confirm',
  wait: 'open',
  question: 'pending',
  lastKnown: 'kept',
};

/** Nothing to hold, and it is not known whether the session runs. */
const NOT_HELD: Observed = {
  state: 'stopped',
  heldSince: 'none',
  wait: 'open',
  question: 'pending',
  lastKnown: 'kept',
};

/** Nothing to hold, but the session was seen to be there before its screen went unread. */
const NOT_HELD_ALIVE: Observed = { ...NOT_HELD, state: 'running' };

/** Another session, and it is not known whether it runs. */
const REPLACED: Observed = {
  state: 'stopped',
  heldSince: 'none',
  wait: 'closed',
  question: 'pending',
  lastKnown: 'dropped',
};

const REPLACED_ALIVE: Observed = { ...REPLACED, state: 'running' };

const EXPECTED: Record<'list' | 'alive' | 'screen', Partial<Record<Before, Observed>>> = {
  list: {
    '59 s ago': HELD,
    'exactly 60 s ago': HELD,
    '60 s and 1 ms ago': NOT_HELD,
    never: NOT_HELD,
    'before a kill': NOT_HELD,
  },
  alive: {
    '59 s ago': HELD,
    'exactly 60 s ago': HELD,
    '60 s and 1 ms ago': NOT_HELD,
    never: NOT_HELD,
    'before a kill': NOT_HELD,
    'under another ID': REPLACED,
    'under another pid': REPLACED,
    'under another path': REPLACED,
  },
  screen: {
    '59 s ago': HELD,
    'exactly 60 s ago': HELD,
    '60 s and 1 ms ago': NOT_HELD_ALIVE,
    never: NOT_HELD_ALIVE,
    'before a kill': NOT_HELD_ALIVE,
    'under another ID': REPLACED_ALIVE,
    'under another pid': REPLACED_ALIVE,
    'under another path': REPLACED_ALIVE,
  },
};

export function expectedFor(row: TableRow): Observed {
  const stage = String(row.fault).split(',')[0] as 'list' | 'alive' | 'screen';
  const expected = EXPECTED[stage][row.before as Before];
  if (expected === undefined) throw new Error(`no expectation for ${JSON.stringify(row)}`);
  return expected;
}
