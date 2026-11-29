/**
 * Issue #4638 R4 (k1-send-answer-readers.md §10-2, K1-I2): a non-2xx or a transport failure of the
 * hand-off text send that does not say `not_sent` is "may have arrived", and a second send asks first —
 * the #4632 flag (`outcome: 'unknown'` → `mem.handoff.sendUnknown`, the confirmation row), nothing new.
 *
 * - A 500 `{ error }` (U2), an abort and a dropped connection (U3): send-failed once, the notice is
 *   `sendUnknown`, the first press of "send the request again" sends nothing (POST 0) and shows the
 *   confirmation row; "I checked — send again" sends once.
 * - Positive controls (as before): a typed `not_sent` 4xx / 5xx and the device being offline (N7) are
 *   not sent — `sendFailed`, and the first press sends at once with no confirmation row.
 *
 * - Review s14 (disposition 2): offline, nothing reaches the server — no `/send` POST at all.
 * - Review s14 (disposition 1): the offline stop after a confirmation sends nothing, so it keeps the
 *   mark ("only a send that actually left clears it"): back online, the next press asks again.
 *
 * Red before the fix: the three unknown cases are a plain failure, resent at once. The offline stop's
 * mark: red at 33d5498dd (the stop cleared it).
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});

import { SessionHandoffDialog } from '@/components/mem/SessionHandoffDialog';
import { resetHandoffStoreForTests } from '@/lib/handoff/close-rule';
import { handoffApi } from '@/lib/handoff/screen-client';
import type { HandoffReadResponse, HandoffRequestView } from '@/lib/handoff/types';

type SendAnswer = 'server500' | 'aborted' | 'dropped' | 'typed400' | 'typed503' | 'offline';

let answer: SendAnswer;
let request: HandoffRequestView;
/** The `/send` POSTs that reached the server (`fetch`). */
let sends: number;
let sentRecords: number;
let failedRecords: number;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const view = (): HandoffReadResponse => ({ ok: true, request: { ...request }, proposals: [], direct: [] });

function baseRequest(): HandoffRequestView {
  return {
    id: 'r1', worktreeId: 'wt-1', instanceId: 'claude', cliToolId: 'claude', branch: 'feat/x', detached: false,
    state: 'awaiting_agent', sendState: 'unsent', endForced: false, endToken: null, outcome: null, outcomeReason: null,
    agentDeadlineAt: '2026-11-10T00:05:00.000Z', extensions: 0, expiresAt: '2026-11-10T01:00:00.000Z',
    agentDoneAt: null, endedAt: null, agentTimedOut: false, version: 1,
  };
}

function sendAnswer(): Response {
  switch (answer) {
    case 'server500':
      return json(500, { error: 'boom' });
    case 'aborted':
      throw new DOMException('The operation was aborted.', 'AbortError');
    case 'dropped':
    case 'offline':
      throw new TypeError('Failed to fetch');
    case 'typed400':
      return json(400, { error: 'model refused', code: 'model_refused', sendOutcome: 'not_sent' });
    case 'typed503':
      return json(503, { error: 'x', code: 'SESSION_START_FAILED', sendOutcome: 'not_sent' });
  }
}

beforeEach(() => {
  resetHandoffStoreForTests();
  request = baseRequest();
  sends = 0;
  sentRecords = 0;
  failedRecords = 0;
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const path = url.replace(/^\/api\/worktrees\/wt-1/, '');
    if (path === '/send') {
      sends += 1;
      return sendAnswer();
    }
    if (path === '/mem/handoff/requests' && method === 'POST') return json(201, { ...view(), text: 'the request text' });
    if (path === '/mem/handoff/requests/r1/send-failed') {
      failedRecords += 1;
      request = { ...request, sendState: 'failed' };
      return json(200, view());
    }
    if (path === '/mem/handoff/requests/r1/sent') {
      sentRecords += 1;
      request = { ...request, sendState: 'sent' };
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

describe('[#4638 R4 K1-I2] a non-2xx or transport failure that does not say not_sent asks before sending the text again', () => {
  it.each([
    ['500 { error } (U2)', 'server500'],
    ['an abort (U3)', 'aborted'],
    ['a dropped connection (U3)', 'dropped'],
  ] as Array<[string, SendAnswer]>)('%s: send-failed once, sendUnknown, first press POST 0 + confirmation, yes 1', async (_name, given) => {
    answer = given;
    renderDialog();
    await waitFor(() => expect(sends).toBe(1));
    await waitFor(() => expect(failedRecords).toBe(1));
    expect(sentRecords).toBe(0);
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain('届いたか分かりません'));

    press('handoff-resend-text');
    expect(screen.getByTestId('handoff-resend-unknown-confirm')).toBeInTheDocument();
    expect(sends).toBe(1);

    press('handoff-resend-unknown-yes');
    await waitFor(() => expect(sends).toBe(2));
    await waitFor(() => expect(failedRecords).toBe(2));
    expect(sentRecords).toBe(0);
  });
});

describe('[#4638 R4] (positive controls) what says it was not sent is resent at once, as before', () => {
  it.each([
    ['a typed not_sent 400', 'typed400'],
    ['a typed not_sent 503', 'typed503'],
    ['the device offline (N7)', 'offline'],
  ] as Array<[string, SendAnswer]>)('%s: sendFailed, the first press sends at once with no confirmation', async (_name, given) => {
    answer = given;
    if (given === 'offline') vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    const sendText = vi.spyOn(handoffApi, 'sendText');
    renderDialog();
    await waitFor(() => expect(sendText).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(failedRecords).toBe(1));
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain('送れませんでした'));
    // Review s14 (disposition 2): offline is not sent only because nothing left — no `/send` POST.
    expect(sends).toBe(given === 'offline' ? 0 : 1);

    press('handoff-resend-text');
    await waitFor(() => expect(sendText).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('handoff-resend-unknown-confirm')).toBeNull();
    // The typed refusals reached the server; offline never does.
    expect(sends).toBe(given === 'offline' ? 0 : 2);
  });
});

describe('[#4638 R4 review s14] the offline stop after a confirmation sends nothing, so the unknown mark stays', () => {
  it('500 (unknown) → offline, confirm → nothing sent → online again → the next press asks (POST 0)', async () => {
    answer = 'server500';
    const onLine = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
    renderDialog();
    await waitFor(() => expect(sends).toBe(1));
    await waitFor(() => expect(failedRecords).toBe(1));
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain('届いたか分かりません'));

    // Offline: the person confirms, and the send stops before it leaves (no `/send` POST).
    onLine.mockReturnValue(false);
    press('handoff-resend-text');
    expect(screen.getByTestId('handoff-resend-unknown-confirm')).toBeInTheDocument();
    press('handoff-resend-unknown-yes');
    await waitFor(() => expect(failedRecords).toBe(2));
    expect(sends).toBe(1);
    await waitFor(() => expect(screen.getByTestId('handoff-resend-text')).not.toBeDisabled());

    // Back online: the first send's outcome is still unknown, so the next press asks first.
    onLine.mockReturnValue(true);
    press('handoff-resend-text');
    expect(screen.getByTestId('handoff-resend-unknown-confirm')).toBeInTheDocument();
    expect(sends).toBe(1);
  });
});
