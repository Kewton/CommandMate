/**
 * The controller hands opencode-v2 `disableAutoFollow = true` (review P2-3, #4703).
 *
 * ## The third entry
 *
 * `SessionTile` and `TerminalSplitPaneContent` RENDER a `TerminalDisplay`; the
 * controller (`useWorktreeDetailController`) instead publishes the value as part
 * of its return, which the worktree screen threads down. This drives the hook and
 * reads `result.current.disableAutoFollow`: v2 → `true`, opencode / copilot →
 * `true` (unchanged), claude → `false` (unchanged).
 *
 * `activeCliTab` is restored from `commandmate`-free localStorage key
 * `activeCliTab-<worktreeId>` on mount, so each tool is set through that key and
 * the hook is re-mounted — the same seam the hook itself reads.
 *
 * Before the fix the controller wrote `activeCliTab === 'opencode' || … ===
 * 'copilot'`, so v2 read `false` — the red this file records.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4703-af',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true, width: 288, isMobileDrawerOpen: false,
    toggle: vi.fn(), setWidth: vi.fn(), openMobileDrawer: vi.fn(), closeMobileDrawer: vi.fn(),
  }),
}));
vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => null,
}));

import { useWorktreeDetailController } from '@/hooks/useWorktreeDetailController';
import type { CLIToolType } from '@/lib/cli-tools/types';

const WORKTREE_ID = 'wt-4703-af';

interface Result {
  disableAutoFollow: boolean;
  rosterReady: boolean;
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300, status, redirected: false,
    url: `http://localhost/api/worktrees/${WORKTREE_ID}`,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

beforeEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Mount the controller with `tool` as the active CLI tab and read its value.
 *
 * The roster carries the tool as a primary instance, and BOTH the tab key and
 * the instance key name it: the controller mirrors `activeCliTab` from the
 * displayed instance (`activeCliTab` follows `activeInstanceId`'s `cliTool`),
 * so a tab key alone would be overwritten by whatever instance is shown.
 */
async function disableAutoFollowFor(tool: CLIToolType): Promise<boolean> {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/messages')) return jsonResponse([]);
    if (url.includes('/current-output')) return jsonResponse({ isRunning: true });
    return jsonResponse({
      id: WORKTREE_ID, name: 'feature/4703', path: '/repo/4703',
      repositoryPath: '/repo', repositoryName: 'Repo',
      selectedAgents: [tool],
      agentInstances: [{ id: tool, cliTool: tool, alias: tool, order: 0 }],
    });
  }));
  window.localStorage.setItem(`activeCliTab-${WORKTREE_ID}`, tool);
  window.localStorage.setItem(`activeInstanceId-${WORKTREE_ID}`, tool);
  const result = renderHook(() =>
    useWorktreeDetailController({ worktreeId: WORKTREE_ID }) as unknown as Result,
  ).result;
  await waitFor(() => expect(result.current.rosterReady).toBe(true));
  return result.current.disableAutoFollow;
}

describe('[#4703] useWorktreeDetailController: disableAutoFollow by tool', () => {
  it('opencode-v2 true, opencode / copilot true, claude false', async () => {
    expect(await disableAutoFollowFor('opencode-v2')).toBe(true);
    expect(await disableAutoFollowFor('opencode')).toBe(true);
    expect(await disableAutoFollowFor('copilot')).toBe(true);
    expect(await disableAutoFollowFor('claude')).toBe(false);
  });
});
