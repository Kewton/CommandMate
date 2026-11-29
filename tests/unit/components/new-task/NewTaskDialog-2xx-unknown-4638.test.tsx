/**
 * Issue #4638 R3 (k1-send-answer-readers.md §2・§10-2, K1-I1・K1-I2): the New task dialog reads a 2xx
 * of `/send` by the canon (`classifySendAnswer`) — sent only on S1 / S2 (a ChatMessage). Any other 2xx
 * (D2 not JSON, D3 JSON that is empty or does not parse, D4 `{}`) may or may not have arrived: the
 * dialog does not say "sent", shows the unknown notice (`kind: 'unknown'`, the path #4535 built), and
 * the next press — the button or the keyboard chord — of the same text asks before any POST.
 *
 * Red before the fix: `interpretSendResponse` returns `{ ok: true }` for every 2xx (k1 §9 Y3), so the
 * dialog closes and toasts "sent" on these answers.
 *
 * The confirm's "yes" sends the same text exactly once more (one more POST).
 *
 * Negative control (unchanged): S1 / S2 close the dialog with the "sent" toast, after one POST; a
 * typed `not_sent` refusal is sent again on the next press without a question.
 *
 * The answers are the shared 2xx rows (`Q1_ROWS`, served as real `Response`s by `toWireResponse`).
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
import { readRecentTargets } from '@/lib/new-task/recent-targets';
import { buildRepositories, buildWorktrees, jsonResponse } from '../../lib/new-task/new-task-fixtures';
import { Q1_ROWS, toWireResponse, wire, type Wire } from '../../lib/send-outcome/send-answer-rows';

const server = vi.hoisted(() => ({
  answers: [] as Array<() => Response>,
  calls: [] as Array<{ url: string; method: string }>,
}));

function row(name: string): Wire {
  const found = Q1_ROWS.find((q) => q.name === name);
  if (!found) throw new Error(`no Q1 row ${name}`);
  return found.answer;
}

/** The 2xx the canon reads unknown (S4): the dialog must not say sent. */
const UNKNOWN_2XX = ['D2 text/plain 201', 'D3 empty application/json', 'D3 application/json that does not parse', 'D4 {}'] as const;
/** The 2xx the canon reads sent (S1 / S2): sent, as today. */
const SENT_2XX = ['S1 ChatMessage', "S2 ChatMessage, sendOutcome 'unknown'"] as const;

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

async function openAndType(text: string) {
  fireEvent.click(screen.getByTestId('open-new-task'));
  const textarea = await screen.findByTestId('new-task-message');
  fireEvent.change(textarea, { target: { value: text } });
}

beforeEach(() => {
  window.localStorage.clear();
  nav.push.mockClear();
  server.calls = [];
  server.answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      server.calls.push({ url, method });
      if (url === '/api/worktrees' && method === 'GET') {
        return jsonResponse({ worktrees: buildWorktrees(), repositories: buildRepositories() });
      }
      if (url.endsWith('/send')) {
        const answer = server.answers.shift();
        if (!answer) throw new Error('an unexpected /send POST');
        return answer();
      }
      return jsonResponse({}, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('[#4638 R3] NewTaskDialog — a 2xx that is not a ChatMessage is not "sent"', () => {
  it.each(UNKNOWN_2XX)('%s: the unknown notice, no "sent"; the next press asks before any POST', async (name) => {
    server.answers = [() => toWireResponse(row(name))];
    renderShell();
    await openAndType('did it arrive');
    fireEvent.click(screen.getByTestId('new-task-send'));

    // Not "sent": the dialog stays, with the unknown notice and the destination's button.
    await waitFor(() => expect(screen.getByTestId('new-task-error')).toHaveAttribute('data-kind', 'unknown'));
    expect(screen.getByTestId('new-task-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('new-task-open-target')).toBeInTheDocument();
    expect(screen.queryByText('common.newTask.sentToast')).toBeNull();
    expect(nav.push).not.toHaveBeenCalled();
    expect(readRecentTargets()).toEqual([]);
    expect(sendCalls()).toHaveLength(1);

    // K1-I2: the next press of the same text asks; nothing is sent before the answer.
    fireEvent.click(screen.getByTestId('new-task-send'));
    expect(await screen.findByTestId('new-task-resend-confirm')).toBeInTheDocument();
    expect(sendCalls()).toHaveLength(1);
    fireEvent.click(screen.getByTestId('new-task-resend-confirm-no'));
    expect(sendCalls()).toHaveLength(1);

    // The keyboard chord asks too.
    fireEvent.keyDown(screen.getByTestId('new-task-message'), { key: 'Enter', ctrlKey: true });
    expect(await screen.findByTestId('new-task-resend-confirm')).toBeInTheDocument();
    expect(sendCalls()).toHaveLength(1);
  });
});

describe('[#4638 R3] NewTaskDialog — "yes" after an unknown 2xx sends exactly once more', () => {
  it.each(UNKNOWN_2XX)('%s: the confirm\'s "yes" adds exactly one POST, and a sent answer closes the dialog', async (name) => {
    server.answers = [() => toWireResponse(row(name)), () => toWireResponse(row('S1 ChatMessage'))];
    renderShell();
    await openAndType('did it arrive');
    fireEvent.click(screen.getByTestId('new-task-send'));
    await waitFor(() => expect(screen.getByTestId('new-task-error')).toHaveAttribute('data-kind', 'unknown'));
    expect(sendCalls()).toHaveLength(1);

    fireEvent.click(screen.getByTestId('new-task-send'));
    expect(await screen.findByTestId('new-task-resend-confirm')).toBeInTheDocument();
    expect(sendCalls()).toHaveLength(1);
    fireEvent.click(screen.getByTestId('new-task-resend-confirm-yes'));
    await waitFor(() => expect(sendCalls()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    expect(sendCalls()).toHaveLength(2);
  });
});

describe('[#4638 R3] NewTaskDialog — controls that do not change', () => {
  it.each(SENT_2XX)('(negative control) %s: sent, as today — the dialog closes with the "sent" toast after one POST', async (name) => {
    server.answers = [() => toWireResponse(row(name))];
    renderShell();
    await openAndType('arrived');
    fireEvent.click(screen.getByTestId('new-task-send'));
    await waitFor(() => expect(screen.queryByTestId('new-task-dialog')).toBeNull());
    expect(nav.push).toHaveBeenCalledWith('/worktrees/wt-a-main?instance=codex-2');
    expect(await screen.findByTestId('toast-action-button')).toHaveTextContent('common.newTask.sentToast');
    expect(sendCalls()).toHaveLength(1);
  });

  it('(negative control) a typed not_sent refusal stays not_sent: the next press sends without a question', async () => {
    const refusal = wire(409, 'application/json', { error: 'prompt up', code: 'PROMPT_WAITING', sendOutcome: 'not_sent' });
    server.answers = [() => toWireResponse(refusal), () => toWireResponse(row('S1 ChatMessage'))];
    renderShell();
    await openAndType('again');
    fireEvent.click(screen.getByTestId('new-task-send'));
    await waitFor(() => expect(screen.getByTestId('new-task-error')).toHaveAttribute('data-kind', 'prompt_waiting'));
    fireEvent.click(screen.getByTestId('new-task-send'));
    await waitFor(() => expect(sendCalls()).toHaveLength(2));
    expect(screen.queryByTestId('new-task-resend-confirm')).toBeNull();
  });
});
