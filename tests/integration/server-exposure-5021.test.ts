/**
 * Issue #5021: the real `server.ts` does not open a port that an earlier
 * `commandmate remote` may still publish, unless that port asks for a token.
 *
 * Real here: `server.ts`, its database step and the check before the listeners
 * once it exists. Replaced: Next, the HTTP(S) listeners, the WebSocket server,
 * the Providers and everything that runs on its own after the port opens. The
 * whole of `resource-cleanup` is a fake: the real one signals processes of this
 * machine. The server runs inside this worker, behind the fences, and never as a
 * child process.
 *
 * A start that never settles is part of the compared value, not a timeout.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  expectStartupFencesClean,
  installStartupFences,
  type StartupFences,
} from '@tests/helpers/startup-fence';
import { closeOpenTestDatabases } from '@tests/helpers/test-db-isolation';

const h = vi.hoisted(() => {
  const state = {
    lines: [] as string[],
    listens: [] as string[],
    listeners: 0,
    /** Listen callbacks that have not finished. */
    pending: 0,
    /** Commands of a Provider, or attempts to get one. */
    providerCalls: 0,
    databaseError: null as Error | null,
    /** Runs where Next reads `.env` in a real start. */
    onPrepare: null as (() => void | Promise<void>) | null,
  };
  const makeListener = (): unknown => {
    const name = state.listeners === 0 ? 'local' : 'remote';
    state.listeners += 1;
    const listener = {
      on: () => listener,
      close: () => listener,
      closeIdleConnections: () => {},
      listen: (_port: number, _host: string, callback?: () => unknown) => {
        state.listens.push(name);
        state.pending += 1;
        const done = (): void => {
          state.pending -= 1;
        };
        setImmediate(() => {
          void new Promise((resolve) => resolve(callback?.())).then(done, done);
        });
        return listener;
      },
    };
    return listener;
  };
  return { state, makeListener };
});

vi.mock('next', () => ({
  default: () => ({
    prepare: async () => h.state.onPrepare?.(),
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
vi.mock('@/lib/remote', async (importOriginal) => {
  const counted = (): never[] => {
    h.state.providerCalls += 1;
    return [];
  };
  return {
    ...(await importOriginal<typeof import('@/lib/remote')>()),
    createRemoteProviders: counted,
    detectRemoteProviders: async () => counted(),
  };
});
vi.mock('@/lib/db/db-instance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/db-instance')>();
  return {
    ...actual,
    getDbInstance: () => {
      if (h.state.databaseError) throw h.state.databaseError;
      return actual.getDbInstance();
    },
  };
});

// The install is treated as global, so everything it keeps is under the private HOME.
vi.mock('@/cli/utils/install-context', async (importOriginal) => {
  const nodePath = await import('node:path');
  const nodeFs = await import('node:fs');
  const configDir = (): string => nodePath.join(process.env.HOME ?? '/nonexistent', '.commandmate');
  return {
    ...(await importOriginal<typeof import('@/cli/utils/install-context')>()),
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
  getRepositoryPaths: () => [],
  scanMultipleRepositories: async () => [],
}));
vi.mock('@/lib/session-cleanup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-cleanup')>()),
  syncWorktreesAndCleanup: async () => ({ syncResult: { deletedIds: [] }, cleanupWarnings: [] }),
}));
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
vi.mock('@/lib/timer-manager', () => ({ initTimerManager: () => {}, stopAllTimers: () => {} }));
// Replaced whole, never spread over the real module.
vi.mock('@/lib/resource-cleanup', () => ({
  initResourceCleanup: () => {},
  stopResourceCleanup: () => {},
}));

import { setTmuxSessionNamespace } from '@/lib/db/app-settings-db';
import { migrations } from '@/lib/db/migrations';
import { runMigrations } from '@/lib/db/migrations/runner';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const CHECK = '@/lib/server/startup-exposure';
const CHECK_FILE = path.join(process.cwd(), 'src', 'lib', 'server', 'startup-exposure.ts');
/** A start that has not settled by then is observed as it stands. */
const SETTLE_LIMIT_MS = 30_000;
const HASH = 'b'.repeat(64);
/** Only a number: the listener is replaced and nothing connects to it. */
const INGRESS_PORT = 51_952;
const FAR_FUTURE = 4_102_444_800_000;
/** Above every number a process can have. */
const DEAD_PID = 2_147_483_000;
const SERVE_KEY = 'fake-node.example-tailnet.ts.net:443/';
const DATABASE_HEADLINE =
  'CommandMate cannot use its database, so it stopped before opening the port.';
const CHECK_FAILED =
  'The startup stopped before opening the port: could not check for an open remote session:';

let fences: StartupFences;
const cleanups: Array<() => void | Promise<void>> = [];

const sharedDir = (): string => path.join(fences.root, 'shared-5021');
const ownDir = (): string => path.join(fences.home, '.commandmate');
const recordPath = (): string => path.join(ownDir(), 'remote.json');
const autoYesPath = (): string => path.join(fences.root, 'auto-yes-shutdown.json');

beforeEach(() => {
  Object.assign(h.state, {
    lines: [],
    listens: [],
    listeners: 0,
    pending: 0,
    providerCalls: 0,
    databaseError: null,
    onPrepare: null,
  });
  fences = installStartupFences();
  expectStartupFencesClean(fences);
  fs.mkdirSync(sharedDir(), { recursive: true });
  fs.mkdirSync(ownDir(), { recursive: true });
  const temporary = fs.realpathSync(os.tmpdir());
  const inside = (dir: string): boolean => fs.realpathSync(dir).startsWith(`${temporary}${path.sep}`);
  expect([process.env.HOME === fences.home, inside(ownDir()), inside(sharedDir())]).toStrictEqual([
    true,
    true,
    true,
  ]);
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

/** Listen on a port the system chose; 3000 and 60301 are let go and drawn again. */
async function listenOnce(): Promise<net.Server> {
  for (;;) {
    const holder = net.createServer((socket) => socket.on('error', () => {}));
    await new Promise<void>((resolve, reject) => {
      holder.once('error', reject);
      holder.listen(0, '127.0.0.1', resolve);
    });
    const { port } = holder.address() as net.AddressInfo;
    if (port !== 3000 && port !== 60301) return holder;
    await new Promise<void>((resolve) => holder.close(() => resolve()));
  }
}

/** Hold a port the system chose; it is let go when the test ends. */
async function holdPort(): Promise<number> {
  const holder = await listenOnce();
  cleanups.push(() => new Promise<void>((resolve) => holder.close(() => resolve())));
  return (holder.address() as net.AddressInfo).port;
}

/** A port that was free a moment ago. Nothing here listens on it. */
async function freePort(): Promise<number> {
  const holder = await listenOnce();
  const { port } = holder.address() as net.AddressInfo;
  await new Promise<void>((resolve) => holder.close(() => resolve()));
  return port;
}

/** A database at the latest version, with the tmux namespace already chosen. */
function latestDatabase(): string {
  const file = path.join(ownDir(), 'data', 'cm.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
  const db = new Database(file);
  try {
    runMigrations(db, migrations);
    setTmuxSessionNamespace(db, 'abcd5021');
  } finally {
    db.close();
    quiet.mockRestore();
  }
  return file;
}

function keepText(file: string, text: string): () => string {
  fs.writeFileSync(file, text);
  return () => {
    if (!fs.existsSync(file)) return '無し';
    return fs.readFileSync(file, 'utf8') === text ? '元の字のまま' : '別の字';
  };
}

/** Leave the record of an earlier session; the answer says what became of it. */
function leaveSession(port: number, tunnelPid?: number, file = recordPath()): () => string {
  const provider = tunnelPid === undefined ? 'tailscale-serve' : 'cloudflare-quick';
  const url = 'https://fake-session.example.invalid';
  const owned =
    tunnelPid === undefined
      ? { pid: null, revert: { [SERVE_KEY]: `http://127.0.0.1:${port}` } }
      : { pid: tunnelPid, revert: null };
  const record = {
    schemaVersion: 1,
    provider,
    url,
    startedAt: '2026-12-28T00:00:00.000Z',
    expiresAt: FAR_FUTURE,
    pairing: { filePath: path.join(ownDir(), 'remote-pairing.json'), expiresAt: FAR_FUTURE },
    handle: { provider, url, owned, preexisting: null },
    server: { pid: null, port, remoteIngressPort: null },
    authScope: 'all',
  };
  return keepText(file, `${JSON.stringify(record)}\n\n`);
}

function leaveAutoYesRecord(): () => string {
  const grant = {
    worktreeId: 'wt-5021',
    cliToolId: 'claude',
    instanceId: 'claude',
    enabledAt: 1,
    expiresAt: FAR_FUTURE,
  };
  return keepText(autoYesPath(), JSON.stringify({ version: 1, writtenAt: 1, grants: [grant] }));
}

type Environment = Record<string, string | undefined>;

const REMOTE_ONLY: Environment = {
  CM_AUTH_TOKEN_HASH: HASH,
  CM_AUTH_SCOPE: 'remote-only',
  CM_REMOTE_INGRESS_PORT: String(INGRESS_PORT),
};

function stubEnvironment(port: number, file: string, extra: Environment): void {
  const environment: Environment = {
    CM_BIND: '127.0.0.1',
    CM_PORT: String(port),
    CM_DB_PATH: file,
    CM_AUTH_TOKEN_HASH: undefined,
    CM_AUTH_SCOPE: undefined,
    CM_REMOTE_INGRESS_PORT: undefined,
    CM_REMOTE_PAIRING_FILE: undefined,
    CM_REMOTE_SHARED_DIR: sharedDir(),
    CM_AUTO_YES_SHUTDOWN_RECORD_PATH: autoYesPath(),
    CM_LOG_LEVEL: 'info',
    CM_LOG_FORMAT: 'text',
    CM_READ_MODE: 'on',
    CM_READ_MODE_KEY: 'F7',
    CM_HTTPS_CERT: undefined,
    CM_HTTPS_KEY: undefined,
    CM_ALLOWED_IPS: undefined,
    CM_SERVER_MARK: undefined,
    CM_DB_SKIP_MIGRATION_BACKUP: undefined,
    MCBD_BIND: undefined,
    MCBD_PORT: undefined,
    MCBD_LOG_LEVEL: undefined,
    MCBD_LOG_FORMAT: undefined,
    WORKTREE_REPOS: undefined,
    ...extra,
  };
  for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);
}

function captureErrors(): void {
  const keep = (args: unknown[]): void => {
    const text = args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ');
    h.state.lines.push(...text.split('\n').map((line) => line.trim()));
  };
  for (const method of ['log', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  for (const method of ['warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => keep(args));
  }
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    keep([chunk]);
    return true;
  }) as typeof process.stderr.write);
}

interface Booted {
  settled: boolean;
  listens: string[];
  exits: number[];
  /** Names of the errors nobody caught. */
  escaped: string[];
}

const PROCESS_EVENTS = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'] as const;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Import a fresh `server.ts` and wait until it has stopped or finished starting. */
async function boot(port: number, file: string, extra: Environment = {}): Promise<Booted> {
  stubEnvironment(port, file, extra);
  const seen: Booted = { settled: false, listens: h.state.listens, exits: [], escaped: [] };
  const listenersOf = (event: string): Array<(...args: unknown[]) => void> =>
    process.listeners(event as 'SIGTERM') as unknown as Array<(...args: unknown[]) => void>;
  const before = new Map(PROCESS_EVENTS.map((event) => [event, listenersOf(event)]));

  // An error the server lets out is part of the value: only this row hears it.
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', (reason) => {
    seen.escaped.push((reason as object | null)?.constructor?.name ?? typeof reason);
  });

  vi.resetModules();
  captureErrors();
  // Returns instead of ending the process, so code after an exit is seen running.
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    seen.exits.push(code ?? 0);
  }) as never);
  try {
    await import('../../server');
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    const started = (): boolean =>
      listenersOf('SIGTERM').length > (before.get('SIGTERM')?.length ?? 0) && h.state.pending === 0;
    while (Date.now() < deadline) {
      if (seen.exits.length > 0 || seen.escaped.length > 0 || started()) {
        seen.settled = true;
        break;
      }
      await pause(5);
    }
    // What wrongly goes on after an exit gets the time to show.
    await pause(50);
    for (let turn = 0; turn < 1000 && h.state.pending > 0; turn += 1) await pause(5);
  } finally {
    for (const [event, known] of before) {
      process.removeAllListeners(event);
      for (const listener of known) process.on(event as 'SIGTERM', listener);
    }
    vi.restoreAllMocks();
  }
  return seen;
}

/** The refusal as one text, from its first line to the exit code. */
function refusal(): string {
  const from = h.state.lines.findIndex((line) => line.startsWith('Refusing to start'));
  if (from < 0) return '';
  const length = h.state.lines.slice(from).findIndex((line) => line.startsWith('Exit code: '));
  const lines = h.state.lines.slice(from, length < 0 ? undefined : from + length + 1);
  return lines.filter((line) => line !== '').join(' ');
}

/** Replace the check. Nothing is there to replace until the product has one. */
function replaceCheck(factory: () => Record<string, unknown>): void {
  if (!fs.existsSync(CHECK_FILE)) return;
  vi.doMock(CHECK, factory);
  cleanups.push(() => vi.doUnmock(CHECK));
}

describe('server.ts は、公開が残っていて認証の無いポートを開かない (Issue #5021)', () => {
  const REFUSED = { settled: true, listens: [], exits: [78], escaped: [] };
  const OPENED = { settled: true, listens: ['local'], exits: [], escaped: [] };

  it('自分の置き場に記録が在る時は、道と次の手を出し、開かず、閉じず、Auto-Yes の記録も使わない', async () => {
    const port = await freePort();
    const session = leaveSession(port);
    const autoYes = leaveAutoYesRecord();
    const seen = await boot(port, latestDatabase());
    expect({
      ...seen,
      text: refusal(),
      providerCalls: h.state.providerCalls,
      session: session(),
      autoYes: autoYes(),
    }).toStrictEqual({
      ...REFUSED,
      text:
        `Refusing to start without authentication: port ${port} may still be published by tailscale-serve ` +
        `(recorded in ${recordPath()}). ` +
        `Run "commandmate remote stop" from the installation that opened it (${ownDir()}), ` +
        'or start it with "commandmate start --auth". ' +
        'If that keeps failing, see "remote" in the CLI operations guide. ' +
        'Exit code: 78',
      providerCalls: 0,
      session: '元の字のまま',
      autoYes: '元の字のまま',
    });
  });

  it('他の置き場だけに記録が在る時は、開いた所で閉じる案内を出し、記録を消す案内は出さずに開かない', async () => {
    const port = await freePort();
    const shared = path.join(sharedDir(), 'remote.json');
    const session = leaveSession(port, undefined, shared);
    const seen = await boot(port, latestDatabase());
    expect({
      ...seen,
      text: refusal(),
      providerCalls: h.state.providerCalls,
      session: session(),
    }).toStrictEqual({
      ...REFUSED,
      text:
        `Refusing to start without authentication: port ${port} may still be published by tailscale-serve ` +
        `(recorded in ${shared}). ` +
        `Run "commandmate remote stop" from the installation that opened it (${sharedDir()}), ` +
        'or start it with "commandmate start --auth". ' +
        'Exit code: 78',
      providerCalls: 0,
      session: '元の字のまま',
    });
  });

  it('remote-only で起動しても、前の公開が元のポートを向いている時は、どちらの口も開かない', async () => {
    const port = await freePort();
    const session = leaveSession(port);
    const seen = await boot(port, latestDatabase(), REMOTE_ONLY);
    expect({ ...seen, text: refusal(), session: session() }).toStrictEqual({
      ...REFUSED,
      text:
        `Refusing to start: port ${port} would accept requests without authentication, and ` +
        `port ${port} may still be published by tailscale-serve (recorded in ${recordPath()}). ` +
        `Run "commandmate remote stop" from the installation that opened it (${ownDir()}), ` +
        'or start it with "commandmate start --auth". ' +
        'If that keeps failing, see "remote" in the CLI operations guide. ' +
        'Exit code: 78',
      session: '元の字のまま',
    });
  });

  it('自分の置き場の記録の字が壊れている時は、読めない事と次の手を出し、記録に触れずに開かない', async () => {
    const session = keepText(recordPath(), '{ not a record');
    const seen = await boot(await freePort(), latestDatabase());
    expect({
      ...seen,
      text: refusal(),
      providerCalls: h.state.providerCalls,
      session: session(),
    }).toStrictEqual({
      ...REFUSED,
      text:
        `Refusing to start without authentication: the remote session record cannot be read (${recordPath()}). ` +
        'Check that no session is open, then delete that file, or start it with "commandmate start --auth". ' +
        'See "remote" in the CLI operations guide. ' +
        'Exit code: 78',
      providerCalls: 0,
      session: '元の字のまま',
    });
  });

  const failures: ReadonlyArray<readonly [string, () => Record<string, unknown>]> = [
    [
      '読み込めない',
      () => {
        throw new Error('simulated load failure');
      },
    ],
    [
      '投げる',
      () => ({
        checkStartupExposure: async () => {
          throw new Error('simulated check failure');
        },
      }),
    ],
  ];

  for (const [name, factory] of failures) {
    it(`公開の確かめが${name}時は、訳を出して開かない`, async () => {
      replaceCheck(factory);
      const seen = await boot(await freePort(), latestDatabase());
      const headlines = h.state.lines.filter((line) => line.startsWith(CHECK_FAILED)).length;
      expect({ ...seen, headlines }).toStrictEqual({ ...REFUSED, headlines: 1 });
    });
  }

  it('[対照] Tunnel のプロセスがもう居ない記録だけなら、開く', async () => {
    const port = await freePort();
    const session = leaveSession(port, DEAD_PID);
    // Answered here, so the number never reaches the system.
    const fenced = process.kill;
    process.kill = ((pid: number, signal?: string | number): true => {
      if (pid === DEAD_PID) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      return fenced(pid, signal);
    }) as typeof process.kill;
    cleanups.push(() => {
      process.kill = fenced;
    });
    const seen = await boot(port, latestDatabase());
    expect({ ...seen, providerCalls: h.state.providerCalls, session: session() }).toStrictEqual({
      ...OPENED,
      providerCalls: 0,
      session: '元の字のまま',
    });
  });

  it('合言葉のハッシュが認証の部品の読み込みより後に入った時は、守られていないと数えて開かない', async () => {
    const port = await freePort();
    leaveSession(port);
    h.state.onPrepare = async () => {
      // The WebSocket server loads this first in a real start; here that one is a fake.
      await import('@/lib/security/auth');
      vi.stubEnv('CM_AUTH_TOKEN_HASH', HASH);
    };
    expect(await boot(port, latestDatabase())).toStrictEqual(REFUSED);
  });

  it('[対照] ポートが使用中の時は、公開の記録が在っても、今の字と番号で止まる', async () => {
    const port = await holdPort();
    leaveSession(port);
    const seen = await boot(port, latestDatabase());
    expect({ ...seen, first: h.state.lines[0], refusal: refusal() }).toStrictEqual({
      ...REFUSED,
      exits: [1],
      first: `Port ${port} is already in use`,
      refusal: '',
    });
  });

  it('[対照] データベースが壊れている時は、公開の記録が在っても、今の字と番号で止まる', async () => {
    const port = await freePort();
    leaveSession(port);
    h.state.databaseError = Object.assign(new Error('simulated database failure'), {
      code: 'CM_DB_MIGRATION_FAILED',
    });
    const seen = await boot(port, path.join(ownDir(), 'data', 'cm.db'));
    expect({
      ...seen,
      headlines: h.state.lines.filter((line) => line === DATABASE_HEADLINE).length,
      refusal: refusal(),
    }).toStrictEqual({ ...REFUSED, headlines: 1, refusal: '' });
  });

  it('CM_AUTH_SCOPE が起動の途中で remote-only に変わった時は、変わった後の値で判定して開かない', async () => {
    const port = await freePort();
    leaveSession(port);
    h.state.onPrepare = () => void vi.stubEnv('CM_AUTH_SCOPE', 'remote-only');
    expect(await boot(port, latestDatabase(), { CM_AUTH_TOKEN_HASH: HASH })).toStrictEqual(REFUSED);
  });

  it('一時の置き場の外を指した誤りは、断りや番号に変わらずに外へ出る', async () => {
    const seen = await boot(await freePort(), latestDatabase(), {
      CM_REMOTE_SHARED_DIR: '/nonexistent-5021/shared',
    });
    expect(seen).toStrictEqual({
      settled: true,
      listens: [],
      exits: [],
      escaped: ['RemoteTestPathError'],
    });
  });
});
