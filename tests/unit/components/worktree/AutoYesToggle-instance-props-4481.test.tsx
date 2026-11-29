/**
 * Issue #4481 (item 1 of the #4456 review): the PC split and the phone composer
 * hand the instance they show to `AutoYesToggle` as `instanceId` (and the
 * worktree as `worktreeId`), and switch it in place — the toggle is not
 * re-created, so the refusal and in-flight mark it keeps per target (#4481)
 * survive a switch and come back.
 *
 * r1 (T9): every render recorded after a switch carries the new instance (not
 * only the last one), the mount counter has its positive control, and the
 * phone composer and the Sessions tile also hand the toggle the Auto-Yes states
 * of all their instances (`instanceAutoYes`), so a change of an instance the
 * toggle does not show still reaches the refusal it owns.
 *
 * `AutoYesToggle` is replaced by a recorder of its props and of its mounts; the
 * composer (`MessageInput`) by a stand-in that draws the slot it is handed.
 * Harness copied from `WorktreeDetailRefactored-auto-yes-answer-mode-3863.test.tsx`
 * (the tile's part from `session-tile-auto-yes-tool-policy-4456.test.tsx`).
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

beforeAll(() => installRadixJsdomPolyfills());

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4481',
  useSearchParams: () => new URLSearchParams(),
}));

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => viewport.mobile,
  MOBILE_BREAKPOINT: 768,
}));

vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true,
    width: 288,
    isMobileDrawerOpen: false,
    toggle: vi.fn(),
    setWidth: vi.fn(),
    openMobileDrawer: vi.fn(),
    closeMobileDrawer: vi.fn(),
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
      dispatch: vi.fn(),
      openFile: vi.fn().mockReturnValue('opened'),
      closeTab: vi.fn(),
      activateTab: vi.fn(),
      onFileRenamed: vi.fn(),
      onFileDeleted: vi.fn(),
      moveToFront: vi.fn(),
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

vi.mock('@/components/worktree/MessageInput', () => ({
  MessageInput: ({ autoYesSlot }: { autoYesSlot?: React.ReactNode }) => (
    <div data-testid="message-input">{autoYesSlot}</div>
  ),
}));

interface Recorded {
  worktreeId?: string;
  instanceId?: string;
  cliToolName?: string;
  enabled?: boolean;
  instanceAutoYes?: Record<string, { cliToolId: string; enabled: boolean; expiresAt: number | null; readToken?: object }>;
  onToggle?: (p: { enabled: boolean; duration?: number }) => Promise<void>;
}
const recorder = vi.hoisted(() => ({ props: [] as Recorded[], mounts: 0 }));
vi.mock('@/components/worktree/AutoYesToggle', async () => {
  const ReactMod = await import('react');
  return {
    AutoYesToggle: (p: Recorded) => {
      recorder.props.push({
        worktreeId: p.worktreeId,
        instanceId: p.instanceId,
        cliToolName: p.cliToolName,
        enabled: p.enabled,
        instanceAutoYes: p.instanceAutoYes,
        onToggle: p.onToggle,
      });
      ReactMod.useEffect(() => {
        recorder.mounts += 1;
      }, []);
      return <div data-testid="auto-yes-toggle-recorder" data-instance-id={p.instanceId} />;
    },
  };
});

const { useTerminalPanePollingMock, useSplitMessagesMock } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({
  useTerminalPanePolling: useTerminalPanePollingMock,
  UNCLASSIFIED_CONFIRMATION_COUNT: 2,
  UNCLASSIFIED_CONFIRMATION_DELAY_MS: 500,
}));
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string; [key: string]: unknown }) =>
    React.createElement('a', { href, ...props }, children),
}));

vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: useSplitMessagesMock,
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));

import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { TerminalSplitPaneContent } from '@/components/worktree/TerminalSplitPaneContent';
import { AUTO_YES_CONTRACT_REFRESH_MS } from '@/hooks/useWorktreeDetailController';
import { SessionTile } from '@/components/sessions/SessionTile';
import { AutoYesToggle as RecordedToggle } from '@/components/worktree/AutoYesToggle';
import type { Worktree } from '@/types/models';

const WORKTREE_ID = 'wt-4481';
const EXPIRES = Date.now() + 3_600_000;
/** The fake server's Auto-Yes state per instance; tests flip it between re-reads. */
let serverStates: Record<string, { enabled: boolean; expiresAt: number | null }>;
const INSTANCES: AgentInstance[] = [
  { id: 'claude', cliTool: 'claude', alias: 'Claude One', order: 0 },
  { id: 'claude-b', cliTool: 'claude', alias: 'Claude Two', order: 1 },
];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: `http://localhost/api/worktrees/${WORKTREE_ID}`,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function installFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/auto-yes') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { enabled?: boolean };
        const on = body.enabled === true;
        return Promise.resolve(jsonResponse({ enabled: on, expiresAt: on ? EXPIRES : null }));
      }
      if (u.includes('/current-output')) {
        const q = new URL(u, 'http://localhost').searchParams;
        const id = q.get('instance') ?? q.get('instanceId') ?? 'claude';
        const st = serverStates[id] ?? { enabled: false, expiresAt: null };
        return Promise.resolve(
          jsonResponse({
            isRunning: true,
            fullOutput: 'row 1',
            realtimeSnippet: 'row 1',
            thinking: false,
            sessionStatus: 'ready',
            isSelectionListActive: false,
            isPagerActive: false,
            isUnclassifiedActive: false,
            isPromptWaiting: false,
            promptData: null,
            autoYes: { ...st, lastSuppression: null },
          }),
        );
      }
      if (u.includes('/auto-yes')) {
        return Promise.resolve(
          jsonResponse({
            instances: { ...serverStates },
          }),
        );
      }
      if (u.includes('/messages')) return Promise.resolve(jsonResponse([]));
      if (u.includes('/tasks')) return Promise.resolve(jsonResponse({ tasks: [] }));
      if (u.includes('/verify/runs')) return Promise.resolve(jsonResponse({ runs: [] }));
      return Promise.resolve(
        jsonResponse({
          id: WORKTREE_ID,
          name: 'feature/4481',
          path: '/tmp/wt',
          repositoryPath: '/tmp/repo',
          repositoryName: 'CommandMate',
          selectedAgents: ['claude'],
          agentInstances: INSTANCES,
          sessionStatusByCli: {
            claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false },
          },
        }),
      );
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `/worktrees/${WORKTREE_ID}`);
  recorder.props = [];
  serverStates = { claude: { enabled: false, expiresAt: null }, 'claude-b': { enabled: true, expiresAt: EXPIRES } };
  recorder.mounts = 0;
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'row 1',
      realtimeSnippet: 'row 1',
      isRunning: true,
      isThinking: false,
      sessionStatus: 'ready',
      isSelectionListActive: false,
      isPagerActive: false,
      isDismissablePanelActive: false,
      isUnclassifiedActive: false,
      composerText: '',
      attaching: false,
      autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
  });
  useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
  installFetch();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
});

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
}

const lastProps = (): Recorded => {
  const p = recorder.props[recorder.props.length - 1];
  return { worktreeId: p.worktreeId, instanceId: p.instanceId, cliToolName: p.cliToolName };
};
/** T9: every render recorded since `from` (not only the last) names `instanceId`. */
function expectAllSince(from: number, instanceId: string): void {
  const since = recorder.props.slice(from);
  expect(since.length).toBeGreaterThan(0);
  expect(since.map((p) => p.instanceId)).toEqual(since.map(() => instanceId));
}

describe('[#4481] the mount counter of the recorder (T9 positive control)', () => {
  it('counts a re-creation (another key) as a second mount, and a re-render as none', () => {
    const el = (key: string) => (
      <RecordedToggle key={key} enabled={false} expiresAt={null} onToggle={() => Promise.resolve()} instanceId={key} />
    );
    const { rerender } = render(el('one'));
    rerender(el('one'));
    expect(recorder.mounts).toBe(1);
    rerender(el('two'));
    expect(recorder.mounts).toBe(2);
  });
});

describe('[#4481] the PC split hands its instance to AutoYesToggle, in place', () => {
  function split(cliToolId: CLIToolType, instanceId?: string): React.ReactElement {
    return (
      <TerminalSplitPaneContent
        worktreeId={WORKTREE_ID}
        splitIndex={0}
        cliToolId={cliToolId}
        {...(instanceId ? { instanceId } : {})}
        availableInstances={INSTANCES}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        autoYes={{ onToggle: vi.fn(() => Promise.resolve()) }}
        history={{ showToast: vi.fn() }}
      />
    );
  }

  it('passes the pane\'s instanceId and worktreeId, and follows a switch without re-creating the toggle', async () => {
    const { rerender } = render(split('claude', 'claude'));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude', cliToolName: 'claude' });

    let from = recorder.props.length;
    rerender(split('claude', 'claude-b'));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude-b', cliToolName: 'claude' });
    expectAllSince(from, 'claude-b');
    from = recorder.props.length;
    rerender(split('claude', 'claude'));
    await settle();
    expectAllSince(from, 'claude');
    expect(recorder.mounts).toBe(1);
  });

  it('control: without an instanceId the pane passes its agent id as the instance (as before)', async () => {
    render(split('codex'));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'codex', cliToolName: 'codex' });
  });
});

describe('[#4481] the phone composer hands the active instance to AutoYesToggle, in place', () => {
  beforeEach(() => {
    viewport.mobile = true;
  });

  it('passes the active tab\'s instanceId and worktreeId, and follows a tab switch without re-creating the toggle', async () => {
    render(<WorktreeDetailRefactored worktreeId={WORKTREE_ID} />);
    await settle();
    await screen.findByTestId('auto-yes-toggle-recorder');
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude', cliToolName: 'claude' });
    const mountsBefore = recorder.mounts;

    let from = recorder.props.length;
    fireEvent.click(screen.getByRole('button', { name: /Claude Two/ }));
    await settle();
    expect(lastProps()).toEqual({ worktreeId: WORKTREE_ID, instanceId: 'claude-b', cliToolName: 'claude' });
    expectAllSince(from, 'claude-b');

    from = recorder.props.length;
    fireEvent.click(screen.getByRole('button', { name: /Claude One/ }));
    await settle();
    expectAllSince(from, 'claude');
    expect(recorder.mounts).toBe(mountsBefore);
  });
});

/** The entries without their read tokens (the values a test names). */
function values(m: Recorded['instanceAutoYes']): Record<string, { cliToolId: string; enabled: boolean; expiresAt: number | null }> | undefined {
  if (!m) return undefined;
  return Object.fromEntries(
    Object.entries(m).map(([id, e]) => [id, { cliToolId: e.cliToolId, enabled: e.enabled, expiresAt: e.expiresAt }]),
  );
}

/**
 * T9 (r2): every render recorded since `from` carries `instanceId`, the map with
 * `expected` values, and — for the ids in `newTokens` — a read token other than
 * the one in `before` (a read happened); for the others, the same token.
 */
function expectEveryRenderSince(
  from: number,
  instanceId: string,
  expected: ReturnType<typeof values>,
  before?: Recorded['instanceAutoYes'],
  newTokens: readonly string[] = [],
  tokens = true,
): void {
  const since = recorder.props.slice(from);
  expect(since.length).toBeGreaterThan(0);
  for (const [i, p] of since.entries()) {
    expect(p.instanceId, `render ${i}`).toBe(instanceId);
    expect(values(p.instanceAutoYes), `render ${i}`).toEqual(expected);
    for (const id of tokens ? Object.keys(expected ?? {}) : []) {
      const token = p.instanceAutoYes?.[id]?.readToken;
      expect(token, `render ${i} ${id}`).toBeTypeOf('object');
      if (before) {
        if (newTokens.includes(id)) expect(token, `render ${i} ${id} read again`).not.toBe(before[id]?.readToken);
        else expect(token, `render ${i} ${id} not read`).toBe(before[id]?.readToken);
      }
    }
  }
}

describe('[#4481] the T9 helper itself (positive control)', () => {
  it('fails on one render left behind, on a stale value and on a token that did not move', () => {
    const tokA = {};
    const map = (on: boolean, t: object) => ({ claude: { cliToolId: 'claude', enabled: on, expiresAt: null, readToken: t } });
    recorder.props = [
      { instanceId: 'old', instanceAutoYes: map(false, tokA) },
      { instanceId: 'new', instanceAutoYes: map(true, {}) },
    ];
    expect(() => expectEveryRenderSince(0, 'new', values(map(true, {})))).toThrow();
    recorder.props = [{ instanceId: 'new', instanceAutoYes: map(false, {}) }];
    expect(() => expectEveryRenderSince(0, 'new', values(map(true, {})))).toThrow();
    recorder.props = [{ instanceId: 'new', instanceAutoYes: map(true, tokA) }];
    expect(() => expectEveryRenderSince(0, 'new', values(map(true, {})), map(false, tokA), ['claude'])).toThrow();
    expect(() => expectEveryRenderSince(0, 'new', values(map(true, {})), map(false, tokA))).not.toThrow();
  });
});

/**
 * r1/r2: the phone composer and the PC split hand the toggle the states of all
 * the worktree's instances (`instanceAutoYes`), each with a read token that
 * moves when the parent reads that instance. T9: after a switch of the shown
 * instance and after a re-read of the map, every render carries the new
 * instance, the new values and new tokens, and the toggle is not re-created.
 */
describe.each([
  ['the phone composer', true],
  ['the PC split', false],
] as const)('[#4481] %s hands instanceAutoYes', (_label, mobile) => {
  beforeEach(() => {
    viewport.mobile = mobile;
  });

  async function switchTo(label: string): Promise<void> {
    if (mobile) {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(label) }));
    } else {
      fireEvent.keyDown(screen.getByTestId('cli-selector-0'), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitemradio', { name: label }));
    }
    await settle();
  }

  it.each([
    ['values, instance and mount', false],
    ['read tokens (r2)', true],
  ] as const)('a switch and a re-read reach every render, in place: %s', async (_what, tokens) => {
    render(<WorktreeDetailRefactored worktreeId={WORKTREE_ID} />);
    await settle();
    await screen.findAllByTestId('auto-yes-toggle-recorder');
    const first = {
      claude: { cliToolId: 'claude', enabled: false, expiresAt: null },
      'claude-b': { cliToolId: 'claude', enabled: true, expiresAt: EXPIRES },
    };
    expect(lastProps().instanceId).toBe('claude');
    expect(values(recorder.props.at(-1)?.instanceAutoYes)).toEqual(first);
    const mounts = recorder.mounts;

    // The switch: every render after it names the new instance; the values stay.
    let from = recorder.props.length;
    await switchTo('Claude Two');
    expectEveryRenderSince(from, 'claude-b', first, undefined, [], tokens);
    expect(recorder.mounts).toBe(mounts);

    // The re-read: another tab turned claude ON and claude-b OFF; the 12 s read brings both.
    serverStates = { claude: { enabled: true, expiresAt: EXPIRES }, 'claude-b': { enabled: false, expiresAt: null } };
    const before = recorder.props.at(-1)?.instanceAutoYes;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_YES_CONTRACT_REFRESH_MS);
    });
    from = recorder.props.findIndex(
      (p, i) => i >= from && values(p.instanceAutoYes)?.claude?.enabled === true,
    );
    expect(from).toBeGreaterThanOrEqual(0);
    await settle();
    expectEveryRenderSince(
      from,
      'claude-b',
      {
        claude: { cliToolId: 'claude', enabled: true, expiresAt: EXPIRES },
        'claude-b': { cliToolId: 'claude', enabled: false, expiresAt: null },
      },
      before,
      ['claude', 'claude-b'],
      tokens,
    );
    // The shown instance's entry agrees with the enabled it is given (no render late).
    for (const p of recorder.props.slice(from)) expect(p.enabled ?? false).toBe(p.instanceAutoYes?.[p.instanceId ?? '']?.enabled);
    expect(recorder.mounts).toBe(mounts);
  });
});

describe('[#4481] the Sessions tile hands its instance and the states of all its instances to AutoYesToggle', () => {
  const ONLINE = { offline: false, reachable: true };
  const TILE_EXPIRES = Date.now() + 7_200_000;
  function tileWorktree(autoYesByInstance: Record<string, { enabled: boolean; expiresAt: number | null }>): Worktree {
    return {
      id: 'wt-tile',
      name: 'feature/tile',
      branch: 'feature/4481',
      path: '/path/to/wt',
      repositoryPath: '/path/to/repo',
      repositoryName: 'MyRepo',
      agentInstances: [
        { id: 'antigravity', cliTool: 'antigravity', alias: '', order: 0 },
        { id: 'antigravity-2', cliTool: 'antigravity', alias: '', order: 1 },
      ],
      autoYesByInstance,
    } as unknown as Worktree;
  }
  const ROW1 = { 'antigravity-2': { enabled: true, expiresAt: TILE_EXPIRES } };
  const VALUES1 = {
    antigravity: { cliToolId: 'antigravity', enabled: false, expiresAt: null },
    'antigravity-2': { cliToolId: 'antigravity', enabled: true, expiresAt: TILE_EXPIRES },
  };

  it.each([
    ['values, instance and mount', false],
    ['read tokens (r2)', true],
  ] as const)('a switch and a list re-read reach every render, in place: %s', async (_what, tokens) => {
    const { rerender } = render(<SessionTile worktree={tileWorktree(ROW1)} enabled connectivity={ONLINE} />);
    await settle();
    await screen.findByTestId('auto-yes-toggle-recorder');
    expect(lastProps()).toEqual({ worktreeId: 'wt-tile', instanceId: 'antigravity', cliToolName: 'antigravity' });
    expect(values(recorder.props.at(-1)?.instanceAutoYes)).toEqual(VALUES1);
    const mounts = recorder.mounts;

    let from = recorder.props.length;
    const beforeSwitch = recorder.props.at(-1)?.instanceAutoYes;
    fireEvent.change(screen.getByTestId('session-tile-instance-wt-tile'), { target: { value: 'antigravity-2' } });
    await settle();
    // A switch is not a read: same values, same tokens.
    expectEveryRenderSince(from, 'antigravity-2', VALUES1, beforeSwitch, [], tokens);
    expect(recorder.mounts).toBe(mounts);

    // The list is read again: antigravity is ON now, antigravity-2 OFF.
    from = recorder.props.length;
    const beforeRead = recorder.props.at(-1)?.instanceAutoYes;
    rerender(
      <SessionTile worktree={tileWorktree({ antigravity: { enabled: true, expiresAt: TILE_EXPIRES } })} enabled connectivity={ONLINE} />,
    );
    await settle();
    expectEveryRenderSince(
      from,
      'antigravity-2',
      {
        antigravity: { cliToolId: 'antigravity', enabled: true, expiresAt: TILE_EXPIRES },
        'antigravity-2': { cliToolId: 'antigravity', enabled: false, expiresAt: null },
      },
      beforeRead,
      ['antigravity', 'antigravity-2'],
      tokens,
    );
    expect(recorder.mounts).toBe(mounts);
  });

  it('r2: right after the tile turns its instance ON, `enabled` (the hook\'s override) and the row\'s entry disagree', async () => {
    render(<SessionTile worktree={tileWorktree({})} enabled connectivity={ONLINE} />);
    await settle();
    await screen.findByTestId('auto-yes-toggle-recorder');
    const toggle = recorder.props.at(-1)?.onToggle;
    expect(toggle).toBeTypeOf('function');
    await act(async () => {
      await toggle!({ enabled: true, duration: 3_600_000 });
    });
    await settle();
    const p = recorder.props.at(-1)!;
    expect(p.instanceId).toBe('antigravity');
    expect(p.enabled).toBe(true);
    expect(p.instanceAutoYes?.antigravity?.enabled).toBe(false);
  });
});
