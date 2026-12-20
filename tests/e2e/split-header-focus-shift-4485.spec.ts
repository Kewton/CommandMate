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
 *   really overflows its pane, and Tab from the surface switch onto the last
 *   title-bar tabbable ("…") leaves the pane, its descendants and every
 *   ancestor at `scrollLeft === 0`, with the textarea and the send button
 *   inside the pane;
 * - P2: every tabbable inside that pane, walked with Tab, keeps them still;
 * - P3: opening "…" and closing it with Esc (focus returns to the trigger)
 *   keeps them still;
 * - P4 (positive): the same walk in the narrow column of the 4-split grid at
 *   1280px (the grid's column ratio is seeded 1:4 so that column really is a
 *   quarter the title bar overflows);
 * - F1 (positive): the Issue's own scene — 3 splits [0.5, 0.25, 0.25] at
 *   1440x900 with EVERY child the title bar can carry (model, cost/context,
 *   session note, role status, End ×), then the same walk;
 * - N1 (negative): a 2-split 1440px layout has no overflow and stays still —
 *   the spec does not go red for a layout that never had the bug;
 * - H1: the note editor still opens below the title bar, which stays 30px —
 *   the fix clips x only, so neither the popover nor the row may change.
 *
 * PC-only surface → self-skip outside chromium, mirroring the split specs.
 */

import { test, expect, type Page, type Route } from '@playwright/test';
import { E2E_WORKTREE_A, setupSplitTest } from './fixtures/terminal-split-helpers';
import { mockStartPreview } from './fixtures/start-preview-helpers';

const TOOLS = ['claude', 'codex', 'gemini', 'opencode'] as const;
const ready = { isRunning: true, isWaitingForResponse: false, isProcessing: false };

/** Mirror of TERMINAL_SPLITS_STORAGE_KEY_PREFIX (src/config/terminal-split-config.ts). */
const SPLITS_KEY = `commandmate:terminalSplits:${E2E_WORKTREE_A}`;

/** The same set the Issue's walk uses: controls, links, fields, explicit tab stops. */
const TABBABLE =
  'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

/**
 * Marks each element of the generated (filtered) tabbable set, so the walk can
 * say which of THOSE it stopped on — a test id is not guaranteed, and matching
 * by tag/index would count an element the filter excluded.
 */
const WALK_ATTR = 'data-4485-walk';

/** The header's optional children (row F1 below turns all of them on). */
interface HeaderChildrenOptions {
  /** `sessionStatusByInstance[id].model` → `split-agent-model-<i>`. */
  model?: string;
  /** `structuredEvents.session` / `sessionContext` → `split-agent-usage-<i>`. */
  usage?: { cost?: number; tokens?: number; limit?: number; percent?: number };
  /** The list route's `sessionNotes[id]` → `split-session-note-<i>`. */
  note?: string;
  /** `GET .../instances/roles` → `split-role-status-<i>`. */
  roleName?: string;
  /** `/current-output` `isRunning` → `terminal-end-session-button-<i>` (End ×). */
  running?: boolean;
}

function fulfillJson(route: Route, body: unknown): Promise<void> {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

/**
 * Serves the worktree with four running instances, one per split of the grid.
 *
 * `header` optionally adds every other child the 30px title bar can carry
 * (model, cost / context, session note, role status and the End × button) —
 * F1's "all of the header's children" scene. Each source is a different
 * endpoint, which is why they are mocked together here:
 * model → the detail route's `sessionStatusByInstance`; usage and End × →
 * `/current-output`; note → the LIST route's `sessionNotes` (what
 * `useSessionNote` reads); role → `GET .../instances/roles`.
 */
async function mockInstances(page: Page, header: HeaderChildrenOptions = {}): Promise<void> {
  const instances = TOOLS.map((cliTool, i) => ({ id: cliTool, cliTool, order: i }));
  const sessionStatusByInstance = Object.fromEntries(
    instances.map((inst) => [
      inst.id,
      header.model ? { ...ready, model: header.model, reasoningEffort: 'high' } : { ...ready },
    ]),
  );
  const sessionNotes = header.note
    ? Object.fromEntries(
        instances.map((inst) => [
          inst.id,
          { text: header.note, updatedAt: 1_760_000_000_000, version: 1 },
        ]),
      )
    : undefined;
  const worktree = {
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
    ...(sessionNotes ? { sessionNotes } : {}),
    gitStatus: {
      currentBranch: 'main',
      initialBranch: 'main',
      isBranchMismatch: false,
      commitHash: 'e2e0000',
      isDirty: false,
    },
  };

  await page.route(
    (url) => url.pathname === `/api/worktrees/${E2E_WORKTREE_A}`,
    (route) => fulfillJson(route, worktree),
  );
  // `useSessionNote` reads the app-wide LIST cache, not the detail route. The
  // real route answers `{ worktrees, repositories }` (useWorktreesCache reads
  // `data.worktrees`), so this wraps the same worktree rather than a bare array.
  if (sessionNotes) {
    await page.route(
      (url) => url.pathname === '/api/worktrees',
      (route) => fulfillJson(route, { worktrees: [worktree], repositories: [] }),
    );
  }
  if (header.usage || header.running) {
    const at = 1_760_000_000_000;
    await page.route(
      (url) => url.pathname === `/api/worktrees/${E2E_WORKTREE_A}/current-output`,
      (route) => {
        // The pane drops an answer whose `cliToolId` is not the one it asked
        // for (useTerminalPanePolling), so every pane must get its own tool.
        const requested = new URL(route.request().url()).searchParams.get('cliTool') ?? 'claude';
        return fulfillJson(route, {
          isRunning: header.running ?? false,
          cliToolId: requested,
          isGenerating: false,
          isPromptWaiting: false,
          content: '',
          fullOutput: '',
          realtimeSnippet: '',
          thinking: false,
          isSelectionListActive: false,
          ...(header.usage
            ? {
                structuredEvents: {
                  session: {
                    id: 'e2e-session',
                    title: null,
                    agent: null,
                    model: null,
                    provider: null,
                    cost: header.usage.cost ?? null,
                    tokens: {
                      input: header.usage.tokens ?? null,
                      output: null,
                      reasoning: null,
                      cacheRead: null,
                      cacheWrite: null,
                      total: null,
                    },
                    at,
                  },
                  sessionContext: {
                    tokens: header.usage.tokens ?? null,
                    limit: header.usage.limit ?? null,
                    percent: header.usage.percent ?? null,
                    sessionAt: at,
                    at,
                  },
                },
              }
            : {}),
        });
      },
    );
  }
  if (header.roleName) {
    await page.route(
      (url) => url.pathname === `/api/worktrees/${E2E_WORKTREE_A}/instances/roles`,
      (route) =>
        fulfillJson(route, {
          success: true,
          rosterRevision: 'e2e-4485-roster',
          rosterSaved: true,
          instances: instances.map((inst) => ({
            instanceId: inst.id,
            cliToolId: inst.cliTool,
            alias: inst.cliTool,
            supported: true,
            adapterEnabled: true,
            stored: { state: 'inherit' },
            application: {
              effectiveNext: {
                kind: 'role',
                source: 'system',
                role: {
                  id: 'e2e-role',
                  name: header.roleName,
                  bodyVersion: 1,
                  bodyFingerprint: 'e2e-role-fp',
                },
                injectionFingerprint: 'e2e-role-fp',
              },
              requested: null,
              launched: { id: 'e2e-launch', recordedAt: 1, roleName: header.roleName },
              restartPending: 'no',
            },
          })),
          toolDefaults: [],
        }),
    );
  }
  // This spec registers routes of its own (the detail / list / current-output
  // mocks above), so the #4227 guard judges it by THIS file: a worktree API
  // mock must answer the send's start preview too. `setupSplitTest` already
  // registers it through the fixture; this call makes that explicit and keeps
  // the spec self-contained.
  await mockStartPreview(page);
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
  /** F1: draw every child the 30px title bar can carry. */
  header?: HeaderChildrenOptions;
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
  await mockInstances(page, options.header);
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
 * Issue #4873 r5 T9 / review r3 P2-2 (A): the narrow title bar now fits at
 * some scenes, so the positive precondition is kept by its actual children
 * when they overflow; where they do not, a synthetic non-shrinking probe as
 * wide as the header (>= header.clientWidth) is appended to the title bar row
 * and STAYS THERE for the test body — focus, Tab walk and scrollLeft 0 all run
 * against a genuinely overflowing header. The probe is wider than everything
 * the fit hook can hide, so the hook cannot fold it back. After two frames
 * the overflow is checked again with expect.poll, and every premise test
 * checks it once more at the end of its body.
 */
async function expectHeaderOverflowsPane(
  page: Page,
  splitIndex: number,
  message: string,
): Promise<void> {
  await page.getByTestId(`split-header-${splitIndex}`).evaluate((header) => {
    const actual = header.scrollWidth - header.clientWidth;
    if (actual > 0) return;
    const row = header.querySelector<HTMLElement>('[data-testid^="cli-selector-"]')?.parentElement;
    if (!row) return;
    const width = Math.max(header.clientWidth, 80);
    const probe = document.createElement('button');
    probe.type = 'button';
    probe.setAttribute('data-4485-probe', 'overflow');
    probe.setAttribute('aria-label', 'synthetic overflow probe');
    probe.style.flex = `0 0 ${width}px`;
    probe.style.width = `${width}px`;
    probe.style.height = '18px';
    row.append(probe);
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  await expect.poll(() => headerOverflow(page, splitIndex), { message }).toBeGreaterThan(0);
}

/** The premise must still hold at the end of the test body (P2-2 (A)). */
async function expectHeaderStillOverflows(
  page: Page,
  splitIndex: number,
  message: string,
): Promise<void> {
  expect(await headerOverflow(page, splitIndex), message).toBeGreaterThan(0);
}

/**
 * Focus the first tabbable in the pane, then walk the pane's tabbables with
 * Tab, checking INV-1 / INV-2 at every stop. The list is generated from the
 * live DOM, so a new control in the title bar joins without editing this spec.
 *
 * The walk proves it was not vacuous (review P3-1): every generated element is
 * marked, the marks of the elements focus actually stopped on are collected,
 * and the generated set must all have been visited. The composer is given a
 * character first, so its send button is enabled and therefore tabbable at all.
 */
async function expectTabWalkStaysStill(page: Page, paneIndex: number): Promise<void> {
  const pane = page.getByTestId(`terminal-split-pane-${paneIndex}`);
  await pane.getByTestId('message-input-textarea').fill('walk target');
  await expect(pane.getByTestId('send-message-button')).toBeEnabled();

  const generated = await pane.evaluate(
    (el, { selector, markAttr }) => {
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
      const candidates = Array.from(el.querySelectorAll<HTMLElement>(selector)).filter(
        (candidate) =>
          !(candidate as HTMLButtonElement).disabled &&
          candidate.getAttribute('aria-disabled') !== 'true' &&
          // The selector names every input/button; only an element a Tab can
          // actually stop on belongs to the generated set (an `sr-only` input
          // under a switch carries tabindex="-1").
          candidate.tabIndex >= 0 &&
          visible(candidate),
      );
      candidates.forEach((candidate, index) => candidate.setAttribute(markAttr, String(index)));
      // The walk must start at the head of the FILTERED set (review r2).
      candidates[0]?.focus();
      const describe = (candidate: Element): string => {
        const testId = candidate.getAttribute('data-testid');
        if (testId) return testId;
        const label = candidate.getAttribute('aria-label');
        return `${candidate.tagName.toLowerCase()}${label ? `[aria-label="${label}"]` : ''}`;
      };
      return {
        count: candidates.length,
        testIds: candidates.map(describe),
        focusedFirst: el.contains(document.activeElement),
      };
    },
    { selector: TABBABLE, markAttr: WALK_ATTR },
  );
  expect(generated.count, `tabbables in pane ${paneIndex}`).toBeGreaterThan(0);
  expect(generated.focusedFirst, `first filtered tabbable takes focus`).toBe(true);
  const required = [
    'message-input-textarea',
    'send-message-button',
  ];
  for (const testId of required) {
    expect(generated.testIds, `generated set includes ${testId}`).toContain(testId);
  }

  const visited: number[] = [];
  const stoppedIds: string[] = [];
  for (let step = 0; step <= generated.count; step++) {
    const stopped = await page.evaluate(
      ({ idx, markAttr }) => {
        const target = document.querySelector(`[data-testid="terminal-split-pane-${idx}"]`);
        if (!target || !document.activeElement || !target.contains(document.activeElement)) {
          return { inPane: false, mark: null, testId: null };
        }
        return {
          inPane: true,
          mark: document.activeElement.getAttribute(markAttr),
          testId:
            document.activeElement.getAttribute('data-testid') ??
            `${document.activeElement.tagName.toLowerCase()}${
              document.activeElement.getAttribute('aria-label')
                ? `[aria-label="${document.activeElement.getAttribute('aria-label')}"]`
                : ''
            }`,
        };
      },
      { idx: paneIndex, markAttr: WALK_ATTR },
    );
    // A walk that never started would pass without testing anything; only a
    // later stop (focus left the pane after its last tabbable) is expected.
    expect(stopped.inPane || step > 0, `focus left pane ${paneIndex} before step ${step}`).toBe(
      true,
    );
    if (!stopped.inPane) break;
    expect(stopped.mark, `stop ${step} is one of the generated tabbables`).not.toBeNull();
    visited.push(Number(stopped.mark));
    stoppedIds.push(stopped.testId ?? '<no testid>');
    expect(await horizontalOffsets(page, paneIndex), `step ${step}`).toEqual([]);
    await expectComposerInsidePane(page, paneIndex);
    await page.keyboard.press('Tab');
  }
  // Every generated element must have been stopped on: a Tab that skipped one
  // would otherwise leave that element untested.
  expect(
    [...visited].sort((a, b) => a - b),
    `generated: ${generated.testIds.join(', ')} / stopped: ${stoppedIds.join(', ')}`,
  ).toEqual(Array.from({ length: generated.count }, (_, index) => index));
}

test.describe('A narrow split stays still when its title bar takes focus (Issue #4485)', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'PC-only split surface (chromium only)');
  });

  /*
   * The three-split shares: [0.5, 0.30, 0.20] of the ~1200px splits area,
   * i.e. about 240px for pane 2. Issue #4873 hides the inline search and
   * [maximize] in this narrow title bar (their actions stay in "…"), so the
   * overflow guard below keeps the positive precondition with a synthetic
   * header-wide probe where the actual row fits.
   */
  const NARROW_WIDTHS = [0.5, 0.3, 0.2] as const;

  test('P1: Tab onto the last title-bar tabbable ("…") in a narrow 3-split pane moves nothing (positive)', async ({
    page,
  }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: NARROW_WIDTHS });
    // Guard against a vacuous green: the title bar must really overflow here.
    await expectHeaderOverflowsPane(page, 2, 'title bar 2 overflows its pane');

    // Issue #4873: the inline search / [maximize] are hidden in this narrow
    // row; the last tabbable of the title bar is the "…" menu trigger.
    await page.getByTestId('surface-mode-chat-2').focus();
    await page.keyboard.press('Tab');
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null),
      )
      .toBe('split-more-menu-2');

    expect(await horizontalOffsets(page, 2)).toEqual([]);
    await expectComposerInsidePane(page, 2);
    await expectHeaderStillOverflows(page, 2, 'title bar 2 still overflows after P1');
  });

  test('P2: every tabbable in the narrow pane leaves every box at scrollLeft 0', async ({ page }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: NARROW_WIDTHS });
    await expectHeaderOverflowsPane(page, 2, 'title bar 2 overflows its pane');
    await expectTabWalkStaysStill(page, 2);
    await expectHeaderStillOverflows(page, 2, 'title bar 2 still overflows after P2');
  });

  test('P3: opening "…" and closing it with Esc moves nothing', async ({ page }) => {
    await openSplits(page, { viewport: { width: 1440, height: 900 }, widths: NARROW_WIDTHS });
    await expectHeaderOverflowsPane(page, 2, 'title bar 2 overflows its pane');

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
    await expectHeaderStillOverflows(page, 2, 'title bar 2 still overflows after P3');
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
    await expectHeaderOverflowsPane(page, 2, 'title bar 2 overflows its quarter');
    await expectTabWalkStaysStill(page, 2);
    await expectHeaderStillOverflows(page, 2, 'title bar 2 still overflows after P4');
  });

  test('F1: with every header child, a 3-split [0.5,0.25,0.25] pane still moves nothing', async ({
    page,
  }) => {
    // The Issue's own scene (RCA §4's "header children: all" axis): the judge's
    // 0.25 share at 1440x900, with the model / usage / note / role chips and
    // the End (×) button that a live session adds. Their sources are separate
    // endpoints; `mockInstances`' `header` option turns all of them on.
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: [0.5, 0.25, 0.25],
      header: {
        model: 'claude-opus-4-1-20250805-extended-context',
        usage: { cost: 0.03, tokens: 8500, limit: 200000, percent: 4 },
        note: 'F1 session note',
        roleName: 'Reviewer',
        running: true,
      },
    });
    for (const testId of [
      'split-agent-model-2',
      'split-agent-usage-2',
      'split-session-note-2',
      'split-role-status-2',
      'terminal-end-session-button-2',
    ]) {
      // Attached rather than visible: measured at 302px, model / usage / role
      // are drawn 0px wide (the note chip 8px, End × 18px). What F1 pins is
      // that they are ON the row, so its contents and Tab order are the
      // Issue's scene; the row still overflows (asserted below).
      await expect(page.getByTestId(testId), testId).toBeAttached();
    }
    await expectHeaderOverflowsPane(page, 2, 'title bar 2 overflows its pane');
    await expectTabWalkStaysStill(page, 2);
    await expectHeaderStillOverflows(page, 2, 'title bar 2 still overflows after F1');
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
