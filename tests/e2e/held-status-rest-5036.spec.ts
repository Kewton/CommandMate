/**
 * E2E: the rest of the places that say a status or a question is not the current
 * one (Issue #5036).
 *
 * The phone's question sheet while `/current-output` answers 503, and the held
 * time on Review, Sessions, the command palette, the repository tabs and the PC
 * header. jsdom has no layout, so what is measured here is where each lands: on
 * nothing, whole, and inside the window.
 *
 * E1 to E4 are the rows of the table this change was built from. Negative control
 * for E1: a build whose `WorktreeDetailRefactored` does not pass
 * `screenUnreadable` to the sheet (or the commit before this change) has no line
 * in the sheet, and E1 is red there.
 *
 * E2 holds the line inside the window for a long question. The sheet has no
 * max-height (see pwa-update-toast-4103.spec.ts), so a question taller than the
 * window puts the sheet's top, and the line with it, above the window.
 */

import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import { mockStartPreview } from './fixtures/start-preview-helpers';
import {
  E2E_OPENCODE_WORKTREE,
  PHONE_VIEWPORTS,
  mockOpencodeWorktreeApi,
  seedOpencodeActiveInstance,
} from './fixtures/opencode-mobile-helpers';

const NOTICE = 'terminal-unreadable-notice';
const TIME = /\d{2}:\d{2}:\d{2}/;
const QUESTION = 'Do you want to proceed?';

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

type Box = { x: number; y: number; width: number; height: number };

async function boxOf(target: Locator): Promise<Box> {
  await expect(target).toBeVisible();
  return (await target.boundingBox())!;
}

/** The box once two reads in a row agree (the sheet slides in). */
async function settledBox(target: Locator): Promise<Box> {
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

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** No two of these sit on each other. */
async function expectAllApart(targets: Record<string, Locator>, label: string): Promise<void> {
  const boxes = await Promise.all(
    Object.entries(targets).map(async ([name, target]) => [name, await boxOf(target)] as const),
  );
  boxes.forEach(([name, box], i) => {
    for (const [other, otherBox] of boxes.slice(i + 1)) {
      expect.soft(overlaps(box, otherBox), `${label}: ${name} on ${other}`).toBe(false);
    }
  });
}

/** No part of the words leaves the element or is cut, and the element is inside the window. */
async function expectWhole(target: Locator, label: string): Promise<void> {
  await expect(target).toHaveText(TIME);
  const report = await target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return {
      fits: el.scrollWidth <= el.clientWidth || getComputedStyle(el).display === 'inline',
      inWindow:
        box.left >= -0.5 &&
        box.right <= window.innerWidth + 0.5 &&
        box.top >= -0.5 &&
        box.bottom <= window.innerHeight + 0.5,
    };
  });
  expect.soft(report, label).toEqual({ fits: true, inWindow: true });
}

/** A tap at the middle of it reaches it. */
async function expectPressable(target: Locator, label: string): Promise<void> {
  const reached = await target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return hit !== null && (el === hit || el.contains(hit));
  });
  expect.soft(reached, label).toBe(true);
}

/** The measured boxes, on one line each. */
function measure(label: string, boxes: Record<string, unknown>): void {
  // eslint-disable-next-line no-console -- the measurement is the deliverable
  console.log(`MEASURE-5036 ${label} ${JSON.stringify(boxes)}`);
}

// -----------------------------------------------------------------------------
// E1, E2: the phone's question sheet
// -----------------------------------------------------------------------------

interface Served {
  unreadable: boolean;
}

async function openSheet(
  page: Page,
  width: number,
  height: number,
  options: { number: number; label: string; description?: string; isDefault: boolean }[],
): Promise<Served> {
  await seedOpencodeActiveInstance(page, E2E_OPENCODE_WORKTREE, 'claude');
  await mockOpencodeWorktreeApi(page, E2E_OPENCODE_WORKTREE, 'claude');
  const served: Served = { unreadable: false };
  // Registered after the fixture's catch-all, so this path is answered here.
  await page.route(
    (url) => url.pathname === `/api/worktrees/${E2E_OPENCODE_WORKTREE}/current-output`,
    (route) =>
      served.unreadable
        ? json(route, { error: 'e2e-5036', code: 'session_state_unreadable' }, 503)
        : json(route, {
            isRunning: true,
            cliToolId: 'claude',
            sessionStatus: 'waiting',
            isPromptWaiting: true,
            promptData: { type: 'multiple_choice', question: QUESTION, options, status: 'pending' },
            fullOutput: QUESTION,
            realtimeSnippet: QUESTION,
          }),
  );
  await page.setViewportSize({ width, height });
  await page.goto(`/worktrees/${E2E_OPENCODE_WORKTREE}?pane=terminal`);
  await expect(page.getByTestId('mobile-prompt-sheet')).toBeVisible({ timeout: 30_000 });
  return served;
}

const SHORT_OPTIONS = [
  { number: 1, label: 'Yes', isDefault: true },
  { number: 2, label: 'No', isDefault: false },
];

const LONG_OPTIONS = Array.from({ length: 8 }, (_, i) => ({
  number: i + 1,
  label: `Option ${i + 1}: rewrite the module and keep the public names`,
  description: 'Changes the files under src, runs the tests and leaves the result uncommitted.',
  isDefault: i === 0,
}));

test.describe('Issue #5036: the question sheet on a phone', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'phone layout measured in chromium');
  test.describe.configure({ timeout: 120_000 });

  for (const { width, height, label } of PHONE_VIEWPORTS) {
    test(`E1: ${label}, the line is in the open sheet`, async ({ page }) => {
      const served = await openSheet(page, width, height, SHORT_OPTIONS);
      const sheet = page.getByTestId('mobile-prompt-sheet');
      await settledBox(sheet);

      served.unreadable = true;
      const notice = sheet.getByTestId(NOTICE);
      await expect(notice).toBeVisible({ timeout: 45_000 });
      await settledBox(sheet);
      await expect(sheet.getByText(QUESTION)).toBeVisible();
      await expectWhole(notice, 'the line');
      const send = sheet.getByRole('button', { name: /送信|Submit/ });
      const rows = sheet.locator('fieldset label');
      await expectAllApart(
        {
          handle: sheet.getByTestId('drag-handle'),
          line: notice,
          question: sheet.getByText(QUESTION),
          first: rows.nth(0),
          second: rows.nth(1),
          send,
        },
        label,
      );
      for (const [name, target] of [['first', rows.nth(0)], ['second', rows.nth(1)]] as const) {
        await expectPressable(target, `${label}: ${name} option`);
      }
      await rows.nth(1).click();
      await expectPressable(send, `${label}: send`);
      measure(`E1 ${label}`, { sheet: await boxOf(sheet), line: await boxOf(notice), send: await boxOf(send) });

      served.unreadable = false;
      await expect(notice).toHaveCount(0, { timeout: 45_000 });
      await expect(sheet).toBeVisible();
    });
  }

  test('E2: 360x640, a long question keeps the line inside the window', async ({ page }) => {
    const served = await openSheet(page, 360, 640, LONG_OPTIONS);
    const sheet = page.getByTestId('mobile-prompt-sheet');
    await settledBox(sheet);

    served.unreadable = true;
    const notice = sheet.getByTestId(NOTICE);
    await expect(notice).toBeAttached({ timeout: 45_000 });
    await settledBox(sheet);
    const box = (await notice.boundingBox())!;
    measure('E2 360x640', { sheet: await sheet.boundingBox(), line: box });
    expect(box.y, 'the top of the line').toBeGreaterThanOrEqual(0);
  });
});

// -----------------------------------------------------------------------------
// E3, E4: the held time on the lists
// -----------------------------------------------------------------------------

const LONG_BRANCH = 'feature/5036-a-very-long-branch-name-that-cannot-fit-in-one-palette-row';

function listed(id: string, name: string, repositoryName: string, held: boolean) {
  const heldSince = held ? { heldSince: Date.now() - 30_000 } : {};
  const running = { isRunning: true, isWaitingForResponse: false, isProcessing: true, ...heldSince };
  const ready = { isRunning: true, isWaitingForResponse: false, isProcessing: false, ...heldSince };
  const statuses = { claude: running, antigravity: running, codex: ready };
  return {
    id,
    name,
    path: `/tmp/${id}`,
    repositoryPath: `/tmp/${repositoryName}`,
    repositoryName,
    selectedAgents: ['claude', 'antigravity', 'codex'],
    agentInstances: [
      { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
      { id: 'antigravity', cliTool: 'antigravity', alias: 'Antigravity', order: 1 },
      { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 2 },
    ],
    cliToolId: 'claude',
    status: 'in_review',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessionStatusByCli: statuses,
    sessionStatusByInstance: statuses,
    isSessionRunning: true,
    isWaitingForResponse: false,
    isProcessing: true,
    gitStatus: { currentBranch: name, initialBranch: name, isBranchMismatch: false, commitHash: 'e2e0000', isDirty: false },
  };
}

async function mockLists(page: Page, held: boolean, repositories = 1) {
  const worktrees = Array.from({ length: repositories }, (_, i) =>
    listed(`e2e-5036-${i}`, i === 0 ? LONG_BRANCH : 'main', `e2e-repository-number-${i}`, held),
  );
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/worktrees') return json(route, { worktrees, repositories: [] });
      if (pathname === '/api/sidebar/group-order') return json(route, { success: true, order: [] });
      const detail = pathname.match(/^\/api\/worktrees\/([^/]+)(\/.*)?$/);
      if (detail) {
        const sub = detail[2] ?? '';
        if (sub === '') return json(route, worktrees.find((w) => w.id === detail[1]) ?? worktrees[0]);
        if (sub.startsWith('/current-output')) {
          return json(route, { isRunning: true, cliToolId: 'claude', fullOutput: 'row 1', realtimeSnippet: 'row 1' });
        }
        if (sub.startsWith('/messages')) return json(route, []);
        if (sub.startsWith('/tree')) return json(route, { items: [] });
        if (sub.startsWith('/tasks')) return json(route, { tasks: [] });
        if (sub.startsWith('/verify/runs')) return json(route, { runs: [] });
        return json(route, {});
      }
      if (pathname.includes('/repositories')) return json(route, []);
      if (pathname.includes('/tools')) return json(route, []);
      return json(route, {});
    },
  );
  await mockStartPreview(page);
}

/** The words a held status writes, each in an element of its own. */
function times(scope: Locator): Locator {
  return scope.locator('span[aria-hidden="true"]').filter({ hasText: TIME });
}

test.describe('Issue #5036: the held time on the lists', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'measured in chromium');

  for (const { width, height, label } of PHONE_VIEWPORTS) {
    test(`E3: ${label}, Review`, async ({ page }) => {
      await mockLists(page, true);
      await page.setViewportSize({ width, height });
      await page.goto('/review');
      const row = page.getByTestId('review-item-e2e-5036-0');
      await expect(times(row)).toHaveCount(3, { timeout: 30_000 });
      const targets: Record<string, Locator> = {
        branch: row.getByText(LONG_BRANCH),
        badge: row.getByText(/レビュー中|In Review/),
      };
      for (let i = 0; i < 3; i += 1) {
        await expectWhole(times(row).nth(i), `${label}: Review time ${i}`);
        targets[`time ${i}`] = times(row).nth(i);
        targets[`dot ${i}`] = row.locator('span.rounded-full').nth(i);
      }
      await expectAllApart(targets, `Review ${label}`);
      expect((await boxOf(targets.branch)).width, 'the branch name keeps room').toBeGreaterThan(80);
    });

    test(`E3: ${label}, Sessions`, async ({ page }) => {
      await mockLists(page, true);
      await page.setViewportSize({ width, height });
      await page.goto('/sessions');
      const agents = page.getByTestId('session-agents-e2e-5036-0');
      // Two working agents and the counter.
      await expect(times(agents)).toHaveCount(3, { timeout: 30_000 });
      const targets: Record<string, Locator> = {
        branch: page.getByTestId('session-item-e2e-5036-0').getByText(LONG_BRANCH),
        counter: agents.getByText('+1'),
      };
      for (let i = 0; i < 3; i += 1) {
        await expectWhole(times(agents).nth(i), `${label}: Sessions time ${i}`);
        targets[`time ${i}`] = times(agents).nth(i);
        targets[`dot ${i}`] = agents.locator('span.rounded-full').nth(i);
      }
      await expectAllApart(targets, `Sessions ${label}`);
    });
  }

  test('E4: 1440px, the palette', async ({ page }) => {
    await mockLists(page, true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/sessions');
    await expect(page.getByTestId('session-item-e2e-5036-0')).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press('ControlOrMeta+k');
    const item = page.locator('[cmdk-item]').filter({ hasText: LONG_BRANCH });
    const time = times(item);
    await expectWhole(time, 'palette time');
    await expectAllApart(
      { branch: item.getByText(LONG_BRANCH), time, dot: item.locator('span.rounded-full') },
      'palette',
    );
    measure('E4 palette', { item: await boxOf(item), time: await boxOf(time) });
  });

  test('E4: 1440px, the tab keeps its width; the "…" list and the header', async ({ page, browser }) => {
    const widths: number[] = [];
    for (const held of [false, true]) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const probe = await context.newPage();
      await mockLists(probe, held);
      await probe.goto('/sessions');
      const tab = probe.getByTestId('repository-tab').first();
      await expect(tab).toHaveAttribute('title', held ? TIME : /^e2e-repository-number-0 — /, { timeout: 30_000 });
      widths.push((await boxOf(tab)).width);
      await context.close();
    }
    expect(widths[1]).toBe(widths[0]);

    await mockLists(page, true, 16);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/sessions');
    await page.getByTestId('repository-tab-overflow').click({ timeout: 30_000 });
    const item = page.getByTestId('repository-tab-overflow-item').first();
    await expectWhole(times(item), '"…" list time');
    await expectAllApart(
      {
        name: item.getByText(/e2e-repository-number-/),
        dot: item.locator('span.rounded-full'),
        time: times(item),
        count: item.getByText('1', { exact: true }),
      },
      '"…" list',
    );

    await page.goto('/worktrees/e2e-5036-0');
    const dot = page.getByTestId('desktop-status-indicator');
    await expect(dot).toHaveAttribute('aria-label', TIME, { timeout: 30_000 });
    await expectAllApart(
      { dot, name: page.getByTestId('desktop-worktree-name') },
      'PC header',
    );
  });
});
