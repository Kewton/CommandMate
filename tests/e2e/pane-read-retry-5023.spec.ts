/**
 * E2E: the line an opened terminal shows while its reads keep failing (Issue #5023).
 *
 * `/current-output` answers 500, from the moment the screen opens or after it has
 * been read. jsdom has no layout, so what is measured here is where the line
 * lands: on nothing (the connection badge, an open search bar, the composer's
 * target line, the header, the input), its words whole inside it, the terminal's
 * last row still in view, and the terminal back to its height once the screen is
 * read again.
 *
 * The last row is looked at on claude and codex panes only: opencode's pane is
 * `disableAutoFollow` (a full-screen TUI read from the top).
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
import { mockStartPreview } from './fixtures/start-preview-helpers';
import { getTerminalSplitsStorageKey } from '../../src/config/terminal-split-config';

const NOTICE = 'pane-read-retry-notice';
const BADGE = 'worktree-detail-reconnecting-banner';
const WORDS = /^(いまの画面を読み込めません。自動で試し直しています|Can't load the current screen\. Retrying automatically\.)$/;

interface Served {
  /** Whether `/current-output` answers 500. */
  outputFails: boolean;
  /** Whether the detail API fails, which raises the connection badge. */
  detailFails: boolean;
}

/** Registered after the fixture's catch-all, so these two paths are answered here. */
async function serve(
  page: Page,
  id: string,
  tools: readonly string[],
  outputFails: boolean,
): Promise<Served> {
  const served: Served = { outputFails, detailFails: false };
  await page.route(
    (url) => url.pathname === `/api/worktrees/${id}/current-output`,
    (route) => {
      if (!served.outputFails) return route.fallback();
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'e2e-5023' }),
      });
    },
  );
  const running = { isRunning: true, isWaitingForResponse: false, isProcessing: false };
  const byTool = Object.fromEntries(tools.map((tool) => [tool, running]));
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
        body: JSON.stringify(served.detailFails ? { error: 'e2e-5023' } : worktree),
      }),
  );
  await mockStartPreview(page);
  return served;
}

async function openDesktop(page: Page, outputFails: boolean): Promise<Served> {
  await seedDesktopOpencodeSplits(page, []);
  await page.addInitScript(
    ({ key, value }) => {
      localStorage.setItem('mcbd-sidebar-open', 'true');
      localStorage.setItem(key, value);
    },
    {
      key: getTerminalSplitsStorageKey(E2E_DESKTOP_OPENCODE_WORKTREE),
      value: JSON.stringify({
        splits: DESKTOP_SPLIT_TOOLS.map((tool) => ({ cliToolId: tool, instanceId: tool })),
        widths: DESKTOP_SPLIT_TOOLS.map(() => 1 / DESKTOP_SPLIT_TOOLS.length),
      }),
    },
  );
  await mockDesktopOpencodeApi(page);
  const served = await serve(page, E2E_DESKTOP_OPENCODE_WORKTREE, DESKTOP_SPLIT_TOOLS, outputFails);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/worktrees/${E2E_DESKTOP_OPENCODE_WORKTREE}`);
  await expect(page.locator('[data-testid^="terminal-split-pane-"]')).toHaveCount(
    DESKTOP_SPLIT_TOOLS.length,
    { timeout: 30_000 },
  );
  return served;
}

async function openPhone(page: Page, outputFails: boolean): Promise<Served> {
  // claude, not the fixture's opencode default: its pane is followed to the end.
  await seedOpencodeActiveInstance(page, E2E_OPENCODE_WORKTREE, 'claude');
  await mockOpencodeWorktreeApi(page, E2E_OPENCODE_WORKTREE, 'claude');
  const served = await serve(page, E2E_OPENCODE_WORKTREE, ['claude'], outputFails);
  const { width, height } = PHONE_VIEWPORTS[0];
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

/** No part of the words leaves the box or is cut. */
async function expectWholeWords(notice: Locator): Promise<void> {
  await expect(notice).toHaveText(WORDS);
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

async function heightOf(target: Locator): Promise<number> {
  return (await boxOf(target)).height;
}

/** The box once two reads in a row agree (late parts have arrived). */
async function settledHeight(target: Locator): Promise<number> {
  let last: string | null = null;
  await expect
    .poll(async () => {
      const previous = last;
      last = JSON.stringify(await boxOf(target));
      return last === previous;
    })
    .toBe(true);
  return heightOf(target);
}

/** The last row is on screen: the terminal is at its end and the row is inside it. */
async function expectLastRow(log: Locator, lastRow: string, label: string): Promise<void> {
  await expect
    .poll(() => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight), {
      message: label,
    })
    .toBeLessThanOrEqual(1);
  const row = await log.evaluate((el, text) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let found: { y: number; height: number } | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.lastIndexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      const r = range.getBoundingClientRect();
      found = { y: r.y, height: r.height };
    }
    return found;
  }, lastRow);
  const box = await boxOf(log);
  expect.soft(row, `${label}: last row`).not.toBeNull();
  if (!row) return;
  expect.soft(row.y, `${label}: last row below the top`).toBeGreaterThanOrEqual(box.y - 0.5);
  expect
    .soft(row.y + row.height, `${label}: last row above the bottom`)
    .toBeLessThanOrEqual(box.y + box.height + 0.5);
}

/** The measured boxes, on one line each. */
function measure(label: string, boxes: Record<string, unknown>): void {
  // eslint-disable-next-line no-console -- the measurement is the deliverable
  console.log(`MEASURE-5023 ${label} ${JSON.stringify(boxes)}`);
}

async function expectPcPlacement(page: Page, pane: Locator, index: number): Promise<void> {
  const notice = pane.getByTestId(NOTICE);
  await expectWholeWords(notice);
  await expectApart(notice, pane.locator('[role="search"]'), 'the search bar');
  await expectApart(notice, page.getByTestId(`split-composer-target-${index}`), 'the target line');
  await expectApart(notice, page.getByTestId(`split-composer-${index}`), 'the input');
  await expectApart(notice, page.getByTestId('desktop-header'), 'the header');
}

async function expectPhonePlacement(page: Page): Promise<void> {
  const notice = page.getByTestId(NOTICE);
  const region = page.getByTestId('mobile-terminal-region');
  await expectWholeWords(notice);
  await expectApart(notice, region.locator('[role="search"]'), 'the search bar');
  await expectApart(notice, page.getByTestId('mobile-composer-target'), 'the target line');
  await expectApart(notice, page.getByTestId('mobile-composer-wrapper'), 'the input');
  await expectApart(notice, page.getByTestId('mobile-header'), 'the header');
  await expectApart(notice, page.getByTestId('mobile-surface-mode-toggle'), 'the surface pill');
}

test.describe('Issue #5023: the screen that keeps failing to load', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'PC split layout');
  test.describe.configure({ timeout: 150_000 });

  test('PC, 3 splits at 1440px: 500 from the moment the screen opens', async ({ page }) => {
    const served = await openDesktop(page, true);
    const panes = DESKTOP_SPLIT_TOOLS.map((_, i) => page.getByTestId(`terminal-split-pane-${i}`));
    for (const [i, pane] of panes.entries()) {
      await expect(pane.getByTestId(`terminal-attach-skeleton-${i}`)).toBeVisible();
    }
    for (const pane of panes) {
      await pane.getByRole('log').focus();
      await page.keyboard.press('Control+f');
    }

    await expect(page.getByTestId(NOTICE)).toHaveCount(panes.length, { timeout: 45_000 });
    for (const [i, pane] of panes.entries()) {
      await expect(pane.getByTestId(`terminal-attach-skeleton-${i}`)).toHaveCount(0);
      await expect(pane.getByTestId('terminal-loading-placeholder')).toHaveCount(0);
      await expectPcPlacement(page, pane, i);
    }
    const marked: number[] = [];
    for (const pane of panes) marked.push(await settledHeight(pane.getByRole('log')));

    served.outputFails = false;
    await expect(page.getByTestId(NOTICE)).toHaveCount(0, { timeout: 45_000 });
    for (const [i, pane] of panes.entries()) {
      const log = pane.getByRole('log');
      await expect(log).toContainText('row 200', { timeout: 30_000 });
      await expect.poll(() => heightOf(log), { message: `split ${i}` }).toBeGreaterThan(marked[i]);
      if (DESKTOP_SPLIT_TOOLS[i] !== 'opencode') await expectLastRow(log, 'row 200', `split ${i}`);
      measure(`pc opening split ${i}`, { marked: marked[i], after: await heightOf(log) });
    }
  });

  test('PC, 3 splits at 1440px: 500 after the screen was read', async ({ page }) => {
    const served = await openDesktop(page, false);
    const panes = DESKTOP_SPLIT_TOOLS.map((_, i) => page.getByTestId(`terminal-split-pane-${i}`));
    const logs = panes.map((pane) => pane.getByRole('log'));
    for (const log of logs) await expect(log).toContainText('row 200', { timeout: 30_000 });
    for (const log of logs) {
      await log.focus();
      await page.keyboard.press('Control+f');
    }
    const before: number[] = [];
    for (const log of logs) before.push(await settledHeight(log));

    served.outputFails = true;
    served.detailFails = true;
    await expect(page.getByTestId(NOTICE)).toHaveCount(panes.length, { timeout: 45_000 });
    await expect(page.getByTestId(BADGE)).toBeVisible({ timeout: 45_000 });
    for (const [i, pane] of panes.entries()) {
      await expectPcPlacement(page, pane, i);
      await expectApart(pane.getByTestId(NOTICE), page.getByTestId(BADGE), 'the connection badge');
      if (DESKTOP_SPLIT_TOOLS[i] !== 'opencode') {
        await expectLastRow(logs[i], 'row 200', `split ${i} marked`);
      }
      measure(`pc read split ${i} marked`, {
        notice: await boxOf(pane.getByTestId(NOTICE)),
        heightBefore: before[i],
        height: await heightOf(logs[i]),
      });
    }

    served.outputFails = false;
    served.detailFails = false;
    await expect(page.getByTestId(NOTICE)).toHaveCount(0, { timeout: 45_000 });
    for (const [i, log] of logs.entries()) {
      await expect.poll(() => heightOf(log), { message: `split ${i}` }).toBe(before[i]);
      if (DESKTOP_SPLIT_TOOLS[i] !== 'opencode') {
        await expectLastRow(log, 'row 200', `split ${i} after`);
      }
    }
  });

  test('phone 390px: 500 from the moment the screen opens', async ({ page }) => {
    const served = await openPhone(page, true);
    const region = page.getByTestId('mobile-terminal-region');
    const log = region.getByRole('log');
    await expect(log).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('terminal-search-open')));

    const notice = page.getByTestId(NOTICE);
    await expect(notice).toBeVisible({ timeout: 45_000 });
    await expectPhonePlacement(page);
    const marked = await settledHeight(region);

    served.outputFails = false;
    await expect(notice).toHaveCount(0, { timeout: 45_000 });
    await expect(log).toContainText('row 120', { timeout: 30_000 });
    await expect.poll(() => heightOf(region)).toBeGreaterThan(marked);
    await expectLastRow(log, 'row 120', 'after');
    measure('phone opening', { marked, after: await heightOf(region) });
  });

  test('phone 390px: 500 after the screen was read', async ({ page }) => {
    const served = await openPhone(page, false);
    const region = page.getByTestId('mobile-terminal-region');
    const log = region.getByRole('log');
    await expect(log).toContainText('row 120', { timeout: 30_000 });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('terminal-search-open')));
    const before = await settledHeight(region);
    await expectLastRow(log, 'row 120', 'before');

    served.outputFails = true;
    served.detailFails = true;
    const notice = page.getByTestId(NOTICE);
    await expect(notice).toBeVisible({ timeout: 45_000 });
    await expect(page.getByTestId(BADGE)).toBeVisible({ timeout: 45_000 });
    await expectPhonePlacement(page);
    await expectApart(notice, page.getByTestId(BADGE), 'the connection badge');
    await expectApart(notice, region.getByRole('button', { name: /^Scroll to / }), 'the scroll button');
    await expectLastRow(log, 'row 120', 'marked');
    measure('phone read marked', {
      notice: await boxOf(notice),
      heightBefore: before,
      height: await heightOf(region),
    });

    served.outputFails = false;
    served.detailFails = false;
    await expect(notice).toHaveCount(0, { timeout: 45_000 });
    await expect.poll(() => heightOf(region)).toBe(before);
    await expectLastRow(log, 'row 120', 'after');
  });
});
