/**
 * `commandmate wait` while the server cannot ask tmux (Issue #5027).
 *
 * The server then answers 503 with a code of its own. That is no answer about
 * the session, so `wait` asks again for as long as 60 seconds in a row, and only
 * then gives up as it does on any failed read. Every other failure ends the wait
 * at once, as before.
 *
 * The clock and the server are replaced here. Each row looks at when the wait
 * ended and how often it read, not at the exit code alone: a wait that gives up
 * at once and one that gives up after 65 seconds both exit 99.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAskCommand } from '../../../../src/cli/commands/ask';
import { createWaitCommand } from '../../../../src/cli/commands/wait';
import { restoreFetch } from '../../../helpers/mock-api';
import { installAskLedger } from './ask-ledger-fake-4344';

/** When every wait here begins. */
const START_MS = 1_700_000_000_000;

/** A read of `current-output`: a status and a body, or no connection at all. */
type Answer = { status: number; body: unknown } | 'no connection';

const ok = (body: unknown): Answer => ({ status: 200, body });

const readyFrame = {
  isRunning: true,
  isPromptWaiting: false,
  content: 'frame',
  fullOutput: 'frame',
  realtimeSnippet: 'frame',
  lineCount: 1,
  lastCapturedLine: 1,
  promptData: null,
  autoYes: { enabled: false, expiresAt: null },
  thinking: false,
  cliToolId: 'claude',
  isSelectionListActive: false,
  lastServerResponseTimestamp: null,
  serverPollerActive: false,
  sessionStatus: 'ready',
  sessionStatusReason: 'input_prompt',
};

const READY = ok(readyFrame);
const RUNNING = ok({ ...readyFrame, sessionStatus: 'running', sessionStatusReason: 'thinking' });
const NOT_RUNNING = ok({ ...readyFrame, isRunning: false, content: '', fullOutput: '', sessionStatus: 'idle' });
const QUESTION = ok({
  ...readyFrame,
  isPromptWaiting: true,
  promptData: { type: 'yes_no', question: 'Do you want to proceed?', options: ['yes', 'no'], status: 'pending' },
  sessionStatus: 'waiting',
  sessionStatusReason: 'prompt_detected',
});

/** What the server answers while it cannot ask tmux. */
const UNREADABLE: Answer = {
  status: 503,
  body: {
    error: 'tmux did not answer, so the state of this session is not known right now. The session was not stopped.',
    code: 'session_state_unreadable',
  },
};

const times = (count: number, answer: Answer): Answer[] => Array.from({ length: count }, () => answer);

interface Ended {
  /** The code of the first exit, or null when it had not ended by then. */
  exitCode: number | null;
  /** Milliseconds from the start to that exit. */
  afterMs: number | null;
  /** Reads of `current-output`. */
  reads: number;
  /** Lines on stdout. */
  stdout: string[];
  /** `Completed:` lines on stderr. */
  completed: string[];
  /** Lines on stderr that no other rule of `wait` prints. */
  notices: number;
  /** Verification runs that were started. */
  verifications: number;
}

/** What `wait` prints on stderr for reasons of its own. The wording of a new notice is not fixed here. */
const KNOWN_LINES =
  /^(Waiting: \S+ (\(status=|is back at its composer)|Completed: |Error: |Timeout: |Stall timeout: |Not started: |Message sent\.)/;

const mockExit = vi.spyOn(process, 'exit');
const mockConsoleLog = vi.spyOn(console, 'log');
const mockConsoleError = vi.spyOn(console, 'error');

let exits: Array<{ code: number; at: number }> = [];

beforeEach(() => {
  exits = [];
  mockExit.mockReset().mockImplementation(((code?: number) => {
    exits.push({ code: code ?? 0, at: Date.now() });
  }) as never);
  mockConsoleLog.mockReset().mockImplementation(() => {});
  mockConsoleError.mockReset().mockImplementation(() => {});
});

afterEach(() => {
  restoreFetch();
  vi.useRealTimers();
});

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

/**
 * A server that answers each worktree's reads from its own list, the last one
 * again and again, and everything else as a server with nothing to report.
 */
function serve(
  answers: Record<string, readonly Answer[]>,
  target: { cliToolId: string; instanceId: string } = { cliToolId: 'claude', instanceId: 'claude' }
): { reads: () => number; verifications: () => number } {
  const readsOf = new Map<string, number>();
  let verifications = 0;
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(input), 'http://localhost:3000');
    const method = init?.method ?? 'GET';
    if (pathname === '/api/capabilities') {
      return respond(200, { serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] });
    }
    const [, worktreeId = '', route = ''] = /^\/api\/worktrees\/([^/]+)\/(.+)$/.exec(pathname) ?? [];
    if (route === 'current-output') {
      const list = answers[worktreeId];
      const index = readsOf.get(worktreeId) ?? 0;
      readsOf.set(worktreeId, index + 1);
      const answer = list[Math.min(index, list.length - 1)];
      if (answer === 'no connection') throw new TypeError('fetch failed');
      return respond(answer.status, answer.body);
    }
    if (route === 'resolve-target') return respond(200, { ...target, resolvedBy: 'roster', conflict: null });
    if (route === 'tasks') return respond(200, { tasks: [] });
    if (route === 'messages') return respond(200, []);
    if (route === 'send' && method === 'POST') return respond(201, { id: 'msg-1', role: 'user', content: '1+1は？' });
    if (route === 'verify' && method === 'POST') {
      verifications += 1;
      return respond(500, { error: 'no verification is expected here' });
    }
    return respond(404, { error: 'Not found' });
  }) as unknown as typeof fetch;
  return {
    reads: () => [...readsOf.values()].reduce((sum, count) => sum + count, 0),
    verifications: () => verifications,
  };
}

/** Run a command from {@link START_MS} for `limitMs` of the fake clock. */
async function run(
  start: () => Promise<unknown>,
  server: { reads: () => number; verifications: () => number },
  limitMs: number
): Promise<Ended> {
  exits = [];
  mockConsoleLog.mockClear();
  mockConsoleError.mockClear();
  vi.useFakeTimers({ now: START_MS });
  try {
    let done = false;
    const pending = start().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(limitMs);
    if (done) await pending;
  } finally {
    vi.useRealTimers();
  }
  const stderr = mockConsoleError.mock.calls.map((call) => String(call[0]));
  return {
    exitCode: exits[0]?.code ?? null,
    afterMs: exits[0] === undefined ? null : exits[0].at - START_MS,
    reads: server.reads(),
    stdout: mockConsoleLog.mock.calls.map((call) => String(call[0])),
    completed: stderr.filter((line) => line.startsWith('Completed: ')),
    notices: stderr.filter((line) => !KNOWN_LINES.test(line)).length,
    verifications: server.verifications(),
  };
}

/** `wait wt1 <args>` against a server that gives `answers`. */
function waitFor(answers: readonly Answer[], args: string[] = [], limitMs = 200_000): Promise<Ended> {
  const server = serve({ wt1: answers });
  return run(() => createWaitCommand().parseAsync(['node', 'wait', 'wt1', ...args]), server, limitMs);
}

const BY_SCREEN = 'Completed: wt1 (basis=scraper_ready)';

describe('wait asks again while the server cannot ask tmux (Issue #5027)', () => {
  it('[先に赤] one such answer is waited out, with one notice and nothing else on stdout', async () => {
    const without = await waitFor([READY]);
    if (without.exitCode !== 0) throw new Error('前提: the wait does not complete without the 503 either');

    const { stdout, ...ended } = await waitFor([UNREADABLE, READY]);

    expect({ ...ended, sameStdout: JSON.stringify(stdout) === JSON.stringify(without.stdout) }).toStrictEqual({
      exitCode: 0,
      afterMs: 5_000,
      reads: 2,
      completed: [BY_SCREEN],
      notices: 1,
      verifications: 0,
      sameStdout: true,
    });
  });

  it('[先に赤] it still waits at exactly 60 seconds', async () => {
    const { exitCode, afterMs, reads, completed } = await waitFor([...times(13, UNREADABLE), READY]);

    expect({ exitCode, afterMs, reads, completed }).toStrictEqual({
      exitCode: 0,
      afterMs: 65_000,
      reads: 14,
      completed: [BY_SCREEN],
    });
  });

  it('[先に赤] past 60 seconds it gives up as on any failed read, and says "Completed" nowhere', async () => {
    expect(await waitFor([UNREADABLE])).toStrictEqual({
      exitCode: 99,
      afterMs: 65_000,
      reads: 14,
      stdout: [],
      completed: [],
      notices: 1,
      verifications: 0,
    });
  });

  it('[先に赤] one read that works starts the 60 seconds over, and a new notice', async () => {
    const { exitCode, afterMs, reads, completed, notices } = await waitFor([
      ...times(12, UNREADABLE),
      RUNNING,
      ...times(12, UNREADABLE),
      READY,
    ]);

    expect({ exitCode, afterMs, reads, completed, notices }).toStrictEqual({
      exitCode: 0,
      afterMs: 125_000,
      reads: 26,
      completed: [BY_SCREEN],
      notices: 2,
    });
  });
});

describe('every other failure ends the wait at once (Issue #5027)', () => {
  it('[対照] a session of another server', async () => {
    const foreign: Answer = {
      status: 409,
      body: { error: 'belongs to another CommandMate server', code: 'session_owned_by_other_server' },
    };
    const { exitCode, afterMs, reads } = await waitFor([foreign, READY]);

    expect({ exitCode, afterMs, reads }).toStrictEqual({ exitCode: 99, afterMs: 0, reads: 1 });
  });

  it.each([
    { what: 'a 503 with another code', answer: { status: 503, body: { error: 'busy', code: 'something_else' } } },
    { what: 'a 503 with no code', answer: { status: 503, body: { error: 'busy' } } },
    { what: 'a 500', answer: { status: 500, body: { error: 'Failed to get current output' } } },
  ])('[対照] $what', async ({ answer }) => {
    const { exitCode, afterMs, reads } = await waitFor([answer, READY]);

    expect({ exitCode, afterMs, reads }).toStrictEqual({ exitCode: 99, afterMs: 0, reads: 1 });
  });

  it('[対照] a server that is not there', async () => {
    const { exitCode, afterMs, reads } = await waitFor(['no connection', READY]);

    expect({ exitCode, afterMs, reads }).toStrictEqual({ exitCode: 1, afterMs: 0, reads: 1 });
  });
});

describe('the deadlines and the verification keep their meaning (Issue #5027)', () => {
  it.each(['--timeout', '--stall-timeout'])('[先に赤] %s 30 ends it at 30 seconds with 124', async (option) => {
    const { exitCode, afterMs, reads, completed } = await waitFor([UNREADABLE], [option, '30']);

    expect({ exitCode, afterMs, reads, completed }).toStrictEqual({
      exitCode: 124,
      afterMs: 30_000,
      reads: 6,
      completed: [],
    });
  });

  it('[先に赤] --verify verifies nothing when the state never became known', async () => {
    const { exitCode, afterMs, reads, verifications } = await waitFor([UNREADABLE], ['--verify']);

    expect({ exitCode, afterMs, reads, verifications }).toStrictEqual({
      exitCode: 99,
      afterMs: 65_000,
      reads: 14,
      verifications: 0,
    });
  });
});

describe('the read after it is judged as if it had not happened (Issue #5027)', () => {
  it.each([
    { seen: 'was seen running', answers: [RUNNING, UNREADABLE, NOT_RUNNING], exitCode: 0, afterMs: 10_000, reads: 3 },
    { seen: 'was never seen running', answers: [UNREADABLE, NOT_RUNNING], exitCode: 21, afterMs: 5_000, reads: 2 },
  ])('[先に赤] a session that is gone and $seen exits $exitCode', async (row) => {
    const { exitCode, afterMs, reads } = await waitFor(row.answers);

    expect({ exitCode, afterMs, reads }).toStrictEqual({
      exitCode: row.exitCode,
      afterMs: row.afterMs,
      reads: row.reads,
    });
  });

  it('[先に赤] the re-read after a stop is taken again', async () => {
    /** Hooks are live and the agent opened a turn; `stopped` adds its `Stop`. */
    const turn = (stopped: boolean): Answer =>
      ok({
        ...readyFrame,
        cliToolId: 'codex',
        upstreamFault: null,
        lastStopEventAt: stopped ? START_MS + 1_000 : START_MS - 600_000,
        structuredEvents: {
          lastEventType: 'user_prompt_submit',
          lastEventAt: START_MS,
          lastEventDetail: null,
          promptWaitingSince: null,
          promptWaitingSource: null,
        },
      });

    const { exitCode, afterMs, reads, completed } = await waitFor(
      // The turn is open; it stopped; the re-read 500 ms later is not answered.
      [turn(false), turn(true), UNREADABLE, turn(true)],
      ['--fail-on-upstream-fault']
    );

    expect({ exitCode, afterMs, reads, completed }).toStrictEqual({
      exitCode: 0,
      afterMs: 11_000,
      reads: 5,
      completed: ['Completed: wt1 (basis=hook_stop)'],
    });
  });

  it('[先に赤] a question is reported with the same payload', async () => {
    const without = await waitFor([QUESTION]);
    if (without.exitCode !== 10 || without.stdout.length !== 1) {
      throw new Error('前提: the question is not reported without the 503 either');
    }

    const { exitCode, afterMs, reads, stdout } = await waitFor([UNREADABLE, QUESTION]);

    expect({ exitCode, afterMs, reads, stdout }).toStrictEqual({
      exitCode: 10,
      afterMs: 5_000,
      reads: 2,
      stdout: without.stdout,
    });
  });

  it('[先に赤] one of two worktrees does not spoil the wait of both', async () => {
    const server = serve({ wt1: [UNREADABLE, READY], wt2: [READY] });

    const { exitCode, afterMs, reads } = await run(
      () => createWaitCommand().parseAsync(['node', 'wait', 'wt1', 'wt2']),
      server,
      200_000
    );

    expect({ exitCode, afterMs, reads }).toStrictEqual({ exitCode: 0, afterMs: 5_000, reads: 3 });
  });

  it('[先に赤] ask waits the same way, and prints the reply', async () => {
    const server = serve(
      { wt1: [UNREADABLE, ok({ ...readyFrame, cliToolId: 'codex' })] },
      { cliToolId: 'codex', instanceId: 'codex-2' }
    );
    installAskLedger({ answer: () => ({ state: 'matched' as const, reply: '2 です', nativeInputSeen: true }) });

    const { exitCode, reads, stdout } = await run(
      () => createAskCommand().parseAsync(['node', 'ask', 'wt1', '1+1は？', '--instance', 'codex-2']),
      server,
      60_000
    );

    expect({ exitCode, reads, stdout }).toStrictEqual({ exitCode: 0, reads: 2, stdout: ['2 です'] });
  });
});

describe('wait --help (Issue #5027)', () => {
  it('[先に赤] names the code, the 60 seconds and both exit codes', () => {
    const command = createWaitCommand();
    let help = '';
    command.configureOutput({
      writeOut: (text) => {
        help += text;
      },
    });
    command.outputHelp();

    expect({
      code: help.includes('session_state_unreadable'),
      bound: help.includes('60 s'),
      givesUp: /\b99\b/.test(help),
      deadline: /\b124\b/.test(help),
    }).toStrictEqual({ code: true, bound: true, givesUp: true, deadline: true });
  });
});
