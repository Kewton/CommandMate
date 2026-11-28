/**
 * Issue #4492 PR1: the CLI's relay creation says which session opened it
 * (`openedBy`), for the server's observation log only.
 *
 * I-CLI: the field is added when the caller's identity can be read from its own
 * environment, and left out when it cannot — and neither case changes what the
 * command prints or which exit code it gives. The server uses the value only in
 * the `relay-request-parent` line; the ledger row and the answer are the same.
 *
 * A new file, on purpose: the existing CLI suites pin the relay body exactly, and
 * those assertions must stay as they are (the "no identity" rows here are the
 * control that keeps them true).
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreFetch } from '../../../helpers/mock-api';
import { ExitCode } from '../../../../src/cli/types';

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

describe('the relay creation carries who opened it, when it can be read (I-CLI, #4492)', () => {
  it('a session identity in the environment rides along as openedBy', async () => {
    process.env.CM_WORKTREE_ID = ME;
    process.env.CM_INSTANCE_ID = MY_INSTANCE;
    process.env.CM_CLI_TOOL = 'claude';
    const calls = mockRoutes();

    await runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']);

    const body = relayCall(calls)?.body as Record<string, unknown>;
    expect(body.openedBy).toEqual({ worktreeId: ME, instanceId: MY_INSTANCE });
    // The rest of the body is what it was.
    expect(body).toMatchObject({
      from: { worktreeId: 'wt-a', instanceId: 'claude' },
      to: { worktreeId: 'wt-b', instanceId: 'codex' },
      allowRelayChain: false,
      bind: true,
    });
  });

  it('a tool-named identity with no instance id is that tool\'s primary instance, as whoami reads it', async () => {
    process.env.CM_WORKTREE_ID = ME;
    process.env.CM_CLI_TOOL = 'copilot';
    const calls = mockRoutes();

    await runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']);

    expect((relayCall(calls)?.body as Record<string, unknown>).openedBy).toEqual({
      worktreeId: ME,
      instanceId: 'copilot',
    });
  });

  it('with nothing to read the field is absent, and the body is exactly what it was', async () => {
    const calls = mockRoutes();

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

  it('a worktree alone names no session, so the field is left out', async () => {
    // The verification gates set CM_WORKTREE_ID for every command; alone it is
    // not an identity (no instance and no tool), so a gate's children stay as they were.
    process.env.CM_WORKTREE_ID = ME;
    const calls = mockRoutes();

    await runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']);

    expect(relayCall(calls)?.body).not.toHaveProperty('openedBy');
  });

  it('an identity that exists only in the tmux session name is left out, and costs no extra request', async () => {
    // The deliberate gap: the field is read from the launch-line environment only,
    // so a claude session (which carries none) is not read from tmux. The relay
    // creation makes no `/api/worktrees` call of its own.
    process.env.TMUX = '/tmp/tmux-0/default,1,0';
    const calls = mockRoutes();

    await runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']);

    expect(relayCall(calls)?.body).not.toHaveProperty('openedBy');
    expect(calls.some((call) => call.url.includes('/api/worktrees?'))).toBe(false);
  });

  it('the launch-line correlation variables count, as whoami reads them', async () => {
    // The `CM_AGENT_*` spelling the server puts on an agent's launch line.
    process.env.CM_AGENT_WORKTREE_ID = ME;
    process.env.CM_AGENT_INSTANCE_ID = 'codex-2';
    process.env.CM_AGENT_TOOL = 'codex';
    const calls = mockRoutes();

    await runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']);

    expect((relayCall(calls)?.body as Record<string, unknown>).openedBy).toEqual({
      worktreeId: ME,
      instanceId: 'codex-2',
    });
  });

  it('the output and the exit code are the same with and without the field', async () => {
    process.env.CM_WORKTREE_ID = ME;
    process.env.CM_INSTANCE_ID = MY_INSTANCE;
    process.env.CM_CLI_TOOL = 'claude';
    mockRoutes();
    const withIdentity = await runUntilExit(() => runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']));
    const withIdentitySaid = said();

    clearOutput();
    for (const name of IDENTITY_ENV) delete process.env[name];
    mockRoutes();
    const withoutIdentity = await runUntilExit(() => runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']));
    const withoutIdentitySaid = said();

    expect(withIdentity).toBe(withoutIdentity);
    expect(withIdentitySaid).toEqual(withoutIdentitySaid);
  });

  it('a refused relay keeps its exit code and its sentence, with the field on the body', async () => {
    process.env.CM_WORKTREE_ID = ME;
    process.env.CM_INSTANCE_ID = MY_INSTANCE;
    mockRoutes([
      ...ROUTES.filter((route) => route !== RELAY_CREATED),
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

    const code = await runUntilExit(() => runSend(['wt-b', 'do the thing', '--reply-to', 'wt-a@claude']));

    expect(code).toBe(ExitCode.CONFIG_ERROR);
    expect(said().stderr).toContain('arrived over a relay');
  });
});
