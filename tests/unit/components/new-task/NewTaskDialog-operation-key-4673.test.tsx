/**
 * Issue #4673 T-E6 (design v2 §4・§5 I3, R3): the New task dialog's "send again" after a send whose
 * outcome is unknown — confirmed with ［はい］ — is a new send: its `/send` carries a key other than
 * the first one's. Rendered as `NewTaskDialog-unknown-4535.test.tsx` renders it (provider, host,
 * the browser's `fetch`); that file keeps pinning the confirmation itself, unchanged.
 *
 * Red before the fix: neither body carries a key.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
}));

import { NewTaskProvider, useNewTask } from '@/contexts/NewTaskContext';
import { NewTaskDialogHost } from '@/components/new-task/NewTaskDialogHost';
import { ToastProvider } from '@/components/common/Toast';
import { useNewTaskScreenTarget } from '@/hooks/useNewTaskScreenTarget';
import { buildRepositories, buildWorktrees, jsonResponse, SENT_MESSAGE } from '../../lib/new-task/new-task-fixtures';

const OPERATION_KEY = /^[A-Za-z0-9_-]{16,128}$/;

const server = vi.hoisted(() => ({
  answers: [] as Array<{ status: number; body: unknown }>,
  calls: [] as Array<{ url: string; method: string; body: Record<string, unknown> | undefined }>,
}));

function ScreenTarget({ worktreeId, instanceId }: { worktreeId: string; instanceId: string }) {
  useNewTaskScreenTarget(worktreeId, instanceId);
  return null;
}

function OpenButton() {
  const { openNewTask } = useNewTask();
  return (
    <button type="button" data-testid="open-new-task" onClick={() => openNewTask()}>
      open
    </button>
  );
}

function renderShell() {
  return render(
    <ToastProvider>
      <NewTaskProvider>
        <ScreenTarget worktreeId="wt-a-main" instanceId="codex-2" />
        <OpenButton />
        <NewTaskDialogHost />
      </NewTaskProvider>
    </ToastProvider>,
  );
}

const sendCalls = () => server.calls.filter((c) => c.url.endsWith('/send'));

beforeEach(() => {
  window.localStorage.clear();
  nav.push.mockClear();
  server.calls = [];
  server.answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      server.calls.push({ url, method, body });
      if (url === '/api/worktrees' && method === 'GET') {
        return jsonResponse({ worktrees: buildWorktrees(), repositories: buildRepositories() });
      }
      if (url.endsWith('/send')) {
        const answer = server.answers.shift() ?? { status: 201, body: SENT_MESSAGE };
        return jsonResponse(answer.body, answer.status);
      }
      return jsonResponse({}, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('[#4673 T-E6] NewTaskDialog — the confirmed resend after unknown carries a new operationKey', () => {
  it('unknown → press → ［はい］: two /send POSTs, two keys of the agreed shape', async () => {
    server.answers = [{ status: 500, body: { error: 'submit could not be confirmed', sendOutcome: 'unknown' } }];
    renderShell();
    fireEvent.click(screen.getByTestId('open-new-task'));
    fireEvent.change(await screen.findByTestId('new-task-message'), { target: { value: 'did it arrive' } });
    fireEvent.click(screen.getByTestId('new-task-send'));
    await waitFor(() => expect(screen.getByTestId('new-task-error')).toHaveAttribute('data-kind', 'unknown'));

    fireEvent.click(screen.getByTestId('new-task-send'));
    fireEvent.click(await screen.findByTestId('new-task-resend-confirm-yes'));
    await waitFor(() => expect(sendCalls()).toHaveLength(2));

    const [first, second] = sendCalls().map((call) => call.body?.operationKey);
    expect(first).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).not.toBe(first);
  });
});
