/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §5・§6 T-E6): the phone's
 * `handleMobilePromptRespond` (`WorktreeDetailRefactored`, a decision the agent named by id) puts a new
 * `operationKey` on its one `/respond` request — two presses are two keys, and the press after a
 * failed press (a network failure, a 500, a 409 `SEND_OPERATION_IN_PROGRESS`) is a new key too
 * (review b P2). The builder (`buildDecisionRespondBody`) makes no key (§5).
 *
 * The screen is rendered end to end with the real `MobilePromptSheet` (harness of
 * `tests/unit/prompt-response-outcome-3292/phone-respond.test.tsx`). Rows: the primary instance (no
 * `instanceId`) and another instance of the same tool. Two presses are made on a sheet that stays up:
 * the first answer is a refusal (200 `success: false`) or a failure, which keeps the sheet (#3292).
 *
 * - Red before the fix (T-E6): the rows that read `operationKey`.
 * - Green before the fix: one press is one fetch, also on a failure (I1); the body is today's apart
 *   from the key.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  buildStructuredPromptData,
  STRUCTURED_DECISION_OPTIONS,
  type StructuredPromptFacts,
} from '@/lib/session/structured-prompt';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4684-phone',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => true,
  MOBILE_BREAKPOINT: 768,
}));

vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true,
    width: 288,
    isMobileDrawerOpen: false,
    toggle: vi.fn(),
    setWidth: vi.fn(),
    openMobileDrawer: vi.fn(),
    closeMobileDrawer: vi.fn(),
  }),
  SidebarProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));

vi.mock('@/hooks/useFileTabs', () => ({
  useFileTabs: () => [
    { tabs: [], activeIndex: null },
    {
      dispatch: vi.fn(),
      openFile: vi.fn().mockReturnValue('opened'),
      closeTab: vi.fn(),
      activateTab: vi.fn(),
      onFileRenamed: vi.fn(),
      onFileDeleted: vi.fn(),
      moveToFront: vi.fn(),
    },
  ],
}));

vi.mock('@/components/error/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => (
    <div data-testid="terminal-display">
      <div role="log" />
    </div>
  ),
}));

vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: () => <div data-testid="history-pane" />,
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));

vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => (
    <div data-testid="chat-transcript">
      <div data-testid="chat-transcript-scroll-container" />
    </div>
  ),
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));

vi.mock('@/components/worktree/NavigationButtons', () => ({
  NavigationButtons: () => <div data-testid="navigation-buttons" />,
}));

const { useTerminalPanePollingMock, useSplitMessagesMock, showToast } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
  showToast: vi.fn(),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: useTerminalPanePollingMock,
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: useSplitMessagesMock,
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));
vi.mock('@/components/common/Toast', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useToast: () => ({ toasts: [], showToast, removeToast: vi.fn(), clearToasts: vi.fn() }),
  };
});

import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';

const WORKTREE_ID = 'wt-4684-phone';
const DECISION_ID = 'per_4684phoneDecision0000000000';

const APPROVAL = buildStructuredPromptData(WORKTREE_ID, {
  source: 'notification',
  message: 'edit hello.txt',
  toolName: 'edit',
  decisionOptions: STRUCTURED_DECISION_OPTIONS,
  decisionId: DECISION_ID,
  patterns: ['*'],
} as StructuredPromptFacts);

const WORKTREE = {
  id: WORKTREE_ID,
  name: 'fix/4684',
  path: '/tmp/wt',
  repositoryPath: '/tmp/repo',
  repositoryName: 'CommandMate',
  selectedAgents: ['claude'],
  agentInstances: [
    { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
    { id: 'claude-2', cliTool: 'claude', alias: 'Claude 2', order: 1 },
  ],
  sessionStatusByCli: {
    claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
  },
};

function jsonReply(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: '',
    headers: { get: (name: string) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
  } as unknown as Response;
}

const REFUSED = () => Promise.resolve(jsonReply(200, { success: false, reason: 'decision_not_delivered', answer: '1' }));

let posted: Array<{ url: string; body: Record<string, unknown> }> = [];
let replies: Array<() => Promise<Response>> = [];

function stubFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/respond') || u.includes('/prompt-response')) {
        posted.push({ url: u, body: JSON.parse(String(init?.body ?? '{}')) });
        const next = replies.shift();
        return next ? next() : REFUSED();
      }
      if (u.includes('/current-output')) {
        return Promise.resolve(
          jsonReply(200, {
            isRunning: true,
            fullOutput: 'row 1\nrow 2',
            realtimeSnippet: 'row 2',
            thinking: false,
            sessionStatus: 'waiting',
            isSelectionListActive: false,
            isPagerActive: false,
            isUnclassifiedActive: false,
            isPromptWaiting: true,
            promptData: APPROVAL,
          }),
        );
      }
      if (u.includes('/auto-yes')) {
        return Promise.resolve(jsonReply(200, { instances: { claude: { enabled: false, expiresAt: null } } }));
      }
      if (u.includes('/messages')) return Promise.resolve(jsonReply(200, []));
      if (u.includes('/tasks')) return Promise.resolve(jsonReply(200, { tasks: [] }));
      if (u.includes('/verify/runs')) return Promise.resolve(jsonReply(200, { runs: [] }));
      return Promise.resolve(jsonReply(200, WORKTREE));
    }),
  );
}

async function renderPhone(instanceId: string | undefined): Promise<void> {
  if (instanceId) window.localStorage.setItem(`activeInstanceId-${WORKTREE_ID}`, instanceId);
  stubFetch();
  render(<WorktreeDetailRefactored worktreeId={WORKTREE_ID} />);
  await screen.findByTestId('mobile-more-actions-button');
}

/** Press `Allow once` on the sheet; wait until the handler is done with it. */
async function press(): Promise<void> {
  const before = posted.length;
  const allowOnce = await screen.findByTestId('mobile-structured-decision-option-1');
  await waitFor(() => expect(allowOnce).toBeEnabled());
  fireEvent.click(allowOnce);
  await waitFor(() => expect(posted).toHaveLength(before + 1));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

const INSTANCES = [
  ['the primary instance', undefined, {}],
  ['another instance', 'claude-2', { instanceId: 'claude-2' }],
] as const;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
  showToast.mockClear();
  posted = [];
  replies = [];
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'row 1\nrow 2',
      realtimeSnippet: 'row 2',
      isRunning: true,
      isThinking: false,
      sessionStatus: 'waiting',
      isSelectionListActive: false,
      isPagerActive: false,
      isUnclassifiedActive: false,
      composerText: '',
      attaching: false,
      autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(),
  });
  useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

describe('[#4684 PR2 I1] T-E6: one press on the phone\'s decision sheet, one /respond, one new operationKey', () => {
  it.each(INSTANCES)('%s: the body is today\'s plus a key of the agreed shape', async (_name, instanceId, extra) => {
    await renderPhone(instanceId);

    await press();

    expect(posted.map((p) => p.url)).toEqual([`/api/worktrees/${WORKTREE_ID}/respond`]);
    expect(posted[0].body).toEqual({
      decisionId: DECISION_ID,
      answer: '1',
      cliTool: 'claude',
      ...extra,
      operationKey: expect.stringMatching(SEND_OPERATION_KEY_PATTERN),
    });
  });

  it.each(INSTANCES)('%s: (control) today\'s fields are as before the key', async (_name, instanceId, extra) => {
    await renderPhone(instanceId);

    await press();

    const { operationKey: _key, ...rest } = posted[0].body;
    expect(rest).toEqual({ decisionId: DECISION_ID, answer: '1', cliTool: 'claude', ...extra });
  });

  it.each(INSTANCES)('%s: the same answer pressed twice (the first refused, the sheet kept) is two requests with two keys', async (_name, instanceId) => {
    await renderPhone(instanceId);

    await press();
    await press();

    const [a, b] = posted.map((p) => p.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
  });
});

const FAILED_PRESSES = [
  ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a 500', () => Promise.resolve(jsonReply(500, { error: 'x' }))],
  ['a 409 SEND_OPERATION_IN_PROGRESS', () => Promise.resolve(jsonReply(409, { error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' }))],
] as const;

const FAILED_ROWS = INSTANCES.flatMap(([name, instanceId]) =>
  FAILED_PRESSES.map(([failure, reply]) => [name, failure, instanceId, reply] as const));

describe('[#4684 PR2 I1] T-E6: the press after a failed press carries a new key (review b P2)', () => {
  it.each(FAILED_ROWS)('%s, after %s: the next press is another request with another key, the same body', async (_name, _failure, instanceId, reply) => {
    replies = [reply];
    await renderPhone(instanceId);

    await press();
    await press();

    const [a, b] = posted.map((p) => p.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    const { operationKey: _a, ...restA } = a;
    const { operationKey: _b, ...restB } = b;
    expect(restB).toEqual(restA);
  });

  it.each(FAILED_ROWS)('%s, after %s: one press is one fetch (no resend of its own)', async (_name, _failure, instanceId, reply) => {
    replies = [reply];
    await renderPhone(instanceId);

    await press();

    expect(posted).toHaveLength(1);
  });
});
