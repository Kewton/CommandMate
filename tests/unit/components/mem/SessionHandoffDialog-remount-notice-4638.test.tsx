/**
 * Issue #4638 R4b (review s14, disposition 7・8): the named differences of the notice read from the
 * opening's mark (`textOutcomeUnknown`) on a new mount of an opening already made.
 *
 * 7: after the offline stop that followed a confirmation (TC12: the live dialog says `sendFailed`,
 *    the mark stays), a remount says `sendUnknown` (the earlier send may have arrived).
 * 8: an opening picked up with 409 `request_open` whose request carries the mark shows no notice in
 *    the instance that made the opening (as before), and `sendUnknown` on a remount.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});

import { SessionHandoffDialog } from '@/components/mem/SessionHandoffDialog';
import { beginHandoffOpening, handoffStoreSnapshot, resetHandoffStoreForTests } from '@/lib/handoff/close-rule';
import type { HandoffReadResponse, HandoffRequestView } from '@/lib/handoff/types';

const UNKNOWN = '届いたか分かりません';
const FAILED = '送れませんでした';

let createAnswer: 'ok' | 'request_open';
let request: HandoffRequestView;
let sends: number;
let failedRecords: number;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const view = (): HandoffReadResponse => ({ ok: true, request: { ...request }, proposals: [], direct: [] });

beforeEach(() => {
  resetHandoffStoreForTests();
  createAnswer = 'ok';
  sends = 0;
  failedRecords = 0;
  request = {
    id: 'r1', worktreeId: 'wt-1', instanceId: 'claude', cliToolId: 'claude', branch: 'feat/x', detached: false,
    state: 'awaiting_agent', sendState: 'unsent', endForced: false, endToken: null, outcome: null, outcomeReason: null,
    agentDeadlineAt: '2026-11-10T00:05:00.000Z', extensions: 0, expiresAt: '2026-11-10T01:00:00.000Z',
    agentDoneAt: null, endedAt: null, agentTimedOut: false, version: 1,
  };
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(/^\/api\/worktrees\/wt-1/, '');
    const method = init?.method ?? 'GET';
    if (path === '/send') {
      sends += 1;
      // A 2xx that does not say whether the text arrived (D4): unknown.
      return json(201, {});
    }
    if (path === '/mem/handoff/requests' && method === 'POST') {
      if (createAnswer === 'request_open') return json(409, { ...view(), ok: false, code: 'request_open', text: 'the request text' });
      return json(201, { ...view(), text: 'the request text' });
    }
    if (path === '/mem/handoff/requests/r1/send-failed') {
      failedRecords += 1;
      request = { ...request, sendState: 'failed' };
      return json(200, view());
    }
    if (path.startsWith('/mem/handoff/requests/r1')) return json(200, view());
    return json(404, {});
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  resetHandoffStoreForTests();
  vi.restoreAllMocks();
});

function renderDialog() {
  return render(
    <SessionHandoffDialog
      isOpen
      worktreeId="wt-1"
      target={{ cliToolId: 'claude', instanceId: 'claude', label: 'Claude' }}
      onClose={vi.fn()}
      onStop={vi.fn(async () => 'stopped' as const)}
    />
  );
}

const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));

/** The request's text was sent and its answer is unknown (D4): the live notice says so. */
async function sentUnknown(): Promise<void> {
  renderDialog();
  await waitFor(() => expect(sends).toBe(1));
  await waitFor(() => expect(failedRecords).toBe(1));
  await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN));
}

describe('[#4638 R4b review s14] named differences: a remount reads the notice from the mark', () => {
  it('(7) after TC12 (the confirmed send stopped offline: sendFailed, the mark stays), a remount shows sendUnknown', async () => {
    const onLine = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
    await sentUnknown();
    onLine.mockReturnValue(false);
    press('handoff-resend-text');
    press('handoff-resend-unknown-yes');
    await waitFor(() => expect(failedRecords).toBe(2));
    // The live dialog: sendFailed (TC12, unchanged), the mark kept.
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain(FAILED));
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(true);
    expect(sends).toBe(1);

    cleanup();
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('handoff-resend-text')).toBeInTheDocument());
    const notice = screen.getByTestId('handoff-notice');
    expect(notice.textContent).toContain(UNKNOWN);
    expect(notice.textContent).not.toContain(FAILED);
    expect(sends).toBe(1);
  });

  it('(8) an opening picked up with 409 request_open (the mark mirrored): no notice in the instance that made it, sendUnknown on a remount', async () => {
    await sentUnknown();
    cleanup();
    act(() => {
      beginHandoffOpening('wt-1', { cliToolId: 'codex', instanceId: 'codex', label: 'Codex' });
    });
    createAnswer = 'request_open';
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('handoff-resend-text')).toBeInTheDocument());
    expect(handoffStoreSnapshot().opening?.created).toBe('done');
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(true);
    // The instance that made the opening: no notice (as before).
    expect(screen.queryByTestId('handoff-notice')).toBeNull();

    // A remount of the same opening: the mark's fact, sendUnknown.
    const token = handoffStoreSnapshot().opening?.token;
    cleanup();
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('handoff-resend-text')).toBeInTheDocument());
    expect(handoffStoreSnapshot().opening?.token).toBe(token);
    expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN);
    expect(sends).toBe(1);
  });
});
