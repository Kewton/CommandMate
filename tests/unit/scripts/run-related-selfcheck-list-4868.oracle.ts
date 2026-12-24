/**
 * Reference reading of "may the self-check list be printed, and which commands stay forbidden"
 * (Issue #4868). Written by hand from the plan; it imports one type and no code.
 *
 *   - anything not committed, or ignored code, under src/, tests/ or scripts/ → exit 3, no byte on stdout
 *   - elsewhere it does not stop the list; an uncommitted path is named on stderr, an ignored one is not
 *   - `status.showUntrackedFiles` changes nothing
 */

import type { TableRow } from '../../helpers/table-test';

export const STATES = ['clean', 'untracked', 'modified', 'staged', 'deleted', 'renamed', 'ignored'] as const;
export type State = (typeof STATES)[number];

/** `docs` stands for every place outside the three. */
export const PLACES = ['docs', 'src', 'tests', 'scripts'] as const;
export type Place = (typeof PLACES)[number];

export const UNTRACKED_SETTINGS = ['default', 'no'] as const;

export interface Observed {
  exit: number;
  stdout: 'list' | 'empty' | 'partial';
  /** What stderr says about the file: commit it, `git add -f` it, a note only, or nothing. */
  says: 'commit' | 'add -f' | 'note' | 'nothing';
}

export function stateOracle(row: TableRow): Observed {
  const state = row.state as State;
  if (state === 'clean') return { exit: 0, stdout: 'list', says: 'nothing' };
  if (row.place === 'docs') {
    return { exit: 0, stdout: 'list', says: state === 'ignored' ? 'nothing' : 'note' };
  }
  return { exit: 3, stdout: 'empty', says: state === 'ignored' ? 'add -f' : 'commit' };
}

const TOOL = 'node scripts/run-related-unit-tests.mjs';

export interface FormCase {
  label: string;
  command: string;
  /** On the list of commands a worker is told not to run. */
  listed: boolean;
  /** The tool itself answers exit 2, starts nothing and writes nothing. */
  refused: boolean;
}

/** Every form the old entry (`TOOL`, matched by its head) used to forbid. Only one may now be neither. */
export const OLD_FORBIDDEN_ENTRY = TOOL;
export const FORMS: readonly FormCase[] = [
  { label: '--base', command: `${TOOL} --base origin/develop`, listed: true, refused: false },
  { label: '--write-baseline', command: `${TOOL} --write-baseline --source x`, listed: true, refused: false },
  { label: 'no argument', command: TOOL, listed: false, refused: true },
  { label: 'an unknown argument', command: `${TOOL} --nope`, listed: false, refused: true },
  { label: 'the new mouth', command: `${TOOL} --list-selfcheck --base origin/develop`, listed: false, refused: false },
  { label: 'the new mouth, one argument too many', command: `${TOOL} --list-selfcheck --base origin/develop x`, listed: false, refused: true },
  { label: 'the new mouth without --base', command: `${TOOL} --list-selfcheck`, listed: false, refused: true },
  {
    label: 'the new mouth, then --write-baseline',
    command: `${TOOL} --list-selfcheck --base origin/develop --write-baseline`,
    listed: false,
    refused: true,
  },
  // Its head is the fourth entry, so it is on the list as well.
  {
    label: '--write-baseline, then the new mouth',
    command: `${TOOL} --write-baseline --list-selfcheck --base origin/develop`,
    listed: true,
    refused: true,
  },
];

/** The last line of a whole list. Without it, or without exit 0, vitest must not start. */
export const LAST_LINE = 'tests/unit/docs';

/**
 * How the tool can end, and what is left of it (I3). `exit` is the tool's own; `last` says the list has its
 * last line; `starts` says the goal's one-line command starts vitest; `green` says that command ends with 0.
 *
 * Only a whole list may start vitest. The tool answers 2 when it ended without a list (3 stays 3, a signal
 * stays 128 + its number). In the last three the tool cannot answer: its `exit` listener is gone, skipped or
 * never set. There the missing last line alone keeps vitest from starting.
 */
export const ENDINGS = {
  normal: 'the list is written',
  uncommitted: 'an untracked file under src/',
  throws: "vitest's API throws",
  'never settles': 'a promise that never settles',
  'exit(0) midway': 'process.exit(0) while the related set is collected',
  'throws, then exit(0)': 'it throws, and something else calls process.exit(0) before the end',
  'error swallowed': 'an exception another listener swallows, and nothing left to wait for',
  'late listener sets 0': 'an exit listener added later sets process.exitCode = 0',
  SIGTERM: 'a SIGTERM while the related set is collected',
  'write cut short': 'the file size limit cuts the list',
  'listeners removed': "process.removeAllListeners('exit'), then nothing left to wait for",
  'reallyExit(0)': 'process.reallyExit(0): no exit listener is called',
  'through a symlink': 'the tool called by an absolute path through a symlink: its main is not called',
} as const;
export type Ending = keyof typeof ENDINGS;

export interface Ended {
  exit: number;
  last: boolean;
  starts: boolean;
  green: boolean;
}

export function endingOracle(row: TableRow): Ended {
  const nothing = { last: false, starts: false, green: false };
  switch (row.ending as Ending) {
    case 'normal':
      return { exit: 0, last: true, starts: true, green: true };
    case 'uncommitted':
      return { exit: 3, ...nothing };
    case 'SIGTERM':
      return { exit: 143, ...nothing };
    case 'listeners removed':
    case 'reallyExit(0)':
    case 'through a symlink':
      return { exit: 0, ...nothing };
    default:
      return { exit: 2, ...nothing };
  }
}

/** The first self-check command of the goal, to the character. */
export const SELF_CHECK_LINE =
  'L=$(mktemp) && node scripts/run-related-unit-tests.mjs --list-selfcheck --base origin/develop > "$L" && [ "$(tail -n 1 "$L")" = tests/unit/docs ] && xargs npx vitest run < "$L"';

/** Past misses that walk the tree: in the list whatever the diff is. */
export const PAST_MISSES = [
  'tests/unit/lib/brief/brief-call-chain-forms-4224.test.ts',
  'tests/unit/helpers/dead-pid-4544.test.ts',
  'tests/unit/config/tmux-live-test-safety.test.ts',
  'tests/unit/components/ui/body-scroll-lock-4424.test.tsx',
  'tests/unit/lib/mem/write-entrances-recreate-4221.test.ts',
  'tests/unit/hooks/useSessionsDefaultFilter-4388.test.ts',
  'tests/unit/session/send-guard-structured-1737.test.ts',
] as const;
