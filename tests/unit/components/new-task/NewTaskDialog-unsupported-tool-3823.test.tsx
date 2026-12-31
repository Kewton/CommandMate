/**
 * The New task dialog's Auto-Yes field on a tool Auto-Yes does not support
 * (Issue #3823).
 *
 * The notice stands before a duration is picked and beside a grant that is
 * already on. The answer mode is not offered: neither choice would change
 * anything. Turning it on is not refused. Same harness as
 * `NewTaskDialog-answer-mode-3863.test.tsx`.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const locale = vi.hoisted(() => ({ current: 'ja' }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});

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
import { KeyboardShortcutsProvider } from '@/contexts/KeyboardShortcutsContext';
import {
  buildRepositories,
  buildWorktrees,
  jsonResponse,
  SENT_MESSAGE,
} from '../../lib/new-task/new-task-fixtures';

const server = vi.hoisted(() => ({
  send: { status: 201, body: {} } as { status: number; body: unknown },
  calls: [] as Array<{ url: string; method: string; body: unknown }>,
  /** Overrides the list payload's worktrees. */
  worktrees: null as unknown[] | null,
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

function renderShell(screenTarget: { worktreeId: string; instanceId: string }) {
  return render(
    <ToastProvider>
      <KeyboardShortcutsProvider>
        <NewTaskProvider>
          <ScreenTarget {...screenTarget} />
          <OpenButton />
          <NewTaskDialogHost />
        </NewTaskProvider>
      </KeyboardShortcutsProvider>
    </ToastProvider>,
  );
}

async function openDialog() {
  fireEvent.click(screen.getByTestId('open-new-task'));
  return screen.findByTestId('new-task-message');
}

beforeEach(() => {
  window.localStorage.clear();
  nav.push.mockClear();
  server.calls = [];
  server.send = { status: 201, body: SENT_MESSAGE };
  server.worktrees = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      server.calls.push({ url, method, body });
      if (url === '/api/worktrees' && method === 'GET') {
        return jsonResponse({ worktrees: server.worktrees ?? buildWorktrees(), repositories: buildRepositories() });
      }
      if (url.endsWith('/auto-yes')) {
        return jsonResponse({ enabled: true, expiresAt: Date.now() + Number(body?.duration ?? 3600000), pollingStarted: true });
      }
      if (url.endsWith('/send')) {
        return jsonResponse(server.send.body, server.send.status);
      }
      return jsonResponse({}, 404);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

/** The fixture's worktrees, with `vibe-local` added where gemini is, and these instances on. */
function worktreesWith(...armed: string[]) {
  return buildWorktrees().map((worktree) =>
    worktree.id !== 'wt-b-main'
      ? worktree
      : {
          ...worktree,
          agentInstances: [
            ...(worktree.agentInstances ?? []),
            { id: 'vibe-local', cliTool: 'vibe-local' as const, alias: '', order: 3 },
          ],
          autoYesByInstance: Object.fromEntries(
            armed.map((id) => [id, { enabled: true, expiresAt: Date.now() + 3_600_000 }]),
          ),
        },
  );
}

const field = (): HTMLElement => screen.getByText('Auto-Yes', { selector: 'label' }).parentElement!;

const LANGUAGES = [
  {
    language: 'ja',
    notice: 'Auto-Yes はこの道具の確認に答えません（非対応）',
    promises: /自動で答え|自動応答|おまかせ|慎重/,
    risk: '自動応答により、意図しない操作',
  },
  {
    language: 'en',
    notice: 'Auto-Yes does not answer the confirmations of this tool (not supported)',
    promises: /are answered|answered automatically|Automatic responses|Careful|Recommended/i,
    risk: 'Automatic responses may result in unintended operations',
  },
] as const;

describe.each(LANGUAGES)('[#3823] NewTaskDialog in $language', ({ language, notice, promises, risk }) => {
  beforeEach(() => {
    locale.current = language;
  });

  describe.each(['gemini', 'vibe-local'])('%s', (tool) => {
    it('says so before and after a duration is picked, and offers no answer mode', async () => {
      server.worktrees = worktreesWith();
      renderShell({ worktreeId: 'wt-b-main', instanceId: tool });
      await openDialog();
      expect((await screen.findByTestId('new-task-auto-yes-unsupported')).textContent).toContain(notice);

      fireEvent.change(screen.getByTestId('new-task-auto-yes'), { target: { value: '3600000' } });

      expect(screen.getByTestId('new-task-auto-yes-unsupported').textContent).toContain(notice);
      expect(screen.queryByTestId('new-task-auto-yes-answer-mode-options')).toBeNull();
      expect(screen.queryByTestId('new-task-auto-yes-risk')).toBeNull();
      expect(field().textContent).not.toMatch(promises);
    });

    it('says so beside a grant that is already on', async () => {
      server.worktrees = worktreesWith(tool);
      renderShell({ worktreeId: 'wt-b-main', instanceId: tool });
      await openDialog();

      expect(await screen.findByTestId('new-task-auto-yes-active')).toBeDefined();
      expect(screen.getByTestId('new-task-auto-yes-unsupported').textContent).toContain(notice);
      expect(field().textContent).not.toMatch(promises);
    });
  });

  it('control: a supported tool shows no notice, and offers the answer mode', async () => {
    server.worktrees = worktreesWith();
    renderShell({ worktreeId: 'wt-b-main', instanceId: 'copilot' });
    await openDialog();
    fireEvent.change(await screen.findByTestId('new-task-auto-yes'), { target: { value: '3600000' } });

    expect(screen.queryByTestId('new-task-auto-yes-unsupported')).toBeNull();
    expect(screen.getByTestId('new-task-auto-yes-answer-mode-options')).toBeDefined();
    expect(field().textContent).toMatch(promises);
    expect(screen.getByTestId('new-task-auto-yes-risk').textContent).toContain(risk);
  });
});

describe('[#3823] NewTaskDialog — turning it on is not refused', () => {
  it('gemini: the grant is asked for, then the task is sent', async () => {
    locale.current = 'ja';
    server.worktrees = worktreesWith();
    renderShell({ worktreeId: 'wt-b-main', instanceId: 'gemini' });
    const textarea = await openDialog();
    await screen.findByTestId('new-task-auto-yes-unsupported');
    fireEvent.change(screen.getByTestId('new-task-auto-yes'), { target: { value: '3600000' } });
    fireEvent.change(textarea, { target: { value: 'go' } });
    fireEvent.click(screen.getByTestId('new-task-send'));

    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    const posts = server.calls.filter((call) => call.method === 'POST');
    expect(posts.map((call) => call.url)).toEqual(['/api/worktrees/wt-b-main/auto-yes', '/api/worktrees/wt-b-main/send']);
    expect(posts[0].body).toMatchObject({ enabled: true, cliToolId: 'gemini', duration: 3600000 });
  });
});
