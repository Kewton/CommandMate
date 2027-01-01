/**
 * `prompt --json` gives the reason the poller leaves, for a tool the operator
 * stopped (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`, Issue #3823).
 *
 * The poller records `stopped-by-operator` and the observation re-judges the same
 * screen on its own path. The two are held to one screen here: a re-judgement that
 * said `question-left-to-human` would name the answer mode as the way out, and one
 * that said `policy-permits` would promise an answer nobody sends.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const sent = vi.hoisted(() => ({ answers: [] as string[] }));
vi.mock('@/lib/prompt-answer-sender', () => ({
  sendPromptAnswer: async ({ answer }: { answer: string }) => {
    sent.answers.push(answer);
  },
}));
vi.mock('@/lib/tmux/tmux', () => ({
  sendSpecialKeys: async (_session: string, keys: string[]) => {
    sent.answers.push(...keys);
  },
  sendKeys: async (_session: string, text: string) => {
    sent.answers.push(text);
  },
}));
vi.mock('@/lib/tmux/tmux-capture-cache', () => ({ invalidateCache: vi.fn() }));
vi.mock('@/lib/session/cli-session', () => ({ captureSessionOutput: vi.fn(), captureSessionOutputFresh: vi.fn() }));
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', () => ({
  broadcastTerminalSnapshotAfterInteraction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn() }));
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: (tool: string) => ({ getSessionName: (id: string) => `cm-${id}-${tool}`, name: tool }),
    }),
  },
}));

let db: Database.Database;
vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => db }));

import { clearAllPollerStates, detectAndRespondToPrompt, type AutoYesPollerState } from '@/lib/auto-yes-poller';
import { clearAllAutoYesStates, setAutoYesEnabled } from '@/lib/auto-yes-state';
import { clearLaunchWindows } from '@/lib/cli-tools/launch-window';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { runMigrations } from '@/lib/db/db-migrations';
import { stripAnsi, stripBoxDrawing } from '@/lib/detection/cli-patterns';
import { STATUS_REASON } from '@/lib/detection/status-reason';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import type { AutoYesPolicy } from '@/lib/polling/auto-yes-resolver';
import { clearPolicySuppressions, getLastPolicySuppression } from '@/lib/polling/auto-yes-suppression-state';
import { detectPromptOnCleanFrame } from '@/lib/polling/response-checker';
import { buildPromptObservation, type ObservationInput } from '@/lib/prompt-observation/observe';

type Mode = 'recommended' | 'careful';

const WT = 'wt-3823-observe-stop';
const NOW = 1_800_000_000_000;
const GATE_ENV = 'CM_AUTOYES_DIALOG_GATE';
const originalGateEnv = process.env[GATE_ENV];

const PERMISSION = ['Allow execution?', '❯ 1. Yes', '  2. No', ''].join('\n');
/** The key hints under it are what the reader tells a question by. */
const QUESTION = [
  'Which database should this use?',
  '',
  '❯ 1. PostgreSQL (Recommended)',
  '  2. SQLite',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
  '',
].join('\n');
const SCREENS: ReadonlyArray<readonly [name: string, raw: string]> = [
  ['a bare (y/n)', '$ rm -rf build\n\nContinue? (y/n)\n'],
  ['a numbered confirmation', PERMISSION],
  ['a question', QUESTION],
];

beforeEach(() => {
  delete process.env[GATE_ENV];
  db = new Database(':memory:');
  runMigrations(db);
  sent.answers = [];
  clearAllAutoYesStates();
  clearAllPollerStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
  clearLaunchWindows();
});

afterEach(() => {
  if (originalGateEnv === undefined) delete process.env[GATE_ENV];
  else process.env[GATE_ENV] = originalGateEnv;
  clearAllAutoYesStates();
  clearAllPollerStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
  db.close();
});

/** The reason one tick of the poller leaves over `raw`, or null; no key may go out with one. */
async function pollerReason(tool: CLIToolType, raw: string, mode: Mode): Promise<string | null> {
  setAutoYesEnabled(WT, tool, true, 3_600_000, undefined, tool, mode);
  const state: AutoYesPollerState = {
    timerId: null,
    cliToolId: tool,
    instanceId: tool,
    consecutiveErrors: 0,
    currentInterval: 2000,
    lastServerResponseTimestamp: null,
    lastAnsweredPromptKey: null,
    lastAnsweredAt: null,
    stopCheckBaselineLength: -1,
  };
  const clean = stripBoxDrawing(stripAnsi(raw));
  await detectAndRespondToPrompt(WT, state, tool, clean, clean.split('\n'), tool, raw);
  const reason = getLastPolicySuppression(WT, tool, tool)?.reason ?? null;
  if (reason !== null) expect(sent.answers).toEqual([]);
  return reason;
}

/** What `prompt --json` publishes for the same screen, with the prompt the tool's reader reads on it. */
function observed(tool: CLIToolType, raw: string, mode: Mode, policy: AutoYesPolicy | null = null) {
  const clean = stripBoxDrawing(stripAnsi(raw));
  const { promptData } = detectPromptOnCleanFrame(clean, tool, clean.split('\n'), raw);
  if (!promptData) throw new Error(`${tool}'s reader reads no prompt on the screen`);
  const input: ObservationInput = {
    worktreeId: WT,
    cliToolId: tool,
    instanceId: tool,
    resolvedBy: 'explicit',
    payload: {
      isRunning: true,
      sessionName: `mcbd-${tool}-${WT}`,
      sessionStatus: 'waiting',
      sessionStatusReason: STATUS_REASON.PROMPT_DETECTED,
      fullOutput: raw,
      isPromptWaiting: true,
      promptData,
      promptView: null,
      isSelectionListActive: false,
      isPagerActive: false,
      isDismissablePanelActive: false,
      isUnclassifiedActive: false,
      startingSince: null,
      autoYes: { enabled: true, expiresAt: null, lastSuppression: null, lastEnterFallback: null },
      autoYesAnswerMode: mode,
      serverPollerActive: true,
    },
    sessionGeneration: NOW - 60_000,
    contract: { policy, taskId: policy ? 'task-1' : null },
    appearance: { note: () => NOW - 5_000, forget: () => {} },
    now: NOW,
  };
  return buildPromptObservation(input).autoYes.contractEvaluation;
}

describe.each(['claude', 'codex', 'copilot', 'command-code'] as const)('[#3823] %s stopped: one reason on both paths', (tool) => {
  describe.each(['own=stop', '*=stop'])('%s', (setting) => {
    beforeEach(() => {
      process.env[GATE_ENV] = setting.replace('own', tool);
    });

    describe.each(['recommended', 'careful'] as const)('answer mode %s', (mode) => {
      it.each(SCREENS)('%s', async (_name, raw) => {
        expect(await pollerReason(tool, raw, mode)).toBe('stopped-by-operator');
        expect(observed(tool, raw, mode)).toEqual({
          state: 'base-withholds',
          reason: 'stopped-by-operator',
          contract: null,
        });
      });
    });
  });

  it('a contract that says off is named beside it, and is not the reason', () => {
    process.env[GATE_ENV] = `${tool}=stop`;
    const off: AutoYesPolicy = { mode: 'off', allowPromptTypes: [], denyPatterns: [] };
    expect(observed(tool, PERMISSION, 'recommended', off)).toEqual({
      state: 'base-withholds',
      reason: 'stopped-by-operator',
      contract: { taskId: 'task-1', mode: 'off' },
    });
  });
});

describe('[#3823] what the setting does not touch', () => {
  it.each(['gemini', 'vibe-local'] as const)('%s keeps its own reason on both paths', async (tool) => {
    process.env[GATE_ENV] = '*=stop';
    expect(await pollerReason(tool, PERMISSION, 'recommended')).toBe('tool-not-supported');
    expect(observed(tool, PERMISSION, 'recommended')).toMatchObject({ reason: 'tool-not-supported' });
  });

  it('command-code with another tool stopped is answered, and the observation permits it', async () => {
    process.env[GATE_ENV] = 'claude=stop';
    expect(await pollerReason('command-code', PERMISSION, 'recommended')).toBeNull();
    expect(sent.answers).toEqual(['1']);
    expect(observed('command-code', PERMISSION, 'recommended')).toEqual({ state: 'policy-permits', contract: null });
  });

  it('command-code with no setting: a question under careful keeps the mode\'s reason', async () => {
    expect(await pollerReason('command-code', QUESTION, 'careful')).toBe('question-left-to-human');
    expect(observed('command-code', QUESTION, 'careful')).toMatchObject({ reason: 'question-left-to-human' });
  });
});
