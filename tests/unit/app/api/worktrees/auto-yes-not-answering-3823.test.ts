/**
 * The API says when Auto-Yes is on for a tool it does not support (Issue #3823).
 *
 * `notAnswering: 'tool-not-supported'` stands on every answer that says a grant is
 * on: the arming POST, the two 409s that carry the live grant, both GETs and the
 * worktree list. It is there only while the grant is on, and every other tool's
 * answers keep exactly the keys they had. A person's answer over
 * `/prompt-response` is unchanged for the two tools.
 *
 * The same field says `stopped-by-operator` for a tool the operator stopped
 * (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`), on the same answers.
 *
 * Real routes over a real in-memory SQLite and the real Auto-Yes map.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';
import { clearAllAutoYesStates, setAutoYesEnabled } from '@/lib/auto-yes-state';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { Worktree } from '@/types/models';
import { withUsageDeclaration } from '@tests/helpers/usage-declaration';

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
    closeDbInstance: () => {
      mockDb?.close();
      mockDb = null;
    },
  };
});

// No session exists for the arming and the list; the `/prompt-response` cases
// say their tool runs, and record the keys instead of typing them.
vi.mock('@/lib/tmux/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux/tmux')>()),
  listSessions: vi.fn(async () => []),
  hasSession: vi.fn(async () => false),
  getSessionWorkingDirectory: vi.fn(async () => null),
  readSessionIdentity: vi.fn(async () => ({ state: 'absent' })),
  readPaneForeground: async () => 'other' as const,
  capturePane: vi.fn(async () => ''),
  sendKeys: vi.fn(async () => undefined),
  sendSpecialKeys: vi.fn(async () => undefined),
}));
vi.mock('@/lib/tmux/session-ownership', async (importOriginal) =>
  (await import('@tests/unit/tmux/name-only-session-ownership')).nameOnlySessionOwnership(importOriginal)
);
vi.mock('@/lib/session/cli-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session/cli-session')>()),
  captureSessionOutput: vi.fn(async () => ''),
  captureSessionOutputFresh: vi.fn(async () => ''),
}));
vi.mock('@/lib/polling/response-poller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/polling/response-poller')>()),
  startPolling: vi.fn(),
}));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastTerminalSnapshotAfterInteraction: vi.fn(async () => undefined),
}));

// State storage stays real; only the timer-driven poller is stood in for.
vi.mock('@/lib/polling/auto-yes-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/polling/auto-yes-manager')>()),
  startAutoYesPolling: vi.fn(() => ({ started: true })),
  stopAutoYesPolling: vi.fn(() => true),
  stopAutoYesPollingByWorktree: vi.fn(() => 0),
}));
vi.mock('@/lib/hooks/pending-decision-recheck', () => ({
  recheckPendingDecisions: vi.fn(async () => ({ examined: 0, delivered: 0, skipped: 0, reason: 'no-pending' })),
}));

import { GET as getWorktrees } from '@/app/api/worktrees/route';
import { GET as getCurrentOutput } from '@/app/api/worktrees/[id]/current-output/route';
import { GET as getAutoYes, POST as postAutoYes } from '@/app/api/worktrees/[id]/auto-yes/route';
import { POST as promptResponse } from '@/app/api/worktrees/[id]/prompt-response/route';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { captureSessionOutput, captureSessionOutputFresh } from '@/lib/session/cli-session';
import { sendKeys, sendSpecialKeys } from '@/lib/tmux/tmux';

const WT = 'wt-3823';
const HOUR_MS = 3_600_000;
const NOT_SUPPORTED = 'tool-not-supported';
const STOPPED = 'stopped-by-operator';
const GATE_ENV = 'CM_AUTOYES_DIALOG_GATE';
const originalGateEnv = process.env[GATE_ENV];

const UNSUPPORTED = ['gemini', 'vibe-local'] as const;
const OTHERS = ['claude', 'antigravity', 'command-code'] as const;

type Json = Record<string, unknown>;

let db: Database.Database;

// Without a declared plan the tool policy refuses antigravity's Auto-Yes (#4436).
withUsageDeclaration('api-key');

/** The worktree row, with `tool` as its default agent. */
function saveWorktree(tool: CLIToolType): void {
  upsertWorktree(db, {
    id: WT,
    name: WT,
    path: `/nonexistent-3823/${WT}`,
    repositoryPath: '/nonexistent-3823',
    repositoryName: 'repo',
    cliToolId: tool,
  } as Worktree);
}

beforeEach(async () => {
  delete process.env[GATE_ENV];
  vi.clearAllMocks();
  clearAllAutoYesStates();
  clearAutoYesPolicyCache();
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);
  saveWorktree('claude');
  setAgentInstances(
    db,
    WT,
    [...OTHERS, ...UNSUPPORTED].map((tool, order) => ({ id: tool, cliTool: tool, alias: '', order }))
  );
});

afterEach(async () => {
  if (originalGateEnv === undefined) delete process.env[GATE_ENV];
  else process.env[GATE_ENV] = originalGateEnv;
  vi.restoreAllMocks();
  clearAllAutoYesStates();
  clearAutoYesPolicyCache();
  const { closeDbInstance } = await import('@/lib/db/db-instance');
  closeDbInstance();
});

const params = { params: Promise.resolve({ id: WT }) };

async function get(query = ''): Promise<Json> {
  const response = await getAutoYes(new NextRequest(`http://localhost:3000/api/worktrees/${WT}/auto-yes${query}`), params);
  expect(response.status).toBe(200);
  return (await response.json()) as Json;
}

async function post(body: Json, query = ''): Promise<{ status: number; body: Json }> {
  const response = await postAutoYes(
    new NextRequest(`http://localhost:3000/api/worktrees/${WT}/auto-yes${query}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    params
  );
  return { status: response.status, body: (await response.json()) as Json };
}

async function listed(): Promise<Json | undefined> {
  const url = new URL('http://localhost:3000/api/worktrees');
  const request = new Request(url) as unknown as NextRequest;
  Object.defineProperty(request, 'nextUrl', { value: url, configurable: true });
  const response = await getWorktrees(request);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { worktrees: Worktree[] };
  return body.worktrees.find((row) => row.id === WT)?.autoYesByInstance as Json | undefined;
}

const keysOf = (body: Json): string[] => Object.keys(body).sort();

/** The keys an enabled single-target answer has on every tool; written out, not read from the route. */
const ENABLED_KEYS = ['answerMode', 'cliToolId', 'conflict', 'enabled', 'expiresAt', 'grantId', 'instanceId', 'resolvedBy'];

describe.each(UNSUPPORTED)('[#3823] %s: on, and not answering', (tool) => {
  it('the arming POST turns it on and says so', async () => {
    const { status, body } = await post({ enabled: true, cliToolId: tool });

    expect(status).toBe(200);
    expect(body).toMatchObject({ enabled: true, cliToolId: tool, pollingStarted: true, notAnswering: NOT_SUPPORTED });
  });

  it('GET for the tool, and the whole-worktree maps', async () => {
    const { expiresAt } = setAutoYesEnabled(WT, tool, true, HOUR_MS);

    expect(await get(`?cliToolId=${tool}`)).toMatchObject({ enabled: true, notAnswering: NOT_SUPPORTED });
    const whole = await get();
    const entry = { enabled: true, expiresAt, notAnswering: NOT_SUPPORTED };
    expect(whole.instances).toEqual({ [tool]: entry });
    expect(whole.agents).toEqual({ [tool]: entry });
    // The top level is the worktree's default agent, claude, which is off.
    expect(whole).not.toHaveProperty('notAnswering');
  });

  it('as the worktree\'s default agent: the top level of a GET that names no target', async () => {
    saveWorktree(tool);
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    expect(await get()).toMatchObject({ enabled: true, cliToolId: tool, notAnswering: NOT_SUPPORTED });
  });

  it('the worktree list', async () => {
    const { expiresAt } = setAutoYesEnabled(WT, tool, true, HOUR_MS);

    expect(await listed()).toEqual({ [tool]: { enabled: true, expiresAt, notAnswering: NOT_SUPPORTED } });
  });

  it('409 AUTO_YES_ALREADY_ENABLED carries it with the live grant', async () => {
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    const { status, body } = await post({ enabled: true, cliToolId: tool, onlyIfOff: true });

    expect(status).toBe(409);
    expect(body).toMatchObject({ code: 'AUTO_YES_ALREADY_ENABLED', enabled: true, notAnswering: NOT_SUPPORTED });
  });

  it('409 AUTO_YES_GRANT_CHANGED carries it with the live grant', async () => {
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    const { status, body } = await post({ enabled: false, cliToolId: tool }, '?expectedGrantId=another-grant');

    expect(status).toBe(409);
    expect(body).toMatchObject({ code: 'AUTO_YES_GRANT_CHANGED', enabled: true, notAnswering: NOT_SUPPORTED });
  });

  it('is absent once it is off', async () => {
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    const { status, body } = await post({ enabled: false, cliToolId: tool });

    expect(status).toBe(200);
    expect(body).toMatchObject({ enabled: false });
    expect(body).not.toHaveProperty('notAnswering');
    expect(await get(`?cliToolId=${tool}`)).not.toHaveProperty('notAnswering');
    expect((await get()).instances).toEqual({ [tool]: { enabled: false, expiresAt: null } });
  });
});

describe.each(OTHERS)('[#3823] %s keeps the exact shape it had', (tool) => {
  it('POST, GET, the maps and the list', async () => {
    const armed = await post({ enabled: true, cliToolId: tool });
    expect(armed.status).toBe(200);
    expect(keysOf(armed.body)).toEqual([...ENABLED_KEYS, 'contractPolicy', 'pollingStarted'].sort());
    const { expiresAt } = armed.body;

    expect(keysOf(await get(`?cliToolId=${tool}`))).toEqual([...ENABLED_KEYS, 'contractPolicy'].sort());
    const whole = await get();
    expect(whole.instances).toEqual({ [tool]: { enabled: true, expiresAt } });
    expect(whole.agents).toEqual({ [tool]: { enabled: true, expiresAt } });
    expect(await listed()).toEqual({ [tool]: { enabled: true, expiresAt } });
  });

  it('both 409s', async () => {
    setAutoYesEnabled(WT, tool, true, HOUR_MS);
    const keys = [...ENABLED_KEYS, 'code', 'error'].sort();

    const already = await post({ enabled: true, cliToolId: tool, onlyIfOff: true });
    const changed = await post({ enabled: false, cliToolId: tool }, '?expectedGrantId=another-grant');

    expect([already.status, keysOf(already.body)]).toEqual([409, keys]);
    expect([changed.status, keysOf(changed.body)]).toEqual([409, keys]);
  });
});

describe('[#3823] one worktree, a supported and an unsupported tool on', () => {
  it('only the unsupported one is marked', async () => {
    const claude = setAutoYesEnabled(WT, 'claude', true, HOUR_MS);
    const gemini = setAutoYesEnabled(WT, 'gemini', true, HOUR_MS);

    const expected = {
      claude: { enabled: true, expiresAt: claude.expiresAt },
      gemini: { enabled: true, expiresAt: gemini.expiresAt, notAnswering: NOT_SUPPORTED },
    };
    expect((await get()).instances).toEqual(expected);
    expect(await listed()).toEqual(expected);
  });
});

describe.each(UNSUPPORTED)('[#3823] %s: a person still answers', (tool) => {
  const CONFIRMATION = ['Allow execution?', '❯ 1. Yes', '  2. No', ''].join('\n');

  async function respond(cliTool: CLIToolType, answer: string): Promise<{ status: number; body: Json }> {
    vi.spyOn(CLIToolManager.getInstance().getTool(cliTool), 'isRunning').mockResolvedValue(true);
    vi.mocked(captureSessionOutputFresh).mockResolvedValue(CONFIRMATION);
    const request = new NextRequest(`http://localhost:3000/api/worktrees/${WT}/prompt-response`, {
      method: 'POST',
      body: JSON.stringify({ answer, cliTool }),
    });
    const response = await promptResponse(request, params);
    return { status: response.status, body: (await response.json()) as Json };
  }

  it('/prompt-response types the answer, with Auto-Yes on', async () => {
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    const { status, body } = await respond(tool, '2');

    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, answer: '2' });
    const typed = [...vi.mocked(sendKeys).mock.calls, ...vi.mocked(sendSpecialKeys).mock.calls];
    expect(typed.length).toBeGreaterThan(0);
  });
});

describe.each(OTHERS)('[#3823] %s, stopped by the operator', (tool) => {
  describe.each(['own=stop', '*=stop'])('%s', (setting) => {
    beforeEach(() => {
      process.env[GATE_ENV] = setting.replace('own', tool);
    });

    it('the arming POST turns it on and says so', async () => {
      const { status, body } = await post({ enabled: true, cliToolId: tool });

      expect(status).toBe(200);
      expect(body).toMatchObject({ enabled: true, cliToolId: tool, pollingStarted: true, notAnswering: STOPPED });
    });

    it('GET for the tool, the whole-worktree maps and the worktree list', async () => {
      const { expiresAt } = setAutoYesEnabled(WT, tool, true, HOUR_MS);
      const entry = { enabled: true, expiresAt, notAnswering: STOPPED };

      expect(await get(`?cliToolId=${tool}`)).toMatchObject({ enabled: true, notAnswering: STOPPED });
      const whole = await get();
      expect(whole.instances).toEqual({ [tool]: entry });
      expect(whole.agents).toEqual({ [tool]: entry });
      expect(await listed()).toEqual({ [tool]: entry });
    });
  });

  it('the two 409s carry it with the live grant', async () => {
    process.env[GATE_ENV] = `${tool}=stop`;
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    const already = await post({ enabled: true, cliToolId: tool, onlyIfOff: true });
    const changed = await post({ enabled: false, cliToolId: tool }, '?expectedGrantId=another-grant');

    expect(already).toMatchObject({ status: 409, body: { code: 'AUTO_YES_ALREADY_ENABLED', notAnswering: STOPPED } });
    expect(changed).toMatchObject({ status: 409, body: { code: 'AUTO_YES_GRANT_CHANGED', notAnswering: STOPPED } });
  });

  it('is absent while off, and turning it off still works', async () => {
    process.env[GATE_ENV] = `${tool}=stop`;
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    const { status, body } = await post({ enabled: false, cliToolId: tool });

    expect(status).toBe(200);
    expect(body).not.toHaveProperty('notAnswering');
    expect(await get(`?cliToolId=${tool}`)).not.toHaveProperty('notAnswering');
    expect((await get()).instances).toEqual({ [tool]: { enabled: false, expiresAt: null } });
  });

  it.each(['own=legacy', '*=legacy', '*=enforce', 'own=stpo', '*=stop,own=enforce'])('%s: nothing is said', async (setting) => {
    process.env[GATE_ENV] = setting.replace('own', tool);
    const { expiresAt } = setAutoYesEnabled(WT, tool, true, HOUR_MS);

    expect(await get(`?cliToolId=${tool}`)).not.toHaveProperty('notAnswering');
    expect((await get()).instances).toEqual({ [tool]: { enabled: true, expiresAt } });
  });
});

describe('[#3823] what a stop does not say', () => {
  it.each(UNSUPPORTED)('%s stays not supported under *=stop', async (tool) => {
    process.env[GATE_ENV] = `*=stop,${tool}=stop`;
    setAutoYesEnabled(WT, tool, true, HOUR_MS);

    expect(await get(`?cliToolId=${tool}`)).toMatchObject({ notAnswering: NOT_SUPPORTED });
  });

  it('with one of two tools stopped only that one is marked', async () => {
    process.env[GATE_ENV] = 'command-code=stop';
    const claude = setAutoYesEnabled(WT, 'claude', true, HOUR_MS);
    const commandCode = setAutoYesEnabled(WT, 'command-code', true, HOUR_MS);

    expect((await get()).instances).toEqual({
      claude: { enabled: true, expiresAt: claude.expiresAt },
      'command-code': { enabled: true, expiresAt: commandCode.expiresAt, notAnswering: STOPPED },
    });
  });

  // The read the screen repeats every few seconds. It says Auto-Yes is on and not
  // why nothing is answered, so the screen keeps what the answers above told it
  // (`AutoYes-stopped-3823.test.tsx` holds the screen to that).
  it('/current-output says it is on, and leaves the reason to the answers above', async () => {
    process.env[GATE_ENV] = 'claude=stop';
    vi.spyOn(CLIToolManager.getInstance().getTool('claude'), 'isRunning').mockResolvedValue(true);
    vi.mocked(captureSessionOutput).mockResolvedValue('> \n');
    setAutoYesEnabled(WT, 'claude', true, HOUR_MS);

    const response = await getCurrentOutput(
      new NextRequest(`http://localhost:3000/api/worktrees/${WT}/current-output?cliTool=claude`),
      params
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.autoYes).toMatchObject({ enabled: true });
    expect(body.autoYes).not.toHaveProperty('notAnswering');
    expect(body).not.toHaveProperty('notAnswering');
  });
});
