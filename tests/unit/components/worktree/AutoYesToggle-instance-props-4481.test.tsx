/**
 * Issue #4481 (item 1 of the #4456 review): the PC split and the phone composer
 * hand the instance they show to `AutoYesToggle` as `instanceId` (and the
 * worktree as `worktreeId`), and switch it in place — the toggle is not
 * re-created, so the refusal and in-flight mark it keeps per target (#4481)
 * survive a switch and come back.
 *
 * `AutoYesToggle` is replaced by a recorder of its props and of its mounts; the
 * composer (`MessageInput`) by a stand-in that draws the slot it is handed.
 * Harness copied from `WorktreeDetailRefactored-auto-yes-answer-mode-3863.test.tsx`.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4481',
  useSearchParams: () => new URLSearchParams(),
}));

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => viewport.mobile,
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

vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: ({ autoYesSlot }: { autoYesSlot?: React.ReactNode }) => (
    <div data-testid="message-input">{autoYesSlot}</div>
  ),
}));

interface Recorded {
  worktreeId?: string;
  instanceId?: string;
  cliToolName?: string;
}
const recorder = vi.hoisted(() => ({ props: [] as Recorded[], mounts: 0 }));
vi.mock('@/components/worktree/AutoYesToggle', async () => {
  const ReactMod = await import('react');
  return {
    AutoYesToggle: (p: Recorded) => {
      recorder.props.push({ worktreeId: p.worktreeId, instanceId: p.instanceId, cliToolName: p.cliToolName });
      ReactMod.useEffect(() => {
        recorder.mounts += 1;
      }, []);
      return <div data-testid="auto-yes-toggle-recorder" data-instance-id={p.instanceId} />;
    },
  };
});

const { useTerminalPanePollingMock, useSplitMessagesMock } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: useTerminalPanePollingMock,
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: useSplitMessagesMock,
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));

import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';

const WORKTREE_ID = 'wt-4481';
const INSTANCES: AgentInstance[] = [
  { id: 'claude', cliTool: 'claude', alias: 'Claude One', order: 0 },
  { id: 'claude-b', cliTool: 'claude', alias: 'Claude Two', order: 1 },
];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: `http://localhost/api/worktrees/${WORKTREE_ID}`,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function installFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/current-output')) {
        return Promise.resolve(
          jsonResponse({
            isRunning: true,
            fullOutput: 'row 1',
            realtimeSnippet: 'row 1',
            thinking: false,
            sessionStatus: 'ready',
            isSelectionListActive: false,
            isPagerActive: false,
            isUnclassifiedActive: false,
            isPromptWaiting: false,
            promptData: null,
            autoYes: { enabled: false, expiresAt: null, lastSuppression: null },
          }),
        );
      }
      if (u.includes('/auto-yes')) {
        return Promise.resolve(
          jsonResponse({
            instances: {
              claude: { enabled: false, expiresAt: null },
              'claude-b': { enabled: false, expiresAt: null },
            },
          }),
        );
      }
      if (u.includes('/messages')) return Promise.resolve(jsonResponse([]));
      if (u.includes('/tasks')) return Promise.resolve(jsonResponse({ tasks: [] }));
      if (u.includes('/verify/runs')) return Promise.resolve(jsonResponse({ runs: [] }));
      return Promise.resolve(
        jsonResponse({
          id: WORKTREE_ID,
          name: 'feature/4481',
          path: '/tmp/wt',
          repositoryPath: '/tmp/repo',
          repositoryName: 'CommandMate',
          selectedAgents: ['claude'],
          agentInstances: INSTANCES,
          sessionStatusByCli: {
            claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
          },
        }),
      );
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
  recorder.props = [];
  recorder.mounts = 0;
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'row 1',
      realtimeSnippet: 'row 1',
      isRunning: true,
      isThinking: false,
      sessionStatus: 'ready',
      isSelectionListActive: false,
      isPagerActive: false,
      isDismissablePanelActive: false,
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
    refresh: vi.fn(() => Promise.resolve()),
  });
  useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
  installFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
}

const lastProps = (): Recorded => recorder.props[recorder.props.length - 1];

describe('[#4481] the PC split hands its instance to AutoYesToggle, in place', () => {
  function split(cliToolId: CLIToolType, instanceId?: string): React.ReactElement {
    return (
      <TerminalSplitPaneContent
        worktreeId={WORKTREE_ID}
        splitIndex={0}
        cliToolId={cliToolId}
        {...(instanceId ? { instanceId } : {})}
        availableInstances={INSTANCES}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn(() => Promise.resolve()) }}
        history={{ showToast: vi.fn() }}
      />
    );
  }

  it('passes the pane\'s instanceId and worktreeId, and follows a switch without re-creating the toggle', async () => {
    const { rerender } = render(split('claude', 'claude'));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude', cliToolName: 'claude' });

    rerender(split('claude', 'claude-b'));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude-b', cliToolName: 'claude' });
    rerender(split('claude', 'claude'));
    await settle();
    expect(lastProps().instanceId).toBe('claude');
    expect(recorder.mounts).toBe(1);
  });

  it('control: without an instanceId the pane passes its agent id as the instance (as before)', async () => {
    render(split('codex'));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'codex', cliToolName: 'codex' });
  });
});

describe('[#4481] the phone composer hands the active instance to AutoYesToggle, in place', () => {
  beforeEach(() => {
    viewport.mobile = true;
  });

  it('passes the active tab\'s instanceId and worktreeId, and follows a tab switch without re-creating the toggle', async () => {
    render(<WorktreeDetailRefactored worktreeId={WORKTREE_ID} />);
    await settle();
    await screen.findByTestId('auto-yes-toggle-recorder');
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude', cliToolName: 'claude' });
    const mountsBefore = recorder.mounts;

    fireEvent.click(screen.getByRole('button', { name: /Claude Two/ }));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude-b', cliToolName: 'claude' });

    fireEvent.click(screen.getByRole('button', { name: /Claude One/ }));
    await settle();
    expect(lastProps().instanceId).toBe('claude');
    expect(recorder.mounts).toBe(mountsBefore);
  });
});
