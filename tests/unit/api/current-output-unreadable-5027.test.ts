/**
 * `GET current-output` and the terminal push, while tmux does not answer
 * (Issue #5027).
 *
 * The route, the payload builder, the tools and `tmux.ts` are the product; the
 * tmux below them is the guards' stand-in, wrapped so that one chosen command
 * does not answer. "Did not answer" comes in the shapes the process boundary has
 * for it: exit 0 with nothing and `child.killed` set, a rejection by SIGTERM,
 * and a refused connection. A fault that is only ever an exception would pass on
 * a product that never looks at `killed`.
 *
 * Every row has a worktree of its own and starts from an empty capture cache: a
 * cached screen would answer in place of the tmux that does not.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NextRequest } from 'next/server';
import type { WebSocket } from 'ws';

type Shape = 'exit 0 and killed' | 'SIGTERM' | 'refused';

type ExecPromise = Promise<{ stdout: string; stderr: string }> & { child: { killed: boolean } };

const rig = vi.hoisted(() => {
  const optionsWithValue = ['-L', '-S', '-f', '-c', '-T'];

  function subcommandOf(argv: string[]): string {
    let index = 0;
    while (index < argv.length && argv[index].startsWith('-') && argv[index] !== '-V') {
      index += optionsWithValue.includes(argv[index]) ? 2 : 1;
    }
    return argv[index] ?? '';
  }

  function failed(code: number | null, signal: string | null, killed: boolean, stderr: string): ExecPromise {
    const error = Object.assign(new Error(`Command failed\n${stderr}`), { code, signal, killed, stdout: '', stderr });
    const promise: Promise<{ stdout: string; stderr: string }> = Promise.reject(error);
    return Object.assign(promise, { child: { killed } });
  }

  function unanswered(shape: Shape): ExecPromise {
    switch (shape) {
      case 'exit 0 and killed':
        return Object.assign(Promise.resolve({ stdout: '', stderr: '' }), { child: { killed: true } });
      case 'SIGTERM':
        return failed(null, 'SIGTERM', true, '');
      case 'refused':
        return failed(1, null, false, 'error connecting to /tmp/nonexistent-5027/default (Permission denied)');
    }
  }

  return {
    subcommandOf,
    failed,
    unanswered,
    /** How the chosen command does not answer, or null while everything does. */
    shape: null as Shape | null,
    /** The one command that does not answer. */
    only: '',
    /** How often it did not. */
    unansweredCount: 0,
    /** Commands nothing here should send. They are failed, never run. */
    unknown: [] as string[],
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  type Starter = ((...args: unknown[]) => unknown) &
    Record<symbol, (...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>;
  const baseExecFile = base.execFile as Starter;
  const baseExec = base.exec as Starter;

  /** Commands that only read; the stand-in below answers them. */
  const reads = (subcommand: string): boolean =>
    ['-V', 'has-session', 'display-message', 'capture-pane'].includes(subcommand) ||
    subcommand.startsWith('list-') ||
    subcommand.startsWith('show-');

  /** The answer given here, or null to let the stand-in answer. */
  const intercept = (file: string, argv: string[]): ExecPromise | null => {
    if (file !== 'tmux' && !file.endsWith('/tmux')) return null;
    const subcommand = rig.subcommandOf(argv);
    if (!reads(subcommand)) {
      rig.unknown.push(argv.join(' '));
      return rig.failed(1, null, false, `unknown command: ${subcommand}`);
    }
    if (rig.shape !== null && rig.only === subcommand) {
      rig.unansweredCount += 1;
      return rig.unanswered(rig.shape);
    }
    return null;
  };
  const withChild = (answer: Promise<{ stdout: string; stderr: string }>): ExecPromise =>
    Object.assign(answer, { child: { killed: false } });

  const execFile = Object.assign((...args: unknown[]) => baseExecFile(...args), {
    [promisify.custom]: (...args: unknown[]) =>
      intercept(String(args[0]), Array.isArray(args[1]) ? args[1].map(String) : []) ??
      withChild(baseExecFile[promisify.custom](...args)),
  });
  const exec = Object.assign((...args: unknown[]) => baseExec(...args), {
    [promisify.custom]: (...args: unknown[]) => {
      const [file = '', ...argv] = String(args[0]).trim().split(/\s+/);
      return intercept(file, argv) ?? withChild(baseExec[promisify.custom](...args));
    },
  });
  return { ...base, execFile, exec, default: { ...base, execFile, exec } };
});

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
      mockDb = null;
    },
  };
});

// The control-mode transport holds a long-lived `tmux -C` client. No row uses
// it; it is replaced so that none can start one.
const transport = vi.hoisted(() => ({
  subscribe: vi.fn(),
  sendInput: vi.fn(),
  resize: vi.fn(),
  getSubscriberCount: () => 0,
  captureSnapshot: vi.fn(),
}));
vi.mock('@/lib/tmux/control-mode-tmux-transport', () => ({
  getControlModeTmuxTransport: () => transport,
}));

import { GET } from '@/app/api/worktrees/[id]/current-output/route';
import { buildCompositeKey } from '@/lib/auto-yes-state';
import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { upsertWorktree } from '@/lib/db';
import { closeDbInstance, setMockDb } from '@/lib/db/db-instance';
import { runMigrations } from '@/lib/db/db-migrations';
import { __resetTerminalBroadcastState, broadcastTerminalSnapshot } from '@/lib/realtime/terminal-broadcast';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';
import { resetSessionStartingState } from '@/lib/session/session-starting-state';
import { clearLastKnownStatuses, observeStatusEvidence, peekLastKnownStatus } from '@/lib/session/status-evidence';
import { clearLegacyAliasesForTests } from '@/lib/tmux/legacy-session-alias';
import { resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { resetCacheForTesting } from '@/lib/tmux/tmux-capture-cache';
import { __internal } from '@/lib/ws-server';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import { fakeTmux } from '@tests/unit/guards/fake-tmux-child-process';
import { AXES, expectedFor } from './current-output-unreadable-5027.oracle';
import type { Door, Fault, Observed, Tool } from './current-output-unreadable-5027.oracle';

registerIsolatedAgentHooksDir('current-output-unreadable-5027');

vi.setConfig({ testTimeout: 30_000 });

const SERVER_PATH = '/nonexistent-5027/this-server';
const OTHER_SERVER_PATH = '/nonexistent-5027/other-server';

/** A screen each tool draws while it is running. */
const SCREENS: Record<Tool, string> = {
  claude: '❯ ',
  codex: readFileSync(join(__dirname, '../../fixtures/codex-dialogs-0157/approval.txt'), 'utf-8'),
};

/** The command that does not answer, and how. The other rows are true answers. */
const UNANSWERED: Partial<Record<Fault, { only: string; shape: Shape }>> = {
  'owner-exit0': { only: 'display-message', shape: 'exit 0 and killed' },
  'owner-signal': { only: 'display-message', shape: 'SIGTERM' },
  'has-signal': { only: 'has-session', shape: 'SIGTERM' },
  'screen-exit0': { only: 'capture-pane', shape: 'exit 0 and killed' },
  'screen-signal': { only: 'capture-pane', shape: 'SIGTERM' },
  'screen-denied': { only: 'capture-pane', shape: 'refused' },
};

let db: Database.Database;

/** Let fire-and-forget work finish before reading what it did. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A worktree whose session is as the row has it. */
function prepareSession(worktreeId: string, tool: Tool, fault: Fault): void {
  upsertWorktree(db, {
    id: worktreeId,
    name: worktreeId,
    path: `${SERVER_PATH}/${worktreeId}`,
    repositoryPath: SERVER_PATH,
    repositoryName: 'this-server',
    cliToolId: tool,
  });
  if (fault === 'absent') return;
  const session = resolveSessionName(tool, worktreeId);
  fakeTmux.addSession(session, `${fault === 'foreign' ? OTHER_SERVER_PATH : SERVER_PATH}/${worktreeId}`);
  fakeTmux.setPane(session, SCREENS[tool]);
}

/** A tab watching the worktree; returns the terminal frames pushed to it. */
function watchingTab(worktreeId: string): () => Array<{ isRunning: boolean }> {
  __internal.resetStateForTest();
  const send = vi.fn();
  const ws = { readyState: 1, send } as unknown as WebSocket;
  __internal.registerClientForTest(ws);
  __internal.handleMessage(ws, { type: 'subscribe', worktreeId });
  return () =>
    send.mock.calls
      .map((call) => JSON.parse(String(call[0])) as { type?: string; data?: { type?: string; isRunning: boolean } })
      .filter((event) => event.type === 'broadcast' && event.data?.type === 'terminal_snapshot')
      .map((event) => ({ isRunning: event.data!.isRunning }));
}

async function overHttp(worktreeId: string, tool: Tool): Promise<Omit<Observed, 'lastKnown'>> {
  const response = await GET(
    new NextRequest(`http://localhost:3000/api/worktrees/${worktreeId}/current-output?cliTool=${tool}`),
    { params: Promise.resolve({ id: worktreeId }) }
  );
  const body = (await response.json()) as { code?: string; isRunning?: boolean };
  return { status: response.status, code: body.code ?? '-', isRunning: body.isRunning ?? '-', sent: 0 };
}

async function pushed(worktreeId: string, tool: Tool): Promise<Omit<Observed, 'lastKnown'>> {
  const frames = watchingTab(worktreeId);
  await broadcastTerminalSnapshot(worktreeId, tool);
  await settle();
  const seen = frames();
  return { status: '-', code: '-', isRunning: seen[0]?.isRunning ?? '-', sent: seen.length };
}

const DOORWAYS: Record<Door, (worktreeId: string, tool: Tool) => Promise<Omit<Observed, 'lastKnown'>>> = {
  http: overHttp,
  push: pushed,
};

beforeEach(() => {
  rig.shape = null;
  rig.only = '';
  rig.unansweredCount = 0;
  rig.unknown.length = 0;
  fakeTmux.reset();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  resetForeignSessionWarningsForTesting();
  resetCacheForTesting();
  clearLastKnownStatuses();
  resetSessionStartingState();
  resetSessionLaunchFlightsForTest();
  __resetTerminalBroadcastState();

  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  setMockDb(db);
});

afterEach(async () => {
  await settle();
  __internal.resetStateForTest();
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  closeDbInstance();
  db.close();

  // Last, so that a row that fails here has been cleaned up after all the same.
  expect(rig.unknown).toStrictEqual([]);
});

defineTableTest<Observed>({
  name: 'a screen that tmux does not answer for is not handed out as an answer (Issue #5027)',
  axes: AXES,
  oracle: expectedFor,
  run: async (row) => {
    const door = row.door as Door;
    const tool = row.tool as Tool;
    const fault = row.fault as Fault;
    const worktreeId = `wt-5027-${door}-${tool}-${fault}`;
    prepareSession(worktreeId, tool, fault);

    const key = buildCompositeKey(worktreeId, tool);
    observeStatusEvidence(key, { status: 'ready', reason: 'input_prompt', evidence: 'positive' });
    if (peekLastKnownStatus(key) === null) throw new Error('前提: the last known status was not recorded');

    const unanswered = UNANSWERED[fault];
    if (unanswered !== undefined) {
      rig.only = unanswered.only;
      rig.shape = unanswered.shape;
    }
    const seen = await DOORWAYS[door](worktreeId, tool);
    if (unanswered !== undefined && rig.unansweredCount === 0) {
      throw new Error(`前提: ${unanswered.only} was never asked, so nothing was left unanswered`);
    }

    return { ...seen, lastKnown: peekLastKnownStatus(key) === null ? 'dropped' : 'kept' };
  },
});
