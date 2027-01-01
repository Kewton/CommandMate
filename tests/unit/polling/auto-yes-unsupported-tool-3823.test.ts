/**
 * Auto-Yes sends nothing to gemini or vibe-local, and says why (Issue #3823).
 *
 * The real `detectAndRespondToPrompt` runs over each screen, with the sender and
 * the tmux module replaced by recorders: what is held is every key it would have
 * typed and the reason it left on the instance. The reason matters as much as
 * the silence. Without one, the notification gate reads the wait as "Auto-Yes is
 * about to answer" and tells nobody.
 *
 * claude and Command Code run through the same table so that each axis is seen
 * to change something; on the two unsupported tools none of them may.
 *
 * Screens: the claude and Command Code questions, Command Code's checkbox
 * question and agy's list are captures. No capture of a gemini or vibe-local question exists
 * (nor of any vibe-local confirmation), so those screens, the bare `(y/n)`, the
 * bare list and the other checkbox lists are written here.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

/** What reached the agent: answers through the sender, keys past it. */
const sent = vi.hoisted(() => ({ answers: [] as string[], keys: [] as string[] }));
vi.mock('@/lib/prompt-answer-sender', () => ({
  sendPromptAnswer: async ({ answer }: { answer: string }) => {
    sent.answers.push(answer);
  },
}));
vi.mock('@/lib/tmux/tmux', () => ({
  sendSpecialKeys: async (_session: string, keys: string[]) => {
    sent.keys.push(...keys);
  },
  sendKeys: async (_session: string, text: string, enter = true) => {
    sent.keys.push(text, ...(enter ? ['Enter'] : []));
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

/** The contract a tick reads; null passes through to the real lookup, which finds none. */
const contract = vi.hoisted(() => ({ override: null as unknown }));
vi.mock('@/lib/polling/auto-yes-policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/polling/auto-yes-policy')>();
  return {
    ...actual,
    getSessionAutoYesPolicy: (...args: Parameters<typeof actual.getSessionAutoYesPolicy>) =>
      (contract.override as ReturnType<typeof actual.getSessionAutoYesPolicy> | null) ??
      actual.getSessionAutoYesPolicy(...args),
  };
});

import { clearAllPollerStates, detectAndRespondToPrompt, type AutoYesPollerState } from '@/lib/auto-yes-poller';
import { clearAllAutoYesStates, setAutoYesEnabled } from '@/lib/auto-yes-state';
import {
  beginLaunchWindow,
  clearLaunchWindows,
  endLaunchWindow,
  recordLaunchDialogPress,
} from '@/lib/cli-tools/launch-window';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { runMigrations } from '@/lib/db/db-migrations';
import { stripAnsi, stripBoxDrawing } from '@/lib/detection/cli-patterns';
import { detectSessionStatus } from '@/lib/detection/status-detector';
import {
  recordAntigravityPermissionReceipt,
  resetAntigravityPermissionReceiptsForTests,
} from '@/lib/polling/antigravity-permission-receipts';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import {
  AUTO_YES_POLICY_UNKNOWN,
  resolveAutoAnswerWithPolicy,
  type AutoYesPolicyLookup,
} from '@/lib/polling/auto-yes-resolver';
import { clearPolicySuppressions, getLastPolicySuppression } from '@/lib/polling/auto-yes-suppression-state';
import { decidePromptPush } from '@/lib/push/prompt-push-gate';
import type { PromptData } from '@/types/models';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  AXES,
  GEMINI_CAPTURES,
  NOT_SUPPORTED,
  OTHER_AXES,
  answered,
  expectedFor,
  expectedForOther,
  withheld,
  type Gate,
  type Mode,
  type Observed,
  type OtherTool,
  type Screen,
  type Tool,
} from './auto-yes-unsupported-tool-3823.oracle';

const WT = 'wt-3823';
const ONE_HOUR = 3_600_000 as const;
const GATE_ENV = 'CM_AUTOYES_DIALOG_GATE';
const UNSUPPORTED = ['gemini', 'vibe-local'] as const;
const MODES: readonly Mode[] = ['recommended', 'careful'];

const FIXTURES = path.resolve(__dirname, '../../fixtures');
const fixture = (name: string): string => readFileSync(path.join(FIXTURES, name), 'utf8');

// --- the screens ---------------------------------------------------------------

const YES_NO = ['$ rm -rf build', '', 'Continue? (y/n)', ''].join('\n');
const LIST = ['Pick one:', '❯ 1. Yes', '  2. No', ''].join('\n');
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
const CHECKBOXES = [
  'Which files should I update?',
  '',
  '❯ 1. [ ] README',
  '  2. [ ] CHANGELOG',
  '  3. [ ] docs',
  '',
].join('\n');

const CAPTURED: Partial<Record<Tool, Partial<Record<Screen, string>>>> = {
  claude: { question: 'claude-live-2486/tabs-q1.txt' },
  'command-code': {
    question: 'command-code-askuserquestion-2754/singleselect-initial-unanswered-tabs.txt',
    checkboxes: 'command-code-askuserquestion-2754/multiselect-initial.txt',
  },
};
const WRITTEN: Record<Screen, string> = {
  'yes-no': YES_NO,
  list: LIST,
  question: QUESTION,
  checkboxes: CHECKBOXES,
};

function screenOf(tool: Tool, screen: Screen): string {
  const captured = CAPTURED[tool]?.[screen];
  return captured === undefined ? WRITTEN[screen] : fixture(captured);
}

/** agy's own approval dialog: its reader takes no other numbered list. */
const AGY_LIST = 'antigravity-live-2364/dialog-bash-oneline.txt';

const TRUST_DIALOG = 'gemini-live-3776/trust-dialog.txt';
const SIGN_IN = 'gemini-live-3776/after-enter-auth.txt';
/** A reply quoting the trust question above a permission. Written: no capture shows one. */
const PERMISSION_UNDER_A_QUOTE = [
  '✦ The dialog asks "Do you trust this folder?" before gemini starts.',
  '╭──────────────────────────────────────╮',
  "│ Allow execution of: 'npm'?           │",
  '│                                      │',
  '│ ● 1. Allow once                      │',
  '│   2. Allow for this session          │',
  '│   3. No, suggest changes (esc)       │',
  '╰──────────────────────────────────────╯',
].join('\n');

// --- the rig -------------------------------------------------------------------

const originalGateEnv = process.env[GATE_ENV];

beforeEach(() => {
  delete process.env[GATE_ENV];
  db = new Database(':memory:');
  runMigrations(db);
  sent.answers = [];
  sent.keys = [];
  contract.override = null;
  clearAllAutoYesStates();
  clearAllPollerStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
  clearLaunchWindows();
  resetAntigravityPermissionReceiptsForTests();
});

afterEach(() => {
  if (originalGateEnv === undefined) delete process.env[GATE_ENV];
  else process.env[GATE_ENV] = originalGateEnv;
  clearAllAutoYesStates();
  clearAllPollerStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
  clearLaunchWindows();
  resetAntigravityPermissionReceiptsForTests();
  db.close();
});

/** One tick of the poller over `raw`, with Auto-Yes on, as `pollAutoYes` calls it. */
async function tick(tool: CLIToolType, raw: string, mode: Mode = 'recommended'): Promise<Observed> {
  setAutoYesEnabled(WT, tool, true, ONE_HOUR, undefined, tool, mode);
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
  const result = await detectAndRespondToPrompt(WT, state, tool, clean, clean.split('\n'), tool, raw);
  return {
    result: result as Observed['result'],
    answers: sent.answers,
    keys: sent.keys,
    reason: getLastPolicySuppression(WT, tool, tool)?.reason ?? '-',
  };
}

function setGate(gate: string, tool: CLIToolType): void {
  if (gate !== 'unset') process.env[GATE_ENV] = gate.replace('own', tool);
}

const geminiSession = (): string => resolveSessionName('gemini', WT, 'gemini');

// --- the tables ----------------------------------------------------------------

defineTableTest<Observed>({
  name: '[#3823] what a tick types, and the reason it leaves',
  axes: AXES,
  oracle: expectedFor,
  run: (row) => {
    const tool = row.tool as Tool;
    setGate(row.gate as Gate, tool);
    return tick(tool, screenOf(tool, row.screen as Screen), row.mode as Mode);
  },
});

defineTableTest<Observed>({
  name: '[#3823] the other seven tools are answered as before',
  axes: OTHER_AXES,
  oracle: expectedForOther,
  run: (row) => {
    const tool = row.tool as OtherTool;
    setGate(String(row.gate), tool);
    // agy asked CommandMate about a tool call just now; without it nothing of agy's is answered.
    if (tool === 'antigravity') {
      recordAntigravityPermissionReceipt(WT, tool, tool, 'run_command', Date.now());
    }
    const screen = row.screen as Screen;
    return tick(tool, tool === 'antigravity' && screen === 'list' ? fixture(AGY_LIST) : WRITTEN[screen]);
  },
});

// --- outside the tables ----------------------------------------------------------

describe.each(MODES)('[#3823] gemini\'s captured screens after the launch, answer mode %s', (mode) => {
  it.each(GEMINI_CAPTURES)('%s: no key, %s', async (file, reason) => {
    expect(await tick('gemini', fixture(file), mode)).toStrictEqual(withheld(reason));
  });
});

describe('[#3823] while the launch is still answering gemini\'s folder-trust dialog', () => {
  it('the dialog itself stays the launch\'s', async () => {
    beginLaunchWindow(geminiSession());
    expect(await tick('gemini', fixture(TRUST_DIALOG))).toStrictEqual(withheld('agent-launch-dialog'));
  });

  it('and so it does right after the launch pressed its key, the window closed', async () => {
    recordLaunchDialogPress(geminiSession());
    expect(await tick('gemini', fixture(TRUST_DIALOG))).toStrictEqual(withheld('agent-launch-dialog'));
  });

  it.each([
    ['the sign-in choice', () => fixture(SIGN_IN)],
    ['a permission under a reply quoting the trust question', () => PERMISSION_UNDER_A_QUOTE],
  ] as const)('%s is not the launch\'s: no key, and the tool\'s reason', async (_label, screen) => {
    beginLaunchWindow(geminiSession());
    expect(await tick('gemini', screen())).toStrictEqual(withheld(NOT_SUPPORTED));
  });
});

describe('[#3823] a contract does not change the reason', () => {
  const CONTRACTS: ReadonlyArray<readonly [name: string, policy: AutoYesPolicyLookup, own: string]> = [
    ['off', { mode: 'off', allowPromptTypes: [], denyPatterns: [] }, 'mode-off'],
    ['a matching deny pattern', { mode: null, allowPromptTypes: [], denyPatterns: ['rm -rf'] }, 'deny-pattern'],
    ['a failed lookup', AUTO_YES_POLICY_UNKNOWN, 'policy-lookup-failed'],
  ];

  describe.each(CONTRACTS)('%s', (_name, policy, own) => {
    it.each(UNSUPPORTED)('%s: no key, the tool\'s reason', async (tool) => {
      contract.override = policy;
      expect(await tick(tool, YES_NO)).toStrictEqual(withheld(NOT_SUPPORTED));
    });

    it('control: command-code is withheld for the contract\'s reason', async () => {
      contract.override = policy;
      expect(await tick('command-code', YES_NO)).toStrictEqual(withheld(own));
    });
  });

  it('control: with no contract command-code is answered', async () => {
    expect(await tick('command-code', YES_NO)).toStrictEqual(answered('y'));
  });

  // The resolver on its own: `prompt --json` and the last look before a key ask
  // it without the steps of a tick before it.
  const option = (number: number, label: string, extra: object = {}) => ({ number, label, isDefault: number === 1, ...extra });
  const PROMPTS: ReadonlyArray<readonly [name: string, prompt: PromptData]> = [
    ['a yes/no', { type: 'yes_no', question: 'rm -rf build?', options: ['yes', 'no'], status: 'pending' }],
    [
      'a list',
      { type: 'multiple_choice', question: 'rm -rf build?', options: [option(1, 'Yes'), option(2, 'No')], status: 'pending' },
    ],
    [
      'a checkbox list',
      {
        type: 'multiple_choice',
        question: 'rm -rf build?',
        options: [option(1, 'a'), option(2, 'b')],
        multiSelect: true,
        status: 'pending',
      },
    ],
    [
      'a row that takes typed text',
      {
        type: 'multiple_choice',
        question: 'rm -rf build?',
        options: [option(1, 'Type something', { requiresTextInput: true })],
        status: 'pending',
      },
    ],
  ];

  describe.each(UNSUPPORTED)('the resolver, %s', (tool) => {
    it.each(PROMPTS)('%s: withheld under every contract and under none', (_name, prompt) => {
      const policies: Array<AutoYesPolicyLookup> = [null, ...CONTRACTS.map(([, policy]) => policy)];
      expect(policies.map((policy) => resolveAutoAnswerWithPolicy(prompt, policy, tool))).toEqual(
        policies.map(() => ({ answer: null, suppressedBy: NOT_SUPPORTED })),
      );
    });

    it('a question answered with its recommended option: withheld too', () => {
      const [, list] = PROMPTS[1];
      expect(resolveAutoAnswerWithPolicy(list, null, tool, { optionRecommendations: undefined })).toEqual({
        answer: null,
        suppressedBy: NOT_SUPPORTED,
      });
    });
  });

  it('control: the resolver answers, or withholds for its own reason, on command-code', () => {
    const [, yesNo] = PROMPTS[0];
    const [, checkboxes] = PROMPTS[2];
    expect(resolveAutoAnswerWithPolicy(yesNo, null, 'command-code')).toEqual({ answer: 'y', suppressedBy: null });
    expect(resolveAutoAnswerWithPolicy(checkboxes, null, 'command-code')).toEqual({ answer: null, suppressedBy: null });
    expect(CONTRACTS.map(([, policy]) => resolveAutoAnswerWithPolicy(yesNo, policy, 'command-code').suppressedBy)).toEqual(
      CONTRACTS.map(([, , own]) => own),
    );
  });
});

describe('[#3823] a confirmation left to a person is shown and announced', () => {
  const gateOf = (tool: CLIToolType, waitingSince: number) =>
    decidePromptPush({ worktreeId: WT, cliToolId: tool, instanceId: tool, waitingSince });

  it.each([
    ['gemini', 'the trust dialog, cursor on 1. Trust folder', () => fixture(TRUST_DIALOG)],
    ['gemini', 'the sign-in choice', () => fixture(SIGN_IN)],
    ['vibe-local', 'a (y/n)', () => YES_NO],
  ] as const)('%s, %s: no key, listed as waiting, notified', async (tool, _label, screen) => {
    // The launch is over: it answered nothing, or the tool drew this late.
    beginLaunchWindow(resolveSessionName(tool, WT, tool));
    endLaunchWindow(resolveSessionName(tool, WT, tool));
    const waitingSince = Date.now() - 1;

    expect(await tick(tool, screen())).toStrictEqual(withheld(NOT_SUPPORTED));
    expect(detectSessionStatus(screen(), tool)).toMatchObject({ status: 'waiting', hasActivePrompt: true });
    expect(gateOf(tool, waitingSince)).toMatchObject({
      suppress: false,
      reason: 'policy-withheld',
      suppressedBy: NOT_SUPPORTED,
    });
  });

  it('control: inside the launch window the trust dialog is announced as the launch\'s', async () => {
    beginLaunchWindow(geminiSession());
    const waitingSince = Date.now() - 1;
    await tick('gemini', fixture(TRUST_DIALOG));
    expect(gateOf('gemini', waitingSince)).toMatchObject({ suppress: false, suppressedBy: 'agent-launch-dialog' });
  });

  it('control: an answered confirmation is not announced', async () => {
    const waitingSince = Date.now() - 1;
    expect(await tick('command-code', YES_NO)).toStrictEqual(answered('y'));
    expect(gateOf('command-code', waitingSince)).toMatchObject({ suppress: true, reason: 'auto-yes-answering' });
  });
});
