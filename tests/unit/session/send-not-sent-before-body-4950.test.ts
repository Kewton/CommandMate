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
import { execFile } from 'child_process';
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
import { FenceMisuseError, readOwnSendTicket, resetFenceForTests } from '@/lib/session/terminal-fence';
import { setAskVersionProbeForTest } from '@/lib/ask/ask-correlation';
import { sendKeys } from '@/lib/tmux/tmux';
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

/** The brief the fake provider puts in front of a body: a part of what is typed. */
const BRIEF = '[[brief]]';
/** Makes a call fail, for the stops; asked after {@link seeBody}. */
let failing: ((out: Out) => void) | null = null;
/** Every call that carried the body to the agent, and whether the send's ticket was marked by then. */
const carried: Array<{ line: string; marked: boolean }> = [];

/**
 * The state of a failed send is read from its ticket alone, so a path that types, pastes or posts
 * the body without marking the ticket first would read as "nothing was sent". Looked at below every
 * driver, in the call's own context, before the call can fail.
 */
function seeBody(out: Out): void {
  if (out.cls !== 'change') return;
  const posted = out.via === 'fetch';
  if (!posted && !out.line.includes(BODY) && !out.line.includes(BRIEF) && !out.line.startsWith('paste-buffer')) return;
  const own = readOwnSendTicket();
  carried.push({ line: out.line, marked: (posted ? own?.dispatchUnknown : own?.bodyStarted) === true });
}
const unmarked = (): string[] => carried.filter((call) => !call.marked).map((call) => call.line);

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
  failing = null;
  carried.length = 0;
  world.onCall = (out) => { seeBody(out); failing?.(out); };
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
    build: (request) => ({ body: BRIEF, includedNoticeIds: [], mode: request.membership.mode }),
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
    setAskVersionProbeForTest(null); setTestDb(null);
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
  failing = (out) => {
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
  'body key fails': ({ tool }) => onDriverEntry(tool, () => failCalls((line) => line.includes(BODY) || line.startsWith('paste-buffer'))),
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

const lastSend = (tool: Tool): SendResult['attempt'] => {
  const last = getLastSendAttempt({ worktreeId: WT, cliToolId: tool, instanceId: tool });
  return last && { state: last.state, reason: last.reason };
};

async function send(w: World): Promise<Omit<SendResult, 'bodyTries'>> {
  const relayId = boundRelay(w);
  const response = await settled(callRoute(JSON.stringify({ content: BODY, cliToolId: w.tool, relayId })));
  const answer = (await response.json()) as { sendOutcome: string };
  return {
    status: response.status,
    sendOutcome: answer.sendOutcome,
    attempt: lastSend(w.tool),
    relay: w.db.prepare('SELECT send_state AS state, hold_reason AS hold FROM session_relays WHERE id = ?').get(relayId) as SendResult['relay'],
    boundaries: listRetainedBoundaries(w.db, WT, w.tool)
      .sort((a, b) => a.seq - b.seq)
      .map(({ state, attempts, lastOutcome }) => ({ state, attempts, lastOutcome })),
  };
}

// A pasted body is not in its call's line (Issue #4759).
const bodyTries = (): number =>
  world.out.filter((out) => out.line.startsWith('POST ') || (out.cls === 'change' && (out.line.includes(BODY) || out.line.startsWith('paste-buffer')))).length;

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
    const result = { ...(await send(w)), bodyTries: bodyTries() };
    expect(unmarked()).toEqual([]);
    return result;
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

describe('a call that carries the body comes after the ticket was marked', () => {
  /** Drivers that forget the mark, each by one way out, and what must be seen of them. */
  const FORGETFUL: ReadonlyArray<[string, (session: string) => Promise<unknown>, RegExp]> = [
    ['typed', (session) => sendKeys(session, BODY, false, { literal: true }), /^send-keys .*hello 4950$/],
    ['pasted', (session) => new Promise<void>((resolve) => void execFile('tmux', ['paste-buffer', '-b', 'x', '-t', `=${session}:`], () => resolve())), /^paste-buffer /],
    ['posted', () => fakeFetch(() => ({}))('http://127.0.0.1:4835/session/x/prompt', { method: 'POST' }), /^POST /],
  ];
  it.each(FORGETFUL)('a driver that forgets the mark is seen: %s', async (_way, carry, seen) => {
    const w = setup('claude');
    vi.spyOn(driver('claude'), 'sendMessage').mockImplementation(async () => {
      await carry(w.session);
      throw new Error('lost after the body');
    });
    // What the forgotten mark costs: the body went out, and the send says it did not.
    expect((await send(w)).sendOutcome).toBe('not_sent');
    expect(unmarked()).toEqual([expect.stringMatching(seen)]);
  });

  it('a driver that marks the ticket first is not', async () => {
    const w = setup('claude');
    vi.spyOn(driver('claude'), 'sendMessage').mockImplementation(async () => {
      noteInputStart();
      await sendKeys(w.session, BODY, false, { literal: true });
      throw new Error('lost after the body');
    });
    expect((await send(w)).sendOutcome).toBe('unknown');
    expect(carried).toEqual([{ line: expect.stringContaining(BODY), marked: true }]);
  });

  // Past the size the shared sender types, so it pastes.
  const LONG = `${BODY} ${'x'.repeat(4_000)}`;
  /** codex is given a short body as a paste too (Issue #4759). */
  const short = (tool: Tool) =>
    tool === 'codex' ? ([tool, 'a short body, pasted', BODY, 'pasted'] as const) : ([tool, 'typed', BODY, 'typed'] as const);
  it.each(TOOLS.flatMap((tool) => [short(tool), [tool, 'pasted', LONG, 'pasted']] as const))('%s, %s', async (tool, _title, content, way) => {
    const w = setup(tool);
    await settled(callRoute(JSON.stringify({ content, cliToolId: tool })));
    expect(unmarked()).toEqual([]);
    expect(carried.map((call) => (call.line.startsWith('paste-buffer') ? 'pasted' : 'typed'))).toEqual([way]);
    expect(w.tool).toBe(tool);
  });

  it('copilot, a command with a selection list', async () => {
    setup('copilot');
    await settled(callRoute(JSON.stringify({ content: `/agent ${BODY}`, cliToolId: 'copilot' })));
    expect(carried).toEqual([{ line: expect.stringContaining(BODY), marked: true }]);
  });

  it('opencode, over HTTP', async () => {
    setup('opencode');
    serveOpencode(500);
    await settled(callRoute(JSON.stringify({ content: BODY, cliToolId: 'opencode' })));
    expect(carried).toEqual([{ line: expect.stringMatching(/^POST /), marked: true }]);
  });
});

describe('a refusal the wording must not decide', () => {
  it.each([
    ['before the body', (): void => undefined, { state: 'not-sent', reason: 'fence-misuse' }, 'not_sent'],
    ['after the body', (): void => noteInputStart(), { state: 'indeterminate', reason: 'fence-misuse' }, 'unknown'],
  ] as const)('a misuse of the fence, %s', async (_at, reach, attempt, sendOutcome) => {
    const w = setup('claude');
    vi.spyOn(driver('claude'), 'sendMessage').mockImplementation(async () => {
      reach();
      throw new FenceMisuseError('batch-ended', 'a step after its creation ended', readOwnSendTicket()!.requestId);
    });
    expect(await send(w)).toMatchObject({ attempt, sendOutcome });
  });

  // No relay: its ledger refuses the second dispatch by itself.
  it.each([
    ['unknown', 'not_sent', 'unknown'],
    ['not_sent', 'unknown', 'unknown'],
    ['not_sent', 'not_sent', 'not_sent'],
  ] as const)('two dispatches that ended %s, then %s, and a keyboard that refused: %s', async (first, second, sendOutcome) => {
    const w = setup('claude');
    vi.spyOn(driver('claude'), 'sendMessage').mockImplementation(async () => {
      for (const verdict of [first, second]) { noteDispatchStart(); noteDispatchFailed(verdict); }
      throw new Error('OpenCode prompt not ready: timed out');
    });
    const response = await settled(callRoute(JSON.stringify({ content: BODY, cliToolId: w.tool })));
    expect(((await response.json()) as { sendOutcome: string }).sendOutcome).toBe(sendOutcome);
    expect(lastSend('claude')?.state).toBe(sendOutcome === 'unknown' ? 'indeterminate' : 'not-sent');
  });
});

describe('two sends to one instance', () => {
  const ASK = { A: '7a1f2c3d-0000-4000-8000-00000000000a', B: '7a1f2c3d-0000-4000-8000-00000000000b' };

  /** A send with a relay and an ask of its own, on its way. */
  function start(name: 'A' | 'B', w: World, over: { relayId?: string; askId?: string; content?: string } = {}) {
    const relayId = over.relayId ?? boundRelay(w);
    const askId = over.askId ?? ASK[name];
    const work = callRoute(JSON.stringify({ content: over.content ?? `${BODY} ${name}`, cliToolId: w.tool, relayId, ask: { id: askId, protocol: 1 } }))
      .then(async (response) => ({ status: response.status, body: (await response.json()) as Record<string, unknown> }));
    return { relayId, askId, work };
  }
  const relayRow = (w: World, id: string) =>
    w.db.prepare('SELECT state, send_state, hold_reason, bind_attempt_id FROM session_relays WHERE id = ?').get(id) as Record<string, unknown>;
  const askRow = (w: World, id: string) =>
    w.db.prepare('SELECT send_state, attribution_state, reason FROM ask_correlations WHERE ask_id = ?').get(id) as Record<string, unknown>;
  const brief = (w: World) =>
    listRetainedBoundaries(w.db, WT, w.tool).map(({ state, attempts, lastOutcome, claimToken }) => ({ state, attempts, lastOutcome, claimToken }));

  /** Move the fake clock until `reached`. */
  async function until(reached: () => boolean): Promise<void> {
    for (let step = 0; !reached() && step < 2_000; step++) {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
      if (!reached()) await vi.advanceTimersByTimeAsync(100);
    }
    expect(reached()).toBe(true);
  }

  /** claude refuses the first send it is handed, and holds the second until `release`. */
  function refuseThenHold(w: World) {
    const cliTool = driver(w.tool);
    const real = cliTool.sendMessage.bind(cliTool);
    let entered = 0;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(cliTool, 'sendMessage').mockImplementation(async (...args) => {
      entered += 1;
      if (entered === 1) w.screen.override = LOADING;
      else {
        w.screen.override = null;
        await held;
      }
      return real(...args);
    });
    return { entered: () => entered, release: () => release() };
  }

  it('one refused before its body settles its own relay, ask and brief, and none of the next one’s', async () => {
    const w = setup('claude');
    setAskVersionProbeForTest(async () => '99.0.0');
    const agent = refuseThenHold(w);

    const a = start('A', w);
    await until(() => agent.entered() === 1);
    const tokenOfA = brief(w)[0].claimToken;
    expect(tokenOfA).toEqual(expect.any(String));
    const b = start('B', w);
    await until(() => relayRow(w, b.relayId).bind_attempt_id !== null);

    const answerA = await settled(a.work);
    await until(() => agent.entered() === 2);
    expect(answerA).toMatchObject({ status: 500, body: { sendOutcome: 'not_sent', relayId: a.relayId, ask: { id: a.askId, sendState: 'not_sent' } } });
    expect(answerA.body).not.toHaveProperty('relaySettled');
    expect(relayRow(w, a.relayId)).toMatchObject({ send_state: 'failed', hold_reason: null });
    expect(askRow(w, a.askId)).toEqual({ send_state: 'not_sent', attribution_state: 'unmatched', reason: 'not_sent' });

    // B holds what it reserved and claimed.
    const reservedB = relayRow(w, b.relayId);
    expect(reservedB).toEqual({ state: 'pending', send_state: 'awaiting', hold_reason: null, bind_attempt_id: expect.any(String) });
    expect(reservedB.bind_attempt_id).not.toBe(relayRow(w, a.relayId).bind_attempt_id);
    expect(askRow(w, b.askId)).toEqual({ send_state: 'reserved', attribution_state: 'pending', reason: null });
    const [claimed] = brief(w);
    expect(claimed).toEqual({ state: 'claimed', attempts: 1, lastOutcome: 'not_sent', claimToken: expect.any(String) });
    expect(claimed.claimToken).not.toBe(tokenOfA);
    expect(carried).toEqual([]);

    const settledA = [relayRow(w, a.relayId), askRow(w, a.askId)];
    agent.release();
    expect(await settled(b.work)).toMatchObject({ status: 201, body: { sendOutcome: 'sent', ask: { id: b.askId, sendState: 'sent' } } });
    expect(relayRow(w, b.relayId)).toMatchObject({ send_state: 'sent', bind_attempt_id: reservedB.bind_attempt_id });
    expect(askRow(w, b.askId)).toMatchObject({ send_state: 'sent' });
    expect(brief(w)).toEqual([expect.objectContaining({ state: 'sent', attempts: 1, lastOutcome: 'sent', claimToken: claimed.claimToken })]);
    expect([relayRow(w, a.relayId), askRow(w, a.askId)]).toEqual(settledA);
    expect(carried.map((call) => [call.line.includes(`${BODY} A`), call.line.includes(`${BODY} B`)])).toEqual([[false, true]]);
  });

  it.each([
    ['the same ask again', (first: { relayId: string; askId: string }) => ({ askId: first.askId, content: `${BODY} A` }), { status: 200, body: { ask: { sendState: 'reserved' } } }],
    ['the same relay again', (first: { relayId: string; askId: string }) => ({ relayId: first.relayId }), { status: 409, body: { code: 'RELAY_BIND_CONFLICT', sendOutcome: 'unknown' } }],
  ] as const)('%s leaves the first one’s records as they are', async (_name, over, expected) => {
    const w = setup('claude');
    setAskVersionProbeForTest(async () => '99.0.0');
    const agent = refuseThenHold(w);
    const a = start('A', w);
    await until(() => agent.entered() === 1);
    const before = [relayRow(w, a.relayId), askRow(w, a.askId), brief(w)];
    expect(before[0]).toMatchObject({ send_state: 'awaiting' });

    const again = start('B', w, over(a));
    let answer: unknown = null;
    void again.work.then((value) => { answer = value; });
    // Without moving the clock: the first one is still waiting when the second is answered.
    for (let i = 0; answer === null && i < 500; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(answer).toMatchObject(expected);
    expect([relayRow(w, a.relayId), askRow(w, a.askId), brief(w)]).toEqual(before);
    expect(agent.entered()).toBe(1);

    await settled(a.work);
    expect(relayRow(w, a.relayId)).toMatchObject({ send_state: 'failed' });
    expect(askRow(w, a.askId)).toMatchObject({ send_state: 'not_sent' });
  });
});
