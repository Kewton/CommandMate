/**
 * The CLI says when Auto-Yes is on for a tool it does not support (Issue #3823).
 *
 *  - `auto-yes --enable` and `send --auto-yes` print one `Warning:` line and still
 *    exit 0; nothing beside it says questions or permissions are answered;
 *  - it is read off the server's answer: against a server older than the field,
 *    which may still answer that tool, the CLI says what it said;
 *  - `ls` and `instances` print `unsupported`, `--json` carries the reason, and
 *    every other tool's row keeps its shape.
 *
 * And when the server's settings stop a tool (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`):
 * the same `Warning:` and exit 0, `stopped` in both lists, and `wait` names the
 * reason on a confirmation, but ends on no confirmation that is not there.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import Database from 'better-sqlite3';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import type { Worktree } from '@/types/models';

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
    setMockDb: (db: Database.Database) => { mockDb = db; },
    closeDbInstance: () => { mockDb?.close(); mockDb = null; },
  };
});

vi.mock('@/lib/tmux/session-ownership', async (importOriginal) =>
  (await import('@tests/unit/tmux/name-only-session-ownership')).nameOnlySessionOwnership(importOriginal)
);

vi.mock('@/lib/polling/auto-yes-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/polling/auto-yes-manager')>();
  return {
    ...actual,
    startAutoYesPolling: vi.fn(() => ({ started: true })),
    stopAutoYesPolling: vi.fn(() => true),
    stopAutoYesPollingByWorktree: vi.fn(() => 0),
  };
});

vi.mock('@/lib/hooks/pending-decision-recheck', () => ({
  recheckPendingDecisions: vi.fn(async () => ({ examined: 0, delivered: 0, skipped: 0, reason: 'no-pending' })),
}));

import { GET, POST } from '@/app/api/worktrees/[id]/auto-yes/route';
import { GET as RESOLVE_TARGET } from '@/app/api/worktrees/[id]/resolve-target/route';
import { GET as CAPABILITIES } from '@/app/api/capabilities/route';
import { clearAllAutoYesStates } from '@/lib/polling/auto-yes-manager';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import { describeNotAnswering } from '../../../../src/cli/commands/auto-yes';
import { formatRestartReleaseNotice } from '../../../../src/cli/commands/wait-notices';

const WT = 'wt-cli-3823';
const HOUR_MS = 3_600_000;
const NOT_SUPPORTED = 'tool-not-supported';
const STOPPED = 'stopped-by-operator';
const GATE_ENV = 'CM_AUTOYES_DIALOG_GATE';
const originalGateEnv = process.env[GATE_ENV];
const originalFetch = global.fetch;

let db: Database.Database;
let mockExit: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let consoleLogSpy: ReturnType<typeof vi.spyOn>;

const stderrLines = (): string[] => consoleErrorSpy.mock.calls.map((args: unknown[]) => String(args[0]));
const stdout = (): string => String(consoleLogSpy.mock.calls.at(-1)?.[0]);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(async () => {
  delete process.env[GATE_ENV];
  db = new Database(':memory:');
  runMigrations(db);
  const { setMockDb } = await import('@/lib/db/db-instance');
  setMockDb(db);
  upsertWorktree(db, {
    id: WT,
    name: 'main',
    path: '/nonexistent-3823/wt',
    repositoryPath: '/nonexistent-3823',
    repositoryName: 'repo',
    cliToolId: 'claude',
  } as Worktree);
  clearAllAutoYesStates();
  clearAutoYesPolicyCache();
  vi.clearAllMocks();
  mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  if (originalGateEnv === undefined) delete process.env[GATE_ENV];
  else process.env[GATE_ENV] = originalGateEnv;
  global.fetch = originalFetch;
  clearAllAutoYesStates();
  clearAutoYesPolicyCache();
  const { closeDbInstance } = await import('@/lib/db/db-instance');
  closeDbInstance();
  vi.restoreAllMocks();
});

describe('[#3823] commandmate auto-yes --enable against the real route', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      const params = { params: Promise.resolve({ id: WT }) };
      if (url.pathname === '/api/capabilities') return CAPABILITIES() as unknown as Response;
      if (url.pathname.endsWith('/resolve-target')) {
        return RESOLVE_TARGET(new NextRequest(url, { method: 'GET' }), params) as unknown as Response;
      }
      if (url.pathname.endsWith('/auto-yes')) {
        const method = (init?.method ?? 'GET').toUpperCase();
        const request = new NextRequest(url, { method, body: init?.body as string | undefined });
        return (method === 'POST' ? POST(request, params) : GET(request, params)) as unknown as Response;
      }
      throw new Error(`unexpected request: ${url.pathname}`);
    }) as unknown as typeof fetch;
  });

  async function runAutoYes(...args: string[]): Promise<void> {
    const { createAutoYesCommand } = await import('../../../../src/cli/commands/auto-yes');
    await createAutoYesCommand().parseAsync(['node', 'auto-yes', WT, '--enable', ...args]);
  }

  it.each(['gemini', 'vibe-local'])('%s: turned on, one Warning, exit 0', async (tool) => {
    await runAutoYes('--agent', tool);

    const lines = stderrLines();
    expect(lines).toContain(`Auto-yes enabled for ${WT} (${tool}).`);
    const warnings = lines.filter((line) => line.startsWith('Warning:'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`does not support ${tool}`);
    expect(mockExit).not.toHaveBeenCalled();
  });

  it('gemini under an asked-for mode: nothing says how questions are answered', async () => {
    await runAutoYes('--agent', 'gemini', '--answer-mode', 'careful');

    expect(stderrLines()).toHaveLength(2);
    expect(stderrLines().join('\n')).not.toMatch(/careful|recommended/);
  });

  it.each(['claude', 'command-code'])('control: %s prints no warning', async (tool) => {
    await runAutoYes('--agent', tool);

    expect(stderrLines()).toEqual([`Auto-yes enabled for ${WT} (${tool}).`]);
    expect(mockExit).not.toHaveBeenCalled();
  });

  it.each([
    ['claude', 'claude=stop'],
    ['command-code', '*=stop'],
  ])('%s under %s: turned on, one Warning that says how to undo it, exit 0', async (tool, setting) => {
    process.env[GATE_ENV] = setting;
    await runAutoYes('--agent', tool, '--answer-mode', 'careful');

    const lines = stderrLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`Auto-yes enabled for ${WT} (${tool}).`);
    expect(lines[1]).toMatch(/^Warning: /);
    expect(lines[1]).toContain(`stopped for ${tool} by the server's settings`);
    expect(lines[1]).toContain(GATE_ENV);
    expect(lines[1]).toContain('restart the server');
    expect(lines[1]).not.toMatch(/does not support|careful|recommended/);
    expect(mockExit).not.toHaveBeenCalled();
  });
});

describe('[#3823] describeNotAnswering', () => {
  it('says nothing for an answer without the field (an older server, another tool)', () => {
    expect(describeNotAnswering(undefined)).toBeNull();
    expect(describeNotAnswering({ cliToolId: 'gemini' })).toBeNull();
  });

  it('names a reason this build does not know, and judges nothing', () => {
    const line = describeNotAnswering({ cliToolId: 'claude', notAnswering: 'a-later-reason' });
    expect(line).toMatch(/^Warning: /);
    expect(line).toContain('(a-later-reason)');
    expect(line).not.toContain('does not support');
  });
});

describe('[#3823] formatRestartReleaseNotice', () => {
  it('says what happened and how to turn it on again, and promises no answer', () => {
    const data = {
      cliToolId: 'gemini',
      autoYes: { enabled: false, expiresAt: null, stopReason: 'server-restart' },
    } as unknown as Parameters<typeof formatRestartReleaseNotice>[1];
    expect(formatRestartReleaseNotice(WT, data)).toBe(
      `  auto-yes was released by a server restart on ${WT} (it is not turned back on automatically); ` +
        `re-enable it with \`commandmate auto-yes ${WT} --enable --instance gemini\` if this session should still have it on.`
    );
  });
});

describe('[#3823] commandmate send --auto-yes', () => {
  function stubSend(autoYesBody: Record<string, unknown>): void {
    global.fetch = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/auto-yes')) return jsonResponse(200, autoYesBody);
      if (url.pathname.endsWith('/send')) return jsonResponse(201, { id: 'msg-1', role: 'user' });
      throw new Error(`unexpected request: ${url.pathname}`);
    }) as unknown as typeof fetch;
  }

  async function runSend(): Promise<void> {
    const { createSendCommand } = await import('../../../../src/cli/commands/send');
    await createSendCommand().parseAsync(['node', 'send', WT, 'hello', '--auto-yes']);
  }

  it('warns once, still sends and exits 0', async () => {
    stubSend({
      enabled: true,
      expiresAt: 1,
      answerMode: 'recommended',
      cliToolId: 'gemini',
      contractPolicy: { taskId: 'task-1', mode: 'off', allowPromptTypes: [], denyPatternCount: 0 },
      notAnswering: NOT_SUPPORTED,
    });

    await runSend();

    const lines = stderrLines();
    const warnings = lines.filter((line) => line.startsWith('Warning:'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('does not support gemini');
    expect(lines).toContain('Auto-yes enabled.');
    expect(lines).toContain('Message sent.');
    expect(mockExit).not.toHaveBeenCalled();
  });

  it('stopped by the server\'s settings: warns once, still sends and exits 0', async () => {
    stubSend({ enabled: true, expiresAt: 1, answerMode: 'recommended', cliToolId: 'claude', notAnswering: STOPPED });

    await runSend();

    const lines = stderrLines();
    expect(lines.filter((line) => line.startsWith('Warning:'))).toEqual([expect.stringContaining('stopped for claude')]);
    expect(lines).toContain('Message sent.');
    expect(mockExit).not.toHaveBeenCalled();
  });

  it('a server older than the field: what it printed before', async () => {
    stubSend({ enabled: true, expiresAt: 1, cliToolId: 'gemini' });

    await runSend();

    expect(stderrLines()).toEqual(['Auto-yes enabled.', 'Message sent.']);
  });
});

/**
 * What an entry of the two responses reads as in `ls` and `instances`. A reason a
 * later server sends is still a reason: neither may show it as Auto-Yes answering.
 */
const LATER_REASON = 'some-later-reason';
const COUNTDOWN = /^\d+:\d\d(:\d\d)?$/;
const READINGS: ReadonlyArray<{ name: string; entry: Record<string, unknown>; ls: string | RegExp; instances: string }> = [
  { name: 'the reason this build knows', entry: { notAnswering: NOT_SUPPORTED }, ls: 'unsupported', instances: 'unsupported' },
  { name: 'stopped by the operator', entry: { notAnswering: STOPPED }, ls: 'stopped', instances: 'stopped' },
  {
    name: 'stopped by the operator under a contract that stops it',
    entry: { notAnswering: STOPPED, blockedByContract: true },
    ls: 'stopped',
    instances: 'stopped',
  },
  {
    name: 'off, stopped by the operator',
    entry: { enabled: false, expiresAt: null, notAnswering: STOPPED },
    ls: 'off',
    instances: 'no',
  },
  { name: 'another reason', entry: { notAnswering: LATER_REASON }, ls: 'not-answering', instances: 'not-answering' },
  {
    name: 'the known reason under a contract that stops it',
    entry: { notAnswering: NOT_SUPPORTED, blockedByContract: true },
    ls: 'unsupported',
    instances: 'unsupported',
  },
  {
    name: 'another reason under a contract that stops it',
    entry: { notAnswering: LATER_REASON, blockedByContract: true },
    ls: 'not-answering',
    instances: 'not-answering',
  },
  { name: 'no reason', entry: {}, ls: COUNTDOWN, instances: 'yes' },
  { name: 'no reason under a contract that stops it', entry: { blockedByContract: true }, ls: 'blocked', instances: 'blocked' },
  { name: 'a reason that is not a string (true)', entry: { notAnswering: true }, ls: COUNTDOWN, instances: 'yes' },
  { name: 'a reason that is not a string (null)', entry: { notAnswering: null }, ls: COUNTDOWN, instances: 'yes' },
  {
    name: 'off, with the known reason',
    entry: { enabled: false, expiresAt: null, notAnswering: NOT_SUPPORTED },
    ls: 'off',
    instances: 'no',
  },
  {
    name: 'off, with another reason',
    entry: { enabled: false, expiresAt: null, notAnswering: LATER_REASON },
    ls: 'off',
    instances: 'no',
  },
];

describe('[#3823] ls', () => {
  const armed = (extra: Record<string, unknown> = {}) => ({ enabled: true, expiresAt: Date.now() + HOUR_MS, ...extra });
  const unsupported = () => armed({ notAnswering: NOT_SUPPORTED });

  async function runLs(
    autoYesByInstance: Record<string, unknown>,
    cliToolId = 'claude',
    ...args: string[]
  ): Promise<string> {
    const row = {
      id: WT,
      name: 'main',
      cliToolId,
      isSessionRunning: false,
      isWaitingForResponse: false,
      isProcessing: false,
      autoYesByInstance,
      sessionStatusByInstance: {},
    };
    global.fetch = vi.fn(async () => jsonResponse(200, { worktrees: [row], repositories: [] })) as unknown as typeof fetch;
    const { createLsCommand } = await import('../../../../src/cli/commands/ls');
    await createLsCommand().parseAsync(['node', 'ls', ...args]);
    return stdout();
  }

  /** The last cell of the one data row. ` (<instanceId>)` survives: one space, not two. */
  const cell = (out: string): string => out.split('\n')[2].trimEnd().split(/\s{2,}/).at(-1)!;

  it('prints unsupported, with no time left', async () => {
    expect(cell(await runLs({ gemini: unsupported() }, 'gemini'))).toBe('unsupported');
  });

  it('unsupported comes before blocked: no contract would change it', async () => {
    const both = armed({ notAnswering: NOT_SUPPORTED, blockedByContract: true });
    expect(cell(await runLs({ gemini: both }, 'gemini'))).toBe('unsupported');
  });

  it('claude and gemini both on: gemini is the one named', async () => {
    expect(cell(await runLs({ claude: armed(), gemini: unsupported() }))).toBe('unsupported (gemini)');
  });

  it('control: claude alone keeps its countdown, and a contract still reads blocked', async () => {
    expect(cell(await runLs({ claude: armed() }))).toMatch(/^\d+:\d\d(:\d\d)?$/);
    expect(cell(await runLs({ claude: armed({ blockedByContract: true }) }))).toBe('blocked');
  });

  it('a server older than the field: the countdown, as before', async () => {
    expect(cell(await runLs({ gemini: armed() }, 'gemini'))).toMatch(/^\d+:\d\d(:\d\d)?$/);
  });

  it.each(READINGS)('$name', async ({ entry, ls }) => {
    const printed = cell(await runLs({ gemini: armed(entry) }, 'gemini'));
    if (typeof ls === 'string') expect(printed).toBe(ls);
    else expect(printed).toMatch(ls);
  });

  it('claude with time left and another instance with another reason: that one is named', async () => {
    const states = { claude: armed(), codex: armed({ notAnswering: LATER_REASON }) };
    expect(cell(await runLs(states))).toBe('not-answering (codex)');
  });

  it('--json carries a reason this build does not know as it came', async () => {
    const rows = JSON.parse(await runLs({ codex: armed({ notAnswering: LATER_REASON }) }, 'codex', '--json')) as Array<{
      autoYesByInstance: Record<string, Record<string, unknown>>;
    }>;
    expect(rows[0].autoYesByInstance.codex.notAnswering).toBe(LATER_REASON);
  });

  it('--json carries the reason, on the unsupported entry only', async () => {
    const rows = JSON.parse(await runLs({ claude: armed(), gemini: unsupported() }, 'claude', '--json')) as Array<{
      autoYesByInstance: Record<string, Record<string, unknown>>;
    }>;
    expect(rows[0].autoYesByInstance.gemini.notAnswering).toBe(NOT_SUPPORTED);
    expect(Object.keys(rows[0].autoYesByInstance.claude).sort()).toEqual(['enabled', 'expiresAt']);
  });
});

describe('[#3823] instances', () => {
  const ROSTER = ['claude', 'antigravity', 'command-code', 'gemini', 'vibe-local'];

  async function runInstances(states: Record<string, unknown>, ...args: string[]): Promise<string> {
    const base = `/api/worktrees/${WT}`;
    global.fetch = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname === base) {
        return jsonResponse(200, {
          id: WT,
          name: 'main',
          agentInstances: ROSTER.map((id, order) => ({ id, cliTool: id, alias: id, order })),
        });
      }
      if (url.pathname === `${base}/current-output`) return jsonResponse(200, { isRunning: false });
      if (url.pathname === `${base}/auto-yes`) return jsonResponse(200, { instances: states });
      throw new Error(`unexpected request: ${url.pathname}`);
    }) as unknown as typeof fetch;
    const { createInstancesCommand } = await import('../../../../src/cli/commands/instances');
    await createInstancesCommand().parseAsync(['node', 'instances', WT, ...args]);
    return stdout();
  }

  const on = (extra: Record<string, unknown> = {}) => ({ enabled: true, expiresAt: Date.now() + HOUR_MS, ...extra });
  const STATES = {
    claude: on(),
    antigravity: on({ blockedByContract: true }),
    'command-code': on(),
    gemini: on({ notAnswering: NOT_SUPPORTED, blockedByContract: true }),
    'vibe-local': { enabled: false, expiresAt: null },
  };

  /** AUTO_YES by instance id. */
  async function autoYesCells(states: Record<string, unknown>): Promise<Record<string, string>> {
    const lines = (await runInstances(states)).split('\n');
    const column = lines[0].indexOf('AUTO_YES');
    return Object.fromEntries(
      ROSTER.map((id) => [id, lines.find((line) => line.startsWith(`${id} `))!.slice(column).split(/\s+/)[0]])
    );
  }

  it.each(READINGS)('$name', async ({ entry, instances }) => {
    expect((await autoYesCells({ gemini: on(entry) })).gemini).toBe(instances);
  });

  it('--json carries a reason this build does not know as it came', async () => {
    const rows = JSON.parse(await runInstances({ claude: on({ notAnswering: LATER_REASON }) }, '--json')) as Array<
      Record<string, unknown>
    >;
    expect(rows.find((r) => r.instanceId === 'claude')).toMatchObject({ autoYes: true, autoYesNotAnswering: LATER_REASON });
  });

  it('AUTO_YES reads yes, blocked, unsupported and no, each on its own row', async () => {
    expect(await autoYesCells(STATES)).toEqual({
      claude: 'yes',
      antigravity: 'blocked',
      'command-code': 'yes',
      gemini: 'unsupported',
      'vibe-local': 'no',
    });
  });

  it('--json keeps autoYes boolean and adds autoYesNotAnswering on that row only', async () => {
    const rows = JSON.parse(await runInstances(STATES, '--json')) as Array<Record<string, unknown>>;
    const row = (id: string) => rows.find((r) => r.instanceId === id)!;

    expect(row('gemini')).toMatchObject({ autoYes: true, autoYesNotAnswering: NOT_SUPPORTED });
    for (const id of ROSTER.filter((candidate) => candidate !== 'gemini')) {
      expect(row(id), id).not.toHaveProperty('autoYesNotAnswering');
    }
  });

  it('a server older than the field: yes, as before', async () => {
    const rows = JSON.parse(await runInstances({ gemini: on() }, '--json')) as Array<Record<string, unknown>>;
    const gemini = rows.find((r) => r.instanceId === 'gemini')!;
    expect(gemini).toMatchObject({ autoYes: true });
    expect(gemini).not.toHaveProperty('autoYesNotAnswering');
  });
});

describe('[#3823] wait, on a tool the server\'s settings stop', () => {
  const PROMPT = {
    type: 'multiple_choice',
    question: 'Do you want to proceed?',
    options: [
      { number: 1, label: 'Yes', isDefault: true },
      { number: 2, label: 'No' },
    ],
    status: 'pending',
  };

  /** copilot's read, a withheld call on record; with or without a confirmation on screen. */
  function stubWait(prompt: boolean): void {
    global.fetch = vi.fn(async () =>
      jsonResponse(200, {
        isRunning: true,
        isPromptWaiting: prompt,
        content: 'row',
        fullOutput: 'row',
        realtimeSnippet: '',
        lineCount: 1,
        lastCapturedLine: 1,
        thinking: !prompt,
        cliToolId: 'copilot',
        isSelectionListActive: false,
        lastServerResponseTimestamp: null,
        serverPollerActive: true,
        sessionStatus: prompt ? 'waiting' : 'running',
        sessionStatusReason: prompt ? 'prompt_detected' : 'thinking_indicator',
        promptData: prompt ? PROMPT : null,
        autoYes: {
          enabled: true,
          expiresAt: Date.now() + HOUR_MS,
          lastSuppression: { reason: STOPPED, mode: null, promptType: 'multiple_choice', at: Date.now() },
        },
      })
    ) as unknown as typeof fetch;
  }

  async function startWait(): Promise<void> {
    const { createWaitCommand } = await import('../../../../src/cli/commands/wait');
    void createWaitCommand().parseAsync(['node', 'wait', WT, '--instance', 'copilot', '--timeout', '600']);
    await vi.advanceTimersByTimeAsync(20_000);
  }

  beforeEach(async () => {
    await import('../../../../src/cli/commands/wait');
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('a confirmation: exit 10, with the reason and what undoes it', async () => {
    stubWait(true);
    await startWait();

    expect(mockExit).toHaveBeenCalledWith(10);
    const said = stderrLines().join('\n');
    expect(said).toContain(`reason=${STOPPED}`);
    expect(said).toContain("the server's settings stop Auto-Yes for this tool");
    expect(said).not.toContain('by contract policy');
  });

  it('a withheld call and no confirmation (copilot asks before every call): it keeps waiting', async () => {
    stubWait(false);
    await startWait();

    expect(mockExit).not.toHaveBeenCalled();
    expect(vi.mocked(global.fetch).mock.calls.length).toBeGreaterThan(1);
  });
});
