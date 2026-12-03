/**
 * The reference reading of "ask --headless when the machine lock cannot be taken" (Issue #4723).
 *
 * It does not import src/: the lines are written out here as the issue and its brief state them —
 *
 *   - the lock is free: agy runs once, exit 0, stderr names the conversation, the lock is gone after;
 *   - another holder with an owner record: exit 35, the one HEADLESS_BUSY line with `held by <owner>`;
 *   - another holder without a record (`heldBy` null): exit 35, the HEADLESS_BUSY line without `held by`;
 *   - the lock directory cannot be read (K7 of #4698, an `unknown` the lock core returns): exit 1;
 *   - the lock root cannot be written (the lock core throws EACCES making the queue): exit 1, and
 *     the same two lines — never Node's raw error and its stack (the #4723 bug);
 *   - the lock core throws an error without `code` / `path`: the same, naming its first line.
 *
 * In every way the lock is not taken, agy is not started. `<lockRoot>` stands for the private lock
 * root of the row (`CM_VERIFY_LOCK_ROOT`); the test writes its own root back as that text.
 */

import os from 'node:os';

export type LockState =
  | 'free'
  | 'held-owner'
  | 'held-no-owner'
  | 'unreadable-lock-dir'
  | 'root-not-writable'
  | 'throw-no-code';

export const LOCK_STATES: readonly LockState[] = [
  'free',
  'held-owner',
  'held-no-owner',
  'unreadable-lock-dir',
  'root-not-writable',
  'throw-no-code',
];

/** What one row observes of one `ask --headless`. */
export interface LockOutcome {
  exit: number;
  /** stderr, line by line, with the lock root written as `<lockRoot>` (the notice lines left out). */
  stderr: string[];
  /** stderr lines that are a stack frame (`    at …`). */
  stackLines: number;
  /** The fake agy's launches. */
  launches: number;
  /** Whether `<lockRoot>/agy-headless.lock` is there after the ask (the ask released what it took). */
  lockDirAfter: boolean;
}

const LOCK = 'agy-headless';
const CONVERSATION = '6f1c2a9e-1b7d-4c3a-9e1f-0a2b3c4d5e6f';

/** The two lines of a lock that could not be read or taken. */
function unreadable(reason: string): string[] {
  return [
    `Error: the lock ${LOCK} could not be read (${reason}). Nothing was started.`,
    'Check that <lockRoot> and what is in it belong to you and are writable (ls -la <lockRoot>), then ask again.',
  ];
}

function busy(heldBy: string | null): string[] {
  return [
    `Error [HEADLESS_BUSY]: another ask --headless is running on this machine (lock ${LOCK}`
      + `${heldBy ? `, held by ${heldBy}` : ''}). Nothing was started; ask again once it has ended.`,
  ];
}

export function askHeadlessLockOracle(row: Record<string, unknown>): LockOutcome {
  const state = row.lock as LockState;
  switch (state) {
    case 'free':
      return { exit: 0, stderr: [`conversation: ${CONVERSATION}`], stackLines: 0, launches: 1, lockDirAfter: false };
    case 'held-owner':
      // The test itself holds it: the owner record is this process on this host.
      return { exit: 35, stderr: busy(`pid ${process.pid} on ${os.hostname()}`), stackLines: 0, launches: 0, lockDirAfter: true };
    case 'held-no-owner':
      return { exit: 35, stderr: busy(null), stackLines: 0, launches: 0, lockDirAfter: true };
    case 'unreadable-lock-dir':
      return {
        exit: 1,
        stderr: unreadable(`EACCES at <lockRoot>/${LOCK}.lock/owner`),
        stackLines: 0,
        launches: 0,
        lockDirAfter: true,
      };
    case 'root-not-writable':
      return {
        exit: 1,
        stderr: unreadable(`EACCES at <lockRoot>/${LOCK}.queue`),
        stackLines: 0,
        launches: 0,
        lockDirAfter: false,
      };
    case 'throw-no-code':
      // The test's throw is `new Error('the lock core failed\nwith a second line')`.
      return { exit: 1, stderr: unreadable('the lock core failed'), stackLines: 0, launches: 0, lockDirAfter: false };
  }
  throw new Error(`unknown lock state: ${String(state)}`);
}
