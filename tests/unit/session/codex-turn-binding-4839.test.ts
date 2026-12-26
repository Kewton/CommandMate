/**
 * Issue #4839 (PR-2a), acceptance 9c and the invariants B7–B12 — which conversation
 * a codex seat is in, and its last prompt (U) and send (P).
 *
 * The real hook route, the real `sendUserMessage`, the real terminal route and the
 * real `beginAgentSession` run over an in-memory database; the codex tool is a fake
 * that notes its input start as the shared sender does. No tmux, no server, no home
 * directory of codex.
 *
 * @vitest-environment node
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nameOnlySessionOwnership } from '@tests/unit/tmux/name-only-session-ownership';
import { runMigrations } from '@/lib/db/db-migrations';
import { upsertWorktree } from '@/lib/db';
import { openBoundary, readBoundaryConversation, type OpenBoundaryInput } from '@/lib/db/session-brief-db';
import { setAgentInstances } from '@/lib/db/agent-instances-db';

vi.mock('@/lib/tmux/session-ownership', (importOriginal) => nameOnlySessionOwnership(importOriginal));
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: async () => ({ verdict: 'owned', sessionPath: '/wt' }),
}));
vi.mock('@/lib/session/cli-session', () => ({
  isSessionRunning: async () => true,
  captureSessionOutputFresh: async () => '',
}));
vi.mock('@/lib/session/prompt-waiting-guard', () => ({
  isPromptWaiting: async () => ({ waiting: false }),
  promptWaitingMessage: () => 'waiting',
  PROMPT_WAITING_CODE: 'PROMPT_WAITING',
}));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn(), getActivePollers: () => [] }));
vi.mock('@/lib/assistant-response-saver', () => ({ savePendingAssistantResponse: async () => {} }));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/hooks/agent-event-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/agent-event-service')>()),
  applyAgentStopEvent: async () => ({}),
}));

const dbHolder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => dbHolder.db }));

const tool = vi.hoisted(() => ({ send: null as unknown as (instanceId?: string) => Promise<void> }));
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: (id: string) => ({
        id,
        name: id,
        getSessionName: (worktreeId: string, instanceId?: string) => `mcbd-${id}-${worktreeId}-${instanceId ?? id}`,
        isRunning: async () => true,
        sendMessage: (_worktreeId: string, _text: string, instanceId?: string) => tool.send(instanceId),
      }),
    }),
  },
}));

import { POST as postHook } from '@/app/api/hooks/agent-event/route';
import { POST as postTerminal } from '@/app/api/worktrees/[id]/terminal/route';
import { readCodexTurn, resetCodexTurnRecords } from '@/lib/hooks/sources/codex/turn-record';
import { beginAgentSession } from '@/lib/session/agent-session-lifecycle';
import { clearAgentStopEvents, discardAgentEventState, getLastAgentEvent } from '@/lib/session/agent-event-state';
import {
  countCodexTurnSeats,
  MAX_CODEX_TURN_SEATS,
  noteCodexInputStart,
  resetCodexTurnBindings,
  resolveCodexTurnBinding,
} from '@/lib/session/codex-turn-binding';
import { InputBoundaryRefusedError, noteInputStart } from '@/lib/session/instance-input-lock';
import { sendUserMessage } from '@/lib/session/send-user-message';
import { setBoundaryDatabaseForTest } from '@/lib/session/session-boundary';

const WT = 'wt-4839';
const WT_B = 'wt-4839-b';
const SEATS = ['codex', 'codex-2'] as const;
const EMPTY = { conversationId: null, launchedAt: null, prompt: null, stop: null, inputAt: null };

let db: Database.Database;
let wallMs: number;
/** Real directories, so that a hook with no worktree id is resolved by its `cwd`. */
let root: string;

const tick = (ms = 10_000): number => {
  wallMs += ms;
  vi.setSystemTime(wallMs);
  return wallMs;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  wallMs = 1_800_000_000_000;
  vi.setSystemTime(wallMs);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cm4839-seat-')));
  db = new Database(':memory:');
  runMigrations(db);
  dbHolder.db = db;
  setBoundaryDatabaseForTest(db);
  for (const id of [WT, WT_B]) {
    mkdirSync(join(root, id));
    upsertWorktree(db, { id, name: id, path: join(root, id), repositoryPath: root, repositoryName: 'repo' });
    setAgentInstances(db, id, [
      { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 0 },
      { id: 'codex-2', cliTool: 'codex', alias: 'Codex 2', order: 1 },
    ]);
    for (const instance of SEATS) discardAgentEventState(id, 'codex', instance);
  }
  clearAgentStopEvents();
  resetCodexTurnBindings();
  tool.send = async () => noteInputStart();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setBoundaryDatabaseForTest(undefined);
  db.close();
  rmSync(root, { recursive: true, force: true });
});

/** The relay's body; an undefined field is not sent. */
async function hook(event: string, fields: Record<string, unknown> = {}): Promise<{ status: number; body: unknown }> {
  const body = { tool: 'codex', event, cwd: join(root, WT), worktreeId: WT, instanceId: 'codex', ...fields };
  const response = await postHook(
    new NextRequest('http://localhost/api/hooks/agent-event', { method: 'POST', body: JSON.stringify(body) })
  );
  return { status: response.status, body: await response.json() };
}

const terminal = async (body: Record<string, unknown> = {}) => {
  const response = await postTerminal(
    new NextRequest(`http://localhost/api/worktrees/${WT}/terminal`, {
      method: 'POST',
      body: JSON.stringify({ cliToolId: 'codex', command: 'x', ...body }),
    }),
    { params: Promise.resolve({ id: WT }) }
  );
  return { status: response.status, body: await response.json() };
};

const send = (instanceId?: string, extra: object = {}) =>
  sendUserMessage(db, { worktreeId: WT, content: 'x', cliToolId: 'codex', instanceId, ...extra } as Parameters<
    typeof sendUserMessage
  >[1]);

const seat = (instanceId?: string, worktreeId = WT) => resolveCodexTurnBinding({ worktreeId, instanceId });

/** A restart: the memory is gone, the ledger is not. */
const restart = (): void => resetCodexTurnBindings();

const launch = (instanceId?: string, at = wallMs): void =>
  beginAgentSession({ worktreeId: WT, cliToolId: 'codex', instanceId }, at);

let row = 0;
const openRow = (input: Partial<OpenBoundaryInput>): void => {
  row += 1;
  openBoundary(db, {
    worktreeId: WT,
    instanceId: 'codex',
    cliToolId: 'codex',
    lifetime: { incarnation: null, incarnationToolId: null, incarnationIssuedBy: null, onRoster: true },
    kind: 'launch',
    evidence: 'launch',
    openedAt: row,
    ...input,
  });
};

describe('[#4839 B7] what a hook leaves', () => {
  it('a prompt and a stop that name both: the conversation, U and the stop, with their turn', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    const promptAt = wallMs;
    await hook('stop', { sessionId: 'c1', turnId: 't1' });
    expect(seat('codex')).toMatchObject({
      conversationId: 'c1',
      prompt: { turnId: 't1', at: promptAt },
      stop: { turnId: 't1', at: wallMs },
      inputAt: null,
    });
  });

  it.each([
    ['no instance', { instanceId: undefined }],
    ['no worktree', { worktreeId: undefined }],
    ['neither', { instanceId: undefined, worktreeId: undefined }],
  ])('%s: nothing changes, on an empty seat and on a filled one', async (_name, missing) => {
    await hook('user_prompt_submit', { sessionId: 'c9', turnId: 't9', ...missing });
    expect(countCodexTurnSeats()).toBe(0);
    // It was taken for this worktree all the same (the primary's, without an instance).
    expect(getLastAgentEvent(WT, 'codex')?.sessionId).toBe('c9');
    tick();
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    const before = seat('codex');
    tick();
    await hook('user_prompt_submit', { sessionId: 'c9', turnId: 't9', ...missing });
    tick();
    await hook('stop', { sessionId: 'c9', turnId: 't9', ...missing });
    expect(seat('codex')).toEqual(before);
  });

  it.each([['a-1'], [{ odd: true }], ['x'.repeat(5_000)]])(
    'a subagent’s prompt is not U, whatever its mark looks like (%#)',
    async (agentId) => {
      await hook('user_prompt_submit', { sessionId: 'c1', turnId: 'root' });
      const before = seat('codex');
      tick();
      await hook('user_prompt_submit', { sessionId: 'c1', turnId: 'child', agentId });
      expect(seat('codex')).toEqual(before);
    }
  );

  it('the seat’s prompt right after a subagent’s is U, though the duplicate window drops it', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 'child', agentId: 'a-1' });
    tick(100);
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 'root' });
    expect(seat('codex').prompt).toEqual({ turnId: 'root', at: wallMs });
  });

  it.each([[undefined], [''], [7], ['x'.repeat(129)], ['a b'], [{ id: 't' }]])(
    'a turn id that is not one is none, and the seat does not use the record (%#)',
    async (turnId) => {
      const answer = await hook('user_prompt_submit', { sessionId: 'c1', turnId });
      expect(answer).toEqual({ status: 202, body: { accepted: true } });
      expect(seat('codex').prompt).toEqual({ turnId: null, at: wallMs });
      expect((await readCodexTurn(seat('codex'), { codexHome: '/nonexistent-4839' })).answer).toBe('no_record');
    }
  );

  it('a later prompt that names its turn brings the seat back', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1' });
    tick();
    await hook('stop', { sessionId: 'c1' });
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't2' });
    expect(seat('codex').prompt?.turnId).toBe('t2');
  });

  it('a turn id the relay sent in place of a missing session_id is not a conversation', async () => {
    await hook('user_prompt_submit', { sessionId: 't1', turnId: 't1' });
    expect(seat('codex')).toMatchObject({ conversationId: null, prompt: { turnId: 't1' } });
  });

  it('a dropped copy without a turn id leaves the prompt it copies alone', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    const before = seat('codex');
    tick(100);
    await hook('user_prompt_submit', { sessionId: 'c1' });
    expect(seat('codex')).toEqual(before);
  });

  it('the copy without a turn id came first: the dropped one names the turn', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1' });
    tick(100);
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    expect(seat('codex').prompt?.turnId).toBe('t1');
  });

  it.each(['stop', 'pre_tool_use', 'post_tool_use', 'notification', 'session_end'])(
    'only a prompt and a session start name the conversation, not %s',
    async (event) => {
      await hook(event, { sessionId: 'c1', detail: 'x' });
      expect(seat('codex').conversationId).toBeNull();
    }
  );

  it('another tool’s hook leaves nothing', async () => {
    await hook('user_prompt_submit', { tool: 'claude', instanceId: 'claude', sessionId: 'c1', turnId: 't1' });
    expect(countCodexTurnSeats()).toBe(0);
  });

  it('a new conversation moves the seat; a late stop of the old one does not move it back', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    tick();
    await hook('session_start', { sessionId: 'c2', detail: 'clear' });
    expect(seat('codex')).toMatchObject({ conversationId: 'c2', prompt: null });
    await hook('user_prompt_submit', { sessionId: 'c2', turnId: 't2' });
    tick();
    await hook('stop', { sessionId: 'c1', turnId: 't1' });
    expect(seat('codex')).toMatchObject({ conversationId: 'c2', prompt: { turnId: 't2' } });
  });
});

describe('[#4839] a compaction reports a start', () => {
  it('it begins no conversation, on any seat', async () => {
    await hook('session_start', { sessionId: 'c1', detail: 'compact' });
    expect(seat('codex').conversationId).toBeNull();
    await hook('user_prompt_submit', { sessionId: 'c2', turnId: 't2' });
    const before = seat('codex');
    tick();
    await hook('session_start', { sessionId: 'c1', detail: 'compact' });
    expect(seat('codex')).toEqual(before);
    tick();
    await hook('session_start', { sessionId: 'c2', detail: 'compact' });
    expect(seat('codex')).toEqual(before);
  });

  it('nor does it bring back the conversation a launch retired', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    tick();
    launch();
    await hook('user_prompt_submit', { sessionId: 'c2', turnId: 't2' });
    tick();
    await hook('session_start', { sessionId: 'c1', detail: 'compact' });
    expect(seat('codex')).toMatchObject({ conversationId: 'c2', prompt: { turnId: 't2' } });
  });
});

describe('[#4839] P, the send', () => {
  it('sendUserMessage and the terminal route note when the body started going in', async () => {
    tool.send = async () => {
      tick(1_234);
      noteInputStart();
      tick(500);
    };
    expect((await send('codex-2')).ok).toBe(true);
    expect(seat('codex-2').inputAt).toBe(wallMs - 500);
    expect(seat('codex').inputAt).toBeNull();
    expect(await terminal({ instanceId: 'codex-2' })).toEqual({ status: 200, body: { success: true } });
    expect(seat('codex-2').inputAt).toBe(wallMs - 500);
    expect(await terminal()).toEqual({ status: 200, body: { success: true } });
    expect(seat('codex').inputAt).toBe(wallMs - 500);
  });

  it('a send refused before its first key, or whose boundary hook refuses, is no P', async () => {
    tool.send = async () => {
      throw new Error('not ready');
    };
    expect((await send()).ok).toBe(false);
    expect((await terminal()).status).toBe(500);
    tool.send = async () => noteInputStart();
    const refused = await send(undefined, {
      inputBoundary: {
        beforeInput: () => {
          throw new Error('reservation gone');
        },
      },
    });
    expect(refused.ok).toBe(false);
    expect(seat().inputAt).toBeNull();
  });

  it('a send that failed after its first key is P: the text may have gone in', async () => {
    tool.send = async () => {
      noteInputStart();
      throw new Error('submit unconfirmed');
    };
    expect((await send()).ok).toBe(false);
    expect(seat().inputAt).toBe(wallMs);
  });

  it('another tool’s send leaves nothing', async () => {
    noteCodexInputStart({ worktreeId: WT, cliToolId: 'claude' }, new Date());
    expect(countCodexTurnSeats()).toBe(0);
  });
});

describe('[#4839 9c, B8, B9] after a server restart', () => {
  it('the conversation and the launch time are read from the ledger; a relaunch empties the id', async () => {
    const launchedAt = wallMs;
    launch();
    expect(seat()).toEqual({ ...EMPTY, launchedAt });
    tick();
    await hook('session_start', { sessionId: 'c1', detail: 'startup' });
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    restart();
    expect(seat()).toEqual({ ...EMPTY, conversationId: 'c1', launchedAt });
    const relaunchedAt = tick();
    launch();
    expect(seat()).toEqual({ ...EMPTY, launchedAt: relaunchedAt });
    restart();
    expect(seat()).toEqual({ ...EMPTY, launchedAt: relaunchedAt });
  });

  type LedgerSays = ReturnType<typeof readBoundaryConversation>;
  const says = (
    conversationId: string | null,
    launchedAt: number | null,
    retired: string[],
    current: string[]
  ): LedgerSays => ({ conversationId, launchedAt, retired, current });
  const LEDGER: Array<[string, Array<Partial<OpenBoundaryInput>>, LedgerSays]> = [
    ['no row', [], says(null, null, [], [])],
    ['a launch with its id', [{ conversationId: 'c1', openedAt: 5 }], says('c1', 5, [], ['c1'])],
    [
      'explicit with no id: passed over',
      [{ conversationId: 'c1', openedAt: 5 }, { kind: 'explicit', evidence: 'explicit' }],
      says('c1', 5, [], ['c1']),
    ],
    [
      'explicit with an id: used',
      [{ conversationId: 'c1', openedAt: 5 }, { kind: 'explicit', evidence: 'explicit', conversationId: 'c2' }],
      says('c2', 5, [], ['c2', 'c1']),
    ],
    ['launch with no id: stops', [{ conversationId: 'c1' }, { openedAt: 9 }], says(null, 9, ['c1'], [])],
    [
      'explicit with no id over a launch with no id: stops at the launch',
      [{ conversationId: 'c1' }, { openedAt: 9 }, { kind: 'explicit', evidence: 'explicit' }],
      says(null, 9, ['c1'], []),
    ],
    [
      'a reset this server typed, with no id: stops, and is not a launch',
      [{ conversationId: 'c1', openedAt: 5 }, { kind: 'reset', evidence: 'send_command', openedAt: 9 }],
      says(null, 5, [], ['c1']),
    ],
    [
      'a row a hook opened is not the launch time, even of kind launch',
      [{ conversationId: 'c1', openedAt: 5 }, { evidence: 'hook', conversationId: 'c2', openedAt: 9 }],
      says('c2', 5, [], ['c2', 'c1']),
    ],
    [
      'only a row a hook opened: the launch time is not known',
      [{ evidence: 'hook', conversationId: 'c2' }],
      says('c2', null, [], ['c2']),
    ],
    [
      'an auto restart is a launch',
      [{ conversationId: 'c1' }, { kind: 'auto_restart', conversationId: 'c3', openedAt: 9 }],
      says('c3', 9, ['c1'], ['c3']),
    ],
    [
      'a hook row whose id is empty is no id',
      [{ conversationId: 'c1', openedAt: 5 }, { evidence: 'hook', conversationId: '' }],
      says(null, 5, [], ['c1']),
    ],
    [
      'the id was another tool’s',
      [{ conversationId: 'c1' }, { cliToolId: 'claude', conversationId: 'k1' }],
      says(null, null, ['c1'], []),
    ],
    [
      'three launches, the last one resumed the first: that one is not retired',
      [{ conversationId: 'c1' }, { conversationId: 'c2' }, { conversationId: 'c1', openedAt: 9 }],
      says('c1', 9, ['c2'], ['c1']),
    ],
  ];
  it.each(LEDGER)('%s', (_name, rows, expected) => {
    rows.forEach(openRow);
    expect(readBoundaryConversation(db, WT, 'codex', 'codex')).toEqual(expected);
    const { conversationId, launchedAt } = expected;
    expect(seat()).toEqual({ ...EMPTY, conversationId, launchedAt });
  });

  it('a late stop of an older conversation does not win over the ledger', async () => {
    openRow({ conversationId: 'c1', openedAt: 5 });
    openRow({ kind: 'reset', evidence: 'hook', conversationId: 'c2', openedAt: 9 });
    await hook('stop', { sessionId: 'c1', turnId: 't1' });
    expect(seat().conversationId).toBe('c2');
  });

  it('the memory wins over the ledger when they differ', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    openRow({ conversationId: 'c-ledger' });
    expect(seat().conversationId).toBe('c1');
    restart();
    expect(seat().conversationId).toBe('c-ledger');
  });

  it('[B10] reading writes nothing', async () => {
    openRow({ conversationId: 'c1' });
    const dump = () => JSON.stringify([
      db.prepare('SELECT * FROM session_brief_boundaries').all(),
      db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all(),
      db.pragma('user_version'),
      db.prepare('SELECT total_changes() AS n').get(),
    ]);
    const before = dump();
    seat();
    seat('codex-2');
    noteCodexInputStart({ worktreeId: WT, cliToolId: 'codex' }, new Date());
    seat();
    expect(dump()).toBe(before);
  });
});

describe('[#4839 B11] seats do not mix', () => {
  it('two seats of one worktree, and the same seat of another worktree', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    await hook('user_prompt_submit', { sessionId: 'c2', turnId: 't2', instanceId: 'codex-2' });
    await hook('user_prompt_submit', { sessionId: 'c3', turnId: 't3', worktreeId: WT_B });
    noteCodexInputStart({ worktreeId: WT, cliToolId: 'codex', instanceId: 'codex-2' }, new Date(5));
    expect(seat()).toEqual(seat('codex'));
    expect(seat()).toMatchObject({ conversationId: 'c1', prompt: { turnId: 't1' }, inputAt: null });
    expect(seat('codex-2')).toMatchObject({ conversationId: 'c2', prompt: { turnId: 't2' }, inputAt: 5 });
    expect(seat('codex', WT_B)).toMatchObject({ conversationId: 'c3', prompt: { turnId: 't3' }, inputAt: null });

    launch('codex-2');
    expect(seat('codex-2')).toMatchObject({ conversationId: null, prompt: null, inputAt: null });
    expect(seat()).toMatchObject({ conversationId: 'c1', prompt: { turnId: 't1' } });
    expect(seat('codex', WT_B)).toMatchObject({ conversationId: 'c3', prompt: { turnId: 't3' } });
  });

  it('the number of seats is bounded; the one written longest ago goes', () => {
    for (let n = 0; n < MAX_CODEX_TURN_SEATS + 3; n += 1) {
      noteCodexInputStart({ worktreeId: `w${n}`, cliToolId: 'codex' }, new Date(n));
      noteCodexInputStart({ worktreeId: 'w0', cliToolId: 'codex' }, new Date(n));
    }
    expect(countCodexTurnSeats()).toBe(MAX_CODEX_TURN_SEATS);
    expect(seat(undefined, 'w0').inputAt).toBe(MAX_CODEX_TURN_SEATS + 2);
    expect(seat(undefined, 'w1').inputAt).toBeNull();
  });
});

describe('[#4839] U, P and a launch, in every order that matters', () => {
  type Step = 'U1' | 'P' | 'launch' | 'late-stop1' | 'late-U1' | 'late-start1' | 'U2' | 'U2b' | 'stop2' | 'start1' | 'start2' | 'U1b' | 'restart';
  /** `<conversation> U=<turn>@<step> stop=<turn>@<step> P=<step> launch=<step>`; steps count from 1. */
  const ORDERS: Array<[Step[], string]> = [
    [['P', 'U1'], 'c1 U=t1@2 stop=- P=1 launch=-'],
    [['U1', 'P'], 'c1 U=t1@1 stop=- P=2 launch=-'],
    [['P', 'U1', 'P'], 'c1 U=t1@2 stop=- P=3 launch=-'],
    [['P', 'U1', 'launch'], '- U=- stop=- P=- launch=3'],
    [['P', 'launch', 'U2'], 'c2 U=t2@3 stop=- P=- launch=2'],
    [['launch', 'P', 'U2'], 'c2 U=t2@3 stop=- P=2 launch=1'],
    [['launch', 'P', 'U2', 'stop2'], 'c2 U=t2@3 stop=t2@4 P=2 launch=1'],
    [['U1', 'launch', 'P'], '- U=- stop=- P=3 launch=2'],
    // The launch retires the conversation the seat was in: a late hook of the old process counts for nothing.
    [['U1', 'launch', 'late-stop1'], '- U=- stop=- P=- launch=2'],
    [['U1', 'launch', 'late-U1'], '- U=- stop=- P=- launch=2'],
    [['U1', 'launch', 'launch', 'late-U1'], '- U=- stop=- P=- launch=3'],
    [['start1', 'U1', 'restart', 'launch', 'late-U1'], '- U=- stop=- P=- launch=4'],
    [['U1', 'launch', 'U2', 'late-U1'], 'c2 U=t2@3 stop=- P=- launch=2'],
    // … also of the process before that one, and after a restart, when only the ledger knows it.
    [['U1', 'launch', 'U2', 'launch', 'late-U1'], '- U=- stop=- P=- launch=4'],
    [['U1', 'launch', 'U2', 'launch', 'U1b'], '- U=- stop=- P=- launch=4'],
    [['U1', 'launch', 'U2', 'launch', 'P', 'U1b', 'U2b'], '- U=- stop=- P=5 launch=4'],
    [['start1', 'U1', 'launch', 'start2', 'U2', 'restart', 'late-U1'], 'c2 U=- stop=- P=- launch=3'],
    [['start1', 'U1', 'launch', 'start2', 'U2', 'restart', 'late-U1', 'U2b'], 'c2 U=t2b@8 stop=- P=- launch=3'],
    // `startup` always makes a new conversation: one already known is a late delivery.
    [['late-start1', 'U1', 'launch', 'start2', 'U2', 'late-start1'], 'c2 U=t2@5 stop=- P=- launch=3'],
    [['late-start1', 'U1', 'start2', 'U2', 'late-start1'], 'c2 U=t2@4 stop=- P=- launch=-'],
    [['late-start1', 'U1', 'launch', 'late-start1'], '- U=- stop=- P=- launch=3'],
    [['late-start1', 'U1', 'start2', 'U2', 'restart', 'late-start1'], 'c2 U=- stop=- P=- launch=-'],
    // A prompt seen before is a copy: neither the turn nor its time moves.
    [['U1', 'U1b', 'late-U1'], 'c1 U=t1b@2 stop=- P=- launch=-'],
    [['U1', 'P', 'late-U1'], 'c1 U=t1@1 stop=- P=2 launch=-'],
    [['U1', 'launch', 'start1', 'U1b', 'late-U1'], 'c1 U=t1b@4 stop=- P=- launch=2'],
    // It is taken again once it starts again (a resume), and only then.
    [['U1', 'launch', 'start1', 'U1b'], 'c1 U=t1b@4 stop=- P=- launch=2'],
    [['U1', 'launch', 'U2', 'start1', 'U1b'], 'c1 U=t1b@5 stop=- P=- launch=2'],
    [['U1', 'launch', 'U2', 'launch', 'start1', 'U1b'], 'c1 U=t1b@6 stop=- P=- launch=4'],
    // A prompt before that start was not counted, and which turn it named is not known: no turn id.
    [['U1', 'launch', 'U1b', 'start1'], 'c1 U=null@3 stop=- P=- launch=2'],
    [['U1', 'launch', 'U1b', 'start1', 'late-U1'], 'c1 U=null@3 stop=- P=- launch=2'],
    [['U1', 'launch', 'late-stop1', 'P', 'U2'], 'c2 U=t2@5 stop=- P=4 launch=2'],
    [['U1', 'launch', 'U2', 'late-stop1'], 'c2 U=t2@3 stop=- P=- launch=2'],
  ];
  it.each(ORDERS.map(([steps, expected]) => [steps.join(' → '), steps, expected] as const))(
    '%s',
    async (_name, steps, expected) => {
      for (const step of steps) {
        tick();
        if (step === 'P') await send();
        else if (step === 'launch') launch();
        else if (step === 'restart') restart();
        else if (step === 'start1') await hook('session_start', { sessionId: 'c1', detail: 'resume' });
        else if (step === 'start2') await hook('session_start', { sessionId: 'c2', detail: 'clear' });
        else if (step === 'late-start1') await hook('session_start', { sessionId: 'c1', detail: 'startup' });
        else if (step === 'U2b') await hook('user_prompt_submit', { sessionId: 'c2', turnId: 't2b' });
        else if (step === 'stop2') await hook('stop', { sessionId: 'c2', turnId: 't2' });
        else if (step === 'U1b') await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1b' });
        else if (step === 'late-stop1') await hook('stop', { sessionId: 'c1', turnId: 't1' });
        else await hook('user_prompt_submit', step === 'U2' ? { sessionId: 'c2', turnId: 't2' } : { sessionId: 'c1', turnId: 't1' });
      }
      const { conversationId, prompt, stop, inputAt, launchedAt } = seat();
      const at = (ms: number | null): string => (ms === null ? '-' : String((ms - 1_800_000_000_000) / 10_000));
      const turn = (value: typeof prompt): string => (value === null ? '-' : `${value.turnId}@${at(value.at)}`);
      expect(
        `${conversationId ?? '-'} U=${turn(prompt)} stop=${turn(stop)} P=${at(inputAt)} launch=${at(launchedAt)}`
      ).toBe(expected);
    }
  );
});

describe('[#4839 B12] a binding that fails changes no answer', () => {
  /** Every use of the memory throws. */
  const breakMemory = (): void => {
    const seats = globalThis.__codexTurnSeats!;
    for (const method of ['get', 'set', 'delete'] as const) {
      vi.spyOn(seats, method).mockImplementation(() => {
        throw new Error('broken');
      });
    }
  };

  it('the hook route, both senders and the launch answer as they do with a working one', async () => {
    const calls: string[] = [];
    tool.send = async () => {
      calls.push('send');
      noteInputStart();
      calls.push('typed');
    };
    const run = async () => {
      const answers = [
        await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' }),
        await hook('stop', { sessionId: 'c1', turnId: 't1' }),
        await hook('user_prompt_submit', { sessionId: 'x'.repeat(300) }),
        await terminal(),
        (await send(undefined, { onInputStart: () => calls.push('onInputStart') })).ok,
      ];
      launch();
      tick();
      return answers;
    };
    const working = await run();
    const order = calls.splice(0);
    breakMemory();
    expect(await run()).toEqual(working);
    expect(calls).toEqual(order);
    expect(order).toEqual(['send', 'typed', 'send', 'onInputStart', 'typed']);
    expect(working).toEqual([
      { status: 202, body: { accepted: true } },
      { status: 202, body: { accepted: true } },
      { status: 400, body: { error: 'sessionId must be a string of at most 256 characters' } },
      { status: 200, body: { success: true } },
      true,
    ]);
    expect(seat().prompt).toBeNull();
  });

  it('a boundary hook that refuses still stops the send', async () => {
    breakMemory();
    let typed = false;
    let thrown: unknown;
    tool.send = async () => {
      try {
        noteInputStart();
        typed = true;
      } catch (error) {
        thrown = error;
        throw error;
      }
    };
    const result = await send(undefined, {
      inputBoundary: {
        beforeInput: () => {
          throw new Error('reservation gone');
        },
      },
    });
    expect([result.ok, typed, thrown instanceof InputBoundaryRefusedError]).toEqual([false, false, true]);
  });

  it('a launch whose ledger cannot be read still empties the seat, and throws nothing', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    const closed = new Database(':memory:');
    closed.close();
    setBoundaryDatabaseForTest(closed);
    expect(() => launch()).not.toThrow();
    expect(seat()).toEqual(EMPTY);
    restart();
    expect(() => launch()).not.toThrow();
    expect(seat()).toEqual(EMPTY);
  });

  it('a launch the ledger could not record: its newest row is still the retired conversation, and is not used', async () => {
    launch();
    await hook('session_start', { sessionId: 'c1', detail: 'startup' });
    setBoundaryDatabaseForTest(null);
    launch();
    setBoundaryDatabaseForTest(db);
    expect(seat().conversationId).toBeNull();
  });

  it('no database: what this server saw is enough to tell a late start, and a compaction begins nothing', async () => {
    setBoundaryDatabaseForTest(null);
    await hook('session_start', { sessionId: 'c1', detail: 'startup' });
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    await hook('session_start', { sessionId: 'c2', detail: 'clear' });
    const at = tick();
    await hook('user_prompt_submit', { sessionId: 'c2', turnId: 't2' });
    const inC2 = { ...EMPTY, conversationId: 'c2', prompt: { turnId: 't2', at } };
    expect(seat('codex')).toEqual(inC2);
    tick();
    await hook('session_start', { sessionId: 'c1', detail: 'startup' });
    expect(seat('codex')).toEqual(inC2);
    await hook('session_start', { sessionId: 'c9', detail: 'compact' });
    expect(seat('codex')).toEqual(inC2);
    launch();
    await hook('session_start', { sessionId: 'c1', detail: 'startup' });
    await hook('session_start', { sessionId: 'c2', detail: 'clear' });
    expect(seat('codex')).toEqual(EMPTY);
    await hook('session_start', { sessionId: 'c1', detail: 'resume' });
    expect(seat('codex')).toEqual({ ...EMPTY, conversationId: 'c1' });
  });

  it('no database, and one that cannot be read: the memory alone', async () => {
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    setBoundaryDatabaseForTest(null);
    expect(seat()).toMatchObject({ conversationId: 'c1', launchedAt: null });
    const closed = new Database(':memory:');
    closed.close();
    setBoundaryDatabaseForTest(closed);
    expect(seat()).toMatchObject({ conversationId: 'c1', launchedAt: null });
    restart();
    expect(seat()).toEqual(EMPTY);
  });
});

describe('[#4839] the binding and the record together', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cm4839-binding-'));
    resetCodexTurnRecords();
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const line = (type: string, turnId: string) =>
    `${JSON.stringify({ timestamp: new Date(wallMs).toISOString(), type: 'event_msg', payload: { type, turn_id: turnId } })}\n`;
  const answer = async () => (await readCodexTurn(seat(), { codexHome: home })).answer;
  const recordPath = (): string => {
    const path = join(home, 'sessions/2027/01/01/rollout-2027-01-01T00-00-00-c1.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    return path;
  };

  it('relaunched in the middle of a turn: the old turn never reads as open, whatever arrives late', async () => {
    writeFileSync(recordPath(), line('task_started', 't1'));
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    expect(await answer()).toBe('open');
    tick();
    launch();
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    expect(await answer()).toBe('no_record');
    tick();
    await send();
    expect(await answer()).toBe('no_record');
  });

  it('a resume whose prompt came before its start: no record until the next prompt', async () => {
    writeFileSync(recordPath(), line('task_started', 't1') + line('task_complete', 't1'));
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    tick();
    launch();
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't2' });
    expect(await answer()).toBe('no_record');
    await hook('session_start', { sessionId: 'c1', detail: 'resume' });
    expect(await answer()).toBe('no_record');
    tick();
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't3' });
    expect(await answer()).toBe('waiting');
  });

  it('send → prompt → end, then a restart', async () => {
    const path = recordPath();
    let text = line('task_started', 't0') + line('task_complete', 't0');
    writeFileSync(path, text);

    launch();
    expect(await answer()).toBe('no_record');
    tick();
    await send();
    await hook('session_start', { sessionId: 'c1', detail: 'startup' });
    await hook('user_prompt_submit', { sessionId: 'c1', turnId: 't1' });
    expect(await answer()).toBe('waiting');
    tick(60_000);
    expect(await answer()).toBe('no_record');
    writeFileSync(path, (text += line('task_started', 't1')));
    expect(await answer()).toBe('open');
    tick();
    writeFileSync(path, (text += line('task_complete', 't1')));
    // Ended, with nothing left: PR-2a does not say "closed".
    expect(await answer()).toBe('no_record');
    await send();
    expect(await answer()).toBe('waiting');
    restart();
    // The conversation is read from the ledger, U and P are gone.
    expect(seat()).toMatchObject({ conversationId: 'c1', prompt: null, inputAt: null });
    expect(await answer()).toBe('no_record');
    writeFileSync(path, (text += line('task_started', 't2')));
    expect(await answer()).toBe('open');
  });
});
