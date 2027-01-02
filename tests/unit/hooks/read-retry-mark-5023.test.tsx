/**
 * The mark an opened pane raises when its reads keep failing (Issue #5023).
 *
 * `/current-output` and `/messages` may fail, or never answer, and the pane then
 * sat on "Attaching…" / "Loading…" with nothing to say why. The two hooks now
 * return `readFailing` after three failures in a row. This suite drives the real
 * hooks with a fake clock and a fake fetch, and reads `readFailing` as a field of
 * what they return (absent reads as "no mark").
 *
 * Every expectation is written by hand from the rule; none is computed by a
 * function or a constant of the product.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const realtime = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>();
  const value = {
    status: 'disconnected' as const,
    connected: false,
    subscribe: () => {},
    unsubscribe: () => {},
    addListener: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { listeners, value };
});
vi.mock('@/hooks/useRealtimeConnection', () => ({ useRealtime: () => realtime.value }));

import {
  useTerminalPanePolling,
  type UseTerminalPanePollingOptions,
} from '@/hooks/useTerminalPanePolling';
import { useSplitMessages, type UseSplitMessagesOptions } from '@/hooks/useSplitMessages';

const WORKTREE_ID = 'wt-5023';
const START = new Date('2027-01-02T10:00:00.000Z').getTime();

const SCREEN = {
  isRunning: true,
  cliToolId: 'claude',
  fullOutput: 'a screen',
  sessionStatus: 'ready',
};
const ROW = {
  id: 'm1',
  worktreeId: WORKTREE_ID,
  role: 'user',
  content: 'saved row',
  timestamp: '2027-01-02T09:00:00.000Z',
  messageType: 'normal',
  archived: false,
  cliToolId: 'claude',
  instanceId: 'claude',
};
const FOREIGN = { error: 'another server', code: 'session_owned_by_other_server' };
const UNREADABLE = { error: 'tmux did not answer', code: 'session_state_unreadable' };
const OTHER = { error: 'something else', code: 'e2e_other' };

interface Pending {
  url: string;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

let pending: Pending[] = [];
/** When set, every request is answered by this instead of by hand. */
let automatic: (() => Promise<Response>) | null = null;
/** When each request left (ms after START), and for what. */
let sent: Array<{ at: number; url: string }> = [];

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

const answers = (status: number, body: unknown) => () => Promise.resolve(respond(status, body));
const networkFailure = () => Promise.reject(new TypeError('Failed to fetch'));
const noReply = () => new Promise<Response>(() => {});
const slow = (ms: number, body: unknown) => () =>
  new Promise<Response>((resolve) => {
    setTimeout(() => resolve(respond(200, body)), ms);
  });

function setVisibility(value: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
}

const originalFetch = global.fetch;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  setVisibility('visible');
  pending = [];
  sent = [];
  automatic = null;
  realtime.value.connected = false;
  realtime.listeners.clear();
  global.fetch = vi.fn((input: unknown) => {
    const url = String(input);
    sent.push({ at: Date.now() - START, url });
    if (automatic) return automatic();
    return new Promise<Response>((resolve, reject) => {
      pending.push({ url, resolve, reject });
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  global.fetch = originalFetch;
});

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** The same driving for both hooks: ask by hand, answer by hand. */
function driver<T extends { refresh: () => Promise<void> }>(current: () => T) {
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
  const failing = (): boolean =>
    (current() as unknown as { readFailing?: boolean }).readFailing ?? false;
  return { current, ask, answer, poll, failing };
}

function mountTerminal(options: Partial<UseTerminalPanePollingOptions> = {}) {
  const view = renderHook((props: UseTerminalPanePollingOptions) => useTerminalPanePolling(props), {
    initialProps: {
      worktreeId: WORKTREE_ID,
      cliToolId: 'claude',
      ...options,
    } as UseTerminalPanePollingOptions,
  });
  return { ...view, ...driver(() => view.result.current) };
}

function mountHistory(options: Partial<UseSplitMessagesOptions> = {}) {
  const view = renderHook((props: UseSplitMessagesOptions) => useSplitMessages(props), {
    initialProps: {
      worktreeId: WORKTREE_ID,
      cliToolId: 'claude',
      ...options,
    } as UseSplitMessagesOptions,
  });
  return { ...view, ...driver(() => view.result.current) };
}

function emit(event: Record<string, unknown>): void {
  act(() => {
    realtime.listeners.forEach((listener) => listener(event));
  });
}

const pushScreen = () =>
  emit({
    type: 'terminal_snapshot',
    worktreeId: WORKTREE_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
    version: 1,
    output: 'pushed screen',
    isRunning: true,
    sessionStatus: 'running',
  });

const pushRow = () =>
  emit({
    type: 'message',
    worktreeId: WORKTREE_ID,
    message: { ...ROW, id: 'pushed', content: 'pushed row' },
  });

const HOOKS = [
  { name: '端末', mount: mountTerminal, good: SCREEN as unknown },
  { name: '会話', mount: mountHistory, good: [ROW] as unknown },
] as const;

function sequences<T>(of: readonly T[], length: number): T[][] {
  return length === 0
    ? [[]]
    : sequences(of, length - 1).flatMap((head) => of.map((last) => [...head, last]));
}

// ============================================================================
// T1 / T2: counting
// ============================================================================

const TERMINAL_OUTCOMES = ['読めた', '500', '#3334の409', '#5036の503'] as const;
const TERMINAL_ANSWERS: Record<(typeof TERMINAL_OUTCOMES)[number], [number, unknown]> = {
  読めた: [200, SCREEN],
  '500': [500, OTHER],
  '#3334の409': [409, FOREIGN],
  '#5036の503': [503, UNREADABLE],
};
const T1 = sequences(TERMINAL_OUTCOMES, 4).map((seq) => ({ title: seq.join(' → '), seq }));

const HISTORY_OUTCOMES = ['読めた', '500'] as const;
const T2 = sequences(HISTORY_OUTCOMES, 5).map((seq) => ({ title: seq.join(' → '), seq }));

describe('T1: 端末の数え方（4 回の結果の全部の並び）', () => {
  it('T1: 表は 256 行', () => {
    expect(T1).toHaveLength(256);
  });

  it.each(T1)('T1: $title', async ({ seq }) => {
    const pane = mountTerminal();

    for (const outcome of seq) await pane.poll(...TERMINAL_ANSWERS[outcome]);

    const lastThreeFailed = seq[1] === '500' && seq[2] === '500' && seq[3] === '500';
    expect(pane.failing()).toBe(lastThreeFailed);
  });
});

describe('T2: 会話の数え方（5 回の結果の全部の並び）', () => {
  it('T2: 表は 32 行', () => {
    expect(T2).toHaveLength(32);
  });

  it.each(T2)('T2: $title', async ({ seq }) => {
    const pane = mountHistory();

    for (const outcome of seq) {
      await pane.poll(outcome === '読めた' ? 200 : 500, outcome === '読めた' ? [ROW] : OTHER);
    }

    const lastThreeFailed = seq[2] === '500' && seq[3] === '500' && seq[4] === '500';
    expect(pane.failing()).toBe(lastThreeFailed);
  });
});

// ============================================================================
// T3: what is a failure
// ============================================================================

const TERMINAL_FAILURES: Array<{ name: string; reply: () => Promise<Response> }> = [
  { name: '401', reply: answers(401, OTHER) },
  { name: '404', reply: answers(404, OTHER) },
  { name: '500', reply: answers(500, OTHER) },
  { name: 'ほかの code の 409', reply: answers(409, OTHER) },
  { name: 'ほかの code の 503', reply: answers(503, OTHER) },
  { name: '通信の失敗', reply: networkFailure },
  { name: 'JSON でない 200', reply: answers(200, undefined) },
  { name: '返事なし', reply: noReply },
];
/** The history does not look at the code of a 409 or a 503. */
const HISTORY_FAILURES: Array<{ name: string; reply: () => Promise<Response> }> = [
  { name: '401', reply: answers(401, OTHER) },
  { name: '404', reply: answers(404, OTHER) },
  { name: '500', reply: answers(500, OTHER) },
  { name: '409', reply: answers(409, FOREIGN) },
  { name: '503', reply: answers(503, UNREADABLE) },
  { name: '通信の失敗', reply: networkFailure },
  { name: 'JSON でない 200', reply: answers(200, undefined) },
  { name: '返事なし', reply: noReply },
];

describe('T3: 失敗の種類（2 回の後は無し、3 回の後は在り）', () => {
  /**
   * Three polls, 5 seconds apart. A request with no reply is counted when the
   * next poll's time comes, so its count runs one interval later.
   */
  async function threeInARow(
    pane: { failing: () => boolean },
    name: string,
  ): Promise<void> {
    await flush(name === '返事なし' ? 10_000 : 5_000);
    expect(pane.failing()).toBe(false);
    await flush(5_000);
    expect(pane.failing()).toBe(true);
  }

  it.each(TERMINAL_FAILURES)('T3 端末: $name', async ({ name, reply }) => {
    automatic = reply;
    const pane = mountTerminal();

    await threeInARow(pane, name);
  });

  it.each(HISTORY_FAILURES)('T3 会話: $name', async ({ name, reply }) => {
    automatic = reply;
    const pane = mountHistory();

    await threeInARow(pane, name);
  });
});

// ============================================================================
// T4: named cases
// ============================================================================

describe('T4: 名指し', () => {
  it.each(HOOKS)(
    'T4 $name: 返事がいつも間隔より遅い 200 でも、返事なしの回が 3 つで印が出る',
    async ({ mount, good }) => {
      automatic = slow(7_000, good);
      const pane = mount();

      await flush(10_000);
      expect(pane.failing()).toBe(false);
      await flush(5_000);
      expect(pane.failing()).toBe(true);
      await flush(15_000);
      expect(pane.failing()).toBe(true);
    },
  );

  it.each(HOOKS)(
    'T4 $name: 返事なしと数えた問い合わせが後で失敗しても 1 回',
    async ({ mount }) => {
      const pane = mount();
      await flush(5_000); // The first request is out at the next poll: one.

      await pane.answer(0, 500, OTHER); // The same request fails: still one.
      await pane.answer(1, 500, OTHER); // Two.
      expect(pane.failing()).toBe(false);

      await flush(5_000);
      await pane.answer(2, 500, OTHER); // Three.
      expect(pane.failing()).toBe(true);
    },
  );

  it.each(HOOKS)('T4 $name: 追い越された遅い 500 が 3 つで印が出る', async ({ mount }) => {
    const pane = mount();
    const a = pane.ask();
    const b = pane.ask();
    const c = pane.ask();
    pane.ask(); // Still out: it overtakes the three above.

    await pane.answer(a, 500, OTHER);
    await pane.answer(b, 500, OTHER);
    expect(pane.failing()).toBe(false);
    await pane.answer(c, 500, OTHER);

    expect(pane.failing()).toBe(true);
  });

  it('T4 端末: 問い合わせの後に WebSocket の画面が来てからの失敗は数えない', async () => {
    const pane = mountTerminal();
    const a = pane.ask();
    const b = pane.ask();
    const c = pane.ask();

    pushScreen();
    await pane.answer(a, 500, OTHER);
    await pane.answer(b, 500, OTHER);
    await pane.answer(c, 500, OTHER);
    expect(pane.failing()).toBe(false);

    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(false);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);
  });

  it('T4 会話: message の 1 行では印は消えない', async () => {
    const pane = mountHistory();
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);

    pushRow();

    expect(pane.current().messages.map((m) => m.id)).toStrictEqual(['pushed']);
    expect(pane.failing()).toBe(true);
  });

  it.each(HOOKS)('T4 $name: refresh() は返事が無くても「回」にしない', async ({ mount }) => {
    const pane = mount();
    await pane.answer(0, 500, OTHER); // One.
    await flush(5_000);
    await pane.answer(1, 500, OTHER); // Two.
    pane.ask(); // A refresh() that is never answered.

    await flush(5_000); // The poll before this one was answered: nothing to count.
    expect(pane.failing()).toBe(false);

    await flush(5_000); // The poll's own request is still out: three.
    expect(pane.failing()).toBe(true);
  });

  it.each(HOOKS)('T4 $name: 画面が隠れていて飛ばした回は数えない', async ({ mount }) => {
    const pane = mount();
    await pane.answer(0, 500, OTHER); // One.
    await flush(5_000);
    await pane.answer(1, 500, OTHER); // Two.
    await flush(5_000); // A third request leaves and stays out.

    setVisibility('hidden');
    await flush(15_000);
    expect(pane.failing()).toBe(false);

    setVisibility('visible');
    await flush(5_000); // The poll's time comes with that request still out.
    expect(pane.failing()).toBe(true);
  });

  const SWITCHES = [
    { what: 'worktree', next: { worktreeId: 'wt-other' } },
    { what: '道具', next: { cliToolId: 'codex' as const } },
    { what: 'instance', next: { instanceId: 'claude-2' } },
  ];

  describe.each(HOOKS)('T4 $name: 切り替えで持ち越さない', ({ mount }) => {
    it.each(SWITCHES)('$what の切り替え', async ({ next }) => {
      const pane = mount();
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(true);

      pane.rerender({ worktreeId: WORKTREE_ID, cliToolId: 'claude', ...next });
      expect(pane.failing()).toBe(false);

      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(false);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(false);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(true);
    });
  });

  it.each(HOOKS)('T4 $name: 前の相手の問い合わせが後から失敗しても数えない', async ({ mount }) => {
    const pane = mount();
    const old = [pane.ask(), pane.ask(), pane.ask()];
    pane.rerender({ worktreeId: 'wt-other', cliToolId: 'claude' });

    for (const index of old) await pane.answer(index, 500, OTHER);
    expect(pane.failing()).toBe(false);

    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);
  });

  it.each(HOOKS)(
    'T4 $name: 後の問い合わせが先に読めた後の、前の 3 つの失敗は数えない',
    async ({ mount, good }) => {
      const pane = mount();
      const old = [pane.ask(), pane.ask(), pane.ask()];
      await pane.poll(200, good); // A later request, read first.

      for (const index of old) await pane.answer(index, 500, OTHER);
      expect(pane.failing()).toBe(false);

      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(true);
    },
  );

  it.each(HOOKS)(
    'T4 $name: enabled が false の間は印を出さず、数は 0 に戻る',
    async ({ mount }) => {
      const pane = mount();
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(true);

      pane.rerender({ worktreeId: WORKTREE_ID, cliToolId: 'claude', enabled: false });
      expect(pane.failing()).toBe(false);
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(false);

      pane.rerender({ worktreeId: WORKTREE_ID, cliToolId: 'claude', enabled: true });
      await pane.poll(500, OTHER);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(false);
      await pane.poll(500, OTHER);
      expect(pane.failing()).toBe(true);
    },
  );

  it.each(HOOKS)('T4 $name: unmount の後は state を触らない', async ({ mount }) => {
    const pane = mount();
    const requests: Array<Promise<void>> = [];
    const ask = () => {
      act(() => {
        requests.push(pane.current().refresh());
      });
      return pending.length - 1;
    };
    const indexes = [ask(), ask(), ask()];
    pending[indexes[0]].reject(new TypeError('Failed to fetch'));
    pending[indexes[1]].reject(new TypeError('Failed to fetch'));
    await flush();

    pane.unmount();
    // The state jsdom teardown leaves behind (#2559): a React update now throws.
    vi.stubGlobal('window', undefined);
    pending[indexes[2]].reject(new TypeError('Failed to fetch'));

    await expect(requests[2]).resolves.toBeUndefined();
  });
});

// ============================================================================
// T5: what does not change
// ============================================================================

const OUTPUT_URL = `/api/worktrees/${WORKTREE_ID}/current-output?cliTool=claude&instance=claude`;
const MESSAGES_URL = `/api/worktrees/${WORKTREE_ID}/messages?cliTool=claude&instance=claude&unit=pairs`;

const at = (url: string, times: number[]) => times.map((time) => ({ at: time, url }));

describe('T5: 変わらない事', () => {
  it('T5 端末: 読めないまま失敗が並んでも、5 秒ごとの同じ URL', async () => {
    automatic = answers(500, OTHER);
    mountTerminal();

    await flush(30_000);

    expect(sent).toStrictEqual(
      at(OUTPUT_URL, [0, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000]),
    );
  });

  it('T5 端末: 読めた後に失敗が並んでも、2 秒ごとの同じ URL', async () => {
    let calls = 0;
    automatic = () =>
      Promise.resolve(calls++ === 0 ? respond(200, SCREEN) : respond(500, OTHER));
    mountTerminal();

    await flush(0); // The screen is read: the effect runs again and asks once more.
    await flush(12_000);

    expect(sent).toStrictEqual(
      at(OUTPUT_URL, [0, 0, 2_000, 4_000, 6_000, 8_000, 10_000, 12_000]),
    );
  });

  it('T5 会話: WebSocket なしの失敗の並びは、5 秒ごとの同じ URL', async () => {
    automatic = answers(500, OTHER);
    mountHistory();

    await flush(30_000);

    expect(sent).toStrictEqual(
      at(MESSAGES_URL, [0, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000]),
    );
  });

  it('T5 会話: WebSocket ありの失敗の並びは、15 秒ごとの同じ URL', async () => {
    realtime.value.connected = true;
    automatic = answers(500, OTHER);
    mountHistory();

    await flush(60_000);

    expect(sent).toStrictEqual(at(MESSAGES_URL, [0, 15_000, 30_000, 45_000, 60_000]));
  });

  it('T5 端末: 読めないまま失敗しても attaching・output・prompt は今のまま', async () => {
    automatic = answers(500, OTHER);
    const pane = mountTerminal();
    const { terminal, prompt } = pane.current();

    await flush(25_000);

    expect(pane.current().terminal).toBe(terminal);
    expect(pane.current().prompt).toBe(prompt);
    expect(terminal.attaching).toBe(true);
    expect(terminal.output).toBe('');
    expect(prompt.visible).toBe(false);
  });

  it('T5 端末: 読めた後に失敗しても、読めた画面と質問は今のまま', async () => {
    const pane = mountTerminal();
    await pane.poll(200, {
      ...SCREEN,
      isPromptWaiting: true,
      promptData: { type: 'yes_no', question: 'Go?', options: ['yes', 'no'], status: 'pending' },
    });
    const { terminal, prompt } = pane.current();

    for (let i = 0; i < 4; i += 1) await pane.poll(500, OTHER);

    expect(pane.current().terminal).toBe(terminal);
    expect(pane.current().prompt).toBe(prompt);
    expect(terminal.attaching).toBe(false);
    expect(terminal.output).toBe('a screen');
    expect(prompt.visible).toBe(true);
  });

  it('T5 会話: 読めないまま失敗しても messages・isLoading は今のまま', async () => {
    const pane = mountHistory();
    const { messages } = pane.current();

    for (let i = 0; i < 4; i += 1) await pane.poll(500, OTHER);

    expect(pane.current().messages).toBe(messages);
    expect(messages).toStrictEqual([]);
    expect(pane.current().isLoading).toBe(true);
  });

  it('T5 会話: 読めた後に通信が失敗しても messages・isLoading は今のまま', async () => {
    const pane = mountHistory();
    await pane.poll(200, [ROW]);
    const { messages } = pane.current();

    for (let i = 0; i < 4; i += 1) {
      const index = pane.ask();
      pending[index].reject(new TypeError('Failed to fetch'));
      await flush();
    }

    expect(pane.current().messages).toBe(messages);
    expect(messages.map((m) => m.id)).toStrictEqual(['m1']);
    expect(pane.current().isLoading).toBe(false);
  });
});

// ============================================================================
// H1-H15: one case for each sentence the tables above do not hold
// ============================================================================

const [TERMINAL_HOOK, HISTORY_HOOK] = HOOKS;

const stopNotice = () =>
  emit({ type: 'session_status_changed', worktreeId: WORKTREE_ID, isRunning: false });
const invalidated = () =>
  emit({
    type: 'messages_invalidated',
    worktreeId: WORKTREE_ID,
    cliToolId: 'claude',
    instanceId: 'claude',
  });

function returnToPage(): void {
  setVisibility('visible');
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function failThrice(pane: {
  poll: (status: number, body: unknown) => Promise<void>;
}): Promise<void> {
  await pane.poll(500, OTHER);
  await pane.poll(500, OTHER);
  await pane.poll(500, OTHER);
}

async function reject(index: number): Promise<void> {
  pending[index].reject(new TypeError('Failed to fetch'));
  await flush();
}

describe('H1: 追い越されて捨てた返事は数えない', () => {
  it.each(HOOKS)('H1 $name: 追い越されて捨てた 200 は数えない', async ({ mount, good }) => {
    const pane = mount();
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    const old = pane.ask();
    const latest = pane.ask();

    await pane.answer(old, 200, good);
    expect(pane.failing()).toBe(false);
    await pane.answer(latest, 500, OTHER);
    expect(pane.failing()).toBe(true);
  });

  it('H1 端末: 追い越された #3334 の 409 は、数えないし、戻しもしない', async () => {
    const pane = mountTerminal();
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    const old = pane.ask();
    const latest = pane.ask();

    await pane.answer(old, 409, FOREIGN);
    expect(pane.failing()).toBe(false);
    await pane.answer(latest, 500, OTHER);
    expect(pane.failing()).toBe(true);
  });
});

describe('H2: 別の道具の画面', () => {
  it('H2 端末: 別の道具の画面を答えた 200 は数えないし、戻しもしない', async () => {
    const pane = mountTerminal();
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);

    await pane.poll(200, { ...SCREEN, cliToolId: 'codex' });
    expect(pane.failing()).toBe(false);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);
  });
});

describe('H3: 見回り以外の画面でも 0 に戻る', () => {
  const ARRIVALS = [
    { name: '停止の知らせ', arrive: stopNotice },
    { name: 'WebSocket の画面', arrive: pushScreen },
  ];

  it.each(ARRIVALS)('H3 端末: $name で数が 0 に戻り、印が消える', async ({ arrive }) => {
    const pane = mountTerminal();
    await failThrice(pane);
    expect(pane.failing()).toBe(true);

    arrive();

    expect(pane.failing()).toBe(false);
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(false);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);
  });

  it('H3 端末: 停止の知らせの前に出した問い合わせの失敗は数えない', async () => {
    const pane = mountTerminal();
    const old = [pane.ask(), pane.ask(), pane.ask()];

    stopNotice();
    for (const index of old) await pane.answer(index, 500, OTHER);

    expect(pane.failing()).toBe(false);
  });
});

describe('H4: 前の相手に出した問い合わせの 503 は、数も印も変えない', () => {
  const SELF = { worktreeId: WORKTREE_ID, cliToolId: 'claude' as const };
  const LEAVES: Array<{ what: string; steps: Array<Partial<UseTerminalPanePollingOptions>> }> = [
    { what: 'worktree を替える', steps: [{ worktreeId: 'wt-other' }] },
    { what: '道具を替える', steps: [{ cliToolId: 'codex' }] },
    { what: 'instance を替える', steps: [{ instanceId: 'claude-2' }] },
    { what: 'instance を替えて戻す', steps: [{ instanceId: 'claude-2' }, {}] },
  ];

  function leave(
    pane: ReturnType<typeof mountTerminal>,
    steps: Array<Partial<UseTerminalPanePollingOptions>>,
  ): void {
    for (const step of steps) pane.rerender({ ...SELF, ...step });
  }

  it.each(LEAVES)('H4 端末: $what / 数は変えない', async ({ steps }) => {
    const pane = mountTerminal();
    const old = pane.ask();
    leave(pane, steps);
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);

    await pane.answer(old, 503, UNREADABLE);
    expect(pane.failing()).toBe(false);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);
  });

  it.each(LEAVES)('H4 端末: $what / 印は変えない', async ({ steps }) => {
    const pane = mountTerminal();
    const old = pane.ask();
    leave(pane, steps);
    await failThrice(pane);
    expect(pane.failing()).toBe(true);

    await pane.answer(old, 503, UNREADABLE);

    expect(pane.failing()).toBe(true);
  });
});

describe('H5: 1 行の知らせ', () => {
  it('H5 会話: message_updated の 1 行でも印は消えない', async () => {
    const pane = mountHistory();
    await failThrice(pane);

    emit({
      type: 'message_updated',
      worktreeId: WORKTREE_ID,
      message: { ...ROW, id: 'updated', content: 'updated row' },
    });

    expect(pane.current().messages.map((m) => m.id)).toStrictEqual(['updated']);
    expect(pane.failing()).toBe(true);
  });
});

/**
 * A request that is not a poll's: it is not counted when the next turn comes,
 * and it is counted when it fails.
 */
async function notATurnButAFailure(
  pane: ReturnType<typeof mountTerminal> | ReturnType<typeof mountHistory>,
  send: () => void,
): Promise<void> {
  await pane.answer(0, 500, OTHER); // One: the first request of the effect.
  await flush(5_000); // The poll's request leaves and stays out.
  send();
  expect(pending).toHaveLength(3);

  await pane.answer(2, 500, OTHER); // Two: the request under test.
  expect(pane.failing()).toBe(false);
  await flush(5_000); // The poll's request is still out: three.
  expect(pane.failing()).toBe(true);
}

describe('H6・H7: 見回りでない問い合わせは「回」にしない（失敗で終われば数える）', () => {
  it.each(HOOKS)('H6 $name: 画面に戻った時', async ({ mount }) => {
    await notATurnButAFailure(mount(), returnToPage);
  });

  it.each([
    { name: 'messages_invalidated', send: invalidated },
    { name: '停止の知らせ', send: stopNotice },
  ])('H7 会話: $name', async ({ send }) => {
    await notATurnButAFailure(mountHistory(), send);
  });
});

describe('H8: 後で読めた・503 が来た', () => {
  const HEARD = [
    { name: '#3334 の 409', status: 409, body: FOREIGN },
    { name: '#5036 の 503', status: 503, body: UNREADABLE },
  ];

  it.each(HEARD)(
    'H8 端末: 問い合わせの後に $name が来てからの失敗は数えない',
    async ({ status, body }) => {
      const pane = mountTerminal();
      const old = [pane.ask(), pane.ask(), pane.ask()];

      await pane.poll(status, body);
      for (const index of old) await pane.answer(index, 500, OTHER);

      expect(pane.failing()).toBe(false);
    },
  );

  it('H8 端末: いまの相手の #5036 の 503 は、追い越されていても戻す', async () => {
    const pane = mountTerminal();
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);
    const old = pane.ask();
    const latest = pane.ask();

    await pane.answer(old, 503, UNREADABLE);
    await pane.answer(latest, 500, OTHER);

    expect(pane.failing()).toBe(false);
  });
});

describe('H9: 会話の limit・includeArchived の切り替え', () => {
  it.each([
    { what: 'limit', next: { limit: 50 } },
    { what: 'includeArchived', next: { includeArchived: true } },
  ])('H9 会話: $what の切り替えでは戻さない', async ({ next }) => {
    const first = { worktreeId: WORKTREE_ID, cliToolId: 'claude' as const };
    const pane = mountHistory();
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);

    pane.rerender({ ...first, ...next });
    expect(pane.failing()).toBe(false);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);

    pane.rerender(first);
    expect(pane.failing()).toBe(true);
  });
});

describe('H10: WebSocket の切り替わり', () => {
  it.each(HOOKS)('H10 $name: WebSocket の切り替わりでは戻さない', async ({ mount }) => {
    const first = { worktreeId: WORKTREE_ID, cliToolId: 'claude' as const };
    const pane = mount();
    await pane.poll(500, OTHER);
    await pane.poll(500, OTHER);

    realtime.value.connected = true;
    pane.rerender(first);
    expect(pane.failing()).toBe(false);
    await pane.poll(500, OTHER);
    expect(pane.failing()).toBe(true);

    realtime.value.connected = false;
    pane.rerender(first);
    expect(pane.failing()).toBe(true);
  });
});

describe('H11: 返事が無いまま印が出ても、問い合わせは変わらない', () => {
  it.each([
    { ...TERMINAL_HOOK, url: OUTPUT_URL },
    { ...HISTORY_HOOK, url: MESSAGES_URL },
  ])('H11 $name: 同じ間隔で同じ URL', async ({ mount, url }) => {
    automatic = noReply;
    const pane = mount();

    await flush(30_000);

    expect(pane.failing()).toBe(true);
    expect(sent).toStrictEqual(at(url, [0, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000]));
  });
});

describe('H12: 印が出ている間も、捨て方は変わらない', () => {
  it.each(HOOKS)('H12 $name: 追い越された 200 は捨てる', async ({ mount, good }) => {
    const pane = mount();
    await failThrice(pane);
    const held = (): unknown => {
      const value = pane.current() as unknown as Record<string, unknown>;
      return value.terminal ?? value.messages;
    };
    const before = held();
    const old = pane.ask();
    pane.ask(); // Still out: it overtakes the one above.

    await pane.answer(old, 200, good);

    expect(held()).toBe(before);
    expect(pane.failing()).toBe(true);
  });
});

describe('H13: console.error の回数', () => {
  it.each(HOOKS)('H13 $name: console.error の回数は今のまま', async ({ mount }) => {
    const pane = mount();
    const logged = () => vi.mocked(console.error).mock.calls.length;

    await failThrice(pane); // Replies that are not 200.
    expect(pane.failing()).toBe(true);
    expect(logged()).toBe(0);

    await reject(pane.ask());
    expect(logged()).toBe(1);

    const old = pane.ask();
    pane.ask();
    await reject(old); // Overtaken.
    expect(logged()).toBe(1);

    await pane.poll(200, undefined); // Not JSON.
    expect(logged()).toBe(2);

    await flush(15_000); // Turns that find no reply.
    expect(logged()).toBe(2);
  });
});

describe('H14・H15: hook の今の値', () => {
  it('H14 会話: 最初の問い合わせの通信の失敗で isLoading が下りる（今のまま）', async () => {
    const pane = mountHistory();

    await reject(0);

    expect(pane.current().isLoading).toBe(false);
  });

  it('H15 端末: #5036 の印は、続けて失敗しても今のまま', async () => {
    const pane = mountTerminal();
    await pane.poll(503, UNREADABLE);
    const held = (pane.current() as unknown as { screenUnreadable: unknown }).screenUnreadable;
    expect(held).toStrictEqual({ lastReadAt: null });

    await failThrice(pane);

    expect(pane.failing()).toBe(true);
    expect((pane.current() as unknown as { screenUnreadable: unknown }).screenUnreadable).toBe(held);
  });
});
