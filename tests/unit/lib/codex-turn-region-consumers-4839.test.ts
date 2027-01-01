/**
 * Issue #4839 PR-3: the callers that consume the confirmed codex box read it
 * from the raw (ANSI-bearing) capture.
 *
 * Each block drives an entry point the product uses — not the new reader
 * directly — over the captures of `tests/fixtures/codex-composer-footer-4839/`:
 *
 *  - A: the hook-turn policy reads interruptions from the confirmed box.
 *  - B: relay readiness reads the box alone, and with an open hook turn.
 *  - C: the response poller's `isTurnComplete` reads codex turn activity.
 *  - D: the worktree list and `capture --json` agree on an open hook turn.
 *  - E: Auto-Yes leaves a `(y/n)` in the composer and one quoted in the reply
 *    alone, and still answers a real codex question.
 *
 * @vitest-environment node
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { isRunning, sendPromptAnswer } = vi.hoisted(() => ({
  isRunning: vi.fn().mockResolvedValue(true),
  sendPromptAnswer: vi.fn(async (_params: unknown) => {}),
}));

vi.mock('@/lib/polling/auto-yes-dialog-gate', async (importOriginal) =>
  (await import('@tests/helpers/ungated-dialog-gate')).withRemovableGate(await importOriginal()),
);
vi.mock('@/lib/cli-tools/manager', () => ({
  CLIToolManager: {
    getInstance: () => ({
      getTool: (cliToolId: string) => ({
        name: cliToolId,
        getSessionName: (worktreeId: string) => `${cliToolId}-${worktreeId}`,
        isRunning,
      }),
    }),
  },
}));
vi.mock('@/lib/cli-tools/worktree-session-ownership', () => ({
  checkWorktreeSessionOwnership: vi.fn(async () => ({ verdict: 'owned', sessionPath: null })),
}));
vi.mock('@/lib/cli-tools/session-liveness', () => ({
  probeToolSessionLiveness: vi.fn().mockResolvedValue({ alive: true }),
}));
vi.mock('@/lib/session/cli-session', () => ({ captureSessionOutput: vi.fn() }));
vi.mock('@/lib/prompt-answer-sender', () => ({
  sendPromptAnswer: (params: unknown) => sendPromptAnswer(params),
}));
vi.mock('@/lib/polling/response-poller', () => ({ startPolling: vi.fn(), stopPolling: vi.fn() }));
vi.mock('@/lib/realtime/terminal-broadcast', () => ({
  broadcastTerminalSnapshotAfterInteraction: vi.fn(async () => undefined),
}));
vi.mock('@/lib/ws-server', () => ({ broadcastMessage: vi.fn(), broadcast: vi.fn() }));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, getSessionState: vi.fn(() => null), createMessage: vi.fn() };
});
vi.mock('@/lib/db/chat-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/chat-db')>();
  return { ...actual, getLastUserMessageForInstance: vi.fn(() => null) };
});
let db: Database.Database | undefined;
vi.mock('@/lib/db/db-instance', () => ({
  getDbInstance: () => db,
  closeDbInstance: () => undefined,
}));

import { clearAllAutoYesStates } from '@/lib/auto-yes-state';
import { clearAllPollerStates, detectAndRespondToPrompt, type AutoYesPollerState } from '@/lib/auto-yes-poller';
import { getCliToolPatterns, stripAnsi, stripBoxDrawing } from '@/lib/detection/cli-patterns';
import { screenMayCloseHookTurn, screenShowsAbandonedHookTurn } from '@/lib/detection/turn-abandoned';
import { upsertWorktree } from '@/lib/db';
import { runMigrations } from '@/lib/db/db-migrations';
import { clearAutoYesPolicyCache } from '@/lib/polling/auto-yes-policy';
import { clearPolicySuppressions } from '@/lib/polling/auto-yes-suppression-state';
import { isTurnComplete, type ExtractionContext } from '@/lib/polling/response-checker-extraction-steps';
import { findRelayHoldReason } from '@/lib/relay/relay-readiness';
import { clearAgentStopEvents, recordAgentEvent } from '@/lib/session/agent-event-state';
import { captureSessionOutput } from '@/lib/session/cli-session';
import { buildCurrentOutput } from '@/lib/session/current-output-builder';
import { detectWorktreeSessionStatus } from '@/lib/session/worktree-status-helper';
import type { AgentInstance } from '@/lib/cli-tools/types';
import { putBackDialogGate, takeOffDialogGate } from '@tests/helpers/ungated-dialog-gate';

const WT = 'wt-4839-pr3';
const FIXTURES = path.resolve(__dirname, '../../fixtures');
const fixture = (rel: string): string => readFileSync(path.join(FIXTURES, rel), 'utf8');
const footerCapture = (name: string): string => fixture(`codex-composer-footer-4839/${name}.ansi`);

/** The same capture with its single dim `  Worked for …` row removed. */
function withoutWorkedFor(raw: string): string {
  const rows = raw.split('\n');
  const kept = rows.filter((row) => !row.startsWith('\x1b[2m  Worked for '));
  expect(rows.length - kept.length).toBe(1);
  return kept.join('\n');
}

/** `05-idle-after-turn` with its placeholder replaced by a yes/no draft. */
function draftWithYesNo(raw: string): string {
  const placeholder = 'Ask Codex to do anything';
  expect(raw.split(placeholder)).toHaveLength(2);
  const changed = raw.replace(placeholder, 'continue? (y/n)');
  expect(changed).not.toBe(raw);
  return changed;
}

/** `05-idle-after-turn` with a quoted yes/no row two rows above the opening rule. */
function quoteWithYesNo(raw: string): string {
  const rows = raw.split('\n');
  const opening = rows.findIndex(
    (row) => row.startsWith('\x1b[38;2;128;128;128m') && row.includes('─'.repeat(20))
  );
  expect(opening).toBeGreaterThan(0);
  const quote = '  continue? (y/n)';
  const at = opening - 1;
  const changed = [...rows.slice(0, at), quote, ...rows.slice(at)];
  expect(changed.length).toBe(rows.length + 1);
  const quoteAt = changed.indexOf(quote);
  const openingAfter = changed.findIndex((row, i) => i > quoteAt && row.includes('─'.repeat(20)));
  expect(openingAfter - quoteAt).toBe(2);
  return changed.join('\n');
}

/** `05-idle-after-turn` with a 45-row draft whose 43rd row is `Continue? (y/n)`. */
function longDraftWithYesNo(raw: string): string {
  const rows = raw.split('\n');
  const placeholder = rows.findIndex((row) => row.includes('Ask Codex to do anything'));
  expect(placeholder).toBeGreaterThan(0);
  const original = rows[placeholder];
  const dimAt = original.indexOf('\x1b[2mAsk Codex to do anything');
  expect(dimAt).toBeGreaterThan(0);
  const glyphPrefix = original.slice(0, dimAt);
  const draft = Array.from({ length: 45 }, (_, index) => {
    const line = index + 1;
    if (line === 1) return `${glyphPrefix}first draft line`;
    if (line === 43) return '  Continue? (y/n)';
    return `  draft line ${line}`;
  });
  expect(draft).toHaveLength(45);
  expect(draft[42]).toBe('  Continue? (y/n)');
  expect(draft.filter((row) => row.includes('(y/n)'))).toHaveLength(1);
  expect(draft.slice(1).every((row) => row.startsWith('  '))).toBe(true);
  const changed = [...rows.slice(0, placeholder), ...draft, ...rows.slice(placeholder + 1)];
  expect(changed.length).toBe(rows.length - 1 + 45);
  return changed.join('\n');
}

/** `05-idle-after-turn` after `longDraftWithYesNo`, with a quoted Claude picker footer above the box. */
function withClaudePickerFooterAboveBox(raw: string): string {
  const baseRows = raw.split('\n');
  const askCodex = baseRows.findIndex((row) => row.includes('Ask Codex to do anything'));
  expect(askCodex).toBeGreaterThan(1);
  const openingRule = baseRows[askCodex - 1];
  expect(openingRule).toContain('─'.repeat(20));
  const rows = longDraftWithYesNo(raw).split('\n');
  const opening = rows.findIndex((row) => row === openingRule);
  expect(opening).toBe(askCodex - 1);
  let insertAt = opening - 1;
  while (insertAt >= 0 && rows[insertAt].trim() === '') insertAt--;
  expect(insertAt).toBeGreaterThan(0);
  const footer = '  Enter to select · ↑/↓ to navigate · Esc to cancel';
  const changed = [...rows.slice(0, insertAt), footer, ...rows.slice(insertAt)];
  expect(changed.filter((_, index) => index !== insertAt)).toEqual(rows);
  expect(insertAt).toBeLessThan(opening);
  expect(changed[insertAt]).toBe(footer);
  return changed.join('\n');
}

function postPromptSubmit(): void {
  recordAgentEvent(WT, 'codex', 'codex', {
    event: 'user_prompt_submit',
    at: Date.now() - 2_000,
    detail: null,
    sessionId: 'ses_4839',
  });
}

/** `isTurnComplete`'s context built the way `extractResponse` builds it. */
function codexExtractionContext(raw: string): ExtractionContext {
  const rawLines = raw.split('\n');
  let trimmedLength = rawLines.length;
  while (trimmedLength > 0 && rawLines[trimmedLength - 1].trim() === '') trimmedLength--;
  const lines = rawLines.slice(0, trimmedLength);
  const totalLines = lines.length;
  const cleanOutputToCheck = stripAnsi(lines.slice(Math.max(0, totalLines - 20)).join('\n'));
  const { promptPattern, separatorPattern, thinkingPattern, skipPatterns } = getCliToolPatterns('codex');
  return {
    cliToolId: 'codex',
    lines,
    totalLines,
    openCodeCleanLines: null,
    chromeStart: -1,
    contentEnd: totalLines,
    lastCapturedLine: 0,
    bufferReset: false,
    captureWindowSaturated: false,
    checkLineCount: 20,
    cleanOutputToCheck,
    promptPattern,
    separatorPattern,
    thinkingPattern,
    skipPatterns,
    findRecentUserPromptIndex: () => -1,
  };
}

async function codexListStatus() {
  const status = await detectWorktreeSessionStatus(
    WT,
    new Set([`codex-${WT}`]),
    {} as ReturnType<typeof import('@/lib/db/db-instance').getDbInstance>,
    vi.fn().mockReturnValue([]),
    vi.fn(),
    vi.fn(() => [] as AgentInstance[]),
  );
  return status.sessionStatusByCli.codex;
}

async function codexCaptureStatus() {
  return buildCurrentOutput({} as Database.Database, WT, 'codex', 'codex');
}

function autoYesState(): AutoYesPollerState {
  return {
    timerId: null,
    cliToolId: 'codex',
    instanceId: 'codex',
    consecutiveErrors: 0,
    currentInterval: 2_000,
    lastServerResponseTimestamp: null,
    lastAnsweredPromptKey: null,
    lastAnsweredAt: null,
    stopCheckBaselineLength: -1,
  };
}

/** One Auto-Yes tick over `raw`, with only the answer sender stubbed. */
async function autoYesTick(raw: string): Promise<string> {
  const clean = stripBoxDrawing(stripAnsi(raw));
  return detectAndRespondToPrompt(WT, autoYesState(), 'codex', clean, clean.split('\n'), undefined, raw);
}

function useGate(gate: 'default' | 'legacy'): void {
  if (gate === 'legacy') takeOffDialogGate('codex');
}

beforeEach(() => {
  vi.clearAllMocks();
  isRunning.mockResolvedValue(true);
  clearAgentStopEvents();
  db = new Database(':memory:');
  runMigrations(db);
  upsertWorktree(db, {
    id: WT,
    name: 'codex-turn-region-consumers',
    path: '/tmp/codex-turn-region-consumers',
    branch: 'feature/4839',
    repositoryPath: '/tmp/codex-turn-region-consumers-repo',
    repositoryName: 'codex-turn-region-consumers-repo',
    cliToolId: 'codex',
  });
  clearAllAutoYesStates();
  clearAllPollerStates();
  clearAutoYesPolicyCache();
  clearPolicySuppressions();
  sendPromptAnswer.mockClear();
});

afterEach(() => {
  putBackDialogGate();
  db?.close();
  db = undefined;
});

describe('[#4839] A: hook-turn policy reads interruptions from the raw capture', () => {
  it.each([
    ['16b-interrupt-empty-composer', true],
    ['24-w40-interrupt-empty', true],
    ['26-w30-idle-after-interrupt', true],
    ['27-w24-idle-after-interrupt', true],
    ['32-noanim-interrupt', true],
    ['62-w40-noanim-warn-interrupt', true],
    ['05-idle-after-turn', false],
    ['17-idle-quoted-status', false],
    ['11-working-early', false],
    ['60-w40-noanim-nopath-warn-working', false],
    ['61-w40-noanim-warn-queue6', false],
  ] as const)('%s: both readers return %s', (name, expected) => {
    const raw = footerCapture(name);
    expect(screenMayCloseHookTurn('codex', raw)).toBe(expected);
    expect(screenShowsAbandonedHookTurn('codex', raw)).toBe(expected);
  });
});

describe('[#4839] B: relay readiness on the frame alone agrees with the box', () => {
  it.each([
    ['05-idle-after-turn', null],
    ['17-idle-quoted-status', null],
    ['11-working-early', 'generating'],
    ['60-w40-noanim-nopath-warn-working', 'generating'],
    ['61-w40-noanim-warn-queue6', 'generating'],
  ] as const)('%s: %s', async (name, expected) => {
    vi.mocked(captureSessionOutput).mockResolvedValue(footerCapture(name));
    expect(await findRelayHoldReason(WT, 'codex', 'codex')).toBe(expected);
  });

  it('05-idle-after-turn without its dim Worked for row holds generating', async () => {
    const raw = withoutWorkedFor(footerCapture('05-idle-after-turn'));
    vi.mocked(captureSessionOutput).mockResolvedValue(raw);
    expect(await findRelayHoldReason(WT, 'codex', 'codex')).toBe('generating');
  });
});

describe('[#4839] B2: relay readiness with an open user_prompt_submit', () => {
  it.each([
    ['05-idle-after-turn', 'generating'],
    ['24-w40-interrupt-empty', null],
  ] as const)('%s: %s', async (name, expected) => {
    postPromptSubmit();
    vi.mocked(captureSessionOutput).mockResolvedValue(footerCapture(name));
    expect(await findRelayHoldReason(WT, 'codex', 'codex')).toBe(expected);
  });
});

describe('[#4839] C: isTurnComplete reads codex liveness from the raw lines', () => {
  it.each([
    ['05-idle-after-turn', true],
    ['17-idle-quoted-status', true],
    ['11-working-early', false],
    ['60-w40-noanim-nopath-warn-working', false],
    ['61-w40-noanim-warn-queue6', false],
  ] as const)('%s: %s', (name, expected) => {
    expect(isTurnComplete(codexExtractionContext(footerCapture(name)))).toBe(expected);
  });
});

describe('[#4839] D: the list and capture agree on an open hook turn', () => {
  it.each([
    '24-w40-interrupt-empty',
    '62-w40-noanim-warn-interrupt',
  ] as const)('%s: the list is not processing and capture is ready', async (name) => {
    postPromptSubmit();
    vi.mocked(captureSessionOutput).mockResolvedValue(footerCapture(name));
    const listed = await codexListStatus();
    const captured = await codexCaptureStatus();
    expect(listed?.isProcessing).toBe(false);
    expect(captured.sessionStatus).toBe('ready');
    expect(listed?.isProcessing).toBe(captured.sessionStatus === 'running');
  });

  it('11-working-early: both say processing', async () => {
    postPromptSubmit();
    vi.mocked(captureSessionOutput).mockResolvedValue(footerCapture('11-working-early'));
    const listed = await codexListStatus();
    const captured = await codexCaptureStatus();
    expect(listed?.isProcessing).toBe(true);
    expect(captured.sessionStatus).toBe('running');
    expect(listed?.isProcessing).toBe(captured.sessionStatus === 'running');
  });
});

describe('[#4839] E: Auto-Yes leaves a (y/n) under the confirmed box alone', () => {
  it.each(['default', 'legacy'] as const)('draft continue? (y/n) in 05 (%s gate): no answer sent', async (gate) => {
    useGate(gate);
    const raw = draftWithYesNo(footerCapture('05-idle-after-turn'));
    expect(await autoYesTick(raw)).toBe('no_prompt');
    expect(sendPromptAnswer).toHaveBeenCalledTimes(0);
  });

  it.each(['default', 'legacy'] as const)('quoted continue? (y/n) above the box (%s gate): no answer sent', async (gate) => {
    useGate(gate);
    const raw = quoteWithYesNo(footerCapture('05-idle-after-turn'));
    expect(await autoYesTick(raw)).toBe('no_prompt');
    expect(sendPromptAnswer).toHaveBeenCalledTimes(0);
  });

  it.each(['default', 'legacy'] as const)('45-line draft with Continue? (y/n) on line 43 (%s gate): no answer sent', async (gate) => {
    useGate(gate);
    const raw = longDraftWithYesNo(footerCapture('05-idle-after-turn'));
    expect(await autoYesTick(raw)).toBe('no_prompt');
    expect(sendPromptAnswer).toHaveBeenCalledTimes(0);
  });

  it.each(['default', 'legacy'] as const)('45-line draft with a Claude picker footer row quoted above the box (%s gate): no answer sent', async (gate) => {
    useGate(gate);
    const raw = withClaudePickerFooterAboveBox(footerCapture('05-idle-after-turn'));
    expect(await autoYesTick(raw)).toBe('no_prompt');
    expect(sendPromptAnswer).toHaveBeenCalledTimes(0);
  });

  it.each(['default', 'legacy'] as const)('control: a real codex question is answered once (%s gate)', async (gate) => {
    useGate(gate);
    const raw = fixture('codex-dialogs-0157/approval.txt');
    expect(await autoYesTick(raw)).toBe('responded');
    expect(sendPromptAnswer).toHaveBeenCalledTimes(1);
  });
});
