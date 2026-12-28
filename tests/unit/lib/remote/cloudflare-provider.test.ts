/**
 * Cloudflare Quick Tunnel Provider (Issue #1937, R2; design §6.4 and §9.2).
 *
 * ## What is pinned here, and why each one is structural rather than stylistic
 *
 * 1. **The argv only ever names loopback.** §9.2 asks for two assertions on the
 *    command line `start()` builds: the upstream is always `127.0.0.1`, and
 *    `--metrics` starts with `127.0.0.1:`. The second is the one that is easy to
 *    lose: `cloudflared tunnel --help` says the metrics default "binds to all
 *    interfaces" under a virtual environment, so an omitted flag is an open port
 *    on every interface — while CommandMate's own `CM_BIND` default is loopback.
 *    The rule is written as a function (`loopbackViolations`) and **fired at
 *    input that must fail**, because a checker that finds nothing and a checker
 *    that is broken produce the same green.
 *
 * 2. **`stop()` signals one pid and does nothing else.** It never spawns. That
 *    is asserted directly, so "shell out to something that acts on every tunnel
 *    on this machine" cannot arrive without this test going red — a second line
 *    of defence behind the text guard in
 *    `tests/unit/config/remote-destructive-command-guard.test.ts`. One test
 *    signals a **real** child process, so the default wiring to `process.kill`
 *    is proven rather than assumed.
 *
 * 3. **The first URL candidate is genuinely first.** Measured on 2026-08-29
 *    against cloudflared 2025.4.0 (`dev-reports/issue/1937/u3-quicktunnel-url.md`):
 *    the stderr banner appears about a second *before* the metrics server starts
 *    listening. A loop that consulted both every round would therefore take the
 *    banner every single time, and `/quicktunnel` — the route U-3 went and
 *    measured — would never run. The preference window is what prevents that,
 *    and the pair of tests at the bottom shows the window is load-bearing: same
 *    inputs, different window, different source wins.
 *
 * 4. **fd 2 is a file, and both of its readers still work.** Issue #2146: a
 *    pipe on fd 2 dies with the parent and takes cloudflared with it. The
 *    stderr fixtures below are therefore written to the **real log file** the
 *    Provider opens, not into a `PassThrough`, so the second URL candidate and
 *    the failure diagnostic are exercised through the code that actually reads
 *    them back. Whether the child survives the parent is a different question
 *    and needs real processes: `cloudflare-child-survival.test.ts`.
 *
 * Every fixture in this file is copied from that live capture. The stderr
 * fixture keeps the two unrelated `https://…cloudflare.com` URLs cloudflared
 * really prints, so the banner parser is tested against the distractors it will
 * actually meet rather than against a tidied-up version of them.
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { spawn as realSpawn } from 'child_process';
import type {
  SpawnOptions,
  SpawnSyncOptionsWithStringEncoding,
  SpawnSyncReturns,
} from 'child_process';
import {
  appendFileSync,
  fstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  buildQuickTunnelArgs,
  CLOUDFLARED_LOG_NAME,
  CLOUDFLARED_PIDFILE_NAME,
  cloudflareProvider,
  createCloudflareProvider,
  DEFAULT_QUICK_TUNNEL_TIMING,
  DETECT_TIMEOUT_MS,
  findFreeLoopbackPort,
  isQuickTunnelHostname,
  LOOPBACK_HOST,
  parseBannerUrl,
  parseQuickTunnelHostname,
  type CloudflareProviderDeps,
  type QuickTunnelProcess,
} from '@/lib/remote/cloudflare';
import type { RemoteHandle } from '@/lib/remote/types';
import { afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import * as cloudflareModule from '@/lib/remote/cloudflare';

// ---------------------------------------------------------------------------
// Fixtures captured from the live U-3 run (cloudflared 2025.4.0, 2026-08-29)
// ---------------------------------------------------------------------------

/** The hostname that run actually handed out. */
const MEASURED_HOSTNAME = 'villas-activists-hey-barbie.trycloudflare.com';

/** The `/quicktunnel` body, verbatim. Note: no scheme, and served as text/plain. */
const MEASURED_QUICKTUNNEL_BODY = `{"hostname":"${MEASURED_HOSTNAME}"}`;

/**
 * cloudflared's stderr, verbatim except for the trailing box rules being
 * shortened. Three lines here are distractors the parser must not take:
 * the Terms-of-Use URL, the developer-docs URL, and the `Requesting new quick
 * Tunnel on trycloudflare.com...` line, which names the domain with no scheme.
 */
const MEASURED_STDERR = [
  '2026-08-29T01:59:11Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee, are subject to the Cloudflare Online Services Terms of Use (https://www.cloudflare.com/website-terms/), and Cloudflare reserves the right to investigate your use of Tunnels for violations of such terms. If you intend to use Tunnels in production you should use a pre-created named tunnel by following: https://developers.cloudflare.com/cloudflare-one/connections/connect-apps',
  '2026-08-29T01:59:11Z INF Requesting new quick Tunnel on trycloudflare.com...',
  '2026-08-29T01:59:14Z INF +-----------------------------------------------------+',
  '2026-08-29T01:59:14Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
  `2026-08-29T01:59:14Z INF |  https://${MEASURED_HOSTNAME}                          |`,
  '2026-08-29T01:59:14Z INF +-----------------------------------------------------+',
  '2026-08-29T01:59:15Z INF Starting metrics server on 127.0.0.1:60758/metrics',
  '',
].join('\n');

/** Only the noise, with the banner line removed. The parser must find nothing. */
const MEASURED_STDERR_WITHOUT_BANNER = MEASURED_STDERR.split('\n')
  .filter((line) => !line.includes(`https://${MEASURED_HOSTNAME}`))
  .join('\n');

/** `cloudflared --version` on the measured machine. */
const MEASURED_VERSION_OUTPUT =
  'cloudflared version 2025.4.0 (built 2025-04-01T19:23:54Z)\n';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

function spawnSyncResult(
  overrides: Partial<SpawnSyncReturns<string>> = {},
): SpawnSyncReturns<string> {
  return { pid: 1, output: [], stdout: '', stderr: '', status: 0, signal: null, ...overrides };
}

interface FakeCloudflared {
  child: QuickTunnelProcess;
  killed: NodeJS.Signals[];
  /** How many times `start()` called `unref()` on this child. */
  unrefCount: () => number;
  emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
  writeStderr: (text: string) => void;
}

type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;

function fakeCloudflared(options: { pid?: number | undefined } = {}): FakeCloudflared {
  const exitListeners: ExitListener[] = [];
  const killed: NodeJS.Signals[] = [];
  let unrefs = 0;

  const child: QuickTunnelProcess = {
    pid: 'pid' in options ? options.pid : 4242,
    once(event: 'exit' | 'error', listener: ExitListener | ((error: Error) => void)) {
      // This fake never errors, so only the `exit` listeners are kept.
      if (event === 'exit') exitListeners.push(listener as ExitListener);
      return child;
    },
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      killed.push(signal);
      return true;
    },
    unref() {
      unrefs += 1;
      return child;
    },
  };

  return {
    child,
    killed,
    unrefCount: () => unrefs,
    emitExit: (code, signal = null) => {
      for (const listener of exitListeners) listener(code, signal);
    },
    // Appends to the log file the Provider opened, because that is where the
    // real cloudflared's fd 2 now points. Writing into a stream instead would
    // test a path the shipped code no longer has.
    writeStderr: (text) => {
      appendFileSync(TEST_LOG_PATH, text);
    },
  };
}

/**
 * A `spawn` double that emits `stderr` once the Provider has attached its
 * listener. Scheduled as a microtask from inside `spawn` so it always lands
 * after `start()`'s synchronous wiring, never before it.
 */
function spawnDouble(
  fake: FakeCloudflared,
  stderrText?: string,
): ReturnType<typeof vi.fn<(c: string, a: readonly string[], o: SpawnOptions) => QuickTunnelProcess>> {
  return vi.fn((_command: string, _args: readonly string[], _options: SpawnOptions) => {
    if (stderrText !== undefined) {
      queueMicrotask(() => fake.writeStderr(stderrText));
    }
    return fake.child;
  });
}

const FAST_TIMING = { urlWaitMs: 200, metricsPreferenceMs: 0, pollIntervalMs: 1 };

/**
 * A private state directory per test process.
 *
 * `start()` now writes a real file here, so the fixed `/tmp/commandmate-remote-test`
 * this used to name would be shared with every sibling git worktree running the
 * same suite on this machine. That is how one run poisons another's log.
 */
const TEST_STATE_DIR = mkdtempSync(join(tmpdir(), 'cm-remote-cf-'));
const TEST_LOG_PATH = join(TEST_STATE_DIR, CLOUDFLARED_LOG_NAME);

afterAll(() => {
  rmSync(TEST_STATE_DIR, { recursive: true, force: true });
});

/**
 * Never the shipped inspector: the made-up PIDs in this file would otherwise be
 * looked up among this machine's real processes. The first look finds our own
 * tunnel, and every later one finds it gone.
 */
function testDeps(overrides: Partial<CloudflareProviderDeps> = {}): Partial<CloudflareProviderDeps> {
  let looks = 0;
  return {
    inspectTunnel: () => {
      looks += 1;
      return looks === 1 ? 'ours' : 'gone';
    },
    // Short, because most fakes here never report an exit.
    exitWait: { limitMs: 20, pollMs: 1 },
    findFreePort: async () => 45678,
    fetchHostname: async () => null,
    resolveStateDir: () => TEST_STATE_DIR,
    timing: FAST_TIMING,
    ...overrides,
  };
}

const liveSignal = (): AbortSignal => new AbortController().signal;

// ---------------------------------------------------------------------------
// §9.2 — the loopback rule, written as a checker and proven to bite
// ---------------------------------------------------------------------------

/**
 * The §9.2 rule: no argument may name a non-loopback listener.
 *
 * `0.0.0.0` is every interface. `localhost` is banned too even though it usually
 * resolves to loopback: it can resolve to `::1` or, on a misconfigured host, to
 * something else entirely, and cloudflared's own default is literally
 * `localhost:0`. Naming the address numerically removes the resolver from the
 * security argument.
 */
function loopbackViolations(argv: readonly string[]): string[] {
  const violations: string[] = [];
  for (const arg of argv) {
    if (/0\.0\.0\.0/.test(arg)) violations.push(`0.0.0.0 in "${arg}"`);
    if (/localhost/i.test(arg)) violations.push(`localhost in "${arg}"`);
  }
  return violations;
}

describe('the loopback checker itself (positive control)', () => {
  // Without this, every green below is equally consistent with a checker that
  // matches nothing. The repo has misread "found 0" as "not there" before.
  it('rejects an upstream on every interface', () => {
    expect(loopbackViolations(['--url', 'http://0.0.0.0:3000'])).toHaveLength(1);
  });

  it('rejects a metrics listener named by hostname', () => {
    expect(loopbackViolations(['--metrics', 'localhost:20241'])).toHaveLength(1);
  });

  it('accepts the numeric loopback form', () => {
    expect(loopbackViolations(['--url', 'http://127.0.0.1:3000'])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

describe('buildQuickTunnelArgs (design §6.4)', () => {
  const args = buildQuickTunnelArgs({
    port: 3000,
    metricsPort: 60758,
    pidfile: '/home/u/.commandmate/cloudflared.pid',
  });

  it('builds exactly the command the design specifies', () => {
    expect(args).toEqual([
      'tunnel',
      '--url',
      'http://127.0.0.1:3000',
      '--no-autoupdate',
      '--metrics',
      '127.0.0.1:60758',
      '--pidfile',
      '/home/u/.commandmate/cloudflared.pid',
    ]);
  });

  it('names loopback for the upstream and for the metrics listener', () => {
    expect(args[args.indexOf('--url') + 1]).toBe(`http://${LOOPBACK_HOST}:3000`);
    expect(args[args.indexOf('--metrics') + 1]).toMatch(/^127\.0\.0\.1:/);
    expect(loopbackViolations(args)).toEqual([]);
  });

  it.each([1, 80, 3000, 3100, 8080, 65535])(
    'keeps the upstream on loopback for port %i',
    (port) => {
      const argv = buildQuickTunnelArgs({ port, metricsPort: 20241, pidfile: '/tmp/p.pid' });
      expect(argv).toContain(`http://127.0.0.1:${port}`);
      expect(loopbackViolations(argv)).toEqual([]);
    },
  );

  it('carries --no-autoupdate, so the binary cannot replace itself mid-session', () => {
    expect(args).toContain('--no-autoupdate');
  });

  it('creates an anonymous Quick Tunnel, never an account-bound one', () => {
    // A `--token` here would attach the session to the user's Cloudflare
    // account, which is a different product with different teardown semantics.
    expect(args).not.toContain('--token');
    expect(args).not.toContain('--hostname');
    expect(args[0]).toBe('tunnel');
  });
});

// ---------------------------------------------------------------------------
// detect()
// ---------------------------------------------------------------------------

describe('detect() (design §6.2)', () => {
  it('probes with array args and no shell (MF-SEC-1)', async () => {
    const spawnSync = vi.fn(
      (
        _command: string,
        _args: readonly string[],
        _options: SpawnSyncOptionsWithStringEncoding,
      ) => spawnSyncResult({ stdout: MEASURED_VERSION_OUTPUT }),
    );

    await createCloudflareProvider(testDeps({ spawnSync })).detect();

    const [command, args, options] = spawnSync.mock.calls[0];
    expect(command).toBe('cloudflared');
    expect(args).toEqual(['--version']);
    // The whole point of the array form: nothing here is ever parsed by a shell,
    // so there is no argument that could become a second command.
    expect(options).not.toHaveProperty('shell');
    expect(options.timeout).toBe(DETECT_TIMEOUT_MS);
    expect(DETECT_TIMEOUT_MS).toBe(5000);
  });

  it('reads the version out of the real --version output', async () => {
    const spawnSync = vi.fn(() => spawnSyncResult({ stdout: MEASURED_VERSION_OUTPUT }));
    await expect(createCloudflareProvider(testDeps({ spawnSync })).detect()).resolves.toEqual({
      available: true,
      version: '2025.4.0',
      ready: true,
    });
  });

  it('treats a Quick Tunnel as ready the moment the binary exists', async () => {
    // No account, no login, no prior configuration — so unlike Tailscale there
    // is no second question to ask. `ready` tracks `available` exactly.
    const spawnSync = vi.fn(() => spawnSyncResult({ stdout: 'cloudflared version 2099.1.2' }));
    const detection = await createCloudflareProvider(testDeps({ spawnSync })).detect();
    expect(detection.ready).toBe(detection.available);
    expect(detection.ready).toBe(true);
  });

  it('reports a missing binary as unavailable, with a reason a user can act on', async () => {
    const error: NodeJS.ErrnoException = Object.assign(new Error('spawnSync ENOENT'), {
      code: 'ENOENT',
    });
    const spawnSync = vi.fn(() => spawnSyncResult({ error }));
    await expect(createCloudflareProvider(testDeps({ spawnSync })).detect()).resolves.toEqual({
      available: false,
      ready: false,
      reason: 'cloudflared is not installed',
    });
  });

  it('reports a probe that timed out as unavailable rather than throwing', async () => {
    const error: NodeJS.ErrnoException = Object.assign(new Error('spawnSync ETIMEDOUT'), {
      code: 'ETIMEDOUT',
    });
    const spawnSync = vi.fn(() => spawnSyncResult({ error }));
    const detection = await createCloudflareProvider(testDeps({ spawnSync })).detect();
    expect(detection).toMatchObject({ available: false, ready: false });
    expect(detection.reason).toContain('ETIMEDOUT');
  });

  it('reports a non-zero exit as unavailable', async () => {
    const spawnSync = vi.fn(() => spawnSyncResult({ status: 127 }));
    const detection = await createCloudflareProvider(testDeps({ spawnSync })).detect();
    expect(detection).toMatchObject({ available: false, ready: false });
    expect(detection.reason).toContain('127');
  });

  it('survives a spawnSync that throws outright', async () => {
    const spawnSync = vi.fn(() => {
      throw new Error('EPERM');
    });
    const detection = await createCloudflareProvider(
      testDeps({ spawnSync: spawnSync as unknown as CloudflareProviderDeps['spawnSync'] }),
    ).detect();
    // detect() "must have no side effects" per §6.1; blowing up the caller's
    // probe loop is the side effect the registry then has to defend against.
    expect(detection).toMatchObject({ available: false, ready: false });
  });

  it('still answers when the version string is unreadable', async () => {
    const spawnSync = vi.fn(() => spawnSyncResult({ stdout: 'cloudflared (dev build)' }));
    await expect(createCloudflareProvider(testDeps({ spawnSync })).detect()).resolves.toEqual({
      available: true,
      ready: true,
    });
  });

  it('answers from the real binary without throwing, whatever this machine has', async () => {
    // Machine-independent by construction: this asserts the invariant, not the
    // laptop. It is here so the default wiring (real `spawnSync`, real PATH
    // lookup) is exercised at least once rather than only ever mocked.
    const detection = await cloudflareProvider.detect();
    expect(typeof detection.available).toBe('boolean');
    expect(detection.ready).toBe(detection.available);
    if (detection.available) expect(detection.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

// ---------------------------------------------------------------------------
// URL parsing — measured shapes
// ---------------------------------------------------------------------------

describe('parseQuickTunnelHostname (U-3: the first candidate)', () => {
  it('reads the hostname out of the measured /quicktunnel body', () => {
    expect(parseQuickTunnelHostname(MEASURED_QUICKTUNNEL_BODY)).toBe(MEASURED_HOSTNAME);
  });

  it('returns a bare hostname, because the response carries no scheme', () => {
    // The measured body is `{"hostname":"…"}` with no `https://`. Anything that
    // assumed a scheme was included would build `https://https://…`.
    const hostname = parseQuickTunnelHostname(MEASURED_QUICKTUNNEL_BODY);
    expect(hostname).not.toMatch(/^https?:/);
  });

  it.each([
    ['not JSON at all', 'OK'],
    ['the /healthcheck body', 'OK'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a body with no hostname key', '{"status":200,"readyConnections":1}'],
    ['a non-string hostname', '{"hostname":42}'],
    ['an empty hostname', '{"hostname":""}'],
  ])('returns null for %s', (_label, body) => {
    expect(parseQuickTunnelHostname(body)).toBeNull();
  });

  it.each([
    ['a host under someone else’s domain', 'evil.example.com'],
    ['a suffix that only looks right', 'abc.trycloudflare.com.evil.example'],
    ['a subdomain shell game', 'trycloudflare.com.evil.example'],
  ])('refuses %s', (_label, hostname) => {
    // This string becomes the URL inside a QR code a phone is asked to open, so
    // "whatever the metrics port said" is not good enough. A value that is not a
    // Quick Tunnel hostname is treated as no answer, not as a destination.
    expect(parseQuickTunnelHostname(JSON.stringify({ hostname }))).toBeNull();
    expect(isQuickTunnelHostname(hostname)).toBe(false);
  });

  it('accepts the measured hostname shape', () => {
    expect(isQuickTunnelHostname(MEASURED_HOSTNAME)).toBe(true);
  });
});

describe('parseBannerUrl (U-3: the second candidate)', () => {
  it('finds the URL in the real stderr', () => {
    expect(parseBannerUrl(MEASURED_STDERR)).toBe(`https://${MEASURED_HOSTNAME}`);
  });

  it('does not depend on the banner wording', () => {
    // Measured: the URL is on its own line, inside a box-drawn frame, *not* on
    // the "Visit it at" line. A parser anchored to the sentence would already be
    // broken against this output — and the sentence is the part Cloudflare is
    // free to reword, while the hostname suffix is the service's identity.
    const reworded = MEASURED_STDERR.replace(
      'Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):',
      'Tunnel ready. Open:',
    );
    expect(parseBannerUrl(reworded)).toBe(`https://${MEASURED_HOSTNAME}`);
  });

  it('ignores the other cloudflare.com URLs in the same output (negative control)', () => {
    // The real stderr contains the Terms-of-Use URL, the developer-docs URL and
    // a `…on trycloudflare.com...` line with no scheme. None is the tunnel.
    expect(MEASURED_STDERR_WITHOUT_BANNER).toContain('https://www.cloudflare.com/website-terms/');
    expect(MEASURED_STDERR_WITHOUT_BANNER).toContain('https://developers.cloudflare.com/');
    expect(MEASURED_STDERR_WITHOUT_BANNER).toContain('on trycloudflare.com...');
    expect(parseBannerUrl(MEASURED_STDERR_WITHOUT_BANNER)).toBeNull();
  });

  it('returns null for empty output', () => {
    expect(parseBannerUrl('')).toBeNull();
  });

  it('prefers the most recent banner when a reconnect printed a second one', () => {
    const stderr = [
      'INF |  https://first-tunnel-name-here.trycloudflare.com  |',
      'INF Retrying connection',
      'INF |  https://second-tunnel-name-here.trycloudflare.com  |',
    ].join('\n');
    expect(parseBannerUrl(stderr)).toBe('https://second-tunnel-name-here.trycloudflare.com');
  });
});

// ---------------------------------------------------------------------------
// start()
// ---------------------------------------------------------------------------

describe('start() (design §6.4, §9.2)', () => {
  it('spawns cloudflared with a loopback-only argv', async () => {
    const fake = fakeCloudflared();
    const spawn = spawnDouble(fake);
    const provider = createCloudflareProvider(
      testDeps({ spawn, fetchHostname: async () => MEASURED_HOSTNAME }),
    );

    await provider.start({ port: 3000, signal: liveSignal() });

    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe('cloudflared');

    // §9.2, both rows, asserted on the argv that actually reached spawn.
    expect(args[args.indexOf('--url') + 1]).toBe('http://127.0.0.1:3000');
    expect(args[args.indexOf('--metrics') + 1]).toBe('127.0.0.1:45678');
    expect(args[args.indexOf('--metrics') + 1].startsWith('127.0.0.1:')).toBe(true);
    expect(loopbackViolations(args)).toEqual([]);

    expect(args[args.indexOf('--pidfile') + 1]).toBe(
      join(TEST_STATE_DIR, CLOUDFLARED_PIDFILE_NAME),
    );

    // Issue #2146. fd 2 is a descriptor on a file, never a pipe: a pipe's read
    // end belongs to `commandmate remote`, which exits as soon as it has the
    // URL, and cloudflared then dies of SIGPIPE on its next log line. What the
    // shape does to a real process is measured in
    // `cloudflare-child-survival.test.ts`; what is pinned here is that this is
    // the shape.
    const stdio = options.stdio as unknown[];
    expect(stdio.slice(0, 2)).toEqual(['ignore', 'ignore']);
    expect(typeof stdio[2]).toBe('number');
    expect(stdio[2]).not.toBe('pipe');
    expect(options.detached).toBe(true);
    expect(fake.unrefCount()).toBe(1);
  });

  it('points fd 2 at the log file beside the pidfile, freshly truncated', async () => {
    // Truncated rather than appended: `parseBannerUrl` takes the LAST URL in the
    // buffer, so a previous session's banner would otherwise be readable as this
    // session's URL — a QR code for a tunnel that no longer exists.
    writeFileSync(TEST_LOG_PATH, `stale https://from-a-dead-session.trycloudflare.com\n`);

    const fake = fakeCloudflared();
    let stderrWasARegularFile = false;
    const spawn = vi.fn((_c: string, _a: readonly string[], options: SpawnOptions) => {
      // Checked inside `spawn`: the Provider closes its own copy of the
      // descriptor as soon as this returns.
      const slot = (options.stdio as unknown[])[2];
      if (typeof slot === 'number') stderrWasARegularFile = fstatSync(slot).isFile();
      return fake.child;
    });

    const provider = createCloudflareProvider(
      testDeps({ spawn, fetchHostname: async () => MEASURED_HOSTNAME }),
    );
    const handle = await provider.start({ port: 3000, signal: liveSignal() });

    expect(stderrWasARegularFile).toBe(true);
    expect(handle.url).toBe(`https://${MEASURED_HOSTNAME}`);
    expect(readFileSync(TEST_LOG_PATH, 'utf-8')).toBe('');
  });

  it('still starts when the log file cannot be opened at all', async () => {
    // A state directory that cannot be created (its parent is a file, so
    // mkdir fails with ENOTDIR). A missing diagnostic must not cost the user a
    // working tunnel — fd 2 falls back to 'ignore' and `/quicktunnel`, the
    // FIRST URL candidate, is untouched.
    const blocker = join(TEST_STATE_DIR, 'not-a-directory');
    writeFileSync(blocker, 'this is a file');

    const fake = fakeCloudflared();
    const spawn = spawnDouble(fake);
    const provider = createCloudflareProvider(
      testDeps({
        spawn,
        resolveStateDir: () => join(blocker, 'state'),
        fetchHostname: async () => MEASURED_HOSTNAME,
      }),
    );

    const handle = await provider.start({ port: 3000, signal: liveSignal() });

    expect(handle.url).toBe(`https://${MEASURED_HOSTNAME}`);
    expect((spawn.mock.calls[0][2].stdio as unknown[])[2]).toBe('ignore');
    // Still never a pipe. 'ignore' loses the banner and the diagnostic; a pipe
    // would lose the tunnel.
    expect((spawn.mock.calls[0][2].stdio as unknown[])[2]).not.toBe('pipe');
  });

  it('returns a handle with owned.pid and preexisting null', async () => {
    const fake = fakeCloudflared({ pid: 50850 });
    const provider = createCloudflareProvider(
      testDeps({ spawn: spawnDouble(fake), fetchHostname: async () => MEASURED_HOSTNAME }),
    );

    const handle = await provider.start({ port: 3000, signal: liveSignal() });

    expect(handle).toEqual({
      provider: 'cloudflare-quick',
      url: `https://${MEASURED_HOSTNAME}`,
      owned: { pid: 50850, revert: null },
      // A Quick Tunnel writes no persistent Provider configuration, so there is
      // nothing for §6.3-2 to protect. `null` is the measured truth, not a
      // placeholder — and it is why the two Providers answer this differently
      // instead of sharing a default.
      preexisting: null,
    });
  });

  it('builds the https URL itself, since /quicktunnel gives a bare hostname', async () => {
    const fake = fakeCloudflared();
    const provider = createCloudflareProvider(
      testDeps({
        spawn: spawnDouble(fake),
        fetchHostname: async (metricsPort) => {
          expect(metricsPort).toBe(45678);
          return MEASURED_HOSTNAME;
        },
      }),
    );

    const handle = await provider.start({ port: 3000, signal: liveSignal() });
    expect(handle.url).toBe(`https://${MEASURED_HOSTNAME}`);
  });

  it.each([0, -1, 70000, 1.5, Number.NaN])(
    'refuses port %s before anything is spawned',
    async (port) => {
      const spawn = spawnDouble(fakeCloudflared());
      const provider = createCloudflareProvider(testDeps({ spawn }));
      await expect(provider.start({ port, signal: liveSignal() })).rejects.toThrow(
        /upstream port/,
      );
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('refuses to start on an already-aborted signal', async () => {
    const spawn = spawnDouble(fakeCloudflared());
    const controller = new AbortController();
    controller.abort();
    const provider = createCloudflareProvider(testDeps({ spawn }));

    await expect(provider.start({ port: 3000, signal: controller.signal })).rejects.toThrow(
      /aborted/,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it('kills the child and throws when no URL ever appears', async () => {
    // Otherwise a public tunnel could be running with nobody holding a handle
    // that could stop it — `start()` threw, so the caller has nothing to pass
    // to `stop()`.
    const fake = fakeCloudflared();
    const provider = createCloudflareProvider(
      testDeps({
        spawn: spawnDouble(fake),
        timing: { urlWaitMs: 20, metricsPreferenceMs: 0, pollIntervalMs: 1 },
      }),
    );

    await expect(provider.start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /no public URL after 20ms/,
    );
    expect(fake.killed).toEqual(['SIGTERM']);
  });

  it('gives up when cloudflared exits, and says what it printed', async () => {
    const fake = fakeCloudflared();
    const spawn = vi.fn((_c: string, _a: readonly string[], _o: SpawnOptions) => {
      queueMicrotask(() => {
        fake.writeStderr('2026-08-29T01:59:11Z ERR failed to request quick Tunnel\n');
        queueMicrotask(() => fake.emitExit(1));
      });
      return fake.child;
    });
    const provider = createCloudflareProvider(
      testDeps({ spawn, timing: { urlWaitMs: 2000, metricsPreferenceMs: 0, pollIntervalMs: 1 } }),
    );

    await expect(provider.start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /exit code 1 before a public URL appeared/,
    );
  });

  it('quotes what cloudflared printed, read back out of the log file', async () => {
    // `stderrTail()` is the other consumer of fd 2, and the one a user actually
    // sees. Issue #2146 moved fd 2 from a pipe to a file; this asserts the
    // diagnostic survived the move rather than quietly becoming an empty tail.
    const fake = fakeCloudflared();
    const spawn = vi.fn((_c: string, _a: readonly string[], _o: SpawnOptions) => {
      queueMicrotask(() => {
        fake.writeStderr(
          '2026-08-29T01:59:11Z ERR failed to request quick Tunnel: 503 Service Unavailable\n',
        );
        queueMicrotask(() => fake.emitExit(1));
      });
      return fake.child;
    });
    const provider = createCloudflareProvider(
      testDeps({ spawn, timing: { urlWaitMs: 2000, metricsPreferenceMs: 0, pollIntervalMs: 1 } }),
    );

    const error = await provider
      .start({ port: 3000, signal: liveSignal() })
      .then(() => null)
      .catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain('last output:');
    expect(error?.message).toContain('failed to request quick Tunnel: 503 Service Unavailable');
  });

  it('says so plainly when the URL never came, and still quotes the log', async () => {
    const fake = fakeCloudflared();
    const provider = createCloudflareProvider(
      testDeps({
        spawn: spawnDouble(fake, MEASURED_STDERR_WITHOUT_BANNER),
        timing: { urlWaitMs: 60, metricsPreferenceMs: 0, pollIntervalMs: 1 },
      }),
    );

    const error = await provider
      .start({ port: 3000, signal: liveSignal() })
      .then(() => null)
      .catch((caught: unknown) => caught as Error);

    expect(error?.message).toContain('no public URL after 60ms');
    // `stderrTail()` keeps the last five lines and caps the join at 400 chars,
    // so the assertion is on a line that is inside that budget rather than on
    // the very last one.
    expect(error?.message).toContain('last output:');
    expect(error?.message).toContain('Requesting new quick Tunnel on trycloudflare.com');
  });

  describe('a URL is never returned for a process that has already exited', () => {
    // Paired on purpose. Both cases put the *same* readable banner in stderr;
    // they differ only in whether the child has died by the time the poll looks.
    // The resolving case proves the rejecting case is not just failing to find
    // the banner — without it, "rejects" would be equally consistent with a
    // parser that never matched anything.
    const withBanner = (fake: FakeCloudflared, alsoExit: boolean) =>
      testDeps({
        spawn: vi.fn((_c: string, _a: readonly string[], _o: SpawnOptions) => fake.child),
        fetchHostname: async () => {
          fake.writeStderr(MEASURED_STDERR);
          if (alsoExit) fake.emitExit(null, 'SIGKILL');
          // Let the stream deliver, so the banner really is in the buffer by
          // the time the poll resumes.
          await new Promise<void>((resolve) => setImmediate(resolve));
          return null;
        },
        timing: { urlWaitMs: 2000, metricsPreferenceMs: 0, pollIntervalMs: 1 },
      });

    it('returns the banner URL while the child is alive', async () => {
      const fake = fakeCloudflared();
      const provider = createCloudflareProvider(withBanner(fake, false));
      const handle = await provider.start({ port: 3000, signal: liveSignal() });
      expect(handle.url).toBe(`https://${MEASURED_HOSTNAME}`);
    });

    it('rejects instead once that same child has exited', async () => {
      // The URL names a tunnel nobody is serving. Reporting success here would
      // hand the user a QR code for a dead endpoint.
      const fake = fakeCloudflared();
      const provider = createCloudflareProvider(withBanner(fake, true));
      await expect(provider.start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
        /killed by SIGKILL/,
      );
    });
  });

  it('refuses a child that never got a pid', async () => {
    const fake = fakeCloudflared({ pid: undefined });
    const provider = createCloudflareProvider(
      testDeps({ spawn: spawnDouble(fake), fetchHostname: async () => MEASURED_HOSTNAME }),
    );

    // Without a pid there is nothing for `stop()` to signal, and `stop()` is the
    // only teardown this Provider has.
    await expect(provider.start({ port: 3000, signal: liveSignal() })).rejects.toThrow(/no pid/);
    expect(fake.killed).toEqual(['SIGTERM']);
  });
});

// ---------------------------------------------------------------------------
// The candidate order — the point of U-3
// ---------------------------------------------------------------------------

describe('URL candidates: /quicktunnel first, stderr second (U-3)', () => {
  it('takes /quicktunnel even when a banner is already sitting in stderr', async () => {
    const fake = fakeCloudflared();
    const provider = createCloudflareProvider(
      testDeps({
        spawn: spawnDouble(fake, MEASURED_STDERR),
        // A different hostname, so which source won is unambiguous.
        fetchHostname: async () => 'from-the-metrics-api.trycloudflare.com',
      }),
    );

    const handle = await provider.start({ port: 3000, signal: liveSignal() });
    expect(handle.url).toBe('https://from-the-metrics-api.trycloudflare.com');
  });

  it('falls back to the stderr banner when /quicktunnel never answers', async () => {
    // The documented second candidate. This is the path a future cloudflared
    // that drops the route would take.
    const fake = fakeCloudflared();
    const fetchHostname = vi.fn(async () => null);
    const provider = createCloudflareProvider(
      testDeps({ spawn: spawnDouble(fake, MEASURED_STDERR), fetchHostname }),
    );

    const handle = await provider.start({ port: 3000, signal: liveSignal() });

    expect(handle.url).toBe(`https://${MEASURED_HOSTNAME}`);
    // The first candidate really was tried, not skipped.
    expect(fetchHostname).toHaveBeenCalled();
    expect(fetchHostname).toHaveBeenCalledWith(45678);
  });

  it('falls back only for a URL, never for a bad one', async () => {
    const fake = fakeCloudflared();
    const provider = createCloudflareProvider(
      testDeps({
        spawn: spawnDouble(fake, MEASURED_STDERR_WITHOUT_BANNER),
        timing: { urlWaitMs: 20, metricsPreferenceMs: 0, pollIntervalMs: 1 },
      }),
    );

    // The distractor URLs are in stderr the whole time and none of them is
    // accepted, so this times out rather than returning cloudflare.com.
    await expect(provider.start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /no public URL/,
    );
  });

  describe('the preference window is what keeps the first candidate first', () => {
    // Measured: the banner appears ~1s BEFORE the metrics server starts
    // listening. So without a window, the banner wins every race and
    // `/quicktunnel` is dead code. These two cases differ only in the window.
    const slowMetrics = (): (() => Promise<string | null>) => {
      let calls = 0;
      return async () => {
        calls += 1;
        return calls >= 3 ? 'from-the-metrics-api.trycloudflare.com' : null;
      };
    };

    it('waits for the metrics answer while the window is open', async () => {
      const fake = fakeCloudflared();
      const provider = createCloudflareProvider(
        testDeps({
          spawn: spawnDouble(fake, MEASURED_STDERR),
          fetchHostname: slowMetrics(),
          timing: { urlWaitMs: 2000, metricsPreferenceMs: 10_000, pollIntervalMs: 1 },
        }),
      );

      const handle = await provider.start({ port: 3000, signal: liveSignal() });
      expect(handle.url).toBe('https://from-the-metrics-api.trycloudflare.com');
    });

    it('would have taken the banner instead with the window closed', async () => {
      const fake = fakeCloudflared();
      const provider = createCloudflareProvider(
        testDeps({
          spawn: spawnDouble(fake, MEASURED_STDERR),
          fetchHostname: slowMetrics(),
          timing: { urlWaitMs: 2000, metricsPreferenceMs: 0, pollIntervalMs: 1 },
        }),
      );

      const handle = await provider.start({ port: 3000, signal: liveSignal() });
      expect(handle.url).toBe(`https://${MEASURED_HOSTNAME}`);
    });

    it('ships a window long enough to cover the measured gap', () => {
      // The banner led the metrics server by about a second in the live run.
      expect(DEFAULT_QUICK_TUNNEL_TIMING.metricsPreferenceMs).toBeGreaterThanOrEqual(2000);
      expect(DEFAULT_QUICK_TUNNEL_TIMING.metricsPreferenceMs).toBeLessThan(
        DEFAULT_QUICK_TUNNEL_TIMING.urlWaitMs,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// stop()
// ---------------------------------------------------------------------------

describe('stop() (design §6.3, §6.4)', () => {
  const ownedHandle = (pid: number | null): RemoteHandle => ({
    provider: 'cloudflare-quick',
    url: `https://${MEASURED_HOSTNAME}`,
    owned: { pid, revert: null },
    preexisting: null,
  });

  it('sends exactly one SIGTERM, to exactly the owned pid', async () => {
    const kill = vi.fn();
    const provider = createCloudflareProvider(testDeps({ kill }));

    const outcome = await provider.stop(ownedHandle(50850));

    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(50850, 'SIGTERM');
    expect(outcome).toEqual({ reverted: true, skipped: [], warnings: [] });
  });

  it('never spawns anything', async () => {
    // The structural half of the "no whole-account teardown" rule: a command
    // that acts on every tunnel this machine knows about would have to be
    // spawned, and `stop()` spawns nothing at all. The measured machine had a
    // named tunnel of the user's own running for nine days at the time — that is
    // exactly what such a command would have taken down.
    const spawn = spawnDouble(fakeCloudflared());
    const spawnSync = vi.fn(() => spawnSyncResult());
    const provider = createCloudflareProvider(testDeps({ spawn, spawnSync, kill: vi.fn() }));

    await provider.stop(ownedHandle(50850));

    expect(spawn).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('does nothing at all when there is no owned pid', async () => {
    const kill = vi.fn();
    const provider = createCloudflareProvider(testDeps({ kill }));

    const outcome = await provider.stop(ownedHandle(null));

    expect(kill).not.toHaveBeenCalled();
    expect(outcome).toEqual({ reverted: true, skipped: [], warnings: [] });
  });

  it('treats an already-dead process as a clean stop', async () => {
    // The goal state is "that process is not running". It already is. Warning
    // about it would train people to ignore the warnings that matter.
    const kill = vi.fn(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    const provider = createCloudflareProvider(testDeps({ kill }));

    await expect(provider.stop(ownedHandle(50850))).resolves.toEqual({
      reverted: true,
      skipped: [],
      warnings: [],
    });
  });

  it('reports a signal it could not deliver instead of claiming success', async () => {
    const kill = vi.fn(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    const provider = createCloudflareProvider(testDeps({ kill }));

    const outcome = await provider.stop(ownedHandle(50850));

    expect(outcome.reverted).toBe(false);
    expect(outcome.warnings).toHaveLength(1);
    expect(outcome.warnings[0]).toContain('50850');
    expect(outcome.warnings[0]).toContain('EPERM');
  });

  it('routes through planStop, so a preexisting key is skipped and reported', async () => {
    // Unreachable for a handle this Provider built (`revert` is always null),
    // but the shared §6.3-2 rule still runs, so the two Providers cannot drift.
    const kill = vi.fn();
    const provider = createCloudflareProvider(testDeps({ kill }));

    const outcome = await provider.stop({
      provider: 'cloudflare-quick',
      url: `https://${MEASURED_HOSTNAME}`,
      owned: { pid: 50850, revert: { mine: 'undo', theirs: 'undo' } },
      preexisting: { keys: ['theirs'], raw: { theirs: 'the user set this up' } },
    });

    expect(outcome.skipped).toEqual(['theirs']);
    expect(outcome.warnings.some((w) => w.includes('theirs'))).toBe(false);
    expect(outcome.warnings.some((w) => w.includes('mine'))).toBe(true);
    // The pid is still signalled: the process is unambiguously ours.
    expect(kill).toHaveBeenCalledWith(50850, 'SIGTERM');
  });

  it('really does signal a real process, detached, in its own group', async () => {
    // Everything above goes through the `kill` seam. This one leaves `kill` at
    // its default and uses a live child, so "the default is wired to
    // process.kill" is measured rather than assumed. Only the look at the PID is
    // replaced, because this child is not started with our pidfile.
    //
    // Spawned `detached` because Issue #2146 made the real child detached, and
    // detaching moves a process into its own group. `stop()` signals a POSITIVE
    // pid, which is one process rather than a group, so teardown is unaffected —
    // but that is the sort of claim that should be measured, not reasoned about.
    const child = realSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    let exited = false;
    const exitSignal = new Promise<NodeJS.Signals | null>((resolve) => {
      child.once('exit', (_code, signal) => {
        exited = true;
        resolve(signal);
      });
    });
    await new Promise<void>((resolve) => child.once('spawn', resolve));
    expect(child.pid).toBeGreaterThan(0);

    const provider = createCloudflareProvider({
      inspectTunnel: () => (exited ? 'gone' : 'ours'),
    });
    const outcome = await provider.stop({
      provider: 'cloudflare-quick',
      url: `https://${MEASURED_HOSTNAME}`,
      owned: { pid: child.pid ?? -1, revert: null },
      preexisting: null,
    });

    expect(outcome).toEqual({ reverted: true, skipped: [], warnings: [] });
    await expect(exitSignal).resolves.toBe('SIGTERM');
  });
});

// ---------------------------------------------------------------------------
// The metrics port
// ---------------------------------------------------------------------------

describe('findFreeLoopbackPort', () => {
  it('returns a usable port and does not hold it', async () => {
    const port = await findFreeLoopbackPort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);

    // If the probe still held the port, this second call could not be handed
    // the same range and cloudflared would fail to bind its metrics listener.
    const second = await findFreeLoopbackPort();
    expect(Number.isInteger(second)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Closing what was opened, and only that
// ---------------------------------------------------------------------------

describe('Tunnel の手がかり・後始末・本人確かめ（Issue #5020）', () => {
  type Verdict = 'ours' | 'other' | 'gone' | 'unknown';

  /** Parts the Provider takes from Issue #5020 on; carried here until its type has them. */
  interface CloseDeps {
    inspectTunnel: (pid: number, pidfile: string) => Verdict;
    exitWait: ExitWait;
  }

  interface ExitWait {
    limitMs: number;
    pollMs: number;
    /** The limit for `stop()`, which may have to wait for open connections to drain. */
    stopLimitMs?: number;
  }

  const FAKE_PID = 45020;
  const OWN_PIDFILE = join(TEST_STATE_DIR, 'cloudflared.pid');
  const HOSTNAME = 'fake-words-for-tests.trycloudflare.com';
  const CAP_MS = 3_000;
  const NO_MARK = '印なし';

  const deps5020 = (
    overrides: Partial<CloudflareProviderDeps> & Partial<CloseDeps>,
  ): Partial<CloudflareProviderDeps> => ({
    ...testDeps({ timing: { urlWaitMs: 1_500, metricsPreferenceMs: 60_000, pollIntervalMs: 1 } }),
    ...overrides,
  });

  const turns = async (count: number): Promise<void> => {
    for (let turn = 0; turn < count; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  type Outcome<T> = { value: T } | { message: string; closed: unknown };

  /** What a call came to: its value, its error, or that it did not end. */
  async function settle<T>(run: Promise<T>): Promise<Outcome<T>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<{ message: string; closed: unknown }>((resolve) => {
      timer = setTimeout(() => resolve({ message: '終わらなかった', closed: NO_MARK }), CAP_MS);
    });
    const ended = run.then(
      (value) => ({ value }),
      (error: unknown) => ({
        message: error instanceof Error ? error.message : String(error),
        closed: (error as { closed?: unknown }).closed ?? NO_MARK,
      }),
    );
    try {
      return await Promise.race([ended, cap]);
    } finally {
      clearTimeout(timer);
    }
  }

  interface TunnelScene {
    /** What happened, in order, up to the moment `start()` answered. */
    events: string[];
    owned: Array<{ handle: RemoteHandle; queriesBefore: number }>;
    queries: () => number;
    run: (options?: { ownedThrows?: string }) => Promise<Outcome<RemoteHandle>>;
  }

  /** One `start()` over a child that ends on SIGTERM, or never. */
  function scene(options: {
    exits: boolean;
    abortAt?: 'free-port' | 'first-query';
    urlFromQuery?: number;
    urlWaitMs?: number;
    stopLimitMs?: number;
  }): TunnelScene {
    const exitWait: ExitWait = { limitMs: options.exits ? 1_000 : 40, pollMs: 1 };
    if (options.stopLimitMs !== undefined) exitWait.stopLimitMs = options.stopLimitMs;
    const controller = new AbortController();
    const events: string[] = [];
    const owned: TunnelScene['owned'] = [];
    let queries = 0;
    const emitter = new EventEmitter();
    const onSignal = (signal: string): void => {
      events.push(signal);
      if (!options.exits) return;
      setTimeout(() => {
        events.push('子の終わり');
        emitter.emit('exit', null, signal);
      }, 20);
    };
    const child = Object.assign(emitter, {
      pid: FAKE_PID,
      kill: (signal: string = 'SIGTERM'): boolean => {
        onSignal(signal);
        return true;
      },
      unref: (): void => undefined,
    }) as unknown as QuickTunnelProcess;

    const provider = createCloudflareProvider(
      deps5020({
        spawn: () => {
          events.push('起こす');
          return child;
        },
        kill: (_pid, signal) => onSignal(signal),
        findFreePort: async () => {
          if (options.abortAt === 'free-port') controller.abort();
          return 45678;
        },
        fetchHostname: async () => {
          queries += 1;
          if (options.abortAt === 'first-query' && queries === 1) controller.abort();
          return options.urlFromQuery !== undefined && queries >= options.urlFromQuery
            ? HOSTNAME
            : null;
        },
        timing: {
          urlWaitMs: options.urlWaitMs ?? 1_500,
          metricsPreferenceMs: 60_000,
          pollIntervalMs: 1,
        },
        inspectTunnel: () => 'ours',
        exitWait,
      }),
    );

    return {
      events,
      owned,
      queries: () => queries,
      run: async (runOptions = {}) => {
        const startOptions = {
          port: 39480,
          signal: controller.signal,
          onOwned: (handle: RemoteHandle): void => {
            owned.push({ handle, queriesBefore: queries });
            if (runOptions.ownedThrows !== undefined) throw new Error(runOptions.ownedThrows);
          },
        };
        const outcome = await settle(provider.start(startOptions));
        // Freeze the list here: what happens after the answer is too late to count.
        const atAnswer = [...events];
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
        events.splice(0, events.length, ...atAnswer);
        return outcome;
      },
    };
  }

  const ownedHandle = (pid: number, url: string): RemoteHandle => ({
    provider: 'cloudflare-quick',
    url,
    owned: { pid, revert: null },
    preexisting: null,
  });

  // --- start() ---------------------------------------------------------------

  it('番号を得たら、URL を問い合わせる前に、空の URL の手がかりを 1 回だけ渡す', async () => {
    const tunnel = scene({ exits: true, urlFromQuery: 3 });
    const outcome = await tunnel.run();
    expect({ outcome, owned: tunnel.owned }).toStrictEqual({
      outcome: { value: ownedHandle(FAKE_PID, `https://${HOSTNAME}`) },
      owned: [{ handle: ownedHandle(FAKE_PID, ''), queriesBefore: 0 }],
    });
  });

  it('URL を待つ間の中断は、SIGTERM を 1 回送り、子の終わりを見てから投げる', async () => {
    const tunnel = scene({ exits: true, abortAt: 'first-query', urlFromQuery: 50 });
    const outcome = await tunnel.run();
    expect({ outcome, events: tunnel.events }).toStrictEqual({
      outcome: {
        message: 'cloudflare-quick: aborted while waiting for the public URL',
        closed: true,
      },
      events: ['起こす', 'SIGTERM', '子の終わり'],
    });
  });

  it('URL が出ないまま時間が過ぎた時も、子の終わりを見てから、元の文で投げる', async () => {
    const tunnel = scene({ exits: true, urlWaitMs: 20 });
    const outcome = await tunnel.run();
    expect({ outcome, events: tunnel.events }).toStrictEqual({
      outcome: { message: 'cloudflare-quick: no public URL after 20ms', closed: true },
      events: ['起こす', 'SIGTERM', '子の終わり'],
    });
  });

  it('SIGTERM の後も子が終わらない時は、もう 1 回送らず、閉じていないと言って投げる', async () => {
    const tunnel = scene({ exits: false, abortAt: 'first-query', urlFromQuery: 50 });
    const outcome = await tunnel.run();
    expect({ outcome, events: tunnel.events }).toStrictEqual({
      outcome: {
        message: 'cloudflare-quick: aborted while waiting for the public URL',
        closed: false,
      },
      events: ['起こす', 'SIGTERM'],
    });
  });

  it('空き口を探す間に中断された時は、起こさず、ふつうの誤りで投げる', async () => {
    const tunnel = scene({ exits: true, abortAt: 'free-port', urlFromQuery: 1 });
    const outcome = await tunnel.run();
    expect({
      threw: 'message' in outcome,
      closed: 'closed' in outcome ? outcome.closed : NO_MARK,
      events: tunnel.events,
      owned: tunnel.owned.length,
    }).toStrictEqual({ threw: true, closed: NO_MARK, events: [], owned: 0 });
  });

  for (const row of [
    { exits: true, label: '子を閉じてから', events: ['起こす', 'SIGTERM', '子の終わり'] },
    { exits: false, label: '子が終わらなければ閉じていないと言って', events: ['起こす', 'SIGTERM'] },
  ]) {
    it(`手がかりを受ける側が投げた時は、URL を問い合わせず、${row.label}、その文で投げる`, async () => {
      const tunnel = scene({ exits: row.exits, urlFromQuery: 1 });
      const outcome = await tunnel.run({ ownedThrows: 'fake record failure' });
      expect({ outcome, events: tunnel.events, queries: tunnel.queries() }).toStrictEqual({
        outcome: { message: 'fake record failure', closed: row.exits },
        events: row.events,
        queries: 0,
      });
    });
  }

  // --- the child's `error` event ---------------------------------------------

  /** A child that reports an error a moment after it was spawned. */
  function erringChild(pid: number | undefined): { child: QuickTunnelProcess; heard: string[] } {
    const heard: string[] = [];
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      pid,
      kill: (): boolean => true,
      unref: (): void => undefined,
    }) as unknown as QuickTunnelProcess;
    setImmediate(() => {
      // Without a listener `emit` throws, which is the uncaught exception of a real child.
      if (emitter.listenerCount('error') === 0) {
        heard.push('聞き手なし');
        return;
      }
      emitter.emit('error', Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' }));
      heard.push('聞いた');
    });
    return { child, heard };
  }

  it('起こせなかった子が後から error を出しても、今の文で投げ、捕まらない例外にならない', async () => {
    let erring: ReturnType<typeof erringChild> | undefined;
    const provider = createCloudflareProvider(
      deps5020({
        spawn: () => {
          erring = erringChild(undefined);
          return erring.child;
        },
      }),
    );
    const outcome = await settle(provider.start({ port: 39480, signal: liveSignal() }));
    await turns(3);
    expect({ outcome, heard: erring?.heard }).toStrictEqual({
      outcome: {
        message: 'cloudflare-quick: cloudflared could not be started (no pid)',
        closed: NO_MARK,
      },
      heard: ['聞いた'],
    });
  });

  it('起こせた子が公開の後に error を出しても、捕まらない例外にならない', async () => {
    let erring: ReturnType<typeof erringChild> | undefined;
    const provider = createCloudflareProvider(
      deps5020({
        spawn: () => {
          erring = erringChild(FAKE_PID);
          return erring.child;
        },
        fetchHostname: async () => HOSTNAME,
      }),
    );
    const outcome = await settle(provider.start({ port: 39480, signal: liveSignal() }));
    await turns(3);
    expect({ outcome, heard: erring?.heard }).toStrictEqual({
      outcome: { value: ownedHandle(FAKE_PID, `https://${HOSTNAME}`) },
      heard: ['聞いた'],
    });
  });

  // --- stop() ------------------------------------------------------------------

  /** Run `stop()` with a scripted inspector; its last answer repeats. */
  async function stopWith(
    verdicts: readonly Verdict[],
    kill: () => void = () => undefined,
  ): Promise<Record<string, unknown>> {
    const signals: Array<[number, string]> = [];
    const inspected: Array<[number, string]> = [];
    const provider = createCloudflareProvider(
      deps5020({
        kill: (pid, signal) => {
          signals.push([pid, signal]);
          kill();
        },
        inspectTunnel: (pid, pidfile) => {
          inspected.push([pid, pidfile]);
          return verdicts[Math.min(inspected.length, verdicts.length) - 1];
        },
        exitWait: { limitMs: 40, pollMs: 1 },
      }),
    );
    const outcome = await settle(provider.stop(ownedHandle(FAKE_PID, `https://${HOSTNAME}`)));
    return {
      signals,
      reverted: 'value' in outcome ? outcome.value.reverted : outcome.message,
      warnings: 'value' in outcome ? outcome.value.warnings.length : outcome.message,
      warnedPid:
        'value' in outcome && outcome.value.warnings.some((line) => line.includes(String(FAKE_PID))),
      inspections: inspected.length,
      asked: inspected[0] ?? '見ていない',
    };
  }

  const ASKED = [FAKE_PID, OWN_PIDFILE];

  for (const [verdict, label] of [
    ['other', '別のプロセス'],
    ['gone', 'もう居ない番号'],
  ] as const) {
    it(`stop: ${label}には信号を送らず、済みとして何も言わない`, async () => {
      expect(await stopWith([verdict])).toStrictEqual({
        signals: [],
        reverted: true,
        warnings: 0,
        warnedPid: false,
        inspections: 1,
        asked: ASKED,
      });
    });
  }

  it('stop: 見分けられない番号には信号を送らず、番号を入れた警告 1 つで済みにしない', async () => {
    const { inspections: _inspections, ...seen } = await stopWith(['unknown']);
    expect(seen).toStrictEqual({
      signals: [],
      reverted: false,
      warnings: 1,
      warnedPid: true,
      asked: ASKED,
    });
  });

  it('stop: 自分の子には SIGTERM を 1 回送り、居なくなるまで待つ', async () => {
    expect(await stopWith(['ours', 'ours', 'unknown', 'gone'])).toStrictEqual({
      signals: [[FAKE_PID, 'SIGTERM']],
      reverted: true,
      warnings: 0,
      warnedPid: false,
      inspections: 4,
      asked: ASKED,
    });
  });

  for (const after of ['ours', 'unknown'] as const) {
    it(`stop: 信号の後も ${after} のままなら、上限で済みにしない`, async () => {
      const seen = await stopWith(['ours', after]);
      expect({
        signals: seen.signals,
        reverted: seen.reverted,
        keptLooking: Number(seen.inspections) > 2,
      }).toStrictEqual({ signals: [[FAKE_PID, 'SIGTERM']], reverted: false, keptLooking: true });
    });
  }

  it('stop: 信号を送れない時は、待たずに警告 1 つで済みにしない', async () => {
    const seen = await stopWith(['ours'], () => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    expect(seen).toStrictEqual({
      signals: [[FAKE_PID, 'SIGTERM']],
      reverted: false,
      warnings: 1,
      warnedPid: true,
      inspections: 1,
      asked: ASKED,
    });
  });

  // --- how long each of the two waits -------------------------------------------

  it('[先に赤] 既定の待ちの上限は、公開の途中の片付けが 10 秒、stop が 35 秒', () => {
    const shipped: ExitWait = cloudflareModule.defaultCloudflareDeps.exitWait;
    expect({
      limitMs: shipped.limitMs,
      stopLimitMs: shipped.stopLimitMs ?? '無い',
    }).toStrictEqual({ limitMs: 10_000, stopLimitMs: 35_000 });
  });

  it('[先に赤] stop: 途中の片付けの上限を過ぎても、stop の上限の前に終われば済みとする', async () => {
    let goneAt = Number.POSITIVE_INFINITY;
    const signals: Array<[number, string]> = [];
    const provider = createCloudflareProvider(
      deps5020({
        kill: (pid, signal) => {
          signals.push([pid, signal]);
          goneAt = Date.now() + 300;
        },
        inspectTunnel: () => (Date.now() >= goneAt ? 'gone' : 'ours'),
        exitWait: { limitMs: 20, stopLimitMs: 2_500, pollMs: 1 },
      }),
    );
    const outcome = await settle(provider.stop(ownedHandle(FAKE_PID, `https://${HOSTNAME}`)));
    expect({ outcome, signals }).toStrictEqual({
      outcome: { value: { reverted: true, skipped: [], warnings: [] } },
      signals: [[FAKE_PID, 'SIGTERM']],
    });
  });

  it('[対照] start の片付けは、子が終わらなくても、stop の上限までは待たない', async () => {
    const tunnel = scene({
      exits: false,
      abortAt: 'first-query',
      urlFromQuery: 50,
      stopLimitMs: 30_000,
    });
    const outcome = await tunnel.run();
    expect({ outcome, events: tunnel.events }).toStrictEqual({
      outcome: {
        message: 'cloudflare-quick: aborted while waiting for the public URL',
        closed: false,
      },
      events: ['起こす', 'SIGTERM'],
    });
  });

  // --- the shipped inspector, against children this file started ----------------

  const children: ChildProcess[] = [];

  /** Sleeps up to 60 seconds. On SIGTERM it takes a moment, leaves a note, and ends. */
  const SLEEPER = [
    "const { writeFileSync } = require('fs');",
    "process.on('SIGTERM', () => setTimeout(() => {",
    "  writeFileSync(process.env.NOTE_DIR + '/ended', '');",
    '  process.exit(0);',
    '}, 150));',
    'setTimeout(() => process.exit(0), 60000);',
    "writeFileSync(process.env.NOTE_DIR + '/ready', '');",
  ].join('\n');

  async function startSleeper(
    scriptName: string,
    args: readonly string[],
  ): Promise<{ child: ChildProcess; pid: number; ended: () => boolean }> {
    const noteDir = mkdtempSync(join(TEST_STATE_DIR, 'child-'));
    const script = join(noteDir, scriptName);
    writeFileSync(script, SLEEPER);
    const child = realSpawn(process.execPath, [script, ...args], {
      stdio: 'ignore',
      env: { ...process.env, NOTE_DIR: noteDir },
    });
    children.push(child);
    const deadline = Date.now() + 20_000;
    while (!existsSync(join(noteDir, 'ready')) && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    return { child, pid: child.pid ?? -1, ended: () => existsSync(join(noteDir, 'ended')) };
  }

  async function endChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
  }

  afterEach(async () => {
    for (const child of children.splice(0)) await endChild(child);
  });

  /** The shipped inspector's answer, or that there is none yet. */
  function shippedInspect(pid: number): unknown {
    const inspect = (cloudflareModule as unknown as Record<string, unknown>)
      .inspectCloudflareTunnel;
    if (typeof inspect !== 'function') return `関数が無い (${typeof inspect})`;
    return (inspect as (pid: number, pidfile: string) => unknown)(pid, OWN_PIDFILE);
  }

  const REAL_ROW_TIMEOUT_MS = 60_000;

  it(
    '既定の見方: 自分の子の引数だけで見分け、命令の名は問わない',
    async () => {
      const elsewhere = join(TEST_STATE_DIR, 'elsewhere', 'cloudflared.pid');
      const wrapped = await startSleeper('wrapper.cjs', ['--pidfile', OWN_PIDFILE]);
      const otherPath = await startSleeper('cloudflared.cjs', ['--pidfile', elsewhere]);
      const nameOnly = await startSleeper('cloudflared.cjs', []);
      const flagOnly = await startSleeper('sleeper.cjs', ['--pidfile', join(TEST_STATE_DIR, 'x.pid')]);
      const unrelated = await startSleeper('sleeper.cjs', []);
      const finished = await startSleeper('wrapper.cjs', ['--pidfile', OWN_PIDFILE]);
      await endChild(finished.child);

      expect({
        '包みの script に自分の道': shippedInspect(wrapped.pid),
        '名は cloudflared で、道が違う': shippedInspect(otherPath.pid),
        '名が cloudflared なだけ': shippedInspect(nameOnly.pid),
        '--pidfile だけ在り、道が違う': shippedInspect(flagOnly.pid),
        'どちらの字も無い': shippedInspect(unrelated.pid),
        '終わって回収された': shippedInspect(finished.pid),
        '番号 1': shippedInspect(1),
        '整数でない番号': shippedInspect(1.5),
      }).toStrictEqual({
        '包みの script に自分の道': 'ours',
        '名は cloudflared で、道が違う': 'unknown',
        '名が cloudflared なだけ': 'unknown',
        '--pidfile だけ在り、道が違う': 'unknown',
        'どちらの字も無い': 'other',
        '終わって回収された': 'gone',
        '番号 1': 'unknown',
        '整数でない番号': 'unknown',
      });
    },
    REAL_ROW_TIMEOUT_MS,
  );

  it.skipIf(process.platform === 'linux')(
    '既定の見方: ps が見つからない PATH では、居ないとも自分の物とも言わない',
    async () => {
      const wrapped = await startSleeper('wrapper.cjs', ['--pidfile', OWN_PIDFILE]);
      const emptyDir = mkdtempSync(join(TEST_STATE_DIR, 'no-ps-'));
      const savedPath = process.env.PATH;
      let answer: unknown;
      try {
        process.env.PATH = emptyDir;
        answer = shippedInspect(wrapped.pid);
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
      }
      expect(answer).toBe('unknown');
    },
    REAL_ROW_TIMEOUT_MS,
  );

  const quoteForSh = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

  /**
   * The shipped inspector's answer with a fake `ps` as the only command on PATH.
   * `trouble` runs before the fake answers `text`; `$seen` is a file it may leave.
   */
  function inspectWithFakePs(
    pid: number,
    text: string,
    trouble = ':',
  ): { answer: unknown; calls: number; locales: string[] } {
    const dir = mkdtempSync(join(TEST_STATE_DIR, 'fake-ps-'));
    const callLog = join(dir, 'calls');
    writeFileSync(callLog, '');
    writeFileSync(
      join(dir, 'ps'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$LC_ALL" >> ${quoteForSh(callLog)}`,
        `seen=${quoteForSh(join(dir, 'seen'))}`,
        trouble,
        `printf '%s\\n' ${quoteForSh(text)}`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const savedPath = process.env.PATH;
    let answer: unknown;
    try {
      process.env.PATH = dir;
      answer = shippedInspect(pid);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
    const locales = readFileSync(callLog, 'utf-8').split('\n').slice(0, -1);
    return { answer, calls: locales.length, locales };
  }

  const OWN_COMMAND = `cloudflared tunnel --pidfile ${OWN_PIDFILE}`;

  // The second Ctrl+C reaches `ps` as well. Here it signals only itself (`$$`).
  for (const row of [
    {
      title: '[先に赤] 既定の見方: ps が 1 回目だけ信号で終わった時は、見直して自分の物と言う',
      trouble: 'if [ ! -e "$seen" ]; then : > "$seen"; kill -TERM $$; fi',
      expected: { answer: 'ours', calls: 2 },
    },
    {
      title: '[先に赤] 既定の見方: ps がずっと信号で終わる時は、3 回で止めて、分からないと言う',
      trouble: 'kill -TERM $$',
      expected: { answer: 'unknown', calls: 3 },
    },
    {
      title: '[対照] 既定の見方: ps が番号 1 で失敗した時は、見直さずに、分からないと言う',
      trouble: 'exit 1',
      expected: { answer: 'unknown', calls: 1 },
    },
  ]) {
    it.skipIf(process.platform === 'linux')(
      row.title,
      async () => {
        const sleeper = await startSleeper('sleeper.cjs', []);
        const { answer, calls } = inspectWithFakePs(sleeper.pid, OWN_COMMAND, row.trouble);
        expect({ answer, calls }).toStrictEqual(row.expected);
      },
      REAL_ROW_TIMEOUT_MS,
    );
  }

  it.skipIf(process.platform === 'linux')(
    '[対照] 既定の見方: ps の字では、道が終わったと分かる時だけ自分の物と言い、ps を UTF-8 で呼ぶ',
    async () => {
      const { pid } = await startSleeper('sleeper.cjs', []);
      const longerPath = inspectWithFakePs(pid, `${OWN_COMMAND}.old`);
      const flagAfter = inspectWithFakePs(pid, `${OWN_COMMAND} --loglevel info`);
      const wordAfter = inspectWithFakePs(pid, `${OWN_COMMAND} extra`);
      expect({
        '自分の道で始まる長い道': longerPath.answer,
        '道の後ろに別の引数': flagAfter.answer,
        '道の後ろに引数でない字': wordAfter.answer,
        locales: [...longerPath.locales, ...flagAfter.locales, ...wordAfter.locales],
      }).toStrictEqual({
        '自分の道で始まる長い道': 'unknown',
        '道の後ろに別の引数': 'ours',
        '道の後ろに引数でない字': 'unknown',
        locales: ['C.UTF-8', 'C.UTF-8', 'C.UTF-8'],
      });
    },
    REAL_ROW_TIMEOUT_MS,
  );

  it('Linux の状態の字: Z と X だけを終わったと読み、名の中の字に惑わされない', () => {
    const read = (cloudflareModule as unknown as Record<string, unknown>).isExitedProcState;
    const verdictOf = (stat: string): unknown =>
      typeof read === 'function'
        ? (read as (stat: string) => unknown)(stat)
        : `関数が無い (${typeof read})`;
    expect({
      Z: verdictOf('45020 (cloudflared) Z 1 45020 45020 0 -1 4194304 0 0'),
      X: verdictOf('45020 (cloudflared) X 1 45020 45020 0 -1 4194304 0 0'),
      S: verdictOf('45020 (cloudflared) S 1 45020 45020 0 -1 4194304 0 0'),
      R: verdictOf('45020 (cloudflared) R 1 45020 45020 0 -1 4194304 0 0'),
      '名に ) Z が在る S': verdictOf('45020 (odd) Z name) S 1 45020 45020 0 -1 4194304 0 0'),
    }).toStrictEqual({ Z: true, X: true, S: false, R: false, '名に ) Z が在る S': false });
  });

  /** `stop()` with the shipped inspector. Signals reach only the pid given as `own`. */
  async function stopShipped(pid: number, own: number | null): Promise<Record<string, unknown>> {
    const signals: Array<[number, string]> = [];
    const provider = createCloudflareProvider(
      deps5020({
        kill: (target, signal) => {
          signals.push([target, signal]);
          if (own !== null && target === own) process.kill(own, signal);
        },
        inspectTunnel: cloudflareModule.inspectCloudflareTunnel,
        exitWait: { limitMs: 10_000, pollMs: 10 },
      }),
    );
    const outcome = await provider.stop(ownedHandle(pid, `https://${HOSTNAME}`));
    return { signals, reverted: outcome.reverted, warnings: outcome.warnings.length };
  }

  it(
    'stop: 番号 1 と、道の違う cloudflared には信号を送らず、済みにしない',
    async () => {
      const otherPath = await startSleeper('cloudflared.cjs', [
        '--pidfile',
        join(TEST_STATE_DIR, 'elsewhere', 'cloudflared.pid'),
      ]);
      const refused = { signals: [], reverted: false, warnings: 1 };
      expect({
        '番号 1': await stopShipped(1, null),
        '道の違う cloudflared': await stopShipped(otherPath.pid, null),
      }).toStrictEqual({ '番号 1': refused, '道の違う cloudflared': refused });
    },
    REAL_ROW_TIMEOUT_MS,
  );

  it(
    'stop: script の包みで動く自分の子へ SIGTERM を 1 回送り、終わってから返る',
    async () => {
      const wrapped = await startSleeper('wrapper.cjs', ['--pidfile', OWN_PIDFILE]);
      const seen = await stopShipped(wrapped.pid, wrapped.pid);
      expect({ ...seen, endedWhenAnswered: wrapped.ended() }).toStrictEqual({
        signals: [[wrapped.pid, 'SIGTERM']],
        reverted: true,
        warnings: 0,
        endedWhenAnswered: true,
      });
    },
    REAL_ROW_TIMEOUT_MS,
  );
});
