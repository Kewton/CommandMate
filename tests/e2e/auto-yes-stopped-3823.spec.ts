/**
 * E2E: the label of a tool the operator stopped sits on nothing (Issue #3823).
 *
 * `CM_AUTOYES_DIALOG_GATE=<tool>=stop` keeps Auto-Yes from answering while it is
 * ON, and the toggle says so beside the switch. The label is the widest one the
 * row has, and the row must stay one line (#2598), so this is measured where it is
 * tightest: a 390px and a 320px phone, and the three narrow panes of a PC split
 * (218 / 455 / 272px), in both languages, with close to a day left on the
 * countdown.
 *
 * What is claimed:
 *
 *  - the row is one line, and no two of its parts overlap;
 *  - on a phone the whole label is drawn with nothing touched. In a split pane the
 *    row was already wider than the pane (#2598 lets it scroll sideways), so there
 *    the whole label is drawn once the row is scrolled to it — its words are never
 *    cut or left to the tooltip alone;
 *  - the label is on no button and no text of the header and the composer, and
 *    nothing is on it.
 *
 * jsdom has no layout; `AutoYes-stopped-3823.test.tsx` holds the words.
 * No agent process is involved; `/api/` is mocked in the browser.
 */

import { test, expect, type Page } from '@playwright/test';
import { boxContains, boxesIntersect, type Box } from './fixtures/agent-mode-helpers';
import {
  COMPOSER_SPLITS,
  E2E_COMPOSER_WORKTREE,
  mockComposerApi,
  seedComposerSplits,
} from './fixtures/composer-height-helpers';
import { mockStartPreview } from './fixtures/start-preview-helpers';

const BADGE = 'auto-yes-stopped-by-operator';
/** One line of meta row, as `composer-two-row-2598.spec.ts` has it. */
const ONE_LINE_META_ROW_PX = 24;
/** Close to the longest time left: the countdown at its widest, and not past 24h. */
const TIME_LEFT_MS = 24 * 3_600_000 - 60_000;
/** The pane shares of `composer-two-row-2598.spec.ts`. */
const NARROW_SPLITS = [218, 455, 272] as const;
/** The switch, "Auto Yes", the label and the countdown. */
const PHONE_PARTS = 4;
/** And the tool's name, which a pane also says. */
const PANE_PARTS = PHONE_PARTS + 1;

const LANGUAGES = [
  { language: 'ja', label: '停止中（サーバーの設定）' },
  { language: 'en', label: 'Stopped (server setting)' },
] as const;

/** Every instance ON and stopped; `/current-output` says ON and not why, as the route does. */
async function mockStopped(page: Page): Promise<void> {
  await mockComposerApi(page);
  await mockStartPreview(page);
  const expiresAt = Date.now() + TIME_LEFT_MS;
  const tools = COMPOSER_SPLITS.map((split) => split.cliTool);
  // Registered after the fixture's catch-all, so these win for the two paths.
  await page.route(
    (url) => url.pathname === `/api/worktrees/${E2E_COMPOSER_WORKTREE}/auto-yes`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          instances: Object.fromEntries(
            tools.map((tool) => [tool, { enabled: true, expiresAt, notAnswering: 'stopped-by-operator' }]),
          ),
          answerModeByInstance: Object.fromEntries(tools.map((tool) => [tool, 'recommended'])),
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === `/api/worktrees/${E2E_COMPOSER_WORKTREE}/current-output`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          isRunning: true,
          cliToolId: new URL(route.request().url()).searchParams.get('cliTool') ?? 'claude',
          sessionStatus: 'ready',
          isGenerating: false,
          isPromptWaiting: false,
          content: '> ',
          fullOutput: '> ',
          realtimeSnippet: '> ',
          thinking: false,
          isSelectionListActive: false,
          isPagerActive: false,
          isDismissablePanelActive: false,
          isUnclassifiedActive: false,
          autoYes: { enabled: true, expiresAt, lastSuppression: null },
          autoYesAnswerMode: 'recommended',
        }),
      }),
  );
}

interface Part {
  name: string;
  box: Box;
  /** What of it is drawn: clipped by every ancestor that clips. Null when none of it is. */
  painted: Box | null;
}

interface Measured {
  meta: Box;
  /** The Auto-Yes half of the meta row: how wide its content is, and how wide it is drawn. */
  content: number;
  drawn: number;
  /** The toggle's own parts, in order, but for the switch's unseen input. */
  row: Part[];
  badge: Part;
  badgeLines: number;
  /** Whether a pointer at the label's drawn centre reaches the label. */
  badgeOnTop: boolean;
  /** Every drawn button, field and piece of text of `scopes` outside the toggle. */
  others: Part[];
}

/** Scroll the row under `root` to its start, to the label or to its end, and measure it. */
function measure(
  page: Page,
  root: string,
  scopes: readonly string[],
  scrollTo: 'start' | 'badge' | 'end',
): Promise<Measured> {
  return page.evaluate(
    ({ rootSelector, scopeSelectors, badgeId, to }) => {
      const rect = (r: { left: number; right: number; top: number; bottom: number }) => ({
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: Math.max(0, r.right - r.left),
        height: Math.max(0, r.bottom - r.top),
      });
      const painted = (el: Element, from: { left: number; right: number; top: number; bottom: number }) => {
        let clip = { left: from.left, right: from.right, top: from.top, bottom: from.bottom };
        for (let a: Element | null = el; a; a = a.parentElement) {
          const style = getComputedStyle(a);
          if (style.visibility === 'hidden' || style.opacity === '0') return null;
          if (a === el || (style.overflowX === 'visible' && style.overflowY === 'visible')) continue;
          const c = a.getBoundingClientRect();
          clip = {
            left: Math.max(clip.left, c.left),
            right: Math.min(clip.right, c.right),
            top: Math.max(clip.top, c.top),
            bottom: Math.min(clip.bottom, c.bottom),
          };
        }
        // A screen-reader-only text is a 1px box.
        return clip.right - clip.left > 1 && clip.bottom - clip.top > 1 ? rect(clip) : null;
      };
      const nameOf = (el: Element) =>
        el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().slice(0, 30);
      const partOf = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { name: nameOf(el), box: rect(r), painted: painted(el, r) };
      };

      // Inside a form, Radix's switch puts an unseen input beside its button; it does
      // not scroll with the row. All four are asked for, not transparency alone: a part
      // of ours that turned transparent by mistake must still be counted.
      const isUnseenSwitchInput = (el: Element) => {
        const style = getComputedStyle(el);
        return (
          el.tagName === 'INPUT' &&
          el.getAttribute('aria-hidden') === 'true' &&
          style.opacity === '0' &&
          style.pointerEvents === 'none'
        );
      };

      const rootEl = document.querySelector(rootSelector)!;
      const half = rootEl.querySelector('[data-testid="composer-auto-yes"]') as HTMLElement;
      const badge = rootEl.querySelector(`[data-testid="${badgeId}"]`) as HTMLElement;
      half.scrollLeft = to === 'end' ? half.scrollWidth : 0;
      if (to === 'badge') {
        half.scrollLeft = badge.getBoundingClientRect().left - half.getBoundingClientRect().left;
      }

      const others: Array<ReturnType<typeof partOf>> = [];
      for (const selector of scopeSelectors) {
        const scope = document.querySelector(selector);
        if (!scope) throw new Error(`no ${selector}`);
        scope.querySelectorAll('button, a, textarea, input').forEach((el) => {
          if (!half.contains(el)) others.push(partOf(el));
        });
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const parent = node.parentElement;
          if (!parent || half.contains(parent) || (node.textContent ?? '').trim() === '') continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const r = range.getBoundingClientRect();
          others.push({ name: (node.textContent ?? '').trim().slice(0, 30), box: rect(r), painted: painted(parent, r) });
        }
      }

      const badgePart = partOf(badge);
      const shown = badgePart.painted;
      const hit = shown
        ? document.elementFromPoint((shown.left + shown.right) / 2, (shown.top + shown.bottom) / 2)
        : null;
      const range = document.createRange();
      range.selectNodeContents(badge);
      return {
        meta: rect(rootEl.querySelector('[data-testid="composer-meta-row"]')!.getBoundingClientRect()),
        content: half.scrollWidth,
        drawn: half.clientWidth,
        row: [...badge.parentElement!.children].filter((el) => !isUnseenSwitchInput(el)).map(partOf),
        badge: badgePart,
        badgeLines: range.getClientRects().length,
        badgeOnTop: hit === badge,
        others: others.filter((part) => part.painted !== null),
      };
    },
    { rootSelector: root, scopeSelectors: [...scopes], badgeId: BADGE, to: scrollTo },
  );
}

/** What holds wherever the row is scrolled to. */
function expectNothingOverlaps(measured: Measured, parts: number, where: string): void {
  // eslint-disable-next-line no-console -- the measurement is the deliverable
  console.log(
    `MEASURE-3823 ${where} ` +
      JSON.stringify({
        meta: measured.meta,
        content: measured.content,
        drawn: measured.drawn,
        row: measured.row,
        lines: measured.badgeLines,
        others: measured.others.length,
      }),
  );

  expect.soft(measured.meta.height, `${where}: one line`).toBeLessThanOrEqual(ONE_LINE_META_ROW_PX);
  expect.soft(measured.badgeLines, `${where}: the label on one line`).toBe(1);

  expect(measured.row.length, `${where}: parts of the row`).toBe(parts);
  const overlapping = measured.row.flatMap((a, i) =>
    measured.row.slice(i + 1).filter((b) => boxesIntersect(a.box, b.box)).map((b) => `${a.name} × ${b.name}`),
  );
  expect.soft(overlapping, `${where}: parts of the row on each other`).toEqual([]);

  expect(measured.others.length, `${where}: what the label is held against`).toBeGreaterThan(3);
  const shown = measured.badge.painted;
  const on = shown ? measured.others.filter((part) => boxesIntersect(part.painted!, shown)).map((part) => part.name) : [];
  expect.soft(on, `${where}: the label on something else`).toEqual([]);
}

/** The whole label is drawn, with nothing over it. */
function expectLabelWhole(measured: Measured, where: string): void {
  expect(measured.badge.painted, `${where}: the label is drawn`).not.toBeNull();
  expect.soft(boxContains(measured.badge.painted!, measured.badge.box), `${where}: the whole label`).toBe(true);
  expect.soft(measured.badgeOnTop, `${where}: nothing over the label`).toBe(true);
}

test.describe('[#3823] the label of a stopped tool', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'PC split layout (chromium only)');
  test.describe.configure({ timeout: 90_000 });

  for (const { language, label } of LANGUAGES) {
    test.describe(language, () => {
      test.beforeEach(async ({ context }) => {
        await context.addCookies([{ name: 'locale', value: language, domain: 'localhost', path: '/' }]);
      });

      for (const width of [390, 320]) {
        test(`phone ${width}px`, async ({ page }) => {
          await page.setViewportSize({ width, height: 730 });
          await seedComposerSplits(page, [1]);
          await mockStopped(page);
          await page.goto(`/worktrees/${E2E_COMPOSER_WORKTREE}?pane=terminal`);

          const root = '[data-testid="mobile-composer-wrapper"]';
          const badge = page.locator(root).getByTestId(BADGE);
          await expect(badge).toBeVisible({ timeout: 30_000 });
          await expect(badge).toHaveText(label);
          await expect(page.locator(root).getByText(/^23:\d\d:\d\d$/)).toHaveCount(1);
          const scopes = [root, '[data-testid="mobile-header"]'];

          const atStart = await measure(page, root, scopes, 'start');
          expectNothingOverlaps(atStart, PHONE_PARTS, `${language} phone ${width}`);
          expectLabelWhole(atStart, `${language} phone ${width}`);

          // The countdown may be past the edge; it is a sideways scroll away.
          const atEnd = await measure(page, root, scopes, 'end');
          expectNothingOverlaps(atEnd, PHONE_PARTS, `${language} phone ${width}, scrolled`);
          const countdown = atEnd.row.at(-1)!;
          expect(countdown.painted, 'the countdown is drawn').not.toBeNull();
          expect.soft(boxContains(countdown.painted!, countdown.box), 'the whole countdown').toBe(true);
        });
      }

      test('narrow PC split', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await seedComposerSplits(page, NARROW_SPLITS);
        await mockStopped(page);
        await page.goto(`/worktrees/${E2E_COMPOSER_WORKTREE}`);
        await expect(page.getByTestId('terminal-split-container')).toBeVisible({ timeout: 30_000 });

        for (const index of NARROW_SPLITS.keys()) {
          const root = `[data-testid="split-footer-${index}"]`;
          const badge = page.locator(root).getByTestId(BADGE);
          await expect(badge).toHaveText(label, { timeout: 30_000 });
          await expect(page.locator(root).getByText(/^23:\d\d:\d\d$/)).toHaveCount(1);
          const scopes = [root, `[data-testid="split-header-${index}"]`, '[data-testid="desktop-header"]'];
          const where = `${language} pane ${index}`;

          expectNothingOverlaps(await measure(page, root, scopes, 'start'), PANE_PARTS, where);
          const atBadge = await measure(page, root, scopes, 'badge');
          expectNothingOverlaps(atBadge, PANE_PARTS, `${where}, scrolled`);
          expectLabelWhole(atBadge, `${where}, scrolled`);
        }
      });
    });
  }
});
