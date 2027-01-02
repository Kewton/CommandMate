/**
 * What Auto-Yes types when the screen moves between the reading its answer was
 * decided on and the answer's first key (Issue #5044): the axes and the
 * expectations of the tables.
 *
 * Written by hand from the decided specification. Nothing here is computed from
 * the product, and nothing under `src/` is imported.
 *
 * The rule the tables state: right before the first key the screen is read
 * again, once. The answer is typed only when that screen asks the same question
 * the same way, and from where the cursor is now. Otherwise nothing is typed, no
 * error is counted, and the next tick decides again on its own reading.
 *
 * gemini and vibe-local are not answered at all (Issue #3823): nothing is typed
 * and nothing is read again, on this tick or the next. A person's answer to them
 * still goes through the same sender, so their screens stay.
 */

import type { AxisSpec, TableRow } from '@tests/helpers/table-test';

/** How the answer is typed, and on which tool's screen. */
export type Path =
  /** One digit, no Enter (Command Code's permission dialog). */
  | 'digit'
  /** Toggles and a two-stage confirm (Command Code's checkbox question). */
  | 'multi'
  /** Arrow keys and Enter. */
  | 'arrow-claude'
  | 'arrow-agy'
  /** The number and Enter. */
  | 'text-codex'
  | 'text-copilot'
  /** A list Command Code's rules do not know, answered the general way. */
  | 'text-command-code'
  | 'text-gemini'
  | 'text-vibe'
  /** `y` and Enter. */
  | 'yes-gemini'
  | 'yes-vibe'
  | 'yes-command-code'
  | 'yes-agy';

/** What is on the pane once it is read again, or what happened while it was. */
export type Change =
  | 'same'
  | 'cursor'
  | 'gone'
  | 'gone-in-foreground'
  | 'question'
  | 'option-label'
  | 'option-number'
  | 'target'
  | 'indent'
  | 'spaces'
  | 'mark'
  | 'throws'
  | 'empty'
  | 'contract'
  | 'disabled'
  | 'session';

export interface Observed {
  /** The keys that reached the pane on this tick, in order. */
  keys: string[];
  result: 'responded' | 'no_answer';
  /** Why the answer was not delivered, as the poller logs it; `-` when it logs none. */
  skip: string;
  /** What the tick added to the run of errors. */
  errors: number;
  /** The keys of the tick after it, or `-` where no such tick is run. */
  next: string[] | '-';
}

export const PATHS: readonly Path[] = [
  'digit',
  'multi',
  'arrow-claude',
  'arrow-agy',
  'text-codex',
  'text-copilot',
  'text-command-code',
  'text-gemini',
  'text-vibe',
  'yes-gemini',
  'yes-vibe',
  'yes-command-code',
  'yes-agy',
];

/** On a tool Auto-Yes does not support: a person's answer is typed, Auto-Yes's never. */
export const UNSUPPORTED_PATHS: readonly Path[] = ['text-gemini', 'text-vibe', 'yes-gemini', 'yes-vibe'];

export const CHANGES: readonly Change[] = [
  'same',
  'cursor',
  'gone',
  'gone-in-foreground',
  'question',
  'option-label',
  'option-number',
  'target',
  'indent',
  'spaces',
  'mark',
  'throws',
  'empty',
  'contract',
  'disabled',
  'session',
];

export const AXES: Record<string, AxisSpec> = {
  path: { values: PATHS, neutral: 'digit' },
  change: { values: CHANGES, neutral: 'same' },
};

const isYesNo = (path: Path): boolean => path.startsWith('yes-');

/** Rows no screen can show, or that this table does not reach. Each has a reason. */
export const EXCLUDE = [
  {
    when: (row: TableRow) => isYesNo(row.path as Path) && ['cursor', 'option-label', 'option-number'].includes(String(row.change)),
    reason: 'a y/n confirmation has no cursor and no option rows',
  },
  {
    when: (row: TableRow) =>
      row.change === 'option-number' && !['digit', 'multi', 'text-command-code', 'text-gemini', 'text-vibe'].includes(String(row.path)),
    reason: 'claude, agy, codex and copilot do not read a list with a number missing as a question',
  },
  {
    when: (row: TableRow) =>
      row.path === 'multi' && ['cursor', 'indent', 'spaces', 'mark', 'contract', 'disabled', 'session'].includes(String(row.change)),
    reason:
      'Auto-Yes never answers a checkbox question, so this path is the sender called directly: it has no contract or grant, ' +
      'and its option rows cannot be lined up, which leaves the looser comparison',
  },
];

/** The keys an unchanged screen gets; for {@link UNSUPPORTED_PATHS}, from a person only. */
export const KEYS: Record<Path, string[]> = {
  digit: ['1'],
  // Boxes 1 and 3 on; from row 1 down over five rows to `Submit`; the Review page's own Enter.
  multi: ['1', '3', 'Down', 'Down', 'Down', 'Down', 'Down', 'Enter', 'Enter'],
  'arrow-claude': ['Enter'],
  'arrow-agy': ['Enter'],
  'text-codex': ['1', 'Enter'],
  'text-copilot': ['1', 'Enter'],
  'text-command-code': ['1', 'Enter'],
  'text-gemini': ['1', 'Enter'],
  'text-vibe': ['1', 'Enter'],
  'yes-gemini': ['y', 'Enter'],
  'yes-vibe': ['y', 'Enter'],
  'yes-command-code': ['y', 'Enter'],
  'yes-agy': ['y', 'Enter'],
};

/** The keys for the same answer (option 1) once the cursor rests on option 2. */
const KEYS_FROM_ROW_2: Partial<Record<Path, string[]>> = {
  'arrow-claude': ['Up', 'Enter'],
  'arrow-agy': ['Up', 'Enter'],
};

const withheld = (skip: string, next: string[] | '-'): Observed => ({
  keys: [],
  result: 'no_answer',
  skip,
  errors: 0,
  next,
});

const responded = (keys: string[]): Observed => ({ keys, result: 'responded', skip: '-', errors: 0, next: '-' });

export function expectedFor(row: TableRow): Observed {
  const path = row.path as Path;
  /** The checkbox question is not on a tick, so no tick follows it. */
  const next = (keys: string[]): string[] | '-' => (path === 'multi' ? '-' : keys);
  if (UNSUPPORTED_PATHS.includes(path)) {
    return withheld('-', ['contract', 'disabled', 'session'].includes(String(row.change)) ? '-' : []);
  }
  switch (row.change as Change) {
    case 'same':
      return responded(KEYS[path]);
    case 'cursor':
      return responded(KEYS_FROM_ROW_2[path] ?? KEYS[path]);
    case 'gone':
    case 'gone-in-foreground':
      return withheld('target-changed', next([]));
    case 'question':
    case 'option-label':
    case 'target':
    case 'indent':
    case 'spaces':
    case 'mark':
      return withheld('target-changed', next(KEYS[path]));
    case 'option-number':
      // With a number missing Command Code's list is not the dialog its rules
      // know, so the next tick answers it the general way: the number and Enter.
      return withheld('target-changed', next(path === 'digit' ? ['1', 'Enter'] : KEYS[path]));
    case 'throws':
    case 'empty':
      return withheld('recheck-failed', next(KEYS[path]));
    case 'contract':
      return withheld('answer-withheld', '-');
    // The tick lost what it acts for: it is abandoned, not refused.
    case 'disabled':
    case 'session':
      return withheld('-', '-');
  }
}

/** Whether another writer held the session's input when the answer came. */
export type Wait = 'none' | 'held';

export const WAITS: readonly Wait[] = ['none', 'held'];

export interface Reads {
  keys: string[];
  /** Screens read from the call to the first key. */
  captures: number;
  /** tmux calls between the last of them and the first key. */
  between: number;
}

export const READ_AXES: Record<string, AxisSpec> = {
  path: { values: PATHS, neutral: 'digit' },
  wait: {
    values: WAITS,
    neutral: 'none',
    alike: [{ value: 'held', reason: 'waiting for another writer must not add a read' }],
  },
};

export const READ_EXCLUDE = [
  {
    when: (row: TableRow) => row.path === 'digit' && row.wait === 'held',
    reason: 'a single digit sends no Enter and waits for no other writer',
  },
];

/** A number on a tool with measured dialog rules is also judged by them, on a reading of its own. */
const READS_FOR_DIALOG_RULES: readonly Path[] = [
  'digit', 'arrow-claude', 'text-codex', 'text-copilot', 'text-command-code',
];

export function expectedReads(row: TableRow): Reads {
  const path = row.path as Path;
  if (UNSUPPORTED_PATHS.includes(path)) return { keys: [], captures: 0, between: 0 };
  return { keys: KEYS[path], captures: READS_FOR_DIALOG_RULES.includes(path) ? 2 : 1, between: 0 };
}
