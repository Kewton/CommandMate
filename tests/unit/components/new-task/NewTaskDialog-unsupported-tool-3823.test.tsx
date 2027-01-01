/**
 * The New task dialog's Auto-Yes field on a tool Auto-Yes does not support
 * (Issue #3823).
 *
 * The notice stands before a duration is picked and beside a grant that is
 * already on, and the answer mode is not offered: neither choice would change
 * anything. What the field may show is written out below, word for word, and
 * every scene must show exactly that. Turning it on is not refused. Same harness
 * as `NewTaskDialog-answer-mode-3863.test.tsx`, with the real next-intl over the
 * real dictionaries.
 *
 * @vitest-environment jsdom
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('next-intl', async (importOriginal) => await importOriginal<typeof import('next-intl')>());

const nav = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
}));

import { NextIntlClientProvider } from 'next-intl';
import { NewTaskProvider, useNewTask } from '@/contexts/NewTaskContext';
import { NewTaskDialogHost } from '@/components/new-task/NewTaskDialogHost';
import { ToastProvider } from '@/components/common/Toast';
import { useNewTaskScreenTarget } from '@/hooks/useNewTaskScreenTarget';
import { KeyboardShortcutsProvider } from '@/contexts/KeyboardShortcutsContext';
import type { CLIToolType } from '@/lib/cli-tools/types';
import {
  buildRepositories,
  buildWorktrees,
  jsonResponse,
  SENT_MESSAGE,
} from '../../lib/new-task/new-task-fixtures';

const server = vi.hoisted(() => ({
  send: { status: 201, body: {} } as { status: number; body: unknown },
  calls: [] as Array<{ url: string; method: string; body: unknown }>,
  /** What arming answers with; null = on for the asked-for duration. */
  autoYes: null as unknown,
  autoYesStatus: 200,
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

const LOCALES = path.resolve(__dirname, '../../../../locales');
const messagesOf = (language: string) =>
  Object.fromEntries(
    readdirSync(path.join(LOCALES, language)).map((file) => [
      path.basename(file, '.json'),
      JSON.parse(readFileSync(path.join(LOCALES, language, file), 'utf8')),
    ]),
  );

function renderShell(language: string, screenTarget: { worktreeId: string; instanceId: string }) {
  return render(
    <NextIntlClientProvider
      locale={language}
      timeZone="UTC"
      messages={messagesOf(language)}
      onError={(error) => {
        throw error;
      }}
    >
      <ToastProvider>
        <KeyboardShortcutsProvider>
          <NewTaskProvider>
            <ScreenTarget {...screenTarget} />
            <OpenButton />
            <NewTaskDialogHost />
          </NewTaskProvider>
        </KeyboardShortcutsProvider>
      </ToastProvider>
    </NextIntlClientProvider>,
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
  server.autoYes = null;
  server.autoYesStatus = 200;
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
        return jsonResponse(
          server.autoYes ?? { enabled: true, expiresAt: Date.now() + Number(body?.duration ?? 3600000), pollingStarted: true },
          server.autoYesStatus,
        );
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

const NOW = new Date('2027-01-01T00:00:00Z').getTime();
const SUPPORTED: readonly CLIToolType[] = [
  'claude',
  'codex',
  'copilot',
  'opencode',
  'opencode-v2',
  'antigravity',
  'command-code',
];
const UNSUPPORTED = ['gemini', 'vibe-local'] as const;

/** The fixture's worktrees, one of them with every tool on its roster, and these instances on. */
function worktreesWith(...armed: string[]) {
  return buildWorktrees().map((worktree) =>
    worktree.id !== 'wt-b-main'
      ? worktree
      : {
          ...worktree,
          agentInstances: [...SUPPORTED, ...UNSUPPORTED].map((tool, order) => ({
            id: tool,
            cliTool: tool,
            alias: '',
            order,
          })),
          // No session: every tool's row is then the same, whatever it does while one runs.
          sessionStatusByInstance: {},
          autoYesByInstance: Object.fromEntries(
            armed.map((id) => [id, { enabled: true, expiresAt: Date.now() + 3_600_000 }]),
          ),
        },
  );
}

const field = (): HTMLElement => screen.getByText('Auto-Yes', { selector: 'label' }).parentElement!;

const READ_ATTRIBUTES = ['title', 'aria-label', 'placeholder'] as const;

/** Every word under `root` in document order: one entry per text node, `[attribute]` before an attribute's. */
function wordsOf(root: Element): string[] {
  const words: string[] = [];
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? '').trim();
      if (text !== '') words.push(text);
      return;
    }
    if (node instanceof Element) {
      for (const attribute of READ_ATTRIBUTES) {
        const value = node.getAttribute(attribute);
        if (value) words.push(`[${attribute}] ${value}`);
      }
    }
    node.childNodes.forEach(visit);
  };
  visit(root);
  return words;
}

const HOURS = Array.from({ length: 24 }, (_, index) => index + 1);

const LANGUAGES = [
  {
    language: 'ja',
    notices: {
      gemini: 'Auto-Yes はこの道具の確認に答えません（非対応）。確認はあなたが答えます',
      'vibe-local':
        'Auto-Yes はこの道具の確認に答えません（非対応）。vibe-local は確認なしで実行する設定（`-y`）で起動しています',
    },
    keep: '変えない（無効のまま）',
    keepUnknown: '変えない（状態は不明）',
    durations: HOURS.map((hours) => `${hours}時間 有効にする`),
    active: 'このエージェントで有効（残り 1:00:00）。変更しません。',
    unknown: 'Auto-Yes の状態を確認できませんでした（有効になっている可能性があります）。',
    notTurnedOn: 'Auto-Yes を有効にできなかったため、送っていません。',
    scope: 'この依頼だけでなく、期限まで このエージェントに効きます。',
    promises: /自動で答え|自動応答|おまかせ|慎重/,
    risk: '自動応答により、意図しない操作',
  },
  {
    language: 'en',
    notices: {
      gemini: 'Auto-Yes does not answer the confirmations of this tool (not supported). You answer them',
      'vibe-local':
        'Auto-Yes does not answer the confirmations of this tool (not supported). vibe-local is started with the setting that runs without confirming (`-y`)',
    },
    keep: 'Leave off',
    keepUnknown: 'Leave as it is (state unknown)',
    durations: HOURS.map((hours) => (hours === 1 ? 'Turn on for 1 hour' : `Turn on for ${hours} hours`)),
    active: 'On for this agent, 1:00:00 left. Left as it is.',
    unknown: 'Could not confirm the Auto-Yes state; it may be on for this agent.',
    notTurnedOn: 'Auto-Yes could not be turned on, so nothing was sent.',
    scope: 'Applies to this agent until it expires, not only to this request.',
    promises: /are answered|answered automatically|Automatic responses|Careful|Recommended/i,
    risk: 'Automatic responses may result in unintended operations',
  },
] as const;

describe.each(LANGUAGES)(
  '[#3823] NewTaskDialog in $language',
  ({ language, notices, keep, keepUnknown, durations, active, unknown, notTurnedOn, scope, promises, risk }) => {
    beforeEach(() => {
      // The time left is one of the words; only the clock stands still.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
    });

    async function openOn(tool: string, ...armed: string[]): Promise<HTMLElement> {
      server.worktrees = worktreesWith(...armed);
      renderShell(language, { worktreeId: 'wt-b-main', instanceId: tool });
      return openDialog();
    }
    const pickOneHour = (): void => {
      fireEvent.change(screen.getByTestId('new-task-auto-yes'), { target: { value: '3600000' } });
    };

    describe.each(UNSUPPORTED)('%s', (tool) => {
      const head = ['Auto-Yes', notices[tool]];

      it('before a duration is picked: these words and no others', async () => {
        await openOn(tool);
        await screen.findByTestId('new-task-auto-yes');
        expect(wordsOf(field())).toEqual([...head, keep, ...durations]);
      });

      it('once a duration is picked: these words and no others', async () => {
        await openOn(tool);
        await screen.findByTestId('new-task-auto-yes');
        pickOneHour();
        expect(wordsOf(field())).toEqual([...head, keep, ...durations]);
      });

      it('beside a grant that is already on: these words and no others', async () => {
        await openOn(tool, tool);
        await screen.findByTestId('new-task-auto-yes-active');
        expect(wordsOf(field())).toEqual([...head, active]);
      });

      it('when the state could not be read: these words and no others', async () => {
        const textarea = await openOn(tool);
        // Armed with no expiry in the answer, and then the send is refused: the dialog stays up.
        server.autoYes = { enabled: true };
        server.send = { status: 500, body: { error: 'no' } };
        pickOneHour();
        fireEvent.change(textarea, { target: { value: 'go' } });
        fireEvent.click(screen.getByTestId('new-task-send'));
        await screen.findByTestId('new-task-auto-yes-unknown');
        expect(wordsOf(field())).toEqual([...head, keepUnknown, ...durations, unknown]);
      });

      it('when it could not be turned on: these words in the notice and the field, and no others', async () => {
        const textarea = await openOn(tool);
        // The route's own answer to a failure, which the notice repeats under its sentence.
        server.autoYes = { error: 'Failed to set auto-yes state' };
        server.autoYesStatus = 500;
        pickOneHour();
        fireEvent.change(textarea, { target: { value: 'go' } });
        fireEvent.click(screen.getByTestId('new-task-send'));
        const notice = await screen.findByTestId('new-task-error');
        expect(wordsOf(notice)).toEqual([notTurnedOn, 'Failed to set auto-yes state']);
        expect(wordsOf(field())).toEqual([...head, keep, ...durations]);
        expect(server.calls.filter((call) => call.url.endsWith('/send'))).toEqual([]);
      });
    });

    it.each(SUPPORTED)('%s: the field still says how long it applies, before and after a duration', async (tool) => {
      await openOn(tool);
      await screen.findByTestId('new-task-auto-yes');
      expect(screen.queryByTestId('new-task-auto-yes-unsupported')).toBeNull();
      expect(wordsOf(field())).toContain(scope);
      pickOneHour();
      expect(wordsOf(field())).toContain(scope);
    });

    it('control: a supported tool shows no notice, and offers the answer mode', async () => {
      await openOn('copilot');
      await screen.findByTestId('new-task-auto-yes');
      pickOneHour();

      expect(screen.queryByTestId('new-task-auto-yes-unsupported')).toBeNull();
      expect(screen.getByTestId('new-task-auto-yes-answer-mode-options')).toBeDefined();
      expect(field().textContent).toMatch(promises);
      expect(screen.getByTestId('new-task-auto-yes-risk').textContent).toContain(risk);
    });
  },
);

describe('[#3823] NewTaskDialog — turning it on is not refused', () => {
  it('gemini: the grant is asked for, then the task is sent', async () => {
    server.worktrees = worktreesWith();
    renderShell('ja', { worktreeId: 'wt-b-main', instanceId: 'gemini' });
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
