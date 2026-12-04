/**
 * The store's own guards of `updateMemItem` (Issue #4354 PR1b; codex P2-7 ＝ claude P3-1, claude P3-2):
 *
 * - a destination is replaced, never removed, at the store too: `MemItemPatch.promoteTo` takes only a
 *   destination `validatePromoteTo` checked (a brand type), so a raw string — `''` included — does not
 *   type-check (the `@ts-expect-error` lines: `npx tsc --noEmit` is red without the brand), and an
 *   empty one forced past the type is not written (the stored destination stays);
 * - a `now` slot has no destination nor quote: given them by a direct call, the store writes nothing
 *   (`state_forbids`, a branch the service never reaches: it refuses a `now` first, `invalid_request`).
 *
 * The store is called directly with a person as the actor (who passes the author check), so the
 * guard is the one thing that can refuse. The database is in memory; the worktree lives in a
 * `mkdtemp` sandbox under `os.tmpdir()`, removed after each test.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import path from 'path';
import { runMigrations } from '@/lib/db/db-migrations';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';

vi.mock('@/lib/git/git-common-dir', () => ({
  probeGitCommonDir: async () => ({ kind: 'repository', commonDir: '/c/.git' }),
  resolveGitCommonDir: async () => '/c/.git',
}));
vi.mock('@/lib/mem/git-observe', () => ({
  observeWorktreeHead: async () => ({ branch: 'main', detached: false, head: null, commonDir: '/c/.git', known: true }),
  readOriginUrl: async () => 'git@github.com:o/r.git',
  readRefTip: async () => null,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet, withContext: () => ({}) };
  },
}));

import { createRepository } from '@/lib/db/db-repository';
import { getMemRecord, getMemSettings, saveMemSettings, updateMemItem, type MemActor, type MemItemPatch } from '@/lib/db/mem-db';
import { memAddItem, memWriteNow } from '@/lib/mem/service';
import { validatePromoteTo } from '@/lib/mem/validate';
import type { MemWriteResponse } from '@/types/mem';

const WT = 'wt-4354-store';
let dir: string;
let db: Database.Database;

const PERSON: MemActor = { worktreeId: WT, instanceId: 'claude', cliToolId: 'claude', capturedIncarnation: null, sessionGeneration: null, by: 'human' };

beforeEach(() => {
  dir = makeTempDir('mem-update-store-4354-');
  const root = path.join(dir, 'root');
  mkdirSync(root);
  mkdirSync(path.join(dir, 'wt'));
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const repo = createRepository(db, { name: 'repo', path: root, cloneSource: 'local' }).id;
  db.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(WT, WT, path.join(dir, 'wt'), root);
  const current = getMemSettings(db, repo);
  saveMemSettings(db, repo, { version: current.version, features: current.features, rules: [{ match: 'glob', pattern: '**', mode: 'on' }] });
});

afterEach(() => {
  db.close();
  removeTempDir(dir);
});

const rows = (id: string) =>
  JSON.stringify({
    item: db.prepare('SELECT * FROM mem_items WHERE id = ?').get(id) ?? null,
    slot: db.prepare('SELECT * FROM session_notes WHERE mem_item_id = ?').get(id) ?? null,
  });

async function decisionWithDestination(): Promise<{ id: string; version: number }> {
  const made = await memAddItem(db, WT, { instanceId: 'claude', kind: 'decision', text: '決定', promoteTo: 'issue:#3' });
  expect(made.status).toBe(201);
  const item = (made.body as MemWriteResponse).item;
  return { id: item.id, version: item.version };
}

/** A destination as `validatePromoteTo` gives it (the only way to make one the store takes). */
function checked(raw: string): NonNullable<MemItemPatch['promoteTo']> {
  const result = validatePromoteTo(raw, null);
  if (!result.ok || result.value === null) throw new Error(`not a destination: ${raw}`);
  return result.value;
}

describe('[#4354 PR1b] the store takes a checked destination only (codex P2-7)', () => {
  it('a raw string — the empty one included — is not a destination the store takes (types)', () => {
    const raw: MemItemPatch = {
      // @ts-expect-error a raw string is not a checked destination (validatePromoteTo makes one)
      promoteTo: 'issue:#7',
    };
    const empty: MemItemPatch = {
      // @ts-expect-error the empty string, which would remove the destination, cannot be given
      promoteTo: '',
    };
    expect([raw.promoteTo, empty.promoteTo]).toEqual(['issue:#7', '']);
  });

  it('an empty destination forced past the type is not written: the stored one stays, nothing changes', async () => {
    const made = await decisionWithDestination();
    const before = rows(made.id);
    const forced = { promoteTo: '' } as unknown as MemItemPatch;
    expect(() => updateMemItem(db, PERSON, made.id, made.version, forced)).toThrow();
    expect(rows(made.id)).toBe(before);
    expect(getMemRecord(db, made.id)).toMatchObject({ promoteTo: 'issue:#3', version: made.version });
  });

  it('(control) a checked destination is written and the version rises by one', async () => {
    const made = await decisionWithDestination();
    const result = updateMemItem(db, PERSON, made.id, made.version, { promoteTo: checked('issue:#7') });
    expect(result.ok).toBe(true);
    expect(getMemRecord(db, made.id)).toMatchObject({ promoteTo: 'issue:#7', version: made.version + 1 });
  });
});

describe('[#4354 PR1b] a now slot takes neither a destination nor a quote at the store (claude P3-2)', () => {
  async function nowSlot(): Promise<{ id: string; version: number }> {
    const made = await memWriteNow(db, WT, { instanceId: 'claude', text: '今' });
    expect(made.status).toBe(201);
    const item = (made.body as MemWriteResponse).item;
    return { id: item.id, version: item.version };
  }

  it.each([
    ['a destination', { promoteTo: 'issue:#7' }],
    ['a quote', { quote: { text: '引用', at: Date.parse('2026-01-15T00:00:00Z') } }],
  ] as const)('%s given directly → state_forbids, the slot and the item unchanged', async (_name, fields) => {
    const slot = await nowSlot();
    const before = rows(slot.id);
    const patch: MemItemPatch = 'promoteTo' in fields ? { promoteTo: checked(fields.promoteTo) } : { quote: fields.quote };
    const result = updateMemItem(db, PERSON, slot.id, slot.version, patch);
    expect(result).toMatchObject({ ok: false, code: 'state_forbids' });
    expect(rows(slot.id)).toBe(before);
  });

  it('(control) the slot’s text is still updated by the store', async () => {
    const slot = await nowSlot();
    expect(updateMemItem(db, PERSON, slot.id, slot.version, { text: '次の今' }).ok).toBe(true);
    expect(getMemRecord(db, slot.id)).toMatchObject({ text: '次の今' });
  });
});
