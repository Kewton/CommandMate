/**
 * Issue #4961: a send that was not sent settles its brief, its relay and its ask together. When one
 * of the updates fails none is kept, the answer still says `not_sent`, and the records are settled
 * later in the same process.
 *
 * Real from the route down: the send service, the driver, the input lock, the three ledgers (an
 * in-memory database with every migration). Fake: the process boundary
 * (`../guards/send-fence-process`) and `fetch`, the screens, the clock, and what the send only
 * notifies. No agent, no tmux server, no CommandMate.
 *
 * A failure is made in the database: a TEMP trigger on the real UPDATE calls a function that
 * throws. Every row that arms one checks that it was met, or stops with an error that starts with
 * `前提:`.
 *
 * @vitest-environment node
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const sandbox = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const nodePath = require('node:path') as typeof import('node:path');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'not-sent-settle-4961-'));
  const at = (name: string) => nodePath.join(root, name);
  for (const name of ['home', 'bin', 'wt']) fs.mkdirSync(at(name));
  for (const name of ['claude', 'opencode']) fs.writeFileSync(nodePath.join(at('bin'), name), '', { mode: 0o755 });
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = at('home');
  process.env.PATH = `${at('bin')}${nodePath.delimiter}${saved.PATH ?? ''}`;
  return { wt: at('wt'), saved, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
});

vi.mock('@/lib/logger', async (importOriginal) => {
  const quiet = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, withContext: () => quiet };
  return { ...(await importOriginal<typeof import('@/lib/logger')>()), createLogger: () => quiet };
});
vi.mock('child_process', async () => (await import('../guards/send-fence-process')).fakeChildProcess());
vi.mock('@/lib/db/db-instance', () => {
  const holder: { db: unknown } = { db: null };
  return {
    getDbInstance: () => holder.db ?? (() => { throw new Error('no test db'); })(),
    setTestDb: (db: unknown) => void (holder.db = db),
    closeDbInstance: () => void (holder.db = null),
  };
});
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn(), getActivePollers: vi.fn(() => []) }));
vi.mock('@/lib/assistant-response-saver', () => ({ savePendingAssistantResponse: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(),
}));
vi.mock('@/lib/git/git-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/git/git-utils')>()),
  getGitStatus: vi.fn(async () => Promise.reject(new Error('not a repository'))),
}));
vi.mock('@/lib/relay/relay-readiness', () => ({ findRelayHoldReason: vi.fn(async () => null) }));
vi.mock('@/lib/cli-tools/opencode-config', () => ({ ensureOpencodeConfig: vi.fn() }));
vi.mock('@/lib/hooks/sources/opencode/ports', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/opencode/ports')>()),
  getAssignedOpencodePort: vi.fn(() => null),
}));
vi.mock('@/lib/hooks/sources/opencode/subscription', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/opencode/subscription')>()),
  getOpencodeLiveness: vi.fn(() => ({ state: 'absent' })),
  getOpencodePrimarySession: vi.fn(() => null),
}));

import type { NextRequest } from 'next/server';
import { POST } from '@/app/api/worktrees/[id]/send/route';
import * as dbInstance from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { migrateWorktreeIdPreservingChildren } from '@/lib/db/worktree-db';
import { createRepository } from '@/lib/db/db-repository';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { createRelay } from '@/lib/db/relay-db';
import { openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import { setBriefProviderForTest, type BriefProvider } from '@/lib/session/brief-provider';
import { resetLiveBriefClaimsForTest, setBriefMemTargetDepsForTest } from '@/lib/session/session-brief';
import { setBoundaryDatabaseForTest } from '@/lib/session/session-boundary';
import { clearSendAttempts } from '@/lib/session/send-attempt-state';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { readAskAttribution, setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { resetRelayDeliveryState } from '@/lib/relay/relay-delivery';
import { recoverBoundRelays } from '@/lib/relay/relay-bound-reply';
import { withdrawRelay } from '@/lib/relay/relay-service';
import { handoffStartPreview, type StartPreviewDeps } from '@/lib/handoff/preview';
import { BRIEF_SOURCE_IDS } from '@/types/brief';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { getAssignedOpencodePort } from '@/lib/hooks/sources/opencode/ports';
import { getOpencodeLiveness, getOpencodePrimarySession } from '@/lib/hooks/sources/opencode/subscription';
import type { Worktree } from '@/types/models';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { buildOpencodeComposerFrame } from '@tests/fixtures/opencode-launch-boot-11821';
import { defineTableTest } from '../../helpers/table-test';
import { addPane, fakeFetch, resetWorld, world } from '../guards/send-fence-process';
import {
  BRIEFS, BRIEF_FAULT_ALIKE, EXCLUDED, FAULTS, LASTS, settleOracle,
  type Brief, type BriefSaid, type Fault, type Observed, type Records,
} from './not-sent-settle-4961.oracle';

registerIsolatedAgentHooksDir('not-sent-settle-4961');
vi.setConfig({ testTimeout: 60_000 });

type Tool = 'claude' | 'opencode';
type RecordName = 'brief' | 'relay' | 'ask';

const WT = 'wt-4961';
const OTHER = 'wt-4961-other';
const BODY = 'hello 4961';
const NOW = 1_800_000_000_000;
const SEP = '─'.repeat(40);
/** The brief the fake provider puts in front of a body: a part of what is typed. */
const BRIEF = '[[brief 4961]]';
/** Not a composer. */
const LOADING = 'Loading the workspace, please wait\n';
const READY: Record<Tool, (typed: string) => string> = {
  claude: (typed) => ['⏺ ready', SEP, `\u001b[39m❯ ${typed.replace(/\n/g, '\n  ')}`, SEP, '  ⏵⏵ auto mode on'].join('\n'),
  opencode: () => buildOpencodeComposerFrame(),
};

/** What a row stands on. Not an expectation: a row that loses it says nothing about the product. */
function must(held: boolean, what: string): void {
  if (!held) throw new Error(`前提: ${what}`);
}

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
afterAll(() => {
  for (const [key, value] of Object.entries(sandbox.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  sandbox.remove();
});

const setTestDb = (db: Database.Database | null): void =>
  (dbInstance as unknown as { setTestDb: (db: Database.Database | null) => void }).setTestDb(db);

/** An update that fails: which record's, whose (every row's when omitted), and how many times. */
interface ArmedFault {
  record: RecordName;
  id?: string;
  times: number;
  hits: number;
  onHit?: () => void;
}

/** Watches the three updates that say "not sent", and fails those that are armed. */
function watchSettlements(db: Database.Database) {
  const armed: ArmedFault[] = [];
  const watch = {
    /** Every such update that was tried, in order. */
    seen: [] as RecordName[],
    onUpdate: null as ((record: RecordName) => void) | null,
    arm(record: RecordName, over: { id?: string; times?: number } = {}): ArmedFault {
      const fault: ArmedFault = { record, id: over.id, times: over.times ?? Infinity, hits: 0 };
      armed.push(fault);
      return fault;
    },
    clear: () => void (armed.length = 0),
  };
  db.function('fault_4961', (named: unknown, id: unknown) => {
    const record = named as RecordName;
    watch.seen.push(record);
    watch.onUpdate?.(record);
    const fault = armed.find((one) => one.record === record && (one.id === undefined || one.id === id) && one.hits < one.times);
    if (fault) {
      fault.hits += 1;
      fault.onHit?.();
      throw new Error(`fault_4961: the update of the ${record} failed`);
    }
    return 0;
  });
  db.exec(`
    CREATE TEMP TRIGGER fault_4961_brief BEFORE UPDATE ON session_brief_boundaries
    WHEN OLD.state = 'claimed' AND NEW.last_outcome = 'not_sent' AND NEW.state IN ('pending', 'superseded')
    BEGIN SELECT fault_4961('brief', OLD.id); END;
    CREATE TEMP TRIGGER fault_4961_relay BEFORE UPDATE ON session_relays
    WHEN OLD.send_state <> 'failed' AND NEW.send_state = 'failed'
    BEGIN SELECT fault_4961('relay', OLD.id); END;
    CREATE TEMP TRIGGER fault_4961_ask BEFORE UPDATE ON ask_correlations
    WHEN OLD.send_state = 'reserved' AND NEW.send_state = 'not_sent'
    BEGIN SELECT fault_4961('ask', OLD.ask_id); END;
  `);
  return watch;
}

/** The fake provider: `state.body` is what it has to say, `state.told` what it heard of each send. */
function fakeProvider(options: { reserves?: boolean } = {}) {
  const state = { body: BRIEF, told: [] as string[], onTold: null as (() => Promise<void> | void) | null };
  const reserve: BriefProvider['reserve'] = ({ body, includedNoticeIds }) => ({ body, includedNoticeIds });
  const provider: BriefProvider = {
    id: 'fake', minBytes: 16, defaultBytes: 4096,
    build: (request) => ({
      body: state.body,
      includedNoticeIds: options.reserves ? ['notice-1'] : [],
      mode: request.membership.mode,
    }),
    ...(options.reserves ? { reserve } : {}),
    settle: ({ outcome }) => {
      state.told.push(outcome);
      return state.onTold?.();
    },
  };
  setBriefProviderForTest(provider);
  return state;
}

/** Where the worktree belongs, without asking git. */
const MEMBERSHIP = {
  resolveCommonDir: async () => '/common/.git',
  pathExists: () => true,
  observe: async () => ({ branch: 'feature/a', detached: false, head: '0'.repeat(40), commonDir: '/common/.git', known: true }),
};

/** A worktree whose `tool` is running and idle; with `boundary`, one its next send briefs; with `popup`, the screen asks first. */
function setup(options: { tool?: Tool; boundary?: boolean; popup?: boolean } = {}) {
  const tool = options.tool ?? 'claude';
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  resetWorld();
  world.path = sandbox.wt;
  /** Every text typed that carries a body. */
  const typed: string[] = [];
  /** Makes a tmux call fail. */
  const calls: { fail: ((line: string) => boolean) | null } = { fail: null };
  world.onCall = (out) => {
    if (out.cls === 'change' && out.line.includes(BODY)) typed.push(out.line);
    if (out.session !== null && calls.fail?.(out.line)) throw new Error(`Command failed: tmux ${out.line}`);
  };
  const execAnswer = world.execAnswer;
  world.execAnswer = (line) => (/\s--version$/.test(line) ? '1.18.33' : execAnswer(line));

  const db = new Database(':memory:');
  runMigrations(db);
  setTestDb(db);
  const repo = createRepository(db, { name: 'repo', path: sandbox.wt, cloneSource: 'local' });
  for (const [id, where] of [[WT, sandbox.wt], [OTHER, `${sandbox.wt}-other`]]) {
    upsertWorktree(db, { id, name: id, path: where, repositoryPath: sandbox.wt, repositoryName: 'repo', cliToolId: tool } as Worktree);
  }
  setAgentInstances(db, WT, [{ id: tool, cliTool: tool, alias: tool, order: 0 }]);
  const mem = getMemSettings(db, repo.id);
  saveMemSettings(db, repo.id, { version: mem.version, features: { ...mem.features, injectOnStart: true, ...(options.popup ? { popup: true } : {}) }, rules: [{ match: 'glob', pattern: '**', mode: 'on' }] });
  setBoundaryDatabaseForTest(db);
  setBriefMemTargetDepsForTest(MEMBERSHIP);
  fakeProvider();
  setAskVersionProbeForTest(async () => '99.0.0');
  const newBoundary = (openedAt: number): string =>
    openBoundary(db, { worktreeId: WT, instanceId: tool, cliToolId: tool, lifetime: readInstanceLifetime(db, WT, tool), kind: 'launch', evidence: 'launch', openedAt }).id;
  const boundaryId = options.boundary === false ? null : newBoundary(NOW - 1000);

  const session = resolveSessionName(tool, WT, tool);
  addPane(session, tool);
  const screen: { override: string | null } = { override: null };
  world.frame = (name) => (name === session ? screen.override ?? READY[tool](world.panes.get(session)?.composer ?? '') : null);
  const display = world.display;
  world.display = (name, format) => display(name, format.replace('#{pane_current_command}', 'node'));

  // As the driver takes the message: after the route's checks and the brief's claim, before any key.
  const agent = { entered: 0, refusing: false, onEntry: null as (() => void) | null, hold: null as Promise<void> | null };
  const cliTool = CLIToolManager.getInstance().getTool(tool);
  const real = cliTool.sendMessage.bind(cliTool);
  vi.spyOn(cliTool, 'sendMessage').mockImplementation(async (...args) => {
    agent.entered += 1;
    screen.override = agent.refusing ? LOADING : null;
    agent.onEntry?.();
    await agent.hold;
    return real(...args);
  });

  const realFetch = globalThis.fetch;
  cleanups.push(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    globalThis.fetch = realFetch;
    vi.mocked(getAssignedOpencodePort).mockReturnValue(null);
    vi.mocked(getOpencodeLiveness).mockReturnValue({ state: 'absent' } as never);
    vi.mocked(getOpencodePrimarySession).mockReturnValue(null);
    resetSessionLaunchFlightsForTest(); resetInstanceInputLocks(); resetFenceForTests(); resetRelayDeliveryState();
    clearSendAttempts(); clearCachedClaudePath(); resetCacheForTesting(); resetLiveBriefClaimsForTest();
    setBriefProviderForTest(null); setBriefMemTargetDepsForTest(undefined); setBoundaryDatabaseForTest(undefined);
    setAskVersionProbeForTest(null); setTestDb(null);
    db.close();
  });
  return { tool, db, screen, agent, typed, calls, boundaryId, newBoundary, faults: watchSettlements(db) };
}
type World = ReturnType<typeof setup>;

/** Let what is ready run, then move the fake clock one step. */
async function step(moveClock: () => boolean = () => true): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  if (moveClock()) await vi.advanceTimersByTimeAsync(100);
}

/** Move the fake clock until `work` settles. */
async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const finish = (): void => void (done = true);
  work.then(finish, finish);
  for (let n = 0; !done && n < 2_000; n++) await step();
  must(done, 'the send is answered within 200 s of the fake clock');
  return work;
}

/** Move the fake clock until `reached`. */
async function until(reached: () => boolean, what: string): Promise<void> {
  for (let n = 0; !reached() && n < 2_000; n++) await step(() => !reached());
  must(reached(), what);
}

// ---------------------------------------------------------------------------
// One send, its records and its answer
// ---------------------------------------------------------------------------

/** A send and the records it has. */
interface Message {
  content: string;
  boundaryId: string | null;
  relayId: string | null;
  askId: string | null;
}

const askIdOf = (n: number): string => `7a1f2c3d-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

/** A message with a relay and an ask of its own (unless told not to), on `w`'s boundary. */
function message(w: World, n: number, has: { relay?: boolean; ask?: boolean } = {}): Message {
  const relayId =
    has.relay === false
      ? null
      : createRelay(w.db, {
          from: { worktreeId: OTHER, instanceId: 'claude' }, to: { worktreeId: WT, instanceId: w.tool }, hops: 1, expiresAt: NOW + 86_400_000, now: NOW, bindMode: 'bound',
        }).id;
  return { content: `${BODY} #${n}`, boundaryId: w.boundaryId, relayId, askId: has.ask === false ? null : askIdOf(n) };
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function post(w: World, m: Message, choice: Record<string, unknown> = {}): Promise<Answer> {
  const body = JSON.stringify({
    content: m.content,
    cliToolId: w.tool,
    ...(m.relayId !== null ? { relayId: m.relayId } : {}),
    ...(m.askId !== null ? { ask: { id: m.askId, protocol: 1 } } : {}),
    ...choice,
  });
  const request = new Request(`http://localhost/api/worktrees/${WT}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const response = await POST(request as unknown as NextRequest, { params: Promise.resolve({ id: WT }) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** The screen's choice for the boundary it showed. */
const decline = (w: World) => ({ brief: 'decline', briefBoundary: w.boundaryId });
const full = (w: World) => ({ briefDetail: 'full', briefBoundary: w.boundaryId });

/** What the answer says of the send and of its records. The boundary's id is told as `A`. */
function said(w: World, { body }: Answer): Pick<Observed, 'sendOutcome' | 'relaySettled' | 'briefReport' | 'askState'> {
  const report = body.brief as BriefSaid | undefined;
  return {
    sendOutcome: body.sendOutcome,
    relaySettled: 'relaySettled' in body ? body.relaySettled : 'absent',
    briefReport: report === undefined ? '-' : { ...report, ...(report.boundaryId === w.boundaryId ? { boundaryId: 'A' } : {}) },
    askState: (body.ask as { sendState?: string } | undefined)?.sendState ?? '-',
  };
}

const briefRow = (w: World, id: string | null) =>
  w.db.prepare('SELECT state, claim_token AS token FROM session_brief_boundaries WHERE id = ?').get(id) as { state: string; token: string | null } | undefined;
const relayRow = (w: World, id: string | null) =>
  w.db.prepare('SELECT state, send_state AS send, hold_reason AS hold FROM session_relays WHERE id = ?').get(id) as { state: string; send: string; hold: string | null } | undefined;
const askRow = (w: World, id: string | null) =>
  w.db.prepare('SELECT send_state AS send, attribution_state AS attribution FROM ask_correlations WHERE ask_id = ?').get(id) as { send: string; attribution: string } | undefined;

const recordsOf = (w: World, m: Message): Records => ({
  brief: briefRow(w, m.boundaryId)?.state ?? '-',
  relay: relayRow(w, m.relayId)?.send ?? '-',
  ask: askRow(w, m.askId)?.send ?? '-',
});

/** The records of a send none of which was settled, and of one all of which were. */
const UNTOUCHED: Records = { brief: 'claimed', relay: 'awaiting', ask: 'reserved' };
const SETTLED: Records = { brief: 'pending', relay: 'failed', ask: 'not_sent' };
/** The same after the next send, which carried the brief. */
const DELIVERED: Records = { ...SETTLED, brief: 'sent' };
const withoutBrief = (records: Records): Records => ({ ...records, brief: '-' });

/** Send `m` to an agent whose composer never shows: nothing of it is typed. */
async function refused(w: World, m: Message, choice: Record<string, unknown> = {}): Promise<Answer> {
  const { entered } = w.agent;
  w.agent.refusing = true;
  w.screen.override = null;
  const answer = await settled(post(w, m, choice));
  must(w.agent.entered === entered + 1, 'the refused send reached the driver');
  must(!w.typed.some((line) => line.includes(m.content)), 'nothing of the refused send was typed');
  return answer;
}

/** Send `m` to an idle agent, and say whether its body was typed with the brief in front. */
async function delivered(w: World, m: Message, choice: Record<string, unknown> = {}) {
  w.agent.refusing = false;
  w.screen.override = null;
  const answer = await settled(post(w, m, choice));
  const lines = w.typed.filter((line) => line.includes(m.content));
  return { answer, status: answer.status, typed: lines.length, carried: lines.some((line) => line.includes(BRIEF)) };
}

/** The next plain send: no relay, no ask, no choice of the brief. */
let plainSends = 0;
const plainSend = (w: World) => {
  plainSends += 1;
  return delivered(w, { content: `${BODY} plain ${plainSends}`, boundaryId: null, relayId: null, askId: null });
};
async function nextCarried(w: World): Promise<boolean> {
  const next = await plainSend(w);
  must(next.status === 201 && next.typed === 1, 'the next send is typed once');
  return next.carried;
}

const PREVIEW_DEPS: StartPreviewDeps = {
  mem: MEMBERSHIP,
  brief: {
    target: MEMBERSHIP,
    readers: Object.fromEntries(BRIEF_SOURCE_IDS.map((id) => [id, () => ({ status: 'ok' as const, items: [] })])),
  },
};

/** Whether the screen would ask before its next send. The fake clock stands still, so no deadline passes. */
async function asks(w: World): Promise<unknown> {
  const { status, body } = await handoffStartPreview(w.db, WT, w.tool, PREVIEW_DEPS);
  must(status === 200, 'the preview was read');
  return (body as { show?: unknown }).show;
}

defineTableTest<Observed>({
  name: 'the records of a send that was not sent, by the update that failed (Issue #4961)',
  axes: {
    brief: { values: BRIEFS, neutral: 'auto' },
    relay: { values: [false, true], neutral: false },
    ask: { values: [false, true], neutral: false },
    fault: { values: FAULTS, neutral: 'none', alike: [{ value: 'brief', reason: BRIEF_FAULT_ALIKE }] },
    lasts: { values: LASTS, neutral: 'once' },
  },
  exclude: EXCLUDED,
  oracle: settleOracle,
  run: async (row) => {
    const brief = row.brief as Brief;
    const record = row.fault as Fault;
    const w = setup({ boundary: brief !== 'none' });
    const m = message(w, 1, { relay: row.relay === true, ask: row.ask === true });
    const fault = record === 'none' ? null : w.faults.arm(record, { times: row.lasts === 'once' ? 1 : Infinity });
    const answer = await refused(w, m, brief === 'decline' ? decline(w) : {});
    must(fault === null || fault.hits >= 1, `the update of the ${record} failed`);
    const after = recordsOf(w, m);

    w.faults.clear();
    const carried = await nextCarried(w);
    return { ...said(w, answer), after, next: { ...recordsOf(w, m), carried } };
  },
});

describe('all three or none', () => {
  it('[先に赤] the three updates pass and only the commit fails: all stay as they were, and the next send settles them', async () => {
    const w = setup();
    const m = message(w, 1);
    w.db.pragma('foreign_keys = ON');
    w.db.exec(`
      CREATE TABLE commit_parent_4961 (id INTEGER PRIMARY KEY);
      CREATE TABLE commit_child_4961 (parent INTEGER REFERENCES commit_parent_4961(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER commit_fails_4961 BEFORE UPDATE ON ask_correlations
      WHEN OLD.send_state = 'reserved' AND NEW.send_state = 'not_sent'
      BEGIN INSERT INTO commit_child_4961 (parent) VALUES (1); END;
    `);
    const answer = await refused(w, m);
    must(w.faults.seen.includes('ask'), 'the update of the ask was made');
    const after = recordsOf(w, m);

    w.db.exec('DROP TRIGGER commit_fails_4961');
    const carried = await nextCarried(w);
    expect({ ...said(w, answer), after, next: { ...recordsOf(w, m), carried } }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: false,
      briefReport: { state: 'not_sent', boundaryId: 'A' },
      askState: 'reserved',
      after: UNTOUCHED,
      next: { ...DELIVERED, carried: true },
    });
  });

  it('[先に赤] the three updates run in a transaction, with no microtask between the first and the last', async () => {
    const w = setup();
    const m = message(w, 1);
    const inTransaction: Partial<Record<RecordName, boolean>> = {};
    let turned = false;
    let turnedBetween = false;
    w.faults.onUpdate = (record) => {
      if (Object.keys(inTransaction).length === 0) queueMicrotask(() => { turned = true; });
      inTransaction[record] = w.db.inTransaction;
      turnedBetween = turned;
    };
    await refused(w, m);
    must(w.faults.seen.length === 3 && new Set(w.faults.seen).size === 3, 'each record was updated once');
    expect({ inTransaction, turnedBetween }).toStrictEqual({
      inTransaction: { brief: true, relay: true, ask: true },
      turnedBetween: false,
    });
  });
});

describe('an update that changes no row is not a failure', () => {
  it('[対照] a relay withdrawn during the send stays withdrawn, and the brief and the ask are settled', async () => {
    const w = setup();
    const m = message(w, 1);
    let withdrawn = false;
    w.agent.onEntry = () => { withdrawn = withdrawRelay(w.db, m.relayId!).ok; };
    const answer = await refused(w, m);
    w.agent.onEntry = null;
    must(withdrawn, 'the relay was withdrawn during the send');
    const after = { ...recordsOf(w, m), relay: relayRow(w, m.relayId) };

    const carried = await nextCarried(w);
    const relay = { state: 'cancelled', send: 'awaiting', hold: null };
    expect({ ...said(w, answer), after, next: { ...recordsOf(w, m), relay: relayRow(w, m.relayId), carried } }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: false,
      briefReport: { state: 'not_sent', boundaryId: 'A' },
      askState: 'not_sent',
      after: { ...SETTLED, relay },
      next: { ...DELIVERED, relay, carried: true },
    });
  });

  it('[先に赤] a relay withdrawn after the failure stays withdrawn, and the next send settles the brief and the ask', async () => {
    const w = setup();
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    await refused(w, m);
    must(fault.hits >= 1, 'the update of the brief failed');
    const after = recordsOf(w, m);
    must(withdrawRelay(w.db, m.relayId!).ok, 'the relay was withdrawn after the send');

    w.faults.clear();
    const carried = await nextCarried(w);
    expect({ after, next: { ...recordsOf(w, m), relay: relayRow(w, m.relayId), carried } }).toStrictEqual({
      after: UNTOUCHED,
      next: { ...DELIVERED, relay: { state: 'cancelled', send: 'awaiting', hold: null }, carried: true },
    });
  });

  it('[対照] the worktree’s id is moved during the send: the brief is not written, the relay and the ask are settled under the new id', async () => {
    const w = setup();
    const m = message(w, 1);
    const moved = `${WT}-renamed`;
    w.agent.onEntry = () => w.db.transaction(() => migrateWorktreeIdPreservingChildren(w.db, WT, moved))();
    const answer = await refused(w, m);
    const owners = {
      brief: w.db.prepare('SELECT worktree_id AS id FROM session_brief_boundaries WHERE id = ?').get(m.boundaryId),
      relay: w.db.prepare('SELECT to_worktree_id AS id FROM session_relays WHERE id = ?').get(m.relayId),
      ask: w.db.prepare('SELECT worktree_id AS id FROM ask_correlations WHERE ask_id = ?').get(m.askId),
    };
    expect({ ...said(w, answer), after: recordsOf(w, m), owners }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: 'absent',
      briefReport: { state: 'unknown', reason: 'worktree_changed', boundaryId: 'A' },
      askState: 'not_sent',
      after: { ...SETTLED, brief: 'claimed' },
      owners: { brief: { id: moved }, relay: { id: moved }, ask: { id: moved } },
    });
  });

  it('[対照] the worktree’s id is moved during the send and the update of the relay fails too: all three stay as they were', async () => {
    const w = setup();
    const m = message(w, 1);
    let moved = false;
    w.agent.onEntry = () => {
      w.db.transaction(() => migrateWorktreeIdPreservingChildren(w.db, WT, `${WT}-renamed`))();
      moved = true;
    };
    const fault = w.faults.arm('relay');
    const answer = await refused(w, m);
    must(moved, 'the worktree’s id was moved during the send');
    must(fault.hits >= 1, 'the update of the relay failed');
    expect({ ...said(w, answer), after: recordsOf(w, m) }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: false,
      briefReport: { state: 'unknown', reason: 'worktree_changed', boundaryId: 'A' },
      askState: 'reserved',
      after: UNTOUCHED,
    });
  });

  it('[対照] “don’t read”, its claim taken over during the send: the brief is said to be held, and the relay and the ask are settled', async () => {
    const w = setup();
    const m = message(w, 1);
    let replaced = 0;
    w.agent.onEntry = () => {
      replaced = w.db.prepare("UPDATE session_brief_boundaries SET claim_token = 'another 4961' WHERE id = ? AND state = 'claimed'").run(m.boundaryId).changes;
    };
    const answer = await refused(w, m, decline(w));
    must(replaced === 1, 'the claim of the brief was replaced during the send');
    expect({ ...said(w, answer), after: recordsOf(w, m) }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: 'absent',
      briefReport: { state: 'not_sent', reason: 'claim_held', boundaryId: 'A' },
      askState: 'not_sent',
      after: { ...SETTLED, brief: 'claimed' },
    });
  });
});

describe('the records of another send are not touched', () => {
  it('[先に赤] settling the first send later leaves the second one’s claim, relay and ask, held mid-send, as they are', async () => {
    const w = setup();
    const a = message(w, 1);
    const fault = w.faults.arm('relay', { id: a.relayId! });
    const answerA = await refused(w, a);
    must(fault.hits >= 1, 'the update of the first relay failed');
    const afterA = recordsOf(w, a);

    // Another hand puts the boundary back, so the second send claims the one the first had.
    w.db.prepare("UPDATE session_brief_boundaries SET state = 'pending', claim_token = NULL WHERE id = ?").run(w.boundaryId);
    let release = (): void => undefined;
    w.agent.hold = new Promise<void>((resolve) => { release = resolve; });
    w.agent.refusing = false;
    w.screen.override = null;
    const b = message(w, 2);
    let answeredB = false;
    const workB = post(w, b).finally(() => { answeredB = true; });
    await until(() => w.agent.entered === 2, 'the second send reached the driver');
    const rowsOfB = () => ({ brief: briefRow(w, b.boundaryId), relay: relayRow(w, b.relayId), ask: askRow(w, b.askId) });
    const heldB = rowsOfB();
    must(heldB.brief?.state === 'claimed' && typeof heldB.brief.token === 'string', 'the second send claimed the boundary with its own token');
    must(heldB.relay?.send === 'awaiting' && heldB.ask?.send === 'reserved', 'the second send holds its relay and its ask');

    w.faults.clear();
    const c = message(w, 3, { ask: false });
    const workC = post(w, c);
    const reservedC = () =>
      (w.db.prepare('SELECT bind_attempt_id AS attempt FROM session_relays WHERE id = ?').get(c.relayId) as { attempt: string | null }).attempt !== null;
    await until(reservedC, 'the third send passed the entrance');
    must(w.agent.entered === 2 && !answeredB, 'the second send is still on its way');
    const duringB = rowsOfB();
    const laterA = { relay: relayRow(w, a.relayId)?.send, ask: askRow(w, a.askId)?.send };

    w.agent.hold = null;
    release();
    const [answerB, answerC] = await settled(Promise.all([workB, workC]));
    must(answerB.status === 201 && answerC.status === 201, 'the second and the third send were typed');
    expect({ sendOutcome: answerA.body.sendOutcome, afterA, duringB, laterA, endB: recordsOf(w, b) }).toStrictEqual({
      sendOutcome: 'not_sent',
      afterA: UNTOUCHED,
      duringB: heldB,
      laterA: { relay: 'failed', ask: 'not_sent' },
      endB: { brief: 'sent', relay: 'sent', ask: 'sent' },
    });
  });
});

describe('the choices of the screen', () => {
  it('[先に赤] the whole brief, with a notice reserved: put back by the next send, which goes without it', async () => {
    const w = setup();
    const provider = fakeProvider({ reserves: true });
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    const answer = await refused(w, m, full(w));
    must(fault.hits >= 1, 'the update of the brief failed');
    const after = recordsOf(w, m);

    w.faults.clear();
    const carried = await nextCarried(w);
    expect({ ...said(w, answer), after, next: { ...recordsOf(w, m), carried }, told: provider.told }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: false,
      briefReport: { state: 'not_sent', reason: 'claim_held', boundaryId: 'A' },
      askState: 'reserved',
      after: UNTOUCHED,
      next: { ...SETTLED, carried: false },
      told: ['not_sent'],
    });
  });

  it('[先に赤] the whole brief that came out empty: put back by the next send, which goes without what there is by then', async () => {
    const w = setup();
    const provider = fakeProvider();
    provider.body = '';
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    const answer = await refused(w, m, full(w));
    must(fault.hits >= 1, 'the update of the brief failed');
    const after = recordsOf(w, m);

    w.faults.clear();
    provider.body = BRIEF;
    const carried = await nextCarried(w);
    expect({ ...said(w, answer), after, next: { ...recordsOf(w, m), carried } }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: false,
      briefReport: { state: 'not_sent', reason: 'claim_held', boundaryId: 'A' },
      askState: 'reserved',
      after: UNTOUCHED,
      next: { ...SETTLED, carried: false },
    });
  });

  it.each([['“don’t read”', decline], ['the whole brief', full]] as const)(
    '[先に赤] %s, not put back when the screen looks: the next send goes without the brief, and the screen asks before the one after',
    async (_title, choice) => {
      const w = setup({ popup: true });
      const m = message(w, 1, { relay: false, ask: false });
      const fault = w.faults.arm('brief');
      await refused(w, m, choice(w));
      must(fault.hits >= 1, 'the update of the brief failed');

      w.faults.clear();
      const before = await asks(w);
      const { answer, status, typed, carried } = await plainSend(w);
      const next = { status, typed, carried, briefReport: said(w, answer).briefReport, brief: briefRow(w, w.boundaryId)?.state };
      expect({ before, next, after: await asks(w) }).toStrictEqual({
        before: false,
        next: { status: 201, typed: 1, carried: false, briefReport: '-', brief: 'pending' },
        after: true,
      });
    },
  );

  it('[対照] “don’t read”, not put back until a send that asks for the brief: that one carries it', async () => {
    const w = setup();
    const m = message(w, 1, { relay: false, ask: false });
    const fault = w.faults.arm('brief');
    await refused(w, m, decline(w));
    must(fault.hits >= 1, 'the update of the brief failed');

    w.faults.clear();
    const { status, typed, carried } = await delivered(w, message(w, 2, { relay: false, ask: false }), { brief: 'force' });
    expect({ status, typed, carried, brief: briefRow(w, w.boundaryId)?.state }).toStrictEqual({ status: 201, typed: 1, carried: true, brief: 'sent' });
  });

  it('[先に赤] “don’t read”, not put back until a send for which the short brief was chosen: that one carries it', async () => {
    const w = setup();
    const m = message(w, 1, { relay: false, ask: false });
    const fault = w.faults.arm('brief');
    await refused(w, m, decline(w));
    must(fault.hits >= 1, 'the update of the brief failed');

    w.faults.clear();
    const short = { briefDetail: 'short', briefBoundary: w.boundaryId };
    const { answer, status, typed, carried } = await delivered(w, message(w, 2, { relay: false, ask: false }), short);
    expect({ status, typed, carried, briefReport: said(w, answer).briefReport, brief: briefRow(w, w.boundaryId)?.state }).toStrictEqual({
      status: 201,
      typed: 1,
      carried: true,
      briefReport: { state: 'attached', boundaryId: 'A' },
      brief: 'sent',
    });
  });

  it('[先に赤] “don’t read” chosen again for the same boundary is sent, not refused as held', async () => {
    const w = setup();
    const m = message(w, 1, { relay: false, ask: false });
    const fault = w.faults.arm('brief');
    await refused(w, m, decline(w));
    must(fault.hits >= 1, 'the update of the brief failed');

    w.faults.clear();
    const again = await delivered(w, message(w, 2, { relay: false, ask: false }), decline(w));
    expect({
      status: again.status,
      typed: again.typed,
      carried: again.carried,
      briefReport: said(w, again.answer).briefReport,
      brief: briefRow(w, w.boundaryId)?.state,
    }).toStrictEqual({
      status: 201,
      typed: 1,
      carried: false,
      briefReport: { state: 'skipped', reason: 'declined', boundaryId: 'A' },
      brief: 'skipped',
    });
  });
});

describe('what stays as it was', () => {
  it('[対照] a restart after the failure: the brief ends unknown, the relay is cancelled, and the ask reads unknown once stale', async () => {
    const w = setup();
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    w.faults.arm('relay');
    w.faults.arm('ask');
    await refused(w, m);
    must(fault.hits >= 1, 'the update of the brief failed');
    const after = recordsOf(w, m);

    // What this process held is gone, and the relay was reserved by an earlier one.
    w.faults.clear();
    resetLiveBriefClaimsForTest();
    w.db.prepare("UPDATE session_relays SET bind_owner = 'an earlier boot' WHERE id = ?").run(m.relayId);
    recoverBoundRelays(w.db);
    const carried = await nextCarried(w);
    const stale = await readAskAttribution(w.db, m.askId!, undefined, Date.now() + 10 * 60_000);
    expect({ after, next: { ...recordsOf(w, m), relay: relayRow(w, m.relayId), carried }, stale: stale?.sendState }).toStrictEqual({
      after: UNTOUCHED,
      next: {
        brief: 'unknown',
        relay: { state: 'cancelled', send: 'failed', hold: 'server_restarted_before_input' },
        ask: 'reserved',
        carried: false,
      },
      stale: 'send_unknown',
    });
  });

  it('[対照] a send that failed while its body was typed: all three say unknown', async () => {
    const w = setup();
    const m = message(w, 1);
    w.agent.onEntry = () => { w.calls.fail = (line) => line.includes(BODY) || line.startsWith('paste-buffer'); };
    const answer = await settled(post(w, m));
    must(w.typed.length >= 1, 'the body was started');
    expect({ ...said(w, answer), after: { ...recordsOf(w, m), relay: relayRow(w, m.relayId) }, settledAsNotSent: w.faults.seen }).toStrictEqual({
      sendOutcome: 'unknown',
      relaySettled: 'absent',
      briefReport: { state: 'unknown', boundaryId: 'A' },
      askState: 'send_unknown',
      after: { brief: 'unknown', relay: { state: 'pending', send: 'unknown', hold: 'send_unknown' }, ask: 'send_unknown' },
      settledAsNotSent: [],
    });
  });

  it('[対照] opencode, a dispatch whose end is not known: the relay stays held, and is not failed', async () => {
    const w = setup({ tool: 'opencode', boundary: false });
    const m = message(w, 1, { ask: false });
    vi.mocked(getAssignedOpencodePort).mockReturnValue(4835);
    vi.mocked(getOpencodeLiveness).mockReturnValue({ state: 'live', lastHeartbeatAt: 1 } as never);
    vi.mocked(getOpencodePrimarySession).mockReturnValue('ses_4961');
    globalThis.fetch = fakeFetch(() => ({
      ok: false, status: 500, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({}), text: async () => '{}',
    }));
    const answer = await settled(post(w, m));
    must(world.out.some((out) => out.line.startsWith('POST ')), 'the message was dispatched');
    const { sendOutcome, relaySettled } = said(w, answer);
    expect({ sendOutcome, relaySettled, relay: relayRow(w, m.relayId), settledAsNotSent: w.faults.seen }).toStrictEqual({
      sendOutcome: 'unknown',
      relaySettled: 'absent',
      relay: { state: 'pending', send: 'unknown', hold: 'dispatch_unknown' },
      settledAsNotSent: [],
    });
  });
});

describe('between the first try and the answer', () => {
  it('[対照] another send settles the records while the first is not answered yet: the first one’s answer says so', async () => {
    const w = setup();
    const provider = fakeProvider();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let stopped = false;
    provider.onTold = () => {
      if (stopped) return undefined;
      stopped = true;
      return gate;
    };
    const m = message(w, 1);
    const fault = w.faults.arm('brief', { times: 1 });
    w.agent.refusing = true;
    let answered = false;
    const work = post(w, m, full(w)).finally(() => { answered = true; });
    await until(() => stopped, 'the first send stopped where its provider is told');
    must(fault.hits === 1, 'the update of the brief failed once');

    await nextCarried(w);
    must(!answered, 'the first send is not answered yet');
    const { relay, ask } = recordsOf(w, m);

    release();
    const answer = await settled(work);
    expect({ ...said(w, answer), beforeTheAnswer: { relay, ask } }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: 'absent',
      briefReport: { state: 'not_sent', boundaryId: 'A' },
      askState: 'not_sent',
      beforeTheAnswer: { relay: 'failed', ask: 'not_sent' },
    });
  });

  it('[先に赤] the worktree’s id is moved after the first try: the relay and the ask are settled, and the brief is not said to be held', async () => {
    const w = setup();
    const provider = fakeProvider();
    let moved = false;
    provider.onTold = () => {
      w.db.transaction(() => migrateWorktreeIdPreservingChildren(w.db, WT, `${WT}-renamed`))();
      moved = true;
    };
    const m = message(w, 1);
    const fault = w.faults.arm('brief', { times: 1 });
    const answer = await refused(w, m, full(w));
    must(fault.hits === 1, 'the update of the brief failed once');
    must(moved, 'the worktree’s id was moved after the first try');
    expect({ ...said(w, answer), after: recordsOf(w, m) }).toStrictEqual({
      sendOutcome: 'not_sent',
      relaySettled: 'absent',
      briefReport: { state: 'not_sent', boundaryId: 'A' },
      askState: 'not_sent',
      after: { ...SETTLED, brief: 'claimed' },
    });
  });
});

describe('settled later, at the entrance of the next send', () => {
  /** Two refused sends whose records were not settled; the second one's update passes from here on. */
  async function twoUnsettled(w: World) {
    const [first, second] = [message(w, 1), message(w, 2)];
    const faultOfFirst = w.faults.arm('ask', { id: first.askId! });
    const faultOfSecond = w.faults.arm('ask', { id: second.askId! });
    await refused(w, first);
    await refused(w, second);
    must(faultOfFirst.hits >= 1 && faultOfSecond.hits >= 1, 'the update of each ask failed');
    faultOfSecond.times = 0;
    return { first, second, faultOfFirst };
  }

  it('[先に赤] one that fails again does not keep the one after it from being settled', async () => {
    const w = setup({ boundary: false });
    const { first, second, faultOfFirst } = await twoUnsettled(w);
    const { hits } = faultOfFirst;
    await nextCarried(w);
    expect({ triedAgain: faultOfFirst.hits > hits, first: recordsOf(w, first), second: recordsOf(w, second) }).toStrictEqual({
      triedAgain: true,
      first: withoutBrief(UNTOUCHED),
      second: withoutBrief(SETTLED),
    });
  });

  it('[先に赤] one that takes a second to fail leaves the one after it to the send after', async () => {
    const w = setup({ boundary: false });
    const { first, second, faultOfFirst } = await twoUnsettled(w);
    const { hits } = faultOfFirst;
    faultOfFirst.onHit = () => void vi.setSystemTime(Date.now() + 1_000);
    await nextCarried(w);
    const slow = { triedAgain: faultOfFirst.hits > hits, first: recordsOf(w, first), second: recordsOf(w, second) };

    w.faults.clear();
    await nextCarried(w);
    expect({ slow, later: { first: recordsOf(w, first), second: recordsOf(w, second) } }).toStrictEqual({
      slow: { triedAgain: true, first: withoutBrief(UNTOUCHED), second: withoutBrief(UNTOUCHED) },
      later: { first: withoutBrief(SETTLED), second: withoutBrief(SETTLED) },
    });
  });

  it('[先に赤] when it fails again the next send still goes out, with its body alone, and the one after settles all three', async () => {
    const w = setup();
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    await refused(w, m);
    must(fault.hits >= 1, 'the update of the brief failed');
    const { hits } = fault;
    const { status, typed, carried } = await plainSend(w);
    const next = { status, typed, carried, triedAgain: fault.hits > hits, records: recordsOf(w, m) };

    w.faults.clear();
    const carriedAfter = await nextCarried(w);
    expect({ next, later: { ...recordsOf(w, m), carried: carriedAfter } }).toStrictEqual({
      next: { status: 201, typed: 1, carried: false, triedAgain: true, records: UNTOUCHED },
      later: { ...DELIVERED, carried: true },
    });
  });

  it('[対照] a send that asked for the brief: when it fails again the next goes out with its body alone, and the one after carries it', async () => {
    const w = setup();
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    await refused(w, m, { brief: 'force' });
    must(fault.hits >= 1, 'the update of the brief failed');
    const { hits } = fault;
    const { status, typed, carried } = await plainSend(w);
    const next = { status, typed, carried, triedAgain: fault.hits > hits, records: recordsOf(w, m) };

    w.faults.clear();
    const carriedAfter = await nextCarried(w);
    expect({ next, later: { ...recordsOf(w, m), carried: carriedAfter } }).toStrictEqual({
      next: { status: 201, typed: 1, carried: false, triedAgain: true, records: UNTOUCHED },
      later: { ...DELIVERED, carried: true },
    });
  });

  it('[先に赤] the same ask again is answered as not sent, and nothing is typed', async () => {
    const w = setup();
    const m = message(w, 1, { relay: false });
    const fault = w.faults.arm('ask');
    await refused(w, m);
    must(fault.hits >= 1, 'the update of the ask failed');

    w.faults.clear();
    const again = await delivered(w, m);
    expect({
      status: again.status,
      askState: said(w, again.answer).askState,
      typed: again.typed,
      entered: w.agent.entered,
      records: recordsOf(w, m),
    }).toStrictEqual({
      status: 200,
      askState: 'not_sent',
      typed: 0,
      entered: 1,
      records: { ...SETTLED, relay: '-' },
    });
  });

  it('[先に赤] a boundary opened after the failure: the earlier one ends superseded, and the new one’s brief is carried', async () => {
    const w = setup();
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    await refused(w, m);
    must(fault.hits >= 1, 'the update of the brief failed');
    const after = recordsOf(w, m);
    const newer = w.newBoundary(Date.now());

    w.faults.clear();
    const carried = await nextCarried(w);
    expect({ after, next: { ...recordsOf(w, m), carried }, newer: briefRow(w, newer)?.state }).toStrictEqual({
      after: UNTOUCHED,
      next: { ...SETTLED, brief: 'superseded', carried: true },
      newer: 'sent',
    });
  });

  it('[対照] a boundary opened after “don’t read” was not put back: the earlier one ends superseded, and the new one’s brief is carried', async () => {
    const w = setup();
    const m = message(w, 1);
    const fault = w.faults.arm('brief');
    await refused(w, m, decline(w));
    must(fault.hits >= 1, 'the update of the brief failed');
    const newer = w.newBoundary(Date.now());

    w.faults.clear();
    const carried = await nextCarried(w);
    expect({ next: { ...recordsOf(w, m), carried }, newer: briefRow(w, newer)?.state }).toStrictEqual({
      next: { ...SETTLED, brief: 'superseded', carried: true },
      newer: 'sent',
    });
  });

  it('[先に赤] of nine sends left unsettled the newest eight are settled, and the oldest stays as it was', async () => {
    const w = setup({ boundary: false });
    const messages = Array.from({ length: 9 }, (_, index) => message(w, index + 1, { relay: false }));
    const faults = messages.map((m) => w.faults.arm('ask', { id: m.askId! }));
    for (const m of messages) await refused(w, m);
    must(faults.every((fault) => fault.hits >= 1), 'the update of each ask failed');

    w.faults.clear();
    await nextCarried(w);
    expect(messages.map((m) => recordsOf(w, m).ask)).toStrictEqual(['reserved', ...Array.from({ length: 8 }, () => 'not_sent')]);
  });
});
