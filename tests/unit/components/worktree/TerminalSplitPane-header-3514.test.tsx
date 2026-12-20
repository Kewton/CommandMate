/**
 * Issue #3514: the split title bar's labelled Terminal / Chat segments, the
 * selected-split frame, the "…" menu, and the desktop header's "+" slot.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { TerminalSplitPane } from '@/components/worktree/TerminalSplitPane';
import { DesktopHeader } from '@/components/worktree/WorktreeDetailSubComponents';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

beforeAll(() => installRadixJsdomPolyfills());

function inst(cliTool: CLIToolType): AgentInstance {
  return { id: cliTool, cliTool, alias: cliTool, order: 0 };
}

function renderPane(overrides: Partial<React.ComponentProps<typeof TerminalSplitPane>> = {}) {
  const props: React.ComponentProps<typeof TerminalSplitPane> = {
    worktreeId: 'w-3514',
    splitIndex: 0,
    cliToolId: 'claude',
    instanceId: 'claude',
    instance: inst('claude'),
    availableInstances: [inst('claude')],
    onInstanceChange: vi.fn(),
    onFocus: vi.fn(),
    terminal: <div>term</div>,
    footer: <div>footer</div>,
    ...overrides,
  };
  return render(<TerminalSplitPane {...props} />);
}

function openMoreMenu(): void {
  fireEvent.keyDown(screen.getByTestId('split-more-menu-0'), { key: 'Enter' });
}

describe('[#3514] split title bar', () => {
  it('labels the surface segments with a word, keeping their accessible names', () => {
    renderPane({ onSurfaceModeChange: vi.fn() });
    const term = screen.getByTestId('surface-mode-terminal-0');
    const chat = screen.getByTestId('surface-mode-chat-0');
    expect(term).toHaveTextContent('worktree.surfaceMode.terminal');
    expect(chat).toHaveTextContent('worktree.surfaceMode.chat');
    expect(term).toHaveAttribute('aria-label', 'worktree.surfaceMode.showTerminal');
    expect(chat).toHaveAttribute('aria-label', 'worktree.surfaceMode.showChat');
  });

  it('still reports the surface per split through aria-pressed (negative control)', () => {
    const onSurfaceModeChange = vi.fn();
    renderPane({ surfaceMode: 'chat', onSurfaceModeChange });
    expect(screen.getByTestId('surface-mode-chat-0')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('surface-mode-terminal-0'));
    expect(onSurfaceModeChange).toHaveBeenCalledWith('terminal');
  });

  it('frames the selected split, and only it', () => {
    const { unmount } = renderPane({ showFocusFrame: true });
    const framed = screen.getByTestId('terminal-split-pane-0');
    expect(framed).toHaveAttribute('data-focused', 'true');
    expect(framed.className).toContain('border-accent-500');
    unmount();
    renderPane();
    const plain = screen.getByTestId('terminal-split-pane-0');
    expect(plain).not.toHaveAttribute('data-focused');
    expect(plain.className).toContain('border-border');
  });

  it('gathers maximize, search and end session in the "…" menu', () => {
    const onToggleMaximize = vi.fn();
    const onEndSession = vi.fn();
    const searchListener = vi.fn();
    window.addEventListener('terminal-search-open', searchListener);
    renderPane({ onToggleMaximize, onEndSession });

    openMoreMenu();
    fireEvent.click(screen.getByTestId('split-more-maximize-0'));
    expect(onToggleMaximize).toHaveBeenCalledTimes(1);

    openMoreMenu();
    fireEvent.click(screen.getByTestId('split-more-search-0'));
    expect(searchListener).toHaveBeenCalledTimes(1);

    openMoreMenu();
    fireEvent.click(screen.getByTestId('split-more-end-session-0'));
    expect(onEndSession).toHaveBeenCalledTimes(1);
    window.removeEventListener('terminal-search-open', searchListener);
  });

  it('leaves End out of the menu when the split has no session to end', () => {
    renderPane({ onToggleMaximize: vi.fn() });
    openMoreMenu();
    expect(screen.getByTestId('split-more-search-0')).toBeInTheDocument();
    expect(screen.queryByTestId('split-more-end-session-0')).toBeNull();
  });

  it('keeps the inline maximize and search buttons (negative control)', () => {
    renderPane({ onToggleMaximize: vi.fn() });
    expect(screen.getByTestId('toggle-maximize-0')).toBeInTheDocument();
    expect(screen.getByTestId('terminal-search-button-0')).toBeInTheDocument();
  });

  it('clips the title bar horizontally without making it a scroll container (Issue #4485)', () => {
    renderPane();
    const header = screen.getByTestId('split-header-0');
    // `overflow-x-clip` is what stops Chromium scrolling the pane to reveal a
    // focused control that overflows the row; `hidden` would reintroduce a
    // scroll container (and clip the note editor below the row on both axes).
    expect(header.className).toContain('overflow-x-clip');
    expect(header.className).not.toContain('overflow-hidden');
  });

  it('hides the inline search and maximize below the narrow header width, but not "…" (Issue #4873)', () => {
    renderPane({ onToggleMaximize: vi.fn() });
    const header = screen.getByTestId('split-header-0');
    expect(header.className).toContain('@container');
    const search = screen.getByTestId('terminal-search-button-0');
    const maximize = screen.getByTestId('toggle-maximize-0');
    const more = screen.getByTestId('split-more-menu-0');
    // Issue #4873 r4: no fixed container thresholds remain; the measured fit
    // hook hides the Tooltip wrapper (display:none) in priority order instead
    // (useSplitHeaderFit.test.ts). Here the box-less jsdom row reports fits.
    expect(search.className).not.toContain('@max-[426px]:hidden');
    expect(maximize.className).not.toContain('@max-[426px]:hidden');
    // The button's parent is the Tooltip wrapper; the second parent is the
    // hidden/contents wrapper the fit hook toggles.
    const searchWrapper = search.parentElement?.parentElement;
    const maximizeWrapper = maximize.parentElement?.parentElement;
    // A zero-width jsdom header is unmeasured (INV-H), so the fit hook's
    // initial all-hidden state remains until a positive width is measured.
    expect(searchWrapper?.className).toContain('hidden');
    expect(searchWrapper?.className).not.toContain('contents');
    expect(maximizeWrapper?.className).toContain('hidden');
    expect(maximizeWrapper?.className).not.toContain('contents');
    // The "…" trigger stays visible/tabbable at every width (the same actions
    // live inside it); it is always pinned to the right edge of the row, and
    // below 310px keeps a 2px right margin for its focus ring.
    expect(more.className).not.toContain(':hidden');
    expect(more.className).toContain('absolute');
    expect(more.className).toContain('right-0.5');
  });
});

describe('[#3514] desktop header "+" slot', () => {
  const base = {
    worktreeName: 'feature/3514',
    repositoryName: 'CommandMate',
    status: 'idle' as const,
    onInfoClick: vi.fn(),
    instances: [inst('claude'), inst('codex')],
    activeInstanceId: 'claude',
  };

  it('renders the control at the right end of the agent row', () => {
    render(<DesktopHeader {...base} agentAddControl={<button data-testid="slot-plus">+</button>} />);
    // Issue #4218: the "+" moved with the sessions trigger to the controls
    // group; it is the last element of that session group.
    const row = screen.getByTestId('desktop-session-controls');
    const plus = within(row).getByTestId('slot-plus');
    expect(row.lastElementChild).toBe(plus);
    expect(screen.getByTestId('desktop-header-controls').contains(row)).toBe(true);
  });

  it('renders nothing extra without it (negative control)', () => {
    render(<DesktopHeader {...base} />);
    expect(screen.queryByTestId('slot-plus')).toBeNull();
    expect(screen.getByTestId('desktop-agent-status-row')).toBeInTheDocument();
  });
});

describe('[#3612] maximize entries with a lone split', () => {
  it('disables the "…" maximize item (kept in place) and does not call back', () => {
    const onToggleMaximize = vi.fn();
    renderPane({ onToggleMaximize, maximizeDisabled: true });
    openMoreMenu();
    const item = screen.getByTestId('split-more-maximize-0');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);
    expect(onToggleMaximize).not.toHaveBeenCalled();
  });

  it('keeps the item enabled when maximizing is allowed (negative control)', () => {
    renderPane({ onToggleMaximize: vi.fn(), maximizeDisabled: false });
    openMoreMenu();
    expect(screen.getByTestId('split-more-maximize-0')).not.toHaveAttribute('aria-disabled');
  });
});

describe('[#4873 r6] INV-F′: the name floor is measured again when the alias shrinks', () => {
  it('U3: a long alias → short name returns the name min-width and floor to the short whole width with no operation hidden', () => {
    const savedScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth');
    const savedClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const savedRO = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
    let nameWhole = 120;
    const isRow = (el: HTMLElement): boolean =>
      el.className.includes('flex h-full w-full min-w-0');
    try {
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
        configurable: true,
        get(this: HTMLElement) {
          if (this.matches('span.truncate')) return nameWhole;
          if (isRow(this)) return 200;
          return 0;
        },
      });
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get(this: HTMLElement) {
          if (isRow(this)) return 300;
          return 0;
        },
      });
      HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
        if (this.getAttribute('data-testid') === 'split-header-0') {
          return { width: 300, height: 30, top: 0, left: 0, right: 300, bottom: 30, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
        }
        if (this.matches('span.truncate')) {
          const width = Math.max(nameWhole, Number.parseFloat(this.style.minWidth) || 0);
          return { width, height: 12, top: 0, left: 0, right: width, bottom: 12, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
        }
        return originalRect.call(this);
      };
      class FakeResizeObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);

      const longInst = { ...inst('claude'), alias: 'OpenCode reviewer with a long alias' };
      const base: React.ComponentProps<typeof TerminalSplitPane> = {
        worktreeId: 'w-4873-r6',
        splitIndex: 0,
        cliToolId: 'claude',
        instanceId: 'claude',
        instance: longInst,
        availableInstances: [longInst],
        onInstanceChange: vi.fn(),
        onFocus: vi.fn(),
        terminal: <div>term</div>,
        footer: <div>footer</div>,
        onToggleMaximize: vi.fn(),
      };
      const { rerender } = render(<TerminalSplitPane {...base} />);
      const nameLabel = (): HTMLElement =>
        screen.getByTestId('cli-selector-0').querySelector('span.truncate') as HTMLElement;
      const wrappers = (): Array<HTMLElement | null | undefined> => [
        screen.getByTestId('terminal-search-button-0').parentElement?.parentElement,
        screen.getByTestId('toggle-maximize-0').parentElement?.parentElement,
      ];
      expect(nameLabel().style.minWidth).toBe('48px');
      expect(nameLabel().getAttribute('data-fit-min-width')).toBe('48');
      for (const wrapper of wrappers()) {
        expect(wrapper?.className).toContain('contents');
        expect(wrapper?.className).not.toContain('hidden');
      }

      nameWhole = 20;
      const shortInst = { ...inst('claude'), alias: 'C2' };
      rerender(
        <TerminalSplitPane
          {...base}
          instance={shortInst}
          availableInstances={[shortInst]}
        />,
      );
      expect(nameLabel().style.minWidth).toBe('20px');
      expect(nameLabel().getAttribute('data-fit-min-width')).toBe('20');
      for (const wrapper of wrappers()) {
        expect(wrapper?.className).toContain('contents');
        expect(wrapper?.className).not.toContain('hidden');
      }
    } finally {
      if (savedScroll) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', savedScroll);
      if (savedClient) Object.defineProperty(HTMLElement.prototype, 'clientWidth', savedClient);
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      if (savedRO) Object.defineProperty(globalThis, 'ResizeObserver', savedRO);
      else delete (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver;
    }
  });
});
