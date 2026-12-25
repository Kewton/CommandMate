/**
 * Issue #4638 S15 (design-4638-term-s15.md v2 §5-2): the PC split's [terminal] surface — the default
 * one, History closed — shows a send whose answer says "did it arrive? nobody knows", and the same text
 * to the same target is not sent again without a confirmation.
 *
 * Drawn as the app draws it: the real `TerminalSplitPaneContent` + `MessageInput` +
 * `useOptimisticPaneMessages` + `worktreeApi.sendMessage`; `fetch` answers `/send` with the K1 rows
 * (`send-answer-rows.ts`) and the expectation of each row is the K1 table's `expected(row, 'R2')`
 * (`send-answer-table-k1.ts`) — the canon's fact with R2's named D rows, never the product's reading.
 * The POSTs are counted off `fetch`, with their `operationKey`s. What is seen is pinned in the DOM
 * (`message-input-send-unknown` with the text, `message-input-resend-confirm`, ［送り直す］ = exactly +1
 * with a new key), never by "POST 0" alone.
 *
 * Red before the fix (the optimistic layer writes nothing for an unknown answer, so the composer —
 * emptied at the press — neither shows it nor asks): T1's unknown rows, T2 (E1–E4), R-a〜R-f, R-h, R-i,
 * T6, T7, T8, T10, T11, T12, the return of R-j (3), T14's face row. Green before and after (controls):
 * T1's sent / not_sent rows, T3, T4, T5, R-j (1)(2) and the chat half of (3), R-k.
 * The T10 / T11 (a) harness passes the new props (`recordUnknownMarks`, `paneUnknownMarks`) through a cast.
 * The hand-off page's expiry (T9) is `WorktreeDetailRefactored-send-unknown-expiry-4638.test.tsx`; the
 * hook's callbacks `usePendingMessages-outcome-callbacks-4638.test.tsx`; the value's shape
 * `tests/unit/lib/drafts/message-draft-send-marks-4638.test.ts`.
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
import { getDraftValueKey, getSplitDraftKey, newRetargetTag, returnRetargetedText } from '@/lib/drafts/message-draft';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import { WorktreeChatSendProvider, useChatOptimisticSend } from '@/contexts/WorktreeChatSendContext';
import { DEFAULT_PENDING_TIMEOUT_MS } from '@/hooks/usePendingMessages';
import { useOptimisticPaneMessages, type UseOptimisticPaneMessagesArgs } from '@/hooks/useOptimisticPaneMessages';
import { toWireResponse } from '../../lib/send-outcome/send-answer-rows';
import { ROWS, expected, type Row } from '../../lib/send-outcome/send-answer-table-k1';
import ja from '../../../../locales/ja/worktree.json';

beforeAll(() => installRadixJsdomPolyfills());

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/worktrees/wt-4638',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));

/** The connection verdict, reactive (as in `send-unknown-invariant-4503`). */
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

/** The server's transcript, reactive: a test puts an echo in it (`echo`). */
const server = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    messages: [] as ChatMessage[],
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: ChatMessage[]) {
      this.messages = next;
      listeners.forEach((listener) => listener());
    },
  };
});
vi.mock('@/hooks/useSplitMessages', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
    useSplitMessages: () => {
      const messages = useSyncExternalStore(
        (listener: () => void) => server.subscribe(listener),
        () => server.messages,
        () => server.messages,
      );
      return { messages, isLoading: false, refresh: () => Promise.resolve() };
    },
  };
});

/** The start preview: unattended by default; E4 shows the brief question. */
const { fetchStartPreviewMock } = vi.hoisted(() => ({ fetchStartPreviewMock: vi.fn() }));
vi.mock('@/lib/handoff/screen-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/screen-client')>();
  return { ...actual, fetchStartPreview: fetchStartPreviewMock };
});
const NOT_SHOWN = { ok: true, show: false, attended: false };
const SHOWN = {
  ok: true,
  show: true,
  attended: true,
  injectOnStart: true,
  mode: 'on',
  boundary: { id: 'b-1', kind: 'launch' },
  preview: { open: { count: 1, unreflected: 1 }, humanQuestions: { count: 0, unknownSources: [] }, lastUpdatedAt: null },
};

vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false, error: null,
    filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => <div data-testid="terminal-display" />,
}));

/** The chat surface's rows: their send state, and the row's discard (the text goes back to the composer). */
vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: ({ messages, onDiscardPending }: { messages: ChatMessage[]; onDiscardPending?: (id: string) => void }) => (
    <div data-testid="chat-transcript">
      {messages.map((m) => (
        <div key={m.id} data-testid={`row-${m.content}`} data-optimistic={m.optimisticState ?? ''}>
          {m.content}
          <button type="button" data-testid={`discard-${m.content}`} onClick={() => onDiscardPending?.(m.id)} />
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
import { MessageInput } from '@/components/worktree/MessageInput';

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

const WT = 'wt-4638';
const A = 'did this arrive';
const B = 'another text';
const FIRST = 'first-key-4962-0001';
const OTHER_KEY = 'other-key-4962-0001';
const JA = ja.conversation.sendUnknown;
const INSTANCES: AgentInstance[] = [
  { id: 'claude', cliTool: 'claude', alias: 'claude', order: 0 },
  { id: 'claude-2', cliTool: 'claude', alias: 'claude-2', order: 1 },
];

function setConnectivity(verdict: 'offline' | 'reachable'): void {
  const reachable = verdict === 'reachable';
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

/** The device says it is offline: `api-client` refuses before any request (`kind: 'offline'`). */
let onLine: ReturnType<typeof vi.spyOn> | null = null;
function goOffline(): void {
  onLine ??= vi.spyOn(window.navigator, 'onLine', 'get');
  onLine.mockReturnValue(false);
  setConnectivity('offline');
}
function goOnline(): void {
  onLine?.mockReturnValue(true);
  setConnectivity('reachable');
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const s1 = (content: string) => () =>
  json(201, { id: `srv-${Math.random().toString(36).slice(2)}`, worktreeId: WT, role: 'user', content, timestamp: new Date().toISOString(), messageType: 'normal' });
const u1 = () => json(500, { error: 'submit could not be confirmed', sendOutcome: 'unknown' });
const d4 = () => json(201, {});
const dropped = () => Promise.reject(new TypeError('Failed to fetch'));

type SendAnswer = () => Response | Promise<Response>;
/** One `/send` POST as the server saw it. */
interface Post {
  content: string;
  instanceId?: string;
  operationKey: string;
}
let posts: Post[] = [];
let queue: SendAnswer[] = [];

/** An answer held until the test lets it go. */
function held(): { answer: SendAnswer; settle: (answer: SendAnswer) => Promise<void> } {
  let release: ((response: Response | Promise<Response>) => void) | null = null;
  return {
    answer: () => new Promise<Response>((resolve) => {
      release = resolve;
    }),
    settle: async (answer) => {
      await act(async () => {
        release!(Promise.resolve().then(answer));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    },
  };
}

function installFetch(): void {
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (/^\/api\/worktrees\/[^/]+\/send$/.test(url) && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)) as Post);
      const answer = queue.shift() ?? u1;
      return answer();
    }
    return json(200, {});
  }) as unknown as typeof fetch;
}

/** The answer a K1 row gives the screen's `fetch` (a transport row: the failure the browser's `fetch` throws). */
function answerOf(row: Row): { answer: SendAnswer; offline: boolean } {
  if (row.kind === 'response') return { answer: () => toWireResponse(row.answer), offline: false };
  const kind = row.transport.screenError.kind;
  if (kind === 'offline') return { answer: s1(A), offline: true };
  if (kind === 'timeout' || kind === 'aborted') return { answer: () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')), offline: false };
  return { answer: dropped, offline: false };
}

/** A PC split as the worktree screen draws it; a row's discard hands its text back (`history.onInsertToMessage`). */
function Pane({ splitIndex = 0, instanceId }: { splitIndex?: number; instanceId?: string }) {
  const [insert, setInsert] = useState<string | null>(null);
  return (
    <TerminalSplitPaneContent
      worktreeId={WT}
      splitIndex={splitIndex}
      cliToolId="claude"
      instanceId={instanceId}
      availableInstances={INSTANCES}
      onInstanceChange={vi.fn()}
      onFocus={vi.fn()}
      autoYes={{ onToggle: vi.fn() }}
      pendingInsertText={insert}
      onInsertConsumed={() => setInsert(null)}
      history={{ onInsertToMessage: setInsert }}
    />
  );
}

const composer = (split = 0) => within(screen.getByTestId(`split-composer-${split}`));
const textarea = (split = 0) => composer(split).getByTestId('message-input-textarea') as HTMLTextAreaElement;
const notice = (split = 0) => composer(split).queryByTestId('message-input-send-unknown');
const confirmRow = (split = 0) => composer(split).queryByTestId('message-input-resend-confirm');

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function type(text: string, split = 0): void {
  fireEvent.change(textarea(split), { target: { value: text } });
}

async function pressEnter(split = 0): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(textarea(split), { key: 'Enter' });
  });
  await flush();
}

/** Type `text` and press Enter: the composer hands it over (the POST may wait on its answer). */
async function send(text: string, split = 0): Promise<void> {
  type(text, split);
  await pressEnter(split);
}

async function pressYes(split = 0): Promise<void> {
  await act(async () => {
    fireEvent.click(composer(split).getByTestId('message-input-resend-confirm-yes'));
  });
  await flush();
}

async function pressNo(split = 0): Promise<void> {
  await act(async () => {
    fireEvent.click(composer(split).getByTestId('message-input-resend-confirm-no'));
  });
  await flush();
}

/** Ctrl+Shift+M from the split's composer: the surface toggles (#2193). */
async function toggleSurface(split = 0): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(textarea(split), { key: 'M', ctrlKey: true, shiftKey: true });
  });
  await flush();
}

/** The entries the draft's one value holds for the pane's road (read off the store, not through the product). */
function paneEntries(splitIndex = 0): Array<{ text: string; target: string }> {
  const raw = window.localStorage.getItem(getDraftValueKey(getSplitDraftKey(WT, splitIndex)));
  if (raw === null) return [];
  const sendMark = (JSON.parse(raw) as { sendMark?: unknown }).sendMark;
  const list = Array.isArray(sendMark) ? sendMark : [];
  return list
    .filter((e): e is { text: string; target: string; via: string } => typeof e === 'object' && e !== null && (e as { via?: unknown }).via === 'pane')
    .map(({ text, target }) => ({ text, target }));
}

const TARGET_CLAUDE = `${WT}\u0000claude`;

/** The notice is up for `text`: the status and the text it is about. */
function expectNoticeFor(text: string, split = 0): void {
  const shown = notice(split);
  expect(shown, 'message-input-send-unknown').not.toBeNull();
  expect(shown).toHaveTextContent(JA.status);
  expect(shown).toHaveTextContent(text);
}

/** The same text again: asked (the row is seen), nothing sent; ［送り直す］: exactly one more, with a new key. */
async function expectAskedThenOneMore(text: string, split = 0): Promise<void> {
  const before = posts.length;
  expect(confirmRow(split), 'message-input-resend-confirm').not.toBeNull();
  expect(confirmRow(split)).toHaveTextContent(JA.resendConfirm);
  expect(posts).toHaveLength(before);
  queue.push(s1(text));
  await pressYes(split);
  await waitFor(() => expect(posts).toHaveLength(before + 1));
  await flush(50);
  expect(posts).toHaveLength(before + 1);
  const keys = posts.map((p) => p.operationKey);
  expect(new Set(keys).size, 'every POST its own operationKey').toBe(keys.length);
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WT}`);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  posts = [];
  queue = [];
  server.messages = [];
  onLine = null;
  setConnectivity('reachable');
  fetchStartPreviewMock.mockReset();
  fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
  installFetch();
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

/** A PC split on screen (the terminal surface unless `chat`), its composer ready. */
async function renderPane(options: { surface?: 'terminal' | 'chat'; instanceId?: string } = {}) {
  if (options.surface === 'chat') window.localStorage.setItem(getSplitSurfaceModeStorageKey(WT, 0), 'chat');
  const view = render(<Pane instanceId={options.instanceId} />);
  await screen.findByTestId('split-composer-0');
  await flush();
  return view;
}

/** `text` sent from the terminal surface and answered unknown (500 sendOutcome:unknown). */
async function sentUnknown(text = A): Promise<void> {
  queue.push(u1);
  const before = posts.length;
  await send(text);
  await waitFor(() => expect(posts).toHaveLength(before + 1));
  await flush();
}

// ---------------------------------------------------------------------------
// T1: every K1 row — the notice is up iff the answer's fact (R2) is unknown
// ---------------------------------------------------------------------------

describe('[#4638 S15 T1・I-1] the terminal surface, History closed: the notice with the text iff the answer is unknown (every K1 row)', () => {
  it.each(ROWS.map((row) => [`${row.key} → ${expected(row, 'R2').fact}`, row] as const))('%s', async (_label, row) => {
    const fact = expected(row, 'R2').fact;
    const { answer, offline } = answerOf(row);
    await renderPane();
    if (offline) goOffline();
    queue.push(answer);
    await send(A);
    await flush(30);
    expect(screen.queryByTestId('split-history-slot-0'), 'History is closed').toBeNull();
    expect(posts).toHaveLength(offline ? 0 : 1);
    if (fact === 'unknown') {
      expectNoticeFor(A);
      expect(textarea().value).toBe('');
      expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    } else {
      expect(notice()).toBeNull();
      expect(paneEntries()).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// T2: every entrance of the same text asks first (E1–E4)
// ---------------------------------------------------------------------------

describe('[#4638 S15 T2・I-2] after an unknown answer, every entrance of the same text asks: POST 0, ［送り直す］ +1 with a new key', () => {
  it.each([
    ['U1 500 sendOutcome:unknown', u1],
    ['D4 201 {}', d4],
    ['U3 the connection dropped', dropped],
  ])('E1 Enter (%s)', async (_name, answer) => {
    await renderPane();
    queue.push(answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    await send(A);
    await expectAskedThenOneMore(A);
  });

  it('E2 the send button', async () => {
    await renderPane();
    await sentUnknown();
    type(A);
    await act(async () => {
      fireEvent.click(composer().getByRole('button', { name: /send message|送信/i }));
    });
    await flush();
    await expectAskedThenOneMore(A);
  });

  it('E2 the form’s submit', async () => {
    await renderPane();
    await sentUnknown();
    type(A);
    await act(async () => {
      fireEvent.submit(textarea().closest('form') as HTMLFormElement);
    });
    await flush();
    await expectAskedThenOneMore(A);
  });

  it('E3 the retarget band’s ［はい］ (the band up before the unknown answer came)', async () => {
    await renderPane();
    const first = held();
    queue.push(first.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    // The fence's text handed back with a tag naming another target: its Enter asks about the To first.
    act(() => {
      returnRetargetedText(getSplitDraftKey(WT, 0), { text: A, tag: newRetargetTag({ instanceId: 'codex', cliToolId: 'codex' }) });
    });
    await flush();
    expect(textarea().value).toBe(A);
    await pressEnter();
    expect(composer().getByTestId('message-input-retarget-confirm')).toBeInTheDocument();
    await first.settle(u1);
    await act(async () => {
      fireEvent.click(composer().getByTestId('message-input-retarget-confirm-yes'));
    });
    await flush();
    expect(posts).toHaveLength(1);
    expect(confirmRow(), 'message-input-resend-confirm').not.toBeNull();
    queue.push(s1(A));
    await pressYes();
    // The yes to the To was given above; if the band asks again for this new send, it is answered again.
    const band = composer().queryByTestId('message-input-retarget-confirm-yes');
    if (band) {
      await act(async () => {
        fireEvent.click(band);
      });
      await flush();
    }
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
  });

  it('E4 the brief choice (the question up before the unknown answer came)', async () => {
    await renderPane();
    const first = held();
    queue.push(first.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    fetchStartPreviewMock.mockResolvedValue(SHOWN);
    await send(A);
    expect(await screen.findByTestId('session-start-brief-dialog')).toBeInTheDocument();
    await first.settle(u1);
    await act(async () => {
      fireEvent.click(screen.getByTestId('session-start-brief-decline'));
    });
    await flush();
    expect(posts).toHaveLength(1);
    expect(confirmRow(), 'message-input-resend-confirm').not.toBeNull();
    queue.push(s1(A));
    await pressYes();
    await act(async () => {
      fireEvent.click(await screen.findByTestId('session-start-brief-decline'));
    });
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush(50);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
  });

  it('［やめる］ sends nothing and the next Enter asks again', async () => {
    await renderPane();
    await sentUnknown();
    await send(A);
    expect(confirmRow()).not.toBeNull();
    await pressNo();
    expect(posts).toHaveLength(1);
    await pressEnter();
    await expectAskedThenOneMore(A);
  });
});

// ---------------------------------------------------------------------------
// T3・T4・T5: no question where the answer settled it
// ---------------------------------------------------------------------------

const SENT_ROWS = ROWS.filter((row) => expected(row, 'R2').fact === 'sent');
const NOT_SENT_ROWS = ROWS.filter((row) => expected(row, 'R2').fact === 'not_sent');

describe('[#4638 S15 T3・I-3] (control) a sent answer: no entry, no notice, the same text is sent again at once', () => {
  it.each(SENT_ROWS.map((row) => [row.key, row] as const))('%s', async (_key, row) => {
    await renderPane();
    queue.push(answerOf(row).answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    expect(paneEntries()).toEqual([]);
    expect(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow()).toBeNull();
  });

  it('(the fake clock) S1 201 whose echo never comes: two windows pass, the row is unknown — no entry, no notice, Enter sends at once (m17)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await renderPane();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    act(() => {
      vi.advanceTimersByTime(DEFAULT_PENDING_TIMEOUT_MS);
    });
    act(() => {
      vi.advanceTimersByTime(DEFAULT_PENDING_TIMEOUT_MS);
    });
    await flush();
    expect(paneEntries()).toEqual([]);
    expect(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow()).toBeNull();
    // The row itself says unknown (the chat surface draws it).
    await toggleSurface();
    expect(screen.getAllByTestId(`row-${A}`).map((r) => r.getAttribute('data-optimistic'))).toContain('unknown');
  });
});

describe('[#4638 S15 T4] (control) a not-sent answer: no entry, no notice, the same text is sent again at once', () => {
  it.each(NOT_SENT_ROWS.map((row) => [row.key, row] as const))('%s', async (_key, row) => {
    const { answer, offline } = answerOf(row);
    await renderPane();
    if (offline) goOffline();
    queue.push(answer);
    await send(A);
    await flush(30);
    expect(paneEntries()).toEqual([]);
    expect(notice()).toBeNull();
    if (offline) {
      // Refused before it was sent: held (queued), nothing posted; the next Enter hands it over too.
      expect(posts).toHaveLength(0);
      await send(A);
      expect(confirmRow()).toBeNull();
      expect(textarea().value).toBe('');
      return;
    }
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow()).toBeNull();
  });
});

describe('[#4638 S15 T5] (control) another text is not asked about; the entry of the first stays', () => {
  it('A unknown, then B: sent at once (POST +1, no question)', async () => {
    await renderPane();
    await sentUnknown(A);
    queue.push(s1(B));
    await send(B);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow()).toBeNull();
    expect(posts[1]!.content).toBe(B);
  });

  it('A unknown, then B: A’s entry is still in the value (m10)', async () => {
    await renderPane();
    await sentUnknown(A);
    queue.push(s1(B));
    await send(B);
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
  });
});

// ---------------------------------------------------------------------------
// R-a〜R-e, R-h, R-i: the set, other splits, other tabs, the order of the answer and the typing
// ---------------------------------------------------------------------------

describe('[#4638 S15 R-a〜R-c・P1-1] more than one text', () => {
  it('R-a: A unknown → B sent (S1) → A again: asked (m19)', async () => {
    await renderPane();
    await sentUnknown(A);
    queue.push(s1(B));
    await send(B);
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    await send(A);
    expectNoticeFor(A);
    await expectAskedThenOneMore(A);
  });

  it('R-b: A and B in flight, both unknown: A again is asked, B again is asked (m20)', async () => {
    await renderPane();
    const first = held();
    const second = held();
    queue.push(first.answer, second.answer);
    await send(A);
    await send(B);
    await waitFor(() => expect(posts).toHaveLength(2));
    await first.settle(u1);
    await second.settle(u1);
    expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }, { text: B, target: TARGET_CLAUDE }]);
    await send(A);
    expect(confirmRow()).not.toBeNull();
    await pressNo();
    await send(B);
    expect(confirmRow()).not.toBeNull();
    expect(posts).toHaveLength(2);
    await expectAskedThenOneMore(B);
  });

  it('R-c: A’s question is up when B’s unknown comes: the question stays; Enter sends nothing; ［送り直す］ +1 (m21)', async () => {
    await renderPane();
    await sentUnknown(A);
    const second = held();
    queue.push(second.answer);
    await send(B);
    await waitFor(() => expect(posts).toHaveLength(2));
    await send(A);
    expect(confirmRow()).not.toBeNull();
    await second.settle(u1);
    expect(confirmRow(), 'the question is still up').not.toBeNull();
    await pressEnter();
    expect(posts).toHaveLength(2);
    await expectAskedThenOneMore(A);
  });
});

describe('[#4638 S15 R-d・I-5・P2-3] two splits of one worktree', () => {
  async function renderTwo(secondInstance: string) {
    render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} instanceId={secondInstance} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
  }

  it('the same instance: split 0’s unknown A is asked about in split 1 (m22); split 1’s value holds no copy (I-5, m23)', async () => {
    await renderTwo('claude');
    await sentUnknown(A);
    await send(A, 1);
    expect(confirmRow(1), 'split 1 asks').not.toBeNull();
    expect(posts).toHaveLength(1);
    expect(paneEntries(1)).toEqual([]);
    expect(paneEntries(0)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await expectAskedThenOneMore(A, 1);
  });

  it('(control) another instance: split 1 sends A at once', async () => {
    await renderTwo('claude-2');
    await sentUnknown(A);
    queue.push(s1(A));
    await send(A, 1);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow(1)).toBeNull();
    expect(posts[1]!.instanceId).toBe('claude-2');
  });
});

describe('[#4638 S15 R-e・P1-2 (iii)] another tab wrote the entry (storage, no in-page notice)', () => {
  it('this tab’s Enter of A: the question is seen, POST 0; ［送り直す］ +1 (m24)', async () => {
    await renderPane();
    const valueKey = getDraftValueKey(getSplitDraftKey(WT, 0));
    const newValue = JSON.stringify({ v: 1, text: '', tags: [], unknown: null, sendMark: [{ text: A, target: TARGET_CLAUDE, via: 'pane' }] });
    act(() => {
      window.localStorage.setItem(valueKey, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key: valueKey, newValue, oldValue: null, storageArea: window.localStorage }));
    });
    await flush();
    await send(A);
    await expectAskedThenOneMore(A);
  });
});

describe('[#4638 S15 R-h・R-i] the answer after the typing; the fence’s unknown', () => {
  it('R-h: A typed again before A’s unknown answer: the notice comes with the answer; Enter asks (m3)', async () => {
    await renderPane();
    const first = held();
    queue.push(first.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    type(A);
    expect(notice()).toBeNull();
    await first.settle(u1);
    expectNoticeFor(A);
    await pressEnter();
    await expectAskedThenOneMore(A);
  });

  it('R-i: 409 SEND_TARGET_CHANGED sendOutcome:unknown (with its reason and target): the notice; Enter asks', async () => {
    await renderPane();
    queue.push(() => json(409, {
      error: 'target changed', code: 'SEND_TARGET_CHANGED', reason: 'tool-changed', sendOutcome: 'unknown',
      target: { instanceId: 'claude', cliToolId: 'codex' },
    }));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });
});

// ---------------------------------------------------------------------------
// R-j, R-k: what does not change
// ---------------------------------------------------------------------------

/** Stand-in for `MobileComposer` — the same single read of the registration (as in `send-unknown-surfaces-4503`). */
function PhoneComposer() {
  const optimisticSend = useChatOptimisticSend({ cliToolId: 'claude' });
  return <button type="button" data-testid="composer-send" onClick={() => optimisticSend?.(A, { cliToolId: 'claude' })} />;
}

/** Every draft value in the store that holds a pane entry. */
function storedPaneEntries(): string[] {
  const found: string[] = [];
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const key = window.localStorage.key(i)!;
    if (!key.endsWith(':value')) continue;
    const sendMark = (JSON.parse(window.localStorage.getItem(key)!) as { sendMark?: unknown }).sendMark;
    if (Array.isArray(sendMark) && sendMark.some((e) => (e as { via?: unknown })?.via === 'pane')) found.push(key);
  }
  return found;
}

describe('[#4638 S15 R-j・I-4・Q-a] the chat surface and the phone do not change', () => {
  it('(1) the PC split on its chat surface: the row is unknown, no composer notice, Enter of the same text sends (as today, m27)', async () => {
    await renderPane({ surface: 'chat' });
    await sentUnknown(A);
    expect(screen.getByTestId(`row-${A}`)).toHaveAttribute('data-optimistic', 'unknown');
    expect(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow()).toBeNull();
  });

  it('(2) the phone (MobileTerminalTab): the row is unknown, nothing is written to any draft value (m28)', async () => {
    render(
      <WorktreeChatSendProvider onInsertToComposer={vi.fn()}>
        <MobileTerminalTab worktreeId={WT} cliToolId="claude" />
        <PhoneComposer />
      </WorktreeChatSendProvider>,
    );
    fireEvent.click(screen.getByTestId('mobile-surface-mode-chat'));
    await waitFor(() => expect(screen.getByTestId('mobile-chat-surface')).toBeInTheDocument());
    queue.push(u1);
    act(() => {
      screen.getByTestId('composer-send').click();
    });
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    expect(screen.getByTestId(`row-${A}`)).toHaveAttribute('data-optimistic', 'unknown');
    expect(storedPaneEntries()).toEqual([]);
    queue.push(s1(A));
    act(() => {
      screen.getByTestId('composer-send').click();
    });
    await waitFor(() => expect(posts).toHaveLength(2));
  });

  it('(3) the entry written on the terminal surface: on the chat surface no notice and Enter sends (as today); back on the terminal surface, the notice and the question', async () => {
    await renderPane();
    await sentUnknown(A);
    await toggleSurface();
    expect(screen.getByTestId(`row-${A}`)).toHaveAttribute('data-optimistic', 'unknown');
    expect(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow()).toBeNull();
    await toggleSurface();
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });
});

describe('[#4638 S15 R-k・P3-1] (control) the awaited road is as today: its notice goes with the text', () => {
  it('U1 500 on the awaited composer: the notice; the text cleared → the notice goes (m29)', async () => {
    queue.push(u1);
    render(<MessageInput worktreeId={WT} cliToolId="claude" onMessageSent={vi.fn()} isSessionRunning />);
    type0(A);
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('message-input-textarea'), { key: 'Enter' });
    });
    await flush(30);
    expect(posts).toHaveLength(1);
    expect(screen.getByTestId('message-input-send-unknown')).toHaveTextContent(JA.status);
    type0('');
    await flush();
    expect(screen.queryByTestId('message-input-send-unknown')).toBeNull();
  });
});

function type0(text: string): void {
  fireEvent.change(screen.getByTestId('message-input-textarea'), { target: { value: text } });
}

// ---------------------------------------------------------------------------
// T6・T7: after the confirmation; offline
// ---------------------------------------------------------------------------

/**
 * Issue #4962: a confirmed resend of A refused offline is `unknown` again, never queued — A's first send may
 * have arrived. On the chat surface that row (the later of A's two) is discarded: its text does not go back
 * to the composer, and the first row stays.
 */
async function discardRefusedResend(): Promise<void> {
  const states = () => screen.getAllByTestId(`row-${A}`).map((r) => r.getAttribute('data-optimistic'));
  await toggleSurface();
  expect(states()).toEqual(['unknown', 'unknown']);
  await act(async () => {
    fireEvent.click(within(screen.getAllByTestId(`row-${A}`)[1]!).getByTestId(`discard-${A}`));
  });
  await flush();
  expect(states()).toEqual(['unknown']);
  await toggleSurface();
  expect(textarea().value).toBe('');
}

describe('[#4638 S15 T6・R-f] the confirmed resend (R4’s TC12): the entry goes only when it arrives', () => {
  it('(i) the resend answered S1: the entry goes; A again is sent at once (m11)', async () => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    await expectAskedThenOneMore(A);
    await flush();
    expect(paneEntries()).toEqual([]);
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(confirmRow()).toBeNull();
  });

  it('(ii) the resend answered unknown again: the entry stays; A again: the question is seen, POST 0 (m25)', async () => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    expect(confirmRow()).not.toBeNull();
    queue.push(u1);
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });

  it('(iii) the resend refused offline (unknown again, not queued), its row discarded and the text not back: A typed again asks (the row is seen), POST 0; ［送り直す］ +1 (m4, m24)', async () => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    expect(confirmRow()).not.toBeNull();
    goOffline();
    await pressYes();
    expect(posts).toHaveLength(1);
    await discardRefusedResend();
    goOnline();
    await flush(400);
    expect(posts).toHaveLength(1);
    expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await send(A);
    await expectAskedThenOneMore(A);
  });

  it('(iii) the resend refused offline, the connection back: not sent on its own; asked and confirmed again, sent once, with a new key', async () => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    expect(confirmRow()).not.toBeNull();
    goOffline();
    await pressYes();
    expect(posts).toHaveLength(1);
    goOnline();
    // Past the automatic resend's window (`DEFAULT_RESEND_GRACE_MS`): one would have left by now.
    await flush(2400);
    expect(posts).toHaveLength(1);
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
  });
});

describe('[#4638 S15 T7] offline (the fake clock)', () => {
  it('A unknown, then offline: Enter of A asks (fetch not called); ［送り直す］ sends nothing, nor does the connection coming back; asked and confirmed again, sent once, with a new key (m12)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await renderPane();
    await sentUnknown(A);
    goOffline();
    const fetchCalls = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await send(A);
    expect(confirmRow()).not.toBeNull();
    expect((global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchCalls);
    await pressYes();
    expect(posts).toHaveLength(1);
    goOnline();
    // Past the automatic resend's window (`DEFAULT_RESEND_GRACE_MS`): one would have left by now.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(posts).toHaveLength(1);
    await send(A);
    await expectAskedThenOneMore(A);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(posts).toHaveLength(2);
    expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
  });
});

// ---------------------------------------------------------------------------
// T8・T10・T11・T12・T14: the page moves, the composer is drawn again, the typing, the delivery
// ---------------------------------------------------------------------------

describe('[#4638 S15 T8] the page moves while the answer is on its way', () => {
  it('unmounted before the unknown answer: a new pane shows the notice and asks (m13)', async () => {
    const view = await renderPane();
    const first = held();
    queue.push(first.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    view.unmount();
    await first.settle(u1);
    await renderPane();
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });

  it('unmounted after the unknown answer: a new pane shows the notice and asks (m13)', async () => {
    const view = await renderPane();
    await sentUnknown(A);
    view.unmount();
    await flush();
    await renderPane();
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });
});

describe('[#4638 S15 R-g・P2-1] React StrictMode: the entry is written once, no warning (m26)', () => {
  it('an unknown answer under StrictMode: one write of the value with the pane entry; no console.error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const valueKey = getDraftValueKey(getSplitDraftKey(WT, 0));
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    render(
      <React.StrictMode>
        <Pane />
      </React.StrictMode>,
    );
    await screen.findByTestId('split-composer-0');
    await flush();
    await sentUnknown(A);
    const entryWrites = setItem.mock.calls.filter(([key, value]) => key === valueKey && String(value).includes('"via":"pane"'));
    expect(entryWrites).toHaveLength(1);
    expectNoticeFor(A);
    expect(errors.mock.calls.filter((call) => /Cannot update a component|while rendering a different component/.test(String(call[0])))).toEqual([]);
  });
});

/**
 * The composer alone drawn again (`key`) over a pane layer that stays: `useOptimisticPaneMessages` with
 * `recordUnknownMarks` and `MessageInput` with `paneUnknownMarks` — the props `TerminalSplitPaneContent`
 * passes after the fix (design §3-2 (b)(e)), here through a cast.
 */
function KeyedPane({ inputKey }: { inputKey: number }) {
  const args = {
    worktreeId: WT,
    serverMessages: [],
    onSent: () => undefined,
    retargetDraftKey: getSplitDraftKey(WT, 0),
    recordUnknownMarks: true,
  } as UseOptimisticPaneMessagesArgs;
  const { sendOptimistic } = useOptimisticPaneMessages(args);
  const surface = { paneUnknownMarks: true } as Record<string, unknown>;
  return (
    <div data-testid="split-composer-0">
      <MessageInput
        key={inputKey}
        worktreeId={WT}
        splitIndex={0}
        cliToolId="claude"
        instanceId="claude"
        isSessionRunning
        onMessageSent={() => undefined}
        onOptimisticSend={sendOptimistic}
        {...surface}
      />
    </div>
  );
}

describe('[#4638 S15 T10・T11] the composer drawn again, in both orders', () => {
  it('T10 (i) drawn again before the answer: the notice comes with the answer, no further redraw (m3)', async () => {
    const view = render(<KeyedPane inputKey={1} />);
    await flush();
    const first = held();
    queue.push(first.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    view.rerender(<KeyedPane inputKey={2} />);
    await flush();
    await first.settle(u1);
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });

  it('T11 (a) drawn again after the answer: the restore reads the entry — the notice and the question (m14)', async () => {
    const view = render(<KeyedPane inputKey={1} />);
    await flush();
    await sentUnknown(A);
    view.rerender(<KeyedPane inputKey={2} />);
    await flush();
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });

  it('T11 (b) the To switched to another instance and back: not shown for the other; back, the notice and the question', async () => {
    const view = await renderPane({ instanceId: 'claude' });
    await sentUnknown(A);
    view.rerender(<Pane instanceId="claude-2" />);
    await flush();
    expect(notice()).toBeNull();
    view.rerender(<Pane instanceId="claude" />);
    await flush();
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
  });
});

describe('[#4638 S15 T12] the typing’s save and the entry', () => {
  it('B typed (its save waiting) when A’s unknown answer comes: after the save, the value holds B and A’s entry (m15)', async () => {
    await renderPane();
    const first = held();
    queue.push(first.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    type(B);
    await first.settle(u1);
    await flush(700);
    const raw = JSON.parse(window.localStorage.getItem(getDraftValueKey(getSplitDraftKey(WT, 0))) ?? '{}') as { text: string };
    expect(raw.text).toBe(B);
    expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    expectNoticeFor(A);
  });
});

describe('[#4638 S15 T14] the delivery lets go only its own entry', () => {
  it('A unknown; B delivered (S1): A’s entry stays and A again is asked (m-x)', async () => {
    await renderPane();
    await sentUnknown(A);
    queue.push(s1(B));
    await send(B);
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    act(() => {
      server.set([{ id: 'srv-b', worktreeId: WT, role: 'user', content: B, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [posts[1]?.operationKey ?? 'no key'] }]);
    });
    await flush();
    expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await send(A);
    await expectAskedThenOneMore(A);
  });

  it('A unknown, then A’s echo: the entry goes; the notice goes; A again is sent at once (I-3)', async () => {
    await renderPane();
    queue.push(dropped);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    expectNoticeFor(A);
    act(() => {
      server.set([{ id: 'srv-a', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [posts[0]?.operationKey ?? 'no key'] }]);
    });
    await flush();
    expect(paneEntries()).toEqual([]);
    expect(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// S15 t3 (reinstruct-4638-term-s15-t3.md, enabler-4638-samekind.md §3, I-2′): a confirmation is for the
// one entry asked about ({its key, text, target}) and the one send it was given for. Red before the fix
// (3fc48ac7b): the yes is one true/false of the composer (`resendConfirmedRef`), the delivery lets go on
// the sending split's key only, and the note of a confirmed resend is a module Set that outlives its row.
// ---------------------------------------------------------------------------

/** A start preview read held until the test lets it go (one read). */
function heldPreview(): (value: unknown) => Promise<void> {
  let resolve: ((value: unknown) => void) | null = null;
  fetchStartPreviewMock.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
  return async (value) => {
    await act(async () => {
      resolve!(value);
      await new Promise((r) => setTimeout(r, 20));
    });
  };
}

/** A and B both unknown for the same To (R-b's setup), from split 0's composer. */
async function bothUnknown(): Promise<void> {
  const first = held();
  const second = held();
  queue.push(first.answer, second.answer);
  await send(A);
  await send(B);
  await waitFor(() => expect(posts).toHaveLength(2));
  await first.settle(u1);
  await second.settle(u1);
  expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }, { text: B, target: TARGET_CLAUDE }]);
}

/** The plan review's flag, set from the test (the pane's own frame is not drawn here). */
const planReview = { set: null as ((value: boolean) => void) | null };
/** The pane layer and the composer with the props `TerminalSplitPaneContent` passes, and a plan review flag. */
function PlanPane() {
  const [active, setActive] = useState(false);
  planReview.set = setActive;
  const args = {
    worktreeId: WT,
    serverMessages: [],
    onSent: () => undefined,
    retargetDraftKey: getSplitDraftKey(WT, 0),
    recordUnknownMarks: true,
  } as UseOptimisticPaneMessagesArgs;
  const { sendOptimistic } = useOptimisticPaneMessages(args);
  const surface = { paneUnknownMarks: true } as Record<string, unknown>;
  return (
    <div data-testid="split-composer-0">
      <MessageInput
        worktreeId={WT}
        splitIndex={0}
        cliToolId="claude"
        instanceId="claude"
        isSessionRunning
        onMessageSent={() => undefined}
        onOptimisticSend={sendOptimistic}
        planReviewActive={active}
        {...surface}
      />
    </div>
  );
}

function setPlanReview(value: boolean): void {
  act(() => planReview.set!(value));
}

/**
 * The ways a confirmed resend of A returns before it is handed over (MessageInput's early returns after
 * `holdsUnconfirmedResend`). `ask` brings A's question up; `yesThenReturn` presses ［送り直す］ and makes
 * the send return early. Nothing is sent by either.
 */
interface EarlyReturn {
  name: string;
  mount: () => Promise<void>;
  ask: () => Promise<void>;
  yesThenReturn: () => Promise<void>;
}
const mountPane = async () => {
  await renderPane();
};
const askA = async () => {
  await send(A);
  expect(confirmRow(), 'A is asked').not.toBeNull();
};
const EARLY_RETURNS: EarlyReturn[] = [
  {
    name: 'the start preview read fails',
    mount: mountPane,
    ask: askA,
    yesThenReturn: async () => {
      fetchStartPreviewMock.mockResolvedValue(null);
      await pressYes();
      expect(composer().getByTestId('session-start-brief-check-failed')).toBeInTheDocument();
      fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
    },
  },
  {
    name: 'the text is edited while the preview is read',
    mount: mountPane,
    ask: askA,
    yesThenReturn: async () => {
      const release = heldPreview();
      await pressYes();
      type(B);
      await release(NOT_SHOWN);
    },
  },
  {
    name: 'the brief question opens and is closed',
    mount: mountPane,
    ask: askA,
    yesThenReturn: async () => {
      fetchStartPreviewMock.mockResolvedValue(SHOWN);
      await pressYes();
      const panel = await screen.findByTestId('modal-panel');
      expect(within(panel).getByTestId('session-start-brief-dialog')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(panel.querySelector('button[aria-label]') as HTMLButtonElement);
      });
      await flush();
      expect(screen.queryByTestId('session-start-brief-dialog')).toBeNull();
      fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
    },
  },
  {
    name: 'the retarget question is cancelled',
    mount: mountPane,
    ask: async () => {
      // The fence's text handed back with a tag naming another target: after the yes, the To is asked.
      act(() => {
        returnRetargetedText(getSplitDraftKey(WT, 0), { text: A, tag: newRetargetTag({ instanceId: 'codex', cliToolId: 'codex' }) });
      });
      await flush();
      expect(textarea().value).toBe(A);
      await pressEnter();
      expect(confirmRow(), 'A is asked').not.toBeNull();
    },
    yesThenReturn: async () => {
      await pressYes();
      expect(composer().getByTestId('message-input-retarget-confirm')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(composer().getByTestId('message-input-retarget-confirm-no'));
      });
      await flush();
    },
  },
  {
    name: 'a plan review begins while the preview is read',
    mount: async () => {
      render(<PlanPane />);
      await flush();
    },
    ask: askA,
    yesThenReturn: async () => {
      const release = heldPreview();
      await pressYes();
      setPlanReview(true);
      await release(NOT_SHOWN);
      setPlanReview(false);
      await flush();
    },
  },
];

describe('[#4638 S15 t3 T-α・I-2′ 1・2] the yes for A is for A’s one send: an early return lets it go (μ1・μ2・μ3・μ3′)', () => {
  it.each(EARLY_RETURNS.flatMap((r) => [[r.name, 'B', r], [r.name, 'A', r]] as const))(
    '%s, then Enter of %s (also unknown): the question is seen, POST +0',
    async (_name, which, early) => {
      await early.mount();
      await bothUnknown();
      await early.ask();
      await early.yesThenReturn();
      expect(posts, 'the early return sent nothing').toHaveLength(2);
      const next = which === 'A' ? A : B;
      type(next);
      await pressEnter();
      expect(confirmRow(), `${next} is asked`).not.toBeNull();
      expect(confirmRow()).toHaveTextContent(JA.resendConfirm);
      expect(posts, `${next} is not POSTed without its own question`).toHaveLength(2);
    },
  );

  it('(control) the same early return, then a text with no entry (C): sent at once', async () => {
    await renderPane();
    await bothUnknown();
    await askA();
    await EARLY_RETURNS[0]!.yesThenReturn();
    queue.push(s1('a third text'));
    await send('a third text');
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(confirmRow()).toBeNull();
  });

  it('(control) no early return: A’s confirmed resend is sent once (+1, new key); then B is asked', async () => {
    await renderPane();
    await bothUnknown();
    await askA();
    queue.push(s1(A));
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2]!.content).toBe(A);
    expect(new Set(posts.map((p) => p.operationKey)).size).toBe(3);
    await send(B);
    expect(confirmRow(), 'B is asked').not.toBeNull();
    expect(posts).toHaveLength(3);
  });
});

describe('[#4638 S15 t3 T-α・I-2′ 1・2] the yes names the item asked about, and lives only while its send does (μ1・μ3・μ4, stage 2)', () => {
  it('split 1 asks about split 0’s A; split 1’s own A turns unknown meanwhile; ［送り直す］: the item found first is another — asked again, POST +0', async () => {
    render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
    const own = held();
    queue.push(own.answer);
    await send(A, 1);
    await waitFor(() => expect(posts).toHaveLength(1));
    queue.push(u1);
    await send(A, 0);
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(paneEntries(0)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await send(A, 1);
    expect(confirmRow(1), 'split 1 asks about split 0’s A').not.toBeNull();
    await own.settle(u1);
    expect(paneEntries(1)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await pressYes(1);
    expect(confirmRow(1), 'split 1’s own A is another item: asked').not.toBeNull();
    expect(posts).toHaveLength(2);
    await expectAskedThenOneMore(A, 1);
  });

  it('the To question up with A’s yes; the text edited to B and back to A; the To’s ［はい］: A is asked again, POST +0', async () => {
    await renderPane();
    await sentUnknown(A);
    act(() => {
      returnRetargetedText(getSplitDraftKey(WT, 0), { text: A, tag: newRetargetTag({ instanceId: 'codex', cliToolId: 'codex' }) });
    });
    await flush();
    await pressEnter();
    expect(confirmRow()).not.toBeNull();
    await pressYes();
    expect(composer().getByTestId('message-input-retarget-confirm')).toBeInTheDocument();
    type(B);
    await flush();
    type(A);
    await flush();
    await act(async () => {
      fireEvent.click(composer().getByTestId('message-input-retarget-confirm-yes'));
    });
    await flush();
    expect(confirmRow(), 'the edit let the yes go: A is asked').not.toBeNull();
    expect(posts).toHaveLength(1);
  });

  it('(control) the To question up with A’s yes, no edit; the To’s ［はい］: the yes goes on with this send — sent once (+1, new key)', async () => {
    await renderPane();
    await sentUnknown(A);
    act(() => {
      returnRetargetedText(getSplitDraftKey(WT, 0), { text: A, tag: newRetargetTag({ instanceId: 'codex', cliToolId: 'codex' }) });
    });
    await flush();
    await pressEnter();
    await pressYes();
    queue.push(s1(A));
    await act(async () => {
      fireEvent.click(composer().getByTestId('message-input-retarget-confirm-yes'));
    });
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush(50);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
    expect(confirmRow()).toBeNull();
    expect(paneEntries(), 'the confirmed resend arrived').toEqual([]);
  });
});

describe('[#4638 S15 t3 T-α′・I-2′ 1] an awaited mark X and a pane entry B in one key: the yes for X does not pass B (μ4)', () => {
  it('B unknown (pane), X unknown (the brief choice, awaited) → X asked, ［送り直す］, the preview fails → B: asked, POST +0', async () => {
    const X = 'the awaited text';
    await renderPane();
    queue.push(u1);
    await send(B);
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    expect(paneEntries()).toEqual([{ text: B, target: TARGET_CLAUDE }]);
    // X through the brief choice (the awaited road): its unknown is the draft's awaited mark.
    fetchStartPreviewMock.mockResolvedValue(SHOWN);
    queue.push(u1);
    await send(X);
    await act(async () => {
      fireEvent.click(await screen.findByTestId('session-start-brief-decline'));
    });
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(textarea().value).toBe(X);
    expect(paneEntries()).toEqual([{ text: B, target: TARGET_CLAUDE }]);
    // X asked (the awaited mark), yes, and the send returns early.
    fetchStartPreviewMock.mockResolvedValue(null);
    await pressEnter();
    expect(confirmRow(), 'X is asked').not.toBeNull();
    await pressYes();
    expect(posts).toHaveLength(2);
    fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
    type(B);
    await pressEnter();
    expect(confirmRow(), 'B is asked').not.toBeNull();
    expect(posts, 'B is not POSTed without its own question').toHaveLength(2);
  });
});

describe('[#4638 S15 t3 T-β・I-2′ 3] a confirmed resend from another split lets go the entry in the key that holds it (μ5・μ6)', () => {
  async function renderTwo() {
    const view = render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
    return view;
  }

  it('split 0’s A unknown; split 0 drawn again (no row); split 1 asks about A, ［送り直す］ S1 → split 0’s entry goes; split 0’s next A is sent at once', async () => {
    const first = await renderTwo();
    await sentUnknown(A);
    expect(paneEntries(0)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    first.unmount();
    await flush();
    await renderTwo();
    expectNoticeFor(A, 0);
    await send(A, 1);
    expect(confirmRow(1), 'split 1 asks').not.toBeNull();
    expect(posts).toHaveLength(1);
    queue.push(s1(A));
    await pressYes(1);
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(paneEntries(0), 'the entry is let go where it is held').toEqual([]);
    expect(paneEntries(1)).toEqual([]);
    expect(notice(0)).toBeNull();
    queue.push(s1(A));
    await send(A, 0);
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(confirmRow(0)).toBeNull();
  });
});

const roleRefused = () => json(409, { error: 'role refused', code: 'ROLE_LAUNCH_REFUSED', roleRefusal: 'not-confirmed', sendOutcome: 'not_sent' });
const fenceNotSent = () => json(409, { error: 'target changed', code: 'SEND_TARGET_CHANGED', reason: 'target-gone', sendOutcome: 'not_sent' });
const n1NotSent = () => json(400, { error: 'model refused', code: 'model_refused', sendOutcome: 'not_sent' });

/** How a confirmed resend of A ends without arriving (asked and ［送り直す］ pressed on the terminal surface). */
const UNARRIVED_ENDINGS: Array<[string, () => Promise<void>]> = [
  ['its answer is N1 400 not_sent (the row fails: error)', async () => {
    queue.push(n1NotSent);
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
  }],
  ['the role refusal (409 roleRefusal, the text back)', async () => {
    queue.push(roleRefused);
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
  }],
  ['the fence’s 409 SEND_TARGET_CHANGED not_sent (the text handed back)', async () => {
    queue.push(fenceNotSent);
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
  }],
  ['refused offline (unknown again, not queued), its row discarded and the text not back', async () => {
    goOffline();
    await pressYes();
    expect(posts).toHaveLength(1);
    await discardRefusedResend();
    goOnline();
    await flush(400);
    expect(posts).toHaveLength(1);
  }],
];

describe('[#4638 S15 t3 T-γ・I-2′ 3] a confirmed resend that ends without arriving takes its yes with it (μ7)', () => {
  it.each(UNARRIVED_ENDINGS)('%s; then the chat surface sends A (S1): the entry stays (R-j (3)); back, A is asked', async (_name, end) => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    expect(confirmRow()).not.toBeNull();
    await end();
    const before = posts.length;
    await toggleSurface();
    type(A);
    queue.push(s1(A));
    await pressEnter();
    // A text the fence handed back asks about its To first; answered yes (the To is not what is tested).
    const band = composer().queryByTestId('message-input-retarget-confirm-yes');
    if (band) {
      await act(async () => {
        fireEvent.click(band);
      });
      await flush();
    }
    await waitFor(() => expect(posts).toHaveLength(before + 1));
    await flush();
    expect(paneEntries(), 'an unconfirmed delivery while A’s first row is unknown').toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await toggleSurface();
    expectNoticeFor(A);
    type(A);
    await pressEnter();
    expect(confirmRow(), 'A is asked').not.toBeNull();
    expect(posts).toHaveLength(before + 1);
  });
});

describe('[#4638 S15 t3 T-δ・I-2′ 4] the confirmed resend through the brief choice (the awaited road) lets the entry go on S1 (μ8)', () => {
  it('A unknown → A asked → ［送り直す］ → the brief question → a choice, S1: the entry goes; the next A is sent at once', async () => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    expect(confirmRow()).not.toBeNull();
    fetchStartPreviewMock.mockResolvedValue(SHOWN);
    await pressYes();
    expect(posts).toHaveLength(1);
    queue.push(s1(A));
    await act(async () => {
      fireEvent.click(await screen.findByTestId('session-start-brief-decline'));
    });
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
    expect(paneEntries(), 'the confirmed resend arrived').toEqual([]);
    expect(notice()).toBeNull();
    fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(confirmRow()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// S15 t5 (reinstruct-4638-term-s15-t5.md, review-4638-s15-b.md): the four survivors bound — V02 (a
// sub-instance's entry is written for its own To), S07 (the brief choice takes the yes, also when it
// stops early), R16 (the brief choice lets go in the key that holds the item), R08 (a confirmed resend
// of another split's item also lets go this split's own entry).
// ---------------------------------------------------------------------------

const TARGET_CLAUDE_2 = `${WT}\u0000claude-2`;

describe('[#4638 S15 t5 V02・I-1・I-2] a split whose To is a sub-instance (claude-2): its unknown is its own To’s', () => {
  it('A unknown on claude-2: the notice with A; Enter of A asks, POST +0; ［送り直す］ +1 (new key, claude-2); delivered: the entry goes', async () => {
    await renderPane({ instanceId: 'claude-2' });
    await sentUnknown(A);
    expect(posts[0]!.instanceId).toBe('claude-2');
    expect(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE_2 }]);
    expectNoticeFor(A);
    await send(A);
    await expectAskedThenOneMore(A);
    expect(posts.at(-1)!.instanceId).toBe('claude-2');
    await flush();
    expect(paneEntries(), 'the confirmed resend arrived').toEqual([]);
    expect(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(confirmRow()).toBeNull();
  });

  it('(control) a split of the primary instance of the same worktree: claude-2’s unknown A is not asked about; sent at once', async () => {
    render(
      <>
        <Pane splitIndex={0} instanceId="claude-2" />
        <Pane splitIndex={1} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
    await sentUnknown(A);
    expect(paneEntries(0)).toEqual([{ text: A, target: TARGET_CLAUDE_2 }]);
    expect(notice(1)).toBeNull();
    queue.push(s1(A));
    await send(A, 1);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(confirmRow(1)).toBeNull();
    expect(posts[1]!.instanceId).toBeUndefined();
  });
});

/** How the brief choice of a confirmed resend of A ends without sending it (the yes it took must go). */
const BRIEF_CHOICE_ENDINGS: Array<[string, SendAnswer]> = [
  ['N1 400 not_sent', n1NotSent],
  ['the role refusal (409 roleRefusal)', roleRefused],
];

describe('[#4638 S15 t5 S07・I-2′ 2] the brief choice takes the yes it was carried: a choice that does not send lets it go', () => {
  it.each(BRIEF_CHOICE_ENDINGS)('A unknown → ［送り直す］ → the brief question → a choice answered %s; Enter of A: the question is seen, POST +0', async (_name, answer) => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    expect(confirmRow()).not.toBeNull();
    fetchStartPreviewMock.mockResolvedValue(SHOWN);
    await pressYes();
    expect(posts).toHaveLength(1);
    queue.push(answer);
    await act(async () => {
      fireEvent.click(await screen.findByTestId('session-start-brief-decline'));
    });
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(screen.queryByTestId('session-start-brief-decline'), 'the choice is made: the question closed').toBeNull();
    fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
    if (textarea().value !== A) type(A);
    await pressEnter();
    // A text handed back asks about its To first; answered yes (the To is not what is tested).
    const band = composer().queryByTestId('message-input-retarget-confirm-yes');
    if (band) {
      await act(async () => {
        fireEvent.click(band);
      });
      await flush();
    }
    expect(confirmRow(), 'A is asked').not.toBeNull();
    expect(confirmRow()).toHaveTextContent(JA.resendConfirm);
    expect(posts, 'A is not POSTed without its own question').toHaveLength(2);
  });
});

describe('[#4638 S15 t5 R16・I-2′ 4] the brief choice lets go the item in the key that holds it (another split’s)', () => {
  it('split 0’s A unknown; split 1 asks about it → ［送り直す］ → the brief question → a choice, S1: split 0’s entry goes; split 0’s next A is sent at once', async () => {
    const twoSplits = () => (
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} />
      </>
    );
    const first = render(twoSplits());
    await screen.findByTestId('split-composer-1');
    await flush();
    await sentUnknown(A);
    expect(paneEntries(0)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    first.unmount();
    await flush();
    render(twoSplits());
    await screen.findByTestId('split-composer-1');
    await flush();
    await send(A, 1);
    expect(confirmRow(1), 'split 1 asks').not.toBeNull();
    fetchStartPreviewMock.mockResolvedValue(SHOWN);
    await pressYes(1);
    expect(posts).toHaveLength(1);
    queue.push(s1(A));
    await act(async () => {
      fireEvent.click(await screen.findByTestId('session-start-brief-decline'));
    });
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect(posts[1]!.operationKey).not.toBe(posts[0]!.operationKey);
    expect(paneEntries(0), 'the entry is let go where it is held').toEqual([]);
    expect(paneEntries(1)).toEqual([]);
    expect(notice(0)).toBeNull();
    fetchStartPreviewMock.mockResolvedValue(NOT_SHOWN);
    queue.push(s1(A));
    await send(A, 0);
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(confirmRow(0)).toBeNull();
  });
});

describe('[#4638 S15 t5 R08・I-2′ 3] a confirmed resend of another split’s item, delivered: this split’s own entry of it goes too', () => {
  async function renderTwo(): Promise<void> {
    render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
  }

  it('split 1 confirms split 0’s A; while it is on its way another tab writes A into split 1’s value (no live row of A in split 1); S1: both entries go', async () => {
    await renderTwo();
    await sentUnknown(A);
    await send(A, 1);
    expect(confirmRow(1), 'split 1 asks about split 0’s A').not.toBeNull();
    const resend = held();
    queue.push(resend.answer);
    await pressYes(1);
    await waitFor(() => expect(posts).toHaveLength(2));
    const valueKey = getDraftValueKey(getSplitDraftKey(WT, 1));
    const newValue = JSON.stringify({ v: 1, text: '', tags: [], unknown: null, sendMark: [{ text: A, target: TARGET_CLAUDE, via: 'pane' }] });
    act(() => {
      window.localStorage.setItem(valueKey, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key: valueKey, newValue, oldValue: null, storageArea: window.localStorage }));
    });
    await flush();
    expect(paneEntries(1)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await resend.settle(s1(A));
    await flush();
    expect(paneEntries(0), 'the item asked about goes where it is held').toEqual([]);
    expect(paneEntries(1), 'this split’s own entry of the same text and To goes too').toEqual([]);
    queue.push(s1(A));
    await send(A, 1);
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(confirmRow(1)).toBeNull();
  });

  it('(control) split 1’s own earlier A still on its way at the delivery, answered unknown after it: its entry is written and stays; A is asked', async () => {
    await renderTwo();
    const own = held();
    queue.push(own.answer);
    await send(A, 1);
    await waitFor(() => expect(posts).toHaveLength(1));
    queue.push(u1);
    await send(A, 0);
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    await send(A, 1);
    expect(confirmRow(1), 'split 1 asks about split 0’s A').not.toBeNull();
    queue.push(s1(A));
    await pressYes(1);
    await waitFor(() => expect(posts).toHaveLength(3));
    await flush();
    expect(paneEntries(0)).toEqual([]);
    await own.settle(u1);
    expect(paneEntries(1), 'the live row’s unknown came after the delivery: it stays').toEqual([{ text: A, target: TARGET_CLAUDE }]);
    expectNoticeFor(A, 1);
    await send(A, 1);
    expect(confirmRow(1), 'A is asked').not.toBeNull();
    expect(posts).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// #4962 R3: the person removes a notice after checking
// ---------------------------------------------------------------------------

describe('[#4962 R3] the person removes a notice after checking', () => {
  const removeButton = (text: string, split = 0) =>
    composer(split).queryByRole('button', { name: JA.removeAria.replace('{text}', text) });
  async function remove(text: string, split = 0): Promise<void> {
    const button = removeButton(text, split);
    expect.soft(button, 'the remove button').not.toBeNull();
    if (button !== null) {
      await act(async () => {
        fireEvent.click(button);
      });
      await flush();
    }
  }

  it('M-a: A unknown → ［消す］: the entry and notice go, the notice stays gone, A’s Enter sends', async () => {
    const view = await renderPane();
    await sentUnknown(A);
    await remove(A);
    expect.soft(document.activeElement).toBe(textarea());
    expect.soft(paneEntries()).toEqual([]);
    expect.soft(notice()).toBeNull();
    expect.soft(posts).toHaveLength(1);
    view.unmount();
    await renderPane();
    expect.soft(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect.soft(posts).toHaveLength(2);
    expect.soft(confirmRow()).toBeNull();
  });

  it('M-b: both unknown → B’s ［消す］: only A stays, its notice is up, B’s button is gone, POST stays 2', async () => {
    await renderPane();
    await bothUnknown();
    expect.soft(removeButton(A)).not.toBeNull();
    expect.soft(removeButton(B)).not.toBeNull();
    await remove(B);
    expect.soft(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    expectNoticeFor(A);
    expect.soft(removeButton(B)).toBeNull();
    expect.soft(posts).toHaveLength(2);
  });

  it('M-c: A unknown → type “typed after” → ［消す］: the typed text stays, POST stays 1', async () => {
    await renderPane();
    await sentUnknown(A);
    type('typed after');
    await flush();
    await remove(A);
    expect.soft(textarea().value).toBe('typed after');
    expect.soft(posts).toHaveLength(1);
  });

  it('M-d: A unknown → A’s Enter asks → A’s ［消す］: the question closes, A stays, the next Enter sends', async () => {
    await renderPane();
    await sentUnknown(A);
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await remove(A);
    expect.soft(confirmRow()).toBeNull();
    expect.soft(textarea().value).toBe(A);
    expect.soft(posts).toHaveLength(1);
    queue.push(s1(A));
    await pressEnter();
    await waitFor(() => expect(posts).toHaveLength(2));
    expect.soft(posts).toHaveLength(2);
  });

  it('M-e: both unknown → A’s Enter asks → B’s ［消す］: A’s question stays, only A stays, POST 2', async () => {
    await renderPane();
    await bothUnknown();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await remove(B);
    expect.soft(confirmRow()).not.toBeNull();
    expect.soft(paneEntries()).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    expect.soft(posts).toHaveLength(2);
    await expectAskedThenOneMore(A);
  });

  it('M-f: the same seat’s two splits: split 1 has no ［消す］ for split 0’s A, split 0 has one', async () => {
    render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} instanceId="claude" />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
    await sentUnknown(A);
    await send(A, 1);
    expect.soft(confirmRow(1), 'split 1 asks').not.toBeNull();
    expect.soft(removeButton(A, 1)).toBeNull();
    expect.soft(removeButton(A, 0)).not.toBeNull();
  });

  it('M-g: A dropped → offline Enter asks → ［送り直す］ refused → the first key’s row ends both rows and the entry', async () => {
    await renderPane();
    queue.push(dropped);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    goOffline();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    expect.soft(posts).toHaveLength(1);
    await pressYes();
    expect.soft(posts).toHaveLength(1);
    act(() => {
      server.set([{ id: 'srv-a', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [posts[0]?.operationKey ?? 'no key'] }]);
    });
    await flush();
    expect.soft(paneEntries()).toEqual([]);
    await toggleSurface();
    const rows = screen.queryAllByTestId(`row-${A}`);
    expect.soft(rows).toHaveLength(1);
  });
});

describe('[#4962 R3] what lets a notice go: every key of it', () => {
  function storePaneValue(
    split: number,
    entries: Array<{ text: string; target: string; operationKeys?: string[] }>,
    notify = false,
  ): void {
    const valueKey = getDraftValueKey(getSplitDraftKey(WT, split));
    const newValue = JSON.stringify({
      v: 1,
      text: '',
      tags: [],
      unknown: null,
      sendMark: entries.map((entry) => ({ ...entry, via: 'pane' })),
    });
    const write = () => window.localStorage.setItem(valueKey, newValue);
    if (notify) {
      act(() => {
        write();
        window.dispatchEvent(new StorageEvent('storage', { key: valueKey, newValue, oldValue: null, storageArea: window.localStorage }));
      });
    } else {
      write();
    }
  }

  function storedPaneKeys(text: string, split = 0): string[] {
    const raw = window.localStorage.getItem(getDraftValueKey(getSplitDraftKey(WT, split)));
    if (raw === null) return [];
    const sendMark = (JSON.parse(raw) as { sendMark?: unknown }).sendMark;
    const list = Array.isArray(sendMark) ? sendMark : [];
    const found = list.find(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { text?: unknown }).text === text &&
        (entry as { via?: unknown }).via === 'pane',
    );
    const keys = found === undefined ? undefined : (found as { operationKeys?: unknown }).operationKeys;
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [];
  }

  it('V1: one of two keys visible: the notice stays and the confirmed resend row exists; A asks again', async () => {
    await renderPane();
    const first = held();
    queue.push(first.answer, dropped);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    await first.settle(dropped);
    await flush();
    // A key not visible here also stands for one outside the history window.
    const keys = posts.map((post) => post.operationKey);
    expect.soft(storedPaneKeys(A)).toHaveLength(2);
    expect.soft(storedPaneKeys(A)).toEqual(expect.arrayContaining(keys));
    expect.soft(notice()).not.toBeNull();
    act(() => {
      server.set([{ id: 'srv-first', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [keys[0] ?? 'no key'] }]);
    });
    await flush();
    expect.soft(notice()).not.toBeNull();
    goOffline();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await pressYes();
    await flush();
    expect.soft(posts).toHaveLength(2);
    expect.soft(notice()).not.toBeNull();
    await toggleSurface();
    expect(screen.queryAllByTestId(`row-${A}`).filter((r) => r.getAttribute('data-optimistic') === 'unknown')).toHaveLength(2);
    await toggleSurface();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    expect.soft(posts).toHaveLength(2);
  });

  it('V2: reopened with two keys stored and one visible: the notice stays and A asks again', async () => {
    storePaneValue(0, [{ text: A, target: TARGET_CLAUDE, operationKeys: [FIRST, OTHER_KEY] }]);
    await renderPane();
    expect.soft(notice()).not.toBeNull();
    act(() => {
      server.set([{ id: 'srv-first', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [FIRST] }]);
    });
    await flush();
    expect.soft(notice()).not.toBeNull();
    goOffline();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await pressYes();
    await flush();
    expect.soft(posts).toHaveLength(0);
    expect.soft(notice()).not.toBeNull();
    await toggleSurface();
    expect(screen.queryAllByTestId(`row-${A}`).filter((r) => r.getAttribute('data-optimistic') === 'unknown')).toHaveLength(1);
    await toggleSurface();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    expect.soft(posts).toHaveLength(0);
  });

  it('V3: split 0’s notice with two keys one visible; split 1 confirms it and is refused: split 0’s notice stays', async () => {
    storePaneValue(0, [{ text: A, target: TARGET_CLAUDE, operationKeys: [FIRST, OTHER_KEY] }]);
    render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
    act(() => {
      server.set([{ id: 'srv-first', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [FIRST] }]);
    });
    await flush();
    expect.soft(notice(0)).not.toBeNull();
    await send(A, 1);
    expect.soft(confirmRow(1)).not.toBeNull();
    queue.push(n1NotSent);
    await pressYes(1);
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush();
    expect.soft(notice(0)).not.toBeNull();
    expect.soft(storedPaneKeys(A, 0)).toEqual([FIRST, OTHER_KEY]);
  });

  it('V4: another send of the same text arrives after A is discarded: the notice stays and A asks', async () => {
    await renderPane();
    const first = held();
    const second = held();
    queue.push(first.answer, second.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    await first.settle(dropped);
    await flush();
    expect.soft(notice()).not.toBeNull();
    await toggleSurface();
    expect.soft(screen.queryAllByTestId(`row-${A}`).length).toBeGreaterThanOrEqual(1);
    const discard = screen.queryAllByTestId(`discard-${A}`)[0];
    expect.soft(discard).toBeDefined();
    if (discard) {
      await act(async () => {
        fireEvent.click(discard);
      });
    }
    await flush();
    const afterDiscard = screen.queryAllByTestId(`row-${A}`).map((row) => row.getAttribute('data-optimistic'));
    expect.soft(afterDiscard.filter((state) => state === 'sending')).toHaveLength(1);
    expect.soft(afterDiscard.filter((state) => state === 'unknown')).toHaveLength(0);
    await toggleSurface();
    expect.soft(notice()).not.toBeNull();
    await second.settle(s1(A));
    await flush(50);
    expect.soft(notice()).not.toBeNull();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    expect.soft(posts).toHaveLength(2);
  });

  it('V5: two keys, A’s row discarded, then only B’s key row visible: the notice stays', async () => {
    await renderPane();
    const first = held();
    const second = held();
    queue.push(first.answer, second.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    await first.settle(dropped);
    await second.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A)).toHaveLength(2);
    await toggleSurface();
    const discard = screen.queryAllByTestId(`discard-${A}`)[0];
    expect.soft(discard).toBeDefined();
    if (discard) {
      await act(async () => {
        fireEvent.click(discard);
      });
    }
    await flush();
    await toggleSurface();
    const keys = posts.map((post) => post.operationKey);
    act(() => {
      server.set([{ id: 'srv-b-key', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [keys[1] ?? 'no key'] }]);
    });
    await flush();
    expect.soft(notice()).not.toBeNull();
    act(() => {
      server.set([
        { id: 'srv-a-key', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 900), messageType: 'normal', archived: false, operationKeys: [keys[0] ?? 'no key'] },
        { id: 'srv-b-key', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [keys[1] ?? 'no key'] },
      ]);
    });
    await flush();
    // A’s row was discarded by the person: nothing clears the notice, so it stays (the extra side of the limit).
    expect.soft(notice()).not.toBeNull();
  });

  it('V6: the same text twice unknown; the first key’s row leaves the notice; both keys’ rows clear it and the next A sends at once', async () => {
    await renderPane();
    const first = held();
    queue.push(first.answer, dropped);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    await first.settle(dropped);
    await flush();
    const keys = posts.map((post) => post.operationKey);
    expect.soft(storedPaneKeys(A)).toHaveLength(2);
    expect.soft(storedPaneKeys(A)).toEqual(expect.arrayContaining(keys));
    expect.soft(notice()).not.toBeNull();
    act(() => {
      server.set([{ id: 'srv-first', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [keys[0] ?? 'no key'] }]);
    });
    await flush();
    expect.soft(notice()).not.toBeNull();
    act(() => {
      server.set([
        { id: 'srv-first', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [keys[0] ?? 'no key'] },
        { id: 'srv-second', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1100), messageType: 'normal', archived: false, operationKeys: [keys[1] ?? 'no key'] },
      ]);
    });
    await flush();
    expect.soft(paneEntries()).toEqual([]);
    expect.soft(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(3));
    expect.soft(confirmRow()).toBeNull();
    expect.soft(posts).toHaveLength(3);
  });

  it('V7: a legacy notice without keys clears when the same text’s in-flight send arrives', async () => {
    await renderPane();
    const inFlight = held();
    queue.push(inFlight.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    storePaneValue(0, [{ text: A, target: TARGET_CLAUDE }], true);
    await flush();
    expect.soft(paneEntries(0)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    await inFlight.settle(s1(A));
    await flush(50);
    expect.soft(paneEntries(0)).toEqual([]);
  });

  it('V8 (known limit): a legacy notice gains the dropped send’s key and that key’s row clears it', async () => {
    await renderPane();
    const inFlight = held();
    queue.push(inFlight.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    storePaneValue(0, [{ text: A, target: TARGET_CLAUDE }], true);
    await flush();
    expect.soft(paneEntries(0)).toEqual([{ text: A, target: TARGET_CLAUDE }]);
    expect.soft(storedPaneKeys(A)).toEqual([]);
    expect.soft(confirmRow()).toBeNull();
    await inFlight.settle(dropped);
    await flush();
    const key = posts[0]?.operationKey ?? 'no key';
    expect.soft(storedPaneKeys(A)).toEqual([key]);
    expect.soft(confirmRow()).toBeNull();
    act(() => {
      server.set([{ id: 'srv-a', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [key] }]);
    });
    await flush();
    expect.soft(paneEntries(0)).toEqual([]);
  });

  it('V9: the notice looks only at the items of the same text and target; other items keep their keys', async () => {
    await renderPane();
    const inFlight = held();
    queue.push(inFlight.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    storePaneValue(
      0,
      [
        { text: A, target: TARGET_CLAUDE_2, operationKeys: [FIRST] },
        { text: B, target: TARGET_CLAUDE, operationKeys: [OTHER_KEY] },
      ],
      true,
    );
    await flush();
    await inFlight.settle(dropped);
    await flush();
    const key = posts[0]?.operationKey ?? 'no key';
    const storedMarks = (): unknown => {
      const raw = window.localStorage.getItem(getDraftValueKey(getSplitDraftKey(WT, 0)));
      return raw === null ? null : (JSON.parse(raw) as { sendMark?: unknown }).sendMark;
    };
    expect(storedMarks()).toEqual([
      { text: A, target: TARGET_CLAUDE_2, via: 'pane', operationKeys: [FIRST] },
      { text: B, target: TARGET_CLAUDE, via: 'pane', operationKeys: [OTHER_KEY] },
      { text: A, target: TARGET_CLAUDE, via: 'pane', operationKeys: [key] },
    ]);
    act(() => {
      server.set([{ id: 'srv-a', worktreeId: WT, role: 'user', content: A, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false, operationKeys: [key] }]);
    });
    await flush();
    expect(storedMarks()).toEqual([
      { text: A, target: TARGET_CLAUDE_2, via: 'pane', operationKeys: [FIRST] },
      { text: B, target: TARGET_CLAUDE, via: 'pane', operationKeys: [OTHER_KEY] },
    ]);
  });

  /** One user row of the history carrying `key` (the K1 / K2 rows of the dropped sends). */
  function historyRowWithKey(id: string, key: string) {
    return {
      id,
      worktreeId: WT,
      role: 'user' as const,
      content: A,
      timestamp: new Date(Date.now() + 1000),
      messageType: 'normal' as const,
      archived: false,
      operationKeys: [key],
    };
  }

  /**
   * V10's way up to the K1 row: A (K1) and D (K2) held; A dropped → notice [K1]; same text asked and
   * confirmed, C (K3) held; D dropped → notice [K1, K2]; C refused (N1 not_sent); K1 row drawn.
   */
  async function throughK1Row(): Promise<{ k1: string; k2: string }> {
    await renderPane();
    const first = held();
    const second = held();
    queue.push(first.answer, second.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    const k1 = posts[0]?.operationKey ?? 'no key';
    const k2 = posts[1]?.operationKey ?? 'no key';
    await first.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([k1]);
    expect.soft(notice()).not.toBeNull();
    const third = held();
    queue.push(third.answer);
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(3));
    await second.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([k1, k2]);
    await third.settle(n1NotSent);
    await flush();
    act(() => {
      server.set([historyRowWithKey('srv-k1', k1)]);
    });
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([k1, k2]);
    return { k1, k2 };
  }

  it('V10: C ends by the first send’s key, but the notice [K1, K2] stays and the same text is asked again', async () => {
    const { k1, k2 } = await throughK1Row();
    await toggleSurface();
    expect.soft(screen.queryAllByTestId(`row-${A}`).filter((row) => row.getAttribute('data-optimistic') === 'unknown')).toHaveLength(1);
    await toggleSurface();
    expect.soft(storedPaneKeys(A)).toEqual([k1, k2]);
    expect.soft(notice()).not.toBeNull();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    expect.soft(posts).toHaveLength(3);
  });

  it('V11: drawing K2’s row after V10 lets the notice go; the next same text is sent without asking', async () => {
    const { k1, k2 } = await throughK1Row();
    act(() => {
      server.set([historyRowWithKey('srv-k1', k1), historyRowWithKey('srv-k2', k2)]);
    });
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([]);
    expect.soft(notice()).toBeNull();
    queue.push(s1(A));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(4));
    expect.soft(confirmRow()).toBeNull();
    expect.soft(posts).toHaveLength(4);
  });

  it('V12: two splits — split 0’s notice [K1, K2] stays when split 1’s confirmed resend C is refused and K1 arrives', async () => {
    render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
    const first = held();
    const second = held();
    queue.push(first.answer, second.answer);
    await send(A, 0);
    await waitFor(() => expect(posts).toHaveLength(1));
    await send(A, 0);
    await waitFor(() => expect(posts).toHaveLength(2));
    const k1 = posts[0]?.operationKey ?? 'no key';
    const k2 = posts[1]?.operationKey ?? 'no key';
    await first.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A, 0)).toEqual([k1]);
    expect.soft(notice(0)).not.toBeNull();
    await send(A, 1);
    expect.soft(confirmRow(1)).not.toBeNull();
    const third = held();
    queue.push(third.answer);
    await pressYes(1);
    await waitFor(() => expect(posts).toHaveLength(3));
    await second.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A, 0)).toEqual([k1, k2]);
    await third.settle(n1NotSent);
    await flush();
    act(() => {
      server.set([historyRowWithKey('srv-k1', k1)]);
    });
    await flush();
    expect.soft(storedPaneKeys(A, 0)).toEqual([k1, k2]);
    expect.soft(notice(0)).not.toBeNull();
    expect.soft(notice(1)).toBeNull();
    await send(A, 0);
    expect.soft(confirmRow(0)).not.toBeNull();
    expect.soft(posts).toHaveLength(3);
  });

  it('V13: without D no key is added; C refused and the K1 row lets the notice go as before', async () => {
    await renderPane();
    const first = held();
    queue.push(first.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    const k1 = posts[0]?.operationKey ?? 'no key';
    await first.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([k1]);
    const third = held();
    queue.push(third.answer);
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(2));
    await third.settle(n1NotSent);
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([k1]);
    act(() => {
      server.set([historyRowWithKey('srv-k1', k1)]);
    });
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([]);
    expect.soft(notice()).toBeNull();
  });

  it('V14: same as V10 but C is answered 201: the notice [K1, K2] stays and the next same text is asked', async () => {
    await renderPane();
    const first = held();
    const second = held();
    queue.push(first.answer, second.answer);
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(1));
    await send(A);
    await waitFor(() => expect(posts).toHaveLength(2));
    const k1 = posts[0]?.operationKey ?? 'no key';
    const k2 = posts[1]?.operationKey ?? 'no key';
    await first.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([k1]);
    const third = held();
    queue.push(third.answer);
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await pressYes();
    await waitFor(() => expect(posts).toHaveLength(3));
    await second.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A)).toEqual([k1, k2]);
    await third.settle(s1(A));
    await flush(50);
    expect.soft(storedPaneKeys(A)).toEqual([k1, k2]);
    expect.soft(notice()).not.toBeNull();
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    expect.soft(posts).toHaveLength(3);
  });

  it('V15: the brief choice road — a key added while the brief dialog is up keeps the notice after the 201', async () => {
    storePaneValue(0, [{ text: A, target: TARGET_CLAUDE, operationKeys: [FIRST] }]);
    await renderPane();
    expect.soft(notice()).not.toBeNull();
    fetchStartPreviewMock.mockResolvedValue(SHOWN);
    await send(A);
    expect.soft(confirmRow()).not.toBeNull();
    await pressYes();
    await waitFor(() => expect(screen.queryByTestId('session-start-brief-dialog')).not.toBeNull());
    expect.soft(posts).toHaveLength(0);
    storePaneValue(0, [{ text: A, target: TARGET_CLAUDE, operationKeys: [FIRST, OTHER_KEY] }], true);
    await flush();
    queue.push(s1(A));
    await act(async () => {
      fireEvent.click(screen.getByTestId('session-start-brief-decline'));
    });
    await waitFor(() => expect(posts).toHaveLength(1));
    await flush(50);
    expect.soft(posts).toHaveLength(1);
    expect.soft(storedPaneKeys(A)).toEqual([FIRST, OTHER_KEY]);
    expect.soft(notice()).not.toBeNull();
  });

  it('V16: two splits — split 1’s notice [K2] stays when C is refused and K1 arrives; next A there is asked', async () => {
    render(
      <>
        <Pane splitIndex={0} />
        <Pane splitIndex={1} />
      </>,
    );
    await screen.findByTestId('split-composer-1');
    await flush();
    const dSend = held();
    queue.push(dSend.answer);
    await send(A, 1);
    await waitFor(() => expect(posts).toHaveLength(1));
    const kD = posts[0]?.operationKey ?? 'no key';
    const aSend = held();
    queue.push(aSend.answer);
    await send(A, 0);
    await waitFor(() => expect(posts).toHaveLength(2));
    const kA = posts[1]?.operationKey ?? 'no key';
    await aSend.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A, 0)).toEqual([kA]);
    expect.soft(notice(0)).not.toBeNull();
    await send(A, 1);
    expect.soft(confirmRow(1)).not.toBeNull();
    const cSend = held();
    queue.push(cSend.answer);
    await pressYes(1);
    await waitFor(() => expect(posts).toHaveLength(3));
    await dSend.settle(dropped);
    await flush();
    expect.soft(storedPaneKeys(A, 1)).toEqual([kD]);
    expect.soft(notice(1)).not.toBeNull();
    await cSend.settle(n1NotSent);
    await flush();
    expect.soft(storedPaneKeys(A, 0)).toEqual([kA]);
    expect.soft(storedPaneKeys(A, 1)).toEqual([kD]);
    expect.soft(notice(0)).not.toBeNull();
    expect.soft(notice(1)).not.toBeNull();
    act(() => {
      server.set([historyRowWithKey('srv-k1', kA)]);
    });
    await flush();
    expect.soft(storedPaneKeys(A, 0)).toEqual([]);
    expect.soft(notice(0)).toBeNull();
    expect.soft(storedPaneKeys(A, 1)).toEqual([kD]);
    expect.soft(notice(1)).not.toBeNull();
    await send(A, 1);
    expect.soft(confirmRow(1)).not.toBeNull();
    expect.soft(posts).toHaveLength(3);
  });
});
