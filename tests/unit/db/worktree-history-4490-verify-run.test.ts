/**
 * Issue #4490 PR1 — a worktree deleted while its verification runs (design
 * `design-4490-pr1-v4.md` §4 P1-2, invariant I13).
 *
 * The run is in its first gate when the worktree is deleted (and, in the second
 * case, re-created at the same path under the same ID). Expected:
 *
 * - the next gate does not start (its marker file is never written);
 * - every history row is as the delete left it — the run stays `cancelled`
 *   under the archive ID, the gate the delete closed stays `error`;
 * - a run started afterwards for the re-created worktree is its own, and runs.
 *
 * Negative control: the same run without the delete starts the second gate.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runMigrations } from '@/lib/db/db-migrations';
import { getVerificationRun, upsertWorktree } from '@/lib/db';
import { deleteWorktreesByIds } from '@/lib/db/worktree-db';
import * as runner from '@/lib/verification/gate-runner';
import { MACHINE_LOCK_ROOT_ENV } from '@/lib/verification/machine-lock';
import { removeTempDir } from '@tests/helpers/temp-dir';

declare module '@/lib/db/db-instance' {
  export function setMockDb(db: Database.Database): void;
}

vi.mock('@/lib/db/db-instance', () => {
  let mockDb: Database.Database | null = null;
  return {
    getDbInstance: () => {
      if (!mockDb) throw new Error('Mock database not initialized');
      return mockDb;
    },
    setMockDb: (db: Database.Database) => {
      mockDb = db;
    },
    closeDbInstance: () => {
      if (mockDb) {
        mockDb.close();
        mockDb = null;
      }
    },
  };
});

const TEST_TIMEOUT_MS = 60_000;
const WT = 'wt-4490-run';

let db: Database.Database;
const tempDirs: string[] = [];

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A repository whose first gate waits for `release`, and whose second gate leaves `second.marker`. */
function createRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cm-4490-run-')));
  tempDirs.push(dir);
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'gate-runner@example.test'], dir);
  git(['config', 'user.name', 'Gate Runner'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  writeFileSync(join(dir, 'README.md'), 'base\n');
  mkdirSync(join(dir, '.commandmate'), { recursive: true });
  writeFileSync(
    join(dir, '.commandmate', 'verify.yaml'),
    `
version: 1
gates:
  - id: first
    command: "touch first.started; while [ ! -f release ]; do sleep 0.05; done"
    timeoutSec: 30
  - id: second
    command: "touch second.marker"
    timeoutSec: 30
options:
  baseRef: main
`
  );
  writeFileSync(join(dir, '.gitignore'), 'first.started\nrelease\nsecond.marker\n');
  git(['add', '-A'], dir);
  git(['commit', '-m', 'base'], dir);
  // Work to judge: a branch with a change, as in the other gate-runner suites.
  git(['checkout', '-b', 'work'], dir);
  writeFileSync(join(dir, 'work.txt'), 'agent output\n');
  return dir;
}

function register(path: string): void {
  upsertWorktree(db, { id: WT, name: `feature/${WT}`, path, repositoryPath: path, repositoryName: 'fixture' });
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function historyImage(): unknown {
  return {
    runs: db.prepare('SELECT * FROM verification_runs ORDER BY id').all(),
    gates: db.prepare('SELECT * FROM verification_gate_results ORDER BY id').all(),
    tasks: db.prepare('SELECT * FROM tasks ORDER BY rowid').all(),
  };
}

beforeEach(async () => {
  const lockRoot = realpathSync(mkdtempSync(join(tmpdir(), 'cm-4490-locks-')));
  tempDirs.push(lockRoot);
  vi.stubEnv(MACHINE_LOCK_ROOT_ENV, lockRoot);
  db = new Database(':memory:');
  runMigrations(db);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);
  runner.resetUnclosedRunsForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  runner.resetUnclosedRunsForTests();
  db.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) removeTempDir(dir);
  }
});

describe('#4490 I13: deleting a worktree while its run is in a gate', () => {
  for (const recreate of [false, true]) {
    it(
      recreate
        ? 'deleted and re-created at the same path: the next gate does not start, the archived run is unchanged, a new run is its own'
        : 'deleted: the next gate does not start and the archived run is unchanged',
      async () => {
        const repo = createRepo();
        register(repo);
        const { runId } = await runner.startVerification({ worktreeId: WT, worktreePath: repo, trigger: 'api' });
        await until(() => existsSync(join(repo, 'first.started')), 'the first gate');

        deleteWorktreesByIds(db, [WT]);
        if (recreate) register(repo);
        const afterDelete = historyImage();
        const run = getVerificationRun(db, runId);
        expect(run?.worktreeId).toMatch(/^archived:\d+$/);
        expect(run?.status).toBe('cancelled');

        writeFileSync(join(repo, 'release'), '');
        await runner.waitForVerification(runId);

        expect(existsSync(join(repo, 'second.marker'))).toBe(false);
        expect(historyImage()).toEqual(afterDelete);

        if (recreate) {
          const next = await runner.startVerification({ worktreeId: WT, worktreePath: repo, trigger: 'api' });
          const status = await runner.waitForVerification(next.runId);
          expect(status).toBe('passed');
          expect(existsSync(join(repo, 'second.marker'))).toBe(true);
          expect(getVerificationRun(db, next.runId)?.worktreeId).toBe(WT);
          expect(getVerificationRun(db, runId)).toEqual(run);
        }
      },
      TEST_TIMEOUT_MS
    );
  }

  it(
    'negative control: without the delete the second gate runs',
    async () => {
      const repo = createRepo();
      register(repo);
      const { runId } = await runner.startVerification({ worktreeId: WT, worktreePath: repo, trigger: 'api' });
      await until(() => existsSync(join(repo, 'first.started')), 'the first gate');
      writeFileSync(join(repo, 'release'), '');
      expect(await runner.waitForVerification(runId)).toBe('passed');
      expect(existsSync(join(repo, 'second.marker'))).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});
