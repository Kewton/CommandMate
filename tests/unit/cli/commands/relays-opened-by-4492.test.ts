/**
 * Issue #4492 PR1: the CLI's relay creation says which session opened it
 * (`openedBy`), for the server's observation log only.
 *
 * ## What the field means (review a P2-4 / P2-5)
 *
 * It is not read from the environment. Only `--reply-to self` names the session
 * this command is running in, and that case has ALREADY resolved it — so the
 * value is that resolved endpoint, and an explicit `--reply-to <wt>@<instance>`
 * (somebody else's name) carries no `openedBy` at all. No environment variable is
 * consulted, no `whoami` is run, and no request is added (the run makes exactly
 * the calls it made before).
 *
 * I-CLI still holds: whether the field is there or not, the command prints the
 * same thing and exits with the same code, and the body is otherwise identical.
 *
 * The row named "the environment does not decide it" is the guard for the change:
 * `--reply-to self` resolves its sender from `CM_*` because that IS how a session
 * knows itself, but a value that did not come from that resolution never becomes
 * `openedBy` — which is the shape `relay-reply-to-2377.test.ts` runs in.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `tmux display-message` answers a CommandMate session name, and nothing else is
 * a real subprocess. The identity a `--reply-to self` resolves then comes from
 * the session-name path, which is the one that asks the server a question.
 */
const fakeTmux = vi.hoisted(() => ({ name: 'mcbd-0a1b2c3d-claude-wt-me' }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawnSync: ((command: string, args: string[]) =>
      command === 'tmux' && args[0] === 'display-message'
        ? { status: 0, stdout: `${fakeTmux.name}\n`, stderr: '', pid: 1, output: [], signal: null }
        : { status: 1, stdout: '', stderr: '', pid: 1, output: [], signal: null }) as unknown as typeof actual.spawnSync,
  };
});
import { restoreFetch } from '../../../helpers/mock-api';
import { ExitCode, WaitExitCode } from '../../../../src/cli/types';

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

const RELAY_ID = '11111111-2222-4333-8444-555555555555';
const ME = 'wt-me';
const MY_INSTANCE = 'claude-2';

/** Every variable `resolveSessionIdentity` may read, saved and cleared per test. */
const IDENTITY_ENV = [
  'TMUX',
  'CM_WORKTREE_ID',
  'CM_AGENT_WORKTREE_ID',
  'CM_INSTANCE_ID',
  'CM_AGENT_INSTANCE_ID',
  'CM_CLI_TOOL',
  'CM_AGENT_TOOL',
];

let saved: Record<string, string | undefined>;

interface Route {
  match: string;
  method?: string;
  response: { status: number; data: unknown };
}

const CAPABILITIES: Route = {
  match: '/api/capabilities',
  method: 'GET',
  response: {
    status: 200,
    data: { serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] },
  },
};

function resolveTarget(worktreeId: string, instanceId: string, cliToolId: string): Route {
  return {
    match: `/api/worktrees/${worktreeId}/resolve-target`,
    method: 'GET',
    response: { status: 200, data: { cliToolId, instanceId, resolvedBy: 'server', conflict: null } },
  };
}

const RELAY_CREATED: Route = {
  match: '/api/relays',
  method: 'POST',
  response: { status: 201, data: { relay: { id: RELAY_ID, state: 'pending', bindMode: 'bound' }, bindMode: 'bound' } },
};

const SEND_OK: Route = {
  match: '/send',
  method: 'POST',
  response: { status: 201, data: { id: 'm1', role: 'user', content: 'hi' } },
};

const ROUTES: Route[] = [
  CAPABILITIES,
  resolveTarget('wt-a', 'claude', 'claude'),
  resolveTarget('wt-b', 'codex', 'codex'),
  RELAY_CREATED,
  SEND_OK,
];

function mockRoutes(routes: Route[] = ROUTES): Array<{ url: string; method: string; body: unknown }> {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (!url.includes('/api/capabilities')) {
      calls.push({
        url,
        method,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
    }
    const route = routes.find(
      (candidate) => url.includes(candidate.match) && (candidate.method ?? 'POST').toUpperCase() === method
    );
    if (!route) return Promise.reject(new Error(`unexpected request: ${method} ${url}`));
    const { status, data } = route.response;
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      redirected: false,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve(data),
      text: () => Promise.resolve(JSON.stringify(data)),
    });
  }) as unknown as typeof fetch;
  return calls;
}

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

async function runUntilExit(run: () => Promise<void>): Promise<number | undefined> {
  let firstCode: number | undefined;
  mockExit.mockImplementation(((code?: number) => {
    const resolved = typeof code === 'number' ? code : 0;
    if (firstCode === undefined) firstCode = resolved;
    throw new ExitSignal(resolved);
  }) as never);
  try {
    await run();
  } catch (error) {
    if (!(error instanceof ExitSignal)) throw error;
  } finally {
    mockExit.mockImplementation((() => {}) as never);
  }
  return firstCode;
}

async function runSend(argv: string[]): Promise<void> {
  const { createSendCommand } = await import('../../../../src/cli/commands/send');
  await createSendCommand().parseAsync(['node', 'send', ...argv]);
}

const relayCall = (calls: ReturnType<typeof mockRoutes>) =>
  calls.find((candidate) => candidate.url.includes('/api/relays'));

/** What the command said, in both streams, so the two runs can be compared. */
function said(): { stdout: string; stderr: string } {
  return {
    stdout: mockConsoleLog.mock.calls.map((call) => call.map(String).join(' ')).join('\n'),
    stderr: mockConsoleError.mock.calls.map((call) => call.map(String).join(' ')).join('\n'),
  };
}

function clearOutput(): void {
  mockConsoleLog.mockClear();
  mockConsoleError.mockClear();
}

/** `--reply-to self` needs an identity: the ordinary way is the launch line. */
function asSelf(): void {
  process.env.CM_WORKTREE_ID = ME;
  process.env.CM_INSTANCE_ID = MY_INSTANCE;
  process.env.CM_CLI_TOOL = 'claude';
}

beforeEach(() => {
  saved = {};
  for (const name of IDENTITY_ENV) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  clearOutput();
  mockExit.mockClear();
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  restoreFetch();
  mockExit.mockClear();
  clearOutput();
});

describe('the relay creation carries who opened it, when this command resolved that itself (I-CLI, #4492)', () => {
  it('--reply-to self: the resolved session rides along as openedBy', async () => {
    asSelf();
    const calls = mockRoutes();

    await runSend(['wt-b', 'do the thing', '--reply-to', 'self']);

    const body = relayCall(calls)?.body as Record<string, unknown>;
    expect(body.openedBy).toEqual({ worktreeId: ME, instanceId: MY_INSTANCE });
    // The rest of the body is what it was, and `from` carries no extra field.
    expect(body).toEqual({
      from: { worktreeId: ME, instanceId: MY_INSTANCE },
      to: { worktreeId: 'wt-b', instanceId: 'codex' },
      allowRelayChain: false,
      bind: true,
      openedBy: { worktreeId: ME, instanceId: MY_INSTANCE },
    });
  });

  it('an explicit --reply-to is somebody else\'s name: no openedBy, and the body is exactly what it was', async () => {
    asSelf();
    const calls = mockRoutes([
      CAPABILITIES,
      resolveTarget('wt-a', 'claude', 'claude'),
      resolveTarget('wt-b', 'codex', 'codex'),
      RELAY_CREATED,
      SEND_OK,
    ]);

    await runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']);

    const body = relayCall(calls)?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('openedBy');
    expect(body).toEqual({
      from: { worktreeId: 'wt-a', instanceId: 'claude' },
      to: { worktreeId: 'wt-b', instanceId: 'codex' },
      allowRelayChain: false,
      bind: true,
    });
  });

  it('the environment does not decide it: a CM_* value that self did not resolve never becomes openedBy', async () => {
    process.env.CM_WORKTREE_ID = 'some-other-worktree';
    process.env.CM_INSTANCE_ID = 'some-other-instance';
    process.env.CM_CLI_TOOL = 'codex';
    const calls = mockRoutes([
      CAPABILITIES,
      resolveTarget('wt-a', 'claude', 'claude'),
      resolveTarget('wt-b', 'codex', 'codex'),
      RELAY_CREATED,
      SEND_OK,
    ]);

    await runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']);

    expect(relayCall(calls)?.body).not.toHaveProperty('openedBy');
  });

  it('no extra request is made: the relay path asks only what it asked before', async () => {
    asSelf();
    const calls = mockRoutes();

    await runSend(['wt-b', 'do the thing', '--reply-to', 'self']);

    // capabilities (not recorded), the worker's resolve-target, the relay, the send.
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /api/capabilities',
      'GET /api/worktrees/wt-b/resolve-target',
      'POST /api/relays',
      'POST /api/worktrees/wt-b/send',
    ].filter((entry) => !entry.endsWith('/api/capabilities')));
    expect(calls.some((call) => call.url.includes('/api/worktrees?'))).toBe(false);
  });

  it('the output and the exit code are the same with and without the field', async () => {
    asSelf();
    mockRoutes();
    const withSelf = await runUntilExit(() => runSend(['wt-b', 'do the thing', '--reply-to', 'self']));
    const withSelfSaid = said();

    clearOutput();
    mockRoutes([
      CAPABILITIES,
      resolveTarget('wt-a', 'claude', 'claude'),
      resolveTarget('wt-b', 'codex', 'codex'),
      RELAY_CREATED,
      SEND_OK,
    ]);
    const withExplicit = await runUntilExit(() => runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']));
    const withExplicitSaid = said();

    expect(withSelf).toBe(withExplicit);
    expect(withSelfSaid.stderr).toBe(withExplicitSaid.stderr);
    expect(withSelfSaid.stdout).toBe(withExplicitSaid.stdout);
  });

  it('a refused relay keeps its exit code and its sentence, with the field on the body', async () => {
    asSelf();
    const calls = mockRoutes([
      CAPABILITIES,
      resolveTarget('wt-b', 'codex', 'codex'),
      {
        match: '/api/relays',
        method: 'POST',
        response: {
          status: 409,
          data: {
            error: 'The last message this session was given arrived over a relay',
            code: 'RELAY_CHAIN_BLOCKED',
          },
        },
      },
    ]);

    const code = await runUntilExit(() => runSend(['wt-b', 'do the thing', '--reply-to', 'self']));

    expect(code).toBe(ExitCode.CONFIG_ERROR);
    expect(said().stderr).toContain('arrived over a relay');
    // Review b P3: the field really was on the body the server refused.
    expect((relayCall(calls)?.body as Record<string, unknown>).openedBy).toEqual({
      worktreeId: ME,
      instanceId: MY_INSTANCE,
    });
  });

  it('--reply-to self with no identity at all is exit 2 before any relay request', async () => {
    const calls = mockRoutes();

    const code = await runUntilExit(() => runSend(['wt-b', 'do the thing', '--reply-to', 'self']));

    expect(code).toBe(ExitCode.CONFIG_ERROR);
    expect(calls.some((call) => call.url.includes('/api/relays'))).toBe(false);
  });

  it('a deadline while `self` is being resolved stays exit 124, and is not read as "no identity" (review a P1)', async () => {
    // Without `CM_*`, `--reply-to self` reads the tmux session name and then asks
    // for the worktree list to split a `-<n>` suffix. Here that list never
    // answers and the command's deadline ends it. A catch that swallowed the
    // deadline would answer "not inside a session" (exit 2) and send no relay —
    // the wrong verdict about the wrong thing.
    process.env.TMUX = '1';

    global.fetch = vi.fn((url: string) => {
      if (String(url).includes('/api/capabilities')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: () => Promise.resolve({ serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] }),
          text: () => Promise.resolve('{}'),
        } as unknown as Response);
      }
      // Neither the worktree list nor anything else ever answers.
      return new Promise(() => undefined);
    }) as unknown as typeof fetch;

    const { createAskCommand } = await import('../../../../src/cli/commands/ask');
    const code = await runUntilExit(async () => {
      await createAskCommand().parseAsync([
        'node', 'ask', 'wt-b', 'do the thing', '--async', '--reply-to', 'self', '--timeout', '1',
      ]);
    });

    expect(code).toBe(WaitExitCode.TIMEOUT);
  }, 20_000);
});
