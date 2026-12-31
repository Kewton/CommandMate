/**
 * The line an opened terminal shows while tmux does not answer (Issue #5036):
 * its words, where the PC split and the phone tab put it, the last row staying
 * in view, and nothing being disabled by it.
 *
 * The hook is mocked here; which answers raise the mark is pinned in
 * `tests/unit/hooks/terminal-unreadable-mark-5036.test.tsx`. jsdom has no
 * layout, so boxes and overlaps are `tests/e2e/terminal-unreadable-5036.spec.ts`.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import ja from '../../../../locales/ja/common.json';
import en from '../../../../locales/en/common.json';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { MobileTerminalTab } from '@/components/worktree/MobileTerminalTab';
import { TerminalUnreadableNotice } from '@/components/worktree/TerminalUnreadableNotice';
import {
  getMobileSurfaceModeStorageKey,
  getSplitSurfaceModeStorageKey,
} from '@/config/surface-mode-config';
import { formatConfirmedTime } from '@/lib/utils/held-status-time';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

beforeAll(() => installRadixJsdomPolyfills());

const locale = vi.hoisted(() => ({ current: 'ja' as 'ja' | 'en' }));
const translators = new Map<string, (key: string, params?: Record<string, string | number>) => string>();
vi.mock('next-intl', () => ({
  // `common` reads the real words; every other namespace answers its key.
  useTranslations: (namespace?: string) => {
    const scope = `${locale.current}:${namespace ?? ''}`;
    if (!translators.has(scope)) {
      const language = locale.current;
      translators.set(scope, (key, params) => {
        let text = namespace ? `${namespace}.${key}` : key;
        if (namespace === 'common') {
          const found = key
            .split('.')
            .reduce<unknown>(
              (node, part) => (node as Record<string, unknown> | undefined)?.[part],
              language === 'ja' ? ja : en,
            );
          if (typeof found === 'string') text = found;
        }
        return Object.entries(params ?? {}).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), text);
      });
    }
    return translators.get(scope)!;
  },
  useLocale: () => locale.current,
  NextIntlClientProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => (
    <div data-testid="terminal-display">
      <div role="log" data-testid="terminal-log" />
    </div>
  ),
}));
vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: () => <div data-testid="history-pane" />,
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));
vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => (
    <div role="log" data-testid="chat-transcript">
      <div data-testid="chat-transcript-scroll-container" />
    </div>
  ),
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(),
  }),
}));
const splitMessages = { messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) };
vi.mock('@/hooks/useSplitMessages', () => ({ useSplitMessages: () => splitMessages }));
vi.mock('@/hooks/useHistoryPaneState', () => ({
  useHistoryPaneState: () => ({ visible: false, width: 40, toggle: vi.fn(), setWidth: vi.fn() }),
  DEFAULT_HISTORY_WIDTH: 40,
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));

const poll = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: poll,
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));

const WORKTREE_ID = 'wt-5036-notice';
const READ_AT = new Date(2027, 0, 1, 10, 21, 33).getTime();
const HELD = { lastReadAt: READ_AT };
const NOTICE = 'terminal-unreadable-notice';

function mockPane(
  screenUnreadable: { lastReadAt: number | null } | null,
  terminal: Record<string, unknown> = {},
): void {
  poll.mockReturnValue({
    terminal: {
      output: 'the last screen',
      realtimeSnippet: 'the last screen',
      isRunning: true,
      isThinking: false,
      sessionStatus: 'running',
      isSelectionListActive: false,
      isPagerActive: false,
      isDismissablePanelActive: false,
      isUnclassifiedActive: false,
      composerText: '',
      agentMode: 'unknown',
      startingSince: null,
      attaching: false,
      autoScroll: true,
      ...terminal,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    screenUnreadable,
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(),
  });
}

function inst(cliTool: CLIToolType): AgentInstance {
  return { id: cliTool, cliTool, alias: cliTool, order: 0 };
}

// A new element on every call, so `rerender` reaches the memoised components:
// `tick` is a prop that moves.
let tick = 0;
function split(cliToolId: CLIToolType): React.ReactElement {
  tick += 1;
  return (
    <TerminalSplitPaneContent
      worktreeId={WORKTREE_ID}
      splitIndex={0}
      cliToolId={cliToolId}
      availableInstances={[inst(cliToolId)]}
      onInstanceChange={vi.fn()}
      onFocus={() => tick}
      autoYes={{ onToggle: vi.fn() }}
    />
  );
}

function tab(disableAutoFollow = false): React.ReactElement {
  tick += 1;
  return (
    <MobileTerminalTab
      worktreeId={WORKTREE_ID}
      cliToolId="claude"
      disableAutoFollow={disableAutoFollow}
      branchName={`branch-${tick}`}
    />
  );
}

/** A scroll box 900 tall, 300 of it on screen. */
function sized(element: HTMLElement, scrollTop: number): HTMLElement {
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 900 });
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: 300 });
  element.scrollTop = scrollTop;
  return element;
}

beforeEach(() => {
  locale.current = 'ja';
  window.localStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  global.fetch = vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })) as unknown as typeof fetch;
  mockPane(null);
});

afterEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/');
});

describe('[#5036] the words', () => {
  it.each([
    ['ja', `${formatConfirmedTime(READ_AT)} に確認 · tmux が答えないため、最後に読めた画面です。いまの画面ではありません`],
    ['en', `Checked at ${formatConfirmedTime(READ_AT)} · tmux is not answering. This is the last screen that was read, not the current one.`],
  ] as const)('%s: the time, then what the screen is', (language, expected) => {
    locale.current = language;
    render(<TerminalUnreadableNotice lastReadAt={READ_AT} />);
    expect(screen.getByRole('status').textContent).toBe(expected);
  });

  it.each([
    ['ja', 'tmux が答えないため、画面をまだ読めていません'],
    ['en', 'tmux is not answering. The screen has not been read yet.'],
  ] as const)('%s: never read has no time', (language, expected) => {
    locale.current = language;
    render(<TerminalUnreadableNotice lastReadAt={null} />);
    expect(screen.getByRole('status').textContent).toBe(expected);
  });

  it('wraps and is not truncated, in the warning colours, in the flow', () => {
    render(<TerminalUnreadableNotice lastReadAt={READ_AT} />);
    const classes = screen.getByTestId(NOTICE).className.split(' ');
    expect(classes).toEqual(
      expect.arrayContaining(['break-words', 'border-warning-border', 'bg-warning-subtle', 'text-warning-foreground']),
    );
    expect(classes.filter((c) => /^(truncate|whitespace-nowrap|absolute|fixed|overflow-hidden)$/.test(c))).toEqual([]);
  });
});

describe('[#5036] the PC split', () => {
  it.each(['terminal', 'chat'] as const)('%s surface: the notice heads the footer', (surface) => {
    window.localStorage.setItem(getSplitSurfaceModeStorageKey(WORKTREE_ID, 0), surface);
    const { rerender } = render(split('claude'));
    const footer = screen.getByTestId('split-footer-0');
    const rows = footer.childElementCount;
    expect(screen.queryByTestId(NOTICE)).toBeNull();

    mockPane(HELD);
    rerender(split('claude'));

    expect(footer.firstElementChild).toBe(screen.getByTestId(NOTICE));
    expect(footer.childElementCount).toBe(rows + 1);
    expect(screen.getByTestId(NOTICE).textContent).toContain(formatConfirmedTime(READ_AT));
    expect(screen.getByTestId(surface === 'chat' ? 'split-chat-row-0' : 'split-terminal-row-0')).toBeInTheDocument();

    mockPane(null);
    rerender(split('claude'));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(footer.childElementCount).toBe(rows);
  });

  it('a pane that never read its screen keeps “attaching” and adds the notice', () => {
    mockPane({ lastReadAt: null }, { attaching: true, output: '', isRunning: false });
    render(split('claude'));
    expect(screen.getByTestId('terminal-attach-skeleton-0')).toBeInTheDocument();
    expect(screen.getByTestId(NOTICE).textContent).toBe(ja.heldStatus.screenNeverRead);
  });

  it('disables and enables nothing', () => {
    const disabled = (): string[] =>
      Array.from(document.querySelectorAll('button')).map(
        (b) => `${b.getAttribute('aria-label') ?? b.textContent}:${b.disabled}:${b.getAttribute('aria-disabled')}`,
      );
    const { rerender } = render(split('claude'));
    const before = disabled();
    mockPane(HELD);
    rerender(split('claude'));
    expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
    expect(disabled()).toEqual(before);
    expect(before.length).toBeGreaterThan(0);
  });

  it('a terminal following its last row stays on it, as the notice comes and goes', () => {
    const { rerender } = render(split('claude'));
    const log = sized(screen.getByTestId('terminal-log'), 600);

    mockPane(HELD);
    rerender(split('claude'));
    expect(log.scrollTop).toBe(900);

    log.scrollTop = 600;
    mockPane(null);
    rerender(split('claude'));
    expect(log.scrollTop).toBe(900);
  });

  it.each([
    ['a reader who scrolled up', 'claude', { autoScroll: false }],
    ['a pane that is not followed (opencode)', 'opencode', {}],
  ] as const)('leaves %s where they are', (_name, cliToolId, terminal) => {
    mockPane(null, terminal);
    const { rerender } = render(split(cliToolId));
    const log = sized(screen.getByTestId('terminal-log'), 100);

    mockPane(HELD, terminal);
    rerender(split(cliToolId));

    expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
    expect(log.scrollTop).toBe(100);
  });

  it.each([
    ['at its end stays there', 600, 900],
    ['scrolled up is left alone', 100, 100],
  ])('a chat transcript %s', (_name, from, to) => {
    window.localStorage.setItem(getSplitSurfaceModeStorageKey(WORKTREE_ID, 0), 'chat');
    const { rerender } = render(split('claude'));
    const transcript = sized(screen.getByTestId('chat-transcript-scroll-container'), from);

    mockPane(HELD);
    rerender(split('claude'));

    expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
    expect(transcript.scrollTop).toBe(to);
  });
});

describe('[#5036] the phone tab', () => {
  it.each(['terminal', 'chat'] as const)('%s surface: the notice is directly under the output', (surface) => {
    window.localStorage.setItem(getMobileSurfaceModeStorageKey(WORKTREE_ID), surface);
    const { rerender } = render(tab());
    const region = screen.getByTestId('mobile-terminal-region');
    const rows = region.parentElement!.childElementCount;
    expect(screen.queryByTestId(NOTICE)).toBeNull();

    mockPane(HELD);
    rerender(tab());

    const row = region.nextElementSibling!;
    expect(row).toContainElement(screen.getByTestId(NOTICE));
    expect(row.className).toContain('shrink-0');
    expect(region.parentElement!.childElementCount).toBe(rows + 1);

    mockPane(null);
    rerender(tab());
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(region.parentElement!.childElementCount).toBe(rows);
  });

  it('a terminal following its last row stays on it', () => {
    const { rerender } = render(tab());
    const log = sized(screen.getByTestId('terminal-log'), 600);
    mockPane(HELD);
    rerender(tab());
    expect(log.scrollTop).toBe(900);
  });

  it.each([
    ['a reader who scrolled up', { autoScroll: false }, false],
    ['a pane that is not followed', {}, true],
  ])('leaves %s where they are', (_name, terminal, disableAutoFollow) => {
    mockPane(null, terminal);
    const { rerender } = render(tab(disableAutoFollow));
    const log = sized(screen.getByTestId('terminal-log'), 100);
    mockPane(HELD, terminal);
    rerender(tab(disableAutoFollow));
    expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
    expect(log.scrollTop).toBe(100);
  });

  it.each([
    ['at its end stays there', 600, 900],
    ['scrolled up is left alone', 100, 100],
  ])('a chat transcript %s', (_name, from, to) => {
    window.localStorage.setItem(getMobileSurfaceModeStorageKey(WORKTREE_ID), 'chat');
    const { rerender } = render(tab());
    const transcript = sized(screen.getByTestId('chat-transcript-scroll-container'), from);
    mockPane(HELD);
    rerender(tab());
    expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
    expect(transcript.scrollTop).toBe(to);
  });
});
