/**
 * Issue #4704: `OpenCodeV2Tool.interrupt()` stops the reply.
 *
 * One Escape, the default, only makes OpenCode V2 draw `esc again to interrupt`;
 * the reply went on to its end. The server is asked first — which conversations
 * are running, stop each — and the keyboard (Escape, 300 ms, Escape) is what is
 * left when the server's answers do not settle it.
 *
 * ## What is real here and what is stubbed
 *
 * The tool, the HTTP client and the capture cache are the real ones. Stubbed:
 * `fetch`, tmux, the port table, the password file, and the clock. So a row
 * reads the requests that go out and the keys that are typed, in one order
 * (`events`), not a mock standing in for either.
 *
 * Rows T1–T17 are the ones the Issue's plan and its review list.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** Requests and keys, in the order they went out. */
  events: [] as string[],
  /** Runs on every request and every key (re-seeds the capture cache). */
  onEffect: (): void => {},
  /** The n-th Escape (1-based) that fails, or 0. */
  failEscape: 0,
  escapes: 0,
}));

vi.mock('@/lib/tmux/tmux', () => ({
  hasSession: vi.fn().mockResolvedValue(true),
  sendSpecialKey: vi.fn(async (session: string, key: string) => {
    h.events.push(`${key} ${session}`);
    h.onEffect();
    h.escapes += 1;
    if (h.escapes === h.failEscape) throw new Error('tmux: no such session');
  }),
}));

vi.mock('@/lib/hooks/sources/opencode-v2/ports', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/opencode-v2/ports')>()),
  getAssignedOpencodeV2Port: vi.fn(),
}));

vi.mock('@/lib/hooks/sources/opencode-v2/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/hooks/sources/opencode-v2/secrets')>()),
  readOpencodeV2Password: vi.fn(),
}));

import { OpenCodeV2Tool } from '@/lib/cli-tools/opencode-v2';
import { getAssignedOpencodeV2Port } from '@/lib/hooks/sources/opencode-v2/ports';
import { readOpencodeV2Password } from '@/lib/hooks/sources/opencode-v2/secrets';
import { createLogger } from '@/lib/logger';
import {
  resetInstanceInputLocks,
  withInstanceInputLock,
  type InstanceInputTicket,
} from '@/lib/session/instance-input-lock';
import { getCachedCapture, resetCacheForTesting, setCachedCapture } from '@/lib/tmux/tmux-capture-cache';

const WORKTREE = 'wt-4704';
const PANE = 'mcbd-opencode-v2-wt-4704';
const PANE_2 = 'mcbd-opencode-v2-wt-4704-2';
/** Each instance's own server. */
const PRIMARY = { port: 4311, password: 'pw-of-the-primary' };
const SECOND = { port: 4322, password: 'pw-of-the-second' };

const S1 = 'ses_d5f8f2646ffevPF4thQgo981Nt';
const S2 = 'ses_d5f8f2646ffevPF4thQgo982Nt';
const S3 = 'ses_d5f8f2646ffevPF4thQgo983Nt';

/** An HTTP answer, or a server that never answers / is not there. */
type Answer = { status: number; body: string } | 'timeout' | 'refused';

const ok = (body: unknown): Answer => ({ status: 200, body: JSON.stringify(body) });
const active = (...ids: string[]): Answer => ok({ data: Object.fromEntries(ids.map((id) => [id, { type: 'running' }])) });
const STOPPED = ok({ interrupted: true });
const NOT_RUNNING = ok({ interrupted: false });

interface Script {
  /** The answers to `GET /api/session/active`, in turn. One more read than this is an error. */
  active: Answer[];
  /** The answers to each conversation's `POST …/interrupt`, in turn; one more POST than this is an error. */
  stop?: Record<string, Answer | Answer[]>;
}

/** One is stopped and running again, the other is never confirmed. */
const LEFT_RUNNING: Script = {
  active: [active(S1, S2), active(S1, S2)],
  stop: { [S1]: STOPPED, [S2]: [NOT_RUNNING, NOT_RUNNING] },
};

const requests: { url: string; init: RequestInit }[] = [];

function serve(script: Script): void {
  const reads = [...script.active];
  const stops = new Map(Object.entries(script.stop ?? {}).map(([id, replies]) => [id, Array.isArray(replies) ? [...replies] : [replies]]));
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit): Promise<Response> => {
      requests.push({ url, init });
      h.events.push(`${init.method} ${url}`);
      h.onEffect();
      const id = /\/api\/session\/([^/]+)\/interrupt$/.exec(url)?.[1];
      const reply = id === undefined ? reads.shift() : stops.get(id)?.shift();
      if (reply === undefined) {
        h.events.push('UNEXPECTED REQUEST');
        return Promise.reject(new TypeError('unexpected request'));
      }
      if (reply === 'refused') return Promise.reject(new TypeError('fetch failed'));
      if (reply === 'timeout') {
        return new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        });
      }
      return Promise.resolve(new Response(reply.body, { status: reply.status }));
    })
  );
}

const url = (port: number, path: string): string => `http://127.0.0.1:${port}/api/session/${path}`;
const READ = `GET ${url(PRIMARY.port, 'active')}`;
const stop = (id: string): string => `POST ${url(PRIMARY.port, `${id}/interrupt`)}`;
const ESCAPE = `Escape ${PANE}`;
const authorization = (password: string): string => `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;

/** Interrupt, and run the fake clock until it is over. Rejects as `interrupt` does. */
async function interrupt(instanceId?: string): Promise<void> {
  const outcome = new OpenCodeV2Tool().interrupt(WORKTREE, instanceId).then(
    () => null,
    (error: unknown) => ({ error })
  );
  await vi.runAllTimersAsync();
  const failed = await outcome;
  if (failed !== null) throw failed.error;
}

/** The lines the interrupt logged about itself. */
const outcomeLines = (): unknown[] =>
  vi.mocked(console.log).mock.calls.flat().filter((line) => String(line).includes('opencode-v2-interrupt'));

const cached = (session: string): string | null => getCachedCapture(session, 1);

beforeEach(() => {
  vi.useFakeTimers();
  // `AbortSignal.timeout` runs on a clock of its own; put it on the fake one.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.events.length = 0;
  h.onEffect = () => {};
  h.failEscape = 0;
  h.escapes = 0;
  requests.length = 0;
  resetCacheForTesting();
  resetInstanceInputLocks();
  const serverOf = (instanceId?: string) =>
    instanceId === undefined || instanceId === 'opencode-v2' ? PRIMARY : instanceId === 'opencode-v2-2' ? SECOND : null;
  vi.mocked(getAssignedOpencodeV2Port).mockImplementation((t) => serverOf(t.instanceId)?.port ?? null);
  vi.mocked(readOpencodeV2Password).mockImplementation((t) => serverOf(t.instanceId)?.password ?? null);
});

afterEach(() => {
  resetInstanceInputLocks();
  resetCacheForTesting();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('[#4704] the server settles it: no key is typed', () => {
  it('T1: the running conversation is stopped, and that is all', async () => {
    serve({ active: [active(S1)], stop: { [S1]: STOPPED } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1)]);
    expect(requests.map((r) => new Headers(r.init.headers).get('authorization'))).toEqual([
      authorization(PRIMARY.password),
      authorization(PRIMARY.password),
    ]);
    expect(requests[1].init.body).toBe('{}');
  });

  it('T2: `false`, and the second read no longer lists it', async () => {
    serve({ active: [active(S1), active()], stop: { [S1]: NOT_RUNNING } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), READ]);
  });

  it('T2b: `false`, and only another conversation is running by the second read', async () => {
    serve({ active: [active(S1), active(S3)], stop: { [S1]: NOT_RUNNING } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), READ]);
  });

  it('T4: the stop is not answered, and the second read no longer lists it', async () => {
    serve({ active: [active(S1), active()], stop: { [S1]: 'timeout' } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), READ]);
  });

  it('T7: two are running: both are stopped', async () => {
    serve({ active: [active(S1, S2)], stop: { [S1]: STOPPED, [S2]: STOPPED } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), stop(S2)]);
  });

  it('T7b: the stops go out side by side: neither waits for the other’s answer', async () => {
    serve({ active: [active(S1, S2), active()], stop: { [S1]: 'timeout', [S2]: 'timeout' } });
    const done = new OpenCodeV2Tool().interrupt(WORKTREE);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.events).toEqual([READ, stop(S1), stop(S2)]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(h.events).toEqual([READ, stop(S1), stop(S2), READ]);
  });

  it('T8b: `true` and `false`, and the second read lists only the one that was stopped', async () => {
    // Its next turn, for all this can tell: the server said it stopped the one asked about.
    serve({ active: [active(S1, S2), active(S1)], stop: { [S1]: STOPPED, [S2]: NOT_RUNNING } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), stop(S2), READ]);
  });
});

describe('[#4704] T16: a stopped conversation is running again: its next turn gets no Escape', () => {
  // The keys go to the pane, which may be showing that next turn; only a request can name the other one.
  const FIRST = [READ, stop(S1), stop(S2), READ];

  it.each<[string, Answer]>([
    ['T16: `false`', NOT_RUNNING],
    ['T16b: no answer', 'timeout'],
  ])('%s from the other, still listed: it is asked once more, and no key is typed', async (_label, reply) => {
    serve({ active: [active(S1, S2), active(S1, S2)], stop: { [S1]: STOPPED, [S2]: [reply, STOPPED] } });
    await interrupt();
    expect(h.events).toEqual([...FIRST, stop(S2)]);
  });

  it.each<[string, Answer, string]>([
    ['true', STOPPED, 'stopped'],
    ['false', NOT_RUNNING, 'left-running'],
    ['no answer', 'timeout', 'left-running'],
  ])('T16c: the second stop is answered %s: no key, no third try', async (_label, reply, outcome) => {
    vi.stubEnv('CM_LOG_LEVEL', 'info');
    serve({ active: [active(S1, S2), active(S1, S2)], stop: { [S1]: STOPPED, [S2]: [NOT_RUNNING, reply] } });
    await interrupt();
    expect(h.events).toEqual([...FIRST, stop(S2)]);
    expect(outcomeLines()).toEqual([expect.stringContaining(JSON.stringify({ outcome }))]);
  });

  it('T16d: only the one still listed is asked again', async () => {
    serve({
      active: [active(S1, S2, S3), active(S1, S2)],
      stop: { [S1]: STOPPED, [S2]: [NOT_RUNNING, STOPPED], [S3]: NOT_RUNNING },
    });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), stop(S2), stop(S3), READ, stop(S2)]);
  });

  it('T16e: two are asked again side by side, and one `true` is not enough', async () => {
    vi.stubEnv('CM_LOG_LEVEL', 'info');
    serve({
      active: [active(S1, S2, S3), active(S1, S2, S3)],
      stop: { [S1]: STOPPED, [S2]: [NOT_RUNNING, 'timeout'], [S3]: [NOT_RUNNING, STOPPED] },
    });
    const done = new OpenCodeV2Tool().interrupt(WORKTREE);
    await vi.advanceTimersByTimeAsync(1_999);
    const all = [READ, stop(S1), stop(S2), stop(S3), READ, stop(S2), stop(S3)];
    expect(h.events).toEqual(all);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(h.events).toEqual(all);
    expect(outcomeLines()).toEqual([expect.stringContaining(JSON.stringify({ outcome: 'left-running' }))]);
  });
});

describe('[#4704] nothing is running: the one Escape it always was', () => {
  it('T9 (negative control): exactly one Escape on the pane', async () => {
    serve({ active: [active()] });
    await interrupt();
    expect(h.events.filter((e) => e.startsWith('Escape'))).toEqual([ESCAPE]);
  });

  it('T9: no stop is sent', async () => {
    serve({ active: [active()] });
    await interrupt();
    expect(h.events).toEqual([READ, ESCAPE]);
  });
});

describe('[#4704] the server does not settle it: Escape twice', () => {
  it('T3: `false`, and the second read still lists it', async () => {
    serve({ active: [active(S1), active(S1)], stop: { [S1]: NOT_RUNNING } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), READ, ESCAPE, ESCAPE]);
  });

  it('T5: neither the stop nor the second read is answered', async () => {
    serve({ active: [active(S1), 'timeout'], stop: { [S1]: 'timeout' } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), READ, ESCAPE, ESCAPE]);
  });

  it.each<[string, Answer]>([
    ['404', { status: 404, body: '{"interrupted":true}' }],
    ['500', { status: 500, body: '{"interrupted":true}' }],
    ['200 of another shape', ok({ data: { interrupted: true } })],
  ])('T6: the stop is answered %s, and the second read still lists it', async (_label, reply) => {
    serve({ active: [active(S1), active(S1)], stop: { [S1]: reply } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), READ, ESCAPE, ESCAPE]);
  });

  it('T8: two are running, one is not stopped and still listed', async () => {
    serve({ active: [active(S1, S2), active(S2)], stop: { [S1]: STOPPED, [S2]: NOT_RUNNING } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), stop(S2), READ, ESCAPE, ESCAPE]);
  });

  it('T8c: neither of two is confirmed, and one of them is still listed', async () => {
    serve({ active: [active(S1, S2), active(S2)], stop: { [S1]: NOT_RUNNING, [S2]: NOT_RUNNING } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), stop(S2), READ, ESCAPE, ESCAPE]);
  });

  it.each<[string, Answer]>([
    ['not answered in time', 'timeout'],
    ['of an entry that is `idle`', ok({ data: { [S1]: { type: 'running' }, [S2]: { type: 'idle' } } })],
  ])('T18: one of two is stopped, and the second read is %s', async (_label, reread) => {
    serve({ active: [active(S1, S2), reread], stop: { [S1]: STOPPED, [S2]: NOT_RUNNING } });
    await interrupt();
    expect(h.events).toEqual([READ, stop(S1), stop(S2), READ, ESCAPE, ESCAPE]);
  });

  it.each<[string, Answer]>([
    ['401', { status: 401, body: '{"data":{}}' }],
    ['404', { status: 404, body: '{"data":{}}' }],
    ['not answered in time', 'timeout'],
    ['refused (nothing listens)', 'refused'],
    ['`data` an array', ok({ data: [] })],
    ['`data` null', ok({ data: null })],
    ['no `data`', ok({})],
  ])('T10: the first read is %s: no stop is sent', async (_label, reply) => {
    serve({ active: [reply] });
    await interrupt();
    expect(h.events).toEqual([READ, ESCAPE, ESCAPE]);
  });

  it.each<[string, Answer]>([
    ['`idle`', ok({ data: { [S1]: { type: 'running' }, [S2]: { type: 'idle' } } })],
    ['without a `type`', ok({ data: { [S1]: { type: 'running' }, [S2]: {} } })],
    ['a string', ok({ data: { [S1]: { type: 'running' }, [S2]: 'running' } })],
  ])('T17: one entry of the first read is %s: no stop is sent', async (_label, reply) => {
    serve({ active: [reply] });
    await interrupt();
    expect(h.events).toEqual([READ, ESCAPE, ESCAPE]);
  });

  it('T17b: an entry that is not `running` leaves it undecided: nothing but the read is asked', async () => {
    vi.stubEnv('CM_LOG_LEVEL', 'info');
    serve({ active: [ok({ data: { [S1]: { type: 'running' }, [S2]: { type: 'idle' } } })] });
    await interrupt();
    expect(requests.map((r) => r.url)).toEqual([url(PRIMARY.port, 'active')]);
    expect(outcomeLines()).toEqual([expect.stringContaining(JSON.stringify({ outcome: 'undecided' }))]);
  });

  it.each<[string, () => void]>([
    ['no port', () => void vi.mocked(getAssignedOpencodeV2Port).mockReturnValue(null)],
    ['no password', () => void vi.mocked(readOpencodeV2Password).mockReturnValue(null)],
    ['a port table that throws', () => void vi.mocked(getAssignedOpencodeV2Port).mockImplementation(() => { throw new Error('unreadable'); })],
  ])('T11: %s: no request at all', async (_label, arrange) => {
    serve({ active: [] });
    arrange();
    await interrupt();
    expect(h.events).toEqual([ESCAPE, ESCAPE]);
  });

  it('T11 (second instance): both keys go to its own pane', async () => {
    serve({ active: [] });
    vi.mocked(getAssignedOpencodeV2Port).mockReturnValue(null);
    await interrupt('opencode-v2-2');
    expect(h.events).toEqual([`Escape ${PANE_2}`, `Escape ${PANE_2}`]);
  });

  it('T13: the second Escape comes 300 ms after the first, not before', async () => {
    serve({ active: [] });
    vi.mocked(getAssignedOpencodeV2Port).mockReturnValue(null);
    const done = new OpenCodeV2Tool().interrupt(WORKTREE);
    await vi.advanceTimersByTimeAsync(299);
    expect(h.events).toEqual([ESCAPE]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.events).toEqual([ESCAPE, ESCAPE]);
    await done;
  });
});

describe('[#4704] T12: only the instance asked for is touched', () => {
  it('its server, its password; the other pane’s capture is kept', async () => {
    setCachedCapture(PANE, 'primary', 10);
    setCachedCapture(PANE_2, 'second', 10);
    serve({ active: [active(S1)], stop: { [S1]: STOPPED } });
    await interrupt('opencode-v2-2');
    expect(h.events).toEqual([
      `GET ${url(SECOND.port, 'active')}`,
      `POST ${url(SECOND.port, `${S1}/interrupt`)}`,
    ]);
    expect(requests.map((r) => new Headers(r.init.headers).get('authorization'))).toEqual([
      authorization(SECOND.password),
      authorization(SECOND.password),
    ]);
    expect([cached(PANE), cached(PANE_2)]).toEqual(['primary', null]);
  });

  it('its pane, when nothing is running there', async () => {
    serve({ active: [active()] });
    await interrupt('opencode-v2-2');
    expect(h.events).toEqual([`GET ${url(SECOND.port, 'active')}`, `Escape ${PANE_2}`]);
  });
});

describe('[#4704] T14: the cached capture is dropped, last, on every route', () => {
  /** A capture taken after each request and key: only a drop after the last of them leaves none. */
  function recapture(): void {
    h.onEffect = () => setCachedCapture(PANE, 'stale', 10);
    h.onEffect();
  }

  it.each<[string, Script]>([
    ['stopped', { active: [active(S1)], stop: { [S1]: STOPPED } }],
    ['gone by the second read', { active: [active(S1), active()], stop: { [S1]: NOT_RUNNING } }],
    ['nothing running', { active: [active()] }],
    ['still listed', { active: [active(S1), active(S1)], stop: { [S1]: NOT_RUNNING } }],
    ['left running', LEFT_RUNNING],
    ['second read not answered', { active: [active(S1), 'timeout'], stop: { [S1]: 'timeout' } }],
    ['first read refused', { active: ['refused'] }],
  ])('%s', async (_label, script) => {
    serve(script);
    recapture();
    await interrupt();
    expect(cached(PANE)).toBeNull();
  });

  it('no server', async () => {
    serve({ active: [] });
    vi.mocked(getAssignedOpencodeV2Port).mockReturnValue(null);
    recapture();
    await interrupt();
    expect(cached(PANE)).toBeNull();
  });

  it.each<[string, Script]>([
    ['nothing running', { active: [active()] }],
    ['not settled', { active: ['refused'] }],
  ])('the first Escape fails (%s): the failure comes out, the capture is dropped, no more keys', async (_label, script) => {
    serve(script);
    recapture();
    h.failEscape = 1;
    await expect(interrupt()).rejects.toThrow('tmux: no such session');
    expect(h.events).toEqual([READ, ESCAPE]);
    expect(cached(PANE)).toBeNull();
  });

  it('the second Escape fails: the same', async () => {
    serve({ active: ['refused'] });
    recapture();
    h.failEscape = 2;
    await expect(interrupt()).rejects.toThrow('tmux: no such session');
    expect(h.events).toEqual([READ, ESCAPE, ESCAPE]);
    expect(cached(PANE)).toBeNull();
  });
});

describe('[#4704] T15: neither the password nor a conversation’s ID is logged', () => {
  it.each<[string, Script]>([
    ['stopped', { active: [active(S1)], stop: { [S1]: STOPPED } }],
    ['gone by the second read', { active: [active(S1), active()], stop: { [S1]: NOT_RUNNING } }],
    ['still listed', { active: [active(S1), active(S1)], stop: { [S1]: NOT_RUNNING } }],
    ['left running', LEFT_RUNNING],
    ['first read 401', { active: [{ status: 401, body: '' }] }],
    ['first read refused', { active: ['refused'] }],
  ])('%s', async (_label, script) => {
    vi.stubEnv('CM_LOG_LEVEL', 'debug');
    serve(script);
    await interrupt();
    // The capture of the log works: a line written here is in it.
    createLogger('test-4704').debug('probe-line');
    const logged = [console.log, console.warn, console.error].flatMap((f) => vi.mocked(f).mock.calls).flat().join('\n');
    expect(logged).toContain('probe-line');
    for (const secret of [PRIMARY.password, authorization(PRIMARY.password).slice('Basic '.length), S1, S2]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('[#4704] the log names the route that was taken, once', () => {
  it.each<[string, Script, string]>([
    ['stopped', { active: [active(S1)], stop: { [S1]: STOPPED } }, 'stopped'],
    ['gone by the second read', { active: [active(S1), active()], stop: { [S1]: NOT_RUNNING } }, 'stopped'],
    ['nothing running', { active: [active()] }, 'idle'],
    ['still listed', { active: [active(S1), active(S1)], stop: { [S1]: NOT_RUNNING } }, 'undecided'],
    ['one of two still listed', { active: [active(S1, S2), active(S2)], stop: { [S1]: NOT_RUNNING, [S2]: NOT_RUNNING } }, 'undecided'],
    ['one stopped, the other still listed', { active: [active(S1, S2), active(S2)], stop: { [S1]: STOPPED, [S2]: NOT_RUNNING } }, 'undecided'],
    ['the same, beside one that was not asked', { active: [active(S1, S2), active(S2, S3)], stop: { [S1]: STOPPED, [S2]: NOT_RUNNING } }, 'undecided'],
    ['second read refused', { active: [active(S1), 'refused'], stop: { [S1]: NOT_RUNNING } }, 'undecided'],
    ['first read refused', { active: ['refused'] }, 'undecided'],
  ])('%s', async (_label, script, outcome) => {
    vi.stubEnv('CM_LOG_LEVEL', 'info');
    serve(script);
    await interrupt();
    expect(outcomeLines()).toEqual([expect.stringContaining(JSON.stringify({ outcome }))]);
  });

  it.each<[string, () => void]>([
    ['no port', () => void vi.mocked(getAssignedOpencodeV2Port).mockReturnValue(null)],
    ['no password', () => void vi.mocked(readOpencodeV2Password).mockReturnValue(null)],
    ['a port table that throws', () => void vi.mocked(getAssignedOpencodeV2Port).mockImplementation(() => { throw new Error('unreadable'); })],
  ])('%s: undecided, with nothing asked', async (_label, arrange) => {
    vi.stubEnv('CM_LOG_LEVEL', 'info');
    serve({ active: [] });
    arrange();
    await interrupt();
    expect(requests).toEqual([]);
    expect(outcomeLines()).toEqual([expect.stringContaining(JSON.stringify({ outcome: 'undecided' }))]);
  });
});

describe('[#4704] I7: a send in progress is neither waited for nor ended (#3952)', () => {
  /** Interrupt while a send holds the pane's input lock; whether the send still holds its ticket after. */
  async function interruptDuringSend(): Promise<boolean[]> {
    let release!: () => void;
    const tickets: InstanceInputTicket[] = [];
    const send = withInstanceInputLock(PANE, async (held) => {
      tickets.push(held);
      await new Promise<void>((resolve) => (release = resolve));
    });
    await vi.advanceTimersByTimeAsync(0);
    await interrupt();
    const current = tickets.map((ticket) => ticket.isCurrent());
    release();
    await send;
    return current;
  }

  it('interrupt finishes while a send holds the input lock, and the send keeps its ticket', async () => {
    serve({ active: [active()] });
    expect(await interruptDuringSend()).toEqual([true]);
    expect(h.events.filter((e) => e.startsWith('Escape'))).toEqual([ESCAPE]);
  });

  it('I7b: so do the two Escapes of the fallback', async () => {
    serve({ active: [] });
    vi.mocked(getAssignedOpencodeV2Port).mockReturnValue(null);
    expect(await interruptDuringSend()).toEqual([true]);
    expect(h.events).toEqual([ESCAPE, ESCAPE]);
  });
});
