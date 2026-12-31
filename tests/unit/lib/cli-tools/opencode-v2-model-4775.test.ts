/**
 * Issue #4775 (PR2): `send --instance <opencode-v2> --model <providerID/modelID#variant>` picks the
 * model of a NEW launch of a stopped instance: the launch waits for `GET /api/model` to list the
 * model, creates the conversation with `POST /api/session` once, and opens the TUI with
 * `--session <the server's ID>` only when the server answered that model; every send to that pane
 * checks `GET /api/session/{id}` and the composer's model row right before its first key, and reads
 * the model again after the body.
 *
 * Two tables (`defineTableTest`; oracle `./opencode-v2-model-4775.oracle`, which imports nothing from
 * `src/` and states every expectation from the spec's items A1〜A18, B1〜B11, V1〜V6):
 *
 *  - launch: caller × story. The callers are the driver called directly (`OpenCodeV2Tool.startSession`
 *    with the model, then `sendMessage` — the shape the relay and the timers reach through
 *    `sendUserMessage` in `send-user-message.ts`), the real `POST /api/worktrees/[id]/send` handler
 *    (`send-user-message.ts` → `cliTool.sendMessage(`), and the real terminal route
 *    (`src/app/api/worktrees/[id]/terminal/route.ts` → `cliTool.sendMessage(`).
 *  - validation: agent × value, through the CLI's `validateSendModel` (`send-validation.ts`), the
 *    server's `validateSendModel` (`send-request.ts`) and `defersAutoYes` (`send-action-support.ts`).
 *
 * Real from the driver down: `OpenCodeV2Tool`, the real sender and its input lock, the real tmux
 * module. Fake: the process boundary (`tests/unit/guards/send-fence-process`), a fake TUI and a fake
 * `launch.sh` clocked by vitest's fake timers (the wrapper reads the session file every 100 ms and
 * opens the TUI with the ID it found, or exits on anything else), a fake OpenCode V2 server behind
 * `fetch` (its answers copied from the real machine: `tests/fixtures/opencode-v2-model-4775/`), the
 * server runtime, the executable lookup and the launch line's text. Route rows use a migrated
 * `:memory:` database inside vitest. No real opencode, no tmux, no server, no file outside `os.tmpdir()`.
 *
 * Red before the fix: every row with a model (the start ignored it and opened the TUI with no
 * session; the route and the CLI refused opencode-v2's `--model`). Green before and after: the
 * rows without a model. B3-16 (2nd): `create.json` is now the real `POST /api/session` answer,
 * `{data: Session.Info}`, passed through whole; red before reading `data`: every row whose launch
 * opens the TUI (model-ok and the rest), the unwrapped negatives green before and after.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  AGENTS,
  CALLERS,
  NAME_ROW,
  PLAIN_SERIES,
  LIST_POLL_MIN_MS,
  MODEL_OTHER,
  STALE_SESSION_ID,
  STORIES,
  STORY_IDS,
  VALUES,
  VALUE_IDS,
  excludedKillRelaunch,
  excludedLaunchPair,
  expectedLaunch,
  expectedValidation,
  type Agent,
  type Caller,
  type GetAnswer,
  type LaunchObservation,
  type Outcome,
  type Screen,
  type Series,
  type StoryId,
  type ValidationObservation,
  type ValueId,
} from './opencode-v2-model-4775.oracle';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocv2-model-4775-'));
  const home = path.join(root, 'home');
  const wt = path.join(root, 'wt');
  const state = path.join(root, 'state');
  fs.mkdirSync(home);
  fs.mkdirSync(wt);
  fs.mkdirSync(state);
  const saved = { HOME: process.env.HOME };
  process.env.HOME = home;
  return {
    root, wt, state, saved,
    port: 4321 as number | null,
    /** A reserved port whose line still fell back to standalone (A5b). */
    degraded: false,
    /** Building the launch line throws (A17b). */
    lineFails: false,
    /** How many password reads succeed (null: all), and how many were made. */
    passwordReads: null as number | null,
    reads: 0,
    /** The instance's server no longer answers (B11), until the next launch line starts one. */
    serverDown: false,
    /** Run once when the launch attaches the event stream: after its composer, before the first key (B11). */
    onAttach: null as null | (() => void),
  };
});

vi.mock('child_process', async () => (await import('../../guards/send-fence-process')).fakeChildProcess());

vi.mock('@/lib/logger', () => {
  const make = () => {
    const noop = () => undefined;
    const l = { debug: noop, info: noop, warn: noop, error: noop, withContext: () => l };
    return l;
  };
  return { createLogger: () => make(), generateRequestId: () => 'req-4775-pr2' };
});

vi.mock('@/lib/hooks/sources/opencode-v2/runtime', () => ({
  opencodeV2Target: (worktreeId: string, instanceId?: string) => ({ worktreeId, cliToolId: 'opencode-v2', instanceId }),
  reserveOpencodeV2Server: vi.fn(async () => h.port),
  attachOpencodeV2EventStream: vi.fn(async () => {
    const hook = h.onAttach;
    h.onAttach = null;
    hook?.();
    return true;
  }),
  resumeOpencodeV2EventStream: vi.fn(async () => true),
  releaseOpencodeV2Server: vi.fn(async () => undefined),
}));
vi.mock('@/lib/hooks/sources/opencode-v2/ports', () => ({ getAssignedOpencodeV2Port: vi.fn(() => h.port) }));
vi.mock('@/lib/hooks/sources/opencode-v2/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/opencode-v2/secrets')>()),
  readOpencodeV2Password: vi.fn(() => {
    const n = h.reads++;
    return h.passwordReads === null || n < h.passwordReads ? 'pw-4775' : null;
  }),
  getOpencodeV2PasswordFilePath: vi.fn((target: { instanceId?: string }) => `${h.state}/${target.instanceId ?? 'opencode-v2'}.password`),
}));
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
  // The wrapper's line when a port is assigned (as `prepareOpencodeV2Launch` builds it), else standalone.
  buildAgentLaunchCommandLine: vi.fn(() => {
    if (h.lineFails) throw new Error('the launch line could not be built');
    return h.port !== null && !h.degraded
      ? `OCV2-LAUNCH-4775 --port ${h.port} --password-file '/fake/pw' --directory '/fake/wt'`
      : 'OCV2-LAUNCH-4775 --standalone /fake/wt';
  }),
}));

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
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { forgetSessionLaunch, isSessionLaunchInFlight, resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { runWithSendTicket } from '@/lib/session/terminal-fence';
import { classifySendFailure, clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import type { Worktree } from '@/types/models';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { SendOptions } from '@/cli/types';
import { POST as sendRoutePost } from '@/app/api/worktrees/[id]/send/route';
import { POST as terminalRoutePost } from '@/app/api/worktrees/[id]/terminal/route';
import { validateSendModel as serverValidateSendModel } from '@/app/api/worktrees/[id]/send/send-request';
import { refuseModelOnRunningSession } from '@/app/api/worktrees/[id]/send/send-session-start';
import { validateSendModel as cliValidateSendModel } from '@/cli/commands/send-validation';
import { defersAutoYes } from '@/cli/commands/send-action-support';

afterAll(() => {
  process.env.HOME = h.saved.HOME;
  rmSync(h.root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// The real machine's answers (s19/l3/realsend-4775, OpenCode v2.4.4; the worktree path replaced)
// ---------------------------------------------------------------------------

const FIXTURES = resolve(__dirname, '../../../fixtures/opencode-v2-model-4775');
interface Fixtures {
  /** POST /api/session as the real server answers it: `{data: Session.Info}` (B3-16 2nd). */
  create: { status: number; body: { data: Record<string, unknown> } };
  session: { body: { data: Record<string, unknown> } };
  models: { body: { data: Array<Record<string, unknown>> } };
  /** A9b: the real answer's shape, `variants` as `{id, settings}` objects (B3-16). */
  modelObjects: { body: { data: Array<Record<string, unknown>> } };
}
let fixtures: Fixtures | null = null;
function fx(): Fixtures {
  if (fixtures === null) {
    const read = (name: string): unknown => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8').split('<WORKTREE>').join(h.wt));
    fixtures = {
      create: read('create.json') as Fixtures['create'],
      session: read('session-before.json') as Fixtures['session'],
      models: read('models.json') as Fixtures['models'],
      modelObjects: read('models-variant-objects.json') as Fixtures['modelObjects'],
    };
  }
  return fixtures;
}

// ---------------------------------------------------------------------------
// The fake server, the fake wrapper and the fake TUI
// ---------------------------------------------------------------------------

const INSTANCE = 'ocv2-m';
const BORDER80 = `╹${'▀'.repeat(74)}`;
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface PaneSim {
  session: string;
  /** When the TUI started (fake time), or null while there is none. */
  tuiAt: number | null;
  series: Series;
  /** The wrapper waiting for its session file. */
  awaiting: { file: string; since: number } | null;
  /** When the TUI exits by itself (B10), ending the wrapper and its server; null: it does not. */
  exitAt: number | null;
}

interface RowState {
  story: StoryId;
  lineAt: number | null;
  posts: LaunchObservation['posts'];
  gets: number;
  lines: boolean[];
  tuis: Array<string | null>;
  handoffs: string[];
  /** When each `GET /api/model` came in (fake time). */
  listCalls: number[];
  keys: string[];
}

const panes = new Map<string, PaneSim>();
let row: RowState | null = null;
let rowStart = 0;

/** The wrapper ends with its TUI: the pane is back at its shell and the server stops (launch.sh's EXIT trap). */
function endWrapper(sim: PaneSim): void {
  sim.exitAt = null;
  sim.tuiAt = null;
  sim.awaiting = null;
  h.serverDown = true;
  const pane = world.panes.get(sim.session);
  if (pane) pane.tool = 'shell';
}

function applyExit(sim: PaneSim): void {
  if (sim.exitAt !== null && Date.now() >= sim.exitAt) endWrapper(sim);
}

function screenOf(sim: PaneSim): Screen | 'shell' | 'wrapper' {
  applyExit(sim);
  if (sim.awaiting !== null) return 'wrapper';
  if (sim.tuiAt === null) return 'shell';
  const t = Date.now() - sim.tuiAt;
  let current: Screen = { kind: 'none' };
  for (const [from, screen] of sim.series) if (t >= from) current = screen;
  return current;
}

function homeFrame(screen: Screen, composer: string): string {
  const rows = new Array<string>(200).fill('');
  rows[0] = '   セッション    New session + New session';
  rows[97] = '                    █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█';
  if (screen.kind === 'none') return rows.join('\n');
  const top = 102;
  rows[top - 1] = '   ┃';
  rows[top] = composer ? `   ┃  ${composer}` : '   ┃  Ask anything… "Fix broken tests"';
  rows[top + 1] = '   ┃';
  rows[top + 2] = screen.kind === 'row' ? `   ┃  ${screen.row}` : '   ┃';
  rows[top + 3] = `   ${BORDER80}`;
  rows[top + 4] = '   …/github_kewton/commandmate-issue-4740    shift+tab agents  ctrl+p commands';
  rows[198] = '                                                                         2.4.4';
  return rows.join('\n');
}

/** The fake wrapper: reads its session file, opens the TUI with a session ID, exits on anything else. */
function pollWrapper(sim: PaneSim): void {
  if (sim.awaiting === null || row === null) return;
  const { file, since } = sim.awaiting;
  if (existsSync(file)) {
    const content = readFileSync(file, 'utf8').trim();
    unlinkSync(file);
    sim.awaiting = null;
    row.handoffs.push(content);
    if (/^ses[A-Za-z0-9_]+$/.test(content)) {
      row.tuis.push(content);
      sim.tuiAt = Date.now();
      sim.series = STORIES[row.story].tui;
      // B10: the (first) model TUI exits before its first row.
      if (STORIES[row.story].drop === 'tui' && row.tuis.length === 1) sim.exitAt = Date.now() + 200;
      const pane = world.panes.get(sim.session);
      if (pane) pane.tool = 'opencode';
    }
    return;
  }
  if (Date.now() - since >= 30000) sim.awaiting = null;
}

function frameOf(sim: PaneSim): string {
  pollWrapper(sim);
  const screen = screenOf(sim);
  const composer = world.panes.get(sim.session)?.composer ?? '';
  if (screen === 'wrapper') return new Array<string>(200).fill('').join('\n');
  if (screen === 'shell') return `user@host wt % ${composer}`;
  return homeFrame(screen, composer);
}

function installWorld(): void {
  world.path = h.wt;
  world.frame = (s) => {
    const sim = panes.get(s);
    return sim ? frameOf(sim) : null;
  };
  world.display = (s, format) =>
    format.replace(/#\{(\w+)\}/g, (_m, key: string) => {
      const sim = s === null ? undefined : panes.get(s);
      if (sim) {
        pollWrapper(sim);
        applyExit(sim);
      }
      if (key === 'pid') return '4242';
      // A name with no session: tmux leaves its columns empty (Issue #5027).
      if (format.includes('#{session_id}') && (s === null || !world.panes.has(s))) return '';
      if (key === 'session_id') return '$1';
      if (key === 'session_path' || key === 'pane_current_path') return h.wt;
      if (key === 'pane_current_command') return sim && sim.tuiAt !== null ? 'node' : sim?.awaiting ? 'bash' : 'zsh';
      if (key === 'pane_pid') return '4242';
      if (key === 'window_width') return '80';
      if (key === 'window_height') return '200';
      if (key === 'pane_dead') return '0';
      return '';
    });
  world.onCall = (o: Out) => {
    const sim = o.session === null ? undefined : panes.get(o.session);
    if (!sim || row === null || o.cls !== 'change') return;
    if (o.line.startsWith('new-session') || o.line.startsWith('kill-session')) {
      sim.tuiAt = null;
      sim.awaiting = null;
      sim.exitAt = null;
      return;
    }
    if (!o.line.startsWith('send-keys')) return;
    if (o.line.includes('OCV2-LAUNCH-4775')) {
      // The line's wrapper starts a server of its own.
      h.serverDown = false;
      const file = /--session-file\s+'?([^'\s]+)'?/.exec(o.line)?.[1] ?? null;
      row.lines.push(file !== null);
      row.lineAt = Date.now();
      if (file !== null) {
        sim.awaiting = { file, since: Date.now() };
        pollWrapper(sim);
      } else {
        row.tuis.push(null);
        sim.tuiAt = Date.now();
        sim.series = PLAIN_SERIES;
        // B9c: the first plain TUI exits before its composer.
        const story = STORIES[row.story];
        if (story.model === null && story.drop === 'tui' && row.lines.filter((l) => !l).length === 1) sim.exitAt = Date.now() + 200;
      }
      return;
    }
    const argv = o.line.split(' ');
    const rest = argv.slice(argv.indexOf('-t') + 2);
    const literal = rest[0] === '-l';
    row.keys.push(literal ? `text:${rest.slice(rest[1] === '--' ? 2 : 1).join(' ')}` : rest.join(' '));
  };
}

const getAt = (gets: readonly GetAnswer[], i: number): GetAnswer => gets[Math.min(i, gets.length - 1)];

/** The fake OpenCode V2 server (only what the launch and the checks call). */
async function fakeServer(url: string, init?: RequestInit): Promise<Response> {
  for (const sim of panes.values()) pollWrapper(sim);
  const { pathname } = new URL(url);
  const method = (init?.method ?? 'GET').toUpperCase();
  if (row !== null && pathname === '/api/model') row.listCalls.push(Date.now());
  await delay(20);
  if (row === null || h.serverDown) throw new TypeError('fetch failed');
  const story = STORIES[row.story];
  // The server answers from 300 ms after the launch line.
  if (row.lineAt === null || Date.now() - row.lineAt < 300) throw new TypeError('fetch failed');
  if (pathname === '/api/model' && method === 'GET') {
    const listed = story.listAt !== null && Date.now() - row.lineAt >= story.listAt;
    if (story.listing.startsWith('variant-')) {
      // A9b: the real answer's shape; the negatives replace only the requested entry's `variants`.
      const [objectFiller, objectTarget] = fx().modelObjects.body.data;
      const objectVariants: Record<string, unknown> = {
        'variant-objects': objectTarget.variants as unknown[],
        'variant-objects-other-id': [
          { id: 'low', settings: { reasoningEffort: 'low' } },
          { id: 'high', settings: { reasoningEffort: 'high' } },
        ],
        'variant-object-no-id': [{ settings: { reasoningEffort: 'max' } }],
        'variant-object-id-not-string': [{ id: ['max'], settings: { reasoningEffort: 'max' } }],
        'variant-number': [0, 1, 2],
        'variant-null': [null],
        'variant-objects-empty': [],
        // not an array: an id → settings map
        'variant-objects-map': { max: { id: 'max', settings: { reasoningEffort: 'max' } } },
        // one element naming the variant beside elements that name none
        'variant-objects-mixed': [null, { settings: { reasoningEffort: 'low' } }, { id: 'max', settings: { reasoningEffort: 'max' } }],
      };
      const objectShown = { ...objectTarget, variants: objectVariants[story.listing] };
      return json(200, { location: {}, data: listed ? [objectFiller, objectShown] : [objectFiller] });
    }
    const [filler, target] = fx().models.body.data;
    const variants = story.listedVariant ? target.variants : ['low', 'high'];
    const shown: Record<string, unknown> =
      story.listing === 'other-provider'
        ? { ...target, providerID: 'openrouter', variants }
        : story.listing === 'other-id'
          ? { ...target, id: 'deepseek-v4.1-pro', modelID: 'deepseek-v4.1-pro', variants }
          : story.listing === 'no-variants'
            ? Object.fromEntries(Object.entries(target).filter(([k]) => k !== 'variants'))
            : { ...target, variants };
    return json(200, { location: {}, data: listed ? [filler, shown] : [filler] });
  }
  if (pathname === '/api/session' && method === 'POST') {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: unknown; location?: { directory?: unknown } };
    const directory = body.location?.directory;
    const headers = new Headers(init?.headers);
    row.posts.push({ model: body.model, directory: directory === h.wt ? 'WORKTREE' : directory, type: headers.get('content-type') });
    // The real answer's body, passed through whole; the negatives change only what is inside `data`
    // (or the envelope itself: unwrapped / data-null / data-array).
    const { status: realStatus, body: real } = fx().create;
    const created = real.data as { id: string; model: Record<string, unknown> };
    const wrap = (data: unknown): Record<string, unknown> => ({ ...real, data });
    if (story.post === 'fail-after-relaunch') {
      if (row.posts.length > 1) return json(realStatus, real);
      // A7b: the killed launch's POST answers after the next launch's line, and before that launch's
      // wrapper could have been handed anything (it lists the model from 900 ms after its line).
      const current = row;
      for (let i = 0; current.lines.length < 2 && i < 1200; i++) await delay(50);
      await delay(100);
      return json(500, { error: 'internal' });
    }
    switch (story.post) {
      case 'match':
        return json(realStatus, real);
      case 'mismatch':
        return json(200, wrap({ ...created, model: { ...created.model, variant: 'high' } }));
      case 'fail':
        return json(500, { error: 'internal' });
      case 'net':
        throw new TypeError('fetch failed');
      case 'bad-id':
        return json(200, wrap({ ...created, id: 'xyz-1; rm -rf' }));
      case 'extra-key':
        return json(200, wrap({ ...created, model: { ...created.model, name: 'DeepSeek V4.1 Flash' } }));
      case 'model-missing':
        return json(200, wrap(Object.fromEntries(Object.entries(created).filter(([k]) => k !== 'model'))));
      case 'model-null':
        return json(200, wrap({ ...created, model: null }));
      case 'other-id':
        return json(200, wrap({ ...created, model: { ...created.model, id: 'deepseek-v4.1-pro' } }));
      case 'other-provider':
        return json(200, wrap({ ...created, model: { ...created.model, providerID: 'openrouter' } }));
      case 'id-array':
        return json(200, wrap({ ...created, id: [created.id] }));
      case 'unwrapped':
        // The earlier fixture's shape: the session at the top level, no envelope.
        return json(200, created);
      case 'unwrapped-beside-bad-data':
        // A good session at the top level beside a `data` that is not one: the top level is not read.
        return json(200, { ...created, data: { ...created, id: 'xyz-1; rm -rf' } });
      case 'data-null':
        return json(200, wrap(null));
      case 'data-array':
        return json(200, wrap([created]));
      case 'data-id-missing':
        return json(200, wrap(Object.fromEntries(Object.entries(created).filter(([k]) => k !== 'id'))));
    }
  }
  const sessionPath = /^\/api\/session\/([^/]+)$/.exec(pathname);
  if (sessionPath && method === 'GET') {
    const answer = getAt(story.gets, row.gets++);
    const data = fx().session.body.data as { id: string; model: Record<string, unknown> };
    if (answer === 'fail' || sessionPath[1] !== data.id) return json(500, { error: 'internal' });
    if (answer === 'mismatch') {
      return json(200, { data: { ...data, model: { id: 'gemini-4-hydrogen', providerID: 'github-copilot', variant: 'high' } } });
    }
    if (answer === 'other-id') return json(200, { data: { ...data, id: 'ses_other000000000000000000000' } });
    if (answer === 'match-500') return json(500, { data });
    return json(200, { data });
  }
  if (pathname === '/openapi.json') throw new TypeError('fetch failed');
  return json(404, { error: 'not found' });
}

// ---------------------------------------------------------------------------
// Driving the fake clock
// ---------------------------------------------------------------------------

async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true)
  );
  for (let i = 0; !done && i < 4000; i++) await vi.advanceTimersByTimeAsync(100);
  if (!done) throw new Error('drive: the row did not settle within 400 s of fake time');
  return p;
}

// ---------------------------------------------------------------------------
// One launch row
// ---------------------------------------------------------------------------

let rowNo = 0;
let db: Database.Database | null = null;

interface RowCtx {
  wt: string;
  caller: Caller;
  tool: OpenCodeV2Tool;
  session: string;
  start: Outcome | null;
  results: LaunchObservation['results'];
  http: LaunchObservation['http'];
}

function outcomeOf(error: unknown, success: Outcome): Outcome {
  if (error === null) return success;
  const { state, reason } = classifySendFailure(error);
  return { state, reason };
}

async function directSend(ctx: RowCtx, name: string): Promise<void> {
  const error = await ctx.tool.sendMessage(ctx.wt, `body-${name}`, INSTANCE).then(
    () => null,
    (e: unknown) => e
  );
  ctx.results.push({ send: name, outcome: outcomeOf(error, 'sent') });
}

async function start(ctx: RowCtx, model: string | null): Promise<boolean> {
  const error = await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, model ?? undefined).then(
    () => null,
    (e: unknown) => e
  );
  if (ctx.start === null && model !== undefined) ctx.start = outcomeOf(error, 'ok');
  return error === null;
}

async function routeSend(ctx: RowCtx, model: string | null): Promise<void> {
  const request = new Request(`http://localhost:3000/api/worktrees/${ctx.wt}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'body-A', cliToolId: 'opencode-v2', instanceId: INSTANCE, ...(model !== null ? { model } : {}) }),
  });
  const response = (await sendRoutePost(request as unknown as NextRequest, { params: Promise.resolve({ id: ctx.wt }) })) as Response;
  const body = (await response.json()) as Record<string, unknown>;
  const error = typeof body.error === 'string' ? body.error : null;
  ctx.http = {
    status: response.status,
    code: typeof body.code === 'string' ? body.code : null,
    sendOutcome: typeof body.sendOutcome === 'string' ? body.sendOutcome : null,
    sendState: error === null ? null : /\[send state: ([a-z-]+ \([a-z0-9-]+\))/.exec(error)?.[1] ?? null,
    recorded: null,
  };
  if (response.status === 500) {
    const last = getLastSendAttempt({ worktreeId: ctx.wt, cliToolId: 'opencode-v2', instanceId: INSTANCE });
    ctx.http.recorded = last === null ? null : `${last.state} (${last.reason})`;
  }
}

async function terminalSend(ctx: RowCtx): Promise<void> {
  const request = new Request(`http://localhost:3000/api/worktrees/${ctx.wt}/terminal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cliToolId: 'opencode-v2', command: 'body-A', instanceId: INSTANCE }),
  });
  const response = (await terminalRoutePost(request as unknown as NextRequest, { params: Promise.resolve({ id: ctx.wt }) })) as Response;
  const body = (await response.json()) as Record<string, unknown>;
  ctx.http = {
    status: response.status,
    code: typeof body.code === 'string' ? body.code : null,
    sendOutcome: null,
    sendState: typeof body.error === 'string' ? body.error : null,
    recorded: null,
  };
}

/**
 * One request, as the send fence tells requests apart (B9e): `fn` runs under a ticket of its own, the way
 * `POST /send`, the terminal route, a timer and a relay delivery each open one.
 */
function asRequest<T>(ctx: RowCtx, kind: 'resolved' | 'timer', fn: () => Promise<T>): Promise<T> {
  return runWithSendTicket(
    {
      target: { worktreeId: ctx.wt, instanceId: INSTANCE, cliToolId: 'opencode-v2' },
      resolvedBy: null,
      kind,
      confirm: () => null,
      names: [ctx.session],
    },
    fn
  );
}

/**
 * B9d: a later send without --model, through the row's caller (the route: `POST /send` with no model; the
 * terminal route; else the driver). The first send's `http` is kept.
 */
async function plainSend(ctx: RowCtx, name: string): Promise<void> {
  await viaSend(ctx, ctx.caller, name);
}

/** B9e: a plain send of another request, through `via` (a timer's and a relay's own ticket around the driver). */
async function viaSend(ctx: RowCtx, via: Caller | 'timer' | 'relay', name: string): Promise<void> {
  if (via === 'timer' || via === 'relay') {
    await asRequest(ctx, via === 'timer' ? 'timer' : 'resolved', () => directSend(ctx, name));
    return;
  }
  if (via === 'direct') {
    await directSend(ctx, name);
    return;
  }
  const route = via === 'route';
  const request = new Request(`http://localhost:3000/api/worktrees/${ctx.wt}/${route ? 'send' : 'terminal'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      route
        ? { content: `body-${name}`, cliToolId: 'opencode-v2', instanceId: INSTANCE }
        : { cliToolId: 'opencode-v2', command: `body-${name}`, instanceId: INSTANCE }
    ),
  });
  const params = { params: Promise.resolve({ id: ctx.wt }) };
  const response = (await (route ? sendRoutePost : terminalRoutePost)(request as unknown as NextRequest, params)) as Response;
  const body = (await response.json()) as Record<string, unknown>;
  const ok = response.status === (route ? 201 : 200);
  ctx.results.push({ send: name, outcome: ok ? 'sent' : { state: `http-${response.status}`, reason: String(body.error ?? body.code ?? '') } });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function script(ctx: RowCtx, id: StoryId): Promise<void> {
  const story = STORIES[id];
  const sim: PaneSim = { session: ctx.session, tuiAt: null, series: [], awaiting: null, exitAt: null };
  panes.set(ctx.session, sim);
  h.port = story.port ? 4321 : null;
  h.degraded = story.degraded;
  h.lineFails = story.lineFails;
  h.passwordReads = story.passwordReads;
  h.reads = 0;
  if (story.running) {
    addPane(ctx.session, 'opencode');
    sim.tuiAt = Date.now();
    sim.series = [[0, { kind: 'row', row: NAME_ROW }]];
  }
  if (story.staleFile) {
    const file = `${h.state}/${INSTANCE}.password.session`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${STALE_SESSION_ID}\n`);
  }
  if (story.drop === 'serve') {
    // B11: the server stops after the launch; the TUI stays (the wrapper waits on the TUI only).
    h.onAttach = () => {
      h.serverDown = true;
    };
  } else if (story.drop === 'ctrl-c') {
    // B11: a person's Ctrl-C after the composer showed ends the wrapper, its TUI and its server.
    h.onAttach = () => endWrapper(sim);
  }
  if (story.sequel === 'kill-relaunch') {
    // A7b: launch A, killed while its POST is out (the stop path forgets its flight), then launch B.
    const first = ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined).then(
      () => null,
      (e: unknown) => e
    );
    for (let i = 0; row !== null && row.posts.length === 0 && i < 600; i++) await delay(100);
    await ctx.tool.killSession(ctx.wt, INSTANCE).catch(() => undefined);
    forgetSessionLaunch(ctx.session);
    const second = await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined).then(
      () => null,
      (e: unknown) => e
    );
    ctx.start = outcomeOf(await first, 'ok');
    if (second === null) await directSend(ctx, 'B');
    return;
  }
  if (story.window !== 'none') {
    // B9e: the request starts with the model; plain B (another request, through `story.window`) joins after the
    // ID was handed (the record is there); the request's own send A goes after B.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const own = asRequest(ctx, 'resolved', async () => {
      const ok = await start(ctx, story.model);
      await gate;
      if (ok) await directSend(ctx, 'A');
    });
    for (let i = 0; row !== null && row.handoffs.length === 0 && i < 600; i++) await delay(100);
    const before = ctx.results;
    ctx.results = [];
    await viaSend(ctx, story.window, 'B');
    const windowed = ctx.results;
    ctx.results = before;
    release();
    await own;
    ctx.results.push(...windowed);
    return;
  }
  if (story.sequel === 'kill-during') {
    // B8c: request A's launch and send; a stop; the TUI exits on the stop's /exit; request C launches with the
    // model while the stop still waits; once the stop ends, C's TUI is in a pane of that name and C sends.
    await asRequest(ctx, 'resolved', async () => {
      if (await start(ctx, story.model)) await directSend(ctx, 'A');
    });
    const kill = ctx.tool.killSession(ctx.wt, INSTANCE).catch(() => undefined);
    await delay(200);
    sim.tuiAt = null;
    const pane = world.panes.get(ctx.session);
    if (pane) pane.tool = 'shell';
    await delay(100);
    await asRequest(ctx, 'resolved', async () => {
      const error = await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined).then(
        () => null,
        (e: unknown) => e
      );
      await kill;
      if (error !== null) return;
      addPane(ctx.session, 'opencode');
      sim.tuiAt = Date.now();
      sim.series = [[0, { kind: 'row', row: NAME_ROW }]];
      await directSend(ctx, 'C');
    });
    return;
  }
  if (story.sequel === 'own-twice') {
    // B9g: one request: the launch, its own send, the TUI exits, then a second send of the same request.
    await asRequest(ctx, 'resolved', async () => {
      if (!(await start(ctx, story.model))) return;
      await directSend(ctx, 'A');
      sim.tuiAt = null;
      const pane = world.panes.get(ctx.session);
      if (pane) pane.tool = 'shell';
      await directSend(ctx, 'B');
    });
    return;
  }
  if (story.sequel === 'kill-plain-own') {
    // B8b: request A launches and waits before its send; a stop; plain request B starts and sends; then A sends.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const startedA = new Promise<void>((resolve) => (started = resolve));
    const own = asRequest(ctx, 'resolved', async () => {
      const ok = await start(ctx, story.model);
      started();
      await gate;
      if (ok) await directSend(ctx, 'A');
    });
    await startedA;
    await ctx.tool.killSession(ctx.wt, INSTANCE).catch(() => undefined);
    const before = ctx.results;
    ctx.results = [];
    await asRequest(ctx, 'resolved', async () => {
      const error = await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE).then(
        () => null,
        (e: unknown) => e
      );
      if (error === null) await directSend(ctx, 'B');
    });
    const plain = ctx.results;
    ctx.results = before;
    release();
    await own;
    ctx.results.push(...plain);
    return;
  }
  if (story.sequel === 'join-after-set') {
    // B9h: request A launches with the model; request B (same model) joins once A's TUI was given the ID (the wait
    // is there) and before the launch ends; the launch drops after its composer; A sends, then B.
    const gates = { A: deferred(), B: deferred() };
    const started = { A: deferred(), B: deferred() };
    const a = asRequest(ctx, 'resolved', async () => {
      const ok = await start(ctx, story.model);
      started.A.resolve();
      await gates.A.promise;
      if (ok) await directSend(ctx, 'A');
    });
    for (let i = 0; row !== null && row.tuis.length === 0 && i < 600; i++) await delay(100);
    if (!isSessionLaunchInFlight(ctx.session)) throw new Error('join-after-set: the launch ended before B joined');
    const b = asRequest(ctx, 'resolved', async () => {
      await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined).catch(() => undefined);
      started.B.resolve();
      await gates.B.promise;
      await directSend(ctx, 'B');
    });
    await started.A.promise;
    await started.B.promise;
    gates.A.resolve();
    await a;
    gates.B.resolve();
    await b;
    return;
  }
  if (story.sequel === 'late-model') {
    // B9i: request A launches with the model and waits before its send; after the launch ended, request C asks for
    // the same model (refused on the running TUI); the TUI exits; C sends (its own ticket), then A.
    const gate = deferred();
    const started = deferred();
    const a = asRequest(ctx, 'resolved', async () => {
      const ok = await start(ctx, story.model);
      started.resolve();
      await gate.promise;
      if (ok) await directSend(ctx, 'A');
    });
    await started.promise;
    if (isSessionLaunchInFlight(ctx.session)) throw new Error('late-model: the launch is still in flight');
    await asRequest(ctx, 'resolved', async () => {
      await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined).catch(() => undefined);
      sim.tuiAt = null;
      const pane = world.panes.get(ctx.session);
      if (pane) pane.tool = 'shell';
      await directSend(ctx, 'C');
    });
    gate.resolve();
    await a;
    return;
  }
  if (story.sequel === 'join-own-a' || story.sequel === 'join-own-b' || story.sequel === 'join-plain' || story.sequel === 'join-other') {
    // B9h: request A launches with the model; request B joins after the launch line (same model, plain, or another
    // model); the launch drops after its composer; the two sends go in the row's order.
    const joinModel = story.sequel === 'join-plain' ? undefined : story.sequel === 'join-other' ? MODEL_OTHER : story.model ?? undefined;
    const gates = { A: deferred(), B: deferred() };
    const started = { A: deferred(), B: deferred() };
    const a = asRequest(ctx, 'resolved', async () => {
      const ok = await start(ctx, story.model);
      started.A.resolve();
      await gates.A.promise;
      if (ok) await directSend(ctx, 'A');
    });
    for (let i = 0; row !== null && row.lines.length === 0 && i < 600; i++) await delay(100);
    const b = asRequest(ctx, 'resolved', async () => {
      await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, joinModel).catch(() => undefined);
      started.B.resolve();
      await gates.B.promise;
      await directSend(ctx, 'B');
    });
    await started.A.promise;
    await started.B.promise;
    const order: Array<'A' | 'B'> = story.sequel === 'join-own-a' ? ['A', 'B'] : ['B', 'A'];
    for (const who of order) {
      gates[who].resolve();
      await (who === 'A' ? a : b);
    }
    return;
  }
  if (story.sequel === 'kill-foreign-own') {
    // B8b: one request: the launch, a stop, a TUI another hand brings up, then the request's own send.
    await asRequest(ctx, 'resolved', async () => {
      if (!(await start(ctx, story.model))) return;
      await ctx.tool.killSession(ctx.wt, INSTANCE).catch(() => undefined);
      addPane(ctx.session, 'opencode');
      sim.tuiAt = Date.now();
      sim.series = [[0, { kind: 'row', row: NAME_ROW }]];
      await directSend(ctx, 'B');
    });
    return;
  }
  if (story.sequel === 'kill-late' || story.sequel === 'kill-late-drop') {
    // B10c: request A's launch (its TUI ends before its composer) is killed; request B starts again after
    // 28.5 s, so A's readiness wait runs out (and A is refused) after B's record is there.
    const first = asRequest(ctx, 'resolved', () => ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined)).then(
      () => null,
      (e: unknown) => e
    );
    for (let i = 0; row !== null && row.handoffs.length === 0 && i < 600; i++) await delay(100);
    const lineA = row?.lineAt ?? Date.now();
    await ctx.tool.killSession(ctx.wt, INSTANCE).catch(() => undefined);
    forgetSessionLaunch(ctx.session);
    while (Date.now() - lineA < 28500) await delay(100);
    // kill-late-drop: B's TUI ends at B's attach (A never attaches).
    if (story.sequel === 'kill-late-drop') h.onAttach = () => endWrapper(sim);
    await asRequest(ctx, 'resolved', async () => {
      const error = await ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined).then(
        () => null,
        (e: unknown) => e
      );
      if (error === null) await directSend(ctx, 'B');
    });
    ctx.start = outcomeOf(await first, 'ok');
    return;
  }
  if (story.sequel === 'join-launch') {
    // B7b: send B comes after the launch line, while the launch is still in flight.
    const first = ctx.tool.startSession(ctx.wt, h.wt, INSTANCE, story.model ?? undefined).then(
      () => null,
      (e: unknown) => e
    );
    for (let i = 0; row !== null && row.lines.length === 0 && i < 600; i++) await delay(100);
    const joined = directSend(ctx, 'B');
    ctx.start = outcomeOf(await first, 'ok');
    await joined;
    return;
  }
  // The first send (or start), as the caller makes it.
  let launched: boolean;
  if (ctx.caller === 'route') {
    await routeSend(ctx, story.model);
    launched = ctx.http?.status === 201 || (ctx.http?.status === 500 && ctx.http.code === null);
  } else {
    let ok = false;
    const first = async (): Promise<void> => {
      ok = await start(ctx, story.model);
      if (ok) {
        if (ctx.caller === 'terminal') await terminalSend(ctx);
        else await directSend(ctx, 'A');
      }
    };
    // B9e / B9f: the direct caller's start and send are one request (a ticket), unless the row has none.
    // The terminal caller's start has no request of its own; its send is the terminal route's.
    if (ctx.caller === 'direct' && story.request) await asRequest(ctx, 'resolved', first);
    else await first();
    launched = ok;
  }
  if (story.sequel === 'plain-after') {
    // B10b: the refused launch's pane, then a send without --model.
    await plainSend(ctx, 'B');
    return;
  }
  if (!launched) return;
  if (story.sequel === 'second-send') {
    await directSend(ctx, 'B');
  } else if (story.sequel === 'kill-foreign') {
    await ctx.tool.killSession(ctx.wt, INSTANCE).catch(() => undefined);
    // Another hand brings a TUI up in a pane of that name (no launch line of this process).
    addPane(ctx.session, 'opencode');
    sim.tuiAt = Date.now();
    sim.series = [[0, { kind: 'row', row: NAME_ROW }]];
    await directSend(ctx, 'B');
  } else if (story.sequel === 'exit-plain') {
    // The TUI exits: the pane is back at its shell, and the next send relaunches it (no model).
    sim.tuiAt = null;
    const pane = world.panes.get(ctx.session);
    if (pane) pane.tool = 'shell';
    await plainSend(ctx, 'B');
  }
}

async function setupDb(wt: string): Promise<void> {
  db?.close();
  db = new Database(':memory:');
  runMigrations(db);
  const instance = (await import('@/lib/db/db-instance')) as unknown as { setTestDb: (d: unknown) => void };
  instance.setTestDb(db);
  upsertWorktree(db, { id: wt, name: wt, path: h.wt, repositoryPath: h.wt, repositoryName: 'repo', cliToolId: 'opencode-v2' } as Worktree);
  db.prepare(
    `INSERT INTO agent_instances (worktree_id, instance_id, cli_tool_id, alias, sort_order, created_at) VALUES (?, ?, ?, '', 0, ?)`
  ).run(wt, INSTANCE, 'opencode-v2', Date.now());
}

async function runLaunch(r: Record<string, unknown>): Promise<LaunchObservation> {
  const caller = r.caller as Caller;
  const story = r.story as StoryId;
  const wt = `wt4775m${++rowNo}`;
  const tool = new OpenCodeV2Tool();
  const ctx: RowCtx = { wt, caller, tool, session: tool.getSessionName(wt, INSTANCE), start: null, results: [], http: undefined };
  row = { story, lineAt: null, posts: [], gets: 0, lines: [], tuis: [], handoffs: [], listCalls: [], keys: [] };
  if (caller === 'route' || caller === 'terminal' || STORIES[story].window === 'terminal') await setupDb(wt);
  rowStart = Date.now();
  await drive(script(ctx, story));
  // The wrapper's next poll (every 100 ms): what was handed last is read too.
  for (const sim of panes.values()) pollWrapper(sim);
  const observation: LaunchObservation = {
    lines: row.lines,
    posts: row.posts,
    tuis: row.tuis,
    handoffs: row.handoffs,
    listPolledFast: row.listCalls.some((t, i) => i > 0 && t - row!.listCalls[i - 1] < LIST_POLL_MIN_MS),
    start: caller === 'route' ? null : ctx.start,
    results: ctx.results,
    keys: row.keys,
  };
  if (ctx.http !== undefined) observation.http = ctx.http;
  void rowStart;
  return observation;
}

let wrapperTimer: ReturnType<typeof setInterval> | null = null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(1_000_000_000);
  resetWorld();
  resetInstanceInputLocks();
  resetSessionLaunchFlightsForTest();
  clearSendAttempts();
  panes.clear();
  row = null;
  h.port = 4321;
  h.degraded = false;
  h.lineFails = false;
  h.passwordReads = null;
  h.reads = 0;
  h.serverDown = false;
  h.onAttach = null;
  rmSync(h.state, { recursive: true, force: true });
  mkdirSync(h.state, { recursive: true });
  installWorld();
  vi.stubGlobal('fetch', fakeServer);
  // The real wrapper polls its session file; the fake one is polled every 100 ms of fake time.
  wrapperTimer = setInterval(() => {
    for (const sim of panes.values()) pollWrapper(sim);
  }, 100);
});

afterEach(() => {
  if (wrapperTimer !== null) clearInterval(wrapperTimer);
  wrapperTimer = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  db?.close();
  db = null;
});

defineTableTest<LaunchObservation>({
  name: 'Issue #4775 PR2: --model picks a new OpenCode V2 launch\'s model (caller × story)',
  axes: {
    caller: { values: CALLERS, neutral: 'direct' },
    story: { values: STORY_IDS, neutral: 'plain-stopped' },
  },
  exclude: [
    {
      when: (r) => excludedLaunchPair(r as { caller: Caller; story: StoryId }),
      reason: 'the terminal route does not start sessions; its start is the direct one (excludedLaunchPair)',
    },
    {
      when: (r) => excludedKillRelaunch(r as { caller: Caller; story: StoryId }),
      reason: 'the kill comes between two driver starts, which every caller reaches the same way (excludedKillRelaunch)',
    },
  ],
  oracle: expectedLaunch,
  run: runLaunch,
});

// ---------------------------------------------------------------------------
// The validation table
// ---------------------------------------------------------------------------

async function runValidation(r: Record<string, unknown>): Promise<ValidationObservation> {
  const agent = r.agent as Agent;
  const value = VALUES[r.value as ValueId];
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw Object.assign(new Error('exit'), { exitCode: code });
  }) as never);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let cli: ValidationObservation['cli'] = 'ok';
  try {
    cliValidateSendModel({ model: value } as SendOptions, agent);
  } catch (e) {
    cli = (e as { exitCode?: number }).exitCode ?? -1;
  } finally {
    exit.mockRestore();
    err.mockRestore();
  }
  const response = serverValidateSendModel(value, agent as CLIToolType);
  const server = response === null ? null : { status: response.status, code: ((await response.json()) as { code?: string }).code ?? null };
  const refusal = refuseModelOnRunningSession(value, agent as CLIToolType, true);
  const running = refusal === null ? null : { status: refusal.status, code: ((await refusal.json()) as { code?: string }).code ?? null };
  return { cli, server, defers: defersAutoYes({ model: value } as SendOptions, agent), running };
}

defineTableTest<ValidationObservation>({
  name: 'Issue #4775 PR2: --model validation and Auto-Yes deferral (agent × value)',
  axes: {
    agent: { values: AGENTS, neutral: 'opencode-v2' },
    value: { values: VALUE_IDS, neutral: 'none' },
  },
  oracle: expectedValidation,
  run: runValidation,
});
