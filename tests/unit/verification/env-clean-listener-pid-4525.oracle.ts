/**
 * The reference reading of table T1 (Issue #4525, design v2 §2-1): what env-clean decides about
 * a listener whose key (`tcp/<port>`) the baseline already had, once the pids on it are counted.
 *
 * It does not import src/. The rows are written out as the design states them:
 *
 *   - "added" is counted by key **and** pid (M1): a pid on a baseline key that the baseline did
 *     not record is an added process, judged by its own launch mark only (M2). It is excused
 *     (`other`, the ignored list) only when every added pid carries a verified mark shown to be
 *     another worktree's; otherwise it is a violation (`added`), owner `self` when the mark
 *     names this worktree and `unattributed` for every other way the mark falls short.
 *   - The anchor of the judged entry is the first added pid's, never the baseline pid's (7′).
 *   - A pid set that cannot be observed is not "the same" (M1′): a baseline entry with no
 *     `marks` field (written before #4433) is compared by key as before (row 14; its note is
 *     held by a separate test, not here), whatever the current side holds (14u: kept so the
 *     existing fixtures keep their expectations, design §5); a baseline whose marks are null,
 *     an empty list or whose pid is not a number makes every current pid added (15, 15e, 16);
 *     a current entry whose marks are empty, missing, not a list or carry a pid that is not a
 *     number makes the probe `unknown` (17, 18, 17o, 17p).
 *   - Pids that left a baseline key are out of scope (D3): row 19 stays clean.
 *
 * Every other probe of the row's snapshots is empty, so the diff's status is the listener's.
 * `pids` is what the change line names (`pid=<n>[,<n>…]`), in the order the probe listed them.
 */

export const ROW_IDS = [
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  "7'",
  '8',
  '9',
  '9a',
  '9b',
  '9c',
  '10',
  '11',
  '11u',
  '12',
  '13',
  '14',
  '14u',
  '15',
  '15e',
  '16',
  '17',
  '17o',
  '17p',
  '18',
  '19',
] as const;

export type RowId = (typeof ROW_IDS)[number];

/** The pids the rows use: A was there at task start, B and C came during it. */
export const PID_A = 4001;
export const PID_B = 4002;
export const PID_C = 4003;

export interface ListenerOutcome {
  /** The whole diff's status. */
  status: 'clean' | 'violated' | 'unknown';
  /** Which list of the listeners probe holds the key's change; `none` when neither does. */
  place: 'added' | 'ignoredAdded' | 'none';
  /** The pids the change line names; empty when there is no change. */
  pids: number[];
  /** The change's owner; null when there is no change. */
  owner: 'self' | 'other' | 'unattributed' | null;
}

const NONE: ListenerOutcome = { status: 'clean', place: 'none', pids: [], owner: null };
const UNKNOWN: ListenerOutcome = { status: 'unknown', place: 'none', pids: [], owner: null };

const violated = (pids: number[], owner: 'self' | 'unattributed' = 'unattributed'): ListenerOutcome => ({
  status: 'violated',
  place: 'added',
  pids,
  owner,
});

const excused = (pids: number[]): ListenerOutcome => ({
  status: 'clean',
  place: 'ignoredAdded',
  pids,
  owner: 'other',
});

const EXPECTED: Record<RowId, ListenerOutcome> = {
  // A key the baseline did not have: judged as before.
  '1': violated([PID_B]),
  '2': excused([PID_B]),
  // The same pid set: nothing was added, whatever happened to the marks.
  '3': NONE,
  '4': NONE,
  // {A} → {A,B}: B is judged by B's mark alone.
  '5': violated([PID_B]),
  '6': violated([PID_B]),
  '7': excused([PID_B]),
  "7'": excused([PID_B]),
  '8': violated([PID_B]),
  '9': violated([PID_B], 'self'),
  '9a': violated([PID_B]),
  '9b': violated([PID_B]),
  '9c': violated([PID_B]),
  // {A} → {B}: a restart is an added pid too (the price of H1).
  '10': excused([PID_B]),
  '11': violated([PID_B]),
  '11u': violated([PID_B]),
  // {A} → {B,C}: excused only when every added pid is shown to be another worktree's.
  '12': violated([PID_B, PID_C]),
  '13': excused([PID_B, PID_C]),
  // M1′: what cannot be observed is not "the same".
  '14': NONE,
  // 14u keeps the expectations of the existing fixtures (design §5): an old baseline is
  // compared by key whatever the current side holds.
  '14u': NONE,
  '15': violated([PID_B]),
  // An empty baseline list knows no pid: every current pid is added.
  '15e': violated([PID_A, PID_B]),
  '16': violated([PID_A, PID_B]),
  '17': UNKNOWN,
  '17o': UNKNOWN,
  '17p': UNKNOWN,
  '18': UNKNOWN,
  // D3: a pid leaving a baseline key is out of scope.
  '19': NONE,
};

export function listenerPidOracle(row: Record<string, unknown>): ListenerOutcome {
  const expected = EXPECTED[row.row as RowId];
  return { ...expected, pids: [...expected.pids] };
}

/**
 * Row 14's note, as the report prints it after `    · ` (a line wait-verify's `envCleanItems`
 * does not read as an item).
 */
export const OLD_BASELINE_NOTE = (key: string): string =>
  `${key}: pids not compared — the baseline predates #4433 and recorded no marks, so only the key was compared`;

/** The listeners probe's reason (and, when another change made it violated, its note) for an unobservable key. */
export const UNOBSERVABLE = (key: string, why: string): string =>
  `current listener pids unobservable on a key the baseline had: ${key} (${why}) — ` +
  'the processes on it cannot be compared with the baseline';
