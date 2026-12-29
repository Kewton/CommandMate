/**
 * Issue #4775 (PR1): the first send to an OpenCode V2 pane CommandMate itself just launched waits
 * until the composer's model row has read the same for N = 3 s (deadline M = 15 s after the composer
 * was found), so the body is not typed while the TUI still shows its fallback model. The human's
 * decision 12-06: a mitigation by time, not a guarantee of the model.
 *
 * The table (`defineTableTest`; oracle `./opencode-v2-start-model-4775.oracle`, which states every
 * expectation from the invariants S1〜S14 and imports nothing from `src/`) is caller × story:
 *
 *  - caller: the driver called directly (`OpenCodeV2Tool.sendMessage`, the shape the relay and the
 *    timers reach through `sendUserMessage` in `send-user-message.ts`); the real `POST
 *    /api/worktrees/[id]/send` handler (`send-user-message.ts` → `cliTool.sendMessage(`); the real
 *    terminal route (`src/app/api/worktrees/[id]/terminal/route.ts` → `cliTool.sendMessage(`); and a
 *    caller that already holds the instance's input lock (the send service's outer lock);
 *  - story: how new the pane is, the model row's series, and what happens meanwhile.
 *
 * Real from the driver down: the real `OpenCodeV2Tool` (`sendMessage`, `launchSession`,
 * `killSession`, `waitForReady`), the real `sendMessageWithSubmitVerification` and its input lock,
 * the real tmux module. Fake: the process boundary (`tests/unit/guards/send-fence-process`, with the
 * screens below drawn by a fake TUI clocked by vitest's fake timers), OpenCode V2's server runtime
 * (port, SSE), the executable lookup, the launch line's text, and — for the route rows — a
 * migrated `:memory:` database inside vitest. Keys are counted at tmux's level (`send-keys`), every
 * key with its fake time. No real opencode, no tmux, no server, no file outside `os.tmpdir()`.
 *
 * Red before the fix: every row whose pane this table's own launch marked (the body was typed at
 * the first frame that showed the composer — the fallback model — and no readiness went to the
 * sender). Green before and after: the rows of a pane no launch of this process marked.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, describe, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  CALLERS,
  LOCK_DIALOG_PERMISSION,
  LOCK_DIALOG_PICKER,
  LOCK_DIALOG_PICKER_SAME_ROW,
  LOCK_PICKER_ROW,
  STORIES,
  STORY_IDS,
  expectedObservation,
  excludedPair,
  type Caller,
  type Look,
  type Observation,
  type Screen,
  type StoryId,
} from './opencode-v2-start-model-4775.oracle';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-4775-'));
  const home = path.join(root, 'home');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(home);
  fs.mkdirSync(wt);
  const saved = { HOME: process.env.HOME };
  process.env.HOME = home;
  return {
    root,
    wt,
    saved,
    captureDelayMs: 0,
    logs: [] as Array<{ level: string; action: string }>,
    senderCalls: [] as Array<{ session: string; readiness: boolean; at: number }>,
    attachFails: false,
    reserveFails: false,
  };
});

vi.mock('child_process', async () => (await import('../../guards/send-fence-process')).fakeChildProcess());

vi.mock('@/lib/logger', () => {
  const make = () => {
    const log = (level: string) => (action: string) => {
      h.logs.push({ level, action });
    };
    const l = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error'), withContext: () => l };
    return l;
  };
  return { createLogger: () => make(), generateRequestId: () => 'req-4775' };
});

/** A capture that takes `h.captureDelayMs` of fake time, its frame read when it started. */
vi.mock('@/lib/tmux/tmux', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tmux/tmux')>();
  const capturePane = (async (...args: Parameters<typeof actual.capturePane>) => {
    const frame = await actual.capturePane(...args);
    if (h.captureDelayMs > 0) await new Promise((r) => setTimeout(r, h.captureDelayMs));
    return frame;
  }) as typeof actual.capturePane;
  return { ...actual, capturePane };
});

vi.mock('@/lib/hooks/sources/opencode-v2/runtime', () => ({
  opencodeV2Target: (worktreeId: string, instanceId?: string) => ({ worktreeId, cliToolId: 'opencode-v2', instanceId }),
  reserveOpencodeV2Server: vi.fn(async () => {
    if (h.reserveFails) throw new Error('reserve failed (test)');
    return 4321;
  }),
  attachOpencodeV2EventStream: vi.fn(async () => {
    if (h.attachFails) throw new Error('attach failed (test)');
    return true;
  }),
  resumeOpencodeV2EventStream: vi.fn(async () => true),
  releaseOpencodeV2Server: vi.fn(async () => undefined),
}));
vi.mock('@/lib/hooks/sources/opencode-v2/ports', () => ({ getAssignedOpencodeV2Port: vi.fn(() => null) }));
vi.mock('@/lib/cli-tools/opencode-executable', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/opencode-executable')>()),
  resolveOpencodeV2Executable: vi.fn(async () => ({
    executable: { path: '/fake/bin/opencode2', version: '2.4.4', generation: 'v2' },
    probed: [],
  })),
}));
vi.mock('@/lib/session/agent-session-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session/agent-session-lifecycle')>()),
  beginAgentSession: vi.fn(() => undefined),
  buildAgentLaunchCommandLine: vi.fn(() => 'OCV2-LAUNCH-4775'),
}));
/** The real sender, watched: whether the driver handed it a readiness (S9 / S11). */
vi.mock('@/lib/cli-tools/submit-verified-sender', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cli-tools/submit-verified-sender')>();
  return {
    ...actual,
    sendMessageWithSubmitVerification: vi.fn((params: Parameters<typeof actual.sendMessageWithSubmitVerification>[0]) => {
      h.senderCalls.push({ session: params.sessionName, readiness: params.readiness !== undefined, at: Date.now() });
      return actual.sendMessageWithSubmitVerification(params);
    }),
  };
});

// The route rows: a `:memory:` database (inside vitest only) and quiet neighbours.
vi.mock('@/lib/db/db-instance', () => {
  let current: unknown = null;
  return {
    getDbInstance: () => {
      if (current === null) throw new Error('no test db');
      return current;
    },
    setTestDb: (db: unknown) => {
      current = db;
    },
    closeDbInstance: () => {
      current = null;
    },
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
  getGitStatus: vi.fn(async () => {
    throw new Error('not a repository');
  }),
}));
vi.mock('@/lib/relay/relay-readiness', () => ({ findRelayHoldReason: vi.fn(async () => null) }));

import { world, resetWorld, addPane, type Out } from '../../guards/send-fence-process';
import { OpenCodeV2Tool } from '@/lib/cli-tools/opencode-v2';
import { resetInstanceInputLocks, withInstanceInputLock } from '@/lib/session/instance-input-lock';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { classifySendFailure, clearSendAttempts } from '@/lib/session/send-attempt-state';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { createRelay, getRelayById } from '@/lib/db/relay-db';
import type { Worktree } from '@/types/models';
import { POST as sendRoutePost } from '@/app/api/worktrees/[id]/send/route';
import { POST as terminalRoutePost } from '@/app/api/worktrees/[id]/terminal/route';

afterAll(() => {
  process.env.HOME = h.saved.HOME;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require('node:fs') as typeof import('node:fs')).rmSync(h.root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The fake TUI: what the pane shows at the fake time, per launch
// ---------------------------------------------------------------------------

const FIXTURES = resolve(__dirname, '../../../fixtures');
const DIALOG_FRAMES: Record<string, string> = {
  [LOCK_DIALOG_PICKER]: readFileSync(resolve(FIXTURES, 'opencode-v2-live-2971/select-model.txt'), 'utf8'),
  [LOCK_DIALOG_PERMISSION]: readFileSync(resolve(FIXTURES, 'opencode-v2-dialogs-2984/permission.txt'), 'utf8'),
  // The model picker as observed (#2971), the composer's row under it left readable (its row 104),
  // that row set to the settled value: only the "no dialog" half of the readiness can refuse it.
  [LOCK_DIALOG_PICKER_SAME_ROW]: readFileSync(resolve(FIXTURES, 'opencode-v2-live-2971/select-model.txt'), 'utf8')
    .split('\n')
    .map((line, i) => (i === 103 ? `   ┃  ${LOCK_PICKER_ROW}` : line))
    .join('\n'),
};

const BORDER80 = `╹${'▀'.repeat(74)}`;
const BORDER40 = `╹${'▀'.repeat(37)}`;
const SGR_FG = '\u001b[38;2;238;238;238m';
const SGR_DIM = '\u001b[38;2;128;128;128m';
const SGR_RESET = '\u001b[0m';

/** The model row as the TUI colours it (agent bright, separators dim). */
function coloured(row: string): string {
  return row
    .split(' · ')
    .map((part) => `${SGR_FG}${part}`)
    .join(`${SGR_DIM} · `) + SGR_RESET;
}

/** One 200-row frame of the TUI's home screen (80 or 40 columns), as `capture-pane` returns it. */
function homeFrame(screen: Exclude<Screen, { kind: 'dialog' } | { kind: 'shell' }>, look: Look, composer: string, t: number): string {
  const rows = new Array<string>(200).fill('');
  if (look.width === 40) {
    rows[0] = '‹3    New session  + New session';
    rows[96] = '           █▀▀█ █▀▀█ █▀▀█ █▀▀▄';
    rows[100] = '           █▀▀▀ █▀▀█ █▀▀█ █▀▀█';
  } else {
    rows[0] = '   セッション    セッション    OK のみ返答   New session + New session';
    rows[96] = '                                                     ▄';
    rows[97] = '                    █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█';
    rows[98] = '                    █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀';
    rows[99] = '                    ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀';
  }
  if (look.quoted === 'reply') {
    rows[10] = '     The input box looked like this when I checked:';
    rows[11] = '   ┃  Build · Quoted Model 9 OpenCode Zen · low';
    rows[12] = `   ${BORDER80}`;
    rows[13] = '   …/somewhere-else    shift+tab agents  ctrl+p commands';
  } else if (look.quoted === 'scrollback') {
    rows[2] = '   ┃';
    rows[3] = '   ┃  Build · Old Model 1 OpenCode Zen · max';
    rows[4] = `   ${BORDER80}`;
    rows[5] = '   …/github_kewton/commandmate-previous    shift+tab agents  ctrl+p commands';
  }
  if (screen.kind === 'none') return rows.join('\n');
  const narrow = look.width === 40;
  const g = narrow ? ' ┃ ' : '   ┃  ';
  const bare = narrow ? ' ┃' : '   ┃';
  const tick = Math.floor(t / 500);
  const side = look.sidebar ? `      cost $0.0${tick % 10}  ctx ${tick % 7}%` : '';
  const shown = screen.kind === 'row' || screen.kind === 'nofooter' || screen.kind === 'nogutter' ? screen.row : null;
  const row = shown !== null && look.ansi ? coloured(shown) : shown;
  const placeholder = `${g}Ask anything… ${narrow ? '"What is the tech sta' : '"Fix broken tests"'}`;
  const top = narrow ? 105 : 102;
  rows[top - 1] = bare + side;
  rows[top] = (composer ? `${g}${composer}` : placeholder) + side;
  rows[top + 1] = bare + side;
  rows[top + 2] = (row === null ? bare : screen.kind === 'nogutter' ? `      ${row}` : `${g}${row}`) + side;
  // A box drawn with its placeholder right above the border (no model row line).
  if (screen.kind === 'placeholder') {
    rows[top] = bare + side;
    rows[top + 2] = (composer ? `${g}${composer}` : placeholder) + side;
  }
  rows[top + 3] = (narrow ? ` ${BORDER40}` : `   ${BORDER80}`) + side;
  const path = look.pathTicks && tick % 2 === 1 ? '…/commandmate-i…/4740-4412-docs-accuracy' : '…/github_kewton/commandmate-issue-4740';
  rows[top + 4] = screen.kind === 'nofooter' ? '' : narrow ? ` ${path}` : `   ${path}    shift+tab agents  ctrl+p commands`;
  if (!narrow) rows[198] = '                                                                         2.4.4';
  return rows.join('\n');
}

interface PaneSim {
  session: string;
  story: StoryId;
  /** Fake times the launch lines were typed, oldest first (empty: a pane that was already there). */
  launches: number[];
  /** Whether a TUI holds the pane (else its shell). */
  live: boolean;
}

const panes = new Map<string, PaneSim>();
let anchor: number | null = null;
let rowStart = 0;
const keys: Array<{ key: string; at: number; on: string | null }> = [];
let captures = 0;
/** A key the next `send-keys` must fail on (kill-throws). */
let failKey: string | null = null;

function screenAt(sim: PaneSim): Screen {
  if (!sim.live) return { kind: 'shell' };
  const story = STORIES[sim.story];
  const now = Date.now();
  const lock = story.lockScreen;
  // The lock-time screen starts when the sender is first entered for this pane.
  const senderAt = h.senderCalls.find((c) => c.session === sim.session)?.at ?? null;
  if (lock && senderAt !== null && now >= senderAt && (lock.forMs === null || now < senderAt + lock.forMs)) {
    return lock.screen;
  }
  const launchNo = sim.launches.length;
  const series = launchNo >= 2 && story.series2 ? story.series2 : story.series;
  const base = launchNo === 0 ? rowStart : sim.launches[launchNo - 1];
  const t = now - base;
  let current: Screen = { kind: 'none' };
  for (const [from, screen] of series) if (t >= from) current = screen;
  return current;
}

function frameOf(sim: PaneSim): string {
  const screen = screenAt(sim);
  const composer = world.panes.get(sim.session)?.composer ?? '';
  if (screen.kind === 'dialog') return DIALOG_FRAMES[screen.dialog];
  if (screen.kind === 'shell') return `user@host wt % ${composer}`;
  return homeFrame(screen, STORIES[sim.story].look, composer, Date.now() - rowStart);
}

function rowOn(sim: PaneSim): string | null {
  const screen = screenAt(sim);
  return screen.kind === 'row' ? screen.row : null;
}

function installWorld(target: typeof world): void {
  target.path = h.wt;
  target.frame = (s) => {
    const sim = panes.get(s);
    return sim ? frameOf(sim) : null;
  };
  target.display = (s, format) =>
    format.replace(/#\{(\w+)\}/g, (_m, key: string) => {
      const sim = s === null ? undefined : panes.get(s);
      if (key === 'pid') return '4242';
      // A name with no session: tmux leaves its columns empty (Issue #5027).
      if (format.includes('#{session_id}') && (s === null || !target.panes.has(s))) return '';
      if (key === 'session_id') return '$1';
      if (key === 'session_path' || key === 'pane_current_path') return h.wt;
      if (key === 'pane_current_command') return sim?.live ? 'node' : 'zsh';
      if (key === 'pane_pid') return '4242';
      if (key === 'window_width') return STORIES[sim?.story ?? 'reuse'].look.width === 40 ? '40' : '80';
      if (key === 'window_height') return '200';
      if (key === 'pane_dead') return '0';
      return '';
    });
  target.onCall = (o: Out) => {
    const sim = o.session === null ? undefined : panes.get(o.session);
    if (!sim) return;
    if (o.line.startsWith('capture-pane')) captures += 1;
    if (o.cls !== 'change') return;
    if (o.line.startsWith('new-session')) {
      sim.live = false;
      return;
    }
    if (o.line.startsWith('kill-session')) {
      // The pane is gone: its shell is what a later launch of the same name types into.
      sim.live = false;
      return;
    }
    if (!o.line.startsWith('send-keys')) return;
    if (o.line.includes('OCV2-LAUNCH-4775')) {
      sim.launches.push(Date.now());
      sim.live = true;
      if (anchor === null) anchor = Date.now();
      return;
    }
    const argv = o.line.split(' ');
    const rest = argv.slice(argv.indexOf('-t') + 2);
    const literal = rest[0] === '-l';
    const key = literal ? `text:${rest.slice(rest[1] === '--' ? 2 : 1).join(' ')}` : rest.join(' ');
    keys.push({ key, at: Date.now() - (anchor ?? rowStart), on: literal ? rowOn(sim) : null });
    if (failKey !== null && key === failKey) {
      failKey = null;
      throw new Error(`send-keys failed (test): ${key}`);
    }
  };
}

// ---------------------------------------------------------------------------
// Driving the fake clock
// ---------------------------------------------------------------------------

/** Advance the fake clock until `p` settles (every timer fires at its own time). */
async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true)
  );
  for (let i = 0; !done && i < 4000; i++) await vi.advanceTimersByTimeAsync(100);
  if (!done) throw new Error(`drive: the row did not settle within 400 s of fake time ${JSON.stringify(h.logs.slice(-40))} ${JSON.stringify(world.out.slice(-10).map((o) => o.line))}`);
  return p;
}

const sleep = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
/** Until `ms` after the anchor (the first launch line; the row's start when nothing launched). */
const atAnchor = (ms: number): Promise<void> => sleep((anchor ?? rowStart) + ms - Date.now());
const since = (): number => Date.now() - (anchor ?? rowStart);

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

const WARNS = new Set(['opencode-v2-model-unconfirmed', 'opencode-v2-model-row-unreadable', 'input-readiness-not-ready-under-lock']);
const INSTANCE = 'ocv2-a';
const OTHER_INSTANCE = 'ocv2-b';
let rowNo = 0;
let db: Database.Database | null = null;

type ToolLike = OpenCodeV2Tool;

interface RowCtx {
  wt: string;
  caller: Caller;
  story: StoryId;
  tool: ToolLike;
  session: string;
  results: Observation['results'];
  startReturnedAt: number | null;
  http: Observation['http'];
  relay: Observation['relay'];
}

function newPane(ctx: RowCtx, session: string, story: StoryId, existing: 'none' | 'live' | 'exited'): PaneSim {
  const sim: PaneSim = { session, story, launches: [], live: existing === 'live' };
  panes.set(session, sim);
  if (existing !== 'none') addPane(session, existing === 'live' ? ('opencode' as never) : 'shell');
  void ctx;
  return sim;
}

function outcomeOf(error: unknown): Observation['results'][number]['outcome'] {
  if (error === null) return 'sent';
  const { state, reason } = classifySendFailure(error);
  // A refusal classified by its wording: the wording is what S14 keeps, so it is observed.
  if (reason === 'send-error') return { state, reason, said: error instanceof Error ? error.message : String(error) };
  return { state, reason };
}

async function directSend(ctx: RowCtx, name: string, tool: ToolLike = ctx.tool, instance = INSTANCE): Promise<void> {
  const error = await tool.sendMessage(ctx.wt, `body-${name}`, instance).then(
    () => null,
    (e: unknown) => e
  );
  ctx.results.push({ send: name, outcome: outcomeOf(error), at: since() });
}

async function outerSend(ctx: RowCtx, name: string): Promise<void> {
  const error = await withInstanceInputLock(ctx.session, () => ctx.tool.sendMessage(ctx.wt, `body-${name}`, INSTANCE)).then(
    () => null,
    (e: unknown) => e
  );
  ctx.results.push({ send: name, outcome: outcomeOf(error), at: since() });
}

async function routeSend(ctx: RowCtx, name: string, relayId?: string): Promise<void> {
  const mod = { POST: sendRoutePost };
  const request = new Request(`http://localhost:3000/api/worktrees/${ctx.wt}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: `body-${name}`, cliToolId: 'opencode-v2', instanceId: INSTANCE, ...(relayId ? { relayId } : {}) }),
  });
  const response = (await mod.POST(request as unknown as NextRequest, { params: Promise.resolve({ id: ctx.wt }) })) as Response;
  const json = (await response.json()) as Record<string, unknown>;
  const error = typeof json.error === 'string' ? json.error : null;
  const state = error === null ? null : /\[send state: ([a-z-]+ \([a-z0-9-]+\))/.exec(error)?.[1] ?? null;
  ctx.http = {
    status: response.status,
    sendOutcome: typeof json.sendOutcome === 'string' ? json.sendOutcome : null,
    sendState: state,
  };
  if (relayId && db) {
    const relay = getRelayById(db, relayId);
    ctx.relay = { state: relay?.state ?? null, sendState: relay?.sendState ?? null };
  }
}

async function terminalSend(ctx: RowCtx, name: string): Promise<void> {
  const mod = { POST: terminalRoutePost };
  const request = new Request(`http://localhost:3000/api/worktrees/${ctx.wt}/terminal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cliToolId: 'opencode-v2', command: `body-${name}`, instanceId: INSTANCE }),
  });
  const response = (await mod.POST(request as unknown as NextRequest, { params: Promise.resolve({ id: ctx.wt }) })) as Response;
  const json = (await response.json()) as Record<string, unknown>;
  ctx.http = { status: response.status, sendOutcome: null, sendState: typeof json.error === 'string' ? json.error : null };
}

/** The caller's send of `name` (A is the caller under test; later sends are direct). */
function send(ctx: RowCtx, name: string): Promise<void> {
  if (name !== 'A' || ctx.caller === 'direct') return directSend(ctx, name);
  if (ctx.caller === 'outer') return outerSend(ctx, name);
  if (ctx.caller === 'terminal') return terminalSend(ctx, name);
  return routeSend(ctx, name);
}

async function start(ctx: RowCtx, tool: ToolLike = ctx.tool): Promise<void> {
  await tool.startSession(ctx.wt, h.wt, INSTANCE).then(
    () => undefined,
    () => undefined
  );
  if (ctx.startReturnedAt === null) ctx.startReturnedAt = since();
}

/** The launch and the first send, as the caller makes them (the route launches by itself). */
async function startAndSend(ctx: RowCtx): Promise<void> {
  if (ctx.caller === 'route') {
    await send(ctx, 'A');
    return;
  }
  await start(ctx);
  await send(ctx, 'A');
}

async function kill(ctx: RowCtx): Promise<void> {
  await ctx.tool.killSession(ctx.wt, INSTANCE).then(
    () => undefined,
    () => undefined
  );
}

const SCRIPTS: Record<StoryId, (ctx: RowCtx) => Promise<void>> = {
  reuse: async (ctx) => {
    newPane(ctx, ctx.session, 'reuse', 'live');
    await send(ctx, 'A');
  },
  launch: async (ctx) => {
    newPane(ctx, ctx.session, 'launch', 'none');
    await startAndSend(ctx);
  },
  'ready-gave-up': async (ctx) => {
    newPane(ctx, ctx.session, 'ready-gave-up', 'none');
    await startAndSend(ctx);
  },
  relaunch: async (ctx) => {
    newPane(ctx, ctx.session, 'relaunch', 'exited');
    await send(ctx, 'A');
  },
  joined: async (ctx) => {
    newPane(ctx, ctx.session, 'joined', 'none');
    const launching = start(ctx);
    await sleep(STORIES.joined.sendAt ?? 0);
    await send(ctx, 'A');
    await launching;
  },
  'start-threw': async (ctx) => {
    newPane(ctx, ctx.session, 'start-threw', 'none');
    h.attachFails = true;
    await start(ctx);
    h.attachFails = false;
    await send(ctx, 'A');
  },
  booting: async (ctx) => {
    newPane(ctx, ctx.session, 'booting', 'live');
    await sleep(STORIES.booting.sendAt ?? 0);
    await send(ctx, 'A');
  },
  restart: async (ctx) => {
    newPane(ctx, ctx.session, 'restart', 'none');
    await start(ctx);
    // A CommandMate restart: a new process, so a new module and nothing it kept in memory. The
    // process-wide slot is put back afterwards, for the rows after this one (one test process).
    const g = globalThis as Record<string, unknown>;
    const kept = g.__opencodeV2FreshPanes;
    delete g.__opencodeV2FreshPanes;
    try {
      vi.resetModules();
      const fresh = await import('@/lib/cli-tools/opencode-v2');
      installWorld((await import('../../guards/send-fence-process')).world);
      await directSend(ctx, 'A', new fresh.OpenCodeV2Tool() as ToolLike);
    } finally {
      if (kept === undefined) delete g.__opencodeV2FreshPanes;
      else g.__opencodeV2FreshPanes = kept;
    }
  },
  'fresh-module': async (ctx) => {
    newPane(ctx, ctx.session, 'fresh-module', 'none');
    await start(ctx);
    // Another bundle's copy of the module (`next dev` bundles routes separately).
    vi.resetModules();
    const fresh = await import('@/lib/cli-tools/opencode-v2');
    installWorld((await import('../../guards/send-fence-process')).world);
    await directSend(ctx, 'A', new fresh.OpenCodeV2Tool() as ToolLike);
  },
  'other-instance': async (ctx) => {
    newPane(ctx, ctx.session, 'other-instance', 'none');
    const other = ctx.tool.getSessionName(ctx.wt, OTHER_INSTANCE);
    newPane(ctx, other, 'reuse', 'live');
    await start(ctx);
    await directSend(ctx, 'A', ctx.tool, OTHER_INSTANCE);
  },
  'kill-relaunch': async (ctx) => {
    newPane(ctx, ctx.session, 'kill-relaunch', 'none');
    await start(ctx);
    await kill(ctx);
    await start(ctx);
    await send(ctx, 'A');
  },
  'kill-throws': async (ctx) => {
    newPane(ctx, ctx.session, 'kill-throws', 'none');
    await start(ctx);
    failKey = '/exit';
    await kill(ctx);
    await atAnchor(STORIES['kill-throws'].sendAt ?? 0);
    await send(ctx, 'A');
  },
  stable: async (ctx) => {
    newPane(ctx, ctx.session, 'stable', 'none');
    await startAndSend(ctx);
  },
  changing: async (ctx) => {
    newPane(ctx, ctx.session, 'changing', 'none');
    await startAndSend(ctx);
  },
  'changing-relay': async (ctx) => {
    newPane(ctx, ctx.session, 'changing-relay', 'none');
    const relay = createRelay(db as Database.Database, {
      from: { worktreeId: `${ctx.wt}-from`, instanceId: 'claude' },
      to: { worktreeId: ctx.wt, instanceId: INSTANCE },
      hops: 1,
      expiresAt: Date.now() + 3_600_000,
      bindMode: 'bound',
    });
    await routeSend(ctx, 'A', relay.id);
  },
  unreadable: async (ctx) => {
    newPane(ctx, ctx.session, 'unreadable', 'none');
    await startAndSend(ctx);
  },
  alternating: async (ctx) => {
    newPane(ctx, ctx.session, 'alternating', 'none');
    await startAndSend(ctx);
  },
  'late-first': async (ctx) => {
    newPane(ctx, ctx.session, 'late-first', 'none');
    await startAndSend(ctx);
  },
  sidebar: async (ctx) => {
    newPane(ctx, ctx.session, 'sidebar', 'none');
    await startAndSend(ctx);
  },
  quoted: async (ctx) => {
    newPane(ctx, ctx.session, 'quoted', 'none');
    await startAndSend(ctx);
  },
  scrollback: async (ctx) => {
    newPane(ctx, ctx.session, 'scrollback', 'none');
    await startAndSend(ctx);
  },
  path: async (ctx) => {
    newPane(ctx, ctx.session, 'path', 'none');
    await startAndSend(ctx);
  },
  narrow: async (ctx) => {
    newPane(ctx, ctx.session, 'narrow', 'none');
    await startAndSend(ctx);
  },
  novariant: async (ctx) => {
    newPane(ctx, ctx.session, 'novariant', 'none');
    await startAndSend(ctx);
  },
  agent: async (ctx) => {
    newPane(ctx, ctx.session, 'agent', 'none');
    await startAndSend(ctx);
  },
  ansi: async (ctx) => {
    newPane(ctx, ctx.session, 'ansi', 'none');
    await startAndSend(ctx);
  },
  slow: async (ctx) => {
    newPane(ctx, ctx.session, 'slow', 'none');
    h.captureDelayMs = 1000;
    await startAndSend(ctx);
  },
  'two-sends': async (ctx) => {
    newPane(ctx, ctx.session, 'two-sends', 'none');
    await start(ctx);
    const b = (async () => {
      await atAnchor(STORIES['two-sends'].secondAt ?? 0);
      await send(ctx, 'B');
    })();
    await send(ctx, 'A');
    await b;
  },
  'kill-mid-wait': async (ctx) => {
    newPane(ctx, ctx.session, 'kill-mid-wait', 'none');
    await start(ctx);
    const k = (async () => {
      await atAnchor(STORIES['kill-mid-wait'].killAt ?? 0);
      await kill(ctx);
    })();
    await send(ctx, 'A');
    await k;
  },
  'kill-relaunch-mid-wait': async (ctx) => {
    newPane(ctx, ctx.session, 'kill-relaunch-mid-wait', 'none');
    await start(ctx);
    const k = (async () => {
      await atAnchor(STORIES['kill-relaunch-mid-wait'].killAt ?? 0);
      await kill(ctx);
      await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE).catch(() => undefined);
    })();
    await send(ctx, 'A');
    await k;
  },
  'relaunch-keeps-deadline': async (ctx) => {
    // A new launch number mid-wait starts the count again, not the deadline (S6c): the new pane's
    // row keeps changing, so A is refused at the first deadline (15 s after its composer was found).
    newPane(ctx, ctx.session, 'relaunch-keeps-deadline', 'none');
    await start(ctx);
    const k = (async () => {
      await atAnchor(STORIES['relaunch-keeps-deadline'].killAt ?? 0);
      await kill(ctx);
      await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE).catch(() => undefined);
    })();
    await send(ctx, 'A');
    await k;
  },
  'kill-during-ready': async (ctx) => {
    // The kill lands while the launch's `waitForReady` still polls (after the launch line): it takes
    // the mark. The TUI then comes up in that session name by another hand (no launch line of this
    // process) and the launch's `waitForReady` finds its composer. The mark was placed before
    // `waitForReady` (S2), so nothing marks the pane again: A is typed at once, as today (S11).
    const sim = newPane(ctx, ctx.session, 'kill-during-ready', 'none');
    const launching = start(ctx);
    await sleep(200); // the launch line is typed at 100: the anchor is set
    await atAnchor(STORIES['kill-during-ready'].killAt ?? 0);
    await kill(ctx);
    addPane(ctx.session, 'opencode' as never);
    sim.live = true;
    await launching;
    await atAnchor(STORIES['kill-during-ready'].sendAt ?? 0);
    await send(ctx, 'A');
  },
  'kill-relaunch-then-next': async (ctx) => {
    // As kill-relaunch-mid-wait, then B: A's success took the mark of the launch it saw settle
    // (launch 2), so B does not wait (S3).
    newPane(ctx, ctx.session, 'kill-relaunch-then-next', 'none');
    await start(ctx);
    const story = STORIES['kill-relaunch-then-next'];
    const k = (async () => {
      await atAnchor(story.killAt ?? 0);
      await kill(ctx);
      await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE).catch(() => undefined);
    })();
    await send(ctx, 'A');
    await k;
    await atAnchor(story.secondAt ?? 0);
    await send(ctx, 'B');
  },
  'sent-then-next': async (ctx) => {
    // A was sent (its readiness said yes under the lock, S3: the mark went); B, after it, does not wait.
    newPane(ctx, ctx.session, 'sent-then-next', 'none');
    await start(ctx);
    await send(ctx, 'A');
    await atAnchor(STORIES['sent-then-next'].secondAt ?? 0);
    await send(ctx, 'B');
  },
  'lock-dialog-picker-same-row': async (ctx) => {
    newPane(ctx, ctx.session, 'lock-dialog-picker-same-row', 'none');
    await startAndSend(ctx);
  },
  'no-footer': async (ctx) => {
    newPane(ctx, ctx.session, 'no-footer', 'none');
    await startAndSend(ctx);
  },
  'placeholder-only': async (ctx) => {
    newPane(ctx, ctx.session, 'placeholder-only', 'none');
    await startAndSend(ctx);
  },
  'no-gutter': async (ctx) => {
    newPane(ctx, ctx.session, 'no-gutter', 'none');
    await startAndSend(ctx);
  },
  'dialog-mid-wait': async (ctx) => {
    newPane(ctx, ctx.session, 'dialog-mid-wait', 'none');
    await start(ctx);
    await send(ctx, 'A');
    await atAnchor(STORIES['dialog-mid-wait'].secondAt ?? 0);
    await send(ctx, 'B');
  },
  'composer-gone': async (ctx) => {
    newPane(ctx, ctx.session, 'composer-gone', 'none');
    await startAndSend(ctx);
  },
  'lock-row-stays': async (ctx) => {
    newPane(ctx, ctx.session, 'lock-row-stays', 'none');
    await startAndSend(ctx);
  },
  'lock-row-returns': async (ctx) => {
    newPane(ctx, ctx.session, 'lock-row-returns', 'none');
    await startAndSend(ctx);
  },
  'lock-dialog-permission': async (ctx) => {
    newPane(ctx, ctx.session, 'lock-dialog-permission', 'none');
    await startAndSend(ctx);
  },
  'lock-dialog-picker': async (ctx) => {
    newPane(ctx, ctx.session, 'lock-dialog-picker', 'none');
    await startAndSend(ctx);
  },
  'lock-timeout': async (ctx) => {
    newPane(ctx, ctx.session, 'lock-timeout', 'none');
    await start(ctx);
    const story = STORIES['lock-timeout'];
    const holder = (async () => {
      await atAnchor(story.holdFrom ?? 0);
      await withInstanceInputLock(ctx.session, () => atAnchor(story.holdUntil ?? 0));
    })();
    await send(ctx, 'A');
    await atAnchor(story.secondAt ?? 0);
    await send(ctx, 'B');
    await holder;
  },
  'unsent-then-next': async (ctx) => {
    newPane(ctx, ctx.session, 'unsent-then-next', 'none');
    await start(ctx);
    await send(ctx, 'A');
    await send(ctx, 'B');
  },
  'start-on-live': async (ctx) => {
    // A start on a pane whose TUI is already up: the reuse branch, no launch line (S2).
    newPane(ctx, ctx.session, 'start-on-live', 'live');
    await start(ctx);
    await atAnchor(STORIES['start-on-live'].sendAt ?? 0);
    await send(ctx, 'A');
  },
  'early-throw': async (ctx) => {
    // The launch throws before its line is typed; the TUI then comes up in that pane by another
    // hand (no launch of this process typed it), and the send finds it live (S2).
    const sim = newPane(ctx, ctx.session, 'early-throw', 'none');
    h.reserveFails = true;
    await start(ctx);
    h.reserveFails = false;
    sim.live = true;
    await atAnchor(STORIES['early-throw'].sendAt ?? 0);
    await send(ctx, 'A');
  },
  'dialog-first': async (ctx) => {
    // A dialog over the composer before the composer wait found it: today's refusal (S14); the
    // mark stays, so B waits for the row.
    newPane(ctx, ctx.session, 'dialog-first', 'none');
    await start(ctx);
    await send(ctx, 'A');
    await atAnchor(STORIES['dialog-first'].secondAt ?? 0);
    await send(ctx, 'B');
  },
  'relaunch-under-lock': async (ctx) => {
    // A settles on launch 1 and queues for the lock. The writer holding it kills the pane and
    // launches it again (launch 2) inside its turn; A's readiness then says yes on the new pane,
    // and must not take launch 2's mark (S3), so B still waits.
    newPane(ctx, ctx.session, 'relaunch-under-lock', 'none');
    await start(ctx);
    const story = STORIES['relaunch-under-lock'];
    const holder = (async () => {
      await atAnchor(story.holdFrom ?? 0);
      await withInstanceInputLock(ctx.session, async () => {
        await atAnchor(story.killAt ?? 0);
        await kill(ctx);
        await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE).catch(() => undefined);
        await atAnchor(story.holdUntil ?? 0);
      });
    })();
    await send(ctx, 'A');
    await atAnchor(story.secondAt ?? 0);
    await send(ctx, 'B');
    await holder;
  },
  'variant-swap': async (ctx) => {
    newPane(ctx, ctx.session, 'variant-swap', 'none');
    await startAndSend(ctx);
  },
  'unreadable-then-next': async (ctx) => {
    // The S8 path ends the mark (S3): the next send, once the row is readable, does not wait.
    newPane(ctx, ctx.session, 'unreadable-then-next', 'none');
    await start(ctx);
    await send(ctx, 'A');
    await atAnchor(STORIES['unreadable-then-next'].secondAt ?? 0);
    await send(ctx, 'B');
  },
  'not-ready-then-next': async (ctx) => {
    // The readiness said no under the lock (prompt-not-ready): the mark stays (S3), B waits.
    newPane(ctx, ctx.session, 'not-ready-then-next', 'none');
    await start(ctx);
    await send(ctx, 'A');
    await atAnchor(STORIES['not-ready-then-next'].secondAt ?? 0);
    await send(ctx, 'B');
  },
  'outer-slow-relaunch': async (ctx) => {
    newPane(ctx, ctx.session, 'outer-slow-relaunch', 'exited');
    const story = STORIES['outer-slow-relaunch'];
    // A writer queued right behind the outer caller: its answer is the lock's wait limit.
    const behind = (async () => {
      await sleep(story.secondAt ?? 0);
      const error = await withInstanceInputLock(ctx.session, async () => undefined).then(
        () => null,
        (e: unknown) => e
      );
      ctx.results.push({ send: 'behind', outcome: error === null ? 'sent' : { state: 'error', reason: (error as Error).name }, at: since() });
    })();
    await send(ctx, 'A');
    await behind;
  },
};

async function setupDb(wt: string): Promise<void> {
  db?.close();
  db = new Database(':memory:');
  runMigrations(db);
  const instance = (await import('@/lib/db/db-instance')) as unknown as { setTestDb: (d: unknown) => void };
  instance.setTestDb(db);
  upsertWorktree(db, { id: wt, name: wt, path: h.wt, repositoryPath: h.wt, repositoryName: 'repo', cliToolId: 'opencode-v2' } as Worktree);
  upsertWorktree(db, { id: `${wt}-from`, name: `${wt}-from`, path: `${h.wt}-from`, repositoryPath: h.wt, repositoryName: 'repo', cliToolId: 'claude' } as Worktree);
  db.prepare(
    `INSERT INTO agent_instances (worktree_id, instance_id, cli_tool_id, alias, sort_order, created_at) VALUES (?, ?, ?, '', 0, ?)`
  ).run(wt, INSTANCE, 'opencode-v2', Date.now());
}

async function run(row: Record<string, unknown>): Promise<Observation> {
  const caller = row.caller as Caller;
  const story = row.story as StoryId;
  const wt = `wt4775r${++rowNo}`;
  const tool = new OpenCodeV2Tool();
  const ctx: RowCtx = {
    wt,
    caller,
    story,
    tool,
    session: tool.getSessionName(wt, INSTANCE),
    results: [],
    startReturnedAt: null,
    http: undefined,
    relay: undefined,
  };
  if (caller === 'route' || caller === 'terminal') await setupDb(wt);
  rowStart = Date.now();
  await drive(SCRIPTS[story](ctx));
  const observation: Observation = {
    keys: [...keys],
    captures,
    startReturnedAt: ctx.startReturnedAt,
    readiness: h.senderCalls.map((c) => c.readiness),
    results: ctx.results,
    warns: h.logs.filter((l) => l.level === 'warn' && WARNS.has(l.action)).map((l) => l.action),
  };
  if (ctx.http !== undefined) observation.http = ctx.http;
  if (ctx.relay !== undefined) observation.relay = ctx.relay;
  return observation;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(1_000_000_000);
  resetWorld();
  resetInstanceInputLocks();
  resetSessionLaunchFlightsForTest();
  clearSendAttempts();
  panes.clear();
  keys.length = 0;
  captures = 0;
  anchor = null;
  failKey = null;
  h.logs.length = 0;
  h.senderCalls.length = 0;
  h.captureDelayMs = 0;
  h.attachFails = false;
  h.reserveFails = false;
  installWorld(world);
});

afterEach(() => {
  vi.useRealTimers();
  db?.close();
  db = null;
});

const CALIBRATE = process.env.OCV2_4775_CALIBRATE === '1';

if (CALIBRATE) {
  describe('calibrate', () => {
    for (const caller of CALLERS) {
      for (const story of STORY_IDS) {
        if (excludedPair({ caller, story })) continue;
        it(`${caller} ${story}`, async () => {
          const obs = await run({ caller, story });
          process.stdout.write(`CAL ${caller} ${story} ${JSON.stringify(obs)}\n`);
        });
      }
    }
  });
} else {
  defineTableTest<Observation>({
    name: 'Issue #4775: the first send to a pane this process launched waits for the model row (caller × story)',
    axes: {
      caller: { values: CALLERS, neutral: 'direct' },
      story: { values: STORY_IDS, neutral: 'reuse' },
    },
    exclude: [{ when: (row) => excludedPair(row as { caller: Caller; story: StoryId }), reason: 'see excludedPair in the oracle' }],
    oracle: expectedObservation,
    run,
  });
}
