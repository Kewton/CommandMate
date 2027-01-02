/**
 * The table of Issue #5062: what the OpenCode V2 startup sweep does with one
 * instance's files — the oracle of `reattach-owner-5062.test.ts`.
 *
 * Hand-written from the decision table of the Issue, not read off the product.
 * The one cell that deletes is `own` x `absent`, and only when nothing on the
 * instance's port accepts its password. Every other cell keeps the files, and
 * counts why.
 *
 * | mark      | present    | absent                             | unknown       |
 * |-----------|------------|------------------------------------|---------------|
 * | own       | join       | sweep; `keep-unknown` when served  | keep-unknown  |
 * | other     | keep-other | keep-other                         | keep-other    |
 * | none      | join       | keep-unmarked                      | keep-unmarked |
 * | port-only | join (*)   | keep-unmarked                      | keep-unmarked |
 *
 * (*) tried as before, and cannot succeed: there is no password to join with.
 *
 * This file imports nothing — neither the product nor another test.
 *
 * Not a test file: vitest collects `*.test.*` only.
 */

/** Whose mark the password file carries; `port-only` has no password file at all. */
export const MARKS = ['own', 'other', 'none', 'port-only'] as const;
export type Mark = (typeof MARKS)[number];

/** What tmux said about the instance's session. */
export const PANES = ['present', 'absent', 'unknown'] as const;
export type Pane = (typeof PANES)[number];

/** Whether the server on the instance's port accepts the instance's password. */
export const SERVERS = ['ours', 'not-ours'] as const;
export type ServerAnswer = (typeof SERVERS)[number];

/** The names the table's one instance is stored under, and a bystander the sweep never reads. */
export const TABLE_WORKTREE_ID = 'wt-5062-table';
export const TABLE_PASSWORD_FILE = `${TABLE_WORKTREE_ID}:opencode-v2.pw`;
export const TABLE_PORT_FILE = 'ports.json';
export const TABLE_BYSTANDER_FILE = `${TABLE_WORKTREE_ID}:opencode-v2.pw.0a1b2c.session`;

type Verdict = 'join' | 'sweep-unless-served' | 'keep-other' | 'keep-unmarked' | 'keep-unknown';

const VERDICTS: Record<Mark, Record<Pane, Verdict>> = {
  own: { present: 'join', absent: 'sweep-unless-served', unknown: 'keep-unknown' },
  other: { present: 'keep-other', absent: 'keep-other', unknown: 'keep-other' },
  none: { present: 'join', absent: 'keep-unmarked', unknown: 'keep-unmarked' },
  'port-only': { present: 'join', absent: 'keep-unmarked', unknown: 'keep-unmarked' },
};

/** What one row of the table observes. */
export interface SweepObservation {
  /** Every name in the state directory afterwards, and whether its bytes are the ones before. */
  files: Record<string, boolean>;
  report: { known: number; candidates: number; reattached: number; swept: number };
  kept: { keptOther: number; keptUnmarked: number; keptUnknown: number };
  /** The worktrees `resume` was called for. */
  resumed: string[];
}

export function sweepOracle(row: Record<string, unknown>): SweepObservation {
  const mark = row.mark as Mark;
  const cell = VERDICTS[mark][row.pane as Pane];
  const verdict =
    cell === 'sweep-unless-served' ? (row.server === 'ours' ? 'keep-unknown' : 'sweep') : cell;

  const files: Record<string, boolean> = { [TABLE_BYSTANDER_FILE]: true };
  if (verdict !== 'sweep') {
    files[TABLE_PORT_FILE] = true;
    if (mark !== 'port-only') files[TABLE_PASSWORD_FILE] = true;
  }

  return {
    files,
    report: {
      known: 1,
      candidates: verdict === 'join' ? 1 : 0,
      reattached: verdict === 'join' && mark !== 'port-only' ? 1 : 0,
      swept: verdict === 'sweep' ? 1 : 0,
    },
    kept: {
      keptOther: verdict === 'keep-other' ? 1 : 0,
      keptUnmarked: verdict === 'keep-unmarked' ? 1 : 0,
      keptUnknown: verdict === 'keep-unknown' ? 1 : 0,
    },
    resumed: verdict === 'join' ? [TABLE_WORKTREE_ID] : [],
  };
}
