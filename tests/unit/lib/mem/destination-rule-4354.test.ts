/**
 * A decision needs a destination or a short expiry; an expired grant is closed by the write's
 * evaluation only (Issue #4354 PR1c, design `docs/design/mem-approval-4354.md` §3.1・§3.2・§3.4・
 * §4.4・§5). Its tables, every expectation from `destination-rule-4354.oracle.ts`:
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
 *   6. `checkDecisionDestinationRule`, pure;
 *   8. the rows of the first review (a key's retry, the time of a direct close, the pair, the count's
 *      reading of the time, the brief, I6 on list / close / purge, `memTransition`, a next's expiry,
 *      the evaluation's race and transaction, whose prompt `decision_grant_expired` is).
 *
 * Each row reads the stored rows again (every column of the item's rows, before and after). Every table
 * that opens a database holds the whole database after its rows (K1, S19・S19-1, `db-diff-4354.ts`) but
 * the exclusion list's (Rule・Transition: no database; Suggest・Grant: `judgeSuggestions` is pure): it is a
 * held table (`run: held(…)`, `held-table-4354.ts`: one window per row, compared, nothing after it), every
 * stage of its entrance — a read too (`countOpenItems`, `presentMemItem`, `readMemSource`) — runs in the
 * window (`runRow`; the entrances of `entrances-4354.ts` throw outside it, its fixtures inside it), and
 * `expectDbAfter` holds the image before plus the oracle's effects (table, key, the value of every column
 * that moves), the schema, `user_version`, and the connection's counter of changed rows equal to the
 * effects plus the declared rewrites. A refusal and an acceptance go through the same comparison.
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
import { expectDbAfter, resolveEffects, runRow, type Effect, type RowRun } from './db-diff-4354';
import { held } from './held-table-4354';
import {
  closeMemItemByConditionIn,
  countOpenItemsIn,
  forExcludedTable,
  fx,
  handoffCreateIn,
  handoffDecideIn,
  handoffDoneIn,
  handoffProposeIn,
  handoffReadIn,
  memAddItemIn,
  memCheckIn,
  memCloseItemIn,
  memCommandIn,
  memListIn,
  memPurgeIn,
  memUpdateItemIn,
  memWriteFromScreenIn as screenWriteIn,
  patchItemIn,
  postItemIn,
  presentMemItemIn,
  readMemSourceIn,
} from './entrances-4354';
import { insertLegacyDecision } from './legacy-row-4354';
import {
  WT,
  WT2,
  SCREEN_KEY,
  NEXT_NEW_TEXT,
  CONDS,
  EPOCH_TEXT,
  EVAL_RACE_TEXT,
  ROSTER_LEFT_AGENTS,
  epochSchemaText,
  type EpochValue,
  ENTRY_CASES,
  ROSTER_CASES,
  OTHER_WORKTREE_CASES,
  entryOracle,
  rosterOracle,
  otherWorktreeOracle,
  type EntryOutcome,
  type RosterOutcome,
  type OtherWorktreeOutcome,
  BRIEF_CASES,
  DIRECT_TIMINGS,
  EPOCH_ENTRANCES,
  EPOCH_VALUES,
  EVAL_RACE_CASES,
  EXTENDED_AT,
  GRANT_CASES,
  LEGACY_OPS,
  LEGACY_SHAPES,
  MINUTE,
  NEXT_TOUCHES,
  PAIR_CASES,
  REPLAY_CASES,
  SUGGEST_MODES,
  TRANSITION_DESTS,
  TRANSITION_KINDS,
  TRANSITION_STATES,
  TXN_CASES,
  briefOracle,
  directTimingOracle,
  epochOracle,
  evalRaceOracle,
  grantOracle,
  legacyOracle,
  nextOracle,
  pairOracle,
  replayOracle,
  transitionOracle,
  txnOracle,
  type BriefOutcome,
  type DirectTimingOutcome,
  type EpochOutcome,
  type EvalRaceOutcome,
  type GrantOutcome,
  type LegacyOutcome,
  type NextOutcome,
  type PairOutcome,
  type ReplayOutcome,
  type TransitionOutcome,
  type TxnOutcome,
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
  LIFETIMES,
  NO_CONDITION,
  at,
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
import { getOrCreateWorktreeIncarnation } from '@/lib/mem/incarnation';
import { getMemRecord, getMemSettings, memRequestFingerprint, saveMemSettings, type MemScope } from '@/lib/db/mem-db';
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import type { MemServiceDeps } from '@/lib/mem/service';
import { memTransition } from '@/lib/mem/transitions';
import type { BriefSourceContext } from '@/lib/brief/sources';
import type { MemTargetResolved } from '@/lib/mem/target';
import type { MemRecord } from '@/lib/mem/present';
import { checkDecisionDestinationRule } from '@/lib/mem/validate';
import { judgeSuggestions } from '@/lib/mem-suggest/rules';
import { SCREEN_CLIENT_HEADER } from '@/lib/security/screen-request';
import type { HandoffCreateResponse, HandoffDecideResponse, HandoffReadResponse } from '@/lib/handoff/types';
import type { MemCheckResponse, MemCloseWhen, MemListResponse, MemWriteResponse } from '@/types/mem';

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

/**
 * K1 (S19): the database after the row against the image before plus the oracle's effects. The names
 * the effects use are bound here: `repo` (the fixture's repository), `wtInc` / `wt2Inc` / `inc` (the
 * incarnations of WT, WT2 and claude as their rows hold them after the row — random tokens, free in
 * their own rows only), and what the answer or the fixture names (`item`, a hand-off's ids).
 */
function expectDb(world: Database.Database, run: RowRun<unknown>, expected: { effects: Effect[]; rewrites?: number }, names: Record<string, unknown> = {}): void {
  const incarnation = (sql: string, ...args: unknown[]) => (world.prepare(sql).get(...args) as { incarnation: string } | undefined)?.incarnation;
  const bindings = {
    repo: repoId,
    wtInc: incarnation('SELECT incarnation FROM mem_worktree_incarnations WHERE worktree_id = ?', WT),
    wt2Inc: incarnation('SELECT incarnation FROM mem_worktree_incarnations WHERE worktree_id = ?', WT2),
    inc: incarnation('SELECT incarnation FROM mem_instance_incarnations WHERE worktree_id = ? AND instance_id = ?', WT, 'claude'),
    ...names,
  };
  expectDbAfter(run.before, run.after, resolveEffects(expected.effects, bindings), { rewrites: expected.rewrites ?? 0 });
}

/** The screen's write, as an entrance of the row: inside its window (`entrances-4354.ts`). */
const memWriteFromScreenIn = (world: Database.Database, input: Parameters<typeof screenWriteIn>[3]) => screenWriteIn(world, SCREEN, WT, input);

/** The entrances of the hand-off: every step inside the row's window. */
const hCreate = handoffCreateIn;
const hPropose = handoffProposeIn;
const hDone = handoffDoneIn;
const hRead = handoffReadIn;
const hDecide = handoffDecideIn;


async function freshWorld(options: { popup?: boolean; mode?: 'on' | 'off' | 'derived' } = {}): Promise<Database.Database> {
  dir = makeTempDir('mem-destination-rule-4354-');
  const root = path.join(dir, 'root');
  const wt = path.join(dir, 'wt');
  mkdirSync(root);
  mkdirSync(path.join(wt, 'docs'), { recursive: true });
  const world = new Database(template);
  world.pragma('foreign_keys = ON');
  db = world;
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(world);
  repoId = createRepository(world, { name: 'repo', path: root, cloneSource: 'local' }).id;
  world.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(WT, WT, wt, root);
  mkdirSync(path.join(dir, 'wt2'));
  world.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(WT2, WT2, path.join(dir, 'wt2'), root);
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
  if (json === null) return NO_CONDITION;
  const value = JSON.parse(json) as { type: string; expires?: unknown; epochMs?: unknown; schema?: unknown; offset?: unknown };
  return {
    type: value.type,
    expires: value.expires === true,
    epochMs: value.type === 'at' ? (value.epochMs as number) : null,
    schema: typeof value.schema === 'number' ? value.schema : null,
    offset: typeof value.offset === 'string' ? value.offset : null,
  };
}

/**
 * A stored decision of the shape, made straight in the database (I6: a row a store before PR1c could
 * hold). `mem add` with a destination makes it (taken before and after PR1c); its columns are then
 * set without its version.
 */
async function storedDecision(world: Database.Database, shape: { promoteTo: string | null; condition: StoredCondition }, state: string = 'open'): Promise<string> {
  const made = await fx.add(world, WT, { instanceId: 'claude', kind: 'decision', text: ORIGINAL_TEXT, promoteTo: 'issue:#3' });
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
  const response = await postItemIn(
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
  const response = await patchItemIn(
    nextRequest(`http://localhost:3000/api/worktrees/${WT}/mem/items/${itemId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', host: 'localhost:3000' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: WT, itemId }) }
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** `commandmate mem …` with its body handed to the real POST / PATCH route; the answer and the item it names. */
async function callCli(argv: string[]): Promise<{ answer: Answer; itemId?: string }> {
  const command = memCommandIn();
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
    await command.parseAsync(['node', 'mem', ...argv, '--worktree', WT, '--instance', 'claude', '--json']);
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
  const answer: Answer = { ...NONE, exit, code: failed ? str(body.code) : null, field: failed ? str(body.field) : null, reason: failed ? str(body.reason) : null };
  return { answer, itemId: (body.item as { id?: string } | undefined)?.id };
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

/** The conversation a hand-off needs (a fixture, before the row's window): its boundary's id. */
function openConversation(world: Database.Database): string {
  return openBoundary(world, {
    worktreeId: WT,
    instanceId: 'claude',
    cliToolId: 'claude',
    lifetime: readInstanceLifetime(world, WT, 'claude'),
    kind: 'launch',
    evidence: 'launch',
    openedAt: clock,
  }).id;
}

/**
 * A hand-off from the screen, every step inside the row's window (S19): the request, the proposal,
 * done, then the person's approval. The names its effects use: `request`, `proposal`, `fingerprint`.
 */
async function viaHandoff(world: Database.Database, proposal: Record<string, unknown>): Promise<{ answer: Answer; names: Record<string, unknown> }> {
  const created = await hCreate(world, SCREEN, WT, { instanceId: 'claude' });
  if (created.status !== 201) throw new Error(`handoff create: ${JSON.stringify(created.body)}`);
  const rid = (created.body as HandoffCreateResponse).request.id;
  const proposed = await hPropose(world, WT, rid, { instanceId: 'claude', ...proposal });
  const stored = (proposed.body as { proposal?: { id: string; fingerprint: string } }).proposal;
  if (proposed.status !== 201 || !stored) {
    const body = proposed.body as Record<string, unknown>;
    return {
      answer: { ...NONE, status: proposed.status, result: 'refused', code: str(body.code), field: str(body.field), reason: str(body.reason) },
      names: { request: rid },
    };
  }
  const done = await hDone(world, WT, rid, { instanceId: 'claude' });
  if (done.status !== 200) throw new Error(`handoff done: ${JSON.stringify(done.body)}`);
  const version = (hRead(world, WT, rid).body as HandoffReadResponse).request.version;
  const decided = await hDecide(world, SCREEN, WT, rid, { ifVersion: version, decisions: [{ proposalId: stored.id, fingerprint: stored.fingerprint, action: 'approve' }] });
  const result = (decided.body as HandoffDecideResponse).results?.[0];
  return {
    answer: { ...NONE, status: proposed.status, result: result?.result ?? `status ${decided.status}`, code: result?.code ?? null },
    names: { request: rid, proposal: stored.id, fingerprint: stored.fingerprint },
  };
}

// ---------------------------------------------------------------------------
// 1. The creation
// ---------------------------------------------------------------------------

function itemIds(world: Database.Database): string[] {
  return (world.prepare('SELECT id FROM mem_items ORDER BY rowid').all() as Array<{ id: string }>).map((row) => row.id);
}

async function runCreate(input: Record<string, unknown>, expected: CreateOutcome): Promise<CreateOutcome> {
  const row = input as CreateRow;
  setClock(T0);
  const world = await freshWorld({ popup: row.entrance === 'handoff' });
  // The axis of PM's decision Q1: whether the worktree's lifetime is recorded already (a write before).
  if (row.lifetime === 'recorded') getOrCreateWorktreeIncarnation(world, WT, T0);
  // A store before v66's rows: the roster's instances have no incarnation (the first write makes one).
  if (row.lifetime === 'old-db') world.prepare('DELETE FROM mem_instance_incarnations WHERE worktree_id = ?').run(WT);
  const boundary = row.entrance === 'handoff' ? openConversation(world) : null;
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
  const run = await runRow(world, async (): Promise<{ answer: Answer; names: Record<string, unknown> }> => {
    if (row.entrance === 'cli') {
      const { answer, itemId } = await callCli(['add', ...argvOf(body)]);
      return { answer, names: { item: itemId } };
    }
    if (row.entrance === 'api') {
      const value = await callPost({ instanceId: 'claude', ...body });
      return { answer: answerOfBody(value.status, value.body), names: { item: (value.body.item as { id?: string } | undefined)?.id } };
    }
    if (row.entrance === 'screen') {
      const value = await memWriteFromScreenIn(world, { op: 'add', author: 'human', body: { instanceId: 'claude', key: SCREEN_KEY, expectBranch: BRANCH, ...body } });
      return { answer: answerOfBody(value.status, value.body as Record<string, unknown>), names: { item: ((value.body as Record<string, unknown>).item as { id?: string } | undefined)?.id } };
    }
    return viaHandoff(world, { op: 'add', ...body });
  });
  const added = itemIds(world).filter((id) => !before.includes(id));
  // A hand-off's item is the one its proposal names as applied (the decide answers no id).
  const handoffItem = row.entrance === 'handoff' && run.value.names.proposal
    ? (world.prepare('SELECT applied_item_id AS id FROM mem_handoff_proposals WHERE id = ?').get(run.value.names.proposal) as { id: string | null }).id
    : undefined;
  expectDb(world, run, expected, { boundary, ...run.value.names, ...(handoffItem ? { item: handoffItem } : {}) });
  const record = added.length === 1 ? getMemRecord(world, added[0]) : null;
  return {
    answer: run.value.answer,
    stored: record ? { kind: record.kind, state: record.state, promoteTo: record.promoteTo, condition: conditionOf(record.closeWhen) } : null,
    effects: expected.effects,
    rewrites: expected.rewrites,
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
    lifetime: {
      values: LIFETIMES,
      neutral: 'none',
      label: plainLabel,
      alike: [
        {
          value: 'old-db',
          reason:
            'instance の世代も無い旧 DB（codex P2-5 の入力）: 答えは none と同じ（断る行の書き込みは世代の記録の 1 行だけ）。判定の前に世代を INSERT する変異（K1 の負の対照 b）を赤にする',
        },
      ],
    },
  },
  exclude: [
    {
      when: (row) => row.lifetime !== 'none' && (row.entrance === 'handoff' || row.cond !== 'none'),
      reason:
        'worktree の世代が既にある行（PM の決定 Q1 の軸）は、条件なしの全入口・kind・行き先・期限で見る。handoff は依頼を作るときに世代を記録するので軸が効かない（世代は常に既にある）',
    },
    { when: (row) => row.kind === 'next' && row.dest !== 'none', reason: '行き先は decision の欄。next の add の行き先の扱いは PR1c の範囲の外で変えない（K3 は行き先なしの next の行で見る）' },
    { when: (row) => row.kind === 'next' && row.expiry !== 'none' && row.expiry !== '7d', reason: 'decision でない kind の expiresAt は値を問わず invalid_request（D3）。7d の 1 値で見る' },
    { when: (row) => row.entrance === 'screen' && row.expiry !== 'none' && row.expiry !== '7d', reason: '画面は expiresAt を運ばない（読まない）。読まないことを 7d の 1 値で見る' },
    { when: (row) => row.entrance === 'handoff' && row.expiry !== 'none', reason: 'handoff の提案は --expires-at を運ばない（brief D8・§0）' },
  ],
  oracle: createOracle,
  // The run is handed the oracle's effects to hold the database to (`expectDbAfter`); the answer and the stored row are its own.
  run: held((row) => runCreate(row, createOracle(row))),
});

// ---------------------------------------------------------------------------
// 2. The update
// ---------------------------------------------------------------------------

async function runUpdate(input: Record<string, unknown>, expected: UpdateOutcome): Promise<UpdateOutcome> {
  const row = input as UpdateRow;
  setClock(T0);
  const world = await freshWorld({ popup: row.entrance === 'handoff' });
  const id = await storedDecision(world, prevShape(row.prev as Prev), row.state);
  setClock(T1);
  const boundary = row.entrance === 'handoff' ? openConversation(world) : null;
  const read = getMemRecord(world, id)!;
  const before = snapshot(world, id);
  const body = touchBody(row.touch as Touch);
  const run = await runRow(world, async (): Promise<{ answer: Answer; names: Record<string, unknown> }> => {
    if (row.entrance === 'cli') return { answer: (await callCli(['update', id, '--if-version', String(read.version), ...argvOf(body)])).answer, names: {} };
    if (row.entrance === 'api') {
      const value = await callPatch(id, { instanceId: 'claude', ifVersion: read.version, ...body });
      return { answer: answerOfBody(value.status, value.body), names: {} };
    }
    if (row.entrance === 'screen') {
      const value = await memWriteFromScreenIn(world, { op: 'update', author: 'human', itemId: id, body: { instanceId: 'claude', ifVersion: read.version, ...body } });
      return { answer: answerOfBody(value.status, value.body as Record<string, unknown>), names: {} };
    }
    return viaHandoff(world, { op: 'update', itemId: id, baseVersion: read.version, ...body });
  });
  expectDb(world, run, expected, { item: id, boundary, ...run.value.names });
  const after = getMemRecord(world, id)!;
  return {
    answer: run.value.answer,
    stored: {
      promoteTo: after.promoteTo,
      condition: conditionOf(after.closeWhen),
      text: after.text,
      quote: after.quote,
      versionDelta: after.version - read.version,
      unchanged: snapshot(world, id) === before,
    },
    effects: expected.effects,
    rewrites: expected.rewrites,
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
  run: held((row) => runUpdate(row, updateOracle(row))),
});

// ---------------------------------------------------------------------------
// 3. The race (#14)
// ---------------------------------------------------------------------------

async function runRace(input: Record<string, unknown>, expected: RaceOutcome): Promise<RaceOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, prevShape('grant'));
  setClock(T1);
  const read = getMemRecord(world, id)!;
  const change = input.case as string;
  let changed = false;
  const deps: MemServiceDeps = {
    // The target's await: after the service read the row, before the store's transaction (the row's input,
    // named by the oracle). Made once: the target observes the worktree more than once.
    observe: async () => {
      if (changed) return { branch: BRANCH, detached: false, head: null, commonDir: '/c/.git', known: true };
      changed = true;
      if (change === 'mark-removed') {
        world.prepare('UPDATE mem_items SET close_when = ? WHERE id = ?').run(closeWhenJson(at(GRANT_EXPIRY, false)), id);
      } else if (change === 'destination-added') {
        world.prepare("UPDATE mem_items SET promote_to = 'issue:#3' WHERE id = ?").run(id);
      }
      return { branch: BRANCH, detached: false, head: null, commonDir: '/c/.git', known: true };
    },
  };
  const body = change === 'destination-added' ? { closeWhen: 'issue:#9' } : { expiresAt: iso(T1 + 5 * 60 * 1000) };
  const run = await runRow(world, () => memUpdateItemIn(world, WT, id, { instanceId: 'claude', ifVersion: read.version, ...body }, deps));
  expectDb(world, run, expected, { item: id });
  const payload = run.value.body as Record<string, unknown>;
  const failed = run.value.status >= 400;
  return {
    status: run.value.status,
    code: failed ? str(payload.code) : null,
    reason: failed ? str(payload.reason) : null,
    versionDelta: getMemRecord(world, id)!.version - read.version,
    effects: expected.effects,
    rewrites: expected.rewrites,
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
  run: held((row) => runRace(row, raceOracle(row))),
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

async function runExpire(input: Record<string, unknown>, expected: ExpireOutcome): Promise<ExpireOutcome> {
  const row = input as ExpireRow;
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, { promoteTo: 'issue:#3', condition: NO_CONDITION }, row.state);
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
  const spec = { via: 'worktree' as const, worktreeId: WT };
  // Every entrance in the row's window, the reads too (S19-1): a read is held to write nothing.
  const run = await runRow(world, async (): Promise<{ count: number | null; unreflected: boolean | null }> => {
    switch (row.entrance) {
      case 'check': {
        const checked = await memCheckIn(world, spec, {}, expireDeps());
        const results = checked.status === 200 ? (checked.body as MemCheckResponse).results : [];
        return { count: null, unreflected: results.find((result) => result.itemId === id)?.condition.unreflected === true };
      }
      case 'list': {
        const listed = await memListIn(world, spec, {}, expireDeps());
        return { count: null, unreflected: listed.status === 200 ? (listed.body as MemListResponse).conditions?.[id]?.unreflected === true : false };
      }
      case 'count':
        return { count: countOpenItemsIn(world, scopeOfWorld(), 'decision'), unreflected: null };
      case 'present':
        presentMemItemIn(getMemRecord(world, id)!, { now: clock });
        return { count: null, unreflected: null };
    }
  });
  expectDb(world, run, expected, { item: id });
  const after = getMemRecord(world, id)!;
  const record = world.prepare('SELECT end_reason, outcome FROM mem_close_records WHERE item_id = ?').get(id) as { end_reason: string; outcome: string } | undefined;
  const notices = (world.prepare('SELECT COUNT(*) AS n FROM mem_notices WHERE item_id = ?').get(id) as { n: number }).n;
  return {
    state: after.state,
    closeReason: after.closeReason,
    endReason: record?.end_reason ?? null,
    notices,
    versionDelta: after.version - read.version,
    count: run.value.count,
    recordOutcome: record?.outcome ?? null,
    unreflected: run.value.unreflected,
    effects: expected.effects,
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
  run: held((row) => runExpire(row, expireOracle(row))),
});

async function runDirect(input: Record<string, unknown>, expected: DirectOutcome): Promise<DirectOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const name = input.case as string;
  const marked = name !== 'unmarked';
  const id = await storedDecision(world, { promoteTo: null, condition: at(EXPIRE_AT, marked) }, name === 'recorded-grant' ? 'recorded' : 'open');
  if (name === 'grant+promote_to') world.prepare("UPDATE mem_items SET promote_to = 'issue:#3' WHERE id = ?").run(id);
  const read = getMemRecord(world, id)!;
  const version = name === 'stale-version' ? read.version - 1 : read.version;
  setClock(EXPIRE_AT + HOUR);
  const run = await runRow(world, () => world.transaction(() => closeMemItemByConditionIn(world, id, { version, closeWhen: read.closeWhen }, clock))());
  expectDb(world, run, expected, { item: id });
  const after = getMemRecord(world, id)!;
  return { closed: run.value !== null, state: after.state, closeReason: after.closeReason, effects: expected.effects };
}

defineTableTest<DirectOutcome>({
  name: '[#4354 PR1c] closeMemItemByCondition (called straight): the destination, the mark and the state are checked apart from the version (A P2-6)',
  axes: { case: { values: DIRECT_CASES, neutral: 'grant', label: plainLabel } },
  oracle: directOracle,
  run: held((row) => runDirect(row, directOracle(row))),
});

// ---------------------------------------------------------------------------
// 5. The prompts and the count
// ---------------------------------------------------------------------------

function suggestShape(name: SuggestCase): { promoteTo: string | null; condition: StoredCondition } {
  switch (name) {
    case 'legacy':
      return { promoteTo: null, condition: NO_CONDITION };
    case 'legacy-at':
      return { promoteTo: null, condition: at(LEGACY_AT, false) };
    case 'grant':
      return { promoteTo: null, condition: at(GRANT_EXPIRY, true) };
    case 'grant-expired':
      return { promoteTo: null, condition: at(T1 - HOUR, true) };
    case 'dest':
      return { promoteTo: 'issue:#3', condition: NO_CONDITION };
    case 'dest+expired':
      return { promoteTo: 'issue:#3', condition: at(T1 - HOUR, true) };
  }
}

async function runSuggest(input: Record<string, unknown>): Promise<SuggestOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, suggestShape(input.case as SuggestCase));
  setClock(T1);
  const record = getMemRecord(world, id) as MemRecord;
  const judged = judgeSuggestions({
    // The full list (`mem check --suggest`): decision_grant_expired is not quiet's (claude P2-2); the
    // quiet side is the table of whose prompt it is (below).
    full: true,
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
    count: forExcludedTable.suggestCount(world, scopeOfWorld(), 'decision'),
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
        { value: 'update:legacy-closeWhen-issue', reason: `規則の欄に触れる update は書いた後の値で判定（D2。#4354 PR1c STOP 1 ② 人の答え 12-05）: ${SAME_AS_NONE}` },
      ],
    },
  },
  oracle: ruleOracle,
  run: runRule,
});

// ---------------------------------------------------------------------------
// 8. The rows of the first review (re-instruction 1)
// ---------------------------------------------------------------------------

const errorOf = (value: { status: number; body: Record<string, unknown> }) => ({
  code: value.status >= 400 ? str(value.body.code) : null,
  field: value.status >= 400 ? str(value.body.field) : null,
});

/** A `note` by claude: the template whose author's columns a decision before PR1c copies. */
async function authorTemplate(world: Database.Database): Promise<string> {
  const made = await fx.add(world, WT, { instanceId: 'claude', kind: 'note', text: 'template' });
  if (made.status !== 201) throw new Error(`template: ${JSON.stringify(made.body)}`);
  return (made.body as MemWriteResponse).item.id;
}

async function runReplay(input: Record<string, unknown>, expected: ReplayOutcome): Promise<ReplayOutcome> {
  const name = input.case as string;
  setClock(T0);
  const world = await freshWorld();
  const KEY = 'k-4354-replay';
  const grant = { instanceId: 'claude', kind: 'decision', text: ORIGINAL_TEXT, expiresAt: iso(T0 + 5 * MINUTE), key: KEY };
  let first: string;
  let again: Record<string, unknown>;
  if (name === 'legacy-replay') {
    const template = await authorTemplate(world);
    const owner = getMemRecord(world, template)!.owner;
    // The fingerprint the same request had before PR1c (`createMemItem`'s fields; nothing else is read).
    const fingerprint = memRequestFingerprint({
      branch: BRANCH,
      worktreeId: WT,
      instanceId: 'claude',
      incarnation: owner.incarnation,
      kind: 'decision',
      text: ORIGINAL_TEXT,
      closeWhen: null,
      promoteTo: null,
      quote: null,
      quoteAt: null,
      evidence: [],
    });
    first = insertLegacyDecision(world, template, { text: ORIGINAL_TEXT, key: KEY, fingerprint, at: T0 });
    again = { instanceId: 'claude', kind: 'decision', text: ORIGINAL_TEXT, key: KEY };
  } else {
    // The fixture through the service's add (the route's own body: the same fields), before the window.
    const { instanceId, ...fields } = grant;
    const made = await fx.add(world, WT, { instanceId, ...fields });
    if (made.status !== 201) throw new Error(`fixture grant: ${JSON.stringify(made.body)}`);
    first = (made.body as MemWriteResponse).item.id;
    again =
      name === 'grant-replay'
        ? grant
        : name === 'conflict'
          ? { ...grant, text: 'another text' }
          : name === 'conflict-expiry'
            ? { ...grant, expiresAt: iso(T0 + HOUR) }
            : { instanceId: 'claude', kind: 'decision', text: 'a new decision', key: 'k-4354-new' };
  }
  setClock(T0 + 1000);
  const before = snapshot(world, first);
  const run = await runRow(world, () => callPost(again));
  expectDb(world, run, expected, { item: first });
  const value = run.value;
  const item = value.body.item as { id?: string } | undefined;
  return {
    status: value.status,
    ...errorOf(value),
    replayed: value.status < 300 ? value.body.replayed === true : null,
    sameId: item?.id === first,
    rowUnchanged: snapshot(world, first) === before,
    effects: expected.effects,
  };
}

defineTableTest<ReplayOutcome>({
  name: '[#4354 PR1c] a key’s retry: the key decides first (replayed / duplicate_key), the rule judges a new row only (codex P1-1)',
  axes: {
    case: {
      values: REPLAY_CASES,
      neutral: 'grant-replay',
      label: plainLabel,
      alike: [
        { value: 'legacy-replay', reason: '行き先なしの旧行の同じ key・本文の再送も最初の項目を返す（I6）。期限つきの再送と同じ答えであることを固定する' },
        {
          value: 'conflict-expiry',
          reason: '同じ key・同じ本文で期限だけ違う再送も duplicate_key（S19-1 r4 P2-2: fingerprint が期限を含む）。本文違いの conflict と同じ答えであることを固定する',
        },
      ],
    },
  },
  oracle: replayOracle,
  run: held((row) => runReplay(row, replayOracle(row))),
});

async function runDirectTiming(input: Record<string, unknown>, expected: DirectTimingOutcome): Promise<DirectTimingOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, { promoteTo: null, condition: at(EXPIRE_AT, true) });
  const read = getMemRecord(world, id)!;
  const before = snapshot(world, id);
  setClock(input.timing === 'after' ? EXPIRE_AT + HOUR : input.timing === 'exact' ? EXPIRE_AT : EXPIRE_AT - DAY_MS);
  const run = await runRow(world, () => world.transaction(() => closeMemItemByConditionIn(world, id, { version: read.version, closeWhen: read.closeWhen }, clock))());
  expectDb(world, run, expected, { item: id });
  return { closed: run.value !== null, state: getMemRecord(world, id)!.state, unchanged: snapshot(world, id) === before, effects: expected.effects };
}

const DAY_MS = 24 * HOUR;

defineTableTest<DirectTimingOutcome>({
  name: '[#4354 PR1c] closeMemItemByCondition (called straight) closes a grant only once its time has come (codex P1-2)',
  axes: {
    timing: {
      values: DIRECT_TIMINGS,
      neutral: 'after',
      label: plainLabel,
      alike: [{ value: 'exact', reason: '期限ちょうどは来た（decideAt と同じ now >= epochMs）。期限の後と同じ答えであることを固定する' }],
    },
  },
  oracle: directTimingOracle,
  run: held((row) => runDirectTiming(row, directTimingOracle(row))),
});

async function runPair(input: Record<string, unknown>, expected: PairOutcome): Promise<PairOutcome> {
  const name = input.case as string;
  setClock(T0);
  const world = await freshWorld();
  const extra = name.endsWith('+bogus') ? { closeWhen: 'bogus' } : name.endsWith('+closeWhen-null') ? { closeWhen: null } : {};
  if (name.startsWith('add:')) {
    const before = itemIds(world).length;
    const run = await runRow(world, () => callPost({ instanceId: 'claude', kind: 'decision', text: ORIGINAL_TEXT, expiresAt: iso(T0 + HOUR), ...extra }));
    expectDb(world, run, expected, { item: (run.value.body.item as { id?: string } | undefined)?.id });
    return { status: run.value.status, ...errorOf(run.value), written: itemIds(world).length > before, effects: expected.effects };
  }
  const id = await storedDecision(world, prevShape('grant'));
  setClock(T1);
  const read = getMemRecord(world, id)!;
  const before = snapshot(world, id);
  const run = await runRow(world, () => callPatch(id, { instanceId: 'claude', ifVersion: read.version, expiresAt: iso(T1 + HOUR), ...extra }));
  expectDb(world, run, expected, { item: id });
  return { status: run.value.status, ...errorOf(run.value), written: snapshot(world, id) !== before, effects: expected.effects };
}

defineTableTest<PairOutcome>({
  name: '[#4354 PR1c] expiresAt with closeWhen is one pair, judged before the condition’s syntax; null is "not given" on add only (codex P2-1, claude P3-2・P3-3)',
  axes: {
    case: {
      values: PAIR_CASES,
      neutral: 'add:expiresAt',
      label: plainLabel,
      alike: [
        { value: 'add:expiresAt+closeWhen-null', reason: 'add の任意の欄の null は「与えていない」（expiresAt: null と同じ）。期限だけの add と同じ答えであることを固定する' },
        { value: 'update:expiresAt', reason: '期限つきの decision の期限だけの update は受ける。add と同じ答え（書いた・書き込み 1 回）であることを固定する' },
      ],
    },
  },
  oracle: pairOracle,
  run: held((row) => runPair(row, pairOracle(row))),
});

async function runEpoch(input: Record<string, unknown>, expected: EpochOutcome): Promise<EpochOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, { promoteTo: null, condition: at(EXPIRE_AT, true) });
  // The stored JSON as raw text: `-1e999` has no `JSON.stringify` form (it reads as -Infinity).
  const epoch = input.epoch as EpochValue;
  world
    .prepare('UPDATE mem_items SET close_when = ? WHERE id = ?')
    .run(`{"schema":${epochSchemaText(epoch)},"type":"at","expires":true,"epochMs":${EPOCH_TEXT[epoch]},"offset":"+00:00"}`, id);
  setClock(EXPIRE_AT + HOUR);
  const read = getMemRecord(world, id)!;
  // Every stage of the three ways in the row's window (S19-1): the count too.
  const run = await runRow(world, async (): Promise<number | null> => {
    if (input.entrance === 'count') return countOpenItemsIn(world, scopeOfWorld(), 'decision');
    if (input.entrance === 'check') await memCheckIn(world, { via: 'worktree', worktreeId: WT }, {}, expireDeps());
    else world.transaction(() => closeMemItemByConditionIn(world, id, { version: read.version, closeWhen: read.closeWhen }, clock))();
    return null;
  });
  expectDb(world, run, expected, { item: id });
  return { count: run.value, state: getMemRecord(world, id)!.state, effects: expected.effects };
}

defineTableTest<EpochOutcome>({
  name: '[#4354 PR1c] the count reads the expiry as a number only, as the evaluation does (codex P2-2)',
  axes: {
    entrance: {
      values: EPOCH_ENTRANCES,
      neutral: 'count',
      label: plainLabel,
      alike: [{ value: 'direct', reason: '直接の close は評価と同じ読み（codex r2 P2-6）。check と同じ答えであることを、同じ保存値の行で固定する' }],
    },
    epoch: {
      values: EPOCH_VALUES,
      neutral: 'number',
      label: plainLabel,
      alike: [
        { value: 'int64-min', reason: '保存済みの最小の 64 bit 整数は過去の有限の時刻（S19 §4 P2-3）。件数が abs で溢れず、number と同じ答えであることを 3 経路で固定する' },
        { value: 'schema-1.0', reason: 'schema の 1.0 は数値の 1（JSON.parse と同じ読み、S19 §4 P2-3）。number と同じ答えであることを 3 経路で固定する' },
      ],
    },
  },
  oracle: epochOracle,
  run: held((row) => runEpoch(row, epochOracle(row))),
});

async function runBrief(input: Record<string, unknown>, expected: BriefOutcome): Promise<BriefOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, { promoteTo: null, condition: at(EXPIRE_AT, true) });
  setClock(input.case === 'grant-expired' ? EXPIRE_AT + HOUR : EXPIRE_AT - HOUR);
  const target = { storageRepositoryId: repoId, readRepositoryIds: [repoId], branch: BRANCH, detached: false, worktree: { id: WT } } as unknown as MemTargetResolved;
  const ctx = {
    db: world,
    worktreeId: WT,
    instanceId: 'claude',
    cliToolId: 'claude',
    roster: [],
    target,
    now: clock,
    readAll: 'x',
    conditions: new Map(),
    recipient: null,
  } as unknown as BriefSourceContext;
  const run = await runRow(world, () => readMemSourceIn(ctx));
  expectDb(world, run, expected, { item: id });
  const entry = run.value.items.find((item) => item.entry.id === id)?.entry;
  return { expired: entry?.fields.expired === true, state: getMemRecord(world, id)!.state, effects: expected.effects };
}

defineTableTest<BriefOutcome>({
  name: '[#4354 PR1c] the brief’s read shows an expired grant and writes nothing (codex P2-3)',
  axes: { case: { values: BRIEF_CASES, neutral: 'grant-expired', label: plainLabel } },
  oracle: briefOracle,
  run: held((row) => runBrief(row, briefOracle(row))),
});

async function runLegacy(input: Record<string, unknown>, expected: LegacyOutcome): Promise<LegacyOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const template = await authorTemplate(world);
  const id = insertLegacyDecision(world, template, {
    text: ORIGINAL_TEXT,
    closeWhen: input.shape === 'legacy' ? null : closeWhenJson(at(LEGACY_AT, false)),
    at: T0,
  });
  const stored = getMemRecord(world, id)!;
  setClock(T1);
  const spec = { via: 'worktree' as const, worktreeId: WT };
  // The list, or the close and the purge after it, in the row's one window (S19-1).
  const run = await runRow(world, async (): Promise<boolean | null> => {
    if (input.op === 'list') {
      const answer = await memListIn(world, spec, {}, expireDeps());
      const items = answer.status === 200 ? (answer.body as MemListResponse).items : [];
      return items.some((item) => item.id === id && item.version === stored.version);
    }
    const closed = await memCloseItemIn(world, WT, id, { instanceId: 'claude' }, expireDeps());
    if (closed.status >= 300) throw new Error(`close: ${JSON.stringify(closed.body)}`);
    if (input.op === 'purge') {
      setClock(T1 + 25 * HOUR);
      const purged = await memPurgeIn(world, { ...spec, branch: BRANCH }, { closedOnly: true, kind: 'decision', confirm: true }, expireDeps());
      if (purged.status !== 200) throw new Error(`purge: ${JSON.stringify(purged.body)}`);
    }
    return null;
  });
  expectDb(world, run, expected, { item: id });
  const after = getMemRecord(world, id);
  return { listed: run.value, state: after?.state ?? null, closeReason: after?.closeReason ?? null, gone: after === null, effects: expected.effects, rewrites: expected.rewrites };
}

defineTableTest<LegacyOutcome>({
  name: '[#4354 PR1c] I6: a decision stored before PR1c without a destination is listed, closed by its author and purged as before (codex P2-4 = claude P2-4)',
  axes: {
    shape: {
      values: LEGACY_SHAPES,
      neutral: 'legacy',
      label: plainLabel,
      alike: [{ value: 'legacy-at', reason: '印の無い過去の at も期限ではない（I6）。条件なしの旧行と同じ答えであることを固定する' }],
    },
    op: { values: LEGACY_OPS, neutral: 'list', label: plainLabel },
  },
  oracle: legacyOracle,
  run: held((row) => runLegacy(row, legacyOracle(row))),
});

function runTransition(input: Record<string, unknown>): TransitionOutcome {
  const result = memTransition(input.kind as never, input.state as never, 'expire', {
    hasDestination: input.dest !== 'none',
    markedExpiry: input.mark === 'marked',
  });
  return result.ok ? { ok: true, next: result.next, reason: result.reason ?? null } : { ok: false, next: null, reason: null };
}

defineTableTest<TransitionOutcome>({
  name: '[#4354 PR1c] memTransition(kind, state, expire, facts): a decision, open, no destination, a marked expiry only (design §5, codex P2-8)',
  axes: {
    kind: { values: TRANSITION_KINDS, neutral: 'decision', label: plainLabel },
    state: { values: TRANSITION_STATES, neutral: 'open', label: plainLabel },
    dest: { values: TRANSITION_DESTS, neutral: 'none', label: plainLabel },
    mark: { values: MARKS, neutral: 'marked', label: plainLabel },
  },
  exclude: [{ when: (row) => row.kind !== 'decision' && (row.state === 'recorded' || row.state === 'promoted'), reason: 'recorded・promoted は decision だけの状態' }],
  oracle: transitionOracle,
  run: runTransition,
});

async function runNext(input: Record<string, unknown>, expected: NextOutcome): Promise<NextOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const made = await fx.add(world, WT, { instanceId: 'claude', kind: 'next', text: ORIGINAL_TEXT, closeWhen: 'manual' });
  const id = (made.body as MemWriteResponse).item.id;
  setClock(T0 + HOUR);
  const read = getMemRecord(world, id)!;
  const before = snapshot(world, id);
  const body = input.touch === 'text' ? { text: NEXT_NEW_TEXT } : { expiresAt: iso(T0 + 2 * HOUR) };
  const run = await runRow(world, () => callPatch(id, { instanceId: 'claude', ifVersion: read.version, ...body }));
  expectDb(world, run, expected, { item: id });
  return { status: run.value.status, ...errorOf(run.value), unchanged: snapshot(world, id) === before, effects: expected.effects };
}

defineTableTest<NextOutcome>({
  name: '[#4354 PR1c] an expiresAt given to a next’s update is refused, nothing written; its text is taken (codex P2-8)',
  axes: { touch: { values: NEXT_TOUCHES, neutral: 'text', label: plainLabel } },
  oracle: nextOracle,
  run: held((row) => runNext(row, nextOracle(row))),
});

async function runEvalRace(input: Record<string, unknown>, expected: EvalRaceOutcome): Promise<EvalRaceOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, { promoteTo: null, condition: at(EXPIRE_AT, true) });
  // Another item whose condition is asked of gh: the evaluation's await.
  const other = await fx.add(world, WT, { instanceId: 'claude', kind: 'next', text: 'waits on an issue', closeWhen: 'issue:#7' });
  if (other.status !== 201) throw new Error(`fixture next: ${JSON.stringify(other.body)}`);
  setClock(EXPIRE_AT + HOUR);
  const read = getMemRecord(world, id)!;
  let extended = false;
  const deps: MemServiceDeps = {
    ...expireDeps(),
    evaluation: {
      now: () => clock,
      exec: async () => {
        if (input.case !== 'untouched' && !extended) {
          extended = true;
          // The grant's author extends it, or edits its text only, while the evaluation waits (v + 1): inside the window.
          const change = input.case === 'extended' ? { expiresAt: iso(EXTENDED_AT) } : { text: EVAL_RACE_TEXT };
          const updated = await memUpdateItemIn(world, WT, id, { instanceId: 'claude', ifVersion: read.version, ...change }, expireDeps());
          if (updated.status !== 201) throw new Error(`update during the evaluation: ${JSON.stringify(updated.body)}`);
        }
        return { code: 1, stdout: '', stderr: 'offline', timedOut: false, aborted: false, missing: false, overflow: false };
      },
    },
  };
  const run = await runRow(world, () => memCheckIn(world, { via: 'worktree', worktreeId: WT }, {}, deps));
  expectDb(world, run, expected, { item: id });
  const after = getMemRecord(world, id)!;
  const records = (world.prepare('SELECT COUNT(*) AS n FROM mem_close_records WHERE item_id = ?').get(id) as { n: number }).n;
  const notices = (world.prepare('SELECT COUNT(*) AS n FROM mem_notices WHERE item_id = ?').get(id) as { n: number }).n;
  return { state: after.state, versionDelta: after.version - read.version, epochMs: conditionOf(after.closeWhen).epochMs, records, notices, effects: expected.effects };
}

defineTableTest<EvalRaceOutcome>({
  name: '[#4354 PR1c] a real update between the evaluation’s read and its close keeps the grant open (codex P2-9)',
  axes: { case: { values: EVAL_RACE_CASES, neutral: 'untouched', label: plainLabel } },
  oracle: evalRaceOracle,
  run: held((row) => runEvalRace(row, evalRaceOracle(row))),
});

async function runTxn(input: Record<string, unknown>, expected: TxnOutcome): Promise<TxnOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, prevShape('grant'));
  setClock(T1);
  const read = getMemRecord(world, id)!;
  // Which reads and writes of the item's row ran with a transaction open (the order kept).
  const events: Array<{ write: boolean; inTransaction: boolean }> = [];
  const prepare = world.prepare.bind(world);
  (world as unknown as { prepare: (sql: string) => Database.Statement }).prepare = (sql: string) => {
    const statement = prepare(sql);
    const read = /^\s*SELECT\b[\s\S]*\bFROM mem_items WHERE id = \?/i.test(sql);
    const write = /^\s*UPDATE mem_items\b/i.test(sql);
    if (read || write) {
      for (const method of ['get', 'run'] as const) {
        const original = (statement[method] as (...args: unknown[]) => unknown).bind(statement);
        (statement as unknown as Record<string, (...args: unknown[]) => unknown>)[method] = (...args: unknown[]) => {
          events.push({ write, inTransaction: world.inTransaction });
          return original(...args);
        };
      }
    }
    return statement;
  };
  const body = input.case === 'refused' ? { closeWhen: 'issue:#9' } : { expiresAt: iso(T1 + HOUR) };
  // Through the route, in the row's window; its subject is the order of the reads, and the rows after are held too (S19-1).
  const run = await runRow(world, () => callPatch(id, { instanceId: 'claude', ifVersion: read.version, ...body }));
  expectDb(world, run, expected, { item: id });
  const firstWrite = events.findIndex((event) => event.write);
  const decided = firstWrite === -1 ? events : events.slice(0, firstWrite);
  return { status: run.value.status, lastReadInTransaction: decided.length > 0 && decided[decided.length - 1].inTransaction, effects: expected.effects };
}

defineTableTest<TxnOutcome>({
  name: '[#4354 PR1c] the store reads the row it judges inside its transaction (codex P2-9)',
  axes: { case: { values: TXN_CASES, neutral: 'refused', label: plainLabel } },
  oracle: txnOracle,
  run: held((row) => runTxn(row, txnOracle(row))),
});

async function runGrant(input: Record<string, unknown>): Promise<GrantOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, { promoteTo: null, condition: at(T1 - HOUR, true) }, input.case === 'recorded' ? 'recorded' : 'open');
  if (input.case === 'closed') {
    world.prepare("UPDATE mem_items SET state = 'closed', closed_at = ?, close_reason = 'withdrawn' WHERE id = ?").run(T0 + HOUR, id);
  }
  setClock(T1);
  const record = getMemRecord(world, id) as MemRecord;
  const callerId = input.case === 'other-caller' ? 'codex' : 'claude';
  const judged = judgeSuggestions({
    full: input.mode === 'full',
    now: clock,
    caller: { instanceId: callerId, incarnation: readInstanceLifetime(world, WT, callerId).incarnation, onRoster: true },
    slot: null,
    items: [record],
    openCounts: {},
    conditions: new Map(),
    closedNow: null,
    versionChanged: [],
    missingEvidence: () => 0,
    withheld: () => false,
  });
  return { grantExpired: judged.hits.some((hit) => hit.code === 'decision_grant_expired') };
}

defineTableTest<GrantOutcome>({
  name: '[#4354 PR1c] decision_grant_expired: one’s own open grant past its expiry, in the full list only (codex P2-11, claude P2-2)',
  axes: {
    case: { values: GRANT_CASES, neutral: 'own-open', label: plainLabel },
    mode: { values: SUGGEST_MODES, neutral: 'full', label: plainLabel },
  },
  oracle: grantOracle,
  run: runGrant,
});

// ---------------------------------------------------------------------------
// 9. The rows of the second review (re-instruction 2)
// ---------------------------------------------------------------------------

async function runEntry(input: Record<string, unknown>, expected: EntryOutcome): Promise<EntryOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const id = await storedDecision(world, prevShape('grant'));
  setClock(T1);
  const read = getMemRecord(world, id)!;
  if (input.case === 'mark-removed-at-entry') {
    // The store's transaction is made when the store is entered: the mark goes there, version kept.
    const transaction = world.transaction.bind(world);
    let done = false;
    (world as unknown as { transaction: typeof world.transaction }).transaction = ((fn: (...args: never[]) => unknown) => {
      if (!done && /\bupdateMemItem\b/.test(new Error().stack ?? '')) {
        done = true;
        world.prepare('UPDATE mem_items SET close_when = ? WHERE id = ?').run(closeWhenJson(at(GRANT_EXPIRY, false)), id);
      }
      return transaction(fn);
    }) as typeof world.transaction;
  }
  // The row's own change made at the store's entry is named by the oracle (it is this row's input, not the call's).
  const run = await runRow(world, () => callPatch(id, { instanceId: 'claude', ifVersion: read.version, expiresAt: iso(T1 + HOUR) }));
  expectDb(world, run, expected, { item: id });
  const value = run.value;
  return { status: value.status, code: errorOf(value).code, reason: value.status >= 400 ? str(value.body.reason) : null, effects: expected.effects };
}

defineTableTest<EntryOutcome>({
  name: '[#4354 PR1c] the rule judges the row its transaction reads: a mark taken away at the store’s entry is seen (codex r2 P2-5)',
  axes: { case: { values: ENTRY_CASES, neutral: 'untouched', label: plainLabel } },
  oracle: entryOracle,
  run: held((row) => runEntry(row, entryOracle(row))),
});

async function runRoster(input: Record<string, unknown>, expected: RosterOutcome): Promise<RosterOutcome> {
  setClock(T0);
  const world = await freshWorld();
  // WT2 has no roster: its primary is derived from its selected agents.
  world.prepare('UPDATE worktrees SET selected_agents = ? WHERE id = ?').run(JSON.stringify(['claude', 'codex']), WT2);
  const body = { instanceId: 'claude', kind: 'note', text: ORIGINAL_TEXT, key: 'k-4354-roster' };
  const first = await fx.add(world, WT2, body, expireDeps());
  if (first.status !== 201) throw new Error(`fixture add: ${JSON.stringify(first.body)}`);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  const deps: MemServiceDeps = {
    ...expireDeps(),
    observe: async () => {
      if (!held) {
        held = true;
        await gate;
      }
      return { branch: BRANCH, detached: false, head: null, commonDir: '/c/.git', known: true };
    },
  };
  const before = itemIds(world).length;
  // The retry and the change of the agents while it waits (the row's input, named by the oracle), in one window.
  const run = await runRow(world, async () => {
    const pending = memAddItemIn(world, WT2, body, deps);
    await Promise.resolve();
    if (input.case === 'left-roster') world.prepare('UPDATE worktrees SET selected_agents = ? WHERE id = ?').run(ROSTER_LEFT_AGENTS, WT2);
    release();
    return pending;
  });
  expectDb(world, run, expected, { item: (first.body as MemWriteResponse).item.id });
  const answer = run.value;
  const answerBody = answer.body as Record<string, unknown>;
  return {
    status: answer.status,
    code: answer.status >= 400 ? str(answerBody.code) : null,
    reason: answer.status >= 400 ? str(answerBody.reason) : null,
    replayed: answer.status < 300 ? answerBody.replayed === true : null,
    added: itemIds(world).length - before,
    effects: expected.effects,
  };
}

defineTableTest<RosterOutcome>({
  name: '[#4354 PR1c] a key’s retry by a derived primary that left the roster while it waited is refused before the key (claude r2 P3-6)',
  axes: { case: { values: ROSTER_CASES, neutral: 'kept', label: plainLabel } },
  oracle: rosterOracle,
  run: held((row) => runRoster(row, rosterOracle(row))),
});

async function runOtherWorktree(input: Record<string, unknown>, expected: OtherWorktreeOutcome): Promise<OtherWorktreeOutcome> {
  setClock(T0);
  const world = await freshWorld();
  const made = await fx.add(world, WT, { instanceId: 'claude', kind: 'next', text: ORIGINAL_TEXT, closeWhen: 'manual' }, expireDeps());
  if (made.status !== 201) throw new Error(`fixture next: ${JSON.stringify(made.body)}`);
  const id = (made.body as MemWriteResponse).item.id;
  setClock(T1);
  const read = getMemRecord(world, id)!;
  const ifVersion = input.case === 'stale-version' ? read.version + 7 : read.version;
  const run = await runRow(world, () => callPatch(id, { instanceId: 'claude', ifVersion, closeWhen: `worktree:${WT2}` }));
  expectDb(world, run, expected, { item: id });
  const otherLifetime = world.prepare('SELECT 1 FROM mem_worktree_incarnations WHERE worktree_id = ?').get(WT2) !== undefined;
  return { status: run.value.status, code: errorOf(run.value).code, otherLifetime, effects: expected.effects };
}

defineTableTest<OtherWorktreeOutcome>({
  name: '[#4354 PR1c] a worktree condition records the other worktree’s lifetime, named as the entrance’s write (claude r2 P3-1)',
  axes: { case: { values: OTHER_WORKTREE_CASES, neutral: 'fresh-version', label: plainLabel } },
  oracle: otherWorktreeOracle,
  run: held((row) => runOtherWorktree(row, otherWorktreeOracle(row))),
});
