/**
 * Issue #4839 (PR-2b-1, before the readers) — the memory of a codex seat follows
 * a worktree ID move only with the session that really moved (A: K1, K1b, K1c,
 * K2) and a copy prompt of a retired conversation does not move the retirement
 * time (E: K7).
 *
 * A runs through the real `reconcileWorktreeSessions` over an in-memory database
 * with a fake tmux that refuses duplicate names exactly as tmux does, and reads
 * the seat with `resolveCodexTurnBinding`; retired conversations and seen turns
 * are observed by sending hooks to the destination after the move. E enters
 * through the hook receiver, `noteCodexTurnHook`.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { upsertWorktree } from '@/lib/db';
import { runMigrations } from '@/lib/db/db-migrations';
import {
  __internal,
  reconcileWorktreeSessions,
  type ReconcileTmuxDeps,
  type ReconcileWorktreeSessionsResult,
  type WorktreeIdRename,
} from '@/lib/session/worktree-session-reconcile';
import { beginAgentSession } from '@/lib/session/agent-session-lifecycle';
import {
  beginCodexTurnSeat,
  noteCodexInputStart,
  noteCodexTurnHook,
  resetCodexTurnBindings,
  resolveCodexTurnBinding,
} from '@/lib/session/codex-turn-binding';
import { buildCompositeKey } from '@/lib/auto-yes-state';
import {
  clearAllAutoYesStates,
  getAutoYesPollerCompositeKeys,
  getAutoYesState,
  setAutoYesEnabled,
  startAutoYesPolling,
  stopAllAutoYesPolling,
} from '@/lib/polling/auto-yes-manager';
import { clearEnterFallbacks } from '@/lib/polling/auto-yes-enter-fallback';
import { stopAllPolling } from '@/lib/polling/response-poller';
import {
  activePollers,
  getPollerKey,
  pollingStartTimes,
} from '@/lib/polling/response-poller-core';
import { hasRoomSubscribers, __internal as wsInternal } from '@/lib/ws-server';
import { getLaunchRoleEvidence, resetLaunchRoleStateForTest } from '@/lib/session/role-launch';
import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { setBoundaryDatabaseForTest } from '@/lib/session/session-boundary';
import { walkTree } from '../../helpers/tolerant-walk';

// ---------------------------------------------------------------------------
// The fake tmux server
// ---------------------------------------------------------------------------

interface RenameFaults {
  onRename?: (oldName: string, newName: string) => boolean | 'throw' | undefined;
}

interface FakeTmux extends ReconcileTmuxDeps {
  readonly calls: Array<[string, string]>;
  names(): string[];
}

function makeFakeTmux(initial: readonly string[], faults: RenameFaults = {}): FakeTmux {
  const sessions = new Set(initial);
  const calls: Array<[string, string]> = [];
  return {
    calls,
    names: () => [...sessions].sort(),
    listSessions: async () =>
      [...sessions].map((name) => ({
        name,
        windows: 1,
        attached: false,
        path: `/repos/anvil/${name}`,
      })),
    isSessionOwnedBy: () => true,
    renameSession: async (oldName: string, newName: string) => {
      calls.push([oldName, newName]);
      const forced = faults.onRename?.(oldName, newName);
      if (forced === 'throw') throw new Error(`Failed to rename tmux session: forced ${oldName}`);
      if (forced !== undefined) return forced;
      if (!sessions.has(oldName)) return false;
      if (sessions.has(newName)) {
        throw new Error(`Failed to rename tmux session: duplicate session: ${newName}`);
      }
      sessions.delete(oldName);
      sessions.add(newName);
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const A = 'wt-alpha';
const B = 'wt-bravo';
const C = 'wt-charlie';
const WORKTREES = [A, B, C] as const;
const TEMP_PREFIX = __internal.TEMP_SESSION_PREFIX;

let schemaSnapshot: Buffer | null = null;

function freshDatabase(): Database.Database {
  if (!schemaSnapshot) {
    const template = new Database(':memory:');
    runMigrations(template);
    schemaSnapshot = template.serialize();
    template.close();
  }
  return new Database(schemaSnapshot);
}

function addWorktree(db: Database.Database, id: string): void {
  upsertWorktree(db, {
    id,
    name: id,
    branch: 'main',
    path: `/repos/anvil/${id}`,
    repositoryPath: '/repos/anvil',
    repositoryName: 'anvil',
  });
}

interface Seat {
  readonly worktreeId: string;
  readonly instanceId?: string;
}

const SEATS: ReadonlyArray<{ name: string; instanceId?: string }> = [
  { name: '主' },
  { name: '追加', instanceId: 'codex-2' },
];
const SEAT_ROWS = SEATS.map((seat) => [seat.name, seat] as const);

const seatAt = (worktreeId: string, instanceId?: string): Seat => ({ worktreeId, instanceId });
const sessionNameOf = (worktreeId: string, instanceId?: string): string =>
  resolveSessionName('codex', worktreeId, instanceId);

const EMPTY_BINDING = {
  conversationId: null,
  launchedAt: null,
  prompt: null,
  stop: null,
  inputAt: null,
};

function resolveSeat(seat: Seat) {
  return resolveCodexTurnBinding({
    worktreeId: seat.worktreeId,
    instanceId: seat.instanceId,
  });
}

interface HookFields {
  sessionId?: string | null;
  turnId?: string | null;
  detail?: string | null;
  duplicate?: boolean;
  at: number;
}

function note(seat: Seat, event: string, fields: HookFields): void {
  noteCodexTurnHook({
    worktreeId: seat.worktreeId,
    cliToolId: 'codex',
    instanceId: seat.instanceId ?? 'codex',
    identified: true,
    event,
    detail: fields.detail ?? null,
    sessionId: fields.sessionId ?? null,
    turnId: fields.turnId ?? null,
    fromSubagent: false,
    duplicate: fields.duplicate ?? false,
    at: fields.at,
  });
}

/**
 * A seat with every kind of memory: a retired conversation, a seen turn, the
 * current conversation, U, P and Stop.
 */
function seedSeat(seat: Seat, tag: string): void {
  note(seat, 'user_prompt_submit', {
    sessionId: `old-${tag}`,
    turnId: `old-turn-${tag}`,
    at: 100,
  });
  beginCodexTurnSeat({
    worktreeId: seat.worktreeId,
    cliToolId: 'codex',
    instanceId: seat.instanceId,
  });
  note(seat, 'user_prompt_submit', {
    sessionId: `conv-${tag}`,
    turnId: `turn-${tag}`,
    at: 200,
  });
  noteCodexInputStart(
    { worktreeId: seat.worktreeId, cliToolId: 'codex', instanceId: seat.instanceId },
    new Date(250)
  );
  note(seat, 'stop', { sessionId: `conv-${tag}`, turnId: `turn-${tag}`, at: 300 });
}

function expectedBinding(tag: string) {
  return {
    conversationId: `conv-${tag}`,
    launchedAt: null,
    prompt: { turnId: `turn-${tag}`, at: 200 },
    stop: { turnId: `turn-${tag}`, at: 300 },
    inputAt: 250,
  };
}

/**
 * The visible memory, then the two hidden kinds through hooks sent to the seat:
 * a seen turn again is a copy and does not move U; a prompt of the retired
 * conversation is ignored and does not take the seat back.
 */
function expectMemoryAt(seat: Seat, tag: string): void {
  expect(resolveSeat(seat)).toEqual(expectedBinding(tag));
  note(seat, 'user_prompt_submit', {
    sessionId: `conv-${tag}`,
    turnId: `old-turn-${tag}`,
    at: 400,
  });
  expect(resolveSeat(seat).prompt).toEqual({ turnId: `turn-${tag}`, at: 200 });
  note(seat, 'user_prompt_submit', {
    sessionId: `old-${tag}`,
    turnId: `late-${tag}`,
    at: 500,
  });
  expect(resolveSeat(seat).conversationId).toBe(`conv-${tag}`);
}

function fakeSocket(): WebSocket {
  return {
    readyState: 1,
    send: vi.fn(),
  } as unknown as WebSocket;
}

let db: Database.Database;

beforeEach(() => {
  vi.restoreAllMocks();
  db = freshDatabase();
  db.pragma('foreign_keys = ON');
  for (const id of WORKTREES) addWorktree(db, id);
  setActiveSessionNamespace(null);
  setBoundaryDatabaseForTest(null);
  clearAllAutoYesStates();
  stopAllAutoYesPolling();
  stopAllPolling();
  clearEnterFallbacks();
  globalThis.__autoYesEnterFallbackEpochs?.clear();
  wsInternal.resetStateForTest();
  resetLaunchRoleStateForTest();
  resetCodexTurnBindings();
});

afterEach(() => {
  vi.restoreAllMocks();
  setBoundaryDatabaseForTest(undefined);
  setActiveSessionNamespace(null);
  wsInternal.resetStateForTest();
  stopAllPolling();
  stopAllAutoYesPolling();
  clearAllAutoYesStates();
  clearEnterFallbacks();
  globalThis.__autoYesEnterFallbackEpochs?.clear();
  resetLaunchRoleStateForTest();
  resetCodexTurnBindings();
  db.close();
});

// ---------------------------------------------------------------------------
// A: the seat memory follows a completed rename
// ---------------------------------------------------------------------------

interface MoveCase {
  readonly label: string;
  readonly renames: readonly WorktreeIdRename[];
  /** Worktrees whose session is live for the seat under test. */
  readonly live: readonly string[];
  readonly seeded: ReadonlyArray<{ worktreeId: string; tag: string }>;
  /** Expected memory per worktree; no tag means nothing remembered there. */
  readonly after: ReadonlyArray<{ worktreeId: string; tag?: string }>;
}

const MOVE_CASES: readonly MoveCase[] = [
  {
    label: '1 つ',
    renames: [{ oldId: A, newId: B }],
    live: [A],
    seeded: [{ worktreeId: A, tag: 'a' }],
    after: [{ worktreeId: A }, { worktreeId: B, tag: 'a' }],
  },
  {
    label: '入れ替え',
    renames: [
      { oldId: A, newId: B },
      { oldId: B, newId: A },
    ],
    live: [A, B],
    seeded: [
      { worktreeId: A, tag: 'a' },
      { worktreeId: B, tag: 'b' },
    ],
    after: [
      { worktreeId: A, tag: 'b' },
      { worktreeId: B, tag: 'a' },
    ],
  },
  {
    label: '鎖',
    renames: [
      { oldId: A, newId: B },
      { oldId: B, newId: C },
    ],
    live: [A, B],
    seeded: [
      { worktreeId: A, tag: 'a' },
      { worktreeId: B, tag: 'b' },
    ],
    after: [
      { worktreeId: A },
      { worktreeId: B, tag: 'a' },
      { worktreeId: C, tag: 'b' },
    ],
  },
];

const MOVE_ROWS = MOVE_CASES.flatMap((moveCase) =>
  SEATS.map((seat) => [`${moveCase.label}・${seat.name}`, moveCase, seat] as const)
);

describe('[#4839 A] the seat follows a worktree ID move with the session that moved', () => {
  it.each(MOVE_ROWS)('[#4839 A][先に赤] 移る: %s', async (_label, moveCase, seat) => {
    for (const seed of moveCase.seeded) {
      seedSeat(seatAt(seed.worktreeId, seat.instanceId), seed.tag);
    }
    const tmux = makeFakeTmux(
      moveCase.live.map((worktreeId) => sessionNameOf(worktreeId, seat.instanceId))
    );
    const result = await reconcileWorktreeSessions(db, moveCase.renames, { tmux });
    expect(result.errors).toEqual([]);
    for (const destination of moveCase.after) {
      const destinationSeat = seatAt(destination.worktreeId, seat.instanceId);
      if (destination.tag === undefined) {
        expect(resolveSeat(destinationSeat)).toEqual(EMPTY_BINDING);
      } else {
        expectMemoryAt(destinationSeat, destination.tag);
      }
    }
  });

  it.each(SEAT_ROWS)(
    '[#4839 A K1b][先に赤] 行き先に古い記憶だけが在り session は無い: a の記憶に替わる (%s)',
    async (_name, seat) => {
      const alpha = seatAt(A, seat.instanceId);
      const bravo = seatAt(B, seat.instanceId);
      seedSeat(alpha, 'a');
      seedSeat(bravo, 'b');
      const tmux = makeFakeTmux([sessionNameOf(A, seat.instanceId)]);
      const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
      expect(result.errors).toEqual([]);
      expectMemoryAt(bravo, 'a');
      expect(resolveSeat(alpha)).toEqual(EMPTY_BINDING);

      // The destination's old memory is gone, not merged: its old turn is a new turn here.
      note(bravo, 'user_prompt_submit', { sessionId: 'conv-b', turnId: 'old-turn-b', at: 600 });
      expect(resolveSeat(bravo).conversationId).toBe('conv-b');
      expect(resolveSeat(bravo).prompt?.turnId).toBe('old-turn-b');
      // And its old retired conversation is not retired any more.
      note(bravo, 'user_prompt_submit', { sessionId: 'old-b', turnId: 'fresh-b', at: 700 });
      expect(resolveSeat(bravo).conversationId).toBe('old-b');
    }
  );

  it.each(SEAT_ROWS)(
    '[#4839 A K1b][先に赤] a の席に記憶が無い: 行き先の古い記憶は捨てる (%s)',
    async (_name, seat) => {
      const bravo = seatAt(B, seat.instanceId);
      seedSeat(bravo, 'b');
      const tmux = makeFakeTmux([sessionNameOf(A, seat.instanceId)]);
      const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
      expect(result.errors).toEqual([]);
      expect(resolveSeat(bravo)).toEqual(EMPTY_BINDING);
      note(bravo, 'user_prompt_submit', { sessionId: 'old-b', turnId: 'fresh-b', at: 700 });
      expect(resolveSeat(bravo).conversationId).toBe('old-b');
    }
  );

  it.each(SEAT_ROWS)('[#4839 A][対照] 関係の無い worktree は動かない (%s)', async (_name, seat) => {
    const alpha = seatAt(A, seat.instanceId);
    const charlie = seatAt(C, seat.instanceId);
    seedSeat(alpha, 'a');
    seedSeat(charlie, 'c');
    const tmux = makeFakeTmux([sessionNameOf(C, seat.instanceId)]);
    const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
    expect(result.errors).toEqual([]);
    expectMemoryAt(alpha, 'a');
    expectMemoryAt(charlie, 'c');
    expect(resolveSeat(seatAt(B, seat.instanceId))).toEqual(EMPTY_BINDING);
  });

  it.each(SEAT_ROWS)(
    '[#4839 A][対照] 行き先の session が生きている: 両方の記憶がそのまま (%s)',
    async (_name, seat) => {
      const alpha = seatAt(A, seat.instanceId);
      const bravo = seatAt(B, seat.instanceId);
      seedSeat(alpha, 'a');
      seedSeat(bravo, 'b');
      const tmux = makeFakeTmux([
        sessionNameOf(A, seat.instanceId),
        sessionNameOf(B, seat.instanceId),
      ]);
      const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
      expect(result.renamedSessions).toEqual([]);
      expect(result.errors).toEqual([]);
      expectMemoryAt(alpha, 'a');
      expectMemoryAt(bravo, 'b');
    }
  );

  it.each(SEAT_ROWS)(
    '[#4839 A][対照] a の session が無い: どちらの記憶も動かない (%s)',
    async (_name, seat) => {
      const alpha = seatAt(A, seat.instanceId);
      const bravo = seatAt(B, seat.instanceId);
      seedSeat(alpha, 'a');
      seedSeat(bravo, 'b');
      const tmux = makeFakeTmux([sessionNameOf(B, seat.instanceId)]);
      const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
      expect(result.renamedSessions).toEqual([]);
      expect(result.errors).toEqual([]);
      expectMemoryAt(alpha, 'a');
      expectMemoryAt(bravo, 'b');
    }
  );

  const FAILURES: ReadonlyArray<{
    label: string;
    fault: (oldName: string, newName: string, targetName: string) => boolean | 'throw' | undefined;
  }> = [
    {
      label: '1 段目が false',
      fault: (_oldName, newName) => (newName.startsWith(TEMP_PREFIX) ? false : undefined),
    },
    {
      label: '1 段目が投げる',
      fault: (_oldName, newName) => (newName.startsWith(TEMP_PREFIX) ? 'throw' : undefined),
    },
    {
      label: '2 段目が false',
      fault: (oldName, newName, targetName) =>
        oldName.startsWith(TEMP_PREFIX) && newName === targetName ? false : undefined,
    },
    {
      label: '2 段目が投げる',
      fault: (oldName, newName, targetName) =>
        oldName.startsWith(TEMP_PREFIX) && newName === targetName ? 'throw' : undefined,
    },
  ];

  const FAILURE_ROWS = FAILURES.flatMap((failure) =>
    SEATS.map((seat) => [`${failure.label}・${seat.name}`, failure, seat] as const)
  );

  it.each(FAILURE_ROWS)(
    '[#4839 A][対照] 改名の失敗（%s）: 記憶は動かない',
    async (_label, failure, seat) => {
      const alpha = seatAt(A, seat.instanceId);
      const bravo = seatAt(B, seat.instanceId);
      seedSeat(alpha, 'a');
      seedSeat(bravo, 'b');
      const targetName = sessionNameOf(B, seat.instanceId);
      const tmux = makeFakeTmux([sessionNameOf(A, seat.instanceId)], {
        onRename: (oldName, newName) => failure.fault(oldName, newName, targetName),
      });
      const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
      expect(result.renamedSessions).toEqual([]);
      expectMemoryAt(alpha, 'a');
      expectMemoryAt(bravo, 'b');
    }
  );

  it.each(SEAT_ROWS)(
    '[#4839 A][対照] codex でない session の改名では codex の記憶は動かない (%s)',
    async (_name, seat) => {
      const alpha = seatAt(A, seat.instanceId);
      seedSeat(alpha, 'a');
      const claudeOld = resolveSessionName('claude', A);
      const claudeNew = resolveSessionName('claude', B);
      const tmux = makeFakeTmux([claudeOld]);
      const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
      expect(result.errors).toEqual([]);
      expect(result.renamedSessions).toContainEqual({ oldName: claudeOld, newName: claudeNew });
      expect(resolveSeat(seatAt(B, seat.instanceId))).toEqual(EMPTY_BINDING);
      expectMemoryAt(alpha, 'a');
    }
  );

  it.each(SEAT_ROWS)(
    '[#4839 A K1c][対照] 改名を待つ間に古い席で起動した: その席の記憶は移らない (%s)',
    async (_name, seat) => {
      const alpha = seatAt(A, seat.instanceId);
      const bravo = seatAt(B, seat.instanceId);
      seedSeat(alpha, 'a');
      const tmux = makeFakeTmux([sessionNameOf(A, seat.instanceId)], {
        onRename: (_oldName, newName) => {
          if (!newName.startsWith(TEMP_PREFIX)) return undefined;
          beginAgentSession(
            { worktreeId: A, cliToolId: 'codex', instanceId: seat.instanceId },
            10_000
          );
          note(alpha, 'user_prompt_submit', {
            sessionId: 'new-conv',
            turnId: 'new-turn',
            at: 10_100,
          });
          noteCodexInputStart(
            { worktreeId: A, cliToolId: 'codex', instanceId: seat.instanceId },
            new Date(10_150)
          );
          return undefined;
        },
      });
      const result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
      expect(result.errors).toEqual([]);
      expect(resolveSeat(bravo)).toEqual(EMPTY_BINDING);
      expect(resolveSeat(alpha)).toEqual({
        conversationId: 'new-conv',
        launchedAt: null,
        prompt: { turnId: 'new-turn', at: 10_100 },
        stop: null,
        inputAt: 10_150,
      });
    }
  );

  it('[#4839 A K2][先に赤] 移す所が投げても、ほかの移し替えは済み errors に 1 行', async () => {
    const alpha = seatAt(A);
    seedSeat(alpha, 'a');

    setAutoYesEnabled(A, 'codex', true);
    expect(startAutoYesPolling(A, 'codex').started).toBe(true);
    const oldPollerKey = getPollerKey(A, 'codex');
    const newPollerKey = getPollerKey(B, 'codex');
    activePollers.set(oldPollerKey, setTimeout(() => {}, 60_000));
    pollingStartTimes.set(oldPollerKey, 123_456);

    const ws = fakeSocket();
    wsInternal.registerClientForTest(ws);
    wsInternal.handleMessage(ws, { type: 'subscribe', worktreeId: A });
    expect(hasRoomSubscribers(A)).toBe(true);

    const roleGlobals = globalThis as unknown as {
      __launchRoleEvidence?: Map<string, unknown>;
    };
    (roleGlobals.__launchRoleEvidence ??= new Map()).set(
      buildCompositeKey(A, 'codex'),
      {
        sessionGeneration: 'gen-k2',
        injectionFingerprint: null,
        composition: null,
        resumedAcrossRole: false,
        resumeNoticeTaken: false,
        application: null,
        artifactName: null,
        artifactPath: null,
        executable: null,
        launch: null,
      }
    );

    const tmux = makeFakeTmux([sessionNameOf(A)]);
    const seats = globalThis.__codexTurnSeats!;
    const setSpy = vi.spyOn(seats, 'set').mockImplementation(() => {
      throw new Error('seat move failed');
    });
    const deleteSpy = vi.spyOn(seats, 'delete').mockImplementation(() => {
      throw new Error('seat move failed');
    });
    const clearSpy = vi.spyOn(seats, 'clear').mockImplementation(() => {
      throw new Error('seat move failed');
    });
    let result: ReconcileWorktreeSessionsResult;
    try {
      result = await reconcileWorktreeSessions(db, [{ oldId: A, newId: B }], { tmux });
    } finally {
      setSpy.mockRestore();
      deleteSpy.mockRestore();
      clearSpy.mockRestore();
    }

    expect(result.errors).toHaveLength(1);
    expect(result.renamedSessions).toEqual([
      { oldName: sessionNameOf(A), newName: sessionNameOf(B) },
    ]);
    expect(result.movedAutoYesKeys).toEqual([buildCompositeKey(B, 'codex')]);
    expect(result.restartedAutoYesPollers).toEqual([buildCompositeKey(B, 'codex')]);
    expect(getAutoYesPollerCompositeKeys()).toEqual([buildCompositeKey(B, 'codex')]);
    expect(getAutoYesState(A, 'codex')).toBeNull();
    expect(getAutoYesState(B, 'codex')?.enabled).toBe(true);
    expect(result.movedPollerKeys).toEqual([newPollerKey]);
    expect(activePollers.has(oldPollerKey)).toBe(false);
    expect(activePollers.has(newPollerKey)).toBe(true);
    expect(result.movedRooms).toEqual([{ oldId: A, newId: B, subscribers: 1 }]);
    expect(hasRoomSubscribers(B)).toBe(true);
    expect(getLaunchRoleEvidence({ worktreeId: B, cliToolId: 'codex' })).toEqual({
      sessionGeneration: 'gen-k2',
      injectionFingerprint: null,
    });
    expect(getLaunchRoleEvidence({ worktreeId: A, cliToolId: 'codex' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A: the movers can be named from one file only
// ---------------------------------------------------------------------------

function filesMentioning(name: string, definition: string): string[] {
  const hits: string[] = [];
  const root = process.cwd();
  walkTree(join(root, 'src'), (full, fileName, stat) => {
    if (!stat.isFile() || !/\.(ts|tsx)$/.test(fileName)) return;
    const rel = relative(root, full).split(sep).join('/');
    if (rel === definition) return;
    if (readFileSync(full, 'utf8').includes(name)) hits.push(rel);
  });
  return hits.sort();
}

describe('[#4839 A] the movers are reachable from one file only', () => {
  it('[#4839 A][先に赤] moveCodexTurnSeats is named outside codex-turn-binding.ts only by agent-session-lifecycle.ts', () => {
    expect(filesMentioning('moveCodexTurnSeats', 'src/lib/session/codex-turn-binding.ts')).toEqual([
      'src/lib/session/agent-session-lifecycle.ts',
    ]);
  });

  it('[#4839 A][先に赤] moveSessionTurnMemory is named outside agent-session-lifecycle.ts only by worktree-session-reconcile.ts', () => {
    expect(
      filesMentioning('moveSessionTurnMemory', 'src/lib/session/agent-session-lifecycle.ts')
    ).toEqual(['src/lib/session/worktree-session-reconcile.ts']);
  });
});

// ---------------------------------------------------------------------------
// E: a copy prompt of a retired conversation does not move its retirement time
// ---------------------------------------------------------------------------

describe('[#4839 E] a copy prompt of a retired conversation leaves its time alone (K7)', () => {
  const seat = seatAt(A);

  function setup(): void {
    note(seat, 'user_prompt_submit', { sessionId: 'c1', turnId: 't1', at: 1_000 });
    beginCodexTurnSeat({ worktreeId: A, cliToolId: 'codex' });
  }

  function resume() {
    note(seat, 'session_start', { sessionId: 'c1', detail: 'resume', at: 7_000 });
    return resolveSeat(seat);
  }

  it('[#4839 E][先に赤] 写しの U → 再開: 退役の時刻は動かない', () => {
    setup();
    note(seat, 'user_prompt_submit', {
      sessionId: 'c1',
      turnId: 't1',
      duplicate: true,
      at: 5_000,
    });
    expect(resume()).toEqual({
      conversationId: 'c1',
      launchedAt: null,
      prompt: null,
      stop: null,
      inputAt: null,
    });
  });

  it('[#4839 E][対照] 初めての U → 再開: 今と同じに退役の時刻を持つ', () => {
    setup();
    note(seat, 'user_prompt_submit', { sessionId: 'c1', turnId: 't2', at: 5_000 });
    expect(resume()).toEqual({
      conversationId: 'c1',
      launchedAt: null,
      prompt: { turnId: null, at: 5_000 },
      stop: null,
      inputAt: null,
    });
  });

  it('[#4839 E][対照] id の無い U → 再開: 今と同じに退役の時刻を持つ', () => {
    setup();
    note(seat, 'user_prompt_submit', { sessionId: 'c1', turnId: null, at: 5_000 });
    expect(resume()).toEqual({
      conversationId: 'c1',
      launchedAt: null,
      prompt: { turnId: null, at: 5_000 },
      stop: null,
      inputAt: null,
    });
  });

  it('[#4839 E][先に赤] 写しを 2 回 → 再開: 退役の時刻は動かない', () => {
    setup();
    note(seat, 'user_prompt_submit', {
      sessionId: 'c1',
      turnId: 't1',
      duplicate: true,
      at: 5_000,
    });
    note(seat, 'user_prompt_submit', {
      sessionId: 'c1',
      turnId: 't1',
      duplicate: true,
      at: 6_000,
    });
    expect(resume()).toEqual({
      conversationId: 'c1',
      launchedAt: null,
      prompt: null,
      stop: null,
      inputAt: null,
    });
  });
});
