/**
 * Issue #4398 (c), rca-4398c §4-3: the panes hand the row's retry and discard down to what draws it —
 * the phone's `MobileTerminalTab` and the PC split's `TerminalSplitPaneContent` (chat surface) pass
 * `retryPending` and `handleDiscardPending` to the transcript, so a parked message whose automatic
 * resend the page refused can be retried or discarded from the real panes.
 *
 * Drawn as the app draws it: the real pane, its `useOptimisticPaneMessages`, `worktreeApi.sendMessage`
 * and the page's registration (`HandoffPageOwnerContext` with a real `registerHandoffPage`); the 401
 * that expires it is reported to the real registry, so the refusal is the real gate's (`beforeFetch`).
 * The transcript is a stand-in that draws each row's send state and calls the props it was handed
 * (`onRetryPending(id)` / `onDiscardPending(id)`) — the bubbles' own buttons are
 * `useOptimisticPaneMessages-held-retry-4398c`. What is seen: the row's state, the `/send` POSTs, the
 * text handed back to the composer.
 *
 * Negative control: an ordinary parked row (no refusal) is resent once on recovery and is not held.
 *
 * @vitest-environment jsdom
 */
import React, { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatMessage } from '@/types/models';
import type { AgentInstance } from '@/lib/cli-tools/types';
import type { ConnectivityState } from '@/hooks/useConnectivity';
import { getSplitSurfaceModeStorageKey } from '@/config/surface-mode-config';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import { WorktreeChatSendProvider, useChatOptimisticSend } from '@/contexts/WorktreeChatSendContext';
import { DEFAULT_RESEND_GRACE_MS } from '@/hooks/usePendingMessages';
import { HandoffPageOwnerContext } from '@/hooks/useHandoffPageOwner';
import { __resetApiReachabilityReporting } from '@/lib/api-client';
import {
  beginHandoffPageRequest,
  handoffRegistrySnapshot,
  registerHandoffPage,
  reportHandoffPageAuthenticated,
  reportHandoffPageResponse,
  resetHandoffRegistryForTests,
  type HandoffPageRegistration,
} from '@/lib/handoff/page-registration';

beforeAll(() => installRadixJsdomPolyfills());

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/worktrees/wt-4398c',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));

/** The connection verdict, reactive (as in `TerminalSplitPaneContent-send-unknown-4638`). */
const connectivity = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    state: null as unknown as ConnectivityState,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: ConnectivityState) {
      this.state = next;
      listeners.forEach((listener) => listener());
    },
  };
});
vi.mock('@/hooks/useConnectivity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useConnectivity')>();
  const { useSyncExternalStore } = await import('react');
  return {
    ...actual,
    useConnectivity: () =>
      useSyncExternalStore(
        (listener: () => void) => connectivity.subscribe(listener),
        () => connectivity.state,
        () => connectivity.state,
      ),
  };
});
vi.mock('@/hooks/useSplitMessages', () => ({
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
  useSplitMessages: () => ({ messages: [] as ChatMessage[], isLoading: false, refresh: () => Promise.resolve() }),
}));
vi.mock('@/lib/handoff/screen-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/screen-client')>();
  return { ...actual, fetchStartPreview: vi.fn(async () => ({ ok: true, show: false, attended: false })) };
});
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false, error: null,
    filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => <div data-testid="terminal-display" />,
}));

/** The transcript: each row's send state, and the row's retry / discard as the pane handed them down. */
vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: ({
    messages,
    onRetryPending,
    onDiscardPending,
  }: {
    messages: ChatMessage[];
    onRetryPending?: (id: string) => void;
    onDiscardPending?: (id: string) => void;
  }) => (
    <div data-testid="chat-transcript">
      {messages.map((m) => (
        <div key={m.id} data-testid="row" data-id={m.id} data-optimistic={m.optimisticState ?? ''}>
          {m.content}
          {onRetryPending && <button type="button" data-testid="row-retry" onClick={() => onRetryPending(m.id)} />}
          {onDiscardPending && <button type="button" data-testid="row-discard" onClick={() => onDiscardPending(m.id)} />}
        </div>
      ))}
      <div data-testid="chat-transcript-scroll-container" />
    </div>
  ),
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));

const useTerminalPanePollingMock = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: (...args: unknown[]) => useTerminalPanePollingMock(...args),
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));

import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { MobileTerminalTab } from '@/components/worktree/MobileTerminalTab';

const WT = 'wt-4398c';
const TEXT = 'in the tunnel';
const INSTANCES: AgentInstance[] = [{ id: 'claude', cliTool: 'claude', alias: 'claude', order: 0 }];

function setConnectivity(reachable: boolean): void {
  act(() => {
    connectivity.set({
      status: reachable ? 'online' : 'offline',
      isOnline: reachable,
      isReconnecting: false,
      isOffline: !reachable,
      shouldSurface: !reachable,
      signals: { browserOnline: reachable, realtimeStatus: reachable ? 'connected' : 'disconnected', serverReachable: reachable ? true : null },
      lastReachableAt: reachable ? 1 : null,
      recheck: vi.fn(),
    } as ConnectivityState);
  });
}
let onLine: ReturnType<typeof vi.spyOn>;
function goOffline(): void {
  onLine.mockReturnValue(false);
  setConnectivity(false);
}
function goOnline(): void {
  onLine.mockReturnValue(true);
  setConnectivity(true);
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let sends: Array<{ method?: string; body: { content: string } }>;

let page: HandoffPageRegistration;
function expire(): void {
  act(() => {
    reportHandoffPageResponse(beginHandoffPageRequest(page), { status: 401 });
  });
  expect(handoffRegistrySnapshot().authExpired).toBe(true);
}
function recover(): void {
  act(() => {
    reportHandoffPageAuthenticated(beginHandoffPageRequest(page));
  });
  expect(handoffRegistrySnapshot().authExpired).toBe(false);
}

const flush = (ms = DEFAULT_RESEND_GRACE_MS + 150) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WT}`);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  resetHandoffRegistryForTests();
  __resetApiReachabilityReporting();
  page = registerHandoffPage(WT);
  sends = [];
  onLine = vi.spyOn(window.navigator, 'onLine', 'get');
  onLine.mockReturnValue(true);
  setConnectivity(true);
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (/^\/api\/worktrees\/[^/]+\/send$/.test(url)) {
      const body = JSON.parse(String(init?.body)) as { content: string };
      sends.push({ method: init?.method, body });
      return json(201, { id: 'srv-1', worktreeId: WT, role: 'user', content: body.content, timestamp: new Date().toISOString(), messageType: 'normal' });
    }
    return json(200, {});
  }) as unknown as typeof fetch;
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'output', realtimeSnippet: 'output', isRunning: true, isThinking: false,
      sessionStatus: 'waiting', isSelectionListActive: false, isPagerActive: false,
      isUnclassifiedActive: false, composerText: '', attaching: false, autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(), setPromptAnswering: vi.fn(), clearPrompt: vi.fn(), refresh: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetHandoffRegistryForTests();
  window.history.replaceState({}, '', '/');
});

const theRow = () => screen.getByTestId('row');

/** The one row is held as not sent: drawn as unsent, with the retry and the discard the pane handed down. */
function expectHeldRow(): void {
  expect(screen.getAllByTestId('row')).toHaveLength(1);
  expect(theRow()).toHaveAttribute('data-optimistic', 'error');
  expect(within(theRow()).getByTestId('row-retry')).toBeInTheDocument();
  expect(within(theRow()).getByTestId('row-discard')).toBeInTheDocument();
}

/** Parked in the tunnel, the page's registration expires, the network comes back: the resend is refused. */
async function parkThenRefuse(): Promise<void> {
  await waitFor(() => expect(screen.getAllByTestId('row')).toHaveLength(1));
  expect(theRow()).toHaveAttribute('data-optimistic', 'sending');
  expect(sends).toHaveLength(0);
  expire();
  goOnline();
  await flush();
  await flush();
  expectHeldRow();
  expect(sends).toHaveLength(0);
}

// ---------------------------------------------------------------------------
// The phone
// ---------------------------------------------------------------------------

function PhoneComposer() {
  const optimisticSend = useChatOptimisticSend({ cliToolId: 'claude' });
  return <button type="button" data-testid="composer-send" onClick={() => optimisticSend?.(TEXT, { cliToolId: 'claude' })} />;
}

async function renderPhone(onInsert: (text: string) => void): Promise<void> {
  render(
    <HandoffPageOwnerContext.Provider value={{ current: page }}>
      <WorktreeChatSendProvider onInsertToComposer={onInsert}>
        <MobileTerminalTab worktreeId={WT} cliToolId="claude" />
        <PhoneComposer />
      </WorktreeChatSendProvider>
    </HandoffPageOwnerContext.Provider>,
  );
  fireEvent.click(screen.getByTestId('mobile-surface-mode-chat'));
  await waitFor(() => expect(screen.getByTestId('mobile-chat-surface')).toBeInTheDocument());
  goOffline();
  act(() => {
    screen.getByTestId('composer-send').click();
  });
}

describe('[#4398 c] (5) the phone (MobileTerminalTab) hands retryPending / handleDiscardPending down', () => {
  it('a refused automatic resend: retry is refused again while expired, sends once after the recovery', async () => {
    await renderPhone(vi.fn());
    await parkThenRefuse();
    const id = theRow().getAttribute('data-id');
    fireEvent.click(within(theRow()).getByTestId('row-retry'));
    await flush(30);
    expectHeldRow();
    expect(theRow()).toHaveAttribute('data-id', id);
    expect(sends).toHaveLength(0);
    recover();
    fireEvent.click(within(theRow()).getByTestId('row-retry'));
    await flush(30);
    expect(sends).toEqual([{ method: 'POST', body: expect.objectContaining({ content: TEXT, cliToolId: 'claude' }) }]);
    expect(theRow()).toHaveAttribute('data-id', id);
    expect(theRow()).toHaveAttribute('data-optimistic', 'sending');
  });

  it('a refused automatic resend: discard drops the row and hands its text to the composer', async () => {
    const onInsert = vi.fn();
    await renderPhone(onInsert);
    await parkThenRefuse();
    fireEvent.click(within(theRow()).getByTestId('row-discard'));
    await flush(30);
    expect(screen.queryAllByTestId('row')).toHaveLength(0);
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onInsert).toHaveBeenCalledWith(TEXT);
    expect(sends).toHaveLength(0);
  });

  it('(negative control) an ordinary parked row is resent once on recovery and is not held', async () => {
    await renderPhone(vi.fn());
    await waitFor(() => expect(screen.getAllByTestId('row')).toHaveLength(1));
    goOnline();
    await flush();
    await flush();
    expect(sends).toHaveLength(1);
    expect(theRow()).toHaveAttribute('data-optimistic', 'sending');
  });
});

// ---------------------------------------------------------------------------
// The PC split (chat surface)
// ---------------------------------------------------------------------------

function Pane() {
  const [insert, setInsert] = useState<string | null>(null);
  return (
    <HandoffPageOwnerContext.Provider value={{ current: page }}>
      <TerminalSplitPaneContent
        worktreeId={WT}
        splitIndex={0}
        cliToolId="claude"
        availableInstances={INSTANCES}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
        pendingInsertText={insert}
        onInsertConsumed={() => setInsert(null)}
        history={{ onInsertToMessage: setInsert }}
      />
    </HandoffPageOwnerContext.Provider>
  );
}

const textarea = () => within(screen.getByTestId('split-composer-0')).getByTestId('message-input-textarea') as HTMLTextAreaElement;

async function renderPc(): Promise<void> {
  window.localStorage.setItem(getSplitSurfaceModeStorageKey(WT, 0), 'chat');
  render(<Pane />);
  await screen.findByTestId('split-composer-0');
  await flush(20);
  goOffline();
  fireEvent.change(textarea(), { target: { value: TEXT } });
  await act(async () => {
    fireEvent.keyDown(textarea(), { key: 'Enter' });
  });
  await flush(20);
}

describe('[#4398 c] (5) the PC split (TerminalSplitPaneContent) hands retryPending / handleDiscardPending down', () => {
  it('a refused automatic resend: retry is refused again while expired, sends once after the recovery', async () => {
    await renderPc();
    await parkThenRefuse();
    fireEvent.click(within(theRow()).getByTestId('row-retry'));
    await flush(30);
    expectHeldRow();
    expect(sends).toHaveLength(0);
    recover();
    fireEvent.click(within(theRow()).getByTestId('row-retry'));
    await flush(30);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ method: 'POST', body: { content: TEXT } });
    expect(theRow()).toHaveAttribute('data-optimistic', 'sending');
  });

  it('a refused automatic resend: discard drops the row and puts its text back in the composer', async () => {
    await renderPc();
    await parkThenRefuse();
    expect(textarea().value).toBe('');
    fireEvent.click(within(theRow()).getByTestId('row-discard'));
    await flush(30);
    expect(screen.queryAllByTestId('row')).toHaveLength(0);
    await waitFor(() => expect(textarea().value).toBe(TEXT));
    expect(sends).toHaveLength(0);
  });
});
