/**
 * A decision its author withdrew is seen by a person (Issue #4493, with #4354 PR2; design
 * `docs/design/mem-approval-4354.md` §4.1).
 *
 * Through the real paths: the agent's `mem close` (`memCloseItem`, the CLI's route) withdraws its own
 * decision; the decision list (`GET /api/repositories/:id/mem/decisions?branch=`) then counts it in
 * `withdrawnDecisions` and lists it in `recentlyEnded`, and the summary counts it too — for 24 hours.
 * Before #4493 the list counted after dropping the closed rows, so the withdrawal was invisible.
 *
 * Negative controls: the close itself (its status, the transition, `close_reason`) is as it was (the
 * person's decision of 11-21); a decision a person recorded and approved stays out of the withdrawals;
 * a close older than the window is not counted.
 *
 * @vitest-environment node
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import type { NextRequest } from 'next/server';
import { openMigratedFileDb } from '@tests/helpers/migrated-file-db';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';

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
import { GET as getDecisions } from '@/app/api/repositories/[id]/mem/decisions/route';
import { createRepository } from '@/lib/db/db-repository';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { memAddItem, memCloseItem } from '@/lib/mem/service';
import { summarizeDecisionWaiting } from '@/lib/promote/decision-waiting';
import type { DecisionWaitingBody } from '@/lib/promote/decision-counts';
import type { MemWriteResponse } from '@/types/mem';
import { decisionsLines, toDecisionsJson } from '../../../../src/cli/commands/mem-decisions';
import type { PromoteListWire } from '../../../../src/cli/types/mem-decisions';

const BRANCH = 'feature/x';
const WT = 'wt-a';
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let db: Database.Database;
let repoA: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });

function req(url: string): NextRequest {
  const request = new Request(url) as unknown as NextRequest;
  Object.defineProperty(request, 'nextUrl', { value: new URL(url), configurable: true });
  return request;
}
async function listRoute(): Promise<{ counts: Record<string, unknown>; recentlyEnded?: Array<{ item: { id: string; closeReason: string }; ended: string }>; decisions: unknown[] }> {
  const response = await getDecisions(req(`http://localhost:3000/api/repositories/${repoA}/mem/decisions?branch=${encodeURIComponent(BRANCH)}`), {
    params: Promise.resolve({ id: repoA }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as never;
}

beforeEach(() => {
  dir = makeTempDir('withdrawn-visible-4493-');
  db = openMigratedFileDb(path.join(dir, 'cm.db'), { foreignKeys: true });
  setMockDb(db);
  const root = path.join(dir, 'root-a');
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  git(root, 'init', '-q', '-b', BRANCH);
  writeFileSync(path.join(root, 'docs/d.md'), '# d\n');
  git(root, 'add', 'docs/d.md');
  git(root, 'commit', '-q', '-m', 'init');
  repoA = createRepository(db, { name: 'root-a', path: root, cloneSource: 'local' }).id;
  db.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch) VALUES (?, ?, ?, ?, 'repo', ?)`).run(WT, WT, root, root, BRANCH);
  const current = getMemSettings(db, repoA);
  saveMemSettings(db, repoA, { version: current.version, features: current.features, rules: [{ match: 'glob', pattern: '**', mode: 'on' }] });
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  removeTempDir(dir);
});

async function addAndWithdraw(): Promise<string> {
  const added = await memAddItem(db, WT, { instanceId: 'claude', kind: 'decision', text: '方針を A にする', promoteTo: 'issue:#1' });
  const item = (added.body as MemWriteResponse).item;
  const closed = await memCloseItem(db, WT, item.id, { instanceId: 'claude', ifVersion: item.version });
  // The close is as it was (the person's decision of 11-21): accepted, closed as a withdrawal.
  expect(closed.status).toBe(201);
  expect(db.prepare('SELECT state, close_reason AS reason, updated_by AS by FROM mem_items WHERE id = ?').get(item.id)).toEqual({ state: 'closed', reason: 'withdrawn', by: 'agent' });
  return item.id;
}

describe('#4493: the author’s withdrawal is counted and listed for 24 hours', () => {
  it('the list counts it in withdrawnDecisions and lists it; the summary counts it', async () => {
    const id = await addAndWithdraw();
    const listed = await listRoute();
    expect(listed.counts).toMatchObject({ open: 0, withdrawnDecisions: 1, endedGrants: 0 });
    expect(listed.decisions).toEqual([]);
    expect(listed.recentlyEnded?.map((entry) => [entry.item.id, entry.item.closeReason, entry.ended])).toEqual([[id, 'withdrawn', 'withdrawn']]);
    const summary = (await summarizeDecisionWaiting(db, {})).body as DecisionWaitingBody;
    expect(summary.totals.withdrawnDecisions).toBe(1);
    expect(summary.rows.map((row) => [row.branch, row.withdrawnDecisions])).toEqual([[BRANCH, 1]]);
  });

  it('mem decisions: --json counts it; the text adds the breakdown one line before the last, which is as it was (I-W3)', async () => {
    await addAndWithdraw();
    const json = toDecisionsJson(repoA, (await listRoute()) as unknown as PromoteListWire, false);
    expect(json.counts).toEqual({ open: 0, recorded: 0, approvable: true, pending: 0, grants: 0, expiredGrants: 0, noDestination: 0, endedGrants: 0, withdrawnDecisions: 1 });
    expect(decisionsLines(json).slice(-2)).toEqual([
      'breakdown: pending=0 grants=0 expired-grants=0 no-destination=0 ended-grants(24h)=0 withdrawn(24h)=1',
      'counts (before --pending): open=0 recorded=0 approvable=yes',
    ]);
    // (older server) a list without the breakdown: the added keys are unknown (null), never 0.
    const older = toDecisionsJson(repoA, { ok: true, mode: 'on', branch: BRANCH, counts: { mode: 'on', approvable: true, open: 0, recorded: 0 }, decisions: [], unresolved: [] }, false);
    expect(older.counts).toEqual({ open: 0, recorded: 0, approvable: true, pending: null, grants: null, expiredGrants: null, noDestination: null, endedGrants: null, withdrawnDecisions: null });
    expect(decisionsLines(older).at(-2)).toBe('breakdown: pending=unknown grants=unknown expired-grants=unknown no-destination=unknown ended-grants(24h)=unknown withdrawn(24h)=unknown');
  });

  it('(r1) recentlyEnded is newest first (three closes at different times)', async () => {
    const ids = [await addAndWithdraw(), await addAndWithdraw(), await addAndWithdraw()];
    const now = Date.now();
    // Closed 3 h, 1 h and 2 h ago: newest first is the second, the third, the first.
    [3, 1, 2].forEach((hours, index) => db.prepare('UPDATE mem_items SET closed_at = ? WHERE id = ?').run(now - hours * 60 * 60 * 1000, ids[index]));
    const listed = await listRoute();
    expect(listed.recentlyEnded?.map((entry) => entry.item.id)).toEqual([ids[1], ids[2], ids[0]]);
    expect(listed.counts).toMatchObject({ withdrawnDecisions: 3 });
  });

  it('(negative control) 24 hours and a minute later it is neither counted nor listed', async () => {
    await addAndWithdraw();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DAY + 60 * 1000);
    const listed = await listRoute();
    expect(listed.counts).toMatchObject({ withdrawnDecisions: 0 });
    expect(listed.recentlyEnded).toEqual([]);
    const summary = (await summarizeDecisionWaiting(db, {})).body as DecisionWaitingBody;
    expect(summary.rows).toEqual([]);
    expect(summary.totals.withdrawnDecisions).toBe(0);
  });

  it('(negative control) a decision closed otherwise than by withdrawal (manual: done) is not a withdrawal', async () => {
    const added = await memAddItem(db, WT, { instanceId: 'claude', kind: 'decision', text: '方針を B にする', promoteTo: 'issue:#1' });
    const item = (added.body as MemWriteResponse).item;
    db.prepare("UPDATE mem_items SET state = 'closed', closed_at = ?, close_reason = 'manual' WHERE id = ?").run(Date.now(), item.id);
    const listed = await listRoute();
    expect(listed.counts).toMatchObject({ withdrawnDecisions: 0, endedGrants: 0 });
    expect(listed.recentlyEnded).toEqual([]);
  });
});
