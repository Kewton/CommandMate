/**
 * Issue #4683 (I1): the run lock's default place is one fixed path, `/tmp/commandmate-run.lock`.
 *
 * Before the fix, bash `run_lock_dir` (scripts/uat/run-lock.sh) and TS `runLockDir`
 * (src/lib/agent-health/run-lock.ts) built the default from TMPDIR / `os.tmpdir()`. Two callers
 * with different TMPDIRs (macOS gives each launchd job and shell its own /var/folders/… dir)
 * looked at two different locks, and both ran.
 *
 * One table (tests/helpers/table-test), axes TMPDIR × CM_RUN_LOCK_DIR. Each row runs the bash
 * `run_lock_dir` in a child bash with exactly that environment and the TS `runLockDir` in this
 * process with TMPDIR (and TEMP / TMP, which `os.tmpdir()` also reads) stubbed the same way. The
 * two answers are the row's two columns, held to the oracle (run-lock-default-4683.oracle.ts,
 * which does not import src/) — a red row's diff names the column that differed. Both columns
 * equal to the oracle is also K1 (bash and TS agree).
 *
 * K3: the table only asks for the path; nothing takes, makes or removes a lock. The last `it`
 * checks that the real `/tmp/commandmate-run.lock` is as it was when this file was collected
 * (there or not, and the same mtime).
 *
 * The sandbox is a `fs.mkdtempSync` dir under `os.tmpdir()`, removed in `afterAll`.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS, assertSubprocessCompleted } from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { runLockDir } from '@/lib/agent-health/run-lock';
import {
  CM_RUN_LOCK_DIR_VALUES,
  DEFAULT_RUN_LOCK_DIR,
  TMPDIR_VALUES,
  UNSET,
  runLockDirOracle,
  type RunLockDirOutcome,
} from './run-lock-default-4683.oracle';

const RUN_LOCK = path.resolve(__dirname, '../../../../scripts/uat/run-lock.sh');

/** The real lock, as it was when this file was collected (K3). */
function realLockState(): { exists: boolean; mtimeMs: number | null } {
  try {
    const st = fs.lstatSync(DEFAULT_RUN_LOCK_DIR);
    return { exists: true, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, mtimeMs: null };
  }
}
const realLockBefore = realLockState();

let sandbox = '';

beforeAll(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-run-lock-default-4683-'));
});

afterAll(() => {
  vi.unstubAllEnvs();
  if (sandbox) removeTempDir(sandbox);
});

/** The row's symbolic value with `<sandbox>` written out. */
function concrete(value: string): string {
  return value.split('<sandbox>').join(sandbox);
}

/** The observed path with the sandbox written back as `<sandbox>`. */
function symbolic(value: string): string {
  return sandbox ? value.split(sandbox).join('<sandbox>') : value;
}

/** The environment of the row: only the variables the row sets. */
function rowEnv(row: TableRow): Record<string, string> {
  const env: Record<string, string> = {};
  const tmpdir = row.TMPDIR as string;
  const configured = row.CM_RUN_LOCK_DIR as string;
  if (tmpdir !== UNSET) env.TMPDIR = concrete(tmpdir);
  if (configured !== UNSET) env.CM_RUN_LOCK_DIR = concrete(configured);
  return env;
}

function bashRunLockDir(env: Record<string, string>): string {
  const result = spawnSync('bash', ['-c', `. '${RUN_LOCK}'; run_lock_dir`], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, 'run_lock_dir');
  return result.stdout.replace(/\n$/, '');
}

function tsRunLockDir(env: Record<string, string>): string {
  // os.tmpdir() reads TMPDIR, then TEMP, then TMP: the row's TMPDIR alone, the other two unset.
  vi.stubEnv('TMPDIR', env.TMPDIR);
  vi.stubEnv('TEMP', undefined);
  vi.stubEnv('TMP', undefined);
  try {
    return runLockDir(env);
  } finally {
    vi.unstubAllEnvs();
  }
}

const TMPDIR_ALIKE = 'TMPDIR plays no part in the default (K1): every value answers as the unset one';

defineTableTest<RunLockDirOutcome>({
  name: 'run_lock_dir × runLockDir: the default is /tmp/commandmate-run.lock whatever TMPDIR is (#4683 I1)',
  axes: {
    TMPDIR: {
      values: TMPDIR_VALUES,
      neutral: UNSET,
      alike: TMPDIR_VALUES.filter((value) => value !== UNSET).map((value) => ({ value, reason: TMPDIR_ALIKE })),
    },
    CM_RUN_LOCK_DIR: {
      values: CM_RUN_LOCK_DIR_VALUES,
      neutral: UNSET,
      alike: [{ value: '', reason: 'an empty CM_RUN_LOCK_DIR is the default, as an unset one is (K2)' }],
    },
  },
  oracle: runLockDirOracle,
  run: (row) => {
    const env = rowEnv(row);
    return { run_lock_dir: symbolic(bashRunLockDir(env)), runLockDir: symbolic(tsRunLockDir(env)) };
  },
});

describe('the real /tmp/commandmate-run.lock (K3)', () => {
  it('is as it was before the table: there or not, and the same mtime', () => {
    expect(realLockState()).toStrictEqual(realLockBefore);
  });
});
