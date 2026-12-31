/**
 * Issue #4879: a permission dialog after a stop that left background work behind must not make
 * `wait` report completion while that work is still running.
 *
 * Claude's stop can say that background work will wake the agent, and `wait` holds on it. The
 * server keeps that word on the record of the turn the stop closed; a dialog that comes up later
 * starts a record of its own, and the word is no longer on the payload.
 *
 * No payload is written by hand. A row is a script of timed steps: hook events go into the real
 * session state, the pane shows one of a few Claude screens, and every read of `current-output` is
 * answered by the real `buildCurrentOutput` at that moment. The poller is the real `pollWorktree`
 * (`ask` for its own row) over a real `ApiClient`. Only the edges are fake: the clock, the pane
 * capture, the database, the Auto-Yes state, the browser push and `fetch`. The one thing done to a
 * payload is to drop a single field an older server did not publish.
 *
 * Expected values come from wait-self-resume-dialog-4879.oracle.ts, which does not import src/.
 * Row names say whether the row was red before the fix or is a control.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { defineTableTest, type AlikeSpec, type TableRow } from '../../../helpers/table-test';
import { restoreFetch } from '../../../helpers/mock-api';
import { buildClaudeIdleComposerFrame } from '../../../fixtures/claude-idle-composer';
import { buildClaude1000RowPermissionFrame } from '../../../fixtures/claude-1000-row-prompt';
import { CLAUDE_MODEL_OVERLAY_V2_1_218 } from '../../../fixtures/claude-model-overlay';

const edge = vi.hoisted(() => ({
  screen: '',
  sessionAlive: true,
  autoYes: null as null | { enabled: boolean; enabledAt: number; expiresAt: number },
}));

vi.mock('@/lib/db', () => ({ getSessionState: vi.fn(() => null), createMessage: vi.fn() }));
vi.mock('@/lib/ws-server', () => ({
  broadcast: vi.fn(),
  broadcastMessage: vi.fn(),
  hasRoomSubscribers: vi.fn(() => false),
}));
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: () => ({
        getSessionName: () => 'mcbd-test-session',
        isRunning: () => Promise.resolve(edge.sessionAlive),
      }),
    }),
  },
}));
vi.mock('@/lib/session/cli-session', () => ({
  captureSessionOutput: vi.fn(() => Promise.resolve(edge.screen)),
}));
vi.mock('@/lib/polling/auto-yes-manager', () => ({
  getAutoYesState: vi.fn(() => edge.autoYes),
  buildCompositeKey: (worktreeId: string, cliToolId: string, instanceId?: string) =>
    `${worktreeId}:${cliToolId}:${instanceId ?? cliToolId}`,
  getLastServerResponseTimestamp: vi.fn(() => null),
  isPollerActive: vi.fn(() => edge.autoYes !== null),
}));

import { createAskCommand } from '../../../../src/cli/commands/ask';
import { pollWorktree, type PollWorktreeOptions } from '../../../../src/cli/commands/wait';
import { ApiClient } from '../../../../src/cli/utils/api-client';
import { buildCurrentOutput } from '@/lib/session/current-output-builder';
import {
  beginAgentEventGeneration,
  clearAgentStopEvents,
  recordAgentEvent,
  recordAgentStopEvent,
  reportPermissionRequestPending,
} from '@/lib/session/agent-event-state';
import {
  clearSessionStarting,
  markSessionStarting,
  resetSessionStartingState,
} from '@/lib/session/session-starting-state';
import { SELF_RESUME_PENDING_DETAIL, type AgentEventType } from '@/lib/hooks/agent-event-types';
import {
  agentHandover,
  askHeldUntilWake,
  AT,
  backgroundNoteLine,
  dialogOracle,
  dialogOutlastsBound,
  DIALOGS,
  ENDINGS,
  heldToBound,
  heldToSecondBound,
  heldUntilWake,
  IDLE_AT,
  INTERPOSED,
  ON_PROMPTS,
  PROMISES,
  publishedHoldLine,
  questionAnsweredThenQuiet,
  releasedByDialog,
  releasedByRestart,
  rememberedHoldLine,
  selectionListHandover,
  SERVERS,
  sessionGone,
  stalled,
  STARTS,
  STARTS_BEFORE_DIALOG,
  timedOut,
  timeoutExit,
  unheldAfterDialog,
  unreadableHandover,
  upstreamFault,
  wokenTurnHandover,
  type DialogRow,
  type Ended,
  type HoldLineFacts,
  type NotedExit,
  type Outcome,
  type ReportedPrompt,
} from './wait-self-resume-dialog-4879.oracle';

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

const RULE = '─'.repeat(40);

const SCREEN = {
  /** The composer with the end-of-turn marker above it: read as finished. */
  idle: buildClaudeIdleComposerFrame(),
  dialog: buildClaude1000RowPermissionFrame(),
  working: [
    '⏺ running the build',
    '✻ Working… (12s · esc to interrupt)',
    '',
    RULE,
    '❯ ',
    RULE,
    '  esc to interrupt',
  ].join('\n'),
  /** Neither a composer, a dialog nor a spinner: nothing the detector can name. */
  unreadable: ['a pane that shows', 'nothing the detector knows'].join('\n'),
  /** A menu driven with the arrow keys: a selection list, not a prompt with an answer. */
  selectionList: CLAUDE_MODEL_OVERLAY_V2_1_218,
  /** Back at the composer with an upstream API failure on it. */
  fault: [
    ' ▐▛███▛█   Claude Code v2.1.236',
    '❯ Say the single word: ping',
    '⏺ API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually ' +
      'temporary. Try again in a moment.',
    '✻ Sautéed for 1s',
    RULE,
    '❯  ',
    '  ⏸ manual mode on · ? for shortcuts',
  ].join('\n'),
} as const;

// ---------------------------------------------------------------------------
// The script of a row
// ---------------------------------------------------------------------------

const STOP_MS = Date.parse('2026-10-20T03:00:00.000Z');
const STOP_ISO = new Date(STOP_MS).toISOString();
const ms = (sec: number): number => STOP_MS + sec * 1000;
const secNow = (): number => (Date.now() - STOP_MS) / 1000;

const SESSION = 'session-1';
const OTHER_SESSION = 'session-2';

interface Step {
  /** Seconds after the stop. */
  at: number;
  run: (worktreeId: string) => void;
}

/** A hook event, recorded the way the event service does: a stop also stamps its instant. */
function hook(at: number, event: AgentEventType, detail: string | null = null, sessionId = SESSION): Step {
  return {
    at,
    run: (worktreeId) => {
      recordAgentEvent(worktreeId, 'claude', 'claude', { event, at: ms(at), detail, sessionId });
      if (event === 'stop') recordAgentStopEvent(worktreeId, 'claude', 'claude', ms(at));
    },
  };
}

const forecast = (at: number, toolName: string): Step => ({
  at,
  run: (worktreeId) => reportPermissionRequestPending(worktreeId, 'claude', 'claude', toolName, ms(at)),
});
const newProcess = (at: number): Step => ({
  at,
  run: (worktreeId) => beginAgentEventGeneration(worktreeId, 'claude', 'claude', ms(at)),
});
const show = (at: number, screen: string): Step => ({
  at,
  run: () => {
    edge.screen = screen;
  },
});

const PROMPT: Step[] = [show(AT.prompt, SCREEN.working), hook(AT.prompt, 'user_prompt_submit')];
const stop = (detail: string | null): Step[] => [hook(AT.stop, 'stop', detail), show(AT.stop, SCREEN.idle)];
const PROMISING_STOP = stop(SELF_RESUME_PENDING_DETAIL);
const notice = (at: number): Step => hook(at, 'notification', 'permission_prompt');
const DIALOG: Step[] = [notice(AT.dialog), show(AT.dialog, SCREEN.dialog)];
const DIALOG_GONE = show(AT.dialogGone, SCREEN.idle);
const WAKE: Step[] = [
  hook(AT.ending, 'user_prompt_submit'),
  show(AT.ending, SCREEN.working),
  hook(AT.wokenStop, 'stop'),
  show(AT.wokenStop, SCREEN.idle),
];
/** The shape of the Issue: a promise, a dialog that is answered, and then the wake. */
const THROUGH_DIALOG: Step[] = [...PROMPT, ...PROMISING_STOP, ...DIALOG, DIALOG_GONE];

function dialogSteps(row: DialogRow): Step[] {
  switch (row.interposed) {
    case 'none':
      return [];
    case 'notification':
      return [...DIALOG, DIALOG_GONE];
    case 'notification-twice':
      return [...DIALOG, notice(AT.dialogAgain), DIALOG_GONE];
    case 'forecast':
      return [forecast(AT.dialog, 'Edit'), show(AT.dialog, SCREEN.dialog), DIALOG_GONE];
    case 'forecast-then-notification':
      return [
        forecast(AT.dialog, 'Edit'),
        show(AT.dialog, SCREEN.dialog),
        notice(AT.dialogAgain),
        DIALOG_GONE,
      ];
  }
}

function endingSteps(row: DialogRow): Step[] {
  switch (row.ending) {
    case 'wake':
      return WAKE;
    case 'next-stop':
      return [hook(AT.ending, 'stop')];
    case 'session-end':
      return [hook(AT.ending, 'session_end', 'other')];
    case 'generation':
      return [newProcess(AT.ending)];
  }
}

function tableScript(row: DialogRow): Step[] {
  return [
    ...PROMPT,
    ...stop(row.promise === 'pending' ? SELF_RESUME_PENDING_DETAIL : null),
    ...dialogSteps(row),
    hook(row.idleAt, 'notification', 'idle_prompt'),
    ...endingSteps(row),
  ];
}

// ---------------------------------------------------------------------------
// The run of a row
// ---------------------------------------------------------------------------

/** The one field an older server did not publish. */
type MissingField = 'closedDetail' | 'dialogPendingMaxMs';

interface Scenario {
  script: Step[];
  /** When the command starts, in seconds after the stop. */
  startAt: number;
  options?: Omit<PollWorktreeOptions, 'instance'>;
  missing?: MissingField;
  autoYes?: boolean;
  /** Drive `ask` instead of `wait`; its own send is then the prompt. */
  viaAsk?: boolean;
}

interface Line {
  at: number;
  text: string;
}

interface Run {
  outcome: Outcome;
  worktreeId: string;
  stderr: Line[];
  /** `structuredEvents.turnId` of every payload read, with when it was read. */
  turnIds: { at: number; turnId: string | null }[];
}

/** Past the 30-minute bound with room to spare; a run that is still going then has no outcome. */
const GIVE_UP_SEC = 2_000;

/** What only the exit-10 and exit-124 line about background work says. */
const BACKGROUND_NOTE = 'can report completion before that work is done';

const db = {} as Database.Database;
// Taken before any fake timer is installed: the driver waits for real promise work with it.
const realSetImmediate = globalThis.setImmediate;
const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockStdout = vi.spyOn(console, 'log').mockImplementation(() => {});
const mockStderr = vi.spyOn(console, 'error').mockImplementation(() => {});
vi.spyOn(console, 'warn').mockImplementation(() => {});

let runs = 0;

beforeEach(() => {
  clearAgentStopEvents();
  resetSessionStartingState();
  edge.screen = '';
  edge.sessionAlive = true;
  edge.autoYes = null;
});

afterEach(() => {
  restoreFetch();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  mockExit.mockReset().mockImplementation((() => {}) as never);
  mockStdout.mockReset().mockImplementation(() => {});
  mockStderr.mockReset().mockImplementation(() => {});
});

const json = (data: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  }) as unknown as Response;

function reportedPrompt(output: Record<string, unknown> | undefined): ReportedPrompt | null {
  if (!output) return null;
  // Not every exit 10 lists options: only a parsed dialog is sure to.
  const options = Array.isArray(output.options)
    ? (output.options as { number: number; label: string }[])
    : [];
  return {
    cliToolId: output.cliToolId as string,
    type: output.type as string,
    question: output.question as string,
    options: options.map(({ number, label }) => ({ number, label })),
    status: output.status as string,
    answerVia: output.answerVia as string,
  };
}

async function play(scenario: Scenario): Promise<Run> {
  runs += 1;
  const worktreeId = `wt-4879-${runs}`;
  const { script, startAt, options, missing, viaAsk } = scenario;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(ms(AT.prompt));
  if (scenario.autoYes) {
    edge.autoYes = { enabled: true, enabledAt: ms(AT.prompt), expiresAt: ms(3 * 3600) };
  }

  const stderr: Line[] = [];
  mockStderr.mockImplementation((...args: unknown[]) => {
    stderr.push({ at: secNow(), text: String(args[0]) });
  });

  let promptSentAt = ms(AT.prompt);
  let sawScreenClose = false;
  const turnIds: Run['turnIds'] = [];

  const currentOutput = async (url: URL): Promise<Response> => {
    const built = await buildCurrentOutput(db, worktreeId, 'claude', 'claude', undefined, {
      freshCapture: url.searchParams.get('fresh') === '1',
    });
    const payload = JSON.parse(JSON.stringify(built)) as { structuredEvents: Record<string, unknown> };
    if (missing) delete payload.structuredEvents[missing];
    if (payload.structuredEvents.closedBy === 'scraper_evidence') sawScreenClose = true;
    turnIds.push({ at: secNow(), turnId: (payload.structuredEvents.turnId as string | null) ?? null });
    return json(payload);
  };

  const answer = async (url: URL, method: string): Promise<Response> => {
    const path = url.pathname;
    if (path === `/api/worktrees/${worktreeId}/current-output`) return currentOutput(url);
    if (path === `/api/worktrees/${worktreeId}/messages`) {
      return json([{ role: 'user', content: 'do it', timestamp: new Date(promptSentAt).toISOString() }]);
    }
    if (path === '/api/capabilities') {
      return json({ serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] });
    }
    if (path.endsWith('/resolve-target')) {
      return json({ cliToolId: 'claude', instanceId: 'claude', resolvedBy: 'roster', conflict: null });
    }
    if (path === `/api/worktrees/${worktreeId}/send` && method === 'POST') {
      promptSentAt = Date.now();
      edge.screen = SCREEN.working;
      hook(secNow(), 'user_prompt_submit').run(worktreeId);
      return json({ id: 'sent-1', worktreeId, role: 'user', content: 'do it' }, 201);
    }
    // Includes `/api/asks/capabilities`: a server without reply attribution.
    return json({ error: 'Not found' }, 404);
  };

  let inFlight = 0;
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    inFlight += 1;
    try {
      return await answer(new URL(String(input)), init?.method ?? 'GET');
    } finally {
      inFlight -= 1;
    }
  }) as unknown as typeof fetch;

  /** Let everything that needs no clock finish: the answer of a read, and what the poller does with it. */
  const settle = async (): Promise<void> => {
    let quiet = 0;
    while (quiet < 3) {
      await new Promise<void>((resolve) => realSetImmediate(() => resolve()));
      quiet = inFlight === 0 ? quiet + 1 : 0;
    }
  };

  // Array.prototype.sort is stable: steps of the same instant keep the order they were written in.
  const steps = [...script].sort((a, b) => a.at - b.at);
  for (const step of steps.filter((s) => s.at < startAt)) {
    vi.setSystemTime(ms(step.at));
    step.run(worktreeId);
  }
  vi.setSystemTime(ms(startAt));
  for (const step of steps.filter((s) => s.at >= startAt)) {
    setTimeout(() => step.run(worktreeId), (step.at - startAt) * 1000);
  }

  let ended: { exit: number; at: number; prompt: ReportedPrompt | null } | null = null;
  let failure: unknown = null;
  if (viaAsk) {
    // Outside tmux, so the command does not ask a real one who is sending.
    vi.stubEnv('TMUX', '');
    mockExit.mockImplementation(((code?: number) => {
      ended ??= { exit: code ?? 0, at: secNow(), prompt: null };
    }) as never);
    createAskCommand()
      .parseAsync(['node', 'ask', worktreeId, 'do it', '--instance', 'claude', '--timeout', '600'])
      .catch((error: unknown) => {
        failure = error;
      });
  } else {
    pollWorktree(new ApiClient({ baseUrl: 'http://localhost:3000' }), worktreeId, {
      ...options,
      instance: 'claude',
    }).then(
      (result) => {
        ended = {
          exit: result.exitCode,
          at: secNow(),
          prompt: reportedPrompt(result.output as unknown as Record<string, unknown> | undefined),
        };
      },
      (error: unknown) => {
        failure = error;
      },
    );
  }

  await settle();
  while (ended === null && failure === null && secNow() < GIVE_UP_SEC && vi.getTimerCount() > 0) {
    await vi.advanceTimersToNextTimerAsync();
    await settle();
  }
  if (failure !== null) throw failure;

  const end = ended as { exit: number; at: number; prompt: ReportedPrompt | null } | null;
  const completed = stderr.find((line) => line.text.startsWith('Completed: '))?.text ?? '';
  const held = /heldForSelfResume=(\d+)s/.exec(completed);
  return {
    worktreeId,
    stderr,
    turnIds,
    outcome: {
      exit: end?.exit ?? null,
      at: end?.at ?? null,
      basis: /basis=([a-z_]+)/.exec(completed)?.[1] ?? null,
      held: held ? Number(held[1]) : null,
      movedPast: stderr.filter((line) => line.text.includes('has moved past the stop')).length,
      backgroundNote: stderr.filter((line) => line.text.includes(BACKGROUND_NOTE)).length,
      prompt: end?.prompt ?? null,
      sawScreenClose,
    },
  };
}

const outcomeOf = async (scenario: Scenario): Promise<Outcome> => (await play(scenario)).outcome;

const endedOf = async (scenario: Scenario): Promise<Ended> => {
  const { exit, at, basis } = await outcomeOf(scenario);
  return { exit, at, basis };
};

const notedExitOf = async (scenario: Scenario): Promise<NotedExit> => {
  const { exit, at, backgroundNote } = await outcomeOf(scenario);
  return { exit, at, backgroundNote };
};

function runTableRow(cells: TableRow): Promise<Outcome> {
  const row = cells as unknown as DialogRow;
  return outcomeOf({
    script: tableScript(row),
    startAt: row.startAt,
    options: { onPrompt: row.onPrompt },
    ...(row.server === 'no-closedDetail' ? { missing: 'closedDetail' as const } : {}),
  });
}

// ---------------------------------------------------------------------------
// The tables
// ---------------------------------------------------------------------------

const seconds = (value: unknown): string => `${(value as number) > 0 ? '+' : ''}${value as number}s`;
const plain = (value: unknown): string => String(value);
const markAxis = (mark: string) => ({ values: [mark], neutral: mark, label: plain });

const START_BEFORE_STOP: AlikeSpec = {
  value: -9,
  reason: 'polls of a wait started at -9s and at +1s fall on the same instants after the stop',
};

/** The rows the fix changes: the promise was read, and then a dialog came up. */
const isRedFirst = (cells: TableRow): boolean => {
  const row = cells as unknown as DialogRow;
  return row.promise === 'pending' && row.interposed !== 'none' && row.startAt < AT.dialog;
};

defineTableTest<Outcome>({
  name: 'wait after a stop with background work, a dialog in between (Issue #4879)',
  axes: {
    mark: markAxis('[先に赤]'),
    interposed: {
      values: DIALOGS,
      neutral: 'notification',
      label: plain,
      alike: [
        { value: 'forecast', reason: 'a forecast dialog starts the same kind of record as a notified one' },
        { value: 'notification-twice', reason: 'a repeated notice is added to the record the first one started' },
        { value: 'forecast-then-notification', reason: 'the notice is added to the record its forecast started' },
      ],
    },
    idleAt: {
      values: IDLE_AT,
      neutral: 60,
      label: seconds,
      alike: [{ value: 24, reason: 'idle_prompt opens no turn and closes none, whenever it comes' }],
    },
    ending: { values: ENDINGS, neutral: 'wake', label: plain },
    promise: { values: ['pending'], neutral: 'pending', label: plain },
    startAt: { values: STARTS_BEFORE_DIALOG, neutral: 1, label: seconds, alike: [START_BEFORE_STOP] },
    server: {
      values: SERVERS,
      neutral: 'now',
      label: plain,
      alike: [
        {
          value: 'no-closedDetail',
          reason: 'the promise is read before the dialog on both servers, and kept the same way after it',
        },
      ],
    },
    onPrompt: { values: ON_PROMPTS, neutral: 'human', label: plain },
  },
  oracle: dialogOracle,
  run: runTableRow,
});

defineTableTest<Outcome>({
  name: 'wait with no promise read, or no dialog in between, is unchanged (Issue #4879)',
  axes: {
    mark: markAxis('[対照]'),
    interposed: { values: INTERPOSED, neutral: 'none', label: plain },
    idleAt: { values: IDLE_AT, neutral: 60, label: seconds },
    ending: { values: ENDINGS, neutral: 'wake', label: plain },
    promise: { values: PROMISES, neutral: 'pending', label: plain },
    startAt: { values: STARTS, neutral: 1, label: seconds, alike: [START_BEFORE_STOP] },
    server: { values: SERVERS, neutral: 'now', label: plain },
    onPrompt: { values: ON_PROMPTS, neutral: 'human', label: plain },
  },
  exclude: [{ when: isRedFirst, reason: 'asserted by the table of rows that were red before the fix' }],
  oracle: dialogOracle,
  run: runTableRow,
});

// ---------------------------------------------------------------------------
// Named rows
// ---------------------------------------------------------------------------

const human: Scenario['options'] = { onPrompt: 'human' };

describe('the hold survives a dialog (Issue #4879)', () => {
  it('[先に赤] another session stops while the dialog is still up', async () => {
    const script = [...THROUGH_DIALOG, hook(17, 'stop', null, OTHER_SESSION), ...WAKE];
    expect(await outcomeOf({ script, startAt: 1, options: human })).toStrictEqual(heldUntilWake(1, 1));
  });

  it('[先に赤] no wake comes: reported 30 minutes after the stop, not after the dialog', async () => {
    const script = [...THROUGH_DIALOG, hook(60, 'notification', 'idle_prompt')];
    expect(await outcomeOf({ script, startAt: 1, options: human })).toStrictEqual(heldToBound(1));
  }, 60_000);

  it('[先に赤] a second stop that promises again is held to its own 30 minutes', async () => {
    const script = [...THROUGH_DIALOG, hook(AT.ending, 'stop', SELF_RESUME_PENDING_DETAIL)];
    expect(await outcomeOf({ script, startAt: 1, options: human })).toStrictEqual(
      heldToSecondBound(1, AT.ending),
    );
  }, 60_000);

  it('[先に赤] the first poll that reads the promise still shows a working screen', async () => {
    const script = [...THROUGH_DIALOG, show(1, SCREEN.working), ...WAKE];
    // The stop outranks the working screen, so the hold starts on that very poll.
    expect(await outcomeOf({ script, startAt: 8, options: human })).toStrictEqual(heldUntilWake(8, 8));
  });

  it('[先に赤] the first poll that reads the promise shows a screen nothing can read', async () => {
    const script = [...THROUGH_DIALOG, show(1, SCREEN.unreadable), ...WAKE];
    // Nothing is held on an unreadable screen: the hold starts when the composer is back, at +23s.
    expect(await outcomeOf({ script, startAt: 8, options: human })).toStrictEqual(heldUntilWake(8, 23));
  });

  it('[先に赤] a second dialog after the screen has closed the record of the first', async () => {
    const script = [
      ...THROUGH_DIALOG,
      notice(42),
      show(42, SCREEN.dialog),
      show(52, SCREEN.idle),
      ...WAKE,
    ];
    expect(await outcomeOf({ script, startAt: 1, options: human })).toStrictEqual(heldUntilWake(1, 1));
  });

  it("[先に赤] --on-prompt agent, and the target's Auto-Yes answers the dialog", async () => {
    const script = [...THROUGH_DIALOG, ...WAKE];
    expect(
      await outcomeOf({ script, startAt: 1, options: { onPrompt: 'agent' }, autoYes: true }),
    ).toStrictEqual(heldUntilWake(1, 1));
  });

  it("[先に赤] ask, and the target's Auto-Yes answers the dialog", async () => {
    const script = [...PROMISING_STOP, ...DIALOG, DIALOG_GONE, ...WAKE];
    expect(await outcomeOf({ script, startAt: -9, autoYes: true, viaAsk: true })).toStrictEqual(
      askHeldUntilWake(-9),
    );
  });
});

describe('what still ends a held wait after a dialog (Issue #4879)', () => {
  it('[先に赤] --timeout', async () => {
    const script = [...THROUGH_DIALOG, ...WAKE];
    expect(
      await outcomeOf({ script, startAt: -9, options: { onPrompt: 'human', timeout: 40 } }),
    ).toStrictEqual(timedOut(-9, 40));
  });

  it('[先に赤] --stall-timeout', async () => {
    const script = [...THROUGH_DIALOG, ...WAKE];
    expect(
      await outcomeOf({ script, startAt: 1, options: { onPrompt: 'human', stallTimeout: 20 } }),
    ).toStrictEqual(stalled(1, 20));
  });

  it('[先に赤] the session disappears', async () => {
    const gone: Step = {
      at: 32,
      run: () => {
        edge.sessionAlive = false;
      },
    };
    expect(
      await outcomeOf({ script: [...THROUGH_DIALOG, gone], startAt: 1, options: human }),
    ).toStrictEqual(sessionGone(1, 32));
  });

  it('[先に赤] an upstream fault under --fail-on-upstream-fault', async () => {
    const script = [...THROUGH_DIALOG, show(32, SCREEN.fault)];
    expect(
      await outcomeOf({ script, startAt: 1, options: { onPrompt: 'human', failOnUpstreamFault: true } }),
    ).toStrictEqual(upstreamFault(1, 32));
  });

  it('[対照] a server that publishes no turn record: the dialog ends the hold as before', async () => {
    const script = [...THROUGH_DIALOG, ...WAKE];
    expect(
      await outcomeOf({ script, startAt: 1, options: human, missing: 'dialogPendingMaxMs' }),
    ).toStrictEqual(releasedByDialog(1));
  });

  it('[対照] the agent is restarted, and a dialog of the new process is up when it has started', async () => {
    let launch: number | null = null;
    const script: Step[] = [
      ...PROMPT,
      ...PROMISING_STOP,
      {
        at: 12,
        run: (worktreeId) => {
          launch = markSessionStarting(worktreeId, 'claude', 'claude', ms(12));
          edge.screen = SCREEN.working;
        },
      },
      newProcess(13),
      notice(17),
      show(17, SCREEN.dialog),
      {
        at: 19,
        run: (worktreeId) => {
          if (launch === null) throw new Error('the launch was not recorded');
          clearSessionStarting(worktreeId, 'claude', 'claude', launch);
        },
      },
      DIALOG_GONE,
    ];
    expect(await outcomeOf({ script, startAt: 1, options: human })).toStrictEqual(releasedByRestart(1, 19));
  });

  it('[対照] --on-prompt agent leaves with the same exit 10 on the same poll', async () => {
    const { exit, at, prompt } = await outcomeOf({
      script: [...THROUGH_DIALOG, ...WAKE],
      startAt: 1,
      options: { onPrompt: 'agent' },
    });
    expect({ exit, at, prompt }).toStrictEqual(agentHandover(1));
  });
});

describe('what an exit 10 or 124 says about the background work (Issue #4879)', () => {
  const agent: Scenario['options'] = { onPrompt: 'agent' };
  const humanFor = (timeout: number): Scenario['options'] => ({ onPrompt: 'human', timeout });
  /** The dialog comes up after the promise and nobody answers it. */
  const DIALOG_STAYS: Step[] = [...PROMPT, ...PROMISING_STOP, ...DIALOG];

  const notesOf = (run: Run): string[] =>
    run.stderr.map((line) => line.text).filter((text) => text.includes(BACKGROUND_NOTE));

  it('[先に赤] the whole line, once, when a dialog is handed over', async () => {
    const run = await play({ script: [...THROUGH_DIALOG, ...WAKE], startAt: 1, options: agent });
    expect(notesOf(run)).toStrictEqual([backgroundNoteLine(10, run.worktreeId, STOP_ISO)]);
  });

  it('[先に赤] the whole line, once, when --timeout ends the wait', async () => {
    const run = await play({ script: DIALOG_STAYS, startAt: 1, options: humanFor(40) });
    expect(notesOf(run)).toStrictEqual([backgroundNoteLine(124, run.worktreeId, STOP_ISO)]);
  });

  it('[対照] a screen nothing can read, with the promise still on the payload', async () => {
    const script = [...PROMPT, ...PROMISING_STOP, show(AT.dialog, SCREEN.unreadable)];
    expect(await notedExitOf({ script, startAt: 1, options: agent })).toStrictEqual(
      unreadableHandover(1, AT.dialog, 'published'),
    );
  });

  it('[対照] a selection list, with the promise still on the payload', async () => {
    const script = [...PROMPT, ...PROMISING_STOP, show(AT.dialog, SCREEN.selectionList)];
    expect(await notedExitOf({ script, startAt: 1, options: agent })).toStrictEqual(
      selectionListHandover(1, AT.dialog, 'published'),
    );
  });

  // Auto-Yes answers the dialog, so `wait` goes past it with a promise the payload no longer shows.
  const SECOND_SCREEN_AT = 32;

  it('[先に赤] a screen nothing can read, after a dialog that Auto-Yes answered', async () => {
    const script = [...THROUGH_DIALOG, show(SECOND_SCREEN_AT, SCREEN.unreadable)];
    expect(await notedExitOf({ script, startAt: 1, options: agent, autoYes: true })).toStrictEqual(
      unreadableHandover(1, SECOND_SCREEN_AT, 'remembered'),
    );
  });

  it('[先に赤] a selection list, after a dialog that Auto-Yes answered', async () => {
    const script = [...THROUGH_DIALOG, show(SECOND_SCREEN_AT, SCREEN.selectionList)];
    expect(await notedExitOf({ script, startAt: 1, options: agent, autoYes: true })).toStrictEqual(
      selectionListHandover(1, SECOND_SCREEN_AT, 'remembered'),
    );
  });

  it('[対照] a dialog inside the woken turn', async () => {
    const shownAt = 102;
    const script = [
      ...PROMPT,
      ...PROMISING_STOP,
      hook(AT.ending, 'user_prompt_submit'),
      show(AT.ending, SCREEN.working),
      notice(shownAt),
      show(shownAt, SCREEN.dialog),
    ];
    expect(await notedExitOf({ script, startAt: 1, options: agent })).toStrictEqual(
      wokenTurnHandover(1, shownAt),
    );
  });

  it('[先に赤] --timeout while the dialog is still up', async () => {
    expect(await notedExitOf({ script: DIALOG_STAYS, startAt: 1, options: humanFor(40) })).toStrictEqual(
      timeoutExit(1, 40, 'remembered'),
    );
  });

  it('[対照] --timeout with no dialog, the promise still on the payload', async () => {
    const script = [...PROMPT, ...PROMISING_STOP];
    expect(await notedExitOf({ script, startAt: 1, options: humanFor(40) })).toStrictEqual(
      timeoutExit(1, 40, 'published'),
    );
  });

  it('[対照] --timeout while a dialog is up after a stop that promised nothing', async () => {
    // The unreadable screen keeps that stop from being reported before the dialog comes up.
    const script = [...PROMPT, ...stop(null), show(1, SCREEN.unreadable), ...DIALOG];
    expect(await notedExitOf({ script, startAt: 8, options: humanFor(40) })).toStrictEqual(
      timeoutExit(8, 40, 'none'),
    );
  });

  it('[対照] --timeout past the bound of the hold, with the promise still remembered', async () => {
    // Before the server gives the dialog's record up as stale, 30 minutes after the dialog.
    expect(await notedExitOf({ script: DIALOG_STAYS, startAt: 1, options: humanFor(1_805) })).toStrictEqual(
      timeoutExit(1, 1_805, 'remembered'),
    );
  }, 60_000);
});

describe('a stop that promised nothing (Issue #4879)', () => {
  it('[対照] is not held when it was first read under an unreadable screen, before a dialog', async () => {
    const script = [...PROMPT, ...stop(null), show(1, SCREEN.unreadable), ...DIALOG, DIALOG_GONE];
    expect(await outcomeOf({ script, startAt: 8, options: human })).toStrictEqual(unheldAfterDialog(8));
  });
});

describe('known limits, as they answer today (Issue #4879)', () => {
  it('[対照] an answered question opens a turn, which ends the hold', async () => {
    const script = [
      ...PROMPT,
      ...PROMISING_STOP,
      forecast(AT.dialog, 'AskUserQuestion'),
      show(AT.dialog, SCREEN.dialog),
      hook(AT.dialogGone, 'post_tool_use', 'AskUserQuestion'),
      DIALOG_GONE,
    ];
    expect(await endedOf({ script, startAt: 1, options: human })).toStrictEqual(questionAnsweredThenQuiet(1));
  });

  it('[対照] a dialog that is still up 30 minutes after the stop', async () => {
    const answeredAt = 1_822;
    const script = [...PROMPT, ...PROMISING_STOP, ...DIALOG, show(answeredAt, SCREEN.idle)];
    expect(await endedOf({ script, startAt: 1, options: human })).toStrictEqual(
      dialogOutlastsBound(1, answeredAt),
    );
  }, 60_000);
});

describe('the line a held wait prints (Issue #4879)', () => {
  const HOLD_LINE = 'ended its turn with background work still running';
  const holdLineAt = (run: Run, sec: number): string | null =>
    run.stderr.find((line) => line.at === sec && line.text.includes(HOLD_LINE))?.text ?? null;

  const missingOn = (server: (typeof SERVERS)[number]): Pick<Scenario, 'missing'> =>
    server === 'no-closedDetail' ? { missing: 'closedDetail' } : {};

  for (const server of SERVERS) {
    it(`[先に赤] after the dialog it names the remembered stop, not the dialog's record (server=${server})`, async () => {
      const run = await play({
        script: [...THROUGH_DIALOG, ...WAKE],
        startAt: 1,
        options: human,
        ...missingOn(server),
      });
      const line = holdLineAt(run, 26) ?? '';
      const facts: HoldLineFacts = {
        stoppedAt: /stoppedAt=([^,)]+)/.exec(line)?.[1] ?? null,
        detail: /\w+=self_resume_pending/.exec(line)?.[0] ?? null,
        namesClose: line.includes('closedBy='),
      };
      expect(facts).toStrictEqual(rememberedHoldLine(server, STOP_ISO));
    });

    it(`[対照] while the promise is on the payload the line is unchanged (server=${server})`, async () => {
      const run = await play({
        script: [...PROMPT, ...PROMISING_STOP, ...WAKE],
        startAt: 1,
        options: human,
        ...missingOn(server),
      });
      const turnId = run.turnIds.find((read) => read.at === 1)?.turnId ?? 'no turn was read';
      expect(holdLineAt(run, 1)).toBe(publishedHoldLine(server, run.worktreeId, STOP_ISO, turnId));
    });
  }
});
