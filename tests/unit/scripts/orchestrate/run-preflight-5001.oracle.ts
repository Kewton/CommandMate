/**
 * The reference reading of the run preflight's answer (Issue #5001).
 *
 * It imports nothing. The rule, as the specification states it:
 *
 *   1. a name that cannot be read, or a branch that cannot be read without an override: 61;
 *   2. else a name that disagrees, or a branch that is behind or diverged without an override: 63;
 *   3. else 0.
 *
 * Every row is read and shown whatever the others say. An override is for `base` alone: the answer
 * itself never changes, the reason stays in the output, and it is `used` only where it was needed.
 *
 * What the axis values stand for:
 *
 *   | branch     | the worktree                                         | base                 |
 *   |------------|------------------------------------------------------|----------------------|
 *   | contains   | a commit of its own on top of develop                | ok, contains         |
 *   | behind     | no commit of its own, develop is one ahead           | mismatch, behind     |
 *   | diverged   | a commit of its own, develop is one ahead            | mismatch, diverged   |
 *   | unreadable | its origin is a place that does not exist            | unreadable           |
 *
 *   | names      | what is wrong                                        | row                  |
 *   |------------|------------------------------------------------------|----------------------|
 *   | none       | nothing                                              |                      |
 *   | record     | the log to be written is already there               | record: mismatch     |
 *   | contract   | there is no such file                                | contract: mismatch   |
 *   | path       | the list of worktrees has another place for the id   | path: mismatch       |
 *   | unreadable | the list of worktrees fails                          | path: unreadable     |
 *
 * A row that disagrees names the value that was given and the value that is there. Places and shas
 * differ from run to run, so they are written here as marks (`<head>`), which the test puts in the
 * place of the real values. A thing that is not there is the word {@link ABSENT}.
 */

export type Branch = 'contains' | 'behind' | 'diverged' | 'unreadable';
export type Names = 'none' | 'record' | 'contract' | 'path' | 'unreadable';
export type Override = 'none' | 'base';
export type RowName = 'base' | 'path' | 'head' | 'run-dir' | 'record' | 'contract' | 'task';

/** The reason every override carries. */
export const OVERRIDE_REASON = 'approved by the PM on 12-27';
/** `found`, when nothing is there. */
export const ABSENT = 'missing';

export interface Named {
  given: string | null;
  found: string | null;
  /** The line for people holds both values. */
  shown: boolean;
}

export interface RowObservation {
  name: string;
  answer: string;
  kind: string | null;
  override: string | null;
  used: boolean;
  /** Only for a row that disagrees. */
  named: Named | null;
}

export type RunPreflightObservation =
  | { missing: true }
  | {
      missing: false;
      exit: number | null;
      /** The `exit` field of the JSON. */
      reported: number | null;
      rows: RowObservation[];
    };

const shown = (given: string, found: string): Named => ({ given, found, shown: true });

const plain = (name: RowName, answer = 'ok', named: Named | null = null): RowObservation => ({
  name,
  answer,
  kind: null,
  override: null,
  used: false,
  named,
});

function baseRow(branch: Branch, override: Override): RowObservation {
  const reason = override === 'base' ? OVERRIDE_REASON : null;
  const used = override === 'base' && branch !== 'contains';
  const common = { name: 'base', override: reason, used };
  if (branch === 'contains') return { ...common, answer: 'ok', kind: 'contains', named: null };
  if (branch === 'unreadable') return { ...common, answer: 'unreadable', kind: null, named: null };
  return { ...common, answer: 'mismatch', kind: branch, named: shown('<head>', '<develop>') };
}

function pathRow(names: Names): RowObservation {
  if (names === 'path') return plain('path', 'mismatch', shown('<worktree>', '<elsewhere>'));
  return plain('path', names === 'unreadable' ? 'unreadable' : 'ok');
}

function exitOf(branch: Branch, names: Names, override: Override): number {
  const overridden = override === 'base';
  if (names === 'unreadable' || (branch === 'unreadable' && !overridden)) return 61;
  if (names !== 'none') return 63;
  return branch === 'contains' || overridden ? 0 : 63;
}

export function runPreflightOracle(row: Record<string, unknown>): RunPreflightObservation {
  const branch = row.branch as Branch;
  const names = row.names as Names;
  const override = row.override as Override;
  const exit = exitOf(branch, names, override);
  return {
    missing: false,
    exit,
    reported: exit,
    rows: [
      baseRow(branch, override),
      pathRow(names),
      plain('head'),
      plain('run-dir'),
      names === 'record' ? plain('record', 'mismatch', shown('<taken log>', '<taken log>')) : plain('record'),
      names === 'contract' ? plain('contract', 'mismatch', shown('<absent contract>', ABSENT)) : plain('contract'),
      plain('task'),
    ],
  };
}
