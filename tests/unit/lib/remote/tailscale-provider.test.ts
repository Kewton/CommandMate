/**
 * Tailscale Serve Provider (Issue #1937, R3).
 *
 * Every fixture in this file is a verbatim capture from the U-2 measurement on
 * 2026-08-29 against Tailscale 1.102.3 on macOS. The raw session, including the
 * commands that were deliberately *not* run, is in
 * `dev-reports/issue/1937/u2-tailscale-serve.md`.
 *
 * The suite is built around a small simulator rather than a bag of stubs
 * (`harness()` below), because the property that matters most — "`stop()`
 * removes our handler and leaves the user's alone" — is a statement about the
 * configuration *afterwards*, not about which functions were called. The
 * simulator reproduces the two measured behaviours that make that property
 * non-trivial:
 *
 * - `serve ... --set-path <path> off` removes exactly one handler.
 * - `serve` over an already-served path silently overwrites it and exits 0.
 *
 * So the live measurement and this suite assert the same thing in the same
 * shape, and a regression in either is visible in the other.
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi } from 'vitest';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'child_process';

import {
  BACKEND_STATE_RUNNING,
  buildServeArgs,
  buildServeOffArgs,
  buildServeUrl,
  createTailscaleProvider,
  DETECT_TIMEOUT_MS,
  LOOPBACK_HOST,
  normalizeDnsName,
  parseServeConfig,
  parseServeHandlerKey,
  readServeReadiness,
  SERVE_HTTPS_PORT,
  SERVE_PATH,
  serveHandlerKey,
  serveHandlerKeys,
  snapshotServeConfig,
  TAILSCALE_BIN,
  TAILSCALE_VERSION_ARG,
  tailscaleProvider,
  type ServeConfig,
} from '@/lib/remote/tailscale';
import type { RemoteHandle } from '@/lib/remote/types';

// ---------------------------------------------------------------------------
// Measured fixtures
// ---------------------------------------------------------------------------

/** `tailscale version` — first line is the number, the rest is provenance. */
const VERSION_STDOUT = [
  '1.102.3',
  '  tailscale commit: 9329c3677031109ff6d0b80abee0cddc8f35ff6f',
  '  long version: 1.102.3-t9329c3677-ga522f65e9',
  '',
].join('\n');

const NODE_DNS_NAME = 'maenomac-studio.taile4f402.ts.net';

/** `tailscale status --json`, reduced to the keys this Provider reads. */
const STATUS_JSON = JSON.stringify({
  BackendState: 'Running',
  MagicDNSSuffix: 'taile4f402.ts.net',
  CertDomains: [NODE_DNS_NAME],
  // Measured with a trailing dot; the Serve config's own key has none.
  Self: { DNSName: `${NODE_DNS_NAME}.`, Online: true, HostName: 'maenomac-studio' },
  Version: '1.102.3-t9329c3677-ga522f65e9',
});

/** Measured: what the command prints when nothing at all is served. */
const SERVE_STATUS_EMPTY = '{}\n';

/** Measured: the user's own handler alongside CommandMate's, both on 443. */
const SERVE_STATUS_TWO_HANDLERS = JSON.stringify(
  {
    TCP: { '443': { HTTPS: true } },
    Web: {
      [`${NODE_DNS_NAME}:443`]: {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:19002' },
          '/u2-existing-user': { Proxy: 'http://127.0.0.1:19001' },
        },
      },
    },
  },
  null,
  2,
);

/** The key the user's own handler is known by, in the shared keyspace. */
const USER_KEY = `${NODE_DNS_NAME}:443/u2-existing-user`;
/** The key CommandMate publishes on. */
const OURS_KEY = `${NODE_DNS_NAME}:443/`;

// ---------------------------------------------------------------------------
// Simulator
// ---------------------------------------------------------------------------

interface Invocation {
  command: string;
  args: string[];
  options: SpawnSyncOptionsWithStringEncoding;
}

function reply(overrides: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> {
  return {
    pid: 4242,
    output: [],
    stdout: '',
    stderr: '',
    status: 0,
    signal: null,
    ...overrides,
  } as SpawnSyncReturns<string>;
}

interface HarnessOptions {
  /** Handlers already configured before `start()` runs. */
  initialHandlers?: Record<string, string>;
  /** Overrides `TCP.<port>` so a non-HTTPS occupant can be simulated. */
  tcp?: ServeConfig['TCP'];
  /** `tailscale status --json` stdout. Defaults to the measured, ready node. */
  statusJson?: string;
  /** Fails `serve status --json` with this message when set. */
  serveStatusError?: string;
  /** Fails the create invocation when set. */
  serveCreateStatus?: number;
  /** Fails every `off` invocation when set. */
  serveOffStatus?: number;
  /** Makes the create a no-op, simulating "exit 0 but nothing happened". */
  swallowCreate?: boolean;
}

/**
 * A stand-in for `tailscale` that keeps real Serve state.
 *
 * Only the behaviours that were actually measured are modelled. In particular
 * `off` removes exactly the `--set-path` handler and nothing else, and a create
 * over an existing path overwrites it — the two facts the Provider is built
 * around.
 */
function harness(options: HarnessOptions = {}) {
  const handlers: Record<string, string> = { ...(options.initialHandlers ?? {}) };
  const calls: Invocation[] = [];

  const currentConfig = (): ServeConfig => {
    if (Object.keys(handlers).length === 0) return {};
    return {
      TCP: options.tcp ?? { '443': { HTTPS: true } },
      Web: {
        [`${NODE_DNS_NAME}:443`]: {
          Handlers: Object.fromEntries(
            Object.entries(handlers).map(([path, proxy]) => [path, { Proxy: proxy }]),
          ),
        },
      },
    };
  };

  const spawnSync = vi.fn(
    (
      command: string,
      args: readonly string[],
      opts: SpawnSyncOptionsWithStringEncoding,
    ): SpawnSyncReturns<string> => {
      calls.push({ command, args: [...args], options: opts });

      if (args[0] === TAILSCALE_VERSION_ARG) return reply({ stdout: VERSION_STDOUT });
      if (args[0] === 'status') return reply({ stdout: options.statusJson ?? STATUS_JSON });

      if (args[0] === 'serve' && args[1] === 'status') {
        if (options.serveStatusError !== undefined) {
          return reply({ status: 1, stderr: options.serveStatusError });
        }
        const config = currentConfig();
        // Measured: an unconfigured node prints `{}`, not an empty document.
        const text =
          Object.keys(handlers).length === 0 ? SERVE_STATUS_EMPTY : JSON.stringify(config);
        return reply({ stdout: text });
      }

      if (args[0] === 'serve' && args.includes('off')) {
        if (options.serveOffStatus !== undefined) {
          return reply({ status: options.serveOffStatus, stderr: 'off refused' });
        }
        const pathIndex = args.indexOf('--set-path');
        // The simulator refuses to model the untargeted form on purpose: if the
        // Provider ever builds one, the test fails loudly here rather than
        // quietly passing against a fiction.
        if (pathIndex === -1) throw new Error('untargeted off: the Provider must never build this');
        delete handlers[args[pathIndex + 1]];
        return reply({});
      }

      if (args[0] === 'serve') {
        if (options.serveCreateStatus !== undefined) {
          return reply({ status: options.serveCreateStatus, stderr: 'serve refused' });
        }
        if (options.swallowCreate === true) return reply({ stdout: 'Serve started' });
        const pathIndex = args.indexOf('--set-path');
        const upstream = args[args.length - 1];
        // Measured: this overwrites an existing handler without complaint.
        handlers[args[pathIndex + 1]] = upstream;
        return reply({ stdout: 'Serve started and running in the background.' });
      }

      throw new Error(`unexpected argv: ${args.join(' ')}`);
    },
  );

  return {
    spawnSync,
    calls,
    handlers,
    /** Every argv the Provider ran, flattened for substring assertions. */
    argvStrings: () => calls.map((call) => call.args.join(' ')),
    provider: (extra: Record<string, unknown> = {}) =>
      createTailscaleProvider({ spawnSync, ...extra }),
  };
}

const liveSignal = (): AbortSignal => new AbortController().signal;

// ---------------------------------------------------------------------------

describe('serve status parsing (measured shapes)', () => {
  it('reads an unconfigured node as an empty config, not as a failure', () => {
    // Measured: `{}` with exit 0. Treating this as unreadable would make the
    // Provider refuse to start on exactly the machine where it is safest.
    expect(parseServeConfig(SERVE_STATUS_EMPTY)).toEqual({});
    expect(parseServeConfig('   ')).toEqual({});
    expect(serveHandlerKeys(parseServeConfig(SERVE_STATUS_EMPTY) as ServeConfig)).toEqual([]);
  });

  it('lists both handlers of the measured two-handler config, sorted', () => {
    const config = parseServeConfig(SERVE_STATUS_TWO_HANDLERS) as ServeConfig;
    expect(serveHandlerKeys(config)).toEqual([OURS_KEY, USER_KEY]);
  });

  it('reports unparseable output as null rather than as an empty config', () => {
    // The difference decides whether `start()` refuses or proceeds believing
    // the user has nothing to protect.
    expect(parseServeConfig('not json')).toBeNull();
    expect(parseServeConfig('[1,2]')).toBeNull();
    expect(parseServeConfig('"a string"')).toBeNull();
  });

  it('snapshots into the shape planStop() reads', () => {
    const snapshot = snapshotServeConfig(parseServeConfig(SERVE_STATUS_TWO_HANDLERS) as ServeConfig);
    expect(snapshot.keys).toEqual([OURS_KEY, USER_KEY]);
    expect(snapshot.raw).toEqual(JSON.parse(SERVE_STATUS_TWO_HANDLERS));
  });
});

describe('handler keys', () => {
  it('drops the trailing dot so a status name and a serve key can be compared', () => {
    // Measured: `Self.DNSName` ends in a dot, the Serve `Web` key does not.
    expect(normalizeDnsName(`${NODE_DNS_NAME}.`)).toBe(NODE_DNS_NAME);
    expect(normalizeDnsName(NODE_DNS_NAME)).toBe(NODE_DNS_NAME);
    expect(serveHandlerKey(`${NODE_DNS_NAME}.`, 443, '/')).toBe(OURS_KEY);
  });

  it('round-trips through the undo parser', () => {
    for (const path of ['/', '/u2-existing-user', '/a/b']) {
      const key = serveHandlerKey(NODE_DNS_NAME, 443, path);
      expect(parseServeHandlerKey(key)).toEqual({ host: NODE_DNS_NAME, port: 443, path });
    }
    expect(parseServeHandlerKey(`${NODE_DNS_NAME}:8443/x`)?.port).toBe(8443);
  });

  it('returns null instead of guessing at a malformed key', () => {
    // A key with no derivable path is a key whose targeted undo cannot be
    // built, and the untargeted alternative wipes the port.
    for (const bad of [
      '',
      'no-slash',
      `${NODE_DNS_NAME}/`, // no port
      `${NODE_DNS_NAME}:/`, // empty port
      `${NODE_DNS_NAME}:notaport/`,
      `${NODE_DNS_NAME}:0/`,
      `${NODE_DNS_NAME}:70000/`,
      '/leading-slash',
    ]) {
      expect(parseServeHandlerKey(bad), bad).toBeNull();
    }
  });

  it('builds the URL the QR code will carry', () => {
    expect(buildServeUrl(`${NODE_DNS_NAME}.`, 443)).toBe(`https://${NODE_DNS_NAME}`);
    expect(buildServeUrl(NODE_DNS_NAME, 8443)).toBe(`https://${NODE_DNS_NAME}:8443`);
  });
});

describe('argv (design §9.2: the upstream is always 127.0.0.1)', () => {
  it('names loopback explicitly and never any other interface', () => {
    const args = buildServeArgs({ servePort: 443, servePath: '/', upstreamPort: 3000 });
    expect(args).toEqual([
      'serve',
      '--bg',
      '--yes',
      '--https=443',
      '--set-path',
      '/',
      'http://127.0.0.1:3000',
    ]);
    const joined = args.join(' ');
    expect(joined).toContain(`http://${LOOPBACK_HOST}:3000`);
    expect(joined).not.toContain('0.0.0.0');
    expect(joined).not.toContain('localhost');
    expect(joined).not.toContain('::');
  });

  it('keeps loopback fixed no matter what port is asked for', () => {
    for (const port of [1, 3000, 65535]) {
      const joined = buildServeArgs({ servePort: 443, servePath: '/', upstreamPort: port }).join(' ');
      expect(joined).toContain(`http://${LOOPBACK_HOST}:${String(port)}`);
      expect(joined).not.toMatch(/0\.0\.0\.0|localhost/);
    }
  });

  it('always scopes the undo to one path', () => {
    // MEASURED: without `--set-path`, `off` removes every handler on the port.
    // This is the only place an `off` argv is built, and it cannot omit it.
    const args = buildServeOffArgs({ host: NODE_DNS_NAME, port: 443, path: '/' });
    expect(args).toEqual(['serve', '--https=443', '--set-path', '/', '--yes', 'off']);
    expect(args.indexOf('--set-path')).toBeGreaterThan(-1);
    expect(args.indexOf('--set-path')).toBeLessThan(args.indexOf('off'));
    expect(args[args.indexOf('--set-path') + 1]).toBe('/');
  });

  it('carries the path from the key it is undoing, not from a default', () => {
    const args = buildServeOffArgs({ host: NODE_DNS_NAME, port: 8443, path: '/u2-existing-user' });
    expect(args).toEqual([
      'serve',
      '--https=8443',
      '--set-path',
      '/u2-existing-user',
      '--yes',
      'off',
    ]);
  });
});

describe('readServeReadiness (measured signals)', () => {
  it('is ready when the backend is Running and a MagicDNS name exists', () => {
    expect(readServeReadiness(STATUS_JSON)).toEqual({ ready: true, dnsName: NODE_DNS_NAME });
    expect(BACKEND_STATE_RUNNING).toBe('Running');
  });

  it('is not ready when the node is not connected', () => {
    const readiness = readServeReadiness(JSON.stringify({ BackendState: 'NeedsLogin' }));
    expect(readiness.ready).toBe(false);
    expect(readiness.dnsName).toBeNull();
    expect(readiness.reason).toContain('NeedsLogin');
  });

  it('is not ready when the node is Running but has no MagicDNS name', () => {
    // The two signals fail independently, which is why both are checked: a
    // tailnet with MagicDNS off is Running with nothing to publish under.
    const readiness = readServeReadiness(
      JSON.stringify({ BackendState: 'Running', MagicDNSSuffix: 'x.ts.net', Self: {} }),
    );
    expect(readiness.ready).toBe(false);
    expect(readiness.reason).toContain('MagicDNS');
  });

  it('is not ready when the output cannot be parsed', () => {
    expect(readServeReadiness('tailscaled is not running').ready).toBe(false);
    expect(readServeReadiness('null').ready).toBe(false);
  });
});

describe('detect(): available and ready are answered separately (§6.1)', () => {
  it('probes with array args and the shared 5s budget, never through a shell', () => {
    const h = harness();
    return h
      .provider()
      .detect()
      .then((detection) => {
        expect(detection).toEqual({ available: true, version: '1.102.3', ready: true });
        expect(h.calls[0].command).toBe(TAILSCALE_BIN);
        expect(h.calls[0].args).toEqual([TAILSCALE_VERSION_ARG]);
        expect(h.calls[0].options.timeout).toBe(DETECT_TIMEOUT_MS);
        // MF-SEC-1: no `shell`, and the args stayed an array.
        expect(h.calls[0].options).not.toHaveProperty('shell');
      });
  });

  it('has no side effects: it never touches the serve configuration', async () => {
    const h = harness({ initialHandlers: { '/u2-existing-user': 'http://127.0.0.1:19001' } });
    await h.provider().detect();
    // Reading `serve status` would be harmless, but a create or an `off` would
    // not be, and `detect()` is called on every `remote status`.
    for (const argv of h.argvStrings()) {
      expect(argv).not.toContain('off');
      expect(argv).not.toContain('--bg');
    }
    expect(h.handlers).toEqual({ '/u2-existing-user': 'http://127.0.0.1:19001' });
  });

  it('reports "not installed" for ENOENT', async () => {
    const spawnSync = vi.fn(() => {
      const error = new Error('spawn tailscale ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      return reply({ error, status: null });
    });
    await expect(createTailscaleProvider({ spawnSync }).detect()).resolves.toEqual({
      available: false,
      ready: false,
      reason: 'tailscale is not installed',
    });
  });

  it('stays available but not ready when the node is logged out', async () => {
    // This is the split the orchestrator's selection rule is written against:
    // "installed but unusable" must not read as "install Tailscale".
    const h = harness({ statusJson: JSON.stringify({ BackendState: 'NeedsLogin' }) });
    const detection = await h.provider().detect();
    expect(detection.available).toBe(true);
    expect(detection.version).toBe('1.102.3');
    expect(detection.ready).toBe(false);
    expect(detection.reason).toContain('NeedsLogin');
  });

  it('stays available but not ready when status itself fails', async () => {
    const spawnSync = vi.fn((_cmd: string, args: readonly string[]) =>
      args[0] === TAILSCALE_VERSION_ARG
        ? reply({ stdout: VERSION_STDOUT })
        : reply({ status: 1, stderr: 'failed to connect to local tailscaled' }),
    );
    const detection = await createTailscaleProvider({ spawnSync }).detect();
    expect(detection.available).toBe(true);
    expect(detection.ready).toBe(false);
    expect(detection.reason).toContain('exited with 1');
  });

  it('is unavailable when the executable answers non-zero', async () => {
    const spawnSync = vi.fn(() => reply({ status: 127, stderr: 'bad' }));
    const detection = await createTailscaleProvider({ spawnSync }).detect();
    expect(detection.available).toBe(false);
    expect(detection.ready).toBe(false);
  });
});

describe('start(): fills preexisting, and refuses to overwrite (§6.3-2)', () => {
  it('returns a handle whose preexisting is the pre-start snapshot', async () => {
    // The user is already serving `/u2-existing-user`. That key must appear in
    // `preexisting` — it is what makes it untouchable later.
    const h = harness({ initialHandlers: { '/u2-existing-user': 'http://127.0.0.1:19001' } });
    const handle = await h.provider().start({ port: 3000, signal: liveSignal() });

    expect(handle.provider).toBe('tailscale-serve');
    expect(handle.url).toBe(`https://${NODE_DNS_NAME}`);
    expect(handle.owned.pid).toBeNull();
    expect(handle.owned.revert).toEqual({ [OURS_KEY]: 'http://127.0.0.1:3000' });
    expect(handle.preexisting).toEqual({
      keys: [USER_KEY],
      raw: expect.objectContaining({ Web: expect.any(Object) }),
    });
    // Snapshot before create: the snapshot must not contain our own handler.
    expect((handle.preexisting as { keys: string[] }).keys).not.toContain(OURS_KEY);
  });

  it('fills preexisting with an empty key list on a clean node', async () => {
    // Measured baseline for this machine. `keys: []` protects nothing, which is
    // correct; it is not the same as "no snapshot was taken".
    const h = harness();
    const handle = await h.provider().start({ port: 3000, signal: liveSignal() });
    expect(handle.preexisting).toEqual({ keys: [], raw: {} });
  });

  it('publishes the loopback upstream and nothing else', async () => {
    const h = harness();
    await h.provider().start({ port: 3000, signal: liveSignal() });
    const create = h.calls.find((call) => call.args.includes('--bg'));
    expect(create?.args).toEqual([
      'serve',
      '--bg',
      '--yes',
      `--https=${String(SERVE_HTTPS_PORT)}`,
      '--set-path',
      SERVE_PATH,
      'http://127.0.0.1:3000',
    ]);
    expect(create?.args.join(' ')).not.toMatch(/0\.0\.0\.0|localhost/);
  });

  it('refuses when the path it wants is already served, and creates nothing', async () => {
    // MEASURED: `serve` over an occupied path overwrites it and exits 0, with
    // the previous upstream unrecoverable. §6.3-2 protects `stop()`, not
    // `start()`, so the only safe answer is to not start.
    const h = harness({ initialHandlers: { '/': 'http://127.0.0.1:19001' } });
    await expect(h.provider().start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /already served/,
    );
    // The user's handler is untouched, and no create was attempted.
    expect(h.handlers).toEqual({ '/': 'http://127.0.0.1:19001' });
    expect(h.argvStrings().some((argv) => argv.includes('--bg'))).toBe(false);
  });

  it('names the upstream it refused to displace, so the message is actionable', async () => {
    const h = harness({ initialHandlers: { '/': 'http://127.0.0.1:19001' } });
    await expect(h.provider().start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /http:\/\/127\.0\.0\.1:19001/,
    );
  });

  it('refuses when the port is held for something other than HTTPS', async () => {
    const h = harness({
      initialHandlers: { '/keeps-the-web-block': 'http://127.0.0.1:19001' },
      tcp: { '443': { TCPForward: '127.0.0.1:5432' } },
    });
    await expect(h.provider().start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /TCP forwarder/,
    );
    expect(h.argvStrings().some((argv) => argv.includes('--bg'))).toBe(false);
  });

  it('refuses to start without a snapshot rather than starting with an empty one', async () => {
    // An unreadable snapshot that degraded to `{keys: []}` would tell `stop()`
    // the user has nothing to protect — the precise failure §6.3-2 exists for.
    const h = harness({ serveStatusError: 'failed to connect to local tailscaled' });
    await expect(h.provider().start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /snapshot/,
    );
    expect(h.argvStrings().some((argv) => argv.includes('--bg'))).toBe(false);
  });

  it('refuses when the node is not ready', async () => {
    const h = harness({ statusJson: JSON.stringify({ BackendState: 'Stopped' }) });
    await expect(h.provider().start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /Stopped/,
    );
  });

  it('refuses an out-of-range upstream port before anything is spawned', async () => {
    const h = harness();
    for (const port of [0, -1, 70000, 1.5, Number.NaN]) {
      await expect(h.provider().start({ port, signal: liveSignal() })).rejects.toThrow(/1-65535/);
    }
    expect(h.calls).toHaveLength(0);
  });

  it('honours an abort before anything is spawned', async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(
      h.provider().start({ port: 3000, signal: controller.signal }),
    ).rejects.toThrow(/aborted/);
    expect(h.calls).toHaveLength(0);
  });

  it('fails when the handler did not appear, instead of returning a dead URL', async () => {
    // Exit 0 is not proof: the handle becomes a QR code, and a QR code for a
    // handler that does not exist is worse than an error.
    const h = harness({ swallowCreate: true });
    await expect(h.provider().start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /was not created/,
    );
  });

  it('fails when the serve command itself fails', async () => {
    const h = harness({ serveCreateStatus: 1 });
    await expect(h.provider().start({ port: 3000, signal: liveSignal() })).rejects.toThrow(
      /exited with 1/,
    );
  });
});

describe('stop(): removes only what CommandMate created (§6.3-2, U-2)', () => {
  it('is the unit mirror of the live measurement: ours goes, theirs stays', async () => {
    // The whole point of U-2. Start with the user already serving
    // `/u2-existing-user`, let the Provider publish `/`, then stop.
    const h = harness({ initialHandlers: { '/u2-existing-user': 'http://127.0.0.1:19001' } });
    const provider = h.provider();

    const handle = await provider.start({ port: 3000, signal: liveSignal() });
    expect(Object.keys(h.handlers).sort()).toEqual(['/', '/u2-existing-user']);

    const outcome = await provider.stop(handle);

    expect(outcome).toEqual({ reverted: true, skipped: [], warnings: [] });
    // Measured equivalent: `serve status --json` still lists the user's handler.
    expect(h.handlers).toEqual({ '/u2-existing-user': 'http://127.0.0.1:19001' });
  });

  it('scopes the removal argv to our path and never names theirs', async () => {
    const h = harness({ initialHandlers: { '/u2-existing-user': 'http://127.0.0.1:19001' } });
    const provider = h.provider();
    const handle = await provider.start({ port: 3000, signal: liveSignal() });
    const before = h.calls.length;

    await provider.stop(handle);

    // Everything `stop()` ran, in order: look, remove one path, look again. Each
    // look is followed by asking whether this is still the node it speaks for.
    expect(h.calls.slice(before).map((call) => call.args)).toEqual([
      ['serve', 'status', '--json'],
      ['status', '--json'],
      ['serve', '--https=443', '--set-path', '/', '--yes', 'off'],
      ['serve', 'status', '--json'],
      ['status', '--json'],
    ]);
    // The user's path must not appear anywhere in a command we ran.
    for (const argv of h.argvStrings()) {
      expect(argv).not.toContain('/u2-existing-user');
    }
  });

  it('skips - and reports - a key that was already there', async () => {
    // A handle whose owned key is also in `preexisting`. Reverting it would
    // delete the user's configuration; the skip is what makes that visible.
    const h = harness({ initialHandlers: { '/': 'http://127.0.0.1:19001' } });
    const handle: RemoteHandle = {
      provider: 'tailscale-serve',
      url: `https://${NODE_DNS_NAME}`,
      owned: { pid: null, revert: { [OURS_KEY]: 'http://127.0.0.1:3000' } },
      preexisting: { keys: [OURS_KEY], raw: {} },
    };

    const outcome = await h.provider().stop(handle);

    expect(outcome.skipped).toEqual([OURS_KEY]);
    expect(outcome.reverted).toBe(true);
    expect(outcome.warnings).toEqual([]);
    // Nothing was run at all, so the user's handler is intact.
    expect(h.calls).toHaveLength(0);
    expect(h.handlers).toEqual({ '/': 'http://127.0.0.1:19001' });
  });

  it('reverts the owned keys and skips the preexisting ones in the same handle', async () => {
    const h = harness({
      initialHandlers: {
        '/': 'http://127.0.0.1:3000',
        '/u2-existing-user': 'http://127.0.0.1:19001',
      },
    });
    const handle: RemoteHandle = {
      provider: 'tailscale-serve',
      url: `https://${NODE_DNS_NAME}`,
      owned: {
        pid: null,
        revert: { [OURS_KEY]: 'http://127.0.0.1:3000', [USER_KEY]: 'http://127.0.0.1:19001' },
      },
      preexisting: { keys: [USER_KEY], raw: {} },
    };

    const outcome = await h.provider().stop(handle);

    expect(outcome.skipped).toEqual([USER_KEY]);
    expect(h.handlers).toEqual({ '/u2-existing-user': 'http://127.0.0.1:19001' });
  });

  it('refuses to guess a removal command for an unparseable key', async () => {
    // The imprecise alternative is the one that wipes the port, so "leave it
    // and say so" is the only correct answer here.
    const h = harness({ initialHandlers: { '/': 'http://127.0.0.1:3000' } });
    const outcome = await h.provider().stop({
      provider: 'tailscale-serve',
      url: `https://${NODE_DNS_NAME}`,
      owned: { pid: null, revert: { 'garbage-key': 'http://127.0.0.1:3000' } },
      preexisting: { keys: [], raw: {} },
    });

    expect(outcome.reverted).toBe(false);
    expect(outcome.warnings.join(' ')).toContain('garbage-key');
    expect(h.calls).toHaveLength(0);
    expect(h.handlers).toEqual({ '/': 'http://127.0.0.1:3000' });
  });

  it('will not signal a pid, because this Provider never creates one', async () => {
    // Serve is configuration held by tailscaled. A handle carrying a pid did
    // not come from here, and killing an unknown process is not a teardown step
    // this Provider is entitled to take.
    const h = harness();
    const outcome = await h.provider().stop({
      provider: 'tailscale-serve',
      url: `https://${NODE_DNS_NAME}`,
      owned: { pid: 9999, revert: null },
      preexisting: { keys: [], raw: {} },
    });
    expect(outcome.reverted).toBe(false);
    expect(outcome.warnings.join(' ')).toContain('9999');
    expect(outcome.warnings.join(' ')).toContain('left alone');
  });

  it('reports a failed removal instead of claiming a clean stop', async () => {
    const h = harness({ initialHandlers: { '/': 'http://127.0.0.1:3000' }, serveOffStatus: 1 });
    const outcome = await h.provider().stop({
      provider: 'tailscale-serve',
      url: `https://${NODE_DNS_NAME}`,
      owned: { pid: null, revert: { [OURS_KEY]: 'http://127.0.0.1:3000' } },
      preexisting: { keys: [], raw: {} },
    });
    expect(outcome.reverted).toBe(false);
    expect(outcome.warnings.join(' ')).toContain(OURS_KEY);
  });

  it('is a clean no-op for a handle with nothing owned', async () => {
    const h = harness();
    await expect(
      h.provider().stop({
        provider: 'tailscale-serve',
        url: `https://${NODE_DNS_NAME}`,
        owned: { pid: null, revert: null },
        preexisting: { keys: [], raw: {} },
      }),
    ).resolves.toEqual({ reverted: true, skipped: [], warnings: [] });
    expect(h.calls).toHaveLength(0);
  });
});

describe('the shipped Provider', () => {
  it('exposes exactly the four members RemoteProvider declares (§6.3-1)', () => {
    // The deps seam stays closed over inside `createTailscaleProvider` rather
    // than becoming a fifth key, so `reset()` has nowhere to hide.
    expect(Object.keys(tailscaleProvider).sort()).toEqual(['detect', 'id', 'start', 'stop']);
    expect(tailscaleProvider.id).toBe('tailscale-serve');
  });

  it('no longer advertises itself as unimplemented', async () => {
    // R3's replacement for the stub assertions: `detect()` now reports what the
    // machine actually is. On a machine with no `tailscale` that is
    // `available: false` with an installation reason - never a hard-coded
    // "not implemented", which a caller could read and act on wrongly.
    const detection = await tailscaleProvider.detect();
    expect(detection.reason ?? '').not.toMatch(/not implemented/i);
    if (!detection.available) expect(detection.ready).toBe(false);
  });
});

describe('Serve の手がかり・後始末・向き先の確かめ（Issue #5020）', () => {
  const HOST = 'fake-node.example-tailnet.ts.net';
  const KEY = `${HOST}:443/`;
  const URL_TEXT = `https://${HOST}`;
  const UPSTREAM = 'http://127.0.0.1:3000';
  const KEEP = { '/keep': 'http://127.0.0.1:39001' };
  const READ = 'serve status --json';
  const OFF = 'serve --https=443 --set-path / --yes off';
  const SERVE = 'serve --bg --yes --https=443 --set-path / http://127.0.0.1:3000';
  const CAP_MS = 3_000;
  const NO_MARK = '印なし';

  type Reply = SpawnSyncReturns<string>;

  interface ServeNode {
    /** Path to upstream; null is a handler that names no upstream. */
    handlers: Record<string, string | null>;
    /** Every configuration command, in order. */
    commands: string[];
    count: (command: string) => number;
    onServe: ((apply: (upstream?: string | null) => void) => Reply) | null;
    /** Called for each read with its number, counted from 1; null lets it through. */
    onRead: ((read: number) => Reply | null) | null;
    /** Called for each `off` with its number; null lets it through. */
    onOff: ((off: number) => Reply | null) | null;
    /** Called for each `status` with its number; null answers as a connected node. */
    onStatus: ((status: number) => Reply | null) | null;
    /** How often `status` was asked. Not in `commands`: it configures nothing. */
    statuses: number;
    provider: ReturnType<typeof createTailscaleProvider>;
  }

  const connectedAs = (host: string): Reply =>
    reply({ stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: `${host}.` } }) });
  /** A node that is not connected still answers, and shows no Serve configuration. */
  const disconnected = (): Reply => reply({ stdout: JSON.stringify({ BackendState: 'Stopped' }) });
  const nothingServed = (): Reply => reply({ stdout: '{}\n' });

  const timedOut = (): Reply =>
    reply({
      error: Object.assign(new Error('spawnSync tailscale ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      status: null,
      signal: 'SIGTERM',
    });
  const killedBySignal = (): Reply => reply({ status: null, signal: 'SIGINT' });

  /** Keeps the configuration. As measured, an `off` that names no path removes everything. */
  function serveNode(
    handlers: Record<string, string | null> = {},
    { timeoutRecheckMs = 5 }: { timeoutRecheckMs?: number } = {},
  ): ServeNode {
    let reads = 0;
    let offs = 0;

    const read = (): Reply => {
      reads += 1;
      const replaced = node.onRead?.(reads) ?? null;
      if (replaced !== null) return replaced;
      const entries = Object.entries(node.handlers);
      if (entries.length === 0) return reply({ stdout: '{}\n' });
      return reply({
        stdout: JSON.stringify({
          TCP: { '443': { HTTPS: true } },
          Web: {
            [`${HOST}:443`]: {
              Handlers: Object.fromEntries(
                entries.map(([path, upstream]) => [
                  path,
                  upstream === null ? {} : { Proxy: upstream },
                ]),
              ),
            },
          },
        }),
      });
    };

    const off = (args: readonly string[]): Reply => {
      offs += 1;
      const replaced = node.onOff?.(offs) ?? null;
      if (replaced !== null) return replaced;
      const at = args.indexOf('--set-path');
      if (at === -1) node.handlers = {};
      else delete node.handlers[args[at + 1]];
      return reply({});
    };

    const spawnSync = (_command: string, args: readonly string[]): Reply => {
      if (args[0] === 'status') {
        node.statuses += 1;
        return node.onStatus?.(node.statuses) ?? connectedAs(HOST);
      }
      if (args[0] !== 'serve') return reply({ status: 1, stderr: 'unknown command' });
      node.commands.push(args.join(' '));
      if (args[1] === 'status') return read();
      if (args.includes('off')) return off(args);
      const path = args[args.indexOf('--set-path') + 1];
      const apply = (upstream: string | null = args[args.length - 1]): void => {
        node.handlers[path] = upstream;
      };
      if (node.onServe !== null) return node.onServe(apply);
      apply();
      return reply({ stdout: 'Serve started and running in the background.' });
    };

    const deps = { spawnSync, timeoutRecheckMs };
    const node: ServeNode = {
      handlers: { ...handlers },
      commands: [],
      count: (command) => node.commands.filter((ran) => ran === command).length,
      onServe: null,
      onRead: null,
      onOff: null,
      onStatus: null,
      statuses: 0,
      provider: createTailscaleProvider(deps),
    };
    return node;
  }

  type StartEnd = { value: RemoteHandle } | { message: string; closed: unknown };

  async function startOn(
    node: ServeNode,
    options: { signal?: AbortSignal; onOwned?: (handle: RemoteHandle) => void } = {},
  ): Promise<StartEnd> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<StartEnd>((resolve) => {
      timer = setTimeout(() => resolve({ message: '終わらなかった', closed: NO_MARK }), CAP_MS);
    });
    const startOptions = {
      port: 3000,
      signal: options.signal ?? liveSignal(),
      onOwned: options.onOwned ?? ((): void => undefined),
    };
    const ended = node.provider.start(startOptions).then(
      (value): StartEnd => ({ value }),
      (error: unknown): StartEnd => ({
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

  const ownHandle = (preexisting: unknown = { keys: [], raw: {} }): RemoteHandle => ({
    provider: 'tailscale-serve',
    url: URL_TEXT,
    owned: { pid: null, revert: { [KEY]: UPSTREAM } },
    preexisting,
  });

  /** A press that lands while `serve` holds the event loop: heard only on a later turn. */
  function abortedDuringServe(node: ServeNode): AbortSignal {
    const controller = new AbortController();
    node.onServe = (apply) => {
      apply();
      setImmediate(() => controller.abort());
      return reply({});
    };
    return controller.signal;
  }

  // --- start(): the handle comes first ------------------------------------------

  it('start: serve を打つ前に、URL とキーの入った手がかりを 1 回だけ渡す', async () => {
    const node = serveNode();
    const owned: Array<{ handle: RemoteHandle; served: number }> = [];
    const end = await startOn(node, {
      onOwned: (handle) => {
        owned.push({ handle, served: node.count(SERVE) });
      },
    });
    expect({ end, owned, served: node.count(SERVE) }).toStrictEqual({
      end: { value: ownHandle() },
      owned: [{ handle: ownHandle(), served: 0 }],
      served: 1,
    });
  });

  it('start: 手がかりを受ける側が投げた時は、serve を打たずに、その文で投げる', async () => {
    const node = serveNode(KEEP);
    const end = await startOn(node, {
      onOwned: () => {
        throw new Error('fake record failure');
      },
    });
    expect({ end, commands: node.commands, handlers: node.handlers }).toStrictEqual({
      end: { message: 'fake record failure', closed: true },
      commands: [READ],
      handlers: KEEP,
    });
  });

  it('start: 設定を読む間に押された時は、手がかりを渡さず、serve を打たない', async () => {
    const node = serveNode(KEEP);
    const controller = new AbortController();
    node.onRead = (read) => {
      if (read === 1) setImmediate(() => controller.abort());
      return null;
    };
    let ownedCalls = 0;
    const end = await startOn(node, {
      signal: controller.signal,
      onOwned: () => {
        ownedCalls += 1;
      },
    });
    expect({
      threw: 'message' in end,
      closed: 'closed' in end ? end.closed : NO_MARK,
      ownedCalls,
      commands: node.commands,
      handlers: node.handlers,
    }).toStrictEqual({
      threw: true,
      closed: NO_MARK,
      ownedCalls: 0,
      commands: [READ],
      handlers: KEEP,
    });
  });

  // --- start(): closing what it may have created --------------------------------

  for (const row of [
    {
      label: '時間切れになった',
      answer: timedOut,
      message: 'tailscale-serve: tailscale serve failed: spawnSync tailscale ETIMEDOUT',
    },
    {
      label: '失敗した',
      answer: () => reply({ status: 1, stderr: 'serve refused' }),
      message: 'tailscale-serve: tailscale serve exited with 1: serve refused',
    },
  ]) {
    it(`start: serve が${row.label}のに設定が入っていれば、自分の / だけを消し、元の文で投げる`, async () => {
      const node = serveNode(KEEP);
      node.onServe = (apply) => {
        apply();
        return row.answer();
      };
      const end = await startOn(node);
      expect({ end, handlers: node.handlers, offs: node.count(OFF) }).toStrictEqual({
        end: { message: row.message, closed: true },
        handlers: KEEP,
        offs: 1,
      });
    });
  }

  it('start: 時間切れの後、2 回目の読みで現れた設定も消す', async () => {
    const node = serveNode(KEEP);
    let applyLate = (): void => undefined;
    let readsAfterServe = 0;
    node.onServe = (apply) => {
      applyLate = () => apply();
      return timedOut();
    };
    node.onRead = () => {
      if (node.count(SERVE) === 0) return null;
      readsAfterServe += 1;
      if (readsAfterServe === 2) applyLate();
      return null;
    };
    const end = await startOn(node);
    expect({
      end,
      handlers: node.handlers,
      offs: node.count(OFF),
      lookedAgain: readsAfterServe >= 2,
    }).toStrictEqual({
      end: {
        message: 'tailscale-serve: tailscale serve failed: spawnSync tailscale ETIMEDOUT',
        closed: true,
      },
      handlers: KEEP,
      offs: 1,
      lookedAgain: true,
    });
  });

  it('start: serve の後に設定を読めない時は、作られなかったと言わず、閉じていないと言う', async () => {
    const node = serveNode();
    node.onRead = () =>
      node.count(SERVE) > 0 ? reply({ status: 1, stderr: 'tailscaled did not answer' }) : null;
    const end = await startOn(node);
    expect({
      threw: 'message' in end,
      saysNotCreated: 'message' in end && end.message.includes('was not created'),
      closed: 'closed' in end ? end.closed : NO_MARK,
      offs: node.count(OFF),
    }).toStrictEqual({ threw: true, saysNotCreated: false, closed: false, offs: 0 });
  });

  it('start: serve の間に押された時は、返さずに、自分の / だけを消して投げる', async () => {
    const node = serveNode(KEEP);
    const end = await startOn(node, { signal: abortedDuringServe(node) });
    expect({
      threw: 'message' in end,
      closed: 'closed' in end ? end.closed : NO_MARK,
      handlers: node.handlers,
      offs: node.count(OFF),
    }).toStrictEqual({ threw: true, closed: true, handlers: KEEP, offs: 1 });
  });

  for (const row of [
    {
      label: '1 回目の off だけが信号で終わった時は、もう 1 回で消す',
      onOff: (off: number) => (off === 1 ? killedBySignal() : null),
      expected: { closed: true, handlers: {}, offs: 2 },
    },
    {
      label: 'off が 3 回とも失敗した時は、4 回目を打たず、閉じていないと言う',
      onOff: () => reply({ status: 1, stderr: 'off refused' }),
      expected: { closed: false, handlers: { '/': UPSTREAM }, offs: 3 },
    },
    {
      label: 'off が時間切れの時は、打ち直さず、閉じていないと言う',
      onOff: () => timedOut(),
      expected: { closed: false, handlers: { '/': UPSTREAM }, offs: 1 },
    },
  ]) {
    it(`start の後始末: ${row.label}`, async () => {
      const node = serveNode();
      node.onOff = row.onOff;
      const end = await startOn(node, { signal: abortedDuringServe(node) });
      expect({
        closed: 'closed' in end ? end.closed : NO_MARK,
        handlers: node.handlers,
        offs: node.count(OFF),
      }).toStrictEqual(row.expected);
    });
  }

  // --- start(): the handler must be the one that was asked for ------------------

  for (const [label, target] of [
    ['ポートが違う', 'http://127.0.0.1:3001'],
    ['URL として読めない', '127.0.0.1:3000'],
    ['字が無い', null],
  ] as const) {
    it(`start: 入った / の向き先の${label}時は、公開とせず、触らずに、閉じていないと言う`, async () => {
      const node = serveNode();
      node.onServe = (apply) => {
        apply(target);
        return reply({});
      };
      const end = await startOn(node);
      expect({
        threw: 'message' in end,
        closed: 'closed' in end ? end.closed : NO_MARK,
        handlers: node.handlers,
        offs: node.count(OFF),
      }).toStrictEqual({ threw: true, closed: false, handlers: { '/': target }, offs: 0 });
    });
  }

  for (const target of ['http://127.0.0.1:3000/', 'http://localhost:3000']) {
    it(`[対照] start: 向き先が ${target} と書かれていても公開できる`, async () => {
      const node = serveNode();
      node.onServe = (apply) => {
        apply(target);
        return reply({});
      };
      expect({ end: await startOn(node), offs: node.count(OFF) }).toStrictEqual({
        end: { value: ownHandle() },
        offs: 0,
      });
    });
  }

  // --- stop() -------------------------------------------------------------------

  async function stopOn(node: ServeNode): Promise<Record<string, unknown>> {
    const outcome = await node.provider.stop(ownHandle());
    return {
      commands: node.commands,
      reverted: outcome.reverted,
      warnings: outcome.warnings.length,
      handlers: node.handlers,
    };
  }

  for (const target of [UPSTREAM, 'http://127.0.0.1:3000/', 'http://localhost:3000']) {
    it(`stop: 向き先が ${target} なら、読んでから 1 回で消し、消えた事を読み直す`, async () => {
      expect(await stopOn(serveNode({ ...KEEP, '/': target }))).toStrictEqual({
        commands: [READ, OFF, READ],
        reverted: true,
        warnings: 0,
        handlers: KEEP,
      });
    });
  }

  it('stop: 向き先のポートが違う / には触らず、警告 1 つで済みとする', async () => {
    const handlers = { '/': 'http://127.0.0.1:3001' };
    const seen = await stopOn(serveNode(handlers));
    expect({ ...seen, commands: (seen.commands as string[]).includes(OFF) }).toStrictEqual({
      commands: false,
      reverted: true,
      warnings: 1,
      handlers,
    });
  });

  for (const [label, target] of [
    ['127.0.0.1:3000', '127.0.0.1:3000'],
    ['字なし', null],
    ['http://127.0.0.1:3000/api', 'http://127.0.0.1:3000/api'],
    ['https+insecure://127.0.0.1:3000', 'https+insecure://127.0.0.1:3000'],
  ] as const) {
    it(`stop: 自分の物と読めない向き先（${label}）には触らず、警告 1 つで済みにしない`, async () => {
      const handlers = { '/': target };
      const seen = await stopOn(serveNode(handlers));
      expect({ ...seen, commands: (seen.commands as string[]).includes(OFF) }).toStrictEqual({
        commands: false,
        reverted: false,
        warnings: 1,
        handlers,
      });
    });
  }

  it('stop: 設定を読めない時は、off を打たず、済みにしない', async () => {
    const node = serveNode({ '/': UPSTREAM });
    node.onRead = () => reply({ status: 1, stderr: 'tailscaled did not answer' });
    const seen = await stopOn(node);
    expect({
      offs: node.count(OFF),
      reverted: seen.reverted,
      handlers: seen.handlers,
    }).toStrictEqual({ offs: 0, reverted: false, handlers: { '/': UPSTREAM } });
  });

  it('stop: 自分のキーがもう無い時は、読むだけで済みとする', async () => {
    expect(await stopOn(serveNode(KEEP))).toStrictEqual({
      commands: [READ, READ],
      reverted: true,
      warnings: 0,
      handlers: KEEP,
    });
  });

  it('stop: 1 回目の読みだけが信号で終わった時は、読み直して消す', async () => {
    const node = serveNode({ '/': UPSTREAM });
    node.onRead = (read) => (read === 1 ? killedBySignal() : null);
    expect(await stopOn(node)).toStrictEqual({
      commands: [READ, READ, OFF, READ],
      reverted: true,
      warnings: 0,
      handlers: {},
    });
  });

  it('stop: off が失敗と返っても、キーが消えていれば済みとする', async () => {
    const node = serveNode({ '/': UPSTREAM });
    node.onOff = () => {
      delete node.handlers['/'];
      return reply({ status: 1, stderr: 'off refused' });
    };
    const seen = await stopOn(node);
    expect({ reverted: seen.reverted, handlers: seen.handlers }).toStrictEqual({
      reverted: true,
      handlers: {},
    });
  });

  // --- "not there" is believed only on a node that would have shown it ------------

  const RENAMED_HOST = 'renamed-node.example-tailnet.ts.net';
  const STOPPED_REASON =
    'tailscale is not connected (BackendState=Stopped); log in with the Tailscale app or CLI first';
  const RECONNECT = `Connect Tailscale as ${HOST} again, then try once more`;

  for (const row of [
    {
      label: 'Tailscale がつながっていない',
      onStatus: disconnected,
      detail: `${STOPPED_REASON}. ${RECONNECT}`,
    },
    {
      label: '今の node 名が違う',
      onStatus: () => connectedAs(RENAMED_HOST),
      detail:
        `this node is now ${RENAMED_HOST}, not ${HOST}. ` +
        `Switch Tailscale back to the account that has ${HOST}, then try once more. ` +
        'If you renamed this node, check it yourself with "tailscale serve status"',
    },
    {
      label: 'status が失敗する',
      onStatus: () => reply({ status: 1, stderr: 'tailscaled did not answer' }),
      detail: `tailscale status exited with 1: tailscaled did not answer. ${RECONNECT}`,
    },
  ]) {
    it(`stop: 設定が空に見えても、${row.label}時は、閉じたと言わず、理由と次の一手を知らせる`, async () => {
      const node = serveNode({ '/': UPSTREAM });
      node.onRead = nothingServed;
      node.onStatus = row.onStatus;
      const outcome = await node.provider.stop(ownHandle());
      expect({
        reverted: outcome.reverted,
        warnings: outcome.warnings,
        offs: node.count(OFF),
        handlers: node.handlers,
      }).toStrictEqual({
        reverted: false,
        warnings: [
          `tailscale-serve: ${KEY}: could not confirm that it is closed: ${row.detail}`,
        ],
        offs: 0,
        handlers: { '/': UPSTREAM },
      });
    });
  }

  it('stop: 前の名のキーが自分の物でも、今の node 名が違えば off を打たず、新しい名の / を残す', async () => {
    const node = serveNode();
    const upstreams: Record<string, string> = {
      [HOST]: UPSTREAM,
      [RENAMED_HOST]: 'http://127.0.0.1:39005',
    };
    const before = { ...upstreams };
    node.onRead = () =>
      reply({
        stdout: JSON.stringify({
          TCP: { '443': { HTTPS: true } },
          Web: Object.fromEntries(
            Object.entries(upstreams).map(([host, proxy]) => [
              `${host}:443`,
              { Handlers: { '/': { Proxy: proxy } } },
            ]),
          ),
        }),
      });
    // `off` takes no host: it always acts on the name the node has now.
    node.onOff = () => {
      delete upstreams[RENAMED_HOST];
      return reply({});
    };
    node.onStatus = () => connectedAs(RENAMED_HOST);
    const outcome = await node.provider.stop(ownHandle());
    expect({
      reverted: outcome.reverted,
      warnings: outcome.warnings.length,
      saysWhy: outcome.warnings.some((line) =>
        line.includes(`this node is now ${RENAMED_HOST}, not ${HOST}`),
      ),
      saysWhatNext: outcome.warnings.some((line) =>
        line.includes(`Switch Tailscale back to the account that has ${HOST}`),
      ),
      offs: node.count(OFF),
      upstreams,
    }).toStrictEqual({
      reverted: false,
      warnings: 1,
      saysWhy: true,
      saysWhatNext: true,
      offs: 0,
      upstreams: before,
    });
  });

  it('stop: 1 回目の読みだけ空で、確かめの後に自分のキーが見えた時は、off 1 回で消して済みとする', async () => {
    const node = serveNode({ ...KEEP, '/': UPSTREAM });
    node.onRead = (read) => (read === 1 ? nothingServed() : null);
    expect(await stopOn(node)).toStrictEqual({
      commands: [READ, READ, OFF, READ],
      reverted: true,
      warnings: 0,
      handlers: KEEP,
    });
  });

  it('stop: off の後に切れて設定が空に見える時は、閉じたと言わない', async () => {
    const node = serveNode({ '/': UPSTREAM });
    let cut = false;
    // The connection goes with the command, which therefore removed nothing.
    node.onOff = () => {
      cut = true;
      return reply({});
    };
    node.onRead = () => (cut ? nothingServed() : null);
    node.onStatus = () => (cut ? disconnected() : null);
    const outcome = await node.provider.stop(ownHandle());
    expect({
      reverted: outcome.reverted,
      warnings: outcome.warnings.length,
      saysWhy: outcome.warnings.some((line) => line.includes(STOPPED_REASON)),
      saysWhatNext: outcome.warnings.some((line) => line.includes(RECONNECT)),
      offs: node.count(OFF),
      handlers: node.handlers,
    }).toStrictEqual({
      reverted: false,
      warnings: 1,
      saysWhy: true,
      saysWhatNext: true,
      offs: 1,
      handlers: { '/': UPSTREAM },
    });
  });

  it('stop: 設定の読みが空の出力の時は、設定なしと読まず、off を打たず、済みにしない', async () => {
    const node = serveNode({ '/': UPSTREAM });
    node.onRead = () => reply({ stdout: '' });
    const seen = await stopOn(node);
    expect({
      offs: node.count(OFF),
      reverted: seen.reverted,
      warnings: seen.warnings,
      handlers: seen.handlers,
    }).toStrictEqual({ offs: 0, reverted: false, warnings: 1, handlers: { '/': UPSTREAM } });
  });

  const unreadable = (): Reply => reply({ status: 1, stderr: 'tailscaled did not answer' });
  const UNREADABLE_REASON = 'tailscale serve exited with 1: tailscaled did not answer';
  const CHECK_AND_RETRY = 'Make sure Tailscale is running and connected, then try once more';

  it('[先に赤] stop: 閉じる前に設定を読めない時は、off を打たず、理由と次の一手を知らせる', async () => {
    const node = serveNode({ '/': UPSTREAM });
    node.onRead = unreadable;
    const outcome = await node.provider.stop(ownHandle());
    expect({
      reverted: outcome.reverted,
      warnings: outcome.warnings,
      offs: node.count(OFF),
      handlers: node.handlers,
    }).toStrictEqual({
      reverted: false,
      warnings: [
        `tailscale-serve: ${KEY}: the serve configuration could not be read, ` +
          `so it was left alone (${UNREADABLE_REASON}). ${CHECK_AND_RETRY}`,
      ],
      offs: 0,
      handlers: { '/': UPSTREAM },
    });
  });

  it('[先に赤] stop: off の後に設定を読めない時は、消えたと言わず、理由と次の一手を知らせる', async () => {
    const node = serveNode({ '/': UPSTREAM });
    node.onRead = () => (node.count(OFF) > 0 ? unreadable() : null);
    const outcome = await node.provider.stop(ownHandle());
    expect({
      reverted: outcome.reverted,
      warnings: outcome.warnings,
      offs: node.count(OFF),
    }).toStrictEqual({
      reverted: false,
      warnings: [
        `tailscale-serve: ${KEY}: could not check that it was removed: ` +
          `${UNREADABLE_REASON}. ${CHECK_AND_RETRY}`,
      ],
      offs: 1,
    });
  });

  it('stop: 確かめの status が 1 回目だけ信号で終わった時は、読み直して済みとする', async () => {
    const node = serveNode(KEEP);
    node.onStatus = (status) => (status === 1 ? killedBySignal() : null);
    const seen = await stopOn(node);
    expect({
      statuses: node.statuses,
      reverted: seen.reverted,
      warnings: seen.warnings,
      handlers: seen.handlers,
    }).toStrictEqual({ statuses: 2, reverted: true, warnings: 0, handlers: KEEP });
  });

  for (const row of [
    { label: 'serve の後に切れて設定が空に見える', read: nothingServed, status: disconnected },
    {
      label: 'serve の後の読みが空の出力の',
      read: () => reply({ stdout: '' }),
      status: () => connectedAs(HOST),
    },
  ]) {
    it(`start: ${row.label}時は、作られなかったと言わず、閉じていないと言う`, async () => {
      const node = serveNode();
      node.onRead = () => (node.count(SERVE) > 0 ? row.read() : null);
      node.onStatus = () => (node.count(SERVE) > 0 ? row.status() : null);
      const end = await startOn(node);
      expect({
        saysUnchecked:
          'message' in end && end.message.includes(`could not check whether ${KEY} is served (`),
        saysNotCreated: 'message' in end && end.message.includes('was not created'),
        closed: 'closed' in end ? end.closed : NO_MARK,
        offs: node.count(OFF),
        handlers: node.handlers,
      }).toStrictEqual({
        saysUnchecked: true,
        saysNotCreated: false,
        closed: false,
        offs: 0,
        handlers: { '/': UPSTREAM },
      });
    });
  }

  it('start: serve が失敗し、その後に切れて設定が空に見える時は、元の文で、閉じていないと言う', async () => {
    const node = serveNode();
    node.onServe = (apply) => {
      apply();
      return reply({ status: 1, stderr: 'serve refused' });
    };
    node.onRead = () => (node.count(SERVE) > 0 ? nothingServed() : null);
    node.onStatus = () => (node.count(SERVE) > 0 ? disconnected() : null);
    const end = await startOn(node);
    expect({ end, offs: node.count(OFF), handlers: node.handlers }).toStrictEqual({
      end: {
        message: 'tailscale-serve: tailscale serve exited with 1: serve refused',
        closed: false,
      },
      offs: 0,
      handlers: { '/': UPSTREAM },
    });
  });

  it('[対照] start: つながったままキーが無い時は、作られなかったと言い、閉じていると言う', async () => {
    const node = serveNode(KEEP);
    node.onServe = () => reply({ stdout: 'Serve started and running in the background.' });
    expect({
      end: await startOn(node),
      commands: node.commands,
      handlers: node.handlers,
    }).toStrictEqual({
      end: {
        message: `tailscale-serve: ${KEY} was not created (checked with serve status --json)`,
        closed: true,
      },
      commands: [READ, SERVE, READ],
      handlers: KEEP,
    });
  });

  it('[対照] stop: off の後の読みが 1 回目だけ信号で終わった時は、読み直して済みとする', async () => {
    const node = serveNode({ '/': UPSTREAM });
    node.onRead = (read) => (read === 2 ? killedBySignal() : null);
    expect(await stopOn(node)).toStrictEqual({
      commands: [READ, OFF, READ, READ],
      reverted: true,
      warnings: 0,
      handlers: {},
    });
  });

  it('[対照] start: 時間切れの後、待つ間に入った設定も消す', async () => {
    // Long enough that the later turn below comes first on a busy machine too.
    const node = serveNode(KEEP, { timeoutRecheckMs: 100 });
    let applyLate = (): void => undefined;
    let booked = false;
    node.onServe = (apply) => {
      applyLate = () => apply();
      return timedOut();
    };
    node.onRead = () => {
      if (node.count(SERVE) > 0 && !booked) {
        booked = true;
        // On a later turn, so that no number of reads in this one can find it.
        setImmediate(() => applyLate());
      }
      return null;
    };
    const end = await startOn(node);
    expect({ end, handlers: node.handlers, offs: node.count(OFF) }).toStrictEqual({
      end: {
        message: 'tailscale-serve: tailscale serve failed: spawnSync tailscale ETIMEDOUT',
        closed: true,
      },
      handlers: KEEP,
      offs: 1,
    });
  });

  // --- what must stay as it is ----------------------------------------------------

  it('[対照] 前から在ったキーは、公開しても、閉じても、そのまま残る', async () => {
    const node = serveNode(KEEP);
    const end = await startOn(node);
    const published = { ...node.handlers };
    const stopped = 'value' in end ? await node.provider.stop(end.value) : null;
    expect({ published, stopped, handlers: node.handlers }).toStrictEqual({
      published: { ...KEEP, '/': UPSTREAM },
      stopped: { reverted: true, skipped: [], warnings: [] },
      handlers: KEEP,
    });
  });

  it('[対照] 目当てのキーが前から在る時は、起こさず、その向き先に触らない', async () => {
    const handlers = { '/': 'http://127.0.0.1:39001' };
    const node = serveNode(handlers);
    const end = await startOn(node);
    expect({
      threw: 'message' in end,
      closed: 'closed' in end ? end.closed : NO_MARK,
      commands: node.commands,
      handlers: node.handlers,
    }).toStrictEqual({ threw: true, closed: NO_MARK, commands: [READ], handlers });
  });
});
