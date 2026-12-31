/**
 * An Auto-Yes tick whose screen came back empty (Issue #5027).
 *
 * A tmux that ran out of time can exit 0 with nothing, so the capture is `''`
 * and no error. A tick that takes it for a screen reads "the question is gone":
 * it forgets what it just answered, how much of the text the stop condition has
 * seen, and how many failures came in a row. Such a tick has to decide nothing.
 *
 * The poller is woken by its own timer, on a fake clock. Only the capture and
 * the keys are replaced.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));
vi.mock('@/lib/session/cli-session', () => ({
  captureSessionOutput: vi.fn(),
  getSessionPresence: vi.fn(),
}));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', () => ({
  broadcastTerminalSnapshotAfterInteraction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/tmux/tmux', () => ({
  readPaneForeground: async () => 'other' as const,
  // Issue #5044: the pane, read again right before the first key, still shows what the tick read.
  capturePane: async () => vi.mocked(captureSessionOutput).mock.results.at(-1)?.value ?? '',
  sendKeys: vi.fn(),
  sendSpecialKeys: vi.fn(),
}));
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: () => ({ getSessionName: (id: string) => `claude-${id}`, name: 'Claude' }),
    }),
  },
}));
vi.mock('@/lib/db/db-instance', () => ({
  getDbInstance: () => ({ prepare: () => ({ get: () => undefined, run: () => undefined }) }),
}));

import { AUTO_STOP_ERROR_THRESHOLD } from '@/config/auto-yes-config';
import {
  clearAllAutoYesStates,
  clearAllPollerStates,
  getAutoYesState,
  isPollerActive,
  MAX_BACKOFF_MS,
  POLLING_INTERVAL_MS,
  setAutoYesEnabled,
  startAutoYesPolling,
  stopAllAutoYesPolling,
} from '@/lib/polling/auto-yes-manager';
import { captureSessionOutput, getSessionPresence } from '@/lib/session/cli-session';
import { sendSpecialKeys } from '@/lib/tmux/tmux';

const WORKTREE_ID = 'wt-5027';
const KEY = `${WORKTREE_ID}:claude`;
const ONE_HOUR = 3_600_000 as const;

/** The wait after an answer, and the one after a tick with nothing to do. */
const AFTER_ANSWER_MS = 5_000;
const NEXT_TICK_MS = 2_000;

const QUESTION = 'Select an option:\n❯ 1. Yes\n  2. No';
const ANOTHER_QUESTION = 'Select another option:\n❯ 1. Yes\n  2. No';
const QUIET = 'idle';
const UNREAD = '';

/** Answers to a claude menu: each is one call, whatever keys it holds. */
const answers = (): number => vi.mocked(sendSpecialKeys).mock.calls.length;
const captures = (): number => vi.mocked(captureSessionOutput).mock.calls.length;

/** What the ticks read, in order; the last one again and again. An `Error` is a failed capture. */
function screens(...list: ReadonlyArray<string | Error>): void {
  let index = 0;
  vi.mocked(captureSessionOutput).mockImplementation(async () => {
    const screen = list[Math.min(index, list.length - 1)];
    index += 1;
    if (screen instanceof Error) throw screen;
    return screen;
  });
}

/** Let a tick run to its end: it imports modules, which takes real turns of the event loop. */
async function settle(): Promise<void> {
  await vi.dynamicImportSettled();
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

function start(stopPattern?: string): void {
  setAutoYesEnabled(WORKTREE_ID, 'claude', true, ONE_HOUR, stopPattern);
  startAutoYesPolling(WORKTREE_ID, 'claude');
}

/** Stop a row whose rig did not do what the row is about. */
function premise(holds: boolean, what: string): void {
  if (!holds) throw new Error(`前提: ${what} (captures=${captures()}, answers=${answers()})`);
}

beforeEach(() => {
  // `setImmediate` stays real, for `settle`.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(1_700_000_000_000);
  clearAllAutoYesStates();
  clearAllPollerStates();
  vi.mocked(captureSessionOutput).mockReset();
  vi.mocked(getSessionPresence).mockReset().mockResolvedValue('present');
  vi.mocked(sendSpecialKeys).mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  stopAllAutoYesPolling();
  vi.useRealTimers();
});

describe('a tick that read nothing decides nothing (Issue #5027)', () => {
  it('[先に赤] the question it answered a moment ago is not answered a second time', async () => {
    screens(QUESTION, UNREAD, QUESTION);
    start();

    await advance(POLLING_INTERVAL_MS);
    premise(captures() === 1 && answers() === 1, 'the question was not answered once');
    await advance(AFTER_ANSWER_MS);
    premise(captures() === 2, 'the tick after the answer did not come');
    await advance(NEXT_TICK_MS);
    // Seven seconds after the answer. After ten, answering it again is right.
    premise(captures() === 3, 'the question was not read again');

    expect(answers()).toBe(1);
  });

  it('[先に赤] text the stop condition has already seen does not stop it, and new text still does', async () => {
    const seen = `DEPLOY FINISHED\n${QUIET}`;
    screens(seen, UNREAD, seen, `${seen}\nDEPLOY FINISHED`);
    start('DEPLOY FINISHED');

    await advance(POLLING_INTERVAL_MS);
    await advance(NEXT_TICK_MS);
    premise(captures() === 2 && getAutoYesState(WORKTREE_ID, 'claude')?.enabled === true, 'it did not get this far');
    await advance(NEXT_TICK_MS);
    premise(captures() === 3, 'the same text was not read again');
    const enabledOnSeenText = getAutoYesState(WORKTREE_ID, 'claude')?.enabled;
    await advance(NEXT_TICK_MS);

    expect({ enabledOnSeenText, enabledOnNewText: getAutoYesState(WORKTREE_ID, 'claude')?.enabled }).toStrictEqual({
      enabledOnSeenText: true,
      enabledOnNewText: false,
    });
  });

  it('[先に赤] it does not break a run of failures: the next one reaches the limit', async () => {
    const failure = new Error('Failed to capture Claude output: boom');
    const beforeLimit = AUTO_STOP_ERROR_THRESHOLD - 1;
    screens(...Array.from({ length: beforeLimit }, () => failure), UNREAD, failure);
    start();

    /** Failed ticks come further and further apart, so go by the captures. */
    const untilCaptures = async (count: number): Promise<void> => {
      for (let step = 0; step < 1_000 && captures() < count; step += 1) {
        await vi.advanceTimersByTimeAsync(POLLING_INTERVAL_MS);
      }
      await settle();
      premise(captures() === count, `the capture number ${count} did not come`);
    };
    await untilCaptures(beforeLimit);
    premise(getAutoYesState(WORKTREE_ID, 'claude')?.enabled === true, 'it stopped before the limit');
    await untilCaptures(beforeLimit + 1);
    premise(getAutoYesState(WORKTREE_ID, 'claude')?.enabled === true, 'it stopped on the empty screen');
    await untilCaptures(beforeLimit + 2);

    const state = getAutoYesState(WORKTREE_ID, 'claude');
    expect({ enabled: state?.enabled, stopReason: state?.stopReason ?? '-' }).toStrictEqual({
      enabled: false,
      stopReason: 'consecutive_errors',
    });
  });

  it('[対照] it types nothing, and the next tick comes', async () => {
    screens(UNREAD, QUIET);
    start();

    await advance(POLLING_INTERVAL_MS);
    premise(captures() === 1, 'the first tick did not come');
    await advance(NEXT_TICK_MS);

    expect({
      answers: answers(),
      captures: captures(),
      polling: isPollerActive(KEY),
      enabled: getAutoYesState(WORKTREE_ID, 'claude')?.enabled,
    }).toStrictEqual({ answers: 0, captures: 2, polling: true, enabled: true });
  });

  it('[対照] a new question after it is answered as before', async () => {
    screens(QUESTION, UNREAD, ANOTHER_QUESTION);
    start();

    await advance(POLLING_INTERVAL_MS);
    premise(captures() === 1 && answers() === 1, 'the first question was not answered once');
    await advance(AFTER_ANSWER_MS);
    premise(captures() === 2, 'the tick after the answer did not come');
    await advance(NEXT_TICK_MS);
    premise(captures() === 3, 'the new question was not read');

    expect(answers()).toBe(2);
  });

  it('[対照] a poller waiting for its session does not take it for the session having come up', async () => {
    const poller = () => globalThis.__autoYesPollerStates?.get(KEY);
    screens(new Error('Claude session does not exist'), UNREAD);
    vi.mocked(getSessionPresence).mockResolvedValue('absent');
    start();

    await advance(POLLING_INTERVAL_MS);
    premise(captures() === 1 && poller()?.waitingForSession === true, 'it is not waiting for a session');
    await advance(MAX_BACKOFF_MS);
    premise(captures() === 2 && poller() !== undefined, 'the tick of that wait did not come');

    expect({
      waiting: poller()?.waitingForSession,
      appearedAt: poller()?.sessionAppearedAt ?? '-',
    }).toStrictEqual({ waiting: true, appearedAt: '-' });
  });
});
