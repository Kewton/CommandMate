/**
 * `CM_AUTOYES_DIALOG_GATE`: `stop` leaves every confirmation to a person, and
 * `legacy` is read as though it were not written (Issue #3823).
 *
 * The first table runs the real `detectAndRespondToPrompt` over each screen with
 * the sender and the tmux module replaced by recorders: what is held is every
 * key it would have typed and the reason it left. The second holds the tick, the
 * permission request and the badge to one reading of the value. Outside them:
 * a `stop` that arrives after the answer was decided, how the value is read, the
 * one notice about entries that are not, and the lines the guides give to copy.
 *
 * `stop` and its reason are strings here, and nothing new is imported: the file
 * must load, and its other rows pass, before either exists.
 *
 * Screens: every `dialog` is a capture. So are the questions of claude and
 * Command Code; codex's is its model picker, the one numbered choice of its own
 * that its rules vouch for and that is no permission. The bare `(y/n)` and the
 * question of copilot, opencode-v2 and gemini are written here, because no
 * capture of one exists.
 *
 * @vitest-environment node
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

/** What reached the agent: answers through the sender, keys past it. */
const sent = vi.hoisted(() => ({
  answers: [] as string[],
  keys: [] as string[],
  /** Run as the sender is entered, before the answer counts as typed. */
  onSend: null as ((params: { stillAllowedAtSend?: () => boolean }) => boolean) | null,
  /** Run while the tick waits for the ownership check, its answer decided. */
  onOwnership: null as (() => void) | null,
}));
vi.mock('@/lib/prompt-answer-sender', () => ({
  sendPromptAnswer: async (params: { answer: string; stillAllowedAtSend?: () => boolean }) => {
    if (sent.onSend !== null && !sent.onSend(params)) return;
    sent.answers.push(params.answer);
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
  checkWorktreeSessionOwnership: async () => {
    sent.onOwnership?.();
    return { verdict: 'owned', sessionPath: null };
  },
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

const mockLogger = vi.hoisted(() => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: vi.fn() };
  logger.withContext.mockReturnValue(logger);
  return logger;
});
vi.mock('@/lib/logger', () => ({
  createLogger: () => mockLogger,
  generateRequestId: () => 'test-request-id',
}));

import { clearAllPollerStates, detectAndRespondToPrompt, type AutoYesPollerState } from '@/lib/auto-yes-poller';
import { clearAllAutoYesStates, getEnabledAutoYesByWorktree, setAutoYesEnabled } from '@/lib/auto-yes-state';
import { beginLaunchWindow, clearLaunchWindows } from '@/lib/cli-tools/launch-window';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { runMigrations } from '@/lib/db/db-migrations';
import { stripAnsi, stripBoxDrawing } from '@/lib/detection/cli-patterns';
import { decidePermissionRequest } from '@/lib/hooks/permission-decision-service';
import { parsePermissionRequestPayload } from '@/lib/hooks/permission-request-payload';
import {
  recordAntigravityPermissionReceipt,
  resetAntigravityPermissionReceiptsForTests,
} from '@/lib/polling/antigravity-permission-receipts';
import {
  assessPromptAnswerability,
  evaluateAutoYesDialogGate,
  evaluateDialogPresence,
} from '@/lib/polling/auto-yes-dialog-gate';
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
import { withUsageDeclaration } from '@tests/helpers/usage-declaration';
import {
  AGREEMENT_AXES,
  ANSWERED_TOOLS,
  AXES,
  EXCLUDE,
  JUDGED_BEFORE_STOP,
  NOTICED,
  NOTICE_MARK,
  NOTICE_MAX_CHARS,
  NOT_NOTICED,
  NOT_SUPPORTED,
  READINGS,
  STOPPED,
  UNVOUCHED_LISTS,
  answered,
  expectedAgreement,
  expectedFor,
  withheld,
  type Agreement,
  type Mode,
  type Observed,
  type Screen,
  type Tool,
} from './auto-yes-stop-setting-3823.oracle';

const WT = 'wt-3823-stop';
const ONE_HOUR = 3_600_000 as const;
const GATE_ENV = 'CM_AUTOYES_DIALOG_GATE';

const TESTS = path.resolve(__dirname, '../..');
const read = (file: string): string => readFileSync(path.join(TESTS, file), 'utf8');
const fixture = (name: string): string => read(path.join('fixtures', name));

// --- the screens ---------------------------------------------------------------

const YES_NO = ['$ rm -rf build', '', 'Continue? (y/n)', ''].join('\n');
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

const DIALOG: Partial<Record<Tool, string>> = {
  claude: 'fixtures/claude-confirm-live-3791/lookalike-bash-approval-200x60.txt',
  codex: 'fixtures/codex-dialogs-0155/dialog-approval-run-command.txt',
  copilot: 'unit/lib/detection/fixtures/copilot-live-1885/permission-dialog.txt',
  antigravity: 'fixtures/antigravity-live-2364/dialog-bash-oneline.txt',
  'command-code': 'fixtures/command-code-live-2250/dialog-shell-command.txt',
  // Its sign-in choice: gemini has no rules, and no permission of its was captured.
  gemini: 'fixtures/gemini-live-3776/after-enter-auth.txt',
};
const CAPTURED_QUESTION: Partial<Record<Tool, string>> = {
  claude: 'fixtures/claude-live-2486/tabs-q1.txt',
  codex: 'fixtures/codex-dialogs-0155/dialog-model-picker.txt',
  'command-code': 'fixtures/command-code-askuserquestion-2754/singleselect-initial-unanswered-tabs.txt',
};

function dialogOf(tool: Tool): string {
  const file = DIALOG[tool];
  if (file === undefined) throw new Error(`no dialog screen for ${tool}`);
  return read(file);
}

function screenOf(tool: Tool, screen: Screen): string {
  if (screen === 'yes-no') return YES_NO;
  if (screen === 'dialog') return dialogOf(tool);
  const captured = CAPTURED_QUESTION[tool];
  return captured === undefined ? QUESTION : read(captured);
}

/** The tools whose confirmation a tick answers today, so that `stop` has an answer to hold back. */
const WITH_DIALOG = ['claude', 'codex', 'copilot', 'antigravity', 'command-code'] as const;

// --- the rig -------------------------------------------------------------------

const originalGateEnv = process.env[GATE_ENV];
const shared = globalThis as unknown as Record<string, unknown>;

/** agy's answers and permission requests need a declared plan; no other tool reads it. */
withUsageDeclaration('api-key');

beforeEach(() => {
  delete process.env[GATE_ENV];
  delete shared[NOTICE_MARK];
  vi.clearAllMocks();
  db = new Database(':memory:');
  runMigrations(db);
  sent.answers = [];
  sent.keys = [];
  sent.onSend = null;
  sent.onOwnership = null;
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
  delete shared[NOTICE_MARK];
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
  // agy asked CommandMate about a tool call just now; without it nothing of agy's is answered.
  if (tool === 'antigravity') recordAntigravityPermissionReceipt(WT, tool, tool, 'run_command', Date.now());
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
    reason: reasonOf(tool),
  };
}

const reasonOf = (tool: CLIToolType): string => getLastPolicySuppression(WT, tool, tool)?.reason ?? '-';

function setGate(setting: string, tool: CLIToolType): void {
  if (setting !== 'unset') process.env[GATE_ENV] = setting.replaceAll('own', tool);
}

/** The verdict on `git status`, asked for over the hook or opencode's API. */
function requestVerdict(tool: CLIToolType): Agreement['request'] {
  const payload = parsePermissionRequestPayload({
    session_id: 's-3823',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'git status', description: 'run a command' },
  });
  if (!payload) throw new Error('payload failed to parse');
  const verdict = decidePermissionRequest({ worktreeId: WT, cliToolId: tool, instanceId: tool }, payload);
  return {
    behavior: verdict.behavior,
    reason: verdict.reason,
    suppressedBy: verdict.suppressedBy ?? '-',
    mode: verdict.mode ?? '-',
  };
}

// --- the tables ----------------------------------------------------------------

defineTableTest<Observed>({
  name: '[#3823] what a tick types under each setting, and the reason it leaves',
  axes: AXES,
  exclude: EXCLUDE,
  oracle: expectedFor,
  run: (row) => {
    const tool = row.tool as Tool;
    setGate(String(row.setting), tool);
    return tick(tool, screenOf(tool, row.screen as Screen), row.mode as Mode);
  },
});

defineTableTest<Agreement>({
  name: '[#3823] the screen, the permission request and the badge read the setting alike',
  axes: AGREEMENT_AXES,
  oracle: expectedAgreement,
  run: async (row) => {
    const tool = row.tool as Tool;
    setGate(String(row.setting), tool);
    const { reason } = await tick(tool, YES_NO);
    return {
      screen: reason,
      request: requestVerdict(tool),
      notAnswering: getEnabledAutoYesByWorktree().get(WT)?.[tool]?.notAnswering ?? '-',
    };
  },
});

// --- outside the tables ----------------------------------------------------------

describe('[#3823] a stop that arrives after the answer was decided', () => {
  it.each(WITH_DIALOG)('%s, while the session is being checked: no key, and the reason', async (tool) => {
    sent.onOwnership = () => setGate('own=stop', tool);
    expect(await tick(tool, dialogOf(tool))).toStrictEqual(withheld(STOPPED));
  });

  it.each(WITH_DIALOG)('%s, while the answer waits for the input: the sender is told no', async (tool) => {
    const told: unknown[] = [];
    sent.onSend = ({ stillAllowedAtSend }) => {
      setGate('own=stop', tool);
      told.push(stillAllowedAtSend?.());
      return told[0] === true;
    };
    await tick(tool, dialogOf(tool));
    expect({ told, answers: sent.answers, reason: reasonOf(tool) }).toEqual({
      told: [false],
      answers: [],
      reason: STOPPED,
    });
  });

  // What the sender asks of the screen it reads again right before the first key.
  it.each(WITH_DIALOG)('%s, at the last reading of the screen: the gate refuses it', (tool) => {
    const clean = stripBoxDrawing(stripAnsi(dialogOf(tool)));
    const allowed = (setting: string): boolean =>
      evaluateAutoYesDialogGate(tool, 'multiple_choice', clean, {
        ...process.env,
        [GATE_ENV]: setting.replaceAll('own', tool),
      }).allowed;
    expect({ unset: allowed(''), own: allowed('own=stop'), all: allowed('*=stop') }).toEqual({
      unset: true,
      own: false,
      all: false,
    });
  });

  it.each(WITH_DIALOG)('control: %s is answered when nothing stops it', async (tool) => {
    const told: unknown[] = [];
    sent.onSend = ({ stillAllowedAtSend }) => {
      told.push(stillAllowedAtSend?.());
      return true;
    };
    expect(await tick(tool, dialogOf(tool))).toStrictEqual(answered('1'));
    expect(told).toEqual([true]);
  });
});

describe('[#3823] the screens judged before the setting keep their own reason', () => {
  it.each(JUDGED_BEFORE_STOP)('%s, %s: %s', async (tool, file, reason) => {
    setGate('own=stop', tool);
    expect(await tick(tool, fixture(file))).toStrictEqual(withheld(reason));
  });

  it('copilot\'s folder-trust dialog stays the launch\'s while it is answering', async () => {
    setGate('own=stop', 'copilot');
    beginLaunchWindow(resolveSessionName('copilot', WT, 'copilot'));
    expect(await tick('copilot', fixture('launch-dialog-live-3790/copilot-trust-dialog-1-0-91.txt'))).toStrictEqual(
      withheld('agent-launch-dialog'),
    );
  });
});

describe('[#3823] a captured list the tool\'s rules refuse', () => {
  describe.each(UNVOUCHED_LISTS)('%s, %s', (tool, file) => {
    it.each([
      ['own=legacy', 'unclassified-frame'],
      ['*=legacy', 'unclassified-frame'],
      ['own=stop', STOPPED],
      ['*=stop', STOPPED],
    ])('%s: no key, %s', async (setting, reason) => {
      setGate(setting, tool);
      expect(await tick(tool, fixture(file))).toStrictEqual(withheld(reason));
    });
  });
});

describe('[#3823] the resolver alone', () => {
  const option = (number: number, label: string, extra: object = {}) => ({ number, label, isDefault: number === 1, ...extra });
  const yesNo: PromptData = { type: 'yes_no', question: 'rm -rf build?', options: ['yes', 'no'], status: 'pending' };
  const list = (options: ReturnType<typeof option>[], extra: object = {}): PromptData => ({
    type: 'multiple_choice',
    question: 'rm -rf build?',
    options,
    status: 'pending',
    ...extra,
  });
  const PROMPTS: ReadonlyArray<readonly [name: string, prompt: PromptData]> = [
    ['a yes/no', yesNo],
    ['a list', list([option(1, 'Yes'), option(2, 'No')])],
    ['a checkbox list', list([option(1, 'a'), option(2, 'b')], { multiSelect: true })],
    ['a row that takes typed text', list([option(1, 'Type something', { requiresTextInput: true })])],
  ];
  const POLICIES: readonly AutoYesPolicyLookup[] = [
    null,
    { mode: 'off', allowPromptTypes: [], denyPatterns: [] },
    { mode: null, allowPromptTypes: [], denyPatterns: ['rm -rf'] },
    AUTO_YES_POLICY_UNKNOWN,
  ];

  describe.each(ANSWERED_TOOLS)('%s stopped', (tool) => {
    it.each(PROMPTS)('%s: withheld for this reason under every contract and under none', (_name, prompt) => {
      setGate('own=stop', tool);
      expect(POLICIES.map((policy) => resolveAutoAnswerWithPolicy(prompt, policy, tool))).toEqual(
        POLICIES.map(() => ({ answer: null, suppressedBy: STOPPED })),
      );
    });
  });

  it.each(READINGS)('%j, asked about %s: stopped is %s', (value, tool, stopped) => {
    process.env[GATE_ENV] = value;
    expect(resolveAutoAnswerWithPolicy(yesNo, null, (tool ?? undefined) as CLIToolType | undefined)).toEqual(
      stopped ? { answer: null, suppressedBy: STOPPED } : { answer: 'y', suppressedBy: null },
    );
  });

  it.each(['gemini', 'vibe-local'] as const)('%s stays not supported, whatever the setting', (tool) => {
    for (const setting of ['own=stop', '*=stop']) {
      setGate(setting, tool);
      expect(resolveAutoAnswerWithPolicy(yesNo, null, tool)).toEqual({ answer: null, suppressedBy: NOT_SUPPORTED });
    }
  });
});

describe('[#3823] a stopped confirmation is a person\'s', () => {
  it.each(ANSWERED_TOOLS)('%s: announced, with the reason', async (tool) => {
    setGate('own=stop', tool);
    const waitingSince = Date.now() - 1;
    await tick(tool, YES_NO);
    expect(decidePromptPush({ worktreeId: WT, cliToolId: tool, instanceId: tool, waitingSince })).toMatchObject({
      suppress: false,
      reason: 'policy-withheld',
      suppressedBy: STOPPED,
    });
  });

  it.each(WITH_DIALOG)('%s: their own answer is judged as with no setting', (tool) => {
    const raw = dialogOf(tool);
    const judge = () => ({
      presence: evaluateDialogPresence(tool, 'multiple_choice', stripBoxDrawing(stripAnsi(raw))),
      answerability: assessPromptAnswerability(tool, raw),
    });
    const unset = judge();
    expect(unset.presence.present).toBe(true);
    expect(unset.answerability.refusal).toBeNull();
    for (const setting of ['own=stop', '*=stop']) {
      setGate(setting, tool);
      expect(judge()).toEqual(unset);
    }
  });
});

describe('[#3823] entries that are not read are told of once', () => {
  /** Every string inside what was logged, as it was logged. */
  function textsOf(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    if (value === null || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, inner]) => [...(Array.isArray(value) ? [] : [key]), ...textsOf(inner)]);
  }
  /** The notices so far: the warnings that name the variable. */
  const notices = (): string[][] =>
    mockLogger.warn.mock.calls.map((call) => textsOf(call)).filter((texts) => texts.some((text) => text.includes(GATE_ENV)));
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

  it.each(NOTICED)('%j: one notice, naming each', async (value, named) => {
    process.env[GATE_ENV] = value;
    await tick('claude', YES_NO);
    await tick('codex', YES_NO);
    requestVerdict('claude');
    getEnabledAutoYesByWorktree();

    const given = notices();
    expect(given).toHaveLength(1);
    for (const name of named) expect(given[0].join('\n')).toContain(name);
  });

  it.each(NOT_NOTICED)('%j: nothing to tell', async (value) => {
    process.env[GATE_ENV] = value;
    await tick('claude', YES_NO);
    requestVerdict('claude');
    expect(notices()).toEqual([]);
  });

  it('a value with nothing to tell does not use the notice up', async () => {
    process.env[GATE_ENV] = '*=enforce';
    await tick('claude', YES_NO);
    process.env[GATE_ENV] = 'claude=legacy';
    await tick('claude', YES_NO);
    expect(notices()).toHaveLength(1);
  });

  it('once for the process: the server and the API each load their own copy of the module', async () => {
    process.env[GATE_ENV] = 'claude=legacy';
    vi.resetModules();
    const first = await import('@/lib/polling/auto-yes-dialog-gate');
    vi.resetModules();
    const second = await import('@/lib/polling/auto-yes-dialog-gate');
    expect(second.resolveAutoYesDialogGateMode).not.toBe(first.resolveAutoYesDialogGateMode);

    for (const copy of [first, second, first]) copy.resolveAutoYesDialogGateMode('claude');
    expect(notices()).toHaveLength(1);
  });

  it.each([
    ['a long entry', `claude=${'x'.repeat(5_000)}`, 'claude=x'],
    ['many entries', Array.from({ length: 500 }, (_, i) => `cluade-${i}=stop`).join(','), 'cluade-0=stop'],
    ['colours and a line break', 'claude=\u001b[31mstop\u001b[0m\n2027-01-01 fake line', 'claude='],
    ['control characters in a name', 'cla\u0007ude\u009b=stop\u007f', '=stop'],
  ])('%s: named, cut short, with no control character', async (_label, value, named) => {
    process.env[GATE_ENV] = value;
    // Not read, so not obeyed: claude is answered as with no setting.
    expect(await tick('claude', dialogOf('claude'))).toStrictEqual(answered('1'));

    const given = notices();
    expect(given).toHaveLength(1);
    const text = given[0].join('');
    expect(text).toContain(named);
    expect(text.length).toBeLessThanOrEqual(NOTICE_MAX_CHARS);
    expect(CONTROL.test(text)).toBe(false);
  });
});

describe('[#3823] the lines the guides give to copy', () => {
  const ROOT = path.resolve(TESTS, '..');
  const GUIDES = {
    ja: { file: 'docs/user-guide/cli-operations-guide.md', heading: '### 自動で答えるのを止める' },
    en: { file: 'docs/en/user-guide/cli-operations-guide.md', heading: '### Stopping Automatic Answers' },
  } as const;
  type Language = keyof typeof GUIDES;
  /** What each form shows, in order: codex alone, then every tool but claude. */
  const EXAMPLES: ReadonlyArray<readonly string[]> = [['codex'], ANSWERED_TOOLS.filter((tool) => tool !== 'claude')];

  /** The section's lines that set the variable: as `.env` has them, and as a shell is given them. */
  function examplesOf(language: Language): { envFile: string[]; shell: string[] } {
    const { file, heading } = GUIDES[language];
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    const start = text.indexOf(`\n${heading}`);
    expect(start, `${file}: ${heading}`).toBeGreaterThan(-1);
    const lines = text.slice(start, text.indexOf('\n### ', start + 1)).split('\n');
    return {
      envFile: lines.filter((line) => line.startsWith(`${GATE_ENV}=`)),
      shell: lines.filter((line) => line.startsWith(`export ${GATE_ENV}=`)),
    };
  }

  /**
   * What a child of bash finds in the variable once `script` has run in `cwd`.
   * None of this process's own `CM_*` go in: `load-env.sh` overwrites no variable
   * that is there, so one left from here would be what is read.
   */
  function valueAfter(script: string, cwd: string): string | null {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CM_')));
    const run = spawnSync('bash', ['-c', `${script}\nprintenv ${GATE_ENV}`], {
      cwd,
      env: { ...env, HOME: cwd } as unknown as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    expect(run.error).toBeUndefined();
    expect(run.stderr).toBe('');
    return run.status === 0 ? run.stdout.replace(/\n$/, '') : null;
  }

  function inTemporaryFolder<T>(read: (folder: string) => T): T {
    const folder = mkdtempSync(path.join(tmpdir(), 'stop-setting-3823-'));
    try {
      return read(folder);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** `line` as the whole `.env`, read by the real `scripts/load-env.sh`. */
  const readFromEnvFile = (line: string): string | null =>
    inTemporaryFolder((folder) => {
      mkdirSync(path.join(folder, 'scripts'));
      copyFileSync(path.join(ROOT, 'scripts/load-env.sh'), path.join(folder, 'scripts/load-env.sh'));
      writeFileSync(path.join(folder, '.env'), `${line}\n`);
      return valueAfter('source scripts/load-env.sh', folder);
    });
  const readFromShell = (line: string): string | null => inTemporaryFolder((folder) => valueAfter(line, folder));

  function stoppedUnder(value: string | null): string[] {
    expect(value).not.toBeNull();
    process.env[GATE_ENV] = value as string;
    const prompt: PromptData = { type: 'yes_no', question: 'Continue?', options: ['yes', 'no'], status: 'pending' };
    return ANSWERED_TOOLS.filter((tool) => resolveAutoAnswerWithPolicy(prompt, null, tool).suppressedBy === STOPPED);
  }

  it.each(['ja', 'en'] as const)('%s: a line copied into .env stops what it says it stops', (language) => {
    const lines = examplesOf(language).envFile;
    expect(lines).toHaveLength(EXAMPLES.length);
    expect(lines.map((line) => stoppedUnder(readFromEnvFile(line)))).toEqual(EXAMPLES);
  });

  it.each(['ja', 'en'] as const)('%s: a line run in a shell stops what it says it stops', (language) => {
    const lines = examplesOf(language).shell;
    expect(lines).toHaveLength(EXAMPLES.length);
    expect(lines.map((line) => stoppedUnder(readFromShell(line)))).toEqual(EXAMPLES);
  });

  it('both languages give the same lines', () => {
    expect(examplesOf('en')).toEqual(examplesOf('ja'));
  });

  it('negative: quotes and a comment at the end of the line, in .env, stop nothing', () => {
    // The lines the guides had first. A shell reads them as meant.
    for (const line of [
      `${GATE_ENV}=codex=stop              # stop codex only`,
      `${GATE_ENV}='*=stop,claude=enforce' # stop every tool but claude`,
      `${GATE_ENV}='*=stop,claude=enforce'`,
    ]) {
      expect(stoppedUnder(readFromEnvFile(line)), line).toEqual([]);
    }
  });
});
