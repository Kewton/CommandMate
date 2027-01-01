/**
 * The rest of the places that say when a held status was confirmed (Issue #5036).
 *
 * #5027 put the time on the sidebar, the headers and the Sessions rows. These are
 * the ones it left: the command palette's branch rows, a repository's tab and the
 * "…" list, Review's agent dots, the large dot of the PC header, and the "+N" of
 * the Sessions list.
 *
 * The A-number in each name is the row of the table this change was built from.
 * With no `heldSince` in the payload each place must draw exactly the markup it
 * drew before: those strings were read off the screen before the change.
 *
 * jsdom has no layout: whether a time sits on a name is for the browser
 * (tests/e2e/held-status-rest-5036.spec.ts).
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const env = vi.hoisted(() => ({
  worktrees: [] as unknown[],
  roleSource: null as unknown,
}));

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), forward: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string; [key: string]: unknown }) =>
    React.createElement('a', { href, ...props }, children),
}));
vi.mock('next-themes', () => ({ useTheme: () => ({ theme: 'dark', setTheme: vi.fn() }) }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/hooks/useLocaleSwitch', () => ({
  useLocaleSwitch: () => ({ currentLocale: 'ja', switchLocale: vi.fn() }),
}));
vi.mock('@/components/providers/WorktreesCacheProvider', async (importOriginal) => {
  const cache = () => ({
    worktrees: env.worktrees,
    repositories: [],
    isLoading: false,
    error: null,
    refresh: vi.fn(),
  });
  return {
    ...(await importOriginal<typeof import('@/components/providers/WorktreesCacheProvider')>()),
    useWorktreesCacheContext: cache,
    useOptionalWorktreesCacheContext: cache,
  };
});
vi.mock('@/hooks/useSessionsRoles', () => ({
  useSessionsRoles: () => ({ roles: [{ id: 'review', name: 'レビュー担当' }], source: env.roleSource, reload: vi.fn() }),
}));

import SessionsPage from '@/app/sessions/page';
import { CommandPalette } from '@/components/common/CommandPalette';
import { ToastProvider } from '@/components/common/Toast';
import { RepositoryTabBar } from '@/components/layout/RepositoryTabBar';
import { ViewTransitionsProvider } from '@/components/providers/ViewTransitionsProvider';
import ReviewTab from '@/components/review/ReviewTab';
import { DesktopHeader, deriveWorktreeStatus } from '@/components/worktree/WorktreeDetailSubComponents';
import { CommandPaletteProvider } from '@/contexts/CommandPaletteContext';
import { PcDisplaySizeProvider } from '@/contexts/PcDisplaySizeContext';
import { SidebarProvider } from '@/contexts/SidebarContext';
import { WorktreeSelectionProvider } from '@/contexts/WorktreeSelectionContext';
import type { AgentInstance } from '@/lib/cli-tools/types';
import type { Worktree } from '@/types/models';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import common from '../../../locales/ja/common.json';

const EARLIEST = new Date(2026, 11, 29, 10, 0, 0).getTime();
const AT = new Date(2026, 11, 29, 10, 21, 33).getTime();
const LATER = new Date(2026, 11, 29, 10, 22, 44).getTime();

const SHORT = '10:21:33 に確認';
const held = (word: string) => `${word} (${SHORT}) · ${common.heldStatus.long}`;

// -----------------------------------------------------------------------------
// The payload
// -----------------------------------------------------------------------------

type State = 'waiting' | 'running' | 'ready' | 'idle' | 'unclassified';

function entry(state: State, heldSince?: number): Record<string, unknown> {
  return {
    isRunning: state !== 'idle',
    isWaitingForResponse: state === 'waiting',
    isProcessing: state === 'running',
    waitingKind: state === 'waiting' ? 'prompt' : null,
    waitingSince: null,
    awaitingInstruction: false,
    ...(state === 'unclassified' && { isUnclassified: true, sessionStatusReason: 'default' }),
    ...(heldSince !== undefined && { heldSince }),
  };
}

/** A branch with one agent per key, each a primary instance of its tool. */
function worktree(seats: Record<string, Record<string, unknown>>, id = 'wt-rest'): Worktree {
  const agents: AgentInstance[] = Object.keys(seats).map((tool, order) => ({
    id: tool,
    cliTool: tool as AgentInstance['cliTool'],
    alias: tool === 'claude' ? 'Claude' : 'Codex',
    order,
  }));
  const entries = Object.values(seats);
  const payload = {
    id,
    name: `feature/${id}`,
    branch: `feature/${id}`,
    path: `/nonexistent-5036/${id}`,
    repositoryPath: '/nonexistent-5036',
    repositoryName: 'HeldRepo',
    status: 'in_review',
    selectedAgents: agents.map((agent) => agent.cliTool),
    agentInstances: agents,
    sessionStatusByCli: seats,
    sessionStatusByInstance: seats,
    isSessionRunning: entries.some((e) => e.isRunning),
    isWaitingForResponse: entries.some((e) => e.isWaitingForResponse),
    isProcessing: entries.some((e) => e.isProcessing),
  };
  return payload as unknown as Worktree;
}

// -----------------------------------------------------------------------------
// The places
// -----------------------------------------------------------------------------

/**
 * An element's markup without its icons. A palette row is read from inside: its
 * own attributes are cmdk's.
 */
function markup(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  copy.querySelectorAll('svg').forEach((svg) => svg.remove());
  return copy.hasAttribute('cmdk-item') ? copy.innerHTML : copy.outerHTML;
}

/** What the elements a time of day is written in say. */
function writtenTimes(element: Element): string[] {
  return [...element.querySelectorAll('*')]
    .filter((node) =>
      [...node.childNodes].some(
        (child) => child.nodeType === Node.TEXT_NODE && /\d{2}:\d{2}:\d{2}/.test(child.textContent ?? ''),
      ),
    )
    .map((node) => node.textContent ?? '');
}

function reply(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function renderPalette(payload: Worktree[]): void {
  env.worktrees = payload;
  localStorage.setItem('cm.palette.recents', JSON.stringify([{ kind: 'worktree', id: payload[0].id }]));
  render(
    <ToastProvider>
      <PcDisplaySizeProvider>
        <ViewTransitionsProvider>
          <CommandPaletteProvider>
            <CommandPalette />
          </CommandPaletteProvider>
        </ViewTransitionsProvider>
      </PcDisplaySizeProvider>
    </ToastProvider>,
  );
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'k', metaKey: true }));
  });
}

/** The branch's two rows: the recent one, then the one in the list. */
function paletteRows(id = 'wt-rest'): HTMLElement[] {
  return screen.getAllByText(`feature/${id}`).map((name) => name.closest<HTMLElement>('[cmdk-item]')!);
}

const dotOf = (element: Element): HTMLElement => element.querySelector<HTMLElement>('span.rounded-full')!;

async function renderTabBar(payload: Worktree[]): Promise<HTMLElement> {
  render(
    <ToastProvider>
      <SidebarProvider>
        <WorktreeSelectionProvider externalWorktrees={payload} externalRepositories={[]}>
          <RepositoryTabBar />
        </WorktreeSelectionProvider>
      </SidebarProvider>
    </ToastProvider>,
  );
  return waitFor(() => screen.getByTestId('repository-tab'));
}

async function openOverflow(payload: Worktree[]): Promise<HTMLElement> {
  await renderTabBar(payload);
  const strip = screen.getByTestId('repository-tab-strip');
  Object.defineProperty(strip, 'scrollWidth', { value: 1200, configurable: true });
  Object.defineProperty(strip, 'clientWidth', { value: 400, configurable: true });
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
  fireEvent.click(screen.getByTestId('repository-tab-overflow'));
  return screen.getByTestId('repository-tab-overflow-item');
}

async function renderReview(payload: Worktree[]): Promise<HTMLElement> {
  vi.stubGlobal('fetch', vi.fn(async () => reply({ worktrees: payload })));
  render(<ReviewTab />);
  return waitFor(() => screen.getByTestId(`review-item-${payload[0].id}`));
}

function renderHeader(payload: Worktree): HTMLElement {
  render(
    <PcDisplaySizeProvider>
      <DesktopHeader
        worktreeName={payload.name}
        repositoryName="HeldRepo"
        onInfoClick={vi.fn()}
        status={deriveWorktreeStatus(payload, false, 'claude')}
        sessionStatusByCli={payload.sessionStatusByCli}
        sessionStatusByInstance={payload.sessionStatusByInstance}
        instances={payload.agentInstances}
        activeInstanceId="claude"
        onActiveInstanceChange={vi.fn()}
      />
    </PcDisplaySizeProvider>,
  );
  return screen.getByTestId('desktop-status-indicator');
}

function renderSessions(payload: Worktree[]): HTMLElement {
  env.worktrees = payload;
  render(<SessionsPage />);
  return screen.getByTestId(`session-agents-${payload[0].id}`);
}

const idleCluster = () => screen.queryByTestId('session-idle-cluster-wt-rest');

interface Place {
  place: string;
  /** The state of the one agent whose status is held. */
  state: State;
  /** Draws it and answers the element that is this place. */
  draw: (payload: Worktree[]) => Promise<HTMLElement>;
  /** What the dot (or, for "+N", the counter) is called. */
  label: (part: HTMLElement) => string | null;
  heldLabel: string;
  /** The times written on the screen. */
  heldTimes: string[];
  /** The markup with no `heldSince`, as it was before this change. */
  before: string;
}

const PALETTE_DOT =
  'class="inline-block flex-shrink-0 rounded-full w-2 h-2 bg-success text-success ring-2 ring-success/40 animate-status-glow ml-2" title="実行中" aria-label="実行中"';

const TAB_BEFORE =
  '<button type="button" data-testid="repository-tab" data-repository="HeldRepo" aria-haspopup="menu" aria-expanded="false" title="HeldRepo — 実行中" class="group/tab flex-shrink-0 flex max-w-[14rem] items-stretch px-0.5 py-1\n        text-xs font-medium\n        focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"><span data-testid="repository-tab-chip" class="flex min-w-0 items-center gap-1.5 rounded-md px-2 transition-colors text-sidebar-muted group-hover/tab:bg-sidebar-hover group-hover/tab:text-sidebar-foreground"><span class="min-w-0 truncate">HeldRepo</span><span class="inline-block flex-shrink-0 rounded-full w-2 h-2 bg-success text-success ring-2 ring-success/40 animate-status-glow" title="実行中" aria-label="実行中" data-testid="repository-tab-status"></span></span></button>';
const OVERFLOW_BEFORE =
  '<button type="button" role="menuitem" data-testid="repository-tab-overflow-item" data-repository="HeldRepo" class="flex w-full items-center gap-2 px-3 py-2 text-left text-sm\n                transition-colors hover:bg-sidebar-hover\n                focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"><span class="min-w-0 flex-1 truncate">HeldRepo</span><span class="inline-block flex-shrink-0 rounded-full w-2 h-2 bg-success text-success ring-2 ring-success/40 animate-status-glow" title="実行中" aria-label="実行中"></span><span class="tabular-nums text-xs text-sidebar-muted">1</span></button>';
const REVIEW_BEFORE =
  '<a href="/worktrees/wt-rest" class="block" data-testid="review-item-wt-rest"><div class="bg-surface text-surface-foreground rounded-lg border shadow-sm p-4 transition-colors border-info-border hover:border-info-border"><div class="flex items-center justify-between gap-2"><div class="min-w-0 flex-1"><div class="text-sm font-medium text-foreground truncate">feature/wt-rest</div><div class="text-xs text-muted-foreground truncate">HeldRepo</div></div><div class="flex items-center gap-2 ml-4 flex-shrink-0"><span class="px-2 py-0.5 text-xs font-medium rounded bg-info-subtle text-info-foreground">レビュー中</span><div class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full flex-shrink-0 border-2 border-t-transparent animate-spin border-info" title="Claude: 実行中"></span><span class="text-xs text-muted-foreground">Claude</span></div></div></div></div></a>';
const HEADER_BEFORE =
  '<span class="inline-block flex-shrink-0 rounded-full w-3 h-3 bg-success text-success ring-2 ring-success/40 animate-status-glow" title="実行中 - 処理しています" aria-label="実行中 - 処理しています" data-testid="desktop-status-indicator"></span>';
const SESSIONS_BEFORE =
  '<div class="flex items-center gap-2 ml-4 flex-shrink-0" data-testid="session-agents-wt-rest"><div class="flex items-center gap-1" data-testid="session-idle-cluster-wt-rest" aria-label="アイドル 1 件"><span class="inline-block flex-shrink-0 rounded-full w-2 h-2 bg-muted-foreground" aria-label="アイドル" aria-hidden="true"></span><span class="text-xs text-muted-foreground tabular-nums">+1</span></div></div>';

const PLACES: Place[] = [
  {
    place: 'the recent row of the palette',
    state: 'running',
    draw: async (payload) => {
      renderPalette(payload);
      return paletteRows()[0];
    },
    label: (part) => dotOf(part).getAttribute('aria-label'),
    heldLabel: held(common.status.running),
    heldTimes: ['10:21:33'],
    before: `<span class="truncate">feature/wt-rest</span><span class="ml-auto truncate pl-2 text-xs text-muted-foreground">HeldRepo</span><span ${PALETTE_DOT}></span>`,
  },
  {
    place: 'the branch row of the palette',
    state: 'running',
    draw: async (payload) => {
      renderPalette(payload);
      return paletteRows()[1];
    },
    label: (part) => dotOf(part).getAttribute('aria-label'),
    heldLabel: held(common.status.running),
    heldTimes: ['10:21:33'],
    before: `<span class="truncate">feature/wt-rest</span><span ${PALETTE_DOT.replace('ml-2"', 'ml-auto"')}></span>`,
  },
  {
    place: 'the repository tab',
    state: 'running',
    draw: renderTabBar,
    label: (part) => dotOf(part).getAttribute('aria-label'),
    heldLabel: held(common.status.running),
    heldTimes: [],
    before: TAB_BEFORE,
  },
  {
    place: 'the "…" list of the tabs',
    state: 'running',
    draw: openOverflow,
    label: (part) => dotOf(part).getAttribute('aria-label'),
    heldLabel: held(common.status.running),
    heldTimes: ['10:21:33'],
    before: OVERFLOW_BEFORE,
  },
  {
    place: 'the agent of a Review row',
    state: 'running',
    draw: renderReview,
    label: (part) => dotOf(part).getAttribute('title'),
    heldLabel: held(`Claude: ${common.status.running}`),
    heldTimes: [SHORT],
    before: REVIEW_BEFORE,
  },
  {
    place: 'the large dot of the PC header',
    state: 'running',
    draw: async (payload) => renderHeader(payload[0]),
    label: (part) => part.getAttribute('aria-label'),
    heldLabel: held('実行中 - 処理しています'),
    heldTimes: [],
    before: HEADER_BEFORE,
  },
  {
    place: 'the "+N" of the Sessions list',
    state: 'ready',
    draw: async (payload) => renderSessions(payload),
    label: () => idleCluster()!.getAttribute('aria-label'),
    heldLabel: `${common.sessions.idleAgents.replace('{count}', '1')} (${SHORT})`,
    heldTimes: [SHORT],
    before: SESSIONS_BEFORE,
  },
];

beforeAll(() => installRadixJsdomPolyfills());

beforeEach(() => {
  localStorage.clear();
  env.worktrees = [];
  env.roleSource = null;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => reply({ success: true, order: null })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('A1: each place, with and without a held status (Issue #5036)', () => {
  it.each(PLACES)('A1: $place says when it was confirmed', async (place) => {
    const part = await place.draw([worktree({ claude: entry(place.state, AT) })]);

    expect(place.label(part)).toBe(place.heldLabel);
    expect(writtenTimes(part)).toStrictEqual(place.heldTimes);
    for (const node of part.querySelectorAll('span')) {
      if (!/\d{2}:\d{2}:\d{2}/.test(node.textContent ?? '') || node.childElementCount > 0) continue;
      // The label says it; the written time is not read twice, nor cut.
      expect(node.getAttribute('aria-hidden')).toBe('true');
      expect(node.className).toContain('flex-shrink-0');
      expect(node.className).toContain('whitespace-nowrap');
    }
  });

  it.each(PLACES)('A1: $place draws what it drew before with no held status', async (place) => {
    const part = await place.draw([worktree({ claude: entry(place.state) })]);

    expect(markup(part)).toBe(place.before);
  });
});

describe('A2: the oldest time of what a dot stands for (Issue #5036)', () => {
  const twoBranches = () => [
    worktree({ claude: entry('running', LATER), codex: entry('running', AT) }),
    worktree({ claude: entry('idle', EARLIEST), codex: entry('running', LATER) }, 'wt-other'),
  ];
  const idleOnly = () => [worktree({ claude: entry('idle', EARLIEST), codex: entry('running') })];

  it('A2: a palette row shows the oldest of its two agents, not an idle agent’s', () => {
    renderPalette(twoBranches());

    expect(writtenTimes(paletteRows()[1])).toStrictEqual(['10:21:33']);
    expect(writtenTimes(paletteRows('wt-other')[0])).toStrictEqual(['10:22:44']);
  });

  it('A2: the tab shows the oldest of its two branches', async () => {
    const tab = await renderTabBar(twoBranches());

    expect(dotOf(screen.getByTestId('repository-tab-chip')).getAttribute('aria-label')).toBe(
      held(common.status.running),
    );
    expect(tab.getAttribute('title')).toBe(`HeldRepo — ${held(common.status.running)}`);
  });

  it('A2: the "…" list shows the oldest of the two branches, left of the count', async () => {
    const item = await openOverflow(twoBranches());

    expect(writtenTimes(item)).toStrictEqual(['10:21:33']);
    expect(item.lastElementChild!.textContent).toBe('2');
    expect(item.lastElementChild!.previousElementSibling!.textContent).toBe('10:21:33');
  });

  it('A2 (対照): a time held by an idle agent alone is not counted', async () => {
    const tab = await renderTabBar(idleOnly());

    expect(tab.getAttribute('title')).toBe(`HeldRepo — ${common.status.running}`);
    cleanup();
    renderPalette(idleOnly());
    expect(writtenTimes(paletteRows()[1])).toStrictEqual([]);
  });
});

describe('A3: the palette dot keeps its colour and ring (Issue #5036)', () => {
  const STATES: [State, string][] = [
    ['waiting', common.status.waiting],
    ['running', common.status.running],
    ['ready', common.status.ready],
    ['unclassified', '不明'],
  ];

  const dot = (state: State, at?: number): HTMLElement => {
    renderPalette([worktree({ claude: entry(state, at) })]);
    return dotOf(paletteRows()[0]);
  };

  /** Where the dot sits is the row's; the time takes that margin when it is there. */
  const paint = (element: HTMLElement): string => element.className.replace(/\s*\bml-(auto|2)\b/g, '');

  it.each(STATES)('A3 (色と輪): %s', (state) => {
    const before = dot(state);
    const classes = paint(before);
    const unclassified = before.getAttribute('data-unclassified');
    cleanup();

    const after = dot(state, AT);

    expect(paint(after)).toBe(classes);
    expect(after.getAttribute('data-unclassified')).toBe(unclassified);
  });

  it.each(STATES)('A3 (字): %s', (state, word) => {
    expect(dot(state, AT).getAttribute('aria-label')).toBe(held(word));
  });
});

describe('the "+N" of the Sessions list (Issue #5036)', () => {
  const cases = {
    foldedReady: () => worktree({ claude: entry('running'), codex: entry('ready', AT) }),
    foldedIdle: () => worktree({ claude: entry('running'), codex: entry('idle', AT) }),
    workingOnly: () => worktree({ claude: entry('running', AT), codex: entry('ready') }),
    none: () => worktree({ claude: entry('running'), codex: entry('ready') }),
  };

  it('A4: a folded ready agent’s held status gives the counter its time', () => {
    renderSessions([cases.foldedReady()]);

    expect(writtenTimes(idleCluster()!)).toStrictEqual([SHORT]);
    expect(idleCluster()!.getAttribute('aria-label')).toContain(SHORT);
  });

  it.each([
    ['a folded idle agent’s held status', cases.foldedIdle],
    ['a working agent’s held status', cases.workingOnly],
  ])('A4 (対照): %s is not counted on the counter', (_name, payload) => {
    renderSessions([payload()]);

    expect(writtenTimes(idleCluster()!)).toStrictEqual([]);
    expect(idleCluster()!.getAttribute('aria-label')).not.toContain('に確認');
  });

  it('A4: of two folded agents the older time is written', () => {
    renderSessions([worktree({ claude: entry('ready', LATER), codex: entry('ready', AT) })]);

    expect(writtenTimes(idleCluster()!)).toStrictEqual([SHORT]);
  });

  it.each(Object.entries(cases))('A5 (対照): %s folds the same agents and counts the same N', (_name, payload) => {
    const agents = renderSessions([payload()]);

    expect([...agents.querySelectorAll('[data-testid^="session-agent-"]')].map((a) => a.getAttribute('data-testid')))
      .toStrictEqual(['session-agent-claude']);
    expect(idleCluster()!.textContent).toMatch(/^\+1/);
  });

  it('A6: under a role condition each agent’s own time is read', () => {
    env.roleSource = {
      roleByWorktree: {
        'wt-rest': { codex: { kind: 'role', roleId: 'review', roleName: 'レビュー担当', basis: 'launched' } },
      },
    };
    renderSessions([worktree({ claude: entry('ready', EARLIEST), codex: entry('ready', AT) })]);
    fireEvent.click(screen.getByTestId('sessions-filter-button'));

    fireEvent.click(screen.getByTestId('sessions-role-filter-role-review'));

    expect(idleCluster()!.textContent).toMatch(/^\+1/);
    expect(writtenTimes(idleCluster()!)).toStrictEqual([SHORT]);
  });
});

describe('the places a time is written in (Issue #5036)', () => {
  it('A1: a held Review row lets its agents wrap instead of pushing the branch name out', async () => {
    const row = await renderReview([worktree({ claude: entry('running', AT) })]);

    const name = within(row).getByText('Claude');
    expect(name.className).toContain('truncate');
    expect(name.parentElement!.parentElement!.className).toContain('flex-wrap');
  });
});
