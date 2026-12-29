/**
 * useWorktreesCache: pushes that come close together share a read of the list,
 * and the list keeps moving when reads are slower than what asks for them
 * (Issue #5022).
 *
 * The fake server has a version that each write raises, and a read answers with
 * the version stored when it began. So the name on screen tells which writes the
 * list has caught up with. Times are milliseconds of the fake clock; the hook is
 * mounted at 0.
 *
 * A title that begins with [対照] held before the fix too.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useWorktreesCache } from '@/hooks/useWorktreesCache';

const realtime = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>();
  const api = {
    status: 'connected',
    connected: true,
    subscribe: () => {},
    unsubscribe: () => {},
    addListener: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { listeners, api };
});
vi.mock('@/hooks/useRealtimeConnection', () => ({ useRealtime: () => realtime.api }));

interface Reply {
  /** How long the read takes; `NEVER` gives no answer at all. */
  ms: number;
  fails?: boolean;
  /** A read given up as lost: it is not counted among those that run together. */
  lost?: boolean;
}

const NEVER = Infinity;

/** How the server treats a read, by its number (1 is the one made on mounting). */
let replyTo: (read: number) => Reply;
let sessionRunning: boolean;
let version: number;
/** When each read began. */
let starts: number[];
let open: number;
let together: number;

function responseOf(status: number, body: unknown): Response {
  return {
    ok: status === 200,
    status,
    redirected: false,
    url: 'http://localhost/api/worktrees',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  } as unknown as Response;
}

function serveList(): Promise<Response> {
  const name = `v${version}`;
  starts.push(Date.now());
  const { ms, fails = false, lost = false } = replyTo(starts.length);
  if (!lost) {
    open += 1;
    together = Math.max(together, open);
  }
  return new Promise((resolve) => {
    if (ms === NEVER) return;
    setTimeout(() => {
      if (!lost) open -= 1;
      resolve(
        fails
          ? responseOf(500, { error: 'failed' })
          : responseOf(200, {
              worktrees: [{ id: 'wt-1', name, isSessionRunning: sessionRunning }],
              repositories: [],
            })
      );
    }, ms);
  });
}

/** Something is stored, and nothing tells the screen. */
function write(): void {
  version += 1;
}

/** Something is stored, and `event` tells the screen. */
function push(event: Record<string, unknown>): void {
  write();
  act(() => {
    for (const listener of [...realtime.listeners]) listener({ worktreeId: 'wt-1', ...event });
  });
}

/** A message is stored and pushed to the screen. */
function pushMessage(): void {
  push({ type: 'message' });
}

/** Advance the clock in slices, so that React commits what each of them brought. */
async function run(ms: number, slice = 100): Promise<void> {
  for (let left = ms; left > 0; left -= slice) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.min(slice, left));
    });
  }
}

/** Advance the clock to `at`. */
async function until(at: number, slice?: number): Promise<void> {
  await run(at - Date.now(), slice);
}

function mount() {
  const hook = renderHook(({ enabled }: { enabled: boolean }) => useWorktreesCache({ enabled }), {
    initialProps: { enabled: true },
  });
  return { ...hook, shown: (): string | undefined => hook.result.current.worktrees[0]?.name };
}

const originalFetch = globalThis.fetch;
const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' });
}

function switchTo(state: DocumentVisibilityState): void {
  setVisibility(state);
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function restoreVisibility(): void {
  const own = document as unknown as Record<string, unknown>;
  if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility);
  else delete own.visibilityState;
  if (originalHidden) Object.defineProperty(document, 'hidden', originalHidden);
  else delete own.hidden;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  globalThis.fetch = vi.fn(serveList) as unknown as typeof fetch;
  setVisibility('visible');
  realtime.listeners.clear();
  realtime.api.connected = true;
  realtime.api.status = 'connected';
  replyTo = () => ({ ms: 100 });
  sessionRunning = false;
  version = 0;
  starts = [];
  open = 0;
  together = 0;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  restoreVisibility();
});

describe('[#5022] pushes that come close together', () => {
  it('C1: ten messages 30ms apart cause at most two reads, one at a time, and the last one shows', async () => {
    replyTo = () => ({ ms: 1_500 });
    const screen = mount();
    await until(2_000);

    const before = starts.length;
    for (let i = 0; i < 10; i += 1) {
      pushMessage();
      await run(30);
    }
    await run(6_000);

    expect({ atMostTwoReads: starts.length - before <= 2, together, shown: screen.shown() }).toEqual({
      atMostTwoReads: true,
      together: 1,
      shown: 'v10',
    });
  });

  it('C2: the list keeps moving under messages that do not stop, from 500ms after the first', async () => {
    replyTo = () => ({ ms: 1_500 });
    const screen = mount();
    await until(2_000);

    const before = starts.length;
    const shownMeanwhile = new Set<string | undefined>();
    for (let i = 0; i < 50; i += 1) {
      pushMessage();
      await run(300);
      shownMeanwhile.add(screen.shown());
    }
    shownMeanwhile.delete('v0');
    await run(6_000);

    expect({
      firstReadAt: starts[before],
      movedMeanwhile: shownMeanwhile.size >= 2,
      together,
      shown: screen.shown(),
    }).toEqual({ firstReadAt: 2_500, movedMeanwhile: true, together: 1, shown: 'v50' });
  });

  it('a message, an updated message and the stop of one agent within 500ms share a read', async () => {
    const screen = mount();
    await until(2_000);

    const before = starts.length;
    push({ type: 'message' });
    await run(200);
    push({ type: 'message_updated' });
    await run(200);
    push({ type: 'session_status_changed', isRunning: false, cliTool: 'claude', instance: 'claude' });
    await run(5_000);

    expect({ starts: starts.slice(before), shown: screen.shown() }).toEqual({ starts: [2_500], shown: 'v3' });
  });

  it('a refresh() right after a message reads at once, and the message adds no read of its own', async () => {
    const screen = mount();
    await until(2_000);

    const before = starts.length;
    pushMessage();
    act(() => {
      void screen.result.current.refresh();
    });
    await run(5_000);

    expect({ starts: starts.slice(before), shown: screen.shown() }).toEqual({ starts: [2_000], shown: 'v1' });
  });

  it('nothing is read when the cache is disabled before the messages are read for', async () => {
    const screen = mount();
    await until(2_000);

    const before = starts.length;
    pushMessage();
    await run(200);
    screen.rerender({ enabled: false });
    await run(5_000);

    expect(starts.length - before).toBe(0);
  });

  it('a read for a message that fails once the cache is disabled is not made again', async () => {
    replyTo = (read) => (read === 2 ? { ms: 1_000, fails: true } : { ms: 100 });
    const screen = mount();
    await until(2_000);

    pushMessage();
    await until(3_000);
    const runningWhenDisabled = open;
    screen.rerender({ enabled: false });
    await run(40_000, 500);

    expect({ runningWhenDisabled, reads: starts.length }).toEqual({ runningWhenDisabled: 1, reads: 2 });
  });

  it('[対照] C3: a message that comes during a read shows after a later one', async () => {
    replyTo = () => ({ ms: 1_500 });
    const screen = mount();
    await until(2_000);

    pushMessage();
    await until(3_000);
    const runningWhenItCame = open;
    pushMessage();
    await run(7_000);

    expect({ runningWhenItCame, shown: screen.shown() }).toEqual({ runningWhenItCame: 1, shown: 'v2' });
  });

  it('[対照] C8: no read begins after an unmount that follows a message', async () => {
    const screen = mount();
    await until(2_000);

    pushMessage();
    screen.unmount();
    const atUnmount = starts.length;
    await run(70_000, 10_000);

    expect(starts.length).toBe(atUnmount);
  });
});

describe('[#5022] a message whose read brings nothing to the screen', () => {
  it('C5: the read for the last message fails, and a retry shows it before the next poll', async () => {
    replyTo = (read) => ({ ms: 100, fails: read === 2 });
    const screen = mount();
    await until(2_000);

    pushMessage();
    // The poll of an idle, connected list comes at 60 seconds.
    await until(20_000, 500);

    expect({ reads: starts.length, shown: screen.shown() }).toEqual({ reads: 3, shown: 'v1' });
  });

  it('a message in a read that is never answered shows after 30 seconds, with no other message', async () => {
    replyTo = (read) => ({ ms: read === 2 ? NEVER : 100 });
    const screen = mount();
    await until(2_000);

    const before = starts.length;
    pushMessage();
    // The poll of an idle, connected list comes at 60 seconds.
    await until(40_000, 500);

    expect({ starts: starts.slice(before), shown: screen.shown() }).toEqual({
      starts: [2_500, 32_500],
      shown: 'v1',
    });
  });

  it('a message in a read that lost to a failed refresh() shows after a later read', async () => {
    // Read 2 holds the message. The refresh() at 3 seconds overtakes it, then fails.
    replyTo = (read) => {
      if (read === 2) return { ms: 2_000 };
      if (read === 3) return { ms: 3_000, fails: true };
      return { ms: 100 };
    };
    const screen = mount();
    await until(2_000);

    pushMessage();
    await until(3_000);
    const runningAtRefresh = open;
    act(() => {
      void screen.result.current.refresh();
    });
    await until(30_000, 500);

    expect({ runningAtRefresh, shown: screen.shown() }).toEqual({ runningAtRefresh: 1, shown: 'v1' });
  });
});

describe('[#5022] reads slower than what asks for them', () => {
  it('C6: with no push, reads of 6 seconds under a 5-second poll still move the list', async () => {
    realtime.api.connected = false;
    realtime.api.status = 'disconnected';
    sessionRunning = true;
    replyTo = () => ({ ms: 6_000 });
    const screen = mount();
    await until(7_000);

    const shownFirst = screen.shown();
    const shownLater = new Set<string | undefined>();
    for (let second = 0; second < 40; second += 1) {
      write();
      await run(1_000, 500);
      shownLater.add(screen.shown());
    }
    shownLater.delete(shownFirst);

    expect({ shownFirst, moved: shownLater.size >= 2, together }).toEqual({
      shownFirst: 'v0',
      moved: true,
      together: 1,
    });
  });

  it('a read given up after 30 seconds that ends later does not let two others run together', async () => {
    // Read 2 is given up, and ends at about 38 seconds, in the middle of read 3.
    replyTo = (read) => {
      if (read === 2) return { ms: 35_500, lost: true };
      if (read === 3) return { ms: 10_000 };
      return { ms: 100 };
    };
    const screen = mount();
    await until(2_000);

    pushMessage();
    await until(35_000, 500);
    pushMessage();
    await until(38_500);
    const runningWhenTheLastCame = open;
    pushMessage();
    await until(58_000, 500);

    expect({ runningWhenTheLastCame, together, shown: screen.shown() }).toEqual({
      runningWhenTheLastCame: 1,
      together: 1,
      shown: 'v3',
    });
  });

  /**
   * Two refresh() calls overlap, and the older read ends first: read 2 runs from 2
   * to 3 seconds, read 3 from 2.5 to 7.5 seconds. Neither includes a push.
   */
  async function overlapTwoRefreshes(screen: ReturnType<typeof mount>): Promise<void> {
    replyTo = (read) => ({ ms: [100, 1_000, 5_000][read - 1] ?? 100 });
    for (const at of [2_000, 2_500]) {
      await until(at);
      act(() => {
        void screen.result.current.refresh();
      });
    }
  }

  it('a message that comes after an overtaken read ended still waits for the one that runs', async () => {
    const screen = mount();
    await overlapTwoRefreshes(screen);

    await until(3_500);
    const runningWhenItCame = open;
    pushMessage();
    await until(10_000);

    expect({ runningWhenItCame, starts: starts.slice(1), shown: screen.shown() }).toEqual({
      runningWhenItCame: 1,
      starts: [2_000, 2_500, 8_000],
      shown: 'v1',
    });
  });

  it('a poll that comes after an overtaken read ended is still skipped for the one that runs', async () => {
    realtime.api.connected = false;
    realtime.api.status = 'disconnected';
    sessionRunning = true;
    const screen = mount();
    await overlapTwoRefreshes(screen);

    // The first list came at 100ms, so the polls come at 5,100ms and 10,100ms.
    await until(5_000);
    const runningBeforeThePoll = open;
    write();
    await until(11_000);

    expect({ runningBeforeThePoll, starts: starts.slice(1), shown: screen.shown() }).toEqual({
      runningBeforeThePoll: 1,
      starts: [2_000, 2_500, 10_100],
      shown: 'v1',
    });
  });

  it('[対照] C7: a read that is never answered does not stop the ones after it', async () => {
    replyTo = (read) => ({ ms: read === 2 ? NEVER : 100 });
    const screen = mount();
    await until(2_000);

    pushMessage();
    await until(40_000, 500);
    pushMessage();
    await until(45_000);

    expect(screen.shown()).toBe('v2');
  });
});

describe('[#5022] reads that never wait for the one that runs', () => {
  it('[対照] C4: a refresh() after a write reads at once and resolves with the written value on screen', async () => {
    replyTo = (read) => ({ ms: read === 2 ? 2_000 : 100 });
    const screen = mount();
    await until(2_000);

    // An older read runs from 2 to 4 seconds.
    act(() => {
      void screen.result.current.refresh();
    });
    await until(2_500);
    write();
    let resolvedAt: number | null = null;
    act(() => {
      void screen.result.current.refresh().then(() => {
        resolvedAt = Date.now();
      });
    });
    await run(200);
    const shownOnceResolved = screen.shown();
    await run(3_000);

    expect({ starts: starts.slice(1), resolvedAt, shownOnceResolved, shown: screen.shown() }).toEqual({
      starts: [2_000, 2_500],
      resolvedAt: 2_600,
      shownOnceResolved: 'v1',
      shown: 'v1',
    });
  });

  it('[対照] coming back to a hidden tab reads at once, though an older read still runs', async () => {
    replyTo = (read) => ({ ms: read === 2 ? 3_000 : 100 });
    const screen = mount();
    await until(2_000);

    // An older read runs from 2 to 5 seconds.
    act(() => {
      void screen.result.current.refresh();
    });
    await until(2_500);
    switchTo('hidden');
    write();
    await until(3_000);
    switchTo('visible');
    await run(200);
    const shownOnReturn = screen.shown();
    await run(3_000);

    expect({ starts: starts.slice(1), shownOnReturn, shown: screen.shown() }).toEqual({
      starts: [2_000, 3_000],
      shownOnReturn: 'v1',
      shown: 'v1',
    });
  });
});
