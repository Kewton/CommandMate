/**
 * `mem update` takes `--promote-to`・`--quote`・`--quote-at` (Issue #4354 PR1b, design
 * `docs/design/mem-approval-4354.md` §3.1 (update), §4.4, §7 PR1b). One table over three
 * entrances — the CLI (commander's `mem update`, its body sent to the real PATCH route), the API
 * (the PATCH route `src/app/api/worktrees/[id]/mem/items/[itemId]/route.ts` → `memUpdateItem` in
 * `src/lib/mem/service.ts`) and the screen (`memWriteFromScreen`'s update in
 * `src/lib/mem/service.ts`) — all of which reach the store's `updateMemItem`
 * (`src/lib/db/mem-db.ts`).
 *
 * Each row makes the item in its state, sends the update, then reads the stored rows again:
 * the answer (exit or status, code, field, reason) and the row (`promote_to`, `quote`,
 * `quote_at`, `text`, `state`, condition, evidence, the version's change, and whether every column
 * of the item's rows is as it was) are held to `updateFieldsOracle` as a whole.
 *
 * Every database is in memory; every worktree lives in a `mkdtemp` sandbox under `os.tmpdir()`,
 * removed after each test. git is replaced at its two modules. Nothing reaches a server.
 *
 * @vitest-environment node
 */
import { afterAll, afterEach, beforeAll, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import path from 'path';
import type { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { makeTempDir, removeTempDir } from '@tests/helpers/temp-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  ACTORS,
  CHANGES,
  DESTS,
  ENTRANCES,
  KINDS,
  NEW_CLOSE_WHEN,
  NEW_EVIDENCE,
  NEW_TEXT,
  ORIGINAL_TEXT,
  QUOTE,
  QUOTE_AT,
  STATES,
  plainLabel,
  updateFieldsOracle,
  type Change,
  type UpdateOutcome,
  type UpdateRow,
} from './update-fields-4354.oracle';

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
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { getMemRecord, getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { memAddItem, memCloseItem, memWriteFromScreen, memWriteNow } from '@/lib/mem/service';
import { PATCH as patchItem } from '@/app/api/worktrees/[id]/mem/items/[itemId]/route';
import { SCREEN_CLIENT_HEADER } from '@/lib/security/screen-request';
import { createMemCommand } from '@/cli/commands/mem';
import type { MemWriteResponse } from '@/types/mem';

const WT = 'wt-4354-update';
const PORT = '39431';
const SESSION_ENV = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL', 'CM_PORT'];
const SCREEN = {
  headers: new Headers({ [SCREEN_CLIENT_HEADER]: 'screen', origin: 'http://localhost:3000', host: 'localhost:3000' }),
  url: 'http://localhost:3000/api/x',
};

let template: Buffer;
let dir: string | null = null;
let db: Database.Database | null = null;
const savedEnv: Record<string, string | undefined> = {};
const originalFetch = global.fetch;

beforeAll(() => {
  const migrated = new Database(':memory:');
  runMigrations(migrated);
  template = migrated.serialize();
  migrated.close();
  for (const name of SESSION_ENV) savedEnv[name] = process.env[name];
});

afterEach(() => {
  db?.close();
  db = null;
  if (dir) removeTempDir(dir);
  dir = null;
  global.fetch = originalFetch;
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

afterAll(() => {
  global.fetch = originalFetch;
});

async function freshWorld(): Promise<Database.Database> {
  dir = makeTempDir('mem-update-fields-4354-');
  const root = path.join(dir, 'root');
  const wt = path.join(dir, 'wt');
  mkdirSync(root);
  mkdirSync(path.join(wt, 'docs'), { recursive: true });
  const world = new Database(template);
  world.pragma('foreign_keys = ON');
  db = world;
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(world);
  const repo = createRepository(world, { name: 'repo', path: root, cloneSource: 'local' }).id;
  world.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(WT, WT, wt, root);
  setAgentInstances(world, WT, [
    { id: 'claude', cliTool: 'claude', alias: '', order: 0 },
    { id: 'codex', cliTool: 'codex', alias: '', order: 1 },
  ]);
  const current = getMemSettings(world, repo);
  saveMemSettings(world, repo, { version: current.version, features: current.features, rules: [{ match: 'glob', pattern: '**', mode: 'on' }] });
  return world;
}

/** The item of the row, in its state; its id. */
async function makeItem(world: Database.Database, row: UpdateRow): Promise<string> {
  if (row.kind === 'now') {
    const made = await memWriteNow(world, WT, { instanceId: 'claude', text: ORIGINAL_TEXT });
    if (made.status !== 200 && made.status !== 201) throw new Error(`fixture now: ${JSON.stringify(made.body)}`);
    return (made.body as MemWriteResponse).item.id;
  }
  const made = await memAddItem(world, WT, {
    instanceId: 'claude',
    kind: row.kind,
    text: ORIGINAL_TEXT,
    // A `next` has no default condition (CLOSE_WHEN_DEFAULTS): `manual`, as the oracle reads it.
    ...(row.kind === 'next' ? { closeWhen: 'manual' } : {}),
    ...(row.dest === 'none' ? {} : { promoteTo: row.dest }),
  });
  if (made.status !== 201) throw new Error(`fixture add: ${JSON.stringify(made.body)}`);
  const id = (made.body as MemWriteResponse).item.id;
  if (row.state === 'recorded' || row.state === 'promoted') {
    // As the existing tests make them (evaluate-4222.test.ts): the screen path of #4225 is not the subject.
    world.prepare('UPDATE mem_items SET state = ?, version = version + 1 WHERE id = ?').run(row.state, id);
  } else if (row.state === 'closed') {
    const closed = await memCloseItem(world, WT, id, { instanceId: 'claude' });
    if (closed.status !== 201) throw new Error(`fixture close: ${JSON.stringify(closed.body)}`);
  }
  return id;
}

/** The update's fields, as the API and the screen receive them. */
function bodyOf(change: Change): Record<string, unknown> {
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  switch (change) {
    case 'text':
      return { text: NEW_TEXT };
    case 'closeWhen':
      return { closeWhen: NEW_CLOSE_WHEN };
    case 'evidence':
      return { evidence: [NEW_EVIDENCE] };
    case "promoteTo:''":
      return { promoteTo: '' };
    case 'promoteTo:null':
      return { promoteTo: null };
    case 'quote+quoteAt':
      return { quote: QUOTE, quoteAt: QUOTE_AT };
    case 'quote-only':
      return { quote: QUOTE };
    case 'quoteAt-only':
      return { quoteAt: QUOTE_AT };
    case 'quoteAt-future':
      return { quote: QUOTE, quoteAt: future };
    default:
      return { promoteTo: change.slice('promoteTo:'.length) };
  }
}

/** The same fields as `mem update` options (null has no CLI form: excluded from the table). */
function argvOf(change: Change): string[] {
  const body = bodyOf(change);
  const argv: string[] = [];
  if (body.text !== undefined) argv.push('--text', String(body.text));
  if (body.closeWhen !== undefined) argv.push('--close-when', String(body.closeWhen));
  if (Array.isArray(body.evidence)) for (const entry of body.evidence) argv.push('--evidence', String(entry));
  if (typeof body.promoteTo === 'string') argv.push('--promote-to', body.promoteTo);
  if (body.quote !== undefined) argv.push('--quote', String(body.quote));
  if (body.quoteAt !== undefined) argv.push('--quote-at', String(body.quoteAt));
  return argv;
}

function nextRequest(url: string, init: RequestInit): NextRequest {
  const request = new Request(url, init) as unknown as NextRequest;
  Object.defineProperty(request, 'nextUrl', { value: new URL(url), configurable: true });
  return request;
}

async function callRoute(itemId: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await patchItem(
    nextRequest(`http://localhost:3000/api/worktrees/${WT}/mem/items/${itemId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', host: 'localhost:3000' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: WT, itemId }) }
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** `commandmate mem update` with its body handed to the real PATCH route. */
async function callCli(itemId: string, ifVersion: number, instanceId: string, change: Change): Promise<{ exit: number | null; body: Record<string, unknown> }> {
  for (const name of SESSION_ENV) delete process.env[name];
  process.env.CM_PORT = PORT;
  const route = /\/api\/worktrees\/([^/]+)\/mem\/items\/([^/?]+)$/;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const match = route.exec(url.pathname);
    if (!match || init?.method !== 'PATCH') {
      return new Response(JSON.stringify({ ok: false, code: 'not_found', message: 'x' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    const answered = await callRoute(decodeURIComponent(match[2]), JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(answered.body), { status: answered.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  let exit: number | null = null;
  const stdout: string[] = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exit = code ?? 0;
    throw new Error('process.exit');
  }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void stdout.push(args.join(' ')));
  try {
    await createMemCommand().parseAsync([
      'node',
      'mem',
      'update',
      itemId,
      '--worktree',
      WT,
      '--instance',
      instanceId,
      '--if-version',
      String(ifVersion),
      '--json',
      ...argvOf(change),
    ]);
  } catch (error) {
    if ((error as Error).message !== 'process.exit') throw error;
  } finally {
    vi.restoreAllMocks();
    global.fetch = originalFetch;
  }
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(stdout.join('\n')) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { exit, body };
}

/** Every column of the item's rows (the item, and a `now`'s slot). */
function snapshot(world: Database.Database, id: string): unknown {
  return {
    item: world.prepare('SELECT * FROM mem_items WHERE id = ?').get(id) ?? null,
    slot: world.prepare('SELECT * FROM session_notes WHERE mem_item_id = ?').get(id) ?? null,
  };
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

async function runRow(input: Record<string, unknown>): Promise<UpdateOutcome> {
  const row = input as UpdateRow;
  const world = await freshWorld();
  const id = await makeItem(world, row);
  const read = getMemRecord(world, id)!;
  const ifVersion = row.actor === 'stale-version' ? read.version + 7 : read.version;
  const instanceId = row.actor === 'other-instance' ? 'codex' : 'claude';
  const before = JSON.stringify(snapshot(world, id));

  let answer: UpdateOutcome['answer'];
  if (row.entrance === 'cli') {
    const answered = await callCli(id, ifVersion, instanceId, row.change);
    const failed = answered.exit !== 0;
    answer = {
      status: null,
      exit: answered.exit,
      code: failed ? str(answered.body.code) : null,
      field: failed ? str(answered.body.field) : null,
      reason: failed ? str(answered.body.reason) : null,
    };
  } else {
    const body = { instanceId, ifVersion, ...bodyOf(row.change) };
    const answered =
      row.entrance === 'api'
        ? await callRoute(id, body)
        : await memWriteFromScreen(world, SCREEN, WT, { op: 'update', author: 'human', itemId: id, body });
    const payload = answered.body as Record<string, unknown>;
    const failed = answered.status >= 400;
    answer = {
      status: answered.status,
      exit: null,
      code: failed ? str(payload.code) : null,
      field: failed ? str(payload.field) : null,
      reason: failed ? str(payload.reason) : null,
    };
  }

  const after = getMemRecord(world, id)!;
  const closeWhen = after.closeWhen === null ? null : (JSON.parse(after.closeWhen) as { type?: string });
  return {
    answer,
    stored: {
      promoteTo: after.promoteTo,
      quote: after.quote,
      quoteAt: after.quoteAt,
      text: after.text,
      state: after.state,
      closeWhenType: closeWhen?.type ?? null,
      evidence: after.evidence,
      versionDelta: after.version - read.version,
      unchanged: JSON.stringify(snapshot(world, id)) === before,
    },
  };
}

defineTableTest<UpdateOutcome>({
  name: '[#4354 PR1b] mem update: promoteTo・quote・quoteAt over the CLI, the API and the screen (DB read again)',
  axes: {
    entrance: { values: ENTRANCES, neutral: 'api', label: plainLabel },
    change: { values: CHANGES, neutral: 'text', label: plainLabel },
    state: { values: STATES, neutral: 'open', label: plainLabel },
    dest: { values: DESTS, neutral: 'none', label: plainLabel },
    kind: { values: KINDS, neutral: 'decision', label: plainLabel },
    actor: { values: ACTORS, neutral: 'author', label: plainLabel },
  },
  exclude: [
    { when: (row) => row.entrance === 'cli' && row.change === 'promoteTo:null', reason: 'CLI からは null を送れない（--promote-to は文字列だけ。null は API の行が持つ）' },
    {
      when: (row) => row.kind !== 'decision' && (row.state === 'recorded' || row.state === 'promoted'),
      reason: 'recorded・promoted は decision だけの状態（transitions.ts）',
    },
    { when: (row) => row.kind === 'now' && row.state === 'closed', reason: 'now の close はスロットを畳む（#2427）。update できる now は open だけ' },
    { when: (row) => row.kind === 'now' && row.dest !== 'none', reason: 'now は行き先を持てない（スロットに promote_to の欄が無い）' },
    {
      when: (row) => row.actor !== 'author' && !(row.state === 'open' && row.kind === 'decision' && row.dest === 'issue:#3'),
      reason: '持ち主でない・版の違う update（K6）は、行き先のある open の decision の 1 点で見る（状態・kind・行き先の軸とは独立）',
    },
    { when: (row) => row.entrance === 'screen' && row.actor === 'other-instance', reason: '画面の書き手は人で、持ち主の判定が無い（Epic #4220 D6）' },
  ],
  oracle: updateFieldsOracle,
  run: runRow,
});
