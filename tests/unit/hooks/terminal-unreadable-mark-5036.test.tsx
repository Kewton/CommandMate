/**
 * An opened terminal says when the screen it keeps was read (Issue #5036).
 *
 * While tmux does not answer, `/current-output` answers 503 with the code
 * `session_state_unreadable`. The pane keeps the screen it has (#5027); this
 * suite pins the mark that goes with it: `screenUnreadable`.
 *
 * The number in each name is the row of the rule table this Issue was built
 * from. Every fetch is answered by hand, so the order of the answers is the
 * case's own.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const realtime = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>();
  return {
    listeners,
    value: {
      status: 'connected' as const,
      connected: true,
      subscribe: () => {},
      unsubscribe: () => {},
      addListener: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});
vi.mock('@/hooks/useRealtimeConnection', () => ({ useRealtime: () => realtime.value }));

import {
  useTerminalPanePolling,
  type UseTerminalPanePollingOptions,
} from '@/hooks/useTerminalPanePolling';

const WORKTREE_ID = 'wt-5036';
const START = new Date('2027-01-01T10:21:33.000Z').getTime();
const QUESTION = 'Do you want to proceed?';
const OUTPUT = `${QUESTION}\n❯ 1. Yes\n  2. No\n`;

const WAITING = {
  isRunning: true,
  cliToolId: 'claude',
  isPromptWaiting: true,
  promptData: {
    type: 'multiple_choice',
    question: QUESTION,
    options: [{ number: 1, label: 'Yes', isDefault: true }],
    status: 'pending',
  },
  fullOutput: OUTPUT,
  sessionStatus: 'waiting',
};

const UNREADABLE = { error: 'tmux did not answer', code: 'session_state_unreadable' };
const FOREIGN = { error: 'another server', code: 'session_owned_by_other_server' };

interface Pending {
  url: string;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

let pending: Pending[] = [];
/** When set, every request is answered by this instead of by hand. */
let automatic: ((url: string) => Promise<Response>) | null = null;

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => {
      if (body === undefined) throw new SyntaxError('not JSON');
      return body;
    },
  } as unknown as Response;
}

const originalFetch = global.fetch;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  pending = [];
  automatic = null;
  realtime.listeners.clear();
  global.fetch = vi.fn((input: unknown) => {
    const url = String(input);
    if (automatic) return automatic(url);
    return new Promise<Response>((resolve, reject) => {
      pending.push({ url, resolve, reject });
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  global.fetch = originalFetch;
});

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function mount(options: Partial<UseTerminalPanePollingOptions> = {}) {
  const renders = { count: 0 };
  const view = renderHook(
    (props: UseTerminalPanePollingOptions) => {
      renders.count += 1;
      return useTerminalPanePolling(props);
    },
    { initialProps: { worktreeId: WORKTREE_ID, cliToolId: 'claude', ...options } as UseTerminalPanePollingOptions },
  );
  const current = () => view.result.current;
  /** A request of the case's own; returns its index in `pending`. */
  const ask = (): number => {
    act(() => {
      void current().refresh();
    });
    return pending.length - 1;
  };
  const answer = async (index: number, status: number, body: unknown): Promise<void> => {
    pending[index].resolve(respond(status, body));
    await flush();
  };
  /** Asks now and answers it. */
  const poll = async (status: number, body: unknown): Promise<void> => {
    await answer(ask(), status, body);
  };
  return { ...view, renders, current, ask, answer, poll, mark: () => current().screenUnreadable ?? null };
}

function push(overrides: Record<string, unknown> = {}): void {
  act(() => {
    realtime.listeners.forEach((listener) =>
      listener({
        type: 'terminal_snapshot',
        worktreeId: WORKTREE_ID,
        cliToolId: 'claude',
        instanceId: 'claude',
        version: 1,
        output: 'pushed screen',
        isRunning: true,
        sessionStatus: 'running',
        ...overrides,
      }),
    );
  });
}

function stopNotice(): void {
  act(() => {
    realtime.listeners.forEach((listener) =>
      listener({ type: 'session_status_changed', worktreeId: WORKTREE_ID, isRunning: false }),
    );
  });
}

/** A pane that has read its screen at `START`. */
async function readPane(options: Partial<UseTerminalPanePollingOptions> = {}) {
  const pane = mount(options);
  await pane.poll(200, WAITING);
  return pane;
}

describe('the mark on a screen tmux did not answer for (Issue #5036)', () => {
  it('行 1: a 503 with the code marks the screen with the time it was last read', async () => {
    const pane = await readPane();
    vi.setSystemTime(START + 7_000);
    const terminal = pane.current().terminal;
    const prompt = pane.current().prompt;

    await pane.poll(503, UNREADABLE);

    expect(pane.mark()).toStrictEqual({ lastReadAt: START });
    // The screen, the state and the question are the same objects.
    expect(pane.current().terminal).toBe(terminal);
    expect(pane.current().prompt).toBe(prompt);
    expect(terminal.output).toBe(OUTPUT);
    // The polling goes on at the same interval.
    const asked = pending.length;
    await flush(2_000);
    expect(pending.length).toBe(asked + 1);
  });

  it('行 1: a pane that has read nothing yet is marked with no time and stays attaching', async () => {
    const pane = mount();

    await pane.poll(503, UNREADABLE);

    expect(pane.mark()).toStrictEqual({ lastReadAt: null });
    expect(pane.current().terminal.attaching).toBe(true);
  });

  it('行 1: a 503 that takes longer than the polling interval still marks the screen', async () => {
    // tmux is given 5 seconds (`DEFAULT_TIMEOUT`); a running pane asks every 2.
    const pane = await readPane();
    automatic = () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(respond(503, UNREADABLE)), 5_000);
      });

    await flush(12_000);

    expect(pane.mark()).toStrictEqual({ lastReadAt: START });
  });

  it.each([
    ['a 503 with another code', (p: Pending) => p.resolve(respond(503, { code: 'something_else' }))],
    ['a 503 whose body is not JSON', (p: Pending) => p.resolve(respond(503, undefined))],
    ['a 500', (p: Pending) => p.resolve(respond(500, UNREADABLE))],
    ['a network failure', (p: Pending) => p.reject(new Error('offline'))],
  ])('行 2 (付かない): %s does not mark the screen', async (_name, fail) => {
    const pane = await readPane();
    const index = pane.ask();

    fail(pending[index]);
    await flush();

    expect(pane.mark()).toBeNull();
    expect(pane.current().terminal.output).toBe(OUTPUT);
  });

  it.each([
    ['a 503 with another code', (p: Pending) => p.resolve(respond(503, { code: 'something_else' }))],
    ['a 503 whose body is not JSON', (p: Pending) => p.resolve(respond(503, undefined))],
    ['a 500', (p: Pending) => p.resolve(respond(500, { error: 'x' }))],
    ['a network failure', (p: Pending) => p.reject(new Error('offline'))],
  ])('行 2 (消えない): %s leaves the mark and its time', async (_name, fail) => {
    const pane = await readPane();
    await pane.poll(503, UNREADABLE);
    const mark = pane.mark();
    vi.setSystemTime(START + 9_000);
    const index = pane.ask();

    fail(pending[index]);
    await flush();

    expect(mark).toStrictEqual({ lastReadAt: START });
    expect(pane.mark()).toBe(mark);
  });

  it.each([
    ['a 200', async (pane: Awaited<ReturnType<typeof readPane>>) => pane.poll(200, WAITING)],
    ['a pushed screen', async () => push()],
    ['a stop notice', async () => stopNotice()],
    ['the 409 of another server', async (pane: Awaited<ReturnType<typeof readPane>>) => pane.poll(409, FOREIGN)],
  ])('行 3: %s clears the mark and moves the time on', async (_name, apply) => {
    const pane = await readPane();
    await pane.poll(503, UNREADABLE);
    expect(pane.mark()).toStrictEqual({ lastReadAt: START });
    vi.setSystemTime(START + 30_000);

    await apply(pane);
    await flush();

    expect(pane.mark()).toBeNull();
    vi.setSystemTime(START + 40_000);
    await pane.poll(503, UNREADABLE);
    expect(pane.mark()).toStrictEqual({ lastReadAt: START + 30_000 });
  });

  it('行 4 (付かない): an old request answering 503 after a newer 200 does not mark', async () => {
    const pane = await readPane();
    const older = pane.ask();
    const newer = pane.ask();

    await pane.answer(newer, 200, WAITING);
    await pane.answer(older, 503, UNREADABLE);

    expect(pane.mark()).toBeNull();
  });

  it('行 4 (付かない): an old request answering 503 after a newer 500 does not mark', async () => {
    const pane = await readPane();
    const older = pane.ask();
    const newer = pane.ask();

    await pane.answer(newer, 500, { error: 'x' });
    await pane.answer(older, 503, UNREADABLE);

    expect(pane.mark()).toBeNull();
  });

  it('行 4 (消えない): a 200 of another tool, an old 200 and an outdated push change nothing', async () => {
    const pane = await readPane();
    push({ version: 5 });
    await pane.poll(503, UNREADABLE);
    const mark = pane.mark();
    vi.setSystemTime(START + 20_000);

    const older = pane.ask();
    const newer = pane.ask();
    await pane.answer(newer, 200, { ...WAITING, cliToolId: 'codex' });
    await pane.answer(older, 200, WAITING);
    push({ version: 4 });

    expect(mark).toStrictEqual({ lastReadAt: START });
    expect(pane.mark()).toBe(mark);
  });

  it.each([
    ['503', 503, UNREADABLE],
    ['200', 200, WAITING],
  ])('行 4 (相手を替えた後): the previous target’s %s changes nothing', async (_name, status, body) => {
    const pane = await readPane();
    const previous = pane.ask();

    pane.rerender({ worktreeId: 'wt-5036-other', cliToolId: 'claude' });
    await flush();
    await pane.answer(previous, status, body);

    expect(pane.mark()).toBeNull();
    await pane.poll(503, UNREADABLE);
    expect(pane.mark()).toStrictEqual({ lastReadAt: null });
  });

  it.each([
    ['instance', 503, { worktreeId: WORKTREE_ID, cliToolId: 'claude' as const, instanceId: 'claude-2' }, UNREADABLE],
    ['instance', 200, { worktreeId: WORKTREE_ID, cliToolId: 'claude' as const, instanceId: 'claude-2' }, WAITING],
    ['tool', 503, { worktreeId: WORKTREE_ID, cliToolId: 'codex' as const }, UNREADABLE],
    ['tool', 200, { worktreeId: WORKTREE_ID, cliToolId: 'codex' as const }, WAITING],
  ])('行 4 (%s を替えた後): the previous target’s late %i changes nothing', async (_name, status, next, body) => {
    const pane = await readPane();
    const previous = pane.ask();

    pane.rerender(next);
    await flush();
    await pane.answer(previous, status, body);

    expect(pane.mark()).toBeNull();
    expect(pane.current().terminal.output).toBe('');
    await pane.poll(503, UNREADABLE);
    expect(pane.mark()).toStrictEqual({ lastReadAt: null });
  });

  it('行 1・3 (順の入れ替わり): the earlier request’s 503 marks, then the later one’s 200 clears', async () => {
    const pane = await readPane();
    const earlier = pane.ask();
    const later = pane.ask();
    vi.setSystemTime(START + 6_000);

    await pane.answer(earlier, 503, UNREADABLE);
    expect(pane.mark()).toStrictEqual({ lastReadAt: START });

    await pane.answer(later, 200, { ...WAITING, fullOutput: 'read again' });
    expect(pane.mark()).toBeNull();
    expect(pane.current().terminal.output).toBe('read again');
  });

  it('行 5 (付かない): a 503 for a request sent before a pushed screen is not marked', async () => {
    const pane = await readPane();
    const index = pane.ask();
    vi.setSystemTime(START + 3_000);
    push();
    await flush();

    await pane.answer(index, 503, UNREADABLE);

    expect(pane.mark()).toBeNull();
    expect(pane.current().terminal.output).toBe('pushed screen');
  });

  it('行 5 (時刻): and the time stays the push’s', async () => {
    const pane = await readPane();
    const index = pane.ask();
    vi.setSystemTime(START + 3_000);
    push();
    await flush();
    vi.setSystemTime(START + 8_000);
    await pane.answer(index, 503, UNREADABLE);

    await pane.poll(503, UNREADABLE);

    expect(pane.mark()).toStrictEqual({ lastReadAt: START + 3_000 });
  });

  it.each([
    ['worktree', { worktreeId: 'wt-5036-other', cliToolId: 'claude' as const }],
    ['tool', { worktreeId: WORKTREE_ID, cliToolId: 'codex' as const }],
    ['instance', { worktreeId: WORKTREE_ID, cliToolId: 'claude' as const, instanceId: 'claude-2' }],
  ])('行 6: changing the %s clears the mark and the time', async (_name, next) => {
    const pane = await readPane();
    await pane.poll(503, UNREADABLE);
    expect(pane.mark()).toStrictEqual({ lastReadAt: START });

    pane.rerender(next);
    await flush();

    expect(pane.mark()).toBeNull();
    await pane.poll(503, UNREADABLE);
    expect(pane.mark()).toStrictEqual({ lastReadAt: null });
  });

  it('行 7: further 503s keep the same object and render nothing again', async () => {
    const pane = await readPane();
    await pane.poll(503, UNREADABLE);
    const mark = pane.mark();
    const renders = pane.renders.count;
    vi.setSystemTime(START + 4_000);

    await pane.poll(503, UNREADABLE);
    await pane.poll(503, UNREADABLE);

    expect(mark).toStrictEqual({ lastReadAt: START });
    expect(pane.mark()).toBe(mark);
    expect(pane.renders.count).toBe(renders);
  });

  it('行 8: the mark stays past the 60 seconds the lists hold a state for', async () => {
    const pane = await readPane();
    automatic = async () => respond(503, UNREADABLE);
    await pane.poll(503, UNREADABLE);

    await flush(61_000);

    expect(pane.mark()).toStrictEqual({ lastReadAt: START });
    expect(pane.current().terminal.output).toBe(OUTPUT);
  });
});
