/**
 * Issue #4638 R4 受け入れの差し戻し TC7 (R4 の 2 回目, brief-4638r4b-s14-t1): the hand-off text's
 * `/send` answered by the redirect to `/login` (`redirected: true`, a 200 HTML) is "may have arrived"
 * (`outcome: 'unknown'`) and the session's expiry (`expired`) at once. The registry expires, the host
 * draws no dialog (unmounted), and a successful detail read draws the same opening again.
 *
 * The fact "this request's send may have arrived" is held once, by the opening's store
 * (`textOutcomeUnknown`, close-rule), which outlives the unmount. The notice
 * (`mem.handoff.sendUnknown`) must be there on the redrawn dialog too — today it is the dialog's
 * `useState`, set while the dialog was not mounted, and the redrawn dialog shows none (TC7: only
 * "Agent の提案を待っています。" and "send the request again").
 *
 * Red (before the fix): the notice after the redraw, for the redirect and for a 401 of the `/send`
 * (the same expiry: `outcome: 'unknown'` with `expired`, the same unmount).
 * Green before and after: the mark survives the redraw (the first press asks, POST 0); a 500
 * `{ error }` with no redraw shows sendUnknown (as now); an S1 2xx shows no notice and no
 * "send again".
 *
 * Drawn as the app draws it: the real page (`useWorktreeDetailController`) with the one host
 * (`HandoffDialogHost`), as in `SessionHandoffDialog-auth-gateway-4345.test.tsx`.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SessionKillTarget } from '@/types/terminal-split-pane';

vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
/** The path the host reads (R4b: the terminal route and back unmounts and draws the dialog again). */
let pathname = '/worktrees/wt-a';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true,
    width: 288,
    isMobileDrawerOpen: false,
    toggle: vi.fn(),
    setWidth: vi.fn(),
    openMobileDrawer: vi.fn(),
    closeMobileDrawer: vi.fn(),
  }),
}));
vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => ({ worktrees: [], repositories: [], isLoading: false, error: null, refresh: vi.fn() }),
}));

import { useWorktreeDetailController } from '@/hooks/useWorktreeDetailController';
import { HandoffDialogHost } from '@/components/mem/HandoffDialogHost';
import { publishMemWriteLock } from '@/components/mem/mem-write-lock';
import { handoffStoreSnapshot, resetHandoffStoreForTests } from '@/lib/handoff/close-rule';
import { handoffRegistrySnapshot, resetHandoffRegistryForTests } from '@/lib/handoff/page-registration';
import type { HandoffReadResponse, HandoffRequestView } from '@/lib/handoff/types';

const A = 'wt-a';
const TARGET: SessionKillTarget = { cliToolId: 'claude', instanceId: 'claude', label: 'Claude' };
const ATTENDED = { ok: true, mode: 'on', features: { popup: true } };
const UNKNOWN = '届いたか分かりません';

/** How `/send` answers. */
type SendAnswer = 'login-redirect' | 'unauthorized' | 'server500' | 's1';

let sendAnswer: SendAnswer;
let sends: number;
let sentRecords: number;
let failedRecords: number;
let detailQueued: boolean;
let detailQueue: Array<(status: number) => void>;
let request: HandoffRequestView;
/** The request's read answered by a 401 (the expiry from another call than `/send`). */
let readExpired: boolean;
/** R4b: the `send-failed` record's answer held until released (the redraw before the record lands). */
let failedHeld: boolean;
let failedQueue: Array<() => void>;
/** R4b: the `send-failed` record answered by a 401 (the record left into the expired session). */
let failedExpired: boolean;
/** R4b: the request's state the `send-failed` record answers with (the agent moved on meanwhile). */
let failedState: HandoffRequestView['state'];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const view = (): HandoffReadResponse => ({ ok: true, request: { ...request }, proposals: [], direct: [] });
const detailBody = { id: A, name: A, path: '/p', repositoryPath: '/r', repositoryName: 'R', sessionStatusByInstance: {} };

function answerSend(): Response {
  switch (sendAnswer) {
    case 'login-redirect': {
      // TC7: the proxy's 302 → `/login`, followed by fetch: a 200 HTML at the login page.
      const response = new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      Object.defineProperty(response, 'redirected', { value: true });
      Object.defineProperty(response, 'url', { value: 'http://localhost/login?from=judge' });
      return response;
    }
    case 'unauthorized':
      return json(401, { error: 'unauthorized' });
    case 'server500':
      return json(500, { error: 'boom' });
    case 's1':
      return json(201, { id: 'm1', role: 'user' });
  }
}

beforeEach(() => {
  resetHandoffRegistryForTests();
  resetHandoffStoreForTests();
  sends = 0;
  sentRecords = 0;
  failedRecords = 0;
  detailQueued = false;
  detailQueue = [];
  readExpired = false;
  failedHeld = false;
  failedQueue = [];
  failedExpired = false;
  failedState = 'awaiting_agent';
  pathname = '/worktrees/wt-a';
  request = {
    id: 'r1', worktreeId: A, instanceId: 'claude', cliToolId: 'claude', branch: 'feat/x', detached: false,
    state: 'awaiting_agent', sendState: 'unsent', endForced: false, endToken: null, outcome: null, outcomeReason: null,
    agentDeadlineAt: '2026-11-10T00:05:00.000Z', extensions: 0, expiresAt: '2026-11-10T01:00:00.000Z',
    agentDoneAt: null, endedAt: null, agentTimedOut: false, version: 1,
  };
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const match = /^\/api\/worktrees\/([^/?]+)(.*)$/.exec(url);
    const rest = match ? match[2] : url;
    if (rest.startsWith('/mem/mode')) return json(200, ATTENDED);
    if (rest === '/send') {
      sends += 1;
      return answerSend();
    }
    if (rest === '/mem/handoff/requests' && method === 'POST') return json(201, { ...view(), text: 'the request text' });
    if (rest === '/mem/handoff/requests/r1/send-failed') {
      failedRecords += 1;
      const answer = (): Response => {
        if (failedExpired) return json(401, { error: 'unauthorized' });
        request = { ...request, sendState: 'failed', state: failedState };
        return json(200, view());
      };
      if (failedHeld) return new Promise<Response>((resolve) => failedQueue.push(() => resolve(answer())));
      return answer();
    }
    if (rest === '/mem/handoff/requests/r1/sent') {
      sentRecords += 1;
      request = { ...request, sendState: 'sent' };
      return json(200, view());
    }
    if (rest.startsWith('/mem/handoff/requests/r1')) return readExpired && method === 'GET' ? json(401, { error: 'unauthorized' }) : json(200, view());
    if (rest.startsWith('/current-output')) return json(200, { isRunning: false });
    if (rest.startsWith('/messages')) return json(200, []);
    if (rest.startsWith('/auto-yes')) return json(200, { instances: {} });
    if (match && rest === '') {
      if (detailQueued) {
        return new Promise<Response>((resolve) => detailQueue.push((status) => resolve(status === 200 ? json(200, detailBody) : json(status, { error: 'x' }))));
      }
      return json(200, detailBody);
    }
    return json(404, {});
  }) as unknown as typeof fetch;
});

afterEach(() => {
  for (const release of detailQueue.splice(0)) release(200);
  for (const release of failedQueue.splice(0)) release();
  cleanup();
  publishMemWriteLock('mem-items', null);
  resetHandoffStoreForTests();
  resetHandoffRegistryForTests();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

let page: ReturnType<typeof useWorktreeDetailController>;
function Page() {
  page = useWorktreeDetailController({ worktreeId: A });
  return null;
}
const dialog = () => document.querySelector('[data-testid="handoff-dialog"]');
const press = (testId: string): void => {
  fireEvent.click(screen.getByTestId(testId));
};
const settle = () => act(async () => new Promise((done) => setTimeout(done, 0)));

/** The page and its host drawn, "end" pressed: the hand-off opens, makes its request and sends its text. */
async function openEnd(): Promise<void> {
  render(
    <>
      <Page />
      <HandoffDialogHost />
    </>,
  );
  await waitFor(() => expect(page.loading).toBe(false));
  await act(async () => {
    await page.openEnd(TARGET);
  });
  await waitFor(() => expect(sends).toBe(1));
  await waitFor(() => expect(failedRecords + sentRecords).toBe(1));
  await settle();
  await settle();
}

/** A new detail read answers 200: the one recovery (the page draws the dialog again). */
async function recover(): Promise<void> {
  detailQueued = true;
  act(() => {
    void page.handleRetry();
  });
  await waitFor(() => expect(detailQueue.length).toBeGreaterThan(0));
  await act(async () => {
    for (const release of detailQueue.splice(0)) release(200);
  });
  await settle();
}

/**
 * The `/send` answered by the expiry (the redirect to `/login`, or a 401): expired, the dialog
 * unmounted (`HandoffDialogHost` draws nothing while `authExpired`), then drawn again by the recovery.
 */
async function expiredThenRedrawn(expiry: SendAnswer): Promise<unknown> {
  sendAnswer = expiry;
  await openEnd();
  expect(handoffRegistrySnapshot().authExpired).toBe(true);
  expect(dialog()).toBeNull();
  const token = handoffStoreSnapshot().opening?.token;
  expect(token).toBeDefined();
  // The one fact is held outside the mount: the opening's unknown mark.
  expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(true);
  await recover();
  expect(handoffRegistrySnapshot().authExpired).toBe(false);
  await waitFor(() => expect(dialog()).not.toBeNull());
  expect(handoffStoreSnapshot().opening?.token).toBe(token);
  await waitFor(() => expect(screen.getByTestId('handoff-resend-text')).not.toBeDisabled());
  return token;
}

describe('[#4638 R4 TC7] the /send answered by the expiry: the redrawn dialog shows sendUnknown and asks before a second send', () => {
  it.each([
    ['the redirect to /login (TC7)', 'login-redirect'],
    ['a 401 (the same expiry, same place)', 'unauthorized'],
  ] as Array<[string, SendAnswer]>)('%s: after the expiry and the redraw, handoff-notice says the request may have arrived (sendUnknown)', async (_name, expiry) => {
    await expiredThenRedrawn(expiry);
    expect(sentRecords).toBe(0);
    expect(failedRecords).toBe(1);
    const notice = screen.queryByTestId('handoff-notice');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(UNKNOWN);
  });

  it.each([
    ['the redirect to /login (TC7)', 'login-redirect'],
    ['a 401 (the same expiry, same place)', 'unauthorized'],
  ] as Array<[string, SendAnswer]>)('%s: after the expiry and the redraw, the first press of "send the request again" asks (POST 0)', async (_name, expiry) => {
    await expiredThenRedrawn(expiry);
    press('handoff-resend-text');
    expect(screen.getByTestId('handoff-resend-unknown-confirm')).toBeInTheDocument();
    await settle();
    expect(sends).toBe(1);
  });
});

describe('[#4638 R4 TC7] (positive controls) no redraw: as now', () => {
  it('a 500 { error } (no expiry, no redraw): sendUnknown in handoff-notice, the first press asks (POST 0)', async () => {
    sendAnswer = 'server500';
    await openEnd();
    expect(handoffRegistrySnapshot().authExpired).toBe(false);
    expect(dialog()).not.toBeNull();
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN));
    expect(failedRecords).toBe(1);
    press('handoff-resend-text');
    expect(screen.getByTestId('handoff-resend-unknown-confirm')).toBeInTheDocument();
    await settle();
    expect(sends).toBe(1);
  });

  it('an S1 2xx: sent, no notice, no "send again"', async () => {
    sendAnswer = 's1';
    await openEnd();
    expect(handoffRegistrySnapshot().authExpired).toBe(false);
    expect(dialog()).not.toBeNull();
    expect(sentRecords).toBe(1);
    expect(failedRecords).toBe(0);
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(false);
    expect(screen.queryByTestId('handoff-notice')).toBeNull();
    expect(screen.queryByTestId('handoff-resend-text')).toBeNull();
  });
});

describe('[#4638 R4 TC7] the redrawn notice is read from the opening\'s mark only, and goes as now', () => {
  it('an opening without the mark (an S1 2xx), expired by another call and drawn again: no notice', async () => {
    sendAnswer = 's1';
    await openEnd();
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(false);
    const token = handoffStoreSnapshot().opening?.token;
    readExpired = true;
    press('handoff-reload');
    await waitFor(() => expect(handoffRegistrySnapshot().authExpired).toBe(true));
    expect(dialog()).toBeNull();
    readExpired = false;
    await recover();
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(handoffStoreSnapshot().opening?.token).toBe(token);
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(false);
    expect(screen.queryByTestId('handoff-notice')).toBeNull();
  });

  it('the redirect to /login, drawn again, then a confirmed send answered S1: the mark and the notice go', async () => {
    await expiredThenRedrawn('login-redirect');
    expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN);
    sendAnswer = 's1';
    press('handoff-resend-text');
    press('handoff-resend-unknown-yes');
    await waitFor(() => expect(sentRecords).toBe(1));
    await settle();
    expect(sends).toBe(2);
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(false);
    expect(screen.queryByTestId('handoff-notice')).toBeNull();
  });
});

describe('[#4638 R4b review s14] the redrawn notice: the send in flight, the request\'s state, the role, the record\'s 401, a route away and back', () => {
  it('(1) the /login redirect, the send-failed record held until after the recovery: once it lands, sendUnknown; the first press asks (POST 0)', async () => {
    sendAnswer = 'login-redirect';
    failedHeld = true;
    render(
      <>
        <Page />
        <HandoffDialogHost />
      </>,
    );
    await waitFor(() => expect(page.loading).toBe(false));
    await act(async () => {
      await page.openEnd(TARGET);
    });
    await waitFor(() => expect(sends).toBe(1));
    await waitFor(() => expect(failedQueue.length).toBe(1));
    expect(handoffRegistrySnapshot().authExpired).toBe(true);
    expect(dialog()).toBeNull();
    // The record has not landed: the send is still in flight, the mark not yet set.
    expect(handoffStoreSnapshot().opening?.textSending).toBe(true);
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(false);
    await recover();
    await waitFor(() => expect(dialog()).not.toBeNull());
    // Drawn again while the send is in flight: no notice yet.
    expect(screen.queryByTestId('handoff-notice')).toBeNull();
    await act(async () => {
      for (const release of failedQueue.splice(0)) release();
    });
    await settle();
    expect(handoffStoreSnapshot().opening?.textSending).toBe(false);
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(true);
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN));
    await waitFor(() => expect(screen.getByTestId('handoff-resend-text')).not.toBeDisabled());
    press('handoff-resend-text');
    expect(screen.getByTestId('handoff-resend-unknown-confirm')).toBeInTheDocument();
    await settle();
    expect(sends).toBe(1);
  });

  it('(2) the /login redirect, the request no longer awaiting_agent when drawn again (the mark set): no notice', async () => {
    failedState = 'reviewing';
    sendAnswer = 'login-redirect';
    await openEnd();
    expect(dialog()).toBeNull();
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(true);
    expect(handoffStoreSnapshot().opening?.view?.request.state).toBe('reviewing');
    await recover();
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(screen.queryByTestId('handoff-notice')).toBeNull();
  });

  it.each([
    ['the redirect to /login (TC7)', 'login-redirect'],
    ['a 401 (the same expiry, same place)', 'unauthorized'],
  ] as Array<[string, SendAnswer]>)('(3) %s: the redrawn notice is an alert (role="alert")', async (_name, expiry) => {
    await expiredThenRedrawn(expiry);
    const notice = screen.getByTestId('handoff-notice');
    expect(notice.textContent).toContain(UNKNOWN);
    expect(notice.getAttribute('role')).toBe('alert');
  });

  it('(5) the /login redirect, the send-failed record answered by a 401 in the expiry: drawn again, sendUnknown; the first press asks (POST 0)', async () => {
    failedExpired = true;
    sendAnswer = 'login-redirect';
    await openEnd();
    expect(failedRecords).toBe(1);
    expect(dialog()).toBeNull();
    expect(handoffStoreSnapshot().opening?.textOutcomeUnknown).toBe(true);
    await recover();
    await waitFor(() => expect(dialog()).not.toBeNull());
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN));
    await waitFor(() => expect(screen.getByTestId('handoff-resend-text')).not.toBeDisabled());
    press('handoff-resend-text');
    expect(screen.getByTestId('handoff-resend-unknown-confirm')).toBeInTheDocument();
    await settle();
    expect(sends).toBe(1);
  });

  it('(6) a 500 { error } (the mark set, no expiry), then the terminal route and back: the dialog drawn again shows sendUnknown', async () => {
    sendAnswer = 'server500';
    const drawn = render(
      <>
        <Page />
        <HandoffDialogHost />
      </>,
    );
    await waitFor(() => expect(page.loading).toBe(false));
    await act(async () => {
      await page.openEnd(TARGET);
    });
    await waitFor(() => expect(failedRecords).toBe(1));
    await waitFor(() => expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN));
    const token = handoffStoreSnapshot().opening?.token;
    pathname = '/worktrees/wt-a/terminal';
    drawn.rerender(
      <>
        <Page />
        <HandoffDialogHost />
      </>,
    );
    await settle();
    expect(dialog()).toBeNull();
    pathname = '/worktrees/wt-a';
    drawn.rerender(
      <>
        <Page />
        <HandoffDialogHost />
      </>,
    );
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(handoffStoreSnapshot().opening?.token).toBe(token);
    expect(screen.getByTestId('handoff-notice').textContent).toContain(UNKNOWN);
    expect(sends).toBe(1);
  });
});
