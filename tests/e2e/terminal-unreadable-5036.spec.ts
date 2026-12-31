/**
 * E2E: the line an opened terminal shows while tmux does not answer (Issue #5036).
 *
 * `/current-output` is switched to the 503 part-way through. jsdom has no
 * layout, so what is measured here is where the line lands: on nothing (the
 * reconnecting badge, an open search bar, the composer's target line, the
 * header), its words whole inside it, the terminal's last row still in view, and
 * the terminal back to its height once the screen is read again.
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
  PHONE_VIEWPORTS,
  mockOpencodeWorktreeApi,
  seedOpencodeActiveInstance,
} from './fixtures/opencode-mobile-helpers';
import { getTerminalSplitsStorageKey } from '../../src/config/terminal-split-config';

const NOTICE = 'terminal-unreadable-notice';
const BADGE = 'worktree-detail-reconnecting-banner';
const TIME = /\d{2}:\d{2}:\d{2}/;

interface Served {
  /** What `/current-output` answers next. */
  output: 'read' | 'unreadable' | 'other';
  /** Whether the detail API fails, which raises the reconnecting badge. */
  detailFails: boolean;
}

/** Registered after the fixture's catch-all, so these two paths are answered here. */
async function serve(page: Page, id: string, tools: readonly string[]): Promise<Served> {
  const served: Served = { output: 'read', detailFails: false };
  await page.route(
    (url) => url.pathname === `/api/worktrees/${id}/current-output`,
    (route) => {
      if (served.output === 'read') return route.fallback();
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'e2e-5036',
          code: served.output === 'unreadable' ? 'session_state_unreadable' : 'e2e_other',
        }),
      });
    },
  );
  // A held status, so the header draws its "last confirmed" time (#5027).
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
        status: served.detailFails ? 500 : 200,
        contentType: 'application/json',
        body: JSON.stringify(served.detailFails ? { error: 'e2e-5036' } : worktree),
      }),
  );
  return served;
}

async function openDesktop(page: Page, splitCount: number): Promise<Served> {
  await seedDesktopOpencodeSplits(page, []);
  const tools = DESKTOP_SPLIT_TOOLS.slice(0, splitCount);
  await page.addInitScript(
    ({ key, value }) => {
      localStorage.setItem('mcbd-sidebar-open', 'true');
      localStorage.setItem(key, value);
    },
    {
      key: getTerminalSplitsStorageKey(E2E_DESKTOP_OPENCODE_WORKTREE),
      value: JSON.stringify({
        splits: tools.map((tool) => ({ cliToolId: tool, instanceId: tool })),
        widths: tools.map(() => 1 / tools.length),
      }),
    },
  );
  await mockDesktopOpencodeApi(page);
  const served = await serve(page, E2E_DESKTOP_OPENCODE_WORKTREE, DESKTOP_SPLIT_TOOLS);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/worktrees/${E2E_DESKTOP_OPENCODE_WORKTREE}`);
  await expect(page.locator('[data-testid^="terminal-split-pane-"]')).toHaveCount(splitCount, {
    timeout: 30_000,
  });
  return served;
}

async function openPhone(page: Page, width: number, height: number): Promise<Served> {
  await seedOpencodeActiveInstance(page);
  await mockOpencodeWorktreeApi(page);
  const served = await serve(page, E2E_OPENCODE_WORKTREE, ['opencode']);
  await page.setViewportSize({ width, height });
  await page.goto(`/worktrees/${E2E_OPENCODE_WORKTREE}?pane=terminal`);
  await expect(page.getByTestId('mobile-terminal-region')).toBeVisible({ timeout: 30_000 });
  return served;
}

async function boxOf(target: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  await expect(target).toBeVisible();
  return (await target.boundingBox())!;
}

async function expectApart(notice: Locator, other: Locator, label: string): Promise<void> {
  const a = await boxOf(notice);
  const b = await boxOf(other);
  const overlap =
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  expect.soft(overlap, `notice on ${label}`).toBe(false);
}

/** The time is there, and no part of the words leaves the box or is cut. */
async function expectWholeWords(notice: Locator): Promise<void> {
  await expect(notice).toHaveText(TIME);
  const report = await notice.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const outside = Array.from(range.getClientRects()).filter(
      (r) =>
        r.left < box.left - 0.5 ||
        r.right > box.right + 0.5 ||
        r.top < box.top - 0.5 ||
        r.bottom > box.bottom + 0.5,
    ).length;
    return {
      outside,
      fits: el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight,
      inWindow: box.left >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight,
    };
  });
  expect.soft(report).toEqual({ outside: 0, fits: true, inWindow: true });
}

/** How far the terminal is from its last row, in px. */
function distanceFromTail(log: Locator): Promise<number> {
  return log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

async function heightOf(target: Locator): Promise<number> {
  return (await boxOf(target)).height;
}

test.describe('Issue #5036: the screen tmux did not answer for', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'PC split layout');
  test.describe.configure({ timeout: 150_000 });

  for (const splitCount of [1, 3]) {
    test(`PC, ${splitCount} split(s) at 1440px`, async ({ page }) => {
      const served = await openDesktop(page, splitCount);
      const panes = Array.from({ length: splitCount }, (_, i) =>
        page.getByTestId(`terminal-split-pane-${i}`),
      );
      const before: number[] = [];
      for (const pane of panes) {
        const log = pane.getByRole('log');
        await expect(log).toContainText('row 200', { timeout: 30_000 });
        await expect.poll(() => distanceFromTail(log)).toBeLessThanOrEqual(1);
        before.push(await heightOf(log));
        await log.focus();
        await page.keyboard.press('Control+f');
      }

      // (f) Another 503 says nothing about tmux.
      served.output = 'other';
      await page.waitForResponse((r) => r.url().includes('/current-output') && r.status() === 503);
      await expect(page.getByTestId(NOTICE)).toHaveCount(0);

      served.output = 'unreadable';
      served.detailFails = true;
      await expect(page.getByTestId(NOTICE)).toHaveCount(splitCount, { timeout: 45_000 });
      await expect(page.getByTestId(BADGE)).toBeVisible({ timeout: 45_000 });
      for (const [i, pane] of panes.entries()) {
        const notice = pane.getByTestId(NOTICE);
        await expectWholeWords(notice);
        await expectApart(notice, page.getByTestId(BADGE), 'the reconnecting badge');
        await expectApart(notice, pane.locator('[role="search"]'), 'the search bar');
        await expectApart(notice, page.getByTestId(`split-composer-target-${i}`), 'the target line');
        await expectApart(notice, page.getByTestId('desktop-header'), 'the header');
        const log = pane.getByRole('log');
        await expect.poll(() => distanceFromTail(log), { message: `split ${i}` }).toBeLessThanOrEqual(1);
      }

      served.output = 'read';
      served.detailFails = false;
      await expect(page.getByTestId(NOTICE)).toHaveCount(0, { timeout: 45_000 });
      for (const [i, pane] of panes.entries()) {
        const log = pane.getByRole('log');
        await expect.poll(() => heightOf(log), { message: `split ${i}` }).toBe(before[i]);
        await expect.poll(() => distanceFromTail(log)).toBeLessThanOrEqual(1);
      }
    });
  }

  for (const { width, height, label } of PHONE_VIEWPORTS) {
    test(`phone ${label}`, async ({ page }) => {
      const served = await openPhone(page, width, height);
      const region = page.getByTestId('mobile-terminal-region');
      const log = region.getByRole('log');
      await expect(log).toContainText('row 120', { timeout: 30_000 });
      await expect.poll(() => distanceFromTail(log)).toBeLessThanOrEqual(1);
      const before = await heightOf(region);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('terminal-search-open')));

      served.output = 'other';
      await page.waitForResponse((r) => r.url().includes('/current-output') && r.status() === 503);
      await expect(page.getByTestId(NOTICE)).toHaveCount(0);

      served.output = 'unreadable';
      served.detailFails = true;
      const notice = page.getByTestId(NOTICE);
      await expect(notice).toBeVisible({ timeout: 45_000 });
      await expect(page.getByTestId(BADGE)).toBeVisible({ timeout: 45_000 });
      await expectWholeWords(notice);
      await expectApart(notice, page.getByTestId(BADGE), 'the reconnecting badge');
      await expectApart(notice, region.locator('[role="search"]'), 'the search bar');
      await expectApart(notice, page.getByTestId('mobile-composer-target'), 'the target line');
      await expectApart(notice, page.getByTestId('mobile-header'), 'the header');
      await expectApart(notice, page.getByTestId('mobile-surface-mode-toggle'), 'the surface pill');
      await expectApart(notice, region.getByRole('button', { name: /^Scroll to / }), 'the scroll button');
      await expect.poll(() => distanceFromTail(log)).toBeLessThanOrEqual(1);

      served.output = 'read';
      served.detailFails = false;
      await expect(notice).toHaveCount(0, { timeout: 45_000 });
      await expect.poll(() => heightOf(region)).toBe(before);
      await expect.poll(() => distanceFromTail(log)).toBeLessThanOrEqual(1);
    });
  }
});
