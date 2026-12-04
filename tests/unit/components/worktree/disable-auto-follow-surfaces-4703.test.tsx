/**
 * The two RENDERED surfaces pass opencode-v2 the SAME `disableAutoFollow` the
 * table says (review P2-3, #4703).
 *
 * ## What this is for
 *
 * R2 in `terminal-surface-4703.test.ts` pins `shouldDisableAutoFollow('opencode-v2')`
 * to `true` — the getter's VALUE. That stays green if a surface stops calling
 * the getter and goes back to a named comparison, so this drives the real
 * components and reads the PROP they hand `TerminalDisplay`: v2 → `true`,
 * opencode / copilot → `true` (unchanged), claude → `false` (unchanged).
 *
 * The third entry, `useWorktreeDetailController`, hands the value up as prop
 * data rather than rendering a `TerminalDisplay`; it is covered by
 * `useWorktreeDetailController-disable-auto-follow-4703.test.tsx`.
 *
 * Before the fix each surface wrote `cliToolId === 'opencode' || cliToolId ===
 * 'copilot'`, so v2 read `false` — the red this file records.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import type { Worktree } from '@/types/models';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});

vi.mock('next/navigation', () => ({
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) =>
    React.createElement('a', { href, ...props }, children),
}));

// The one observable both entries share: the prop handed to TerminalDisplay.
vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: ({ disableAutoFollow }: { disableAutoFollow?: boolean }) => <div data-testid="terminal-display" data-disable-auto-follow={String(disableAutoFollow ?? false)} />,
}));

vi.mock('@/components/worktree/ChatSurface', () => ({
  ChatSurface: () => <div data-testid="chat-surface" />,
}));
vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => <div data-testid="chat-transcript" />,
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));
vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: () => <div data-testid="message-input" />,
}));

const panePollMock = vi.hoisted(() => vi.fn());
const splitMessagesMock = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useTerminalPanePolling', () => ({ useTerminalPanePolling: panePollMock }));
vi.mock('@/hooks/useSplitMessages', () => ({ useSplitMessages: splitMessagesMock }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => null,
  useWorktreesCacheContext: () => null,
  WorktreesCacheProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/hooks/useRealtimeConnection', () => ({
  useRealtime: () => ({ status: 'connected', connected: true, subscribe: () => {}, unsubscribe: () => {}, addListener: () => () => {} }),
  useRealtimeListener: () => {},
  useRealtimeSubscription: () => {},
}));

import { SessionTile } from '@/components/sessions/SessionTile';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { getSessionTileSurfaceModeStorageKey } from '@/hooks/useSessionTileSurfaceMode';

beforeAll(() => installRadixJsdomPolyfills());

function inst(cliTool: CLIToolType): AgentInstance {
  return { id: cliTool, cliTool, alias: cliTool, order: 0 };
}

function worktree(cliTool: CLIToolType): Worktree {
  return {
    id: 'wt-4703-af',
    name: 'feature/4703',
    path: '/path/to/wt',
    repositoryPath: '/path/to/repo',
    repositoryName: 'Repo',
    selectedAgents: [cliTool],
    agentInstances: [{ id: cliTool, cliTool, alias: cliTool, order: 0 }],
    sessionStatusByInstance: {},
  } as Worktree;
}


beforeEach(() => {
  panePollMock.mockReturnValue({
    terminal: {
      output: 'frame', realtimeSnippet: '', isRunning: true, isThinking: false,
      sessionStatus: 'ready', isSelectionListActive: false, isPagerActive: false,
      isDismissablePanelActive: false, isUnclassifiedActive: false, composerText: '',
      attaching: false, autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(), setPromptAnswering: vi.fn(), clearPrompt: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
  });
  splitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn() });
});

describe('[#4703] the rendered surfaces hand v2 disableAutoFollow = true, others as the table says', () => {
  for (const [surface, renderOne] of [
    ['TerminalSplitPaneContent', (tool: CLIToolType) => (
      <TerminalSplitPaneContent
        worktreeId="w-4703"
        splitIndex={0}
        cliToolId={tool}
        availableInstances={[inst(tool)]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn() }}
      />
    )],
    ['SessionTile', (tool: CLIToolType) => <SessionTile worktree={worktree(tool)} enabled />],
  ] as const) {
    it(`${surface}: v2 true, opencode / copilot true, claude false`, async () => {
      // A tile defaults to the chat surface; put the one under test on terminal.
      window.localStorage.setItem(getSessionTileSurfaceModeStorageKey('wt-4703-af'), 'terminal');
      for (const [tool, expected] of [
        ['opencode-v2', 'true'],
        ['opencode', 'true'],
        ['copilot', 'true'],
        ['claude', 'false'],
      ] as const) {
        const { unmount } = render(renderOne(tool));
        await waitFor(() => {
          const displays = document.querySelectorAll('[data-testid="terminal-display"]');
          expect(displays.length, `${surface}/${tool}`).toBeGreaterThan(0);
          const handed = Array.from(displays).map((d) => d.getAttribute('data-disable-auto-follow'));
          expect(handed, `${surface}/${tool}`).toContain(expected);
        });
        unmount();
      }
    });
  }
});
