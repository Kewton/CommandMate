/**
 * Issue #5022: two `GET /api/worktrees` requests, by when the second one comes,
 * whether it asks the same question, whether the first read fails, and whether
 * something was written just before the second request.
 *
 * Only the route is called. What is seen is how many reads ran, how many at the
 * same time, and which read each request was answered from: a read puts its own
 * number and the version stored when it began into the name of the row it returns.
 * The expectations are in `./worktrees-list-batch-5022.oracle`, which imports
 * nothing.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, vi } from 'vitest';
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
