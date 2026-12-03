/**
 * The roster pane READS a subscription tool's source — the entry-level
 * regression R4 missed (review P2-3, #4707-2 / #4703).
 *
 * ## What this is for
 *
 * `terminal-surface-4703.test.ts` pins `hasSubscriptionSource('opencode-v2')` to
 * `true` (a getter's VALUE). That is necessary and not sufficient: it stays green
 * if `AgentInstancesPane` stops CALLING the getter and goes back to a V1-only
 * gate, because the table keeps answering. So this drives the real pane and reads
 * the REQUEST it makes: a v2-only roster must issue `GET /api/worktrees/<id>`
 * (the read the degraded-source line comes from), a v1-only roster must too
 * (unchanged), and a claude-only roster must issue none (#2054's zero-request
 * criterion).
 *
 * Before the fix the gate was `inst.cliTool === 'opencode'`, so the v2 row is the
 * red this file records: a v2-only roster issued no request.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { AgentInstancesPane } from '@/components/worktree/AgentInstancesPane';
import { getCliToolDisplayName, type AgentInstance, type CLIToolType } from '@/lib/cli-tools/types';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('en');
});

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

beforeAll(() => installRadixJsdomPolyfills());

/** A primary AgentInstance (id === cliTool). */
function primary(cliTool: CLIToolType): AgentInstance {
  return { id: cliTool, cliTool, alias: getCliToolDisplayName(cliTool), order: 0 };
}

const baseProps = {
  worktreeId: 'w-4707-source',
  onInstancesChange: vi.fn(),
  vibeLocalModel: null as string | null,
  onVibeLocalModelChange: vi.fn(),
  vibeLocalContextWindow: null as number | null,
  onVibeLocalContextWindowChange: vi.fn(),
};

/** The pane's own detail reads (`GET /api/worktrees/<id>`), not its relays. */
function detailReads(): string[] {
  return mockFetch.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => url === `/api/worktrees/${baseProps.worktreeId}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ id: baseProps.worktreeId, sessionStatusByInstance: {} }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('[#4707-2] AgentInstancesPane reads the event source of a subscription roster', () => {
  it('reads /api/worktrees/<id> for a v2-only roster (the red before the fix)', async () => {
    render(<AgentInstancesPane {...baseProps} instances={[primary('opencode-v2')]} />);
    await waitFor(() => expect(detailReads().length).toBeGreaterThanOrEqual(1));
  });

  it('reads /api/worktrees/<id> for a v1-only roster (unchanged)', async () => {
    render(<AgentInstancesPane {...baseProps} instances={[primary('opencode')]} />);
    await waitFor(() => expect(detailReads().length).toBeGreaterThanOrEqual(1));
  });

  it('issues no such read for a claude-only roster (#2054 zero-request criterion)', async () => {
    render(<AgentInstancesPane {...baseProps} instances={[primary('claude')]} />);
    // Give the effect a tick to (not) run, then assert it never read.
    await Promise.resolve();
    expect(detailReads()).toEqual([]);
  });
});
