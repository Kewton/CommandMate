/**
 * Issue #4962 (R4・R5) — a send waiting for its answer is not taken by another seat's message of the same text.
 *
 * A screen that switches the agent it shows keeps its mount, so its pending rows outlive the switch while its
 * transcript becomes the other agent's. The transcript was matched against every row by text only: with the same
 * text in the other agent's transcript, a row that was `unknown` (R4) or still on its way (R5) left as if it had
 * been delivered — and a refusal that came later was dropped with it.
 *
 * Every screen that shows a transcript and switches its seat on one mount:
 * - the `/sessions` tile (its own instance switch);
 * - a PC split: `TerminalSplitContainer` keys a split by its index, `WorktreeDetailDesktop` hands the new
 *   instance to the same `TerminalSplitPaneContent`;
 * - the phone: `WorktreeDetailMobile` hands the new instance to the same `MobileTerminalTab`.
 *
 * The real components, `useSplitMessages` and `worktreeApi` are drawn; `fetch` answers `/messages` by instance.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getMobileSurfaceModeStorageKey, getSplitSurfaceModeStorageKey } from '@/config/surface-mode-config';
import { WorktreeChatSendProvider, useChatOptimisticSend } from '@/contexts/WorktreeChatSendContext';
import type { AgentInstance } from '@/lib/cli-tools/types';
import type { ChatMessage, Worktree } from '@/types/models';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

beforeAll(() => installRadixJsdomPolyfills());

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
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
/** The transcript's rows as the surface hands them over: the server's, and the pending ones with their state. */
vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: ({ messages, onRetryPending }: { messages: ChatMessage[]; onRetryPending?: (id: string) => void }) => (
    <div data-testid="chat-transcript">
      {messages.map((m) => (
        <div key={m.id} data-testid={m.optimisticState ? 'pending-row' : `row-${m.id}`} data-optimistic={m.optimisticState}>
          {m.content}
          <button type="button" data-testid={`retry-${m.optimisticState ?? 'none'}`} onClick={() => onRetryPending?.(m.id)} />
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

import { SessionTile } from '@/components/sessions/SessionTile';
import { MobileTerminalTab } from '@/components/worktree/MobileTerminalTab';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { ToastProvider } from '@/components/common/Toast';

const WT = 'wt-4962';
const BODY = 'please review the diff';
/** The seat the text is sent to, and the other seat of the same worktree. */
const SEAT = 'claude-2';
const OTHER = 'claude';
const INSTANCES: AgentInstance[] = [
  { id: SEAT, cliTool: 'claude', alias: 'second', order: 0 },
  { id: OTHER, cliTool: 'claude', alias: 'first', order: 1 },
];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const row = (id: string, content: string) => ({
  id, worktreeId: WT, role: 'user', content, timestamp: new Date().toISOString(), messageType: 'normal', archived: false,
});

let transcripts: Record<string, Array<ReturnType<typeof row>>> = {};
let answers: Array<() => Response | Promise<Response>> = [];
let sentTo: Array<string | undefined> = [];

function installFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === `/api/worktrees/${WT}/send` && init?.method === 'POST') {
      sentTo.push((JSON.parse(String(init.body)) as { instanceId?: string }).instanceId);
      return (answers.shift() ?? (() => json(201, row('srv', BODY))))();
    }
    if (url.pathname === `/api/worktrees/${WT}/messages`) return json(200, transcripts[url.searchParams.get('instance') ?? ''] ?? []);
    if (url.pathname.endsWith('/start-preview')) return json(200, { ok: true, show: false, attended: false });
    return json(200, {});
  }));
}

async function flush(ms = 20): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

interface Screen {
  send: () => void;
  show: (instanceId: string) => void;
}

const typeAndEnter = (composer: HTMLElement) => {
  const textarea = within(composer).getByTestId('message-input-textarea');
  fireEvent.change(textarea, { target: { value: BODY } });
  fireEvent.keyDown(textarea, { key: 'Enter' });
};

function openTile(): Screen {
  const worktree = {
    id: WT, name: 'feature/test', path: '/path/to/wt', repositoryPath: '/path/to/repo', repositoryName: 'MyRepo',
    selectedAgents: ['claude'], agentInstances: INSTANCES,
  } as Worktree;
  render(<ToastProvider><SessionTile worktree={worktree} enabled /></ToastProvider>);
  return {
    send: () => typeAndEnter(screen.getByTestId(`session-tile-composer-${WT}`)),
    show: (instanceId) => { fireEvent.change(screen.getByTestId(`session-tile-instance-${WT}`), { target: { value: instanceId } }); },
  };
}

function openSplit(): Screen {
  window.localStorage.setItem(getSplitSurfaceModeStorageKey(WT, 0), 'chat');
  const pane = (instanceId: string) => (
    <TerminalSplitPaneContent
      worktreeId={WT}
      splitIndex={0}
      cliToolId="claude"
      instanceId={instanceId}
      availableInstances={INSTANCES}
      onInstanceChange={vi.fn()}
      onFocus={vi.fn()}
      autoYes={{ onToggle: vi.fn() }}
    />
  );
  const view = render(pane(SEAT));
  return {
    send: () => typeAndEnter(screen.getByTestId('split-composer-0')),
    show: (instanceId) => view.rerender(pane(instanceId)),
  };
}

/** Stand-in for the docked `MobileComposer`: the same single read of the registration. */
function PhoneComposer({ instanceId }: { instanceId: string }) {
  const send = useChatOptimisticSend({ cliToolId: 'claude', instanceId });
  return <button type="button" data-testid="phone-send" onClick={() => send?.(BODY, { cliToolId: 'claude', instanceId })} />;
}

function openPhone(): Screen {
  window.localStorage.setItem(getMobileSurfaceModeStorageKey(WT), 'chat');
  const tab = (instanceId: string) => (
    <WorktreeChatSendProvider onInsertToComposer={vi.fn()}>
      <MobileTerminalTab worktreeId={WT} cliToolId="claude" instanceId={instanceId} />
      <PhoneComposer instanceId={instanceId} />
    </WorktreeChatSendProvider>
  );
  const view = render(tab(SEAT));
  return {
    send: () => { fireEvent.click(screen.getByTestId('phone-send')); },
    show: (instanceId) => view.rerender(tab(instanceId)),
  };
}

const pendingStates = () => screen.queryAllByTestId('pending-row').map((el) => el.getAttribute('data-optimistic'));
/** The transcript on screen is the one that holds `id`. */
const transcriptHas = (id: string) => waitFor(() => expect(screen.getByTestId(`row-${id}`)).toBeInTheDocument());

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  transcripts = { [SEAT]: [row('seat-old', 'an older turn')], [OTHER]: [row('other-same-text', BODY)] };
  answers = [];
  sentTo = [];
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

describe.each([
  ['the /sessions tile', openTile],
  ['a PC split', openSplit],
  ['the phone', openPhone],
] as const)('[#4962] %s switched to an agent whose transcript holds the same text', (_name, open) => {
  it('R4 an unknown row stays through the switch and back, and goes with its own agent’s echo', async () => {
    answers = [() => json(500, { error: 'submit could not be confirmed', sendOutcome: 'unknown' })];
    const at = open();
    await transcriptHas('seat-old');
    await act(async () => { at.send(); });
    await waitFor(() => expect(pendingStates()).toEqual(['unknown']));

    at.show(OTHER);
    await transcriptHas('other-same-text');
    await flush();
    at.show(SEAT);
    await transcriptHas('seat-old');
    await flush();
    expect(pendingStates()).toEqual(['unknown']);

    transcripts[SEAT] = [...transcripts[SEAT]!, row('seat-echo', BODY)];
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await transcriptHas('seat-echo');
    await waitFor(() => expect(pendingStates()).toEqual([]));
    expect(sentTo).toEqual([SEAT]);
  });

  it('R5 a row still on its way stays through the switch, and its own answer (not sent) decides it', async () => {
    let answer!: (response: Response) => void;
    answers = [() => new Promise<Response>((resolve) => { answer = resolve; })];
    const at = open();
    await transcriptHas('seat-old');
    await act(async () => { at.send(); });
    await waitFor(() => expect(sentTo).toEqual([SEAT]));
    expect(pendingStates()).toEqual(['sending']);

    at.show(OTHER);
    await transcriptHas('other-same-text');
    await flush();
    await act(async () => { answer(json(500, { error: 'prompt not ready', sendOutcome: 'not_sent' })); });
    await flush();
    at.show(SEAT);
    await transcriptHas('seat-old');
    await waitFor(() => expect(pendingStates()).toEqual(['error']));

    // Sent once and refused: its [retry] sends it directly, as before.
    await act(async () => { fireEvent.click(screen.getByTestId('retry-error')); });
    await waitFor(() => expect(sentTo).toEqual([SEAT, SEAT]));
  });
});
