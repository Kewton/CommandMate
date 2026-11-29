/**
 * Issue #4673 T-E7 (design v2 §4・§5 I3, R4): the hand-off dialog's "send the request again" after a
 * send whose outcome is unknown — confirmed with `handoff-resend-unknown-yes` — is a new send: its
 * `/send` carries a key other than the first one's. Rendered as
 * `SessionHandoffDialog-send-nonok-4638.test.tsx` renders it; that file keeps pinning the
 * confirmation itself, unchanged.
 *
 * Red before the fix: neither body carries a key.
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
import type { HandoffReadResponse, HandoffRequestView } from '@/lib/handoff/types';

const OPERATION_KEY = /^[A-Za-z0-9_-]{16,128}$/;

let request: HandoffRequestView;
/** The `/send` bodies that reached the server. */
let sendBodies: Array<Record<string, unknown>>;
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

beforeEach(() => {
  resetHandoffStoreForTests();
  request = baseRequest();
  sendBodies = [];
  failedRecords = 0;
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const path = url.replace(/^\/api\/worktrees\/wt-1/, '');
    if (path === '/send') {
      sendBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json(500, { error: 'boom' });
    }
    if (path === '/mem/handoff/requests' && method === 'POST') return json(201, { ...view(), text: 'the request text' });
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

const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));

describe('[#4673 T-E7] SessionHandoffDialog — the confirmed resend after unknown carries a new operationKey', () => {
  it('500 (unknown) → handoff-resend-text → handoff-resend-unknown-yes: two keys of the agreed shape', async () => {
    render(
      <SessionHandoffDialog
        isOpen
        worktreeId="wt-1"
        target={{ cliToolId: 'claude', instanceId: 'claude', label: 'Claude' }}
        onClose={vi.fn()}
        onStop={vi.fn(async () => 'stopped' as const)}
      />
    );
    await waitFor(() => expect(sendBodies).toHaveLength(1));
    await waitFor(() => expect(failedRecords).toBe(1));
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain('届いたか分かりません'));

    press('handoff-resend-text');
    press('handoff-resend-unknown-yes');
    await waitFor(() => expect(sendBodies).toHaveLength(2));

    const [first, second] = sendBodies.map((body) => body.operationKey);
    expect(first).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).not.toBe(first);
  });
});
