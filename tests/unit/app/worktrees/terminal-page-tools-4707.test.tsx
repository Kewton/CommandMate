/**
 * The standalone terminal page lists opencode-v2 among its tools — and only the
 * tools Q3 approved (review P3-2, #4707-3).
 *
 * ## What this is for
 *
 * `terminal-surface-4703.test.ts`'s R5 reads the PAGE SOURCE: `id: 'opencode-v2'`
 * and `name: 'OpenCode V2'` appear as strings. That stays green if the object is
 * removed from `cliTools` but its id / name survive in a comment or another
 * spot, or if the addition quietly widens to the other unlisted tools. So this
 * RENDERS the page and reads the toolbar: the six buttons in order are
 * `Claude, Codex, Gemini, OpenCode, OpenCode V2, Bash`, and the four unlisted
 * tools (copilot / antigravity / command-code / vibe-local) are NOT drawn.
 *
 * The button's real `id` is read from behaviour, not from a copy: pressing a
 * button sets `selectedTool` to that id and the status bar prints
 * `<ID> Session`, so pressing `OpenCode V2` and seeing `OPENCODE-V2 SESSION`
 * proves the id is exactly `opencode-v2`.
 *
 * @vitest-environment jsdom
 */

import React, { Suspense } from 'react';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';

// The page dynamic-imports the xterm terminal with `ssr: false`; a stub keeps
// the renderer out of jsdom while the toolbar is still drawn for real.
vi.mock('@/components/Terminal', () => ({
  TerminalComponent: () => <div data-testid="terminal-component" />,
}));
vi.mock('@/lib/tmux/tmux-control-mode-flags', () => ({
  isTmuxControlModeEnabledForClient: () => false,
}));
vi.mock('@/contexts/PcDisplaySizeContext', () => ({
  usePcDisplaySizeContext: () => ({ size: 'medium' }),
}));
vi.mock('@/hooks/usePcDisplaySize', () => ({
  getTerminalFontSize: () => 14,
}));

import TerminalPage from '@/app/worktrees/[id]/terminal/page';

const TOOL_LABELS = ['Claude', 'Codex', 'Gemini', 'OpenCode', 'OpenCode V2', 'Bash'] as const;

// One promise, created once: React's `use()` re-suspends forever if a fresh
// promise is handed in on every render.
const PARAMS = Promise.resolve({ id: 'wt-4707' });

function renderPage(): void {
  render(
    <Suspense fallback={<div data-testid="loading" />}>
      <TerminalPage params={PARAMS} />
    </Suspense>,
  );
}

/** The tool button carrying `label`, once the suspended page has drawn. */
async function toolButton(label: string): Promise<HTMLElement> {
  // `use(params)` resolves the promise on a microtask; flush it inside act so
  // the toolbar is drawn before the query retries.
  await act(async () => {
    await PARAMS;
  });
  return waitFor(() => {
    const button = screen.getAllByRole('button').find((b) => b.textContent?.trim() === label);
    if (button === undefined) throw new Error(`no tool button labelled ${label}`);
    return button;
  });
}

describe('[#4707-3] the standalone terminal page offers exactly Q3’s tools', () => {
  // Warm the module graph once: the page is a `next/dynamic` client island and
  // its first mount resolves slower than the first query's patience. A throwaway
  // mount in `beforeAll` leaves every case measuring the same, settled page.
  beforeAll(async () => {
    renderPage();
    await act(async () => {
      await PARAMS;
    });
    cleanup();
  });

  it('draws the six tools in order, with opencode-v2 named OpenCode V2', async () => {
    renderPage();
    // Await the toolbar through the same helper the other cases use; once the
    // page has drawn it, every tool button is present.
    await toolButton('OpenCode V2');
    const labels = Array.from(document.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
    // The six tool buttons appear in this order relative to each other.
    const toolOrder = labels.filter((label): label is (typeof TOOL_LABELS)[number] =>
      (TOOL_LABELS as readonly string[]).includes(label),
    );
    expect(toolOrder).toEqual([...TOOL_LABELS]);
  });

  it('selects opencode-v2 when OpenCode V2 is pressed (its real id, from behaviour)', async () => {
    renderPage();
    fireEvent.click(await toolButton('OpenCode V2'));
    // The status bar prints `{selectedTool.toUpperCase()} Session`.
    expect(screen.getByText('OPENCODE-V2 Session')).toBeInTheDocument();
  });

  it('still selects opencode (v1) by its own id', async () => {
    renderPage();
    fireEvent.click(await toolButton('OpenCode'));
    expect(screen.getByText('OPENCODE Session')).toBeInTheDocument();
  });

  it('does NOT add the four tools Q3 left out (copilot / antigravity / command-code / vibe-local)', async () => {
    renderPage();
    await screen.findByRole('button', { name: 'OpenCode V2' });
    const body = document.body.textContent ?? '';
    for (const absent of ['Copilot', 'Antigravity', 'Command Code', 'Vibe Local', 'Vibe-Local']) {
      expect(body, absent).not.toContain(absent);
    }
  });
});
