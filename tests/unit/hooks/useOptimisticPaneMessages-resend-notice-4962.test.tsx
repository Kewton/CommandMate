/**
 * Issue #4962 R3: the notice a confirmed resend's answer gives — the earlier send had arrived, it arrived in
 * the previous session, or the server still cannot tell — shown once, in the day's language, on the PC split,
 * the phone and the `/sessions` tile. Also the draft mark the PC's first unknown writes (with its send key).
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { ChatMessage, Worktree } from '@/types/models';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

beforeAll(() => installRadixJsdomPolyfills());

const locale = vi.hoisted(() => ({ current: 'ja' }));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});
vi.mock('@/components/common/Toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/common/Toast')>();
  return { ...actual, useToast: () => toast };
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string; [key: string]: unknown }) =>
    React.createElement('a', { href, ...props }, children),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false, error: null,
    filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => <div data-testid="terminal-display" />,
}));
const chatSurface = vi.hoisted(() => ({
  latest: null as null | {
    messages: ChatMessage[];
    history?: {
      onRetryPending?: (tempId: string, options?: { confirmedResend?: boolean }) => void;
      onDiscardPending?: (tempId: string) => void;
    };
  },
}));
vi.mock('@/components/worktree/ChatSurface', () => ({
  ChatSurface: (props: {
    worktreeId: string;
    messages: ChatMessage[];
    history?: {
      onRetryPending?: (tempId: string, options?: { confirmedResend?: boolean }) => void;
      onDiscardPending?: (tempId: string) => void;
    };
  }) => {
    chatSurface.latest = props;
    return React.createElement(
      'div',
      { 'data-testid': `chat-surface-${props.worktreeId}` },
      props.messages.map((m) =>
        React.createElement('div', {
          key: m.id,
          'data-testid': 'row',
          'data-content': m.content,
          'data-optimistic': m.optimisticState ?? '',
        }),
      ),
    );
  },
}));
const useTerminalPanePollingMock = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: (...args: unknown[]) => useTerminalPanePollingMock(...args),
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));

import { useOptimisticPaneMessages } from '@/hooks/useOptimisticPaneMessages';
import { SessionTile } from '@/components/sessions/SessionTile';
import { getDraftValueKey, getSplitDraftKey } from '@/lib/drafts/message-draft';

const WT = 'wt-4962';
const BODY = 'please review the diff';
const DRAFT_KEY = getSplitDraftKey(WT, 0);
const EMPTY: ChatMessage[] = [];
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const lostAnswer = () =>
  new Response('<html>gateway timeout</html>', { status: 504, headers: { 'content-type': 'text/html' } });
type Answer = () => Response | Promise<Response>;
let answers: Answer[] = [];
let posts: Array<{ path: string; body: Record<string, unknown> }> = [];
const keyOf = (n: number) => String(posts[n]?.body.operationKey ?? 'no key');

function installFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === `/api/worktrees/${WT}/send` && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push({ path: url.pathname, body });
      return (answers.shift() ?? (() => json(200, {})))();
    }
    if (url.pathname === `/api/worktrees/${WT}/messages`) return json(200, []);
    if (url.pathname.endsWith('/start-preview')) return json(200, { ok: true, show: false, attended: false });
    return json(200, {});
  }));
}

const KINDS = [
  {
    id: 'arrived',
    answer: () => json(200, { id: 'srv-1', role: 'user', content: BODY, archived: false, replayed: true }),
    type: 'info',
    ja: '前の送信が届いていたので、もう一度は送っていません。履歴に見えない時は、前のセッションの履歴に在ります',
    en: "The earlier send had arrived, so it was not sent again. If you do not see it in the history, it is in the previous session's history",
  },
  {
    id: 'previous-session',
    answer: () => json(200, { id: 'srv-1', role: 'user', content: BODY, archived: true, replayed: true }),
    type: 'info',
    ja: '前の送信は、前のセッションに届いています。もう一度は送っていません。今のセッションへ送るときは、入力欄から送ってください',
    en: 'The earlier send arrived in the previous session, so it was not sent again. To send it to the current session, use the input box',
  },
  {
    id: 'still-unknown',
    answer: () => json(500, { error: 'x', sendOutcome: 'unknown', replayed: true }),
    type: 'warning',
    ja: '前の送信が届いたかは、サーバーでも分かりませんでした。ターミナルに無ければ、もう一度［送り直す］を押すと、新しい送信として送ります',
    en: 'The server could not tell whether the earlier send arrived either. If it is not in the terminal, press [Send again] once more to send it as a new message',
  },
] as const;

type Form = 'pc' | 'phone' | 'tile';
const FORMS: readonly Form[] = ['pc', 'phone', 'tile'];
const flush = (ms = 60) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
interface Started {
  resend: () => Promise<void>;
}

async function start(form: Form): Promise<Started> {
  if (form === 'tile') {
    const worktree = {
      id: WT, name: 'feature/test', path: '/path/to/wt', repositoryPath: '/path/to/repo', repositoryName: 'MyRepo',
      selectedAgents: ['claude'],
      agentInstances: [{ id: 'claude', cliTool: 'claude', alias: 'claude', order: 0 }],
    } as Worktree;
    render(<SessionTile worktree={worktree} enabled />);
    const composer = screen.getByTestId(`session-tile-composer-${WT}`);
    const textarea = within(composer).getByTestId('message-input-textarea');
    await act(async () => {
      fireEvent.change(textarea, { target: { value: BODY } });
      fireEvent.keyDown(textarea, { key: 'Enter' });
    });
    await waitFor(() =>
      expect(chatSurface.latest?.messages.some((m) => m.content === BODY && m.optimisticState === 'unknown')).toBe(true),
    );
    return {
      resend: async () => {
        const row = chatSurface.latest?.messages.find((m) => m.content === BODY && m.optimisticState === 'unknown');
        await act(async () => {
          chatSurface.latest?.history?.onRetryPending?.(row?.id ?? '', { confirmedResend: true });
        });
      },
    };
  }
  const view = renderHook(() =>
    useOptimisticPaneMessages({
      worktreeId: WT,
      serverMessages: EMPTY,
      onSent: () => undefined,
      retargetDraftKey: DRAFT_KEY,
      ...(form === 'pc' ? { recordUnknownMarks: true } : {}),
    }),
  );
  await act(async () => {
    view.result.current.sendOptimistic(BODY, { cliToolId: 'claude' });
  });
  await waitFor(() =>
    expect(view.result.current.pending.some((p) => p.content === BODY && p.status === 'unknown')).toBe(true),
  );
  return {
    resend: async () => {
      const row = view.result.current.pending.find((p) => p.content === BODY && p.status === 'unknown');
      await act(async () => {
        view.result.current.retry(row?.tempId ?? '', { confirmedResend: true });
      });
    },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  locale.current = 'ja';
  toast.showToast.mockReset();
  posts = [];
  answers = [];
  chatSurface.latest = null;
  installFetch();
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'output', realtimeSnippet: 'output', isRunning: true, isThinking: false, sessionStatus: 'ready',
      isSelectionListActive: false, isPagerActive: false, isDismissablePanelActive: false, isUnclassifiedActive: false,
      composerText: '', agentMode: 'unknown', startingSince: null, attaching: false, autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(), setPromptAnswering: vi.fn(), clearPrompt: vi.fn(), refresh: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('[#4962 R3] a resend answer’s notice, in three forms and two languages', () => {
  const n1Cases = FORMS.flatMap((form) =>
    KINDS.flatMap((kind) => (['ja', 'en'] as const).map((lang) => [form, kind.id, lang, kind] as const)),
  );
  it.each(n1Cases)('N-1 %s / %s / %s: the notice once, and both POSTs share the key', async (form, _id, lang, kind) => {
    locale.current = lang;
    answers = [lostAnswer, kind.answer];
    const started = await start(form);
    await started.resend();
    await waitFor(() => expect(posts).toHaveLength(2));
    await flush();
    expect.soft(toast.showToast.mock.calls).toEqual([[kind[lang], kind.type]]);
    expect.soft(posts).toHaveLength(2);
    expect.soft(keyOf(0)).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(keyOf(1)).toBe(keyOf(0));
  });

  it.each(FORMS)('N-2 %s: the first send alone, until unknown, shows no notice', async (form) => {
    answers = [lostAnswer];
    await start(form);
    await flush();
    expect.soft(toast.showToast.mock.calls).toEqual([]);
  });

  it('N-3 pc: the first unknown stores the send key in the draft sendMark', async () => {
    answers = [lostAnswer];
    await start('pc');
    await flush();
    const saved = JSON.parse(window.localStorage.getItem(getDraftValueKey(DRAFT_KEY)) ?? 'null') as {
      sendMark?: unknown;
    } | null;
    const key = keyOf(0);
    expect.soft(saved?.sendMark).toEqual([
      { text: BODY, target: WT + String.fromCharCode(0) + 'claude', via: 'pane', operationKeys: [key] },
    ]);
    expect.soft(key).toMatch(/^[0-9a-f]{32}$/);
  });

  it('N-4 phone: the first unknown stores nothing at the draft’s value', async () => {
    answers = [lostAnswer];
    await start('phone');
    await flush();
    expect.soft(window.localStorage.getItem(getDraftValueKey(DRAFT_KEY))).toBeNull();
  });
});
