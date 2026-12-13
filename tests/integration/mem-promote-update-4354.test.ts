/**
 * preview → `mem update` → approve, end to end (Issue #4354 PR1c, the rest of PR1b ②; design
 * `docs/design/mem-approval-4354.md` §4.4): the diff a person saw is bound to the item's version and
 * fingerprint (`mem-promote-4225.md` §2.1), so once its author changes the destination, the quote or
 * the expiry, the old diff is refused (`reapproval_required`, `item_changed`) and nothing is sent; a
 * new preview of the updated item is approved and written to the new destination.
 *
 * gh is a fake (`fake-gh.ts`, nothing reaches GitHub); the database is a file in a `mkdtemp` sandbox
 * under `os.tmpdir()`, removed after each test. Nothing reaches a server.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import path from 'path';
import { openMigratedFileDb } from '@tests/helpers/migrated-file-db';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';

vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet, withContext: () => ({}) };
  },
}));

import { createRepository } from '@/lib/db/db-repository';
import { getMemRecord, getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { memAddItem, memUpdateItem, type MemServiceDeps } from '@/lib/mem/service';
import type { PromoteOperationView, PromotePreviewView } from '@/lib/promote/model';
import { promoteApprove, promotePreview, type PromoteDeps } from '@/lib/promote/service';
import type { MemWriteResponse } from '@/types/mem';
import { FakeGh } from '@tests/unit/lib/promote/fake-gh';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const WT = 'wt-4354-promote';
const HOUR = 60 * 60 * 1000;
const SCREEN = {
  headers: new Headers({ 'x-commandmate-client': 'screen', origin: 'http://localhost:3000', host: 'localhost:3000' }),
  url: 'http://localhost:3000/api/x',
};

let dir: string;
let db: Database.Database;
let repo: string;
let gh: FakeGh;

const memDeps = (): MemServiceDeps => ({
  resolveCommonDir: async () => '/common/.git',
  pathExists: () => true,
  observe: async () => ({ branch: 'feature/x', detached: false, head: SHA, commonDir: '/common/.git', known: true }),
  git: { originUrl: async () => 'git@github.com:o/r.git', refTip: async () => SHA },
});
const deps = (): PromoteDeps => ({ gh: gh.run, originUrl: async () => 'git@github.com:o/r.git', mem: memDeps(), bootId: () => 'boot-1' });

beforeEach(() => {
  dir = makeTempDir('mem-promote-update-4354-');
  db = openMigratedFileDb(path.join(dir, 'cm.db'), { foreignKeys: true });
  const root = path.join(dir, 'root');
  mkdirSync(root, { recursive: true });
  repo = createRepository(db, { name: 'repo', path: root, cloneSource: 'local' }).id;
  gh = new FakeGh();
  const wt = path.join(dir, 'wt');
  mkdirSync(path.join(wt, 'docs'), { recursive: true });
  db.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name, branch) VALUES (?, ?, ?, ?, 'repo', 'feature/x')`).run(WT, WT, wt, root);
  const current = getMemSettings(db, repo);
  saveMemSettings(db, repo, { version: current.version, features: current.features, rules: [{ match: 'glob', pattern: '**', mode: 'on' }] });
});

afterEach(() => {
  db.close();
  removeTempDir(dir);
});

async function addDecision(extra: Record<string, unknown>): Promise<{ id: string; version: number }> {
  const outcome = await memAddItem(db, WT, { instanceId: 'claude', kind: 'decision', text: '方針を A にする', ...extra }, memDeps());
  expect(outcome.status, JSON.stringify(outcome.body)).toBe(201);
  const item = (outcome.body as MemWriteResponse).item;
  return { id: item.id, version: item.version };
}

async function preview(itemId: string): Promise<PromotePreviewView> {
  const outcome = await promotePreview(db, SCREEN, repo, itemId, { worktreeId: WT }, deps());
  expect(outcome.status, JSON.stringify(outcome.body)).toBe(201);
  return (outcome.body as { preview: PromotePreviewView }).preview;
}

const approve = (p: PromotePreviewView) =>
  promoteApprove(
    db,
    SCREEN,
    repo,
    p.itemId,
    { previewId: p.id, itemVersion: p.itemVersion, baseFingerprint: p.baseFingerprint, bodySha256: p.bodySha256, acknowledgedOperationIds: p.acknowledgedOperationIds },
    deps()
  );

describe('[#4354 PR1c] preview → mem update → approve', () => {
  it('the destination and the quote changed after the preview: the old diff is item_changed, nothing sent; a new one is written to the new destination', async () => {
    const made = await addDecision({ promoteTo: 'issue:#1' });
    const old = await preview(made.id);
    const updated = await memUpdateItem(
      db,
      WT,
      made.id,
      { instanceId: 'claude', ifVersion: made.version, promoteTo: 'issue:#7', quote: '言ったこと', quoteAt: '2026-01-15T09:00:00+09:00' },
      memDeps()
    );
    expect(updated.status).toBe(201);

    const refused = await approve(old);
    expect(refused.body).toMatchObject({ code: 'reapproval_required', reason: 'item_changed' });
    expect(gh.posts()).toHaveLength(0);
    expect(getMemRecord(db, made.id)).toMatchObject({ state: 'open', promoteTo: 'issue:#7' });

    const fresh = await preview(made.id);
    const approved = await approve(fresh);
    expect(approved.status, JSON.stringify(approved.body)).toBeLessThan(300);
    expect((approved.body as { operation: PromoteOperationView }).operation.state).toBe('succeeded');
    expect(gh.posts()).toHaveLength(1);
    expect(gh.posts()[0].args.join(' ')).toContain('issues/7/comments');
    expect(getMemRecord(db, made.id)?.state).toBe('recorded');
  });

  it('the expiry of a decision made with a destination and an expiry changed after the preview: item_changed, nothing sent', async () => {
    const made = await addDecision({ promoteTo: 'issue:#1', expiresAt: new Date(Date.now() + 2 * HOUR).toISOString() });
    const old = await preview(made.id);
    const updated = await memUpdateItem(
      db,
      WT,
      made.id,
      { instanceId: 'claude', ifVersion: made.version, expiresAt: new Date(Date.now() + 3 * HOUR).toISOString() },
      memDeps()
    );
    expect(updated.status, JSON.stringify(updated.body)).toBe(201);
    expect(await approve(old)).toMatchObject({ body: { code: 'reapproval_required', reason: 'item_changed' } });
    expect(gh.posts()).toHaveLength(0);
  });

  it('(control) an approval with no update in between is written', async () => {
    const made = await addDecision({ promoteTo: 'issue:#1' });
    const approved = await approve(await preview(made.id));
    expect((approved.body as { operation: PromoteOperationView }).operation.state).toBe('succeeded');
    expect(gh.posts()).toHaveLength(1);
  });
});
