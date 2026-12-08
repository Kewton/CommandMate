/**
 * Issue #4398 (c): a parked message whose automatic resend the page refused can be retried or
 * discarded by the person — seen through the production wiring, not the hook alone (the gaps 1–5 of
 * rca-4398c §4 that `usePendingMessages-held-retry-4345-1c2` does not cover).
 *
 * - The wiring is the app's: `useOptimisticPaneMessages` (so `isNotSent: isHandoffPageOperationRefused`,
 *   `isOutcomeUnknown: isSendOutcomeUnknown`, `holdInFlightOnTimeout: true` are the production values),
 *   the send `sendMessageForHandoffPage` → `worktreeApi.sendMessage` → `fetchApi`'s `beforeFetch`.
 * - The first failure is the one that parks in production: the device is offline, `api-client` refuses
 *   before any request (`ApiError` `kind: 'offline'`).
 * - The refusal is the real gate's: the page's registration (`page-registration`) took a 401, so
 *   `beforeFetch` throws `HandoffPageOperationRefusedError` — nothing in this file rejects with it.
 * - What is seen is the whole of it: the row (`optimisticState`, `heldNotSent`, `queued`, `status`),
 *   the `/send` POSTs `fetch` saw (count, method, body), and both surfaces drawn off the hook's own
 *   `messages` (the phone's `ChatMessageBubble`, the PC's `ConversationPairCard`): which buttons are
 *   there, and what pressing them does to the row.
 *
 * Positive controls (red under the mutations listed in the commit body): every `it` but the
 * `(negative control)` ones. Negative controls: an ordinary parked row (no refusal) shows no buttons and
 * is resent on recovery; a failure that is not the gate's refusal (500 `sendOutcome: 'unknown'`) is
 * `unknown`, not held.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ConnectivityState } from '@/hooks/useConnectivity';
import type { ChatMessage } from '@/types/models';
import type { ConversationPair } from '@/types/conversation';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});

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

/**
 * The real send, optionally held before it is called (`delay.hold`): the gate still decides when the
 * send runs — only later. No refusal is made here.
 */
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

/**
 * The page's real gate, counted: each call of `assertHandoffPageRequestMayLeave` for an operation (a
 * `/send`) and whether it refused. The verdict is the real one; nothing is decided here.
 */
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

import { useOptimisticPaneMessages, useDiscardPending } from '@/hooks/useOptimisticPaneMessages';
import { DEFAULT_PENDING_TIMEOUT_MS, DEFAULT_RESEND_GRACE_MS, type UsePendingMessagesResult } from '@/hooks/usePendingMessages';
import { HandoffPageOwnerContext } from '@/hooks/useHandoffPageOwner';
import { ConversationPairCard } from '@/components/worktree/ConversationPairCard';
import { ChatMessageBubble } from '@/components/worktree/ChatMessageBubble';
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

const WT = 'wt-4398c';
const TEXT = 'in the tunnel';

// ---------------------------------------------------------------------------
// The connection and the server
// ---------------------------------------------------------------------------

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
/** The device says it is offline: `api-client` refuses before any request (`kind: 'offline'`). */
function goOffline(): void {
  onLine.mockReturnValue(false);
  setConnectivity(false);
}
function goOnline(): void {
  onLine.mockReturnValue(true);
  setConnectivity(true);
}

interface SendCall {
  url: string;
  init: RequestInit;
}
let sends: SendCall[];
type Answer = () => Response | Promise<Response>;
let answers: Answer[];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const accepted: Answer = () =>
  json(201, { id: 'srv-1', worktreeId: WT, role: 'user', content: TEXT, timestamp: new Date().toISOString(), messageType: 'normal' });
const unknownAnswer: Answer = () => json(500, { error: 'submit could not be confirmed', sendOutcome: 'unknown' });

let page: HandoffPageRegistration;
/** The page took a 401 (the registry's expiry): the gate refuses what starts something new. */
function expire(): void {
  act(() => {
    reportHandoffPageResponse(beginHandoffPageRequest(page), { status: 401 });
  });
  expect(handoffRegistrySnapshot().authExpired).toBe(true);
}
/** The page's detail read succeeded (the one recovery). */
function recover(): void {
  act(() => {
    reportHandoffPageAuthenticated(beginHandoffPageRequest(page));
  });
  expect(handoffRegistrySnapshot().authExpired).toBe(false);
}

beforeEach(() => {
  resetHandoffRegistryForTests();
  __resetApiReachabilityReporting();
  page = registerHandoffPage(WT);
  sends = [];
  answers = [];
  delay.hold = null;
  gate.operations = [];
  onLine = vi.spyOn(window.navigator, 'onLine', 'get');
  onLine.mockReturnValue(true);
  setConnectivity(true);
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/send')) {
      sends.push({ url, init: init ?? {} });
      return (answers.shift() ?? accepted)();
    }
    return json(200, {});
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetHandoffRegistryForTests();
});

// ---------------------------------------------------------------------------
// The surface: the hook as the panes wire it, drawn on both surfaces
// ---------------------------------------------------------------------------

let hook: UsePendingMessagesResult;
/** The one row, `heldNotSent` read as false when absent (a new row has none; a retry writes false). */
const row = () => ({ heldNotSent: false, ...hook.pending[0] });
const retried: string[] = [];
const discarded: string[] = [];
const insertToComposer = vi.fn();

function pairOf(message: ChatMessage): ConversationPair {
  return { id: `pair-${message.id}`, userMessage: message, assistantMessages: [], status: 'pending' };
}

/** As `TerminalSplitPaneContent` / `MobileTerminalTab` wire it: `retry`, and `discard` through `useDiscardPending`. */
function Surface() {
  const result = useOptimisticPaneMessages({ worktreeId: WT, serverMessages: [], onSent: () => undefined });
  hook = result;
  const handleDiscard = useDiscardPending(result.discard, insertToComposer);
  const onRetry = (id: string) => {
    retried.push(id);
    result.retry(id);
  };
  const onDiscard = (id: string) => {
    discarded.push(id);
    handleDiscard(id);
  };
  return (
    <>
      {result.messages.map((m) => (
        <div key={m.id}>
          <div data-testid="phone">
            <ChatMessageBubble message={m} showHeader onFilePathClick={vi.fn()} onRetryPending={onRetry} onDiscardPending={onDiscard} />
          </div>
          <div data-testid="pc">
            <ConversationPairCard pair={pairOf(m)} onFilePathClick={vi.fn()} onRetryPending={onRetry} onDiscardPending={onDiscard} />
          </div>
        </div>
      ))}
    </>
  );
}

function renderSurface() {
  retried.length = 0;
  discarded.length = 0;
  insertToComposer.mockReset();
  return render(
    <HandoffPageOwnerContext.Provider value={{ current: page }}>
      <Surface />
    </HandoffPageOwnerContext.Provider>,
  );
}

const flush = (ms = DEFAULT_RESEND_GRACE_MS + 150) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const phone = () => within(screen.getByTestId('phone'));
const pc = () => within(screen.getByTestId('pc'));
type Side = 'phone' | 'pc';
const SURFACES: Record<Side, { scope: () => ReturnType<typeof within>; retry: string; discard: string }> = {
  phone: { scope: phone, retry: 'chat-pending-retry', discard: 'chat-pending-discard' },
  pc: { scope: pc, retry: 'pending-retry', discard: 'pending-discard' },
};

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

/** Both surfaces offer retry and discard for the one row. */
function expectButtons(): void {
  expect(phone().getByTestId('chat-pending-retry')).toBeInTheDocument();
  expect(phone().getByTestId('chat-pending-discard')).toBeInTheDocument();
  expect(pc().getByTestId('pending-retry')).toBeInTheDocument();
  expect(pc().getByTestId('pending-discard')).toBeInTheDocument();
}
function expectNoButtons(): void {
  expect(phone().queryByTestId('chat-pending-retry')).toBeNull();
  expect(phone().queryByTestId('chat-pending-discard')).toBeNull();
  expect(pc().queryByTestId('pending-retry')).toBeNull();
  expect(pc().queryByTestId('pending-discard')).toBeNull();
}

/** The one row is held as not sent: drawn as unsent, nothing resends it, not counted as sent. */
function expectHeld(): void {
  expect(hook.pending).toHaveLength(1);
  const row = hook.pending[0];
  expect(row).toMatchObject({ status: 'sending', queued: true, heldNotSent: true, autoResendAttempted: false });
  expect(hook.messages).toHaveLength(1);
  expect(hook.messages[0].id).toBe(row.tempId);
  expect(hook.messages[0].optimisticState).toBe('error');
  expect(hook.messages[0].optimisticAwaitingResponse).toBeUndefined();
  expectButtons();
}

function expectOnePost(call: SendCall | undefined): void {
  expect(call?.url).toBe(`/api/worktrees/${WT}/send`);
  expect(call?.init.method).toBe('POST');
  expect(JSON.parse(String(call?.init.body))).toMatchObject({ content: TEXT, cliToolId: 'claude' });
}

/** Sent in the tunnel (offline: parked), the page's registration expires, the network comes back. */
async function heldRow(): Promise<void> {
  renderSurface();
  goOffline();
  act(() => hook.sendOptimistic(TEXT, { cliToolId: 'claude' }));
  await flush(30);
  // Parked (the first failure is `kind: 'offline'`): still sending, no buttons, nothing on the wire.
  expect(row()).toMatchObject({ status: 'sending', queued: true, heldNotSent: false });
  expect(hook.messages[0].optimisticState).toBe('sending');
  expectNoButtons();
  expect(sends).toHaveLength(0);
  expire();
  goOnline();
  await flush();
  await flush();
}

describe('[#4398 c] the production wiring: a refused automatic resend is held, and both surfaces offer retry / discard', () => {
  it('(1)(2) parked by kind:offline, the automatic resend refused by the real gate: held as unsent, nothing on the wire', async () => {
    await heldRow();
    // The automatic resend reached the real gate once and was refused there.
    expect(gate.operations).toEqual(['refused']);
    expectHeld();
    expect(sends).toHaveLength(0);
    // Nothing resends it on its own (no loop while the session is expired, nor after the recovery).
    await flush();
    recover();
    await flush();
    expectHeld();
    expect(gate.operations).toEqual(['refused']);
    expect(sends).toHaveLength(0);
  });

  it('(3)(4) retried while still expired: the retry is a second request at the gate, refused, and the row goes sending → unsent (phone, then PC)', async () => {
    await heldRow();
    expect(gate.operations).toEqual(['refused']);
    const id = hook.messages[0].id;
    const heldAt = hook.pending[0].timestamp;
    let expectedGate: Array<'refused' | 'allowed'> = ['refused'];
    for (const side of ['phone', 'pc'] as const) {
      const release = holdNextSend();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
      });
      fireEvent.click(SURFACES[side].scope().getByTestId(SURFACES[side].retry));
      await flush(30);
      // The retry took: the row is a new attempt (sending, not held, a new time), no buttons while it goes.
      expect(row()).toMatchObject({ tempId: id, status: 'sending', heldNotSent: false, queued: false, autoResendAttempted: false });
      expect(hook.pending[0].timestamp.getTime()).toBeGreaterThan(heldAt.getTime());
      expect(hook.messages[0].optimisticState).toBe('sending');
      expectNoButtons();
      expect(gate.operations).toEqual(expectedGate);
      await release();
      // It reached the gate as one more request, was refused, and the row is back as it was.
      expectedGate = [...expectedGate, 'refused'];
      expect(gate.operations).toEqual(expectedGate);
      expectHeld();
      expect(hook.pending[0].timestamp).toEqual(heldAt);
      expect(sends).toHaveLength(0);
    }
    expect(retried).toEqual([id, id]);
  });

  it.each(['phone', 'pc'] as const)('(4) %s: retry after the recovery sends it once (the buttons go), the row waits for its echo', async (side) => {
    await heldRow();
    recover();
    const id = hook.messages[0].id;
    fireEvent.click(SURFACES[side].scope().getByTestId(SURFACES[side].retry));
    await flush(30);
    expect(retried).toEqual([id]);
    expect(discarded).toEqual([]);
    expect(gate.operations).toEqual(['refused', 'allowed']);
    expect(sends).toHaveLength(1);
    expectOnePost(sends[0]);
    expect(row()).toMatchObject({ tempId: id, status: 'sending', heldNotSent: false, queued: false, accepted: true });
    expect(hook.messages).toHaveLength(1);
    expect(hook.messages[0].optimisticState).toBe('sending');
    expectNoButtons();
    expect(insertToComposer).not.toHaveBeenCalled();
    await flush();
    expect(sends).toHaveLength(1);
  });

  it.each(['phone', 'pc'] as const)('(4) %s: discard drops the row, its text back to the composer, nothing sent', async (side) => {
    await heldRow();
    const id = hook.messages[0].id;
    fireEvent.click(SURFACES[side].scope().getByTestId(SURFACES[side].discard));
    await flush(30);
    expect(discarded).toEqual([id]);
    expect(retried).toEqual([]);
    expect(hook.pending).toEqual([]);
    expect(hook.messages).toEqual([]);
    expect(insertToComposer).toHaveBeenCalledTimes(1);
    expect(insertToComposer).toHaveBeenCalledWith(TEXT);
    expect(screen.queryByTestId('phone')).toBeNull();
    expect(screen.queryByTestId('pc')).toBeNull();
    expect(gate.operations).toEqual(['refused']);
    expect(sends).toHaveLength(0);
  });

  it('(3) the refusal comes after the clock ran out in flight: the row is still held as unsent with its buttons', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const tick = (ms: number) => act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    renderSurface();
    goOffline();
    act(() => hook.sendOptimistic(TEXT, { cliToolId: 'claude' }));
    await tick(30);
    expect(row()).toMatchObject({ queued: true, heldNotSent: false });
    // The automatic resend leaves, but its send is held before the gate is reached.
    let release!: () => void;
    delay.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    goOnline();
    await tick(DEFAULT_RESEND_GRACE_MS + 50);
    expect(row()).toMatchObject({ queued: false, autoResendAttempted: true, heldNotSent: false });
    // The clock runs out while it is in flight: the row waits for the answer (production: holdInFlightOnTimeout).
    await tick(DEFAULT_PENDING_TIMEOUT_MS + 50);
    expect(row()).toMatchObject({ status: 'sending', awaitingResponse: true });
    expectNoButtons();
    // Meanwhile the page took a 401; the send reaches the gate now and is refused.
    expire();
    expect(gate.operations).toEqual([]);
    delay.hold = null;
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(gate.operations).toEqual(['refused']);
    expectHeld();
    expect(sends).toHaveLength(0);
    // Held: no clock and no resend of its own.
    await tick(DEFAULT_PENDING_TIMEOUT_MS * 2);
    expectHeld();
    expect(sends).toHaveLength(0);
  });

  it('(negative control) an ordinary parked row has no buttons and is resent once on recovery', async () => {
    renderSurface();
    goOffline();
    act(() => hook.sendOptimistic(TEXT, { cliToolId: 'claude' }));
    await flush(30);
    expect(row()).toMatchObject({ status: 'sending', queued: true, heldNotSent: false });
    expect(hook.messages[0].optimisticState).toBe('sending');
    expectNoButtons();
    goOnline();
    await flush();
    await flush();
    expect(gate.operations).toEqual(['allowed']);
    expect(sends).toHaveLength(1);
    expectOnePost(sends[0]);
    expect(row()).toMatchObject({ status: 'sending', heldNotSent: false, autoResendAttempted: true });
    expect(hook.messages[0].optimisticState).toBe('sending');
    expectNoButtons();
  });

  it('(negative control) a resend that fails without the gate (500 sendOutcome unknown) is unknown, not held', async () => {
    renderSurface();
    goOffline();
    act(() => hook.sendOptimistic(TEXT, { cliToolId: 'claude' }));
    await flush(30);
    answers.push(unknownAnswer);
    goOnline();
    await flush();
    await flush();
    expect(gate.operations).toEqual(['allowed']);
    expect(sends).toHaveLength(1);
    expectOnePost(sends[0]);
    expect(row()).toMatchObject({ status: 'unknown', heldNotSent: false });
    expect(hook.messages[0].optimisticState).toBe('unknown');
    // Unknown: no direct retry on either surface (the resend asks first), discard stays.
    expect(phone().queryByTestId('chat-pending-retry')).toBeNull();
    expect(pc().queryByTestId('pending-retry')).toBeNull();
    expect(phone().getByTestId('chat-pending-discard')).toBeInTheDocument();
    expect(pc().getByTestId('pending-discard')).toBeInTheDocument();
  });
});
