/**
 * Issue #4398 (c), rca-4398c §4-3: the panes hand the row's retry and discard down to the bubble — the
 * phone's `MobileTerminalTab` and the PC split's `TerminalSplitPaneContent` (chat surface) pass
 * `retryPending` and `handleDiscardPending` through the real `ChatSurface` → `ChatTranscript`
 * (`onRetryPending` / `onDiscardPending`) → `ChatMessageBubble`, so a parked message whose automatic
 * resend the page refused can be retried or discarded from the real panes.
 *
 * Drawn as the app draws it: the real pane, its `useOptimisticPaneMessages`, the real transcript and
 * bubble, `worktreeApi.sendMessage` and the page's registration (`HandoffPageOwnerContext` with a real
 * `registerHandoffPage`); the 401 that expires it is reported to the real registry, so the refusal is
 * the real gate's (`beforeFetch`). The gate is counted (each operation it was asked about, and its
 * verdict), never decided here. What is seen: the bubble's buttons, the `/send` POSTs (count, method,
 * body), the gate's verdicts, and the text handed back to the composer.
 *
 * Negative controls: an ordinary parked row (no refusal) shows no retry / discard on either pane and
 * is resent once on recovery.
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

/** The page's real gate, counted (its verdict is the real one). */
const gate = vi.hoisted(() => ({ operations: [] as Array<'refused' | 'allowed'> }));
vi.mock('@/lib/handoff/page-registration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/page-registration')>();
  return {
    ...actual,
    assertHandoffPageRequestMayLeave: (...args: Parameters<typeof actual.assertHandoffPageRequestMayLeave>) => {
      const counted = args[0].kind === 'operation';
      try {
        actual.assertHandoffPageRequestMayLeave(...args);
      } catch (error) {
        if (counted) gate.operations.push('refused');
        throw error;
      }
      if (counted) gate.operations.push('allowed');
    },
  };
});
/** The real send, optionally held before it reaches the gate (`delay.hold`). No refusal is made here. */
const delay = vi.hoisted(() => ({ hold: null as null | Promise<void> }));
vi.mock('@/lib/handoff/page-owner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/page-owner')>();
  return {
    ...actual,
    sendMessageForHandoffPage: async (...args: Parameters<typeof actual.sendMessageForHandoffPage>) => {
      if (delay.hold) await delay.hold;
      return actual.sendMessageForHandoffPage(...args);
    },
  };
});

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
  gate.operations = [];
  delay.hold = null;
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

/** The row's text on screen (not the composer's own value). */
const rowTexts = () => screen.queryAllByText(TEXT, { ignore: 'textarea, script, style' });
const retryButtons = () => screen.queryAllByTestId('chat-pending-retry');
const discardButtons = () => screen.queryAllByTestId('chat-pending-discard');

/** The one row is held as not sent: its bubble offers the retry and the discard the pane handed down. */
function expectHeldRow(): void {
  expect(retryButtons()).toHaveLength(1);
  expect(discardButtons()).toHaveLength(1);
}
function expectNoRowButtons(): void {
  expect(retryButtons()).toHaveLength(0);
  expect(discardButtons()).toHaveLength(0);
}

/** Hold the next send before it reaches the gate; answers the release. */
function holdNextSend(): () => Promise<void> {
  let release!: () => void;
  delay.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    delay.hold = null;
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  };
}

/** Parked in the tunnel (no buttons), the page's registration expires, the network comes back: refused. */
async function parkThenRefuse(): Promise<void> {
  await waitFor(() => expect(rowTexts().length).toBeGreaterThan(0));
  expectNoRowButtons();
  expect(sends).toHaveLength(0);
  expect(gate.operations).toEqual([]);
  expire();
  goOnline();
  await flush();
  await flush();
  expect(gate.operations).toEqual(['refused']);
  expectHeldRow();
  expect(sends).toHaveLength(0);
}

// ---------------------------------------------------------------------------
// The panes
// ---------------------------------------------------------------------------

function PhoneComposer() {
  const optimisticSend = useChatOptimisticSend({ cliToolId: 'claude' });
  return <button type="button" data-testid="composer-send" onClick={() => optimisticSend?.(TEXT, { cliToolId: 'claude' })} />;
}

/** The phone: sent in the tunnel from the docked composer; `inserted` is what goes back to it. */
async function renderPhone(inserted: string[]): Promise<void> {
  render(
    <HandoffPageOwnerContext.Provider value={{ current: page }}>
      <WorktreeChatSendProvider onInsertToComposer={(text: string) => inserted.push(text)}>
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

function Pane({ inserted }: { inserted: string[] }) {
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
        history={{
          onInsertToMessage: (text: string) => {
            inserted.push(text);
            setInsert(text);
          },
        }}
      />
    </HandoffPageOwnerContext.Provider>
  );
}

const textarea = () => within(screen.getByTestId('split-composer-0')).getByTestId('message-input-textarea') as HTMLTextAreaElement;

/** The PC split on its chat surface: sent in the tunnel from its composer; `inserted` is what goes back to it. */
async function renderPc(inserted: string[]): Promise<void> {
  window.localStorage.setItem(getSplitSurfaceModeStorageKey(WT, 0), 'chat');
  render(<Pane inserted={inserted} />);
  await screen.findByTestId('split-composer-0');
  await flush(20);
  goOffline();
  fireEvent.change(textarea(), { target: { value: TEXT } });
  await act(async () => {
    fireEvent.keyDown(textarea(), { key: 'Enter' });
  });
  await flush(20);
  expect(textarea().value).toBe('');
}

const PANES = { phone: renderPhone, pc: renderPc } as const;
type PaneName = keyof typeof PANES;

describe('[#4398 c] (5) the panes hand retryPending / handleDiscardPending down through the real ChatTranscript', () => {
  it.each(['phone', 'pc'] as PaneName[])('%s: retry while expired is one more request at the gate, refused (sending → unsent); after the recovery it sends once', async (name) => {
    const inserted: string[] = [];
    await PANES[name](inserted);
    await parkThenRefuse();
    const release = holdNextSend();
    fireEvent.click(retryButtons()[0]);
    await flush(30);
    // The retry took: the row is a new attempt on its way (no buttons), not yet at the gate.
    expectNoRowButtons();
    expect(gate.operations).toEqual(['refused']);
    await release();
    expect(gate.operations).toEqual(['refused', 'refused']);
    expectHeldRow();
    expect(sends).toHaveLength(0);
    recover();
    fireEvent.click(retryButtons()[0]);
    await flush(30);
    expect(gate.operations).toEqual(['refused', 'refused', 'allowed']);
    expect(sends).toEqual([{ method: 'POST', body: expect.objectContaining({ content: TEXT, cliToolId: 'claude' }) }]);
    expectNoRowButtons();
    expect(rowTexts().length).toBeGreaterThan(0);
    expect(inserted).toEqual([]);
    await flush();
    expect(sends).toHaveLength(1);
  });

  it.each(['phone', 'pc'] as PaneName[])('%s: discard drops the row and hands its text back to the composer, nothing sent', async (name) => {
    const inserted: string[] = [];
    await PANES[name](inserted);
    await parkThenRefuse();
    fireEvent.click(discardButtons()[0]);
    await flush(30);
    expectNoRowButtons();
    expect(rowTexts()).toHaveLength(0);
    expect(inserted).toEqual([TEXT]);
    if (name === 'pc') await waitFor(() => expect(textarea().value).toBe(TEXT));
    expect(gate.operations).toEqual(['refused']);
    expect(sends).toHaveLength(0);
  });

  it.each(['phone', 'pc'] as PaneName[])('(negative control) %s: an ordinary parked row shows no retry / discard and is resent once on recovery', async (name) => {
    const inserted: string[] = [];
    await PANES[name](inserted);
    await waitFor(() => expect(rowTexts().length).toBeGreaterThan(0));
    expectNoRowButtons();
    expect(sends).toHaveLength(0);
    goOnline();
    await flush();
    await flush();
    expect(gate.operations).toEqual(['allowed']);
    expect(sends).toEqual([{ method: 'POST', body: expect.objectContaining({ content: TEXT, cliToolId: 'claude' }) }]);
    expectNoRowButtons();
    expect(rowTexts().length).toBeGreaterThan(0);
    expect(inserted).toEqual([]);
  });
});
