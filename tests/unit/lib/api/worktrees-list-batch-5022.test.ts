/**
 * Issue #5022: two `GET /api/worktrees` requests, by when the second one comes,
 * whether it asks the same question, whether the first read fails, and whether
 * something was written just before the second request.
 *
 * The table calls only the route. What is seen is how many reads ran, how many at the
 * same time, and which read each request was answered from: a read puts its own
 * number and the version stored when it began into the name of the row it returns.
 * The expectations are in `./worktrees-list-batch-5022.oracle`, which imports
 * nothing.
 *
 * After the table, the batch is called by itself: what it leaves behind once the
 * reads have ended, and what reads that never end add up to.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  ARRIVAL_VALUES,
  ARRIVALS,
  expectedObservation,
  FIRST_VALUES,
  KEY_VALUES,
  LATER_READ_MS,
  WRITE_VALUES,
  type ArrivalAxis,
  type Observation,
} from './worktrees-list-batch-5022.oracle';

const fakes = vi.hoisted(() => ({ getWorktrees: vi.fn(), listSessions: vi.fn() }));

vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: () => ({}) }));
vi.mock('@/lib/db/agent-instances-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/agent-instances-db')>();
  return { ...actual, getAllSessionNotes: () => ({}) };
});
vi.mock('@/lib/db', () => ({
  getWorktrees: fakes.getWorktrees,
  getRepositories: () => [],
  getMessages: () => [],
  markPendingPromptsAsAnswered: () => {},
  getAgentInstances: () => [],
}));
vi.mock('@/lib/tmux/tmux', () => ({ listSessions: fakes.listSessions }));
vi.mock('@/lib/session/worktree-status-helper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session/worktree-status-helper')>();
  return { ...actual, detectWorktreeSessionStatus: async () => ({ isSessionRunning: false }) };
});
vi.mock('@/lib/session/agent-instances-resolver', () => ({ resolveAgentInstances: () => [] }));
vi.mock('@/lib/detection/stalled-detector', () => ({ isWorktreeStalled: () => false }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/worktrees/route';
import { createWorktreesListBatch } from '@/lib/api/worktrees-list-batch';

/** By then every answer must be out; one that is not is seen as `no answer`. */
const LIMIT_MS = 60_000;

interface Asked {
  /** Its place among all requests and read beginnings. */
  order: number;
  response: Response | null;
}

interface Server {
  ask: (query: string) => Asked;
  write: (version: string) => void;
  observe: (first: Asked, second: Asked) => Promise<Observation>;
}

/**
 * A read begins when the worktrees are read and ends when its `list-sessions`
 * ends. The route calls both in one synchronous stretch, so the last read begun is
 * the one a `list-sessions` belongs to.
 */
function startServer(firstReadMs: number, firstReadFails: boolean): Server {
  let version = 'v0';
  let events = 0;
  let open = 0;
  let together = 0;
  const begun: { name: string; order: number }[] = [];

  fakes.getWorktrees.mockImplementation(() => {
    const name = `read ${begun.length + 1} of ${version}`;
    begun.push({ name, order: ++events });
    open += 1;
    together = Math.max(together, open);
    return [{ id: 'wt-1', name, path: '/repo-a/wt-1', cliToolId: 'claude', selectedAgents: ['claude'] }];
  });
  fakes.listSessions.mockImplementation(() => {
    const isFirst = begun.length === 1;
    return new Promise((resolve, reject) => {
      setTimeout(
        () => {
          open -= 1;
          if (isFirst && firstReadFails) reject(new Error('list-sessions failed'));
          else resolve([]);
        },
        isFirst ? firstReadMs : LATER_READ_MS
      );
    });
  });

  const receivedBy = async ({ response }: Asked): Promise<string> => {
    if (response === null) return 'no answer';
    if (response.status !== 200) return `failed ${response.status}`;
    const body = (await response.json()) as { worktrees: { name: string }[] };
    return body.worktrees[0].name;
  };

  return {
    ask: (query) => {
      const asked: Asked = { order: ++events, response: null };
      void GET(new NextRequest(`http://localhost/api/worktrees${query}`)).then((response) => {
        asked.response = response;
      });
      return asked;
    },
    write: (next) => {
      version = next;
    },
    observe: async (first, second) => {
      const received = { first: await receivedBy(first), second: await receivedBy(second) };
      const isFresh = (asked: Asked, name: string): boolean => {
        const read = begun.find((candidate) => candidate.name === name);
        return read === undefined || read.order > asked.order;
      };
      return {
        reads: begun.length,
        together,
        ...received,
        fresh: isFresh(first, received.first) && isFresh(second, received.second),
      };
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({
    now: 0,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

defineTableTest<Observation>({
  name: '[#5022] two list requests: the reads they cause and the read each is answered from',
  axes: {
    arrival: { values: ARRIVAL_VALUES, neutral: 'idle' },
    key: { values: KEY_VALUES, neutral: 'same' },
    first: { values: FIRST_VALUES, neutral: 'ok' },
    write: { values: WRITE_VALUES, neutral: 'none' },
  },
  oracle: expectedObservation,
  run: async (row) => {
    const { secondAt, firstReadMs } = ARRIVALS[row.arrival as ArrivalAxis];
    const server = startServer(firstReadMs, row.first === 'fails');

    const first = server.ask('');
    await vi.advanceTimersByTimeAsync(secondAt);
    if (row.write === 'written') server.write('v1');
    const second = server.ask(row.key === 'other' ? '?repository=/repo-b' : '');
    await vi.advanceTimersByTimeAsync(LIMIT_MS - secondAt);

    return server.observe(first, second);
  },
});

describe('[#5022] what the batch leaves behind', () => {
  let batch: ReturnType<typeof createWorktreesListBatch<string>>;
  /** When each read began. */
  let starts: number[];

  beforeEach(() => {
    batch = createWorktreesListBatch<string>();
    starts = [];
  });

  /** Ask for a read that takes `ms`, then answers or fails with `text`. */
  function ask(text: string, ms: number, ends: 'ok' | 'fails' | 'throws' = 'ok'): Promise<string> {
    const read = (): Promise<string> => {
      starts.push(Date.now());
      if (ends === 'throws') throw new Error(text);
      return new Promise((resolve, reject) => {
        setTimeout(() => (ends === 'ok' ? resolve(text) : reject(new Error(text))), ms);
      });
    };
    return batch.request('key', read).catch((error: Error) => `error: ${error.message}`);
  }

  async function until(at: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(at - Date.now());
  }

  function left(): { keys: number; timers: number } {
    return { keys: batch.size(), timers: vi.getTimerCount() };
  }

  const NOTHING = { keys: 0, timers: 0 };

  it('nothing after a read that succeeded', async () => {
    const asked = [ask('one', 1_000), ask('unused', 1_000)];
    const whileGathering = left();
    await until(5_000);

    expect({ whileGathering, left: left(), answers: await Promise.all(asked) }).toEqual({
      whileGathering: { keys: 1, timers: 1 },
      left: NOTHING,
      answers: ['one', 'one'],
    });
  });

  it('nothing after a read that failed, and the request that came during it is read for', async () => {
    const asked = [ask('one', 1_000, 'fails'), ask('unused', 1_000)];
    await until(500);
    asked.push(ask('two', 1_000));
    await until(5_000);

    expect({ left: left(), starts, answers: await Promise.all(asked) }).toEqual({
      left: NOTHING,
      starts: [20, 1_020],
      answers: ['error: one', 'error: one', 'two'],
    });
  });

  it('nothing after a read that threw before it returned, and the next request is read for', async () => {
    const asked = [ask('one', 0, 'throws'), ask('unused', 1_000)];
    await until(5_000);
    const afterTheThrow = left();
    asked.push(ask('two', 1_000));
    await until(10_000);

    expect({ afterTheThrow, left: left(), starts, answers: await Promise.all(asked) }).toEqual({
      afterTheThrow: NOTHING,
      left: NOTHING,
      starts: [20, 5_020],
      answers: ['error: one', 'error: one', 'two'],
    });
  });

  it('nothing after an overtaken read ended in the middle of the next one', async () => {
    // The first ends at 40,020ms; the second runs from 15,500 to 45,500ms.
    const asked = [ask('one', 40_000)];
    await until(500);
    asked.push(ask('two', 30_000));
    await until(41_000);
    const afterTheFirst = left();
    await until(60_000);

    expect({ afterTheFirst, left: left(), starts, answers: await Promise.all(asked) }).toEqual({
      // The timer is the second read itself.
      afterTheFirst: { keys: 1, timers: 1 },
      left: NOTHING,
      starts: [20, 15_500],
      answers: ['one', 'two'],
    });
  });

  it('nothing after an overtaken read ended last', async () => {
    // The second runs from 15,500 to 16,500ms; the first ends at 40,020ms.
    const asked = [ask('one', 40_000)];
    await until(500);
    asked.push(ask('two', 1_000));
    await until(20_000);
    const afterTheSecond = left();
    await until(60_000);

    expect({ afterTheSecond, left: left(), starts, answers: await Promise.all(asked) }).toEqual({
      // The timer is the first read itself.
      afterTheSecond: { keys: 0, timers: 1 },
      left: NOTHING,
      starts: [20, 15_500],
      answers: ['one', 'two'],
    });
  });

  it('one more read begins every 15 seconds while none ends and requests keep coming', async () => {
    for (let second = 0; second <= 60; second += 1) {
      await until(second * 1_000);
      void batch.request('key', () => {
        starts.push(Date.now());
        return new Promise<string>(() => {});
      });
    }

    // Each wait is counted from the first request after the last read began.
    expect(starts).toEqual([20, 16_000, 31_000, 46_000]);
  });
});
