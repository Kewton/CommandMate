/**
 * A decision needs a destination or a short expiry; an expired grant is closed by the write's
 * evaluation only (Issue #4354 PR1c, design `docs/design/mem-approval-4354.md` §3.1・§3.2・§3.4・
 * §4.4・§5). Six tables, every expectation from `destination-rule-4354.oracle.ts`:
 *
 *   1. the creation over four entrances — the CLI (commander's `mem add`, its body sent to the real
 *      POST route), the API (the POST route → `memAddItem` in `service.ts`), the screen
 *      (`memWriteFromScreen`'s add in `service.ts`) and the hand-off (a proposal, a person's approval,
 *      its application through `memWriteFromScreen`) — all reaching the store's `createMemItem`
 *      (`mem-db.ts`);
 *   2. the update over the same four, reaching `updateMemItem` (`mem-db.ts`): stored rows made
 *      straight in the database (the shapes a store before PR1c could hold), the clock six days after
 *      their creation;
 *   3. the race: the row the rule judges is the one read inside the store's transaction;
 *   4. the expiry: who closes (the write's evaluation: `mem check`, `mem list`), who only reads
 *      (`countOpenItems`, `presentMemItem`), and `closeMemItemByCondition` called straight;
 *   5. the prompts (`judgeSuggestions`) and the count;
 *   6. `checkDecisionDestinationRule`, pure.
 *
 * Each row reads the stored rows again (every column of the item's rows, before and after) and
 * counts the writes of `mem_items` / `session_notes` the entrance ran (a write rolled back counts).
 *
 * Every database is in memory; every worktree lives in a `mkdtemp` sandbox under `os.tmpdir()`,
 * removed after each test. git is replaced at its two modules, the clock at `Date.now`. Nothing
 * reaches a server.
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
  CONDS,
  CREATE_DESTS,
  CREATE_ENTRANCES,
  CREATE_KINDS,
  DIRECT_CASES,
  EXPIRE_AT,
  EXPIRE_DESTS,
  EXPIRE_ENTRANCES,
  EXPIRE_STATES,
  EXPIRIES,
  GRANT_EXPIRY,
  HANDOFF_TOUCHES,
  HOUR,
  JSONS,
  LEGACY_AT,
  MARKS,
  MODES,
  ORIGINAL_TEXT,
  PREVS,
  RACE_CASES,
  RULE_CASE_NAMES,
  RULE_CASES,
  SCREEN_TOUCHES,
  SUGGEST_CASES,
  T0,
  T1,
  TIMINGS,
  TOUCHES,
  UPDATE_STATES,
  condInput,
  createExpiryInput,
  createOracle,
  directOracle,
  expireOracle,
  plainLabel,
  prevShape,
  raceOracle,
  ruleOracle,
  suggestOracle,
  touchBody,
  updateOracle,
  type Answer,
  type CreateOutcome,
  type CreateRow,
  type DirectOutcome,
  type ExpireOutcome,
  type ExpireRow,
  type Prev,
  type RaceOutcome,
  type RuleOutcome,
  type RuleRowSpec,
  type StoredCondition,
  type SuggestCase,
  type SuggestOutcome,
  type Touch,
  type UpdateOutcome,
  type UpdateRow,
} from './destination-rule-4354.oracle';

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
import { closeMemItemByCondition, countOpenItems, getMemRecord, getMemSettings, saveMemSettings, type MemScope } from '@/lib/db/mem-db';
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import { memAddItem, memCheck, memList, memUpdateItem, memWriteFromScreen, type MemServiceDeps } from '@/lib/mem/service';
import { presentMemItem, type MemRecord } from '@/lib/mem/present';
import { checkDecisionDestinationRule } from '@/lib/mem/validate';
import { judgeSuggestions } from '@/lib/mem-suggest/rules';
import { POST as postItem } from '@/app/api/worktrees/[id]/mem/items/route';
import { PATCH as patchItem } from '@/app/api/worktrees/[id]/mem/items/[itemId]/route';
import { SCREEN_CLIENT_HEADER } from '@/lib/security/screen-request';
import { createMemCommand } from '@/cli/commands/mem';
import { handoffCreate, handoffRead } from '@/lib/handoff/request';
import { handoffDone, handoffPropose } from '@/lib/handoff/proposals';
import { handoffDecide } from '@/lib/handoff/decide';
import type { HandoffCreateResponse, HandoffDecideResponse, HandoffReadResponse } from '@/lib/handoff/types';
import type { MemCloseWhen, MemWriteResponse } from '@/types/mem';

const WT = 'wt-4354-rule';
const BRANCH = 'main';
const PORT = '39432';
const SESSION_ENV = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL', 'CM_PORT'];
const SCREEN = {
  headers: new Headers({ [SCREEN_CLIENT_HEADER]: 'screen', origin: 'http://localhost:3000', host: 'localhost:3000' }),
  url: 'http://localhost:3000/api/x',
};

let template: Buffer;
let dir: string | null = null;
let db: Database.Database | null = null;
let repoId = '';
let clock = T0;
const savedEnv: Record<string, string | undefined> = {};
const originalFetch = global.fetch;
const originalDateNow = Date.now;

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
  Date.now = originalDateNow;
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

afterAll(() => {
  global.fetch = originalFetch;
  Date.now = originalDateNow;
});

/** The clock every entrance reads (`Date.now`): set per row, never left running. */
function setClock(ms: number): void {
  clock = ms;
  Date.now = () => clock;
}

/** Counts the writes of the item's rows while `on`: every run of an UPDATE / INSERT / DELETE of `mem_items` or `session_notes`. */
interface WriteCounter {
  on: boolean;
  n: number;
}

const ITEM_WRITE = /^\s*(?:UPDATE|INSERT|DELETE|REPLACE)\b[\s\S]*\b(?:mem_items|session_notes)\b/i;

function countWrites(world: Database.Database): WriteCounter {
  const counter: WriteCounter = { on: false, n: 0 };
  const prepare = world.prepare.bind(world);
  (world as unknown as { prepare: (sql: string) => Database.Statement }).prepare = (sql: string) => {
    const statement = prepare(sql);
    if (ITEM_WRITE.test(sql)) {
      const run = statement.run.bind(statement);
      (statement as unknown as { run: (...args: unknown[]) => Database.RunResult }).run = (...args: unknown[]) => {
        if (counter.on) counter.n += 1;
        return run(...(args as []));
      };
    }
    return statement;
  };
  return counter;
}

let writes: WriteCounter = { on: false, n: 0 };

async function counted<T>(send: () => Promise<T> | T): Promise<{ value: T; writes: number }> {
  writes.n = 0;
  writes.on = true;
  try {
    return { value: await send(), writes: writes.n };
  } finally {
    writes.on = false;
  }
}

async function freshWorld(options: { popup?: boolean; mode?: 'on' | 'off' | 'derived' } = {}): Promise<Database.Database> {
  dir = makeTempDir('mem-destination-rule-4354-');
  const root = path.join(dir, 'root');
  const wt = path.join(dir, 'wt');
  mkdirSync(root);
  mkdirSync(path.join(wt, 'docs'), { recursive: true });
  const world = new Database(template);
  world.pragma('foreign_keys = ON');
  db = world;
  writes = countWrites(world);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(world);
  repoId = createRepository(world, { name: 'repo', path: root, cloneSource: 'local' }).id;
  world.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(WT, WT, wt, root);
  setAgentInstances(world, WT, [
    { id: 'claude', cliTool: 'claude', alias: '', order: 0 },
    { id: 'codex', cliTool: 'codex', alias: '', order: 1 },
  ]);
  setMode(world, repoId, options.mode ?? 'on', options.popup ?? false);
  return world;
}

function setMode(world: Database.Database, repositoryId: string, mode: 'on' | 'off' | 'derived', popup = false): void {
  const current = getMemSettings(world, repositoryId);
  saveMemSettings(world, repositoryId, {
    version: current.version,
    features: popup ? { ...current.features, popup: true } : current.features,
    rules: [{ match: 'glob', pattern: '**', mode }],
  });
}

const iso = (ms: number): string => new Date(ms).toISOString();

function closeWhenJson(condition: StoredCondition): string | null {
  if (condition.type === null) return null;
  if (condition.type !== 'at') throw new Error(`fixture condition: ${condition.type}`);
  const value: Record<string, unknown> = { schema: 1, type: 'at', epochMs: condition.epochMs, offset: '+00:00' };
  if (condition.expires) value.expires = true;
  return JSON.stringify(value);
}

function conditionOf(json: string | null): StoredCondition {
  if (json === null) return { type: null, expires: false, epochMs: null };
  const value = JSON.parse(json) as { type: string; expires?: unknown; epochMs?: unknown };
  return { type: value.type, expires: value.expires === true, epochMs: value.type === 'at' ? (value.epochMs as number) : null };
}

/**
 * A stored decision of the shape, made straight in the database (I6: a row a store before PR1c could
 * hold). `mem add` with a destination makes it (taken before and after PR1c); its columns are then
 * set without its version.
 */
async function storedDecision(world: Database.Database, shape: { promoteTo: string | null; condition: StoredCondition }, state: string = 'open'): Promise<string> {
  const made = await memAddItem(world, WT, { instanceId: 'claude', kind: 'decision', text: ORIGINAL_TEXT, promoteTo: 'issue:#3' });
  if (made.status !== 201) throw new Error(`fixture add: ${JSON.stringify(made.body)}`);
  const id = (made.body as MemWriteResponse).item.id;
  world
    .prepare('UPDATE mem_items SET promote_to = ?, close_when = ?, state = ?, created_at = ?, updated_at = ? WHERE id = ?')
    .run(shape.promoteTo, closeWhenJson(shape.condition), state, T0, T0, id);
  return id;
}

/** Every column of the item's rows (the item, and a `now`'s slot). */
function snapshot(world: Database.Database, id: string): string {
  return JSON.stringify({
    item: world.prepare('SELECT * FROM mem_items WHERE id = ?').get(id) ?? null,
    slot: world.prepare('SELECT * FROM session_notes WHERE mem_item_id = ?').get(id) ?? null,
  });
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const NONE: Answer = { status: null, exit: null, result: null, code: null, field: null, reason: null };

function answerOfBody(status: number, payload: Record<string, unknown>): Answer {
  const failed = status >= 400;
  return {
    ...NONE,
    status,
    code: failed ? str(payload.code) : null,
    field: failed ? str(payload.field) : null,
    reason: failed ? str(payload.reason) : null,
  };
}

function nextRequest(url: string, init: RequestInit): NextRequest {
  const request = new Request(url, init) as unknown as NextRequest;
  Object.defineProperty(request, 'nextUrl', { value: new URL(url), configurable: true });
  return request;
}

async function callPost(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await postItem(
    nextRequest(`http://localhost:3000/api/worktrees/${WT}/mem/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', host: 'localhost:3000' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: WT }) }
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function callPatch(itemId: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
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

/** `commandmate mem …` with its body handed to the real POST / PATCH route. */
async function callCli(argv: string[]): Promise<Answer> {
  for (const name of SESSION_ENV) delete process.env[name];
  process.env.CM_PORT = PORT;
  const items = /\/api\/worktrees\/([^/]+)\/mem\/items$/;
  const item = /\/api\/worktrees\/([^/]+)\/mem\/items\/([^/?]+)$/;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    let answered: { status: number; body: Record<string, unknown> } | null = null;
    if (items.test(url.pathname) && init?.method === 'POST') answered = await callPost(body);
    const match = item.exec(url.pathname);
    if (match && init?.method === 'PATCH') answered = await callPatch(decodeURIComponent(match[2]), body);
    if (!answered) answered = { status: 404, body: { ok: false, code: 'not_found', message: 'x' } };
    return new Response(JSON.stringify(answered.body), { status: answered.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  let exit: number | null = null;
  const stdout: string[] = [];
  const spies = [
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exit = code ?? 0;
      throw new Error('process.exit');
    }) as never),
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void stdout.push(args.join(' '))),
  ];
  try {
    await createMemCommand().parseAsync(['node', 'mem', ...argv, '--worktree', WT, '--instance', 'claude', '--json']);
  } catch (error) {
    if ((error as Error).message !== 'process.exit') throw error;
  } finally {
    for (const spy of spies) spy.mockRestore();
    global.fetch = originalFetch;
  }
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(stdout.join('\n')) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const failed = exit !== 0;
  return { ...NONE, exit, code: failed ? str(body.code) : null, field: failed ? str(body.field) : null, reason: failed ? str(body.reason) : null };
}

function argvOf(body: Record<string, unknown>): string[] {
  const argv: string[] = [];
  const flags: Array<[string, string]> = [
    ['kind', '--kind'],
    ['text', '--text'],
    ['closeWhen', '--close-when'],
    ['promoteTo', '--promote-to'],
    ['expiresAt', '--expires-at'],
    ['quote', '--quote'],
    ['quoteAt', '--quote-at'],
  ];
  for (const [field, flag] of flags) if (typeof body[field] === 'string') argv.push(flag, body[field] as string);
  return argv;
}

/** A hand-off from the screen: the request, the proposal, done, then the person's approval. */
async function viaHandoff(world: Database.Database, proposal: Record<string, unknown>): Promise<{ answer: Answer; writes: number }> {
  openBoundary(world, {
    worktreeId: WT,
    instanceId: 'claude',
    cliToolId: 'claude',
    lifetime: readInstanceLifetime(world, WT, 'claude'),
    kind: 'launch',
    evidence: 'launch',
    openedAt: clock,
  });
  const created = await handoffCreate(world, SCREEN, WT, { instanceId: 'claude' });
  if (created.status !== 201) throw new Error(`handoff create: ${JSON.stringify(created.body)}`);
  const rid = (created.body as HandoffCreateResponse).request.id;
  const proposed = await handoffPropose(world, WT, rid, { instanceId: 'claude', ...proposal });
  const stored = (proposed.body as { proposal?: { id: string; fingerprint: string } }).proposal;
  if (proposed.status !== 201 || !stored) {
    const body = proposed.body as Record<string, unknown>;
    return { answer: { ...NONE, status: proposed.status, result: 'refused', code: str(body.code), field: str(body.field), reason: str(body.reason) }, writes: 0 };
  }
  const done = await handoffDone(world, WT, rid, { instanceId: 'claude' });
  if (done.status !== 200) throw new Error(`handoff done: ${JSON.stringify(done.body)}`);
  const version = (handoffRead(world, WT, rid).body as HandoffReadResponse).request.version;
  const { value: decided, writes: n } = await counted(() =>
    handoffDecide(world, SCREEN, WT, rid, { ifVersion: version, decisions: [{ proposalId: stored.id, fingerprint: stored.fingerprint, action: 'approve' }] })
  );
  const result = (decided.body as HandoffDecideResponse).results?.[0];
  return { answer: { ...NONE, status: proposed.status, result: result?.result ?? `status ${decided.status}`, code: result?.code ?? null }, writes: n };
}

// ---------------------------------------------------------------------------
// 1. The creation
// ---------------------------------------------------------------------------

function itemIds(world: Database.Database): string[] {
  return (world.prepare('SELECT id FROM mem_items ORDER BY rowid').all() as Array<{ id: string }>).map((row) => row.id);
}

async function runCreate(input: Record<string, unknown>): Promise<CreateOutcome> {
  const row = input as CreateRow;
  setClock(T0);
  const world = await freshWorld({ popup: row.entrance === 'handoff' });
  const expiresAt = createExpiryInput(row.expiry);
  const closeWhen = condInput(row.cond, T0);
  const body: Record<string, unknown> = {
    kind: row.kind,
    text: ORIGINAL_TEXT,
    ...(row.dest === 'none' ? {} : { promoteTo: row.dest }),
    ...(closeWhen !== null ? { closeWhen } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
  };
  const before = itemIds(world);
  let answer: Answer;
  let n: number;
  if (row.entrance === 'cli') {
    ({ value: answer, writes: n } = await counted(() => callCli(['add', ...argvOf(body)])));
  } else if (row.entrance === 'api') {
    const { value, writes: count } = await counted(() => callPost({ instanceId: 'claude', ...body }));
    answer = answerOfBody(value.status, value.body);
    n = count;
  } else if (row.entrance === 'screen') {
    const { value, writes: count } = await counted(() =>
      memWriteFromScreen(world, SCREEN, WT, { op: 'add', author: 'human', body: { instanceId: 'claude', key: 'k-4354', expectBranch: BRANCH, ...body } })
    );
    answer = answerOfBody(value.status, value.body as Record<string, unknown>);
    n = count;
  } else {
    ({ answer, writes: n } = await viaHandoff(world, { op: 'add', ...body }));
  }
  const added = itemIds(world).filter((id) => !before.includes(id));
  const record = added.length === 1 ? getMemRecord(world, added[0]) : null;
  return {
    answer,
    stored: record ? { kind: record.kind, state: record.state, promoteTo: record.promoteTo, condition: conditionOf(record.closeWhen) } : null,
    added: added.length,
    writes: n,
  };
}

defineTableTest<CreateOutcome>({
  name: '[#4354 PR1c] the creation: a decision needs a destination or a marked expiry in [now+5m, now+7d] (store, four entrances)',
  axes: {
    entrance: { values: CREATE_ENTRANCES, neutral: 'api', label: plainLabel },
    kind: { values: CREATE_KINDS, neutral: 'decision', label: plainLabel },
    dest: { values: CREATE_DESTS, neutral: 'none', label: plainLabel },
    expiry: { values: EXPIRIES, neutral: 'none', label: plainLabel },
    cond: { values: CONDS, neutral: 'none', label: plainLabel },
  },
  exclude: [
    { when: (row) => row.kind === 'next' && row.dest !== 'none', reason: '行き先は decision の欄。next の add の行き先の扱いは PR1c の範囲の外で変えない（K3 は行き先なしの next の行で見る）' },
    { when: (row) => row.kind === 'next' && row.expiry !== 'none' && row.expiry !== '7d', reason: 'decision でない kind の expiresAt は値を問わず invalid_request（D3）。7d の 1 値で見る' },
    { when: (row) => row.entrance === 'screen' && row.expiry !== 'none' && row.expiry !== '7d', reason: '画面は expiresAt を運ばない（読まない）。読まないことを 7d の 1 値で見る' },
    { when: (row) => row.entrance === 'handoff' && row.expiry !== 'none', reason: 'handoff の提案は --expires-at を運ばない（brief D8・§0）' },
  ],
  oracle: createOracle,
  run: runCreate,
});

// ---------------------------------------------------------------------------
// 2. The update
// ---------------------------------------------------------------------------

async function runUpdate(input: Record<string, unknown>): Promise<UpdateOutcome> {
  const row = input as UpdateRow;
  setClock(T0);
  const world = await freshWorld({ popup: row.entrance === 'handoff' });
  const id = await storedDecision(world, prevShape(row.prev as Prev), row.state);
  setClock(T1);
  const read = getMemRecord(world, id)!;
  const before = snapshot(world, id);
  const body = touchBody(row.touch as Touch);
  let answer: Answer;
  let n: number;
  if (row.entrance === 'cli') {
    ({ value: answer, writes: n } = await counted(() => callCli(['update', id, '--if-version', String(read.version), ...argvOf(body)])));
  } else if (row.entrance === 'api') {
    const { value, writes: count } = await counted(() => callPatch(id, { instanceId: 'claude', ifVersion: read.version, ...body }));
    answer = answerOfBody(value.status, value.body);
    n = count;
  } else if (row.entrance === 'screen') {
    const { value, writes: count } = await counted(() =>
      memWriteFromScreen(world, SCREEN, WT, { op: 'update', author: 'human', itemId: id, body: { instanceId: 'claude', ifVersion: read.version, ...body } })
    );
    answer = answerOfBody(value.status, value.body as Record<string, unknown>);
    n = count;
  } else {
    ({ answer, writes: n } = await viaHandoff(world, { op: 'update', itemId: id, baseVersion: read.version, ...body }));
  }
  const after = getMemRecord(world, id)!;
  return {
    answer,
    stored: {
      promoteTo: after.promoteTo,
      condition: conditionOf(after.closeWhen),
      text: after.text,
      quote: after.quote,
      versionDelta: after.version - read.version,
      unchanged: snapshot(world, id) === before,
    },
    writes: n,
  };
}

defineTableTest<UpdateOutcome>({
  name: '[#4354 PR1c] the update: judged on the values after it, only when it touches the destination, the condition or the expiry (store, four entrances)',
  axes: {
    entrance: { values: CREATE_ENTRANCES, neutral: 'api', label: plainLabel },
    prev: { values: PREVS, neutral: 'grant', label: plainLabel },
    touch: { values: TOUCHES, neutral: 'text', label: plainLabel },
    state: { values: UPDATE_STATES, neutral: 'open', label: plainLabel },
  },
  exclude: [
    { when: (row) => row.entrance === 'screen' && !SCREEN_TOUCHES.has(row.touch as Touch), reason: '画面の update が読むのは text・closeWhen（と evidence）。読まない欄は expiresAt の 1 値で見る' },
    { when: (row) => row.entrance === 'handoff' && !HANDOFF_TOUCHES.has(row.touch as Touch), reason: 'handoff の update の提案が運ぶのは text・closeWhen（evidence）。expiresAt は足さない（brief D8）' },
    { when: (row) => row.entrance === 'handoff' && row.state !== 'open', reason: 'handoff の提案は open の項目にだけ作れる（recorded の拒否は PR1b の handoff の表が見る）' },
    {
      when: (row) => row.state === 'recorded' && (row.entrance !== 'api' || !['text', 'expiresAt:+5m', 'closeWhen:issue:#9'].includes(row.touch as string)),
      reason: 'recorded は規則より先に state_forbids（store の順）。API の 3 値で見る（PR1b の表が残りを見る）',
    },
  ],
  oracle: updateOracle,
  run: runUpdate,
});

// ---------------------------------------------------------------------------
// 3. The race (#14)
// ---------------------------------------------------------------------------

async function runRace(input: Record<string, unknown>): Promise<RaceOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, prevShape('grant'));
  setClock(T1);
  const read = getMemRecord(world, id)!;
  const change = input.case as string;
  const deps: MemServiceDeps = {
    // The target's await: after the service read the row, before the store's transaction.
    observe: async () => {
      if (change === 'mark-removed') {
        world.prepare('UPDATE mem_items SET close_when = ? WHERE id = ?').run(closeWhenJson({ type: 'at', expires: false, epochMs: GRANT_EXPIRY }), id);
      } else if (change === 'destination-added') {
        world.prepare("UPDATE mem_items SET promote_to = 'issue:#3' WHERE id = ?").run(id);
      }
      return { branch: BRANCH, detached: false, head: null, commonDir: '/c/.git', known: true };
    },
  };
  const body = change === 'destination-added' ? { closeWhen: 'issue:#9' } : { expiresAt: iso(T1 + 5 * 60 * 1000) };
  const answered = await memUpdateItem(world, WT, id, { instanceId: 'claude', ifVersion: read.version, ...body }, deps);
  const payload = answered.body as Record<string, unknown>;
  const failed = answered.status >= 400;
  return {
    status: answered.status,
    code: failed ? str(payload.code) : null,
    reason: failed ? str(payload.reason) : null,
    versionDelta: getMemRecord(world, id)!.version - read.version,
  };
}

defineTableTest<RaceOutcome>({
  name: '[#4354 PR1c] the rule judges the row read inside the store’s transaction, not the one the service read before its await',
  axes: {
    case: {
      values: RACE_CASES,
      neutral: 'untouched',
      label: plainLabel,
      alike: [{ value: 'destination-added', reason: '行き先が足された行は受ける（未接触と同じ答え）。サービスが先に読んだ行（行き先なし）で判定すると destination_required になるので、同じ答えであることが判定の場所を示す' }],
    },
  },
  oracle: raceOracle,
  run: runRace,
});

// ---------------------------------------------------------------------------
// 4. The expiry
// ---------------------------------------------------------------------------

function expireDeps(): MemServiceDeps {
  return {
    resolveCommonDir: async () => '/c/.git',
    pathExists: () => true,
    observe: async () => ({ branch: BRANCH, detached: false, head: null, commonDir: '/c/.git', known: true }),
    git: { originUrl: async () => 'git@github.com:o/r.git', refTip: async () => null },
    now: () => clock,
    evaluation: { exec: async () => ({ code: 1, stdout: '', stderr: 'no exec', timedOut: false, aborted: false, missing: false, overflow: false }), now: () => clock },
  };
}

const scopeOfWorld = (): MemScope => ({ storageRepositoryId: repoId, readRepositoryIds: [repoId], branch: BRANCH, worktreeId: null });

function expireJson(row: ExpireRow): string {
  if (row.json === 'unreadable') return '{"schema":1,"type":"at",';
  const value: Record<string, unknown> = { schema: row.json === 'schema2' ? 2 : 1, type: 'at', epochMs: EXPIRE_AT, offset: '+00:00' };
  if (row.mark === 'marked') value.expires = true;
  return JSON.stringify(value);
}

async function runExpire(input: Record<string, unknown>): Promise<ExpireOutcome> {
  const row = input as ExpireRow;
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, { promoteTo: 'issue:#3', condition: { type: null, expires: false, epochMs: null } }, row.state);
  world.prepare('UPDATE mem_items SET promote_to = ?, close_when = ? WHERE id = ?').run(row.dest === 'none' ? null : row.dest, expireJson(row), id);
  if (row.mode === 'off' || row.mode === 'derived') setMode(world, repoId, row.mode);
  if (row.mode === 'ambiguous') {
    // A second root of the same repository (the same common dir) whose settings differ.
    const rootB = path.join(dir as string, 'root-b');
    mkdirSync(rootB);
    const other = createRepository(world, { name: 'repo-b', path: rootB, cloneSource: 'local' }).id;
    setMode(world, other, 'off');
  }
  setClock(row.timing === 'before' ? EXPIRE_AT - HOUR : EXPIRE_AT + HOUR);
  const read = getMemRecord(world, id)!;
  let count: number | null = null;
  const spec = { via: 'worktree' as const, worktreeId: WT };
  switch (row.entrance) {
    case 'check':
      await memCheck(world, spec, {}, expireDeps());
      break;
    case 'list':
      await memList(world, spec, {}, expireDeps());
      break;
    case 'count':
      count = countOpenItems(world, scopeOfWorld(), 'decision');
      break;
    case 'present':
      presentMemItem(getMemRecord(world, id)!, { now: clock });
      break;
  }
  const after = getMemRecord(world, id)!;
  const record = world.prepare('SELECT end_reason FROM mem_close_records WHERE item_id = ?').get(id) as { end_reason: string } | undefined;
  const notices = (world.prepare('SELECT COUNT(*) AS n FROM mem_notices WHERE item_id = ?').get(id) as { n: number }).n;
  return {
    state: after.state,
    closeReason: after.closeReason,
    endReason: record?.end_reason ?? null,
    notices,
    versionDelta: after.version - read.version,
    count,
  };
}

defineTableTest<ExpireOutcome>({
  name: '[#4354 PR1c] an expired grant is closed by the write’s evaluation only; a destination, an unmarked at, recorded, a mode not on or an unreadable condition never close it',
  axes: {
    entrance: {
      values: EXPIRE_ENTRANCES,
      neutral: 'check',
      label: plainLabel,
      alike: [{ value: 'list', reason: 'mem list も書き込みの評価の口（evaluateMemConditions、trigger list）。check と同じ答えであることを固定する' }],
    },
    state: { values: EXPIRE_STATES, neutral: 'open', label: plainLabel },
    dest: { values: EXPIRE_DESTS, neutral: 'none', label: plainLabel },
    mark: { values: MARKS, neutral: 'marked', label: plainLabel },
    timing: { values: TIMINGS, neutral: 'after', label: plainLabel },
    mode: { values: MODES, neutral: 'on', label: plainLabel },
    json: { values: JSONS, neutral: 'ok', label: plainLabel },
  },
  exclude: [
    {
      when: (row) => (row.mode !== 'on' || row.json !== 'ok') && !(row.entrance === 'check' && row.state === 'open' && row.dest === 'none' && row.mark === 'marked'),
      reason: 'mode と JSON の軸（I3）は、閉じうるただ 1 つの形（open・行き先なし・印つき）を check で見る。ほかの形は mode on・JSON ok の行が閉じないことを示す',
    },
  ],
  oracle: expireOracle,
  run: runExpire,
});

async function runDirect(input: Record<string, unknown>): Promise<DirectOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const name = input.case as string;
  const marked = name !== 'unmarked';
  const id = await storedDecision(world, { promoteTo: null, condition: { type: 'at', expires: marked, epochMs: EXPIRE_AT } }, name === 'recorded-grant' ? 'recorded' : 'open');
  if (name === 'grant+promote_to') world.prepare("UPDATE mem_items SET promote_to = 'issue:#3' WHERE id = ?").run(id);
  const read = getMemRecord(world, id)!;
  const version = name === 'stale-version' ? read.version - 1 : read.version;
  setClock(EXPIRE_AT + HOUR);
  const closed = world.transaction(() => closeMemItemByCondition(world, id, { version, closeWhen: read.closeWhen }, clock))();
  const after = getMemRecord(world, id)!;
  return { closed: closed !== null, state: after.state, closeReason: after.closeReason };
}

defineTableTest<DirectOutcome>({
  name: '[#4354 PR1c] closeMemItemByCondition (called straight): the destination, the mark and the state are checked apart from the version (A P2-6)',
  axes: { case: { values: DIRECT_CASES, neutral: 'grant', label: plainLabel } },
  oracle: directOracle,
  run: runDirect,
});

// ---------------------------------------------------------------------------
// 5. The prompts and the count
// ---------------------------------------------------------------------------

function suggestShape(name: SuggestCase): { promoteTo: string | null; condition: StoredCondition } {
  switch (name) {
    case 'legacy':
      return { promoteTo: null, condition: { type: null, expires: false, epochMs: null } };
    case 'legacy-at':
      return { promoteTo: null, condition: { type: 'at', expires: false, epochMs: LEGACY_AT } };
    case 'grant':
      return { promoteTo: null, condition: { type: 'at', expires: true, epochMs: GRANT_EXPIRY } };
    case 'grant-expired':
      return { promoteTo: null, condition: { type: 'at', expires: true, epochMs: T1 - HOUR } };
    case 'dest':
      return { promoteTo: 'issue:#3', condition: { type: null, expires: false, epochMs: null } };
    case 'dest+expired':
      return { promoteTo: 'issue:#3', condition: { type: 'at', expires: true, epochMs: T1 - HOUR } };
  }
}

async function runSuggest(input: Record<string, unknown>): Promise<SuggestOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, suggestShape(input.case as SuggestCase));
  setClock(T1);
  const record = getMemRecord(world, id) as MemRecord;
  const judged = judgeSuggestions({
    full: false,
    now: clock,
    caller: { instanceId: 'claude', incarnation: record.owner.incarnation, onRoster: true },
    slot: null,
    items: [record],
    openCounts: {},
    conditions: new Map(),
    closedNow: null,
    versionChanged: [],
    missingEvidence: () => 0,
    withheld: () => false,
  });
  const codes = judged.hits.map((hit) => hit.code as string);
  return {
    noDestination: codes.includes('decision_no_destination'),
    grantExpired: codes.includes('decision_grant_expired'),
    count: countOpenItems(world, scopeOfWorld(), 'decision'),
  };
}

defineTableTest<SuggestOutcome>({
  name: '[#4354 PR1c] decision_no_destination holds without a destination or a marked expiry; decision_grant_expired and the count read the expired grant',
  axes: {
    case: {
      values: SUGGEST_CASES,
      neutral: 'legacy',
      label: plainLabel,
      alike: [{ value: 'legacy-at', reason: '印の無い at は期限ではない（I6）。行き先も印つきの期限も無い legacy と同じ答えであることを固定する' }],
    },
  },
  oracle: suggestOracle,
  run: runSuggest,
});

// ---------------------------------------------------------------------------
// 6. checkDecisionDestinationRule, pure
// ---------------------------------------------------------------------------

function closeWhenOf(condition: StoredCondition): MemCloseWhen | null {
  if (condition.type === null) return null;
  if (condition.type === 'at') {
    return { schema: 1, type: 'at', epochMs: condition.epochMs as number, offset: '+00:00', ...(condition.expires ? { expires: true as const } : {}) };
  }
  if (condition.type === 'issue') return { schema: 1, type: 'issue', host: 'github.com', owner: 'o', repo: 'r', number: 9 };
  if (condition.type === 'pr') return { schema: 1, type: 'pr', host: 'github.com', owner: 'o', repo: 'r', number: 8, state: 'merged' };
  return { schema: 1, type: 'branch', repositoryId: 'r', name: 'main', event: 'deleted', into: null, scope: 'local', tipAtCreate: '' };
}

const ruleRow = (spec: RuleRowSpec) => ({ promoteTo: spec.promoteTo, closeWhen: closeWhenOf(spec.condition), createdAt: spec.createdAt });

function runRule(input: Record<string, unknown>): RuleOutcome {
  const spec = RULE_CASES[String(input.case)];
  const refused = checkDecisionDestinationRule(
    spec.prev === null ? null : ruleRow(spec.prev),
    { ...ruleRow(spec.next), touchesRule: spec.touchesRule, expiresAtGiven: spec.expiresAtGiven },
    spec.now
  );
  return refused === null ? { code: null, field: null, reason: null } : { code: refused.code, field: refused.field, reason: refused.reason ?? null };
}

const SAME_AS_NONE = 'destination_required（行き先も印つきの期限も無い）。create:none と同じ答えであることを固定する';

defineTableTest<RuleOutcome>({
  name: '[#4354 PR1c] checkDecisionDestinationRule: the rows of design §3.1 and §5',
  axes: {
    case: {
      values: RULE_CASE_NAMES,
      neutral: 'create:none',
      label: plainLabel,
      alike: [
        { value: 'create:at-unmarked', reason: `印の無い at（--close-when at:）は期限ではない（A P2-3）: ${SAME_AS_NONE}` },
        { value: 'create:issue', reason: `許可の期限は時刻だけ（§2.4）: ${SAME_AS_NONE}` },
        { value: 'create:pr', reason: `許可の期限は時刻だけ（§2.4）: ${SAME_AS_NONE}` },
        { value: 'create:branch', reason: `許可の期限は時刻だけ（§2.4）: ${SAME_AS_NONE}` },
        { value: 'update:grant-closeWhen-issue', reason: `条件を当てると印が外れる（D2、書いた後の値で判定）: ${SAME_AS_NONE}` },
        { value: 'update:legacy-closeWhen-issue', reason: `規則の欄に触れる update は書いた後の値で判定（D2。#4354 PR1c STOP 1 ② 人の判断待ち）: ${SAME_AS_NONE}` },
      ],
    },
  },
  oracle: ruleOracle,
  run: runRule,
});
