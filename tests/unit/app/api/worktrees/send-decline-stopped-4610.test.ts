/**
 * Issue #4610: a send to a stopped instance with the screen's choice "don't read this time"
 * (`brief: 'decline'`) is delivered in one operation (the human's decision 12-06, 案 A). The route
 * wakes the instance (`startSessionForSend`), and the row this request's own launch opened (B) is
 * taken as the successor of the row the screen showed (A) — only when B is the one row that launch
 * opened, the row current right before it was A and `pending`, and at the plan B is current and
 * `pending` (brief-4610 §2 S1). Every other choice, waker and outcome is as before (S2〜S7).
 *
 * The table is the direct product (defineTableTest; oracle `./send-decline-stopped-4610.oracle`, which
 * names the ledger's writers): choice × waker × A before (T1), and decline's delivery outcome × the
 * delivery's own relaunch × waker (T2). Each row is the real route → the real send service → the real
 * ledger (a migrated file DB in a `mkdtemp` sandbox under `os.tmpdir()`, removed after each test,
 * `setBoundaryDatabaseForTest`). Fake: tmux ownership, the tool manager (a fake codex whose
 * `startSession` goes through the real `runSessionLaunch` and opens rows with the real
 * `beginAgentSession` → `openLaunchBoundary`), the pane capture, polling, sockets, git.
 *
 * Red before the fix: T1 `decline` × `self` × `pending` and `decline` × `hook-binds` × `pending`, and
 * T2's `self` rows (409 `superseded`, nothing typed). Every other row is green before and after.
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  A_BEFORE,
  BODY,
  CHOICES,
  OUTCOMES,
  WAKERS,
  YES_NO,
  expectedObservation,
  type Observation,
  type RowImage,
} from './send-decline-stopped-4610.oracle';

const hoisted = vi.hoisted(() => ({ afterStart: null as null | (() => void) }));

vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet, withContext: () => ({ info: quiet, warn: quiet, error: quiet, debug: quiet }) };
  },
}));
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));
vi.mock('@/lib/cli-tools/session-ownership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cli-tools/session-ownership')>()),
  checkSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: { getInstance: () => ({ getTool: (id: string) => globalThis.__briefTools?.[id] }) },
}));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn(), getActivePollers: () => [] }));
vi.mock('@/lib/assistant-response-saver', () => ({ savePendingAssistantResponse: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/session/cli-session', () => ({
  captureSessionOutputFresh: vi.fn(async () => ''),
  captureSessionOutput: vi.fn(async () => ''),
  isSessionRunning: vi.fn(async () => true),
}));
vi.mock('@/lib/detection/composer-text', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/detection/composer-text')>()),
  extractComposerText: vi.fn(() => ({ text: '', state: 'empty' })),
}));
vi.mock('@/lib/db/db-instance', () => ({
  getDbInstance: () => globalThis.__briefDb,
  closeDbInstance: () => undefined,
}));
vi.mock('@/lib/realtime/terminal-broadcast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/realtime/terminal-broadcast')>()),
  broadcastSessionStatus: vi.fn(() => {
    const next = hoisted.afterStart;
    hoisted.afterStart = null;
    next?.();
  }),
}));
vi.mock('@/lib/git/git-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/git/git-utils')>()),
  getGitStatus: vi.fn(async () => ({ currentBranch: '(unknown)' })),
}));

import { WT, bindWorld, closeWorld, fakeProvider, hook, launch, makeWorld, rows, send, typed, type World } from '@tests/unit/lib/session/session-brief-4274-harness';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { beginAgentSession } from '@/lib/session/agent-session-lifecycle';
import { runSessionLaunch } from '@/lib/session/session-launch-flight';
import type { BoundaryRow } from '@/lib/db/session-brief-db';

let world: World;
beforeEach(() => {
  world = makeWorld();
  bindWorld(world);
  fakeProvider();
});
afterEach(() => {
  hoisted.afterStart = null;
  closeWorld(world);
});

function post(body: Record<string, unknown>): Promise<Response> {
  const request = new Request(`http://localhost:3000/api/worktrees/${WT}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return sendRoute(request as unknown as NextRequest, { params: Promise.resolve({ id: WT }) }) as Promise<Response>;
}

/** A new codex process for the instance (`beginAgentSession` → `openLaunchBoundary`). */
const relaunch = (): void => beginAgentSession({ worktreeId: WT, cliToolId: 'codex' });
const tick = (ms = 5): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

function image(all: BoundaryRow[]): RowImage[] {
  return all.map((r) => ({
    ...r,
    id: `#${r.seq}`,
    instanceIncarnation: r.instanceIncarnation as null,
    openedAt: typeof r.openedAt as 'number',
    settledAt: r.settledAt === null ? null : 'set',
    claimToken: r.claimToken === null ? null : r.claimToken === 'other:token' ? 'other' : 'token',
    openedBySend: r.openedBySend === null ? null : 'token',
    resetSendToken: r.resetSendToken as null,
  }));
}

interface Setup {
  /** Extra keys on the request body (S5: none of them names the successor). */
  extraBody?: (ids: { a: string }) => Record<string, unknown>;
}

/** One row: A opened by a launch, the instance woken as `waker` says, the send as `choice` says. */
async function run(row: Record<string, unknown>, setup: Setup = {}): Promise<Observation> {
  const choice = row.choice as string;
  const waker = row.waker as string;
  const aBefore = (row.aBefore as string | undefined) ?? 'pending';
  const outcome = (row.outcome as string | undefined) ?? 'sent';
  const relaunchInDelivery = (row.relaunchInDelivery as string | undefined) ?? 'no';

  launch('codex');
  const a = rows(world, 'codex')[0].id;
  if (aBefore === 'used') await send('codex', 'first');
  if (aBefore === 'claimed') {
    world.db.prepare(`UPDATE session_brief_boundaries SET state = 'claimed', claim_token = 'other:token' WHERE id = ?`).run(a);
  }
  const tool = world.tools.codex;
  tool.sendMessage.mockClear();
  let running = waker === 'none';
  let other: Promise<void> | null = null;
  const name = resolveSessionName('codex', WT, undefined);
  Object.assign(tool, {
    id: 'codex',
    getSessionName: (w: string, i?: string) => resolveSessionName('codex', w, i),
    isRunning: async () => {
      // `joined`: another send's launch begins after this request read "not running" and before its
      // start; this request's start joins it (`runSessionLaunch`), the other's launch opens the row.
      if (!running && waker === 'joined' && other === null) {
        other = runSessionLaunch(name, 'Codex', async () => {
          await tick();
          relaunch();
          running = true;
        });
      }
      return running;
    },
    startSession: async () => {
      await runSessionLaunch(name, 'Codex', async () => {
        switch (waker) {
          case 'self':
            relaunch();
            break;
          case 'self-two':
            // codex's update dialog: `relaunchIntoSamePane` begins a second process in the same launch.
            relaunch();
            await tick(1);
            relaunch();
            break;
          case 'clear-in-launch':
            hook(world, 'codex', 'session-start.json', { sessionId: 's-clear', source: 'clear' });
            relaunch();
            break;
          case 'hook-binds':
            relaunch();
            hook(world, 'codex', 'session-start.json', { sessionId: 's-start', source: 'startup' });
            break;
          case 'hook-opens':
            relaunch();
            hook(world, 'codex', 'session-start.json', { sessionId: 's-clear', source: 'clear' });
            break;
          case 'late-launch': {
            // Scheduled inside this launch (its async context), fired once the start has returned.
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            void gate.then(() => relaunch());
            hoisted.afterStart = release;
            break;
          }
          case 'start-fails':
            relaunch();
            throw new Error('boom');
          default:
            break;
        }
      });
      running = true;
    },
  });
  tool.sendMessage.mockImplementation(async () => {
    // The delivery's own relaunch (an exited tool brought back inside the send: `auto_restart`).
    if (relaunchInDelivery === 'yes') relaunch();
    if (outcome === 'not_sent') {
      const error = new Error('load-buffer failed') as Error & { code?: string };
      error.code = 'PASTE_NOT_STARTED';
      throw error;
    }
    if (outcome === 'unknown') throw new Error('the pane answered something unexpected');
  });

  const body: Record<string, unknown> = { content: BODY, cliToolId: 'codex', ...(setup.extraBody?.({ a }) ?? {}) };
  if (choice === 'decline') Object.assign(body, { brief: 'decline', briefBoundary: a });
  if (choice === 'full') Object.assign(body, { briefDetail: 'full', briefBoundary: a });
  if (choice === 'skip' || choice === 'force') body.brief = choice;
  const response = await post(body);
  if (other) await (other as Promise<void>).catch(() => undefined);

  const all = rows(world, 'codex').reverse();
  const label = (id: unknown): unknown => {
    const found = all.find((r) => r.id === id);
    return found ? `#${found.seq}` : id;
  };
  const raw = (await response.json()) as Record<string, unknown>;
  const json: Record<string, unknown> = {};
  for (const key of ['code', 'reason', 'boundary', 'brief', 'error']) {
    if (raw[key] === undefined) continue;
    const value = raw[key];
    json[key] =
      (key === 'boundary' || key === 'brief') && value && typeof value === 'object' && 'id' in value
        ? { ...(value as object), id: label((value as { id: string }).id) }
        : key === 'brief' && value && typeof value === 'object' && 'boundaryId' in value
          ? { ...(value as object), boundaryId: label((value as { boundaryId: string }).boundaryId) }
          : value;
  }
  return { status: response.status, json, typed: typed(world, 'codex'), rows: image(all) };
}

defineTableTest<Observation>({
  name: '[#4610 S1・S2・S4・S7] T1: the choice × who woke the instance × A before the launch',
  axes: {
    choice: { values: CHOICES, neutral: 'decline' },
    waker: { values: WAKERS, neutral: 'self' },
    aBefore: { values: A_BEFORE, neutral: 'pending' },
  },
  exclude: [
    {
      when: (row) => row.aBefore !== 'pending' && row.waker !== 'self',
      reason: 'A held or used up before the launch matters where this request opens the row that could be its successor (`self`); the rest of the instance-as-current paths are session-brief-choice-4227',
    },
  ],
  oracle: expectedObservation,
  run: (row) => run(row),
});

defineTableTest<Observation>({
  name: '[#4610 S3] T2: decline — how the delivery ended × the delivery’s own relaunch × who woke the instance',
  axes: {
    outcome: { values: OUTCOMES, neutral: 'sent' },
    relaunchInDelivery: { values: YES_NO, neutral: 'no' },
    waker: { values: ['none', 'self'], neutral: 'self' },
  },
  oracle: (row) => expectedObservation({ ...row, choice: 'decline', aBefore: 'pending' }),
  run: (row) => run({ ...row, choice: 'decline', aBefore: 'pending' }),
});

describe('[#4610 S5] the successor cannot be named from the request', () => {
  it('a body naming the joined launch’s row in any key is still 409 superseded (only the route’s own launch counts)', async () => {
    const extra = (): Record<string, unknown> => {
      // B does not exist yet when the body is built: every plausible key names "the row after A".
      return { launchSuccessor: 'next', briefLaunch: { previous: { id: 'a', state: 'pending' }, openedIds: ['b'] }, launchBoundaries: ['b'] };
    };
    const observed = await run({ choice: 'decline', waker: 'joined' }, { extraBody: extra });
    expect(observed).toStrictEqual(expectedObservation({ choice: 'decline', waker: 'joined' }));
    expect(observed.status).toBe(409);
  });
});
