/**
 * E2E: the search bar stays inside a narrow frame (Issue #4942).
 *
 * The bar is pinned to the frame's right edge. With no maximum width and an
 * input that did not shrink, a 3-split pane at 1440px (~302px in the report)
 * hid the left of the input outside the pane. Here the Files pane is pinned
 * beside the three splits, which makes them ~328px. jsdom has no layout, so the
 * boxes are measured here: the terminal bar in each split, the chat
 * transcript's bar and the History column's bar. One wide split and the 390px
 * phone are the controls: the bar's position and the input's width do not
 * change there.
 *
 * Out of scope (#4942): a frame narrower than ~230px cannot hold the count and
 * the three buttons, so the 3-split History column is not covered.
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
import { getTerminalSplitsStorageKey } from '../../src/config/terminal-split-config';

const PARTS = ['input', 'count', 'prev', 'next', 'close'] as const;
/** What the bar needs without shrinking; a frame below this is "narrow". */
const UNSHRUNK_BAR_PX = 354;
const MIN_INPUT_PX = 80;
const OPEN_SEARCH_LABEL = /^(Open search|検索を開く)$/;
/** Mirrors of `getActivityBarStorageKey` / `ACTIVITY_PANE_PINNED_STORAGE_KEY`. */
const ACTIVITY_KEY = `commandmate.worktree.activeActivity-${E2E_DESKTOP_OPENCODE_WORKTREE}`;
const ACTIVITY_PINNED_KEY = 'commandmate.worktree.activityPanePinned';

interface BarReport {
  frameWidth: number;
  /** Parts whose box leaves the frame, or that are not on top at their centre. */
  clipped: string[];
  inputWidth: number;
  countWidth: number;
  buttonWidths: number[];
  /** The bar's wrapper, relative to the frame. */
  rightGap: number;
  topGap: number;
}

async function measureBar(frame: Locator, label: string): Promise<BarReport> {
  const bar = frame.locator('[role="search"]');
  await expect(bar).toHaveCount(1);
  const report = await frame.evaluate((frameEl, names) => {
    const barEl = frameEl.querySelector('[role="search"]');
    if (!barEl) throw new Error('no search bar in the frame');
    const parts = [
      barEl.querySelector('input'),
      barEl.querySelector('[role="status"]'),
      ...Array.from(barEl.querySelectorAll('button')),
    ];
    const frameRect = frameEl.getBoundingClientRect();
    const clipped = names.filter((_, i) => {
      const el = parts[i];
      if (!el) return true;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return (
        r.left < frameRect.left - 0.5 ||
        r.right > frameRect.right + 0.5 ||
        !(hit && (hit === el || el.contains(hit)))
      );
    });
    const widthOf = (el: Element | null) => el?.getBoundingClientRect().width ?? 0;
    const wrapper = barEl.parentElement!.getBoundingClientRect();
    return {
      frameWidth: frameRect.width,
      clipped: parts.length === names.length ? clipped : [`parts=${parts.length}`],
      inputWidth: widthOf(parts[0]),
      countWidth: widthOf(parts[1]),
      buttonWidths: parts.slice(2).map(widthOf),
      rightGap: frameRect.right - wrapper.right,
      topGap: wrapper.top - frameRect.top,
    };
  }, [...PARTS]);
  // eslint-disable-next-line no-console -- the measurement is the deliverable
  console.log(`MEASURE-4942 ${label} ${JSON.stringify(report)}`);
  return report;
}

/** Everything inside is within the frame and nothing was squeezed but the input. */
function expectWhole(report: BarReport, label: string): void {
  expect.soft(report.clipped, `${label}: clipped`).toEqual([]);
  expect.soft(report.countWidth, `${label}: count`).toBeGreaterThanOrEqual(47.5);
  for (const width of report.buttonWidths) {
    expect.soft(width, `${label}: button`).toBeGreaterThanOrEqual(35.5);
  }
}

/**
 * `filesPinned` opens the Files pane beside the body, at its default width
 * (18%). Without it the three splits are ~400px at 1440px and the bar fits;
 * with it they are ~328px. Unpinned it would only lie over the body.
 */
async function openDesktop(
  page: Page,
  splitCount: number,
  { surface, filesPinned = false }: { surface?: 'chat'; filesPinned?: boolean } = {},
): Promise<void> {
  await seedDesktopOpencodeSplits(page, []);
  await page.addInitScript(
    ({ splitsKey, tools, id, surfaceMode }) => {
      localStorage.setItem('mcbd-sidebar-open', 'true');
      localStorage.setItem(
        splitsKey,
        JSON.stringify({
          splits: tools.map((tool) => ({ cliToolId: tool, instanceId: tool })),
          widths: tools.map(() => 1 / tools.length),
        }),
      );
      tools.forEach((_, i) => {
        const key = `commandmate.worktree.surfaceMode-${id}-split-${i}`;
        if (surfaceMode) localStorage.setItem(key, surfaceMode);
      });
    },
    {
      splitsKey: getTerminalSplitsStorageKey(E2E_DESKTOP_OPENCODE_WORKTREE),
      tools: DESKTOP_SPLIT_TOOLS.slice(0, splitCount),
      id: E2E_DESKTOP_OPENCODE_WORKTREE,
      surfaceMode: surface ?? '',
    },
  );
  if (filesPinned) {
    await page.addInitScript(
      ({ activityKey, pinnedKey }) => {
        localStorage.setItem(activityKey, 'files');
        localStorage.setItem(pinnedKey, 'true');
      },
      { activityKey: ACTIVITY_KEY, pinnedKey: ACTIVITY_PINNED_KEY },
    );
  }
  await mockDesktopOpencodeApi(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/worktrees/${E2E_DESKTOP_OPENCODE_WORKTREE}`);
  await expect(page.locator('[data-testid^="terminal-split-pane-"]')).toHaveCount(splitCount, {
    timeout: 30_000,
  });
  if (filesPinned) {
    await expect(page.getByTestId('activity-pane-slot')).toHaveAttribute('data-pinned', 'true');
  }
}

function pane(page: Page, index: number): Locator {
  return page.getByTestId(`terminal-split-pane-${index}`);
}

async function openTerminalSearch(frame: Locator): Promise<void> {
  await frame.getByRole('log').focus();
  await frame.page().keyboard.press('Control+f');
  await expect(frame.locator('[role="search"] input')).toBeFocused();
}

/** Where the terminal is and how far anything around it has scrolled. */
function screenPosition(frame: Locator): Promise<string> {
  return frame.evaluate((el) => {
    const log = el.querySelector('[role="log"]')!;
    const scrolled: string[] = [];
    for (let node: Element | null = log; node; node = node.parentElement) {
      if (node.scrollTop || node.scrollLeft) {
        scrolled.push(`${node.tagName}:${node.scrollTop},${node.scrollLeft}`);
      }
    }
    const r = log.getBoundingClientRect();
    return JSON.stringify([r.x, r.y, r.width, r.height, scrolled]);
  });
}

/** `screenPosition` once two reads in a row agree (late parts have arrived). */
async function settledPosition(frame: Locator): Promise<string> {
  // No read before the poll, so the two compared reads are an interval apart.
  let last: string | null = null;
  await expect
    .poll(async () => {
      const previous = last;
      last = await screenPosition(frame);
      return last === previous;
    })
    .toBe(true);
  return last!;
}

test.describe('Issue #4942: the search bar in a narrow frame', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'PC split layout');
  // The dev server compiles the page on first use.
  test.describe.configure({ timeout: 90_000 });

  test('terminal: every part is inside each of the three splits', async ({ page }) => {
    await openDesktop(page, 3, { filesPinned: true });
    for (let i = 0; i < 3; i++) {
      const frame = pane(page, i);
      await expect(frame.getByRole('log')).toContainText('row 200');
      await frame.getByRole('log').focus();
      const before = await settledPosition(frame);
      await openTerminalSearch(frame);
      await frame.locator('[role="search"] button').last().click();
      await expect(frame.locator('[role="search"]')).toHaveCount(0);
      await expect.poll(() => screenPosition(frame), { message: `split ${i}` }).toBe(before);

      await openTerminalSearch(frame);
      const input = frame.locator('[role="search"] input');
      await input.fill('row 1');
      // Counted after a debounce. Of rows 1-200: row 1, 10-19 and 100-199.
      await expect(frame.locator('[role="search"] [role="status"]')).toHaveText('1/111');
      const report = await measureBar(frame, `terminal split ${i}`);
      expect(report.frameWidth, 'the split is narrow').toBeLessThan(UNSHRUNK_BAR_PX);
      expectWhole(report, `split ${i}`);
      expect.soft(report.inputWidth, `split ${i}: input`).toBeGreaterThanOrEqual(MIN_INPUT_PX);
      // The typed text is not cut off.
      expect
        .soft(await input.evaluate((el) => el.scrollWidth <= el.clientWidth), `split ${i}: text`)
        .toBe(true);
    }
  });

  test('terminal: what is outside the bar can still be clicked and selected', async ({ page }) => {
    await openDesktop(page, 3, { filesPinned: true });
    const frame = pane(page, 2);
    await expect(frame.getByRole('log')).toContainText('row 200');
    expect((await frame.boundingBox())!.width, 'the split is narrow').toBeLessThan(UNSHRUNK_BAR_PX);
    await openTerminalSearch(frame);
    const bar = (await frame.locator('[role="search"]').boundingBox())!;
    const log = (await frame.getByRole('log').boundingBox())!;

    const besideBar = await page.evaluate(
      ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('[role="log"]')),
      { x: log.x + 2, y: bar.y + bar.height + 2 },
    );
    expect(besideBar).toBe(true);

    await page.mouse.dblclick(log.x + 16, bar.y + bar.height + 40);
    expect(await page.evaluate(() => window.getSelection()?.toString().trim())).not.toBe('');
  });

  test('terminal: one wide split keeps the position and the input width', async ({ page }) => {
    await openDesktop(page, 1);
    const frame = page.getByTestId('split-terminal-slot-0');
    await openTerminalSearch(frame);
    const report = await measureBar(frame, 'terminal one split');
    expectWhole(report, 'one split');
    expect(report.inputWidth).toBeCloseTo(160, 0);
    expect(report.rightGap).toBeCloseTo(8, 0);
    expect(report.topGap).toBeCloseTo(8, 0);

    // Left of the bar, level with it, is still the terminal.
    const bar = (await frame.locator('[role="search"]').boundingBox())!;
    const besideBar = await page.evaluate(
      ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest('[role="log"]')),
      { x: bar.x - 20, y: bar.y + bar.height / 2 },
    );
    expect(besideBar).toBe(true);
  });

  test('terminal: the 390px phone keeps the position and the input width', async ({ page }) => {
    await seedOpencodeActiveInstance(page);
    await mockOpencodeWorktreeApi(page);
    await page.setViewportSize({ width: 390, height: 730 });
    await page.goto(`/worktrees/${E2E_OPENCODE_WORKTREE}?pane=terminal`);
    const frame = page.getByTestId('mobile-terminal-region');
    await expect(frame.getByRole('log')).toContainText('row 120', { timeout: 30_000 });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('terminal-search-open')));
    await expect(frame.locator('[role="search"]')).toBeVisible();
    const report = await measureBar(frame, 'terminal phone');
    expectWhole(report, 'phone');
    expect(report.inputWidth).toBeCloseTo(128, 0);
    expect(report.rightGap).toBeCloseTo(8, 0);
    expect(report.topGap).toBeCloseTo(64, 0);
  });

  test('chat transcript: every part is inside each of the three splits', async ({ page }) => {
    await openDesktop(page, 3, { surface: 'chat', filesPinned: true });
    for (let i = 0; i < 3; i++) {
      const frame = pane(page, i).getByTestId('chat-transcript');
      await frame.getByTestId('chat-transcript-search-toggle').click();
      const report = await measureBar(frame, `chat split ${i}`);
      expect(report.frameWidth, 'the split is narrow').toBeLessThan(UNSHRUNK_BAR_PX);
      expectWhole(report, `chat ${i}`);
      expect.soft(report.inputWidth, `chat ${i}: input`).toBeGreaterThanOrEqual(MIN_INPUT_PX);
    }
  });

  test('History column: every part is inside a narrow column', async ({ page }) => {
    await openDesktop(page, 1);
    // A column of ~320px: below what the unshrunk bar needs (354 + padding).
    const rowWidth = (await page.getByTestId('split-terminal-row-0').boundingBox())!.width;
    await page.evaluate((width) => {
      localStorage.setItem('commandmate.worktree.historyVisible', 'true');
      localStorage.setItem('commandmate.worktree.historyWidth', String(width));
    }, (320 / rowWidth) * 100);
    await page.reload();
    const frame = page.getByTestId('split-history-slot-0');
    await frame.getByRole('button', { name: OPEN_SEARCH_LABEL }).click({ timeout: 30_000 });
    const report = await measureBar(frame, 'history one split');
    expect(report.frameWidth).toBeGreaterThan(300);
    expect(report.frameWidth).toBeLessThan(UNSHRUNK_BAR_PX);
    expectWhole(report, 'history');
    expect.soft(report.inputWidth, 'history: input').toBeGreaterThanOrEqual(MIN_INPUT_PX);
  });
});
