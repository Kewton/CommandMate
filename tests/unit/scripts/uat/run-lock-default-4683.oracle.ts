/**
 * The reference reading of "where the run lock lives" (Issue #4683, I1).
 *
 * It does not import src/: the answer is written out here as the issue and its brief state it —
 *
 *   - K2: a non-empty `CM_RUN_LOCK_DIR` is the lock directory, as it has always been;
 *   - K1: otherwise (unset or empty) the lock directory is the one fixed path
 *     `/tmp/commandmate-run.lock`, for bash `run_lock_dir` and TS `runLockDir` alike — TMPDIR
 *     and `os.tmpdir()` play no part. Two callers with different TMPDIRs (a launchd job, a shell,
 *     a test runner) must meet at the same lock.
 *
 * A row's values are symbolic: `<sandbox>` stands for the row's private temp dir, which the test
 * writes back as that text before comparing.
 */

/** The value every caller defaults to (K1). */
export const DEFAULT_RUN_LOCK_DIR = '/tmp/commandmate-run.lock';

/** An axis value that means "not in the environment at all". */
export const UNSET = '(unset)';

/** TMPDIR of the row: unset, `/tmp`, `/tmp/` (trailing slash), and a dir that is not /tmp (with and without the slash). */
export const TMPDIR_VALUES: readonly string[] = [UNSET, '/tmp', '/tmp/', '<sandbox>', '<sandbox>/'];

/** CM_RUN_LOCK_DIR of the row: unset, empty, and a non-empty path. */
export const CM_RUN_LOCK_DIR_VALUES: readonly string[] = [UNSET, '', '<sandbox>/override.lock'];

/** What one row observes: the bash and the TS answer, each as a column. */
export interface RunLockDirOutcome {
  run_lock_dir: string;
  runLockDir: string;
}

export function runLockDirOracle(row: Record<string, unknown>): RunLockDirOutcome {
  const configured = row.CM_RUN_LOCK_DIR as string;
  const dir = configured !== UNSET && configured !== '' ? configured : DEFAULT_RUN_LOCK_DIR;
  return { run_lock_dir: dir, runLockDir: dir };
}
