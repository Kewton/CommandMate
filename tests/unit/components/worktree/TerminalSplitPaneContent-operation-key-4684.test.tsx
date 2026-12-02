/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §5・§6 T-E5・T-H5): the split's
 * `handlePromptRespond` puts a new `operationKey` on its one request — to `/respond` when the prompt
 * names a decision id, to `/prompt-response` otherwise. The two routes share the one body literal, so
 * neither branch can be the one without a key (E1). Two presses are two keys; the press after a failed
 * press (a network failure, a 500, a 409 `SEND_OPERATION_IN_PROGRESS`) is a new key too (review b P2).
 *
 * Every row runs on both branches and for the primary instance (no `instanceId`) and another one.
 * The pane's polling is stubbed (the card stays up), and the panel is a stand-in that presses `1`.
 *
 * - Red before the fix (T-E5): the rows that read `operationKey`; T-H5's toast for the 409
 *   `SEND_OPERATION_IN_PROGRESS` (the human's decision Q10: "maybe part-way", not "failed").
 * - Green before the fix: one press is one fetch, also on a failure (I1); the route each branch
 *   posts to; the body is today's apart from the key.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import { buildDecisionRespondBody, buildPromptResponseBody } from '@/lib/prompt-response-body-builder';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';
import type { PromptData } from '@/types/models';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

beforeAll(() => installRadixJsdomPolyfills());

vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => <div data-testid="terminal-display" />,
}));
vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => (
    <div data-testid="chat-transcript">
      <div data-testid="chat-transcript-scroll-container" />
    </div>
  ),
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));
vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: () => <div data-testid="message-input" />,
}));
vi.mock('@/components/worktree/NavigationButtons', () => ({
  NavigationButtons: () => <div data-testid="navigation-buttons" />,
}));
vi.mock('@/components/worktree/TerminalEscapeHatch', () => ({
  TerminalEscapeHatch: () => <div data-testid="terminal-escape-hatch" />,
}));
vi.mock('@/components/worktree/AutoYesToggle', () => ({
  AutoYesToggle: () => <div data-testid="auto-yes-toggle" />,
}));
vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: () => <div data-testid="history-pane" />,
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(),
  }),
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: () => ({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) }),
}));
vi.mock('@/hooks/useHistoryPaneState', () => ({
  useHistoryPaneState: () => ({ visible: false, width: 40, toggle: vi.fn(), setWidth: vi.fn() }),
  DEFAULT_HISTORY_WIDTH: 40,
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));

// The stand-in panel presses `1` with the decision id it was handed (none for a scraped prompt).
vi.mock('@/components/worktree/PromptPanel', () => ({
  PromptPanel: ({
    visible,
    decisionId,
    onRespond,
  }: {
    visible: boolean;
    decisionId?: string | null;
    onRespond: (answer: string, decisionId?: string | null) => Promise<void>;
  }) =>
    visible ? (
      <button type="button" data-testid="prompt-panel" onClick={() => { void onRespond('1', decisionId); }} />
    ) : null,
}));

const useTerminalPanePollingMock = vi.fn();
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: (...args: unknown[]) => useTerminalPanePollingMock(...args),
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));

const WORKTREE_ID = 'w-4684-split';
const DECISION_ID = 'per_4684splitDecision000000000';

const SCRAPED: PromptData = {
  type: 'multiple_choice',
  question: 'Do you want to proceed?',
  status: 'pending',
  options: [
    { number: 1, label: 'Yes', isDefault: true },
    { number: 2, label: 'No', isDefault: false },
  ],
} as PromptData;

/** A dialog only the structured layer sees, named by id (the split posts it to `/respond`). */
const STRUCTURED = {
  type: 'unclassified',
  status: 'pending',
  question: 'A dialog is open',
  options: [],
  source: 'notification',
  decisionOptions: [
    { number: 1, label: 'Allow once', reply: 'once' },
    { number: 2, label: 'Allow always', reply: 'always' },
    { number: 3, label: 'Reject', reply: 'reject' },
  ],
  decisionId: DECISION_ID,
};

type Branch = 'prompt-response' | 'respond';

const BRANCHES: Record<Branch, { cliTool: CLIToolType; data: unknown }> = {
  'prompt-response': { cliTool: 'claude', data: SCRAPED },
  respond: { cliTool: 'opencode', data: STRUCTURED },
};

const clearPrompt = vi.fn();
const refresh = vi.fn(() => Promise.resolve());
const setPromptAnswering = vi.fn();
const showToast = vi.fn();
let fetchMock: ReturnType<typeof vi.fn>;

function mockPane(data: unknown): void {
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'frame',
      realtimeSnippet: 'frame',
      isRunning: true,
      isThinking: false,
      sessionStatus: 'waiting',
      isSelectionListActive: false,
      isPagerActive: false,
      isDismissablePanelActive: false,
      isUnclassifiedActive: false,
      composerText: '',
      attaching: false,
      autoScroll: true,
    },
    prompt: { visible: true, data, messageId: 'prompt-4684', answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering,
    clearPrompt,
    refresh,
  });
}

function posted(): Array<{ url: string; body: Record<string, unknown> }> {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown> }));
}

function renderSplit(branch: Branch, instanceId: string | undefined): void {
  const { cliTool, data } = BRANCHES[branch];
  mockPane(data);
  const instances: AgentInstance[] = [
    { id: cliTool, cliTool, alias: cliTool, order: 0 },
    { id: `${cliTool}-2`, cliTool, alias: `${cliTool}-2`, order: 1 },
  ];
  render(
    <TerminalSplitPaneContent
      worktreeId={WORKTREE_ID}
      splitIndex={0}
      cliToolId={cliTool}
      instanceId={instanceId}
      availableInstances={instances}
      onInstanceChange={vi.fn()}
      onFocus={vi.fn()}
      autoYes={{ onToggle: vi.fn() }}
      history={{ showToast }}
    />,
  );
}

/** Press `1` once; wait until the handler is done (the card may be pressed again). */
async function press(): Promise<void> {
  const before = posted().length;
  setPromptAnswering.mockClear();
  fireEvent.click(screen.getByTestId('prompt-panel'));
  await waitFor(() => expect(posted()).toHaveLength(before + 1));
  await waitFor(() => expect(setPromptAnswering).toHaveBeenLastCalledWith(false));
  await act(async () => { await Promise.resolve(); });
}

function todaysBody(branch: Branch, instanceId: string | undefined): Record<string, unknown> {
  const { cliTool } = BRANCHES[branch];
  const resolved = instanceId ?? cliTool;
  return branch === 'respond'
    ? { ...buildDecisionRespondBody(DECISION_ID, '1', cliTool, resolved) }
    : { ...buildPromptResponseBody('1', cliTool, SCRAPED, resolved) };
}

const ROWS = (['prompt-response', 'respond'] as const).flatMap((branch) => [
  [branch, 'the primary instance', undefined] as const,
  [branch, 'another instance', `${BRANCHES[branch].cliTool}-2`] as const,
]);

beforeEach(() => {
  window.localStorage.clear();
  clearPrompt.mockClear();
  refresh.mockClear();
  setPromptAnswering.mockClear();
  showToast.mockClear();
  fetchMock = vi.fn((_input: unknown, init?: RequestInit) =>
    init?.method === 'POST'
      ? Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) })
      : new Promise(() => {}));
  global.fetch = fetchMock as unknown as typeof fetch;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('[#4684 PR2 I1] T-E5: one press, one request, one new operationKey (both branches)', () => {
  it.each(ROWS)('%s, %s: the route is the branch\'s and the body is today\'s plus a key', async (branch, _instance, instanceId) => {
    renderSplit(branch, instanceId);

    await press();

    const [first] = posted();
    expect(first.url).toBe(`/api/worktrees/${WORKTREE_ID}/${branch}`);
    expect(first.body).toEqual({ ...todaysBody(branch, instanceId), operationKey: expect.stringMatching(SEND_OPERATION_KEY_PATTERN) });
  });

  it.each(ROWS)('%s, %s: the same answer pressed twice is two requests with two keys', async (branch, _instance, instanceId) => {
    renderSplit(branch, instanceId);

    await press();
    await press();

    const [a, b] = posted().map((p) => p.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
  });

  it.each(ROWS)('%s, %s: (control) the route and today\'s fields are as before the key', async (branch, _instance, instanceId) => {
    renderSplit(branch, instanceId);

    await press();

    const [first] = posted();
    const { operationKey: _key, ...rest } = first.body;
    expect(first.url).toBe(`/api/worktrees/${WORKTREE_ID}/${branch}`);
    expect(rest).toEqual(todaysBody(branch, instanceId));
  });
});

const FAILED_PRESSES = [
  ['a network failure', () => fetchMock.mockRejectedValueOnce(new Error('network down'))],
  ['a 500', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'x' }) })],
  ['a 409 SEND_OPERATION_IN_PROGRESS', () => fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 409,
    json: async () => ({ error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' }),
  })],
] as const;

const FAILED_ROWS = ROWS.flatMap(([branch, instance, instanceId]) =>
  FAILED_PRESSES.map(([failure, arm]) => [branch, instance, failure, instanceId, arm] as const));

describe('[#4684 PR2 I1] T-E5: the press after a failed press carries a new key (review b P2)', () => {
  it.each(FAILED_ROWS)('%s, %s, after %s: the next press is another request with another key, the same body', async (branch, _instance, _failure, instanceId, arm) => {
    renderSplit(branch, instanceId);
    arm();

    await press();
    await press();

    const [a, b] = posted().map((p) => p.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    const { operationKey: _a, ...restA } = a;
    const { operationKey: _b, ...restB } = b;
    expect(restB).toEqual(restA);
  });

  it.each(FAILED_ROWS)('%s, %s, after %s: one press is one fetch (no resend of its own)', async (branch, _instance, _failure, instanceId, arm) => {
    renderSplit(branch, instanceId);
    arm();

    await press();

    expect(posted()).toHaveLength(1);
  });
});

describe('[#4684 PR2 Q10] T-H5: the 409 SEND_OPERATION_IN_PROGRESS toast is "maybe part-way"', () => {
  it.each(['prompt-response', 'respond'] as const)('%s: the toast is promptResponse.partial, and the card stays', async (branch) => {
    renderSplit(branch, undefined);
    FAILED_PRESSES[2][1]();

    await press();

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0]).toEqual([expect.stringContaining('promptResponse.partial'), 'warning']);
    expect(clearPrompt).not.toHaveBeenCalled();
  });

  it.each(['prompt-response', 'respond'] as const)('%s: (control) a 500 is still "failed"', async (branch) => {
    renderSplit(branch, undefined);
    FAILED_PRESSES[1][1]();

    await press();

    expect(showToast.mock.calls[0]).toEqual([expect.stringContaining('promptResponse.failed'), 'error']);
  });
});
