/**
 * E2E: the "Reconnecting" badge does not sit on the header (Issue #5040).
 *
 * The badge floated at the top centre of the viewport, over the header row that
 * carries the "last confirmed at" time (#5027). It still floats — a row in the
 * flow would move the terminal every time the signal dips (#2498) — but below
 * the header. The detail API is made to fail to raise it.
 */

import { test, expect, type Locator, type Page } from '@playwright/test';
import {
  DESKTOP_SPLIT_TOOLS,
  E2E_DESKTOP_OPENCODE_WORKTREE,
  mockDesktopOpencodeApi,
  seedDesktopOpencodeSplits,
} from './fixtures/opencode-desktop-helpers';
import {
  E2E_OPENCODE_WORKTREE,
  mockOpencodeWorktreeApi,
  seedOpencodeActiveInstance,
} from './fixtures/opencode-mobile-helpers';

const BADGE = 'worktree-detail-reconnecting-banner';
const TIME = /\d{2}:\d{2}:\d{2}/;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Serves the detail with a held status, until `failing.now` turns it into a 500.
 * Registered after the fixture's catch-all, so it wins for this one path.
 */
async function serveDetail(
  page: Page,
  id: string,
  tools: readonly string[],
): Promise<{ now: boolean }> {
  const failing = { now: false };
  const held = {
    isRunning: true,
    isWaitingForResponse: false,
    isProcessing: false,
    heldSince: Date.now() - 60_000,
  };
  const byTool = Object.fromEntries(tools.map((tool) => [tool, held]));
  const worktree = {
    id,
    name: `E2E ${id}`,
    path: `/tmp/${id}`,
    repositoryPath: `/tmp/${id}-repo`,
    repositoryName: 'e2e-repo',
    selectedAgents: [...tools],
    agentInstances: tools.map((tool, order) => ({ id: tool, cliTool: tool, alias: tool, order })),
    cliToolId: tools[0],
    status: 'ready',
    sessionStatusByCli: byTool,
    sessionStatusByInstance: byTool,
    gitStatus: {
      currentBranch: 'main',
      initialBranch: 'main',
      isBranchMismatch: false,
      commitHash: 'e2e0000',
      isDirty: false,
    },
  };
  await page.route(
    (url) => url.pathname === `/api/worktrees/${id}`,
    (route) =>
      route.fulfill({
        status: failing.now ? 500 : 200,
        contentType: 'application/json',
        body: JSON.stringify(failing.now ? { error: 'e2e-5040' } : worktree),
      }),
  );
  return failing;
}

async function boxOf(target: Locator): Promise<Box> {
  await expect(target).toBeVisible();
  return (await target.boundingBox())!;
}

function intersects(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  );
}

/** Whether the element is what a pointer at its own centre reaches. */
function isOnTop(target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return Boolean(hit && (hit === el || el.contains(hit)));
  });
}

async function openDesktop(page: Page, width: number): Promise<{ now: boolean }> {
  await seedDesktopOpencodeSplits(page, []);
  await page.addInitScript(() => localStorage.setItem('mcbd-sidebar-open', 'true'));
  await mockDesktopOpencodeApi(page);
  const failing = await serveDetail(page, E2E_DESKTOP_OPENCODE_WORKTREE, DESKTOP_SPLIT_TOOLS);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/worktrees/${E2E_DESKTOP_OPENCODE_WORKTREE}`);
  await expect(page.getByTestId('terminal-split-container')).toBeVisible({ timeout: 30_000 });
  return failing;
}

async function openPhone(page: Page): Promise<{ now: boolean }> {
  await seedOpencodeActiveInstance(page);
  await mockOpencodeWorktreeApi(page);
  const failing = await serveDetail(page, E2E_OPENCODE_WORKTREE, ['opencode']);
  await page.setViewportSize({ width: 390, height: 730 });
  await page.goto(`/worktrees/${E2E_OPENCODE_WORKTREE}?pane=terminal`);
  await expect(page.getByTestId('mobile-terminal-region')).toBeVisible({ timeout: 30_000 });
  return failing;
}

interface Scene {
  header: Locator;
  /** The time, or the part whose description carries it. */
  timeTarget: Locator;
  body: Locator;
  /** The last row of the mocked terminal output. */
  lastRow: string;
}

/** The box once two reads in a row agree (late parts have arrived). */
async function settledBox(target: Locator): Promise<Box> {
  // No read before the poll, so the two compared reads are an interval apart.
  let last: Box | null = null;
  await expect
    .poll(async () => {
      const previous = JSON.stringify(last);
      last = await boxOf(target);
      return JSON.stringify(last) === previous;
    })
    .toBe(true);
  return last!;
}

/** Raise the badge, then lower it, holding the header clear and the body still. */
async function checkBadge(
  page: Page,
  failing: { now: boolean },
  scene: Scene,
  label: string,
): Promise<void> {
  await expect(scene.body).toContainText(scene.lastRow);
  await expect(scene.timeTarget).toBeVisible();
  const before = await settledBox(scene.body);

  failing.now = true;
  const badge = page.getByTestId(BADGE);
  await expect(badge).toBeVisible({ timeout: 45_000 });
  const badgeBox = await boxOf(badge);
  const headerBox = await boxOf(scene.header);
  const during = await boxOf(scene.body);
  // eslint-disable-next-line no-console -- the measurement is the deliverable
  console.log(`MEASURE-5040 ${label} ${JSON.stringify({ badgeBox, headerBox, before, during })}`);
  expect.soft(intersects(badgeBox, headerBox), `${label}: badge on the header`).toBe(false);
  expect.soft(await isOnTop(scene.timeTarget), `${label}: time reachable`).toBe(true);
  expect.soft(during, `${label}: body with the badge`).toEqual(before);

  failing.now = false;
  await expect(badge).toHaveCount(0, { timeout: 45_000 });
  expect.soft(await boxOf(scene.body), `${label}: body after the badge`).toEqual(before);
}

test.describe('Issue #5040: the reconnecting badge', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'PC split layout');
  test.describe.configure({ timeout: 150_000 });

  for (const width of [1440, 1000]) {
    test(`stays off the header at ${width}px`, async ({ page }) => {
      const failing = await openDesktop(page, width);
      const header = page.getByTestId('desktop-header');
      const pill = header.locator('[data-session-current]');
      await expect(pill).toHaveAttribute('title', TIME);
      // 1440px draws the time; narrower, only the pill's description has it.
      const timeTarget = width === 1440 ? pill.getByText(TIME).last() : pill;
      await checkBadge(
        page,
        failing,
        {
          header,
          timeTarget,
          body: page.getByTestId('terminal-split-container'),
          lastRow: 'row 200',
        },
        `${width}px`,
      );
    });
  }

  test('stays off the header at 390px', async ({ page }) => {
    const failing = await openPhone(page);
    const header = page.getByTestId('mobile-header');
    await checkBadge(
      page,
      failing,
      {
        header,
        timeTarget: header.getByText(TIME),
        body: page.locator('main').last(),
        lastRow: 'row 120',
      },
      '390px',
    );
  });

  test('covers no split title bar and no open search bar in 3 splits', async ({ page }) => {
    const failing = await openDesktop(page, 1440);
    const obstacles: Locator[] = [];
    for (let i = 0; i < 3; i++) {
      const pane = page.getByTestId(`terminal-split-pane-${i}`);
      await pane.getByRole('log').focus();
      await page.keyboard.press('Control+f');
      obstacles.push(page.getByTestId(`split-header-${i}`), pane.locator('[role="search"]'));
    }
    failing.now = true;
    const badge = page.getByTestId(BADGE);
    await expect(badge).toBeVisible({ timeout: 45_000 });
    const badgeBox = await boxOf(badge);
    for (const [i, obstacle] of obstacles.entries()) {
      expect.soft(intersects(badgeBox, await boxOf(obstacle)), `obstacle ${i}`).toBe(false);
    }
  });

  test('covers neither the surface pill nor the search bar on the phone', async ({ page }) => {
    const failing = await openPhone(page);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('terminal-search-open')));
    failing.now = true;
    const badge = page.getByTestId(BADGE);
    await expect(badge).toBeVisible({ timeout: 45_000 });
    const badgeBox = await boxOf(badge);
    for (const obstacle of [
      page.getByTestId('mobile-surface-mode-toggle'),
      page.locator('[data-testid="mobile-terminal-region"] [role="search"]'),
    ]) {
      expect.soft(intersects(badgeBox, await boxOf(obstacle))).toBe(false);
    }
  });
});
