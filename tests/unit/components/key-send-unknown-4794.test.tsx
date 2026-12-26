/**
 * Issue #4794: a key send whose answer is missing (`sendOutcome: 'unknown'`, no `code`, a non-JSON
 * 5xx, a 409 `SEND_OPERATION_IN_PROGRESS`, or no reply at all) is read by all seven readers as
 * "delivery unknown" — never as "failed, try again". The table is
 * `./key-send-unknown-4794.oracle.ts` (one `it` per reader × reply).
 *
 * The seven readers, driven through their own screens / hooks:
 *  - `approval-phone-screen`  `useWorktreeDetailController.handlePromptRespond` (`/prompt-response`),
 *    rendered through `WorktreeDetailRefactored` (the phone sheet);
 *  - `approval-phone-respond` `WorktreeDetailRefactored.handleMobilePromptRespond` (`/respond`), an
 *    approval named by id;
 *  - `approval-pc-split`      `TerminalSplitPaneContent.handlePromptRespond` (the PC split);
 *  - `plan-review`            `PlanReviewControls.post`;
 *  - `direct-input-pc`        `DirectInputBar` with the real `useDirectInput` hook;
 *  - `special-keys`           `useSpecialKeys` (the real hook, wrapped in the real ToastProvider);
 *  - `interrupt`              `InterruptButton` (the real button).
 *
 * Toasts go through the REAL `ToastProvider` and `Toast` (never a `useToast` mock) and are counted
 * from the screen (every reader, the PC direct-input bar included, sits under it); the clock is
 * faked for the 3 s lifetime and the 200 ms exit animation.
 * next-intl is backed by the real `ja` dictionaries (locales/ja) through a translator that is a new
 * function on every render — the J6 contract（返す関数は同じ物のまま・読み直しは本文を待たない）is held to.
 *
 * Below the table are the extra rows: one notice per (worktree, target), replacement while showing
 * or closing, special keys with a named instance (`claude-2`) and across two targets, direct-input
 * clearing on the next keystroke and on an ordinary 500, the J6 refresh timing（読み直しは本文を待たない）on a failed answer
 * whose body never resolves, and the real ja/en dictionary checks.
 * Added: the boundary table for `isUnknownDeliveryReply` (nine rows); the rows where a throw after
 * a 2xx must not read as unknown; and the row where two spellings of the same target (omitted vs
 * the primary name) must still share one notice.
 *
 * The page's gate (`fetchForHandoffPage`) is the real one, wrapped: a `gate-refused` row rejects
 * with the real `HandoffPageOperationRefusedError` before `fetch` (nothing leaves). The same
 * wrapper counts its calls and can throw synchronously on the n-th call for one row (reset for
 * every other row before and after it).
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildStructuredPromptData,
  STRUCTURED_DECISION_OPTIONS,
  type StructuredPromptFacts,
} from '@/lib/session/structured-prompt';
import type { AgentInstance } from '@/lib/cli-tools/types';
import { isUnknownDeliveryReply } from '@/lib/prompt-response-outcome';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  DELIVERY_BOUNDARY_ROWS,
  FORBIDDEN_RESEND_WORDS,
  NEW_MESSAGES,
  READERS,
  REPLY_IDS,
  REPLY_LABELS,
  REPLIES,
  keySendMayHaveArrived,
  tableOracle,
  type Observed,
  type ReaderSpec,
  type ReplyId,
  type ToastShown,
} from './key-send-unknown-4794.oracle';

beforeAll(() => installRadixJsdomPolyfills());

const { useTerminalPanePollingMock, useSplitMessagesMock, gate } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
  gate: { refuses: false, calls: 0, throwSyncOnCall: 0 },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4794',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => true, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true, width: 288, isMobileDrawerOpen: false,
    toggle: vi.fn(), setWidth: vi.fn(), openMobileDrawer: vi.fn(), closeMobileDrawer: vi.fn(),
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
// The split's panel hands back whatever it was given (as `prompt-response-outcome-3292/pc-split`);
// the phone's sheet is the real `MobilePromptSheet`, not this.
vi.mock('@/components/worktree/PromptPanel', () => ({
  PromptPanel: ({ visible, onRespond }: { visible: boolean; onRespond: (answer: string) => Promise<void> }) =>
    visible ? <button type="button" data-testid="prompt-panel" onClick={() => { void onRespond('1'); }} /> : null,
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: (...args: unknown[]) => useTerminalPanePollingMock(...args),
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: (...args: unknown[]) => useSplitMessagesMock(...args),
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));
// Real ja dictionaries, with a translator that is a new function on every render (as the suite's
// test mock is): a hook that lists `t` in a useCallback dependency breaks the invariant J6（返す関数は同じ物のまま） here.
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  const real = createRealIntlMock('ja');
  return {
    ...real,
    useTranslations: (namespace?: string) => {
      const translate = real.useTranslations(namespace);
      return (key: string, params?: Record<string, string | number>) => translate(key, params);
    },
  };
});
// The real gate, wrapped: a row that says the gate refuses gets its real refusal, before `fetch`.
vi.mock('@/lib/handoff/page-owner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/page-owner')>();
  const registration = await import('@/lib/handoff/page-registration');
  return {
    ...actual,
    fetchForHandoffPage: (...args: Parameters<typeof actual.fetchForHandoffPage>) => {
      gate.calls += 1;
      if (gate.throwSyncOnCall > 0 && gate.calls === gate.throwSyncOnCall) {
        throw new Error('fetchForHandoffPage threw synchronously');
      }
      if (gate.refuses) return Promise.reject(new registration.HandoffPageOperationRefusedError());
      return actual.fetchForHandoffPage(...args);
    },
  };
});

import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { PlanReviewControls } from '@/components/worktree/PlanReviewControls';
import { DirectInputBar } from '@/components/worktree/DirectInputBar';
import { InterruptButton } from '@/components/worktree/InterruptButton';
import { useSpecialKeys } from '@/hooks/useSpecialKeys';
import { ToastProvider, useToast } from '@/components/common/Toast';

const WORKTREE_ID = 'wt-4794';
const DECISION_ID = 'per_4794probePermission0000000';
const COMMENT = 'tighten step 2';
const SETTLE_MS = 150;
const NO_RESEND_WINDOW_MS = 10_000;

const APPROVAL = buildStructuredPromptData(WORKTREE_ID, {
  source: 'notification',
  message: 'edit hello.txt',
  toolName: 'edit',
  decisionOptions: STRUCTURED_DECISION_OPTIONS,
  decisionId: DECISION_ID,
  patterns: ['*'],
} as StructuredPromptFacts);
const YES_NO = { type: 'yes_no', question: 'Overwrite hello.txt?', status: 'pending', options: ['yes', 'no'] };
const CHOICE = {
  type: 'multiple_choice',
  question: 'Do you want to proceed?',
  status: 'pending',
  options: [
    { number: 1, label: 'Yes', isDefault: true },
    { number: 2, label: 'No', isDefault: false },
  ],
};

const WORKTREE = {
  id: WORKTREE_ID,
  name: 'fix/4794',
  path: '/tmp/wt',
  repositoryPath: '/tmp/repo',
  repositoryName: 'CommandMate',
  selectedAgents: ['claude', 'codex'],
  agentInstances: [
    { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
    { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 1 },
  ],
  sessionStatusByCli: {
    claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
    codex: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
  },
};

const clearPrompt = vi.fn();
const refresh = vi.fn(() => Promise.resolve());
const setPromptAnswering = vi.fn();

function pane(promptVisible: boolean): Record<string, unknown> {
  return {
    terminal: {
      output: 'row 1\nrow 2', realtimeSnippet: 'row 2', isRunning: true, isThinking: false,
      sessionStatus: 'waiting', isSelectionListActive: false, isPagerActive: false,
      isDismissablePanelActive: false, isUnclassifiedActive: false, composerText: '', attaching: false,
      autoScroll: true,
    },
    prompt: promptVisible
      ? { visible: true, data: CHOICE, messageId: 'prompt-4794', answering: false }
      : { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering,
    clearPrompt,
    refresh,
  };
}

const WARNING_CLAUDE: ToastShown = { type: 'warning', text: keySendMayHaveArrived('claude') };

// ---------------------------------------------------------------------------------------------
// The real dictionaries (the words are read from locales/, not from a key-echo mock)

const LOCALES_DIR = path.resolve(__dirname, '../../../locales');

function readLocaleNamespace(locale: 'ja' | 'en', namespace: string): Record<string, unknown> {
  const file = path.join(LOCALES_DIR, locale, `${namespace}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function jaPromptText(key: string): string {
  const prompt = readLocaleNamespace('ja', 'prompt');
  const value = prompt[key];
  if (typeof value !== 'string') throw new Error(`locales/ja/prompt.json has no string at "${key}"`);
  return value;
}

function localeWorktreeText(locale: 'ja' | 'en', dotted: string): string {
  const value = dotted
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
      readLocaleNamespace(locale, 'worktree'),
    );
  if (typeof value !== 'string') throw new Error(`locales/${locale}/worktree.json has no string at "${dotted}"`);
  return value;
}

// ---------------------------------------------------------------------------------------------
// Replies, toasts and inline notices

function jsonReply(status: number, body: unknown, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    redirected: false,
    url: '',
    headers: {
      get: (name: string) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => body,
  } as unknown as Response;
}

function textReply(status: number, text: string, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    redirected: false,
    url: '',
    headers: {
      get: (name: string) => (String(name).toLowerCase() === 'content-type' ? 'text/plain' : null),
    },
    text: async () => text,
    json: async () => JSON.parse(text) as unknown,
  } as unknown as Response;
}

/** What the POST gets (a row's reply), as `fetch` returns it. */
function replyFor(reply: ReplyId): Promise<Response> {
  const spec = REPLIES[reply];
  if (spec.kind === 'json') return Promise.resolve(jsonReply(spec.status, spec.body));
  if (spec.kind === 'text') return Promise.resolve(textReply(spec.status, spec.text));
  // `no-reply` (and, only if the gate failed to refuse, `gate-refused`) is a rejected fetch.
  return Promise.reject(new TypeError('Failed to fetch'));
}

function isAnswerPost(url: string, init?: RequestInit): boolean {
  return init?.method === 'POST' && (url.endsWith('/prompt-response') || url.endsWith('/respond'));
}

/** The toast roots currently in the real ToastProvider's container, in order. */
function toastElements(): HTMLElement[] {
  const container = document.querySelector('[data-testid="toast-container"]');
  if (!container) return [];
  return Array.from(container.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
}

/** The toasts on screen: how many, their types, and their full text. */
function readToasts(): ToastShown[] {
  return toastElements().flatMap((item) => {
    const icon = item.querySelector('[data-testid^="toast-icon-"]');
    const rawType = icon?.getAttribute('data-testid')?.replace('toast-icon-', '');
    if (rawType === 'success' || rawType === 'error' || rawType === 'warning' || rawType === 'info') {
      const text =
        item.querySelector('p')?.textContent ??
        item.querySelector('[data-testid="toast-action-button"]')?.textContent ??
        '';
      return [{ type: rawType, text }];
    }
    return [];
  });
}

function planReviewSentence(): string | null {
  const error = screen.queryByTestId('plan-review-error');
  return error?.querySelector('p')?.textContent ?? null;
}

function directInputSentence(): string | null {
  return screen.queryByTestId('direct-input-error')?.textContent ?? null;
}

// ---------------------------------------------------------------------------------------------
// Timing: the clock is faked only for the press and after, never while the screen mounts.

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/**
 * Advance in 50 ms steps (and the remainder): each `advance` is its own `act`, so a render that
 * starts mid-way (the 3 s auto-dismiss) arms its 200 ms exit timer before the rest of the clock moves.
 */
async function advanceInSteps(ms: number): Promise<void> {
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(50, remaining);
    await advance(step);
    remaining -= step;
  }
}

async function pressThenAdvance(press: () => void, ms: number): Promise<void> {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  press();
  await advance(ms);
}

/**
 * Capture what is visible right after the press, then let the whole no-resend window (10 s) pass
 * on the faked clock and count the POSTs at its end (a retry a reader scheduled lands here).
 */
async function finishObservation(
  refreshes: number,
  inline: string | null,
  posts: () => number,
): Promise<Observed> {
  const toasts = readToasts();
  await advance(NO_RESEND_WINDOW_MS - SETTLE_MS);
  return { toasts, inline, posts: posts(), refreshes };
}

// ---------------------------------------------------------------------------------------------
// Readers

function SplitHarness() {
  const { showToast } = useToast();
  const claude: AgentInstance = { id: 'claude', cliTool: 'claude', alias: 'claude', order: 0 };
  return (
    <TerminalSplitPaneContent
      worktreeId={WORKTREE_ID}
      splitIndex={0}
      cliToolId="claude"
      availableInstances={[claude]}
      onInstanceChange={vi.fn()}
      onFocus={vi.fn()}
      autoYes={{ onToggle: vi.fn() }}
      history={{ showToast }}
    />
  );
}

/**
 * R1/R2: the phone's detail screen (controller `/prompt-response`, or sheet `/respond` by id).
 *
 * `/current-output` is read both by the answer's own refresh and by the controller's periodic poll
 * (every 2 s or 5 s). The clock is faked before render so that the poll, too, runs on the fake
 * clock; after the button is ready we advance in 100 ms steps (up to 6 s) until one periodic
 * `/current-output` read arrives, and start counting only right after it. The next periodic read is
 * at least 2 s away, so it cannot land in the 150 ms window of the press's own refresh. The press
 * itself only calls `advance(SETTLE_MS)` — `pressThenAdvance` would call `vi.useFakeTimers` again
 * and throw away the screen's clock.
 */
async function observePhone(respond: boolean, reply: ReplyId): Promise<Observed> {
  useTerminalPanePollingMock.mockReturnValue(pane(false));
  let answered = false;
  let counting = false;
  let refreshes = 0;
  let waitingForPeriodic = false;
  let periodicRead = false;
  const posted: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (isAnswerPost(url, init)) {
        posted.push(url);
        answered = true;
        return replyFor(reply);
      }
      if (url.includes('/current-output')) {
        if (waitingForPeriodic) periodicRead = true;
        if (counting) refreshes += 1;
        if (answered) return Promise.resolve(jsonReply(503, {}));
        return Promise.resolve(
          jsonReply(200, {
            isRunning: true, fullOutput: 'row 1\nrow 2', realtimeSnippet: 'row 2', thinking: false,
            sessionStatus: 'waiting', isSelectionListActive: false, isPagerActive: false,
            isUnclassifiedActive: false, isPromptWaiting: true,
            promptData: respond ? APPROVAL : YES_NO,
          }),
        );
      }
      if (url.includes('/auto-yes')) {
        return Promise.resolve(jsonReply(200, { instances: { claude: { enabled: false, expiresAt: null } } }));
      }
      if (url.includes('/messages')) return Promise.resolve(jsonReply(200, []));
      if (url.includes('/tasks')) return Promise.resolve(jsonReply(200, { tasks: [] }));
      if (url.includes('/verify/runs')) return Promise.resolve(jsonReply(200, { runs: [] }));
      return Promise.resolve(jsonReply(200, WORKTREE));
    }),
  );

  vi.useFakeTimers({ shouldAdvanceTime: true });

  render(
    <ToastProvider>
      <WorktreeDetailRefactored worktreeId={WORKTREE_ID} />
    </ToastProvider>,
  );
  await screen.findByTestId('mobile-more-actions-button');
  const button = respond
    ? await screen.findByTestId('mobile-structured-decision-option-1')
    : await screen.findByRole('button', { name: jaPromptText('yes') });
  await waitFor(() => expect(button).toBeEnabled());

  waitingForPeriodic = true;
  for (let waited = 0; !periodicRead && waited < 6_000; waited += 100) {
    await advance(100);
  }
  waitingForPeriodic = false;
  if (!periodicRead) {
    throw new Error('observePhone: the periodic /current-output read did not arrive within 6 s');
  }

  gate.refuses = reply === 'gate-refused';
  counting = true;
  fireEvent.click(button);
  await advance(SETTLE_MS);
  const observedRefreshes = refreshes;
  return finishObservation(observedRefreshes, null, () => posted.length);
}

/** R3: the PC split's prompt panel. */
async function observeSplit(reply: ReplyId): Promise<Observed> {
  clearPrompt.mockClear();
  refresh.mockClear();
  setPromptAnswering.mockClear();
  refresh.mockImplementation(() => Promise.resolve());
  useTerminalPanePollingMock.mockReturnValue(pane(true));
  const posted: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (isAnswerPost(url, init)) {
        posted.push(url);
        return replyFor(reply);
      }
      return new Promise(() => {});
    }),
  );
  render(
    <ToastProvider>
      <SplitHarness />
    </ToastProvider>,
  );
  const panel = await screen.findByTestId('prompt-panel');
  gate.refuses = reply === 'gate-refused';
  await pressThenAdvance(() => fireEvent.click(panel), SETTLE_MS);
  await waitFor(() => expect(setPromptAnswering).toHaveBeenLastCalledWith(false));
  return finishObservation(refresh.mock.calls.length, null, () => posted.length);
}

/** R4: Command Code's plan review controls (the notice is its own inline error line). */
async function observePlanReview(reply: ReplyId): Promise<Observed> {
  const onKeysSent = vi.fn();
  const posted: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (isAnswerPost(url, init)) {
        posted.push(url);
        return replyFor(reply);
      }
      return new Promise(() => {});
    }),
  );
  render(
    <ToastProvider>
      <PlanReviewControls worktreeId={WORKTREE_ID} cliToolId="command-code" onKeysSent={onKeysSent} />
    </ToastProvider>,
  );
  fireEvent.change(screen.getByTestId('plan-review-comment-input'), { target: { value: COMMENT } });
  gate.refuses = reply === 'gate-refused';
  await pressThenAdvance(() => fireEvent.click(screen.getByTestId('plan-review-submit')), SETTLE_MS);
  await waitFor(() => expect(screen.getByTestId('plan-review-submit')).not.toBeDisabled());
  const inline = planReviewSentence();
  return finishObservation(onKeysSent.mock.calls.length, inline, () => posted.length);
}

/** R5: the PC direct-input bar (`DirectInputBar` with the real `useDirectInput`). */
async function observeDirectInput(reply: ReplyId): Promise<Observed> {
  const onKeysSent = vi.fn();
  const posted: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        posted.push(url);
        return replyFor(reply);
      }
      return new Promise(() => {});
    }),
  );
  render(
    <ToastProvider>
      <DirectInputBar
        worktreeId={WORKTREE_ID}
        cliToolId="claude"
        onKeysSent={onKeysSent}
        onClose={vi.fn()}
      />
    </ToastProvider>,
  );
  const input = screen.getByTestId('direct-input-capture');
  gate.refuses = reply === 'gate-refused';
  await pressThenAdvance(() => fireEvent.keyDown(input, { key: 'a' }), SETTLE_MS);
  const inline = directInputSentence();
  return finishObservation(onKeysSent.mock.calls.length, inline, () => posted.length);
}

function ToastWrapper({ children }: { children: React.ReactNode }) {
  return <ToastProvider>{children}</ToastProvider>;
}

/** R6: `useSpecialKeys`, with the real ToastProvider so its notice is counted on screen. */
async function observeSpecialKeys(reply: ReplyId): Promise<Observed> {
  const onKeysSent = vi.fn();
  const posted: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        posted.push(url);
        return replyFor(reply);
      }
      return new Promise(() => {});
    }),
  );
  const { result } = renderHook(
    () => useSpecialKeys(WORKTREE_ID, 'claude', undefined, onKeysSent),
    { wrapper: ToastWrapper },
  );
  gate.refuses = reply === 'gate-refused';
  await pressThenAdvance(() => {
    act(() => {
      result.current(['C-c']);
    });
  }, SETTLE_MS);
  return finishObservation(onKeysSent.mock.calls.length, null, () => posted.length);
}

/** R7: the interrupt button. */
async function observeInterrupt(reply: ReplyId): Promise<Observed> {
  const onInterrupt = vi.fn();
  const posted: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        posted.push(url);
        return replyFor(reply);
      }
      return new Promise(() => {});
    }),
  );
  render(
    <ToastProvider>
      <InterruptButton worktreeId={WORKTREE_ID} cliToolId="claude" onInterrupt={onInterrupt} />
    </ToastProvider>,
  );
  gate.refuses = reply === 'gate-refused';
  await pressThenAdvance(() => fireEvent.click(screen.getByTestId('interrupt-button')), SETTLE_MS);
  return finishObservation(onInterrupt.mock.calls.length, null, () => posted.length);
}

function observe(reader: ReaderSpec, reply: ReplyId): Promise<Observed> {
  switch (reader.id) {
    case 'approval-phone-screen':
      return observePhone(false, reply);
    case 'approval-phone-respond':
      return observePhone(true, reply);
    case 'approval-pc-split':
      return observeSplit(reply);
    case 'plan-review':
      return observePlanReview(reply);
    case 'direct-input-pc':
      return observeDirectInput(reply);
    case 'special-keys':
      return observeSpecialKeys(reply);
    case 'interrupt':
      return observeInterrupt(reply);
    default:
      throw new Error(`test: unknown reader ${JSON.stringify(reader)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// The table: 7 readers × 13 replies

describe('[#4794] the table (reader × reply)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
    gate.refuses = false;
    gate.calls = 0;
    gate.throwSyncOnCall = 0;
    clearPrompt.mockClear();
    refresh.mockClear();
    refresh.mockImplementation(() => Promise.resolve());
    setPromptAnswering.mockClear();
    useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
    // The readers log a request that got no reply; that line is not the result.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    gate.refuses = false;
    gate.calls = 0;
    gate.throwSyncOnCall = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
  });

  defineTableTest<Observed>({
    name: '[#4794] seven readers × thirteen replies: unknown delivery says so and never urges a resend',
    axes: {
      reader: {
        values: READERS,
        neutral: READERS[0],
        label: (value) => (value as ReaderSpec).label,
        alike: [
          {
            value: READERS[1],
            reason: '同じ readPromptResponseReply を通る承認の読み手。期待（知らせ・POST・読み直し）は R1 と同じ（入口ごとの見せ方と字・不変条件 J1: 7 つの読み手が同じ答えの読みをする）',
          },
          {
            value: READERS[2],
            reason: '同じ readPromptResponseReply を通る承認の読み手。期待（知らせ・POST・読み直し）は R1 と同じ（入口ごとの見せ方と字・不変条件 J1: 7 つの読み手が同じ答えの読みをする）',
          },
        ],
      },
      reply: {
        values: REPLY_IDS,
        neutral: 'answered-200',
        label: (value) => REPLY_LABELS[value as ReplyId],
      },
    },
    oracle: tableOracle,
    run: (row) => observe(row.reader as ReaderSpec, row.reply as ReplyId),
  });
});

// ---------------------------------------------------------------------------------------------
// The boundary of isUnknownDeliveryReply itself (no screen, the predicate called directly)

describe('[#4794] 判定の境目（isUnknownDeliveryReply）', () => {
  it.each(DELIVERY_BOUNDARY_ROWS.map((row) => [row.name, row] as const))('%s', (_name, { status, body, expected }) => {
    expect(isUnknownDeliveryReply(status, body)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------------------------
// Extra rows (表と足す行): one notice per (worktree, target), replaced in place

function stubUnknownPosts(): string[] {
  const posted: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push(String(input));
        return replyFor('unknown-500');
      }
      return new Promise(() => {});
    }),
  );
  return posted;
}

function SpecialKeysActor({
  worktreeId,
  cliToolId,
  instanceId,
  onKeysSent,
  testId,
}: {
  worktreeId: string;
  cliToolId: 'claude';
  instanceId?: string;
  onKeysSent: () => void;
  testId: string;
}) {
  const sendKeys = useSpecialKeys(worktreeId, cliToolId, instanceId, onKeysSent);
  return <button type="button" data-testid={testId} onClick={() => sendKeys(['C-c'])} />;
}

function SpecialKeysAndInterrupt({
  worktreeId,
  cliToolId,
  instanceId,
  interruptInstanceId,
  onKeysSent,
  onInterrupt,
}: {
  worktreeId: string;
  cliToolId: 'claude';
  instanceId?: string;
  interruptInstanceId?: string;
  onKeysSent: () => void;
  onInterrupt: () => void;
}) {
  const sendKeys = useSpecialKeys(worktreeId, cliToolId, instanceId, onKeysSent);
  return (
    <>
      <button type="button" data-testid="special-press" onClick={() => sendKeys(['C-c'])} />
      <InterruptButton
        worktreeId={worktreeId}
        cliToolId={cliToolId}
        instanceId={interruptInstanceId ?? instanceId}
        onInterrupt={onInterrupt}
      />
    </>
  );
}

describe('[#4794] 足す行: 同じ宛先の知らせは 1 つ（入れ替え）', () => {
  beforeEach(() => {
    gate.refuses = false;
    gate.calls = 0;
    gate.throwSyncOnCall = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    gate.refuses = false;
    gate.calls = 0;
    gate.throwSyncOnCall = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('特殊キーを続けて 5 回押し、全部不明 → 知らせ 1 つ。返す関数は同じ物のまま（J6）', async () => {
    const posted = stubUnknownPosts();
    const onKeysSent = vi.fn();
    const { result } = renderHook(
      () => useSpecialKeys(WORKTREE_ID, 'claude', undefined, onKeysSent),
      { wrapper: ToastWrapper },
    );
    const first = result.current;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    for (let i = 0; i < 5; i += 1) {
      act(() => result.current(['C-c']));
      await advance(20);
    }
    await advance(SETTLE_MS);
    expect(result.current).toBe(first);
    expect({
      toasts: readToasts(),
      posts: posted.length,
      refreshes: onKeysSent.mock.calls.length,
    }).toEqual({
      toasts: [WARNING_CLAUDE],
      posts: 5,
      refreshes: 5,
    });
  });

  it('同じ宛先の特殊キーと中断が同時に不明 → 1 つ', async () => {
    const posted = stubUnknownPosts();
    const onKeysSent = vi.fn();
    const onInterrupt = vi.fn();
    render(
      <ToastProvider>
        <SpecialKeysAndInterrupt
          worktreeId={WORKTREE_ID}
          cliToolId="claude"
          onKeysSent={onKeysSent}
          onInterrupt={onInterrupt}
        />
      </ToastProvider>,
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByTestId('special-press'));
    fireEvent.click(screen.getByTestId('interrupt-button'));
    await advance(SETTLE_MS);
    expect({
      toasts: readToasts(),
      posts: posted.length,
      refreshes: onKeysSent.mock.calls.length + onInterrupt.mock.calls.length,
    }).toEqual({
      toasts: [WARNING_CLAUDE],
      posts: 2,
      refreshes: 1,
    });
  });

  it('claude-2 の特殊キーと中断が同時に不明 → 1 つ、字の宛先は claude-2', async () => {
    const posted = stubUnknownPosts();
    const onKeysSent = vi.fn();
    const onInterrupt = vi.fn();
    render(
      <ToastProvider>
        <SpecialKeysAndInterrupt
          worktreeId={WORKTREE_ID}
          cliToolId="claude"
          instanceId="claude-2"
          onKeysSent={onKeysSent}
          onInterrupt={onInterrupt}
        />
      </ToastProvider>,
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByTestId('special-press'));
    fireEvent.click(screen.getByTestId('interrupt-button'));
    await advance(SETTLE_MS);
    expect({
      toasts: readToasts(),
      posts: posted.length,
      refreshes: onKeysSent.mock.calls.length + onInterrupt.mock.calls.length,
    }).toEqual({
      toasts: [{ type: 'warning', text: keySendMayHaveArrived('claude-2') }],
      posts: 2,
      refreshes: 1,
    });
  });

  it('claude と claude-2 の特殊キーが同時に不明 → 2 つ、字の宛先が違う', async () => {
    const posted = stubUnknownPosts();
    const onClaude = vi.fn();
    const onClaude2 = vi.fn();
    render(
      <ToastProvider>
        <div data-testid="special-claude-face">
          <SpecialKeysActor
            worktreeId={WORKTREE_ID}
            cliToolId="claude"
            instanceId="claude"
            onKeysSent={onClaude}
            testId="special-claude"
          />
        </div>
        <div data-testid="special-claude2-face">
          <SpecialKeysActor
            worktreeId={WORKTREE_ID}
            cliToolId="claude"
            instanceId="claude-2"
            onKeysSent={onClaude2}
            testId="special-claude-2"
          />
        </div>
      </ToastProvider>,
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(within(screen.getByTestId('special-claude-face')).getByTestId('special-claude'));
    await advance(20);
    fireEvent.click(within(screen.getByTestId('special-claude2-face')).getByTestId('special-claude-2'));
    await advance(SETTLE_MS);
    expect({
      toasts: readToasts(),
      posts: posted.length,
      refreshes: onClaude.mock.calls.length + onClaude2.mock.calls.length,
    }).toEqual({
      toasts: [
        { type: 'warning', text: keySendMayHaveArrived('claude') },
        { type: 'warning', text: keySendMayHaveArrived('claude-2') },
      ],
      posts: 2,
      refreshes: 2,
    });
  });

  it('2 つの面（宛先）が同時に不明 → 2 つで、字の宛先が違う', async () => {
    const posted = stubUnknownPosts();
    const onA = vi.fn();
    const onB = vi.fn();
    render(
      <ToastProvider>
        <div data-testid="face-a">
          <InterruptButton worktreeId={WORKTREE_ID} cliToolId="claude" instanceId="claude" onInterrupt={onA} />
        </div>
        <div data-testid="face-b">
          <InterruptButton worktreeId={WORKTREE_ID} cliToolId="claude" instanceId="claude-2" onInterrupt={onB} />
        </div>
      </ToastProvider>,
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(within(screen.getByTestId('face-a')).getByTestId('interrupt-button'));
    await advance(20);
    fireEvent.click(within(screen.getByTestId('face-b')).getByTestId('interrupt-button'));
    await advance(SETTLE_MS);
    expect({
      toasts: readToasts(),
      posts: posted.length,
      refreshes: onA.mock.calls.length + onB.mock.calls.length,
    }).toEqual({
      toasts: [
        { type: 'warning', text: keySendMayHaveArrived('claude') },
        { type: 'warning', text: keySendMayHaveArrived('claude-2') },
      ],
      posts: 2,
      refreshes: 0,
    });
  });

  it('同じ宛先の名前で worktree だけが違う 2 つが不明 → 2 つ', async () => {
    const posted = stubUnknownPosts();
    const onA = vi.fn();
    const onB = vi.fn();
    render(
      <ToastProvider>
        <div data-testid="wt-a">
          <InterruptButton worktreeId="wt-4794-a" cliToolId="claude" onInterrupt={onA} />
        </div>
        <div data-testid="wt-b">
          <InterruptButton worktreeId="wt-4794-b" cliToolId="claude" onInterrupt={onB} />
        </div>
      </ToastProvider>,
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(within(screen.getByTestId('wt-a')).getByTestId('interrupt-button'));
    await advance(20);
    fireEvent.click(within(screen.getByTestId('wt-b')).getByTestId('interrupt-button'));
    await advance(SETTLE_MS);
    expect({
      toasts: readToasts(),
      posts: posted.length,
      refreshes: onA.mock.calls.length + onB.mock.calls.length,
    }).toEqual({
      toasts: [WARNING_CLAUDE, WARNING_CLAUDE],
      posts: 2,
      refreshes: 0,
    });
  });

  it('消えた後にまた不明 → 1 つ', async () => {
    const posted = stubUnknownPosts();
    render(
      <ToastProvider>
        <InterruptButton worktreeId={WORKTREE_ID} cliToolId="claude" />
      </ToastProvider>,
    );
    const button = screen.getByTestId('interrupt-button');
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(1);
    expect(readToasts()).toEqual([WARNING_CLAUDE]);
    await advanceInSteps(3_300); // past the 3 s lifetime + 200 ms exit animation
    expect(toastElements()).toHaveLength(0);
    fireEvent.click(button);
    await advance(1);
    expect(readToasts()).toEqual([WARNING_CLAUDE]);
    expect(posted).toHaveLength(2);
  });

  it('閉じる動きの間（3 秒＋200ms の出口）の不明は見えて、3 秒を数え直す', async () => {
    const posted = stubUnknownPosts();
    render(
      <ToastProvider>
        <InterruptButton worktreeId={WORKTREE_ID} cliToolId="claude" />
      </ToastProvider>,
    );
    const button = screen.getByTestId('interrupt-button');
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(1);
    expect(toastElements()).toHaveLength(1);
    await advanceInSteps(3_000); // auto-dismiss at 3 s, the 200 ms exit starts (still in the DOM)
    const exiting = toastElements();
    expect(exiting).toHaveLength(1);
    expect(exiting[0].className).toContain('animate-out');

    fireEvent.click(button); // during the exit window (exit ends 200 ms after the auto-dismiss)
    await advance(1);
    const replaced = toastElements();
    expect(replaced).toHaveLength(1);
    expect(replaced[0].className).toContain('animate-slide-in');
    expect(replaced[0].className).not.toContain('animate-out');

    await advanceInSteps(2_500); // the old one would be gone at 3200; the new one (due 3000) is visible
    expect(readToasts()).toEqual([WARNING_CLAUDE]);
    await advanceInSteps(900); // past the second's 3 s + 200 ms exit
    expect(toastElements()).toHaveLength(0);
    expect(posted).toHaveLength(2);
  });

  it('出ている間に不明 → 1 つで、3 秒を数え直す', async () => {
    const posted = stubUnknownPosts();
    render(
      <ToastProvider>
        <InterruptButton worktreeId={WORKTREE_ID} cliToolId="claude" />
      </ToastProvider>,
    );
    const button = screen.getByTestId('interrupt-button');
    vi.useFakeTimers();
    fireEvent.click(button);
    await advance(1);
    await advanceInSteps(2_000); // still showing: its 3 s end (3000) is ahead
    expect(toastElements()).toHaveLength(1);
    fireEvent.click(button); // past the 1 s debounce
    await advance(1);
    const one = toastElements();
    expect(one).toHaveLength(1);
    expect(one[0].className).not.toContain('animate-out');

    await advanceInSteps(1_350); // the first would be gone at 3200; the second is visible
    expect(toastElements()).toHaveLength(1);
    expect(readToasts()).toEqual([WARNING_CLAUDE]);
    await advanceInSteps(1_150); // still within the second's 3 s (ends 3000 after it was shown)
    expect(toastElements()).toHaveLength(1);
    await advanceInSteps(900); // past its 3 s + 200 ms exit
    expect(toastElements()).toHaveLength(0);
    expect(posted).toHaveLength(2);
  });

  it('直接入力で不明の後に打つ → 字が消える（次の 1 打で、答えを待たず）', async () => {
    const posted: string[] = [];
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted.push(String(input));
          call += 1;
          if (call === 1) return replyFor('unknown-500');
          return new Promise<Response>(() => {});
        }
        return new Promise(() => {});
      }),
    );
    const onKeysSent = vi.fn();
    render(
      <ToastProvider>
        <DirectInputBar
          worktreeId={WORKTREE_ID}
          cliToolId="claude"
          onKeysSent={onKeysSent}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );
    const input = screen.getByTestId('direct-input-capture');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.keyDown(input, { key: 'a' });
    await advance(SETTLE_MS);
    expect(directInputSentence()).toBe(NEW_MESSAGES.ja.directInput);

    fireEvent.keyDown(input, { key: 'b' });
    await advance(10);
    expect(directInputSentence()).toBeNull();
    expect(readToasts()).toEqual([]);
    expect(posted).toHaveLength(2);
    expect(onKeysSent).not.toHaveBeenCalled();
  });

  it('直接入力で、不明の後の 1 打がふつうの 500 で失敗 → 字は directInput.error', async () => {
    const replies: ReplyId[] = ['unknown-500', 'failed-500'];
    let call = 0;
    const posted: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted.push(String(input));
          const reply = replies[Math.min(call, replies.length - 1)];
          call += 1;
          return replyFor(reply);
        }
        return new Promise(() => {});
      }),
    );
    const onKeysSent = vi.fn();
    render(
      <ToastProvider>
        <DirectInputBar
          worktreeId={WORKTREE_ID}
          cliToolId="claude"
          onKeysSent={onKeysSent}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );
    const input = screen.getByTestId('direct-input-capture');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.keyDown(input, { key: 'a' });
    await advance(SETTLE_MS);
    expect(directInputSentence()).toBe(NEW_MESSAGES.ja.directInput);

    fireEvent.keyDown(input, { key: 'b' });
    await advance(SETTLE_MS);
    expect(directInputSentence()).toBe(localeWorktreeText('ja', 'directInput.error'));
    expect(readToasts()).toEqual([]);
    expect(posted).toHaveLength(2);
    expect(onKeysSent).not.toHaveBeenCalled();
  });

  it('中断が 200 で、onInterrupt が投げる → 不明と言わない', async () => {
    const posted: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted.push(String(input));
          return replyFor('answered-200');
        }
        return new Promise(() => {});
      }),
    );
    const onInterrupt = vi.fn((): void => {
      throw new Error('onInterrupt failed');
    });
    render(
      <ToastProvider>
        <InterruptButton worktreeId={WORKTREE_ID} cliToolId="claude" onInterrupt={onInterrupt} />
      </ToastProvider>,
    );
    await pressThenAdvance(() => fireEvent.click(screen.getByTestId('interrupt-button')), SETTLE_MS);
    expect({ toasts: readToasts(), posts: posted.length, onInterrupt: onInterrupt.mock.calls.length }).toEqual({
      toasts: [],
      posts: 1,
      onInterrupt: 1,
    });
  });

  it('直接入力が 200 の後に、次の送りが投げる → 字は directInput.error', async () => {
    const posted: string[] = [];
    let settleFirst: ((response: Response) => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted.push(String(input));
          if (posted.length === 1) {
            return new Promise<Response>((resolve) => {
              settleFirst = resolve;
            });
          }
          return replyFor('answered-200');
        }
        return new Promise(() => {});
      }),
    );
    const onKeysSent = vi.fn();
    render(
      <ToastProvider>
        <DirectInputBar
          worktreeId={WORKTREE_ID}
          cliToolId="claude"
          onKeysSent={onKeysSent}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );
    const input = screen.getByTestId('direct-input-capture');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    gate.calls = 0;
    gate.throwSyncOnCall = 2;
    fireEvent.keyDown(input, { key: 'a' }); // 1 打目: 答えを保留したまま
    fireEvent.keyDown(input, { key: 'b' }); // 2 打目: 列に入る
    await act(async () => {
      settleFirst?.(jsonReply(200, { success: true })); // 1 打目に 200 → 次の送りが 2 回目で同期に投げる
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
    });
    expect({
      inline: directInputSentence(),
      toasts: readToasts(),
      posts: posted.length,
    }).toEqual({
      inline: localeWorktreeText('ja', 'directInput.error'),
      toasts: [],
      posts: 1,
    });
  });

  it('宛先を省いた特殊キーと、主の名を渡した中断が同時に不明 → 1 つ', async () => {
    const posted = stubUnknownPosts();
    const onKeysSent = vi.fn();
    const onInterrupt = vi.fn();
    render(
      <ToastProvider>
        <SpecialKeysAndInterrupt
          worktreeId={WORKTREE_ID}
          cliToolId="claude"
          interruptInstanceId="claude"
          onKeysSent={onKeysSent}
          onInterrupt={onInterrupt}
        />
      </ToastProvider>,
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByTestId('special-press'));
    fireEvent.click(screen.getByTestId('interrupt-button'));
    await advance(SETTLE_MS);
    expect({
      toasts: readToasts(),
      posts: posted.length,
      refreshes: onKeysSent.mock.calls.length + onInterrupt.mock.calls.length,
    }).toEqual({
      toasts: [{ type: 'warning', text: keySendMayHaveArrived('claude') }],
      posts: 2,
      refreshes: 1,
    });
  });
});

// ---------------------------------------------------------------------------------------------
// 不変条件 J6（返す関数は同じ物のまま・読み直しは本文を待たない）: special keys' function identity and refresh timing

describe('[#4794] J6: useSpecialKeys keeps the same function and refreshes when it does today', () => {
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    gate.refuses = false;
    gate.calls = 0;
    gate.throwSyncOnCall = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('押した後の読み直しは、失敗の答え（500）でも本文を読むのを待たせない（本文が未解決でも 100ms 後に呼ぶ）', async () => {
    const onKeysSent = vi.fn();
    const fetchMock = vi.fn(
      () =>
        Promise.resolve({
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          json: () => new Promise<unknown>(() => {}),
        } as unknown as Response),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(
      () => useSpecialKeys(WORKTREE_ID, 'claude', undefined, onKeysSent),
      { wrapper: ToastWrapper },
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    act(() => result.current(['C-c']));
    await advance(SETTLE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onKeysSent).toHaveBeenCalledTimes(1);
    expect(readToasts()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// The new words, in the real ja/en dictionaries

describe('[#4794] 新しい字（locales/ja・locales/en の実物）', () => {
  it.each(['ja', 'en'] as const)('%s: directInput.mayHaveArrived と keySend.mayHaveArrived は約束の字のまま', (locale) => {
    const messages = readLocaleNamespace(locale, 'worktree') as {
      directInput?: Record<string, unknown>;
      keySend?: Record<string, unknown>;
    };
    expect(messages.directInput?.mayHaveArrived).toBe(NEW_MESSAGES[locale].directInput);
    expect(messages.keySend?.mayHaveArrived).toBe(NEW_MESSAGES[locale].keySend);
  });

  it('新しい字は日英の両方に在り、再送・再試行を勧める語を含まない', () => {
    for (const locale of ['ja', 'en'] as const) {
      const messages = readLocaleNamespace(locale, 'worktree') as {
        directInput?: Record<string, unknown>;
        keySend?: Record<string, unknown>;
      };
      for (const text of [messages.directInput?.mayHaveArrived, messages.keySend?.mayHaveArrived]) {
        expect(typeof text, `${locale} has the new word`).toBe('string');
        const lower = String(text).toLowerCase();
        for (const phrase of FORBIDDEN_RESEND_WORDS) {
          expect(lower, `${locale}: ${phrase}`).not.toContain(phrase.toLowerCase());
        }
      }
    }
  });
});
