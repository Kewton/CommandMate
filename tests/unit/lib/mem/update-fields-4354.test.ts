/**
 * `mem update` takes `--promote-to`・`--quote`・`--quote-at` (Issue #4354 PR1b, design
 * `docs/design/mem-approval-4354.md` §3.1 (update), §4.4, §7 PR1b). Four tables:
 *
 *   - the main table over three entrances — the CLI (commander's `mem update`, its body sent to the
 *     real PATCH route), the API (the PATCH route `src/app/api/worktrees/[id]/mem/items/[itemId]/route.ts`
 *     → `memUpdateItem` in `src/lib/mem/service.ts`) and the screen (`memWriteFromScreen`'s update in
 *     `src/lib/mem/service.ts`) — all of which reach the store's `updateMemItem` (`src/lib/db/mem-db.ts`);
 *   - the order of the refusals, with bodies wrong in more than one place (API);
 *   - the hand-off's update (a proposal → the person's approval → its application, which goes
 *     through `memWriteFromScreen`);
 *   - the checked version with a withheld quote kept or replaced (API).
 *
 * Each row makes the item in its state, sends the update, then reads the stored rows again: the
 * answer and the row (`promote_to`, `quote`, `quote_at`, `text`, `state`, the condition, evidence,
 * the version's change, and whether every column of the item's rows is as it was) are held to the
 * oracle as a whole. The whole database after the row is held to the image before it plus the
 * oracle's effects (K1, #4354 PR1c S19, `db-diff-4354.ts`): one window per row (`runRow`, every step
 * of the entrance inside it — the hand-off's request, proposal, done and approval), every column that
 * moves with its value, and the connection's counter of changed rows equal to the effects plus the
 * declared rewrites (a write rolled back or of the same value is red). The clock is fixed (`Date.now`).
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
import { expectDbAfter, inWindow, resolveEffects, runRow, type Effect, type RowRun } from './db-diff-4354';
import {
  WT,
  CLOCK,
  ACTORS,
  CHANGES,
  DESTS,
  ENTRANCES,
  HANDOFF_CHANGES,
  KINDS,
  NEW_CLOSE_WHEN,
  NEW_EVIDENCE,
  NEW_TEXT,
  NULL_CHANGES,
  OLD_QUOTE,
  OLD_QUOTE_AT,
  ORDER_CASE_NAMES,
  ORDER_CASES,
  ORDER_STALE,
  ORIGINAL_TEXT,
  QUOTE,
  QUOTE_AT,
  RAW_QUOTE,
  STATES,
  handoffUpdateOracle,
  heldOracle,
  plainLabel,
  updateFieldsOracle,
  updateOrderOracle,
  type Actor,
  type Change,
  type Dest,
  type HandoffOutcome,
  type HeldOutcome,
  type Kind,
  type State,
  type Stored,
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
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import { memAddItem, memCloseItem, memWriteFromScreen, memWriteNow } from '@/lib/mem/service';
import { presentMemItem } from '@/lib/mem/present';
import { MEM_SECRET_RULES_VERSION } from '@/lib/mem/secret-scan';
import { PATCH as patchItem } from '@/app/api/worktrees/[id]/mem/items/[itemId]/route';
import { SCREEN_CLIENT_HEADER } from '@/lib/security/screen-request';
import { createMemCommand } from '@/cli/commands/mem';
import { handoffCreate, handoffRead } from '@/lib/handoff/request';
import { handoffDone, handoffPropose } from '@/lib/handoff/proposals';
import { handoffDecide } from '@/lib/handoff/decide';
import type { HandoffCreateResponse, HandoffDecideResponse, HandoffReadResponse } from '@/lib/handoff/types';
import type { MemWriteResponse } from '@/types/mem';

const PORT = '39431';
const SESSION_ENV = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL', 'CM_PORT'];
const SCREEN = {
  headers: new Headers({ [SCREEN_CLIENT_HEADER]: 'screen', origin: 'http://localhost:3000', host: 'localhost:3000' }),
  url: 'http://localhost:3000/api/x',
};
/** A quote the secret rules refuse (`github-token`); built here so the source holds no token. */
const SECRET_QUOTE = `ghp_${'d'.repeat(36)}`;

let template: Buffer;
let dir: string | null = null;
let db: Database.Database | null = null;
const savedEnv: Record<string, string | undefined> = {};
const originalFetch = global.fetch;
const originalDateNow = Date.now;
let repoId = '';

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

/**
 * develop's count of the item's write statements (S19-1 r4 P2-3, PM's exception to S19 §2-3; the oracle's
 * `statementRuns`): every run of an UPDATE / INSERT / DELETE / REPLACE of `mem_items` or `session_notes`
 * while `on`, whatever rows it changed — a statement that changes no row is seen here, not by K1.
 */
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

/** Runs `send` with the statement counter on (inside the row's window); the value and the statements it ran. */
async function counted<T>(send: () => Promise<T>): Promise<{ value: T; statementRuns: number }> {
  writes.n = 0;
  writes.on = true;
  try {
    return { value: await send(), statementRuns: writes.n };
  } finally {
    writes.on = false;
  }
}

async function freshWorld(options: { popup?: boolean } = {}): Promise<Database.Database> {
  // The clock every entrance and fixture reads (#4354 PR1c S19: the effects name its values).
  Date.now = () => CLOCK;
  dir = makeTempDir('mem-update-fields-4354-');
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
  const repo = createRepository(world, { name: 'repo', path: root, cloneSource: 'local' }).id;
  repoId = repo;
  world.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(WT, WT, wt, root);
  // A second registered worktree with no lifetime (#4354 PR1c re-instruction 2): a write of its lifetime is no contract's.
  mkdirSync(path.join(dir, 'wt2'));
  world.prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`).run(`${WT}-2`, `${WT}-2`, path.join(dir, 'wt2'), root);
  setAgentInstances(world, WT, [
    { id: 'claude', cliTool: 'claude', alias: '', order: 0 },
    { id: 'codex', cliTool: 'codex', alias: '', order: 1 },
  ]);
  const current = getMemSettings(world, repo);
  saveMemSettings(world, repo, {
    version: current.version,
    features: options.popup ? { ...current.features, popup: true } : current.features,
    rules: [{ match: 'glob', pattern: '**', mode: 'on' }],
  });
  return world;
}

/** Sets the state without the version (so the state is the one thing that differs). */
function setState(world: Database.Database, id: string, state: State, bumpVersion: boolean): void {
  if (state === 'open') return;
  const bump = bumpVersion ? ', version = version + 1' : '';
  if (state === 'closed') {
    world.prepare(`UPDATE mem_items SET state = 'closed', closed_at = ?, close_reason = 'withdrawn'${bump} WHERE id = ?`).run(Date.now(), id);
  } else {
    world.prepare(`UPDATE mem_items SET state = ?${bump} WHERE id = ?`).run(state, id);
  }
}

/** The item of the row, in its state; its id. */
async function makeItem(world: Database.Database, kind: Kind, state: State, dest: Dest): Promise<string> {
  if (kind === 'now') {
    const made = await memWriteNow(world, WT, { instanceId: 'claude', text: ORIGINAL_TEXT });
    if (made.status !== 201) throw new Error(`fixture now: ${JSON.stringify(made.body)}`);
    return (made.body as MemWriteResponse).item.id;
  }
  // Issue #4354 PR1c (STOP 1 ①): a decision without a destination is a row written before PR1c (I6),
  // which `mem add` refuses now. It is made with one, then the destination is taken away straight in
  // the database (its version kept): the row a store before PR1c held, the axis `dest=none` as it was.
  // #4354 PR1c STOP 1 ② (a person's answer, 12-05): the rows change=closeWhen × kind=decision × dest=none
  // × state=open (api・cli・screen) are refused as destination_required (the oracle's `refusalOfRule`).
  const legacyDecision = kind === 'decision' && dest === 'none';
  const made = await memAddItem(world, WT, {
    instanceId: 'claude',
    kind,
    text: ORIGINAL_TEXT,
    // A `next` has no default condition (CLOSE_WHEN_DEFAULTS): `manual`, as the oracle reads it.
    ...(kind === 'next' ? { closeWhen: 'manual' } : {}),
    ...(dest === 'none' && !legacyDecision ? {} : { promoteTo: 'issue:#3' }),
    ...(dest === 'issue:#3+quote' ? { quote: OLD_QUOTE, quoteAt: OLD_QUOTE_AT } : {}),
  });
  if (made.status !== 201) throw new Error(`fixture add: ${JSON.stringify(made.body)}`);
  const id = (made.body as MemWriteResponse).item.id;
  // A direct UPDATE (PM's approval, codex P2-10): the version is kept, so the version's check is the one a
  // row written before PR1c meets, and the row is the one the store before PR1c held.
  if (legacyDecision) world.prepare('UPDATE mem_items SET promote_to = NULL WHERE id = ?').run(id);
  if (state === 'recorded' || state === 'promoted') {
    // As the existing tests make them (evaluate-4222.test.ts): the screen path of #4225 is not the subject.
    setState(world, id, state, true);
  } else if (state === 'closed') {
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
    case 'quote-normalized':
      return { quote: RAW_QUOTE, quoteAt: QUOTE_AT };
    case 'quote-secret':
      return { quote: SECRET_QUOTE, quoteAt: QUOTE_AT };
    case 'quote-only':
      return { quote: QUOTE };
    case 'quoteAt-only':
      return { quoteAt: QUOTE_AT };
    case 'quoteAt-future':
      return { quote: QUOTE, quoteAt: future };
    case 'quote+quoteAt:null':
      return { quote: QUOTE, quoteAt: null };
    case 'quote:null+quoteAt:null':
      return { quote: null, quoteAt: null };
    default:
      return { promoteTo: change.slice('promoteTo:'.length) };
  }
}

/** The same fields as `mem update` options (a `null` has no CLI form: excluded from the table). */
function argvOf(change: Change): string[] {
  const body = bodyOf(change);
  const argv: string[] = [];
  if (body.text !== undefined) argv.push('--text', String(body.text));
  if (body.closeWhen !== undefined) argv.push('--close-when', String(body.closeWhen));
  if (Array.isArray(body.evidence)) for (const entry of body.evidence) argv.push('--evidence', String(entry));
  if (typeof body.promoteTo === 'string') argv.push('--promote-to', body.promoteTo);
  if (typeof body.quote === 'string') argv.push('--quote', body.quote);
  if (typeof body.quoteAt === 'string') argv.push('--quote-at', body.quoteAt);
  return argv;
}

function nextRequest(url: string, init: RequestInit): NextRequest {
  const request = new Request(url, init) as unknown as NextRequest;
  Object.defineProperty(request, 'nextUrl', { value: new URL(url), configurable: true });
  return request;
}

async function callRoute(itemId: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  inWindow('callRoute');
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
  inWindow('callCli');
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
function snapshot(world: Database.Database, id: string): string {
  return JSON.stringify({
    item: world.prepare('SELECT * FROM mem_items WHERE id = ?').get(id) ?? null,
    slot: world.prepare('SELECT * FROM session_notes WHERE mem_item_id = ?').get(id) ?? null,
  });
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function answerOfBody(status: number, payload: Record<string, unknown>): UpdateOutcome['answer'] {
  const failed = status >= 400;
  return {
    status,
    exit: null,
    code: failed ? str(payload.code) : null,
    field: failed ? str(payload.field) : null,
    reason: failed ? str(payload.reason) : null,
    rule: failed ? str(payload.rule) : null,
  };
}

function storedOf(world: Database.Database, id: string, versionBefore: number, before: string): Stored {
  const after = getMemRecord(world, id)!;
  return {
    promoteTo: after.promoteTo,
    quote: after.quote,
    quoteAt: after.quoteAt,
    text: after.text,
    state: after.state as State,
    closeWhen: after.closeWhen === null ? null : (JSON.parse(after.closeWhen) as Record<string, unknown>),
    evidence: after.evidence,
    versionDelta: after.version - versionBefore,
    unchanged: snapshot(world, id) === before,
  };
}

/**
 * K1 (#4354 PR1c S19, PM's decision Q2: the shared helper `db-diff-4354.ts`): the database after the
 * row against the image before plus the oracle's effects. Bound here: `repo`, `item`, `wtInc` / `inc`
 * (the incarnations as their rows hold them after the row), and a hand-off's ids.
 */
function expectDb(world: Database.Database, run: RowRun<unknown>, expected: { effects: Effect[]; rewrites: number }, names: Record<string, unknown>): void {
  const incarnation = (sql: string, ...args: unknown[]) => (world.prepare(sql).get(...args) as { incarnation: string } | undefined)?.incarnation;
  const bindings = {
    repo: repoId,
    wtInc: incarnation('SELECT incarnation FROM mem_worktree_incarnations WHERE worktree_id = ?', WT),
    inc: incarnation('SELECT incarnation FROM mem_instance_incarnations WHERE worktree_id = ? AND instance_id = ?', WT, 'claude'),
    ...names,
  };
  expectDbAfter(run.before, run.after, resolveEffects(expected.effects, bindings), { rewrites: expected.rewrites });
}

/** The screen's write and the hand-off's steps, as entrances of a row: inside its window. */
const screenWrite = (world: Database.Database, input: Parameters<typeof memWriteFromScreen>[3]) => (inWindow('memWriteFromScreen'), memWriteFromScreen(world, SCREEN, WT, input));
const hCreate: typeof handoffCreate = (...args) => (inWindow('handoffCreate'), handoffCreate(...args));
const hPropose: typeof handoffPropose = (...args) => (inWindow('handoffPropose'), handoffPropose(...args));
const hDone: typeof handoffDone = (...args) => (inWindow('handoffDone'), handoffDone(...args));
const hRead: typeof handoffRead = (...args) => (inWindow('handoffRead'), handoffRead(...args));
const hDecide: typeof handoffDecide = (...args) => (inWindow('handoffDecide'), handoffDecide(...args));

async function runMain(input: Record<string, unknown>, expected: UpdateOutcome): Promise<UpdateOutcome> {
  const row = input as UpdateRow;
  const world = await freshWorld();
  const id = await makeItem(world, row.kind, row.state, row.dest);
  const read = getMemRecord(world, id)!;
  const ifVersion = row.actor === 'stale-version' ? read.version + 7 : read.version;
  const instanceId = row.actor === 'other-instance' ? 'codex' : 'claude';
  const before = snapshot(world, id);

  let answer: UpdateOutcome['answer'];
  let statementRuns: number;
  if (row.entrance === 'cli') {
    const run = await runRow(world, () => counted(() => callCli(id, ifVersion, instanceId, row.change)));
    expectDb(world, run, expected, { item: id });
    statementRuns = run.value.statementRuns;
    const answered = run.value.value;
    const failed = answered.exit !== 0;
    answer = {
      status: null,
      exit: answered.exit,
      code: failed ? str(answered.body.code) : null,
      field: failed ? str(answered.body.field) : null,
      reason: failed ? str(answered.body.reason) : null,
      rule: failed ? str(answered.body.rule) : null,
    };
  } else {
    const body = { instanceId, ifVersion, ...bodyOf(row.change) };
    const run = await runRow(world, () => counted(() => (row.entrance === 'api' ? callRoute(id, body) : screenWrite(world, { op: 'update', author: 'human', itemId: id, body }))));
    expectDb(world, run, expected, { item: id });
    statementRuns = run.value.statementRuns;
    answer = answerOfBody(run.value.value.status, run.value.value.body as Record<string, unknown>);
  }
  return { answer, stored: storedOf(world, id, read.version, before), effects: expected.effects, rewrites: expected.rewrites, statementRuns };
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
    { when: (row) => row.entrance === 'cli' && NULL_CHANGES.has(row.change as Change), reason: 'CLI からは null を送れない（--promote-to・--quote・--quote-at は文字列だけ。null は API の行が持つ）' },
    {
      when: (row) => row.kind !== 'decision' && (row.state === 'recorded' || row.state === 'promoted'),
      reason: 'recorded・promoted は decision だけの状態（transitions.ts）',
    },
    { when: (row) => row.kind === 'now' && row.state === 'closed', reason: 'now の close はスロットを畳む（#2427）。update できる now は open だけ' },
    { when: (row) => row.kind === 'now' && row.dest !== 'none', reason: 'now は行き先も引用も持てない（スロットに promote_to・quote の欄が無い）' },
    {
      when: (row) => row.actor !== 'author' && !(row.state === 'open' && row.kind === 'decision' && row.dest === 'issue:#3+quote'),
      reason: '持ち主でない・版の違う update（K6）は、行き先と引用のある open の decision の 1 点で見る（状態・kind・行き先の軸とは独立。store の拒否どうしの順は order の表）',
    },
    { when: (row) => row.entrance === 'screen' && row.actor === 'other-instance', reason: '画面の書き手は人で、持ち主の判定が無い（Epic #4220 D6）' },
  ],
  oracle: updateFieldsOracle,
  // The run is handed the oracle's effects to hold the database to (`expectDbAfter`); the answer and the stored row are its own.
  run: (row) => runMain(row, updateFieldsOracle(row)),
});

// ---------------------------------------------------------------------------
// The order of the refusals (codex P2-6 ＝ claude P2-3)
// ---------------------------------------------------------------------------

async function runOrder(input: Record<string, unknown>, expected: UpdateOutcome): Promise<UpdateOutcome> {
  const name = String(input.case);
  const spec = ORDER_CASES[name];
  const world = await freshWorld();
  const id = await makeItem(world, spec.kind, spec.state, spec.kind === 'decision' ? 'issue:#3+quote' : 'none');
  const read = getMemRecord(world, id)!;
  const ifVersion = ORDER_STALE.has(name) ? read.version + 7 : read.version;
  const instanceId = (spec.actor as Actor) === 'other-instance' ? 'codex' : 'claude';
  const before = snapshot(world, id);
  const run = await runRow(world, () => counted(() => callRoute(id, { instanceId, ifVersion, ...spec.body })));
  expectDb(world, run, expected, { item: id });
  const answered = run.value.value;
  return {
    answer: answerOfBody(answered.status, answered.body),
    stored: storedOf(world, id, read.version, before),
    effects: expected.effects,
    rewrites: expected.rewrites,
    statementRuns: run.value.statementRuns,
  };
}

defineTableTest<UpdateOutcome>({
  name: '[#4354 PR1b] mem update: the first refusal of a body wrong in more than one place (API)',
  axes: { case: { values: ORDER_CASE_NAMES, neutral: 'all-valid', label: plainLabel } },
  oracle: updateOrderOracle,
  run: (row) => runOrder(row, updateOrderOracle(row)),
});

// ---------------------------------------------------------------------------
// The hand-off's update (codex P2-3)
// ---------------------------------------------------------------------------

async function runHandoff(input: Record<string, unknown>, expected: HandoffOutcome): Promise<HandoffOutcome> {
  const state = input.state as State;
  const change = input.change as Change;
  const world = await freshWorld({ popup: true });
  const boundary = openBoundary(world, {
    worktreeId: WT,
    instanceId: 'claude',
    cliToolId: 'claude',
    lifetime: readInstanceLifetime(world, WT, 'claude'),
    kind: 'launch',
    evidence: 'launch',
    openedAt: Date.now(),
  }).id;
  const id = await makeItem(world, 'decision', 'open', 'issue:#3+quote');
  const read = getMemRecord(world, id)!;
  let before = '';
  // Every step of the hand-off in the row's one window (#4354 PR1c S19, codex r3 P2-6): the request, the
  // proposal, done, the state set straight while the proposal waits (the row's own input), the approval.
  const run = await runRow(world, async () => {
    const created = await hCreate(world, SCREEN, WT, { instanceId: 'claude' });
    if (created.status !== 201) throw new Error(`handoff create: ${JSON.stringify(created.body)}`);
    const rid = (created.body as HandoffCreateResponse).request.id;
    const proposed = await hPropose(world, WT, rid, { instanceId: 'claude', op: 'update', itemId: id, baseVersion: read.version, ...bodyOf(change), text: NEW_TEXT });
    const proposal = (proposed.body as { proposal?: { id: string; fingerprint: string } }).proposal;
    const done = await hDone(world, WT, rid, { instanceId: 'claude' });
    if (done.status !== 200) throw new Error(`handoff done: ${JSON.stringify(done.body)}`);
    setState(world, id, state, false);
    before = snapshot(world, id);
    const version = (hRead(world, WT, rid).body as HandoffReadResponse).request.version;
    // develop's statement count: the approval only (not the state set straight before it).
    const { value: decided, statementRuns } = await counted(() =>
      hDecide(world, SCREEN, WT, rid, {
        ifVersion: version,
        decisions: proposal ? [{ proposalId: proposal.id, fingerprint: proposal.fingerprint, action: 'approve' }] : [],
      })
    );
    return { proposed: proposed.status, decided, statementRuns, names: { request: rid, proposal: proposal?.id, fingerprint: proposal?.fingerprint } };
  });
  expectDb(world, run, expected, { item: id, boundary, ...run.value.names });
  const result = (run.value.decided.body as HandoffDecideResponse).results?.[0];
  return {
    proposed: run.value.proposed,
    result: result?.result ?? `status ${run.value.decided.status}`,
    code: result?.code ?? null,
    stored: storedOf(world, id, read.version, before),
    effects: expected.effects,
    rewrites: expected.rewrites,
    statementRuns: run.value.statementRuns,
  };
}

defineTableTest<HandoffOutcome>({
  name: '[#4354 PR1b] the hand-off’s update carries none of the new fields; the stored destination and quote stay',
  axes: {
    change: {
      values: HANDOFF_CHANGES,
      neutral: 'text',
      label: plainLabel,
      alike: HANDOFF_CHANGES.filter((change) => change !== 'text').map((value) => ({
        value,
        reason: 'handoff の提案は新しい欄を運ばない（設計 §4.4 が名指すのは mem update と API の patch だけ）。text だけの提案と同じ答えになることを固定する',
      })),
    },
    state: { values: STATES, neutral: 'open', label: plainLabel },
  },
  oracle: handoffUpdateOracle,
  run: (row) => runHandoff(row, handoffUpdateOracle(row)),
});

// ---------------------------------------------------------------------------
// The checked version and the withheld quote (codex P2-5 ②③)
// ---------------------------------------------------------------------------

async function runHeld(input: Record<string, unknown>, expected: HeldOutcome): Promise<HeldOutcome> {
  const world = await freshWorld();
  const id = await makeItem(world, 'decision', 'open', 'issue:#3+quote');
  if (input.stored === 'withheld') {
    // A quote stored before the current rules: they withhold it now (checked_rules_version 0).
    world.prepare('UPDATE mem_items SET quote = ?, checked_rules_version = 0 WHERE id = ?').run(SECRET_QUOTE, id);
  }
  const read = getMemRecord(world, id)!;
  const oldQuote = read.quote;
  const body = input.change === 'quote+quoteAt' ? { quote: QUOTE, quoteAt: QUOTE_AT } : { promoteTo: 'issue:#7' };
  const run = await runRow(world, () => counted(() => callRoute(id, { instanceId: 'claude', ifVersion: read.version, ...body })));
  expectDb(world, run, expected, { item: id });
  const answered = run.value.value;
  const after = getMemRecord(world, id)!;
  const item = (answered.body as { item?: { withheld?: unknown } }).item;
  return {
    status: answered.status,
    versionDelta: after.version - read.version,
    checkedCurrent: after.checkedRulesVersion === MEM_SECRET_RULES_VERSION,
    returnedWithheld: item?.withheld !== undefined,
    listedWithheld: presentMemItem(after).withheld !== undefined,
    promoteTo: after.promoteTo,
    quote: after.quote === oldQuote ? 'old' : 'new',
    effects: expected.effects,
    rewrites: expected.rewrites,
    statementRuns: run.value.statementRuns,
  };
}

defineTableTest<HeldOutcome>({
  name: '[#4354 PR1b] mem update keeps a withheld quote withheld; replacing it lets the checked version rise',
  axes: {
    stored: { values: ['clean', 'withheld'], neutral: 'clean', label: plainLabel },
    change: { values: ['promoteTo:issue:#7', 'quote+quoteAt'], neutral: 'promoteTo:issue:#7', label: plainLabel },
  },
  oracle: heldOracle,
  run: (row) => runHeld(row, heldOracle(row)),
});
