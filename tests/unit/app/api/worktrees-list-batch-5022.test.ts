/**
 * Issue #5022: how the requests to `GET /api/worktrees` share the reads of the
 * list. The table of two requests is `tests/unit/lib/api/worktrees-list-batch-5022.test.ts`;
 * here are the cases it cannot hold: more than two requests, the questions that
 * mean the same, the log records, an aborted request, and the bodies.
 *
 * Only the route is called. A read puts its number into the name of the rows it
 * returns, so an answer tells which read it came from. Times are milliseconds of
 * the fake clock, which starts at 0.
 *
 * A title that begins with [対照] held before the fix too.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  getDbInstance: vi.fn(),
  getWorktrees: vi.fn(),
  listSessions: vi.fn(),
  detectWorktreeSessionStatus: vi.fn(),
  logDebug: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock('@/lib/db/db-instance', () => ({ getDbInstance: fakes.getDbInstance }));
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
  return { ...actual, detectWorktreeSessionStatus: fakes.detectWorktreeSessionStatus };
});
vi.mock('@/lib/session/agent-instances-resolver', () => ({ resolveAgentInstances: () => [] }));
vi.mock('@/lib/detection/stalled-detector', () => ({ isWorktreeStalled: () => false }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: fakes.logDebug, info: () => {}, warn: fakes.logWarn, error: () => {} }),
}));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/worktrees/route';

const SESSION_STATUS = {
  sessionStatusByCli: {},
  sessionStatusByInstance: {},
  isSessionRunning: true,
  isWaitingForResponse: false,
  isProcessing: false,
};

/** The whole answer to a request whose read failed. */
const FAILED = '500 {"error":"Failed to fetch worktrees"}';

const WORKTREE_IDS = ['wt-1', 'wt-2'];

/** How long a read takes, by its number (1, 2, …), and which ones fail when they end. */
let readMs: (read: number) => number;
let failingReads: number[];
/** What a read calls its rows. */
let nameOf: (read: number) => string;

/** When each read began, and the repository it was asked for. */
let begun: { at: number; repository: string | undefined }[];
let open: number;
let together: number;

interface Asked {
  response: Response | null;
}

function ask(query = '', signal?: AbortSignal): Asked {
  const asked: Asked = { response: null };
  const request = new Request(`http://localhost/api/worktrees${query}`, { signal });
  void GET(new NextRequest(request)).then((response) => {
    asked.response = response;
  });
  return asked;
}

/** Advance the clock to `at`. */
async function until(at: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(at - Date.now());
}

/** Long enough for every read of these tests to end, so none is left for the next test. */
async function finish(): Promise<void> {
  await vi.advanceTimersByTimeAsync(100_000);
}

/** The name of the read an answer came from, or its status and body. */
async function answerOf({ response }: Asked): Promise<string> {
  if (response === null) return 'no answer';
  const text = await response.text();
  if (response.status !== 200) return `${response.status} ${text}`;
  return (JSON.parse(text) as { worktrees: { name: string }[] }).worktrees[0].name;
}

function answersOf(asked: readonly Asked[]): Promise<string[]> {
  return Promise.all(asked.map(answerOf));
}

function readStarts(): number[] {
  return begun.map(({ at }) => at);
}

/** The `totalMs` of every record `log` got under `action`. */
function totalsOf(log: typeof fakes.logDebug, action: string): number[] {
  return log.mock.calls
    .filter(([logged]) => logged === action)
    .map(([, record]) => (record as { totalMs: number }).totalMs);
}

beforeEach(() => {
  vi.useFakeTimers({
    now: 0,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  vi.clearAllMocks();
  readMs = () => 1_000;
  failingReads = [];
  nameOf = (read) => `read ${read}`;
  begun = [];
  open = 0;
  together = 0;

  fakes.getDbInstance.mockImplementation(() => ({}));
  fakes.detectWorktreeSessionStatus.mockImplementation(async () => SESSION_STATUS);
  fakes.getWorktrees.mockImplementation((_db: unknown, repository?: string) => {
    begun.push({ at: Date.now(), repository });
    const name = nameOf(begun.length);
    return WORKTREE_IDS.map((id) => ({
      id,
      name,
      path: `/repo-a/${id}`,
      cliToolId: 'claude',
      selectedAgents: ['claude'],
    }));
  });
  // Called in the same synchronous stretch as `getWorktrees`: it belongs to the last read begun.
  fakes.listSessions.mockImplementation(() => {
    const read = begun.length;
    open += 1;
    together = Math.max(together, open);
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        open -= 1;
        if (failingReads.includes(read)) reject(new Error('list-sessions failed'));
        else resolve([]);
      }, readMs(read));
    });
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('[#5022] requests that share a read', () => {
  it('S1: five requests within 3ms cause one read of the DB, of list-sessions and of each status', async () => {
    const asked: Asked[] = [];
    for (const at of [0, 1, 2, 3, 3]) {
      await until(at);
      asked.push(ask());
    }
    await finish();

    expect({
      getWorktrees: fakes.getWorktrees.mock.calls.length,
      listSessions: fakes.listSessions.mock.calls.length,
      statuses: fakes.detectWorktreeSessionStatus.mock.calls.length,
      answers: await answersOf(asked),
    }).toEqual({
      getWorktrees: 1,
      listSessions: 1,
      statuses: WORKTREE_IDS.length,
      answers: Array(5).fill('read 1'),
    });
  });

  it('S3: four requests that come during a read share the one after it', async () => {
    const asked = [ask()];
    for (const at of [500, 600, 700, 800]) {
      await until(at);
      asked.push(ask());
    }
    await finish();

    expect({ reads: begun.length, together, answers: await answersOf(asked) }).toEqual({
      reads: 2,
      together: 1,
      answers: ['read 1', 'read 2', 'read 2', 'read 2', 'read 2'],
    });
  });

  it('S4: a failure reaches the two that shared the read, and the next request succeeds', async () => {
    failingReads = [1];
    const asked = [ask()];
    await until(5);
    asked.push(ask());
    await until(2_000);
    asked.push(ask());
    await finish();

    expect({ reads: begun.length, answers: await answersOf(asked) }).toEqual({
      reads: 2,
      answers: [FAILED, FAILED, 'read 2'],
    });
  });

  it('questions with the same answer share a read', async () => {
    const statusOff = ['0', 'false', 'no', 'off', '0&include=review'].map((value) => ask(`?includeStatus=${value}`));
    await until(5_000);
    const readsForStatusOff = begun.length;
    const noRepository = [ask('?repository='), ask()];
    await finish();

    const statusOffAnswers = await answersOf(statusOff);
    const noRepositoryAnswers = await answersOf(noRepository);
    expect({
      statusOff: { reads: readsForStatusOff, answers: new Set(statusOffAnswers).size },
      noRepository: { reads: begun.length - readsForStatusOff, answers: new Set(noRepositoryAnswers).size },
    }).toEqual({
      statusOff: { reads: 1, answers: 1 },
      noRepository: { reads: 1, answers: 1 },
    });
  });
});

describe('[#5022] when the next read begins', () => {
  it('a request that comes during a read is read for the moment that read ends', async () => {
    const asked = [ask()];
    await until(500);
    asked.push(ask());
    await finish();

    expect({ starts: readStarts(), answers: await answersOf(asked) }).toEqual({
      starts: [20, 1_020],
      answers: ['read 1', 'read 2'],
    });
  });

  it('a request that comes 10ms before a read ends does not wait 20ms of its own', async () => {
    const asked = [ask()];
    await until(1_010);
    asked.push(ask());
    await finish();

    expect({ starts: readStarts(), answers: await answersOf(asked) }).toEqual({
      starts: [20, 1_020],
      answers: ['read 1', 'read 2'],
    });
  });

  it('a request that meets a 40-second read waits 15 seconds and no longer', async () => {
    readMs = (read) => (read === 1 ? 40_000 : 1_000);
    const asked = [ask()];
    await until(500);
    asked.push(ask());
    await finish();

    expect({ starts: readStarts(), answers: await answersOf(asked) }).toEqual({
      starts: [20, 15_500],
      answers: ['read 1', 'read 2'],
    });
  });

  /**
   * Read 1 (20 to 40,020ms) is overtaken by read 2 (15,500 to 45,500ms) and ends in
   * the middle of it. One request comes just before that end and one just after:
   * both must wait for read 2, and share the read after it.
   */
  async function endOvertakenReadDuringTheNext(): Promise<{ starts: number[]; answers: string[] }> {
    readMs = (read) => [40_000, 30_000][read - 1] ?? 1_000;
    const asked = [ask()];
    for (const at of [500, 39_000, 41_000]) {
      await until(at);
      asked.push(ask());
    }
    await finish();
    return { starts: readStarts(), answers: await answersOf(asked) };
  }

  it('an overtaken read that ends well during the next one does not let a third begin early', async () => {
    expect(await endOvertakenReadDuringTheNext()).toEqual({
      starts: [20, 15_500, 45_500],
      answers: ['read 1', 'read 2', 'read 3', 'read 3'],
    });
  });

  it('an overtaken read that fails during the next one does not let a third begin early', async () => {
    failingReads = [1];

    expect(await endOvertakenReadDuringTheNext()).toEqual({
      starts: [20, 15_500, 45_500],
      answers: [FAILED, 'read 2', 'read 3', 'read 3'],
    });
  });
});

describe('[#5022] the records of a read', () => {
  it('list:timing and list:slow are logged once per read, without the time spent waiting', async () => {
    ask();
    for (const at of [500, 600]) {
      await until(at);
      ask();
    }
    await finish();

    expect({
      timing: totalsOf(fakes.logDebug, 'list:timing'),
      slow: totalsOf(fakes.logWarn, 'list:slow'),
    }).toEqual({ timing: [1_000, 1_000], slow: [1_000, 1_000] });
  });
});

describe('[#5022] what sharing must not change', () => {
  it('[対照] S5: different questions asked at once do not get each other\'s answer', async () => {
    const asked = ['', '?repository=/repo-b', '?include=review', '?includeStatus=0'].map((query) => ask(query));
    await finish();

    const shapes = await Promise.all(
      asked.map(async ({ response }) => {
        const body = (await response?.json()) as { worktrees: Record<string, unknown>[] };
        const [row] = body.worktrees;
        // Which read answered it, by the repository that read was asked for.
        const read = begun[Number(String(row.name).replace('read ', '')) - 1];
        return {
          keys: Object.keys(body),
          repository: read.repository ?? 'all',
          status: 'isSessionRunning' in row,
          review: 'nextAction' in row,
        };
      })
    );
    const keys = ['worktrees', 'repositories', 'defaultSelectedAgents', 'tmuxSessionNamespace'];
    expect({ repositories: begun.map(({ repository }) => repository ?? 'all').sort(), shapes }).toEqual({
      repositories: ['/repo-b', 'all', 'all', 'all'],
      shapes: [
        { keys, repository: 'all', status: true, review: false },
        { keys, repository: '/repo-b', status: true, review: false },
        { keys, repository: 'all', status: true, review: true },
        { keys: [...keys, 'statusIncluded'], repository: 'all', status: false, review: false },
      ],
    });
  });

  it('[対照] S6: requests that are aborted do not take the answer from the one beside them', async () => {
    const beforeTheRead = new AbortController();
    const duringTheRead = new AbortController();
    ask('', beforeTheRead.signal);
    ask('', duringTheRead.signal);
    const stays = ask();
    await until(10);
    beforeTheRead.abort();
    await until(300);
    duringTheRead.abort();
    await finish();

    expect(await answerOf(stays)).toMatch(/^read \d$/);
  });

  it('[対照] a DB that cannot be opened fails both requests as before, and the next one succeeds', async () => {
    fakes.getDbInstance.mockImplementation(() => {
      throw new Error('cannot open');
    });
    const asked = [ask()];
    await until(5);
    asked.push(ask());
    await until(100);
    fakes.getDbInstance.mockImplementation(() => ({}));
    asked.push(ask());
    await finish();

    expect(await answersOf(asked)).toEqual([FAILED, FAILED, 'read 1']);
  });

  it('[対照] two requests asked at once each get a Response of their own, with the same body', async () => {
    nameOf = () => 'same name';
    const [one, other] = [ask(), ask()];
    await finish();

    const texts = [await one.response?.text(), await other.response?.text()];
    expect({
      sameObject: one.response === other.response,
      sameBody: texts[0] === texts[1],
      name: (JSON.parse(texts[0] ?? '') as { worktrees: { name: string }[] }).worktrees[0].name,
    }).toEqual({ sameObject: false, sameBody: true, name: 'same name' });
  });
});
