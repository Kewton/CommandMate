/**
 * The decisions waiting, one count for every reader (Issue #4354 PR2・#4493, design
 * `docs/design/mem-approval-4354.md` §4.1; the brief's I-W1・I-W4・I-W6). Every expectation is
 * `decision-waiting-4354.oracle.ts`'s.
 *
 * The table: state × destination × condition (the expiry's mark) × how long ago it closed × who
 * closed it and how. One stored decision per row, on a branch of its own, in a migrated file
 * database with a real git repository under `os.tmpdir()` (removed after the file). Each row is read
 * at the oracle's `NOW` by the three readers, and their whole answers are compared (shapes, not a
 * projection):
 *
 *   1. `GET /api/mem/decisions/summary` (`src/app/api/mem/decisions/summary/route.ts` →
 *      `decision-waiting.ts`): the branch's row, or none;
 *   2. `GET /api/repositories/:id/mem/decisions?branch=` (`promoteList` in `service.ts`): `counts`
 *      and `recentlyEnded` (#4493: what ended within 24 hours is counted before the list drops the
 *      closed rows);
 *   3. `commandmate mem decisions --json` (`toDecisionsJson` in `src/cli/commands/mem-decisions.ts`)
 *      over the list route's real answer.
 *
 * The files under `src` that call `decisionCountsOf(` (contract `writers`): `decision-counts.ts`
 * (the function), `decision-summary.ts` (the branch select's count, unchanged), `service.ts` (the
 * list), `decision-waiting.ts` (the summary), `mem-decisions.ts` (the CLI's fallback for an older
 * server) and `DecisionPromotePanel.tsx` (the screen's fallback for an older server). The two
 * fallbacks count only what an older server's list holds; the three readers above are the table's.
 *
 * The mode table (on / off / derived / ambiguous) is the small one below the big one.
 *
 * @vitest-environment node
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { randomUUID } from 'crypto';
import path from 'path';
import type { NextRequest } from 'next/server';
import { openMigratedFileDb } from '@tests/helpers/migrated-file-db';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  CLOSERS,
  CLOSED_AGO,
  CONDS,
  DESTS,
  NOW,
  REPOSITORY_NAME,
  STATES,
  WINDOWS,
  branchOf,
  closeWhenOf,
  waitingOracle,
  type WaitingRow,
} from './decision-waiting-4354.oracle';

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

import { setMockDb } from '@/lib/db/db-instance';
import { GET as getSummary } from '@/app/api/mem/decisions/summary/route';
import { GET as getDecisions } from '@/app/api/repositories/[id]/mem/decisions/route';
import { createRepository } from '@/lib/db/db-repository';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { memAddItem } from '@/lib/mem/service';
import { promoteList } from '@/lib/promote/service';
import { summarizeDecisionWaiting } from '@/lib/promote/decision-waiting';
import { decisionCountsOf, type DecisionWaitingBody } from '@/lib/promote/decision-counts';
import type { MemWriteResponse } from '@/types/mem';
import { toDecisionsJson } from '../../../../src/cli/commands/mem-decisions';
import type { PromoteListWire } from '../../../../src/cli/types/mem-decisions';

const WT = 'wt-a';
const HOME_BRANCH = 'feature/x';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });

function setMode(db: Database.Database, repositoryId: string, mode: 'off' | 'derived' | 'on'): void {
  const current = getMemSettings(db, repositoryId);
  saveMemSettings(db, repositoryId, { version: current.version, features: current.features, rules: [{ match: 'glob', pattern: '**', mode }] });
}

/** A real git repository on `feature/x`, registered with mem `on`, its worktree `wt-a`. */
function makeRepository(db: Database.Database, dir: string, name: string, worktreeId: string): { root: string; id: string } {
  const root = path.join(dir, name);
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  git(root, 'init', '-q', '-b', HOME_BRANCH);
  writeFileSync(path.join(root, 'docs/d.md'), '# d\n');
  git(root, 'add', 'docs/d.md');
  git(root, 'commit', '-q', '-m', 'init');
  const id = createRepository(db, { name, path: root, cloneSource: 'local' }).id;
  db.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch) VALUES (?, ?, ?, ?, 'repo', ?)`).run(worktreeId, worktreeId, root, root, HOME_BRANCH);
  setMode(db, id, 'on');
  return { root, id };
}

/** A decision written through mem's own service: the template whose author columns a stored row copies. */
async function templateDecision(db: Database.Database, worktreeId: string): Promise<string> {
  const outcome = await memAddItem(db, worktreeId, { instanceId: 'claude', kind: 'decision', text: 'テンプレート', promoteTo: 'issue:#1' });
  expect(outcome.status).toBe(201);
  return (outcome.body as MemWriteResponse).item.id;
}

interface StoredDecision {
  branch: string;
  state: 'open' | 'recorded' | 'promoted' | 'closed';
  promoteTo: string | null;
  closeWhen: string | null;
  closedAt: number | null;
  closeReason: 'withdrawn' | 'condition' | null;
  updatedBy: 'agent' | 'human' | 'server';
}

/**
 * A stored decision, its author columns (ownership, incarnations) copied from the template a real
 * write made; the rest as the row says. The CHECKs of the table hold it (closed ⇔ closed_at).
 */
function storeDecision(db: Database.Database, templateId: string, row: StoredDecision): string {
  const columns = (db.prepare('PRAGMA table_info(mem_items)').all() as Array<{ name: string }>).map((column) => column.name);
  const id = randomUUID();
  const given: Record<string, unknown> = {
    id,
    kind: 'decision',
    state: row.state,
    branch: row.branch,
    text: `決定 ${row.branch}`,
    close_when: row.closeWhen,
    promote_to: row.promoteTo,
    version: 1,
    closed_at: row.closedAt,
    close_reason: row.closeReason,
    close_note: null,
    updated_by: row.updatedBy,
    idempotency_key: null,
    request_fingerprint: null,
  };
  const select = columns.map((name) => (name in given ? `@${name}` : `"${name}"`)).join(', ');
  db.prepare(`INSERT INTO mem_items (${columns.map((name) => `"${name}"`).join(', ')}) SELECT ${select} FROM mem_items WHERE id = @template`).run({
    ...Object.fromEntries(Object.entries(given).filter(([name]) => columns.includes(name))),
    template: templateId,
  });
  return id;
}

function storedOf(row: WaitingRow): StoredDecision {
  const closed = row.state === 'closed';
  return {
    branch: branchOf(row),
    state: row.state,
    promoteTo: row.dest === 'yes' ? 'issue:#1' : null,
    closeWhen: closeWhenOf(row),
    closedAt: closed ? NOW - CLOSED_AGO[row.window] : null,
    closeReason: closed ? (row.closer === 'condition' ? 'condition' : 'withdrawn') : null,
    updatedBy: closed ? (row.closer === 'human-withdrawn' ? 'human' : row.closer === 'condition' ? 'server' : 'agent') : 'agent',
  };
}

function req(url: string): NextRequest {
  const request = new Request(url) as unknown as NextRequest;
  Object.defineProperty(request, 'nextUrl', { value: new URL(url), configurable: true });
  return request;
}

const AXES = {
  state: { values: STATES, neutral: 'open' },
  dest: { values: DESTS, neutral: 'yes' },
  cond: {
    values: CONDS,
    neutral: 'none',
    alike: [
      { value: 'atUnmarked', reason: 'an unmarked `at` is no expiry (N3): the same as no condition, which is the point of the row' },
      { value: 'issue', reason: 'an `issue` condition is no expiry (N3): the same as no condition, which is the point of the row' },
    ],
  },
  window: {
    values: WINDOWS,
    neutral: '1h',
    alike: [{ value: '24h', reason: 'a close exactly 24 hours ago is inside the window (the boundary row): the same as 1 hour ago' }],
  },
  closer: {
    values: CLOSERS,
    neutral: 'agent-withdrawn',
    alike: [{ value: 'human-withdrawn', reason: 'PM, Q-E1-1: a withdrawal counts whoever withdrew (not filtered by the closer)' }],
  },
} as const;

const notClosed = (row: Record<string, unknown>) => row.state !== 'closed';

let dir = '';
let db: Database.Database;
let repoA = '';
let summary: Promise<DecisionWaitingBody> | null = null;

/** Every row of the table, stored before any row is read. */
function everyRow(): WaitingRow[] {
  const rows: WaitingRow[] = [];
  for (const state of STATES)
    for (const dest of DESTS)
      for (const cond of CONDS)
        for (const window of WINDOWS)
          for (const closer of CLOSERS) {
            if (state !== 'closed' && (window !== '1h' || closer !== 'agent-withdrawn')) continue;
            rows.push({ state, dest, cond, window, closer });
          }
  return rows;
}

beforeAll(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  dir = makeTempDir('decision-waiting-4354-');
  db = openMigratedFileDb(path.join(dir, 'cm.db'), { foreignKeys: true });
  setMockDb(db);
  ({ id: repoA } = makeRepository(db, dir, REPOSITORY_NAME, WT));
  const template = await templateDecision(db, WT);
  for (const row of everyRow()) storeDecision(db, template, storedOf(row));
  // The template itself stays on `feature/x`, a branch no row uses.
});

afterAll(() => {
  vi.restoreAllMocks();
  db.close();
  removeTempDir(dir);
});

async function readSummary(): Promise<DecisionWaitingBody> {
  if (!summary) {
    summary = (async () => {
      const response = await getSummary(req('http://localhost:3000/api/mem/decisions/summary'));
      expect(response.status).toBe(200);
      return (await response.json()) as DecisionWaitingBody;
    })();
  }
  return summary;
}

async function readList(branch: string): Promise<PromoteListWire & { recentlyEnded?: Array<{ ended: string }> }> {
  const response = await getDecisions(req(`http://localhost:3000/api/repositories/${repoA}/mem/decisions?branch=${encodeURIComponent(branch)}`), {
    params: Promise.resolve({ id: repoA }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as PromoteListWire & { recentlyEnded?: Array<{ ended: string }> };
}

defineTableTest<unknown>({
  name: 'I-W1: each stored decision is counted alike by the summary, the decision list and mem decisions --json',
  axes: AXES,
  exclude: [
    { when: (row) => notClosed(row) && row.window !== '1h', reason: 'only a closed decision has a time of closing' },
    { when: (row) => notClosed(row) && row.closer !== 'agent-withdrawn', reason: 'only a closed decision was closed by someone' },
  ],
  oracle: waitingOracle,
  run: async (row) => {
    const branch = branchOf(row as unknown as WaitingRow);
    const body = await readSummary();
    const found = body.rows.find((entry) => entry.branch === branch) ?? null;
    const listed = await readList(branch);
    return {
      summary: found && { ...found, repositoryId: found.repositoryId === repoA ? '<repository>' : found.repositoryId },
      list: listed.counts,
      recentlyEnded: (listed.recentlyEnded ?? []).map((entry) => entry.ended),
      cli: toDecisionsJson(repoA, listed, false).counts,
    };
  },
});

describe('I-W4・I-W1: the summary as a whole', () => {
  it('every row: pending + grants + expiredGrants + noDestination = open (at the reader’s exit)', async () => {
    const body = await readSummary();
    expect(body.rows.length).toBeGreaterThan(0);
    for (const row of body.rows) {
      expect((row.pending ?? 0) + (row.grants ?? 0) + (row.expiredGrants ?? 0) + (row.noDestination ?? 0), row.branch).toBe(row.open);
    }
  });

  it('the totals are the sums of the `on` rows, and a row is the shared function’s answer over its branch’s items', async () => {
    const body = await readSummary();
    const sum = (key: 'pending' | 'recorded' | 'grants' | 'expiredGrants' | 'noDestination' | 'endedGrants' | 'withdrawnDecisions') =>
      body.rows.filter((row) => row.mode === 'on').reduce((total, row) => total + (row[key] ?? 0), 0);
    expect(body.totals).toEqual({
      pending: sum('pending'),
      recorded: sum('recorded'),
      grants: sum('grants'),
      expiredGrants: sum('expiredGrants'),
      noDestination: sum('noDestination'),
      endedGrants: sum('endedGrants'),
      withdrawnDecisions: sum('withdrawnDecisions'),
    });
    expect(body.windowMs).toBe(24 * 60 * 60 * 1000);
    expect(body.unknown).toEqual({ ambiguousBranches: 0, unsettledRepositories: 0 });
    // The template's branch (one open decision with a destination) is a row too.
    const home = body.rows.find((row) => row.branch === HOME_BRANCH);
    const items = db.prepare(`SELECT kind, state, promote_to AS promoteTo, close_when AS closeWhen, closed_at AS closedAt, close_reason AS closeReason FROM mem_items WHERE branch = ?`).all(HOME_BRANCH) as never[];
    expect(home).toEqual({ repositoryId: repoA, repositoryName: REPOSITORY_NAME, branch: HOME_BRANCH, ...decisionCountsOf('on', items, NOW) });
  });
});

describe('the mode table (on / off / derived / ambiguous): the totals are the `on` rows only (Q3); ambiguous is unknown, never 0 (I-W6)', () => {
  it.each(['on', 'off', 'derived', 'ambiguous'] as const)('mode %s', async (mode) => {
    const local = makeTempDir('decision-waiting-mode-4354-');
    const localDb = openMigratedFileDb(path.join(local, 'cm.db'), { foreignKeys: true });
    try {
      setMockDb(localDb);
      const { id } = makeRepository(localDb, local, 'root-m', 'wt-m');
      await templateDecision(localDb, 'wt-m');
      const deps: { now: () => number; resolveCommonDir?: (p: string) => Promise<string | null> } = { now: () => NOW };
      if (mode === 'ambiguous') {
        const other = path.join(local, 'root-n');
        mkdirSync(other);
        const otherId = createRepository(localDb, { name: 'root-n', path: other, cloneSource: 'local' }).id;
        setMode(localDb, otherId, 'off');
        deps.resolveCommonDir = async () => '/common/.git';
      } else {
        setMode(localDb, id, mode);
      }
      const outcome = await summarizeDecisionWaiting(localDb, deps);
      expect(outcome.status).toBe(200);
      const body = outcome.body as DecisionWaitingBody;
      const listed = await promoteList(localDb, id, HOME_BRANCH, { now: () => NOW, mem: deps.resolveCommonDir ? { resolveCommonDir: deps.resolveCommonDir } : {} });
      const counts = (listed.body as { counts: unknown }).counts;
      if (mode === 'ambiguous') {
        const nulls = { open: null, recorded: null, pending: null, grants: null, expiredGrants: null, noDestination: null, endedGrants: null, withdrawnDecisions: null };
        expect(body.rows).toEqual([{ repositoryId: expect.any(String), repositoryName: expect.any(String), branch: HOME_BRANCH, mode: 'ambiguous', approvable: false, ...nulls }]);
        expect(body.unknown).toEqual({ ambiguousBranches: 1, unsettledRepositories: 0 });
        expect(counts).toEqual({ mode: 'ambiguous', approvable: false, ...nulls });
      } else {
        const row = { mode, approvable: mode === 'on', open: 1, recorded: 0, pending: 1, grants: 0, expiredGrants: 0, noDestination: 0, endedGrants: 0, withdrawnDecisions: 0 };
        expect(body.rows).toEqual([{ repositoryId: id, repositoryName: 'root-m', branch: HOME_BRANCH, ...row }]);
        expect(body.unknown).toEqual({ ambiguousBranches: 0, unsettledRepositories: 0 });
        expect(counts).toEqual(row);
      }
      expect(body.totals.pending).toBe(mode === 'on' ? 1 : 0);
    } finally {
      setMockDb(db);
      localDb.close();
      removeTempDir(local);
    }
  });
});
