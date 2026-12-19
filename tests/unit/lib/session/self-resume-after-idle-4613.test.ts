/**
 * Issue #4613 (R2 of its RCA): the closed stop's detail survives Claude's `idle_prompt`
 * on `current-output`.
 *
 * Claude sends `Notification(idle_prompt)` 60 s after every stop it stays idle at. The server
 * records it as the newest event (`lastEventType` / `lastEventDetail` move to it), and leaves a
 * closed turn alone (#1839: it is not a turn boundary). So a stop that said
 * `self_resume_pending` stopped being visible on the payload 60 s after it — which is where
 * `wait`'s self-resume hold came down. `structuredEvents.closedDetail` publishes the detail of
 * the stop that closed the turn, read off the turn record, not off the newest event.
 *
 * Driven through the real `recordAgentEvent` and `buildCurrentOutput`; only the tmux / DB edges
 * are mocked, as in tests/unit/session/agent-event-state.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';

vi.mock('@/lib/db', () => ({ getSessionState: vi.fn(() => null) }));

vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: () => ({ getSessionName: () => 'mcbd-test-session', isRunning: () => Promise.resolve(true) }),
    }),
  },
}));
vi.mock('@/lib/session/cli-session', () => ({ captureSessionOutput: vi.fn() }));
vi.mock('@/lib/polling/auto-yes-manager', () => ({
  getAutoYesState: vi.fn(() => undefined),
  getLastServerResponseTimestamp: vi.fn(() => null),
  isPollerActive: vi.fn(() => true),
  buildCompositeKey: vi.fn(() => 'wt-1:claude'),
}));

import { captureSessionOutput } from '@/lib/session/cli-session';
import { buildCurrentOutput } from '@/lib/session/current-output-builder';
import {
  beginAgentEventGeneration,
  clearAgentStopEvents,
  recordAgentEvent,
  recordAgentStopEvent,
} from '@/lib/session/agent-event-state';
import { TURN_STALE_AFTER_MS } from '@/lib/session/provisional-turn';
import { SELF_RESUME_PENDING_DETAIL, type AgentEventType } from '@/lib/hooks/agent-event-types';

const db = {} as Database.Database;
const WT = 'wt-4613';

beforeEach(() => {
  vi.clearAllMocks();
  clearAgentStopEvents();
  vi.mocked(captureSessionOutput).mockResolvedValue('some agent output\n> ');
});

/** Recent enough that no staleness bound applies; the stop is 70 s before now. */
const STOP_AT = Date.now() - 70_000;

function record(event: AgentEventType, at: number, detail: string | null = null): void {
  recordAgentEvent(WT, 'claude', 'claude', { event, at, detail, sessionId: 'sess-4613' });
  // `agent-event-service` records the stop instant beside the event, as here.
  if (event === 'stop') recordAgentStopEvent(WT, 'claude', 'claude', at);
}

async function structuredEvents() {
  const payload = await buildCurrentOutput(db, WT, 'claude', 'claude');
  return { payload, events: payload.structuredEvents! };
}

describe('closedDetail on current-output (Issue #4613)', () => {
  it('keeps self_resume_pending after the idle_prompt that follows the stop', async () => {
    record('user_prompt_submit', STOP_AT - 300_000);
    record('stop', STOP_AT, SELF_RESUME_PENDING_DETAIL);
    const before = (await structuredEvents()).events;
    record('notification', STOP_AT + 60_000, 'idle_prompt');

    const { payload, events } = await structuredEvents();

    expect(events.closedDetail).toBe(SELF_RESUME_PENDING_DETAIL);
    // I7: the newest event is still the newest event.
    expect(events.lastEventType).toBe('notification');
    expect(events.lastEventDetail).toBe('idle_prompt');
    expect(events.lastEventAt).toBe(STOP_AT + 60_000);
    // I4: the idle_prompt opened no turn and closed none.
    expect({
      turnId: events.turnId,
      openedAt: events.openedAt,
      closedAt: events.closedAt,
      closedBy: events.closedBy,
    }).toEqual({ turnId: before.turnId, openedAt: STOP_AT - 300_000, closedAt: STOP_AT, closedBy: 'stop' });
    expect(payload.lastStopEventAt).toBe(STOP_AT);
    expect(payload.sessionStatus).toBe('ready');
    expect(payload.sessionStatusReason).toBe('hook_stop');
  });

  it('publishes it as soon as the stop closes the turn', async () => {
    record('user_prompt_submit', STOP_AT - 300_000);
    record('stop', STOP_AT, SELF_RESUME_PENDING_DETAIL);

    const { events } = await structuredEvents();

    expect(events.closedDetail).toBe(SELF_RESUME_PENDING_DETAIL);
    expect(events.lastEventDetail).toBe(SELF_RESUME_PENDING_DETAIL);
  });

  it('is null for a stop without detail, before and after its idle_prompt', async () => {
    record('user_prompt_submit', STOP_AT - 300_000);
    record('stop', STOP_AT);
    expect((await structuredEvents()).events.closedDetail).toBeNull();

    record('notification', STOP_AT + 60_000, 'idle_prompt');
    expect((await structuredEvents()).events.closedDetail).toBeNull();
  });

  it('is null while the woken turn is open', async () => {
    record('user_prompt_submit', STOP_AT - 300_000);
    record('stop', STOP_AT, SELF_RESUME_PENDING_DETAIL);
    record('notification', STOP_AT + 60_000, 'idle_prompt');
    record('user_prompt_submit', STOP_AT + 65_000);

    const { events } = await structuredEvents();

    expect(events.closedBy).toBeNull();
    expect(events.closedDetail).toBeNull();
  });

  it('is null on a turn session_end retired after the stop (I5)', async () => {
    record('user_prompt_submit', STOP_AT - 300_000);
    record('stop', STOP_AT, SELF_RESUME_PENDING_DETAIL);
    record('session_end', STOP_AT + 5_000, 'clear');

    const { events } = await structuredEvents();

    expect(events.closedBy).toBe('session_end');
    expect(events.closedDetail).toBeNull();
  });

  it('is null, not absent, on a response with no turn', async () => {
    const { events } = await structuredEvents();

    expect(events.turnId).toBeNull();
    expect(events).toHaveProperty('closedDetail', null);
  });

  it('is null on a turn closed by generation (I5)', async () => {
    record('user_prompt_submit', STOP_AT - 300_000);
    beginAgentEventGeneration(WT, 'claude', 'claude', STOP_AT);

    const { events } = await structuredEvents();

    expect(events.closedBy).toBe('generation');
    expect(events.closedDetail).toBeNull();
  });

  it('is null on a turn closed as stale (I5)', async () => {
    record('user_prompt_submit', Date.now() - TURN_STALE_AFTER_MS - 60_000);

    const { events } = await structuredEvents();

    expect(events.closedBy).toBe('stale');
    expect(events.closedDetail).toBeNull();
  });

  it('follows the stop that closed the woken turn', async () => {
    record('user_prompt_submit', STOP_AT - 300_000);
    record('stop', STOP_AT - 200_000, SELF_RESUME_PENDING_DETAIL);
    record('notification', STOP_AT - 140_000, 'idle_prompt');
    record('user_prompt_submit', STOP_AT - 60_000);
    record('stop', STOP_AT);

    const { events } = await structuredEvents();

    expect(events.closedAt).toBe(STOP_AT);
    expect(events.closedDetail).toBeNull();
  });
});
