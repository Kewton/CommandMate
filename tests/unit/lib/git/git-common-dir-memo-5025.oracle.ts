/**
 * What the remembered reading of a common dir must answer the second time, and how
 * many gits it may start for it (Issue #5025). Written by hand from the measured
 * answers of git 2.49; it imports one type and no code.
 *
 *   - nothing that decides the membership changed: the same answer, no git
 *   - anything that decides it changed: one git, and exactly what git says now
 *   - what git says when a repository stops being one depends on where it is: alone
 *     (no repository), inside another one (the outer one), a linked worktree (it was
 *     a member, and git cannot say of what: a failure)
 */

import type { TableRow } from '../../../helpers/table-test';

/** Where the directory asked about stands. */
export const FORMS = ['main', 'nested', 'linked'] as const;
export type Form = (typeof FORMS)[number];

/** What happens between the first and the second reading. */
export const CHANGES = [
  'none',
  'branch-switch',
  'new-commit',
  'head-gone',
  'head-garbage',
  'refs-gone',
  'objects-gone',
  'objects-noaccess',
  'config-broken',
  'config-worktree-broken',
  'path-replaced',
  'dotgit-gone',
  'dotgit-repointed',
  'commondir-changed',
] as const;
export type Change = (typeof CHANGES)[number];

export interface MemoObserved {
  /** The first reading: always the common dir the directory starts with. */
  first: string;
  /** `same` (that common dir), `other`, `outer`, `not-repository` or `failed`. */
  answer: string;
  /** How many gits the second reading started. */
  asked: number;
}

const second = (answer: string, asked: number): MemoObserved => ({ first: 'same', answer, asked });

/** The git dir is no longer one: git walks up from it, or gives up for a linked worktree. */
const NO_LONGER_A_GIT_DIR: Readonly<Record<Form, string>> = {
  main: 'not-repository',
  nested: 'outer',
  linked: 'failed',
};

/** `.git` itself is gone: a linked worktree is then a plain directory. */
const NO_DOT_GIT: Readonly<Record<Form, string>> = {
  main: 'not-repository',
  nested: 'outer',
  linked: 'not-repository',
};

export function commonDirMemoOracle(row: TableRow): MemoObserved {
  const form = row.form as Form;
  const change = row.change as Change;
  switch (change) {
    case 'none':
    case 'new-commit':
      return second('same', 0);
    case 'branch-switch':
      return second('same', 1);
    case 'head-gone':
    case 'head-garbage':
    case 'refs-gone':
    case 'objects-gone':
    case 'objects-noaccess':
      return second(NO_LONGER_A_GIT_DIR[form], 1);
    case 'config-broken':
    case 'config-worktree-broken':
      return second('failed', 1);
    case 'dotgit-gone':
      return second(NO_DOT_GIT[form], 1);
    case 'path-replaced':
    case 'dotgit-repointed':
    case 'commondir-changed':
      return second('other', 1);
    default:
      throw new Error(`unknown change: ${String(change)}`);
  }
}
