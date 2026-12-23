/**
 * The reference reading of "unit-related split into N groups" (Issue #4963).
 *
 * It imports nothing. The groups are written out by hand-checkable letters, one
 * line per (groups, files, records), never computed from the script:
 *
 *   - file k is `tests/unit/f<kk>.test.ts`; `|` separates the groups in launch
 *     order, and the numbers inside one group are in path order;
 *   - `recorded`: file k has a recorded duration of k seconds, so the heaviest
 *     goes first, to the lightest group; `none`: every file weighs the same, so
 *     the files are dealt in path order;
 *   - fewer files than groups start one group per file (I5), no file starts none.
 *
 * The rest follows from the group lines and the invariants of the issue:
 *   I1 the files run are all of them, whatever the number of groups
 *   I2 a group is one `vitest run <files>` under the inherited CI=true
 *   I3 a failing file fails the gate, by the same name and the same exit
 *   I4 no two groups share a TMPDIR, a report or a log, all of them run at once,
 *      and every file's duration of this run is kept afterwards: 500 ms each,
 *      never the value recorded before (whole seconds)
 */

export type Red = 'none' | 'one' | 'two';

export interface GroupsObservation {
  /** The groups started, in launch order, each with the files it was handed. */
  groups: string[][];
  /** How many were running at the same time. */
  together: number;
  /** Every file run, sorted. A file run twice is listed twice. */
  ran: string[];
  exit: number;
  /** The failing tests the script names, sorted. */
  failed: string[];
  /** The numbers (from 1) of the groups the script reports with an exit other than 0. */
  redGroups: number[];
  /** The different ways a group was run: the environment, then the flags. */
  how: string[];
  /** Files a group found already there, or lost, in the places meant to be its own. */
  collisions: string[];
  /** TMPDIRs, reports and logs left after the end. */
  left: string[];
  /** What the script's own store holds afterwards: each file and its duration (ms). */
  kept: Record<string, number>;
}

const GROUPS: Record<string, string> = {
  '1 group, 0 files, none': '',
  '1 group, 0 files, recorded': '',
  '1 group, 1 files, none': '1',
  '1 group, 1 files, recorded': '1',
  '1 group, 7 files, none': '1 2 3 4 5 6 7',
  '1 group, 7 files, recorded': '1 2 3 4 5 6 7',
  '1 group, 8 files, none': '1 2 3 4 5 6 7 8',
  '1 group, 8 files, recorded': '1 2 3 4 5 6 7 8',
  '1 group, 9 files, none': '1 2 3 4 5 6 7 8 9',
  '1 group, 9 files, recorded': '1 2 3 4 5 6 7 8 9',
  '1 group, 20 files, none': '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20',
  '1 group, 20 files, recorded': '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20',

  '4 group, 0 files, none': '',
  '4 group, 0 files, recorded': '',
  '4 group, 1 files, none': '1',
  '4 group, 1 files, recorded': '1',
  '4 group, 7 files, none': '1 5 | 2 6 | 3 7 | 4',
  '4 group, 7 files, recorded': '7 | 1 6 | 2 5 | 3 4',
  '4 group, 8 files, none': '1 5 | 2 6 | 3 7 | 4 8',
  '4 group, 8 files, recorded': '1 8 | 2 7 | 3 6 | 4 5',
  '4 group, 9 files, none': '1 5 9 | 2 6 | 3 7 | 4 8',
  '4 group, 9 files, recorded': '1 2 9 | 3 8 | 4 7 | 5 6',
  '4 group, 20 files, none': '1 5 9 13 17 | 2 6 10 14 18 | 3 7 11 15 19 | 4 8 12 16 20',
  '4 group, 20 files, recorded': '4 5 12 13 20 | 3 6 11 14 19 | 2 7 10 15 18 | 1 8 9 16 17',

  '8 group, 0 files, none': '',
  '8 group, 0 files, recorded': '',
  '8 group, 1 files, none': '1',
  '8 group, 1 files, recorded': '1',
  '8 group, 7 files, none': '1 | 2 | 3 | 4 | 5 | 6 | 7',
  '8 group, 7 files, recorded': '7 | 6 | 5 | 4 | 3 | 2 | 1',
  '8 group, 8 files, none': '1 | 2 | 3 | 4 | 5 | 6 | 7 | 8',
  '8 group, 8 files, recorded': '8 | 7 | 6 | 5 | 4 | 3 | 2 | 1',
  '8 group, 9 files, none': '1 9 | 2 | 3 | 4 | 5 | 6 | 7 | 8',
  '8 group, 9 files, recorded': '9 | 8 | 7 | 6 | 5 | 4 | 3 | 1 2',
  '8 group, 20 files, none': '1 9 17 | 2 10 18 | 3 11 19 | 4 12 20 | 5 13 | 6 14 | 7 15 | 8 16',
  '8 group, 20 files, recorded': '4 5 20 | 3 6 19 | 2 7 18 | 1 8 17 | 9 16 | 10 15 | 11 14 | 12 13',
};

/** The failing files. `one` is the last file; `two` are in two groups in every line above but those of 1 group. */
function redFiles(red: Red, files: number): number[] {
  if (red === 'one') return [files];
  if (red === 'two') return [2, 3];
  return [];
}

const fileName = (k: number): string => `tests/unit/f${k < 10 ? '0' : ''}${k}.test.ts`;

export function groupsOracle(row: Record<string, unknown>): GroupsObservation {
  const files = row.files as number;
  const line = GROUPS[`${row.groups as number} group, ${files} files, ${row.records as string}`];
  if (line === undefined) throw new Error(`no line for ${JSON.stringify(row)}`);
  const groups = line === '' ? [] : line.split(' | ').map((group) => group.split(' ').map(Number));
  const red = redFiles(row.red as Red, files);
  const all = Array.from({ length: files }, (_, i) => fileName(i + 1));
  return {
    groups: groups.map((group) => group.map(fileName)),
    together: groups.length,
    ran: all,
    exit: red.length > 0 ? 1 : 0,
    failed: red.map((k) => `${fileName(k)} > case of ${fileName(k)}`),
    redGroups: groups.flatMap((group, i) => (group.some((k) => red.includes(k)) ? [i + 1] : [])),
    how: files === 0 ? [] : ['CI=true NODE_ENV=test run --passWithNoTests --reporter=default --reporter=json --outputFile.json'],
    collisions: [],
    left: [],
    kept: Object.fromEntries(all.map((file) => [file, 500])),
  };
}
