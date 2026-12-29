/**
 * The two polls of the worktree screen keep what they show while the server
 * cannot ask tmux (Issue #5027).
 *
 * `/current-output` then answers 503 with a code of its own. Unlike the 409 for
 * another server's session, it says nothing about this one, so the output, the
 * status dot and the waiting question of the last read that worked stay up.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const realtime = vi.hoisted(() => ({
  status: 'connected' as const,
  connected: true,
  subscribe: () => {},
  unsubscribe: () => {},
  addListener: () => () => {},
}));
vi.mock('@/hooks/useRealtimeConnection', () => ({ useRealtime: () => realtime }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-5027-screen',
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
}));

vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => null,
}));

import { useTerminalPanePolling } from '@/hooks/useTerminalPanePolling';
import { useWorktreeDetailController } from '@/hooks/useWorktreeDetailController';

const WORKTREE_ID = 'wt-5027-screen';
const QUESTION = 'Do you want to proceed?';
const OUTPUT = `${QUESTION}\n❯ 1. Yes\n  2. No\n`;

/** A running session with a question and a numbered selection list on screen. */
const WAITING = {
  isRunning: true,
  isPromptWaiting: true,
  promptData: {
    type: 'multiple_choice',
    question: QUESTION,
    options: [
      { number: 1, label: 'Yes', isDefault: true },
      { number: 2, label: 'No', isDefault: false },
    ],
    status: 'pending',
  },
  isSelectionListActive: true,
  fullOutput: OUTPUT,
  sessionStatus: 'waiting',
};

const UNREADABLE = {
  status: 503,
  body: {
    error: 'tmux did not answer, so the state of this session is not known right now. The session was not stopped.',
    code: 'session_state_unreadable',
  },
};

/** What `/current-output` answers next: a status and a body. */
let next: { status: number; body: unknown } = { status: 200, body: WAITING };
/** How often it was answered with the 503. */
let unreadableAnswers = 0;

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  } as unknown as Response;
}

const originalFetch = global.fetch;

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  next = { status: 200, body: WAITING };
  unreadableAnswers = 0;
  global.fetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes('/current-output')) {
      if (next.status === 503) unreadableAnswers += 1;
      return respond(next.status, next.body);
    }
    if (url.includes('/messages')) return respond(200, []);
    return respond(200, {
      id: WORKTREE_ID,
      name: 'feature/5027',
      path: '/nonexistent-5027/wt',
      repositoryPath: '/nonexistent-5027/repo',
      repositoryName: 'CommandMate',
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('a screen that was read stays up while the next read is not answered (Issue #5027)', () => {
  it('[対照] the pane keeps its output, its status and its question', async () => {
    const { result, unmount } = renderHook(() =>
      useTerminalPanePolling({ worktreeId: WORKTREE_ID, cliToolId: 'claude' })
    );
    const shown = () => ({
      output: result.current.terminal.output,
      isRunning: result.current.terminal.isRunning,
      sessionStatus: result.current.terminal.sessionStatus,
      attaching: result.current.terminal.attaching,
      questionVisible: result.current.prompt.visible,
      question: result.current.prompt.data?.question ?? null,
    });
    await waitFor(() => expect(result.current.prompt.visible).toBe(true));

    next = UNREADABLE;
    await act(async () => {
      await result.current.refresh();
    });

    expect({ ...shown(), readThe503: unreadableAnswers > 0 }).toStrictEqual({
      output: OUTPUT,
      isRunning: true,
      sessionStatus: 'waiting',
      attaching: false,
      questionVisible: true,
      question: QUESTION,
      readThe503: true,
    });
    unmount();
  });

  it('[対照] the worktree screen keeps its question and its selection list', async () => {
    const { result, unmount } = renderHook(() => useWorktreeDetailController({ worktreeId: WORKTREE_ID }));
    await waitFor(() => {
      expect(result.current.state.prompt.visible).toBe(true);
      expect(result.current.isSelectionListActive).toBe(true);
    });
    const readingBefore = result.current.selectionListReading;

    next = UNREADABLE;
    await act(async () => {
      await result.current.fetchCurrentOutput();
    });

    expect({
      questionVisible: result.current.state.prompt.visible,
      question: result.current.state.prompt.data?.question ?? null,
      selectionList: result.current.isSelectionListActive,
      sameReading: result.current.selectionListReading === readingBefore,
      readThe503: unreadableAnswers > 0,
    }).toStrictEqual({
      questionVisible: true,
      question: QUESTION,
      selectionList: true,
      sameReading: true,
      readThe503: true,
    });
    unmount();
  });
});
