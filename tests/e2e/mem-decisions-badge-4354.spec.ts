/**
 * E2E: the badge of decisions waiting and the decision screen's three lines (Issue #4354 PR2,
 * design `docs/design/mem-approval-4354.md` §4.1・§4.2; the person's decision of 12-06, Q1).
 *
 * What the component tests cannot show: in the real app, the badge sits on the sidebar's
 * Repositories row at a PC's width and in the phone's drawer, leads to the decision screen (Q4),
 * and shows the same numbers as the screen's three lines for the same fixture (I-W1); with all 0 it
 * is not drawn, and an unknown shows "?".
 *
 * The summary and the decision API are stubbed per browser context (as `mem-decisions-4355.spec.ts`
 * does), so nothing reaches the server's database, gh or a worktree. The server's own answers are
 * fixed in the unit table (`tests/unit/lib/promote/decision-waiting-4354.test.ts`).
 */

import { test, expect, type BrowserContext, type Route } from '@playwright/test';

const REPO = 'repo-e2e-4354';
const BRANCH = 'feat/e2e-4354';
const ZERO = { pending: 0, recorded: 0, grants: 0, expiredGrants: 0, noDestination: 0, endedGrants: 0, withdrawnDecisions: 0 };
const DETAIL = { ...ZERO, pending: 1, recorded: 1, grants: 1, expiredGrants: 1, noDestination: 1, endedGrants: 1, withdrawnDecisions: 1 };
const COUNTS = { mode: 'on', approvable: true, open: 4, ...DETAIL };

const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

function decisionView(id: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'decision',
    state,
    text: `e2e: ${id}`,
    closeWhen: null,
    promoteTo: 'issue:#1',
    quote: null,
    quoteAt: null,
    evidence: [],
    closeNote: null,
    owner: { repositoryId: REPO, branch: BRANCH, worktreeId: 'wt-e2e-4354', worktreeIncarnation: 'wi', instanceId: 'claude', cliToolId: 'claude', incarnation: 'ii', sessionGeneration: null },
    createdBy: 'agent',
    updatedBy: 'agent',
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    closedAt: null,
    closeReason: null,
    stale: false,
    frozen: false,
    ...extra,
  };
}

type Summary = { totals: typeof ZERO; unknown: { ambiguousBranches: number; unsettledRepositories: number }; rows: unknown[] };

async function stub(context: BrowserContext, summary: Summary): Promise<void> {
  await context.route(
    (url) => url.pathname === '/api/mem/decisions/summary',
    (route) => json(route, 200, { ok: true, windowMs: 86_400_000, ...summary })
  );
  await context.route(
    (url) => url.pathname === '/api/repositories' || url.pathname.startsWith(`/api/repositories/${REPO}`),
    (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/repositories') {
        return json(route, 200, { success: true, repositories: [{ id: REPO, name: 'e2e-4354', displayName: 'e2e-4354', path: '/e2e/4354', enabled: true, worktreeCount: 1 }] });
      }
      if (url.pathname.endsWith('/mem/decisions/branches')) {
        return json(route, 200, { ok: true, branches: [{ branch: BRANCH, mode: 'on', approvable: true, open: 4, recorded: 1 }] });
      }
      if (url.pathname.endsWith('/mem/decisions')) {
        return json(route, 200, {
          ok: true,
          mode: 'on',
          branch: BRANCH,
          counts: COUNTS,
          decisions: [{ item: decisionView('dec-open', 'open'), unreflected: false, operations: [] }],
          unresolved: [],
          worktrees: [{ id: 'wt-e2e-4354', path: '/e2e/4354', name: 'wt', branch: BRANCH }],
          recentlyEnded: [{ item: decisionView('dec-withdrawn', 'closed', { closedAt: '2026-12-01T01:00:00.000Z', closeReason: 'withdrawn' }), ended: 'withdrawn' }],
        });
      }
      return route.continue();
    }
  );
}

const ROW = { repositoryId: REPO, repositoryName: 'e2e-4354', branch: BRANCH, ...COUNTS };
const WAITING: Summary = { totals: DETAIL, unknown: { ambiguousBranches: 0, unsettledRepositories: 0 }, rows: [ROW] };

test.describe('PC 1280: the badge on the Repositories row', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('shows the sum, leads to the branch’s decision screen, and the screen’s lines are the same numbers', async ({ context, page }) => {
    await stub(context, WAITING);
    await page.goto('/sessions');
    const pill = page.getByTestId('sidebar-decision-waiting');
    // pending + recorded + grants + expired + ended + withdrawn (noDestination is not on the badge).
    await expect(pill).toHaveText('6');
    await pill.click();
    await expect(page).toHaveURL(new RegExp(`/repositories/${REPO}/mem/decisions\\?branch=${encodeURIComponent(BRANCH)}`));
    await expect(page.getByTestId('decision-counts')).toHaveAttribute('data-open', '4');
    await expect(page.getByTestId('decision-counts-grants')).toHaveAttribute('data-grants', '1');
    await expect(page.getByTestId('decision-counts-grants')).toHaveAttribute('data-expired-grants', '1');
    await expect(page.getByTestId('decision-counts-recent')).toHaveAttribute('data-withdrawn', '1');
    await expect(page.getByTestId('decision-fold-recent')).toBeVisible();
  });

  test('all 0: no badge', async ({ context, page }) => {
    await stub(context, { totals: ZERO, unknown: { ambiguousBranches: 0, unsettledRepositories: 0 }, rows: [] });
    await page.goto('/sessions');
    await expect(page.getByTestId('sidebar-nav-repositories')).toBeVisible();
    await expect(page.getByTestId('sidebar-decision-waiting')).toHaveCount(0);
  });

  test('an unknown: "?" with its reason, never 0', async ({ context, page }) => {
    const ambiguous = { ...ROW, mode: 'ambiguous', approvable: false, open: null, recorded: null, pending: null, grants: null, expiredGrants: null, noDestination: null, endedGrants: null, withdrawnDecisions: null };
    await stub(context, { totals: ZERO, unknown: { ambiguousBranches: 1, unsettledRepositories: 0 }, rows: [ambiguous] });
    await page.goto('/sessions');
    const pill = page.getByTestId('sidebar-decision-waiting');
    await expect(pill).toHaveText('?');
    await expect(pill).toHaveAttribute('title', /Unknown|確認できません/);
  });
});

test.describe('phone 390: the badge in the drawer, with its words', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the drawer shows the pill and the words under the Repositories row', async ({ context, page }) => {
    await stub(context, WAITING);
    await page.goto('/sessions');
    await page.getByTestId('global-mobile-nav').getByRole('button').first().click();
    await expect(page.getByTestId('sidebar-decision-waiting')).toHaveText('6');
    await expect(page.getByTestId('sidebar-decision-waiting-words')).toBeVisible();
  });
});
