/**
 * Issue #5021: what an outsider reaches through a session that was left open,
 * with a server started on its port without authentication.
 *
 * The real `server.ts` runs inside this worker, behind the fences, on a real
 * HTTP listener; Next is a fake that answers 200. In place of Tailscale, a relay
 * makes one request, without a token, to the address the session's record names.
 * The whole of `resource-cleanup` is a fake: the real one signals processes of
 * this machine.
 *
 * @vitest-environment node
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import type { Server } from 'node:http';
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

const h = vi.hoisted(() => ({
  /** Every server made through `http`, so that each one is closed at the end. */
  servers: [] as unknown[],
}));

vi.mock('next', () => ({
  default: () => ({
    prepare: async () => {},
    getRequestHandler: () => async (_request: unknown, response: { end: (text: string) => void }) => {
      response.end('fake page');
    },
  }),
}));
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  const createServer = (...args: unknown[]): unknown => {
    const server = Reflect.apply(actual.createServer, actual, args) as unknown;
    h.servers.push(server);
    return server;
  };
  return { ...actual, createServer, default: { ...actual, createServer } };
});
vi.mock('@/lib/ws-server', () => ({
  setupWebSocket: vi.fn(),
  closeWebSocket: vi.fn(),
  stampIngress: vi.fn(),
}));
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

const SETTLE_LIMIT_MS = 30_000;
const RELAY_LIMIT_MS = 5_000;
const FAR_FUTURE = 4_102_444_800_000;
const SERVE_KEY = 'fake-node.example-tailnet.ts.net:443/';

let fences: StartupFences;

const sharedDir = (): string => path.join(fences.root, 'shared-5021');
const ownDir = (): string => path.join(fences.home, '.commandmate');
const recordPath = (): string => path.join(ownDir(), 'remote.json');

beforeEach(() => {
  h.servers.length = 0;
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
    await Promise.all(
      (h.servers as Server[]).map(
        (server) =>
          new Promise<void>((resolve) => {
            // The callback also runs, with an error, for one that never listened.
            server.close(() => resolve());
            server.closeAllConnections();
          })
      )
    );
    closeOpenTestDatabases();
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

/** A port the system chose, free a moment ago, and never one of the real servers'. */
async function freePort(): Promise<number> {
  for (;;) {
    const probe = net.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const { port } = probe.address() as net.AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    if (port !== 3000 && port !== 60301) return port;
  }
}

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

/** The record an earlier `remote` left while Tailscale still forwards to the port. */
function leaveSession(port: number): void {
  const provider = 'tailscale-serve';
  const url = 'https://fake-session.example.invalid';
  const record = {
    schemaVersion: 1,
    provider,
    url,
    startedAt: '2026-12-28T00:00:00.000Z',
    expiresAt: FAR_FUTURE,
    pairing: { filePath: path.join(ownDir(), 'remote-pairing.json'), expiresAt: FAR_FUTURE },
    handle: {
      provider,
      url,
      owned: { pid: null, revert: { [SERVE_KEY]: `http://127.0.0.1:${port}` } },
      preexisting: null,
    },
    server: { pid: null, port, remoteIngressPort: null },
    authScope: 'all',
  };
  fs.writeFileSync(recordPath(), JSON.stringify(record));
}

/** One request without a token to where the record says the session leads. */
function relayOnce(): Promise<string> {
  const record = JSON.parse(fs.readFileSync(recordPath(), 'utf8')) as {
    handle: { owned: { revert: Record<string, string> } };
  };
  const upstream = new URL(record.handle.owned.revert[SERVE_KEY]);
  return new Promise((resolve) => {
    const socket = net.connect(Number(upstream.port), upstream.hostname);
    let answer = '';
    const finish = (result: string): void => {
      clearTimeout(limit);
      socket.destroy();
      resolve(result);
    };
    const limit = setTimeout(() => finish('答えが無い'), RELAY_LIMIT_MS);
    socket.on('connect', () => {
      socket.write('GET / HTTP/1.1\r\nHost: fake-session.example.invalid\r\nConnection: close\r\n\r\n');
    });
    socket.on('data', (chunk) => {
      answer += chunk.toString('latin1');
    });
    socket.on('error', () => finish('つながらない'));
    socket.on('end', () => finish(answer.split('\r\n')[0].split(' ')[1] ?? '答えが無い'));
  });
}

const PROCESS_EVENTS = ['SIGTERM', 'SIGINT', 'uncaughtException', 'unhandledRejection'] as const;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Reached {
  settled: boolean;
  exits: number[];
  outsider: string;
}

/** Start `server.ts` on the port, then come in from outside once. */
async function startAndComeIn(port: number, file: string): Promise<Reached> {
  const environment: Record<string, string | undefined> = {
    CM_BIND: '127.0.0.1',
    CM_PORT: String(port),
    CM_DB_PATH: file,
    CM_AUTH_TOKEN_HASH: undefined,
    CM_AUTH_SCOPE: undefined,
    CM_REMOTE_INGRESS_PORT: undefined,
    CM_REMOTE_PAIRING_FILE: undefined,
    CM_REMOTE_SHARED_DIR: sharedDir(),
    CM_AUTO_YES_SHUTDOWN_RECORD_PATH: path.join(fences.root, 'auto-yes-shutdown.json'),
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
    WORKTREE_REPOS: undefined,
  };
  for (const [key, value] of Object.entries(environment)) vi.stubEnv(key, value);

  const seen: Reached = { settled: false, exits: [], outsider: '' };
  const listenersOf = (event: string): Array<(...args: unknown[]) => void> =>
    process.listeners(event as 'SIGTERM') as unknown as Array<(...args: unknown[]) => void>;
  const before = new Map(PROCESS_EVENTS.map((event) => [event, listenersOf(event)]));

  vi.resetModules();
  for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    seen.exits.push(code ?? 0);
  }) as never);
  try {
    await import('../../server');
    const deadline = Date.now() + SETTLE_LIMIT_MS;
    const started = (): boolean =>
      listenersOf('SIGTERM').length > (before.get('SIGTERM')?.length ?? 0) &&
      (h.servers as Server[]).some((server) => server.listening);
    while (Date.now() < deadline) {
      if (seen.exits.length > 0 || started()) {
        seen.settled = true;
        break;
      }
      await pause(5);
    }
    seen.outsider = await relayOnce();
  } finally {
    for (const [event, known] of before) {
      process.removeAllListeners(event);
      for (const listener of known) process.on(event as 'SIGTERM', listener);
    }
    vi.restoreAllMocks();
  }
  return seen;
}

describe('残った公開の先に、認証の無いサーバーを開かない (Issue #5021)', () => {
  it('[先に赤] 公開の向き先へ合言葉なしでつないでも届かず、サーバーは 78 で止まる', async () => {
    const port = await freePort();
    leaveSession(port);
    expect(await startAndComeIn(port, latestDatabase())).toStrictEqual({
      settled: true,
      exits: [78],
      outsider: 'つながらない',
    });
  });
});
