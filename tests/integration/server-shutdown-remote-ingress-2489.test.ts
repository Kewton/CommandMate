/**
 * `gracefulShutdown` closes EVERY listener, and the exit waits for all of them
 * (Issue #2489).
 *
 * ## What was wrong
 *
 * The remote ingress listener `--auth remote-only` opens was not named anywhere
 * in `gracefulShutdown`. `server.close()`'s callback fires once the LOCAL
 * listener's connections have drained, and the `process.exit(0)` inside it then
 * cut off anything still in flight through the provider: the local listener had
 * three seconds of grace and the remote one had none. That asymmetry is on the
 * door the operator cannot see, which is exactly the kind that survives review.
 *
 * ## Why this file boots the real `server.ts`
 *
 * `gracefulShutdown` is a closure inside `app.prepare().then()`, so there is
 * nothing to import and call. The two `tests/unit/lib/startup-*.test.ts` suites
 * already solve that by importing `server.ts` with the process boundaries stubbed
 * and driving the real startup path, and this follows them — for the reason their
 * own headers give: a suite that re-composes the sequence by hand stays green
 * while the line it models sits somewhere else. Stubbed here: Next, `http`,
 * `https`, the WebSocket server, and the managers shutdown calls into. The
 * listener wiring and `gracefulShutdown` itself are real.
 *
 * It lives under `tests/integration/` rather than beside the unit suites because
 * booting a module that reads the environment, registers signal handlers and
 * opens listeners is not a unit of anything — and because that is the directory
 * this task's contract allows outright.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expectStartupFencesClean, installStartupFences, type StartupFences } from '@tests/helpers/startup-fence';

/** One stand-in for `http.createServer()`, recording what shutdown does to it. */
interface FakeListener {
  listenArgs: { port: number; host: string } | null;
  closeCalls: number;
  /**
   * Issue #2488 + #2489: how many times shutdown ended this listener's idle
   * keep-alive sockets. The real `http.Server` has this method; the fake needs
   * it because `gracefulShutdown` now calls it on EVERY listener, which is
   * #2489's invariant applied to what #2488 added.
   */
  closeIdleCalls: number;
  /** Callbacks `close()` was given but that have not been invoked yet. */
  pendingCloseCallbacks: Array<() => void>;
  on: ReturnType<typeof vi.fn>;
  listen: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  closeIdleConnections: ReturnType<typeof vi.fn>;
}

const h = vi.hoisted(() => {
  const created: unknown[] = [];
  const makeFakeListener = (): unknown => {
    const listener = {
      listenArgs: null as { port: number; host: string } | null,
      closeCalls: 0,
      closeIdleCalls: 0,
      pendingCloseCallbacks: [] as Array<() => void>,
      on: vi.fn(() => listener),
      listen: vi.fn((port: number, host: string, _cb?: () => void) => {
        listener.listenArgs = { port, host };
        return listener;
      }),
      // Deliberately does NOT invoke the callback: "has close() been called"
      // and "has this listener finished draining" are the two facts these tests
      // have to separate, and a self-resolving stub would collapse them.
      close: vi.fn((cb?: () => void) => {
        listener.closeCalls += 1;
        if (cb) listener.pendingCloseCallbacks.push(cb);
        return listener;
      }),
      // Ends the keep-alive sockets with no request in flight (Issue #2488).
      // Counted rather than ignored so a regression that applies it to the main
      // listener alone — the asymmetry #2489 exists to prevent — is visible.
      closeIdleConnections: vi.fn(() => {
        listener.closeIdleCalls += 1;
      }),
    };
    created.push(listener);
    return listener;
  };
  return { created, makeFakeListener };
});

vi.mock('next', () => ({
  default: () => ({
    prepare: () => Promise.resolve(),
    getRequestHandler: () => async () => {},
  }),
}));
vi.mock('http', () => ({ createServer: () => h.makeFakeListener() }));
vi.mock('https', () => ({ createServer: () => h.makeFakeListener() }));
vi.mock('@/lib/ws-server', () => ({
  setupWebSocket: vi.fn(),
  closeWebSocket: vi.fn(),
  stampIngress: vi.fn(),
}));
vi.mock('@/lib/db/db-instance', () => ({
  getDbInstance: () => ({}),
  closeDbInstance: vi.fn(),
}));
// Issue #5002: the step that looks at the port and opens the database before any
// listener. `server-startup-db-5002.test.ts` runs the real one.
vi.mock('@/lib/server/startup-db', () => ({ openStartupDatabase: async () => ({ ok: true }) }));
// Issue #5021: the server looks for sessions `commandmate remote` left open. None here: the config
// directory is the checkout, which may hold the record of a real one.
vi.mock('@/cli/utils/remote-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/cli/utils/remote-state')>()),
  inspectRemoteRecords: () => [],
}));
// Everything `gracefulShutdown` calls before it touches a listener. Stubbed so
// the teardown cannot reach real timers or a real tmux/poller state.
vi.mock('@/lib/polling/response-poller', () => ({ stopAllPolling: vi.fn() }));
vi.mock('@/lib/polling/auto-yes-manager', () => ({ stopAllAutoYesPolling: vi.fn() }));
vi.mock('@/lib/schedule-manager', () => ({
  initScheduleManager: vi.fn(),
  stopAllSchedules: vi.fn(),
}));
vi.mock('@/lib/timer-manager', () => ({ initTimerManager: vi.fn(), stopAllTimers: vi.fn() }));
vi.mock('@/lib/resource-cleanup', () => ({
  initResourceCleanup: vi.fn(),
  stopResourceCleanup: vi.fn(),
}));

const TOKEN_HASH = 'b'.repeat(64);
const MAIN_PORT = 51951;
const INGRESS_PORT = 51952;
/** How long a boot may take to register its handlers once `server.ts` is loaded. */
const BOOT_WAIT_LIMIT_MS = 2000;

/** One booted `server.ts`, with the SIGTERM handler it registered. */
interface Booted {
  listeners: FakeListener[];
  sigterm: () => void;
}

/**
 * Import a fresh `server.ts` under `env`, and take the SIGTERM handler off the
 * process again.
 *
 * The handler is captured by diffing `process.listeners('SIGTERM')` rather than
 * by emitting the signal: emitting it for real would also run Vitest's own
 * handler and tear the worker down. Removing it afterwards keeps each boot
 * independent and leaves nothing behind that a later real signal could fire.
 */
async function boot(env: Record<string, string | undefined>): Promise<Booted> {
  vi.resetModules();
  h.created.length = 0;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const before = new Set(process.listeners('SIGTERM'));
  const newListeners = () => process.listeners('SIGTERM').filter((listener) => !before.has(listener));
  await import('../../server');
  // The listeners and then the signal handlers are registered in the `.then()`
  // of `app.prepare()`, after the database step it awaits (Issue #5002).
  for (let waited = 0; newListeners().length === 0 && waited < BOOT_WAIT_LIMIT_MS; waited += 5) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const added = newListeners();
  // Non-vacuity: a boot that registered no handler would make every assertion
  // below unreachable rather than red.
  expect(added, 'server.ts registered no SIGTERM handler').toHaveLength(1);
  for (const listener of added) process.off('SIGTERM', listener);

  return {
    listeners: h.created as FakeListener[],
    sigterm: added[0] as () => void,
  };
}

describe('gracefulShutdown closes every listener (Issue #2489)', () => {
  const originalEnv = { ...process.env };
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let fences: StartupFences;

  beforeEach(() => {
    fences = installStartupFences();
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // `gracefulShutdown` ends in `process.exit`, and it must not take the runner
    // with it. Returning rather than throwing keeps the code path after the call
    // observable, which is what the "waits for both" assertions need.
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    try {
      expectStartupFencesClean(fences);
    } finally {
      vi.restoreAllMocks();
      fences.restore();
      for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key];
      }
      Object.assign(process.env, originalEnv);
    }
  });

  afterAll(() => {
    vi.resetModules();
  });

  describe('--auth remote-only', () => {
    const REMOTE_ONLY_ENV = {
      CM_BIND: '127.0.0.1',
      CM_PORT: String(MAIN_PORT),
      CM_AUTH_TOKEN_HASH: TOKEN_HASH,
      CM_AUTH_SCOPE: 'remote-only',
      CM_REMOTE_INGRESS_PORT: String(INGRESS_PORT),
      CM_HTTPS_CERT: undefined,
      CM_HTTPS_KEY: undefined,
    };

    it('opens the two listeners this mode is made of', async () => {
      const { listeners } = await boot(REMOTE_ONLY_ENV);

      // The premise of every assertion below: there really are two doors, and
      // the second one is loopback-only on its own port.
      expect(listeners).toHaveLength(2);
      expect(listeners[0].listenArgs).toEqual({ port: MAIN_PORT, host: '127.0.0.1' });
      expect(listeners[1].listenArgs).toEqual({ port: INGRESS_PORT, host: '127.0.0.1' });
    });

    it('stops the remote listener accepting connections on SIGTERM', async () => {
      const { listeners, sigterm } = await boot(REMOTE_ONLY_ENV);
      const [local, remote] = listeners;
      expect(remote.closeCalls).toBe(0);

      sigterm();

      // The defect: `close()` was never called on the remote listener at all,
      // so the provider's door stayed open until the process died.
      expect(remote.closeCalls).toBe(1);
      expect(local.closeCalls).toBe(1);
    });

    it('ends idle keep-alive sockets on EVERY listener, not just the local one', async () => {
      // Issue #2488 merged with this one. #2488 added `closeIdleConnections()`
      // so a dashboard tab holding keep-alive sockets cannot keep the close
      // callback — and the process — alive for the full force-exit window; the
      // stop scripts used to read that window as "stopped". Applied to `server`
      // alone it would put #2489's asymmetry straight back on the door nobody
      // watches: the provider's listener would sit out the same 3 seconds with
      // no way to shed its idle sockets. The two changes only compose if the
      // call is inside the loop, and a textual merge does not check that.
      const { listeners, sigterm } = await boot(REMOTE_ONLY_ENV);
      const [local, remote] = listeners;
      expect(local.closeIdleCalls).toBe(0);
      expect(remote.closeIdleCalls).toBe(0);

      sigterm();

      expect(local.closeIdleCalls).toBe(1);
      expect(remote.closeIdleCalls).toBe(1);
    });

    it('waits for the remote listener to drain before exiting', async () => {
      const { listeners, sigterm } = await boot(REMOTE_ONLY_ENV);
      const [local, remote] = listeners;

      sigterm();

      // The local listener drains first, as it did before this change. The exit
      // must NOT happen here: a request still in flight through the provider is
      // exactly what used to be cut off at this moment.
      local.pendingCloseCallbacks.forEach((cb) => cb());
      expect(exitSpy).not.toHaveBeenCalled();

      remote.pendingCloseCallbacks.forEach((cb) => cb());
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('exits once when the remote listener drains first', async () => {
      // Order must not matter, and the counter must not let the exit fire twice.
      const { listeners, sigterm } = await boot(REMOTE_ONLY_ENV);
      const [local, remote] = listeners;

      sigterm();
      remote.pendingCloseCallbacks.forEach((cb) => cb());
      expect(exitSpy).not.toHaveBeenCalled();

      local.pendingCloseCallbacks.forEach((cb) => cb());
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });
  });

  describe('--auth all (default) is unchanged', () => {
    it('opens one listener and exits when it drains', async () => {
      const { listeners, sigterm } = await boot({
        CM_BIND: '127.0.0.1',
        CM_PORT: String(MAIN_PORT),
        CM_AUTH_TOKEN_HASH: TOKEN_HASH,
        CM_AUTH_SCOPE: undefined,
        CM_REMOTE_INGRESS_PORT: undefined,
        CM_HTTPS_CERT: undefined,
        CM_HTTPS_KEY: undefined,
      });

      expect(listeners).toHaveLength(1);

      sigterm();
      expect(listeners[0].closeCalls).toBe(1);
      // Nothing waits on a listener that does not exist.
      expect(exitSpy).not.toHaveBeenCalled();

      listeners[0].pendingCloseCallbacks.forEach((cb) => cb());
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('opens one listener when remote-only is refused for a LAN bind', async () => {
      // The fail-closed path: no second door is opened, so shutdown has one
      // listener to close and the exit does not wait for a phantom.
      const { listeners, sigterm } = await boot({
        CM_BIND: '0.0.0.0',
        CM_PORT: String(MAIN_PORT),
        CM_AUTH_TOKEN_HASH: TOKEN_HASH,
        CM_AUTH_SCOPE: 'remote-only',
        CM_REMOTE_INGRESS_PORT: String(INGRESS_PORT),
        CM_HTTPS_CERT: undefined,
        CM_HTTPS_KEY: undefined,
      });

      expect(listeners).toHaveLength(1);
      expect(process.env.CM_AUTH_SCOPE).toBe('all');

      sigterm();
      listeners[0].pendingCloseCallbacks.forEach((cb) => cb());
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });
  });
});
