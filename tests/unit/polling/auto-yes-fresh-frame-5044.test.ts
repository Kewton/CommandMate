/**
 * Auto-Yes reads the screen again right before the first key of its answer, and
 * types only when the question it decided on is still there (Issue #5044).
 *
 * The real `detectAndRespondToPrompt` and `sendPromptAnswer` run over a stand-in
 * for the tmux module that keeps one ordered log of what it was asked. The pane
 * shows the tick's screen until the foreground has been read, and the row's
 * screen after that, so a product that only ever read before that point types
 * into a screen it has not seen. The checkbox question is the one path the
 * sender is called for directly: Auto-Yes never answers one.
 *
 * The screens are fixtures, or built from them; no fixture shows a `(y/n)`
 * confirmation or a vibe-local question, so those are written here.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/** The pane, and the ordered log of what tmux was asked. */
const pane = vi.hoisted(() => ({
  log: [] as string[],
  keys: [] as string[],
  /** Rows of the pane above the first of which is scrollback. */
  height: 1000,
  /** What the pane shows before the foreground was read, and after. */
  before: (() => '') as () => string,
  after: (() => '') as () => string,
  foregroundRead: false,
  duringForeground: null as (() => void) | null,
  duringReread: null as (() => void) | null,
  onKey: null as ((key: string) => void) | null,
}));

vi.mock('@/lib/tmux/tmux', () => {
  const press = (key: string): void => {
    pane.log.push(`key:${key}`);
    pane.keys.push(key);
    pane.onKey?.(key);
  };
  return {
    readPaneForeground: async () => {
      pane.log.push('foreground');
      await Promise.resolve();
      pane.duringForeground?.();
      await Promise.resolve();
      pane.foregroundRead = true;
      return 'other' as const;
    },
    // tmux returns the asked-for scrollback AND the visible pane.
    capturePane: async (_session: string, lines: number) => {
      pane.log.push(`capture:${lines}`);
      await Promise.resolve();
      if (pane.foregroundRead) pane.duringReread?.();
      const screen = pane.foregroundRead ? pane.after() : pane.before();
      const terminated = screen.endsWith('\n');
      const rows = (terminated ? screen.slice(0, -1) : screen).split('\n');
      return rows.slice(-(lines + pane.height)).join('\n') + (terminated ? '\n' : '');
    },
    sendKeys: async (_session: string, text: string, enter = true) => {
      if (text !== '') press(text);
      if (enter) press('Enter');
    },
    sendSpecialKeys: async (_session: string, keys: string[], options?: { shouldContinue?: () => boolean }) => {
      for (let i = 0; i < keys.length; i++) {
        press(keys[i]);
        if (i < keys.length - 1 && options?.shouldContinue && !options.shouldContinue()) {
          throw Object.assign(new Error('stopped'), { name: 'SpecialKeysAbortedError' });
        }
      }
    },
  };
});

// The settle after the text and between the checkbox steps: no row is about it.
vi.mock('@/config/cli-tool-timing-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/cli-tool-timing-config')>()),
  TUI_TEXT_INPUT_WAIT_MS: 0,
  TUI_MESSAGE_PROCESSED_WAIT_MS: 0,
}));

vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));
const captureSessionOutput = vi.hoisted(() => vi.fn());
vi.mock('@/lib/session/cli-session', () => ({ captureSessionOutput }));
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

/** The contract as the fresh lookup reads it; null passes through to the real one. */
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

/** Lets a row take something out of the reading the sender makes of the screen, or make that reading fail. */
const reading = vi.hoisted(() => ({ dropApprovalTarget: false, failsAfterForeground: false }));
vi.mock('@/lib/polling/auto-yes-dialog-gate', async (importOriginal) => {
  const { withRemovableGate } = await import('@tests/helpers/ungated-dialog-gate');
  const actual = withRemovableGate(await importOriginal());
  return {
    ...actual,
    assessPromptAnswerability: (...args: Parameters<typeof actual.assessPromptAnswerability>) => {
      if (reading.failsAfterForeground && pane.foregroundRead) throw new TypeError('the reader failed');
      const read = actual.assessPromptAnswerability(...args);
      if (!reading.dropApprovalTarget || !read.promptCheck.promptData) return read;
      const { approvalTarget: _dropped, ...promptData } = read.promptCheck.promptData;
      return { ...read, promptCheck: { ...read.promptCheck, promptData } };
    },
  };
});

const mockLogger = vi.hoisted(() => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: vi.fn() };
  logger.withContext.mockReturnValue(logger);
  return logger;
});
vi.mock('@/lib/logger', () => ({
  createLogger: vi.fn(() => mockLogger),
  generateRequestId: vi.fn(() => 'test-request-id'),
}));

import { clearAllPollerStates, detectAndRespondToPrompt, type AutoYesPollerState } from '@/lib/auto-yes-poller';
import { buildCompositeKey, clearAllAutoYesStates, disableAutoYes, setAutoYesEnabled } from '@/lib/auto-yes-state';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { runMigrations } from '@/lib/db/db-migrations';
import { stripAnsi, stripBoxDrawing } from '@/lib/detection/cli-patterns';
import { normalizeFrame } from '@/lib/detection/tools/frame';
import { getToolStatusDetector } from '@/lib/detection/tools/registry';
import {
  recordAntigravityPermissionReceipt,
  resetAntigravityPermissionReceiptsForTests,
} from '@/lib/polling/antigravity-permission-receipts';
import {
  resetAutoYesConfirmationLedgerForTests,
  setAutoYesLedgerClockTimersForTests,
} from '@/lib/polling/auto-yes-confirmation-ledger';
import { assessPromptAnswerability } from '@/lib/polling/auto-yes-dialog-gate';
import {
  beginEnterFallbackSession,
  clearEnterFallbacks,
  getEnterFallbackSessionEpoch,
} from '@/lib/polling/auto-yes-enter-fallback';
import { clearManualAnswers, getManualAnswerSeq, noteManualAnswerStarted } from '@/lib/polling/auto-yes-manual-answer';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import { autoYesPollerStates, type AutoYesTickGeneration } from '@/lib/polling/auto-yes-poller-generation';
import { suppressIfNotOursToAnswer, type JudgedPrompt } from '@/lib/polling/auto-yes-prompt-suppression';
import { clearPolicySuppressions, getLastPolicySuppression } from '@/lib/polling/auto-yes-suppression-state';
import { detectPromptOnCleanFrame } from '@/lib/polling/response-checker';
import { isMultiSelectPrompt } from '@/lib/prompt-answer-semantic';
import { sendPromptAnswer, type SendPromptAnswerParams } from '@/lib/prompt-answer-sender';
import {
  invalidateInstanceInput,
  resetInstanceInputLocks,
  withInstanceInputLock,
} from '@/lib/session/instance-input-lock';
import { sliceOutput } from '@/lib/tmux/tmux-capture-cache';
import type { PromptData } from '@/types/models';
import { defineTableTest } from '@tests/helpers/table-test';
import { AXES, EXCLUDE, expectedFor, expectedReads, KEYS, PATHS, READ_AXES, READ_EXCLUDE, UNSUPPORTED_PATHS } from './auto-yes-fresh-frame-5044.oracle';
import type { Change, Observed, Path, Reads, Wait } from './auto-yes-fresh-frame-5044.oracle';
import { putBackDialogGate, takeOffDialogGate } from '@tests/helpers/ungated-dialog-gate';

vi.setConfig({ testTimeout: 30_000 });

const WT = 'wt-5044';
const ONE_HOUR = 3_600_000 as const;
const T0 = new Date('2026-12-31T10:00:00.000Z').getTime();
const GATE_ENV = 'CM_AUTOYES_DIALOG_GATE';
const NOT_DELIVERED = 'poller:auto-yes-answer-not-delivered';
const FIXTURES = path.resolve(__dirname, '../../fixtures');

const sessionOf = (tool: CLIToolType): string => `cm-${WT}-${tool}`;
const fixture = (name: string): string => readFileSync(path.join(FIXTURES, name), 'utf8');
/** A fixture's text without its colours, so a row can be edited. */
const plain = (name: string): string => fixture(name).replace(/\x1b\[[0-9;]*m/g, '');

// --- the screens ---------------------------------------------------------------

/** Replace the last occurrence; the text must be there. */
function swap(from: string, to: string): (screen: string) => string {
  return (screen) => {
    const at = screen.lastIndexOf(from);
    if (at < 0) throw new Error(`the screen does not show ${JSON.stringify(from)}`);
    return screen.slice(0, at) + to + screen.slice(at + from.length);
  };
}
const both = (...edits: Array<(screen: string) => string>) => (screen: string): string =>
  edits.reduce((text, edit) => edit(text), screen);

/** No question on the pane: a finished turn over an empty composer. */
const NO_QUESTION = 'Everything is done.\n\n❯ \n';

/** A numbered list no tool's rules know. */
const BARE_LIST_SCREEN = [
  'Plan for this turn:',
  '  remove what the last build left',
  '  build again',
  '  run the tests',
  '  write the note',
  '  open the page',
  '  look at it once',
  '',
  'The agent wants to run a command:',
  '',
  '  $ rm -rf build',
  '',
  'Allow this command?',
  '❯ 1. Yes',
  '  2. No, tell it what to do',
  '  3. Always allow',
  '',
].join('\n');

const BARE_LIST_EDITS: Partial<Record<Change, (screen: string) => string>> = {
  cursor: both(swap('❯ 1. Yes', '  1. Yes'), swap('  2. No', '❯ 2. No')),
  question: swap('Allow this command?', 'Allow this command again?'),
  'option-label': swap('3. Always allow', '3. Allow for an hour'),
  'option-number': swap('3. Always allow', '4. Always allow'),
  target: swap('  build again', '  delete it all'),
  indent: swap('  build again', '    build again'),
  spaces: swap('  build again', '  build  again'),
  mark: swap('  build again', '  > build again'),
};

const YES_NO_SCREEN = ['$ rm -rf build', '  --force', '', 'Do you want to proceed? (y/n)', ''].join('\n');
const YES_NO_EDITS: Partial<Record<Change, (screen: string) => string>> = {
  question: swap('Do you want to proceed?', 'Do you want to continue?'),
  target: swap('rm -rf build', 'rm -rf dist'),
  indent: swap('  --force', '    --force'),
  spaces: swap('rm -rf build', 'rm  -rf build'),
  mark: swap('  --force', '  > --force'),
};

interface PathSpec {
  tool: CLIToolType;
  screen: string;
  /** The screen the pane shows instead, for the changes that are a screen. */
  edits: Partial<Record<Change, (screen: string) => string>>;
}

const SPECS: Record<Path, PathSpec> = {
  digit: {
    tool: 'command-code',
    screen: plain('command-code-live-2250/dialog-shell-command.txt'),
    edits: {
      cursor: both(swap('❯ 1. Yes', '  1. Yes'), swap('  2. Yes', '❯ 2. Yes')),
      question: swap('Command Code needs to execute sleep 25 && echo done.', 'Command Code needs to execute rm -rf build.'),
      'option-label': swap('for `sleep` commands', 'for `rm` commands'),
      'option-number': swap('  3. No, tell', '  4. No, tell'),
      target: swap('[sleep 25 && echo done]', '[rm -rf build]'),
      indent: swap('\n  finishes.', '\n    finishes.'),
      spaces: swap('SHELL  [', 'SHELL   ['),
      mark: swap('SHELL  [', '> SHELL  ['),
    },
  },
  multi: {
    tool: 'command-code',
    screen: plain('command-code-askuserquestion-2754/multiselect-initial.txt'),
    edits: {
      question: swap('Which files should I update?', 'Which files should I delete?'),
      'option-label': swap('3. [ ] docs', '3. [ ] guides'),
      target: swap('1-9 quick select', '1-5 quick select'),
    },
  },
  'arrow-claude': {
    tool: 'claude',
    screen: plain('claude-confirm-live-3791/lookalike-bash-approval-200x60.txt'),
    edits: {
      cursor: both(swap(' ❯ 1. Yes', '   1. Yes'), swap('   2. Yes', ' ❯ 2. Yes')),
      question: swap('Create marker file and print', 'Remove marker file and print'),
      'option-label': swap('   4. No', '   4. No, stop here'),
      target: swap(' Bash command', ' Bash command (outside the sandbox)'),
      indent: swap(' │ touch marker.txt', ' │   touch marker.txt'),
      spaces: swap('touch marker.txt && printf', 'touch marker.txt  && printf'),
      mark: swap(' │ touch marker.txt', ' │ ❯ touch marker.txt'),
    },
  },
  'arrow-agy': {
    tool: 'antigravity',
    screen: plain('antigravity-live-2364/dialog-create-file.txt'),
    edits: {
      // agy's own screen with the cursor one row down, not an edit.
      cursor: () => plain('antigravity-live-2364/dialog-create-file-highlight-2.txt'),
      question: swap('Allow creation of this file?', 'Allow deletion of this file?'),
      'option-label': swap('2. No, deny creation', '2. No, deny it'),
      target: swap('+  hello from antigravity', '+  goodbye from antigravity'),
      indent: swap('   1 +  hello', '     1 +  hello'),
      spaces: swap('+  hello from antigravity', '+  hello  from antigravity'),
      mark: swap('+  hello from antigravity', '+  > hello from antigravity'),
    },
  },
  'text-codex': {
    tool: 'codex',
    screen: plain('codex-dialogs-0155/dialog-approval-run-command.txt'),
    edits: {
      cursor: both(swap('› 1. Yes', '  1. Yes'), swap('  2. Yes', '› 2. Yes')),
      question: swap('allow creating the requested', 'allow deleting the requested'),
      'option-label': swap('that start with `touch probe.txt`', 'that start with `rm`'),
      target: swap('  $ touch probe.txt', '  $ rm -rf build'),
      indent: swap('  $ touch probe.txt', '    $ touch probe.txt'),
      spaces: swap('  $ touch probe.txt', '  $ touch  probe.txt'),
      mark: swap('  $ touch probe.txt', '  > $ touch probe.txt'),
    },
  },
  'text-copilot': {
    tool: 'copilot',
    screen: plain('launch-dialog-live-3790/copilot-trust-dialog-1-0-91.txt'),
    edits: {
      cursor: both(swap('❯ 1. Yes', '  1. Yes'), swap('  2. Yes', '❯ 2. Yes')),
      question: swap('/tmp/cm3790-live/cp-dir', '/tmp/cm3790-live/other'),
      'option-label': swap('3. No (Esc)', '3. No, leave (Esc)'),
      target: swap('features/ai/github-app', 'features/ai/something-else'),
      indent: swap('│ Copilot can read', '│   Copilot can read'),
      spaces: swap('edit them or run', 'edit  them or run'),
      mark: swap('│ Copilot can read', '│ ❯ Copilot can read'),
    },
  },
  'text-gemini': {
    tool: 'gemini',
    screen: plain('tool-liveness-2070/gemini-dialog-0551.txt'),
    edits: {
      cursor: both(swap('● 1. Sign in', '  1. Sign in'), swap('  2. Use Gemini', '● 2. Use Gemini')),
      question: swap('authenticate for this project?', 'authenticate for this folder?'),
      'option-label': swap('2. Use Gemini API Key', '2. Use another API Key'),
      'option-number': swap('3. Vertex AI', '4. Vertex AI'),
      target: swap('Failed to sign in.', 'Signed out.'),
      indent: swap('  Failed to sign in.', '    Failed to sign in.'),
      spaces: swap('Failed to sign in.', 'Failed  to sign in.'),
      mark: swap('  Failed to sign in.', '  > Failed to sign in.'),
    },
  },
  'text-command-code': { tool: 'command-code', screen: BARE_LIST_SCREEN, edits: BARE_LIST_EDITS },
  'text-vibe': { tool: 'vibe-local', screen: BARE_LIST_SCREEN, edits: BARE_LIST_EDITS },
  'yes-gemini': { tool: 'gemini', screen: YES_NO_SCREEN, edits: YES_NO_EDITS },
  'yes-vibe': { tool: 'vibe-local', screen: YES_NO_SCREEN, edits: YES_NO_EDITS },
  'yes-command-code': { tool: 'command-code', screen: YES_NO_SCREEN, edits: YES_NO_EDITS },
  'yes-agy': { tool: 'antigravity', screen: YES_NO_SCREEN, edits: YES_NO_EDITS },
};

// --- the rig -------------------------------------------------------------------

const originalGateEnv = process.env[GATE_ENV];

function resetPane(before = '', after = before): void {
  pane.log = [];
  pane.keys = [];
  pane.before = () => before;
  pane.after = () => after;
  pane.foregroundRead = false;
  pane.duringForeground = null;
  pane.duringReread = null;
  pane.onKey = null;
}

beforeEach(() => {
  delete process.env[GATE_ENV];
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare(
    `INSERT INTO worktrees (id, name, path, repository_path, repository_name, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(WT, WT, `/repo/${WT}`, '/repo', 'repo', Date.now());
  vi.clearAllMocks();
  clearAllAutoYesStates();
  clearAllPollerStates();
  clearEnterFallbacks();
  clearManualAnswers();
  clearPolicySuppressions();
  clearAutoYesPolicyCache();
  resetAntigravityPermissionReceiptsForTests();
  resetAutoYesConfirmationLedgerForTests();
  setAutoYesLedgerClockTimersForTests({
    setTimeout: () => ({ unref: () => {} }) as unknown as ReturnType<typeof setTimeout>,
    clearTimeout: () => {},
  });
  resetInstanceInputLocks();
  contract.override = null;
  reading.dropApprovalTarget = false;
  reading.failsAfterForeground = false;
  resetPane();
});

afterEach(() => {
  if (originalGateEnv === undefined) delete process.env[GATE_ENV];
  else process.env[GATE_ENV] = originalGateEnv;
  putBackDialogGate();
  vi.restoreAllMocks();
  clearAllAutoYesStates();
  clearAllPollerStates();
  resetAutoYesConfirmationLedgerForTests();
  setAutoYesLedgerClockTimersForTests(null);
  vi.useRealTimers();
  db.close();
});

/** Auto-Yes on for a tool: the poller state its ticks run under. */
function enable(tool: CLIToolType): AutoYesPollerState {
  setAutoYesEnabled(WT, tool, true, ONE_HOUR, undefined, tool);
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
  autoYesPollerStates.set(buildCompositeKey(WT, tool, tool), state);
  return state;
}

/** agy asked CommandMate about a tool call just now. */
const receipt = (): void =>
  recordAntigravityPermissionReceipt(WT, 'antigravity', 'antigravity', 'run_command', Date.now());

interface Ticked {
  result: string;
  keys: string[];
  log: string[];
  skip: string;
}

/** One tick over `screen`, as `pollAutoYes` hands it over; 2 seconds pass after it. */
async function tickOn(
  state: AutoYesPollerState,
  screen: string,
  windowLines: number | undefined = 1000,
  readMark?: number,
): Promise<Ticked> {
  const tool = state.cliToolId;
  const raw = sliceOutput(screen, windowLines ?? 1000);
  const clean = stripBoxDrawing(stripAnsi(raw));
  const compositeKey = buildCompositeKey(WT, tool, tool);
  const generation: AutoYesTickGeneration = {
    compositeKey,
    worktreeId: WT,
    cliToolId: tool,
    instanceId: tool,
    pollerState: state,
    grant: setOf(tool),
    sessionEpoch: getEnterFallbackSessionEpoch(compositeKey),
    startedAt: Date.now(),
    manualAnswerSeq: getManualAnswerSeq(compositeKey),
  };
  const logged = mockLogger.info.mock.calls.length;
  pane.foregroundRead = false;
  pane.log = [];
  pane.keys = [];
  const result = await detectAndRespondToPrompt(
    WT, state, tool, clean, clean.split('\n'), tool, raw, generation, undefined, windowLines, false, readMark,
  );
  vi.setSystemTime(Date.now() + 2_000);
  const refusal = mockLogger.info.mock.calls.slice(logged).find(([name]) => name === NOT_DELIVERED);
  return { result, keys: pane.keys, log: pane.log, skip: refusal ? String(refusal[1].skip) : '-' };
}

/** The grant as it is stored, which is what a tick compares by identity. */
function setOf(tool: CLIToolType): AutoYesTickGeneration['grant'] {
  const grant = globalThis.__autoYesStates?.get(buildCompositeKey(WT, tool, tool));
  if (!grant) throw new Error('Auto-Yes is not on');
  return grant;
}

/** `sendPromptAnswer` as Auto-Yes calls it: with the lines to read again. */
const rechecking = (params: SendPromptAnswerParams, recheckLines = 1000): SendPromptAnswerParams =>
  ({ ...params, recheckLines }) as SendPromptAnswerParams;

/** What a direct call to the sender did. */
async function sent(params: SendPromptAnswerParams): Promise<Ticked & { error: string }> {
  pane.foregroundRead = false;
  pane.log = [];
  pane.keys = [];
  try {
    await sendPromptAnswer(params);
    return { result: 'responded', keys: pane.keys, log: pane.log, skip: '-', error: '-' };
  } catch (error: unknown) {
    const { name, skip } = error as Error & { skip?: string };
    return { result: 'no_answer', keys: pane.keys, log: pane.log, skip: skip ?? '-', error: name };
  }
}

/** The prompt a tick reads on a screen, before the dialog gate; null when it reads none. */
function readAsTick(tool: CLIToolType, screen: string): PromptData | null {
  const raw = sliceOutput(screen, 1000);
  const clean = stripBoxDrawing(stripAnsi(raw));
  const detection = detectPromptOnCleanFrame(
    clean, tool, clean.split('\n'), raw, undefined, normalizeFrame(raw, tool),
  );
  return detection.isPrompt ? (detection.promptData ?? null) : null;
}

/** The prompt a tick reads on a screen and would answer; null when it answers none. */
function promptOf(tool: CLIToolType, screen: string, promptData = readAsTick(tool, screen)): PromptData | null {
  if (promptData === null) return null;
  const frame = normalizeFrame(sliceOutput(screen, 1000), tool);
  const judged: JudgedPrompt = {
    worktreeId: WT,
    cliToolId: tool,
    instanceId: undefined,
    compositeKey: `${WT}:${tool}`,
    pollerState: {} as AutoYesPollerState,
    promptData,
    promptKey: 'k',
    frameKey: 'k',
    answerMode: 'recommended',
  };
  return suppressIfNotOursToAnswer(judged, frame).kind === 'ours' ? promptData : null;
}

function promptOn(tool: CLIToolType, screen: string): PromptData {
  const promptData = promptOf(tool, screen);
  if (promptData === null) throw new Error(`${tool} answers nothing on this screen`);
  return promptData;
}

/** The prompt of a path's screen: one a tick would answer, or on an unsupported tool one it only reads. */
function promptFor(rowPath: Path, screen = SPECS[rowPath].screen): PromptData {
  const { tool } = SPECS[rowPath];
  if (!UNSUPPORTED_PATHS.includes(rowPath)) return promptOn(tool, screen);
  expect(promptOf(tool, screen)).toBeNull();
  const promptData = readAsTick(tool, screen);
  if (promptData === null) throw new Error(`${tool} reads no question on this screen`);
  return promptData;
}

/** The prompt on a screen, whoever is to answer it. */
function readPrompt(tool: CLIToolType, screen: string): PromptData {
  const { promptData } = assessPromptAnswerability(tool, screen).promptCheck;
  if (!promptData) throw new Error(`${tool} reads no question on this screen`);
  return promptData;
}

const capturesOf = (log: string[]): string[] => log.filter((entry) => entry.startsWith('capture:'));

/** Command Code's checkbox question as it reacts: a digit ticks a box, Enter opens the Review page. */
function reactToCheckboxKeys(screen: string): void {
  let shown = screen;
  pane.onKey = (key) => {
    if (/^\d$/.test(key)) {
      shown = shown.replace(new RegExp(`${key}\\. \\[ \\]`), `${key}. [✔]`);
      pane.after = () => shown;
    } else if (key === 'Enter') {
      pane.after = () => fixture('command-code-askuserquestion-2754/review-page-submit-cancel.txt');
    }
  };
}

/** The checkbox question's answer "1,3", as decided on `decided`. */
function checkboxParams(decided: PromptData): SendPromptAnswerParams {
  return { sessionName: sessionOf('command-code'), answer: '1,3', cliToolId: 'command-code', promptData: decided };
}
const checkboxPrompt = (screen: string): PromptData => readPrompt('command-code', screen);

/** The pane for a row: the tick's screen until the foreground is read, the row's after it. */
function arrange(spec: PathSpec, change: Change): string {
  const edit = spec.edits[change];
  const after = change === 'gone' ? NO_QUESTION : edit ? edit(spec.screen) : spec.screen;
  resetPane(spec.screen, after);
  const compositeKey = buildCompositeKey(WT, spec.tool, spec.tool);
  switch (change) {
    case 'gone-in-foreground':
      pane.duringForeground = () => {
        pane.before = () => NO_QUESTION;
        pane.after = () => NO_QUESTION;
      };
      break;
    case 'throws':
      pane.after = () => {
        throw new Error('Failed to capture pane');
      };
      break;
    case 'empty':
      pane.after = () => '';
      break;
    case 'contract':
      pane.duringReread = () => {
        contract.override = { mode: 'off', allowPromptTypes: [], denyPatterns: [] };
      };
      break;
    case 'disabled':
      pane.duringReread = () => {
        disableAutoYes(WT, spec.tool, undefined, spec.tool);
      };
      break;
    case 'session':
      pane.duringReread = () => {
        invalidateInstanceInput(sessionOf(spec.tool));
        beginEnterFallbackSession(WT, spec.tool, spec.tool);
      };
      break;
    default:
      if (!['same', 'gone'].includes(change) && !edit && spec !== SPECS.multi) {
        throw new Error(`no screen for ${change} (${compositeKey})`);
      }
  }
  return after;
}

/** What the pane shows on the tick after the row's. */
function settledScreen(spec: PathSpec, change: Change, after: string): string {
  if (change === 'gone' || change === 'gone-in-foreground') return NO_QUESTION;
  return spec.edits[change] ? after : spec.screen;
}

async function runRow(rowPath: Path, change: Change): Promise<Observed> {
  const spec = SPECS[rowPath];
  const after = arrange(spec, change);

  if (rowPath === 'multi') {
    const decided = checkboxPrompt(spec.screen);
    // A list with a number missing is not read as this question, so the row is
    // the other way round: decided on one, and the screen numbers it otherwise.
    if (change === 'option-number' && decided.type === 'multiple_choice') {
      decided.options = decided.options.map((option) => (option.number === 5 ? { ...option, number: 6 } : option));
    }
    reactToCheckboxKeys(after);
    const done = await sent(rechecking(checkboxParams(decided)));
    return { keys: done.keys, result: done.result as Observed['result'], skip: done.skip, errors: 0, next: '-' };
  }

  const state = enable(spec.tool);
  if (spec.tool === 'antigravity') receipt();
  const first = await tickOn(state, spec.screen);
  const errors = state.consecutiveErrors;
  let next: Observed['next'] = '-';
  if (first.result !== 'responded' && !['contract', 'disabled', 'session'].includes(change)) {
    const settled = settledScreen(spec, change, after);
    resetPane(settled);
    next = (await tickOn(state, settled)).keys;
  }
  return { keys: first.keys, result: first.result as Observed['result'], skip: first.skip, errors, next };
}

describe('[#5044] the screens of the tables', () => {
  for (const rowPath of PATHS) {
    const spec = SPECS[rowPath];
    const taken = UNSUPPORTED_PATHS.includes(rowPath) ? 'reads' : 'answers';
    it(`${rowPath}: every edited screen is another screen, and still a question this tool ${taken}`, () => {
      // copilot's trust question is a person's once the cursor is off `Yes`; it is still read.
      const read = (screen: string, change?: string): PromptData =>
        rowPath === 'multi' || change === 'cursor' ? readPrompt(spec.tool, screen) : promptFor(rowPath, screen);
      const base = read(spec.screen);
      expect(base.approvalTarget).toBeDefined();
      for (const [change, edit] of Object.entries(spec.edits)) {
        const edited = read(edit(spec.screen), change);
        expect(edited, change).not.toEqual(base);
        if (change === 'target' || change === 'indent' || change === 'spaces') {
          // Only what is asked approval for: the question and the options read the same.
          expect(edited.approvalTarget, change).not.toBe(base.approvalTarget);
          expect(edited.options, change).toEqual(base.options);
          expect(edited.question.replace(/\s+/g, ' '), change).toBe(base.question.replace(/\s+/g, ' '));
        }
        if (change === 'indent' || change === 'spaces') {
          expect(edited.approvalTarget?.replace(/\s+/g, ' ').trim(), change).toBe(
            base.approvalTarget?.replace(/\s+/g, ' ').trim(),
          );
        }
      }
    });
  }
});

defineTableTest<Observed>({
  name: '[#5044] an answer against the screen read right before its first key',
  axes: AXES,
  exclude: EXCLUDE,
  oracle: expectedFor,
  run: (row) => runRow(row.path as Path, row.change as Change),
});

/** Let an answer reach the point where it waits for the input. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Run `answer` while a message send holds the input; `atRelease` runs as the send ends. */
async function behindASend<T>(tool: CLIToolType, answer: () => Promise<T>, atRelease = (): void => {}): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = withInstanceInputLock(sessionOf(tool), () => gate);
  const answered = answer();
  await settle();
  expect(pane.keys).toEqual([]);
  atRelease();
  release();
  await held;
  return answered;
}

/** The reads of an answer up to its first key. */
function readsOf(done: Ticked): Reads {
  const firstKey = done.log.findIndex((entry) => entry.startsWith('key:'));
  const upToKey = firstKey < 0 ? done.log : done.log.slice(0, firstKey);
  const lastCapture = upToKey.map((entry) => entry.startsWith('capture:')).lastIndexOf(true);
  return { keys: done.keys, captures: capturesOf(upToKey).length, between: upToKey.length - 1 - lastCapture };
}

defineTableTest<Reads>({
  name: '[#5044] what an answer reads before its first key',
  axes: READ_AXES,
  exclude: READ_EXCLUDE,
  oracle: expectedReads,
  run: async (row) => {
    const rowPath = row.path as Path;
    const spec = SPECS[rowPath];
    resetPane(spec.screen);
    let answer: () => Promise<Ticked>;
    if (rowPath === 'multi') {
      reactToCheckboxKeys(spec.screen);
      const params = rechecking(checkboxParams(checkboxPrompt(spec.screen)));
      answer = () => sent(params);
    } else {
      const state = enable(spec.tool);
      if (spec.tool === 'antigravity') receipt();
      answer = () => tickOn(state, spec.screen);
    }
    return readsOf((row.wait as Wait) === 'held' ? await behindASend(spec.tool, answer) : await answer());
  },
});

/** Paths a tick is run on. */
const TICK_PATHS = PATHS.filter((p) => p !== 'multi');
/** Paths whose answer waits for another writer. */
const LOCKED_TICK_PATHS = TICK_PATHS.filter((p) => p !== 'digit');
/** Of either, those Auto-Yes answers; a person answers the others. */
const ANSWERED_TICK_PATHS = TICK_PATHS.filter((p) => !UNSUPPORTED_PATHS.includes(p));
const ANSWERED_LOCKED_TICK_PATHS = LOCKED_TICK_PATHS.filter((p) => !UNSUPPORTED_PATHS.includes(p));

describe('[#5044] behind another writer', () => {
  it.each(ANSWERED_LOCKED_TICK_PATHS)('%s: the question gone by the end of the wait gets no key', async (rowPath) => {
    const spec = SPECS[rowPath];
    resetPane(spec.screen);
    const state = enable(spec.tool);
    if (spec.tool === 'antigravity') receipt();
    const done = await behindASend(spec.tool, () => tickOn(state, spec.screen), () => {
      pane.before = () => NO_QUESTION;
      pane.after = () => NO_QUESTION;
    });
    expect(done).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
    expect(state.consecutiveErrors).toBe(0);
  });
});

describe('[#5044] a screen that was read, and one that could not be', () => {
  /** The records of answers that were not typed, whole. */
  const notDelivered = (): unknown[] =>
    mockLogger.info.mock.calls.filter(([name]) => name === NOT_DELIVERED).map(([, fields]) => fields);

  it.each(ANSWERED_TICK_PATHS)('%s: the reader failing on it is an error, not a screen that could not be read', async (rowPath) => {
    const { tool, screen } = SPECS[rowPath];
    resetPane(screen);
    const state = enable(tool);
    if (tool === 'antigravity') receipt();
    reading.failsAfterForeground = true;
    expect(await tickOn(state, screen)).toMatchObject({ result: 'error', keys: [], skip: '-' });
    expect(state.consecutiveErrors).toBe(1);
    expect(notDelivered()).toEqual([]);
    reading.failsAfterForeground = false;
    expect(await tickOn(state, screen)).toMatchObject({ result: 'responded', keys: KEYS[rowPath] });
  });

  it.each(['digit', 'arrow-claude'] as const)('%s: why tmux could not read it is in the record of the answer', async (rowPath) => {
    const { tool, screen } = SPECS[rowPath];
    const of = { worktreeId: WT, cliToolId: tool, instanceId: tool };
    const state = enable(tool);
    resetPane(screen);
    pane.after = () => {
      throw new Error('Failed to capture pane: no server running');
    };
    expect((await tickOn(state, screen)).keys).toEqual([]);
    expect(notDelivered()).toEqual([{ ...of, skip: 'recheck-failed', error: 'Failed to capture pane: no server running' }]);

    // With no failure to tell of, and for a screen that was read, the record is as it was.
    mockLogger.info.mockClear();
    resetPane(screen, '');
    await tickOn(state, screen);
    resetPane(screen, NO_QUESTION);
    await tickOn(state, screen);
    expect(notDelivered()).toStrictEqual([{ ...of, skip: 'recheck-failed' }, { ...of, skip: 'target-changed' }]);
  });
});

describe('[#5044] from the screen being read to the first key', () => {
  it.each(['digit', 'arrow-claude'] as const)('%s: the key is on the pane before anything can draw another question', async (rowPath) => {
    const spec = SPECS[rowPath];
    resetPane(spec.screen);
    let drawn!: () => void;
    const another = new Promise<void>((resolve) => {
      drawn = resolve;
    });
    // Queued as the capture comes back: the first thing to run once the answer lets go of the thread.
    pane.duringReread = () => {
      pane.duringReread = null;
      setImmediate(() => {
        pane.log.push('another question');
        pane.after = () => spec.edits.question!(spec.screen);
        drawn();
      });
    };
    const done = await tickOn(enable(spec.tool), spec.screen);
    await another;
    expect(done).toMatchObject({ result: 'responded', keys: KEYS[rowPath] });
    const firstKey = done.log.findIndex((entry) => entry.startsWith('key:'));
    expect(firstKey).toBeGreaterThan(-1);
    expect(firstKey).toBeLessThan(done.log.indexOf('another question'));
  });
});

describe('[#5044] a screen that takes no number in its place', () => {
  it.each([
    ['text-copilot', '../unit/lib/detection/fixtures/copilot-live-1885/model-picker.txt'],
    // Read as a question, and refused by the gate: a list in claude's reply.
    ['arrow-claude', 'claude-idle-numbered-list-2457/reply-numbered-list-repaint.txt'],
    ['digit', 'command-code-plan-review-2763/plan-review-action-focus-approve.txt'],
  ] as const)('%s: %s gets no key, nor does it on the next tick', async (rowPath, name) => {
    const { tool, screen } = SPECS[rowPath];
    const another = fixture(name);
    const state = enable(tool);
    resetPane(screen, another);
    expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
    resetPane(another);
    expect((await tickOn(state, another)).keys).toEqual([]);
    expect(state.consecutiveErrors).toBe(0);
  });
});

describe('[#5044] the cursor', () => {
  it.each([
    // The row the cursor rests on: a nudge that ends where it began, then Enter.
    ['preview-numbered-q1.txt', 'preview-numbered-q1-cursor-on-2.txt', ['Down', 'Up', 'Enter']],
    // Its recommended row, the first, one above the cursor.
    ['preview-q1.txt', 'preview-q1-cursor-on-2.txt', ['Up', 'Enter']],
  ])('claude %s: a preview redrawn for the other row gets no key, and the next tick answers it from there', async (from, to, keys) => {
    const [first, moved] = [from, to].map((name) => fixture(`claude-live-2486/${name}`));
    resetPane(first, moved);
    const state = enable('claude');
    expect(await tickOn(state, first)).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
    resetPane(moved);
    expect(await tickOn(state, moved)).toMatchObject({ result: 'responded', keys });
  });

  it('agy: a cursor that was there and is not now gets no key, and the next tick that shows it answers', async () => {
    const { screen } = SPECS['arrow-agy'];
    resetPane(screen, swap('> 1. Yes, allow', '  1. Yes, allow')(screen));
    const state = enable('antigravity');
    receipt();
    expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
    resetPane(screen);
    expect(await tickOn(state, screen)).toMatchObject({ result: 'responded', keys: ['Enter'] });
  });

  it.each(['antigravity-live-2364/dialog-feedback-category.txt', 'antigravity-receipt-pair-3881/reply-list.txt'])(
    'agy %s: a list that never showed a cursor is still counted from row 1',
    async (name) => {
      const screen = fixture(name);
      const promptData = promptOn('antigravity', screen);
      expect(promptData.type === 'multiple_choice' && promptData.options.every((option) => !option.isDefault)).toBe(true);
      resetPane(screen);
      const params: SendPromptAnswerParams = {
        sessionName: sessionOf('antigravity'), answer: '2', cliToolId: 'antigravity', promptData,
      };
      expect(await sent(rechecking(params))).toMatchObject({ result: 'responded', keys: ['Down', 'Enter'] });
    },
  );
});

describe('[#5044] codex: the mark of the running row', () => {
  it.each([
    'codex-browser-use-2609/approval-form-browser-use.txt',
    'codex-dialogs-0155/dialog-approval-run-command.txt',
    'codex-dialogs-0157/approval.txt',
    'codex-dialogs-4573/stale-composer-approval-padded.txt',
    'codex-dialogs-4573/stale-composer-approval.txt',
  ])('%s: `•` turned to `◦` gets no key, and the next tick answers', async (name) => {
    const screen = plain(name);
    const blinked = screen.replace(/^(\s*)•(\s*(?:Running|Calling|Working))/gmu, '$1◦$2');
    expect(blinked).not.toBe(screen);
    resetPane(screen, blinked);
    const state = enable('codex');
    expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
    resetPane(blinked);
    expect(await tickOn(state, blinked)).toMatchObject({ result: 'responded', keys: ['1', 'Enter'] });
  });
});

describe('[#5044] agy: the hook receipt while the screen cannot be read again', () => {
  it('past the window: not answered, and recorded as outlived', async () => {
    const { screen } = SPECS['arrow-agy'];
    resetPane(screen);
    pane.after = () => {
      throw new Error('Failed to capture pane');
    };
    const state = enable('antigravity');
    receipt();
    vi.setSystemTime(T0 + 3_000);
    expect(await tickOn(state, screen)).toMatchObject({ keys: [], skip: 'recheck-failed' });
    resetPane(screen);
    // No more than 7 seconds between ticks: a longer gap is read as another dialog.
    vi.setSystemTime(T0 + 9_000);
    expect(await tickOn(state, screen)).toMatchObject({ result: 'no_prompt', keys: [] });
    for (const at of [15_000, 21_000, 27_000]) {
      vi.setSystemTime(T0 + at);
      expect((await tickOn(state, screen)).keys).toEqual([]);
    }
    const withheld = mockLogger.info.mock.calls.filter(([name]) => name === 'antigravity-autoyes-withheld-no-hook-receipt');
    // The words of the `outlived` cause: the send was cut short, and the dialog is still up past the grace.
    expect(withheld.map(([, fields]) => fields.hint)).toEqual([expect.stringMatching(/送信が止まり.*秒を過ぎても確認が画面に残っている/)]);
  });
});

describe('[#5044] the way the answer is typed is read off the same screen', () => {
  it.each([
    ['throws', (): string => { throw new Error('Failed to capture pane'); }],
    ['is empty', () => ''],
    ['shows no question', () => NO_QUESTION],
  ])('command-code: the first reading %s — nothing typed, and the next tick types the bare digit', async (_label, before) => {
    const { screen } = SPECS.digit;
    resetPane(screen);
    pane.before = before;
    const state = enable('command-code');
    expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
    resetPane(screen);
    expect(await tickOn(state, screen)).toMatchObject({ result: 'responded', keys: ['1'] });
  });

  it('a checkbox answer of one box is not judged as a digit typed without an Enter', async () => {
    const { screen } = SPECS.multi;
    resetPane(screen);
    reactToCheckboxKeys(screen);
    const params = { ...checkboxParams(checkboxPrompt(screen)), answer: '2' };
    expect(await sent(rechecking(params))).toMatchObject({
      result: 'responded',
      keys: ['2', 'Down', 'Down', 'Down', 'Down', 'Down', 'Enter', 'Enter'],
    });
  });

  it.each(['digit', 'arrow-claude', 'text-codex', 'text-copilot'] as const)(
    '%s: the dialog no longer takes a number — nothing typed',
    async (rowPath) => {
      const { tool, screen } = SPECS[rowPath];
      takeOffDialogGate('*');
      resetPane(screen);
      const detector = getToolStatusDetector(tool);
      const detectDialog = detector.detectDialog.bind(detector);
      vi.spyOn(detector, 'detectDialog').mockImplementation((...args) => {
        const dialog = detectDialog(...args);
        return dialog !== null && pane.foregroundRead ? { ...dialog, answerMode: 'keys' } : dialog;
      });
      const state = enable(tool);
      expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
      expect(state.consecutiveErrors).toBe(0);
    },
  );
});

describe('[#5044] what approval is asked for, on one side only', () => {
  const direct = (rowPath: Path, promptData: PromptData): SendPromptAnswerParams => ({
    sessionName: sessionOf(SPECS[rowPath].tool),
    answer: rowPath.startsWith('yes-') ? 'y' : '1',
    cliToolId: SPECS[rowPath].tool,
    promptData,
  });

  it.each(TICK_PATHS)('%s: decided without it, or read again without it — nothing typed', async (rowPath) => {
    const { screen } = SPECS[rowPath];
    const decided = promptFor(rowPath);
    resetPane(screen);
    const { approvalTarget: _dropped, ...without } = decided;
    expect(await sent(rechecking(direct(rowPath, without as PromptData)))).toMatchObject({ keys: [], skip: 'target-changed' });
    reading.dropApprovalTarget = true;
    expect(await sent(rechecking(direct(rowPath, decided)))).toMatchObject({ keys: [], skip: 'target-changed' });
    // Neither has it: nothing to tell apart.
    expect((await sent(rechecking(direct(rowPath, without as PromptData)))).keys).toEqual(KEYS[rowPath]);
  });

  it.each(['digit', 'arrow-claude', 'arrow-agy', 'text-codex'] as const)(
    '%s: option rows that can be lined up on one side only — nothing typed',
    async (rowPath) => {
      const { tool, screen } = SPECS[rowPath];
      const decided = promptOn(tool, screen);
      resetPane(screen);
      const oneRow = { ...decided, approvalTarget: decided.approvalTarget?.replace(/\s+/g, ' ') } as PromptData;
      expect(await sent(rechecking(direct(rowPath, oneRow)))).toMatchObject({ keys: [], skip: 'target-changed' });
    },
  );
});

describe('[#5044] what approval is asked for, its top cut off on the second reading only', () => {
  /** As many rows above a `(y/n)` as its reader takes, and one more. */
  const whole = [...Array.from({ length: 12 }, (_, i) => `  step ${i}`), 'Do you want to proceed? (y/n)', ''].join('\n');
  const cut = `  rm -rf build\n${whole}`;

  it.each(['yes-command-code', 'yes-agy'] as const)(
    '%s: one more row above — nothing typed, and the next tick answers',
    async (rowPath) => {
      const { tool } = SPECS[rowPath];
      const [decided, now] = [promptOn(tool, whole), promptOn(tool, cut)];
      // The premise: the rows that were read are the same, and only the second says there were more.
      expect(now.approvalTarget).toBe(decided.approvalTarget);
      expect([decided.approvalTargetCompleteness, now.approvalTargetCompleteness]).toEqual([undefined, 'truncated']);

      resetPane(whole, cut);
      const state = enable(tool);
      if (tool === 'antigravity') receipt();
      expect(await tickOn(state, whole)).toMatchObject({ result: 'no_answer', keys: [], skip: 'target-changed' });
      expect(state.consecutiveErrors).toBe(0);
      // Cut off on both readings is the same question.
      resetPane(cut);
      expect(await tickOn(state, cut)).toMatchObject({ result: 'responded', keys: KEYS[rowPath] });
    },
  );

  it.each(['yes-gemini', 'yes-vibe'] as const)('%s: left to a person, whole or cut off', async (rowPath) => {
    const { tool } = SPECS[rowPath];
    const state = enable(tool);
    for (const screen of [whole, cut]) {
      clearPolicySuppressions();
      resetPane(screen);
      expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', keys: [], log: [], skip: '-' });
      expect(getLastPolicySuppression(WT, tool, tool)?.reason).toBe('tool-not-supported');
    }
    expect(state.consecutiveErrors).toBe(0);
  });
});

describe('[#5044] the same rows are read again as the tick read', () => {
  /** 200 rows of another turn in the scrollback, then a window that begins at the question. */
  const underOldRows = (question: string, windowLines: number): string => {
    const rows = question.split('\n');
    const old = Array.from({ length: 200 }, (_, i) => `  an earlier row ${i}`);
    return [...old, ...rows, ...Array<string>(windowLines - rows.length).fill('')].join('\n') + '\n';
  };
  const LIST_QUESTION = ['Allow this command?', '❯ 1. Yes', '  2. No, tell it what to do', '  3. Always allow'].join('\n');

  it.each([
    ['command-code', LIST_QUESTION, 1000, ['1', 'Enter']],
    ['command-code', LIST_QUESTION, 5000, ['1', 'Enter']],
    ['command-code', 'Do you want to proceed? (y/n)', 1000, ['y', 'Enter']],
    ['command-code', 'Do you want to proceed? (y/n)', 5000, ['y', 'Enter']],
  ] as const)('%s %j in a window of %i rows', async (tool, question, windowLines, keys) => {
    const screen = underOldRows(question, windowLines);
    resetPane(screen);
    const state = enable(tool);
    const done = await tickOn(state, screen, windowLines);
    expect(done).toMatchObject({ result: 'responded', keys });
    expect(capturesOf(done.log).at(-1)).toBe(`capture:${windowLines}`);
  });

  it.each([
    ['vibe-local', LIST_QUESTION],
    ['gemini', 'Do you want to proceed? (y/n)'],
  ] as const)('%s %j: nothing typed, and nothing read again', async (tool, question) => {
    for (const windowLines of [1000, 5000]) {
      const screen = underOldRows(question, windowLines);
      resetPane(screen);
      expect(await tickOn(enable(tool), screen, windowLines)).toMatchObject({ result: 'no_answer', keys: [], log: [] });
    }
  });

  it('a caller that does not say its window is read again at 1000 rows', async () => {
    const { tool, screen } = SPECS['yes-command-code'];
    resetPane(screen);
    const state = enable(tool);
    const clean = stripBoxDrawing(stripAnsi(screen));
    expect(await detectAndRespondToPrompt(WT, state, tool, clean, clean.split('\n'), tool, screen)).toBe('responded');
    expect(capturesOf(pane.log)).toEqual(['capture:1000']);
  });
});

describe('[#5044] a tick that types nothing reads nothing', () => {
  const nothing = { keys: [], log: [] };

  it('no question on the screen', async () => {
    resetPane(NO_QUESTION);
    expect(await tickOn(enable('claude'), NO_QUESTION)).toMatchObject({ result: 'no_prompt', ...nothing });
  });

  it.each(ANSWERED_TICK_PATHS)('%s: the question it just answered', async (rowPath) => {
    const { tool, screen } = SPECS[rowPath];
    resetPane(screen);
    const state = enable(tool);
    if (tool === 'antigravity') receipt();
    expect((await tickOn(state, screen)).result).toBe('responded');
    expect(await tickOn(state, screen)).toMatchObject({ result: 'duplicate', ...nothing });
  });

  it.each(TICK_PATHS)('%s: a contract that withholds it, and a person answering it', async (rowPath) => {
    const { tool, screen } = SPECS[rowPath];
    resetPane(screen);
    const state = enable(tool);
    if (tool === 'antigravity') receipt();
    contract.override = { mode: 'off', allowPromptTypes: [], denyPatterns: [] };
    expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', ...nothing });
    contract.override = null;
    noteManualAnswerStarted(buildCompositeKey(WT, tool, tool));
    expect(await tickOn(state, screen)).toMatchObject({ result: 'no_answer', ...nothing });
  });

  it('a checkbox question', async () => {
    const { screen } = SPECS.multi;
    resetPane(screen);
    expect(await tickOn(enable('command-code'), screen)).toMatchObject({ result: 'no_answer', ...nothing });
  });

  it.each([
    ['opencode', BARE_LIST_SCREEN],
    ['opencode-v2', BARE_LIST_SCREEN],
    ['opencode-v2', fixture('opencode-v2-body-numbered-list-2991/uat-tc04-pane.txt')],
  ] as const)('%s: a numbered list, which Auto-Yes leaves to a person', async (tool, screen) => {
    resetPane(screen);
    const done = await tickOn(enable(tool), screen);
    expect(done).toMatchObject(nothing);
    expect(['no_answer', 'no_prompt']).toContain(done.result);
  });

  it('no tick reads the display either', async () => {
    const { tool, screen } = SPECS['arrow-claude'];
    resetPane(screen);
    await tickOn(enable(tool), screen);
    expect(captureSessionOutput).not.toHaveBeenCalled();
  });
});

describe("[#5044] a person's answer is typed as before", () => {
  /** `respond` and `/prompt-response` name no lines to read again. */
  const byHand = (rowPath: Path): SendPromptAnswerParams => {
    const { tool } = SPECS[rowPath];
    return {
      sessionName: sessionOf(tool),
      answer: rowPath.startsWith('yes-') ? 'y' : '1',
      cliToolId: tool,
      promptData: promptFor(rowPath),
    };
  };
  const guardReads = (rowPath: Path): number =>
    ['digit', 'arrow-claude', 'text-codex', 'text-copilot', 'text-command-code'].includes(rowPath) ? 1 : 0;

  it.each(TICK_PATHS)('%s: the screen after the foreground read is not looked at', async (rowPath) => {
    const spec = SPECS[rowPath];
    const params = byHand(rowPath);
    for (const after of [NO_QUESTION, spec.edits.indent!(spec.screen)]) {
      resetPane(spec.screen, after);
      const done = await sent(params);
      expect(done.keys).toEqual(KEYS[rowPath]);
      expect(capturesOf(done.log)).toHaveLength(guardReads(rowPath));
      resetPane(spec.screen, after);
      const framed = await sent({ ...params, frame: spec.screen });
      expect(framed.keys).toEqual(KEYS[rowPath]);
      expect(capturesOf(framed.log)).toHaveLength(0);
    }
  });

  it.each(LOCKED_TICK_PATHS)('%s: behind a send, another indent is still the same question', async (rowPath) => {
    const spec = SPECS[rowPath];
    const params = byHand(rowPath);
    const indented = spec.edits.indent!(spec.screen);
    resetPane(spec.screen);
    const done = await behindASend(spec.tool, () => sent(params), () => {
      pane.before = () => indented;
      pane.after = () => indented;
    });
    expect(done.keys).toEqual(KEYS[rowPath]);
    expect(capturesOf(done.log)).toEqual([...Array<string>(guardReads(rowPath)).fill('capture:200'), 'capture:200']);
  });
});

// --- every recorded screen -------------------------------------------------------

const ALL_TOOLS: readonly CLIToolType[] = [
  'claude', 'codex', 'gemini', 'vibe-local', 'opencode', 'copilot', 'antigravity', 'command-code', 'opencode-v2',
];

/** Text files whole; strings of over three rows in JSON; strings, and what functions of no argument return, in TS. */
async function recordedScreens(): Promise<Array<{ name: string; screen: string }>> {
  const files = readdirSync(FIXTURES, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  const found: Array<{ name: string; screen: string }> = [];
  for (const file of files) {
    const name = path.relative(FIXTURES, file);
    const add = (key: string, value: unknown): void => {
      if (typeof value === 'string') found.push({ name: `${name}${key}`, screen: value });
    };
    if (/\.(txt|ansi|screen|capture|log|body|html)$/.test(file)) {
      add('', readFileSync(file, 'utf8'));
    } else if (file.endsWith('.json')) {
      const walk = (value: unknown, key: string): void => {
        if (typeof value === 'string') {
          if (value.split('\n').length > 3) add(`#${key}`, value);
        } else if (value !== null && typeof value === 'object') {
          for (const [child, inner] of Object.entries(value)) walk(inner, `${key}.${child}`);
        }
      };
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        // A fixture that is broken JSON on purpose holds no screen.
      }
      walk(parsed, '');
    } else if (file.endsWith('.ts')) {
      let exported: Record<string, unknown> = {};
      try {
        exported = (await import(/* @vite-ignore */ file)) as Record<string, unknown>;
      } catch {
        // A fixture written to fail at import holds no screen.
      }
      for (const [key, value] of Object.entries(exported)) {
        if (typeof value === 'function' && value.length === 0) {
          try {
            add(`#${key}()`, (value as () => unknown)());
          } catch {
            // Not a screen builder.
          }
        } else if (value !== null && typeof value === 'object') {
          for (const [child, inner] of Object.entries(value)) add(`#${key}.${child}`, inner);
        } else {
          add(`#${key}`, value);
        }
      }
    }
  }
  return found;
}

/** The tool a fixture was recorded from, by its path; null when it names none. */
function toolOfFixture(name: string): CLIToolType | null {
  const lower = name.toLowerCase();
  if (lower.includes('opencode-v2')) return 'opencode-v2';
  for (const tool of ['command-code', 'antigravity', 'copilot', 'gemini', 'vibe-local', 'opencode', 'codex', 'claude'] as const) {
    if (lower.includes(tool)) return tool;
  }
  return lower.startsWith('canary') || /agent-mode|askuserquestion/.test(lower) ? 'claude' : null;
}

const isCheckbox = (promptData: PromptData): boolean =>
  promptData.type === 'multiple_choice' && isMultiSelectPrompt(promptData);

interface RecordedQuestion {
  name: string;
  tool: CLIToolType;
  screen: string;
  promptData: PromptData;
}

/** Every recorded screen each tool reads a question on. The gate's setting is not in it, so both rows share it. */
let recorded: Promise<{ screens: number; questions: RecordedQuestion[] }> | null = null;
function recordedQuestions(): Promise<{ screens: number; questions: RecordedQuestion[] }> {
  recorded ??= recordedScreens().then((screens) => ({
    screens: screens.length,
    questions: screens.flatMap(({ name, screen }) =>
      ALL_TOOLS.flatMap((tool) => {
        const promptData = readAsTick(tool, screen);
        return promptData === null ? [] : [{ name, tool, screen, promptData }];
      }),
    ),
  }));
  return recorded;
}

/** Answer every recorded screen each tool would answer, with and without the reading again. */
async function answerRecordedScreens(): Promise<{
  screens: number;
  own: Partial<Record<CLIToolType, number>>;
  /** Screens where reading again changed what is typed. */
  differ: string[];
  /** Screens refused either way: by tool, whether it is the tool's own, and the error. */
  refused: string[];
}> {
  const { screens, questions } = await recordedQuestions();
  const own: Partial<Record<CLIToolType, number>> = {};
  const differ: string[] = [];
  const refused: string[] = [];
  for (const { name, tool, screen, promptData } of questions) {
    if (promptOf(tool, screen, promptData) === null || isCheckbox(promptData)) continue;
    const params: SendPromptAnswerParams = {
      sessionName: sessionOf(tool),
      answer: promptData.type === 'multiple_choice' ? String(promptData.options[0].number) : 'y',
      cliToolId: tool,
      promptData,
    };
    resetPane(screen);
    const today = await sent(params);
    const again = await sent(rechecking(params));
    const mine = toolOfFixture(name) === tool;
    if (today.keys.join() !== again.keys.join() || today.error !== again.error) {
      differ.push(`${tool} ${name}: ${today.keys.join()} -> ${again.keys.join()} (${again.error} ${again.skip})`);
    } else if (again.keys.length === 0) {
      refused.push(`${tool} ${mine ? 'own' : 'other'} ${again.error}`);
    } else if (mine) {
      own[tool] = (own[tool] ?? 0) + 1;
    }
  }
  return { screens, own, differ, refused };
}

describe('[#5044] every recorded screen, unchanged between the two readings', () => {
  it('gets the keys it got', async () => {
    const seen = await answerRecordedScreens();
    expect(seen.differ).toEqual([]);
    expect(seen.refused).toEqual([]);
    expect(seen.screens).toBeGreaterThanOrEqual(876);
    expect(seen.own.claude).toBeGreaterThanOrEqual(35);
    expect(seen.own['command-code']).toBeGreaterThanOrEqual(29);
    expect(seen.own.codex).toBeGreaterThanOrEqual(17);
    expect(seen.own.antigravity).toBeGreaterThanOrEqual(9);
    expect(seen.own.copilot).toBeGreaterThanOrEqual(2);
    expect(seen.own.gemini).toBeUndefined();
    expect(seen.own.opencode).toBeUndefined();
    expect(seen.own['opencode-v2']).toBeUndefined();
  }, 180_000);

  it('gets the keys it got with every dialog gate set back to legacy', async () => {
    takeOffDialogGate('*');
    const seen = await answerRecordedScreens();
    expect(seen.differ).toEqual([]);
    // Another tool's screen, read by copilot as its picker: refused today as well.
    expect([...new Set(seen.refused)]).toEqual(['copilot other PromptAnswerRejectedError']);
    // Issue #3823: the floor was 108. gemini's own six screens are no longer answered; no other tool's count moves.
    expect(seen.own.gemini).toBeUndefined();
    expect(Object.values(seen.own).reduce((sum, count) => sum + count, 0)).toBeGreaterThanOrEqual(102);
  }, 180_000);
});
