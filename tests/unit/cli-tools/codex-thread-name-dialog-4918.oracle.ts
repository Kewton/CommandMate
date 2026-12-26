/**
 * Issue #4918 — axis values and expectations for a codex thread name that holds
 * the words of a dialog.
 *
 * This file imports no product code. Every expectation is written by hand from
 * the screen a row puts up: a composer at the bottom of the pane takes the
 * message and no other key, whatever the thread is called, and a real dialog
 * keeps the answer it always had.
 */
import type { TableRow } from '@tests/helpers/table-test';

export type Entry = 'start' | 'send';
export type Trust = 'granted' | 'withheld';

export interface Observation {
  /** Every key typed, in order. The launch line of a start is left out. */
  keys: string[];
  /** The bodies handed to the sender. */
  sends: string[];
  /** `done`, or the whole message of what was thrown. */
  outcome: string;
  /** Pane reads of the wait. A send's liveness probe, made before its wait, is left out. */
  reads: number;
}

export const BODY = 'hello from 4918';
export const ENTRIES: readonly Entry[] = ['start', 'send'];
export const TRUSTS: readonly Trust[] = ['granted', 'withheld'];

/** Polls a launch spends on a screen that never becomes ready. */
const LAUNCH_POLLS = 30;
/** Polls of a send that runs out of time: one each 500 ms, for 15 seconds. */
const SEND_TIMEOUT_POLLS = 30;
const NOT_READY = 'Failed to send message to Codex: Codex prompt not ready: ';

function started(keys: string[], reads: number): Observation {
  return { keys, sends: [], outcome: 'done', reads };
}

function sent(keys: string[], reads: number): Observation {
  return { keys, sends: [BODY], outcome: 'done', reads };
}

/** A send refused with no hooks screen up; `dialog` is the one the message names. */
function refused(dialog: StartupDialog | null): Observation {
  const named = dialog === null ? '' : ` (the ${dialog} dialog is open: answer it in the terminal)`;
  return {
    keys: [],
    sends: [],
    outcome: `${NOT_READY}timed out waiting for the input prompt before sending${named}`,
    reads: SEND_TIMEOUT_POLLS,
  };
}

/** A send refused because the hooks screen stayed up through its keys. */
function refusedByHooks(keys: string[], screen: HooksScreen): Observation {
  return {
    keys,
    sends: [],
    outcome:
      `${NOT_READY}codex's hook review (${screen}) did not respond to its keys. ` +
      'Answer it in the terminal, or set CM_CODEX_HOOK_TRUST=bypass',
    reads: SEND_TIMEOUT_POLLS,
  };
}

type StartupDialog = 'update' | 'press-enter' | 'trust';
type HooksScreen = 'hooks-review' | 'hooks-list' | 'hooks-detail' | 'hooks-settled';

/** The composer is what the pane shows: one read ends a launch, and one lets a send out. */
function composerAnswer(entry: Entry): Observation {
  return entry === 'start' ? started([], 1) : sent([], 1);
}

// ---------------------------------------------------------------------------
// Thread names
// ---------------------------------------------------------------------------

export const NAMES = [
  'Press enter to continue',
  'Do you trust the files',
  'Trust this folder?',
  'Skip until next version',
  'Press t to trust; esc to go back',
  'Press t to trust all; enter',
  'Hooks need review / Continue without trusting',
] as const;
export type ThreadName = (typeof NAMES)[number];

/** Captures of codex-cli 0.179.0 whose status bar shows the thread name. */
export const NAMED_CAPTURES = [
  '05-idle-after-turn',
  '06-idle-1line',
  '07-idle-2line',
  '08-paste-small',
  '09-paste-large',
  '10-wrap',
  '11-working-early',
  '11b-working-tool',
  '12-working-queue-draft',
  '12b-working-draft-blank2',
  '13-working-queue4-tab',
  '13b-working-queue',
  '14-working-queue3-steer1',
  '15-interrupt-0.3s',
  '15-interrupt-1st-esc',
  '16-interrupt-after-queue',
  '16b-interrupt-empty-composer',
  '17-idle-quoted-status',
  '20-w40-idle',
  '21-w40-working',
  '22-w40-working-queue3',
  '23-w40-interrupt-queue',
  '24-w40-interrupt-empty',
  '25-w40-draft-wrap',
  '26-w30-idle-after-interrupt',
  '27-w24-idle-after-interrupt',
] as const;

/** Name x capture x entry x trust: only the entry decides. */
export function threadNameOracle(row: TableRow): Observation {
  return composerAnswer(row.entry as Entry);
}

// ---------------------------------------------------------------------------
// A name the status bar wraps onto a second row
// ---------------------------------------------------------------------------

export interface WrappedName {
  first: string;
  second: string;
  /** Whether the words of a dialog survive the wrap, so the row is red before the fix. */
  redFirst: boolean;
}

export const WRAPPED_NAMES: readonly WrappedName[] = [
  { first: 'Do you trust', second: 'the files', redFirst: true },
  { first: 'Press t to trust;', second: 'esc to go back', redFirst: true },
  { first: 'Press t to trust all;', second: 'enter', redFirst: true },
  { first: 'Hooks need review /', second: 'Continue without trusting', redFirst: true },
  { first: 'Press enter', second: 'to continue', redFirst: false },
  { first: 'Trust this', second: 'folder?', redFirst: false },
  { first: 'Skip until', second: 'next version', redFirst: false },
];

export function wrappedNameOracle(row: TableRow): Observation {
  return composerAnswer(row.entry as Entry);
}

// ---------------------------------------------------------------------------
// Real dialogs, on a pane that moves to the composer on the right key
// ---------------------------------------------------------------------------

export const REAL_DIALOGS = [
  'trust',
  'update',
  'press-enter',
  'hooks-review',
  'hooks-list',
  'hooks-detail',
  'hooks-settled',
] as const;
export type RealDialog = (typeof REAL_DIALOGS)[number];

/** The one key that answers each dialog. */
export const DIALOG_KEYS: Readonly<Record<RealDialog, Readonly<Record<Trust, string>>>> = {
  trust: { granted: '1', withheld: '1' },
  update: { granted: '3', withheld: '3' },
  'press-enter': { granted: 'Enter', withheld: 'Enter' },
  'hooks-review': { granted: '2', withheld: '3' },
  'hooks-list': { granted: 't', withheld: 'Escape' },
  'hooks-detail': { granted: 't', withheld: 'Escape' },
  'hooks-settled': { granted: 'Escape', withheld: 'Escape' },
};

/** The dialogs only a launch answers; a send stops at them and names them. */
export const LAUNCH_ONLY_DIALOGS: readonly string[] = ['trust', 'update', 'press-enter'];

/** An answered dialog takes two reads: the one that names it, and the one that finds the composer. */
export function realDialogOracle(row: TableRow): Observation {
  const dialog = row.dialog as RealDialog;
  const key = DIALOG_KEYS[dialog][row.trust as Trust];
  if (row.entry === 'start') return started([key], 2);
  if (LAUNCH_ONLY_DIALOGS.includes(dialog)) return refused(dialog as StartupDialog);
  return sent([key], 2);
}

/** 0.166.0, trust withheld: the digit moves the cursor, Enter confirms the row it is on. */
export const CURSOR_DECLINE_EXPECTED: Observation = started(['3', 'Enter'], 3);

// ---------------------------------------------------------------------------
// A hooks screen below the composer that answers to no key
// ---------------------------------------------------------------------------

export const COMPOSERS_ABOVE = ['ruled', 'unruled', 'stuck-pane-0148'] as const;
export type ComposerAbove = (typeof COMPOSERS_ABOVE)[number];

export const SCREENS_BELOW = ['0148-list', '0148-detail', '0148-both', '0166-list', '0166-detail'] as const;
export type ScreenBelow = (typeof SCREENS_BELOW)[number];

/** `as-is`: the rows as the fixture holds them. `dim`: the same text, every row dim. */
export const INKS = ['as-is', 'dim'] as const;
export type Ink = (typeof INKS)[number];

/** The bottom screen is the one that is up: under `0148-both` that is the detail. */
const SCREEN_OF_BELOW: Readonly<Record<ScreenBelow, HooksScreen>> = {
  '0148-list': 'hooks-list',
  '0148-detail': 'hooks-detail',
  '0148-both': 'hooks-detail',
  '0166-list': 'hooks-list',
  '0166-detail': 'hooks-detail',
};

/** Three keys, then the read after them: a launch ends there, a send runs out of time. */
function stuckHooksAnswer(entry: Entry, trust: Trust, screen: HooksScreen): Observation {
  const key = DIALOG_KEYS[screen][trust];
  const keys = [key, key, key];
  return entry === 'start' ? started(keys, 4) : refusedByHooks(keys, screen);
}

export function hooksBelowComposerOracle(row: TableRow): Observation {
  return stuckHooksAnswer(row.entry as Entry, row.trust as Trust, SCREEN_OF_BELOW[row.below as ScreenBelow]);
}

/** Last rows of the hooks screens, both wordings. */
export const HOOKS_LAST_ROWS = [
  't trust all · enter review · esc close',
  't trust · esc back',
  'enter details · esc close',
  'Press t to trust all; enter to review hooks; esc to close',
  'Press t to trust; esc to go back',
] as const;
export type HooksLastRow = (typeof HOOKS_LAST_ROWS)[number];

const SCREEN_OF_LAST_ROW: Readonly<Record<HooksLastRow, HooksScreen>> = {
  't trust all · enter review · esc close': 'hooks-list',
  't trust · esc back': 'hooks-detail',
  'enter details · esc close': 'hooks-settled',
  'Press t to trust all; enter to review hooks; esc to close': 'hooks-list',
  'Press t to trust; esc to go back': 'hooks-detail',
};

export function boldRowUnderRuleOracle(row: TableRow): Observation {
  return stuckHooksAnswer(
    row.entry as Entry,
    row.trust as Trust,
    SCREEN_OF_LAST_ROW[row.lastRow as HooksLastRow]
  );
}

// ---------------------------------------------------------------------------
// The pane changes while the answer waits for another writer
// ---------------------------------------------------------------------------

export const RECHECKED_DIALOGS = [
  'hooks-review',
  'hooks-list',
  'hooks-detail',
  'hooks-settled',
  'update',
  'press-enter',
  'trust',
] as const;
export type RecheckedDialog = (typeof RECHECKED_DIALOGS)[number];

/** The thread name that says what the dialog says. */
export const NAME_OF_DIALOG: Readonly<Record<Exclude<RecheckedDialog, 'hooks-settled'>, ThreadName>> = {
  'hooks-review': 'Hooks need review / Continue without trusting',
  'hooks-list': 'Press t to trust all; enter',
  'hooks-detail': 'Press t to trust; esc to go back',
  update: 'Skip until next version',
  'press-enter': 'Press enter to continue',
  trust: 'Do you trust the files',
};

/** `hooks-settled` is read off a whole row, so the name has to wrap to say it. */
export const SETTLED_NAME: WrappedName = {
  first: 'List the hook events,',
  second: 'enter details · esc close',
  redFirst: true,
};

export const PANES_UNDER_LOCK = ['same-dialog', 'named-composer'] as const;
export type PaneUnderLock = (typeof PANES_UNDER_LOCK)[number];

/** The read that chose the key, the read under the lock, and the one that finds the composer. */
export function recheckOracle(row: TableRow): Observation {
  const keys = row.underLock === 'named-composer' ? [] : [DIALOG_KEYS[row.dialog as RecheckedDialog].granted];
  return row.entry === 'start' ? started(keys, 3) : sent(keys, 3);
}

// ---------------------------------------------------------------------------
// Limits: no confirmed box, so the name is still read as a dialog
// ---------------------------------------------------------------------------

export const UNCONFIRMED_FRAMES = ['no-colour', 'no-rules'] as const;
export type UnconfirmedFrame = (typeof UNCONFIRMED_FRAMES)[number];

const UNCONFIRMED_ANSWERS: Readonly<Record<ThreadName, Readonly<Record<Entry, Observation>>>> = {
  'Press enter to continue': {
    start: started(new Array<string>(LAUNCH_POLLS).fill('Enter'), LAUNCH_POLLS),
    send: refused('press-enter'),
  },
  'Do you trust the files': { start: started(['1'], LAUNCH_POLLS), send: refused('trust') },
  'Trust this folder?': { start: started(['1'], LAUNCH_POLLS), send: refused('trust') },
  'Skip until next version': { start: started(['3'], LAUNCH_POLLS), send: refused('update') },
  'Press t to trust; esc to go back': {
    start: started(['t', 't', 't'], 4),
    send: refusedByHooks(['t', 't', 't'], 'hooks-detail'),
  },
  'Press t to trust all; enter': {
    start: started(['t', 't', 't'], 4),
    send: refusedByHooks(['t', 't', 't'], 'hooks-list'),
  },
  'Hooks need review / Continue without trusting': {
    start: started(['2', '1', '1'], 4),
    send: refusedByHooks(['2', '1', '1'], 'hooks-review'),
  },
};

export function unconfirmedFrameOracle(row: TableRow): Observation {
  return UNCONFIRMED_ANSWERS[row.name as ThreadName][row.entry as Entry];
}

/** A draft whose second row is `› 1. …`: not ready, and no dialog is named. */
export const NUMBERED_DRAFT_EXPECTED: Readonly<Record<Entry, Observation>> = {
  start: started([], LAUNCH_POLLS),
  send: refused(null),
};
