/**
 * The Auto-Yes toggle of a tool the operator stopped
 * (`CM_AUTOYES_DIALOG_GATE=<tool>=stop`, Issue #3823).
 *
 * ON and OFF are the person's own choice and keep working; what changes is the
 * label beside the switch while ON. It stands in place of the answer mode and of
 * the contract's label: "おまかせ" next to "停止中" would leave the reader to pick
 * one. What may stand in the row is written out below, word for word, and every
 * scene must show exactly that.
 *
 * Then the three places that draw the toggle — the phone composer, the PC split
 * and a Sessions tile — each from what the API answers, `notAnswering`. The read
 * the worktree screen repeats (`/current-output`) does not carry it, and the label
 * must survive that read. No screen knows the variable's name.
 *
 * Rendered with the real next-intl over the real dictionaries, in both languages.
 *
 * @vitest-environment jsdom
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import React, { type ReactElement } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';
import { walkTree } from '@tests/helpers/tolerant-walk';

vi.mock('next-intl', async (importOriginal) => await importOriginal<typeof import('next-intl')>());

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-3823',
  useSearchParams: () => new URLSearchParams(),
}));

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => viewport.mobile,
  MOBILE_BREAKPOINT: 768,
}));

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
  SidebarProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));

vi.mock('@/hooks/useFileTabs', () => ({
  useFileTabs: () => [
    { tabs: [], activeIndex: null },
    {
      dispatch: vi.fn(),
      openFile: vi.fn().mockReturnValue('opened'),
      closeTab: vi.fn(),
      activateTab: vi.fn(),
      onFileRenamed: vi.fn(),
      onFileDeleted: vi.fn(),
      moveToFront: vi.fn(),
    },
  ],
}));

vi.mock('@/components/error/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/worktree/TerminalDisplay', () => ({
  TerminalDisplay: () => (
    <div data-testid="terminal-display">
      <div role="log" />
    </div>
  ),
}));

vi.mock('@/components/worktree/HistoryPane', () => ({
  HistoryPane: () => <div data-testid="history-pane" />,
  splitHistorySlotId: (idx: number) => `split-history-slot-${idx}`,
}));

vi.mock('@/components/worktree/ChatTranscript', () => ({
  ChatTranscript: () => (
    <div data-testid="chat-transcript">
      <div data-testid="chat-transcript-scroll-container" />
    </div>
  ),
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID: 'chat-transcript-scroll-container',
}));

vi.mock('@/components/worktree/NavigationButtons', () => ({
  NavigationButtons: () => <div data-testid="navigation-buttons" />,
}));

const { useTerminalPanePollingMock, useSplitMessagesMock } = vi.hoisted(() => ({
  useTerminalPanePollingMock: vi.fn(),
  useSplitMessagesMock: vi.fn(),
}));
vi.mock('@/hooks/useTerminalPanePolling', () => ({ useTerminalPanePolling: useTerminalPanePollingMock }));
vi.mock('@/hooks/useSplitMessages', () => ({
  useSplitMessages: useSplitMessagesMock,
  SPLIT_MESSAGES_POLL_INTERVAL_MS: 5000,
}));

import { NextIntlClientProvider } from 'next-intl';
import { SessionTile } from '@/components/sessions/SessionTile';
import { AutoYesToggle, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { AUTO_YES_CONTRACT_REFRESH_MS } from '@/hooks/useWorktreeDetailController';
import type { Worktree } from '@/types/models';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const WT = 'wt-3823';
const HOUR = 3_600_000;
const NOW = new Date('2027-01-01T00:00:00Z').getTime();
const STOPPED = 'stopped-by-operator';
const BADGE = 'auto-yes-stopped-by-operator';
const MODE_BADGE = 'auto-yes-answer-mode';

const LANGUAGES = [
  {
    language: 'ja',
    label: '停止中（サーバーの設定）',
    title:
      'サーバーの設定で止めているため、Auto Yes は ON でもこの道具の確認に答えません。確認はあなたが答えます。また答えさせるには、サーバーの設定を変えて再起動します。',
    mode: 'Auto Yes モード',
    target: 'Auto Yes の対象',
    left: '残り時間',
    unsupported: '非対応',
  },
  {
    language: 'en',
    label: 'Stopped (server setting)',
    title:
      'The server is set to stop Auto Yes for this tool, so it answers none of its confirmations even while ON. You answer them. To have Auto Yes answer again, change the server setting and restart the server.',
    mode: 'Auto Yes mode',
    target: 'Auto Yes target',
    left: 'Time remaining',
    unsupported: 'Not supported',
  },
] as const;

const TOOLS = [
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['copilot', 'Copilot'],
  ['opencode', 'OpenCode'],
  ['opencode-v2', 'OpenCode V2'],
  ['antigravity', 'Antigravity'],
  ['command-code', 'Command Code'],
] as const;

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

function messagesOf(language: string): Record<string, Record<string, unknown>> {
  const directory = path.join(REPO_ROOT, 'locales', language);
  return Object.fromEntries(
    readdirSync(directory)
      .filter((file) => file.endsWith('.json'))
      .map((file) => [path.basename(file, '.json'), JSON.parse(readFileSync(path.join(directory, file), 'utf8'))])
  );
}

const inLanguage = (language: string, ui: ReactElement): ReactElement => (
  <NextIntlClientProvider
    locale={language}
    timeZone="UTC"
    messages={messagesOf(language)}
    onError={(error) => {
      throw error;
    }}
  >
    {ui}
  </NextIntlClientProvider>
);

function makeOnToggle() {
  return vi.fn<(params: AutoYesToggleParams) => Promise<void>>().mockResolvedValue(undefined);
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: `http://localhost/api/worktrees/${WT}`,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

beforeAll(() => installRadixJsdomPolyfills());

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  useTerminalPanePollingMock.mockReturnValue({
    terminal: {
      output: 'row 1',
      realtimeSnippet: 'row 1',
      isRunning: true,
      isThinking: false,
      sessionStatus: 'ready',
      isSelectionListActive: false,
      isPagerActive: false,
      isDismissablePanelActive: false,
      isUnclassifiedActive: false,
      composerText: '',
      attaching: false,
      autoScroll: true,
    },
    prompt: { visible: false, data: null, messageId: null, answering: false },
    agentSession: { session: null, context: null, diff: null },
    setAutoScroll: vi.fn(),
    setPromptAnswering: vi.fn(),
    clearPrompt: vi.fn(),
    refresh: vi.fn(),
  });
  useSplitMessagesMock.mockReturnValue({ messages: [], isLoading: false, refresh: vi.fn(() => Promise.resolve()) });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(LANGUAGES)('[#3823] the toggle in $language', ({ language, label, title, mode, target, left, unsupported }) => {
  const switchWords = [`[aria-label] ${mode}`, 'Auto Yes'];
  const badge = [`[title] ${title}`, label];
  const countdown = [`[aria-label] ${left}`, '1:00:00'];
  const on = { enabled: true, expiresAt: NOW + HOUR };
  const off = { enabled: false, expiresAt: null };

  beforeEach(() => {
    // The countdown is one of the words; only the clock stands still.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  describe.each(TOOLS)('%s', (tool, name) => {
    const named = [`[aria-label] ${target}`, '(', name, ')'];

    it.each(['recommended', 'careful'] as const)('ON under %s and a contract that stops it: these words and no others', (answerMode) => {
      const { container } = render(
        inLanguage(
          language,
          <AutoYesToggle
            {...on}
            onToggle={makeOnToggle()}
            cliToolName={tool}
            answerMode={answerMode}
            blockedByContract
            notAnswering={STOPPED}
          />
        )
      );
      expect(wordsOf(container)).toEqual([...switchWords, ...named, ...badge, ...countdown]);
    });

    it('ON where the tab names the tool (the phone): these words and no others', () => {
      const { container } = render(
        inLanguage(
          language,
          <AutoYesToggle
            {...on}
            onToggle={makeOnToggle()}
            cliToolName={tool}
            answerMode="recommended"
            notAnswering={STOPPED}
            inline
            showToolName={false}
          />
        )
      );
      expect(wordsOf(container)).toEqual([...switchWords, ...badge, ...countdown]);
    });

    it('OFF: nothing is said of it', () => {
      const { container } = render(
        inLanguage(language, <AutoYesToggle {...off} onToggle={makeOnToggle()} cliToolName={tool} notAnswering={STOPPED} />)
      );
      expect(wordsOf(container)).toEqual([...switchWords, ...named]);
    });

    it('control: ON and answering shows the mode, and no such label', () => {
      render(
        inLanguage(language, <AutoYesToggle {...on} onToggle={makeOnToggle()} cliToolName={tool} answerMode="recommended" />)
      );
      expect(screen.queryByTestId(BADGE)).toBeNull();
      expect(screen.getByTestId(MODE_BADGE)).toBeInTheDocument();
    });
  });

  it('can still be turned off, and on', async () => {
    const onToggle = makeOnToggle();
    const toggle = (state: typeof on | typeof off) =>
      inLanguage(language, <AutoYesToggle {...state} onToggle={onToggle} cliToolName="claude" notAnswering={STOPPED} />);
    const { rerender } = render(toggle(on));
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(onToggle).toHaveBeenCalledTimes(1));
    expect(onToggle.mock.calls[0][0]).toMatchObject({ enabled: false });

    rerender(toggle(off));
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(within(screen.getByRole('dialog')).getByTestId('confirm-button'));
    await waitFor(() => expect(onToggle).toHaveBeenCalledTimes(2));
    expect(onToggle.mock.calls[1][0]).toMatchObject({ enabled: true });
  });

  it.each(['gemini', 'vibe-local'])('%s says it is not supported, not this', (tool) => {
    render(
      inLanguage(language, <AutoYesToggle {...on} onToggle={makeOnToggle()} cliToolName={tool} notAnswering={STOPPED} />)
    );
    expect(screen.queryByTestId(BADGE)).toBeNull();
    expect(screen.getByTestId('auto-yes-unsupported').textContent).toBe(unsupported);
  });
});

describe.each([
  ['the phone composer', true],
  ['the PC split', false],
])('[#3823] %s shows what the API says', (_label, mobile) => {
  let notAnswering: string | undefined;
  let enabled: boolean;
  let polls: number;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState({}, '', `/worktrees/${WT}`);
    viewport.mobile = mobile;
    notAnswering = STOPPED;
    enabled = true;
    polls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/current-output')) {
          polls += 1;
          return Promise.resolve(
            jsonResponse({
              isRunning: true,
              fullOutput: 'row 1',
              realtimeSnippet: 'row 1',
              thinking: false,
              sessionStatus: 'ready',
              isSelectionListActive: false,
              isPagerActive: false,
              isUnclassifiedActive: false,
              isPromptWaiting: false,
              promptData: null,
              // As the route answers: it does not say why nothing is answered.
              autoYes: { enabled, expiresAt: null, lastSuppression: null },
              ...(enabled ? { autoYesAnswerMode: 'recommended' } : {}),
            })
          );
        }
        const said = enabled && notAnswering ? { notAnswering } : {};
        if (url.includes('/auto-yes') && init?.method === 'POST') {
          enabled = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled;
          return Promise.resolve(
            jsonResponse({
              enabled,
              expiresAt: enabled ? Date.now() + HOUR : null,
              ...(enabled ? { answerMode: 'recommended' } : {}),
              ...(enabled && notAnswering ? { notAnswering } : {}),
            })
          );
        }
        if (url.includes('/auto-yes')) {
          return Promise.resolve(jsonResponse({ instances: { claude: { enabled, expiresAt: null, ...said } } }));
        }
        if (url.includes('/messages')) return Promise.resolve(jsonResponse([]));
        if (url.includes('/tasks')) return Promise.resolve(jsonResponse({ tasks: [] }));
        if (url.includes('/verify/runs')) return Promise.resolve(jsonResponse({ runs: [] }));
        return Promise.resolve(
          jsonResponse({
            id: WT,
            name: 'feature/3823',
            path: '/tmp/wt',
            repositoryPath: '/tmp/repo',
            repositoryName: 'CommandMate',
            selectedAgents: ['claude'],
            agentInstances: [{ id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 }],
            sessionStatusByCli: { claude: { isRunning: true, isWaitingForResponse: false, isProcessing: false } },
          })
        );
      })
    );
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  async function pass(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function open(): Promise<void> {
    render(inLanguage('ja', <WorktreeDetailRefactored worktreeId={WT} />));
    await pass(300);
    await screen.findAllByRole('switch');
  }

  it('the label stands from the first read and survives the repeated one', async () => {
    await open();
    expect(screen.getByTestId(BADGE).textContent).toBe('停止中（サーバーの設定）');

    // Looked at all the way, and only up to the next whole re-read, which would
    // bring back a label the repeated read had taken away.
    const before = polls;
    for (let passed = 300; passed < AUTO_YES_CONTRACT_REFRESH_MS - 1_000; passed += 500) {
      await pass(500);
      expect(screen.queryByTestId(BADGE), `${passed}ms, ${polls - before} reads`).not.toBeNull();
      expect(screen.queryByTestId(MODE_BADGE)).toBeNull();
    }
    expect(polls - before).toBeGreaterThan(1);
  });

  it('it goes when a later read no longer says so (the server was restarted without the setting)', async () => {
    await open();
    notAnswering = undefined;
    await pass(AUTO_YES_CONTRACT_REFRESH_MS);
    await pass(300);

    expect(screen.queryByTestId(BADGE)).toBeNull();
  });

  it('turning it on here shows it at once; off, it is gone', async () => {
    enabled = false;
    await open();
    expect(screen.queryByTestId(BADGE)).toBeNull();

    fireEvent.click(screen.getByRole('switch', { name: 'Auto Yes モード' }));
    fireEvent.click(screen.getByTestId('confirm-button'));
    await pass(300);
    expect(screen.getByTestId(BADGE)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('switch', { name: 'Auto Yes モード' }));
    await pass(300);
    expect(screen.queryByTestId(BADGE)).toBeNull();
  });
});

describe('[#3823] a Sessions tile shows what the API says', () => {
  const on = (notAnswering?: string) => ({
    enabled: true,
    expiresAt: Date.now() + HOUR,
    ...(notAnswering ? { notAnswering } : {}),
  });

  function tile(autoYesByInstance: Record<string, unknown>): ReactElement {
    const worktree = {
      id: WT,
      name: 'feature/3823',
      branch: 'feature/3823',
      path: '/tmp/wt',
      repositoryPath: '/tmp/repo',
      repositoryName: 'CommandMate',
      agentInstances: [
        { id: 'codex', cliTool: 'codex', alias: '', order: 0 },
        { id: 'claude', cliTool: 'claude', alias: '', order: 1 },
      ],
      autoYesByInstance,
      autoYesAnswerModeByInstance: { codex: 'recommended', claude: 'recommended' },
    } as unknown as Worktree;
    return inLanguage('ja', <SessionTile worktree={worktree} enabled connectivity={{ offline: false, reachable: true }} />);
  }
  const composer = () => within(screen.getByTestId(`session-tile-composer-${WT}`));

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as { enabled?: boolean }) : {};
        return jsonResponse(body.enabled ? { ...on(STOPPED), answerMode: 'recommended' } : { enabled: false, expiresAt: null });
      })
    );
  });

  it('from the list row, for the instance it names and no other', () => {
    render(tile({ codex: on(STOPPED), claude: on() }));
    expect(composer().getByTestId(BADGE)).toBeInTheDocument();
    expect(composer().queryByTestId(MODE_BADGE)).toBeNull();

    fireEvent.change(screen.getByTestId(`session-tile-instance-${WT}`), { target: { value: 'claude' } });
    expect(composer().queryByTestId(BADGE)).toBeNull();
    expect(composer().getByTestId(MODE_BADGE)).toBeInTheDocument();
  });

  it('from the answer to its own toggle, at once', async () => {
    render(tile({}));
    expect(composer().queryByTestId(BADGE)).toBeNull();

    fireEvent.click(composer().getByRole('switch'));
    fireEvent.click(screen.getByTestId('confirm-button'));

    await waitFor(() => expect(composer().getByTestId(BADGE)).toBeInTheDocument());
  });

  it('a reason it does not know shows nothing of this', () => {
    render(tile({ codex: on('some-later-reason') }));
    expect(composer().queryByTestId(BADGE)).toBeNull();
    expect(composer().getByTestId(MODE_BADGE)).toBeInTheDocument();
  });
});

describe('[#3823] no screen knows the setting', () => {
  it('the variable is named nowhere under src/components and src/hooks', () => {
    const naming: string[] = [];
    let read = 0;
    for (const directory of ['src/components', 'src/hooks']) {
      walkTree(path.join(REPO_ROOT, directory), (full, _name, stat) => {
        if (!stat.isFile()) return;
        read += 1;
        if (readFileSync(full, 'utf8').includes('CM_AUTOYES_DIALOG_GATE')) naming.push(path.relative(REPO_ROOT, full));
      });
    }
    expect(read).toBeGreaterThan(300);
    expect(naming).toEqual([]);
  });
});
