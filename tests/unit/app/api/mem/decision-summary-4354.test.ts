/**
 * `GET /api/mem/decisions/summary` and the decision list read and write nothing (Issue #4354 PR2,
 * design `docs/design/mem-approval-4354.md` §4.1; the brief's I-W2・I-W5・I-W6・I-W7, PM Q6, the
 * person's Q2).
 *
 * The routes are called as Next calls them, against a migrated file database and real git
 * repositories made under `os.tmpdir()` (removed after each test). Every child process is recorded
 * with its arguments; the condition evaluation is spied.
 *
 * - I-W2: with a grant whose expiry has passed, the summary and the list leave the whole database as
 *   it was (`expectDbAfter` of `db-diff-4354.ts` with no effect: every row, the schema, the user version
 *   and the connection's counter of changed rows); no evaluation, no `gh`; the only git is
 *   `rev-parse --git-common-dir`, once per root path for the whole read (Q2's memo).
 * - I-W7: the same git registered as two roots counts its decisions once.
 * - I-W5: the purge's guard and the counts' window are one constant.
 * - Q6: a repository whose membership does not settle is dropped and counted as unknown (the answer
 *   still 200); a decision with no branch is not counted.
 *
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import type { NextRequest } from 'next/server';
import { openMigratedFileDb } from '@tests/helpers/migrated-file-db';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { dbImage, expectDbAfter } from '../../../lib/mem/db-diff-4354';
import { exportedWriters, PROMOTE_WRITE_MODULES, SRC, specifiersOf, usesOf, MEM_DB } from '../../../lib/promote/promote-write-chain-4225.helpers';

const spawned = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>);
const evaluated = vi.hoisted(() => ({ n: 0 }));
const unsettle = vi.hoisted(() => new Set<string>());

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
  };
});
vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet, withContext: () => ({}) };
  },
}));
vi.mock('child_process', async (original) => {
  const actual = await original<typeof import('child_process')>();
  const util = await import('util');
  const custom = util.promisify.custom;
  const realPromisified = (actual.execFile as unknown as Record<symbol, (...args: unknown[]) => unknown>)[custom];
  const record = (args: unknown[]) => spawned.push({ file: String(args[0]), args: Array.isArray(args[1]) ? (args[1] as unknown[]).map(String) : [] });
  const execFile = Object.assign(
    (...args: unknown[]) => {
      record(args);
      return (actual.execFile as unknown as (...a: unknown[]) => unknown)(...args);
    },
    {
      [custom]: (...args: unknown[]) => {
        record(args);
        return realPromisified(...args);
      },
    }
  );
  return { ...actual, execFile };
});
vi.mock('@/lib/mem/evaluate', async (original) => {
  const actual = await original<typeof import('@/lib/mem/evaluate')>();
  return {
    ...actual,
    evaluateMemConditions: (...args: Parameters<typeof actual.evaluateMemConditions>) => {
      evaluated.n += 1;
      return actual.evaluateMemConditions(...args);
    },
  };
});
// Q6: a repository named here does not settle (the resolver's own error), the others pass through.
vi.mock('@/lib/agent-roles/resolve', async (original) => {
  const actual = await original<typeof import('@/lib/agent-roles/resolve')>();
  return {
    ...actual,
    withSettledRepositoryMembership: (...args: Parameters<typeof actual.withSettledRepositoryMembership>) => {
      if (unsettle.has(args[1])) return Promise.reject(new actual.MembershipUnsettledError());
      return actual.withSettledRepositoryMembership(...args);
    },
  };
});

import { setMockDb } from '@/lib/db/db-instance';
import { GET as getSummary } from '@/app/api/mem/decisions/summary/route';
import { GET as getDecisions } from '@/app/api/repositories/[id]/mem/decisions/route';
import { createRepository } from '@/lib/db/db-repository';
import { getMemSettings, saveMemSettings, MEM_PURGE_RECENT_DECISION_MS } from '@/lib/db/mem-db';
import { memAddItem, memCheck } from '@/lib/mem/service';
import { DECISION_RECENT_WINDOW_MS, type DecisionWaitingBody } from '@/lib/promote/decision-counts';
import type { MemWriteResponse } from '@/types/mem';

const BRANCH = 'feature/x';

let dir: string;
let db: Database.Database;
let repoA: string;
let rootA: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });

function setMode(repositoryId: string, mode: 'off' | 'derived' | 'on'): void {
  const current = getMemSettings(db, repositoryId);
  saveMemSettings(db, repositoryId, { version: current.version, features: current.features, rules: [{ match: 'glob', pattern: '**', mode }] });
}
function insertWorktree(id: string, worktreePath: string, repositoryPath: string, branch: string | null): void {
  db.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch) VALUES (?, ?, ?, ?, 'repo', ?)`).run(id, id, worktreePath, repositoryPath, branch);
}
function makeRepository(name: string, worktreeId: string): { root: string; id: string } {
  const root = path.join(dir, name);
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  git(root, 'init', '-q', '-b', BRANCH);
  writeFileSync(path.join(root, 'docs/d.md'), '# d\n');
  git(root, 'add', 'docs/d.md');
  git(root, 'commit', '-q', '-m', 'init');
  const id = createRepository(db, { name, path: root, cloneSource: 'local' }).id;
  insertWorktree(worktreeId, root, root, BRANCH);
  setMode(id, 'on');
  return { root, id };
}
async function add(worktreeId: string, extra: Record<string, unknown> = { promoteTo: 'issue:#1' }): Promise<string> {
  const outcome = await memAddItem(db, worktreeId, { instanceId: 'claude', kind: 'decision', text: '方針を A にする', ...extra });
  expect(outcome.status).toBe(201);
  return (outcome.body as MemWriteResponse).item.id;
}
function req(url: string): NextRequest {
  const request = new Request(url) as unknown as NextRequest;
  Object.defineProperty(request, 'nextUrl', { value: new URL(url), configurable: true });
  return request;
}
async function summaryRoute(): Promise<{ status: number; body: DecisionWaitingBody }> {
  const response = await getSummary(req('http://localhost:3000/api/mem/decisions/summary'));
  return { status: response.status, body: (await response.json()) as DecisionWaitingBody };
}
async function listRoute(): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await getDecisions(req(`http://localhost:3000/api/repositories/${repoA}/mem/decisions?branch=${encodeURIComponent(BRANCH)}`), {
    params: Promise.resolve({ id: repoA }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
  dir = makeTempDir('decision-summary-4354-');
  db = openMigratedFileDb(path.join(dir, 'cm.db'), { foreignKeys: true });
  setMockDb(db);
  ({ root: rootA, id: repoA } = makeRepository('root-a', 'wt-a'));
  spawned.length = 0;
  evaluated.n = 0;
  unsettle.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  removeTempDir(dir);
});

describe('I-W2: the summary and the list write nothing, evaluate nothing, start no gh; git only for the membership', () => {
  it('with a grant past its expiry: the whole database unmoved (rows and the counter of changed rows), the grant still open', async () => {
    makeRepository('root-b', 'wt-b');
    await add('wt-a');
    const grant = await add('wt-a', { expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
    // The clock past the grant's expiry: an evaluation would close it (the positive control below).
    const later = Date.now() + 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const before = dbImage(db);
    spawned.length = 0;

    const summary = await summaryRoute();
    expect(summary.status).toBe(200);
    expect(summary.body.totals).toMatchObject({ pending: 1, expiredGrants: 1, grants: 0 });
    const gitBySummary = spawned.filter((call) => call.file === 'git');
    // Q2: the membership's probe only, once per root path for the whole read (2 roots → 2), never gh.
    expect(gitBySummary.map((call) => call.args)).toEqual([
      ['rev-parse', '--git-common-dir'],
      ['rev-parse', '--git-common-dir'],
    ]);
    expect((await listRoute()).status).toBe(200);

    // Every table, row, column, the schema, the user version, and the connection's counter: no effect.
    expectDbAfter(before, dbImage(db), []);
    expect(spawned.filter((call) => call.file !== 'git')).toEqual([]);
    expect(spawned.filter((call) => call.file === 'git' && !(call.args[0] === 'rev-parse' && call.args[1] === '--git-common-dir'))).toEqual([]);
    expect(evaluated.n).toBe(0);
    expect((db.prepare('SELECT state FROM mem_items WHERE id = ?').get(grant) as { state: string }).state).toBe('open');
  });

  it('(positive control) the comparison sees an UPDATE that keeps the row count, and the evaluating read that closes the grant', async () => {
    const id = await add('wt-a');
    const grant = await add('wt-a', { expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
    const first = dbImage(db);
    db.prepare('UPDATE mem_items SET version = version + 1 WHERE id = ?').run(id);
    expect(() => expectDbAfter(first, dbImage(db), [])).toThrow();

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
    const before = dbImage(db);
    await memCheck(db, { via: 'worktree', worktreeId: 'wt-a' }, { instanceId: 'claude' });
    expect(evaluated.n).toBeGreaterThan(0);
    expect((db.prepare('SELECT state FROM mem_items WHERE id = ?').get(grant) as { state: string }).state).toBe('closed');
    expect(() => expectDbAfter(before, dbImage(db), [])).toThrow();
  });
});

describe('I-W7: the same git registered twice is counted once', () => {
  it('a linked worktree of root-a registered as a second root: one row, the decisions once', async () => {
    await add('wt-a');
    await add('wt-a');
    const linked = path.join(dir, 'root-a-linked');
    git(rootA, 'worktree', 'add', '-q', '-b', 'other', linked);
    const second = createRepository(db, { name: 'root-a-linked', path: linked, cloneSource: 'local' }).id;
    setMode(second, 'on');
    const { body } = await summaryRoute();
    expect(body.rows.map((row) => [row.branch, row.open])).toEqual([[BRANCH, 2]]);
    expect(body.totals.pending).toBe(2);
  });

  it('(control) two different gits are two repositories', async () => {
    await add('wt-a');
    makeRepository('root-b', 'wt-b');
    await add('wt-b');
    const { body } = await summaryRoute();
    expect(body.rows.map((row) => row.repositoryName).sort()).toEqual(['root-a', 'root-b']);
    expect(body.totals.pending).toBe(2);
  });
});

describe('Q6: unknown is not 0; a decision without a branch is not counted', () => {
  it('a repository that does not settle is dropped and counted; the others answer, 200', async () => {
    await add('wt-a');
    const { id: repoB } = makeRepository('root-b', 'wt-b');
    await add('wt-b');
    unsettle.add(repoB);
    const { status, body } = await summaryRoute();
    expect(status).toBe(200);
    expect(body.rows.map((row) => row.repositoryName)).toEqual(['root-a']);
    expect(body.unknown).toEqual({ ambiguousBranches: 0, unsettledRepositories: 1 });
  });

  it('a decision with no branch (detached) is in no row and no total', async () => {
    const id = await add('wt-a');
    db.prepare('UPDATE mem_items SET branch = NULL WHERE id = ?').run(id);
    const { body } = await summaryRoute();
    expect(body.rows).toEqual([]);
    expect(body.totals.pending).toBe(0);
  });

  it('(r1) a detached decision whose origin a branch-less read would reach is still in no row', async () => {
    // The read of a branch-less scope (`listMem` with no worktree) matches `origin_worktree_id = ''`:
    // a detached decision with that origin is the input that only the SELECT's `branch IS NOT NULL` keeps out.
    const id = await add('wt-a');
    db.prepare("UPDATE mem_items SET branch = NULL, origin_worktree_id = '' WHERE id = ?").run(id);
    const { body } = await summaryRoute();
    expect(body.rows).toEqual([]);
    expect(body.unknown).toEqual({ ambiguousBranches: 0, unsettledRepositories: 0 });
  });
});

describe('I-W5: the window shown and the purge guard are one constant', () => {
  it('the purge keeps a decision for the counts’ own window', () => {
    expect(MEM_PURGE_RECENT_DECISION_MS).toBe(DECISION_RECENT_WINDOW_MS);
    expect(DECISION_RECENT_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe('I-W2 (static, beside the image above): the new readers call no write', () => {
  it('decision-waiting.ts, decision-counts.ts and the summary route import no writer of the store, the promote records, gh or the document', () => {
    const files = ['lib/promote/decision-waiting.ts', 'lib/promote/decision-counts.ts', 'app/api/mem/decisions/summary/route.ts'].map((file) => path.join(SRC, file));
    const writeModules = [
      ...PROMOTE_WRITE_MODULES(),
      { file: MEM_DB, writers: exportedWriters(readFileSync(MEM_DB, 'utf8')) },
      { file: path.join(SRC, 'lib/mem/incarnation.ts'), writers: new Set(['getOrCreateWorktreeIncarnation']) },
      { file: path.join(SRC, 'lib/promote/github-write.ts'), writers: new Set(['defaultGhRun', 'readGhIssue', 'readGhUser', 'readGhToken', 'listGhComments']) },
    ];
    const used = files.flatMap((file) => writeModules.flatMap(({ file: module, writers }) => usesOf(readFileSync(file, 'utf8'), specifiersOf(file, module), writers).map((name) => `${path.basename(file)}: ${name}`)));
    expect(used).toEqual([]);
  });

  it('(positive control) the same reading catches the summary if it closed an item', () => {
    const file = path.join(SRC, 'lib/promote/decision-waiting.ts');
    const changed = `import { closeMemItem } from '@/lib/db/mem-db';\n${readFileSync(file, 'utf8')}\nexport const x = (db: never) => closeMemItem(db, {} as never);\n`;
    const writers = exportedWriters(readFileSync(MEM_DB, 'utf8'));
    expect(usesOf(changed, specifiersOf(file, MEM_DB), writers)).toContain('closeMemItem');
  });
});
