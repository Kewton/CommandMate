/**
 * E2E: in a narrow split, the 30px title bar's contents overflow their pane.
 * Chromium scrolls a scroll container to reveal a focused descendant, and the
 * pane's outer `overflow-hidden` is that container — so Tab onto [maximize]
 * used to shift the whole pane ~85px and cut the composer's left edge
 * (Sprint 7 acceptance regression P-1, Issue #4485).
 *
 * What this proves that the component tests cannot (jsdom has no layout):
 *
 * - P1 (positive): 3 splits [0.5, 0.30, 0.20] at 1440x900; the title bar
 *   really overflows its pane, and Tab from search onto [maximize] leaves the
 *   pane, its descendants and every ancestor at `scrollLeft === 0`, with the
 *   textarea and the send button inside the pane;
 * - P2: every tabbable inside that pane, walked with Tab, keeps them still;
 * - P3: opening "…" and closing it with Esc (focus returns to the trigger)
 *   keeps them still;
 * - P4 (positive): the same walk in the narrow column of the 4-split grid at
 *   1280px (the grid's column ratio is seeded 1:4 so that column really is a
 *   quarter the title bar overflows);
 * - N1 (negative): a 2-split 1440px layout has no overflow and stays still —
 *   the spec does not go red for a layout that never had the bug;
 * - H1: the note editor still opens below the title bar, which stays 30px —
 *   the fix clips x only, so neither the popover nor the row may change.
 *
 * PC-only surface → self-skip outside chromium, mirroring the split specs.
 */

import { test, expect, type Page } from '@playwright/test';
import { E2E_WORKTREE_A, setupSplitTest } from './fixtures/terminal-split-helpers';

const TOOLS = ['claude', 'codex', 'gemini', 'opencode'] as const;
const ready = { isRunning: true, isWaitingForResponse: false, isProcessing: false };

/** Mirror of TERMINAL_SPLITS_STORAGE_KEY_PREFIX (src/config/terminal-split-config.ts). */
const SPLITS_KEY = `commandmate:terminalSplits:${E2E_WORKTREE_A}`;

/** The same set the Issue's walk uses: controls, links, fields, explicit tab stops. */
const TABBABLE =
  'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

/** Serves the worktree with four running instances, one per split of the grid. */
async function mockInstances(page: Page): Promise<void> {
  const instances = TOOLS.map((cliTool, i) => ({ id: cliTool, cliTool, order: i }));
  const sessionStatusByInstance = Object.fromEntries(
    instances.map((inst) => [inst.id, { ...ready }]),
  );
  await page.route(
    (url) => url.pathname === `/api/worktrees/${E2E_WORKTREE_A}`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: E2E_WORKTREE_A,
          name: `E2E ${E2E_WORKTREE_A}`,
          path: `/tmp/${E2E_WORKTREE_A}`,
          repositoryPath: `/tmp/${E2E_WORKTREE_A}-repo`,
          repositoryName: 'e2e-repo',
          repositoryDisplayName: 'E2E Repo',
          selectedAgents: [...TOOLS],
          agentInstances: instances,
          cliToolId: 'claude',
          status: 'ready',
          sessionStatusByCli: { claude: ready },
          sessionStatusByInstance,
          gitStatus: {
            currentBranch: 'main',
            initialBranch: 'main',
            isBranchMismatch: false,
            commitHash: 'e2e0000',
            isDirty: false,
          },
        }),
      }),
  );
}

/**
 * Persist the split layout before any app script runs. Registered AFTER
 * `setupSplitTest`, whose one-time clear runs first (init scripts run in
 * registration order), so the seeded layout is what the app reads.
 */
async function seedSplits(page: Page, widths: readonly number[]): Promise<void> {
  const splits = TOOLS.slice(0, widths.length).map((cliTool) => ({
    cliToolId: cliTool,
    instanceId: cliTool,
  }));
  await page.addInitScript(
    ({ key, value }) => {
      try {
        localStorage.setItem(key, value);
      } catch {
        /* storage unavailable - non-fatal */
      }
    },
    { key: SPLITS_KEY, value: JSON.stringify({ splits, widths: [...widths] }) },
  );
}

interface OpenOptions {
  viewport: { width: number; height: number };
  widths: readonly number[];
}

async function openSplits(page: Page, options: OpenOptions): Promise<void> {
  await page.setViewportSize(options.viewport);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mcbd-sidebar-open', 'true');
    } catch {
      /* non-fatal */
    }
  });
  await setupSplitTest(page, [E2E_WORKTREE_A]);
  await seedSplits(page, options.widths);
  await mockInstances(page);
  await page.goto(`/worktrees/${E2E_WORKTREE_A}`);
  await expect(page.getByTestId('terminal-split-container')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('sidebar-container')).toBeVisible();
  await expect(page.locator('[data-testid^="terminal-split-pane-"]')).toHaveCount(
    options.widths.length,
  );
  for (let i = 0; i < options.widths.length; i++) {
    await expect(page.getByTestId(`split-header-${i}`)).toBeVisible();
  }
}

interface Offset {
  element: string;
  scrollLeft: number;
}

/**
 * INV-1: the pane, every descendant and every ancestor up to (and including)
 * the scrolling element must have `scrollLeft === 0`. Returns the offenders so
 * a failure names exactly which box moved.
 */
async function horizontalOffsets(page: Page, paneIndex: number): Promise<Offset[]> {
  return page.evaluate((idx) => {
    const pane = document.querySelector<HTMLElement>(
      `[data-testid="terminal-split-pane-${idx}"]`,
    );
    if (!pane) return [{ element: 'pane (missing)', scrollLeft: Number.NaN }];
    const describe = (el: Element): string => {
      const testId = el.getAttribute('data-testid');
      return `${el.tagName.toLowerCase()}${testId ? `[data-testid="${testId}"]` : ''}`;
    };
    const offenders: Offset[] = [];
    const check = (el: Element): void => {
      const offset = (el as HTMLElement).scrollLeft;
      if (offset !== 0) offenders.push({ element: describe(el), scrollLeft: offset });
    };
    check(pane);
    for (const el of Array.from(pane.querySelectorAll('*'))) check(el);
    let ancestor = pane.parentElement;
    while (ancestor) {
      check(ancestor);
      ancestor = ancestor.parentElement;
    }
    if (document.scrollingElement) check(document.scrollingElement);
    return offenders;
  }, paneIndex);
}

/**
 * INV-2: the composer's textarea and send button stay inside the pane's box
 * (±0.5px), which is the Issue's completion condition.
 */
async function expectComposerInsidePane(page: Page, paneIndex: number): Promise<void> {
  const pane = page.getByTestId(`terminal-split-pane-${paneIndex}`);
  const paneBox = await pane.boundingBox();
  expect(paneBox).not.toBeNull();
  for (const testId of ['message-input-textarea', 'send-message-button'] as const) {
    const target = pane.getByTestId(testId);
    await expect(target).toBeVisible();
    const box = await target.boundingBox();
    expect(box, testId).not.toBeNull();
    expect(box!.x, `${testId} left edge`).toBeGreaterThanOrEqual(paneBox!.x - 0.5);
    expect(box!.x + box!.width, `${testId} right edge`).toBeLessThanOrEqual(
      paneBox!.x + paneBox!.width + 0.5,
    );
  }
}

/** How far the 30px title bar's content spills past the pane (0 when it fits). */
async function headerOverflow(page: Page, splitIndex: number): Promise<number> {
  return page
    .getByTestId(`split-header-${splitIndex}`)
    .evaluate((el) => el.scrollWidth - el.clientWidth);
}

/**
 * Focus the first tabbable in the pane, then walk the pane's tabbables with
 * Tab, checking INV-1 / INV-2 at every stop. The list is generated from the
 * live DOM, so a new control in the title bar joins without editing this spec.
 */
async function expectTabWalkStaysStill(page: Page, paneIndex: number): Promise<void> {
  const pane = page.getByTestId(`terminal-split-pane-${paneIndex}`);
  const tabbableCount = await pane.evaluate((el, selector) => {
    const visible = (candidate: Element): boolean => {
      const rect = candidate.getBoundingClientRect();
      const style = getComputedStyle(candidate);
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none'
      );
    };
    return Array.from(el.querySelectorAll<HTMLElement>(selector)).filter(
      (candidate) =>
        !(candidate as HTMLButtonElement).disabled &&
        candidate.getAttribute('aria-disabled') !== 'true' &&
        visible(candidate),
    ).length;
  }, TABBABLE);
  expect(tabbableCount, `tabbables in pane ${paneIndex}`).toBeGreaterThan(0);

  const focusedFirst = await pane.evaluate((el, selector) => {
    const first = el.querySelector<HTMLElement>(selector);
    first?.focus();
    return el.contains(document.activeElement);
  }, TABBABLE);
  expect(focusedFirst).toBe(true);

  for (let step = 0; step <= tabbableCount; step++) {
    const activeInPane = await page.evaluate((idx) => {
      const target = document.querySelector(
        `[data-testid="terminal-split-pane-${idx}"]`,
      );
      return Boolean(target && document.activeElement && target.contains(document.activeElement));
    }, paneIndex);
    // A walk that never started would pass without testing anything; only a
    // later stop (focus left the pane after its last tabbable) is expected.
    expect(activeInPane || step > 0, `focus left pane ${paneIndex} before step ${step}`).toBe(true);
    if (!activeInPane) break;
    expect(await horizontalOffsets(page, paneIndex), `step ${step}`).toEqual([]);
    await expectComposerInsidePane(page, paneIndex);
    if (step === tabbableCount) break;
    await page.keyboard.press('Tab');
  }
}

test.describe('A narrow split stays still when its title bar takes focus (Issue #4485)', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'PC-only split surface (chromium only)');
  });

  /*
   * The three-split shares: [0.5, 0.30, 0.20] of the ~1200px splits area,
   * i.e. about 240px for pane 2. The judge's 0.25 share (302px) predates this
   * fixture's header, whose minimum is ~333px with no model / usage / note
   * chips — there [maximize] is still 23px visible, so Chromium does not
   * scroll for it. At 20% it is fully clipped, which is the condition the
   * positive control needs (`NARROW_WIDTHS` below); the row still overflows
   * and `headerOverflow()` asserts that per test.
   */
  const NARROW_WIDTHS = [0.5, 0.3, 0.2] as const;

  test('P1: Tab onto [maximize] in a narrow 3-split pane moves nothing (positive)', async ({
    page,
  }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: NARROW_WIDTHS });
    // Guard against a vacuous green: the row must really overflow here.
    expect(await headerOverflow(page, 2), 'title bar 2 overflows its pane').toBeGreaterThan(0);

    await page.getByTestId('terminal-search-button-2').focus();
    await page.keyboard.press('Tab');
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null),
      )
      .toBe('toggle-maximize-2');

    expect(await horizontalOffsets(page, 2)).toEqual([]);
    await expectComposerInsidePane(page, 2);
  });

  test('P2: every tabbable in the narrow pane leaves every box at scrollLeft 0', async ({ page }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: NARROW_WIDTHS });
    expect(await headerOverflow(page, 2), 'title bar 2 overflows its pane').toBeGreaterThan(0);
    await expectTabWalkStaysStill(page, 2);
  });

  test('P3: opening "…" and closing it with Esc moves nothing', async ({ page }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: NARROW_WIDTHS });
    expect(await headerOverflow(page, 2), 'title bar 2 overflows its pane').toBeGreaterThan(0);

    await page.getByTestId('split-more-menu-2').focus();
    expect(await horizontalOffsets(page, 2)).toEqual([]);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('split-more-maximize-2')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('split-more-maximize-2')).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null),
      )
      .toBe('split-more-menu-2');
    expect(await horizontalOffsets(page, 2)).toEqual([]);
  });

  test('P4: the narrow column of the 4-split grid at 1280px moves nothing (positive)', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1280, height: 800 },
      // The grid's column ratio is widths[0] : widths[1]; 1:4 leaves the left
      // column ~210px (pane 2 is the bottom-left cell) with the title bar
      // overflowing, while an equal 1:1 grid at this width fits. The Files
      // pane is left closed: its search box takes focus ~100ms after mount,
      // which would end the Tab walk before it starts (see #4219).
      widths: [1, 4, 1, 4],
    });
    expect(await headerOverflow(page, 2), 'title bar 2 overflows its quarter').toBeGreaterThan(0);
    await expectTabWalkStaysStill(page, 2);
  });

  test('N1: a wide 2-split layout moves nothing (negative)', async ({ page }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: [0.5, 0.5] });
    expect(await headerOverflow(page, 1), 'title bar 1 fits its pane').toBeLessThanOrEqual(0);
    await expectTabWalkStaysStill(page, 1);
  });

  test('H1: the note editor still opens below the 30px title bar', async ({ page }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: NARROW_WIDTHS });
    const header = page.getByTestId('split-header-2');
    const headerBox = await header.boundingBox();
    expect(headerBox).not.toBeNull();
    // INV-3: the fixed 30px band (#3592).
    expect(headerBox!.height).toBeCloseTo(30, 1);

    // The note is empty, so its entry point is the selector's existing menu.
    await page.getByTestId('cli-selector-2').click();
    await page.getByTestId('split-session-note-menu-item-2').click();
    const editor = page.getByTestId('split-session-note-editor-2');
    await expect(editor).toBeVisible();
    // The menu that opened it is a portal above the editor until its close
    // animation ends; hit-testing before that would measure the menu.
    await expect(page.getByTestId('split-session-note-menu-item-2')).toBeHidden();
    const editorBox = await editor.boundingBox();
    expect(editorBox).not.toBeNull();
    // INV-4: below the row, not clipped away (the fix clips x only). Checking
    // that it is painted — not merely present in the DOM — is what a
    // `overflow-hidden` "fix" would fail: it would hide this popover. The
    // probe is the centre of what the pane and the viewport leave visible,
    // so a pane that scrolled sideways does not skew the check.
    expect(editorBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 0.5);
    const painted = await editor.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const pane = el.closest('[data-testid^="terminal-split-pane-"]');
      if (!pane) return false;
      const p = pane.getBoundingClientRect();
      const left = Math.max(r.left, p.left, 0);
      const right = Math.min(r.right, p.right, window.innerWidth);
      const top = Math.max(r.top, p.top, 0);
      const bottom = Math.min(r.bottom, p.bottom, window.innerHeight);
      if (right - left < 1 || bottom - top < 1) return false;
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return hit !== null && (el === hit || el.contains(hit));
    });
    expect(painted, 'note editor is painted below the title bar').toBe(true);

    // Opening it must not push the row taller.
    const afterOpen = await header.boundingBox();
    expect(afterOpen).not.toBeNull();
    expect(afterOpen!.height).toBeCloseTo(30, 1);
  });
});
