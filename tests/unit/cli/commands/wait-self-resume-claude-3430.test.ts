/**
 * Issue #3430: `wait` holds a Claude `stop` that leaves background work behind,
 * the way #2614 holds antigravity's.
 *
 * Measured, not imagined. On 2026-10-08 a Claude Code worker (worktree
 * commandmate-issue-3423) sent its test run to the background, started five
 * Monitors on it and ended its turn at 23:37:53 "waiting for the related-tests
 * run to finish". `wait --verify` read that `Stop` as the end and verified the
 * worktree before the commit (`GATE work-evidence PASS (commits=0,
 * uncommitted=5)`). The notification opened the next turn at 23:38:14, which
 * committed at 23:38:32, and each Monitor's notice opened one more turn until
 * the last `Stop` at 23:47:51.
 *
 * The event times are the server's (`server.log`) and, after 23:38:45, the
 * transcript's. Which stops carry `self_resume_pending` is not written here by
 * hand: it is what `pendingClaudeBackgroundTasks` reads off the transcript
 * fixture at each `stop_hook_summary`, so this file replays what the source
 * would really have published. The timeline model is the one
 * `wait-self-resume-2614.test.ts` uses, with Claude's turn-opening event.
 *
 * Issue #4613 adds Claude's `Notification(idle_prompt)` to the model — the one
 * Claude sends 60 s after every stop it stays idle at — and a table over the axes
 * of its RCA (§4): the stop's detail, the `idle_prompt`, when `wait` starts, the
 * wake, how the turn was closed, and whether the server publishes the closed
 * stop's detail (`closedDetail`). The expectations are the oracle's
 * (`wait-self-resume-4613.oracle.ts`, which does not import src/). The model
 * follows the server: an `idle_prompt` moves `lastEventType` / `lastEventDetail` /
 * `lastEventAt` and nothing else — the turn record and `lastStopEventAt` stay where
 * the stop left them (`agent-event-turn.ts`, the `idle_prompt` row: a closed turn
 * is left alone).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { defineTableTest, type TableRow } from '../../../helpers/table-test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { restoreFetch } from '../../../helpers/mock-api';
import { WaitExitCode } from '../../../../src/cli/types';
import { SELF_RESUME_HOLD_MS, SELF_RESUME_PENDING_DETAIL } from '../../../../src/cli/commands/wait';
import { pendingClaudeBackgroundTasks } from '@/lib/hooks/sources/claude/self-resume';
import { claudeAgentEventSource } from '@/lib/hooks/sources/claude/source';
import {
  CLOSED_BY,
  HOLD_BOUND_MS,
  IDLE_AFTER_STOP,
  IDLE_PROMPT_AFTER_STOP_MS,
  PROMPT_BEFORE_STOP_MS,
  SERVER_SHAPES,
  START_OFFSET_MS,
  STOP_DETAILS as STOP_DETAIL_VALUES,
  WAIT_STARTS,
  WAKES,
  WAKE_OFFSET_MS,
  WOKEN_TURN_MS,
  idleOffsetMs,
  selfResumeOracle,
  type SelfResumeOutcome,
  type SelfResumeRow,
} from './wait-self-resume-4613.oracle';

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  restoreFetch();
  mockExit.mockClear();
  mockConsoleLog.mockClear();
  mockConsoleError.mockClear();
  mockConsoleError.mockImplementation(() => {});
  vi.useRealTimers();
});

/** Epoch ms of a UTC time on the night of the incident. */
const T = (hms: string): number => Date.parse(`2026-10-07T${hms}Z`);

const FIXTURE_LINES = readFileSync(
  join(process.cwd(), 'tests/fixtures/claude-self-resume-3430/transcript.jsonl'),
  'utf8'
)
  .split('\n')
  .filter((line) => line !== '');

/** The detail the source publishes on each `stop`, read off the transcript as of that stop. */
const STOP_DETAILS: (string | null)[] = FIXTURE_LINES.flatMap((line, i) =>
  (JSON.parse(line) as { subtype?: string }).subtype === 'stop_hook_summary'
    ? [pendingClaudeBackgroundTasks(FIXTURE_LINES.slice(0, i).join('\n')).length > 0 ? SELF_RESUME_PENDING_DETAIL : null]
    : []
);

interface TimelineEvent {
  at: number;
  /** `notification` is Claude's `idle_prompt` (Issue #4613): it opens no turn and closes none. */
  event: 'stop' | 'user_prompt_submit' | 'notification';
  detail: string | null;
}

const PROMPT_SENT = T('23:32:53.638');
const FIRST_STOP = T('23:37:53.377');
const FINAL_STOP = T('23:47:51.432');

/** The wakes are the notifications' `UserPromptSubmit`s, opening a turn each. */
const WAKES_AND_STOPS: [string, string][] = [
  ['23:38:14.727', '23:38:45.656'],
  ['23:40:12.770', '23:40:14.924'],
  ['23:43:47.696', '23:43:49.816'],
  ['23:47:06.467', '23:47:08.508'],
  ['23:47:10.965', '23:47:13.093'],
  ['23:47:49.375', '23:47:51.432'],
];

const INCIDENT: TimelineEvent[] = [
  { at: PROMPT_SENT, event: 'user_prompt_submit', detail: null },
  // A Monitor's notice absorbed into the running turn (#3330): no new turn.
  { at: T('23:37:16.023'), event: 'user_prompt_submit', detail: null },
  { at: FIRST_STOP, event: 'stop', detail: STOP_DETAILS[0] },
  ...WAKES_AND_STOPS.flatMap(([wake, stop], n): TimelineEvent[] => [
    { at: T(wake), event: 'user_prompt_submit', detail: null },
    { at: T(stop), event: 'stop', detail: STOP_DETAILS[n + 1] },
  ]),
];

/**
 * The same events with Claude's `Notification(idle_prompt)` 60 s after each stop
 * that nothing else followed within those 60 s (Issue #4613).
 */
function withIdlePrompts(events: TimelineEvent[]): TimelineEvent[] {
  const idles: TimelineEvent[] = events
    .filter((e) => e.event === 'stop')
    .filter((stop) => !events.some((e) => e.at > stop.at && e.at <= stop.at + 60_000))
    .map((stop) => ({ at: stop.at + 60_000, event: 'notification' as const, detail: 'idle_prompt' }));
  return [...events, ...idles].sort((a, b) => a.at - b.at);
}

/** What the server published that night: no detail on any Claude stop. */
const INCIDENT_WITHOUT_DETAIL = INCIDENT.map((e) => ({ ...e, detail: null }));

/** Claude's declaration, as its source publishes it. */
const CLAUDE_CAPABILITIES = JSON.parse(JSON.stringify(claudeAgentEventSource.capabilities)) as Record<
  string,
  unknown
>;

interface TimelineOptions {
  /**
   * Publish the closed stop's detail on the turn record, as a server with
   * Issue #4613 does. Off by default: the incident's server did not.
   */
  publishClosedDetail?: boolean;
  /** Retire the turn the stop at `closedAt` ended for another reason (the close axis). */
  retire?: { closedAt: number; closedBy: string };
  /** The newest prompt in the chat ledger. */
  promptAt?: number;
}

/**
 * `current-output` at `now`. The turn rules of `wait-self-resume-2614.test.ts`;
 * a `notification` (Claude's `idle_prompt`) moves the newest event only.
 */
function currentOutputAt(now: number, events: TimelineEvent[], options: TimelineOptions = {}) {
  const seen = events.filter((e) => e.at <= now);
  let turn: {
    turnId: string | null;
    openedAt: number | null;
    closedAt: number | null;
    closedBy: string | null;
    /** The detail of the stop that closed it (the server's `displayEvent`). */
    stopDetail: string | null;
  } = {
    turnId: null,
    openedAt: null,
    closedAt: null,
    closedBy: null,
    stopDetail: null,
  };
  let turns = 0;
  let lastStopEventAt: number | null = null;
  for (const e of seen) {
    if (e.event === 'notification') continue;
    if (e.event === 'stop') {
      lastStopEventAt = e.at;
      turn =
        turn.openedAt !== null && turn.closedAt === null
          ? { ...turn, closedAt: e.at, closedBy: 'stop', stopDetail: e.detail }
          : { turnId: `turn-${++turns}`, openedAt: null, closedAt: e.at, closedBy: 'stop', stopDetail: e.detail };
    } else if (turn.openedAt === null || turn.closedAt !== null) {
      turn = { turnId: `turn-${++turns}`, openedAt: e.at, closedAt: null, closedBy: null, stopDetail: null };
    }
  }
  if (options.retire && turn.closedAt === options.retire.closedAt) {
    turn = { ...turn, closedBy: options.retire.closedBy };
  }
  const { stopDetail, ...published } = turn;
  const closedDetail = options.publishClosedDetail
    ? { closedDetail: published.closedBy === 'stop' ? stopDetail : null }
    : {};
  const last = seen.at(-1) ?? null;
  const ready = turn.closedAt !== null;
  return {
    isRunning: true,
    isPromptWaiting: false,
    content: `frame-${seen.length}`,
    fullOutput: `frame-${seen.length}`,
    realtimeSnippet: `frame-${seen.length}`,
    lineCount: 1,
    lastCapturedLine: 1,
    promptData: null,
    autoYes: { enabled: false, expiresAt: null },
    thinking: false,
    cliToolId: 'claude',
    isSelectionListActive: false,
    lastServerResponseTimestamp: null,
    serverPollerActive: false,
    sessionStatus: ready ? ('ready' as const) : ('running' as const),
    sessionStatusReason: ready ? 'hook_stop' : 'hook_user_prompt_submit',
    lastStopEventAt,
    structuredEvents: {
      lastEventType: last?.event ?? null,
      lastEventAt: last?.at ?? null,
      lastEventDetail: last?.detail ?? null,
      promptWaitingSince: null,
      promptWaitingSource: null,
      source: { cliToolId: 'claude', capabilities: CLAUDE_CAPABILITIES },
      ...published,
      ...closedDetail,
      pendingDecisions: [],
      dedupDropped: {
        dedupDropped: { identity: 0, timeWindow: 0 },
        decisionEvicted: 0,
        idsDiscarded: 0,
        dialogTimedOut: 0,
        decisionOverflow: 0,
      },
      dialogPendingMaxMs: { predicted: 20_000, confirmed: 1_800_000 },
    },
  };
}

const json = (data: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  }) as unknown as Response;

const userMessage = (at: number) => ({
  id: 'm1',
  worktreeId: 'wt1',
  role: 'user',
  content: 'Implement #3423',
  timestamp: new Date(at).toISOString(),
  messageType: 'normal',
  cliToolId: 'claude',
  instanceId: 'claude',
  archived: false,
});

/** @returns When (fake clock) `wait --verify` asked for a verification run, or null */
function mockTimeline(events: TimelineEvent[], options: TimelineOptions = {}): () => number | null {
  let verifyRequestedAt: number | null = null;
  global.fetch = vi.fn((input: unknown, init?: { method?: string }) => {
    const url = String(input);
    if (url.includes('/verify/runs/')) {
      return Promise.resolve(json({ run: { id: 1, status: 'passed', gates: [] } }));
    }
    if (url.endsWith('/verify') && init?.method === 'POST') {
      verifyRequestedAt ??= Date.now();
      return Promise.resolve(json({ runId: 1 }));
    }
    if (url.includes('/tasks?')) {
      return Promise.resolve(json({ tasks: [] }));
    }
    if (url.includes('/api/capabilities')) {
      return Promise.resolve(json({ serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] }));
    }
    if (url.includes('/resolve-target')) {
      return Promise.resolve(json({ cliToolId: 'claude', instanceId: 'claude', resolvedBy: 'roster', conflict: null }));
    }
    if (url.includes('/messages?')) {
      return Promise.resolve(json([userMessage(options.promptAt ?? PROMPT_SENT)]));
    }
    return Promise.resolve(json(currentOutputAt(Date.now(), events, options)));
  }) as unknown as typeof fetch;
  return () => verifyRequestedAt;
}

const lines = () => mockConsoleError.mock.calls.map((c) => String(c[0]));

function completedAtSpy(): () => number | null {
  let at: number | null = null;
  mockConsoleError.mockImplementation((message: unknown) => {
    if (at === null && String(message).startsWith('Completed:')) at = Date.now();
  });
  return () => at;
}

async function runWait(args: string[], startAt: number, runForMs: number): Promise<void> {
  vi.useFakeTimers();
  vi.setSystemTime(startAt);
  const cmd = (await import('../../../../src/cli/commands/wait')).createWaitCommand();
  const pending = cmd.parseAsync(['node', 'wait', 'wt1', '--instance', 'claude', ...args]);
  await vi.advanceTimersByTimeAsync(runForMs);
  await pending;
}

describe('the 2026-10-08 incident, replayed (Issue #3430)', () => {
  it('reads six held stops and one final one off the transcript', () => {
    expect(STOP_DETAILS).toEqual([...Array(6).fill(SELF_RESUME_PENDING_DETAIL), null]);
    expect(CLAUDE_CAPABILITIES.stopReportsSelfResume).toBe(true);
  });

  it('lets wait --verify start its run only after the stop that really ends the work', async () => {
    const verifyRequestedAt = mockTimeline(INCIDENT);
    const completedAt = completedAtSpy();

    await runWait(['--verify'], T('23:37:30.000'), 12 * 60_000);

    expect(mockExit).toHaveBeenCalledWith(WaitExitCode.SUCCESS);
    expect(completedAt()!).toBeGreaterThanOrEqual(FINAL_STOP);
    expect(completedAt()!).toBeLessThan(FINAL_STOP + 6_000);
    // The commit landed at 23:38:32; the run that night started at 23:37:56.
    expect(verifyRequestedAt()!).toBeGreaterThanOrEqual(FINAL_STOP);
    expect(lines().find((l) => l.startsWith('Completed:'))).toMatch(
      /^Completed: wt1 \(basis=hook_stop, heldForSelfResume=\d+s\)$/
    );
  });

  it('does the same with closedDetail and an idle_prompt after each stop not woken within 60 s (Issue #4613)', async () => {
    const replay = withIdlePrompts(INCIDENT);
    // Three of the stops wait longer than 60 s for their wake, and so does the final one.
    expect(replay.filter((e) => e.event === 'notification')).toHaveLength(4);
    const verifyRequestedAt = mockTimeline(replay, { publishClosedDetail: true });
    const completedAt = completedAtSpy();

    await runWait(['--verify'], T('23:37:30.000'), 12 * 60_000);

    expect(mockExit).toHaveBeenCalledWith(WaitExitCode.SUCCESS);
    expect(completedAt()!).toBeGreaterThanOrEqual(FINAL_STOP);
    expect(completedAt()!).toBeLessThan(FINAL_STOP + 6_000);
    expect(verifyRequestedAt()!).toBeGreaterThanOrEqual(FINAL_STOP);
    expect(lines().find((l) => l.startsWith('Completed:'))).toMatch(
      /^Completed: wt1 \(basis=hook_stop, heldForSelfResume=\d+s\)$/
    );
  });

  it('completed on the first stop without the detail — the control case', async () => {
    const verifyRequestedAt = mockTimeline(INCIDENT_WITHOUT_DETAIL);
    const completedAt = completedAtSpy();

    await runWait(['--verify'], T('23:37:30.000'), 2 * 60_000);

    expect(mockExit).toHaveBeenCalledWith(WaitExitCode.SUCCESS);
    expect(completedAt()!).toBeGreaterThanOrEqual(FIRST_STOP);
    expect(completedAt()!).toBeLessThan(FIRST_STOP + 6_000);
    expect(verifyRequestedAt()!).toBeLessThan(T('23:38:32.000'));
  });
});

/**
 * Issue #4613. The first stop of every row: 2026-11-23 02:47:31 UTC, when the
 * worker in #4574 sent its vitest run to the background and ended its turn.
 */
const ROW_STOP = Date.parse('2026-11-23T02:47:31.000Z');

/** A completion this long after an instant is "right after it" (one poll, 5 s, and a margin). */
const RIGHT_AFTER_MS = 6_000;

/** The row's events, from the timeline the oracle writes out. */
function rowTimeline(row: SelfResumeRow): TimelineEvent[] {
  const detail = row.detail === 'self_resume_pending' ? SELF_RESUME_PENDING_DETAIL : null;
  const events: TimelineEvent[] = [
    { at: ROW_STOP - PROMPT_BEFORE_STOP_MS, event: 'user_prompt_submit', detail: null },
    { at: ROW_STOP, event: 'stop', detail },
  ];
  const idle = idleOffsetMs(row);
  if (idle !== null) events.push({ at: ROW_STOP + idle, event: 'notification', detail: 'idle_prompt' });
  const wake = WAKE_OFFSET_MS[row.wake];
  if (wake !== null) {
    const wokenStop = ROW_STOP + wake + WOKEN_TURN_MS;
    // The `<task-notification>` opens the woken turn; it is not a prompt in the chat ledger.
    events.push({ at: ROW_STOP + wake, event: 'user_prompt_submit', detail: null });
    events.push({ at: wokenStop, event: 'stop', detail: null });
    if (row.idle === '+60s') {
      events.push({ at: wokenStop + IDLE_PROMPT_AFTER_STOP_MS, event: 'notification', detail: 'idle_prompt' });
    }
  }
  return events.sort((a, b) => a.at - b.at);
}

/** Which instant of the row's timeline `completedAt` came right after. */
function completedOn(row: SelfResumeRow, startAt: number, completedAt: number | null): string {
  if (completedAt === null) return 'never';
  if (startAt >= ROW_STOP && completedAt >= startAt && completedAt < startAt + RIGHT_AFTER_MS) return 'first-poll';
  const wake = WAKE_OFFSET_MS[row.wake];
  const instants: [string, number | null][] = [
    ['stop', ROW_STOP],
    ['idle_prompt', idleOffsetMs(row) === null ? null : ROW_STOP + IDLE_PROMPT_AFTER_STOP_MS],
    ['wake-stop', wake === null ? null : ROW_STOP + wake + WOKEN_TURN_MS],
    ['bound', ROW_STOP + HOLD_BOUND_MS],
  ];
  for (const [name, at] of instants) {
    if (at !== null && completedAt >= at && completedAt < at + RIGHT_AFTER_MS) return name;
  }
  return `unclassified(stop${completedAt >= ROW_STOP ? '+' : ''}${completedAt - ROW_STOP}ms)`;
}

async function runRow(row: SelfResumeRow): Promise<SelfResumeOutcome> {
  const options: TimelineOptions = {
    publishClosedDetail: row.server === 'closedDetail',
    retire: row.close === 'stop' ? undefined : { closedAt: ROW_STOP, closedBy: row.close },
    promptAt: ROW_STOP - PROMPT_BEFORE_STOP_MS,
  };
  mockTimeline(rowTimeline(row), options);
  const completedAt = completedAtSpy();
  const startAt = ROW_STOP + START_OFFSET_MS[row.start];

  await runWait([], startAt, ROW_STOP + HOLD_BOUND_MS + 20_000 - startAt);

  const completedLine = lines().find((l) => l.startsWith('Completed:')) ?? '';
  return {
    exit: mockExit.mock.calls[0]?.[0] as number,
    completedOn: completedOn(row, startAt, completedAt()) as SelfResumeOutcome['completedOn'],
    basis: /basis=([a-z_]+)/.exec(completedLine)?.[1] ?? '',
    held: completedLine.includes('heldForSelfResume='),
  };
}

describe('the oracle of Issue #4613 is about this build', () => {
  it('bounds the hold by the length wait uses', () => {
    expect(HOLD_BOUND_MS).toBe(SELF_RESUME_HOLD_MS);
  });

  it('builds the row timeline Claude really sends: idle_prompt 60 s after a stop it stays idle at', () => {
    const row: SelfResumeRow = {
      detail: 'self_resume_pending',
      idle: '+60s',
      start: 'stop+61s',
      wake: '+3min',
      close: 'stop',
      server: 'closedDetail',
    };
    expect(rowTimeline(row).map((e) => [e.at - ROW_STOP, e.event, e.detail])).toEqual([
      [-PROMPT_BEFORE_STOP_MS, 'user_prompt_submit', null],
      [0, 'stop', SELF_RESUME_PENDING_DETAIL],
      [60_000, 'notification', 'idle_prompt'],
      [180_000, 'user_prompt_submit', null],
      [240_000, 'stop', null],
      [300_000, 'notification', 'idle_prompt'],
    ]);
    // The idle_prompt moves the newest event, and leaves the turn and lastStopEventAt alone.
    const frame = currentOutputAt(ROW_STOP + 61_000, rowTimeline(row), { publishClosedDetail: true });
    expect(frame.sessionStatus).toBe('ready');
    expect(frame.lastStopEventAt).toBe(ROW_STOP);
    expect(frame.structuredEvents).toMatchObject({
      lastEventType: 'notification',
      lastEventDetail: 'idle_prompt',
      lastEventAt: ROW_STOP + 60_000,
      turnId: 'turn-1',
      closedAt: ROW_STOP,
      closedBy: 'stop',
      closedDetail: SELF_RESUME_PENDING_DETAIL,
    });
  });
});

defineTableTest<SelfResumeOutcome>({
  name: 'wait after a Claude stop that left background work behind, and its idle_prompt (Issue #4613)',
  axes: {
    detail: { values: STOP_DETAIL_VALUES, neutral: 'none' },
    idle: { values: IDLE_AFTER_STOP, neutral: 'none' },
    start: { values: WAIT_STARTS, neutral: 'stop+10s' },
    wake: { values: WAKES, neutral: 'never' },
    close: { values: CLOSED_BY, neutral: 'stop' },
    server: { values: SERVER_SHAPES, neutral: 'closedDetail' },
  },
  oracle: selfResumeOracle,
  run: (row: TableRow) => runRow(row as unknown as SelfResumeRow),
});
