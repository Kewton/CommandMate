/**
 * E2E: the rest of the places that say a status or a question is not the current
 * one (Issue #5036).
 *
 * The phone's question sheet while `/current-output` answers 503, and the held
 * time on Review, Sessions, the command palette, the repository tabs and the PC
 * header. jsdom has no layout, so what is measured here is where each lands: on
 * nothing, whole, and inside the window.
 *
 * E1 to E4 are the rows of the table this change was built from. S3 to S5 are
 * the rows about where the line sits in the sheet: right above what answers, so
 * that the sheet, which has no height limit (see pwa-update-toast-4103.spec.ts),
 * can lose its top off the window and keep the line. E1 covers S3 for a choice.
 *
 * Negative control for S4: the sheet with the line moved back under the drag
 * handle. In a throwaway copy of MobilePromptSheet.tsx, take out every
 * `screenLine(screenUnreadable)` call (the ones above the answering buttons and
 * the one that ends the content) and draw it right after the drag handle's div,
 * in a `px-4 pb-2` wrapper: S4 is red on the long question.
 * Negative control for E1: a build whose `WorktreeDetailRefactored` does not pass
 * `screenUnreadable` to the sheet has no line there.
 */

import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import { mockStartPreview } from './fixtures/start-preview-helpers';
import { mockWorktreeApi } from './fixtures/terminal-split-helpers';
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
// E1, S3, S4, S5: the phone's question sheet
// -----------------------------------------------------------------------------

interface Served {
  unreadable: boolean;
}

async function openSheet(
  page: Page,
  width: number,
  height: number,
  promptData: Record<string, unknown>,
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
            promptData,
            fullOutput: QUESTION,
            realtimeSnippet: QUESTION,
          }),
  );
  await page.setViewportSize({ width, height });
  await page.goto(`/worktrees/${E2E_OPENCODE_WORKTREE}?pane=terminal`);
  await expect(page.getByTestId('mobile-prompt-sheet')).toBeVisible({ timeout: 30_000 });
  return served;
}

const choice = (options: Record<string, unknown>[]) => ({
  type: 'multiple_choice',
  question: QUESTION,
  options,
  status: 'pending',
});

const SHORT_CHOICE = choice([
  { number: 1, label: 'Yes', isDefault: true },
  { number: 2, label: 'No', isDefault: false },
]);

const LONG_CHOICE = choice(
  Array.from({ length: 8 }, (_, i) => ({
    number: i + 1,
    label: `Option ${i + 1}: rewrite the module and keep the public names`,
    description: 'Changes the files under src, runs the tests and leaves the result uncommitted.',
    isDefault: i === 0,
  })),
);

const CHOICE_WITH_FIELD = choice([
  { number: 1, label: 'Yes', isDefault: true },
  { number: 2, label: 'Type something', isDefault: false, requiresTextInput: true },
]);

const YES_NO = { type: 'yes_no', question: QUESTION, options: ['yes', 'no'], status: 'pending' };

const APPROVAL = {
  type: 'unclassified',
  status: 'pending',
  question: 'An approval is waiting.',
  options: [],
  source: 'notification',
  message: 'edit hello.txt',
  toolName: 'edit',
  decisionId: 'per_e2e5036',
  decisionOptions: [
    { number: 1, label: 'Allow once', reply: 'once' },
    { number: 2, label: 'Allow always', reply: 'always' },
    { number: 3, label: 'Reject', reply: 'reject' },
  ],
};

/** The buttons that answer: the radios carry a role of their own. */
const answerButtons = (sheet: Locator): Locator => sheet.locator('button:not([role])');

/** The boxes of the answering buttons, once the sheet has stopped moving. */
async function buttonBoxes(sheet: Locator): Promise<Box[]> {
  await settledBox(sheet);
  const boxes: Box[] = [];
  for (const button of await answerButtons(sheet).all()) boxes.push(await settledBox(button));
  expect(boxes.length).toBeGreaterThan(0);
  return boxes;
}

test.describe('Issue #5036: the question sheet on a phone', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'phone layout measured in chromium');
  test.describe.configure({ timeout: 120_000 });

  for (const { width, height, label } of PHONE_VIEWPORTS) {
    test(`E1, S3: ${label}, a choice: the line is in the open sheet and no button moves`, async ({ page }) => {
      const served = await openSheet(page, width, height, SHORT_CHOICE);
      const sheet = page.getByTestId('mobile-prompt-sheet');
      const before = await buttonBoxes(sheet);

      served.unreadable = true;
      const notice = sheet.getByTestId(NOTICE);
      await expect(notice).toBeVisible({ timeout: 45_000 });
      expect(await buttonBoxes(sheet), 'with the line').toEqual(before);
      await expect(sheet.getByText(QUESTION)).toBeVisible();
      await expectWhole(notice, 'the line');
      const send = answerButtons(sheet);
      const rows = sheet.locator('fieldset label');
      await expectAllApart(
        {
          question: sheet.getByText(QUESTION),
          first: rows.nth(0),
          second: rows.nth(1),
          line: notice,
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
      expect(await buttonBoxes(sheet), 'after the line').toEqual(before);
    });
  }

  for (const [name, promptData] of [['yes/no', YES_NO], ['an approval', APPROVAL]] as const) {
    test(`S3: 360x640, ${name}: no button moves as the line comes and goes`, async ({ page }) => {
      const served = await openSheet(page, 360, 640, promptData);
      const sheet = page.getByTestId('mobile-prompt-sheet');
      const before = await buttonBoxes(sheet);
      const notice = sheet.getByTestId(NOTICE);

      served.unreadable = true;
      await expect(notice).toBeVisible({ timeout: 45_000 });
      expect(await buttonBoxes(sheet), 'with the line').toEqual(before);
      await expectWhole(notice, name);
      await expectAllApart(
        { line: notice, first: answerButtons(sheet).nth(0), second: answerButtons(sheet).nth(1) },
        name,
      );

      served.unreadable = false;
      await expect(notice).toHaveCount(0, { timeout: 45_000 });
      expect(await buttonBoxes(sheet), 'after the line').toEqual(before);
    });
  }

  for (const [name, promptData, taller] of [
    ['8 options with descriptions', LONG_CHOICE, true],
    ['a short question', SHORT_CHOICE, false],
  ] as const) {
    test(`S4: 360x640, ${name}: the whole line is in the window`, async ({ page }) => {
      const served = await openSheet(page, 360, 640, promptData);
      const sheet = page.getByTestId('mobile-prompt-sheet');
      await settledBox(sheet);

      served.unreadable = true;
      const notice = sheet.getByTestId(NOTICE);
      await expect(notice).toBeAttached({ timeout: 45_000 });
      const sheetBox = await settledBox(sheet);
      // The long one is the case only when the sheet's top is off the window.
      expect(sheetBox.y < 0).toBe(taller);
      await expectWhole(notice, name);
      await expectPressable(answerButtons(sheet), `${name}: send`);
      measure(`S4 ${name}`, { sheet: sheetBox, line: await boxOf(notice) });
    });
  }

  test('S5: 360x640, a field: the line is on neither the field nor the button', async ({ page }) => {
    const served = await openSheet(page, 360, 640, CHOICE_WITH_FIELD);
    const sheet = page.getByTestId('mobile-prompt-sheet');
    await settledBox(sheet);
    await sheet.locator('fieldset label').nth(1).click();
    const field = sheet.locator('input[type="text"]');
    await field.fill('abc');

    served.unreadable = true;
    const notice = sheet.getByTestId(NOTICE);
    await expect(notice).toBeVisible({ timeout: 45_000 });
    await settledBox(sheet);
    await expectWhole(notice, 'the line');
    await expectAllApart({ field, line: notice, send: answerButtons(sheet) }, 'the field');
    const box = await boxOf(field);
    expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= 360 && box.y + box.height <= 640, 'the field').toBe(true);
    await expect(field).toHaveValue('abc');
    await expect(field).toBeFocused();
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

/**
 * The repository strip is drawn only while the sidebar is closed, and the
 * sidebar starts open (the same seed as repository-tab-bar-2374.spec.ts).
 */
async function closeSidebar(page: Page): Promise<void> {
  await page.addInitScript(() => window.localStorage.setItem('mcbd-sidebar-open', 'false'));
}

/** The words a held status writes, each in an element of its own. */
function times(scope: Locator): Locator {
  return scope.locator('span[aria-hidden="true"]').filter({ hasText: TIME });
}

test.describe('Issue #5036: the held time on the lists', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'measured in chromium');
  // The dev server compiles the page on first use.
  test.describe.configure({ timeout: 90_000 });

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
      // Review writes every agent by name, working or not.
      for (const tool of ['Claude', 'Antigravity', 'Codex']) {
        targets[tool] = row.getByText(tool, { exact: true });
      }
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
      // The row slides in; measure it once it has stopped.
      await settledBox(page.getByTestId('session-item-e2e-5036-0'));
      const targets: Record<string, Locator> = {
        branch: page.getByTestId('session-item-e2e-5036-0').getByText(LONG_BRANCH),
        counter: agents.getByText('+1'),
      };
      // Codex is waiting for a message, so it is folded into "+1" and not named.
      for (const tool of ['Claude', 'Antigravity']) {
        targets[tool] = agents.getByText(tool, { exact: true });
      }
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
    // The panel zooms in; measure it once it has stopped.
    await settledBox(page.getByTestId('command-palette-panel'));
    const item = page.locator('[cmdk-item]').filter({ hasText: LONG_BRANCH });
    const time = times(item);
    await expectWhole(time, 'palette time');
    await expectAllApart(
      { branch: item.getByText(LONG_BRANCH), time, dot: item.locator('span.rounded-full') },
      'palette',
    );
    measure('E4 palette', { item: await boxOf(item), time: await boxOf(time) });
  });

  test('E4: 1440px, the tab keeps its width', async ({ browser }) => {
    const widths: number[] = [];
    for (const held of [false, true]) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const probe = await context.newPage();
      await closeSidebar(probe);
      await mockLists(probe, held);
      await probe.goto('/sessions');
      const tab = probe.getByTestId('repository-tab').first();
      await expect(tab).toHaveAttribute('title', held ? TIME : /^e2e-repository-number-0 — /, { timeout: 30_000 });
      widths.push((await boxOf(tab)).width);
      await context.close();
    }
    expect(widths[1]).toBe(widths[0]);
  });

  test('E4: 1440px, the "…" list', async ({ page }) => {
    await closeSidebar(page);
    // Sixteen repositories: more tabs than the strip can hold, so "…" is drawn.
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
        // Each of these repositories has one worktree.
        count: item.getByText('1', { exact: true }),
      },
      '"…" list',
    );
  });

  test('E4: 1440px, the PC header', async ({ page }) => {
    // The worktree screen asks for more than the lists do, so its answers come
    // from the fixture that other specs open it with; only the worktree is ours.
    const worktree = listed('e2e-5036-0', LONG_BRANCH, 'e2e-repository-number-0', true);
    await mockWorktreeApi(page, [worktree.id]);
    await page.route(
      (url) => url.pathname === '/api/worktrees',
      (route) => json(route, { worktrees: [worktree], repositories: [] }),
    );
    await page.route(
      (url) => url.pathname === `/api/worktrees/${worktree.id}`,
      (route) => json(route, worktree),
    );
    await mockStartPreview(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/worktrees/${worktree.id}`);
    const dot = page.getByTestId('desktop-status-indicator');
    await expect(dot).toHaveAttribute('aria-label', TIME, { timeout: 30_000 });
    await expectAllApart(
      { dot, name: page.getByTestId('desktop-worktree-name') },
      'PC header',
    );
  });
});
