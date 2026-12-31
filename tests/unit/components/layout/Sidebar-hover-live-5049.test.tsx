/**
 * Issue #5049: while the pointer is over the sidebar list, the ORDER and the
 * membership of the rows are held, and their CONTENT (unread dot, status) still
 * follows the live list. The number in each test name is the Issue's acceptance
 * criterion.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import React from 'react';
import type { Worktree } from '@/types/models';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), forward: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-client')>();
  return {
    ...actual,
    worktreeApi: {
      getAll: vi.fn(),
      getById: vi.fn().mockResolvedValue(null),
      markAsViewed: vi.fn().mockResolvedValue(undefined),
    },
    repositoryApi: { sync: vi.fn() },
  };
});

import { Sidebar } from '@/components/layout/Sidebar';
import { SidebarProvider, SIDEBAR_VIEW_MODE_STORAGE_KEY } from '@/contexts/SidebarContext';
import { WorktreeSelectionProvider } from '@/contexts/WorktreeSelectionContext';

type View = 'flat' | 'grouped' | 'other' | 'sessions';
type BranchView = Exclude<View, 'sessions'>;

const BRANCH_VIEWS: BranchView[] = ['flat', 'grouped', 'other'];
const ALL_VIEWS: View[] = [...BRANCH_VIEWS, 'sessions'];

const REPO = '/repos/app';
const at = (day: number) => new Date(`2026-10-0${day}T00:00:00Z`);

const IDLE = { isRunning: false, isWaitingForResponse: false, isProcessing: false };
const WAITING = { isRunning: true, isWaitingForResponse: true, isProcessing: false };

const status = (flags: typeof IDLE): Record<string, unknown> => ({
  isSessionRunning: flags.isRunning,
  isWaitingForResponse: flags.isWaitingForResponse,
  isProcessing: flags.isProcessing,
  sessionStatusByInstance: { claude: flags },
});

const READ = { lastAssistantMessageAt: at(1), lastViewedAt: at(2) };
const UNREAD = { lastAssistantMessageAt: at(3), lastViewedAt: at(2) };

function wt(id: string, name: string, day: number): Worktree {
  return {
    id,
    name,
    path: `${REPO}/${id}`,
    repositoryPath: REPO,
    repositoryName: 'App',
    updatedAt: at(day),
    agentInstances: [{ id: 'claude', cliTool: 'claude', order: 0 }],
    ...status(IDLE),
    ...READ,
  } as unknown as Worktree;
}

const ROWS: Worktree[] = [
  wt('newer', 'feature/newer', 6),
  wt('older', 'feature/older', 5),
  wt('det-a', 'detached-aaaa111', 4),
  wt('det-b', 'detached-bbbb222', 3),
];

const change = (list: Worktree[], id: string, patch: Record<string, unknown>): Worktree[] =>
  list.map((w) => (w.id === id ? ({ ...w, ...patch } as Worktree) : w));

/** The row each view looks at: the "Other" view looks at a folded row. */
const TARGET: Record<View, string> = { flat: 'older', grouped: 'older', other: 'det-b', sessions: 'older' };

const rowName = (row: HTMLElement) => row.querySelector('p')?.textContent;

function branchRow(id: string): HTMLElement {
  const name = ROWS.find((w) => w.id === id)!.name;
  const row = screen.queryAllByTestId('branch-list-item').find((el) => rowName(el) === name);
  if (!row) throw new Error(`no row for ${name}`);
  return row;
}

const sessionRow = (id: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-session-key="${id}:claude"]`);

/** The status dot's accessible label (the session dot has no test id). */
function dotLabel(view: View, id: string): string {
  const dot =
    view === 'sessions'
      ? sessionRow(id)?.querySelector('span[title]')
      : within(branchRow(id)).getByTestId('status-indicator');
  return dot?.getAttribute('aria-label') ?? '';
}

const order = (view: View): Array<string | null | undefined> =>
  view === 'sessions'
    ? screen.queryAllByTestId('session-list-item').map((el) => el.getAttribute('data-session-key'))
    : screen.queryAllByTestId('branch-list-item').map(rowName);

async function renderLive(view: View, initial: Worktree[]) {
  localStorage.setItem(SIDEBAR_VIEW_MODE_STORAGE_KEY, view === 'other' ? 'grouped' : view);
  const ui = (list: Worktree[]) => (
    <SidebarProvider>
      <WorktreeSelectionProvider externalWorktrees={list} externalRepositories={[]}>
        <Sidebar />
      </WorktreeSelectionProvider>
    </SidebarProvider>
  );
  const result = render(ui(initial));
  if (view === 'grouped' || view === 'other') fireEvent.click(await screen.findByTestId('branch-group-other-toggle'));
  const testId = view === 'sessions' ? 'session-list-item' : 'branch-list-item';
  await waitFor(() => expect(screen.getAllByTestId(testId)).toHaveLength(ROWS.length));
  return (next: Worktree[]) => result.rerender(ui(next));
}

const enter = () => fireEvent.mouseEnter(screen.getByTestId('branch-list'));
const leave = () => fireEvent.mouseLeave(screen.getByTestId('branch-list'));

/** Lets the deferred list value and its memos run. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

const advance = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

/**
 * Leaves the list and runs the 1s release on a fake clock, so a loaded machine
 * cannot stretch the wait: still held at 999ms, released at 1000ms.
 */
async function leaveAndRelease(view: View, held: ReturnType<typeof order>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  leave();
  await advance(999);
  expect(order(view)).toEqual(held);
  await advance(1);
  // `waitFor` needs the real clock.
  vi.useRealTimers();
}

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  localStorage.clear();
  global.fetch = vi.fn().mockResolvedValue({ json: async () => ({ success: true, order: null }) }) as unknown as typeof fetch;
});

describe.each(BRANCH_VIEWS)('row content under the hover-freeze: %s view (Issue #5049)', (view) => {
  const target = TARGET[view];
  const unreadDot = () => within(branchRow(target)).queryByTestId('unread-indicator');

  it('1: drops the unread dot when a read list arrives', async () => {
    const before = change(ROWS, target, UNREAD);
    const update = await renderLive(view, before);
    expect(unreadDot()).toBeInTheDocument();

    enter();
    update(change(before, target, READ));

    await waitFor(() => expect(unreadDot()).not.toBeInTheDocument());
  });

  it('2: shows the unread dot when an unread list arrives', async () => {
    const update = await renderLive(view, ROWS);
    expect(unreadDot()).not.toBeInTheDocument();

    enter();
    update(change(ROWS, target, UNREAD));

    await waitFor(() => expect(unreadDot()).toBeInTheDocument());
  });

  it('3: follows the agent into waiting and back', async () => {
    const update = await renderLive(view, ROWS);
    const idle = dotLabel(view, target);
    expect(idle).not.toMatch(/waiting/i);

    enter();
    update(change(ROWS, target, status(WAITING)));
    await waitFor(() => expect(dotLabel(view, target)).toMatch(/waiting/i));

    update(ROWS);
    await waitFor(() => expect(dotLabel(view, target)).toBe(idle));
  });
});

describe('row content under the hover-freeze: sessions view (Issue #5049)', () => {
  it('4: follows the agent into waiting and back', async () => {
    const update = await renderLive('sessions', ROWS);
    const idle = dotLabel('sessions', 'older');
    expect(idle).toBe('Idle');

    enter();
    update(change(ROWS, 'older', status(WAITING)));
    await waitFor(() => expect(dotLabel('sessions', 'older')).toMatch(/waiting/i));

    update(ROWS);
    await waitFor(() => expect(dotLabel('sessions', 'older')).toBe(idle));
  });
});

describe.each(ALL_VIEWS)('what the hover-freeze still holds: %s view (Issue #5049)', (view) => {
  it('5: keeps the row order until 1s after the pointer leaves (negative control)', async () => {
    const update = await renderLive(view, ROWS);
    const before = order(view);

    enter();
    // Unfrozen, this would reorder: "older" waits (sorts first) and the two
    // detached rows swap their times.
    let next = change(ROWS, 'older', { ...status(WAITING), updatedAt: at(8) });
    next = change(next, 'det-b', { updatedAt: at(7) });
    update(next);
    // Needs attention is outside the frozen list: the update has landed.
    await screen.findByTestId('sidebar-needs-attention');
    await settle();
    expect(order(view)).toEqual(before);

    await leaveAndRelease(view, before);
    await waitFor(() => expect(order(view)).not.toEqual(before), { timeout: 3000 });
  });

  it('6: keeps a removed branch until 1s after the pointer leaves, without an error', async () => {
    const update = await renderLive(view, ROWS);
    const target = TARGET[view];
    const before = order(view);

    enter();
    update(ROWS.filter((w) => w.id !== target));
    await settle();
    expect(order(view)).toEqual(before);

    await leaveAndRelease(view, before);
    await waitFor(() => expect(order(view)).toHaveLength(ROWS.length - 1), { timeout: 3000 });
  });

  it('5: keeps an added branch and instance out until 1s after the pointer leaves', async () => {
    const update = await renderLive(view, ROWS);
    const before = order(view);

    enter();
    const added = { ...wt('added', 'feature/added', 9), ...status(WAITING) } as Worktree;
    const withInstance = change(ROWS, 'older', {
      agentInstances: [
        { id: 'claude', cliTool: 'claude', order: 0 },
        { id: 'codex', cliTool: 'codex', order: 1 },
      ],
      sessionStatusByInstance: { claude: IDLE, codex: IDLE },
    });
    update([added, ...withInstance]);
    await screen.findByTestId('sidebar-needs-attention');
    await settle();
    expect(order(view)).toEqual(before);

    await leaveAndRelease(view, before);
    // Sessions lists one row per instance, so both arrivals get a row there.
    const arrivals = view === 'sessions' ? 2 : 1;
    await waitFor(() => expect(order(view)).toHaveLength(ROWS.length + arrivals), { timeout: 3000 });
  });
});
