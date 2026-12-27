/**
 * The real `server.ts` opens its database before any listener, and opens none
 * when it cannot (Issue #5002).
 *
 * Real here: `server.ts`, the database modules, the worktree start-up passes and
 * `src/lib/server/startup-db.ts` once it exists. Replaced: Next, the HTTP(S)
 * listeners, the WebSocket server, and what runs on its own after the port opens
 * (the self-checks, the opencode sweeps, the schedule and timer managers, and
 * the whole of `resource-cleanup`, which would signal processes of this machine).
 *
 * Row names start with `[先に赤]` (red until the product changes) or `[対照]`
 * (green before and after). A start that never settles is reported as
 * `settled: false`, not as a timeout.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  connectTargetOf,
  expectStartupFencesClean,
  failConnect,
  installStartupFences,
  replaceSocketConnect,
  type StartupFences,
} from '@tests/helpers/startup-fence';
import { closeOpenTestDatabases } from '@tests/helpers/test-db-isolation';
import { BOOT_ROWS, HEADLINE } from '../unit/lib/startup-db-5002.oracle';

const h = vi.hoisted(() => {
  const state = {
    /** First occurrence of each step, in order. */
    order: [] as string[],
    /** Every line printed, tagged `out:` / `err:`, and a mark where listening starts. */
    lines: [] as string[],
    listens: [] as string[],
    /** Listeners made so far: the first is the local one, the second the remote one. */
    listeners: 0,
    /** Listen callbacks that have not finished. */
    pending: 0,
    databaseOpens: 0,
    cleanupStarts: 0,
    injectedFailures: 0,
    /** Thrown by `getDbInstance` while set. */
    databaseError: null as Error | null,
    onDatabase: null as (() => void) | null,
    repositoryPaths: [] as string[],
    fail: null as 'sync' | 'cleanup' | 'timers' | null,
  };
  const step = (name: string): void => {
    if (!state.order.includes(name)) state.order.push(name);
  };
  const injected = (name: 'sync' | 'cleanup' | 'timers'): void => {
    if (state.fail !== name) return;
    state.injectedFailures += 1;
    throw new Error(`simulated ${name} failure`);
  };
  const makeListener = (): unknown => {
    const name = state.listeners === 0 ? 'local' : 'remote';
    state.listeners += 1;
    const listener = {
      on: () => listener,
      close: () => listener,
      closeIdleConnections: () => {},
      // The callback runs later, as a real listener's does. A callback that
      // rejects is let go: Next's own handler only logs it in the real server.
      listen: (_port: number, _host: string, callback?: () => unknown) => {
        state.listens.push(name);
        step(`listen ${name}`);
        state.lines.push('-- listen --');
        state.pending += 1;
        setImmediate(() => {
          void new Promise((resolve) => resolve(callback?.())).then(
            () => {
              state.pending -= 1;
            },
            () => {
              state.pending -= 1;
            }
          );
        });
        return listener;
      },
    };
    return listener;
  };
  return { state, step, injected, makeListener };
});

vi.mock('next', () => ({
  default: () => ({
    prepare: () => Promise.resolve(),
    getRequestHandler: () => async () => {},
  }),
}));
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  const createServer = () => h.makeListener();
  return { ...actual, createServer, default: { ...actual, createServer } };
});
vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  const createServer = () => h.makeListener();
  return { ...actual, createServer, default: { ...actual, createServer } };
});
vi.mock('@/lib/ws-server', () => ({
  setupWebSocket: vi.fn(),
  closeWebSocket: vi.fn(),
  stampIngress: vi.fn(),
}));

vi.mock('@/lib/db/db-instance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/db-instance')>();
  return {
    ...actual,
    getDbInstance: () => {
      h.state.databaseOpens += 1;
      h.step('database');
      if (h.state.databaseOpens === 1) h.state.onDatabase?.();
      if (h.state.databaseError) throw h.state.databaseError;
      return actual.getDbInstance();
    },
  };
});
vi.mock('@/lib/auto-yes-shutdown-record', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auto-yes-shutdown-record')>();
  return {
    ...actual,
    restoreAutoYesShutdownRecord: () => {
      h.step('auto-yes record');
      return actual.restoreAutoYesShutdownRecord();
    },
  };
});

// The install is treated as global, so the start-up passes keep their state
// under the private HOME and never in the repository's working directory.
vi.mock('@/cli/utils/install-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/utils/install-context')>();
  const nodePath = await import('node:path');
  const nodeFs = await import('node:fs');
  const configDir = (): string => nodePath.join(process.env.HOME ?? '/nonexistent', '.commandmate');
  return {
    ...actual,
    isGlobalInstall: () => true,
    getConfigDir: configDir,
    ensureConfigDir: () => {
      nodeFs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
      return configDir();
    },
  };
});

vi.mock('@/lib/git/worktrees', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/git/worktrees')>()),
  getRepositoryPaths: () => [...h.state.repositoryPaths],
  scanMultipleRepositories: async () => [],
}));
vi.mock('@/lib/session-cleanup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-cleanup')>()),
  syncWorktreesAndCleanup: async () => {
    h.injected('sync');
    return { syncResult: { deletedIds: [] }, cleanupWarnings: [] };
  },
}));

// Started without being awaited: they would print, or run on, after the test.
vi.mock('@/lib/server/localhost-self-check', () => ({
  runLocalhostSelfCheck: async () => null,
  clearLocalhostConflict: () => {},
}));
vi.mock('@/lib/push/vapid', () => ({ runVapidSelfCheck: () => null }));
vi.mock('@/lib/hooks/sources/opencode/reattach', () => ({
  reattachOpencodeEventStreams: async () => ({ persisted: 0, candidates: 0, reattached: 0, skipped: 0 }),
}));
vi.mock('@/lib/hooks/sources/opencode-v2/reattach', () => ({
  reattachOpencodeV2EventStreams: async () => ({ known: 0, candidates: 0, reattached: 0, swept: 0 }),
}));

vi.mock('@/lib/schedule-manager', () => ({ initScheduleManager: () => {}, stopAllSchedules: () => {} }));
vi.mock('@/lib/timer-manager', () => ({
  initTimerManager: () => h.injected('timers'),
  stopAllTimers: () => {},
}));
// Replaced whole, never spread over the real module: the real one signals
// processes of this machine.
vi.mock('@/lib/resource-cleanup', () => ({
  initResourceCleanup: () => {
    h.state.cleanupStarts += 1;
    h.injected('cleanup');
  },
  stopResourceCleanup: () => {},
}));

import { setTmuxSessionNamespace } from '@/lib/db/app-settings-db';
import { migrations } from '@/lib/db/migrations';
import { runMigrations } from '@/lib/db/migrations/runner';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const STARTUP_DB = '@/lib/server/startup-db';
const STARTUP_DB_FILE = path.join(process.cwd(), 'src', 'lib', 'server', 'startup-db.ts');
/** A start that has not settled by then is observed as it stands. */
const SETTLE_LIMIT_MS = 30_000;
const LATEST = migrations[migrations.length - 1].version;

let fences: StartupFences;
const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  Object.assign(h.state, {
    order: [],
    lines: [],
    listens: [],
    listeners: 0,
    pending: 0,
    databaseOpens: 0,
    cleanupStarts: 0,
    injectedFailures: 0,
    databaseError: null,
    onDatabase: null,
    repositoryPaths: [],
    fail: null,
  });
  fences = installStartupFences();
  expectStartupFencesClean(fences);
});

afterEach(async () => {
  try {
    closeOpenTestDatabases();
    for (const undo of cleanups.splice(0).reverse()) await undo();
    expectStartupFencesClean(fences);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fences.restore();
  }
});

afterAll(() => {
  vi.resetModules();
});

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** Hold a temporary port until the test ends. */
async function holdPort(host: string): Promise<number> {
  const sockets = new Set<net.Socket>();
  const holder = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    holder.once('error', reject);
    holder.listen(0, host, resolve);
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => holder.close(() => resolve()));
  });
  return (holder.address() as net.AddressInfo).port;
}

/** A port that was free a moment ago. Nothing here listens on it. */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

// ---------------------------------------------------------------------------
// One start of server.ts
// ---------------------------------------------------------------------------

interface BootOptions {
  port: number;
  /** Text of CM_PORT when it is not to be `port`. */
  portSetting?: string;
  bind?: string;
  /** Also open the listener of the remote door. */
  remote?: boolean;
  /** What a connect to the port does. */
  answer?: 'real' | 'silent' | 'unreachable';
}

interface Booted {
  settled: boolean;
  exits: number[];
  /** Hosts the port was looked at through, in order. */
  looks: string[];
  /** Listens before the first look. */
  listensAtLook: number;
  /** Listens on a real socket. They are counted and not made. */
  realListens: number;
  unhandled: number;
  /** SIGTERM / SIGINT listeners added by the end of the start. */
  handlers: { SIGTERM: number; SIGINT: number };
}

const PROCESS_EVENTS = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'] as const;

function databasePath(...place: string[]): string {
  return path.join(fences.home, '.commandmate', ...place, 'cm.db');
}

/** A database at the latest version, with the tmux namespace already chosen. */
function latestDatabase(): string {
  const file = databasePath('data');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
  const db = new Database(file);
  try {
    runMigrations(db, migrations);
    setTmuxSessionNamespace(db, 'abcd5002');
  } finally {
    db.close();
    quiet.mockRestore();
  }
  return file;
}

function stubEnvironment(file: string, options: BootOptions): void {
  const environment: Record<string, string | undefined> = {
    CM_BIND: options.bind ?? '127.0.0.1',
    CM_PORT: options.portSetting ?? String(options.port),
    CM_DB_PATH: file,
    CM_AUTH_TOKEN_HASH: options.remote ? 'b'.repeat(64) : undefined,
    CM_AUTH_SCOPE: options.remote ? 'remote-only' : undefined,
    // Only a number: the listener is replaced and nothing connects to it.
    CM_REMOTE_INGRESS_PORT: options.remote ? '51952' : undefined,
    CM_AUTO_YES_SHUTDOWN_RECORD_PATH: recordPath(),
    CM_LOG_LEVEL: 'info',
    CM_LOG_FORMAT: 'text',
    CM_READ_MODE: 'on',
    CM_READ_MODE_KEY: 'F7',
    CM_HTTPS_CERT: undefined,
    CM_HTTPS_KEY: undefined,
    CM_SERVER_MARK: undefined,
    CM_DB_SKIP_MIGRATION_BACKUP: undefined,
    MCBD_BIND: undefined,
    MCBD_PORT: undefined,
    MCBD_LOG_LEVEL: undefined,
    MCBD_LOG_FORMAT: undefined,
    WORKTREE_REPOS: undefined,
  };
  for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
}

/** Keep everything printed as tagged lines, and print nothing. */
function capturePrints(): void {
  const keep = (tag: 'out' | 'err', text: string): void => {
    for (const line of text.replace(/\n$/, '').split('\n')) h.state.lines.push(`${tag}: ${line}`);
  };
  const join = (args: unknown[]) =>
    args.map((arg) => (arg instanceof Error ? (arg.stack ?? arg.message) : String(arg))).join(' ');
  for (const method of ['log', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => keep('out', join(args)));
  }
  for (const method of ['warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => keep('err', join(args)));
  }
  for (const [tag, stream] of [['out', process.stdout], ['err', process.stderr]] as const) {
    vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown) => {
      keep(tag, String(chunk));
      return true;
    }) as typeof stream.write);
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Import a fresh `server.ts` and wait until it has stopped or finished starting. */
async function boot(file: string, options: BootOptions): Promise<Booted> {
  stubEnvironment(file, options);
  const seen: Booted = {
    settled: false,
    exits: [],
    looks: [],
    listensAtLook: 0,
    realListens: 0,
    unhandled: 0,
    handlers: { SIGTERM: 0, SIGINT: 0 },
  };

  const before = PROCESS_EVENTS.map((event) => [event, new Set<unknown>(process.listeners(event as 'SIGTERM'))] as const);
  const added = (event: 'SIGTERM' | 'SIGINT') =>
    process.listeners(event).length - (before.find(([name]) => name === event)?.[1].size ?? 0);

  const restoreConnect = replaceSocketConnect(
    (previous) =>
      function watched(this: net.Socket, ...args: unknown[]): net.Socket {
        const target = connectTargetOf(args);
        if (target === null || target.port !== options.port) {
          return Reflect.apply(previous, this, args) as net.Socket;
        }
        if (seen.looks.length === 0) seen.listensAtLook = h.state.listens.length + seen.realListens;
        seen.looks.push(target.host);
        h.step('port');
        if (options.answer === 'silent') return this;
        if (options.answer === 'unreachable') return failConnect(this, 'EHOSTUNREACH', target);
        return Reflect.apply(previous, this, args) as net.Socket;
      }
  );
  const listenPrototype = net.Server.prototype as unknown as { listen: (...args: unknown[]) => unknown };
  const realListen = listenPrototype.listen;
  listenPrototype.listen = function counted(this: unknown): unknown {
    seen.realListens += 1;
    return this;
  };
  const countUnhandled = (): void => {
    seen.unhandled += 1;
  };

  vi.resetModules();
  capturePrints();
  // Returns instead of ending the process, so code after an exit is seen running.
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    seen.exits.push(code ?? 0);
  }) as never);
  process.on('unhandledRejection', countUnhandled);
  try {
    await import('../../server');
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    while (Date.now() < deadline) {
      if (seen.exits.length > 0 || (added('SIGTERM') > 0 && h.state.pending === 0)) {
        seen.settled = true;
        break;
      }
      await pause(5);
    }
    // What wrongly goes on after an exit gets the time to show, listeners included.
    await pause(50);
    for (let i = 0; i < 1000 && h.state.pending > 0; i++) await pause(5);
    seen.handlers = { SIGTERM: added('SIGTERM'), SIGINT: added('SIGINT') };
  } finally {
    for (const [event, known] of before) {
      for (const listener of process.listeners(event as 'SIGTERM')) {
        if (!known.has(listener)) process.off(event as 'SIGTERM', listener);
      }
    }
    listenPrototype.listen = realListen;
    restoreConnect();
    exit.mockRestore();
    // Spies on the streams and the console go with this start.
    vi.restoreAllMocks();
  }
  return seen;
}

const printed = (tag: 'out' | 'err'): string[] =>
  h.state.lines.filter((line) => line.startsWith(`${tag}: `)).map((line) => line.slice(5));

const databaseFailure = () =>
  Object.assign(new Error('simulated database failure'), { code: 'CM_DB_MIGRATION_FAILED' });

// ---------------------------------------------------------------------------
// The Auto-Yes record of the previous server
// ---------------------------------------------------------------------------

function recordPath(): string {
  return path.join(fences.root, 'auto-yes-shutdown.json');
}

/** Leave a record; the returned function says what became of it. */
function leaveRecord(): () => string {
  const bytes = Buffer.from(
    JSON.stringify({
      version: 1,
      writtenAt: 1,
      grants: [
        { worktreeId: 'wt-5002', cliToolId: 'claude', instanceId: 'claude', enabledAt: 1, expiresAt: 4_102_444_800_000 },
      ],
    })
  );
  fs.writeFileSync(recordPath(), bytes);
  return () => {
    if (!fs.existsSync(recordPath())) return 'gone';
    return fs.readFileSync(recordPath()).equals(bytes) ? 'same bytes' : 'changed';
  };
}

// ---------------------------------------------------------------------------

describe('server.ts opens its database before any listener (Issue #5002)', () => {
  async function startWithBrokenDatabase(remote: boolean): Promise<unknown> {
    const port = await freePort();
    h.state.databaseError = databaseFailure();
    const seen = await boot(databasePath('data'), { port, remote });
    const err = printed('err');
    return {
      settled: seen.settled,
      listens: h.state.listens,
      exits: seen.exits,
      headlinesOnStderr: err.filter((line) => line === HEADLINE).length,
      headlinesOnStdout: printed('out').filter((line) => line === HEADLINE).length,
      reasonOnStderr: err.some((line) => line.startsWith('Reason: simulated database failure')),
      lastStderrLine: err[err.length - 1] ?? '',
    };
  }

  it('[先に赤] D1 a database that throws: no listener, exit 78, the reason on stderr', async () => {
    expect(await startWithBrokenDatabase(false)).toEqual(BOOT_ROWS.D1);
  });

  it('[先に赤] D1 a database that throws, with the remote door configured: neither listener opens', async () => {
    expect(await startWithBrokenDatabase(true)).toEqual(BOOT_ROWS.D1);
  });

  it('[先に赤] D2 a normal start: port, database, Auto-Yes record, remote listener, local listener', async () => {
    const file = latestDatabase();
    const seen = await boot(file, { port: await freePort(), remote: true });
    expect({
      settled: seen.settled,
      order: h.state.order,
      exits: seen.exits,
      cleanupStarts: h.state.cleanupStarts,
    }).toEqual(BOOT_ROWS.D2);
  });

  /** Start on a port another process holds, with no database yet. */
  async function startOnHeldPort(holderHost: string): Promise<unknown> {
    const port = await holdPort(holderHost);
    const file = databasePath('not', 'made');
    const seen = await boot(file, { port });
    return {
      settled: seen.settled,
      databaseOpens: h.state.databaseOpens,
      listens: h.state.listens,
      exits: seen.exits,
      stderr: printed('err').map((line) => line.replace(String(port), '<port>')),
      databaseFile: fs.existsSync(file),
      databaseFolder: fs.existsSync(path.dirname(file)),
    };
  }

  it('[先に赤] D3 a port in use: the database is not opened, nothing is made, exit 1', async () => {
    expect(await startOnHeldPort('127.0.0.1')).toEqual(BOOT_ROWS.D3);
  });

  it('[先に赤] D3b a port in use on 0.0.0.0 while this server binds 127.0.0.1: the same', async () => {
    expect(await startOnHeldPort('0.0.0.0')).toEqual(BOOT_ROWS.D3);
  });

  it('[先に赤] D4 a database that throws leaves the Auto-Yes record as it was', async () => {
    const record = leaveRecord();
    h.state.databaseError = databaseFailure();
    const seen = await boot(databasePath('data'), { port: await freePort() });
    expect({ settled: seen.settled, record: record() }).toEqual(BOOT_ROWS.D4);
  });

  it('[先に赤] D4 a port in use leaves the Auto-Yes record as it was', async () => {
    const record = leaveRecord();
    const seen = await boot(databasePath('data'), { port: await holdPort('127.0.0.1') });
    expect({ settled: seen.settled, record: record() }).toEqual(BOOT_ROWS.D4);
  });

  /** Start with the database step itself replaced by a broken one. */
  async function startWithBrokenStep(factory: () => Record<string, unknown>): Promise<unknown> {
    const file = latestDatabase();
    if (fs.existsSync(STARTUP_DB_FILE)) {
      vi.doMock(STARTUP_DB, factory);
      cleanups.push(() => {
        vi.doUnmock(STARTUP_DB);
      });
    }
    const seen = await boot(file, { port: await freePort() });
    return {
      settled: seen.settled,
      listens: h.state.listens,
      exits: seen.exits,
      // Any text: Vitest puts its own words around an import that fails.
      saidWhy: printed('err').some((line) => line.trim() !== ''),
      unhandled: seen.unhandled,
    };
  }

  it('[先に赤] D5 the step cannot be imported: no listener, exit 1, nothing unhandled', async () => {
    const observed = await startWithBrokenStep(() => {
      throw new Error('simulated step failure');
    });
    expect(observed).toEqual(BOOT_ROWS.D5);
  });

  it('[先に赤] D5 the step throws: no listener, exit 1, nothing unhandled', async () => {
    const observed = await startWithBrokenStep(() => ({
      openStartupDatabase: () => {
        throw new Error('simulated step failure');
      },
    }));
    expect(observed).toEqual(BOOT_ROWS.D5);
  });

  it('[先に赤] D5 the step rejects: no listener, exit 1, nothing unhandled', async () => {
    const observed = await startWithBrokenStep(() => ({
      openStartupDatabase: () => Promise.reject(new Error('simulated step failure')),
    }));
    expect(observed).toEqual(BOOT_ROWS.D5);
  });

  it('[先に赤] D6 no SIGTERM / SIGINT handler while the database opens, one of each after the start', async () => {
    const file = latestDatabase();
    const atStart = { SIGTERM: process.listenerCount('SIGTERM'), SIGINT: process.listenerCount('SIGINT') };
    let whileOpening: unknown = 'the database was not opened';
    h.state.onDatabase = () => {
      whileOpening = {
        SIGTERM: process.listenerCount('SIGTERM') - atStart.SIGTERM,
        SIGINT: process.listenerCount('SIGINT') - atStart.SIGINT,
      };
    };
    const seen = await boot(file, { port: await freePort() });
    expect({ settled: seen.settled, whileOpening, afterStart: seen.handlers }).toEqual(BOOT_ROWS.D6);
  });

  /** Start on a good database with one failure after the port has opened. */
  async function startWithLateFailure(fail: 'sync' | 'cleanup' | 'timers'): Promise<unknown> {
    const file = latestDatabase();
    h.state.fail = fail;
    if (fail === 'sync') h.state.repositoryPaths = [path.join(fences.root, 'repository')];
    const seen = await boot(file, { port: await freePort() });
    return {
      settled: seen.settled,
      injectedFailures: h.state.injectedFailures,
      listens: h.state.listens,
      exits: seen.exits,
    };
  }

  it('[対照] D7 the worktree sync throws: the server stays', async () => {
    expect(await startWithLateFailure('sync')).toEqual(BOOT_ROWS.D7);
  });

  it('[対照] D7 the resource cleanup throws: the server stays', async () => {
    expect(await startWithLateFailure('cleanup')).toEqual(BOOT_ROWS.D7);
  });

  it('[対照] D7 the timer manager throws: the server stays', async () => {
    expect(await startWithLateFailure('timers')).toEqual(BOOT_ROWS.D7);
  });

  it('[先に赤] D8 the lines of a normal start: one pair about the schema moves ahead of the listener', async () => {
    const file = latestDatabase();
    const port = await freePort();
    const seen = await boot(file, { port });
    const lines = h.state.lines.map((line) =>
      line
        // A structured line keeps its level, module and action.
        .replace(/^(out|err): \[\d{4}-[^\]]+\] (\[[A-Z]+\] \[[^\]]+\] \S+).*$/, '$1: $2')
        .replace(`127.0.0.1:${port}`, '127.0.0.1:<port>')
        .replace(`schema version: ${LATEST}`, 'schema version: <latest>')
    );
    expect({ settled: seen.settled, exits: seen.exits, lines }).toEqual(BOOT_ROWS.D8);
  });

  it('[先に赤] D9 the port is looked at without listening on anything', async () => {
    const file = latestDatabase();
    const seen = await boot(file, { port: await freePort() });
    expect({
      settled: seen.settled,
      looked: seen.looks.length > 0,
      listensAtLook: seen.listensAtLook,
      realListens: seen.realListens,
      listens: h.state.listens,
    }).toEqual(BOOT_ROWS.D9);
  });

  it('[先に赤] D10 CM_BIND=0.0.0.0 is looked at through 127.0.0.1', async () => {
    const file = latestDatabase();
    const seen = await boot(file, { port: await freePort(), bind: '0.0.0.0' });
    expect({ settled: seen.settled, hosts: seen.looks, listens: h.state.listens }).toEqual(BOOT_ROWS.D10any);
  });

  it('[先に赤] D10 CM_BIND=localhost is looked at through the first address of the name only', async () => {
    const file = latestDatabase();
    const { address } = await dns.promises.lookup('localhost');
    const seen = await boot(file, { port: await freePort(), bind: 'localhost' });
    const hosts = seen.looks.map((host) => (host === address ? 'first address of localhost' : host));
    expect({ settled: seen.settled, hosts, listens: h.state.listens }).toEqual(BOOT_ROWS.D10localhost);
  });

  /** Start on a port that gives no sign of being in use. */
  async function startWithAnswer(answer: BootOptions['answer']): Promise<unknown> {
    const file = latestDatabase();
    const seen = await boot(file, { port: await freePort(), answer });
    return {
      settled: seen.settled,
      looked: seen.looks.length > 0,
      databaseOpened: h.state.databaseOpens > 0,
      listens: h.state.listens,
      exits: seen.exits,
    };
  }

  it('[先に赤] D11 a refused connect: the start goes on', async () => {
    expect(await startWithAnswer('real')).toEqual(BOOT_ROWS.D11);
  });

  it('[先に赤] D11 a connect that is never answered: the start goes on', async () => {
    expect(await startWithAnswer('silent')).toEqual(BOOT_ROWS.D11);
  });

  it('[先に赤] D11 a connect that fails in another way: the start goes on', async () => {
    expect(await startWithAnswer('unreachable')).toEqual(BOOT_ROWS.D11);
  });

  it('[対照] D12 CM_PORT=abc: no listener, the database not opened, exit 78, no database named', async () => {
    const seen = await boot(databasePath('data'), { port: await freePort(), portSetting: 'abc' });
    expect({
      settled: seen.settled,
      listens: h.state.listens,
      databaseOpens: h.state.databaseOpens,
      exits: seen.exits,
      databaseNotResolved: printed('err').includes('Database: not resolved'),
    }).toEqual(BOOT_ROWS.D12);
  });
});
