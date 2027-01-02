/**
 * How `commandmate ls` and `commandmate peers` show a status kept while tmux
 * does not answer (Issue #5036): the axes and the expectations of the tables.
 *
 * Written by hand from the decided specification. Nothing here is computed from
 * the product, and nothing under `src/` is imported. Every clock time is written
 * twice, as the local parts it is built from and as the text it has to print, so
 * the expectations hold in any time zone.
 */

import type { AxisSpec, ExcludeSpec, TableRow } from '@tests/helpers/table-test';

export type State = 'waiting' | 'running' | 'ready' | 'idle';
const STATES: readonly State[] = ['waiting', 'running', 'ready', 'idle'];

export interface ClockTime {
  /** Epoch ms, as the server sends it. */
  at: number;
  /** What the CLI prints for it. */
  text: string;
}

/** Older than every time a session has: whatever prints it read the wrong entry. */
export const DECOY: ClockTime = { at: new Date(2026, 11, 31, 23, 59, 58).getTime(), text: '23:59:58' };
export const OLDER: ClockTime = { at: new Date(2027, 0, 1, 0, 5, 9).getTime(), text: '00:05:09' };
export const NEWER: ClockTime = { at: new Date(2027, 0, 1, 0, 5, 41).getTime(), text: '00:05:41' };

export const LS_HEADERS = ['ID', 'NAME', 'STATUS', 'REASON', 'DEFAULT', 'AUTO_YES'] as const;

// --- T1 and T5: one row of `ls`, two sessions ----------------------------------

const onOff = (name: string) => (value: unknown) => (value ? name : 'read');

export const LS_AXES: Record<string, AxisSpec> = {
  state1: { values: STATES, neutral: 'idle' },
  held1: { values: [false, true], neutral: false, label: onOff('held') },
  state2: { values: STATES, neutral: 'idle' },
  held2: { values: [false, true], neutral: false, label: onOff('held') },
  older: { values: ['first', 'second'], neutral: 'first' },
};

export const LS_EXCLUDE: readonly ExcludeSpec[] = [
  {
    when: (row) => row.older === 'second' && !(row.held1 && row.held2),
    reason: 'which of the two is older means something only when both are held',
  },
];

/** The time each session of the row was last confirmed; null on one that was just read. */
export function seatTimes(row: TableRow): { first: ClockTime | null; second: ClockTime | null } {
  const both = Boolean(row.held1 && row.held2);
  return {
    first: row.held1 ? (both && row.older === 'second' ? NEWER : OLDER) : null,
    second: row.held2 ? (both && row.older === 'first' ? NEWER : OLDER) : null,
  };
}

/** The word the row's STATUS has: the most urgent of the two sessions. */
export function foldedState(row: TableRow): State {
  return STATES.find((state) => row.state1 === state || row.state2 === state) as State;
}

/** The oldest time among the sessions that are not idle; null with none. */
function shownTime(row: TableRow): string | null {
  const { first, second } = seatTimes(row);
  const shown = [row.state1 === 'idle' ? null : first, row.state2 === 'idle' ? null : second];
  if (shown.includes(OLDER)) return OLDER.text;
  return shown.includes(NEWER) ? NEWER.text : null;
}

export interface LsRowSeen {
  headers: string[];
  cells: string[];
}

export function expectedLsRow(row: TableRow): LsRowSeen {
  const time = shownTime(row);
  const cells = ['wt-one', 'feature/one', foldedState(row), '-', 'claude', '-'];
  return time === null
    ? { headers: [...LS_HEADERS], cells }
    : { headers: [...LS_HEADERS, 'HELD_SINCE'], cells: [...cells, time] };
}

/** `ls` and the sidebar's row, given the same response: the same time, or none in both. */
export interface SurfacesSeen {
  ls: string | null;
  sidebar: string | null;
}

export function expectedSurfaces(row: TableRow): SurfacesSeen {
  const time = shownTime(row);
  return { ls: time, sidebar: time };
}

// --- T2: one row of `peers` ------------------------------------------------------

export type PeerValue = 'absent' | 'number' | 'string' | 'null' | 'not-a-date';

/** What the deciding entry carries as `heldSince`; no key at all for `absent`. */
export const PEER_VALUES: Record<Exclude<PeerValue, 'absent'>, unknown> = {
  number: OLDER.at,
  string: '2027-01-01T00:05:09.000Z',
  null: null,
  // Finite, and past the last moment a Date can hold.
  'not-a-date': 1e16,
};

const NOT_A_TIME = 'not an epoch time a clock can show, so the same as no field';

export const PEER_AXES: Record<string, AxisSpec> = {
  state: { values: STATES, neutral: 'idle' },
  value: {
    values: ['absent', 'number', 'string', 'null', 'not-a-date'],
    neutral: 'absent',
    alike: ['string', 'null', 'not-a-date'].map((value) => ({ value, reason: NOT_A_TIME })),
  },
  source: {
    values: ['instance', 'tool'],
    neutral: 'instance',
    alike: [{ value: 'tool', reason: 'one rule, whichever of the two entries decided the status' }],
  },
  who: { values: ['other', 'self'], neutral: 'other' },
};

export interface PeerSeen {
  /** The row of `--json`, whole. */
  json: Record<string, unknown>;
  /** The lines of the row in the text listing. */
  text: string[];
}

export function expectedPeer(row: TableRow): PeerSeen {
  const isSelf = row.who === 'self';
  const held = row.value === 'number' && row.state !== 'idle';
  const ask = isSelf ? null : 'commandmate ask wt-target --instance codex-2 "<request>"';
  return {
    json: {
      worktreeId: 'wt-target',
      instanceId: 'codex-2',
      cliTool: 'codex',
      alias: 'Codex 2',
      status: row.state,
      ...(held ? { heldSince: OLDER.at } : {}),
      isSelf,
      ask,
    },
    text: [
      `wt-target / codex-2${isSelf ? '  (you)' : ''}`,
      `  alias: Codex 2   tool: codex   status: ${row.state as State}${held ? '   held since: 00:05:09' : ''}`,
      ...(ask === null ? [] : [`  ${ask}`]),
    ],
  };
}

// --- T3: the whole table of `ls` ---------------------------------------------------

export const TABLE_AXES: Record<string, AxisSpec> = {
  held: { values: ['none', 'one', 'all'], neutral: 'none' },
  /** `beta`: `--id beta-`, which drops the only row held in `one`. */
  filter: { values: ['none', 'beta'], neutral: 'none' },
};

export interface TableSeen {
  lines: string[];
  /** Lines that end in a space. */
  trailing: number;
  /** Where each of the first six columns begins. */
  starts: number[];
}

const WHOLE_TABLE: Record<string, string[]> = {
  'none/none': [
    'ID       NAME       STATUS   REASON              DEFAULT  AUTO_YES',
    '-------  ---------  -------  ------------------  -------  -------------',
    'alpha-1  main       running  thinking_indicator  claude   off',
    'beta-1   develop    ready    input_prompt        claude   42:10',
    'beta-2   feature/x  waiting  prompt_detected     claude   off (codex-2)',
  ],
  'one/none': [
    'ID       NAME       STATUS   REASON              DEFAULT  AUTO_YES       HELD_SINCE',
    '-------  ---------  -------  ------------------  -------  -------------  ----------',
    'alpha-1  main       running  thinking_indicator  claude   off            00:05:09',
    'beta-1   develop    ready    input_prompt        claude   42:10          -',
    'beta-2   feature/x  waiting  prompt_detected     claude   off (codex-2)  -',
  ],
  'all/none': [
    'ID       NAME       STATUS   REASON              DEFAULT  AUTO_YES       HELD_SINCE',
    '-------  ---------  -------  ------------------  -------  -------------  ----------',
    'alpha-1  main       running  thinking_indicator  claude   off            00:05:09',
    'beta-1   develop    ready    input_prompt        claude   42:10          00:05:41',
    'beta-2   feature/x  waiting  prompt_detected     claude   off (codex-2)  00:05:41',
  ],
  'none/beta': [
    'ID      NAME       STATUS   REASON           DEFAULT  AUTO_YES',
    '------  ---------  -------  ---------------  -------  -------------',
    'beta-1  develop    ready    input_prompt     claude   42:10',
    'beta-2  feature/x  waiting  prompt_detected  claude   off (codex-2)',
  ],
  'all/beta': [
    'ID      NAME       STATUS   REASON           DEFAULT  AUTO_YES       HELD_SINCE',
    '------  ---------  -------  ---------------  -------  -------------  ----------',
    'beta-1  develop    ready    input_prompt     claude   42:10          00:05:41',
    'beta-2  feature/x  waiting  prompt_detected  claude   off (codex-2)  00:05:41',
  ],
};

export function expectedTable(row: TableRow): TableSeen {
  // The one held row is not printed, so the table is the one without any.
  const key = row.held === 'one' && row.filter === 'beta' ? 'none/beta' : `${row.held}/${row.filter}`;
  return {
    lines: WHOLE_TABLE[key],
    trailing: 0,
    starts: row.filter === 'beta' ? [0, 8, 19, 28, 45, 54] : [0, 9, 20, 29, 49, 58],
  };
}

// --- T4: named cases -----------------------------------------------------------------

/** One worktree whose only session is ready, with no time to show. */
export const PLAIN_TABLE = [
  'ID      NAME  STATUS  REASON  DEFAULT  AUTO_YES',
  '------  ----  ------  ------  -------  --------',
  'wt-one  main  ready   -       claude   -',
];

export const LONG_ID_TABLE = [
  'ID      NAME     STATUS  REASON  DEFAULT  AUTO_YES                               HELD_SINCE',
  '------  -------  ------  ------  -------  -------------------------------------  ----------',
  'wt-one  main     ready   -       claude   off (codex-a-rather-long-instance-id)  00:05:09',
  'wt-two  develop  idle    -       claude   off                                    -',
];

/** 01:21:33 in UTC is 10:21:33 in Tokyo. */
export const TOKYO: ClockTime = { at: Date.UTC(2027, 0, 1, 1, 21, 33), text: '10:21:33' };

// --- T6: the documents ------------------------------------------------------------------

export const DOC_TIME: ClockTime = { at: new Date(2027, 0, 1, 10, 21, 33).getTime(), text: '10:21:33' };

export const LS_EXAMPLE = [
  'ID           NAME     STATUS   REASON              DEFAULT  AUTO_YES  HELD_SINCE',
  '-----------  -------  -------  ------------------  -------  --------  ----------',
  'commandmate  develop  running  thinking_indicator  claude   1:05:33   10:21:33',
  'localllm     main     idle     -                   claude   off       -',
].join('\n');

export const PEERS_EXAMPLE = [
  'commandmate-issue-102 / codex',
  '  alias: Codex   tool: codex   status: ready   held since: 10:21:33',
  '  commandmate ask commandmate-issue-102 --instance codex "<request>"',
].join('\n');

export const GUIDES = {
  ja: 'docs/user-guide/cli-operations-guide.md',
  en: 'docs/en/user-guide/cli-operations-guide.md',
} as const;

/** What the four documents said before, and is no longer true. */
export const STALE: Record<string, RegExp> = {
  [GUIDES.ja]: /表には印が出ない/,
  [GUIDES.en]: /table has no mark for it/,
  'docs/features/sidebar-status-indicator.md': /表には印が出ません|`--json` にも出ません/,
  'docs/en/features/sidebar-status-indicator.md': /have no mark for this|does not have it in `--json` either/,
};

/** Scripts must not count on the columns, which change with the moment. */
export const SCRIPTS_SENTENCE = {
  ja: '列の数が時で変わるので、台本は `--json` か `--quiet` を使ってください',
  en: 'The number of columns changes with the moment, so a script should use `--json` or `--quiet`',
} as const;

/** That no time is no proof of a fresh reading, and the three other reasons for it. */
export const NO_TIME: Readonly<Record<'ja' | 'en', readonly string[]>> = {
  ja: [
    '時刻が無いことは「いま読めた」という意味ではありません',
    '最後の確認から 60 秒を過ぎた',
    '確かめた状態がまだ無い',
    'v0.66.0 より古い',
    '見分けられません',
  ],
  en: [
    'No time does not mean that the status was just read',
    '60 seconds have passed since the last confirmation',
    'nothing has been confirmed yet',
    'older than v0.66.0',
    'cannot tell which',
  ],
};
