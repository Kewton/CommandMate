/**
 * How many gits the start preview runs on a server with thirty registered roots (Issue
 * #5025), and that what it remembers reaches nothing but the preview.
 *
 * A migrated database and real repositories under `os.tmpdir()`, real git, none of the
 * product's test seams used. The wrapper only counts: `heads` are the branch and HEAD
 * reads, `commonDirs` the reads of which repository a path belongs to.
 *
 * The clock (`setTimeout`, `clearTimeout`, `Date`) is vitest's and never moves: the number
 * of gits is what is asked here, and on a busy machine real ones could lose to the
 * preview's own 1,500 ms deadline.
 *
 * @vitest-environment node
 */
import type Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { mkdirSync, realpathSync } from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet, withContext: () => ({}) };
  },
}));

const git = vi.hoisted(() => ({ heads: 0, commonDirs: 0 }));
vi.mock('@/lib/git/git-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/git/git-exec')>();
  return {
    ...actual,
    execGitCommandCapture: (...args: Parameters<typeof actual.execGitCommandCapture>) => {
      if (args[0].includes('--git-common-dir')) git.commonDirs += 1;
      else git.heads += 1;
      return actual.execGitCommandCapture(...args);
    },
  };
});

import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { createRepository } from '@/lib/db/db-repository';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import { handoffStartPreview, type StartPreviewResponse } from '@/lib/handoff/preview';
import { withMemTarget } from '@/lib/mem/target';
import { openMigratedFileDb } from '../../helpers/migrated-file-db';
import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from '../../helpers/real-shell-budget';
import { makeTempDir, removeTempDir } from '../../helpers/temp-dir';

const WT = 'wt-1';
const BRANCH = 'work';

let base = '';
let db: Database.Database;
/** The enabled root the worktree belongs to. */
let ownRoot = '';
/** A disabled root of the same git. */
let disabledTwin = '';

function run(dir: string, ...args: string[]): void {
  execFileSync('git', args, { cwd: dir, stdio: 'pipe', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
}

function register(name: string, enabled: boolean): string {
  return createRepository(db, { name, path: path.join(base, name), cloneSource: 'local', enabled }).id;
}

/**
 * Thirty roots: the worktree's own; ten disabled (one of them the same git as the
 * worktree's); five whose directory is gone; two that are no repository; twelve others.
 */
function registerThirtyRoots(): void {
  const own = path.join(base, 'own');
  mkdirSync(own);
  run(own, 'init', '-q', '-b', 'start');
  run(own, 'commit', '-q', '--allow-empty', '-m', 'first');
  run(own, 'worktree', 'add', '-q', '-b', 'twin', path.join(base, 'twin'));
  run(own, 'worktree', 'add', '-q', '-b', BRANCH, path.join(base, 'worktree'));
  ownRoot = register('own', true);
  disabledTwin = register('twin', false);
  const repository = (name: string, enabled: boolean): void => {
    mkdirSync(path.join(base, name));
    run(path.join(base, name), 'init', '-q', '-b', 'start');
    register(name, enabled);
  };
  for (let n = 1; n <= 9; n += 1) repository(`disabled-${n}`, false);
  for (let n = 1; n <= 5; n += 1) register(`gone-${n}`, true);
  for (let n = 1; n <= 2; n += 1) {
    mkdirSync(path.join(base, `plain-${n}`));
    register(`plain-${n}`, true);
  }
  for (let n = 1; n <= 12; n += 1) repository(`other-${n}`, true);
}

function setMode(mode: 'on' | 'derived'): void {
  const current = getMemSettings(db, ownRoot);
  saveMemSettings(db, ownRoot, {
    version: current.version,
    features: { ...current.features, popup: true, injectOnStart: true },
    rules: [{ match: 'glob', pattern: '**', mode }],
  });
}

function openPending(): void {
  openBoundary(db, {
    worktreeId: WT,
    instanceId: 'claude',
    cliToolId: 'claude',
    lifetime: readInstanceLifetime(db, WT, 'claude'),
    kind: 'launch',
    evidence: 'launch',
    openedAt: Date.now(),
  });
}

/** The preview as the route calls it: no seam handed over. */
async function preview(): Promise<StartPreviewResponse> {
  return (await handoffStartPreview(db, WT, 'claude')).body as StartPreviewResponse;
}

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_AUTHOR_NAME', 'test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'test@example.com');
  vi.stubEnv('GIT_COMMITTER_NAME', 'test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'test@example.com');
  // A hook's environment would name another repository.
  vi.stubEnv('GIT_DIR', undefined);
  vi.stubEnv('GIT_WORK_TREE', undefined);
  vi.stubEnv('GIT_INDEX_FILE', undefined);

  base = realpathSync(makeTempDir('membership-git-count-5025-'));
  db = openMigratedFileDb(path.join(base, 'cm.db'), { foreignKeys: true });
  registerThirtyRoots();
  db.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(
    WT,
    WT,
    path.join(base, 'worktree'),
    path.join(base, 'own')
  );
  setAgentInstances(db, WT, [{ id: 'claude', cliTool: 'claude', alias: '', order: 0 }]);
  git.heads = 0;
  git.commonDirs = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
  removeTempDir(base);
  vi.unstubAllEnvs();
});

/** The second of two previews: whether it asks, and the gits it alone started. */
async function secondPreview(): Promise<{ show: boolean; heads: number; commonDirs: number }> {
  await preview();
  git.heads = 0;
  git.commonDirs = 0;
  const { show } = await preview();
  return { show, heads: git.heads, commonDirs: git.commonDirs };
}

describe('Issue #5025: the gits of the second start preview, thirty roots registered', () => {
  it('開いた境界が無い時は 0 回', async () => {
    setMode('on');
    expect(await secondPreview()).toEqual({ show: false, heads: 0, commonDirs: 0 });
  });

  it('mode on は、HEAD の読み 12 回と「リポジトリでない」root の 6 回だけ', async () => {
    setMode('on');
    openPending();
    expect(await secondPreview()).toEqual({ show: true, heads: 12, commonDirs: 6 });
  });

  it('mode derived は、HEAD の読み 16 回と「リポジトリでない」root の 8 回だけ', async () => {
    setMode('derived');
    openPending();
    expect(await secondPreview()).toEqual({ show: true, heads: 16, commonDirs: 8 });
  });
});

describe('Issue #5025: what the memory leaves as it was', () => {
  it('[対照] preview が覚えた後も、ほかの呼び手の所属の確かめは毎回 git に 37 回聞く', async () => {
    setMode('on');
    openPending();
    await preview();
    git.heads = 0;
    git.commonDirs = 0;
    const ok = await withMemTarget(db, { via: 'worktree', worktreeId: WT }, {}, (target) => target.ok);
    expect({ ok, asked: git.heads + git.commonDirs }).toEqual({ ok: true, asked: 37 });
  });

  it('[対照] 無効だが同じ git の root に在る項目を、覚える前も後も、開いている項目に数える', async () => {
    setMode('derived');
    openPending();
    const now = Date.now();
    db.prepare(
      `INSERT INTO mem_items (id, repository_id, branch, kind, state, text, origin_worktree_id, origin_worktree_incarnation,
         origin_instance_id, origin_cli_tool_id, origin_incarnation, created_by, updated_by, version, checked_rules_version, created_at, updated_at)
       VALUES ('item-1', ?, ?, 'note', 'open', 'kept by the disabled root', ?, 'worktree-life', 'claude', 'claude', 'instance-life', 'agent', 'agent', 1, 1, ?, ?)`
    ).run(disabledTwin, BRANCH, WT, now, now);
    const openCount = (body: StartPreviewResponse): number | null => (body.show ? (body.preview?.open.count ?? null) : null);
    const before = openCount(await preview());
    const after = openCount(await preview());
    expect({ before, after }).toEqual({ before: 1, after: 1 });
  });
});
