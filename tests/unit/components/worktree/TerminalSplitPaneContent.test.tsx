/**
 * Tests for TerminalSplitPaneContent (Issue #728, R3-005)
 *
 * Verifies that each split owns its own polling effect that calls
 * /current-output for its OWN cliToolId, and that NavigationButtons and
 * PromptPanel render inside every split (not just splitIndex=0).
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import { TOOLTIP_DELAY_MS } from '@/components/common/Tooltip';
// Issue #2131: the PC strip folds now, under its OWN localStorage key.
import {
  OPENCODE_QUICK_KEYS_OPEN_STORAGE_KEY,
  OPENCODE_QUICK_KEYS_DESKTOP_OPEN_STORAGE_KEY,
} from '@/hooks/useOpencodeQuickKeysDisclosure';

// Issue #1079: TerminalSplitPane's instance selector is now a Radix DropdownMenu.
beforeAll(() => installRadixJsdomPolyfills());

/**
 * Issue #869: build a primary AgentInstance (id === cliTool) for tests. The
 * split selector is now instance-keyed; primaries keep instanceId === cliToolId
 * so this content wrapper's polling/fetch behavior stays byte-for-byte the same.
 */
function inst(cliTool: CLIToolType): AgentInstance {
  return { id: cliTool, cliTool, alias: cliTool, order: 0 };
}

// Mock the heavy descendants so we can assert the wiring without pulling in
// the full TerminalDisplay / MessageInput / PromptPanel / NavigationButtons
// trees.
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: ({ output, isActive, isThinking }: {
    output: string;
    isActive: boolean;
    isThinking: boolean;
  }) => (
    <div data-testid="terminal-display">
      <span data-testid="terminal-output">{output}</span>
      <span data-testid="terminal-active">{String(isActive)}</span>
      {isThinking ? <span data-testid="terminal-thinking" /> : null}
    </div>
  ),
}));

vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: ({
    cliToolId,
    splitIndex,
    pendingInsertText,
    autoYesSlot,
    isProcessing,
    showToast,
    heightScope,
    maxHeight,
  }: {
    cliToolId: string;
    splitIndex: number;
    pendingInsertText?: string | null;
    // Issue #1080: Auto-Yes moved into the composer meta row (autoYesSlot).
    autoYesSlot?: React.ReactNode;
    // Issue #2406: the queued-send toast's gate, and the surface it fires on.
    isProcessing?: boolean;
    showToast?: (message: string, type?: string) => void;
    // Issue #2598: the height handle's scope and bound.
    heightScope?: string;
    maxHeight?: number | null;
  }) => (
    <div
      data-testid={`message-input-${splitIndex}`}
      data-cli-tool-id={cliToolId}
      data-pending-insert={pendingInsertText ?? ''}
      data-is-processing={String(isProcessing ?? false)}
      data-height-scope={heightScope ?? ''}
      data-max-height={maxHeight ?? ''}
    >
      {/* Issue #2598: what the split's height bound measures. */}
      <textarea data-testid="message-input-textarea" readOnly />
      {/* Issue #2406: a stand-in for the real composer's send. The real
          MessageInput fires the "Queued (session busy)" toast on exactly this
          condition and no other (`if (isProcessing) showToast(...)`, both send
          paths, pinned by MessageInput.test.tsx). Reproducing that one line here
          is what lets this suite assert which VALUE the split feeds the prop,
          which is the whole of Issue #2406. */}
      <button
        type="button"
        data-testid={`message-input-send-${splitIndex}`}
        onClick={() => {
          if (isProcessing) {
            showToast?.(
              'Queued (session busy) \u2014 your message will run after the current task finishes.',
              'warning',
            );
          }
        }}
      >
        send
      </button>
      {autoYesSlot}
    </div>
  ),
}));

vi.mock('@/components/worktree/NavigationButtons', () => ({
  NavigationButtons: ({ cliToolId, showPagerKeys }: { cliToolId: string; showPagerKeys?: boolean }) => (
    <div
      data-testid="navigation-buttons"
      data-cli-tool-id={cliToolId}
      data-show-pager-keys={String(showPagerKeys ?? false)}
    />
  ),
}));

// Issue #1017: C-lite escape hatch mock.
vi.mock('@/components/worktree/TerminalEscapeHatch', () => ({
  TerminalEscapeHatch: ({ cliToolId }: { cliToolId: string }) => (
    <div data-testid="terminal-escape-hatch" data-cli-tool-id={cliToolId} />
  ),
}));

vi.mock('@/components/worktree/PromptPanel', () => ({
  PromptPanel: ({ visible, cliToolName }: { visible: boolean; cliToolName?: string }) =>
    visible ? (
      <div data-testid="prompt-panel" data-cli-tool-name={cliToolName} />
    ) : null,
}));

// Issue #740: lightweight AutoYesToggle mock that exposes enabled / cliToolName
// and a clickable element invoking onToggle so we can assert the per-split
// footer wiring without pulling in the real toggle (countdown timers, dialog).
vi.mock('@/components/worktree/AutoYesToggle', () => ({
  AutoYesToggle: ({
    enabled,
    cliToolName,
    onToggle,
  }: {
    enabled: boolean;
    cliToolName?: string;
    onToggle: (params: { enabled: boolean }) => Promise<void>;
  }) => (
    <button
      type="button"
      data-testid="auto-yes-toggle"
      data-enabled={String(enabled)}
      data-cli-tool-name={cliToolName}
      onClick={() => {
        void onToggle({ enabled: !enabled });
      }}
    >
      auto-yes
    </button>
  ),
}));

vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(),
  }),
}));

// Issue #744: lightweight HistoryPane mock that exposes the per-split props
// (splitIndex / cliToolId / messages / onInsertToMessage) so we can assert the
// wiring without rendering the full conversation-pair tree.
vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: ({
    splitIndex,
    cliToolId,
    messages,
    onInsertToMessage,
  }: {
    splitIndex?: number;
    cliToolId?: string;
    messages: Array<{ id: string; content: string }>;
    onInsertToMessage?: (text: string) => void;
  }) => (
    <div
      data-testid="history-pane"
      data-split-index={String(splitIndex)}
      data-cli-tool-id={cliToolId}
      data-message-count={String(messages.length)}
    >
      <button
        type="button"
        data-testid="history-insert"
        onClick={() => onInsertToMessage?.('inserted-from-history')}
      >
        insert
      </button>
    </div>
  ),
  // Issue #744: real export consumed by TerminalSplitPaneContent for the slot id.
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));

// Issue #744: control the per-split message fetch.
const splitMessagesByCli: Record<string, Array<{ id: string; content: string }>> = {};
const splitMessagesRefresh = vi.fn(() => Promise.resolve());
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: ({ cliToolId }: { cliToolId: string }) => ({
    messages: splitMessagesByCli[cliToolId] ?? [],
    isLoading: false,
    refresh: splitMessagesRefresh,
  }),
}));

// Issue #744: keep history visible so the embedded HistoryPane renders.
vi.mock('@/hooks/useHistoryPaneState', () => ({
  useHistoryPaneState: () => ({
    visible: true,
    width: 40,
    toggle: vi.fn(),
    setWidth: vi.fn(),
  }),
  DEFAULT_HISTORY_WIDTH: 40,
}));

vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
  MOBILE_BREAKPOINT: 768,
}));

type MockFetchResponse = {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
};

const okJson = (data: unknown): Promise<MockFetchResponse> =>
  Promise.resolve({ ok: true, json: async () => data });

function getUrlString(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe('TerminalSplitPaneContent', () => {
  let mockFetch: ReturnType<typeof vi.fn<(input: string | URL | Request) => Promise<MockFetchResponse>>>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = mockFetch as unknown as typeof fetch;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches /current-output with its own cliToolId in each split', async () => {
    const calls: Array<{ cli: string }> = [];
    mockFetch.mockImplementation((input) => {
      const url = new URL(getUrlString(input), 'http://localhost');
      const cli = url.searchParams.get('cliTool') ?? '';
      calls.push({ cli });
      const out = `${cli} terminal`;
      return okJson({ isRunning: true, fullOutput: out, thinking: false });
    });

    render(
      <>
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude'), inst('codex')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={1}
          cliToolId="codex"
          availableInstances={[inst('claude'), inst('codex')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />
      </>,
    );

    await waitFor(() => {
      const outputs = screen.getAllByTestId('terminal-output').map(e => e.textContent);
      expect(outputs).toEqual(expect.arrayContaining(['claude terminal', 'codex terminal']));
    });

    // Both CLIs got fetched at least once.
    expect(calls.some(c => c.cli === 'claude')).toBe(true);
    expect(calls.some(c => c.cli === 'codex')).toBe(true);
  });

  it('renders NavigationButtons and MessageInput for splitIndex >= 1', async () => {
    mockFetch.mockImplementation((input) => {
      const url = new URL(getUrlString(input), 'http://localhost');
      const cli = url.searchParams.get('cliTool') ?? '';
      return okJson({
        isRunning: true,
        fullOutput: `${cli} body`,
        thinking: false,
        isSelectionListActive: true,
      });
    });

    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={1}
        cliToolId="codex"
        availableInstances={[inst('codex')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    // MessageInput is unconditional per split.
    expect(screen.getByTestId('message-input-1')).toBeInTheDocument();
    expect(screen.getByTestId('message-input-1').getAttribute('data-cli-tool-id')).toBe('codex');

    // NavigationButtons appears after the first poll lands with
    // isSelectionListActive=true.
    await waitFor(() => {
      expect(screen.getByTestId('navigation-buttons')).toBeInTheDocument();
    });
    expect(screen.getByTestId('navigation-buttons').getAttribute('data-cli-tool-id')).toBe('codex');
  });

  it('passes showPagerKeys to NavigationButtons when /current-output reports isPagerActive (Issue #1017)', async () => {
    mockFetch.mockImplementation(() =>
      okJson({
        isRunning: true,
        fullOutput: 'codex pager body',
        thinking: false,
        // Codex pager mode: selection list active + pager flag.
        isSelectionListActive: true,
        isPagerActive: true,
        sessionStatus: 'waiting',
      }),
    );

    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={1}
        cliToolId="codex"
        availableInstances={[inst('codex')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('navigation-buttons')).toBeInTheDocument();
    });
    expect(screen.getByTestId('navigation-buttons').getAttribute('data-show-pager-keys')).toBe('true');
    // The escape hatch is redundant while NavigationButtons is shown.
    expect(screen.queryByTestId('terminal-escape-hatch')).not.toBeInTheDocument();
  });

  it('renders OpencodeQuickKeys for an opencode split and for no other tool (Issue #2046)', async () => {
    mockFetch.mockImplementation((input) => {
      const url = new URL(getUrlString(input), 'http://localhost');
      const cli = url.searchParams.get('cliTool') ?? '';
      return okJson({
        isRunning: true,
        fullOutput: `${cli} body`,
        thinking: false,
        structuredEvents: { session: { id: 'ses_1' } },
      });
    });

    render(
      <>
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="opencode"
          availableInstances={[inst('opencode')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={1}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />
      </>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId('opencode-quick-keys')).toHaveLength(1);
    });
    // The claude split rendered a footer too; it simply has no strip in it.
    expect(screen.getAllByTestId('message-input-1')).toHaveLength(1);
  });

  it('enables the session-scoped opencode chords only once structuredEvents names a session (Issue #2046)', async () => {
    // No `structuredEvents.session` => this pane has not had a turn, so opencode
    // would not consume the letter after the leader and it would land in the
    // composer as text. Measured for b/u/r/c/g on 1.18.22; see §22.
    mockFetch.mockImplementation(() =>
      okJson({ isRunning: true, fullOutput: 'opencode body', thinking: false }),
    );

    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={0}
        cliToolId="opencode"
        availableInstances={[inst('opencode')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('opencode-quick-keys')).toBeInTheDocument();
    });
    expect(screen.getByTestId('opencode-quick-key-undo')).toBeDisabled();
    expect(screen.getByTestId('opencode-quick-key-agents')).toBeEnabled();
    // The refused chord has no button on any code path.
    expect(screen.queryByTestId('opencode-quick-key-sidebar')).not.toBeInTheDocument();
  });

  /**
   * Issue #2131: the PC strip is collapsible now.
   *
   * #2106 left this call site always-open on the written assumption that a split
   * pane "has the width". It does not: with the strip open a 3-split pane keeps
   * 64px of terminal, because this footer is `flex-shrink-0` and TerminalDisplay
   * is the only `flex-1 min-h-0` sibling. The pixels are measured in
   * `tests/e2e/desktop-opencode-quick-keys-2131.spec.ts` (jsdom has no layout);
   * what is asserted here is that THIS caller passes the props that make the
   * fold possible, and that it names the desktop screen rather than the phone's.
   */
  /**
   * Issue #2598: the composer's height handle. The pixels are measured in
   * `tests/e2e/composer-two-row-2598.spec.ts`; what is pinned here is that this
   * caller names the split's own scope and that a measured bound actually
   * reaches the composer — `footerSlot` is a hand-listed `useMemo`, and a bound
   * missing from its dependencies would be computed and never delivered.
   */
  describe('composer height handle (Issue #2598)', () => {
    const OriginalResizeObserver = window.ResizeObserver;
    let observers: Array<() => void> = [];

    beforeEach(() => {
      observers = [];
      mockFetch.mockImplementation(() => okJson({ isRunning: true, fullOutput: 'body', thinking: false }));
      class CapturingResizeObserver {
        constructor(private readonly callback: () => void) {
          observers.push(() => this.callback());
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      (window as unknown as { ResizeObserver: unknown }).ResizeObserver = CapturingResizeObserver;
    });

    afterEach(() => {
      (window as unknown as { ResizeObserver: unknown }).ResizeObserver = OriginalResizeObserver;
    });

    function stubHeight(el: Element, height: number) {
      (el as HTMLElement).getBoundingClientRect = () =>
        ({ height, width: 100, top: 0, left: 0, right: 100, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    }

    it('names the split scope and delivers the measured bound', async () => {
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={2}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );
      const composer = await screen.findByTestId('message-input-2');
      expect(composer).toHaveAttribute('data-height-scope', 'split:2');
      // Nothing measurable yet in jsdom: no bound.
      expect(composer).toHaveAttribute('data-max-height', '');

      // Give the pane a geometry: 800px column, a 30px header, a 120px footer
      // holding a 36px textarea. The body gets 650px; 160px of it is its floor.
      const body = screen.getByTestId('split-body-2');
      const column = body.parentElement as HTMLElement;
      stubHeight(column, 800);
      for (const child of Array.from(column.children)) {
        if (child !== body) stubHeight(child, child.contains(composer) ? 120 : 30);
      }
      stubHeight(screen.getAllByTestId('message-input-textarea')[0], 36);

      act(() => observers.forEach(fire => fire()));
      expect(screen.getByTestId('message-input-2')).toHaveAttribute('data-max-height', String(36 + 650 - 160));
    });
  });

  describe('opencode quick keys are collapsible on PC (Issue #2131)', () => {
    beforeEach(() => {
      window.localStorage.clear();
      mockFetch.mockImplementation(() =>
        okJson({
          isRunning: true,
          fullOutput: 'opencode body',
          thinking: false,
          structuredEvents: { session: { id: 'ses_1' } },
        }),
      );
    });

    function renderOpencodeSplit() {
      return render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="opencode"
          availableInstances={[inst('opencode')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );
    }

    it('renders a toggle and starts OPEN — the split keeps its chords by default', async () => {
      renderOpencodeSplit();

      await waitFor(() => {
        expect(screen.getByTestId('opencode-quick-keys-toggle')).toBeInTheDocument();
      });
      expect(screen.getByTestId('opencode-quick-keys-toggle')).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      expect(screen.getAllByTestId(/^opencode-quick-key-/)).toHaveLength(17);
    });

    it('folds all seventeen keys away on one click, leaving only the toggle row', async () => {
      renderOpencodeSplit();
      await waitFor(() => {
        expect(screen.getByTestId('opencode-quick-keys-toggle')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('opencode-quick-keys-toggle'));

      expect(screen.queryByTestId('opencode-quick-keys')).not.toBeInTheDocument();
      expect(screen.queryAllByTestId(/^opencode-quick-key-/)).toHaveLength(0);
      expect(screen.getByTestId('opencode-quick-keys-toggle')).toBeInTheDocument();
    });

    it('stores the fold under the DESKTOP key, never the phone\'s', async () => {
      renderOpencodeSplit();
      await waitFor(() => {
        expect(screen.getByTestId('opencode-quick-keys-toggle')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('opencode-quick-keys-toggle'));

      expect(
        window.localStorage.getItem(OPENCODE_QUICK_KEYS_DESKTOP_OPEN_STORAGE_KEY),
      ).toBe('false');
      expect(window.localStorage.getItem(OPENCODE_QUICK_KEYS_OPEN_STORAGE_KEY)).toBeNull();
    });

    it('ignores a phone preference that says closed', async () => {
      window.localStorage.setItem(OPENCODE_QUICK_KEYS_OPEN_STORAGE_KEY, 'false');
      renderOpencodeSplit();

      await waitFor(() => {
        expect(screen.getByTestId('opencode-quick-keys')).toBeInTheDocument();
      });
    });

    it('exposes the measurable halves of the pane\'s flex column', async () => {
      renderOpencodeSplit();

      // The e2e spec measures exactly these two: whatever the footer grows by,
      // the terminal slot loses. Without the ids there is nothing to measure.
      await waitFor(() => {
        expect(screen.getByTestId('split-terminal-slot-0')).toBeInTheDocument();
      });
      expect(screen.getByTestId('split-footer-0')).toBeInTheDocument();
    });

    it('renders no toggle for a non-opencode split', async () => {
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={1}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );

      await waitFor(() => {
        expect(screen.getByTestId('message-input-1')).toBeInTheDocument();
      });
      expect(screen.queryByTestId('opencode-quick-keys-toggle')).not.toBeInTheDocument();
      expect(screen.queryByTestId('opencode-quick-keys')).not.toBeInTheDocument();
    });
  });

  it('renders the C-lite escape hatch for an unclassified running session (Issue #1017)', async () => {
    let fetchCount = 0;
    mockFetch.mockImplementation(async () => {
      fetchCount += 1;
      if (fetchCount > 1) {
        await new Promise(resolve => setTimeout(resolve, 550));
      }
      return okJson({
        isRunning: true,
        fullOutput: 'stuck in an unknown TUI mode',
        thinking: false,
        // No selection list, no prompt, detection could not classify -> stuck/unknown.
        isSelectionListActive: false,
        isPagerActive: false,
        isPromptWaiting: false,
        isUnclassifiedActive: true,
      });
    });

    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={1}
        cliToolId="codex"
        availableInstances={[inst('codex')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('terminal-escape-hatch')).toBeInTheDocument();
    }, { timeout: 1500 });
    expect(screen.getByTestId('terminal-escape-hatch').getAttribute('data-cli-tool-id')).toBe('codex');
  });

  it('does NOT render the escape hatch when detection classified the frame (e.g. idle prompt)', async () => {
    mockFetch.mockImplementation(() =>
      okJson({
        isRunning: true,
        fullOutput: '› ',
        thinking: false,
        isSelectionListActive: false,
        isPagerActive: false,
        isPromptWaiting: false,
        // Classified (idle composer / generation): 'q' would insert a literal char,
        // so the hatch must stay hidden.
        isUnclassifiedActive: false,
      }),
    );

    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={1}
        cliToolId="codex"
        availableInstances={[inst('codex')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    // Message input is unconditional; use it as the "poll landed" anchor.
    await waitFor(() => {
      expect(screen.getByTestId('message-input-1')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('terminal-escape-hatch')).not.toBeInTheDocument();
  });

  it('renders PromptPanel for splitIndex >= 1 when /current-output reports isPromptWaiting', async () => {
    mockFetch.mockImplementation((input) => {
      const url = new URL(getUrlString(input), 'http://localhost');
      const cli = url.searchParams.get('cliTool') ?? '';
      return okJson({
        isRunning: true,
        fullOutput: '',
        thinking: false,
        isPromptWaiting: true,
        promptData: { type: 'yes_no', question: `${cli}?` },
      });
    });

    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={1}
        cliToolId="codex"
        availableInstances={[inst('codex')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('prompt-panel')).toBeInTheDocument();
    });
    expect(screen.getByTestId('prompt-panel').getAttribute('data-cli-tool-name')).toContain('Codex');
  });

  it('hides PromptPanel when autoYesEnabled=true', async () => {
    mockFetch.mockImplementation(() =>
      okJson({
        isRunning: true,
        fullOutput: '',
        thinking: false,
        isPromptWaiting: true,
        isUnclassifiedActive: true,
        promptData: { type: 'yes_no', question: 'Continue?' },
        // Issue #3821: hidden while the server says Auto-Yes is answering it.
        autoYesDecision: { state: 'answering', reason: null, observedAt: 1 },
      }),
    );
    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={0}
        cliToolId="claude"
        availableInstances={[inst('claude')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ enabled: true, onToggle: vi.fn() }}
      />,
    );
    // Let polling settle.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('prompt-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('terminal-escape-hatch')).not.toBeInTheDocument();
  });

  it('shows attach skeleton until the first /current-output resolves', async () => {
    let resolve: ((res: MockFetchResponse) => void) | undefined;
    const pending = new Promise<MockFetchResponse>((r) => { resolve = r; });
    mockFetch.mockImplementation(() => pending);

    render(
      <TerminalSplitPaneContent
        worktreeId="w-1"
        splitIndex={0}
        cliToolId="claude"
        availableInstances={[inst('claude')]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />,
    );

    expect(screen.getByTestId('terminal-attach-skeleton-0')).toBeInTheDocument();

    await act(async () => {
      resolve?.({ ok: true, json: async () => ({ isRunning: true, fullOutput: 'x', thinking: false }) });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByTestId('terminal-attach-skeleton-0')).not.toBeInTheDocument();
    });
  });

  // Issue #740: AutoYesToggle is now rendered in each PC split footer.
  describe('AutoYesToggle in split footer (Issue #740)', () => {
    beforeEach(() => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: '', thinking: false }),
      );
    });

    it('renders AutoYesToggle in the footer with cliToolName = the split cliToolId', async () => {
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={1}
          cliToolId="codex"
          availableInstances={[inst('claude'), inst('codex')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );

      const toggle = await screen.findByTestId('auto-yes-toggle');
      expect(toggle).toBeInTheDocument();
      expect(toggle.getAttribute('data-cli-tool-name')).toBe('codex');
    });

    it('invokes onAutoYesToggle (the prop passed in) when the toggle is clicked', async () => {
      const onToggle = vi.fn(() => Promise.resolve());
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle }}
        />,
      );

      const toggle = await screen.findByTestId('auto-yes-toggle');
      await act(async () => {
        toggle.click();
        await Promise.resolve();
      });

      expect(onToggle).toHaveBeenCalledTimes(1);
      expect(onToggle).toHaveBeenCalledWith({ enabled: true });
    });

    it('reflects autoYesEnabled on the toggle and suppresses PromptPanel when enabled', async () => {
      mockFetch.mockImplementation(() =>
        okJson({
          isRunning: true,
          fullOutput: '',
          thinking: false,
          isPromptWaiting: true,
          promptData: { type: 'yes_no', question: 'Continue?' },
          // Issue #3821: suppressed while the server says Auto-Yes is answering it.
          autoYesDecision: { state: 'answering', reason: null, observedAt: 1 },
        }),
      );
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ enabled: true, onToggle: vi.fn() }}
        />,
      );

      const toggle = await screen.findByTestId('auto-yes-toggle');
      expect(toggle.getAttribute('data-enabled')).toBe('true');
      // Regression guard: showPrompt = prompt.visible && !autoYesEnabled.
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByTestId('prompt-panel')).not.toBeInTheDocument();
    });

    it('routes each split toggle to its OWN onAutoYesToggle handler (per-split independence)', async () => {
      const onToggleClaude = vi.fn(() => Promise.resolve());
      const onToggleCodex = vi.fn(() => Promise.resolve());
      render(
        <>
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={0}
            cliToolId="claude"
            availableInstances={[inst('claude'), inst('codex')]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: onToggleClaude }}
          />
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={1}
            cliToolId="codex"
            availableInstances={[inst('claude'), inst('codex')]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: onToggleCodex }}
          />
        </>,
      );

      const toggles = await screen.findAllByTestId('auto-yes-toggle');
      expect(toggles).toHaveLength(2);
      const claudeToggle = toggles.find(t => t.getAttribute('data-cli-tool-name') === 'claude');
      const codexToggle = toggles.find(t => t.getAttribute('data-cli-tool-name') === 'codex');
      expect(claudeToggle).toBeDefined();
      expect(codexToggle).toBeDefined();

      await act(async () => {
        codexToggle?.click();
        await Promise.resolve();
      });

      // Only the codex split's handler fires; claude's stays untouched.
      expect(onToggleCodex).toHaveBeenCalledTimes(1);
      expect(onToggleClaude).not.toHaveBeenCalled();
    });
  });

  // Issue #743 / #1079: the derived agent status renders as a `StatusDot`
  // inside the instance-selector trigger (the session title bar). `cliStatus:
  // BranchStatus` is a subset of `StatusDotStatus`, so it flows straight into
  // the `status` prop. The dot is decorative (aria-hidden) inside the labeled
  // trigger button; running/generating animate via StatusDot's glow.
  describe('status indicator in split header (Issue #743 / #1079)', () => {
    beforeEach(() => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: '', thinking: false }),
      );
    });

    // 1. State-specific rendering via StatusDot semantics: idle→muted, ready→
    //    success, waiting→warning; running/generating add the glow animation.
    it.each([
      ['idle', 'bg-muted-foreground', false],
      ['ready', 'bg-success', false],
      ['waiting', 'bg-warning', false],
      ['running', 'bg-success', true],
      ['generating', 'bg-success', true],
    ] as const)(
      'renders %s status as a StatusDot with class %s (glow=%s)',
      async (status, colorClass, hasGlow) => {
        render(
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={0}
            cliToolId="claude"
            availableInstances={[inst('claude')]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: vi.fn() }}
            cliStatus={status}
          />,
        );

        const indicator = await screen.findByTestId('split-status-indicator-0');
        expect(indicator).toBeInTheDocument();
        expect(indicator.className).toContain(colorClass);
        // Decorative inside the labeled trigger button; tooltip via title.
        expect(indicator.getAttribute('title')).toBeTruthy();
        expect(indicator.getAttribute('aria-hidden')).toBe('true');

        if (hasGlow) {
          expect(indicator.className).toContain('animate-status-glow');
        } else {
          expect(indicator.className).not.toContain('animate-status-glow');
        }
      },
    );

    // 2. Fallback when cliStatus prop is omitted -> idle (muted dot). The existing
    //    call sites that never pass cliStatus must keep working unchanged (S3-002).
    it('falls back to idle (muted StatusDot) when cliStatus is omitted', async () => {
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );

      const indicator = await screen.findByTestId('split-status-indicator-0');
      expect(indicator).toBeInTheDocument();
      expect(indicator.className).toContain('bg-muted-foreground');
      expect(indicator.className).not.toContain('animate-status-glow');
    });

    // 3. Per-split independence: split 0 running (glow), split 1 idle (muted)
    //    render independently with distinct data-testids.
    it('renders each split status independently (A=running glow, B=idle muted)', async () => {
      render(
        <>
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={0}
            cliToolId="claude"
            availableInstances={[inst('claude'), inst('codex')]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: vi.fn() }}
            cliStatus="running"
          />
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={1}
            cliToolId="codex"
            availableInstances={[inst('claude'), inst('codex')]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: vi.fn() }}
            cliStatus="idle"
          />
        </>,
      );

      const indicator0 = await screen.findByTestId('split-status-indicator-0');
      const indicator1 = await screen.findByTestId('split-status-indicator-1');

      expect(indicator0.className).toContain('animate-status-glow');

      expect(indicator1.className).toContain('bg-muted-foreground');
      expect(indicator1.className).not.toContain('animate-status-glow');
    });
  });

  // Issue #744: HistoryPane is now embedded inside each PC split and shows only
  // this split's cliToolId's messages, fetched via useSplitMessages.
  describe('embedded per-split HistoryPane (Issue #744)', () => {
    beforeEach(() => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: '', thinking: false }),
      );
      for (const k of Object.keys(splitMessagesByCli)) delete splitMessagesByCli[k];
      splitMessagesRefresh.mockClear();
    });

    it('renders a HistoryPane inside the split', async () => {
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );
      const pane = await screen.findByTestId('history-pane');
      expect(pane).toBeInTheDocument();
      // splitIndex flows through for per-split highlight namespace.
      expect(pane.getAttribute('data-split-index')).toBe('0');
      // cliToolId flows through (metadata).
      expect(pane.getAttribute('data-cli-tool-id')).toBe('claude');
    });

    it('passes this split cliToolId messages (from useSplitMessages) to HistoryPane', async () => {
      splitMessagesByCli['codex'] = [
        { id: 'm1', content: 'codex one' },
        { id: 'm2', content: 'codex two' },
      ];
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={1}
          cliToolId="codex"
          availableInstances={[inst('claude'), inst('codex')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );
      const pane = await screen.findByTestId('history-pane');
      expect(pane.getAttribute('data-cli-tool-id')).toBe('codex');
      expect(pane.getAttribute('data-message-count')).toBe('2');
    });

    it('shows each split its OWN cliToolId messages simultaneously (A=claude, B=codex)', async () => {
      splitMessagesByCli['claude'] = [{ id: 'c1', content: 'claude msg' }];
      splitMessagesByCli['codex'] = [
        { id: 'x1', content: 'codex msg a' },
        { id: 'x2', content: 'codex msg b' },
      ];
      render(
        <>
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={0}
            cliToolId="claude"
            availableInstances={[inst('claude'), inst('codex')]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: vi.fn() }}
          />
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={1}
            cliToolId="codex"
            availableInstances={[inst('claude'), inst('codex')]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: vi.fn() }}
          />
        </>,
      );
      const panes = await screen.findAllByTestId('history-pane');
      expect(panes).toHaveLength(2);
      const claudePane = panes.find(p => p.getAttribute('data-cli-tool-id') === 'claude');
      const codexPane = panes.find(p => p.getAttribute('data-cli-tool-id') === 'codex');
      expect(claudePane?.getAttribute('data-message-count')).toBe('1');
      expect(codexPane?.getAttribute('data-message-count')).toBe('2');
      // Distinct namespaces per split index.
      expect(claudePane?.getAttribute('data-split-index')).toBe('0');
      expect(codexPane?.getAttribute('data-split-index')).toBe('1');
    });

    it('routes HistoryPane onInsertToMessage through this split onHistoryInsertToMessage handler', async () => {
      const onHistoryInsertToMessage = vi.fn();
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={2}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          history={{ onInsertToMessage: onHistoryInsertToMessage }}
        />,
      );
      const insertBtn = await screen.findByTestId('history-insert');
      await act(async () => {
        insertBtn.click();
        await Promise.resolve();
      });
      // The split forwards the insert to its own (splitIndex-bound) handler.
      // The parent closes the loop by setting pendingInsertTextMap.set(2, text).
      expect(onHistoryInsertToMessage).toHaveBeenCalledTimes(1);
      expect(onHistoryInsertToMessage).toHaveBeenCalledWith('inserted-from-history');
    });

    it('forwards pendingInsertText to this split MessageInput (parent-closed loop)', async () => {
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={2}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          pendingInsertText="from-parent"
        />,
      );
      const input = await screen.findByTestId('message-input-2');
      expect(input.getAttribute('data-pending-insert')).toBe('from-parent');
    });
  });

  // Issue #1171: per-split session End (×) button.
  describe('per-split End (×) button (Issue #1171)', () => {
    const reviewInstance: AgentInstance = {
      id: 'claude-2',
      cliTool: 'claude',
      alias: 'Review agent',
      order: 1,
    };

    it('shows the End button only when THIS split session is running', async () => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: 'live', thinking: false }),
      );
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          instanceId="claude"
          instance={inst('claude')}
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          onRequestSessionEnd={vi.fn()}
        />,
      );
      expect(await screen.findByTestId('terminal-end-session-button-0')).toBeInTheDocument();
    });

    // Issue #2307: the End button hover hint moved from a native `title` to
    // common/Tooltip (the ActivityBar mechanism, Issue #730) so it appears
    // faster and is reachable by keyboard.
    it('wraps the End button in a Tooltip instead of a native title', async () => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: 'live', thinking: false }),
      );
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          instanceId="claude"
          instance={inst('claude')}
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          onRequestSessionEnd={vi.fn()}
        />,
      );
      const btn = await screen.findByTestId('terminal-end-session-button-0');
      expect(btn.getAttribute('title')).toBeNull();
      expect(btn.parentElement).toHaveAttribute('data-testid', 'tooltip-wrapper');

      vi.useFakeTimers();
      fireEvent.mouseEnter(btn);
      act(() => {
        vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
      });
      const tooltip = screen.getByRole('tooltip', { hidden: true });
      expect(tooltip.textContent).toBe(btn.getAttribute('aria-label'));
      vi.useRealTimers();
    });

    it('hides the End button when the split session is not running', async () => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: false, fullOutput: '', thinking: false }),
      );
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          onRequestSessionEnd={vi.fn()}
        />,
      );
      await waitFor(() =>
        expect(screen.getByTestId('terminal-active').textContent).toBe('false'),
      );
      expect(screen.queryByTestId('terminal-end-session-button-0')).not.toBeInTheDocument();
    });

    it('does not render the End button when onRequestSessionEnd is omitted', async () => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: 'live', thinking: false }),
      );
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );
      await waitFor(() =>
        expect(screen.getByTestId('terminal-active').textContent).toBe('true'),
      );
      expect(screen.queryByTestId('terminal-end-session-button-0')).not.toBeInTheDocument();
    });

    it('requests session end with this split OWN snapshotted target (alias-first label)', async () => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: 'live', thinking: false }),
      );
      const onRequestSessionEnd = vi.fn();
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={1}
          cliToolId="claude"
          instanceId="claude-2"
          instance={reviewInstance}
          availableInstances={[inst('claude'), reviewInstance]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          onRequestSessionEnd={onRequestSessionEnd}
        />,
      );
      const btn = await screen.findByTestId('terminal-end-session-button-1');
      // Localized aria-label / tooltip present (name interpolation via i18n key).
      expect(btn.getAttribute('aria-label')).toBeTruthy();
      fireEvent.click(btn);
      expect(onRequestSessionEnd).toHaveBeenCalledWith({
        cliToolId: 'claude',
        instanceId: 'claude-2',
        label: 'Review agent',
      });
    });

    it('builds independent targets for split 0 (claude) and split 1 (claude-2)', async () => {
      mockFetch.mockImplementation(() =>
        okJson({ isRunning: true, fullOutput: 'live', thinking: false }),
      );
      const end0 = vi.fn();
      const end1 = vi.fn();
      render(
        <>
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={0}
            cliToolId="claude"
            instanceId="claude"
            instance={inst('claude')}
            availableInstances={[inst('claude'), reviewInstance]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: vi.fn() }}
            onRequestSessionEnd={end0}
          />
          <TerminalSplitPaneContent
            worktreeId="w-1"
            splitIndex={1}
            cliToolId="claude"
            instanceId="claude-2"
            instance={reviewInstance}
            availableInstances={[inst('claude'), reviewInstance]}
            onInstanceChange={vi.fn()}
            onFocus={vi.fn()}
            autoYes={{ onToggle: vi.fn() }}
            onRequestSessionEnd={end1}
          />
        </>,
      );
      fireEvent.click(await screen.findByTestId('terminal-end-session-button-0'));
      fireEvent.click(await screen.findByTestId('terminal-end-session-button-1'));
      expect(end0).toHaveBeenCalledWith({ cliToolId: 'claude', instanceId: 'claude', label: 'claude' });
      expect(end1).toHaveBeenCalledWith({ cliToolId: 'claude', instanceId: 'claude-2', label: 'Review agent' });
      // Split 0's button never fired split 1's handler and vice versa.
      expect(end0).toHaveBeenCalledTimes(1);
      expect(end1).toHaveBeenCalledTimes(1);
    });
  });
  /**
   * Issue #1879: the unsent-input bar.
   *
   * These run the REAL `UnsentComposerBar` against REAL raw fixtures through the
   * real polling hook, so they cover the whole chain the Issue asks to be wired:
   * frame → `extractComposerText` → `terminal.composerText` → render gate → the
   * existing `special-keys` endpoint. A mocked bar would have proven only that a
   * prop was passed.
   */
  describe('unsent-input bar (Issue #1879)', () => {
    const COMPOSER_FIXTURES = path.resolve(
      __dirname,
      '../../lib/detection/fixtures/claude-live-1879',
    );
    const frame = (name: string): string =>
      fs.readFileSync(path.join(COMPOSER_FIXTURES, `${name}.txt`), 'utf-8');

    /** Reply with a fixed frame plus whatever detection flags the case needs. */
    function serveFrame(name: string, flags: Record<string, unknown> = {}) {
      mockFetch.mockImplementation(() =>
        okJson({
          isRunning: true,
          cliToolId: 'claude',
          fullOutput: frame(name),
          thinking: false,
          isSelectionListActive: false,
          isPagerActive: false,
          isPromptWaiting: false,
          isUnclassifiedActive: false,
          ...flags,
        }),
      );
    }

    /**
     * The POST calls the bar made. `mockFetch` is declared with the poll's
     * one-argument signature, so the init object needs one cast to read.
     */
    function postedCalls(): Array<readonly [string, RequestInit]> {
      return (mockFetch.mock.calls as unknown as Array<[string | URL | Request, RequestInit | undefined]>)
        .map(([input, init]) => [getUrlString(input), init] as const)
        .filter((entry): entry is readonly [string, RequestInit] => entry[1]?.method === 'POST');
    }

    function renderPane() {
      render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />,
      );
    }

    it('shows the bar at a plain idle prompt, where every Enter surface is gated off', async () => {
      // `isUnclassifiedActive: false` + `isSelectionListActive: false` is exactly
      // the state in which NavigationButtons and TerminalEscapeHatch are hidden
      // by design (#1017/#1494). The bar appearing here is the feature.
      serveFrame('composer-residual-plain');
      renderPane();

      await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
      expect(screen.getByTestId('unsent-composer-text')).toHaveTextContent('echo PREFILLED');
      expect(screen.queryByTestId('terminal-escape-hatch')).not.toBeInTheDocument();
      expect(screen.queryByTestId('navigation-buttons')).not.toBeInTheDocument();
    });

    it.each([
      ['a selection list is active', { isSelectionListActive: true }],
      ['the frame is unclassified', { isUnclassifiedActive: true }],
      ['the CLI is generating', { thinking: true }],
    ])('still shows the bar when %s — the gate is the contents, not a flag', async (_label, flags) => {
      serveFrame('composer-residual-plain', flags);
      renderPane();

      await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
    });

    it('does not show the bar for a dim ghost, however real it looks once stripped', async () => {
      serveFrame('composer-ghost-suggestion');
      renderPane();

      await waitFor(() => expect(screen.getByTestId('terminal-display')).toBeInTheDocument());
      expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument();
    });

    it('does not show the bar for an empty composer', async () => {
      serveFrame('composer-empty');
      renderPane();

      await waitFor(() => expect(screen.getByTestId('terminal-display')).toBeInTheDocument());
      expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument();
    });

    it('leaves the escape-hatch gate untouched: unclassified + empty composer = hatch, no bar', async () => {
      // The existing guard, unchanged. An unclassified overlay still gets its
      // navigation pad, and an empty composer still offers no way to send Enter.
      let fetchCount = 0;
      mockFetch.mockImplementation(async () => {
        fetchCount += 1;
        if (fetchCount > 1) await new Promise(resolve => setTimeout(resolve, 550));
        return okJson({
          isRunning: true,
          cliToolId: 'claude',
          fullOutput: frame('composer-empty'),
          thinking: false,
          isSelectionListActive: false,
          isPagerActive: false,
          isPromptWaiting: false,
          isUnclassifiedActive: true,
        });
      });
      renderPane();

      await waitFor(
        () => expect(screen.getByTestId('terminal-escape-hatch')).toBeInTheDocument(),
        { timeout: 1500 },
      );
      expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument();
    });

    it('sends Enter to the existing special-keys endpoint — no new API', async () => {
      serveFrame('composer-residual-slash');
      renderPane();

      await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.run' }));

      await waitFor(() => {
        const posted = postedCalls();
        expect(posted.length).toBeGreaterThan(0);
        expect(posted[0][0]).toBe('/api/worktrees/w-1/special-keys');
        expect(JSON.parse(posted[0][1].body as string)).toEqual({
          cliToolId: 'claude',
          keys: ['Enter'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        });
      });
    });

    it('clears the composer through the clear-composer endpoint', async () => {
      serveFrame('composer-residual-slash');
      renderPane();

      await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));

      await waitFor(() => {
        const posted = postedCalls();
        expect(posted.map(([url]) => url)).toContain('/api/worktrees/w-1/clear-composer');
      });
    });

    describe('Clear failure is bound to its destination (Issue #3954)', () => {
      type Impl = (i: string | URL | Request, init?: RequestInit) => unknown;
      const impl = (f: Impl) =>
        (mockFetch as unknown as { mockImplementation: (g: Impl) => void }).mockImplementation(f);
      const failJson = { ok: true, status: 200, json: async () => ({ success: true, cleared: false }) };
      const pane = (instanceId: string) => (
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          instanceId={instanceId}
          availableInstances={[inst('claude'), { ...inst('claude'), id: 'claude-2', order: 1 }]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
        />
      );
      const live = () => okJson({
        isRunning: true, cliToolId: 'claude', fullOutput: frame('composer-residual-slash'), thinking: false,
        isSelectionListActive: false, isPagerActive: false, isPromptWaiting: false, isUnclassifiedActive: false,
      });

      it('drops the failure when the split changes instance; a plain re-render keeps it', async () => {
        impl((_i, init) => (init?.method === 'POST' ? Promise.resolve(failJson) : live()));
        const { rerender } = render(pane('claude'));
        await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));
        await screen.findByTestId('unsent-composer-clear-error');
        rerender(pane('claude'));
        expect(screen.getByTestId('unsent-composer-clear-error')).toBeInTheDocument();
        rerender(pane('claude-2'));
        expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
      });

      it('discards a late answer aimed at the previous instance', async () => {
        let resolve!: (r: unknown) => void;
        impl((_i, init) => (init?.method === 'POST' ? new Promise((r) => { resolve = r; }) : live()));
        const { rerender } = render(pane('claude'));
        await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));
        rerender(pane('claude-2'));
        resolve(failJson);
        await new Promise((r) => setTimeout(r, 20));
        expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
      });

      it('does not bring the failure back when an older Clear answers after Run', async () => {
        let resolve!: (r: unknown) => void;
        impl((_i, init) => (init?.method === 'POST' ? new Promise((r) => { resolve = r; }) : live()));
        render(pane('claude'));
        await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.run' }));
        resolve(failJson);
        await new Promise((r) => setTimeout(r, 20));
        expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
      });

      it('Run and the dismiss button remove a stale failure', async () => {
        impl((_i, init) => (init?.method === 'POST' ? Promise.resolve(failJson) : live()));
        render(pane('claude'));
        await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));
        await screen.findByTestId('unsent-composer-clear-error');
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clearError.dismiss' }));
        expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));
        await screen.findByTestId('unsent-composer-clear-error');
        fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.run' }));
        await waitFor(() => expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument());
      });
    });

    it.each([
      ['409 INSTANCE_INPUT_BUSY', 409, { code: 'INSTANCE_INPUT_BUSY' }, 'busy'],
      ['another server\'s 409', 409, { code: 'session_owned_by_other_server' }, 'otherServer'],
      ['200 with cleared:false', 200, { success: true, cleared: false }, 'notCleared'],
    ])('Issue #3954: keeps the Clear failure on screen after the bar hides (%s)', async (_l, status, body, key) => {
      // The failed Clear is followed by a frame with no composer text (a dialog).
      let posted = false;
      const base = (name: string) => ({
        isRunning: true, cliToolId: 'claude', fullOutput: frame(name), thinking: false,
        isSelectionListActive: false, isPagerActive: false, isPromptWaiting: false, isUnclassifiedActive: false,
      });
      (mockFetch as unknown as { mockImplementation: (f: (i: string | URL | Request, init?: RequestInit) => unknown) => void })
        .mockImplementation((_input, init) => {
          if (init?.method === 'POST') {
            posted = true;
            return Promise.resolve({ ok: status < 400, status, json: async () => body });
          }
          return okJson(base(posted ? 'composer-ghost-suggestion' : 'composer-residual-slash'));
        });
      renderPane();

      await waitFor(() => expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));

      await waitFor(() => expect(screen.getByTestId('unsent-composer-clear-error')).toHaveTextContent(
        `worktree.unsentComposer.clearError.${key}`,
      ));
      await waitFor(() => expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument());
      expect(screen.getByTestId('unsent-composer-clear-error')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'worktree.unsentComposer.run' })).not.toBeInTheDocument();
    });
  });
  /**
   * Issue #2406: the composer's "Queued (session busy)" toast (#806) fired on
   * every send to a live pane, because `isProcessing` was wired to
   * `terminal.isRunning` — which has meant "a tmux session exists and is
   * healthy" since Issue #2238, not "the agent is mid-turn".
   *
   * Both cases below keep `isRunning: true` (a live pane, the send button
   * enabled) and vary ONLY the merged status verdict, so the suite cannot pass
   * by accident on a pane that simply has no session.
   */
  describe('queued-send toast gate (Issue #2406)', () => {
    const QUEUED = 'Queued (session busy)';

    function renderWithStatus(sessionStatus: string, showToast: (m: string, t?: string) => void) {
      mockFetch.mockImplementation(() =>
        okJson({
          isRunning: true,
          fullOutput: `claude body (${sessionStatus})`,
          thinking: false,
          sessionStatus,
        }),
      );

      return render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="claude"
          availableInstances={[inst('claude')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          history={{ showToast }}
        />,
      );
    }

    it('does NOT toast when the agent is ready (session alive, nothing running)', async () => {
      const showToast = vi.fn();
      renderWithStatus('ready', showToast);

      // The poll has landed and reported a LIVE session, so this is the exact
      // frame the old wiring called "busy".
      await waitFor(() =>
        expect(screen.getByTestId('terminal-output').textContent).toBe('claude body (ready)'),
      );
      expect(screen.getByTestId('terminal-active').textContent).toBe('true');
      expect(screen.getByTestId('message-input-0').getAttribute('data-is-processing')).toBe('false');

      fireEvent.click(screen.getByTestId('message-input-send-0'));

      expect(showToast).not.toHaveBeenCalled();
    });

    it('still toasts when the agent is generating (sessionStatus running)', async () => {
      const showToast = vi.fn();
      renderWithStatus('running', showToast);

      await waitFor(() =>
        expect(screen.getByTestId('terminal-output').textContent).toBe('claude body (running)'),
      );
      await waitFor(() =>
        expect(screen.getByTestId('message-input-0').getAttribute('data-is-processing')).toBe('true'),
      );

      fireEvent.click(screen.getByTestId('message-input-send-0'));

      expect(showToast).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining(QUEUED), 'warning');
    });

    it('does NOT toast while the pane sits at a prompt (waiting), which is not a turn', async () => {
      const showToast = vi.fn();
      renderWithStatus('waiting', showToast);

      await waitFor(() =>
        expect(screen.getByTestId('terminal-output').textContent).toBe('claude body (waiting)'),
      );
      expect(screen.getByTestId('message-input-0').getAttribute('data-is-processing')).toBe('false');

      fireEvent.click(screen.getByTestId('message-input-send-0'));

      expect(showToast).not.toHaveBeenCalled();
    });
  });

  /**
   * Issue #2810 (B1): a pane whose title bar reads "cannot tell" does not call
   * the session busy either. The phone stopped doing so with #2775 — its
   * composer reads the list API's `isProcessing`, which an unreadable frame no
   * longer raises — while PC's split kept gating the toast on its own poller's
   * `sessionStatus === 'running'`, the detector's floor for that frame.
   *
   * `cliStatusUnclassified` is `isUnclassifiedCliStatus` of the same entry the
   * phone reads (`WorktreeDetailDesktop`); the poller still says `running`, so
   * the case below is exactly the frame that used to toast.
   */
  describe('queued-send toast gate: unclassified pane (Issue #2810)', () => {
    const QUEUED = 'Queued (session busy)';

    function renderRunning(cliStatusUnclassified: boolean, showToast: (m: string, t?: string) => void) {
      mockFetch.mockImplementation(() =>
        okJson({
          isRunning: true,
          fullOutput: 'codex body (running)',
          thinking: false,
          sessionStatus: 'running',
          sessionStatusReason: 'default',
          isUnclassifiedActive: true,
        }),
      );

      return render(
        <TerminalSplitPaneContent
          worktreeId="w-1"
          splitIndex={0}
          cliToolId="codex"
          availableInstances={[inst('codex')]}
          onInstanceChange={vi.fn()}
          onFocus={vi.fn()}
          autoYes={{ onToggle: vi.fn() }}
          history={{ showToast }}
          cliStatus="ready"
          cliStatusUnclassified={cliStatusUnclassified}
        />,
      );
    }

    it('does NOT toast when the title bar reads "cannot tell"', async () => {
      const showToast = vi.fn();
      renderRunning(true, showToast);

      // The poll has landed with `running`, so this is the frame that toasted.
      await waitFor(() =>
        expect(screen.getByTestId('terminal-output').textContent).toBe('codex body (running)'),
      );
      expect(screen.getByTestId('message-input-0').getAttribute('data-is-processing')).toBe('false');

      fireEvent.click(screen.getByTestId('message-input-send-0'));

      expect(showToast).not.toHaveBeenCalled();
    });

    it('the same frame still toasts on a pane the list API has not flagged', async () => {
      const showToast = vi.fn();
      renderRunning(false, showToast);

      await waitFor(() =>
        expect(screen.getByTestId('message-input-0').getAttribute('data-is-processing')).toBe('true'),
      );

      fireEvent.click(screen.getByTestId('message-input-send-0'));

      expect(showToast).toHaveBeenCalledWith(expect.stringContaining(QUEUED), 'warning');
    });
  });
});
