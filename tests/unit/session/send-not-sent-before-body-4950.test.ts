/**
 * Issue #4950: a send that failed before the first character of its body, and before a dispatch
 * that may have arrived, is `not_sent` — for every tool and every way it refuses, whatever the
 * refusal says. One that failed later stays `unknown`.
 *
 * Real from the route down: the send service, the nine drivers, the shared sender, the input
 * lock, the fence's ticket, the relay and brief ledgers (an in-memory database with every
 * migration). Fake: the process boundary (`../guards/send-fence-process`) and `fetch`, the
 * screens, the clock, and what the send only notifies. No agent, no tmux server, no CommandMate.
 *
 * @vitest-environment node
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const sandbox = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const nodePath = require('node:path') as typeof import('node:path');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'send-not-sent-4950-'));
  const at = (name: string) => nodePath.join(root, name);
  for (const name of ['home', 'bin', 'wt']) fs.mkdirSync(at(name));
  for (const name of ['claude', 'codex', 'copilot', 'gemini', 'agy', 'opencode', 'opencode2', 'command-code', 'cmd', 'vibe-local']) {
    fs.writeFileSync(nodePath.join(at('bin'), name), '', { mode: 0o755 });
  }
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, CM_ANTIGRAVITY_USAGE: process.env.CM_ANTIGRAVITY_USAGE };
  process.env.HOME = at('home');
  process.env.PATH = `${at('bin')}${nodePath.delimiter}${saved.PATH ?? ''}`;
  // Declared, so antigravity's relay is not refused by the tool policy first.
  process.env.CM_ANTIGRAVITY_USAGE = 'api-key';
  return { root, wt: at('wt'), saved, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
});

// The server's log lines share stderr with what the CLI prints.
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
import { ApiClient } from '@/cli/utils/api-client';
import { postMessage } from '@/cli/commands/message-dispatch';
import * as dbInstance from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { createRepository } from '@/lib/db/db-repository';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { getMemSettings, saveMemSettings } from '@/lib/db/mem-db';
import { createRelay, getRelayPendingPayload, stashRelayPayload } from '@/lib/db/relay-db';
import { listRetainedBoundaries, openBoundary, readInstanceLifetime } from '@/lib/db/session-brief-db';
import { setBriefProviderForTest } from '@/lib/session/brief-provider';
import { resetLiveBriefClaimsForTest, setBriefMemTargetDepsForTest } from '@/lib/session/session-brief';
import { setBoundaryDatabaseForTest } from '@/lib/session/session-boundary';
import { clearSendAttempts, getLastSendAttempt } from '@/lib/session/send-attempt-state';
import { noteDispatchFailed, noteDispatchStart, noteInputStart, resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetFenceForTests } from '@/lib/session/terminal-fence';
import { clearCachedClaudePath } from '@/lib/session/claude-session';
import { resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { pumpRelayDeliveries, resetRelayDeliveryState } from '@/lib/relay/relay-delivery';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { getAssignedOpencodePort } from '@/lib/hooks/sources/opencode/ports';
import { getOpencodeLiveness, getOpencodePrimarySession } from '@/lib/hooks/sources/opencode/subscription';
import type { Worktree } from '@/types/models';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { buildCopilotReadyFrame } from '@tests/fixtures/copilot-folder-trust-1080';
import { buildOpencodeComposerFrame } from '@tests/fixtures/opencode-launch-boot-11821';
import { defineTableTest } from '../../helpers/table-test';
import { addPane, fakeFetch, resetWorld, world, type Out } from '../guards/send-fence-process';
import {
  ABSENT, PHASES, STOPS, TOOLS, WORDINGS, sendOracle, wordingOracle,
  type Phase, type SendResult, type Stop, type Tool,
} from './send-not-sent-before-body-4950.oracle';

registerIsolatedAgentHooksDir('send-not-sent-4950');
vi.setConfig({ testTimeout: 60_000 });

const WT = 'wt-4950';
const OTHER = 'wt-4950-other';
const BODY = 'hello 4950';
const NOW = 1_800_000_000_000;
const ESC = '\u001b';
const SEP = '─'.repeat(40);
const fixture = (...at: string[]): string => readFileSync(path.join(process.cwd(), 'tests/fixtures', ...at), 'utf8');

/** A typed text as a composer draws it: later rows indented under the first. */
const drawn = (text: string): string => text.replace(/\n/g, '\n  ');

/** The idle screen of each tool, with `typed` in the composers that are read back. */
const READY: Record<Tool, (typed: string) => string> = {
  claude: (typed) => ['⏺ ready', SEP, `${ESC}[39m❯ ${drawn(typed)}`, SEP, '  ⏵⏵ auto mode on'].join('\n'),
  codex: (typed) =>
    ['• a reply', '', `${ESC}[1m›${ESC}[0m ${typed ? drawn(typed) : `${ESC}[2mAsk Codex to do anything${ESC}[0m`}`, '', '  gpt-5.6-sol xhigh · /repo'].join('\n'),
  copilot: () => buildCopilotReadyFrame(),
  gemini: () => '> Type your message or @path/to/file',
  antigravity: () => fixture('antigravity-live-2364', 'boot-idle.txt'),
  opencode: () => buildOpencodeComposerFrame(),
  'opencode-v2': () => fixture('opencode-v2-live-2934', 'boot-idle.txt'),
  'command-code': () => fixture('command-code-live-2250', 'boot-idle.txt'),
  'vibe-local': () => fixture('vibe-local-readiness-4040', 'boot-ready.txt'),
};
/** Neither a composer nor a shell. */
const LOADING = 'Loading the workspace, please wait\n';
const SHELL = 'user@host repo % ';
const PICKER = (): string => fixture('opencode-v2-live-2971', 'select-model.txt');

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

/** A worktree whose `tool` is running and idle, with a boundary its next send briefs. */
function setup(tool: Tool) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  resetWorld();
  world.path = sandbox.wt;
  const execAnswer = world.execAnswer;
  world.execAnswer = (line) => (/\s--version$/.test(line) ? (/opencode2/.test(line) ? '2.1.0' : '1.18.33') : execAnswer(line));
  const db = new Database(':memory:');
  runMigrations(db);
  setTestDb(db);
  const repo = createRepository(db, { name: 'repo', path: sandbox.wt, cloneSource: 'local' });
  for (const [id, where] of [[WT, sandbox.wt], [OTHER, `${sandbox.wt}-other`]]) {
    upsertWorktree(db, { id, name: id, path: where, repositoryPath: sandbox.wt, repositoryName: 'repo', cliToolId: tool } as Worktree);
  }
  setAgentInstances(db, WT, [{ id: tool, cliTool: tool, alias: tool, order: 0 }]);
  const mem = getMemSettings(db, repo.id);
  saveMemSettings(db, repo.id, { version: mem.version, features: { ...mem.features, injectOnStart: true }, rules: [{ match: 'glob', pattern: '**', mode: 'on' }] });
  setBoundaryDatabaseForTest(db);
  setBriefMemTargetDepsForTest({
    resolveCommonDir: async () => '/common/.git',
    pathExists: () => true,
    observe: async () => ({ branch: 'feature/a', detached: false, head: '0'.repeat(40), commonDir: '/common/.git', known: true }),
  });
  setBriefProviderForTest({
    id: 'fake', minBytes: 16, defaultBytes: 4096,
    build: (request) => ({ body: '[[brief]]', includedNoticeIds: [], mode: request.membership.mode }),
    settle: () => undefined,
  });
  openBoundary(db, { worktreeId: WT, instanceId: tool, cliToolId: tool, lifetime: readInstanceLifetime(db, WT, tool), kind: 'launch', evidence: 'launch', openedAt: NOW - 1000 });

  const session = resolveSessionName(tool, WT, tool);
  addPane(session, tool as never);
  const screen: { override: string | null; command: string } = { override: null, command: 'node' };
  world.frame = (name) => (name === session ? screen.override ?? READY[tool](world.panes.get(session)?.composer ?? '') : null);
  const display = world.display;
  world.display = (name, format) => display(name, format.replace('#{pane_current_command}', screen.command));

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
    setTestDb(null);
    db.close();
  });
  return { tool, db, session, screen };
}
type World = ReturnType<typeof setup>;

const driver = (tool: Tool) => CLIToolManager.getInstance().getTool(tool);

/** Run `change` as the driver takes the message: after the route's checks and the brief's claim. */
function onDriverEntry(tool: Tool, change: () => void): void {
  const cliTool = driver(tool);
  const real = cliTool.sendMessage.bind(cliTool);
  vi.spyOn(cliTool, 'sendMessage').mockImplementation(async (...args) => {
    change();
    return real(...args);
  });
}

/** Every tmux call `when` matches fails, once the driver was entered. */
function failCalls(when: (line: string) => boolean): void {
  world.onCall = (out: Out) => {
    if (out.session !== null && when(out.line)) throw new Error(`Command failed: tmux ${out.line}`);
  };
}

/** opencode's server is up, and answers a POST with `status`. */
function serveOpencode(status: number): void {
  vi.mocked(getAssignedOpencodePort).mockReturnValue(4835);
  vi.mocked(getOpencodeLiveness).mockReturnValue({ state: 'live', lastHeartbeatAt: 1 } as never);
  vi.mocked(getOpencodePrimarySession).mockReturnValue('ses_4950');
  globalThis.fetch = fakeFetch(() => ({
    ok: false, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({}), text: async () => '{}',
  }));
}

const STOP_AT: Record<Stop, (w: World) => void> = {
  nowhere: () => undefined,
  'composer never shown': ({ tool, screen }) => onDriverEntry(tool, () => { screen.override = LOADING; }),
  'picker open': ({ tool, screen }) => onDriverEntry(tool, () => { screen.override = PICKER(); }),
  'session gone': ({ tool, session }) => onDriverEntry(tool, () => { world.panes.delete(session); }),
  'pane unreadable': ({ tool }) => onDriverEntry(tool, () => failCalls((line) => line.startsWith('capture-pane'))),
  'relaunch fails': ({ tool, screen }) =>
    onDriverEntry(tool, () => {
      Object.assign(screen, { override: SHELL, command: 'zsh' });
      failCalls((line) => line.startsWith('send-keys'));
    }),
  'clear fails': ({ tool, session }) => {
    addPane(session, tool as never, 'left over');
    onDriverEntry(tool, () => failCalls((line) => / C-[eu]\b/.test(line)));
  },
  'dispatch refused, composer never shown': ({ tool, screen }) => {
    serveOpencode(400);
    onDriverEntry(tool, () => { screen.override = LOADING; });
  },
  'body key fails': ({ tool }) => onDriverEntry(tool, () => failCalls((line) => line.includes(BODY))),
  'enter fails': ({ tool }) => onDriverEntry(tool, () => failCalls((line) => / Enter$/.test(line))),
  'dispatch unanswered': () => serveOpencode(500),
};

/** Move the fake clock until `work` settles. */
async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const finish = (): void => void (done = true);
  work.then(finish, finish);
  for (let step = 0; !done && step < 2_000; step++) {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(100);
  }
  if (!done) throw new Error('not settled within 200 s of the fake clock');
  return work;
}

const callRoute = (body: string): Promise<Response> =>
  POST(
    new Request(`http://localhost/api/worktrees/${WT}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }) as unknown as NextRequest,
    { params: Promise.resolve({ id: WT }) }
  );

/** A relay bound to the send, whose answer goes to another worktree. */
const boundRelay = ({ db, tool }: World): string =>
  createRelay(db, {
    from: { worktreeId: OTHER, instanceId: 'claude' }, to: { worktreeId: WT, instanceId: tool }, hops: 1, expiresAt: NOW + 86_400_000, now: NOW, bindMode: 'bound',
  }).id;

async function send(w: World): Promise<Omit<SendResult, 'bodyTries'>> {
  const relayId = boundRelay(w);
  const response = await settled(callRoute(JSON.stringify({ content: BODY, cliToolId: w.tool, relayId })));
  const answer = (await response.json()) as { sendOutcome: string };
  return {
    status: response.status,
    sendOutcome: answer.sendOutcome,
    relay: w.db.prepare('SELECT send_state AS state, hold_reason AS hold FROM session_relays WHERE id = ?').get(relayId) as SendResult['relay'],
    boundaries: listRetainedBoundaries(w.db, WT, w.tool)
      .sort((a, b) => a.seq - b.seq)
      .map(({ state, attempts, lastOutcome }) => ({ state, attempts, lastOutcome })),
  };
}

const bodyTries = (): number => world.out.filter((out) => out.line.startsWith('POST ') || (out.cls === 'change' && out.line.includes(BODY))).length;

defineTableTest<SendResult>({
  name: 'what a send says, by where it stopped (Issue #4950)',
  axes: {
    tool: {
      values: TOOLS,
      neutral: 'claude',
      alike: [
        { value: 'codex', reason: 'the same rule and the same brief ledger as claude; each driver refuses in its own words' },
        { value: 'command-code', reason: 'the same rule and the same brief ledger as claude; each driver refuses in its own words' },
      ],
    },
    stop: { values: STOPS, neutral: 'nowhere' },
  },
  exclude: ABSENT.map(({ stop, tools, reason }) => ({
    when: (row) => row.stop === stop && tools.includes(row.tool as Tool),
    reason,
  })),
  oracle: sendOracle,
  run: async (row) => {
    const w = setup(row.tool as Tool);
    STOP_AT[row.stop as Stop](w);
    return { ...(await send(w)), bodyTries: bodyTries() };
  },
});

const REACH: Record<Phase, () => void> = {
  'before the body': () => undefined,
  'dispatch refused': () => { noteDispatchStart(); noteDispatchFailed('not_sent'); },
  'body started': () => noteInputStart(),
  'dispatch started': () => noteDispatchStart(),
};

defineTableTest<Omit<SendResult, 'bodyTries'>>({
  name: 'the wording of a failure decides nothing (Issue #4950)',
  axes: {
    phase: {
      values: PHASES,
      neutral: 'before the body',
      alike: [{ value: 'dispatch refused', reason: 'a dispatch the server refused left nothing behind' }],
    },
    wording: {
      values: WORDINGS,
      neutral: WORDINGS[0],
      alike: WORDINGS.slice(1).map((value) => ({ value, reason: 'the point of the table: no wording changes the answer' })),
    },
  },
  oracle: wordingOracle,
  run: async (row) => {
    const w = setup('claude');
    vi.spyOn(driver('claude'), 'sendMessage').mockImplementation(async () => {
      REACH[row.phase as Phase]();
      throw new Error(row.wording as string);
    });
    return send(w);
  },
});

describe('the reason recorded beside the state', () => {
  const lastSend = (tool: Tool) => {
    const last = getLastSendAttempt({ worktreeId: WT, cliToolId: tool, instanceId: tool });
    return last && { state: last.state, reason: last.reason };
  };

  it.each([
    ['claude', 'composer never shown', { state: 'not-sent', reason: 'send-error' }],
    ['opencode-v2', 'picker open', { state: 'not-sent', reason: 'send-error' }],
    ['codex', 'relaunch fails', { state: 'not-sent', reason: 'send-error' }],
    ['codex', 'enter fails', { state: 'indeterminate', reason: 'send-error' }],
    ['opencode', 'dispatch unanswered', { state: 'indeterminate', reason: 'dispatch-unknown' }],
  ] as const)('%s, %s', async (tool, stop, expected) => {
    const w = setup(tool);
    STOP_AT[stop](w);
    await send(w);
    expect(lastSend(tool)).toEqual(expected);
  });

  it('keeps the reason the error gives, unless it contradicts the state', async () => {
    const w = setup('claude');
    const refuse = vi.spyOn(driver('claude'), 'sendMessage');
    refuse.mockRejectedValueOnce(new Error('Claude prompt not ready: timed out'));
    await send(w);
    expect(lastSend('claude')).toEqual({ state: 'not-sent', reason: 'prompt-not-ready' });
    refuse.mockImplementationOnce(async () => {
      noteInputStart();
      throw new Error('Claude prompt not ready: timed out');
    });
    await send(w);
    expect(lastSend('claude')).toEqual({ state: 'indeterminate', reason: 'send-error' });
  });
});

describe('what reads the outcome', () => {
  /** `commandmate send`'s post, answered by the route itself: what it prints, and what else it asks the server. */
  async function runCliPost(w: World, bound: boolean) {
    const requests: string[] = [];
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => void printed.push(line));
    const relayId = bound ? boundRelay(w) : null;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      requests.push(`${init?.method ?? 'GET'} ${pathname.replace(String(relayId), '<relay>')}`);
      return pathname.endsWith('/send') ? callRoute(String(init?.body)) : Response.json({ relay: { id: relayId } });
    }) as typeof fetch;
    const work = postMessage(new ApiClient({ baseUrl: 'http://localhost:1' }), WT, { content: BODY, cliToolId: w.tool }, {
      ...(relayId !== null ? { relay: { id: relayId, bound: true } as never } : {}),
      promptWaitingFallback: '',
      target: { target: null, agent: undefined, instanceId: undefined },
    });
    const failed = await settled(work.then(() => false, () => true));
    return { failed, printed, requests };
  }
  const SEND = `POST /api/worktrees/${WT}/send`;
  const SAFE = 'Note: the message was not sent (sendOutcome=not_sent); it is safe to send it again.';

  it.each([
    ['claude', 'composer never shown'],
    ['opencode-v2', 'composer never shown'],
    ['opencode-v2', 'picker open'],
  ] as const)('the CLI says a send may be repeated, and withdraws its relay: %s, %s', async (tool, stop) => {
    const w = setup(tool);
    STOP_AT[stop](w);
    expect(await runCliPost(w, false)).toEqual({ failed: true, printed: [SAFE], requests: [SEND] });
    expect(await runCliPost(w, true)).toEqual({ failed: true, printed: [SAFE], requests: [SEND, 'POST /api/relays/<relay>/cancel'] });
    expect(bodyTries()).toBe(0);
  });

  it('the CLI does not say so once the body was started, and keeps the relay', async () => {
    const w = setup('claude');
    STOP_AT['body key fails'](w);
    const { printed, requests } = await runCliPost(w, true);
    expect(printed).not.toContain(SAFE);
    expect(requests).toEqual([SEND]);
  });

  /** One delivery of a waiting reply to `w`'s tool, and what the ledger says after it. */
  async function deliver(w: World, relayId: string) {
    await settled(pumpRelayDeliveries());
    const row = w.db.prepare('SELECT state, delivery_state AS delivery, delivery_reason AS reason FROM session_relays WHERE id = ?').get(relayId) as Record<string, unknown>;
    return { ...row, waiting: getRelayPendingPayload(w.db, relayId)?.body ?? null };
  }
  function relayWithReply(w: World): string {
    const { id } = createRelay(w.db, { from: { worktreeId: WT, instanceId: w.tool }, to: { worktreeId: OTHER, instanceId: 'claude' }, hops: 1, expiresAt: NOW + 86_400_000, now: NOW });
    expect(stashRelayPayload(w.db, id, 'reply', BODY, NOW)).toBe(true);
    return id;
  }

  it.each(['claude', 'opencode-v2'] as const)('a relay reply refused before its body goes back to the queue, and is delivered next: %s', async (tool) => {
    const w = setup(tool);
    const relayId = relayWithReply(w);
    STOP_AT['composer never shown'](w);
    const refused = await deliver(w, relayId);
    expect(refused).toEqual({ state: 'pending', delivery: null, reason: null, waiting: BODY });
    expect(bodyTries()).toBe(0);

    vi.restoreAllMocks();
    w.screen.override = null;
    expect(await deliver(w, relayId)).toEqual({ state: 'delivered', delivery: null, reason: null, waiting: null });
    expect(bodyTries()).toBe(1);
  });

  it('a relay reply whose body was started is held, and not typed again', async () => {
    const w = setup('claude');
    const relayId = relayWithReply(w);
    STOP_AT['body key fails'](w);
    const held = await deliver(w, relayId);
    expect(held).toEqual({ state: 'pending', delivery: 'uncertain', reason: 'send-error', waiting: BODY });
    expect(await deliver(w, relayId)).toEqual(held);
    expect(bodyTries()).toBe(1);
  });
});
