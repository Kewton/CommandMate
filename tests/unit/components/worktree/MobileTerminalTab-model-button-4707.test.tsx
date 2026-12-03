/**
 * The phone's model button actually sends the chord for opencode-v2 (#4707-1).
 *
 * The table in `tests/unit/config/terminal-mobile-model-button-4707.test.ts`
 * pins `opencodeModelPickerKeys`'s answer; this file drives the real button in
 * `MobileTerminalTab` and reads what went on the wire, so "the phone uses that
 * table" is observed and not only "the table is right".
 *
 * Before the fix v2 fell through to `/model` (the Issue's R3), which is the red
 * this suite was committed with.
 *
 * PM disposition (12-04, plan C): the button sends NO `Escape` for v2 on any
 * screen — the pane's frame is on the pane here, and the POST still carries the
 * plain `['C-x', 'm']`. Known limit (accepted): with a picker / the palette
 * open, the `m` lands in its filter (#2983); nothing is answered, and the chat
 * card's `Escape`-led keys are the way through a dialog. The harness is the one
 * `MobileTerminalTab-session-row-2357.test.tsx` uses: the cache is the seam for
 * the model label, the pane poll is the seam for the frame.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import fs from 'fs';
import path from 'path';
import type { RealtimeEvent } from '@/lib/realtime/types';
import type { AgentSessionSnapshot } from '@/types/agent-session';
import type { CLIToolType } from '@/lib/cli-tools/types';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});

vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => <div data-testid="terminal-display" />,
}));

vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => (
    <div data-testid="chat-transcript">
      <div data-testid="chat-transcript-scroll-container" />
    </div>
  ),
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));

const { useTerminalPanePollingMock, useSplitMessagesMock, cacheState } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
  cacheState: { value: null as null | { worktrees: unknown[]; refresh: () => Promise<void> } },
}));

vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => cacheState.value,
  useWorktreesCacheContext: () => cacheState.value,
  WorktreesCacheProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: useTerminalPanePollingMock,
}));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: useSplitMessagesMock,
}));
vi.mock('@/hooks/useRealtimeConnection', async () => {
  const ReactModule = await import('react');
  return {
    useRealtime: () => ({
      status: 'connected',
      connected: true,
      subscribe: () => {},
      unsubscribe: () => {},
      addListener: () => () => {},
    }),
    useRealtimeListener: (listener: (event: RealtimeEvent) => void) => {
      const ref = ReactModule.useRef(listener);
      ref.current = listener;
      ReactModule.useEffect(() => {}, []);
    },
    useRealtimeSubscription: () => {},
  };
});

import { MobileTerminalTab } from '@/components/worktree/MobileTerminalTab';

const FIXTURES = path.resolve(__dirname, '../../../fixtures');
const read = (dir: string, name: string): string =>
  fs.readFileSync(path.join(FIXTURES, dir, `${name}.txt`), 'utf-8');

/** `ctrl+x m` on the launch screen (no dialog): no Escape. */
const V2_HOME = read('opencode-v2-model-keys-2983', 'home');
/** `ctrl+x m` on the launch screen opened `Select model`. */
const V2_PICKER = read('opencode-v2-model-keys-2983', 'select-model-ctrl-x-m');
/** `ctrl+p` opened the `Commands` palette. */
const V2_PALETTE = read('opencode-v2-model-keys-2983', 'commands-ctrl-p');
/** #2945's approval strip: an Escape here is an answer. */
const V2_APPROVAL = read('opencode-v2-live-2945', 'permission-required');
/** #2945's question form: `esc dismiss` is an answer. */
const V2_QUESTION = read('opencode-v2-live-2945', 'question');

/**
 * `frame` with a dialog-title-shaped history row (`Commands        esc`) above
 * the screen it already holds (review P1-1). Built from the committed fixtures,
 * not a new capture.
 */
function withTitleRow(frame: string): string {
  const lines = frame.split('\n');
  const blank = lines.findIndex((line) => line.trim() === '');
  if (blank < 0) throw new Error('fixture has no blank line to hold the title row');
  lines[blank] = '              Commands                                         esc';
  return lines.join('\n');
}

const WORKTREE_ID = 'wt-4707-model';
const EMPTY_SESSION: AgentSessionSnapshot = { session: null, context: null, diff: null };

function mockPane(output: string): void {
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output,
      realtimeSnippet: '',
      isRunning: true,
      isThinking: false,
      sessionStatus: 'ready',
      isSelectionListActive: false,
      isPagerActive: false,
      isUnclassifiedActive: false,
      composerText: '',
      attaching: false,
      autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: EMPTY_SESSION,
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
  });
  useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn() });
}

/** Publish `sessionStatusByInstance` for THIS worktree, the way `/api/worktrees` does. */
function publishModel(tool: CLIToolType, model: string): void {
  cacheState.value = {
    worktrees: [
      {
        id: WORKTREE_ID,
        name: 'feature/4707',
        sessionStatusByInstance: {
          [tool]: { isRunning: true, isWaitingForResponse: false, isProcessing: false, model },
        },
      },
    ],
    refresh: () => Promise.resolve(),
  };
}

function renderTab(tool: CLIToolType, output: string): void {
  publishModel(tool, 'test-model');
  mockPane(output);
  render(<MobileTerminalTab worktreeId={WORKTREE_ID} cliToolId={tool} />);
}

function posts(): Array<{ url: string; body: Record<string, unknown> }> {
  const fetchMock = globalThis.fetch as unknown as { mock: { calls: unknown[][] } };
  return fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    .map(([url, init]) => ({
      url: String(url),
      body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>,
    }));
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
  cacheState.value = null;
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      redirected: false,
      url: 'http://localhost/api',
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ id: 'm-1', content: 'ok', timestamp: new Date().toISOString() }),
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/');
});

/** Press the model row and let the request leave (the gate is synchronous). */
async function pressModel(): Promise<void> {
  fireEvent.click(screen.getByTestId('mobile-session-model'));
  await act(async () => {
    await Promise.resolve();
  });
}

describe('[#4707-1] the phone model button speaks opencode-v2’s chord, never /model', () => {
  it('sends the bare ctrl+x m through /special-keys even while a picker is up (no Escape, plan C)', async () => {
    renderTab('opencode-v2', V2_PICKER);
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode-v2',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('sends the bare chord while the Commands palette is up (no Escape, plan C)', async () => {
    renderTab('opencode-v2', V2_PALETTE);
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode-v2',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('sends no Escape on the question form and still does not send /model', async () => {
    renderTab('opencode-v2', V2_QUESTION);
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode-v2',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('sends the bare chord on the home screen (no Escape, no /model)', async () => {
    renderTab('opencode-v2', V2_HOME);
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode-v2',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('sends no Escape on the approval strip and still does not send /model', async () => {
    renderTab('opencode-v2', V2_APPROVAL);
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode-v2',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('sends no Escape when a title-like history row sits above the approval strip (P1-1)', async () => {
    renderTab('opencode-v2', withTitleRow(V2_APPROVAL));
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode-v2',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('sends no Escape when a title-like history row sits above the question form (P1-1)', async () => {
    renderTab('opencode-v2', withTitleRow(V2_QUESTION));
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode-v2',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('negative control: opencode V1 keeps the chord it always sent', async () => {
    renderTab('opencode', V2_PICKER);
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/special-keys`,
        body: {
          cliToolId: 'opencode',
          keys: ['C-x', 'm'],
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });

  it('negative control: claude still sends /model through /send', async () => {
    renderTab('claude', V2_PICKER);
    await pressModel();

    expect(posts()).toEqual([
      {
        url: `/api/worktrees/${WORKTREE_ID}/send`,
        body: {
          content: '/model',
          cliToolId: 'claude',
          operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
        },
      },
    ]);
  });
});
