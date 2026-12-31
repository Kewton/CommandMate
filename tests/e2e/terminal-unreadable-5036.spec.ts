/**
 * E2E: the line an opened terminal shows while tmux does not answer (Issue #5036).
 *
 * `/current-output` is switched to the 503 part-way through. jsdom has no
 * layout, so what is measured here is where the line lands: on nothing (the
 * reconnecting badge, an open search bar, the composer's target line, the
 * header), its words whole inside it, the terminal's last row still in view, and
 * the terminal back to its height once the screen is read again.
 *
 * The last row is looked at on claude and codex panes only: opencode's pane is
 * `disableAutoFollow` (a full-screen TUI read from the top), so what is held
 * there is that nothing moves it.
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
import { getMobileSurfaceModeStorageKey } from '../../src/config/surface-mode-config';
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
  await mockStartPreview(page);
  return served;
}

/** One split is claude; three are the fixture's opencode, claude and codex. */
function splitTools(splitCount: number): readonly (typeof DESKTOP_SPLIT_TOOLS)[number][] {
  return splitCount === 1 ? ['claude'] : DESKTOP_SPLIT_TOOLS;
}

async function openDesktop(page: Page, splitCount: number): Promise<Served> {
  await seedDesktopOpencodeSplits(page, []);
  const tools = splitTools(splitCount);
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
  // claude, not the fixture's opencode default: its pane is followed to the end.
  await seedOpencodeActiveInstance(page, E2E_OPENCODE_WORKTREE, 'claude');
  await mockOpencodeWorktreeApi(page, E2E_OPENCODE_WORKTREE, 'claude');
  const served = await serve(page, E2E_OPENCODE_WORKTREE, ['claude']);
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

function scrollTopOf(log: Locator): Promise<number> {
  return log.evaluate((el) => el.scrollTop);
}

async function heightOf(target: Locator): Promise<number> {
  return (await boxOf(target)).height;
}

/** The box once two reads in a row agree (late parts have arrived). */
async function settledBox(target: Locator): Promise<Awaited<ReturnType<typeof boxOf>>> {
  // No read before the poll, so the two compared reads are an interval apart.
  let last: Awaited<ReturnType<typeof boxOf>> | null = null;
  await expect
    .poll(async () => {
      const previous = JSON.stringify(last);
      last = await boxOf(target);
      return JSON.stringify(last) === previous;
    })
    .toBe(true);
  return last!;
}

/** Where the words of the terminal's last row are drawn. */
function lastRowBox(log: Locator, lastRow: string) {
  return log.evaluate((el, row) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let found: { x: number; y: number; width: number; height: number } | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.lastIndexOf(row);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + row.length);
      const r = range.getBoundingClientRect();
      found = { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    return found;
  }, lastRow);
}

/** The last row is on screen: the terminal is at its end and the row is inside it. */
async function expectLastRow(log: Locator, lastRow: string, label: string): Promise<void> {
  await expect.poll(() => distanceFromTail(log), { message: label }).toBeLessThanOrEqual(1);
  const row = await lastRowBox(log, lastRow);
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
  console.log(`MEASURE-5036 ${label} ${JSON.stringify(boxes)}`);
}

/**
 * Counts `/current-output` answers of one status by the `instance` they asked
 * for, from now on.
 */
function countAnswers(page: Page, status: number): Map<string, number> {
  const counts = new Map<string, number>();
  page.on('response', (response) => {
    const url = new URL(response.url());
    const instance = url.searchParams.get('instance');
    if (!instance || !url.pathname.endsWith('/current-output') || response.status() !== status) return;
    counts.set(instance, (counts.get(instance) ?? 0) + 1);
  });
  return counts;
}

/**
 * Waits until every instance has had `times` answers, so the earlier ones have
 * been taken in: a count read right after the first answer is read before
 * anything could have been drawn.
 */
async function expectAnswers(
  counts: Map<string, number>,
  instances: readonly string[],
  times: number,
): Promise<void> {
  await expect
    .poll(() => Math.min(...instances.map((instance) => counts.get(instance) ?? 0)), {
      timeout: 60_000,
    })
    .toBeGreaterThanOrEqual(times);
}

/**
 * On the phone the screen around the tab asks with `instance=` too, so four
 * answers hold two of the pane's own.
 */
const PHONE_ANSWERS = 4;

test.describe('Issue #5036: the screen tmux did not answer for', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'PC split layout');
  test.describe.configure({ timeout: 150_000 });

  for (const splitCount of [1, 3]) {
    test(`PC, ${splitCount} split(s) at 1440px`, async ({ page }) => {
      const served = await openDesktop(page, splitCount);
      const tools = splitTools(splitCount);
      const panes = tools.map((_, i) => page.getByTestId(`terminal-split-pane-${i}`));
      const logs = panes.map((pane) => pane.getByRole('log'));
      // Every pane has its words before any box is read.
      for (const log of logs) await expect(log).toContainText('row 200', { timeout: 30_000 });
      for (const log of logs) {
        await log.focus();
        await page.keyboard.press('Control+f');
      }
      const before: number[] = [];
      const scrolledBefore: number[] = [];
      for (const [i, log] of logs.entries()) {
        before.push((await settledBox(log)).height);
        scrolledBefore.push(await scrollTopOf(log));
        if (tools[i] !== 'opencode') await expectLastRow(log, 'row 200', `${tools[i]} before`);
      }

      // (f) Another 503 says nothing about tmux.
      const refused = countAnswers(page, 503);
      served.output = 'other';
      await expectAnswers(refused, tools, 2);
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
        const log = logs[i];
        if (tools[i] === 'opencode') {
          await expect.poll(() => scrollTopOf(log), { message: 'opencode moved' }).toBe(scrolledBefore[i]);
        } else {
          await expectLastRow(log, 'row 200', `${tools[i]} marked`);
        }
        measure(`pc ${splitCount} ${tools[i]} marked`, {
          notice: await boxOf(notice),
          lastRow: await lastRowBox(log, 'row 200'),
          heightBefore: before[i],
          height: await heightOf(log),
        });
      }

      served.output = 'read';
      served.detailFails = false;
      await expect(page.getByTestId(NOTICE)).toHaveCount(0, { timeout: 45_000 });
      for (const [i, log] of logs.entries()) {
        await expect.poll(() => heightOf(log), { message: `split ${i}` }).toBe(before[i]);
        if (tools[i] === 'opencode') {
          await expect.poll(() => scrollTopOf(log), { message: 'opencode moved' }).toBe(scrolledBefore[i]);
        } else {
          await expectLastRow(log, 'row 200', `${tools[i]} after`);
        }
        measure(`pc ${splitCount} ${tools[i]} after`, {
          lastRow: await lastRowBox(log, 'row 200'),
          heightBefore: before[i],
          height: await heightOf(log),
        });
      }
    });
  }

  for (const { width, height, label } of PHONE_VIEWPORTS) {
    test(`phone ${label}`, async ({ page }) => {
      const served = await openPhone(page, width, height);
      const region = page.getByTestId('mobile-terminal-region');
      const log = region.getByRole('log');
      await expect(log).toContainText('row 120', { timeout: 30_000 });
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('terminal-search-open')));
      const before = (await settledBox(region)).height;
      await expectLastRow(log, 'row 120', 'before');

      const refused = countAnswers(page, 503);
      served.output = 'other';
      await expectAnswers(refused, ['claude'], PHONE_ANSWERS);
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
      await expectLastRow(log, 'row 120', 'marked');
      measure(`phone ${label} marked`, {
        notice: await boxOf(notice),
        lastRow: await lastRowBox(log, 'row 120'),
        heightBefore: before,
        height: await heightOf(region),
      });

      served.output = 'read';
      served.detailFails = false;
      await expect(notice).toHaveCount(0, { timeout: 45_000 });
      await expect.poll(() => heightOf(region)).toBe(before);
      await expectLastRow(log, 'row 120', 'after');
      measure(`phone ${label} after`, {
        lastRow: await lastRowBox(log, 'row 120'),
        heightBefore: before,
        height: await heightOf(region),
      });
    });
  }

  test('phone 360x640, the chat surface', async ({ page }) => {
    const { width, height } = PHONE_VIEWPORTS[1];
    await page.addInitScript(
      (key) => localStorage.setItem(key, 'chat'),
      getMobileSurfaceModeStorageKey(E2E_OPENCODE_WORKTREE),
    );
    const read = countAnswers(page, 200);
    const served = await openPhone(page, width, height);
    await expect(page.getByTestId('mobile-chat-surface')).toBeVisible();
    // The pane has read its screen, so the line has a time.
    await expectAnswers(read, ['claude'], PHONE_ANSWERS);

    served.output = 'unreadable';
    const notice = page.getByTestId(NOTICE);
    await expect(notice).toBeVisible({ timeout: 45_000 });
    await expectWholeWords(notice);
    await expectApart(notice, page.getByTestId('mobile-composer-wrapper'), 'the composer');
    await expectApart(notice, page.getByTestId('mobile-composer-target'), 'the target line');
    measure('phone 360x640 chat marked', {
      notice: await boxOf(notice),
      composer: await boxOf(page.getByTestId('mobile-composer-wrapper')),
      target: await boxOf(page.getByTestId('mobile-composer-target')),
    });
  });
});
