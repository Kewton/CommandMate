/**
 * The phone's question sheet says when the question it keeps was read
 * (Issue #5036).
 *
 * The sheet is drawn from the worktree screen's own read of `/current-output`,
 * not from the terminal pane's. While tmux does not answer, that read is a 503
 * with the code `session_state_unreadable`, and the question stays up. The sheet
 * covers the pane's line, so it has to carry its own.
 *
 * The A-number in each name is the row of the table this change was built from;
 * "行 N" after it is the row of the rule table the terminal pane was built from
 * (terminal-unreadable-mark-5036), read here off the screen's own requests. Row 5
 * (a pushed screen) has no counterpart: this read takes no push.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const env = vi.hoisted(() => ({
  /** Held in one object, as the real context holds it: an effect depends on it. */
  realtime: {
    status: 'disconnected' as const,
    connected: false,
    subscribe: () => {},
    unsubscribe: () => {},
    addListener: () => () => {},
  },
  router: { push: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), replace: vi.fn(), prefetch: vi.fn() },
  search: new URLSearchParams(),
}));

vi.mock('@/hooks/useRealtimeConnection', () => ({
  useRealtime: () => env.realtime,
  useRealtimeListener: () => {},
}));
vi.mock('next/navigation', () => ({
  useRouter: () => env.router,
  usePathname: () => '/worktrees/wt-sheet',
  useSearchParams: () => env.search,
}));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock('ja');
});
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => true, MOBILE_BREAKPOINT: 768 }));
vi.mock('@/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    groups: [], filteredGroups: [], allCommands: [], loading: false,
    error: null, filter: '', setFilter: vi.fn(), refresh: vi.fn(), isCatalogStale: false,
  }),
}));
vi.mock('@/components/error/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/worktree/MessageInput', () => ({ MessageInput: () => <div /> }));
vi.mock('@/components/worktree/TerminalDisplay', () => ({ TerminalDisplay: () => <div role="log" /> }));

import { MobilePromptSheet } from '@/components/mobile/MobilePromptSheet';
import { ToastProvider } from '@/components/common/Toast';
import { WorktreeDetailRefactored } from '@/components/worktree/WorktreeDetailRefactored';
import { SidebarProvider } from '@/contexts/SidebarContext';
import { useTerminalPanePolling } from '@/hooks/useTerminalPanePolling';
import { useWorktreeDetailController } from '@/hooks/useWorktreeDetailController';
import type { LivePromptData } from '@/types/models';
import { installRadixJsdomPolyfills } from '@tests/helpers/radix-jsdom';

const WORKTREE_ID = 'wt-sheet';
const START = new Date('2027-01-01T10:21:33.000Z').getTime();
const QUESTION = 'Do you want to proceed?';

const PROMPT = {
  type: 'multiple_choice',
  question: QUESTION,
  options: [
    { number: 1, label: 'Yes', isDefault: true },
    { number: 2, label: 'No', isDefault: false },
  ],
  status: 'pending',
};

const WAITING = {
  isRunning: true,
  isPromptWaiting: true,
  promptData: PROMPT,
  fullOutput: `${QUESTION}\n❯ 1. Yes\n  2. No\n`,
  sessionStatus: 'waiting',
};

const UNREADABLE = { error: 'tmux did not answer', code: 'session_state_unreadable' };
const FOREIGN = { error: 'another server', code: 'session_owned_by_other_server' };

const AGENTS = [
  { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
  { id: 'claude-2', cliTool: 'claude', alias: 'Claude 2', order: 1 },
  { id: 'codex', cliTool: 'codex', alias: 'Codex', order: 2 },
];

function detail(id: string): Record<string, unknown> {
  const running = { isRunning: true, isWaitingForResponse: true, isProcessing: false };
  return {
    id,
    name: 'feature/sheet',
    path: `/nonexistent-5036/${id}`,
    repositoryPath: '/nonexistent-5036',
    repositoryName: 'CommandMate',
    selectedAgents: ['claude', 'codex'],
    agentInstances: AGENTS,
    sessionStatusByCli: { claude: running, codex: running },
    sessionStatusByInstance: { claude: running, 'claude-2': running, codex: running },
  };
}

interface Pending {
  url: string;
  done: boolean;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

let pending: Pending[] = [];
/** When set, `/current-output` is answered by this instead of by hand. */
let automatic: (() => Promise<Response>) | null = null;
/** When each `/current-output` request left, in ms from START. */
let asked: number[] = [];
let posts: { path: string; body: Record<string, unknown> }[] = [];

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: '',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => {
      if (body === undefined) throw new SyntaxError('not JSON');
      return body;
    },
  } as unknown as Response;
}

const originalFetch = global.fetch;

beforeAll(() => installRadixJsdomPolyfills());

beforeEach(() => {
  window.localStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  pending = [];
  automatic = null;
  asked = [];
  posts = [];
  global.fetch = vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    const path = url.split('?')[0];
    if (init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(String(init.body ?? '{}')) });
      return Promise.resolve(respond(200, { success: true, enabled: false, expiresAt: null }));
    }
    if (path.endsWith('/current-output')) {
      asked.push(Date.now() - START);
      if (automatic) return automatic();
      return new Promise<Response>((resolve, reject) => {
        pending.push({ url, done: false, resolve, reject });
      });
    }
    if (path.endsWith('/messages')) return Promise.resolve(respond(200, []));
    if (path.endsWith('/auto-yes')) return Promise.resolve(respond(200, { instances: {} }));
    if (path.endsWith('/tasks')) return Promise.resolve(respond(200, { tasks: [] }));
    if (path.endsWith('/verify/runs')) return Promise.resolve(respond(200, { runs: [] }));
    const match = /\/api\/worktrees\/([^/]+)$/.exec(path);
    if (match) return Promise.resolve(respond(200, detail(match[1])));
    return Promise.resolve(respond(404, { error: 'Not found' }));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  global.fetch = originalFetch;
});

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function settle(index: number, status: number, body: unknown): void {
  pending[index].done = true;
  pending[index].resolve(respond(status, body));
}

/** Answers everything that is waiting, including what an answer sets off. */
async function drain(status: number, body: unknown): Promise<void> {
  await flush();
  while (pending.some((p) => !p.done)) {
    pending.forEach((p, index) => {
      if (!p.done) settle(index, status, body);
    });
    await flush();
  }
}

/** The worktree screen's controller on a phone, its first read answered. */
async function openScreen(status = 200, body: unknown = WAITING) {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const view = renderHook((props: { worktreeId: string }) => useWorktreeDetailController(props), {
    initialProps: { worktreeId: WORKTREE_ID },
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <ToastProvider>
        <SidebarProvider>{children}</SidebarProvider>
      </ToastProvider>
    ),
  });
  await drain(status, body);
  const current = () => view.result.current;
  const mark = () => current().promptScreenUnreadable ?? null;
  /** A request of the case's own; returns its index in `pending`. */
  const ask = (): number => {
    act(() => {
      void current().fetchCurrentOutput();
    });
    return pending.length - 1;
  };
  const answer = async (index: number, code: number, content: unknown): Promise<void> => {
    settle(index, code, content);
    await flush();
  };
  /** Asks now and answers it. */
  const poll = async (code: number, content: unknown): Promise<void> => {
    await answer(ask(), code, content);
  };
  return { ...view, current, mark, ask, answer, poll };
}

type Screen = Awaited<ReturnType<typeof openScreen>>;

const SWITCHES: [string, (view: Screen) => void][] = [
  ['seat', (view) => act(() => view.current().setActiveInstanceId('claude-2'))],
  ['CLI', (view) => act(() => view.current().setActiveInstanceId('codex'))],
  ['worktree', (view) => view.rerender({ worktreeId: 'wt-sheet-other' })],
];

describe('A7: the mark on the screen’s own read, row by row (Issue #5036)', () => {
  it('A7 行 1: a 503 with the code marks with the time the question was read', async () => {
    const view = await openScreen();
    const prompt = view.current().state.prompt;
    vi.setSystemTime(START + 7_000);

    await view.poll(503, UNREADABLE);

    expect(view.mark()).toStrictEqual({ lastReadAt: START });
    expect(view.current().state.prompt).toBe(prompt);
    expect(prompt.data?.question).toBe(QUESTION);
  });

  it('A7 行 1: a screen that has read nothing is marked with no time', async () => {
    const view = await openScreen(503, UNREADABLE);

    expect(view.mark()).toStrictEqual({ lastReadAt: null });
  });

  it('A7 行 1: a 503 that takes longer than the polling interval still marks', async () => {
    const view = await openScreen();
    automatic = () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(respond(503, UNREADABLE)), 5_000);
      });

    await flush(12_000);

    expect(view.mark()).toStrictEqual({ lastReadAt: START });
  });

  it.each([
    ['a 200', 200, WAITING],
    ['the 409 of another server', 409, FOREIGN],
  ])('A7 行 3: %s clears the mark and moves the time on', async (_name, status, body) => {
    const view = await openScreen();
    await view.poll(503, UNREADABLE);
    expect(view.mark()).toStrictEqual({ lastReadAt: START });
    vi.setSystemTime(START + 30_000);

    await view.poll(status, body);

    expect(view.mark()).toBeNull();
    vi.setSystemTime(START + 40_000);
    await view.poll(503, UNREADABLE);
    expect(view.mark()).toStrictEqual({ lastReadAt: START + 30_000 });
  });

  it.each([
    ['200', 200, WAITING],
    ['500', 500, { error: 'x' }],
  ])('A7 行 4 (順): an old 503 after a newer %s does not mark', async (_name, status, body) => {
    const view = await openScreen();
    const older = view.ask();
    const newer = view.ask();

    await view.answer(newer, status, body);
    await view.answer(older, 503, UNREADABLE);

    expect(view.mark()).toBeNull();
  });

  it('A7 行 1・3 (順): the earlier request’s 503 marks, then the later one’s 200 clears', async () => {
    const view = await openScreen();
    const earlier = view.ask();
    const later = view.ask();
    vi.setSystemTime(START + 6_000);

    await view.answer(earlier, 503, UNREADABLE);
    expect(view.mark()).toStrictEqual({ lastReadAt: START });

    await view.answer(later, 200, WAITING);
    expect(view.mark()).toBeNull();
  });

  it('A7 行 4 (消えない): a 200 of another tool and an old 200 change nothing', async () => {
    const view = await openScreen();
    await view.poll(503, UNREADABLE);
    const mark = view.mark();
    vi.setSystemTime(START + 20_000);
    const older = view.ask();
    const newer = view.ask();

    await view.answer(newer, 200, { ...WAITING, cliToolId: 'codex' });
    await view.answer(older, 200, WAITING);

    expect(mark).toStrictEqual({ lastReadAt: START });
    expect(view.mark()).toBe(mark);
  });

  describe.each(SWITCHES)('the %s is changed', (name, change) => {
    it.each([
      ['503', 503, UNREADABLE],
      ['200', 200, WAITING],
    ])(`A7 行 4 (順, ${name}): the previous target’s late %s changes nothing`, async (_status, code, body) => {
      const view = await openScreen();
      const previous = view.ask();

      change(view);
      await flush();
      await view.answer(previous, code, body);

      expect(view.mark()).toBeNull();
      await view.poll(503, UNREADABLE);
      expect(view.mark()).toStrictEqual({ lastReadAt: null });
    });

    it(`A7 行 6 (${name}): the mark and the time are cleared`, async () => {
      const view = await openScreen();
      await view.poll(503, UNREADABLE);
      expect(view.mark()).toStrictEqual({ lastReadAt: START });

      change(view);
      await flush();

      expect(view.mark()).toBeNull();
      await view.poll(503, UNREADABLE);
      expect(view.mark()).toStrictEqual({ lastReadAt: null });
    });
  });

  it('A7 行 4: a 503 for a request sent before the session was ended does not mark', async () => {
    const view = await openScreen();
    const previous = view.ask();
    act(() => view.current().openActiveKillConfirm());
    await act(async () => {
      await view.current().handleKillConfirm();
    });
    expect(posts.map((post) => post.path)).toEqual([expect.stringContaining('kill-session')]);

    await view.answer(previous, 503, UNREADABLE);

    expect(view.mark()).toBeNull();
  });

  it('A7 行 4: a 503 for a request sent before Auto-Yes was switched does not mark', async () => {
    const view = await openScreen();
    const previous = view.ask();
    await act(async () => {
      await view.current().handleAutoYesToggle({ enabled: false });
    });

    await view.answer(previous, 503, UNREADABLE);

    expect(view.mark()).toBeNull();
  });

  it('A7 行 7: further 503s keep the same object', async () => {
    const view = await openScreen();
    await view.poll(503, UNREADABLE);
    const mark = view.mark();
    vi.setSystemTime(START + 4_000);

    await view.poll(503, UNREADABLE);
    await view.poll(503, UNREADABLE);

    expect(mark).toStrictEqual({ lastReadAt: START });
    expect(view.mark()).toBe(mark);
  });

  it('A7 行 8: the mark stays past the 60 seconds the lists hold a state for', async () => {
    const view = await openScreen();
    automatic = async () => respond(503, UNREADABLE);

    await flush(61_000);

    expect(view.mark()).toStrictEqual({ lastReadAt: START });
    expect(view.current().state.prompt.data?.question).toBe(QUESTION);
  });
});

const OTHER_FAILURES: [string, (p: Pending) => void][] = [
  ['a 503 with another code', (p) => p.resolve(respond(503, { code: 'something_else' }))],
  ['a 503 whose body is not JSON', (p) => p.resolve(respond(503, undefined))],
  ['a 500', (p) => p.resolve(respond(500, UNREADABLE))],
  ['a network failure', (p) => p.reject(new Error('offline'))],
];

describe('A8: other failures (Issue #5036)', () => {
  it.each(OTHER_FAILURES)('A8 (付かない): %s does not mark', async (_name, fail) => {
    const view = await openScreen();
    const index = view.ask();

    pending[index].done = true;
    fail(pending[index]);
    await flush();

    expect(view.mark()).toBeNull();
    expect(view.current().state.prompt.visible).toBe(true);
  });

  it.each(OTHER_FAILURES)('A8 (消えない): %s leaves the mark', async (_name, fail) => {
    const view = await openScreen();
    await view.poll(503, UNREADABLE);
    const mark = view.mark();
    const index = view.ask();

    pending[index].done = true;
    fail(pending[index]);
    await flush();

    expect(mark).toStrictEqual({ lastReadAt: START });
    expect(view.mark()).toBe(mark);
  });
});

// -----------------------------------------------------------------------------
// The sheet
// -----------------------------------------------------------------------------

/** What `/current-output` answers next, on the whole screen. */
let next: { status: number; body: unknown } = { status: 200, body: WAITING };
let unreadableAnswers = 0;

async function openSheet(): Promise<HTMLElement> {
  next = { status: 200, body: WAITING };
  unreadableAnswers = 0;
  automatic = async () => {
    if (next.status === 503) unreadableAnswers += 1;
    return respond(next.status, next.body);
  };
  render(
    <ToastProvider>
      <SidebarProvider>
        <WorktreeDetailRefactored worktreeId={WORKTREE_ID} />
      </SidebarProvider>
    </ToastProvider>,
  );
  return screen.findByTestId('mobile-prompt-sheet', {}, { timeout: 10_000 });
}

/** tmux stops answering, and two of those answers have been taken in. */
async function stopAnswering(): Promise<void> {
  next = { status: 503, body: UNREADABLE };
  await waitFor(() => expect(unreadableAnswers).toBeGreaterThanOrEqual(4), { timeout: 20_000 });
}

/** What can be read and pressed in the sheet. */
function controls(sheet: HTMLElement) {
  return {
    title: document.getElementById(sheet.getAttribute('aria-labelledby')!)!.textContent,
    question: within(sheet).getByText(QUESTION).textContent,
    radios: within(sheet)
      .getAllByRole('radio')
      .map((radio) => ({ checked: radio.getAttribute('aria-checked') ?? String((radio as HTMLInputElement).checked) })),
    buttons: within(sheet)
      .getAllByRole('button')
      .map((button) => ({ name: button.textContent, disabled: (button as HTMLButtonElement).disabled })),
    focusable: [...sheet.querySelectorAll('button, input, a, [tabindex]')].map((el) => el.tagName),
  };
}

async function chooseAndSend(sheet: HTMLElement): Promise<Record<string, unknown>[]> {
  fireEvent.click(within(sheet).getByRole('button', { name: '送信' }));
  await waitFor(() => expect(posts.length).toBeGreaterThan(0), { timeout: 10_000 });
  await act(async () => {});
  return posts
    .filter((post) => post.path.endsWith('/prompt-response'))
    .map(({ body }) => ({ ...body, operationKey: typeof body.operationKey }));
}

describe('the sheet on the phone (Issue #5036)', () => {
  it('A7: the line is inside the sheet, under the handle and over the question, and goes on a 200', async () => {
    const sheet = await openSheet();
    expect(within(sheet).queryByTestId('terminal-unreadable-notice')).toBeNull();

    await stopAnswering();

    const notice = await within(sheet).findByTestId('terminal-unreadable-notice');
    expect(notice.textContent).toMatch(/^\d{2}:\d{2}:\d{2} に確認 · tmux が答えないため/);
    const handle = within(sheet).getByTestId('drag-handle');
    const question = within(sheet).getByText(QUESTION);
    expect(handle.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(notice.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    next = { status: 200, body: WAITING };
    await waitFor(() => expect(within(sheet).queryByTestId('terminal-unreadable-notice')).toBeNull(), {
      timeout: 20_000,
    });
  });

  it('A9 (対照): the question, the choice made and what can be pressed are as before, and it sends once', async () => {
    const answers: Record<string, unknown>[][] = [];
    for (const marked of [false, true]) {
      posts = [];
      const sheet = await openSheet();
      fireEvent.click(within(sheet).getAllByRole('radio')[1]);
      const before = controls(sheet);
      if (marked) await stopAnswering();

      expect(controls(sheet)).toStrictEqual(before);
      answers.push(await chooseAndSend(sheet));
      cleanup();
    }

    expect(answers[1]).toHaveLength(1);
    expect(answers[1]).toStrictEqual(answers[0]);
    expect(answers[1][0].answer).toBe('2');
  });

  it('A9 (対照): with no mark the sheet draws what it drew with none passed', () => {
    const draw = (extra: object): string => {
      const view = render(
        <MobilePromptSheet
          promptData={PROMPT as unknown as LivePromptData}
          visible
          answering={false}
          onRespond={async () => {}}
          {...extra}
        />,
      );
      const html = view.container.innerHTML.replace(/:r[0-9a-z]+:/g, ':id:').replace(/_r_[0-9a-z]+_/g, ':id:');
      cleanup();
      return html;
    };

    expect(draw({ screenUnreadable: null })).toBe(draw({}));
  });
});

// -----------------------------------------------------------------------------
// A12: how often the screen is asked
// -----------------------------------------------------------------------------

const ANSWERS: [string, () => Promise<Response>][] = [
  ['200', async () => respond(200, WAITING)],
  ['503', async () => respond(503, UNREADABLE)],
  ['500', async () => respond(500, { error: 'x' })],
  ['a network failure', async () => Promise.reject(new Error('offline'))],
];

/** When the requests of the next 10 s left, after a first read that worked. */
const PANE_ASKED = [2_000, 4_000, 6_000, 8_000, 10_000];
const SCREEN_ASKED = [2_000, 4_000, 6_000, 8_000, 10_000];

describe('A12: the polling is as it was (Issue #5036)', () => {
  it.each(ANSWERS)('A12 (対照): the pane, while it is answered %s', async (_name, answer) => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    renderHook(() => useTerminalPanePolling({ worktreeId: WORKTREE_ID, cliToolId: 'claude' }));
    await drain(200, WAITING);
    asked = [];
    automatic = answer;

    await flush(10_000);

    expect(asked).toStrictEqual(PANE_ASKED);
  });

  it.each(ANSWERS)('A12 (対照): the worktree screen, while it is answered %s', async (_name, answer) => {
    await openScreen();
    asked = [];
    automatic = answer;

    await flush(10_000);

    expect(asked).toStrictEqual(SCREEN_ASKED);
  });
});
