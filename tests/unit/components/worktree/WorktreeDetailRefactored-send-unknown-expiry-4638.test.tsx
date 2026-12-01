/**
 * Issue #4638 S15 (design-4638-term-s15.md v2 §5-2 T9): the worktree page on PC, its split on the
 * [terminal] surface (the default; History closed). The session expires while a send is on its way or
 * just after its answer: the page is replaced by `SessionExpiredNotice` (the split and its optimistic layer
 * unmounted), and a later detail read that succeeds draws it again. The "did it arrive?" of that send is
 * kept outside the mount (the draft's value), so the split drawn again shows it and asks before the same
 * text is sent again — in both orders (the expiry before the answer, the answer before the expiry).
 *
 * The page is the real `WorktreeDetailRefactored` (its controller's detail poll: a 401 expires it, a 200
 * brings it back), with the real `MessageInput`, `useOptimisticPaneMessages` and `worktreeApi.sendMessage`;
 * `fetch` answers `/send` (held until the test lets it go) and the detail read. The clock is fake.
 *
 * Red before the fix: both rows (nothing is written for an unknown answer, so the split drawn again has
 * nothing to show or ask). Control (green before and after): a send answered S1 shows nothing after the
 * same expiry and its text is sent again at once.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ChatMessage } from '@/types/models';
import ja from '../../../../locales/ja/worktree.json';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/worktrees/wt-4638-expiry',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));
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
      dispatch: vi.fn(), openFile: vi.fn().mockReturnValue('opened'), closeTab: vi.fn(), activateTab: vi.fn(),
      onFileRenamed: vi.fn(), onFileDeleted: vi.fn(), moveToFront: vi.fn(),
    },
  ],
}));
vi.mock('@/components/error/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => <div data-testid="terminal-display" />,
}));
vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: ({ messages }: { messages: ChatMessage[] }) => <div data-testid="history-pane" data-message-count={String(messages.length)} />,
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));

const { useTerminalPanePollingMock, useSplitMessagesMock } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: useTerminalPanePollingMock,
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: useSplitMessagesMock,
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));

import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';

const WT = 'wt-4638-expiry';
const A = 'did this arrive';
const JA = ja.conversation.sendUnknown;
/** The detail poll's idle cadence (`useWorktreeDetailController`), and one more beat. */
const POLL_MS = 5000 + 500;

const worktree = {
  id: WT,
  name: 'feature/4638',
  path: '/tmp/wt',
  repositoryPath: '/tmp/repo',
  repositoryName: 'CommandMate',
  selectedAgents: ['claude'],
  agentInstances: [{ id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 }],
  sessionStatusByCli: { claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false } },
  sessionStatusByInstance: { claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false } },
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const u1 = () => json(500, { error: 'submit could not be confirmed', sendOutcome: 'unknown' });
const s1 = () => json(201, { id: `srv-${Math.random().toString(36).slice(2)}`, worktreeId: WT, role: 'user', content: A, timestamp: new Date().toISOString(), messageType: 'normal' });

type SendAnswer = () => Response | Promise<Response>;
let posts: Array<{ content: string; operationKey: string }> = [];
let queue: SendAnswer[] = [];
/** The detail read answers 401 (the session expired) while this is set. */
let expired = false;
let release: ((response: Promise<Response>) => void) | null = null;

/** The next `/send` is held until `settle` lets it go with `answer`. */
function holdNextSend(): void {
  queue.push(() => new Promise<Response>((resolve) => {
    release = resolve;
  }));
}
async function settle(answer: SendAnswer): Promise<void> {
  await act(async () => {
    release!(Promise.resolve().then(answer));
    await vi.advanceTimersByTimeAsync(50);
  });
}

function installFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === `/api/worktrees/${WT}/send` && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)) as { content: string; operationKey: string });
        return (queue.shift() ?? u1)();
      }
      if (url === '/api/worktrees') return json(200, { worktrees: [worktree], repositories: [] });
      if (url.includes('/current-output')) {
        return json(200, {
          isRunning: true, fullOutput: '', realtimeSnippet: '', thinking: false, sessionStatus: 'ready',
          isSelectionListActive: false, isPagerActive: false, isPromptWaiting: false, promptData: null,
        });
      }
      if (url.includes('/messages')) return json(200, []);
      if (url.includes('/auto-yes')) return json(200, { instances: {} });
      if (url.includes('/start-preview')) return json(200, { ok: true, show: false, attended: false });
      if (url === `/api/worktrees/${WT}`) return expired ? json(401, { error: 'Unauthorized', code: 'AUTH_REQUIRED' }) : json(200, worktree);
      return json(200, {});
    }),
  );
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const composer = () => within(screen.getByTestId('split-composer-0'));
const textarea = () => composer().getByTestId('message-input-textarea') as HTMLTextAreaElement;

async function send(text: string): Promise<void> {
  fireEvent.change(textarea(), { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(textarea(), { key: 'Enter' });
  });
  await advance(50);
}

async function renderPage(): Promise<void> {
  render(<WorktreeDetailRefactored worktreeId={WT} />);
  await advance(0);
  await advance(100);
  expect(screen.getByTestId('split-composer-0')).toBeInTheDocument();
}

/** The detail read answers 401: the page is the expired notice (the split unmounted). */
async function expire(): Promise<void> {
  expired = true;
  await advance(POLL_MS);
  expect(screen.getByTestId('worktree-detail-session-expired')).toBeInTheDocument();
  expect(screen.queryByTestId('split-composer-0')).toBeNull();
}

/** The detail read answers 200 again: the page (and its split) drawn again. */
async function recover(): Promise<void> {
  expired = false;
  await advance(POLL_MS);
  expect(screen.queryByTestId('worktree-detail-session-expired')).toBeNull();
  expect(screen.getByTestId('split-composer-0')).toBeInTheDocument();
  await advance(100);
}

/** Drawn again: the notice with the text; Enter of it asks (POST 0); ［送り直す］ is exactly one more, a new key. */
async function expectShownAndAsked(): Promise<void> {
  const shown = composer().queryByTestId('message-input-send-unknown');
  expect(shown, 'message-input-send-unknown').not.toBeNull();
  expect(shown).toHaveTextContent(JA.status);
  expect(shown).toHaveTextContent(A);
  await send(A);
  expect(composer().queryByTestId('message-input-resend-confirm'), 'message-input-resend-confirm').not.toBeNull();
  expect(posts).toHaveLength(1);
  queue.push(s1);
  await act(async () => {
    fireEvent.click(composer().getByTestId('message-input-resend-confirm-yes'));
  });
  await advance(200);
  expect(posts).toHaveLength(2);
  expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.localStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WT}`);
  posts = [];
  queue = [];
  expired = false;
  release = null;
  installFetch();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: '', realtimeSnippet: '', isRunning: true, isThinking: false, sessionStatus: 'ready',
      isSelectionListActive: false, isPagerActive: false, isUnclassifiedActive: false, composerText: '',
      attaching: false, autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(), setPromptAnswering: vi.fn(), clearPrompt: vi.fn(), refresh: vi.fn(),
  });
  useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

describe('[#4638 S15 T9] the PC page’s session expires around an unknown send: drawn again, the notice and the question', () => {
  it('the expiry before the answer (the split unmounted when the unknown answer comes) (m13)', async () => {
    await renderPage();
    holdNextSend();
    await send(A);
    expect(posts).toHaveLength(1);
    await expire();
    await settle(u1);
    await recover();
    await expectShownAndAsked();
  });

  it('the answer before the expiry (the notice was up, the split unmounted, drawn again)', async () => {
    await renderPage();
    holdNextSend();
    await send(A);
    expect(posts).toHaveLength(1);
    await settle(u1);
    expect(composer().queryByTestId('message-input-send-unknown'), 'the notice is up before the expiry').not.toBeNull();
    await expire();
    await recover();
    await expectShownAndAsked();
  });

  it('(control) a send answered S1, the same expiry: nothing shown, the same text is sent again at once', async () => {
    await renderPage();
    holdNextSend();
    await send(A);
    await expire();
    await settle(s1);
    await recover();
    expect(composer().queryByTestId('message-input-send-unknown')).toBeNull();
    queue.push(s1);
    await send(A);
    await advance(100);
    expect(posts).toHaveLength(2);
    expect(composer().queryByTestId('message-input-resend-confirm')).toBeNull();
  });
});
