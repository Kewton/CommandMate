/**
 * Issue #4863: CLI behaviour of the extra-session refusal and its request mark.
 *
 * The commands run for real against a fake `fetch` that answers every request
 * and records it in order. Every request, stdout, stderr and the first exit code
 * are kept whole and compared by value. No server, tmux, agy or ~/.commandmate is
 * touched: HOME, PATH and the lock root live in a private temporary directory.
 *
 * @vitest-environment node
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepOffTheRealServer, restoreFetch } from '../../../helpers/mock-api';
import * as cliTypes from '../../../../src/cli/types';
import { createAskCommand } from '../../../../src/cli/commands/ask';
import { createRespondCommand } from '../../../../src/cli/commands/respond';
import { createSendCommand } from '../../../../src/cli/commands/send';
import { handleApiError } from '../../../../src/cli/utils/api-client';

keepOffTheRealServer();

const WT = 'wt1';
const ME = 'me-wt';
const MESSAGE = 'hello';
const NOTE = 'waiting for the review';
const CONTRACT_PATH = '.commandmate/tasks/t.yaml';
const RELAY_ID = 'relay-1';
const GRANT_ID = 'grant-1';
const EXPIRES = 1_900_000_000_000;
const TASK_ID = 'task-1';
const ITEM_ID = 'item-1';
const FIXED_SENT_AT = '2026-12-27T00:00:00.000Z';
const STARTED_AT = '2026-12-27T00:00:00.000Z';
const TASK_SESSION = 'mcbd-codex-wt1-2';
const MARK_HEADER = 'x-commandmate-refuse-extra-session';
const AGY_CONVERSATION = 'conv-4863';
const AGY_RESPONSE = 'hello from fake agy';

const REFUSAL_ERROR =
  `Task ${TASK_ID} is running since ${STARTED_AT} in session ${TASK_SESSION}. `
  + 'Send to that session with --agent codex --instance codex-2, or pass --allow-extra-session to start a different session.';
const REFUSAL = {
  taskId: TASK_ID,
  status: 'running',
  startedAt: STARTED_AT,
  sessionName: TASK_SESSION,
  cliToolId: 'codex',
  instanceId: 'codex-2',
  allowFlag: '--allow-extra-session',
} as const;

const REFUSAL_LINE = `Error [EXTRA_SESSION_REFUSED]: ${REFUSAL_ERROR}`;
const AUTO_YES_WITHDRAWN = 'Auto-yes withdrawn: the message was not sent.';
const RELAY_WARNING =
  `Warning: could not confirm that relay ${RELAY_ID} was withdrawn. `
  + `Check it with: commandmate relays --id ${RELAY_ID}`;
const ROLE_SAVED_LINE = 'Note: the role setting stayed saved.';
const ROSTER_LINE =
  `Note: instance codex-2 stays in the roster. `
  + `To remove it: commandmate instances ${WT} remove codex-2`;
const EXISTING_ROLE_INSTANCE = {
  instanceId: 'codex-2',
  cliToolId: 'codex' as const,
  alias: 'Codex 2',
  supported: true,
  adapterEnabled: true,
  stored: { state: 'inherit' as const },
  application: {
    effectiveNext: {
      kind: 'none' as const,
      source: 'instance' as const,
      cliToolId: 'codex' as const,
      repositoryId: null,
      repositoryIds: [],
      reason: 'no-default' as const,
      injectionFingerprint: null,
    },
    requested: null,
    launched: null,
    restartPending: 'unknown' as const,
  },
};
const AUTO_YES_STAYS_ON =
  'Warning: Auto-Yes stays on (this send did not read it first, so it may have been on already). '
  + `To turn it off: commandmate auto-yes ${WT} --disable --instance codex`;
const ASYNC_ACK =
  'Message sent. The reply will be delivered when the turn ends; watch it with `commandmate relays`.';
const REPLY_NOT_COLLECTED =
  'reply not collected (unavailable/tool_unsupported): codex: this tool has no ask attribution; '
  + `for its reply use \`ask ${WT} "<message>" --instance codex --async\` (relayed back) `
  + `or \`reply ${WT} --instance codex --since ${FIXED_SENT_AT}\` after the turn; `
  + `look with \`capture ${WT} --instance codex --pane\``;
const NOT_SENT_NOTE = 'Note: the message was not sent (sendOutcome=not_sent); it is safe to send it again.';
const UNKNOWN_NOTE =
  'Note: whether the message was sent is not known (sendOutcome=unknown); '
  + `check the pane first (\`commandmate capture ${WT} --instance codex --pane\`) `
  + 'and do not resend before that, or it may arrive twice.';
const UNPROVEN_NOTE =
  'Note: the answer did not prove whether the message went in, so it is read as sendOutcome=unknown; '
  + `check the pane first (\`commandmate capture ${WT} --instance codex --pane\`) `
  + 'and do not resend before that, or it may arrive twice.';
const SERVER_ERROR_LINE = `Error: ${REFUSAL_ERROR}`;
const UNEXPECTED_STATUS_LINE = 'Error: Unexpected HTTP status: 409';

function refusalBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    error: REFUSAL_ERROR,
    code: 'EXTRA_SESSION_REFUSED',
    sendOutcome: 'not_sent',
    refusal: { ...REFUSAL },
    ...extra,
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
}

interface SendAnswer {
  status: number;
  body?: unknown;
  raw?: string;
  contentType?: string;
}

interface RosterRow {
  id: string;
  cliTool: string;
  alias: string;
  order: number;
}

interface FakeState {
  requests: RecordedRequest[];
  sendAnswer: SendAnswer;
  worktreeInstances: RosterRow[];
}

const PLAIN_HEADERS = { 'content-type': 'application/json' };
const MARK_HEADERS = { 'content-type': 'application/json', [MARK_HEADER]: '1' };
const CAPABILITIES_HEADERS = { 'content-type': 'application/json', accept: 'application/json' };

let tempRootDir = '';
let agyLogPath = '';
let server: FakeState;
let fakeRoleRoster: Array<typeof EXISTING_ROLE_INSTANCE> | null = null;
let fakeRoleCreateAnswer: SendAnswer | null = null;
let fakeAutoYesDisarmAnswer: SendAnswer | null = null;
let fakeNoteCloseAnswer: SendAnswer | null = null;
let stdoutText = '';
let stderrText = '';
let exitCode: number | undefined;
let runError: unknown = null;
let exited = false;

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

function setStdinTTY(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true, writable: true });
}

function worktreeDir(): string {
  return join(tempRootDir, 'worktree');
}

function normalizeHeaders(headers: RequestInit['headers'] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key.toLowerCase()] = String(value);
    return out;
  }
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = String(value);
  return out;
}

function responseOf(status: number, body?: unknown, raw?: string, contentType = 'application/json'): Response {
  const text = raw ?? (body === undefined ? '' : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    headers: new Headers(contentType === '' ? {} : { 'content-type': contentType }),
    json: async () => JSON.parse(text),
    text: async () => text,
  } as unknown as Response;
}

function frameOf(cliToolId: string): Record<string, unknown> {
  return {
    isRunning: true,
    isPromptWaiting: false,
    content: 'done',
    fullOutput: 'done',
    realtimeSnippet: '',
    lineCount: 1,
    lastCapturedLine: 1,
    promptData: null,
    autoYes: { enabled: false, expiresAt: null },
    thinking: false,
    cliToolId,
    isSelectionListActive: false,
    lastServerResponseTimestamp: null,
    serverPollerActive: false,
    sessionStatus: 'ready',
  };
}

function createFakeServer(config: { sendAnswer?: SendAnswer; worktreeInstances?: RosterRow[] } = {}): FakeState {
  const state: FakeState = {
    requests: [],
    sendAnswer: config.sendAnswer ?? {
      status: 201,
      body: { id: 'msg-1', role: 'user', content: MESSAGE, timestamp: FIXED_SENT_AT },
    },
    worktreeInstances: config.worktreeInstances ?? [],
  };
  let armed: { cliToolId: string; instanceId: string } | null = null;

  const grantOf = (target: { cliToolId: string; instanceId: string }): Record<string, unknown> => ({
    enabled: true,
    expiresAt: EXPIRES,
    cliToolId: target.cliToolId,
    instanceId: target.instanceId,
    grantId: GRANT_ID,
  });

  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = normalizeHeaders(init?.headers);
    const bodyRaw =
      init?.body === undefined || init?.body === null
        ? undefined
        : typeof init.body === 'string'
          ? init.body
          : String(init.body);
    state.requests.push({ method, path, headers, body: bodyRaw });
    const body = (): Record<string, unknown> =>
      bodyRaw === undefined ? {} : (JSON.parse(bodyRaw) as Record<string, unknown>);

    if (method === 'GET' && url.pathname === '/api/capabilities') {
      return responseOf(200, { serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] });
    }
    if (method === 'GET' && url.pathname === '/api/asks/capabilities') {
      return responseOf(200, { protocol: 1, tools: { codex: false, claude: false, copilot: false } });
    }
    if (method === 'GET' && url.pathname === '/api/roles') {
      return responseOf(200, { roles: [{ id: 'role-1', name: 'reviewer' }] });
    }
    if (method === 'GET' && url.pathname === `/api/worktrees/${WT}/resolve-target`) {
      const instanceId = url.searchParams.get('instance') ?? url.searchParams.get('cliTool') ?? 'codex';
      const cliToolId = instanceId.startsWith('command-code')
        ? 'command-code'
        : instanceId.startsWith('codex')
          ? 'codex'
          : instanceId.startsWith('claude')
            ? 'claude'
            : instanceId.startsWith('antigravity')
              ? 'antigravity'
              : instanceId.split('-')[0];
      return responseOf(200, { cliToolId, instanceId, resolvedBy: 'explicit', conflict: null });
    }
    if (url.pathname === `/api/worktrees/${WT}/instances/roles` && method === 'GET' && fakeRoleRoster !== null) {
      return responseOf(200, {
        success: true,
        rosterRevision: 'rev-1',
        rosterSaved: true,
        instances: fakeRoleRoster,
        toolDefaults: [],
      });
    }
    if (url.pathname === `/api/worktrees/${WT}/instances/roles` && method === 'POST' && fakeRoleCreateAnswer !== null) {
      return responseOf(
        fakeRoleCreateAnswer.status,
        fakeRoleCreateAnswer.body,
        fakeRoleCreateAnswer.raw,
        fakeRoleCreateAnswer.contentType
      );
    }
    if (url.pathname === `/api/worktrees/${WT}/instances/roles` && method === 'GET') {
      return responseOf(200, {
        success: true,
        rosterRevision: 'rev-1',
        rosterSaved: true,
        instances: [],
        toolDefaults: [],
      });
    }
    if (url.pathname === `/api/worktrees/${WT}/instances/roles` && method === 'POST') {
      const instance = (body().instance ?? {}) as { id?: unknown };
      return responseOf(201, {
        success: true,
        rosterRevision: 'rev-2',
        rosterSaved: true,
        instances: [],
        toolDefaults: [],
        created: { instanceId: typeof instance.id === 'string' ? instance.id : '' },
      });
    }
    if (url.pathname === `/api/worktrees/${WT}/auto-yes` && method === 'POST'
      && fakeAutoYesDisarmAnswer !== null && body().enabled === false) {
      return responseOf(
        fakeAutoYesDisarmAnswer.status,
        fakeAutoYesDisarmAnswer.body,
        fakeAutoYesDisarmAnswer.raw,
        fakeAutoYesDisarmAnswer.contentType
      );
    }
    if (url.pathname === `/api/worktrees/${WT}/auto-yes` && method === 'GET') {
      const cliToolId = url.searchParams.get('cliToolId') ?? '';
      const instanceId = url.searchParams.get('instanceId') ?? '';
      if (armed && armed.cliToolId === cliToolId && armed.instanceId === instanceId) {
        return responseOf(200, grantOf(armed));
      }
      return responseOf(200, { enabled: false, expiresAt: null });
    }
    if (url.pathname === `/api/worktrees/${WT}/auto-yes` && method === 'POST') {
      const requestBody = body();
      if (requestBody.enabled === true) {
        armed = {
          cliToolId: typeof requestBody.cliToolId === 'string' ? requestBody.cliToolId : '',
          instanceId: typeof requestBody.instanceId === 'string' ? requestBody.instanceId : '',
        };
        return responseOf(200, grantOf(armed));
      }
      armed = null;
      return responseOf(200, { enabled: false, expiresAt: null });
    }
    if (method === 'POST' && url.pathname === '/api/relays') {
      return responseOf(201, {
        relay: { id: RELAY_ID, state: 'pending', bindMode: 'bound', expiresAt: EXPIRES },
        bindMode: 'bound',
      });
    }
    if (method === 'POST' && url.pathname === `/api/relays/${RELAY_ID}/cancel`) {
      return responseOf(200, { relay: { id: RELAY_ID, state: 'cancelled' } });
    }
    if (method === 'GET' && url.pathname === `/api/relays/${RELAY_ID}`) {
      return responseOf(200, { relay: { id: RELAY_ID, state: 'pending', sendState: 'failed' } });
    }
    if (method === 'POST' && url.pathname.endsWith('/mem/items')) {
      return responseOf(201, { ok: true, item: { id: ITEM_ID }, replayed: false, warnings: [] });
    }
    if (method === 'POST' && url.pathname.includes('/mem/items/') && url.pathname.endsWith('/close')
      && fakeNoteCloseAnswer !== null) {
      return responseOf(
        fakeNoteCloseAnswer.status,
        fakeNoteCloseAnswer.body,
        fakeNoteCloseAnswer.raw,
        fakeNoteCloseAnswer.contentType
      );
    }
    if (method === 'POST' && url.pathname.includes('/mem/items/') && url.pathname.endsWith('/close')) {
      return responseOf(200, { ok: true, item: { id: ITEM_ID } });
    }
    if (method === 'POST' && url.pathname === `/api/worktrees/${WT}/tasks`) {
      return responseOf(201, { task: { id: TASK_ID, status: 'pending' }, message: 'goal from the contract' });
    }
    if (method === 'PATCH' && url.pathname.startsWith('/api/tasks/')) {
      return responseOf(200, {});
    }
    if (method === 'POST' && url.pathname === `/api/worktrees/${WT}/send`) {
      const answer = state.sendAnswer;
      return responseOf(answer.status, answer.body, answer.raw, answer.contentType);
    }
    if (method === 'GET' && url.pathname === `/api/worktrees/${WT}/current-output`) {
      return responseOf(200, frameOf('codex'));
    }
    if (method === 'GET' && url.pathname === `/api/worktrees/${WT}/messages`) {
      return responseOf(200, []);
    }
    if (method === 'POST' && url.pathname === `/api/worktrees/${WT}/prompt-response`) {
      return responseOf(200, { success: true, answer: 'yes' });
    }
    if (method === 'GET' && url.pathname === '/api/worktrees') {
      return responseOf(200, {
        worktrees: [{ id: WT, name: WT, path: worktreeDir(), repositoryPath: tempRootDir, repositoryName: 'repo' }],
        repositories: [],
      });
    }
    if (url.pathname === `/api/worktrees/${WT}` && method === 'GET') {
      return responseOf(200, {
        id: WT,
        agentInstances: state.worktreeInstances,
        rosterRevision: 'rev-1',
      });
    }
    if (url.pathname === `/api/worktrees/${WT}` && method === 'PATCH') {
      const listed = body().agentInstances;
      if (Array.isArray(listed)) state.worktreeInstances = listed as RosterRow[];
      return responseOf(200, { success: true });
    }
    return responseOf(404, { error: `no route ${method} ${url.pathname}` });
  }) as unknown as typeof fetch;
  return state;
}

function fakeAgyScript(logPath: string): string {
  return [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> '${logPath}'`,
    `printf '%s' '{"conversation_id":"${AGY_CONVERSATION}","status":"SUCCESS","response":"${AGY_RESPONSE}"}'`,
    '',
  ].join('\n');
}

function linesOf(text: string): string[] {
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

const stdout = (): string[] => linesOf(stdoutText);
const stderr = (): string[] => linesOf(stderrText);

function resetCapture(): void {
  stdoutText = '';
  stderrText = '';
  exitCode = undefined;
  runError = null;
  exited = false;
}

async function execute(command: Command, argv: string[]): Promise<void> {
  runError = null;
  try {
    await command.parseAsync(argv);
  } catch (error) {
    if (!(error instanceof ExitSignal)) runError = error;
  }
}

const runSend = (...args: string[]): Promise<void> =>
  execute(createSendCommand(), ['node', 'send', ...args]);
const runAsk = (...args: string[]): Promise<void> =>
  execute(createAskCommand(), ['node', 'ask', ...args]);
const runRespond = (...args: string[]): Promise<void> =>
  execute(createRespondCommand(), ['node', 'respond', ...args]);

const requestLines = (): string[] => server.requests.map((r) => `${r.method} ${r.path}`);
const sendPosts = (): RecordedRequest[] =>
  server.requests.filter((r) => r.method === 'POST' && r.path === `/api/worktrees/${WT}/send`);
const agyLaunches = (): string[] => {
  try {
    return readFileSync(agyLogPath, 'utf8').split('\n').filter((line) => line !== '');
  } catch {
    return [];
  }
};

function helpText(command: Command): string {
  let text = '';
  command.configureOutput({ writeOut: (out: string) => { text += out; } });
  command.outputHelp();
  return text;
}

beforeEach(() => {
  tempRootDir = mkdtempSync(join(tmpdir(), 'cm-4863-cli-'));
  for (const dir of ['home', 'locks', 'worktree', 'bin']) {
    mkdirSync(join(tempRootDir, dir), { recursive: true });
  }
  agyLogPath = join(tempRootDir, 'agy-launches.log');
  writeFileSync(join(tempRootDir, 'bin', 'agy'), fakeAgyScript(agyLogPath), { mode: 0o755 });

  vi.stubEnv('HOME', join(tempRootDir, 'home'));
  vi.stubEnv('CM_VERIFY_LOCK_ROOT', join(tempRootDir, 'locks'));
  vi.stubEnv('CM_PORT', '3999');
  vi.stubEnv('PATH', `${join(tempRootDir, 'bin')}:/usr/bin:/bin`);
  vi.stubEnv('CM_WORKTREE_ID', ME);
  vi.stubEnv('CM_CLI_TOOL', 'claude');
  for (const name of [
    'TMUX',
    'CLAUDECODE',
    'CM_RUN_ORIGIN',
    'CM_AGENT_WORKTREE_ID',
    'CM_INSTANCE_ID',
    'CM_AGENT_INSTANCE_ID',
    'CM_AGENT_TOOL',
    'CM_ANTIGRAVITY_USAGE',
    'CM_AUTH_TOKEN',
    'CM_UAT_ISOLATION',
    'CM_ANTIGRAVITY_NOTICE_DIR',
  ]) {
    vi.stubEnv(name, undefined);
  }
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('CM_HOOK_')) vi.stubEnv(name, undefined);
  }
  setStdinTTY(undefined);

  resetCapture();
  fakeRoleRoster = null;
  fakeRoleCreateAnswer = null;
  fakeAutoYesDisarmAnswer = null;
  fakeNoteCloseAnswer = null;
  server = createFakeServer();

  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    if (!exited) stdoutText += `${args.map(String).join(' ')}\n`;
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (!exited) stderrText += `${args.map(String).join(' ')}\n`;
  });
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    if (!exited) stderrText += `${args.map(String).join(' ')}\n`;
  });
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    if (!exited) stdoutText += String(chunk);
    return true;
  }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    if (!exited) stderrText += String(chunk);
    return true;
  }) as never);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    const resolved = typeof code === 'number' ? code : 0;
    if (exitCode === undefined) exitCode = resolved;
    exited = true;
    throw new ExitSignal(resolved);
  }) as never);
});

afterEach(() => {
  restoreFetch();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  rmSync(tempRootDir, { recursive: true, force: true });
});

describe('Issue #4863: the CLI refusal, its exit code and its cleanup', () => {
  it('send is refused with exit 36, the refusal line alone on stderr and empty stdout [先に赤]', async () => {
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runSend(WT, MESSAGE, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `POST /api/worktrees/${WT}/send`,
    ]);
  });

  it('ask is refused with exit 36, no Message sent and no wait requests [先に赤]', async () => {
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runAsk(WT, MESSAGE, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/asks/capabilities',
      `POST /api/worktrees/${WT}/send`,
    ]);
  });

  it('ask --json is refused with exit 36 and the refusal object alone on stdout [先に赤]', async () => {
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runAsk(WT, MESSAGE, '--instance', 'codex', '--json');

    const expected = {
      worktreeId: WT,
      instanceId: 'codex',
      cliToolId: 'codex',
      sent: false,
      refusal: {
        code: 'EXTRA_SESSION_REFUSED',
        message: REFUSAL_ERROR,
        ...REFUSAL,
      },
    };
    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual(JSON.stringify(expected, null, 2).split('\n'));
    expect(stderr()).toEqual([REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/asks/capabilities',
      `POST /api/worktrees/${WT}/send`,
    ]);
  });

  it('send --reply-to self with relayWithdrawn true says nothing about the relay and sends no cancel [先に赤]', async () => {
    server = createFakeServer({
      sendAnswer: { status: 409, body: refusalBody({ relayId: RELAY_ID, relayWithdrawn: true }) },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--reply-to', 'self');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([`Relay registered: ${RELAY_ID}`, REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'POST /api/relays',
      `POST /api/worktrees/${WT}/send`,
    ]);
    expect(server.requests.some((r) => r.path.includes('/cancel'))).toBe(false);
  });

  it('send --reply-to self with relayWithdrawn false warns once about the relay and sends no cancel [先に赤]', async () => {
    server = createFakeServer({
      sendAnswer: { status: 409, body: refusalBody({ relayId: RELAY_ID, relayWithdrawn: false }) },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--reply-to', 'self');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([`Relay registered: ${RELAY_ID}`, REFUSAL_LINE, RELAY_WARNING]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'POST /api/relays',
      `POST /api/worktrees/${WT}/send`,
    ]);
    expect(server.requests.some((r) => r.path.includes('/cancel'))).toBe(false);
  });

  it('ask --async with relayWithdrawn false warns once about the relay and sends no cancel [先に赤]', async () => {
    server = createFakeServer({
      sendAnswer: { status: 409, body: refusalBody({ relayId: RELAY_ID, relayWithdrawn: false }) },
    });

    await runAsk(WT, MESSAGE, '--instance', 'codex', '--async');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([REFUSAL_LINE, RELAY_WARNING]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'POST /api/relays',
      `POST /api/worktrees/${WT}/send`,
    ]);
    expect(server.requests.some((r) => r.path.includes('/cancel'))).toBe(false);
  });

  it('send --reply-to --note --auto-yes withdraws Auto-Yes and closes the note after the refusal line [先に赤]', async () => {
    server = createFakeServer({
      sendAnswer: { status: 409, body: refusalBody({ relayId: RELAY_ID, relayWithdrawn: true }) },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--reply-to', 'self', '--note', NOTE, '--auto-yes');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([
      'Auto-yes enabled.',
      `Relay registered: ${RELAY_ID}`,
      `Note kept in mem: ${ITEM_ID}`,
      REFUSAL_LINE,
      AUTO_YES_WITHDRAWN,
    ]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `GET /api/worktrees/${WT}/auto-yes?cliToolId=codex&instanceId=codex`,
      `POST /api/worktrees/${WT}/auto-yes`,
      'POST /api/relays',
      `POST /api/worktrees/${ME}/mem/items`,
      `POST /api/worktrees/${WT}/send`,
      `GET /api/worktrees/${WT}/auto-yes?cliToolId=codex&instanceId=codex`,
      `POST /api/worktrees/${WT}/auto-yes?expectedGrantId=${GRANT_ID}`,
      `POST /api/worktrees/${ME}/mem/items/${ITEM_ID}/close`,
    ]);
    const close = server.requests.find((r) => r.path.endsWith('/close'));
    expect(close?.body).toBe(JSON.stringify({ instanceId: 'claude', reason: 'send_not_sent' }));
  });

  it('send --auto-yes alone keeps the existing stays-on warning and sends no disarm [先に赤]', async () => {
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--auto-yes');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual(['Auto-yes enabled.', REFUSAL_LINE, AUTO_YES_STAYS_ON]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `POST /api/worktrees/${WT}/auto-yes`,
      `POST /api/worktrees/${WT}/send`,
    ]);
  });

  it('send --role with roleSettings.saved true says only that the role setting stayed saved [先に赤]', async () => {
    server = createFakeServer({
      sendAnswer: {
        status: 409,
        body: refusalBody({ roleSettings: { saved: true, stored: { state: 'role', roleId: 'role-1', roleName: 'reviewer' } } }),
      },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--role', 'reviewer');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([REFUSAL_LINE, ROLE_SAVED_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/roles',
      `POST /api/worktrees/${WT}/send`,
    ]);
  });

  it('send --register --role reports the roster row left behind and sends no delete request [先に赤]', async () => {
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runSend(WT, MESSAGE, '--instance', 'codex-2', '--agent', 'codex', '--register', '--role', 'reviewer');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual(['Instance registered in roster: codex-2', REFUSAL_LINE, ROSTER_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex-2&cliTool=codex`,
      'GET /api/roles',
      `GET /api/worktrees/${WT}/instances/roles`,
      `POST /api/worktrees/${WT}/instances/roles`,
      `POST /api/worktrees/${WT}/send`,
    ]);
    expect(server.requests.some((r) => r.method === 'DELETE')).toBe(false);
    expect(server.requests.some((r) => r.method === 'PATCH' && r.path === `/api/worktrees/${WT}`)).toBe(false);
  });

  it('send --register --role with the roster row already there leaves no notice and no write [先に赤]', async () => {
    fakeRoleRoster = [EXISTING_ROLE_INSTANCE];
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runSend(WT, MESSAGE, '--instance', 'codex-2', '--agent', 'codex', '--register', '--role', 'reviewer');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex-2&cliTool=codex`,
      'GET /api/roles',
      `GET /api/worktrees/${WT}/instances/roles`,
      `POST /api/worktrees/${WT}/send`,
    ]);
    expect(
      server.requests.some((r) => r.method === 'POST' && r.path === `/api/worktrees/${WT}/instances/roles`)
    ).toBe(false);
  });

  it('send --register --role that loses instance_exists leaves no notice [先に赤]', async () => {
    fakeRoleCreateAnswer = { status: 409, body: { error: 'instance_exists' } };
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runSend(WT, MESSAGE, '--instance', 'codex-2', '--agent', 'codex', '--register', '--role', 'reviewer');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex-2&cliTool=codex`,
      'GET /api/roles',
      `GET /api/worktrees/${WT}/instances/roles`,
      `POST /api/worktrees/${WT}/instances/roles`,
      `POST /api/worktrees/${WT}/send`,
    ]);
  });

  it('send --role 503 SESSION_STARTING keeps the full role-saved note and exit 99 [対照]', async () => {
    server = createFakeServer({
      sendAnswer: {
        status: 503,
        body: {
          error: 'starting',
          code: 'SESSION_STARTING',
          sendOutcome: 'not_sent',
          roleSettings: { saved: true },
        },
      },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--role', 'reviewer');

    expect(runError).toBeNull();
    expect(exitCode).toBe(99);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([
      'Note: The role setting stayed saved, so after a restart the message can be sent again without --role.',
      NOT_SENT_NOTE,
      'Error: Server error: starting',
    ]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/roles',
      `POST /api/worktrees/${WT}/send`,
    ]);
  });
});

describe('Issue #4863: the mark header is on CLI /send requests by default', () => {
  it('send carries the mark header and leaves its body unchanged [先に赤]', async () => {
    await runSend(WT, MESSAGE, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBeUndefined();
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual(['Message sent.']);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `POST /api/worktrees/${WT}/send`,
    ]);
    const sent = server.requests[2];
    expect(sent?.headers).toEqual(MARK_HEADERS);
    expect(sent?.body).toBe(JSON.stringify({ content: MESSAGE, cliToolId: 'codex', instanceId: 'codex' }));
  });

  it('ask carries the mark header and leaves its body unchanged [先に赤]', async () => {
    await runAsk(WT, MESSAGE, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBe(0);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([
      'Message sent. Waiting for the reply...',
      `Completed: ${WT} (basis=scraper_ready)`,
      REPLY_NOT_COLLECTED,
    ]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/asks/capabilities',
      `POST /api/worktrees/${WT}/send`,
      `GET /api/worktrees/${WT}/current-output?instance=codex&observe=1`,
    ]);
    const sent = server.requests[3];
    expect(sent?.headers).toEqual(MARK_HEADERS);
    expect(sent?.body).toBe(JSON.stringify({ content: MESSAGE, cliToolId: 'codex', instanceId: 'codex' }));
  });

  it('ask --async carries the mark header and leaves its body unchanged [先に赤]', async () => {
    await runAsk(WT, MESSAGE, '--instance', 'codex', '--async');

    expect(runError).toBeNull();
    expect(exitCode).toBe(0);
    expect(stdout()).toEqual([RELAY_ID]);
    expect(stderr()).toEqual([ASYNC_ACK]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'POST /api/relays',
      `POST /api/worktrees/${WT}/send`,
    ]);
    const sent = server.requests[5];
    expect(sent?.headers).toEqual(MARK_HEADERS);
    expect(sent?.body).toBe(
      JSON.stringify({ content: MESSAGE, cliToolId: 'codex', instanceId: 'codex', relayId: RELAY_ID })
    );
  });

  it('send --contract carries the mark header and still passes with 201 [先に赤]', async () => {
    await runSend(WT, '--contract', CONTRACT_PATH, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBeUndefined();
    expect(stdout()).toEqual([TASK_ID]);
    expect(stderr()).toEqual([`Task created: ${TASK_ID}`, 'Message sent.']);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `POST /api/worktrees/${WT}/tasks`,
      `POST /api/worktrees/${WT}/send`,
      `PATCH /api/tasks/${TASK_ID}`,
    ]);
    const sent = server.requests[3];
    expect(sent?.headers).toEqual(MARK_HEADERS);
    expect(sent?.body).toBe(
      JSON.stringify({ content: 'goal from the contract', cliToolId: 'codex', instanceId: 'codex' })
    );
  });
});

describe('Issue #4863: --allow-extra-session removes the mark and keeps the body', () => {
  it('send --allow-extra-session omits the mark header and still passes with 201 [先に赤]', async () => {
    await runSend(WT, MESSAGE, '--instance', 'codex', '--allow-extra-session');

    expect(runError).toBeNull();
    expect(exitCode).toBeUndefined();
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual(['Message sent.']);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `POST /api/worktrees/${WT}/send`,
    ]);
    const sent = server.requests[2];
    expect(sent?.headers).toEqual(PLAIN_HEADERS);
    expect(sent?.body).toBe(JSON.stringify({ content: MESSAGE, cliToolId: 'codex', instanceId: 'codex' }));
  });

  it('ask --allow-extra-session omits the mark header and still passes with 201 [先に赤]', async () => {
    await runAsk(WT, MESSAGE, '--instance', 'codex', '--allow-extra-session');

    expect(runError).toBeNull();
    expect(exitCode).toBe(0);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([
      'Message sent. Waiting for the reply...',
      `Completed: ${WT} (basis=scraper_ready)`,
      REPLY_NOT_COLLECTED,
    ]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'GET /api/asks/capabilities',
      `POST /api/worktrees/${WT}/send`,
      `GET /api/worktrees/${WT}/current-output?instance=codex&observe=1`,
    ]);
    const sent = server.requests[3];
    expect(sent?.headers).toEqual(PLAIN_HEADERS);
    expect(sent?.body).toBe(JSON.stringify({ content: MESSAGE, cliToolId: 'codex', instanceId: 'codex' }));
  });

  it('send sends the same raw body with and without the mark header [先に赤]', async () => {
    await runSend(WT, MESSAGE, '--instance', 'codex');
    const marked = sendPosts()[0];
    resetCapture();
    await runSend(WT, MESSAGE, '--instance', 'codex', '--allow-extra-session');
    const plain = sendPosts()[1];

    expect(marked?.headers).toEqual(MARK_HEADERS);
    expect(plain?.headers).toEqual(PLAIN_HEADERS);
    expect(marked?.body).toBe(JSON.stringify({ content: MESSAGE, cliToolId: 'codex', instanceId: 'codex' }));
    expect(plain?.body).toBe(marked?.body);
  });

  it('ask --async sends the same raw body with and without the mark header [先に赤]', async () => {
    await runAsk(WT, MESSAGE, '--instance', 'codex', '--async');
    const marked = sendPosts()[0];
    resetCapture();
    await runAsk(WT, MESSAGE, '--instance', 'codex', '--async', '--allow-extra-session');
    const plain = sendPosts()[1];

    expect(marked?.headers).toEqual(MARK_HEADERS);
    expect(plain?.headers).toEqual(PLAIN_HEADERS);
    expect(marked?.body).toBe(
      JSON.stringify({ content: MESSAGE, cliToolId: 'codex', instanceId: 'codex', relayId: RELAY_ID })
    );
    expect(plain?.body).toBe(marked?.body);
  });
});

describe('Issue #4863: requests outside CLI /send never carry the mark header', () => {
  it('respond sends no mark header on any of its requests [対照]', async () => {
    await runRespond(WT, 'yes', '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBeUndefined();
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual(['Response sent.']);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `GET /api/worktrees/${WT}/current-output?cliTool=codex&instance=codex`,
      `POST /api/worktrees/${WT}/prompt-response`,
    ]);
    expect(server.requests.map((r) => r.headers)).toEqual([
      CAPABILITIES_HEADERS,
      PLAIN_HEADERS,
      PLAIN_HEADERS,
      PLAIN_HEADERS,
    ]);
  });

  it('send puts the mark header on /send only, not on its relay, auto-yes, mem, task or roster requests [先に赤]', async () => {
    await runSend(
      WT,
      '--contract', CONTRACT_PATH,
      '--instance', 'codex-2',
      '--agent', 'codex',
      '--auto-yes',
      '--reply-to', 'self',
      '--note', NOTE,
      '--register'
    );

    expect(runError).toBeNull();
    expect(exitCode).toBeUndefined();
    expect(stdout()).toEqual([TASK_ID]);
    expect(stderr()).toEqual([
      `Task created: ${TASK_ID}`,
      'Auto-yes enabled.',
      `Relay registered: ${RELAY_ID}`,
      `Note kept in mem: ${ITEM_ID}`,
      'Message sent.',
      'Instance registered in roster: codex-2',
    ]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex-2&cliTool=codex`,
      `GET /api/worktrees/${WT}/resolve-target?instance=codex-2&cliTool=codex`,
      `POST /api/worktrees/${WT}/tasks`,
      `GET /api/worktrees/${WT}/auto-yes?cliToolId=codex&instanceId=codex-2`,
      `POST /api/worktrees/${WT}/auto-yes`,
      'POST /api/relays',
      `POST /api/worktrees/${ME}/mem/items`,
      `POST /api/worktrees/${WT}/send`,
      `PATCH /api/tasks/${TASK_ID}`,
      `GET /api/worktrees/${WT}`,
      `PATCH /api/worktrees/${WT}`,
    ]);
    const sent = sendPosts();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headers).toEqual(MARK_HEADERS);
    expect(server.requests.filter((r) => r !== sent[0]).every((r) => !(MARK_HEADER in r.headers))).toBe(true);
  });
});

describe('Issue #4863: ask --headless never calls /send and ignores the allow flag', () => {
  it('ask --headless runs the fake agy and makes no /send request [対照]', async () => {
    await runAsk(WT, MESSAGE, '--instance', 'antigravity', '--headless');

    expect(runError).toBeNull();
    expect(exitCode).toBe(0);
    expect(stdout()).toEqual([AGY_RESPONSE]);
    expect(stderr()).toEqual([`conversation: ${AGY_CONVERSATION}`]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=antigravity`,
      'GET /api/worktrees?includeStatus=0',
    ]);
    expect(server.requests.some((r) => r.method === 'POST' && r.path.endsWith('/send'))).toBe(false);
    expect(agyLaunches()).toEqual([`-p ${MESSAGE} --output-format json`]);
  });

  it('ask --headless --allow-extra-session ignores the flag and still makes no /send request [先に赤]', async () => {
    await runAsk(WT, MESSAGE, '--instance', 'antigravity', '--headless', '--allow-extra-session');

    expect(runError).toBeNull();
    expect(exitCode).toBe(0);
    expect(stdout()).toEqual([AGY_RESPONSE]);
    expect(stderr()).toEqual([`conversation: ${AGY_CONVERSATION}`]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=antigravity`,
      'GET /api/worktrees?includeStatus=0',
    ]);
    expect(server.requests.some((r) => r.method === 'POST' && r.path.endsWith('/send'))).toBe(false);
    expect(agyLaunches()).toEqual([`-p ${MESSAGE} --output-format json`]);
  });
});

describe('Issue #4863: exit 36 is used only when the answer proves not_sent', () => {
  it('ExtraSessionExitCode.REFUSED is 36 [先に赤]', () => {
    const named = (cliTypes as unknown as Record<string, unknown>).ExtraSessionExitCode as
      | Record<string, unknown>
      | undefined;
    expect(named?.REFUSED).toBe(36);
  });

  it('no other CLI *ExitCode table holds 36 [対照]', () => {
    const others: string[] = [];
    for (const [name, value] of Object.entries(cliTypes as unknown as Record<string, unknown>)) {
      if (!name.endsWith('ExitCode') || name === 'ExtraSessionExitCode') continue;
      if (value === null || typeof value !== 'object') continue;
      for (const [key, code] of Object.entries(value as Record<string, unknown>)) {
        if (code === 36) others.push(`${name}.${key}`);
      }
    }
    expect(others).toEqual([]);
  });

  const NON_PROOF_CASES: Array<[string, SendAnswer, string[]]> = [
    [
      'sendOutcome unknown is exit 99 [先に赤]',
      {
        status: 409,
        body: { error: REFUSAL_ERROR, code: 'EXTRA_SESSION_REFUSED', sendOutcome: 'unknown', refusal: { ...REFUSAL } },
      },
      [UNKNOWN_NOTE, SERVER_ERROR_LINE],
    ],
    [
      'sendOutcome missing is exit 99 [先に赤]',
      {
        status: 409,
        body: { error: REFUSAL_ERROR, code: 'EXTRA_SESSION_REFUSED', refusal: { ...REFUSAL } },
      },
      [UNPROVEN_NOTE, SERVER_ERROR_LINE],
    ],
    [
      'sendOutcome unknown word is exit 99 [先に赤]',
      {
        status: 409,
        body: { error: REFUSAL_ERROR, code: 'EXTRA_SESSION_REFUSED', sendOutcome: 'maybe', refusal: { ...REFUSAL } },
      },
      [UNPROVEN_NOTE, SERVER_ERROR_LINE],
    ],
    [
      'a 409 that is not JSON is exit 99 [対照]',
      { status: 409, raw: '<html><body>upstream error</body></html>', contentType: 'text/html' },
      [UNPROVEN_NOTE, UNEXPECTED_STATUS_LINE],
    ],
    [
      'sendOutcome not_sent with a conflicting ask state is exit 99 [先に赤]',
      {
        status: 409,
        body: {
          error: REFUSAL_ERROR,
          code: 'EXTRA_SESSION_REFUSED',
          sendOutcome: 'not_sent',
          refusal: { ...REFUSAL },
          ask: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            state: 'pending',
            reason: null,
            sendState: 'sent',
          },
        },
      },
      [UNPROVEN_NOTE, SERVER_ERROR_LINE],
    ],
    [
      'sendOutcome not_sent served as text/html is exit 99 [先に赤]',
      {
        status: 409,
        raw: JSON.stringify({
          error: REFUSAL_ERROR,
          code: 'EXTRA_SESSION_REFUSED',
          sendOutcome: 'not_sent',
          refusal: { ...REFUSAL },
        }),
        contentType: 'text/html',
      },
      [UNPROVEN_NOTE, SERVER_ERROR_LINE],
    ],
  ];

  it.each(NON_PROOF_CASES)('%s', async (_title, sendAnswer, expectedStderr) => {
    server = createFakeServer({ sendAnswer });

    await runSend(WT, MESSAGE, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBe(99);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual(expectedStderr);
  });

  it('control: SEND_TARGET_CHANGED with not_sent stays exit 34 [対照]', async () => {
    server = createFakeServer({
      sendAnswer: {
        status: 409,
        body: { error: 'target changed', code: 'SEND_TARGET_CHANGED', sendOutcome: 'not_sent' },
      },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBe(34);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([NOT_SENT_NOTE, 'Error: target changed']);
  });

  it('control: TOOL_POLICY_DENIED stays exit 33 [対照]', async () => {
    server = createFakeServer({
      sendAnswer: {
        status: 409,
        body: {
          error: 'refused by the tool policy',
          code: 'TOOL_POLICY_DENIED',
          policy: {
            tool: 'antigravity',
            operation: 'send',
            origin: 'unknown',
            reason: 'ANTIGRAVITY_CONSUMER_TERMS',
            declaration: 'personal',
            links: {
              terms: 'https://antigravity.google/terms',
              faq: 'https://antigravity.google/docs/faq',
            },
          },
          sendOutcome: 'not_sent',
        },
      },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBe(33);
    expect(stdout()).toEqual([]);
    expect(stderr()[0]).toMatch(/^Error \[TOOL_POLICY_DENIED\]: /);
  });
});

describe('Issue #4863: help names the allow flag and exit 36', () => {
  it('send --help mentions --allow-extra-session and 36 [先に赤]', () => {
    const help = helpText(createSendCommand());
    const lines = help.split('\n');
    expect(lines.some((line) => line.includes('--allow-extra-session'))).toBe(true);
    expect(lines.some((line) => /\b36\b/.test(line))).toBe(true);
  });

  it('ask --help mentions --allow-extra-session and 36 [先に赤]', () => {
    const help = helpText(createAskCommand());
    const lines = help.split('\n');
    expect(lines.some((line) => line.includes('--allow-extra-session'))).toBe(true);
    expect(lines.some((line) => /\b36\b/.test(line))).toBe(true);
  });

  it('ask --help says --allow-extra-session is ignored with --headless [先に赤]', () => {
    const flat = helpText(createAskCommand()).replace(/\s+/g, ' ');
    const windows = [...flat.matchAll(/--allow-extra-session/g)].map((match) => {
      const start = match.index ?? 0;
      return flat.slice(Math.max(0, start - 160), start + 320);
    });
    expect(windows.some((part) => /ignor|no effect|not used|unused/i.test(part) && part.includes('--headless'))).toBe(true);
  });
});

describe('Issue #4863: cleanup failures, contract failure, missing relayWithdrawn and handleApiError', () => {
  const cleanupRequestLines = [
    'GET /api/capabilities',
    `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
    `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
    `GET /api/worktrees/${WT}/auto-yes?cliToolId=codex&instanceId=codex`,
    `POST /api/worktrees/${WT}/auto-yes`,
    'POST /api/relays',
    `POST /api/worktrees/${ME}/mem/items`,
    `POST /api/worktrees/${WT}/send`,
    `GET /api/worktrees/${WT}/auto-yes?cliToolId=codex&instanceId=codex`,
    `POST /api/worktrees/${WT}/auto-yes?expectedGrantId=${GRANT_ID}`,
    `POST /api/worktrees/${ME}/mem/items/${ITEM_ID}/close`,
  ];

  it('send keeps cleaning up and exits 36 when the Auto-Yes disarm request answers 500 [先に赤]', async () => {
    fakeAutoYesDisarmAnswer = { status: 500, body: { error: 'boom' } };
    server = createFakeServer({
      sendAnswer: { status: 409, body: refusalBody({ relayId: RELAY_ID, relayWithdrawn: true }) },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--reply-to', 'self', '--note', NOTE, '--auto-yes');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([
      'Auto-yes enabled.',
      `Relay registered: ${RELAY_ID}`,
      `Note kept in mem: ${ITEM_ID}`,
      REFUSAL_LINE,
      `Warning: Auto-Yes stays on (the request to turn it off failed). To turn it off: commandmate auto-yes ${WT} --disable --instance codex`,
    ]);
    expect(requestLines()).toEqual(cleanupRequestLines);
  });

  it('send keeps cleaning up and exits 36 when closing the note answers 500 [先に赤]', async () => {
    fakeNoteCloseAnswer = { status: 500, body: { error: 'boom' } };
    server = createFakeServer({
      sendAnswer: { status: 409, body: refusalBody({ relayId: RELAY_ID, relayWithdrawn: true }) },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--reply-to', 'self', '--note', NOTE, '--auto-yes');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([
      'Auto-yes enabled.',
      `Relay registered: ${RELAY_ID}`,
      `Note kept in mem: ${ITEM_ID}`,
      REFUSAL_LINE,
      AUTO_YES_WITHDRAWN,
      `Warning: could not close the note ${ITEM_ID}; it closes once its relay is withdrawn.`,
    ]);
    expect(requestLines()).toEqual(cleanupRequestLines);
  });

  it('send --contract refused with 36 marks the created task failed once [先に赤]', async () => {
    server = createFakeServer({ sendAnswer: { status: 409, body: refusalBody() } });

    await runSend(WT, '--contract', CONTRACT_PATH, '--instance', 'codex');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([TASK_ID]);
    expect(stderr()).toEqual([`Task created: ${TASK_ID}`, REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `POST /api/worktrees/${WT}/tasks`,
      `POST /api/worktrees/${WT}/send`,
      `PATCH /api/tasks/${TASK_ID}`,
    ]);
    const patches = server.requests.filter((r) => r.method === 'PATCH' && r.path === `/api/tasks/${TASK_ID}`);
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toBe(JSON.stringify({ status: 'failed' }));
  });

  it('send --reply-to self with no relayWithdrawn in the refusal says nothing about the relay [対照]', async () => {
    server = createFakeServer({
      sendAnswer: { status: 409, body: refusalBody({ relayId: RELAY_ID }) },
    });

    await runSend(WT, MESSAGE, '--instance', 'codex', '--reply-to', 'self');

    expect(runError).toBeNull();
    expect(exitCode).toBe(36);
    expect(stdout()).toEqual([]);
    expect(stderr()).toEqual([`Relay registered: ${RELAY_ID}`, REFUSAL_LINE]);
    expect(requestLines()).toEqual([
      'GET /api/capabilities',
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      `GET /api/worktrees/${WT}/resolve-target?instance=codex`,
      'POST /api/relays',
      `POST /api/worktrees/${WT}/send`,
    ]);
    expect(server.requests.some((r) => r.path.includes('/cancel'))).toBe(false);
  });

  it('handleApiError returns 36 only for EXTRA_SESSION_REFUSED with sendOutcome not_sent [先に赤]', () => {
    expect(handleApiError(null, 409, { code: 'EXTRA_SESSION_REFUSED', error: 'refused', sendOutcome: 'not_sent' }).exitCode).toBe(36);
    expect(handleApiError(null, 409, { code: 'EXTRA_SESSION_REFUSED', error: 'refused', sendOutcome: 'unknown' }).exitCode).toBe(99);
    expect(handleApiError(null, 409, { code: 'EXTRA_SESSION_REFUSED', error: 'refused' }).exitCode).toBe(99);
  });
});
