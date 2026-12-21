/**
 * Issue #4910: a search opened from one split's header opens only in that split.
 *
 * The real `TerminalSplitPane` and the real `TerminalDisplay` are used for the
 * three-pane cases. A targeted `terminal-search-open` carries the pane's
 * `splitIndex`; a no-target event (the phone's actions sheet) still opens every
 * mounted display. The `TerminalSplitPaneContent` case checks that the
 * `splitIndex` prop arrives with the split's own number, not just any value.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TerminalSplitPane } from '@/components/worktree/TerminalSplitPane';
import { TerminalDisplay } from '@/components/worktree/TerminalDisplay';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import type { AgentInstance } from '@/lib/cli-tools/types';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

// The content test renders the real TerminalSplitPane / TerminalDisplay, so
// only the pollers and the heavy leaf panels are replaced here.
vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: ({ splitIndex }: { splitIndex: number }) => (
    <div data-testid={`mock-message-input-${splitIndex}`} />
  ),
}));
vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: () => <div data-testid="mock-history-pane" />,
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));
vi.mock('@/components/worktree/ChatSurface', () => ({
  ChatSurface: () => <div data-testid="mock-chat-surface" />,
  isChatCardSelectionListOpen: () => false,
}));
vi.mock('@/components/worktree/OpencodeTurnDiffPanel', () => ({
  OpencodeTurnDiffPanel: () => null,
}));
vi.mock('@/components/roles/SplitRoleStatus', () => ({
  SplitRoleStatus: () => null,
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: () => ({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) }),
}));
vi.mock('@/hooks/useOptimisticPaneMessages', () => ({
  useOptimisticPaneMessages: () => ({
    messages: [],
    sendOptimistic: vi.fn(),
    retry: vi.fn(),
    discard: vi.fn(),
  }),
  useDiscardPending: () => vi.fn(),
}));
vi.mock('@/hooks/useHistoryPaneState', () => ({
  useHistoryPaneState: () => ({ visible: false, width: 40, toggle: vi.fn(), setWidth: vi.fn() }),
  DEFAULT_HISTORY_WIDTH: 40,
}));
vi.mock('@/hooks/useTerminalPanePolling', () => {
  const terminal = {
    output: 'content pane output alpha',
    realtimeSnippet: 'content pane output alpha',
    isRunning: false,
    isThinking: false,
    sessionStatus: 'ready',
    isSelectionListActive: false,
    isPagerActive: false,
    isDismissablePanelActive: false,
    isUnclassifiedActive: false,
    composerText: '',
    attaching: false,
    autoScroll: true,
    startingSince: null,
  };
  const prompt = {
    visible: false,
    data: null,
    messageId: null,
    answering: false,
    answerable: true,
    autoYesEnterSent: false,
    autoYesDecision: null,
  };
  const agentSession = { session: null, context: null, diff: null };
  // Stable identities so a rerender that changes only splitIndex does not
  // accidentally recompute the split's terminalDisplaySlot for another reason.
  const setAutoScroll = vi.fn();
  const setPromptAnswering = vi.fn();
  const clearPrompt = vi.fn();
  const refresh = vi.fn();
  return {
    useTerminalPanePolling: () => ({
      terminal,
      prompt,
      agentSession,
      setAutoScroll,
      setPromptAnswering,
      clearPrompt,
      refresh,
    }),
    UNCLASSIFIED_CONFIRMATION_COUNT: 2,
    UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
  };
});

beforeAll(() => installRadixJsdomPolyfills());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/worktrees/wt-4910');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

const CLAUDE: AgentInstance = { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 };

function SplitPaneWithDisplay({
  splitIndex,
  output = `pane ${splitIndex} output`,
}: {
  splitIndex: number;
  output?: string;
}) {
  return (
    <TerminalSplitPane
      worktreeId="wt-4910"
      splitIndex={splitIndex}
      cliToolId="claude"
      instanceId="claude"
      instance={CLAUDE}
      availableInstances={[CLAUDE]}
      onInstanceChange={vi.fn()}
      onFocus={vi.fn()}
      terminal={<TerminalDisplay output={output} isActive splitIndex={splitIndex} />}
      footer={<div data-testid={`footer-${splitIndex}`} />}
    />
  );
}

function panesTree(ids: readonly string[]) {
  return (
    <div>
      {ids.map((id, index) => (
        <SplitPaneWithDisplay key={id} splitIndex={index} output={`output ${id}`} />
      ))}
    </div>
  );
}

function renderThreePanes() {
  return render(
    <div>
      {[0, 1, 2].map((splitIndex) => (
        <SplitPaneWithDisplay key={splitIndex} splitIndex={splitIndex} />
      ))}
    </div>,
  );
}

function pane(splitIndex: number): HTMLElement {
  return screen.getByTestId(`terminal-split-pane-${splitIndex}`);
}

function searchBarsIn(splitIndex: number): HTMLElement[] {
  return within(pane(splitIndex)).queryAllByRole('search');
}

function searchInputIn(splitIndex: number): HTMLInputElement | null {
  return within(pane(splitIndex)).queryByRole('textbox') as HTMLInputElement | null;
}

function openSearchFromButton(splitIndex: number): void {
  fireEvent.click(screen.getByTestId(`terminal-search-button-${splitIndex}`));
}

function openSearchFromMenu(splitIndex: number): void {
  fireEvent.keyDown(screen.getByTestId(`split-more-menu-${splitIndex}`), { key: 'Enter' });
  fireEvent.click(screen.getByTestId(`split-more-search-${splitIndex}`));
}

function closeSearchWithX(splitIndex: number): void {
  fireEvent.click(within(pane(splitIndex)).getByLabelText('検索を閉じる'));
}

function dispatchSearchOpen(detail?: unknown): void {
  act(() => {
    window.dispatchEvent(
      detail === undefined
        ? new CustomEvent('terminal-search-open')
        : new CustomEvent('terminal-search-open', { detail }),
    );
  });
}

function dispatchSearchOpenWithEvent(event: Event): void {
  act(() => {
    window.dispatchEvent(event);
  });
}

function wait(ms: number): Promise<void> {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** Make Radix's menu Presence see an enter/exit CSS animation and wait for animationend. */
function installMenuCloseAnimation(): () => void {
  const original = window.getComputedStyle;
  window.getComputedStyle = ((element: Element, pseudoElement?: string | null) => {
    const styles = original.call(window, element, pseudoElement ?? undefined);
    if (element.getAttribute('role') !== 'menu') return styles;
    return new Proxy(styles, {
      get(target, property) {
        if (property === 'animationName') {
          const state = element.getAttribute('data-state');
          return state === 'open' ? 'enter' : state === 'closed' ? 'exit' : 'none';
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof window.getComputedStyle;
  return () => {
    window.getComputedStyle = original;
  };
}

/** jsdom has no CSS.escape; Radix's Presence calls it while handling animationend. */
function installCssEscape(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
  Object.defineProperty(globalThis, 'CSS', {
    configurable: true,
    value: { escape: (value: string) => value },
  });
  return () => {
    if (descriptor) Object.defineProperty(globalThis, 'CSS', descriptor);
    else delete (globalThis as { CSS?: unknown }).CSS;
  };
}

function sendAnimationEnd(element: Element, animationName: string): void {
  const event = new Event('animationend', { bubbles: true });
  Object.defineProperty(event, 'animationName', { value: animationName });
  act(() => {
    element.dispatchEvent(event);
  });
}

describe('[#4910] one split searches only its own terminal', () => {
  it.each([0, 1, 2])(
    'pane %i: the header search button opens one bar in that pane and focuses its input',
    (splitIndex) => {
      renderThreePanes();

      openSearchFromButton(splitIndex);

      for (const other of [0, 1, 2]) {
        expect(searchBarsIn(other)).toHaveLength(other === splitIndex ? 1 : 0);
      }
      const input = searchInputIn(splitIndex);
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
    },
  );

  it.each([0, 1, 2])(
    'pane %i: the "…" menu search opens one bar in that pane and focuses its input',
    async (splitIndex) => {
      renderThreePanes();

      openSearchFromMenu(splitIndex);

      for (const other of [0, 1, 2]) {
        expect(searchBarsIn(other)).toHaveLength(other === splitIndex ? 1 : 0);
      }
      const input = searchInputIn(splitIndex);
      expect(input).not.toBeNull();
      // Radix restores focus to the menu trigger on a macrotask as it closes.
      await waitFor(() => expect(document.activeElement).toBe(input));
    },
  );

  it('closing with ✕ closes only that pane; an earlier pane keeps its bar and query', () => {
    renderThreePanes();

    openSearchFromButton(0);
    fireEvent.change(searchInputIn(0)!, { target: { value: 'alpha' } });
    openSearchFromButton(1);
    fireEvent.change(searchInputIn(1)!, { target: { value: 'beta' } });

    closeSearchWithX(1);

    expect(searchBarsIn(1)).toHaveLength(0);
    expect(searchBarsIn(2)).toHaveLength(0);
    expect(searchBarsIn(0)).toHaveLength(1);
    expect(searchInputIn(0)).toHaveValue('alpha');
  });

  it('closing with Escape closes only that pane; an earlier pane keeps its bar and query', () => {
    renderThreePanes();

    openSearchFromButton(0);
    fireEvent.change(searchInputIn(0)!, { target: { value: 'alpha' } });
    openSearchFromButton(2);
    fireEvent.change(searchInputIn(2)!, { target: { value: 'gamma' } });

    fireEvent.keyDown(searchInputIn(2)!, { key: 'Escape' });

    expect(searchBarsIn(2)).toHaveLength(0);
    expect(searchBarsIn(1)).toHaveLength(0);
    expect(searchBarsIn(0)).toHaveLength(1);
    expect(searchInputIn(0)).toHaveValue('alpha');
  });

  it('typing in pane 0 then opening pane 2 keeps pane 0’s bar and query and focuses pane 2', () => {
    renderThreePanes();

    openSearchFromButton(0);
    fireEvent.change(searchInputIn(0)!, { target: { value: 'remaining' } });

    openSearchFromButton(2);

    expect(searchBarsIn(0)).toHaveLength(1);
    expect(searchInputIn(0)).toHaveValue('remaining');
    expect(searchBarsIn(1)).toHaveLength(0);
    expect(searchBarsIn(2)).toHaveLength(1);
    const input2 = searchInputIn(2);
    expect(input2).not.toBeNull();
    expect(document.activeElement).toBe(input2);
  });

  it.each([
    ['an Event with no detail', () => new Event('terminal-search-open')],
    ['a CustomEvent with detail null', () => new CustomEvent('terminal-search-open', { detail: null })],
    ['a CustomEvent with no splitIndex', () => new CustomEvent('terminal-search-open', { detail: {} })],
    [
      'a CustomEvent with splitIndex undefined',
      () => new CustomEvent('terminal-search-open', { detail: { splitIndex: undefined } }),
    ],
  ])('a no-target event (%s) still opens all three panes', (_label, makeEvent) => {
    renderThreePanes();

    dispatchSearchOpenWithEvent(makeEvent());

    for (const index of [0, 1, 2]) {
      expect(searchBarsIn(index)).toHaveLength(1);
    }
  });

  it('a display with no splitIndex still opens on a no-target event (phone)', () => {
    render(<TerminalDisplay output="phone output" isActive />);

    dispatchSearchOpen();

    expect(screen.getAllByRole('search')).toHaveLength(1);
  });

  it('a display with no splitIndex does not open on an event targeted at split 0', () => {
    render(<TerminalDisplay output="phone output" isActive />);

    dispatchSearchOpen({ splitIndex: 0 });

    expect(screen.queryAllByRole('search')).toHaveLength(0);
  });

  it('after removing a pane and compacting numbers, the display answers its new splitIndex and not the old one', () => {
    const { rerender } = render(panesTree(['a', 'b', 'c']));

    rerender(panesTree(['a', 'c']));

    // 'c' moved from index 2 to index 1.
    dispatchSearchOpen({ splitIndex: 2 });
    expect(searchBarsIn(0)).toHaveLength(0);
    expect(searchBarsIn(1)).toHaveLength(0);

    dispatchSearchOpen({ splitIndex: 1 });
    expect(searchBarsIn(0)).toHaveLength(0);
    expect(searchBarsIn(1)).toHaveLength(1);
    const input = searchInputIn(1);
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
  });
});

describe('[#4910] TerminalSplitPaneContent passes the split’s own splitIndex to TerminalDisplay', () => {
  it('a split numbered 2 answers events for 2 and ignores events for 0', () => {
    render(
      <TerminalSplitPaneContent
        worktreeId="wt-4910-content"
        splitIndex={2}
        cliToolId="claude"
        instanceId="claude"
        instance={CLAUDE}
        availableInstances={[CLAUDE]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    const renderedPane = screen.getByTestId('terminal-split-pane-2');
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(0);

    act(() => {
      window.dispatchEvent(new CustomEvent('terminal-search-open', { detail: { splitIndex: 0 } }));
    });
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(0);

    act(() => {
      window.dispatchEvent(new CustomEvent('terminal-search-open', { detail: { splitIndex: 2 } }));
    });
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(1);
    expect(document.activeElement).toBe(within(renderedPane).getByRole('textbox'));

    fireEvent.keyDown(within(renderedPane).getByRole('textbox'), { key: 'Escape' });
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('terminal-search-button-2'));
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(1);
    expect(document.activeElement).toBe(within(renderedPane).getByRole('textbox'));
  });

  it('rerendering from splitIndex 2 to 0 uses 0 for events and the button, and ignores 2', () => {
    const renderContent = (splitIndex: number) => (
      <TerminalSplitPaneContent
        worktreeId="wt-4910-content"
        splitIndex={splitIndex}
        cliToolId="claude"
        instanceId="claude"
        instance={CLAUDE}
        availableInstances={[CLAUDE]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />
    );
    const { rerender } = render(renderContent(2));
    rerender(renderContent(0));

    const renderedPane = screen.getByTestId('terminal-split-pane-0');
    act(() => {
      window.dispatchEvent(new CustomEvent('terminal-search-open', { detail: { splitIndex: 2 } }));
    });
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(0);

    act(() => {
      window.dispatchEvent(new CustomEvent('terminal-search-open', { detail: { splitIndex: 0 } }));
    });
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(1);
    expect(document.activeElement).toBe(within(renderedPane).getByRole('textbox'));

    fireEvent.keyDown(within(renderedPane).getByRole('textbox'), { key: 'Escape' });
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('terminal-search-button-0'));
    expect(within(renderedPane).queryAllByRole('search')).toHaveLength(1);
    expect(document.activeElement).toBe(within(renderedPane).getByRole('textbox'));
  });
});

describe('[#4910] focus after opening search from the "…" menu', () => {
  it.each([0, 1, 2])(
    'pane %i: with the menu close animation, focus lands in that pane’s input after the menu leaves the DOM',
    async (splitIndex) => {
      const restoreAnimation = installMenuCloseAnimation();
      const restoreCss = installCssEscape();
      try {
        renderThreePanes();

        openSearchFromMenu(splitIndex);
        const input = searchInputIn(splitIndex);
        expect(input).not.toBeNull();
        const menu = screen.getByRole('menu');

        await wait(150);
        sendAnimationEnd(menu, 'exit');

        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
        await waitFor(() => expect(document.activeElement).toBe(input));
      } finally {
        restoreCss();
        restoreAnimation();
      }
    },
  );

  it('choosing search again for a pane that already has its bar open moves focus to its input and keeps the query', async () => {
    renderThreePanes();

    openSearchFromButton(0);
    await wait(20);
    fireEvent.change(searchInputIn(0)!, { target: { value: 'alpha' } });

    openSearchFromMenu(0);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    // Radix runs onCloseAutoFocus on a 0ms timer after the menu unmounts.
    await wait(20);

    const input = searchInputIn(0);
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input).toHaveValue('alpha');
  });

  it('a pane with no TerminalDisplay keeps focus on the "…" trigger, not body', async () => {
    render(
      <TerminalSplitPane
        worktreeId="wt-4910"
        splitIndex={0}
        cliToolId="claude"
        instanceId="claude"
        instance={CLAUDE}
        availableInstances={[CLAUDE]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        terminal={<div data-testid="no-terminal-display" />}
        footer={<div />}
      />,
    );

    openSearchFromMenu(0);

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('split-more-menu-0')));
  });

  it('Escape closes the "…" menu and returns focus to its trigger', async () => {
    renderThreePanes();

    fireEvent.keyDown(screen.getByTestId('split-more-menu-0'), { key: 'Enter' });
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('split-more-menu-0')));
  });

  it('after choosing search once, Escape on the next "…" menu still returns focus to its trigger', async () => {
    renderThreePanes();

    openSearchFromMenu(0);
    await waitFor(() => expect(document.activeElement).toBe(searchInputIn(0)));

    fireEvent.keyDown(screen.getByTestId('split-more-menu-0'), { key: 'Enter' });
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('split-more-menu-0')));
  });

  it('moving focus to another field right after opening from the header button is not undone', async () => {
    render(
      <TerminalSplitPane
        worktreeId="wt-4910"
        splitIndex={0}
        cliToolId="claude"
        instanceId="claude"
        instance={CLAUDE}
        availableInstances={[CLAUDE]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        terminal={<TerminalDisplay output="pane output" isActive splitIndex={0} />}
        footer={<input data-testid="other-field" />}
      />,
    );

    openSearchFromButton(0);
    const searchInput = screen.getByLabelText('検索キーワード');
    expect(document.activeElement).toBe(searchInput);

    const other = screen.getByTestId('other-field');
    other.focus();
    expect(document.activeElement).toBe(other);

    await wait(20);
    expect(document.activeElement).toBe(other);
  });
});
