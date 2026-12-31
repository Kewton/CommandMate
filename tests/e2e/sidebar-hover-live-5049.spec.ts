/**
 * E2E: the unread dot of a clicked sidebar row goes away while the pointer
 * stays on it (Issue #5049, acceptance 9).
 *
 * What this proves that the component tests cannot: a real pointer resting on
 * the row after the click, the real `PATCH …/viewed`, and the real poll that
 * brings the next list.
 *
 * PC-only surface → self-skip outside chromium, mirroring the split specs.
 */

import { test, expect, type Page } from '@playwright/test';
import { E2E_WORKTREE_A, E2E_WORKTREE_B, setupSplitTest } from './fixtures/terminal-split-helpers';

const ANSWERED_AT = '2026-10-02T00:00:00.000Z';

/**
 * `GET /api/worktrees` and `PATCH …/viewed` for this spec: B is unread until it
 * is viewed. B's session is running, so the list is polled at the active rate.
 * Registered AFTER `setupSplitTest`, so these win; the rest falls back to it.
 */
async function mockUnreadList(page: Page): Promise<{ viewedAt: () => string | null }> {
  let viewedAt: string | null = null;
  const row = (id: string, extra: Record<string, unknown>) => ({
    id,
    name: `E2E ${id}`,
    path: `/tmp/${id}`,
    repositoryPath: '/tmp/e2e-repo',
    repositoryName: 'e2e-repo',
    repositoryDisplayName: 'E2E Repo',
    selectedAgents: ['claude'],
    cliToolId: 'claude',
    status: 'ready',
    ...extra,
  });

  await page.route(
    (url) => url.pathname === '/api/worktrees' || url.pathname === `/api/worktrees/${E2E_WORKTREE_B}/viewed`,
    async (route) => {
      const { pathname } = new URL(route.request().url());
      const json = (body: unknown) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      if (pathname.endsWith('/viewed')) {
        viewedAt = new Date().toISOString();
        return json({ success: true });
      }
      return json({
        worktrees: [
          row(E2E_WORKTREE_A, { updatedAt: '2026-10-03T00:00:00.000Z' }),
          row(E2E_WORKTREE_B, {
            // Once viewed, B is the newest: unless the order is held, it moves up.
            updatedAt: viewedAt === null ? '2026-10-01T00:00:00.000Z' : '2026-10-04T00:00:00.000Z',
            isSessionRunning: true,
            isWaitingForResponse: false,
            isProcessing: false,
            lastAssistantMessageAt: ANSWERED_AT,
            ...(viewedAt !== null && { lastViewedAt: viewedAt }),
          }),
        ],
        repositories: [],
      });
    },
  );
  return { viewedAt: () => viewedAt };
}

test.describe('sidebar rows under a resting pointer (Issue #5049)', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'PC sidebar only');
  test.use({ viewport: { width: 1440, height: 900 } });

  test('9: the unread dot goes away with the first list after `viewed`', async ({ page }) => {
    test.setTimeout(240_000);
    await setupSplitTest(page);
    const list = await mockUnreadList(page);
    await page.goto(`/worktrees/${E2E_WORKTREE_A}`);

    const rows = page.getByTestId('branch-list').getByTestId('branch-list-item');
    const orderAB = [new RegExp(E2E_WORKTREE_A), new RegExp(E2E_WORKTREE_B)];
    const rowB = rows
      .filter({ hasText: `E2E ${E2E_WORKTREE_B}` });
    await expect(rowB.getByTestId('unread-indicator')).toBeVisible({ timeout: 60_000 });

    await expect(rows).toHaveText(orderAB);

    // The first list REQUESTED after `viewed` — one already in flight is older.
    const listAfterViewed = page.waitForRequest(
      (request) => new URL(request.url()).pathname === '/api/worktrees' && list.viewedAt() !== null,
      // The idle rate with a live WebSocket is 60s.
      { timeout: 70_000 },
    );
    // Click, and do not move the pointer again.
    await rowB.click();
    await (await listAfterViewed).response();

    await expect(rowB.getByTestId('unread-indicator')).toHaveCount(0, { timeout: 2_000 });
    // The order follows one render behind the dot. By the next list that render
    // is over, so an order that was not held shows here.
    await page.waitForResponse((response) => new URL(response.url()).pathname === '/api/worktrees', {
      timeout: 70_000,
    });
    await expect(rows).toHaveText(orderAB);
    // The pointer is still on the row: the dot did not go because the freeze ended.
    await expect(page.locator('[data-testid="branch-list"]:hover')).toHaveCount(1);
  });
});
