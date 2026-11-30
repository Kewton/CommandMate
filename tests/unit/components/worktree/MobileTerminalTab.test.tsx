/**
 * Tests for MobileTerminalTab navigation-hatch parity (Issue #1494 / #1496).
 *
 * Mobile previously rendered only the read-only TerminalDisplay, so an
 * unclassified TUI overlay (e.g. Claude `/help`) had no on-screen keys at all.
 * These tests assert the shared TerminalEscapeHatch navigation pad now appears on
 * mobile under the same gate the PC footer uses, and drives the special-keys API.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Stub the heavy read-only terminal surface; this suite only cares about the hatch.
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => <div data-testid="terminal-display" />,
}));

const { useTerminalPanePollingMock } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: useTerminalPanePollingMock,
}));

import { MobileTerminalTab } from '@/components/worktree/MobileTerminalTab';

interface PaneOverrides {
  isUnclassifiedActive?: boolean;
  isSelectionListActive?: boolean;
  promptVisible?: boolean;
  /** Issue #1879: text sitting unsent in the CLI composer. */
  composerText?: string;
}

function mockPaneState({
  isUnclassifiedActive = false,
  isSelectionListActive = false,
  promptVisible = false,
  composerText = '',
}: PaneOverrides) {
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'output',
      realtimeSnippet: 'output',
      isRunning: true,
      isThinking: false,
      isSelectionListActive,
      isPagerActive: false,
      isUnclassifiedActive,
      composerText,
      attaching: false,
      autoScroll: true,
    },
    prompt: { visible: promptVisible, data: null, messageId: null, answering: false },
    // Issue #2042: part of the hook's return. Kept here so the mock does
    // not claim a shape the hook never returns — the panes read
    // `agentSession.session` unconditionally.
    agentSession: { session: null, context: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(),
  });
}

describe('MobileTerminalTab navigation hatch (Issue #1494 / #1496)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('shows the navigation hatch when the frame is unclassified (e.g. /help)', () => {
    mockPaneState({ isUnclassifiedActive: true });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.getByLabelText('Send Left')).toBeInTheDocument();
    expect(screen.getByLabelText('Send Right')).toBeInTheDocument();
    expect(screen.getByLabelText('Send Escape')).toBeInTheDocument();
  });

  it('hides the navigation hatch when the frame is classified/idle', () => {
    mockPaneState({ isUnclassifiedActive: false });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.queryByLabelText('Send Left')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Send Escape')).not.toBeInTheDocument();
  });

  it('hides the navigation hatch while a prompt panel is driving the session (parity with PC, /model=#1495)', () => {
    mockPaneState({ isUnclassifiedActive: true, promptVisible: true });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.queryByLabelText('Send Left')).not.toBeInTheDocument();
  });

  it('sends the arrow key through the special-keys API from the mobile hatch', async () => {
    mockPaneState({ isUnclassifiedActive: true });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" instanceId="claude" />);
    fireEvent.click(screen.getByLabelText('Send Right'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/worktrees/w-1/special-keys');
    expect(JSON.parse((options as RequestInit).body as string)).toEqual({
      cliToolId: 'claude',
      keys: ['Right'],
      operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
    });
  });
});
/**
 * Issue #1879: mobile parity for the unsent-input bar.
 *
 * The PC footer got the bar; a phone is where a half-typed composer is most
 * likely to be found, and the Issue requires both surfaces to reach it. These
 * also pin the gate: it is the text, and only the text.
 */
describe('MobileTerminalTab unsent-input bar (Issue #1879)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('shows the bar when the composer holds unsent text', () => {
    mockPaneState({ composerText: '/work-plan' });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument();
    expect(screen.getByTestId('unsent-composer-text')).toHaveTextContent('/work-plan');
  });

  it('hides the bar when the composer is empty — no Enter affordance', () => {
    mockPaneState({ composerText: '' });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'worktree.unsentComposer.run' })).not.toBeInTheDocument();
  });

  it.each([
    ['classified/idle', { isUnclassifiedActive: false }],
    ['unclassified', { isUnclassifiedActive: true }],
    ['a selection list is up', { isSelectionListActive: true }],
    ['a prompt panel is up', { promptVisible: true }],
  ])('shows the bar regardless of detection state (%s)', (_label, flags) => {
    mockPaneState({ composerText: '/work-plan', ...flags });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.getByTestId('unsent-composer-bar')).toBeInTheDocument();
  });

  it('leaves the navigation-hatch gate untouched (unclassified + empty composer)', () => {
    mockPaneState({ isUnclassifiedActive: true, composerText: '' });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.getByLabelText('Send Escape')).toBeInTheDocument();
    expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument();
  });

  it('sends Enter through the existing special-keys endpoint', async () => {
    mockPaneState({ composerText: '/work-plan' });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" instanceId="claude" />);
    fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.run' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/worktrees/w-1/special-keys');
    expect(JSON.parse((options as RequestInit).body as string)).toEqual({
      cliToolId: 'claude',
      keys: ['Enter'],
      operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
    });
  });

  it('clears through the clear-composer endpoint', async () => {
    mockPaneState({ composerText: '/work-plan' });
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" instanceId="claude" />);
    fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/worktrees/w-1/clear-composer');
  });
});

describe('MobileTerminalTab Clear failure (Issue #3954)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it.each([
    ['409 INSTANCE_INPUT_BUSY', 409, { code: 'INSTANCE_INPUT_BUSY' }, 'busy'],
    ["another server's 409", 409, { code: 'session_owned_by_other_server' }, 'otherServer'],
    ['200 with cleared:false', 200, { success: true, cleared: false }, 'notCleared'],
  ])('keeps the message after the bar hides (%s)', async (_l, status, body, key) => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) })));
    mockPaneState({ composerText: '/work-plan' });
    const { rerender } = render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" instanceId="claude" />);
    fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clear' }));
    await waitFor(() => expect(screen.getByTestId('unsent-composer-clear-error')).toHaveTextContent(
      `worktree.unsentComposer.clearError.${key}`,
    ));

    // The next poll's frame holds no composer text (a dialog): the bar goes.
    mockPaneState({ composerText: '' });
    // `disableAutoFollow` only forces a re-render of the memoised tab.
    rerender(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" instanceId="claude" disableAutoFollow />);
    expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument();
    expect(screen.getByTestId('unsent-composer-clear-error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'worktree.unsentComposer.run' })).not.toBeInTheDocument();
  });
});

describe('MobileTerminalTab Clear failure is bound to its destination (Issue #3954)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  const tab = (instanceId: string, extra: Record<string, unknown> = {}) => (
    <MobileTerminalTab worktreeId="w-1" cliToolId="claude" instanceId={instanceId} {...extra} />
  );
  const clearBtn = () => screen.getByRole('button', { name: 'worktree.unsentComposer.clear' });
  const failNotice = { ok: true, status: 200, json: () => Promise.resolve({ success: true, cleared: false }) };

  async function failedClear() {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(failNotice)));
    mockPaneState({ composerText: '/work-plan' });
    const view = render(tab('claude'));
    fireEvent.click(clearBtn());
    await screen.findByTestId('unsent-composer-clear-error');
    return view;
  }

  it('drops the failure when the instance changes', async () => {
    const { rerender } = await failedClear();
    rerender(tab('claude-2'));
    expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
  });

  it('negative: a plain re-render of the same instance keeps it', async () => {
    const { rerender } = await failedClear();
    rerender(tab('claude', { disableAutoFollow: true }));
    expect(screen.getByTestId('unsent-composer-clear-error')).toBeInTheDocument();
  });

  it('discards a late answer that was aimed at the previous instance', async () => {
    let resolve!: (r: unknown) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { resolve = r; })));
    mockPaneState({ composerText: '/work-plan' });
    const { rerender } = render(tab('claude'));
    fireEvent.click(clearBtn());
    rerender(tab('claude-2'));
    resolve(failNotice);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
  });

  it('Run removes a stale failure', async () => {
    await failedClear();
    fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.run' }));
    await waitFor(() => expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument());
  });

  it('does not bring the failure back when an older Clear answers after Run (or a dismissal)', async () => {
    let resolve!: (r: unknown) => void;
    vi.stubGlobal('fetch', vi.fn((url: string) => (
      url.includes('clear-composer') ? new Promise((r) => { resolve = r; }) : Promise.resolve(failNotice)
    )));
    mockPaneState({ composerText: '/work-plan' });
    render(tab('claude'));
    fireEvent.click(clearBtn());
    fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.run' }));
    resolve(failNotice);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
  });

  it('the dismiss button removes it even when the bar is gone', async () => {
    const { rerender } = await failedClear();
    mockPaneState({ composerText: '' });
    rerender(tab('claude', { disableAutoFollow: true }));
    expect(screen.queryByTestId('unsent-composer-bar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'worktree.unsentComposer.clearError.dismiss' }));
    expect(screen.queryByTestId('unsent-composer-clear-error')).not.toBeInTheDocument();
  });
});

describe('MobileTerminalTab opencode quick keys (Issue #2046, folded by #2106)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Issue #2106: the disclosure state is persisted device-wide, and jsdom
    // shares one localStorage across the tests in this file — without this a
    // test that opens the strip would leave the next one already open.
    window.localStorage.clear();
    fetchMock = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true }) }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  /** Issue #2106: the strip starts closed; reveal it the way a user would. */
  function openQuickKeys(): void {
    fireEvent.click(screen.getByTestId('opencode-quick-keys-toggle'));
  }

  it('renders the collapsed disclosure for opencode and nothing for another tool', () => {
    mockPaneState({});
    const { unmount } = render(<MobileTerminalTab worktreeId="w-1" cliToolId="opencode" />);
    // Issue #2106: closed by default, so the toggle is present and the strip is not.
    expect(screen.getByTestId('opencode-quick-keys-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('opencode-quick-keys')).not.toBeInTheDocument();
    openQuickKeys();
    expect(screen.getByTestId('opencode-quick-keys')).toBeInTheDocument();
    unmount();

    mockPaneState({});
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="claude" />);
    expect(screen.queryByTestId('opencode-quick-keys')).not.toBeInTheDocument();
    expect(screen.queryByTestId('opencode-quick-keys-toggle')).not.toBeInTheDocument();
  });

  it('disables the session-scoped chords while agentSession.session is null', () => {
    // `mockPaneState` returns `{ session: null }` — a pane before its first
    // turn, which is where opencode's leader stops consuming the letter.
    mockPaneState({});
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="opencode" />);
    openQuickKeys();

    expect(screen.getByTestId('opencode-quick-key-undo')).toBeDisabled();
    expect(screen.getByTestId('opencode-quick-key-commands')).toBeEnabled();
  });

  it('POSTs the two-step leader chord for an enabled button', async () => {
    mockPaneState({});
    render(<MobileTerminalTab worktreeId="w-1" cliToolId="opencode" />);
    openQuickKeys();
    fireEvent.click(screen.getByTestId('opencode-quick-key-agents'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/worktrees/w-1/special-keys');
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      cliToolId: 'opencode',
      keys: ['C-x', 'a'],
      operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
    });
  });
});
