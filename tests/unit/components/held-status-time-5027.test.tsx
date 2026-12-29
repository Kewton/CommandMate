/**
 * Where a held status shows the time it was confirmed (Issue #5027).
 *
 * While tmux does not answer, a dot shows the last confirmed status. Each of the
 * eight places that draw such a dot has to say since when, and none of them may
 * say it for a status that was just read.
 *
 * The payload is the only thing varied. Every row first waits until the status
 * itself has reached the place, so a place that draws nothing fails the row
 * instead of passing the "no time" ones. The wording comes from the real
 * dictionaries. The time is built from local parts, so the time zone does not
 * matter.
 *
 * jsdom has no layout. The width of the PC header is made up here, because the
 * product measures it. The 110px of the session tile and the 22rem of the sidebar
 * rows are conditions in CSS: all that can be read here is which classes are
 * there, and the evidence for what is on the screen is measured in a browser.
 *
 * Rows marked `[先に赤]` failed before the product was changed; `[対照]` rows
 * held before it and have to go on holding.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const env = vi.hoisted(() => ({
  locale: 'ja',
  isMobile: false,
  pathname: '/',
  search: new URLSearchParams(),
  router: {
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  },
  /** What the sessions page reads as its list. */
  worktrees: [] as unknown[],
  pane: vi.fn(),
  messages: vi.fn(),
}));

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => env.locale);
});
vi.mock('next/navigation', () => ({
  useRouter: () => env.router,
  usePathname: () => env.pathname,
  useSearchParams: () => env.search,
}));
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string; [key: string]: unknown }) =>
    React.createElement('a', { href, ...props }, children),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => env.isMobile, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/components/providers/WorktreesCacheProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/providers/WorktreesCacheProvider')>()),
  useWorktreesCacheContext: () => ({
    worktrees: env.worktrees,
    repositories: [],
    isLoading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));
vi.mock('@/hooks/useTerminalPanePolling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useTerminalPanePolling')>()),
  useTerminalPanePolling: () => env.pane(),
}));
vi.mock('@/hooks/useSplitMessages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useSplitMessages')>()),
  useSplitMessages: () => env.messages(),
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
      dispatch: vi.fn(), openFile: vi.fn().mockReturnValue('opened'), closeTab: vi.fn(), activateTab: vi.fn(),
      onFileRenamed: vi.fn(), onFileDeleted: vi.fn(), moveToFront: vi.fn(),
    },
  ],
  MAX_FILE_TABS: 10,
}));

// What surrounds the eight places on the worktree screen, and has no status dot.
vi.mock('@/components/error/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/worktree/WorktreeDesktopLayout', () => ({
  WorktreeDesktopLayout: ({ activityPane, rightPane }: { activityPane: React.ReactNode; rightPane: React.ReactNode }) => (
    <div>
      {activityPane}
      {rightPane}
    </div>
  ),
}));
vi.mock('@/components/worktree/TerminalContainer', () => ({
  TerminalContainer: ({ history, terminal }: { history: React.ReactNode; terminal: React.ReactNode }) => (
    <div>
      {history}
      {terminal}
    </div>
  ),
  HISTORY_PANE_ID: 'worktree-history-pane',
}));
vi.mock('@/components/worktree/FilePanelSplit', () => ({
  FilePanelSplit: ({ terminal, terminalHeader }: { terminal: React.ReactNode; terminalHeader?: React.ReactNode }) => (
    <div>
      {terminalHeader ?? null}
      {terminal}
    </div>
  ),
}));
vi.mock('@/components/worktree/ActivityPane', () => ({ ActivityPane: () => <div /> }));
vi.mock('@/components/worktree/FileTreeView', () => ({ FileTreeView: () => <div /> }));
vi.mock('@/components/worktree/FileViewer', () => ({ FileViewer: () => null }));
vi.mock('@/components/worktree/AutoYesToggle', () => ({ AutoYesToggle: () => <div /> }));
vi.mock('@/components/worktree/MessageInput', () => ({ MessageInput: () => <div /> }));
vi.mock('@/components/worktree/NavigationButtons', () => ({ NavigationButtons: () => <div /> }));
vi.mock('@/components/worktree/PromptPanel', () => ({ PromptPanel: () => null }));
vi.mock('@/components/worktree/TerminalDisplay', () => ({ TerminalDisplay: () => <div role="log" /> }));
vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: () => <div />,
  splitHistorySlotId: (index: number) => `split-history-slot-${index}`,
}));
vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => <div data-testid="chat-transcript-scroll-container" />,
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));

import SessionsPage from '@/app/sessions/page';
import { ToastProvider } from '@/components/common/Toast';
import { Sidebar } from '@/components/layout/Sidebar';
import { SessionTile } from '@/components/sessions/SessionTile';
import { BranchListItem } from '@/components/sidebar/BranchListItem';
import { TerminalSplitPane } from '@/components/worktree/TerminalSplitPane';
import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { DesktopHeader, deriveWorktreeStatus } from '@/components/worktree/WorktreeDetailSubComponents';
import { PC_DISPLAY_SIZE_ATTRIBUTE, PcDisplaySizeProvider } from '@/contexts/PcDisplaySizeContext';
import { SidebarProvider, SIDEBAR_VIEW_MODE_STORAGE_KEY } from '@/contexts/SidebarContext';
import { WorktreeSelectionProvider } from '@/contexts/WorktreeSelectionContext';
import type { AgentInstance } from '@/lib/cli-tools/types';
import type { Worktree } from '@/types/models';
import { toBranchItem } from '@/types/sidebar';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

const WORKTREE_ID = 'wt-held-5027';
const BRANCH = 'feature/held';
const CONFIRMED_AT = new Date(2026, 11, 29, 10, 21, 33).getTime();
const CONFIRMED_LATER = new Date(2026, 11, 29, 10, 22, 44).getTime();

// -----------------------------------------------------------------------------
// The payload
// -----------------------------------------------------------------------------

const CLAUDE: AgentInstance = { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 };
const CODEX: AgentInstance = { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 1 };
const CLAUDE_2: AgentInstance = { id: 'claude-2', cliTool: 'claude', alias: 'Claude 2', order: 1 };

/** A running agent; with a time, its status is held from then. */
function entry(heldSince: number | null): Record<string, unknown> {
  const read = {
    isRunning: true,
    isWaitingForResponse: false,
    isProcessing: true,
    waitingKind: null,
    waitingSince: null,
    awaitingInstruction: false,
    statusEvidence: 'positive',
    sessionStatusReason: 'thinking_indicator',
  };
  return heldSince === null ? read : { ...read, heldSince };
}

function worktree(claudeHeld: number | null, codexHeld?: number): Worktree {
  const statuses: Record<string, unknown> = { claude: entry(claudeHeld) };
  const agents = [CLAUDE];
  if (codexHeld !== undefined) {
    statuses.codex = entry(codexHeld);
    agents.push(CODEX);
  }
  const payload = {
    id: WORKTREE_ID,
    name: BRANCH,
    path: '/nonexistent-5027/held',
    repositoryPath: '/nonexistent-5027',
    repositoryName: 'HeldRepo',
    selectedAgents: agents.map((agent) => agent.cliTool),
    agentInstances: agents,
    sessionStatusByCli: statuses,
    sessionStatusByInstance: statuses,
    isSessionRunning: true,
    isWaitingForResponse: false,
    isProcessing: true,
  };
  return payload as unknown as Worktree;
}

/** The same branch, with these agents and what is said of each tool and of each agent. */
function worktreeOf(
  agents: AgentInstance[],
  byCli: Record<string, unknown>,
  byInstance: Record<string, unknown>
): Worktree {
  const payload = {
    ...worktree(null),
    selectedAgents: [...new Set(agents.map((agent) => agent.cliTool))],
    agentInstances: agents,
    sessionStatusByCli: byCli,
    sessionStatusByInstance: byInstance,
  };
  return payload as unknown as Worktree;
}

// -----------------------------------------------------------------------------
// The eight places
// -----------------------------------------------------------------------------

function byTestId(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

function reply(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: '',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function renderDetail(payload: Worktree, isMobile: boolean): void {
  env.isMobile = isMobile;
  env.pathname = `/worktrees/${WORKTREE_ID}`;
  window.history.replaceState({}, '', env.pathname);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown) => {
      const path = String(input).split('?')[0];
      if (path === `/api/worktrees/${WORKTREE_ID}`) return Promise.resolve(reply(200, payload));
      if (path.endsWith('/messages')) return Promise.resolve(reply(200, []));
      if (path.endsWith('/current-output')) {
        return Promise.resolve(
          reply(200, {
            isRunning: true, fullOutput: 'row 1', realtimeSnippet: 'row 1', thinking: false, sessionStatus: 'running',
            isSelectionListActive: false, isPagerActive: false, isUnclassifiedActive: false, isPromptWaiting: false,
          })
        );
      }
      if (path.endsWith('/auto-yes')) {
        return Promise.resolve(reply(200, { instances: { claude: { enabled: false, expiresAt: null } } }));
      }
      if (path.endsWith('/tasks')) return Promise.resolve(reply(200, { tasks: [] }));
      if (path.endsWith('/verify/runs')) return Promise.resolve(reply(200, { runs: [] }));
      return Promise.resolve(reply(404, { error: 'Not found' }));
    })
  );
  render(
    <ToastProvider>
      <SidebarProvider>
        <WorktreeDetailRefactored worktreeId={WORKTREE_ID} />
      </SidebarProvider>
    </ToastProvider>
  );
}

/** jsdom has it on `Element`, so this is normally undefined. */
const OWN_RECT = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getBoundingClientRect');

function restoreRect(): void {
  if (OWN_RECT) Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', OWN_RECT);
  else Reflect.deleteProperty(HTMLElement.prototype, 'getBoundingClientRect');
}

/** The PC header, `width` px wide until the end of the test. */
function drawHeader(payload: Worktree, width: number): void {
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      if (this.getAttribute('data-testid') !== 'desktop-header') return Element.prototype.getBoundingClientRect.call(this);
      return { width, height: 44, top: 0, left: 0, right: width, bottom: 44, x: 0, y: 0, toJSON: () => ({}) };
    },
  });
  render(
    <PcDisplaySizeProvider>
      <DesktopHeader
        worktreeName={BRANCH}
        repositoryName="HeldRepo"
        onInfoClick={vi.fn()}
        status={deriveWorktreeStatus(payload, false, 'claude')}
        sessionStatusByCli={payload.sessionStatusByCli}
        sessionStatusByInstance={payload.sessionStatusByInstance}
        instances={[CLAUDE]}
        activeInstanceId="claude"
        onActiveInstanceChange={vi.fn()}
      />
    </PcDisplaySizeProvider>
  );
}

interface Place {
  place: string;
  draw: (payload: Worktree) => void;
  /** The part of the screen that is this place, or null while it is not there. */
  find: () => HTMLElement | null;
  /** What is written in it whatever the status is. */
  names: string;
  /** Whether the time is to be seen, or is only in a label or a tooltip. */
  time: 'seen' | 'spoken';
}

const BRANCH_ROW: Place = {
  place: 'the branch row of the sidebar',
  draw: (payload) => {
    render(<BranchListItem branch={toBranchItem(payload)} isSelected={false} onClick={vi.fn()} />);
  },
  find: () => byTestId('branch-list-row'),
  names: BRANCH,
  time: 'seen',
};

const SESSION_ROW: Place = {
  place: 'the session row of the sidebar',
  draw: (payload) => {
    window.localStorage.setItem(SIDEBAR_VIEW_MODE_STORAGE_KEY, 'sessions');
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(reply(200, { success: true, order: null }))));
    render(
      <SidebarProvider>
        <WorktreeSelectionProvider externalWorktrees={[payload]} externalRepositories={[]}>
          <Sidebar />
        </WorktreeSelectionProvider>
      </SidebarProvider>
    );
  },
  find: () => byTestId('session-list-item'),
  names: BRANCH,
  time: 'seen',
};

const PC_HEADER: Place = {
  place: 'the current session in the PC header',
  draw: (payload) => drawHeader(payload, 860),
  find: () => byTestId('desktop-agent-status-claude'),
  names: 'Claude',
  time: 'seen',
};

const SPLIT_BAR: Place = {
  place: 'the title bar of a PC split',
  draw: (payload) => renderDetail(payload, false),
  find: () =>
    byTestId('cli-selector-0')?.closest<HTMLElement>(
      '[data-testid="split-bar-session-0"], [data-testid="split-header-0"]'
    ) ?? null,
  names: 'Claude',
  time: 'spoken',
};

const PLACES: readonly Place[] = [
  BRANCH_ROW,
  SESSION_ROW,
  PC_HEADER,
  SPLIT_BAR,
  {
    place: 'the phone header',
    draw: (payload) => renderDetail(payload, true),
    find: () => byTestId('mobile-header'),
    names: BRANCH,
    time: 'seen',
  },
  {
    place: 'the agent tab of the phone',
    draw: (payload) => renderDetail(payload, true),
    find: () =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-testid="mobile-worktree-shell"] nav button')).find(
        (button) => button.textContent?.includes('Claude')
      ) ?? null,
    names: 'Claude',
    time: 'spoken',
  },
  {
    place: 'the session tile',
    draw: (payload) => {
      render(<SessionTile worktree={payload} enabled={false} />);
    },
    find: () => byTestId(`session-tile-${WORKTREE_ID}`)?.querySelector('header') ?? null,
    names: BRANCH,
    time: 'seen',
  },
  {
    place: 'the agent on the sessions page',
    draw: (payload) => {
      env.pathname = '/sessions';
      env.worktrees = [payload];
      render(<SessionsPage />);
    },
    find: () => byTestId('session-agent-claude'),
    names: 'Claude',
    time: 'seen',
  },
];

// -----------------------------------------------------------------------------
// What is read from a place
// -----------------------------------------------------------------------------

/** A class that draws the element from, or up to, some width: `@min-[110px]:inline`, `md:flex`. */
const DRAWN_BY_WIDTH =
  /^@?(?:(?:min|max)-\[[^\]]+\]|sm|md|lg|xl|2xl):(?:inline|block|inline-block|flex|inline-flex|grid|inline-grid|contents)$/;

/** Hidden at every width. What only some widths hide is not. */
function isAlwaysHidden(element: Element): boolean {
  const classes = [...element.classList];
  return classes.includes('hidden') && !classes.some((name) => DRAWN_BY_WIDTH.test(name));
}

/** The text on the screen, without what is hidden or there for a screen reader only. */
function seenText(part: HTMLElement): string {
  const copy = part.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('*').forEach((element) => {
    if (element.classList.contains('sr-only') || isAlwaysHidden(element)) element.remove();
  });
  return copy.textContent ?? '';
}

/** The tooltips only. */
function titleText(part: HTMLElement): string {
  return [part, ...part.querySelectorAll('*')].map((element) => element.getAttribute('title') ?? '').join('\n');
}

/** The elements a time of day is written in directly. */
function timeParts(part: HTMLElement): HTMLElement[] {
  return [...part.querySelectorAll<HTMLElement>('*')].filter((element) =>
    [...element.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && /\d{1,2}:\d{2}:\d{2}/.test(node.textContent ?? '')
    )
  );
}

/** What the times in a sidebar row read, in a row under 22rem or in one from there on. */
function timesInRow(row: HTMLElement, width: 'under 22rem' | 'from 22rem'): string[] {
  const isDrawn = ({ classList }: Element): boolean => {
    if (width === 'under 22rem') return !classList.contains('hidden');
    if (classList.contains('@min-[22rem]:hidden')) return false;
    return !classList.contains('hidden') || classList.contains('@min-[22rem]:inline');
  };
  return timeParts(row)
    .filter((element) => {
      for (let node: Element | null = element; node && node !== row; node = node.parentElement) {
        if (!isDrawn(node)) return false;
      }
      return true;
    })
    .map((element) => (element.textContent ?? '').trim());
}

/** All of the text, and the labels and titles as well. */
function allText(part: HTMLElement): string {
  const labels = [part, ...part.querySelectorAll('*')].flatMap((element) =>
    ['aria-label', 'title'].map((attribute) => element.getAttribute(attribute) ?? '')
  );
  return [part.textContent ?? '', ...labels].join('\n');
}

interface Shown {
  named: boolean;
  /** Every different time of day in it. */
  times: string[];
  worded: boolean;
}

/** Wait until the running status has reached the place, then read it. */
async function read({ place, find, names }: Place, text: (part: HTMLElement) => string): Promise<Shown> {
  await waitFor(
    () => {
      if (find()?.querySelector('[class*="animate-status-glow"]') == null) {
        throw new Error(`前提: ${place} does not show that the agent runs`);
      }
    },
    { timeout: 10_000 }
  );
  const part = find();
  if (part === null) throw new Error(`前提: ${place} is gone`);
  const words = text(part);
  return {
    named: allText(part).includes(names),
    times: [...new Set(words.match(/\d{1,2}:\d{2}:\d{2}/g) ?? [])],
    worded: env.locale === 'ja' ? words.includes('に確認') : words.includes('Checked at'),
  };
}

beforeAll(() => installRadixJsdomPolyfills());

beforeEach(() => {
  window.localStorage.clear();
  env.locale = 'ja';
  env.isMobile = false;
  env.pathname = '/';
  env.worktrees = [];
  env.pane.mockReturnValue({
    terminal: {
      output: 'row 1', realtimeSnippet: 'row 1', isRunning: true, isThinking: false, sessionStatus: 'running',
      isSelectionListActive: false, isPagerActive: false, isDismissablePanelActive: false, isUnclassifiedActive: false,
      composerText: '', agentMode: 'unknown', startingSince: null, attaching: false, autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(() => Promise.resolve()),
  });
  env.messages.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
  // Nothing here may leave the test; a place that needs an answer sets its own.
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('fetch failed'))));
});

afterEach(() => {
  cleanup();
  restoreRect();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

describe('a held status says when it was confirmed (Issue #5027)', () => {
  it.each(PLACES)('[先に赤] $place shows the time', async (place) => {
    place.draw(worktree(CONFIRMED_AT));
    expect(await read(place, place.time === 'seen' ? seenText : allText)).toStrictEqual({
      named: true,
      times: ['10:21:33'],
      worded: true,
    });
  });

  it.each(PLACES)('[対照] $place shows no time for a status that was just read', async (place) => {
    place.draw(worktree(null));
    expect(await read(place, allText)).toStrictEqual({ named: true, times: [], worded: false });
  });

  it('[先に赤] the branch row of the sidebar says it in English', async () => {
    env.locale = 'en';
    BRANCH_ROW.draw(worktree(CONFIRMED_AT));
    expect(await read(BRANCH_ROW, seenText)).toStrictEqual({ named: true, times: ['10:21:33'], worded: true });
  });

  it('[先に赤] the branch row of the sidebar shows the older time of two', async () => {
    BRANCH_ROW.draw(worktree(CONFIRMED_LATER, CONFIRMED_AT));
    expect(await read(BRANCH_ROW, seenText)).toStrictEqual({ named: true, times: ['10:21:33'], worded: true });
  });

  it('[対照] the branch row of the sidebar shows no time for an agent that is stopped', async () => {
    const statuses = {
      claude: entry(null),
      codex: { ...entry(CONFIRMED_AT), isRunning: false, isProcessing: false },
    };
    BRANCH_ROW.draw(worktreeOf([CLAUDE, CODEX], statuses, statuses));
    expect(await read(BRANCH_ROW, allText)).toStrictEqual({ named: true, times: [], worded: false });
  });

  // The words cost the branch its name in a narrow sidebar; the dot's label has them.
  it.each([
    { locale: 'ja', whole: '10:21:33 に確認' },
    { locale: 'en', whole: 'Checked at 10:21:33' },
  ])('[先に赤] a branch row under 22rem shows the bare time ($locale)', async ({ locale, whole }) => {
    env.locale = locale;
    BRANCH_ROW.draw(worktree(CONFIRMED_AT));
    await read(BRANCH_ROW, seenText);
    const row = BRANCH_ROW.find();
    if (row === null) throw new Error('前提: the branch row is gone');
    expect({ narrow: timesInRow(row, 'under 22rem'), wide: timesInRow(row, 'from 22rem') }).toStrictEqual({
      narrow: ['10:21:33'],
      wide: [whole],
    });
  });

  it.each([
    { locale: 'ja', whole: '10:21:33 に確認' },
    { locale: 'en', whole: 'Checked at 10:21:33' },
  ])('[先に赤] a session row under 22rem shows the bare time ($locale)', async ({ locale, whole }) => {
    env.locale = locale;
    SESSION_ROW.draw(worktree(CONFIRMED_AT));
    await read(SESSION_ROW, seenText);
    const row = SESSION_ROW.find();
    if (row === null) throw new Error('前提: the session row is gone');
    expect({ narrow: timesInRow(row, 'under 22rem'), wide: timesInRow(row, 'from 22rem') }).toStrictEqual({
      narrow: ['10:21:33'],
      wide: [whole],
    });
  });

  it('[先に赤] the title bar of a PC split says the time and the reason in the tooltip of the name only', async () => {
    SPLIT_BAR.draw(worktree(CONFIRMED_AT));
    const { times, worded } = await read(SPLIT_BAR, seenText);
    const title = byTestId('cli-selector-0')?.getAttribute('title') ?? '';
    expect({
      seen: { times, worded },
      title: {
        time: title.includes('10:21:33 に確認'),
        reason: title.includes('tmux が答えないため、最後に確かめた状態です'),
      },
    }).toStrictEqual({ seen: { times: [], worded: false }, title: { time: true, reason: true } });
  });

  it('[対照] a PC split says the time of its own agent, not the oldest of the tool', async () => {
    SPLIT_BAR.draw(
      worktreeOf(
        [CLAUDE, CLAUDE_2],
        { claude: entry(CONFIRMED_AT) },
        { claude: entry(CONFIRMED_LATER), 'claude-2': entry(CONFIRMED_AT) }
      )
    );
    expect(await read(SPLIT_BAR, titleText)).toStrictEqual({ named: true, times: ['10:22:44'], worded: true });
  });
});

// -----------------------------------------------------------------------------
// The width the PC header needs
// -----------------------------------------------------------------------------

describe('the PC header draws the time only where it is not cut (Issue #5027)', () => {
  const DRAWN = { pill: ['10:21:33'], tooltip: ['10:21:33'] };
  const TOOLTIP_ONLY = { pill: [], tooltip: ['10:21:33'] };

  /** The times in the pill and in its tooltip, with the display size the user chose. */
  async function headerTimes(width: number, size: 'large' | 'small'): Promise<{ pill: string[]; tooltip: string[] }> {
    window.localStorage.setItem('mcbd-pc-display-size', JSON.stringify(size));
    drawHeader(worktree(CONFIRMED_AT), width);
    await waitFor(() => {
      if (document.documentElement.getAttribute(PC_DISPLAY_SIZE_ATTRIBUTE) !== size) {
        throw new Error(`前提: the display size "${size}" was not applied`);
      }
    });
    const pill = await read(PC_HEADER, seenText);
    const tooltip = await read(PC_HEADER, titleText);
    cleanup();
    return { pill: pill.times, tooltip: tooltip.times };
  }

  it('[対照] at 859px the time is in the tooltip only', async () => {
    drawHeader(worktree(CONFIRMED_AT), 859);
    expect({ pill: await read(PC_HEADER, seenText), tooltip: await read(PC_HEADER, titleText) }).toStrictEqual({
      pill: { named: true, times: [], worded: false },
      tooltip: { named: true, times: ['10:21:33'], worded: true },
    });
  });

  // Measured: with everything 1.125 times as large the time was cut in a header
  // of 868 to 928px, so the 860px have to grow with it.
  it('[先に赤] with the large display size it takes 1.125 times the width', async () => {
    expect({ at967: await headerTimes(967, 'large'), at968: await headerTimes(968, 'large') }).toStrictEqual({
      at967: TOOLTIP_ONLY,
      at968: DRAWN,
    });
  });

  it('[対照] with the small display size it takes no less width', async () => {
    expect({ at859: await headerTimes(859, 'small'), at860: await headerTimes(860, 'small') }).toStrictEqual({
      at859: TOOLTIP_ONLY,
      at860: DRAWN,
    });
  });
});

// -----------------------------------------------------------------------------
// A PC split's title bar while it is resized
// -----------------------------------------------------------------------------

// jsdom has no layout, so the widths are made up: the row is as wide as its
// visible parts together, and the bar as wide as the row says. Without the time
// everything fits at 470px (410 of 424). The time has a width as well, so that
// drawing it would be seen to push operations out: at 480px End and the search
// would have to give way (490, then 430 of 434).
const SPLIT_ROW_PADDING = 46;
const TIME_WIDTH = 80;
const PART_WIDTHS: Readonly<Record<string, number>> = {
  'cli-selector-0': 200,
  'surface-mode-toggle-0': 130,
  'terminal-end-session-button-0': 30,
  'terminal-search-button-0': 30,
  'toggle-maximize-0': 20,
};
const SPLIT_OPERATIONS = ['terminal-end-session-button-0', 'terminal-search-button-0', 'toggle-maximize-0'];
const FAKED = ['scrollWidth', 'clientWidth', 'getBoundingClientRect'] as const;

describe('the title bar of a PC split keeps its operations while a status is held (Issue #5027)', () => {
  let barWidth = 0;
  /** In the order they were made, which is the order a browser calls them in. */
  let observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];
  const own = FAKED.map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const);

  class FakeResizeObserver {
    private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
    constructor(callback: ResizeObserverCallback) {
      this.record = { callback, targets: new Set() };
      observers.push(this.record);
    }
    observe(target: Element): void {
      this.record.targets.add(target);
    }
    unobserve(target: Element): void {
      this.record.targets.delete(target);
    }
    disconnect(): void {
      this.record.targets.clear();
    }
  }

  function bar(): HTMLElement {
    const header = byTestId('split-header-0');
    if (header === null) throw new Error('前提: the split has no title bar');
    return header;
  }

  function isVisible(part: Element | null | undefined): boolean {
    if (!part) return false;
    for (let node: Element | null = part; node && node !== bar(); node = node.parentElement) {
      if (node.classList.contains('hidden') || (node as HTMLElement).style.display === 'none') return false;
    }
    return true;
  }

  function timeIsVisible(): boolean {
    return timeParts(bar()).some(isVisible);
  }

  function contentWidth(): number {
    const parts = Object.entries(PART_WIDTHS).filter(([id]) => isVisible(byTestId(id)));
    return parts.reduce((sum, [, width]) => sum + width, timeIsVisible() ? TIME_WIDTH : 0);
  }

  function shown(): { time: boolean; operations: string[]; overflows: boolean } {
    return {
      time: timeIsVisible(),
      operations: SPLIT_OPERATIONS.filter((id) => isVisible(byTestId(id))),
      overflows: contentWidth() > barWidth - SPLIT_ROW_PADDING,
    };
  }

  function pane(held: boolean): React.ReactElement {
    return (
      <TerminalSplitPane
        worktreeId={WORKTREE_ID}
        splitIndex={0}
        cliToolId="claude"
        instanceId="claude"
        instance={CLAUDE}
        availableInstances={[CLAUDE]}
        onInstanceChange={vi.fn()}
        onFocus={vi.fn()}
        onSurfaceModeChange={vi.fn()}
        onToggleMaximize={vi.fn()}
        headerExtras={<button type="button" data-testid="terminal-end-session-button-0" />}
        status="running"
        statusHeldSince={held ? CONFIRMED_AT : undefined}
        terminal={<div />}
        footer={<div />}
      />
    );
  }

  /** The time is there when the split opens, or comes while it is open. */
  function open(width: number, held: 'from the start' | 'later' | 'never'): void {
    barWidth = width;
    const { rerender } = render(pane(held === 'from the start'));
    if (held === 'later') rerender(pane(true));
  }

  function resize(width: number): void {
    barWidth = width;
    const entry = { target: bar(), contentRect: { width } } as unknown as ResizeObserverEntry;
    act(() => {
      for (const { callback, targets } of [...observers]) {
        if (targets.has(bar())) callback([entry], {} as ResizeObserver);
      }
    });
  }

  beforeEach(() => {
    observers = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const isRow = (element: HTMLElement): boolean =>
      element.firstElementChild?.getAttribute('data-testid') === 'cli-selector-0';
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return isRow(this) ? barWidth - SPLIT_ROW_PADDING : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return isRow(this) ? Math.max(contentWidth(), barWidth - SPLIT_ROW_PADDING) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: HTMLElement) {
        // Any other part is as wide as it needs to be: no name is cut here.
        const width = this.getAttribute('data-testid') === 'split-header-0' ? barWidth : 60;
        return { width, height: 30, top: 0, left: 0, right: width, bottom: 30, x: 0, y: 0, toJSON: () => ({}) };
      },
    });
  });

  afterEach(() => {
    cleanup();
    for (const [name, descriptor] of own) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    }
  });

  it.each(['from the start', 'later'] as const)(
    '[先に赤] 470, 480 and 600px draw no time and hide no operation (held %s)',
    (held) => {
      // The tooltip is the only place a split has for the time.
      const shownAndTitled = (): ReturnType<typeof shown> & { titled: boolean } => ({
        ...shown(),
        titled: (byTestId('cli-selector-0')?.getAttribute('title') ?? '').includes('10:21:33 に確認'),
      });
      open(470, held);
      const at470 = shownAndTitled();
      resize(480);
      const at480 = shownAndTitled();
      resize(600);
      const at600 = shownAndTitled();
      const untouched = { time: false, operations: SPLIT_OPERATIONS, overflows: false, titled: true };
      expect({ at470, at480, at600 }).toStrictEqual({ at470: untouched, at480: untouched, at600: untouched });
    }
  );

  it('[対照] 470 → 480px changes nothing for a status that was just read', () => {
    open(470, 'never');
    expect(shown()).toStrictEqual({ time: false, operations: SPLIT_OPERATIONS, overflows: false });
    resize(480);
    expect(shown()).toStrictEqual({ time: false, operations: SPLIT_OPERATIONS, overflows: false });
  });
});
