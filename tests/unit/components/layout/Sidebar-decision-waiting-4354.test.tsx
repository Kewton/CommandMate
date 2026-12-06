/**
 * @vitest-environment jsdom
 */

/**
 * Where the decisions-waiting badge sits (Issue #4354 PR2; the person's decision of 12-06, Q1): on
 * the sidebar's Repositories row (PC and the phone's drawer, Review's count as the precedent), the
 * drawer adding the words as a line, and as a cell of the rail. Not in the header. Each leads to the
 * decision screen (Q4). With nothing to show (I-W8) none of them is in the DOM, and the rail's cells
 * are the ones they were.
 *
 * The summary is handed in through the hook (its read is `DecisionWaitingBadge-4354.test.tsx`'s).
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import React from 'react';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import type { DecisionWaitingBody } from '@/lib/promote/decision-counts';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'dark', setTheme: vi.fn() }),
}));
vi.mock('@/hooks/useLocaleSwitch', () => ({
  useLocaleSwitch: () => ({ currentLocale: 'en', switchLocale: vi.fn() }),
}));
vi.mock('@/hooks/useAttentionCount', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useAttentionCount')>();
  return { ...actual, useAttentionCount: () => ({ count: 0, worktrees: [] }) };
});
vi.mock('@/lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-client')>();
  return {
    ...actual,
    worktreeApi: { getAll: vi.fn(async () => ({ worktrees: [], repositories: [] })), getById: vi.fn() },
    repositoryApi: { sync: vi.fn() },
  };
});
vi.mock('@/contexts/CommandPaletteContext', () => ({
  useCommandPalette: () => ({ open: false, setOpen: vi.fn() }),
}));
vi.mock('@/contexts/NewTaskContext', () => ({
  useNewTask: () => ({ openNewTask: vi.fn() }),
}));
const waiting = vi.hoisted(() => ({ body: null as DecisionWaitingBody | null }));
vi.mock('@/hooks/useDecisionWaiting', () => ({ useDecisionWaiting: () => waiting.body }));

import { Sidebar } from '@/components/layout/Sidebar';
import { SidebarRail } from '@/components/layout/SidebarRail';
import { ToastProvider } from '@/components/common/Toast';
import { SidebarProvider } from '@/contexts/SidebarContext';
import { PcDisplaySizeProvider } from '@/contexts/PcDisplaySizeContext';
import { WorktreeSelectionProvider } from '@/contexts/WorktreeSelectionContext';

const ZERO = { pending: 0, recorded: 0, grants: 0, expiredGrants: 0, noDestination: 0, endedGrants: 0, withdrawnDecisions: 0 };
const BODY: DecisionWaitingBody = {
  ok: true,
  windowMs: 86_400_000,
  totals: { ...ZERO, pending: 2, grants: 1 },
  unknown: { ambiguousBranches: 0, unsettledRepositories: 0 },
  rows: [{ repositoryId: 'repo-1', repositoryName: 'r', branch: 'feature/x', mode: 'on', approvable: true, open: 3, ...ZERO, pending: 2, grants: 1 }],
};

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}
function renderSidebar() {
  return render(
    <ToastProvider>
      <PcDisplaySizeProvider>
        <SidebarProvider>
          <WorktreeSelectionProvider>
            <Sidebar />
          </WorktreeSelectionProvider>
        </SidebarProvider>
      </PcDisplaySizeProvider>
    </ToastProvider>,
  );
}

beforeAll(() => installRadixJsdomPolyfills());
beforeEach(() => {
  localStorage.clear();
  waiting.body = null;
  setViewportWidth(1280);
});
afterEach(() => {
  setViewportWidth(1024);
});

describe('Q1: the badge on the Repositories row and the rail', () => {
  it('PC: a pill of its own in the Repositories row, leading to the branch’s decision screen; no words line', () => {
    waiting.body = BODY;
    renderSidebar();
    const row = screen.getByTestId('sidebar-nav-repositories').closest('li') as HTMLElement;
    const pill = within(row).getByTestId('sidebar-decision-waiting');
    expect(pill).toHaveTextContent('3');
    expect(pill).toHaveAttribute('href', '/repositories/repo-1/mem/decisions?branch=feature%2Fx');
    expect(pill.getAttribute('aria-label')).toContain('2 awaiting approval');
    expect(screen.queryByTestId('sidebar-decision-waiting-words')).toBeNull();
  });

  it('the phone’s drawer: the pill and the words under the row', () => {
    setViewportWidth(390);
    waiting.body = BODY;
    renderSidebar();
    expect(screen.getByTestId('sidebar-decision-waiting')).toHaveTextContent('3');
    expect(screen.getByTestId('sidebar-decision-waiting-words')).toHaveTextContent('2 awaiting approval');
  });

  it('the rail: a cell leading to the decision screen with the sum on its bubble', () => {
    waiting.body = BODY;
    render(
      <SidebarProvider>
        <SidebarRail />
      </SidebarProvider>,
    );
    const cell = screen.getByTestId('sidebar-rail-decision-waiting');
    expect(cell).toHaveAttribute('href', '/repositories/repo-1/mem/decisions?branch=feature%2Fx');
    expect(within(cell).getByTestId('decision-waiting-bubble')).toHaveTextContent('3');
  });

  it.each([
    ['no summary (loading, failed, another shape)', null],
    ['all 0', { ...BODY, totals: ZERO, rows: [] }],
  ] as const)('I-W8: %s → no pill, no words, no rail cell', (_name, body) => {
    waiting.body = body as DecisionWaitingBody | null;
    setViewportWidth(390);
    renderSidebar();
    expect(screen.queryByTestId('sidebar-decision-waiting')).toBeNull();
    expect(screen.queryByTestId('sidebar-decision-waiting-words')).toBeNull();
    render(
      <SidebarProvider>
        <SidebarRail />
      </SidebarProvider>,
    );
    expect(screen.queryByTestId('sidebar-rail-decision-waiting')).toBeNull();
  });
});
