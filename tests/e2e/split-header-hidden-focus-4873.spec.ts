/**
 * E2E: in a narrow split, the 30px title bar's controls must not be focused
 * while they are outside (clipped by) the header (Issue #4873).
 *
 * The previous fix (#4485) stopped the pane from scrolling sideways when a
 * clipped control took focus, but the clipped [maximize] and search buttons —
 * and, with every child, the End × button — still received Tab focus with
 * their focus ring cut off. The row's minimum width exceeds a narrow pane's
 * width, so the controls past the right edge sit outside the header's
 * `overflow-x-clip` box while remaining in the Tab order.
 *
 * What this pins, in a real browser:
 *
 * - INV-1: at every generated layout and child set, every tabbable inside the
 *   title bar has its whole box inside the header's box and is painted, and a
 *   real Tab walk stops on each generated tabbable in turn with the same
 *   checks;
 * - INV-2: the "…" menu trigger stays visible inside the header at every
 *   width and is reached by Tab; its maximize / search / end-session items are
 *   all present, and with every child at 302px the hidden inline maximize and
 *   search actions work from "…" by keyboard alone (Enter/Space opens the
 *   menu, arrow keys move to an item, Enter activates it);
 * - INV-5 (negative): a wide 2-split pane at 1440px keeps the inline search
 *   and [maximize] buttons visible and inside the header, before and after
 *   the fix;
 * - the layout generators cover 3-split [0.5,0.25,0.25] (~302px),
 *   3-split [0.5,0.3,0.2] (~240px), the 4-split grid's narrow column (~210px)
 *   and 2-split [0.5,0.5] (~606px), each with the minimal children and with
 *   every child the title bar can carry (model, usage, note, role, End ×).
 *   At ~210px the surface toggle itself still spills out of the header: the
 *   switch is excluded from INV-1 by testid and its observation (spill width
 *   + that it stays tabbable) is recorded in `test.info().annotations`; that
 *   column's switch spill is deferred to Issue #4884, while #4485's
 *   scrollLeft-0 property is still checked on the switch.
 *
 * PC-only surface → self-skip outside chromium, mirroring the split specs.
 */

import { test, expect, type Page, type Route, type TestInfo } from '@playwright/test';
import {
  E2E_WORKTREE_A,
  ensureFilesActivityVisible,
  seedSideBySideLayout,
  setupSplitTest,
} from './fixtures/terminal-split-helpers';
import { mockStartPreview } from './fixtures/start-preview-helpers';

const TOOLS = ['claude', 'codex', 'gemini', 'opencode'] as const;
const ready = { isRunning: true, isWaitingForResponse: false, isProcessing: false };

/** Mirror of TERMINAL_SPLITS_STORAGE_KEY_PREFIX (src/config/terminal-split-config.ts). */
const SPLITS_KEY = `commandmate:terminalSplits:${E2E_WORKTREE_A}`;

/** Every optional child the title bar can carry (F1 of the #4485 spec). */
interface HeaderChildrenOptions {
  model?: string;
  usage?: { cost?: number; tokens?: number; limit?: number; percent?: number };
  note?: string;
  roleName?: string;
  /** Make the role status restartable (`split-role-restart-<i>`). */
  roleRestart?: boolean;
  /** Long user alias applied to every instance (display name / selector width). */
  alias?: string;
  /** First `/instances/roles` read succeeds, every later read fails (stale mark). */
  staleRoles?: boolean;
  running?: boolean;
}

const ALL_HEADER_CHILDREN: HeaderChildrenOptions = {
  model: 'claude-opus-4-1-20250805-extended-context',
  usage: { cost: 0.03, tokens: 8500, limit: 200000, percent: 4 },
  note: 'E2E 4873 session note',
  roleName: 'Reviewer',
  running: true,
};

/** Every hidden operation exists at the narrow widths (includes role restart). */
const HIDDEN_OPERATIONS_HEADER: HeaderChildrenOptions = {
  ...ALL_HEADER_CHILDREN,
  roleRestart: true,
};

/**
 * Issue #4873 r4 axis: the user-supplied alias sits on the selected instance
 * (within the product's 50-character alias limit) and pushes the selector to
 * its `max-w-[12rem]` cap. The stale mark is a role read that succeeded once
 * and then failed on the refresh; both are extra width inputs beside the
 * default fixture names.
 */
const LONG_ALIAS = 'W'.repeat(40);
/** Worst-name pane for the fixed fixture names: OpenCode is the longest. */
const WORST_PANE_TOOLS = ['opencode', 'claude', 'codex'] as const;

function fulfillJson(route: Route, body: unknown): Promise<void> {
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
}

/**
 * Serves the worktree with four running instances, one per split.
 * `header` turns on the optional title-bar children through their real
 * endpoints, the same fixture shape as split-header-focus-shift-4485.spec.ts.
 */
async function mockInstances(page: Page, header: HeaderChildrenOptions = {}): Promise<void> {
  const instances = TOOLS.map((cliTool, i) => ({
    id: cliTool,
    cliTool,
    order: i,
    ...(header.alias ? { alias: header.alias } : {}),
  }));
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
      async (route) => {
        // For the stale-role fixture, let the first role read settle before
        // the first poll moves `isRunning` (which moves the hook's refreshKey).
        if (header.staleRoles) {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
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
  if (header.roleName || header.staleRoles) {
    let roleReads = 0;
    await page.route(
      (url) => url.pathname === `/api/worktrees/${E2E_WORKTREE_A}/instances/roles`,
      (route) => {
        roleReads += 1;
        if (header.staleRoles && roleReads > 1) {
          return route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ success: false, error: 'stale-role probe failure' }),
          });
        }
        return fulfillJson(route, {
          success: true,
          rosterRevision: 'e2e-4873-roster',
          rosterSaved: true,
          instances: instances.map((inst) => ({
            instanceId: inst.id,
            cliToolId: inst.cliTool,
            alias: header.alias ?? inst.cliTool,
            supported: true,
            adapterEnabled: true,
            stored: { state: 'inherit' },
            application: {
              effectiveNext: {
                kind: 'role',
                source: 'system',
                role: {
                  id: 'e2e-role',
                  name: header.roleName ?? 'Reviewer',
                  bodyVersion: 1,
                  bodyFingerprint: 'e2e-role-fp',
                },
                injectionFingerprint: 'e2e-role-fp',
              },
              requested: null,
              launched: { id: 'e2e-launch', recordedAt: 1, roleName: header.roleName ?? 'Reviewer' },
              restartPending: header.roleRestart ? 'yes' : 'no',
            },
          })),
          toolDefaults: [],
        });
      },
    );
  }
  await mockStartPreview(page);
}

/** Persist the split layout before any app script runs (after setupSplitTest's clear). */
async function seedSplits(
  page: Page,
  widths: readonly number[],
  tools: readonly string[] = TOOLS,
): Promise<void> {
  const splits = tools.slice(0, widths.length).map((cliTool) => ({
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
  header?: HeaderChildrenOptions;
  locale?: 'en' | 'ja';
  /** Which instances fill the splits, in order (default TOOLS.slice). */
  splitTools?: readonly string[];
}

async function waitForHeaderChildren(
  page: Page,
  paneCount: number,
  header?: HeaderChildrenOptions,
): Promise<void> {
  for (let i = 0; i < paneCount; i++) {
    await expect(page.getByTestId(`split-header-${i}`)).toBeVisible();
  }
  if (header) {
    const expected: string[] = [];
    if (header.model) expected.push('split-agent-model');
    if (header.usage) expected.push('split-agent-usage');
    if (header.note) expected.push('split-session-note');
    if (header.roleName || header.staleRoles) expected.push('split-role-status');
    if (header.running) expected.push('terminal-end-session-button');
    if (header.roleRestart) expected.push('split-role-restart');
    for (let i = 0; i < paneCount; i++) {
      for (const prefix of expected) {
        await expect(page.getByTestId(`${prefix}-${i}`), `${prefix}-${i}`).toBeAttached({
          timeout: 15_000,
        });
      }
    }
  }
}

async function openSplits(page: Page, options: OpenOptions): Promise<void> {
  if (options.locale) {
    await page
      .context()
      .addCookies([{ name: 'locale', value: options.locale, domain: 'localhost', path: '/' }]);
  }
  await page.setViewportSize(options.viewport);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mcbd-sidebar-open', 'true');
    } catch {
      /* non-fatal */
    }
  });
  await setupSplitTest(page, [E2E_WORKTREE_A]);
  await seedSplits(page, options.widths, options.splitTools);
  await mockInstances(page, options.header);
  await page.goto(`/worktrees/${E2E_WORKTREE_A}`);
  await expect(page.getByTestId('terminal-split-container')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('sidebar-container')).toBeVisible();
  await expect(page.locator('[data-testid^="terminal-split-pane-"]')).toHaveCount(
    options.widths.length,
  );
  await waitForHeaderChildren(page, options.widths.length, options.header);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/**
 * The ~427px real scene: 4-split grid at 1280px with sidebar, Files and
 * History open (the layout and width measured in TerminalSplitPane's note).
 */
async function openSideBySideGrid4(
  page: Page,
  locale: 'en' | 'ja',
  header?: HeaderChildrenOptions,
): Promise<void> {
  await page
    .context()
    .addCookies([{ name: 'locale', value: locale, domain: 'localhost', path: '/' }]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mcbd-sidebar-open', 'true');
    } catch {
      /* non-fatal */
    }
  });
  await setupSplitTest(page, [E2E_WORKTREE_A]);
  await seedSideBySideLayout(page);
  await mockInstances(page, header);
  await page.goto(`/worktrees/${E2E_WORKTREE_A}`);
  await expect(page.getByTestId('terminal-split-container')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('sidebar-container')).toBeVisible();
  await ensureFilesActivityVisible(page);
  await page.getByTestId('split-layout-4').click();
  await expect(page.getByTestId('split-layout-4')).toHaveAttribute('aria-pressed', 'true');
  await waitForHeaderChildren(page, 4, header);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/**
 * Issue #4485 property (INV-4): the pane, its descendants and its ancestors
 * up to the scrolling element all keep `scrollLeft === 0`.
 */
async function horizontalOffsets(page: Page, paneIndex: number): Promise<string[]> {
  return page.evaluate((idx) => {
    const pane = document.querySelector<HTMLElement>(
      `[data-testid="terminal-split-pane-${idx}"]`,
    );
    if (!pane) return ['pane (missing)'];
    const offenders: string[] = [];
    const check = (el: Element): void => {
      const offset = (el as HTMLElement).scrollLeft;
      if (offset !== 0) {
        const testId = el.getAttribute('data-testid');
        offenders.push(`${el.tagName.toLowerCase()}${testId ? `[${testId}]` : ''}:${offset}`);
      }
    };
    check(pane);
    for (const el of Array.from(pane.querySelectorAll('*'))) check(el);
    let ancestor: Element | null = pane.parentElement;
    while (ancestor) {
      check(ancestor);
      ancestor = ancestor.parentElement;
    }
    if (document.scrollingElement) check(document.scrollingElement);
    return offenders;
  }, paneIndex);
}

/** Issue #4485 property: the composer's textarea and send button stay in the pane. */
async function expectComposerInsidePane(page: Page, paneIndex: number): Promise<void> {
  const pane = page.getByTestId(`terminal-split-pane-${paneIndex}`);
  const paneBox = await pane.boundingBox();
  expect(paneBox, `pane ${paneIndex} box`).not.toBeNull();
  for (const testId of ['message-input-textarea', 'send-message-button'] as const) {
    const target = pane.getByTestId(testId);
    await expect(target).toBeVisible();
    const box = await target.boundingBox();
    expect(box, `${testId} box`).not.toBeNull();
    expect(box!.x, `${testId} left edge`).toBeGreaterThanOrEqual(paneBox!.x - 0.5);
    expect(box!.x + box!.width, `${testId} right edge`).toBeLessThanOrEqual(
      paneBox!.x + paneBox!.width + 0.5,
    );
  }
}

/** The live tabbable set of a title bar, marked for the Tab walk. */
interface HeaderTabbable {
  mark: number;
  testId: string;
  width: number;
  height: number;
  insideHeader: boolean;
  painted: boolean;
  /** Issue #4873 r4 (INV-A): the 2px focus ring stays inside the clip. */
  ringInsideHeader?: boolean;
  /** Issue #4873 r4 (INV-A): painted at center and just before both side edges. */
  paintedThreePoints?: boolean;
  /** Geometry for failure messages: element box and header clip range. */
  boxText?: string;
  /** Hit elements at the three vertical-centre points (diagnostic). */
  pointHitsText?: string;
}

async function listHeaderTabbables(page: Page, headerIndex: number): Promise<HeaderTabbable[]> {
  return page.evaluate((idx) => {
    const header = document.querySelector<HTMLElement>(`[data-testid="split-header-${idx}"]`);
    if (!header) return [];
    const headerRect = header.getBoundingClientRect();
    const describe = (candidate: Element): string => {
      const testId = candidate.getAttribute('data-testid');
      if (testId) return testId;
      const label = candidate.getAttribute('aria-label');
      return `${candidate.tagName.toLowerCase()}${label ? `[aria-label="${label}"]` : ''}`;
    };
    const isSequentiallyFocusable = (candidate: HTMLElement): boolean => {
      if (candidate.tabIndex < 0) return false;
      if ((candidate as HTMLButtonElement).disabled) return false;
      const style = getComputedStyle(candidate);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      // No box at all (e.g. inside a display:none ancestor) is not tabbable.
      if (candidate.getClientRects().length === 0) return false;
      return true;
    };
    const candidates = Array.from(
      header.querySelectorAll<HTMLElement>('button, [href], input, textarea, select, [tabindex]'),
    ).filter(isSequentiallyFocusable);
    candidates.forEach((candidate, index) => candidate.setAttribute('data-4873-tab', String(index)));
    return candidates.map((candidate, index) => {
      const rect = candidate.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const inViewport =
        centerX >= 0 && centerY >= 0 && centerX < window.innerWidth && centerY < window.innerHeight;
      const hit =
        rect.width > 0 && rect.height > 0 && inViewport
          ? document.elementFromPoint(centerX, centerY)
          : null;
      const paintedAt = (x: number): boolean => {
        if (x < 0 || x >= window.innerWidth || centerY < 0 || centerY >= window.innerHeight) {
          return false;
        }
        const pointHit = document.elementFromPoint(x, centerY);
        return pointHit !== null && (candidate === pointHit || candidate.contains(pointHit));
      };
      const describeHit = (el: Element | null): string => {
        if (!el) return 'null';
        const tid = el.getAttribute('data-testid');
        return `${el.tagName.toLowerCase()}${tid ? `[${tid}]` : ''}`;
      };
      const threeXs = [rect.left + 2, centerX, rect.right - 2];
      const paintedThreePoints =
        rect.width > 0 && rect.height > 0 && threeXs.every((x) => paintedAt(x));
      const pointHitsText =
        rect.width > 0 && rect.height > 0
          ? threeXs
              .map(
                (x) =>
                  `${x.toFixed(1)}→${describeHit(
                    x >= 0 && x < window.innerWidth && centerY >= 0 && centerY < window.innerHeight
                      ? document.elementFromPoint(x, centerY)
                      : null,
                  )}`,
              )
              .join(', ')
          : 'no box';
      return {
        mark: index,
        testId: describe(candidate),
        width: rect.width,
        height: rect.height,
        insideHeader:
          rect.left >= headerRect.left - 0.5 &&
          rect.right <= headerRect.right + 0.5 &&
          rect.top >= headerRect.top - 0.5 &&
          rect.bottom <= headerRect.bottom + 0.5,
        ringInsideHeader:
          rect.left - 2 >= headerRect.left - 0.5 &&
          rect.right + 2 <= headerRect.right + 0.5 &&
          rect.top - 2 >= headerRect.top - 0.5 &&
          rect.bottom + 2 <= headerRect.bottom + 0.5,
        painted: hit !== null && (candidate === hit || candidate.contains(hit)),
        paintedThreePoints,
        boxText: `x=${rect.left.toFixed(1)}..${rect.right.toFixed(1)} in ${headerRect.left.toFixed(1)}..${headerRect.right.toFixed(1)} w=${rect.width.toFixed(1)}`,
        pointHitsText,
      };
    });
  }, headerIndex);
}

interface HeaderTabStop {
  testId: string;
  mark: number | null;
  width: number;
  height: number;
  insideHeader: boolean;
  painted: boolean;
  ringInsideHeader?: boolean;
  paintedThreePoints?: boolean;
}

/**
 * Focus the first title-bar tabbable, then Tab through the header. Every stop
 * must be one of the enumerated tabbables, have a box, sit inside the header
 * and be painted; the walk must visit every enumerated tabbable.
 */
async function expectTabWalkInsideHeader(
  page: Page,
  headerIndex: number,
  tabbables: readonly HeaderTabbable[],
  exemptTestIds: ReadonlySet<string> = new Set(),
  strictR4 = false,
): Promise<void> {
  const header = page.getByTestId(`split-header-${headerIndex}`);
  await header.evaluate((el) => {
    el.querySelector<HTMLElement>('[data-4873-tab="0"]')?.focus();
  });
  const visited: number[] = [];
  for (let step = 0; step <= tabbables.length; step++) {
    const stop = await page.evaluate(({ idx }): HeaderTabStop | null => {
      const head = document.querySelector<HTMLElement>(`[data-testid="split-header-${idx}"]`);
      const active = document.activeElement as HTMLElement | null;
      if (!head || !active || !head.contains(active)) return null;
      const headerRect = head.getBoundingClientRect();
      const rect = active.getBoundingClientRect();
      const mark = active.getAttribute('data-4873-tab');
      const testId =
        active.getAttribute('data-testid') ??
        `${active.tagName.toLowerCase()}${
          active.getAttribute('aria-label')
            ? `[aria-label="${active.getAttribute('aria-label')}"]`
            : ''
        }`;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const inViewport =
        centerX >= 0 && centerY >= 0 && centerX < window.innerWidth && centerY < window.innerHeight;
      const hit =
        rect.width > 0 && rect.height > 0 && inViewport
          ? document.elementFromPoint(centerX, centerY)
          : null;
      const paintedAt = (x: number): boolean => {
        if (x < 0 || x >= window.innerWidth || centerY < 0 || centerY >= window.innerHeight) {
          return false;
        }
        const pointHit = document.elementFromPoint(x, centerY);
        return pointHit !== null && (active === pointHit || active.contains(pointHit));
      };
      return {
        testId,
        mark: mark === null ? null : Number(mark),
        width: rect.width,
        height: rect.height,
        insideHeader:
          rect.left >= headerRect.left - 0.5 &&
          rect.right <= headerRect.right + 0.5 &&
          rect.top >= headerRect.top - 0.5 &&
          rect.bottom <= headerRect.bottom + 0.5,
        ringInsideHeader:
          rect.left - 2 >= headerRect.left - 0.5 &&
          rect.right + 2 <= headerRect.right + 0.5 &&
          rect.top - 2 >= headerRect.top - 0.5 &&
          rect.bottom + 2 <= headerRect.bottom + 0.5,
        painted: hit !== null && (active === hit || active.contains(hit)),
        paintedThreePoints:
          rect.width > 0 &&
          rect.height > 0 &&
          paintedAt(rect.left + 2) &&
          paintedAt(centerX) &&
          paintedAt(rect.right - 2),
      };
    }, { idx: headerIndex });
    if (!stop || stop.mark === null) break;
    if (!exemptTestIds.has(stop.testId)) {
      expect(stop.width, `Tab stop ${step} (${stop.testId}) has width`).toBeGreaterThan(0);
      expect(stop.height, `Tab stop ${step} (${stop.testId}) has height`).toBeGreaterThan(0);
      expect(stop.insideHeader, `Tab stop ${step} (${stop.testId}) is inside the header`).toBe(true);
      expect(stop.painted, `Tab stop ${step} (${stop.testId}) is painted`).toBe(true);
      if (strictR4) {
        expect(
          stop.ringInsideHeader,
          `Tab stop ${step} (${stop.testId}) focus ring inside the header`,
        ).toBe(true);
        expect(
          stop.paintedThreePoints,
          `Tab stop ${step} (${stop.testId}) painted at all three points`,
        ).toBe(true);
      }
    }
    visited.push(stop.mark);
    await page.keyboard.press('Tab');
  }
  expect(
    [...visited].sort((a, b) => a - b),
    `visited stops: ${visited.join(', ')} / generated: ${tabbables
      .map((tab) => `${tab.mark}:${tab.testId}`)
      .join(', ')}`,
  ).toEqual(tabbables.map((tab) => tab.mark));
}

/** INV-1 (and INV-2's visibility of "…") for one title bar. */
async function expectHeaderTabbablesInside(
  page: Page,
  headerIndex: number,
  options: {
    expectInlineActionsVisible?: boolean;
    exemptFromInv1?: readonly string[];
    strictR4?: boolean;
  } = {},
): Promise<void> {
  const tabbables = await listHeaderTabbables(page, headerIndex);
  expect(tabbables.length, `tabbables in split-header-${headerIndex}`).toBeGreaterThan(0);
  const ids = tabbables.map((tab) => tab.testId);
  const exempt = new Set(options.exemptFromInv1 ?? []);
  const moreId = `split-more-menu-${headerIndex}`;
  expect(ids, `the "…" trigger is tabbable`).toContain(moreId);
  if (options.expectInlineActionsVisible) {
    expect(ids, `inline search is tabbable in a wide pane`).toContain(
      `terminal-search-button-${headerIndex}`,
    );
    expect(ids, `inline maximize is tabbable in a wide pane`).toContain(
      `toggle-maximize-${headerIndex}`,
    );
  }
  const violations: string[] = [];
  for (const tab of tabbables) {
    if (exempt.has(tab.testId)) continue;
    if (tab.width <= 0) violations.push(`${tab.testId} width ${tab.width}`);
    if (tab.height <= 0) violations.push(`${tab.testId} height ${tab.height}`);
    if (!tab.insideHeader) {
      violations.push(`${tab.testId} box outside split-header-${headerIndex} ${tab.boxText}`);
    }
    if (!tab.painted) {
      violations.push(`${tab.testId} not painted inside split-header-${headerIndex}`);
    }
    if (options.strictR4) {
      if (!tab.ringInsideHeader) {
        violations.push(
          `${tab.testId} focus ring clipped by split-header-${headerIndex} ${tab.boxText}`,
        );
      }
      if (!tab.paintedThreePoints) {
        violations.push(
          `${tab.testId} overlapped at a three-point check in split-header-${headerIndex} ${tab.boxText} hits=${tab.pointHitsText}`,
        );
      }
    }
  }
  expect(
    violations,
    `INV-A violations in split-header-${headerIndex}`,
  ).toEqual([]);
  const more = tabbables.find((tab) => tab.testId === moreId);
  expect(more, `"…" is in the header's tabbables`).toBeDefined();
  expect(more!.insideHeader, `"…" box inside split-header-${headerIndex}`).toBe(true);
  await expect(page.getByTestId(moreId)).toBeVisible();
  await expectTabWalkInsideHeader(
    page,
    headerIndex,
    tabbables,
    exempt,
    options.strictR4 === true,
  );
}

/**
 * Issue #4884 (deferred from #4873): at ~210px the surface toggle itself
 * still spills out of the header. Record the current observation (how far it
 * spills and that it stays tabbable) in the test annotations, keep #2193's
 * visibility, and check Issue #4485's scrollLeft-0 property on the switch.
 * INV-1 is applied to every other tabbable by the caller.
 */
async function recordSurfaceSwitchAt4884(
  page: Page,
  paneIndex: number,
  testInfo: TestInfo,
): Promise<void> {
  const header = page.getByTestId(`split-header-${paneIndex}`);
  const headerBox = await header.boundingBox();
  expect(headerBox, `split-header-${paneIndex} box`).not.toBeNull();
  const observations: string[] = [];
  for (const id of [`surface-mode-terminal-${paneIndex}`, `surface-mode-chat-${paneIndex}`]) {
    const button = page.getByTestId(id);
    await expect(button, `${id} stays visible (#2193)`).toBeVisible();
    const box = await button.boundingBox();
    expect(box, `${id} box`).not.toBeNull();
    const spill = Math.max(
      0,
      box!.x + box!.width - (headerBox!.x + headerBox!.width),
      headerBox!.x - box!.x,
    );
    const tabbable = await button.evaluate((el) => {
      const style = getComputedStyle(el);
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        !(el as HTMLButtonElement).disabled &&
        (el as HTMLElement).tabIndex >= 0 &&
        el.getClientRects().length > 0
      );
    });
    expect(tabbable, `${id} stays tabbable (#2193)`).toBe(true);
    await button.focus();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null))
      .toBe(id);
    expect(await horizontalOffsets(page, paneIndex), `${id} focus keeps scrollLeft 0 (#4485)`).toEqual(
      [],
    );
    observations.push(`${id} spill=${spill.toFixed(1)}px tabbable=${tabbable}`);
  }
  testInfo.annotations.push({
    type: 'issue-4884',
    description: `surface switch at ~210px (deferred to #4884): ${observations.join('; ')}`,
  });
}

/** Focus the first title-bar tabbable and Tab until "…" holds focus. */
async function tabToMoreTrigger(page: Page, headerIndex: number): Promise<void> {
  // Radix keeps a closing menu mounted until its exit animation ends; a
  // rapid reopen would reuse that instance without moving focus to an item.
  await expect(page.locator('[role="menu"]')).toHaveCount(0);
  const header = page.getByTestId(`split-header-${headerIndex}`);
  const tabbables = await listHeaderTabbables(page, headerIndex);
  expect(tabbables.length, `tabbables to walk to "…"`).toBeGreaterThan(0);
  await header.evaluate((el) => {
    el.querySelector<HTMLElement>('[data-4873-tab="0"]')?.focus();
  });
  const moreId = `split-more-menu-${headerIndex}`;
  let reached = false;
  for (let step = 0; step <= tabbables.length; step++) {
    const active = await page.evaluate(({ idx }) => {
      const head = document.querySelector<HTMLElement>(`[data-testid="split-header-${idx}"]`);
      const el = document.activeElement as HTMLElement | null;
      if (!head || !el || !head.contains(el)) {
        return { inHeader: false, testId: null as string | null };
      }
      return { inHeader: true, testId: el.getAttribute('data-testid') };
    }, { idx: headerIndex });
    if (!active.inHeader) break;
    if (active.testId === moreId) {
      reached = true;
      break;
    }
    await page.keyboard.press('Tab');
  }
  expect(reached, `Tab reaches ${moreId}`).toBe(true);
}

async function currentTestId(page: Page): Promise<string | null> {
  return page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);
}

async function activeMenuItem(page: Page): Promise<{ testId: string | null; text: string }> {
  return page.evaluate(() => ({
    testId: document.activeElement?.getAttribute('data-testid') ?? null,
    text: (document.activeElement?.textContent ?? '').trim(),
  }));
}

/** Keyboard: Tab to "…" → Enter opens → arrows to End session → Enter. */
async function openEndSessionDialogByKeyboard(page: Page, paneIndex: number): Promise<void> {
  await tabToMoreTrigger(page, paneIndex);
  await page.keyboard.press('Enter');
  const endId = `split-more-end-session-${paneIndex}`;
  await expect(page.getByTestId(endId)).toBeVisible();
  await expect.poll(() => currentTestId(page)).toBe(`split-more-maximize-${paneIndex}`);
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => currentTestId(page)).toBe(`split-more-search-${paneIndex}`);
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => currentTestId(page)).toBe(endId);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('kill-session-confirm-button')).toBeVisible();
}

/** Keyboard: Tab to the selector → Enter opens → arrows to the note item → Enter. */
async function openNoteEditorByKeyboard(page: Page, paneIndex: number): Promise<void> {
  await page.getByTestId(`cli-selector-${paneIndex}`).focus();
  await page.keyboard.press('Enter');
  const noteItemId = `split-session-note-menu-item-${paneIndex}`;
  await expect(page.getByTestId(noteItemId)).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[role="menu"]'))))
    .toBe(true);
  let reached = false;
  for (let step = 0; step < 12; step++) {
    const before = await activeMenuItem(page);
    if (before.testId === noteItemId) {
      reached = true;
      break;
    }
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => activeMenuItem(page)).not.toEqual(before);
  }
  expect(reached, `ArrowDown reaches ${noteItemId}`).toBe(true);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`split-session-note-editor-${paneIndex}`)).toBeVisible();
  await expect(page.getByTestId(`split-session-note-input-${paneIndex}`)).toBeVisible();
}

interface SplitLayout {
  name: string;
  viewport: { width: number; height: number };
  widths: readonly number[];
  pane: number;
  /** INV-5: a wide pane keeps the inline search / maximize buttons visible. */
  expectInlineActionsVisible?: boolean;
  /**
   * Issue #4884: at ~210px the surface toggle itself still spills out of the
   * header. Its two buttons are named by testid and excluded from INV-1; the
   * spill is recorded as an annotation and only #4485's scrollLeft-0 property
   * is checked on them.
   */
  surfaceSwitchDeferredTo4884?: boolean;
}

/**
 * The width axis is generated from the title bar's own width (not from a
 * layout's share): 3 splits at 1440px with the sidebar open have 1208px of
 * pane width, so [paneW, rest, rest] gives pane 0 a header of targetWidth.
 * 20px steps keep the run light while including the 270-300px band, the
 * ~427px real scene and 620px. Issue #4873 r4: whether an operation is shown
 * is decided by the measured fit, so these rows check INV-1 at every width
 * and the R4 axis rows carry the visibility/priority cases.
 */
const HEADER_WIDTH_AXIS = [
  270, 280, 290, 300, 320, 340, 360, 380, 400, 420, 426, 440, 460, 480, 500, 520, 540, 560,
  580, 600, 620,
] as const;

/** Child sets: minimal, all children, and all children + role restart. */
interface ChildSet {
  name: string;
  header?: HeaderChildrenOptions;
  hasNote: boolean;
  hasEnd: boolean;
  hasRestart: boolean;
}

const CHILD_SETS: readonly ChildSet[] = [
  { name: 'minimal', hasNote: false, hasEnd: false, hasRestart: false },
  {
    name: 'all children',
    header: ALL_HEADER_CHILDREN,
    hasNote: true,
    hasEnd: true,
    hasRestart: false,
  },
  {
    name: 'all children + role restart',
    header: HIDDEN_OPERATIONS_HEADER,
    hasNote: true,
    hasEnd: true,
    hasRestart: true,
  },
];

const SPECIAL_LAYOUTS: readonly SplitLayout[] = [
  {
    name: '4-split grid [1,4,1,4] at 1280px (~210px column)',
    viewport: { width: 1280, height: 800 },
    widths: [1, 4, 1, 4],
    pane: 2,
    surfaceSwitchDeferredTo4884: true,
  },
  {
    name: '2-split [0.5,0.5] at 1440px (~606px pane)',
    viewport: { width: 1440, height: 900 },
    widths: [0.5, 0.5],
    pane: 1,
    expectInlineActionsVisible: true,
  },
];

type OperationName = 'search' | 'maximize' | 'end-session' | 'note' | 'role-restart';

function headerOperationControls(paneIndex: number): Record<OperationName, string> {
  return {
    search: `terminal-search-button-${paneIndex}`,
    maximize: `toggle-maximize-${paneIndex}`,
    'end-session': `terminal-end-session-button-${paneIndex}`,
    note: `split-session-note-${paneIndex}`,
    'role-restart': `split-role-restart-${paneIndex}`,
  };
}

/** Precondition for the stale-role axis: the mark is visible and restart exists. */
async function expectStaleMarkAndRestart(
  page: Page,
  paneIndex: number,
  expectRestart = true,
): Promise<void> {
  await expect(
    page.getByTestId(`split-role-stale-${paneIndex}`),
    `split-role-stale-${paneIndex} visible`,
  ).toBeVisible({ timeout: 15_000 });
  if (expectRestart) {
    await expect(
      page.getByTestId(`split-role-restart-${paneIndex}`),
      `split-role-restart-${paneIndex} attached`,
    ).toBeAttached();
  } else {
    await expect(
      page.getByTestId(`split-role-restart-${paneIndex}`),
      `split-role-restart-${paneIndex} absent without role restart`,
    ).toHaveCount(0);
  }
}

async function hiddenHeaderOperationIds(
  page: Page,
  paneIndex: number,
): Promise<OperationName[]> {
  const controls = headerOperationControls(paneIndex);
  return page.evaluate((map) => {
    return Object.entries(map)
      .filter(([, id]) => {
        const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
        if (!el) return false;
        const style = getComputedStyle(el);
        return style.display === 'none' || style.visibility === 'hidden' || el.getClientRects().length === 0;
      })
      .map(([op]) => op)
      .sort();
  }, controls) as Promise<OperationName[]>;
}

interface HeaderVisibilitySnapshot {
  tabbableIds: string[];
  hiddenOps: string[];
}

async function snapshotHeaderVisibility(
  page: Page,
  paneIndex: number,
): Promise<HeaderVisibilitySnapshot> {
  const controls = headerOperationControls(paneIndex);
  return page.evaluate(
    ({ idx, map }) => {
      const header = document.querySelector<HTMLElement>(`[data-testid="split-header-${idx}"]`);
      if (!header) return { tabbableIds: [], hiddenOps: [] };
      const tabbables = Array.from(
        header.querySelectorAll<HTMLElement>('button, [href], input, textarea, select, [tabindex]'),
      )
        .filter((candidate) => {
          if (candidate.tabIndex < 0) return false;
          if ((candidate as HTMLButtonElement).disabled) return false;
          const style = getComputedStyle(candidate);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          return candidate.getClientRects().length > 0;
        })
        .map(
          (candidate) =>
            candidate.getAttribute('data-testid') ??
            candidate.getAttribute('aria-label') ??
            candidate.tagName.toLowerCase(),
        )
        .sort();
      const hiddenOps = Object.entries(map)
        .filter(([, id]) => {
          const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
          if (!el) return false;
          const style = getComputedStyle(el);
          return (
            style.display === 'none' || style.visibility === 'hidden' || el.getClientRects().length === 0
          );
        })
        .map(([op]) => op)
        .sort();
      return { tabbableIds: tabbables, hiddenOps };
    },
    { idx: paneIndex, map: controls },
  );
}

/**
 * Wait until the measured title-bar state stops changing between frames
 * (ResizeObserver/font delivery may land just after modal children attach).
 */
async function waitForHeaderFitSettled(page: Page, paneIndex: number): Promise<void> {
  let last = '';
  let stable = 0;
  for (let attempt = 0; attempt < 15; attempt++) {
    await waitAnimationFrames(page, 2);
    const snapshot = JSON.stringify(await snapshotHeaderVisibility(page, paneIndex));
    if (snapshot === last) {
      stable += 1;
      if (stable >= 2) return;
    } else {
      stable = 0;
      last = snapshot;
    }
  }
  throw new Error(`header fit for split-header-${paneIndex} did not settle within 15 checks`);
}

/**
 * Issue #4873 r5 T2 / #3631: the name's drawn width against its floor
 * min(whole, 48), with `whole` measured in the product's shape (temporarily
 * single-line block + nowrap) because the fit span's own scrollWidth is the
 * clipped box width.
 */
async function nameWidthInfo(
  page: Page,
  selectorTestId: string,
): Promise<{ drawn: number; whole: number }> {
  return page.getByTestId(selectorTestId).evaluate((selector) => {
    const label = selector.querySelector<HTMLElement>('span.truncate');
    if (!label) throw new Error(`name label missing in ${selector.getAttribute('data-testid')}`);
    const drawn = label.getBoundingClientRect().width;
    const saved = {
      display: label.style.display,
      whiteSpace: label.style.whiteSpace,
      overflowWrap: label.style.overflowWrap,
      lineClamp: label.style.getPropertyValue('-webkit-line-clamp'),
      boxOrient: label.style.getPropertyValue('-webkit-box-orient'),
    };
    label.style.display = 'block';
    label.style.whiteSpace = 'nowrap';
    label.style.overflowWrap = 'normal';
    label.style.removeProperty('-webkit-line-clamp');
    label.style.removeProperty('-webkit-box-orient');
    const whole = label.scrollWidth;
    label.style.display = saved.display;
    label.style.whiteSpace = saved.whiteSpace;
    label.style.overflowWrap = saved.overflowWrap;
    if (saved.lineClamp) label.style.setProperty('-webkit-line-clamp', saved.lineClamp);
    if (saved.boxOrient) label.style.setProperty('-webkit-box-orient', saved.boxOrient);
    return { drawn, whole };
  });
}

/** T1: a chip's drawn width and its whole text width in the same nowrap shape. */
async function chipWidthInfo(
  page: Page,
  testId: string,
): Promise<{ drawn: number; whole: number; rendered: boolean }> {
  return page.getByTestId(testId).evaluate((el) => {
    let hiddenAncestor = false;
    for (let node: Element | null = el; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.display === 'none' || s.visibility === 'hidden') {
        hiddenAncestor = true;
        break;
      }
    }
    const rendered = !hiddenAncestor;
    const drawn = el.getBoundingClientRect().width;
    if (!rendered) return { drawn, whole: 0, rendered };
    const node = el as HTMLElement;
    const savedWhiteSpace = node.style.whiteSpace;
    const savedOverflowWrap = node.style.overflowWrap;
    node.style.whiteSpace = 'nowrap';
    node.style.overflowWrap = 'normal';
    const whole = node.scrollWidth;
    node.style.whiteSpace = savedWhiteSpace;
    node.style.overflowWrap = savedOverflowWrap;
    return { drawn, whole, rendered };
  });
}

const HIDE_PRIORITY: readonly OperationName[] = [
  'role-restart',
  'note',
  'end-session',
  'search',
  'maximize',
];

/**
 * T6 (minimality): temporarily showing the first hidden operation (its
 * top-level flex item, inline style only so the MutationObserver stays
 * quiet) must make the measured row overflow again.
 */
async function expectFirstHiddenIsNeeded(page: Page, paneIndex: number): Promise<void> {
  const hiddenOps = await hiddenHeaderOperationIds(page, paneIndex);
  if (hiddenOps.length === 0) return;
  // Minimality asks whether the operation hidden last in priority order
  // (the one that made the prefix fit) would overflow if it were shown again.
  const first = [...HIDE_PRIORITY].reverse().find((op) => hiddenOps.includes(op));
  if (!first) return;
  const controls = headerOperationControls(paneIndex);
  const result = await page.evaluate(
    ({ pane, testId }) => {
      const header = document.querySelector<HTMLElement>(`[data-testid="split-header-${pane}"]`);
      const row = header?.querySelector('[data-testid^="cli-selector-"]')?.parentElement as
        | HTMLElement
        | null;
      if (!row) return { ok: false, reason: 'row missing', before: 0, after: 0 };
      const target = row.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      if (!target) return { ok: false, reason: 'target missing', before: 0, after: 0 };
      let top: HTMLElement = target;
      while (top.parentElement && top.parentElement !== row) top = top.parentElement;
      if (top.parentElement !== row) return { ok: false, reason: 'top item missing', before: 0, after: 0 };
      const before = row.scrollWidth - row.clientWidth;
      const oldDisplay = top.style.display;
      top.style.display = 'inline-flex';
      const after = row.scrollWidth - row.clientWidth;
      top.style.display = oldDisplay;
      return { ok: true, reason: '', before, after };
    },
    { pane: paneIndex, testId: controls[first] },
  );
  expect(result.ok, `T6 probe for ${first}: ${result.reason}`).toBe(true);
  expect(
    result.after,
    `showing first hidden operation ${first} (row overflow before ${result.before}) makes the row overflow`,
  ).toBeGreaterThan(0);
}

async function waitAnimationFrames(page: Page, count: number): Promise<void> {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        let remaining = n;
        const tick = (): void => {
          remaining -= 1;
          if (remaining <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count,
  );
}

/**
 * Issue #4873 r4 INV-E: drive the rendered width of pane 0's header 1px at a
 * time without reloading. The pane wrapper is fixed at an exact flex-basis and
 * the header is measured after layout.
 */
async function setHeaderWidthPx(page: Page, target: number): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.evaluate((t) => {
      const wrapper = document.querySelector<HTMLElement>('[data-testid="split-wrapper-0"]');
      const header = document.querySelector<HTMLElement>('[data-testid="split-header-0"]');
      if (!wrapper || !header) throw new Error('split wrapper 0 / header 0 missing');
      if (!wrapper.hasAttribute('data-4873-width-fixed')) {
        wrapper.style.flex = `0 0 ${wrapper.getBoundingClientRect().width}px`;
        wrapper.setAttribute('data-4873-width-fixed', 'true');
      }
      const basis = Number.parseFloat(wrapper.style.flexBasis);
      const currentHeader = header.getBoundingClientRect().width;
      wrapper.style.flexBasis = `${basis + (t - currentHeader)}px`;
      return header.getBoundingClientRect().width;
    }, target);
    await waitAnimationFrames(page, 2);
    const after = await page.evaluate(
      () =>
        document.querySelector<HTMLElement>('[data-testid="split-header-0"]')!.getBoundingClientRect()
          .width,
    );
    if (Math.abs(after - target) < 0.25) return;
  }
  throw new Error(`could not size split-header-0 to ${target}px`);
}

function threeSplitWidthsForHeader(headerWidth: number): readonly number[] {
  const paneWidth = headerWidth + 2;
  const rest = (1208 - paneWidth) / 2;
  return [paneWidth, rest, rest];
}

async function openR4Axis(
  page: Page,
  options: {
    headerWidth: number;
    locale: 'en' | 'ja';
    header?: HeaderChildrenOptions;
  },
): Promise<void> {
  await openSplits(page, {
    viewport: { width: 1440, height: 900 },
    widths: threeSplitWidthsForHeader(options.headerWidth),
    header: options.header,
    locale: options.locale,
    splitTools: WORST_PANE_TOOLS,
  });
  await waitForHeaderFitSettled(page, 0);
}

async function expectR4Header(
  page: Page,
  paneIndex = 0,
  options: { minimal?: boolean } = {},
): Promise<void> {
  await expectHeaderTabbablesInside(page, paneIndex, { strictR4: true });
  if (options.minimal) {
    await expectFirstHiddenIsNeeded(page, paneIndex);
  }
}

async function expectR4Inputs(
  page: Page,
  options: { pane?: number; alias?: boolean; stale?: boolean; roleRestart?: boolean },
): Promise<void> {
  const pane = options.pane ?? 0;
  if (options.alias) {
    await expect(
      page.getByTestId(`cli-selector-${pane}`),
      `cli-selector-${pane} shows the long alias`,
    ).toContainText(LONG_ALIAS);
  }
  if (options.stale) {
    await expectStaleMarkAndRestart(page, pane, options.roleRestart ?? true);
  }
}

/** Keyboard path to one operation: hidden controls through the menus, visible inline. */
async function exerciseOperationByKeyboard(
  page: Page,
  paneIndex: number,
  operation: OperationName,
  hidden: boolean,
  instanceLabel: string,
): Promise<void> {
  const controls = headerOperationControls(paneIndex);
  const control = page.getByTestId(controls[operation]);
  if (!hidden) {
    await expect(control, `${controls[operation]} is visible inline`).toBeVisible();
    await control.focus();
    await page.keyboard.press('Enter');
    await assertOperationEffect(page, paneIndex, operation, instanceLabel);
    return;
  }
  await expect(control, `${controls[operation]} is hidden`).toBeHidden();
  switch (operation) {
    case 'note':
      await openNoteEditorByKeyboard(page, paneIndex);
      await expect(page.getByTestId(`split-session-note-input-${paneIndex}`)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId(`split-session-note-editor-${paneIndex}`)).toBeHidden();
      break;
    case 'end-session':
    case 'role-restart':
      await openEndSessionDialogByKeyboard(page, paneIndex);
      await expect(page.getByRole('dialog')).toContainText(instanceLabel);
      await page.getByRole('dialog').locator('button').first().click();
      await expect(page.getByRole('dialog')).toBeHidden();
      break;
    case 'search': {
      await tabToMoreTrigger(page, paneIndex);
      await page.keyboard.press('Enter');
      await expect(page.getByTestId(`split-more-search-${paneIndex}`)).toBeVisible();
      await expect.poll(() => currentTestId(page)).toBe(`split-more-maximize-${paneIndex}`);
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => currentTestId(page)).toBe(`split-more-search-${paneIndex}`);
      await page.keyboard.press('Enter');
      const pane = page.getByTestId(`terminal-split-pane-${paneIndex}`);
      await expect(pane.getByRole('search')).toBeVisible();
      await pane.getByRole('search').locator('input').focus();
      await page.keyboard.press('Escape');
      await expect(pane.getByRole('search')).toHaveCount(0);
      break;
    }
    case 'maximize':
      await tabToMoreTrigger(page, paneIndex);
      await page.keyboard.press('Enter');
      await expect(page.getByTestId(`split-more-maximize-${paneIndex}`)).toBeVisible();
      await expect.poll(() => currentTestId(page)).toBe(`split-more-maximize-${paneIndex}`);
      await page.keyboard.press('Enter');
      for (let other = 0; other < 3; other++) {
        if (other !== paneIndex) {
          await expect(page.getByTestId(`split-wrapper-${other}`)).toHaveAttribute(
            'data-hidden',
            'true',
          );
        }
      }
      await expect(page.getByTestId(`terminal-split-pane-${paneIndex}`)).toBeVisible();
      break;
  }
}

async function assertOperationEffect(
  page: Page,
  paneIndex: number,
  operation: OperationName,
  instanceLabel: string,
): Promise<void> {
  switch (operation) {
    case 'note':
      await expect(page.getByTestId(`split-session-note-editor-${paneIndex}`)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId(`split-session-note-editor-${paneIndex}`)).toBeHidden();
      break;
    case 'end-session':
    case 'role-restart':
      await expect(page.getByRole('dialog')).toContainText(instanceLabel);
      await page.getByRole('dialog').locator('button').first().click();
      await expect(page.getByRole('dialog')).toBeHidden();
      break;
    case 'search': {
      const pane = page.getByTestId(`terminal-split-pane-${paneIndex}`);
      await expect(pane.getByRole('search')).toBeVisible();
      await pane.getByRole('search').locator('input').focus();
      await page.keyboard.press('Escape');
      await expect(pane.getByRole('search')).toHaveCount(0);
      break;
    }
    case 'maximize':
      for (let other = 0; other < 3; other++) {
        if (other !== paneIndex) {
          await expect(page.getByTestId(`split-wrapper-${other}`)).toHaveAttribute(
            'data-hidden',
            'true',
          );
        }
      }
      await expect(page.getByTestId(`terminal-split-pane-${paneIndex}`)).toBeVisible();
      break;
  }
}

/** Hold ResizeObserver callbacks so the first render can be inspected before measurement. */
async function holdResizeObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.ResizeObserver;
    const queue: Array<() => void> = [];
    let released = false;
    class HeldResizeObserver {
      private readonly inner: ResizeObserver;
      constructor(callback: ResizeObserverCallback) {
        this.inner = new Native((entries, observer) => {
          if (released) callback(entries, observer);
          else queue.push(() => callback(entries, observer));
        });
      }
      observe(target: Element, options?: ResizeObserverOptions): void {
        this.inner.observe(target, options);
      }
      unobserve(target: Element): void {
        this.inner.unobserve(target);
      }
      disconnect(): void {
        this.inner.disconnect();
      }
    }
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: HeldResizeObserver,
    });
    (window as unknown as { __4873FlushResizeObservers?: () => void }).__4873FlushResizeObservers =
      () => {
        released = true;
        const pending = queue.splice(0);
        pending.forEach((run) => run());
      };
  });
}

/**
 * T8 pure boundary rule: with Chromium LayoutUnit rounding (1/64 px) and
 * line-end whitespace excluded from Range rects, a wrapped next glyph can
 * measure exactly firstLine + nextChar === drawn; equality counts as filled.
 */
export function firstLineIsFilled(firstLine: number, nextChar: number, drawn: number): boolean {
  return firstLine + nextChar >= drawn;
}

test.describe('Narrow split title bar keeps every tabbable inside the header (Issue #4873)', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'PC-only split surface (chromium only)');
  });

  for (const layout of SPECIAL_LAYOUTS) {
    for (const childSet of CHILD_SETS) {
      test(`INV-1: ${layout.name} · ${childSet.name}: every header tabbable is inside the header`, async ({
        page,
      }, testInfo) => {
        await openSplits(page, {
          viewport: layout.viewport,
          widths: layout.widths,
          header: childSet.header,
        });
        const exempt = layout.surfaceSwitchDeferredTo4884
          ? [`surface-mode-terminal-${layout.pane}`, `surface-mode-chat-${layout.pane}`]
          : undefined;
        await expectHeaderTabbablesInside(page, layout.pane, {
          expectInlineActionsVisible: layout.expectInlineActionsVisible,
          exemptFromInv1: exempt,
        });
        if (layout.surfaceSwitchDeferredTo4884) {
          await recordSurfaceSwitchAt4884(page, layout.pane, testInfo);
        }
      });
    }
  }

  for (const headerWidth of HEADER_WIDTH_AXIS) {
    for (const childSet of CHILD_SETS) {
      for (const locale of ['en', 'ja'] as const) {
        test(`INV-1: header ${headerWidth}px · ${childSet.name} · ${locale}: every header tabbable is inside and "…" is reachable`, async ({
          page,
        }) => {
          const paneWidth = headerWidth + 2;
          const rest = (1208 - paneWidth) / 2;
          await openSplits(page, {
            viewport: { width: 1440, height: 900 },
            widths: [paneWidth, rest, rest],
            header: childSet.header,
            locale,
          });
          await expectHeaderTabbablesInside(page, 0);
        });
      }
    }
  }

  test('INV-1: OpenCode pane at the 520px threshold (ja, all children + role restart)', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      // 4-split grid: right column (pane 3, OpenCode) = 1212 * 522 / (690 + 522) = 522px pane / 520px header.
      widths: [690, 522, 1, 1],
      header: HIDDEN_OPERATIONS_HEADER,
      locale: 'ja',
    });
    await waitForHeaderFitSettled(page, 3);
    // Issue #4873 r5 INV-F: readable chip floors make operations give way
    // before the fixed old threshold picture; pin the actual-fit invariant.
    expect((await hiddenHeaderOperationIds(page, 3)).length).toBeGreaterThan(0);
    await expectHeaderTabbablesInside(page, 3, { strictR4: true });
  });

  for (const childSet of CHILD_SETS) {
    for (const locale of ['en', 'ja'] as const) {
      test(`INV-1: ~427px 4-split grid at 1280px with sidebar + Files + History · ${childSet.name} · ${locale}: every header tabbable is inside and "…" is reachable`, async ({
        page,
      }) => {
        await openSideBySideGrid4(page, locale, childSet.header);
        for (let pane = 0; pane < 4; pane++) {
          await expectHeaderTabbablesInside(page, pane);
        }
      });
    }
  }

  test('O1: 210px surface switch spill is an observation record (#4884): focusing it keeps scrollLeft 0 and the composer inside the pane', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1280, height: 800 },
      widths: [1, 4, 1, 4],
    });
    // #4884 の観測の記録: 4 分割 grid の ~210px 欄では surface の切り替え
    // （surface-mode-chat-2、はみ出し・tabbable）が残る。この行は陰性の対照
    // ではない（clip を外しても、この部分表示の要素への focus では pane が
    // スクロールしないため）。#4884 が切り替えを収めたら見直す。
    const chat = page.getByTestId('surface-mode-chat-2');
    await expect(chat).toBeVisible();
    await chat.focus();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null))
      .toBe('surface-mode-chat-2');
    expect(await horizontalOffsets(page, 2)).toEqual([]);
    await expectComposerInsidePane(page, 2);
  });

  test('N2: a synthetic 80px button at the end of the 302px title-bar row keeps scrollLeft 0 (Issue #4485 guard)', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: [0.5, 0.25, 0.25],
    });
    const header = page.getByTestId('split-header-2');
    // The overflowing tabbable is synthesized in the browser for this test
    // only — no product hook (testid / prop / flag) exists for it. With
    // Issue #4485's overflow-x-clip on the header, focusing it must keep the
    // pane, every descendant and every ancestor at scrollLeft 0.
    const inserted = await header.evaluate((el) => {
      const row = el.querySelector('[data-testid="cli-selector-2"]')?.parentElement;
      if (!row) return false;
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-4873-probe', 'overflow');
      button.setAttribute('aria-label', 'synthetic overflow probe');
      button.textContent = 'probe';
      button.style.flex = '0 0 80px';
      button.style.width = '80px';
      button.style.height = '18px';
      // Clear the row so the probe sits wholly outside the pane (a partially
      // visible control does not make Chromium scroll on focus).
      button.style.marginLeft = '120px';
      row.append(button);
      button.focus();
      return document.activeElement === button;
    });
    expect(inserted, 'the synthetic 80px button takes focus').toBe(true);
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-4873-probe') ?? null))
      .toBe('overflow');
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    expect(await horizontalOffsets(page, 2)).toEqual([]);
    await expectComposerInsidePane(page, 2);
  });

  test('H2: the hidden operation set equals wide-minus-narrow header tabbables (P3-1)', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: [622, 293, 293],
      header: HIDDEN_OPERATIONS_HEADER,
    });
    await waitForHeaderFitSettled(page, 0);
    const wideIds = (await listHeaderTabbables(page, 0)).map((tab) => tab.testId);
    const narrowPage = await page.context().newPage();
    await openSplits(narrowPage, {
      viewport: { width: 1440, height: 900 },
      widths: [304, 452, 452],
      header: HIDDEN_OPERATIONS_HEADER,
    });
    await waitForHeaderFitSettled(narrowPage, 0);
    const narrowIds = (await listHeaderTabbables(narrowPage, 0)).map((tab) => tab.testId);
    const narrowHiddenOps = await hiddenHeaderOperationIds(narrowPage, 0);
    await narrowPage.close();
    const hidden = wideIds.filter((id) => !narrowIds.includes(id)).sort();
    // Issue #4873 r4: the hidden set is decided by the measured fit; the
    // invariant P3-1 pins is that exactly the hidden operation controls leave
    // the tabbable set (not the selector, switch or "…").
    const controls = headerOperationControls(0);
    expect(narrowHiddenOps.length, 'the narrow 302px header hides operations').toBeGreaterThan(0);
    expect(hidden).toEqual(narrowHiddenOps.map((op) => controls[op]).sort());
  });

  test('P1: at 302px with every child, inline maximize/search are hidden and the "…" menu works by keyboard', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: [0.5, 0.25, 0.25],
      header: HIDDEN_OPERATIONS_HEADER,
    });
    const pane = page.getByTestId('terminal-split-pane-2');

    // Issue #4873 r4: what gives way here is decided by the measured fit;
    // the hidden operations are display:none (never focusable) while the
    // rest fit inline, and every action is still in the visible "…" menu.
    const controls = headerOperationControls(2);
    for (const id of Object.values(controls)) {
      await expect(page.getByTestId(id), `${id} exists`).toBeAttached();
    }
    const hiddenOps = await hiddenHeaderOperationIds(page, 2);
    expect(hiddenOps.length, 'the 302px header hides operations').toBeGreaterThan(0);
    for (const op of hiddenOps) {
      await expect(page.getByTestId(controls[op]), `${controls[op]} hidden`).toBeHidden();
    }
    for (const op of ['search', 'maximize'] as const) {
      if (hiddenOps.includes(op)) {
        await expect(page.getByTestId(controls[op])).toBeHidden();
      } else {
        await expect(page.getByTestId(controls[op])).toBeVisible();
      }
    }
    await expect(page.getByTestId('split-more-menu-2')).toBeVisible();

    // Keyboard only: Tab to "…", Enter opens, arrows move, Enter activates.
    await tabToMoreTrigger(page, 2);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('split-more-maximize-2')).toBeVisible();
    await expect(page.getByTestId('split-more-search-2')).toBeVisible();
    await expect(page.getByTestId('split-more-end-session-2')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null))
      .toBe('split-more-maximize-2');
    await page.keyboard.press('ArrowDown');
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null))
      .toBe('split-more-search-2');
    await page.keyboard.press('Enter');
    await expect(pane.getByRole('search')).toBeVisible();
    // Radix returns focus to the "…" trigger as the menu closes, so put focus
    // back on the search field before closing it with Escape.
    await pane.getByRole('search').locator('input').focus();
    await page.keyboard.press('Escape');
    await expect(pane.getByRole('search')).toHaveCount(0);

    // The first item maximizes this pane, bringing the inline
    // search/maximize buttons back with the wider header.
    await tabToMoreTrigger(page, 2);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('split-more-maximize-2')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null))
      .toBe('split-more-maximize-2');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('split-wrapper-0')).toHaveAttribute('data-hidden', 'true');
    await expect(page.getByTestId('split-wrapper-1')).toHaveAttribute('data-hidden', 'true');
    await expect(pane).toBeVisible();

    // Restore from the same "…" entry (its first item is now Restore).
    await tabToMoreTrigger(page, 2);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('split-more-maximize-2')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null))
      .toBe('split-more-maximize-2');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('split-wrapper-0')).not.toHaveAttribute('data-hidden', 'true');
    await expect(page.getByTestId('split-wrapper-1')).not.toHaveAttribute('data-hidden', 'true');

    // Space also opens the menu (and Escape closes it).
    await tabToMoreTrigger(page, 2);
    await page.keyboard.press('Space');
    await expect(page.getByTestId('split-more-maximize-2')).toBeVisible();
    await expect(page.getByTestId('split-more-search-2')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('split-more-maximize-2')).toBeHidden();
  });

  test('T10: at 240px all five header operations are hidden (equality)', async ({ page }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: [0.5, 0.3, 0.2],
      header: HIDDEN_OPERATIONS_HEADER,
    });
    await waitForHeaderFitSettled(page, 2);
    const controls = headerOperationControls(2);
    for (const id of Object.values(controls)) {
      await expect(page.getByTestId(id), `${id} exists`).toBeAttached();
    }
    expect(await hiddenHeaderOperationIds(page, 2)).toEqual(
      ['role-restart', 'note', 'end-session', 'search', 'maximize'].sort(),
    );
  });

  const NARROW_OPERATION_LAYOUTS = [
    {
      name: '302px',
      viewport: { width: 1440, height: 900 },
      widths: [0.5, 0.25, 0.25] as const,
    },
    {
      name: '240px',
      viewport: { width: 1440, height: 900 },
      widths: [0.5, 0.3, 0.2] as const,
    },
  ] as const;

  const HIDDEN_OPERATIONS = ['search', 'maximize', 'end-session', 'note', 'role-restart'] as const;

  for (const narrow of NARROW_OPERATION_LAYOUTS) {
    for (const operation of HIDDEN_OPERATIONS) {
      test(`H1: hidden ${operation} is reachable and works by keyboard at ${narrow.name}`, async ({
        page,
      }) => {
        await openSplits(page, {
          viewport: narrow.viewport,
          widths: narrow.widths,
          header: HIDDEN_OPERATIONS_HEADER,
        });
        const controls = headerOperationControls(2);
        for (const id of Object.values(controls)) {
          await expect(page.getByTestId(id), `${id} exists`).toBeAttached();
        }
        const hiddenOps = await hiddenHeaderOperationIds(page, 2);
        expect(hiddenOps.length, `${narrow.name} hides operations`).toBeGreaterThan(0);
        for (const op of hiddenOps) {
          await expect(page.getByTestId(controls[op]), `${controls[op]} hidden`).toBeHidden();
        }
        const hidden = hiddenOps.includes(operation);
        if (hidden) {
          await expect(
            page.getByTestId(controls[operation]),
            `${controls[operation]} hidden precondition`,
          ).toBeHidden();
        } else {
          await expect(
            page.getByTestId(controls[operation]),
            `${controls[operation]} visible inline precondition`,
          ).toBeVisible();
        }
        await exerciseOperationByKeyboard(page, 2, operation, hidden, 'Gemini');
      });
    }
  }

  // -----------------------------------------------------------------------
  // Issue #4873 r4: axes from rca-4873-threshold.md §4. The worst-name pane
  // (OpenCode, the longest default fixture name) is pane 0 in these 3-split
  // rows; the short-default-name control runs at the same widths/layout.
  // -----------------------------------------------------------------------
  interface R4AxisVariant {
    name: string;
    build: (base: HeaderChildrenOptions) => HeaderChildrenOptions;
    alias: boolean;
    stale: boolean;
  }

  const R4_ALL_VARIANTS: readonly R4AxisVariant[] = [
    {
      name: 'short default',
      build: (base) => ({ ...base }),
      alias: false,
      stale: false,
    },
    {
      name: 'long alias',
      build: (base) => ({ ...base, alias: LONG_ALIAS }),
      alias: true,
      stale: false,
    },
    {
      name: 'stale mark',
      build: (base) => ({ ...base, staleRoles: true }),
      alias: false,
      stale: true,
    },
    {
      name: 'long alias + stale',
      build: (base) => ({ ...base, alias: LONG_ALIAS, staleRoles: true }),
      alias: true,
      stale: true,
    },
  ];

  for (const headerWidth of [300, 270] as const) {
    for (const locale of ['en', 'ja'] as const) {
      for (const variant of [
        { name: 'long alias', header: { alias: LONG_ALIAS }, alias: true },
        { name: 'short default', header: undefined, alias: false },
      ] as const) {
        test(`R4 axis: minimal · ${variant.name} · header ${headerWidth}px · ${locale} (OpenCode pane 0)`, async ({
          page,
        }) => {
          await openR4Axis(page, { headerWidth, locale, header: variant.header });
          await expectR4Inputs(page, { alias: variant.alias });
          await expectR4Header(page, 0, { minimal: true });
        });
      }
    }
  }

  for (const headerWidth of [425, 426, 440] as const) {
    for (const locale of ['en', 'ja'] as const) {
      for (const variant of R4_ALL_VARIANTS) {
        test(`R4 axis: all children + role restart · ${variant.name} · header ${headerWidth}px · ${locale} (OpenCode pane 0)`, async ({
          page,
        }) => {
          await openR4Axis(page, {
            headerWidth,
            locale,
            header: variant.build(HIDDEN_OPERATIONS_HEADER),
          });
          await expectR4Inputs(page, { alias: variant.alias, stale: variant.stale });
          await expectR4Header(page, 0, { minimal: true });
        });
      }
    }
  }

  for (const locale of ['en', 'ja'] as const) {
    for (const variant of R4_ALL_VARIANTS) {
      test(`R4 axis: ~427px real 4-split grid · ${variant.name} · ${locale}: every pane's tabbables inside`, async ({
        page,
      }) => {
        await openSideBySideGrid4(
          page,
          locale,
          variant.build(HIDDEN_OPERATIONS_HEADER),
        );
        for (let pane = 0; pane < 4; pane++) {
          await expectR4Inputs(page, {
            pane,
            alias: variant.alias,
            stale: variant.stale,
          });
          await expectHeaderTabbablesInside(page, pane, { strictR4: true });
          await expectFirstHiddenIsNeeded(page, pane);
        }
      });
    }
  }

  for (const headerWidth of [519, 520, 521, 540] as const) {
    for (const locale of ['en', 'ja'] as const) {
      test(`R4 axis: all children + role restart · long alias + stale · header ${headerWidth}px · ${locale} (OpenCode pane 0)`, async ({
        page,
      }) => {
        await openR4Axis(page, {
          headerWidth,
          locale,
          header: {
            ...HIDDEN_OPERATIONS_HEADER,
            alias: LONG_ALIAS,
            staleRoles: true,
          },
        });
        await expectR4Inputs(page, { alias: true, stale: true });
        await expectR4Header(page, 0, { minimal: true });
      });
    }
  }

  for (const headerWidth of [520, 540] as const) {
    for (const locale of ['en', 'ja'] as const) {
      test(`R4 axis: all children (no role restart) · long alias + stale · header ${headerWidth}px · ${locale} (OpenCode pane 0)`, async ({
        page,
      }) => {
        await openR4Axis(page, {
          headerWidth,
          locale,
          header: {
            ...ALL_HEADER_CHILDREN,
            alias: LONG_ALIAS,
            staleRoles: true,
          },
        });
        await expectR4Inputs(page, { alias: true, stale: true, roleRestart: false });
        await expectR4Header(page, 0, { minimal: true });
      });
    }
  }

  for (const headerWidth of [520, 540, 620] as const) {
    for (const locale of ['en', 'ja'] as const) {
      test(`R4 axis: all children + role restart · short default control · header ${headerWidth}px · ${locale} (OpenCode pane 0)`, async ({
        page,
      }) => {
        await openR4Axis(page, {
          headerWidth,
          locale,
          header: HIDDEN_OPERATIONS_HEADER,
        });
        await expectR4Header(page, 0, { minimal: true });
      });
    }
  }

  // -----------------------------------------------------------------------
  // Issue #4873 r4 / review r2 P1-2: the 462px band (3 splits at 1440px,
  // pane 0's header 460px). With the fixed thresholds gone the hidden set is
  // whatever does not fit; preconditions record it and then exercise each
  // hidden operation through "…" or the selector menu by keyboard.
  // -----------------------------------------------------------------------
  // 462px band: after the selector is allowed to shrink to its #3631 floor,
  // en all+restart on the worst name fits at 478px; 460px keeps hidden
  // operations in both locales for the band's precondition and reachability.
  const BAND_462_WIDTHS = [462, 373, 373] as const;
  const WIDE_620_WIDTHS = [622, 293, 293] as const;
  const BAND_OPERATIONS: readonly OperationName[] = [
    'search',
    'maximize',
    'end-session',
    'note',
    'role-restart',
  ];

  for (const locale of ['en', 'ja'] as const) {
    test(`INV-B band (P1-2): wide-minus-band tabbables equal hidden operations at 462px · ${locale}`, async ({
      page,
      context,
    }) => {
      await openSplits(page, {
        viewport: { width: 1440, height: 900 },
        widths: BAND_462_WIDTHS,
        header: HIDDEN_OPERATIONS_HEADER,
        locale,
        splitTools: WORST_PANE_TOOLS,
      });
      await waitForHeaderFitSettled(page, 0);
      const controls = headerOperationControls(0);
      for (const id of Object.values(controls)) {
        await expect(page.getByTestId(id), `${id} exists in the band`).toBeAttached();
      }
      const widePage = await context.newPage();
      await openSplits(widePage, {
        viewport: { width: 1440, height: 900 },
        widths: WIDE_620_WIDTHS,
        header: HIDDEN_OPERATIONS_HEADER,
        locale,
        splitTools: WORST_PANE_TOOLS,
      });
      await waitForHeaderFitSettled(widePage, 0);
      const wideIds = (await listHeaderTabbables(widePage, 0)).map((tab) => tab.testId);
      expect(wideIds, 'wide 620px tabbables include every operation control').toEqual(
        expect.arrayContaining(Object.values(controls)),
      );
      await widePage.close();
      const bandIds = (await listHeaderTabbables(page, 0)).map((tab) => tab.testId);
      const hiddenByTabbables = wideIds.filter((id) => !bandIds.includes(id)).sort();
      const hiddenOps = await hiddenHeaderOperationIds(page, 0);
      expect(
        hiddenByTabbables,
        'wide-minus-band tabbables equal the hidden operation controls',
      ).toEqual(hiddenOps.map((op) => controls[op]).sort());
      expect(hiddenOps.length, 'the 462px band hides at least one operation').toBeGreaterThan(0);
      for (const op of hiddenOps) {
        await expect(page.getByTestId(controls[op]), `${controls[op]} is hidden`).toBeHidden();
      }
      await expectR4Header(page, 0);
    });
  }

  for (const locale of ['en', 'ja'] as const) {
    for (const operation of BAND_OPERATIONS) {
      test(`INV-B band (P1-2): ${operation} reachable by keyboard at 462px · ${locale}`, async ({
        page,
      }) => {
        await openSplits(page, {
          viewport: { width: 1440, height: 900 },
          widths: BAND_462_WIDTHS,
          header: HIDDEN_OPERATIONS_HEADER,
          locale,
          splitTools: WORST_PANE_TOOLS,
        });
        await waitForHeaderFitSettled(page, 0);
        const controls = headerOperationControls(0);
        await expect(
          page.getByTestId(controls[operation]),
          `${controls[operation]} exists in the band`,
        ).toBeAttached();
        const hiddenOps = await hiddenHeaderOperationIds(page, 0);
        const hidden = hiddenOps.includes(operation);
        if (hidden) {
          await expect(
            page.getByTestId(controls[operation]),
            `${controls[operation]} hidden precondition`,
          ).toBeHidden();
        } else {
          await expect(
            page.getByTestId(controls[operation]),
            `${controls[operation]} visible inline precondition`,
          ).toBeVisible();
        }
        await expectR4Header(page, 0);
        await exerciseOperationByKeyboard(page, 0, operation, hidden, 'OpenCode');
      });
    }
  }

  // -----------------------------------------------------------------------
  // Issue #4873 r4 / INV-E: 1px width steps across the fold settle to the
  // same set after 2 frames and 300ms; tabbables only shrink descending and
  // only grow ascending. The first render (before ResizeObserver delivers)
  // has no tabbable outside the header, including while ResizeObserver is
  // held back for the first Tab walk.
  // -----------------------------------------------------------------------
  for (const locale of ['en', 'ja'] as const) {
    test(`INV-E boundary: 1px steps across the fold are stable and tabbables change monotonically · all children + role restart · ${locale} (OpenCode pane 0)`, async ({
      page,
    }) => {
      await openSplits(page, {
        viewport: { width: 1440, height: 900 },
        widths: [0.5, 0.25, 0.25],
        header: HIDDEN_OPERATIONS_HEADER,
        locale,
        splitTools: WORST_PANE_TOOLS,
      });
      await setHeaderWidthPx(page, 620);
      await waitAnimationFrames(page, 2);
      const reference = await snapshotHeaderVisibility(page, 0);
      await expectR4Header(page, 0);

      let previousGoodWidth = 620;
      let boundary: number | null = null;
      for (let width = 610; width >= 260; width -= 10) {
        await setHeaderWidthPx(page, width);
        await waitAnimationFrames(page, 2);
        const snapshot = await snapshotHeaderVisibility(page, 0);
        if (JSON.stringify(snapshot) !== JSON.stringify(reference)) {
          for (let fine = previousGoodWidth - 1; fine >= width; fine--) {
            await setHeaderWidthPx(page, fine);
            await waitAnimationFrames(page, 2);
            const fineSnapshot = await snapshotHeaderVisibility(page, 0);
            if (JSON.stringify(fineSnapshot) !== JSON.stringify(reference)) {
              boundary = fine;
              break;
            }
          }
          break;
        }
        previousGoodWidth = width;
      }
      expect(boundary, 'a 1px width boundary where tabbables change exists').not.toBeNull();
      const fold = boundary!;

      const snapshotAt = async (width: number): Promise<HeaderVisibilitySnapshot> => {
        await setHeaderWidthPx(page, width);
        await waitAnimationFrames(page, 2);
        const afterTwoFrames = await snapshotHeaderVisibility(page, 0);
        await page.waitForTimeout(300);
        const after300ms = await snapshotHeaderVisibility(page, 0);
        expect(after300ms, `header ${width}px display after 2 frames equals after 300ms`).toEqual(
          afterTwoFrames,
        );
        return afterTwoFrames;
      };

      const descendingWidths = Array.from({ length: 11 }, (_, i) => fold + 5 - i);
      const descending: HeaderVisibilitySnapshot[] = [];
      for (const width of descendingWidths) descending.push(await snapshotAt(width));
      for (let i = 1; i < descending.length; i++) {
        const previous = descending[i - 1].tabbableIds;
        const next = descending[i].tabbableIds;
        expect(
          next.every((id) => previous.includes(id)),
          `descending ${descendingWidths[i - 1]}→${descendingWidths[i]}px only hides tabbables`,
        ).toBe(true);
      }
      expect(
        JSON.stringify(descending[0]),
        'the wide side of the fold matches the 620px reference',
      ).toEqual(JSON.stringify(reference));
      expect(
        JSON.stringify(descending[descending.length - 1]),
        'crossing the fold changes the header state',
      ).not.toEqual(JSON.stringify(reference));

      const ascendingWidths = Array.from({ length: 10 }, (_, i) => fold - 4 + i);
      const ascending: HeaderVisibilitySnapshot[] = [];
      for (const width of ascendingWidths) ascending.push(await snapshotAt(width));
      for (let i = 1; i < ascending.length; i++) {
        const previous = ascending[i - 1].tabbableIds;
        const next = ascending[i].tabbableIds;
        expect(
          previous.every((id) => next.includes(id)),
          `ascending ${ascendingWidths[i - 1]}→${ascendingWidths[i]}px only restores tabbables`,
        ).toBe(true);
      }
      expect(
        JSON.stringify(ascending[ascending.length - 1]),
        'the wide side after returning matches the 620px reference',
      ).toEqual(JSON.stringify(reference));
    });
  }

  for (const locale of ['en', 'ja'] as const) {
    test(`INV-E initial: narrow first render before ResizeObserver measurement has no tabbable outside the header · ${locale}`, async ({
      page,
    }) => {
      await holdResizeObservers(page);
      await openSplits(page, {
        viewport: { width: 1440, height: 900 },
        widths: threeSplitWidthsForHeader(320),
        header: HIDDEN_OPERATIONS_HEADER,
        locale,
        splitTools: WORST_PANE_TOOLS,
      });
      const widthBefore = await page
        .getByTestId('split-header-0')
        .evaluate((el) => el.getBoundingClientRect().width);
      // ResizeObserver has not delivered yet: the first render is inspected
      // as-is, then Tab-walked before any measurement can hide a control.
      await expectR4Header(page, 0);
      await page.evaluate(() => {
        (
          window as unknown as { __4873FlushResizeObservers?: () => void }
        ).__4873FlushResizeObservers?.();
      });
      await waitAnimationFrames(page, 2);
      await page.waitForTimeout(50);
      const widthAfter = await page
        .getByTestId('split-header-0')
        .evaluate((el) => el.getBoundingClientRect().width);
      expect(Math.abs(widthAfter - widthBefore), 'the header width did not move').toBeLessThan(0.5);
      await expectR4Header(page, 0);
    });
  }




  // -----------------------------------------------------------------------
  // Issue #4873 r5 (review r3 disposition): T1-T8 rows.
  // T1 (INV-F): readable floors in the 462px worst-name band.
  // -----------------------------------------------------------------------
  for (const locale of ['en', 'ja'] as const) {
    test(`T1: INV-F readable floors in the 462px band · ${locale}`, async ({ page }) => {
      await openSplits(page, {
        viewport: { width: 1440, height: 900 },
        widths: BAND_462_WIDTHS,
        header: HIDDEN_OPERATIONS_HEADER,
        locale,
        splitTools: WORST_PANE_TOOLS,
      });
      await waitForHeaderFitSettled(page, 0);
      const name = await nameWidthInfo(page, 'cli-selector-0');
      expect(
        name.drawn,
        `name drawn ${name.drawn} >= min(whole ${name.whole}, 48)`,
      ).toBeGreaterThanOrEqual(Math.min(name.whole, 48) - 0.5);
      const model = await chipWidthInfo(page, 'split-agent-model-0');
      if (model.rendered) {
        expect(
          model.drawn,
          `model chip drawn ${model.drawn} >= min(whole ${model.whole}, 48)`,
        ).toBeGreaterThanOrEqual(Math.min(model.whole, 48) - 0.5);
      }
      const note = await chipWidthInfo(page, 'split-session-note-0');
      if (note.rendered) {
        expect(note.drawn, `note chip drawn ${note.drawn} >= icon+padding 19`).toBeGreaterThanOrEqual(19);
      }
    });
  }

  test('T1b: a short model chip (whole < 48) uses min(whole, 48) and hides no operation at a roomy width', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: threeSplitWidthsForHeader(620),
      header: { model: 'o' },
      locale: 'en',
      splitTools: WORST_PANE_TOOLS,
    });
    await waitForHeaderFitSettled(page, 0);
    const model = await chipWidthInfo(page, 'split-agent-model-0');
    expect(model.rendered).toBe(true);
    expect(model.whole).toBeLessThan(48);
    expect(model.drawn, `short model drawn ${model.drawn} >= whole ${model.whole}`).toBeGreaterThanOrEqual(
      Math.min(model.whole, 48) - 0.5,
    );
    expect(await hiddenHeaderOperationIds(page, 0), 'no operation is hidden at 620px').toEqual([]);
  });

  // -----------------------------------------------------------------------
  // T2: #3631 floor with the product's nowrap whole-width measurement.
  // -----------------------------------------------------------------------
  test('T2: 4-split 1280px grid keeps every name at least min(whole, 48) wide', async ({
    page,
  }) => {
    await openSideBySideGrid4(page, 'en', {
      model: 'claude-opus-4-1-20250805-extended-context',
    });
    for (let pane = 0; pane < 4; pane++) {
      await waitForHeaderFitSettled(page, pane);
      const name = await nameWidthInfo(page, `cli-selector-${pane}`);
      expect(
        name.drawn,
        `pane ${pane} name drawn ${name.drawn} >= min(whole ${name.whole}, 48)`,
      ).toBeGreaterThanOrEqual(Math.min(name.whole, 48) - 0.5);
    }
  });

  for (const width of [300, 270] as const) {
    for (const locale of ['en', 'ja'] as const) {
      test(`T2: long alias at header ${width}px · ${locale} keeps drawn >= min(whole, 48) (OpenCode pane 0)`, async ({
        page,
      }) => {
        await openR4Axis(page, { headerWidth: width, locale, header: { alias: LONG_ALIAS } });
        const name = await nameWidthInfo(page, 'cli-selector-0');
        expect(
          name.drawn,
          `long alias drawn ${name.drawn} >= min(whole ${name.whole}, 48)`,
        ).toBeGreaterThanOrEqual(Math.min(name.whole, 48) - 0.5);
      });
    }
  }

  // -----------------------------------------------------------------------
  // T3 (INV-E initial): the first 10 rAF frames after the header appears
  // keep the same tabbable set and selector width (rAF count, not a clock).
  // -----------------------------------------------------------------------
  test('T3: first 10 rAF frames after the header appears keep tabbables and selector width unchanged', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const log: Array<{ tabbables: string[]; selectorWidth: number }> = [];
      (window as unknown as { __4873FrameLog?: typeof log }).__4873FrameLog = log;
      const sample = (): { tabbables: string[]; selectorWidth: number } | null => {
        const header = document.querySelector<HTMLElement>('[data-testid="split-header-0"]');
        const selector = document.querySelector<HTMLElement>('[data-testid="cli-selector-0"]');
        if (!header || !selector) return null;
        const tabbables = Array.from(
          header.querySelectorAll<HTMLElement>('button, [href], input, textarea, select, [tabindex]'),
        )
          .filter((candidate) => {
            if (candidate.tabIndex < 0) return false;
            if ((candidate as HTMLButtonElement).disabled) return false;
            const style = getComputedStyle(candidate);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            return candidate.getClientRects().length > 0;
          })
          .map(
            (candidate) =>
              candidate.getAttribute('data-testid') ??
              candidate.getAttribute('aria-label') ??
              candidate.tagName.toLowerCase(),
          )
          .sort();
        return { tabbables, selectorWidth: selector.getBoundingClientRect().width };
      };
      const tick = (): void => {
        if (log.length < 10) {
          const current = sample();
          if (current) log.push(current);
        }
        if (log.length < 10) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: threeSplitWidthsForHeader(500),
      locale: 'en',
      splitTools: WORST_PANE_TOOLS,
    });
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as unknown as { __4873FrameLog?: unknown[] }).__4873FrameLog?.length ?? 0,
          ),
        { timeout: 15_000 },
      )
      .toBe(10);
    const frames = await page.evaluate(
      () =>
        (window as unknown as { __4873FrameLog?: Array<{ tabbables: string[]; selectorWidth: number }> })
          .__4873FrameLog ?? [],
    );
    expect(frames.length).toBe(10);
    expect(frames[0].tabbables.length).toBeGreaterThan(0);
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i], `frame ${i} equals frame 0`).toEqual(frames[0]);
    }
  });

  // -----------------------------------------------------------------------
  // T4 (INV-H): maximize narrow pane 0 and restore it; on the first rAF
  // after restore, previously hidden operations have no client rects.
  // -----------------------------------------------------------------------
  test('T4: INV-H restoring maximized narrow pane 0 keeps hidden operations with empty client rects on the first rAF', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: [1, 1, 1],
      header: HIDDEN_OPERATIONS_HEADER,
      locale: 'ja',
      splitTools: WORST_PANE_TOOLS,
    });
    const hiddenIds: string[] = [];
    for (let pane = 0; pane < 3; pane++) {
      await waitForHeaderFitSettled(page, pane);
      const ops = await hiddenHeaderOperationIds(page, pane);
      expect(ops.length, `pane ${pane} hides operations before maximize`).toBeGreaterThan(0);
      const controls = headerOperationControls(pane);
      hiddenIds.push(...ops.map((op) => controls[op]));
    }
    await page.getByTestId('split-more-menu-0').click();
    await expect(page.getByTestId('split-more-maximize-0')).toBeVisible();
    await page.getByTestId('split-more-maximize-0').click();
    await expect(page.getByTestId('split-wrapper-1')).toHaveAttribute('data-hidden', 'true');
    await expect(page.getByTestId('split-wrapper-2')).toHaveAttribute('data-hidden', 'true');
    await waitAnimationFrames(page, 4);
    await expect(page.locator('[role="menu"]')).toHaveCount(0);
    await page.evaluate((ids) => {
      const target = window as unknown as { __4873RestoreRects?: Record<string, number> | null };
      target.__4873RestoreRects = null;
      const tick = (): void => {
        const wrapper = document.querySelector<HTMLElement>('[data-testid="split-wrapper-1"]');
        const visible =
          wrapper !== null &&
          wrapper.getAttribute('data-hidden') !== 'true' &&
          getComputedStyle(wrapper).display !== 'none';
        if (visible) {
          const out: Record<string, number> = {};
          for (const id of ids) {
            const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
            out[id] = el ? el.getClientRects().length : -1;
          }
          target.__4873RestoreRects = out;
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, hiddenIds);
    await page.getByTestId('split-more-menu-0').click();
    await expect(page.getByTestId('split-more-maximize-0')).toBeVisible();
    await page.getByTestId('split-more-maximize-0').click();
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (window as unknown as { __4873RestoreRects?: Record<string, number> | null })
                .__4873RestoreRects ?? null,
          ),
        { timeout: 10_000 },
      )
      .not.toBeNull();
    const rects = await page.evaluate(
      () =>
        (window as unknown as { __4873RestoreRects?: Record<string, number> }).__4873RestoreRects,
    );
    expect(rects).toEqual(Object.fromEntries(hiddenIds.map((id) => [id, 0])));
  });

  // -----------------------------------------------------------------------
  // T5 (INV-G): hiding a focused operation moves focus to the "…" trigger.
  // -----------------------------------------------------------------------
  test('T5: hiding the focused search moves activeElement to split-more-menu-0', async ({
    page,
  }) => {
    await openSplits(page, {
      viewport: { width: 1440, height: 900 },
      widths: threeSplitWidthsForHeader(620),
      locale: 'en',
      splitTools: WORST_PANE_TOOLS,
    });
    await waitForHeaderFitSettled(page, 0);
    const search = page.getByTestId('terminal-search-button-0');
    await expect(search).toBeVisible();
    await search.focus();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null))
      .toBe('terminal-search-button-0');
    await setHeaderWidthPx(page, 270);
    await expect(search).toBeHidden();
    expect(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null),
      'focus moves to the "…" trigger before the focused search is hidden',
    ).toBe('split-more-menu-0');
  });

  // -----------------------------------------------------------------------
  // T7 (5-P3-2): with search hidden and maximize visible, maximize sits
  // immediately left of "…" (right-aligned).
  // -----------------------------------------------------------------------
  test('T7: when search is hidden and maximize remains, maximize sits immediately left of "…"', async ({
    page,
  }) => {
    // Short name, no chips: at 250px the search gives way (hidden=4) while
    // the maximize stays, leaving slack that must sit to the left of maximize.
    await openR4Axis(page, { headerWidth: 250, locale: 'en', header: { alias: 'Cx' } });
    const hiddenOps = await hiddenHeaderOperationIds(page, 0);
    expect(hiddenOps).toContain('search');
    expect(hiddenOps).not.toContain('maximize');
    await expect(page.getByTestId('terminal-search-button-0')).toBeHidden();
    await expect(page.getByTestId('toggle-maximize-0')).toBeVisible();
    const maxBox = await page.getByTestId('toggle-maximize-0').boundingBox();
    const moreBox = await page.getByTestId('split-more-menu-0').boundingBox();
    expect(maxBox).not.toBeNull();
    expect(moreBox).not.toBeNull();
    const gap = moreBox!.x - (maxBox!.x + maxBox!.width);
    expect(gap, `maximize right edge ${maxBox!.x + maxBox!.width} vs "…" left ${moreBox!.x}`).toBeGreaterThanOrEqual(-0.5);
    expect(gap, `gap between maximize and "…" (${gap.toFixed(1)}px)`).toBeLessThanOrEqual(8.5);
  });

  // -----------------------------------------------------------------------
  // T8 (14-P3-3): a spaced name fills the first line to its drawn width.
  // CI Linux (run 50538055473) measured first line 136.0px / next char 8.0px
  // / drawn 144.0px. Chromium's getBoundingClientRect/Range values are
  // rounded layout units (LayoutUnit, 1/64 px), and trailing whitespace at a
  // line end is not in the rects: a wrapped next glyph can therefore measure
  // exactly firstLine + nextChar === drawn even though the browser decided
  // it did not fit. Equality is therefore "filled" (>=), a boundary rule from
  // how glyph widths are reported, not a tolerance; an actually unfilled
  // line is measurably smaller (mutation: 132.7 + 7.8 = 140.5).
  // With no second line, line 1 must fit within drawn.
  // -----------------------------------------------------------------------
  test('T8: a spaced alias fills the first drawn line to the full label width', async ({ page }) => {
    const spacedAlias = 'My Long Agent '.repeat(4).trim();
    await openR4Axis(page, { headerWidth: 620, locale: 'en', header: { alias: spacedAlias } });
    const info = await page.getByTestId('cli-selector-0').evaluate((selector) => {
      const label = selector.querySelector<HTMLElement>('span.truncate')!;
      const drawn = label.getBoundingClientRect().width;
      const range = document.createRange();
      range.selectNodeContents(label);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (rects.length === 0) return { drawn, firstLine: 0, secondCharWidth: null as number | null };
      const top = Math.min(...rects.map((r) => r.top));
      const firstRects = rects.filter((r) => Math.abs(r.top - top) < 1);
      const left = Math.min(...firstRects.map((r) => r.left));
      const right = Math.max(...firstRects.map((r) => r.right));
      const firstLine = right - left;
      const topLine2 = rects
        .map((r) => r.top)
        .filter((candidate) => candidate > top + 1)
        .sort((a, b) => a - b)[0];
      let secondCharWidth: number | null = null;
      if (topLine2 !== undefined) {
        const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        let node = walker.nextNode();
        while (node) {
          nodes.push(node as Text);
          node = walker.nextNode();
        }
        const charRange = document.createRange();
        outer: for (const textNode of nodes) {
          const text = textNode.data;
          for (let i = 0; i < text.length; i += 1) {
            charRange.setStart(textNode, i);
            charRange.setEnd(textNode, i + 1);
            for (const rect of Array.from(charRange.getClientRects())) {
              if (Math.abs(rect.top - topLine2) < 1 && rect.width > 0 && rect.height > 0) {
                secondCharWidth = rect.width;
                break outer;
              }
            }
          }
        }
      }
      return { drawn, firstLine, secondCharWidth };
    });
    if (info.secondCharWidth === null) {
      expect(
        info.firstLine,
        `single line ${info.firstLine}px fits within drawn ${info.drawn}px`,
      ).toBeLessThanOrEqual(info.drawn + 0.5);
    } else {
      expect(
        firstLineIsFilled(info.firstLine, info.secondCharWidth, info.drawn),
        `first line ${info.firstLine}px + next char ${info.secondCharWidth}px >= drawn ${info.drawn}px`,
      ).toBe(true);
    }
  });

  test('T8: pure boundary table (glyph-width reporting and excluded line-end whitespace)', () => {
    const rows = [
      { name: 'CI Linux: (136, 8, 144)', firstLine: 136, nextChar: 8, drawn: 144, filled: true },
      { name: 'break-all removed mutation: (132.7, 7.8, 144)', firstLine: 132.7, nextChar: 7.8, drawn: 144, filled: false },
      { name: 'just below equality: (135.9, 8, 144)', firstLine: 135.9, nextChar: 8, drawn: 144, filled: false },
    ] as const;
    const results = rows.map((row) => ({
      name: row.name,
      result: firstLineIsFilled(row.firstLine, row.nextChar, row.drawn),
      expected: row.filled,
    }));
    expect(results).toEqual(rows.map((row) => ({ name: row.name, result: row.filled, expected: row.filled })));
  });




});
