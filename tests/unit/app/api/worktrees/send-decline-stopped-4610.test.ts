/**
 * Issue #4610: a send to a stopped instance with the screen's choice "don't read this time"
 * (`brief: 'decline'`) is delivered in one operation (the human's decision 12-06, 案 A). The route
 * wakes the instance (`startSessionForSend`), and the row this request's own launch opened (B) is
 * taken as the successor of the row the screen showed (A) — only when B is the one row that launch
 * opened, the row current right before it was A and `pending`, and at the plan B is current and
 * `pending` (brief-4610 §2 S1). Every other choice, waker and outcome is as before (S2〜S7).
 *
 * The table is the direct product (defineTableTest; oracle `./send-decline-stopped-4610.oracle`, which
 * names the ledger's writers): choice × waker × A before × B before the plan (T1: another send uses
 * or holds B after the start returned), and decline's delivery outcome × the delivery's own relaunch
 * × waker (T2). The rows observed are every row of `session_brief_boundaries` (every worktree and
 * instance). S5 names the real A and B in the body and reads what the route handed the service. Each row is the real route → the real send service → the real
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
  B_AFTER,
  BODY,
  CHOICES,
  CHANGES,
  OTHER_BODY,
  OTHER_INSTANCE,
  OTHER_WORKTREE,
  SUCCESSOR_ABORT_REASONS,
  expectedChangeObservation,
  onRosterFor,
  type Change,
  OUTCOMES,
  WAKERS,
  YES_NO,
  expectedDeclineObservation,
  expectedObservation,
  type Observation,
  type RowImage,
} from './send-decline-stopped-4610.oracle';

const hoisted = vi.hoisted(() => ({
  /** Called once by the start's broadcast (after the route's start returned). */
  afterStart: null as null | (() => void),
  /** Awaited once by the next worktree ownership check (the send service's, before its brief's plan). */
  beforePlan: null as null | (() => Promise<void>),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => {
    const quiet = () => undefined;
    return { info: quiet, warn: quiet, error: quiet, debug: quiet, withContext: () => ({ info: quiet, warn: quiet, error: quiet, debug: quiet }) };
  },
}));
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => {
    const gate = hoisted.beforePlan;
    hoisted.beforePlan = null;
    if (gate) await gate();
    return { verdict: 'owned', sessionPath: null };
  }),
}));
// The real service, watched: what the route hands it (S5: `briefLaunch` comes from its own start only).
vi.mock('@/lib/session/send-user-message', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/send-user-message')>();
  return { ...actual, sendUserMessage: vi.fn(actual.sendUserMessage) };
});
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

import { WT, bindWorld, closeWorld, fakeProvider, hook, launch, makeWorld, rows, send, setMem, typed, type World } from '@tests/unit/lib/session/session-brief-4274-harness';
import { recreateWorktree } from '@tests/unit/lib/session/brief-d2-4224-harness';
import { addAgentInstance, removeAgentInstance } from '@/lib/db/agent-instances-db';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { POST as sendRoute } from '@/app/api/worktrees/[id]/send/route';
import { beginAgentSession } from '@/lib/session/agent-session-lifecycle';
import { noteInputStart } from '@/lib/session/instance-input-lock';
import { runSessionLaunch } from '@/lib/session/session-launch-flight';
import { listRetainedBoundaries, type BoundaryRow } from '@/lib/db/session-brief-db';
import { sendUserMessage } from '@/lib/session/send-user-message';
import { savePendingAssistantResponse } from '@/lib/assistant-response-saver';

let world: World;
beforeEach(() => {
  world = makeWorld();
  bindWorld(world);
  fakeProvider();
});
afterEach(() => {
  hoisted.afterStart = null;
  hoisted.beforePlan = null;
  vi.mocked(sendUserMessage).mockClear();
  vi.mocked(savePendingAssistantResponse).mockReset().mockResolvedValue(null);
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

/** Every row of `session_brief_boundaries` (every worktree, every instance): the target's first. */
function allRows(): BoundaryRow[] {
  const pairs = world.db
    .prepare('SELECT DISTINCT worktree_id AS w, instance_id AS i FROM session_brief_boundaries ORDER BY worktree_id, instance_id')
    .all() as { w: string; i: string }[];
  const target = pairs.filter((p) => p.w === WT && p.i === 'codex');
  const rest = pairs.filter((p) => !(p.w === WT && p.i === 'codex'));
  return [...target, ...rest].flatMap((p) => listRetainedBoundaries(world.db, p.w, p.i).reverse());
}

function labelOf(r: BoundaryRow): string {
  if (r.worktreeId !== WT) return `${r.worktreeId}/${r.instanceId}#${r.seq}`;
  return r.instanceId === 'codex' ? `#${r.seq}` : `${r.instanceId}#${r.seq}`;
}

function image(all: BoundaryRow[]): RowImage[] {
  return all.map((r) => ({
    ...r,
    id: labelOf(r),
    instanceIncarnation: r.instanceIncarnation === null ? null : 'set',
    openedAt: typeof r.openedAt as 'number',
    settledAt: r.settledAt === null ? null : 'set',
    claimToken:
      r.claimToken === null ? null : r.claimToken === 'other:token' ? 'other' : r.claimToken === SEEDED_TOKEN ? 'seeded' : 'token',
    openedBySend: r.openedBySend === null ? null : 'token',
    resetSendToken: r.resetSendToken as null,
  }));
}


/** Another process's claim token (T3 `seeded_claim`: two servers on one DB). */
const SEEDED_TOKEN = 'another-process:x';

/** `codex` on the worktree's roster (T3 `instance_remade*`). */
const rosterCodex = (): void => addAgentInstance(world.db, WT, { id: 'codex', cliTool: 'codex', alias: '', order: 0 });

/** One row: A opened by a launch, the instance woken as `waker` says, the send as `choice` says. */
async function run(row: Record<string, unknown>): Promise<Observation> {
  const choice = row.choice as string;
  const waker = row.waker as string;
  const aBefore = (row.aBefore as string | undefined) ?? 'pending';
  const bAfter = (row.bAfter as string | undefined) ?? 'pending';
  const outcome = (row.outcome as string | undefined) ?? 'sent';
  const relaunchInDelivery = (row.relaunchInDelivery as string | undefined) ?? 'no';
  const change = (row.change as Change | undefined) ?? 'none';

  if (onRosterFor(change)) rosterCodex();
  if (waker === 'other-worktree-in-launch') {
    world.db
      .prepare(`INSERT INTO worktrees (id, name, path, repository_path, repository_name) VALUES (?, ?, ?, ?, 'repo')`)
      .run(OTHER_WORKTREE, OTHER_WORKTREE, `${world.wtPath}-other`, world.root);
  }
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
          case 'other-worktree-in-launch':
            // Inside this launch's async context: the same instance id of another worktree first.
            beginAgentSession({ worktreeId: OTHER_WORKTREE, cliToolId: 'codex' });
            relaunch();
            break;
          case 'other-instance-in-launch':
            // Inside this launch's async context: a row of the worktree's other instance first.
            beginAgentSession({ worktreeId: WT, cliToolId: 'codex', instanceId: OTHER_INSTANCE });
            relaunch();
            break;
          default:
            break;
        }
      });
      running = true;
    },
  });
  // `bAfter`: another send (`auto`) on B, after this request's start returned and before its plan.
  // Its call is chained here, in the test's own async context (not this request's send ticket).
  let otherSend: Promise<unknown> | null = null;
  let releaseOther: () => void = () => undefined;
  const otherHeld = new Promise<void>((resolve) => (releaseOther = resolve));
  let kickOther: () => void = () => undefined;
  if (bAfter !== 'pending') {
    otherSend = new Promise<void>((resolve) => (kickOther = resolve)).then(() => send('codex', OTHER_BODY));
    hoisted.afterStart = () => {
      hoisted.beforePlan = async () => {
        kickOther();
        if (bAfter === 'used') {
          await otherSend;
          return;
        }
        // `claimed`: held while its body is being typed (a live claim of this process, under the
        // instance's input lock).
        for (let i = 0; i < 400 && rows(world, 'codex')[0]?.state !== 'claimed'; i++) await tick(1);
      };
    };
    if (bAfter === 'claimed') {
      // This request waits for the input lock the other send holds: its body is let go once this
      // request has planned (the service saves the pending response right after the plan), so this
      // request's plan read B held by the other's live claim.
      vi.mocked(savePendingAssistantResponse).mockImplementation(async () => {
        if (rows(world, 'codex')[0]?.state === 'claimed') releaseOther();
        return null;
      });
    }
  }
  // T3: the plan's stops after it took B, and the changes made after the plan (the service saves the
  // pending response right after its plan, before the input lock and the final reading).
  if (change === 'inject_off_before') setMem(world, 'on', false);
  if (change === 'instance_remade_before_plan') {
    hoisted.afterStart = () => {
      removeAgentInstance(world.db, WT, 'codex');
      rosterCodex();
    };
  }
  let changeSend: Promise<unknown> | null = null;
  let kickChange: () => void = () => undefined;
  if (change === 'other_takes_b') {
    changeSend = new Promise<void>((resolve) => (kickChange = resolve)).then(() => send('codex', OTHER_BODY));
  }
  const afterPlan = (): Promise<void> | void => {
    const b = rows(world, 'codex')[0].id;
    switch (change) {
      case 'other_takes_b':
        kickChange();
        return changeSend!.then(() => undefined);
      case 'seeded_claim':
        world.db.prepare("UPDATE session_brief_boundaries SET state = 'claimed', claim_token = ? WHERE id = ?").run(SEEDED_TOKEN, b);
        return;
      case 'instance_remade':
        removeAgentInstance(world.db, WT, 'codex');
        rosterCodex();
        return;
      case 'a_to_b':
        launch('codex');
        return;
      case 'mode_off':
        setMem(world, 'off', true);
        return;
      case 'inject_off':
        setMem(world, 'on', false);
        return;
      case 'membership':
        world.branch = 'feature/b';
        return;
      case 'worktree_remade':
        recreateWorktree(world);
        return;
      case 'claimed_and_remade':
        world.db.prepare("UPDATE session_brief_boundaries SET state = 'claimed', claim_token = ? WHERE id = ?").run(SEEDED_TOKEN, b);
        removeAgentInstance(world.db, WT, 'codex');
        rosterCodex();
        return;
      default:
        return;
    }
  };
  if (['other_takes_b', 'seeded_claim', 'instance_remade', 'a_to_b', 'mode_off', 'inject_off', 'membership', 'worktree_remade', 'claimed_and_remade'].includes(change)) {
    let done = false;
    vi.mocked(savePendingAssistantResponse).mockImplementation(async () => {
      if (done) return null;
      done = true;
      await afterPlan();
      return null;
    });
  }
  tool.sendMessage.mockImplementation(async (_wt: string, text: string) => {
    if (String(text).endsWith(OTHER_BODY)) {
      if (bAfter === 'claimed') await otherHeld;
      return;
    }
    // The delivery's own relaunch (an exited tool brought back inside the send: `auto_restart`).
    if (relaunchInDelivery === 'yes') relaunch();
    if (outcome === 'not_sent') {
      const error = new Error('load-buffer failed') as Error & { code?: string };
      error.code = 'PASTE_NOT_STARTED';
      throw error;
    }
    if (outcome === 'unknown') {
      // As the real driver: the body's input starts, then fails.
      noteInputStart();
      throw new Error('the pane answered something unexpected');
    }
  });

  const body: Record<string, unknown> = { content: BODY, cliToolId: 'codex' };
  if (choice === 'decline') Object.assign(body, { brief: 'decline', briefBoundary: a });
  if (choice === 'full') Object.assign(body, { briefDetail: 'full', briefBoundary: a });
  if (choice === 'skip' || choice === 'force') body.brief = choice;
  const response = await post(body);
  if (other) await (other as Promise<void>).catch(() => undefined);
  releaseOther();
  if (otherSend) await otherSend;
  if (changeSend) await changeSend;

  const all = allRows();
  const label = (id: unknown): unknown => {
    const found = all.find((r) => r.id === id);
    return found ? labelOf(found) : id;
  };
  const raw = (await response.json()) as Record<string, unknown>;
  const json: Record<string, unknown> = {};
  // A 409 is compared whole (every key the route answered); other answers by their brief's keys.
  const keys = response.status === 409 ? Object.keys(raw) : ['code', 'reason', 'boundary', 'brief', 'error'];
  for (const key of keys) {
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
  name: '[#4610 S1・S2・S4・S7] T1: the choice × who woke the instance × A before the launch × B before the plan',
  axes: {
    choice: { values: CHOICES, neutral: 'decline' },
    waker: { values: WAKERS, neutral: 'self' },
    aBefore: { values: A_BEFORE, neutral: 'pending' },
    bAfter: { values: B_AFTER, neutral: 'pending' },
  },
  exclude: [
    {
      when: (row) => row.aBefore !== 'pending' && row.waker !== 'self',
      reason: 'A held or used up before the launch matters where this request opens the row that could be its successor (`self`); the rest of the instance-as-current paths are session-brief-choice-4227',
    },
    {
      when: (row) => row.bAfter !== 'pending' && (row.choice !== 'decline' || row.waker !== 'self' || row.aBefore !== 'pending'),
      reason: 'B used or held by another send before the plan matters only where B would otherwise be the successor (decline, own launch, A pending); another choice on a used / held row is D1’s and session-brief-choice-4227’s',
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
  oracle: expectedDeclineObservation,
  run: (row) => run({ ...row, choice: 'decline', aBefore: 'pending' }),
});

/** T3's 409 reasons, as the rows actually answered (read at run time, not from the source). */
const t3Reasons = new Set<string>();
let t3Observed = 0;

const t3 = defineTableTest<Observation>({
  name: '[#4610 S1 P2-2・S6] T3: decline, the successor taken — then a change before the final reading (or a stop of the plan)',
  axes: {
    change: { values: CHANGES, neutral: 'none' },
  },
  oracle: expectedChangeObservation,
  run: async (row) => {
    const observed = await run({ ...row, choice: 'decline', waker: 'self', aBefore: 'pending', bAfter: 'pending' });
    t3Observed += 1;
    if (observed.status === 409) t3Reasons.add(String(observed.json.reason));
    return observed;
  },
});

describe('[#4610 S6] T3’s 409 rows answer exactly the predicate’s reasons', () => {
  it('the reasons the successor rows returned are {worktree_changed, off, disabled, settings_changed, superseded, incarnation_changed, claimed}', (ctx) => {
    if (t3Observed < t3.rows.length) ctx.skip(`${t3.rows.length} 行中 ${t3Observed} 行だけ観測（-t の絞りか失敗の行）`);
    expect([...t3Reasons].sort()).toEqual([...SUCCESSOR_ABORT_REASONS].sort());
  });
});

/** The route's call into the send service: the launch record it handed over (`briefLaunch`). */
function handedLaunch(): unknown {
  const routeCalls = vi.mocked(sendUserMessage).mock.calls.filter(([, params]) => (params as { content?: string }).content === BODY);
  expect(routeCalls).toHaveLength(1);
  return (routeCalls[0][1] as { briefLaunch?: unknown }).briefLaunch;
}

/** The whole 409 body of a refused choice for A (A superseded): the route's answer, nothing else. */
const refusedBody = (a: string): Record<string, unknown> => ({
  error: 'boundary_changed',
  code: 'brief_choice',
  reason: 'superseded',
  boundary: { id: a, state: 'superseded' },
  sendOutcome: 'not_sent',
});

describe('[#4610 S5] the successor cannot be named from the request', () => {
  /**
   * A, then B opened by another launch before this request (the screen's preview of A is stale). The
   * body names the real A and B in every plausible key. `waker`: `none` (running: the route starts
   * nothing) or `reuse` (stopped: the route's start opens no row).
   */
  async function namedInBody(waker: 'none' | 'reuse'): Promise<{ status: number; json: Record<string, unknown>; a: string; before: RowImage[]; after: RowImage[] }> {
    launch('codex');
    const a = rows(world, 'codex')[0].id;
    launch('codex');
    const b = rows(world, 'codex')[0].id;
    const tool = world.tools.codex;
    let running = waker === 'none';
    const name = resolveSessionName('codex', WT, undefined);
    Object.assign(tool, {
      id: 'codex',
      getSessionName: (w: string, i?: string) => resolveSessionName('codex', w, i),
      isRunning: async () => running,
      startSession: async () => {
        await runSessionLaunch(name, 'Codex', async () => undefined);
        running = true;
      },
    });
    tool.sendMessage.mockImplementation(async () => undefined);
    const forged = { previous: { id: a, state: 'pending' }, openedIds: [b] };
    const before = image(allRows());
    const response = await post({
      content: BODY,
      cliToolId: 'codex',
      brief: 'decline',
      briefBoundary: a,
      briefLaunch: forged,
      launched: forged,
      launchSuccessor: b,
      briefSuccessor: b,
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown>, a, before, after: image(allRows()) };
  }

  it('running instance (the route starts nothing): 409 superseded, nothing typed, no row changed; the route hands the service no launch record', async () => {
    const observed = await namedInBody('none');
    expect(observed.status).toBe(409);
    expect(observed.json).toStrictEqual(refusedBody(observed.a));
    expect(typed(world, 'codex')).toEqual([]);
    expect(observed.after).toStrictEqual(observed.before);
    expect(handedLaunch()).toBeNull();
  });

  it('stopped instance whose start opened no row: 409 superseded, nothing typed, no row changed; the record handed over is the start’s (empty)', async () => {
    const observed = await namedInBody('reuse');
    expect(observed.status).toBe(409);
    expect(observed.json).toStrictEqual(refusedBody(observed.a));
    expect(typed(world, 'codex')).toEqual([]);
    expect(observed.after).toStrictEqual(observed.before);
    expect(handedLaunch()).toStrictEqual({ previous: null, openedIds: [] });
  });

  it('control: the route’s own start — the record handed over is the one row it opened, with A pending before it', async () => {
    const observed = await run({ choice: 'decline', waker: 'self' });
    expect(observed.status).toBe(201);
    const all = allRows();
    expect(handedLaunch()).toStrictEqual({ previous: { id: all[0].id, state: 'pending' }, openedIds: [all[1].id] });
  });
});
