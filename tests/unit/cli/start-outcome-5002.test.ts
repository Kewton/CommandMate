/**
 * Issue #5002: startup outcomes of the CLI entries.
 *
 * The entry points and their decisions run for real. The child launch, the
 * listening probe, liveness, fetch, the browser, the publish provider and the
 * config location are fakes driven by one scene per row on a fake clock. Three
 * rows under `start --daemon` use a real child process on a free ephemeral
 * port to cover the boundaries that mocks cannot show.
 *
 * Ctrl+C is never a real signal: the rows call only the SIGINT listeners the
 * command added, at a time set on the fake clock.
 *
 * Everything lives under os.tmpdir() and is restored or removed after each
 * test, including on failure.
 *
 * @vitest-environment node
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import type { ChildProcess, SpawnOptions, SpawnSyncReturns } from 'node:child_process';
import { defineTableTest, type TableRegister, type TableRow } from '../../helpers/table-test';
import {
  MAIN_ENTRIES,
  START_SCENES,
  expectedObservation,
  remoteOutcomeOracle,
  startOutcomeOracle,
  type MainEntry,
  type StartEntry,
  type StartOutcomeObservation,
  type StartScene,
} from './start-outcome-5002.oracle';

interface SceneSpec {
  listenAfterMs: number | null;
  exitAfterMs: number | null;
  otherProcess?: boolean;
}

interface StartResultShape {
  ok: boolean;
  exitCode: number;
  url?: string;
  pid?: number;
  foreground?: boolean;
  outcome?: string;
}

interface StartCallRecord {
  options: unknown;
  waitOptions: unknown;
  argsLength: number;
  result?: StartResultShape;
}

interface ConsoleEvent {
  stream: 'stdout' | 'stderr';
  text: string;
  time: number;
}

interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

interface WaitCall {
  host: string;
  port: number;
  options: WaitOptions | undefined;
  time: number;
}

interface PortCall {
  host: string;
  port: number;
  time: number;
}

interface SecurityEventLike {
  command?: string;
  action?: string;
  details?: string;
}

interface FetchCall {
  url: string;
  time: number;
}

interface NpxSpawnResult {
  success: boolean;
  status: number | null;
  error?: string;
}

interface SpawnEvent {
  env: NodeJS.ProcessEnv;
  pairingFilePresent: boolean;
}

/** Places where the fakes can hold the command until a time on the fake clock. */
type HoldPoint =
  | 'start-precheck'
  | 'port-check'
  | 'server-probe'
  | 'remote-probe'
  | 'identity-check'
  | 'stop';

interface HoldSpec {
  answerAfterMs: number;
  /** Ctrl+C at these times after the hold began. */
  pressAtMs?: readonly number[];
  /** Ctrl+C right after the answer was given, before the command reads it. */
  pressOnAnswer?: boolean;
}

interface CtrlCPress {
  place: string;
  spawned: number;
  identityChecks: number;
  handler: 'called' | '受け手なし';
}

interface PairingFileSnapshot {
  path: string;
  mode: number;
  body: unknown;
}

interface ProviderStartRecord {
  time: number;
  sigintAdded: number;
  pairing: PairingFileSnapshot | null;
}

const h = vi.hoisted(() => ({
  world: null as TestWorld | null,
  actualSpawn: null as unknown as (
    command: string,
    args: readonly string[],
    options: SpawnOptions
  ) => ChildProcess,
  actualSpawnSync: null as unknown as typeof import('node:child_process').spawnSync,
  actualWaitForServer: null as unknown as (
    host: string,
    port: number,
    options?: WaitOptions
  ) => Promise<boolean>,
  actualIsPortInUse: null as unknown as (
    host: string,
    port: number,
    timeoutMs?: number
  ) => Promise<boolean>,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  h.actualSpawn = actual.spawn as unknown as typeof h.actualSpawn;
  h.actualSpawnSync = actual.spawnSync as unknown as typeof h.actualSpawnSync;
  return {
    ...actual,
    spawn: ((command: string, args: readonly string[], options?: SpawnOptions) => {
      if (h.world && h.world.mode === 'real-child' && command === 'npm') {
        return h.world.spawnRealNpm(options ?? {});
      }
      if (h.world && command === 'npm') {
        return h.world.handleNpmSpawn(options ?? {});
      }
      return actual.spawn(command, args as string[], options ?? {});
    }) as unknown as typeof actual.spawn,
    spawnSync: ((command: string, args: readonly string[]) => {
      if (h.world) return h.world.handleSpawnSync(command, args ?? []);
      return {
        pid: 1,
        output: [],
        stdout: '',
        stderr: '',
        status: 1,
        signal: null,
      } as SpawnSyncReturns<string>;
    }) as unknown as typeof actual.spawnSync,
  };
});

vi.mock('../../../src/cli/utils/security-logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/security-logger')>();
  return {
    ...actual,
    logSecurityEvent: (event: unknown): void => {
      h.world?.securityEvents.push(event as SecurityEventLike);
    },
    maskSensitiveData: (value: string | undefined): string | undefined => value,
  };
});

vi.mock('../../../src/cli/utils/install-context', () => ({
  getConfigDir: (): string => h.world!.configDir,
  ensureConfigDir: (): string => h.world!.configDir,
  isGlobalInstall: (): boolean => h.world?.isGlobalInstall ?? true,
  isNpxExecution: (): boolean => h.world?.isNpxExecution ?? false,
}));

vi.mock('../../../src/cli/utils/env-setup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/env-setup')>();
  return {
    ...actual,
    getEnvPath: (issueNo?: number): string => h.world!.envPathFor(issueNo),
    getPidFilePath: (issueNo?: number): string => h.world!.pidPathFor(issueNo),
    getPidsDir: (): string => join(h.world!.configDir, 'pids'),
  };
});

vi.mock('../../../src/cli/utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/paths')>();
  return {
    ...actual,
    getPackageRoot: (): string => h.world!.packageRoot,
    getPackageJsonPath: (): string => h.world!.packageJsonFile,
    getServerLogPath: (issueNo?: number): string => h.world!.serverLogPathFor(issueNo),
  };
});

vi.mock('../../../src/cli/utils/package-info', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/package-info')>();
  return {
    ...actual,
    readPackageVersion: (): string => h.world!.installedVersion,
  };
});

vi.mock('../../../src/cli/utils/prompt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/prompt')>();
  return {
    ...actual,
    isInteractive: (): boolean => h.world?.interactive ?? true,
    confirm: async (): Promise<boolean> => true,
    closeReadline: (): void => undefined,
  };
});

vi.mock('../../../src/cli/utils/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/browser')>();
  return {
    ...actual,
    shouldOpenBrowser: (): boolean => h.world?.shouldOpenBrowser ?? true,
    openBrowser: (url: string): void => {
      h.world?.browserOpens.push(url);
    },
  };
});

vi.mock('../../../src/cli/utils/preflight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/preflight')>();
  return {
    ...actual,
    PreflightChecker: class {
      async checkAll(): Promise<{ success: boolean; results: unknown[] }> {
        return { success: true, results: [] };
      }
      static getInstallHint(name: string): string {
        return `Install ${name}`;
      }
    },
  };
});

vi.mock('../../../src/cli/commands/init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/init')>();
  return {
    ...actual,
    runInit: async (): Promise<{ ok: boolean; exitCode: number }> => ({
      ok: true,
      exitCode: 0,
    }),
  };
});

vi.mock('../../../src/cli/utils/worktree-servers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/worktree-servers')>();
  return {
    ...actual,
    listRunningWorktreeServers: async (): Promise<number[]> => [],
  };
});

vi.mock('../../../src/cli/utils/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/api-client')>();
  return {
    ...actual,
    resolveAuthToken: (): string | undefined => undefined,
  };
});

vi.mock('../../../src/cli/utils/npm-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/npm-runner')>();
  return {
    ...actual,
    viewLatestVersion: (): { success: boolean; version?: string } => ({
      success: true,
      version: h.world!.latestVersion,
    }),
    installGlobalLatest: (): { success: boolean; permissionDenied: boolean } => {
      h.world!.upgradeInstalledVersion();
      return { success: true, permissionDenied: false };
    },
    findGlobalInstallation: (): null => null,
  };
});

vi.mock('../../../src/cli/utils/npx-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/npx-runner')>();
  return {
    ...actual,
    warmNpxLatest: (): { success: boolean; version?: string } => ({
      success: true,
      version: h.world!.latestVersion,
    }),
    spawnNpxDaemon: (): NpxSpawnResult => h.world!.handleNpxSpawnDaemon(),
  };
});

vi.mock('../../../src/lib/app-update/update-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/app-update/update-lock')>();
  return {
    ...actual,
    releaseUpdateLock: (): void => {
      if (h.world) h.world.lockReleases += 1;
    },
  };
});

vi.mock('dotenv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dotenv')>();
  return {
    ...actual,
    config: (options?: Parameters<typeof actual.config>[0]) =>
      actual.config({ ...(options ?? {}), quiet: true } as Parameters<typeof actual.config>[0]),
  };
});

vi.mock('../../../src/cli/utils/process-inspector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/process-inspector')>();
  return {
    ...actual,
    getProcessStartTime: (): null => null,
  };
});

vi.mock('../../../src/cli/utils/process-inspect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/process-inspect')>();
  return {
    ...actual,
    describeListeners: (): null => null,
    describeProcess: (): null => null,
    findListeningPids: (): number[] => [],
    isExitedState: (state: string): boolean => state === 'Z' || state === 'X' || state === 'x',
    isZombieProcess: (): boolean => false,
    listProcessGroupStates: (): null => null,
  };
});

vi.mock('../../../src/cli/utils/pid-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/pid-manager')>();
  class PatchedPidManager extends actual.PidManager {
    isProcessRunning(): boolean {
      const world = h.world;
      if (world && world.mode === 'model') {
        return world.recordedRunning(this.readState());
      }
      return super.isProcessRunning();
    }
  }
  return { ...actual, PidManager: PatchedPidManager };
});

vi.mock('../../../src/cli/utils/server-ready', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/server-ready')>();
  h.actualWaitForServer = actual.waitForServer as unknown as typeof h.actualWaitForServer;
  h.actualIsPortInUse = actual.isPortInUse as unknown as typeof h.actualIsPortInUse;
  return {
    ...actual,
    waitForServer: ((host: string, port: number, options?: WaitOptions) => {
      const world = h.world!;
      if (world.mode === 'real-child') {
        return h.actualWaitForServer(host, port, options);
      }
      return world.fakeWaitForServer(host, port, options);
    }) as unknown as typeof actual.waitForServer,
    isPortInUse: ((host: string, port: number, timeoutMs?: number) => {
      const world = h.world!;
      if (world.mode === 'real-child') {
        return h.actualIsPortInUse(host, port, timeoutMs);
      }
      if (world.generation === 0 && world.holds['port-check'] !== undefined) {
        return world.holdThen('port-check', () => world.fakeIsPortInUse(host, port));
      }
      return Promise.resolve(world.fakeIsPortInUse(host, port));
    }) as unknown as typeof actual.isPortInUse,
  };
});

vi.mock('../../../src/cli/utils/server-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/server-identity')>();
  return {
    ...actual,
    verifyLaunchedServer: (): Promise<{ ok: true } | { ok: false; reason: string }> => {
      const world = h.world!;
      world.identityChecks += 1;
      if (world.holds['identity-check'] !== undefined) {
        return world.holdThen('identity-check', () => world.identityVerdict());
      }
      return Promise.resolve(world.identityVerdict());
    },
  };
});

vi.mock('../../../src/cli/utils/qr-terminal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/qr-terminal')>();
  return {
    ...actual,
    formatQrForTerminal: (): null => null,
  };
});

vi.mock('../../../src/lib/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/remote')>();
  return {
    ...actual,
    detectRemoteProviders: async (): Promise<unknown[]> => {
      const world = h.world!;
      return [
        {
          provider: {
            id: 'tailscale-serve',
            detect: async (): Promise<{ available: boolean; ready: boolean }> => ({
              available: true,
              ready: true,
            }),
            start: async (): Promise<unknown> => {
              world.publishCount += 1;
              world.recordProviderStart();
              if (world.providerFailure !== null) throw new Error(world.providerFailure);
              return {
                provider: 'tailscale-serve',
                url: 'https://stub-5002.example-tailnet.ts.net',
                owned: { pid: null, revert: null },
                preexisting: null,
              };
            },
            stop: async (): Promise<{
              reverted: boolean;
              skipped: string[];
              warnings: string[];
            }> => ({
              reverted: true,
              skipped: [],
              warnings: [],
            }),
          },
          detection: { available: true, ready: true },
        },
      ];
    },
    createRemoteProviders: (): unknown[] => [
      {
        id: 'tailscale-serve',
        stop: async (handle: unknown): Promise<unknown> => {
          h.world!.providerStops.push(handle);
          return { reverted: true, skipped: [], warnings: [] };
        },
      },
    ],
    findFreeLoopbackPort: async (): Promise<number> => {
      const world = h.world!;
      if (world.ingressPortFailure !== null) throw new Error(world.ingressPortFailure);
      return world.ingressPort;
    },
  };
});

vi.mock('../../../src/lib/security/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/security/auth')>();
  return {
    ...actual,
    generateToken: (): string => {
      const token = actual.generateToken();
      h.world?.secrets.push(token);
      return token;
    },
  };
});

vi.mock('../../../src/lib/security/pairing-code', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/security/pairing-code')>();
  return {
    ...actual,
    createPairingHandoff: (options?: Parameters<typeof actual.createPairingHandoff>[0]) => {
      const created = actual.createPairingHandoff(options);
      h.world?.secrets.push(created.code);
      return created;
    },
  };
});

vi.mock('../../../src/cli/utils/health-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/health-check')>();
  return {
    ...actual,
    waitForReady: async (...args: Parameters<typeof actual.waitForReady>) => {
      if (h.world) h.world.waitForReadyCalls.push({ args });
      return actual.waitForReady(...args);
    },
  };
});

vi.mock('../../../src/cli/commands/start', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/start')>();
  return {
    ...actual,
    runStart: async (...args: unknown[]) => {
      const world = h.world!;
      const [options, waitOptions] = args as [unknown, unknown?];
      const record: StartCallRecord = {
        options,
        waitOptions,
        argsLength: args.length,
      };
      world.startCalls.push(record);
      world.onStartEntered?.();
      const realRun = actual.runStart as unknown as (
        startOptions: unknown,
        waitArg?: unknown
      ) => Promise<StartResultShape>;
      const result =
        args.length > 1 ? await realRun(options, waitOptions) : await realRun(options);
      record.result = result;
      return result;
    },
  };
});

// Issue #5021: a start looks for sessions `commandmate remote` left open. None here; the rest of
// the module is real, because `remote` keeps its own record through it.
vi.mock('../../../src/cli/utils/remote-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/remote-state')>()),
  inspectRemoteRecords: () => [],
}));

import { runRemoteUp } from '../../../src/cli/commands/remote';
import { quickstartCommand } from '../../../src/cli/commands/quickstart';
import { updateCommand } from '../../../src/cli/commands/update';
import { runStart } from '../../../src/cli/commands/start';
import { ExitCode, type StartOptions, type UpdateOptions } from '../../../src/cli/types';
import { DaemonManager } from '../../../src/cli/utils/daemon';

const BASE_TIME = Date.UTC(2026, 11, 27, 0, 0, 0);
const FAKE_PORT = 39471;
const FAKE_INGRESS_PORT = 39499;
const FAKE_PID_BASE = 42000;
const FAKE_PID = FAKE_PID_BASE + 1;
const OLD_PID = 41001;
const OTHER_PID = 43001;
const MAX_UPDATE_RETRIES = 20_000;
const MAX_IDLE_TURNS = 500;
const FAKE_LOG_REASON = 'FAKE_LOG_REASON: server exited during startup (Issue #5002)';
const OLD_LOG_LINE = 'OLD_RUN_LINE: previous startup failure must not be shown';
const FAKE_DISPLAY_LOG_PATH = '/fake-commandmate/logs/server.log';
const SUCCESS_START_LINES: readonly string[] = [
  '[INFO] Starting Main server in background...',
  `[INFO] Starting server at http://127.0.0.1:${FAKE_PORT}`,
  `[INFO] Server log: ${FAKE_DISPLAY_LOG_PATH}`,
  `[✓] Main server started in background (PID: ${FAKE_PID})`,
  `[INFO] URL: http://127.0.0.1:${FAKE_PORT}`,
];
const FINAL_STARTING_MESSAGE = `Main server is still starting (PID: ${FAKE_PID}). It has NOT been confirmed to be usable yet.`;

const SCENE_SPECS: Record<StartScene, SceneSpec> = {
  'opens-now': { listenAfterMs: 0, exitAfterMs: null },
  'opens-after-40s': { listenAfterMs: 40_000, exitAfterMs: null },
  'exits-before-open': { listenAfterMs: null, exitAfterMs: 2_000 },
  'exits-after-40s': { listenAfterMs: null, exitAfterMs: 40_000 },
  'other-process-answers': { listenAfterMs: 0, exitAfterMs: 0, otherProcess: true },
  'stays-alive': { listenAfterMs: null, exitAfterMs: null },
};

const ENTRY_LABEL: Record<MainEntry, string> = {
  'start-daemon': 'start --daemon',
  quickstart: '引数なし',
  update: 'update',
};

const SCENE_LABEL: Record<StartScene, string> = {
  'opens-now': 'すぐ開く',
  'opens-after-40s': '40 秒後に開く',
  'exits-before-open': '開く前に終わる',
  'exits-after-40s': '40 秒生きてから開かずに終わる',
  'other-process-answers': '別のプロセスが答え、起こした方は終わっている',
  'stays-alive': 'ずっと開かず生きている',
};

const REMOTE_ENV_KEYS = [
  'CM_AUTH_TOKEN_HASH',
  'CM_AUTH_EXPIRE',
  'CM_REMOTE_PAIRING_FILE',
  'CM_AUTH_SCOPE',
  'CM_REMOTE_INGRESS_PORT',
] as const;

const START_ENV_KEYS = [
  'CM_PORT',
  'CM_BIND',
  'MCBD_PORT',
  'MCBD_BIND',
  'CM_AUTH_TOKEN_HASH',
  'CM_AUTH_EXPIRE',
  'CM_HTTPS_CERT',
  'CM_HTTPS_KEY',
  'CM_ALLOW_HTTP',
  'CM_ALLOWED_IPS',
  'CM_TRUST_PROXY',
  'CM_REMOTE_PAIRING_FILE',
  'CM_REMOTE_INGRESS_PORT',
  'CM_AUTH_SCOPE',
  'CM_LAUNCHED_BY',
  'CM_ROOT_DIR',
  'CM_AUTH_TOKEN',
  'CM_ISSUE_NO',
  'CM_DB_PATH',
] as const;

const ORIGINAL_ENV: NodeJS.ProcessEnv = { ...process.env };
const ORIGINAL_DAEMON_STOP = DaemonManager.prototype.stop;
const roots: string[] = [];
const worlds: TestWorld[] = [];
/** SIGINT listeners in place before the test; only later ones are ever called or removed. */
let sigintBefore: ReturnType<typeof process.rawListeners> = [];

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function addedSigintListeners(): Array<(signal: NodeJS.Signals) => void> {
  return process
    .rawListeners('SIGINT')
    .filter((listener) => !sigintBefore.includes(listener))
    .map((listener) => listener as (signal: NodeJS.Signals) => void);
}

function formatArgs(args: unknown[]): string {
  return args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ');
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function linesFromEvents(events: readonly ConsoleEvent[], world: TestWorld): string[] {
  return events.flatMap((event) =>
    stripAnsi(event.text)
      .split('\n')
      .map((line) => line.split(world.logPath).join(FAKE_DISPLAY_LOG_PATH))
  );
}

function spawnSyncResult(partial: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> {
  return {
    pid: 1,
    output: [],
    stdout: '',
    stderr: '',
    status: 0,
    signal: null,
    ...partial,
  } as SpawnSyncReturns<string>;
}

function esrchError(): NodeJS.ErrnoException {
  const error = new Error('kill ESRCH') as NodeJS.ErrnoException;
  error.code = 'ESRCH';
  return error;
}

function makeResponse(status: number, contentType: string, body: unknown = {}): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    type: 'basic',
    headers: {
      get: (name: string): string | null =>
        name.toLowerCase() === 'content-type' ? contentType : null,
    },
    json: async (): Promise<unknown> => body,
  } as unknown as Response;
}

function makeReadyResponse(): Response {
  return makeResponse(200, 'application/json', { success: true });
}

function makeConnRefusedError(): TypeError {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), {
      code: 'ECONNREFUSED',
    }),
  });
}

function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function resetEnvForWorld(): void {
  restoreEnv(ORIGINAL_ENV);
  for (const key of START_ENV_KEYS) delete process.env[key];
}

function pickRemoteEnv(): Record<string, string | undefined> {
  const picked: Record<string, string | undefined> = {};
  for (const key of REMOTE_ENV_KEYS) picked[key] = process.env[key];
  return picked;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function processLstart(pid: number): string {
  if (pid <= 0) return '';
  try {
    const result = h.actualSpawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
    });
    if (result.error) return '';
    return String(result.stdout ?? '').trim().replace(/ +/g, ' ');
  } catch {
    return '';
  }
}

class TestWorld {
  readonly root: string;
  readonly configDir: string;
  readonly packageRoot: string;
  readonly mainEnvFile: string;
  readonly mainPidFile: string;
  readonly packageJsonFile: string;
  readonly logPath: string;
  readonly pairingPath: string;
  readonly childPidFile: string;
  readonly previousLogContent: string;

  mode: 'model' | 'real-child' = 'model';
  scene: SceneSpec;

  stdout: string[] = [];
  stderr: string[] = [];
  consoleEvents: ConsoleEvent[] = [];
  exitCalls: number[] = [];
  exitCallTimes: number[] = [];
  stopCalls = 0;
  publishCount = 0;
  browserOpens: string[] = [];
  securityEvents: SecurityEventLike[] = [];
  waitForServerCalls: WaitCall[] = [];
  portInUseCalls: PortCall[] = [];
  fetchCalls: FetchCall[] = [];
  waitForReadyCalls: Array<{ args: unknown[] }> = [];
  startCalls: StartCallRecord[] = [];
  spawnEvents: SpawnEvent[] = [];
  livenessCheckTimes: number[] = [];
  lockReleases = 0;

  generation = 0;
  spawnTime = 0;
  currentPid = 0;
  stoppedBySignal = false;

  oldPid = OLD_PID;
  oldRunning = false;
  oldListening = false;
  oldAuth = false;
  oldBind = '127.0.0.1';
  oldPort = FAKE_PORT;

  mainPort = FAKE_PORT;
  ingressPort = FAKE_INGRESS_PORT;
  ingressListening = false;
  existingListener = false;
  identityOk = true;

  latestVersion = '1.0.0';
  installedVersion = '0.9.0';
  interactive = true;
  shouldOpenBrowser = true;
  isGlobalInstall = true;
  isNpxExecution = false;

  logLinesAfterSpawn: string[] = [FAKE_LOG_REASON];
  replaceLogWithOldOnSpawn = false;
  unlinkLogOnSpawn = false;
  afterLogWrite: ((world: TestWorld) => void) | null = null;
  onStartEntered: (() => void) | null = null;
  customFetch: ((world: TestWorld, url: string, init?: RequestInit) => Promise<Response>) | null =
    null;

  realChildMode: 'open' | 'exit' | 'npm-dies' | null = null;
  realChildScript = '';
  realChildren: Array<{ pid: number; start: string }> = [];

  npxSpawnResult: NpxSpawnResult | null = null;
  npxRelaunch = false;

  finishTime = BASE_TIME;

  holds: Partial<Record<HoldPoint, HoldSpec>> = {};
  activeHold: string | null = null;
  pendingProbes = 0;
  identityChecks = 0;
  afterSpawn: Array<{ ms: number; run: () => void }> = [];
  presses: CtrlCPress[] = [];
  pressTimes: number[] = [];
  stopCallTimes: number[] = [];
  /** The PID on record each time stop() was called: the server it was asked to stop. */
  stopTargets: Array<number | null> = [];
  stopsFinished = 0;
  /** Replaces the answer of stop(); the real cleanup still runs. */
  stopAnswer: boolean | null = null;
  providerStarts: ProviderStartRecord[] = [];
  /** The handle passed to each Provider stop(). */
  providerStops: unknown[] = [];
  providerFailure: string | null = null;
  ingressPortFailure: string | null = null;
  otherRunning = false;
  otherPort = FAKE_PORT;
  /** Every token and pairing code made during the run, in plaintext. */
  secrets: string[] = [];

  constructor(root: string, scene: StartScene) {
    this.root = root;
    this.configDir = join(root, 'config');
    this.packageRoot = join(root, 'package');
    this.mainEnvFile = join(this.configDir, '.env');
    this.mainPidFile = join(this.configDir, '.commandmate.pid');
    this.packageJsonFile = join(this.configDir, 'package.json');
    this.logPath = join(this.configDir, 'logs', 'server.log');
    this.pairingPath = join(this.configDir, 'remote-pairing.json');
    this.childPidFile = join(root, 'real-child.pid');
    this.scene = SCENE_SPECS[scene];
    this.identityOk = !this.scene.otherProcess;
    this.previousLogContent = `\n=== 2020-01-01T00:00:00.000Z commandmate start --daemon (npm run start) ===\n${OLD_LOG_LINE}\n`;

    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.packageRoot, { recursive: true, mode: 0o700 });
    this.writeMainEnv(
      `CM_ROOT_DIR=${join(root, 'repos')}\nCM_PORT=${FAKE_PORT}\nCM_BIND=127.0.0.1\n`
    );
    mkdirSync(join(this.configDir, 'logs'), { recursive: true, mode: 0o700 });
    writeFileSync(this.logPath, this.previousLogContent);
    writeFileSync(this.packageJsonFile, JSON.stringify({ name: 'commandmate', version: '0.9.0' }));
    process.env.CM_SERVER_MARK_BASE = join(root, 'mark-base-is-a-file');
    writeFileSync(process.env.CM_SERVER_MARK_BASE, 'not a directory');
  }

  writeMainEnv(content: string): void {
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.mainEnvFile, content);
  }

  writeIssueEnv(issueNo: number, content: string): void {
    const envDir = join(this.configDir, 'envs');
    mkdirSync(envDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(envDir, `${issueNo}.env`), content);
  }

  envPathFor(issueNo?: number): string {
    if (issueNo === undefined) return this.mainEnvFile;
    const envDir = join(this.configDir, 'envs');
    mkdirSync(envDir, { recursive: true, mode: 0o700 });
    return join(envDir, `${issueNo}.env`);
  }

  pidPathFor(issueNo?: number): string {
    if (issueNo === undefined) return this.mainPidFile;
    const pidsDir = join(this.configDir, 'pids');
    mkdirSync(pidsDir, { recursive: true, mode: 0o700 });
    return join(pidsDir, `${issueNo}.pid`);
  }

  serverLogPathFor(issueNo?: number): string {
    return join(
      this.configDir,
      'logs',
      issueNo === undefined ? 'server.log' : `server-${issueNo}.log`
    );
  }

  allOutput(): string {
    return [...this.stdout, ...this.stderr].join('\n');
  }

  lastExitCode(): number {
    if (this.exitCalls.length === 0) {
      throw new Error('process.exit was not called');
    }
    return this.exitCalls[this.exitCalls.length - 1];
  }

  writeStateFile(pid: number, state: {
    port: number;
    bind: string;
    auth: boolean;
    version?: string;
  }): void {
    const body = {
      pid,
      port: state.port,
      bind: state.bind,
      protocol: 'http',
      auth: state.auth,
      startedAt: new Date(BASE_TIME - 3_600_000).toISOString(),
      ...(state.version !== undefined ? { version: state.version } : {}),
    };
    writeFileSync(this.mainPidFile, `${pid}\n${JSON.stringify(body)}\n`, { mode: 0o600 });
  }

  startOldServer(options: {
    listening?: boolean;
    auth?: boolean;
    bind?: string;
    port?: number;
    running?: boolean;
    version?: string;
  } = {}): void {
    const port = options.port ?? this.mainPort;
    const bind = options.bind ?? '127.0.0.1';
    this.oldRunning = options.running ?? true;
    this.oldListening = options.listening ?? false;
    this.oldAuth = options.auth ?? false;
    this.oldBind = bind;
    this.oldPort = port;
    this.writeStateFile(this.oldPid, {
      port,
      bind,
      auth: this.oldAuth,
      version: options.version,
    });
  }

  /** Another terminal stopped our server and started its own, on the same port by default. */
  replaceWithOtherServer(port: number = this.mainPort): void {
    this.stoppedBySignal = true;
    this.otherRunning = true;
    this.otherPort = port;
    this.identityOk = false;
    this.writeStateFile(OTHER_PID, { port, bind: '127.0.0.1', auth: false });
  }

  /** Another terminal ran `stop`: our server is gone, and so is its record. */
  stopFromOtherTerminal(): void {
    this.stoppedBySignal = true;
    unlinkSync(this.mainPidFile);
  }

  recordedPid(): number | null {
    if (!existsSync(this.mainPidFile)) return null;
    return parseInt(readFileSync(this.mainPidFile, 'utf8'), 10);
  }

  /** Hold the caller at `point` until the fake clock reaches the answer time. */
  holdThen<T>(point: HoldPoint, answer: () => T): Promise<T> {
    const spec = this.holds[point];
    if (spec === undefined) return Promise.resolve(answer());
    delete this.holds[point];
    this.activeHold = point;
    for (const ms of spec.pressAtMs ?? []) setTimeout(() => this.pressCtrlC(), ms);
    return new Promise((resolve) => {
      setTimeout(() => {
        resolve(answer());
        if (spec.pressOnAnswer) {
          this.activeHold = `${point}-answered`;
          this.pressCtrlC();
        }
        this.activeHold = null;
      }, spec.answerAfterMs);
    });
  }

  private place(): string {
    if (this.activeHold !== null) return this.activeHold;
    const call = this.startCalls[this.startCalls.length - 1];
    const starting = call !== undefined && call.result === undefined;
    return starting && this.generation > 0 && this.pendingProbes > 0 ? 'start-wait' : 'elsewhere';
  }

  /** Ctrl+C without a signal: call the listeners the command added, and nothing else. */
  pressCtrlC(): void {
    const added = addedSigintListeners();
    this.pressTimes.push(Date.now());
    this.presses.push({
      place: this.place(),
      spawned: this.generation,
      identityChecks: this.identityChecks,
      handler: added.length > 0 ? 'called' : '受け手なし',
    });
    for (const listener of added) listener.call(process, 'SIGINT');
  }

  /** The pairing file at the path the started server was given. */
  readPairingFile(): PairingFileSnapshot | null {
    const path = this.spawnEvents[this.spawnEvents.length - 1]?.env.CM_REMOTE_PAIRING_FILE;
    if (path === undefined) return null;
    try {
      return {
        path,
        mode: statSync(path).mode & 0o777,
        body: JSON.parse(readFileSync(path, 'utf8')) as unknown,
      };
    } catch {
      return null;
    }
  }

  recordProviderStart(): void {
    this.providerStarts.push({
      time: Date.now(),
      sigintAdded: addedSigintListeners().length,
      pairing: this.readPairingFile(),
    });
  }

  upgradeInstalledVersion(): void {
    this.installedVersion = this.latestVersion;
    writeFileSync(
      this.packageJsonFile,
      JSON.stringify({ name: 'commandmate', version: this.installedVersion })
    );
  }

  childAliveAt(time: number): boolean {
    if (this.generation === 0 || this.stoppedBySignal) return false;
    if (this.scene.exitAfterMs === null) return true;
    return time < this.spawnTime + this.scene.exitAfterMs;
  }

  mainListeningAt(time: number): boolean {
    if (this.existingListener) return true;
    if (this.otherRunning && this.otherPort === this.mainPort) return true;
    if (this.generation === 0) return this.oldListening;
    if (!this.scene.otherProcess && !this.childAliveAt(time)) return false;
    if (this.stoppedBySignal) return false;
    if (this.scene.listenAfterMs === null) return false;
    return time >= this.spawnTime + this.scene.listenAfterMs;
  }

  listeningAtPort(port: number, time: number): boolean {
    if (port === this.ingressPort) return this.ingressListening;
    if (port === this.mainPort) return this.mainListeningAt(time);
    return false;
  }

  nextListeningTime(port: number, now: number): number | null {
    if (port === this.ingressPort) return this.ingressListening ? now : null;
    if (port !== this.mainPort) return null;
    if (this.mainListeningAt(now)) return now;
    if (this.generation === 0 || this.stoppedBySignal || this.scene.listenAfterMs === null) {
      return null;
    }
    const at = this.spawnTime + this.scene.listenAfterMs;
    if (!this.scene.otherProcess && !this.childAliveAt(at)) return null;
    return at;
  }

  fakeIsPortInUse(host: string, port: number): boolean {
    this.portInUseCalls.push({ host, port, time: Date.now() });
    if (this.existingListener) return true;
    return this.listeningAtPort(port, Date.now());
  }

  async fakeWaitForServer(
    host: string,
    port: number,
    options?: WaitOptions
  ): Promise<boolean> {
    const now = Date.now();
    this.waitForServerCalls.push({
      host,
      port,
      options: options ? { ...options } : undefined,
      time: now,
    });
    const point = port === this.ingressPort ? 'remote-probe' : 'server-probe';
    const startReturned = this.startCalls[0]?.result !== undefined;
    if (startReturned && this.holds[point] !== undefined) {
      return this.holdThen(point, () => true);
    }
    this.pendingProbes += 1;
    try {
      return await this.probeUntil(port, now, options);
    } finally {
      this.pendingProbes -= 1;
    }
  }

  private async probeUntil(
    port: number,
    now: number,
    options: WaitOptions | undefined
  ): Promise<boolean> {
    const timeoutMs = options?.timeoutMs ?? 30_000;
    const deadline = now + timeoutMs;
    const next = this.nextListeningTime(port, now);
    if (next !== null && next <= deadline) {
      await delay(next - now);
      return this.listeningAtPort(port, Date.now());
    }
    await delay(deadline - now);
    return this.listeningAtPort(port, Date.now());
  }

  recordedRunning(state: { pid: number } | null): boolean {
    this.livenessCheckTimes.push(Date.now());
    if (state === null) return false;
    if (state.pid === this.oldPid) return this.oldRunning;
    if (state.pid === OTHER_PID) return this.otherRunning;
    if (state.pid === this.currentPid) return this.childAliveAt(Date.now());
    return false;
  }

  private pidAliveAt(pid: number, now: number): boolean {
    if (pid === this.oldPid) return this.oldRunning;
    if (pid === OTHER_PID) return this.otherRunning;
    if (pid === this.currentPid) return this.childAliveAt(now);
    return false;
  }

  fakeKill(pid: number, signal?: string | number): boolean {
    const numeric = typeof pid === 'number' ? pid : Number(pid);
    const abs = Math.abs(numeric);
    const now = Date.now();
    const alive = this.pidAliveAt(abs, now);
    const isProbe = signal === 0 || signal === '0';
    if (isProbe) {
      if (!alive) throw esrchError();
      return true;
    }
    if (!alive) throw esrchError();
    if (abs === this.oldPid) {
      this.oldRunning = false;
      this.oldListening = false;
      return true;
    }
    if (abs === OTHER_PID) {
      this.otherRunning = false;
      return true;
    }
    if (abs === this.currentPid) {
      this.stoppedBySignal = true;
      return true;
    }
    throw esrchError();
  }

  handleNpmSpawn(options: SpawnOptions): ChildProcess {
    this.generation += 1;
    this.spawnTime = Date.now();
    this.currentPid = FAKE_PID_BASE + this.generation;
    this.stoppedBySignal = false;

    const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
    const stdio = options.stdio;
    const fd = Array.isArray(stdio) && typeof stdio[1] === 'number' ? stdio[1] : null;
    if (fd !== null) {
      if (this.logLinesAfterSpawn.length > 0) {
        writeSync(fd, `${this.logLinesAfterSpawn.join('\n')}\n`);
      }
      if (this.replaceLogWithOldOnSpawn) {
        writeFileSync(this.logPath, this.previousLogContent);
      }
      if (this.unlinkLogOnSpawn) {
        try {
          unlinkSync(this.logPath);
        } catch {
          // Missing is the scenario.
        }
      }
    }
    this.afterLogWrite?.(this);
    this.spawnEvents.push({
      env,
      pairingFilePresent: existsSync(this.pairingPath),
    });
    for (const { ms, run } of this.afterSpawn) setTimeout(run, ms);

    const child: Record<string, unknown> = {
      pid: this.currentPid,
      unref: (): void => undefined,
      kill: (): boolean => false,
    };
    child.on = (): Record<string, unknown> => child;
    child.once = (): Record<string, unknown> => child;
    return child as unknown as ChildProcess;
  }

  spawnRealNpm(options: SpawnOptions): ChildProcess {
    const mode = this.realChildMode ?? 'open';
    const env: NodeJS.ProcessEnv = {
      ...(options.env ?? process.env),
      CM_FAKE_NPM_MODE: mode,
      CM_TEST_CHILD_PID_FILE: this.childPidFile,
    };
    const child = h.actualSpawn(process.execPath, [this.realChildScript], { ...options, env });
    if (typeof child.pid === 'number') {
      this.realChildren.push({ pid: child.pid, start: processLstart(child.pid) });
    }
    return child;
  }

  prepareRealChild(mode: 'open' | 'exit' | 'npm-dies', port: number): void {
    this.mode = 'real-child';
    this.realChildMode = mode;
    this.mainPort = port;
    this.writeMainEnv(
      `CM_ROOT_DIR=${join(this.root, 'repos')}\nCM_PORT=${port}\nCM_BIND=127.0.0.1\n`
    );
    const serverPath = join(this.root, 'fake-server.cjs');
    const npmPath = join(this.root, 'fake-npm.cjs');
    const serverScript = [
      "const http = require('http');",
      'const port = Number(process.env.CM_PORT);',
      "const bind = process.env.CM_BIND || '127.0.0.1';",
      "const host = bind === '0.0.0.0' ? '127.0.0.1' : bind;",
      "const server = http.createServer((req, res) => { res.statusCode = 200; res.end('ok'); });",
      'const listen = () => server.listen(port, host);',
      "if (process.env.CM_FAKE_NPM_MODE === 'npm-dies') {",
      '  const initialPpid = process.ppid;',
      '  const watcher = setInterval(() => {',
      '    if (process.ppid !== initialPpid) {',
      '      clearInterval(watcher);',
      '      setTimeout(listen, 200);',
      '    }',
      '  }, 10);',
      '} else {',
      '  listen();',
      '}',
      'setInterval(() => {}, 1000);',
      'setTimeout(() => process.exit(0), 60_000);',
    ].join('\n');
    const npmScript = [
      "const { spawn, spawnSync } = require('child_process');",
      "const fs = require('fs');",
      'const mode = process.env.CM_FAKE_NPM_MODE;',
      "if (mode === 'exit') {",
      `  fs.writeSync(2, ${JSON.stringify(`${FAKE_LOG_REASON}\n`)});`,
      '  process.exit(1);',
      '}',
      `const child = spawn(process.execPath, [${JSON.stringify(serverPath)}], { stdio: 'inherit', env: process.env });`,
      'if (process.env.CM_TEST_CHILD_PID_FILE) {',
      '  try {',
      "    const ps = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {",
      "      encoding: 'utf8',",
      "      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },",
      '    });',
      "    const start = String(ps.stdout || '').trim().replace(/ +/g, ' ');",
      '    fs.writeFileSync(process.env.CM_TEST_CHILD_PID_FILE, JSON.stringify({ pid: child.pid, start }));',
      '  } catch {}',
      '}',
      "if (mode === 'npm-dies') {",
      '  setTimeout(() => process.exit(0), 50);',
      '} else {',
      '  setInterval(() => {}, 1000);',
      '  setTimeout(() => process.exit(0), 60_000);',
      '}',
    ].join('\n');
    writeFileSync(serverPath, serverScript);
    writeFileSync(npmPath, npmScript);
    this.realChildScript = npmPath;
  }

  cleanupRealChildren(): void {
    const npmChildren = [...this.realChildren];
    let serverChild: { pid: number; start: string } | null = null;
    try {
      if (existsSync(this.childPidFile)) {
        const parsed = JSON.parse(readFileSync(this.childPidFile, 'utf8')) as {
          pid?: unknown;
          start?: unknown;
        };
        if (
          typeof parsed.pid === 'number' &&
          Number.isInteger(parsed.pid) &&
          parsed.pid > 0 &&
          typeof parsed.start === 'string' &&
          parsed.start !== ''
        ) {
          serverChild = { pid: parsed.pid, start: parsed.start };
        }
      }
    } catch {
      // Nothing left to read.
    }
    for (const child of npmChildren) {
      if (child.start === '' || processLstart(child.pid) !== child.start) continue;
      for (const target of [-child.pid, child.pid]) {
        try {
          process.kill(target, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
    if (
      serverChild !== null &&
      serverChild.start !== '' &&
      processLstart(serverChild.pid) === serverChild.start
    ) {
      try {
        process.kill(serverChild.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    this.realChildren = [];
  }

  handleSpawnSync(command: string, args: readonly string[]): SpawnSyncReturns<string> {
    if (command === 'npm' && args[0] === 'view') {
      return spawnSyncResult({ status: 0, stdout: `${this.latestVersion}\n` });
    }
    if (command === 'npm' && args[0] === 'install') {
      this.upgradeInstalledVersion();
      return spawnSyncResult({ status: 0, stdout: 'added 1 package\n' });
    }
    return spawnSyncResult({ status: 1, stderr: 'blocked in unit tests' });
  }

  handleFetch(url: string, init?: RequestInit): Promise<Response> {
    this.fetchCalls.push({ url, time: Date.now() });
    if (this.customFetch) return this.customFetch(this, url, init);
    if (this.mainListeningAt(Date.now())) return Promise.resolve(makeReadyResponse());
    return Promise.reject(makeConnRefusedError());
  }

  handleNpxSpawnDaemon(): NpxSpawnResult {
    if (this.npxSpawnResult !== null) return this.npxSpawnResult;
    if (!this.npxRelaunch) {
      return { success: false, status: 1, error: 'npx start failed' };
    }
    this.generation += 1;
    this.spawnTime = Date.now();
    this.currentPid = FAKE_PID_BASE + this.generation;
    this.stoppedBySignal = false;
    this.writeStateFile(this.currentPid, {
      port: this.mainPort,
      bind: '127.0.0.1',
      auth: false,
    });
    return { success: true, status: 0 };
  }

  identityVerdict(): { ok: true } | { ok: false; reason: string } {
    if (this.identityOk) return { ok: true };
    return {
      ok: false,
      reason: 'the server on 127.0.0.1 did not require authentication (mock refusal)',
    };
  }

  observe(exitCode: number): StartOutcomeObservation {
    const output = this.allOutput();
    return {
      exitCode,
      saidSuccess: /\bstarted in background\b/i.test(output) || /\bis ready\b/i.test(output),
      saidReady: /\bis ready\b/i.test(output),
      saidStillStarting: /still starting/i.test(output),
      saidNotConfirmed: /not (?:been )?confirmed to be usable/i.test(output),
      gaveReason: output.includes(FAKE_LOG_REASON) && !output.includes(OLD_LOG_LINE),
      publishCount: this.publishCount,
      browserOpenCount: this.browserOpens.length,
      stopCount: this.stopCalls,
      pairingFileLeft: existsSync(this.pairingPath),
    };
  }
}

function freshWorld(scene: StartScene = 'opens-now', mainEnv?: string): TestWorld {
  resetEnvForWorld();
  const root = mkdtempSync(join(tmpdir(), 'cm-5002-'));
  roots.push(root);
  const world = new TestWorld(root, scene);
  if (mainEnv !== undefined) world.writeMainEnv(mainEnv);
  h.world = world;
  worlds.push(world);
  return world;
}

beforeEach(() => {
  roots.length = 0;
  worlds.length = 0;
  restoreEnv(ORIGINAL_ENV);
  h.world = null;
  vi.useRealTimers();
  sigintBefore = process.rawListeners('SIGINT');

  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    if (!h.world) return;
    const text = formatArgs(args);
    h.world.stdout.push(text);
    h.world.consoleEvents.push({ stream: 'stdout', text, time: Date.now() });
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (!h.world) return;
    const text = formatArgs(args);
    h.world.stderr.push(text);
    h.world.consoleEvents.push({ stream: 'stderr', text, time: Date.now() });
  });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    const world = h.world;
    if (world) {
      world.exitCalls.push(typeof code === 'number' ? code : 0);
      world.exitCallTimes.push(Date.now());
    }
    return undefined as never;
  }) as unknown as typeof process.exit);
  vi.spyOn(DaemonManager.prototype, 'stop').mockImplementation(function (
    this: DaemonManager,
    force?: boolean
  ): Promise<boolean> {
    const world = h.world;
    if (!world) return ORIGINAL_DAEMON_STOP.call(this, force);
    world.stopCalls += 1;
    world.stopCallTimes.push(Date.now());
    world.stopTargets.push(world.recordedPid());
    const stop = async (): Promise<boolean> => {
      const stopped = await ORIGINAL_DAEMON_STOP.call(this, force);
      world.stopsFinished += 1;
      return world.stopAnswer ?? stopped;
    };
    return world.holds.stop === undefined
      ? stop()
      : world.holdThen('stop', () => undefined).then(stop);
  });
  vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
    const world = h.world;
    if (!world) return Promise.reject(new Error('test world is not ready'));
    return world.handleFetch(String(input), init);
  });
});

afterEach(() => {
  vi.useRealTimers();
  for (const listener of addedSigintListeners()) process.removeListener('SIGINT', listener);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const world of worlds) world.cleanupRealChildren();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  restoreEnv(ORIGINAL_ENV);
  h.world = null;
});

async function withModelRun(fn: () => Promise<void>): Promise<void> {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
  const world = h.world!;
  const killSpy = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: string | number
  ) => world.fakeKill(pid, signal)) as unknown as typeof process.kill);
  try {
    let done = false;
    let failed = false;
    let failure: unknown;
    const run = (async () => {
      try {
        await fn();
      } catch (error) {
        failed = true;
        failure = error;
      } finally {
        done = true;
        world.finishTime = Date.now();
      }
    })();
    await Promise.resolve();
    let iterations = 0;
    let idleTurns = 0;
    while (!done && iterations < MAX_UPDATE_RETRIES) {
      if (vi.getTimerCount() > 0) {
        await vi.advanceTimersToNextTimerAsync();
        iterations += 1;
        idleTurns = 0;
        for (let turn = 0; turn < 16; turn += 1) await Promise.resolve();
      } else {
        await Promise.resolve();
        idleTurns += 1;
        if (idleTurns > MAX_IDLE_TURNS) break;
      }
    }
    if (!done) throw new Error('entry did not settle within simulated time');
    await run;
    if (failed) {
      throw failure instanceof Error ? failure : new Error(String(failure));
    }
  } finally {
    killSpy.mockRestore();
    vi.useRealTimers();
  }
}

async function startDaemonUnderModel(
  options: StartOptions
): Promise<{ world: TestWorld; result: StartResultShape }> {
  const world = h.world!;
  let result: StartResultShape | undefined;
  await withModelRun(async () => {
    result = await runStart(options);
  });
  if (result === undefined) throw new Error('runStart did not return');
  return { world, result };
}

async function runQuickstartUnderModel(): Promise<{ world: TestWorld; exitCode: number }> {
  const world = h.world!;
  let exitCode = -1;
  await withModelRun(async () => {
    await quickstartCommand({});
    exitCode = world.lastExitCode();
  });
  return { world, exitCode };
}

async function runUpdateUnderModel(
  options: UpdateOptions = { yes: true }
): Promise<{ world: TestWorld; exitCode: number }> {
  const world = h.world!;
  let exitCode = -1;
  await withModelRun(async () => {
    await updateCommand(options);
    exitCode = world.lastExitCode();
  });
  return { world, exitCode };
}

async function runRemoteUnderModel(
  options: Parameters<typeof runRemoteUp>[0] = { provider: 'tailscale', yes: true }
): Promise<{ world: TestWorld; exitCode: number }> {
  const world = h.world!;
  let exitCode = ExitCode.UNEXPECTED_ERROR;
  await withModelRun(async () => {
    exitCode = await runRemoteUp(options);
  });
  return { world, exitCode };
}

function prepareUpdateWorld(scene: StartScene = 'opens-now'): TestWorld {
  const world = freshWorld(scene);
  world.startOldServer({ listening: false, auth: false });
  return world;
}

async function runTableRow(
  entry: StartEntry,
  scene: StartScene
): Promise<StartOutcomeObservation> {
  const world = freshWorld(scene);
  if (entry === 'update') world.startOldServer({ listening: false, auth: false });
  if (entry === 'remote') world.identityOk = scene !== 'other-process-answers';
  let exitCode = 0;
  await withModelRun(async () => {
    if (entry === 'start-daemon') {
      const result = await runStart({ daemon: true });
      exitCode = result.exitCode;
    } else if (entry === 'quickstart') {
      await quickstartCommand({});
      exitCode = world.lastExitCode();
    } else if (entry === 'update') {
      await updateCommand({ yes: true });
      exitCode = world.lastExitCode();
    } else {
      exitCode = await runRemoteUp({ provider: 'tailscale', yes: true });
    }
  });
  return world.observe(exitCode);
}

function createRegister(controlNames: ReadonlySet<string>): TableRegister {
  return {
    describe: (name, body) => {
      describe(name, body);
    },
    it: (name, body) => {
      const title = controlNames.has(name) ? `${name}（対照）` : name;
      it(title, (ctx) => body(ctx));
    },
  };
}

function mainRowName(entry: MainEntry, scene: StartScene): string {
  return `entry=${ENTRY_LABEL[entry]}, scene=${SCENE_LABEL[scene]}`;
}

const CONTROL_MAIN: ReadonlyArray<readonly [MainEntry, StartScene]> = [
  ['start-daemon', 'opens-now'],
  ['quickstart', 'opens-now'],
  ['update', 'opens-now'],
];

defineTableTest<StartOutcomeObservation>(
  {
    name: '起動の入口 × 場面（Issue #5002）',
    axes: {
      entry: {
        values: MAIN_ENTRIES,
        neutral: 'start-daemon',
        label: (value: unknown) => ENTRY_LABEL[value as MainEntry],
      },
      scene: {
        values: START_SCENES,
        neutral: 'opens-now',
        label: (value: unknown) => SCENE_LABEL[value as StartScene],
      },
    },
    oracle: startOutcomeOracle,
    run: (row: TableRow) => runTableRow(row.entry as MainEntry, row.scene as StartScene),
  },
  createRegister(new Set(CONTROL_MAIN.map(([entry, scene]) => mainRowName(entry, scene))))
);

describe('start --daemon を本物の子で確かめる（Issue #5002）', () => {
  it('空きの口を開く子は 0 で終わる（対照）', async () => {
    const world = freshWorld('opens-now');
    const port = await freePort();
    world.prepareRealChild('open', port);
    const result = await runStart({ daemon: true });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
  }, 20_000);

  it('待ち受けを開く前に終わった子は 3 とログの理由で終わる', async () => {
    const world = freshWorld('opens-now');
    const port = await freePort();
    world.prepareRealChild('exit', port);
    const startedAt = Date.now();
    const result = await runStart({ daemon: true });
    const elapsed = Date.now() - startedAt;
    expect(result.exitCode).toBe(ExitCode.START_FAILED);
    const output = world.allOutput();
    expect(output).toContain(FAKE_LOG_REASON);
    expect(output).not.toContain(OLD_LOG_LINE);
    expect(existsSync(world.mainPidFile)).toBe(true);
    expect(elapsed).toBeLessThan(10_000);
  }, 20_000);

  it('npm だけが終わり、サーバーが開いた時は 3 で終わる', async () => {
    const world = freshWorld('opens-now');
    const port = await freePort();
    world.prepareRealChild('npm-dies', port);
    const startedAt = Date.now();
    const result = await runStart({ daemon: true });
    const elapsed = Date.now() - startedAt;
    expect(result.exitCode).toBe(ExitCode.START_FAILED);
    expect(elapsed).toBeLessThan(10_000);
  }, 20_000);
});

describe('start --daemon の理由・合言葉・生存の見方（Issue #5002）', () => {
  it('ログを開けない時でも、終わった子は 3 で返る', async () => {
    const world = freshWorld('exits-before-open');
    const logsPath = join(world.configDir, 'logs');
    rmSync(logsPath, { recursive: true, force: true });
    writeFileSync(logsPath, 'not a directory');
    const { result } = await startDaemonUnderModel({ daemon: true });
    expect(result.exitCode).toBe(ExitCode.START_FAILED);
    expect(world.allOutput()).toContain(`The log of this start was not found: ${world.logPath}`);
    const observation = world.observe(result.exitCode);
    expect(observation.saidSuccess).toBe(false);
    expect(observation.saidReady).toBe(false);
  });

  it('ログを読めない時でも、終わった子は 3 で返る', async () => {
    const world = freshWorld('exits-before-open');
    world.afterLogWrite = (target): void => {
      chmodSync(target.logPath, 0o000);
    };
    try {
      const { result } = await startDaemonUnderModel({ daemon: true });
      expect(result.exitCode).toBe(ExitCode.START_FAILED);
      expect(world.allOutput()).toContain(`The log of this start was not found: ${world.logPath}`);
    } finally {
      try {
        chmodSync(world.logPath, 0o600);
      } catch {
        // Removed with the root.
      }
    }
  });

  it('今回の区切りより後の最後の 20 行だけを、1 行 500 字で制御の字を落として出す', async () => {
    const world = freshWorld('exits-before-open');
    const lines: string[] = [];
    for (let index = 1; index <= 25; index += 1) {
      if (index <= 5) lines.push(`DROPPED_LINE_${index}`);
      else if (index <= 23) lines.push(`KEPT_LINE_${index}`);
      else if (index === 24) lines.push('CTRL_LINE:\u0007A\u0000B');
      else lines.push('Y'.repeat(600));
    }
    world.logLinesAfterSpawn = lines;
    const { result } = await startDaemonUnderModel({ daemon: true });
    expect(result.exitCode).toBe(ExitCode.START_FAILED);
    const output = world.allOutput();
    for (let index = 1; index <= 5; index += 1) {
      expect(output).not.toContain(`DROPPED_LINE_${index}`);
    }
    for (let index = 6; index <= 23; index += 1) {
      expect(output).toContain(`KEPT_LINE_${index}`);
    }
    expect(output).toContain('CTRL_LINE:AB');
    expect(output).toContain('Y'.repeat(500));
    expect(output).not.toContain('Y'.repeat(501));
    expect(world.stdout.join('\n')).toContain('KEPT_LINE_23');
    expect(world.stderr.join('\n')).not.toContain('KEPT_LINE_23');
    const header = `Last lines of ${world.logPath}:`;
    expect(world.stdout.join('\n').split(header).length - 1).toBe(1);
    expect(world.securityEvents.some((event) => event.action === 'failure')).toBe(true);
    expect(
      world.securityEvents.every((event) => !(event.details ?? '').includes('KEPT_LINE_23'))
    ).toBe(true);
    expect(output).not.toContain(OLD_LOG_LINE);
  });

  it('今回の区切りが無い時は前の起動の行を出さず、見つからないと場所を出す', async () => {
    const world = freshWorld('exits-before-open');
    world.replaceLogWithOldOnSpawn = true;
    const { result } = await startDaemonUnderModel({ daemon: true });
    const output = world.allOutput();
    expect(result.exitCode).toBe(ExitCode.START_FAILED);
    expect(output).not.toContain(OLD_LOG_LINE);
    expect(output).not.toContain(FAKE_LOG_REASON);
    expect(output).toMatch(/not found|could not|no .{0,40}log|見つから|見つかりません/i);
    expect(output).toContain(world.logPath);
  });

  it('--issue 135 で開く前に終わると、Issue #135 の失敗と server-135.log の理由を出す', async () => {
    const world = freshWorld('exits-before-open');
    world.writeIssueEnv(135, `CM_PORT=${FAKE_PORT}\nCM_BIND=127.0.0.1\n`);
    const issueLogPath = world.serverLogPathFor(135);
    const { result } = await startDaemonUnderModel({ daemon: true, issue: 135 });
    const output = world.allOutput();
    const summary = {
      exitCode: result.exitCode,
      failureCount:
        output.split(`Issue #135 server failed to start (PID: ${FAKE_PID}).`).length - 1,
      headerCount: output.split(`Last lines of ${issueLogPath}:`).length - 1,
      reasonCount: output.split(FAKE_LOG_REASON).length - 1,
      oldShown: output.includes(OLD_LOG_LINE),
    };
    expect(summary).toStrictEqual({
      exitCode: ExitCode.START_FAILED,
      failureCount: 1,
      headerCount: 1,
      reasonCount: 1,
      oldShown: false,
    });
  });

  it('start --daemon --auth は終わった時に合言葉を出さない', async () => {
    const world = freshWorld('exits-before-open');
    const { result } = await startDaemonUnderModel({
      daemon: true,
      auth: true,
      allowHttp: true,
    });
    expect(result.exitCode).toBe(ExitCode.START_FAILED);
    expect(world.allOutput()).not.toContain('Authentication token');
  });

  it('start --daemon --auth はまだ起動中なら合言葉を出す', async () => {
    const world = freshWorld('stays-alive');
    const { result } = await startDaemonUnderModel({
      daemon: true,
      auth: true,
      allowHttp: true,
    });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    const output = world.allOutput();
    expect(output).toContain('Authentication token');
    expect(output).toMatch(/[0-9a-f]{64}/);
    const observation = world.observe(result.exitCode);
    expect(observation.saidSuccess).toBe(false);
    expect(observation.saidStillStarting).toBe(true);
    expect(observation.saidNotConfirmed).toBe(true);
  });

  it('開かない間は、生存を 1 秒以上あけて見る', async () => {
    const world = freshWorld('stays-alive');
    const { result } = await startDaemonUnderModel({ daemon: true });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    const times = world.livenessCheckTimes
      .filter((time) => time > world.spawnTime)
      .sort((left, right) => left - right);
    expect(times.length).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < times.length; index += 1) {
      expect(times[index] - times[index - 1]).toBeGreaterThanOrEqual(1000);
    }
  });

  it('待つ間の知らせは Ctrl+C でもサーバーが動き続けると言う', async () => {
    const world = freshWorld('stays-alive');
    const { result } = await startDaemonUnderModel({ daemon: true });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    const output = world.allOutput();
    expect(output).toMatch(/still starting/i);
    expect(output).toMatch(/Ctrl\+C/);
    expect(output).toMatch(
      /(keep|keeps|still|remain|remains|continue|continues)\s+(running|to run)/i
    );
  });

  it('すぐ開く start --daemon の出る行の全体と順は今と同じ（対照）', async () => {
    const world = freshWorld('opens-now');
    const { result } = await startDaemonUnderModel({ daemon: true });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(linesFromEvents(world.consoleEvents, world)).toStrictEqual([...SUCCESS_START_LINES]);
  });

  it('上限まで待って生きている start --daemon は、まだ起動中と確かめていないを出し、warning を 1 つ記録する', async () => {
    const world = freshWorld('stays-alive');
    const { result } = await startDaemonUnderModel({ daemon: true });
    const stdoutLines = world.consoleEvents
      .filter((event) => event.stream === 'stdout')
      .flatMap((event) => stripAnsi(event.text).split('\n'));
    const stderrLines = world.consoleEvents
      .filter((event) => event.stream === 'stderr')
      .flatMap((event) => stripAnsi(event.text).split('\n'));
    const startingIndex = stdoutLines.findIndex((line) =>
      line.includes(FINAL_STARTING_MESSAGE)
    );
    const afterLines = startingIndex === -1 ? '' : stdoutLines.slice(startingIndex + 1).join('\n');
    const waitedMs = world.finishTime - world.spawnTime;
    const summary = {
      exitCode: result.exitCode,
      waitedSecondsInRange: waitedMs >= 299_000 && waitedMs <= 305_000,
      startingMessageOnStdout: stdoutLines.filter((line) =>
        line.includes(FINAL_STARTING_MESSAGE)
      ).length,
      startingMessageOnStderr: stderrLines.filter((line) =>
        line.includes(FINAL_STARTING_MESSAGE)
      ).length,
      afterHasUrl: afterLines.includes(`http://127.0.0.1:${FAKE_PORT}`),
      afterHasLogPath: afterLines.includes(world.logPath),
      afterHasStatusCommand: afterLines.includes('commandmate status'),
      securityActions: world.securityEvents.map((event) => event.action),
    };
    expect(summary).toStrictEqual({
      exitCode: 0,
      waitedSecondsInRange: true,
      startingMessageOnStdout: 1,
      startingMessageOnStderr: 0,
      afterHasUrl: true,
      afterHasLogPath: true,
      afterHasStatusCommand: true,
      securityActions: ['warning'],
    });
  });

  it('待つ間の知らせは起動から約 10 秒に 1 回、その後は約 60 秒ごとに出る', async () => {
    const world = freshWorld('stays-alive');
    const { result } = await startDaemonUnderModel({ daemon: true });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    const notices = world.consoleEvents.filter((event) => {
      if (event.stream !== 'stdout') return false;
      const text = stripAnsi(event.text);
      return /still starting/i.test(text) && !text.includes(FINAL_STARTING_MESSAGE);
    });
    const expectedOffsetsMs = [10_000, 70_000, 130_000, 190_000, 250_000];
    const offsetsMs = notices.map((event) => event.time - world.spawnTime);
    const summary = {
      noticeCount: notices.length,
      withinTolerance: expectedOffsetsMs.map((expectedMs, index) => {
        const actualMs = offsetsMs[index];
        return actualMs !== undefined && Math.abs(actualMs - expectedMs) <= 2_000;
      }),
    };
    expect(summary).toStrictEqual({
      noticeCount: expectedOffsetsMs.length,
      withinTolerance: expectedOffsetsMs.map(() => true),
    });
  });

  it('起こした後の生存の確かめが例外を投げても、子を止めずに失敗として返す', async () => {
    const world = freshWorld('opens-now');
    const livenessError = 'LIVENESS_CHECK_FAILED_5002';
    const originalIsRunning = DaemonManager.prototype.isRunning;
    let isRunningCalls = 0;
    const isRunningSpy = vi
      .spyOn(DaemonManager.prototype, 'isRunning')
      .mockImplementation(function (this: DaemonManager): Promise<boolean> {
        isRunningCalls += 1;
        if (isRunningCalls === 2) {
          return Promise.reject(new Error(livenessError));
        }
        return originalIsRunning.call(this);
      });
    try {
      const { result } = await startDaemonUnderModel({ daemon: true });
      const observation = world.observe(result.exitCode);
      const pidText = existsSync(world.mainPidFile)
        ? readFileSync(world.mainPidFile, 'utf8')
        : '';
      const startFailedOnStderr = world.stderr
        .flatMap((text) => stripAnsi(text).split('\n'))
        .filter((line) => line.includes(`Start failed: ${livenessError}`)).length;
      const summary = {
        ok: result.ok,
        exitCode: result.exitCode,
        saidSuccess: observation.saidSuccess,
        saidReady: observation.saidReady,
        saidStillStarting: observation.saidStillStarting,
        startFailedOnStderr,
        stopCalls: world.stopCalls,
        stoppedBySignal: world.stoppedBySignal,
        pidFileRecorded: existsSync(world.mainPidFile),
        recordedPid: pidText === '' ? null : parseInt(pidText.split('\n')[0], 10),
        securityFailureCount: world.securityEvents.filter(
          (event) => event.action === 'failure'
        ).length,
      };
      expect(summary).toStrictEqual({
        ok: false,
        exitCode: ExitCode.UNEXPECTED_ERROR,
        saidSuccess: false,
        saidReady: false,
        saidStillStarting: false,
        startFailedOnStderr: 1,
        stopCalls: 0,
        stoppedBySignal: false,
        pidFileRecorded: true,
        recordedPid: world.currentPid,
        securityFailureCount: 1,
      });
    } finally {
      isRunningSpy.mockRestore();
    }
  });
});

describe('update の起動の見分け（Issue #5002）', () => {
  it('5xx を返し続けると、最初の答えから 30 秒で 3 で終わる（対照）', async () => {
    const world = prepareUpdateWorld();
    world.customFetch = async (): Promise<Response> => makeResponse(503, 'text/html');
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.START_FAILED);
    const observation = world.observe(exitCode);
    expect(observation.saidSuccess).toBe(false);
    expect(observation.saidReady).toBe(false);
    expect(observation.gaveReason).toBe(false);
    const elapsed = world.finishTime - world.spawnTime;
    expect(elapsed).toBeGreaterThanOrEqual(29_500);
    expect(elapsed).toBeLessThanOrEqual(33_000);
  });

  it('40 秒後に開いて 1 回 5xx、次に正しい答えなら 0 で終わる', async () => {
    const world = prepareUpdateWorld();
    let answered = false;
    world.customFetch = async (): Promise<Response> => {
      const elapsed = Date.now() - world.spawnTime;
      if (elapsed < 40_000) throw makeConnRefusedError();
      if (!answered) {
        answered = true;
        return makeResponse(503, 'text/html');
      }
      return makeReadyResponse();
    };
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.SUCCESS);
    expect(world.allOutput()).toMatch(/is ready at/);
    const elapsed = world.finishTime - world.spawnTime;
    expect(elapsed).toBeGreaterThanOrEqual(40_000);
    expect(elapsed).toBeLessThanOrEqual(43_500);
  });

  it('つながって 40 秒返事が無く、その後に正しい答えなら 0 で終わる（対照）', async () => {
    const world = prepareUpdateWorld();
    world.customFetch = async (): Promise<Response> => {
      await delay(40_000);
      return makeReadyResponse();
    };
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.SUCCESS);
    expect(world.allOutput()).toMatch(/is ready at/);
    const observation = world.observe(exitCode);
    expect(observation.saidReady).toBe(true);
    expect(observation.gaveReason).toBe(false);
    const elapsed = world.finishTime - world.spawnTime;
    expect(elapsed).toBeGreaterThanOrEqual(39_500);
    expect(elapsed).toBeLessThanOrEqual(43_500);
  });

  it('正しい答えを得たが、起こした方は終わっている時は 3 とログの理由で終わる', async () => {
    const world = freshWorld('exits-before-open');
    world.scene = { listenAfterMs: null, exitAfterMs: 1_000 };
    world.startOldServer({ listening: false, auth: false });
    world.customFetch = async (): Promise<Response> => {
      await delay(2_000);
      return makeReadyResponse();
    };
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.START_FAILED);
    const output = world.allOutput();
    expect(output).not.toMatch(/is ready at|CommandMate is ready/i);
    expect(output).toContain(FAKE_LOG_REASON);
    expect(output).not.toContain(OLD_LOG_LINE);
  });

  it('答えが 401 で、起こした方は終わっている時は 3 とログの理由で終わる', async () => {
    const world = freshWorld('exits-before-open');
    world.scene = { listenAfterMs: null, exitAfterMs: 1_000 };
    world.startOldServer({ listening: false, auth: false });
    world.customFetch = async (): Promise<Response> => {
      await delay(2_000);
      return makeResponse(401, 'application/json', { error: 'Unauthorized' });
    };
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.START_FAILED);
    const output = world.allOutput();
    expect(output).not.toMatch(/is ready at|CommandMate is ready/i);
    expect(output).toContain(FAKE_LOG_REASON);
    expect(output).not.toContain(OLD_LOG_LINE);
  });

  it('答えが 401 で、起こした方が生きている時は 0 で終わる（対照）', async () => {
    const world = prepareUpdateWorld('opens-now');
    world.customFetch = async (): Promise<Response> =>
      makeResponse(401, 'application/json', { error: 'Unauthorized' });
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.SUCCESS);
    const output = world.allOutput();
    expect(output).toContain('マイグレーション完了は確認できませんでした');
    expect(output).not.toMatch(/is ready at|CommandMate is ready/i);
    expect(output).not.toContain(FAKE_LOG_REASON);
  });

  it('一度も答えが無いままなら 5 分で 3 で終わる', async () => {
    const world = prepareUpdateWorld('stays-alive');
    world.customFetch = async (): Promise<Response> => {
      throw makeConnRefusedError();
    };
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.START_FAILED);
    const elapsed = world.finishTime - world.spawnTime;
    expect(elapsed).toBeGreaterThanOrEqual(299_000);
    expect(elapsed).toBeLessThanOrEqual(305_000);
  });

  it('起こした直後に終わり、今回の区切りが無く前の起動の行だけが在る時は 3 と見つからないと場所を出す', async () => {
    const world = freshWorld('stays-alive');
    world.scene = { listenAfterMs: null, exitAfterMs: 0 };
    world.startOldServer({ listening: false, auth: false });
    world.replaceLogWithOldOnSpawn = true;
    const { exitCode } = await runUpdateUnderModel();
    const output = world.allOutput();
    const notFound = `The log of this start was not found: ${world.logPath}`;
    const summary = {
      exitCode,
      failureCount: output.split('サーバプロセスが再起動後に検出できませんでした').length - 1,
      notFoundCount: output.split(notFound).length - 1,
      lastHeaderCount: output.split('Last lines of ').length - 1,
      oldShown: output.includes(OLD_LOG_LINE),
      stopCalls: world.stopCalls,
    };
    expect(summary).toStrictEqual({
      exitCode: ExitCode.START_FAILED,
      failureCount: 1,
      notFoundCount: 1,
      lastHeaderCount: 0,
      oldShown: false,
      stopCalls: 1,
    });
  });

  it('待つ間の知らせは Ctrl+C を出さない', async () => {
    const world = prepareUpdateWorld('stays-alive');
    const { exitCode } = await runUpdateUnderModel();
    expect(exitCode).toBe(ExitCode.START_FAILED);
    const output = world.allOutput();
    expect(output).toMatch(/still starting/i);
    expect(output).not.toMatch(/Ctrl\+C/i);
  });

  it('npx の道で start が 3 で返る時は 3 で止まり、鍵を外す（対照）', async () => {
    const world = freshWorld('opens-now');
    world.isNpxExecution = true;
    world.startOldServer({ listening: false, auth: false });
    world.npxSpawnResult = {
      success: false,
      status: 3,
      error: 'npx start exited with status 3',
    };
    const { exitCode } = await runUpdateUnderModel({ relaunchNpx: true });
    expect(exitCode).toBe(ExitCode.START_FAILED);
    expect(world.lockReleases).toBe(1);
    expect(world.waitForReadyCalls).toHaveLength(0);
  });

  it('npx の道が waitForReady に渡す引数は今と同じ（対照）', async () => {
    const world = freshWorld('opens-now');
    world.isNpxExecution = true;
    world.startOldServer({ listening: false, auth: false });
    world.npxRelaunch = true;
    const { exitCode } = await runUpdateUnderModel({ relaunchNpx: true });
    expect(exitCode).toBe(ExitCode.SUCCESS);
    expect(world.waitForReadyCalls).toHaveLength(1);
    const call = world.waitForReadyCalls[0];
    expect(call.args).toHaveLength(2);
    expect(call.args[0]).toBe(`http://127.0.0.1:${FAKE_PORT}`);
    const options = call.args[1] as Record<string, unknown>;
    expect(Object.keys(options).sort()).toEqual(['token']);
    expect(options.token).toBeUndefined();
    expect(world.lockReleases).toBe(0);
  });
});

interface AddressCase {
  name: string;
  mainEnv: string;
  issueEnv?: { issueNo: number; content: string };
  portOption?: number;
  expectedHost: string;
  expectedPort: number;
  expectedUrl: string;
}

describe('待つ番地（Issue #5002）', () => {
  const CASES: readonly AddressCase[] = [
    {
      name: 'CM_BIND=0.0.0.0 は 127.0.0.1 で待つ',
      mainEnv: 'CM_PORT=34111\nCM_BIND=0.0.0.0\n',
      expectedHost: '127.0.0.1',
      expectedPort: 34111,
      expectedUrl: 'http://127.0.0.1:34111',
    },
    {
      name: 'CM_BIND=::1 は ::1 のまま待つ',
      mainEnv: 'CM_PORT=34112\nCM_BIND=::1\n',
      expectedHost: '::1',
      expectedPort: 34112,
      expectedUrl: 'http://::1:34112',
    },
    {
      name: 'MCBD_PORT と MCBD_BIND だけでも、その値で待つ',
      mainEnv: 'MCBD_PORT=34113\nMCBD_BIND=127.0.0.2\n',
      expectedHost: '127.0.0.2',
      expectedPort: 34113,
      expectedUrl: 'http://127.0.0.1:3000',
    },
    {
      name: 'CM_PORT と MCBD_PORT の両方があれば CM_PORT で待つ',
      mainEnv:
        'CM_PORT=34114\nMCBD_PORT=34115\nCM_BIND=127.0.0.1\nMCBD_BIND=127.0.0.2\n',
      expectedHost: '127.0.0.1',
      expectedPort: 34114,
      expectedUrl: 'http://127.0.0.1:34114',
    },
    {
      name: 'CM_PORT が空の字なら MCBD_PORT を見ず 3000 で待つ',
      mainEnv: 'CM_PORT=\nMCBD_PORT=34115\n',
      expectedHost: '127.0.0.1',
      expectedPort: 3000,
      expectedUrl: 'http://127.0.0.1:3000',
    },
    {
      name: '--issue では本体の .env の CM_PORT で待ち、URL の字は今のまま',
      mainEnv: 'CM_PORT=34116\nCM_BIND=127.0.0.1\n',
      issueEnv: {
        issueNo: 135,
        content: 'CM_PORT=34117\nCM_BIND=127.0.0.1\n',
      },
      expectedHost: '127.0.0.1',
      expectedPort: 34116,
      expectedUrl: 'http://127.0.0.1:34117',
    },
    {
      name: '本体の .env と違う --port はその口で待ち、URL もその口',
      mainEnv: 'CM_PORT=34118\nCM_BIND=127.0.0.1\n',
      portOption: 34119,
      expectedHost: '127.0.0.1',
      expectedPort: 34119,
      expectedUrl: 'http://127.0.0.1:34119',
    },
  ];

  for (const addressCase of CASES) {
    it(addressCase.name, async () => {
      const world = freshWorld('opens-now');
      world.writeMainEnv(addressCase.mainEnv);
      if (addressCase.issueEnv !== undefined) {
        world.writeIssueEnv(addressCase.issueEnv.issueNo, addressCase.issueEnv.content);
      }
      world.mainPort = addressCase.expectedPort;
      const startOptions: StartOptions =
        addressCase.issueEnv !== undefined
          ? {
              daemon: true,
              issue: addressCase.issueEnv.issueNo,
              ...(addressCase.portOption !== undefined ? { port: addressCase.portOption } : {}),
            }
          : {
              daemon: true,
              ...(addressCase.portOption !== undefined ? { port: addressCase.portOption } : {}),
            };
      const { result } = await startDaemonUnderModel(startOptions);
      expect(result.exitCode).toBe(ExitCode.SUCCESS);

      const spawn = world.spawnEvents[world.spawnEvents.length - 1];
      expect(spawn).toBeDefined();
      if (spawn === undefined) return;
      const env = spawn.env;
      const chosenPort = env.CM_PORT !== undefined ? env.CM_PORT : env.MCBD_PORT;
      const port = parseInt(chosenPort || '3000', 10);
      const chosenBind = env.CM_BIND !== undefined ? env.CM_BIND : env.MCBD_BIND;
      const bind = chosenBind || '127.0.0.1';
      const host = bind === '0.0.0.0' ? '127.0.0.1' : bind;

      expect(host).toBe(addressCase.expectedHost);
      expect(port).toBe(addressCase.expectedPort);
      expect(world.waitForServerCalls.length).toBeGreaterThan(0);
      for (const call of world.waitForServerCalls) {
        expect(call.host).toBe(host);
        expect(call.port).toBe(port);
      }
      expect(world.allOutput()).toContain(`URL: ${addressCase.expectedUrl}`);
    });
  }
});

describe('引数なしの起動の見分け（Issue #5002）', () => {
  it('既に動いているサーバーで口が開いている時は ready と言う（対照）', async () => {
    const world = freshWorld('opens-now');
    world.startOldServer({ listening: true, auth: false, port: FAKE_PORT });
    const { exitCode } = await runQuickstartUnderModel();
    expect(exitCode).toBe(ExitCode.SUCCESS);
    const observation = world.observe(exitCode);
    expect(observation.saidReady).toBe(true);
    expect(observation.browserOpenCount).toBe(1);
    expect(world.waitForServerCalls).toHaveLength(0);
  });

  it('既に動いているサーバーで口が開いていない時は ready と言わず、still starting と URL を出して 0', async () => {
    const world = freshWorld('opens-now');
    world.startOldServer({ listening: false, auth: false, port: FAKE_PORT });
    const { exitCode } = await runQuickstartUnderModel();
    expect(exitCode).toBe(ExitCode.SUCCESS);
    expect(world.portInUseCalls).toHaveLength(1);
    expect(world.waitForServerCalls).toHaveLength(0);
    expect(world.observe(exitCode)).toStrictEqual(expectedObservation('quickstart', 'stays-alive'));
    expect(world.allOutput()).toContain(
      `CommandMate is still starting: http://127.0.0.1:${FAKE_PORT} (not confirmed to be usable yet)`
    );
  });

  it('既に動いているサーバーの番地が読めない時は ready とも starting とも言わない', async () => {
    const world = freshWorld('opens-now');
    world.startOldServer({ listening: false, auth: false, bind: '::1', port: 34120 });
    const { exitCode } = await runQuickstartUnderModel();
    expect(exitCode).toBe(ExitCode.SUCCESS);
    expect(world.waitForServerCalls).toHaveLength(0);
    const output = world.allOutput();
    expect(output).toContain(
      'CommandMate is running, but it has NOT been confirmed to be usable: http://::1:34120'
    );
    expect(output).not.toMatch(/is ready/i);
    expect(output).not.toMatch(/is still starting/i);
    expect(world.browserOpens).toHaveLength(1);
  });

  it('新しく起動して 30 秒の待ちの間に終わったら 3 と理由で終わる', async () => {
    const world = freshWorld('stays-alive');
    world.scene = { listenAfterMs: null, exitAfterMs: 310_000 };
    const { exitCode } = await runQuickstartUnderModel();
    expect(exitCode).toBe(ExitCode.START_FAILED);
    const output = world.allOutput();
    expect(output).toContain(FAKE_LOG_REASON);
    expect(output).not.toContain(OLD_LOG_LINE);
    expect(output).not.toMatch(/is ready/i);
    expect(world.browserOpens).toHaveLength(0);
    const observation = world.observe(exitCode);
    expect(observation.saidSuccess).toBe(false);
    expect(observation.saidStillStarting).toBe(true);
    expect(observation.saidNotConfirmed).toBe(true);
    expect(observation.gaveReason).toBe(true);
    const elapsed = world.finishTime - world.spawnTime;
    expect(elapsed).toBeGreaterThanOrEqual(329_000);
  });

  it('5 分を過ぎた後の 30 秒の待ちの間に開くと、0 で ready と言う', async () => {
    const world = freshWorld('stays-alive');
    world.scene = { listenAfterMs: 310_000, exitAfterMs: null };
    const { exitCode } = await runQuickstartUnderModel();
    const observation = world.observe(exitCode);
    const lastWait = world.waitForServerCalls[world.waitForServerCalls.length - 1];
    const elapsed = world.finishTime - world.spawnTime;
    const output = world.allOutput();
    const summary = {
      exitCode,
      saidReady: observation.saidReady,
      readyLineCount:
        output.split(`CommandMate is ready: http://127.0.0.1:${FAKE_PORT}`).length - 1,
      browserOpenCount: observation.browserOpenCount,
      elapsedInRange: elapsed >= 309_500 && elapsed <= 312_000,
      lastWaitHost: lastWait?.host ?? null,
      lastWaitPort: lastWait?.port ?? null,
      lastWaitTimeoutMs: lastWait?.options?.timeoutMs ?? null,
      waitPorts: [...new Set(world.waitForServerCalls.map((call) => call.port))],
    };
    expect(summary).toStrictEqual({
      exitCode: ExitCode.SUCCESS,
      saidReady: true,
      readyLineCount: 1,
      browserOpenCount: 1,
      elapsedInRange: true,
      lastWaitHost: '127.0.0.1',
      lastWaitPort: FAKE_PORT,
      lastWaitTimeoutMs: null,
      waitPorts: [FAKE_PORT],
    });
  });

  it('MCBD_PORT だけの設定では outcome は listening、出る URL の番地では開かず 0 で ready', async () => {
    const world = freshWorld('opens-now');
    world.writeMainEnv('MCBD_PORT=34121\nMCBD_BIND=127.0.0.1\n');
    world.mainPort = 34121;
    const { exitCode } = await runQuickstartUnderModel();
    const observation = world.observe(exitCode);
    const elapsed = world.finishTime - world.spawnTime;
    const output = world.allOutput();
    const summary = {
      exitCode,
      outcome: world.startCalls[0]?.result?.outcome ?? null,
      saidReady: observation.saidReady,
      saidStillStarting: observation.saidStillStarting,
      browserOpenCount: observation.browserOpenCount,
      readyLineCount:
        output.split('CommandMate is ready: http://127.0.0.1:3000').length - 1,
      waitPorts: [...new Set(world.waitForServerCalls.map((call) => call.port))].sort(
        (left, right) => left - right
      ),
      elapsedInRange: elapsed >= 29_500 && elapsed <= 31_000,
    };
    expect(summary).toStrictEqual({
      exitCode: ExitCode.SUCCESS,
      outcome: 'listening',
      saidReady: true,
      saidStillStarting: false,
      browserOpenCount: 1,
      readyLineCount: 1,
      waitPorts: [3000, 34121],
      elapsedInRange: true,
    });
  });
});

interface RemoteEnd {
  exitCode: number | null;
  thrown: string | null;
  publishCount: number;
  stopCount: number;
  pairingFileLeft: boolean;
  envRestored: boolean;
  sigintLeft: number;
}

/** What every way that does not publish must leave behind. */
function unpublishedEnd(exitCode: number, stopCount: number): RemoteEnd {
  return {
    exitCode,
    thrown: null,
    publishCount: 0,
    stopCount,
    pairingFileLeft: false,
    envRestored: true,
    sigintLeft: 0,
  };
}

/** Run `remote`; an exception becomes part of the observed value instead of ending the test. */
async function observeRemote(
  world: TestWorld,
  options: Parameters<typeof runRemoteUp>[0] = { provider: 'tailscale', yes: true }
): Promise<RemoteEnd> {
  // One name already has a value, so "restored" also means "not merely deleted".
  process.env.CM_AUTH_EXPIRE = '2h';
  const beforeEnv = pickRemoteEnv();
  const ended: { exitCode: number | null; thrown: string | null } = {
    exitCode: null,
    thrown: null,
  };
  await withModelRun(async () => {
    try {
      ended.exitCode = await runRemoteUp(options);
    } catch (error) {
      ended.thrown = error instanceof Error ? error.message : String(error);
    }
  });
  return {
    ...ended,
    publishCount: world.publishCount,
    stopCount: world.stopCalls,
    pairingFileLeft: existsSync(world.pairingPath),
    envRestored: isDeepStrictEqual(pickRemoteEnv(), beforeEnv),
    sigintLeft: addedSigintListeners().length,
  };
}

function outputLines(world: TestWorld): string[] {
  return linesFromEvents(world.consoleEvents, world);
}

function countExact(world: TestWorld, line: string): number {
  return outputLines(world).filter((entry) => entry === line).length;
}

function countContaining(world: TestWorld, text: string): number {
  return outputLines(world).filter((entry) => entry.includes(text)).length;
}

/** Follow `keys` into parsed JSON; anything missing on the way is null. */
function dig(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (typeof current !== 'object' || current === null) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return current ?? null;
}

function parseJsonOrNull(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? '') as unknown;
  } catch {
    return null;
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const CANCEL_LINE = '[WARN] Cancelling: nothing will be published.';
const STARTED_URL = `http://127.0.0.1:${FAKE_PORT}`;

interface CancelCase {
  label: string;
  arrange: (world: TestWorld) => void;
  options?: Parameters<typeof runRemoteUp>[0];
  /** Longest allowed time from Ctrl+C to the start of the cleanup. */
  withinMs: number;
  stopCount: number;
  press: Omit<CtrlCPress, 'handler'>;
  saidSuccess: boolean;
  startResult: StartResultShape;
}

const CANCELLED_AFTER_SPAWN: StartResultShape = {
  ok: false,
  exitCode: 3,
  url: STARTED_URL,
  pid: FAKE_PID,
  outcome: 'aborted',
};
const LISTENING_RESULT: StartResultShape = {
  ok: true,
  exitCode: 0,
  url: STARTED_URL,
  pid: FAKE_PID,
  outcome: 'listening',
};

/** Hold runStart's own "already running?" check, which comes before anything is spawned. */
function holdStartPrecheck(world: TestWorld): void {
  const original = DaemonManager.prototype.isRunning;
  vi.spyOn(DaemonManager.prototype, 'isRunning').mockImplementation(function (
    this: DaemonManager
  ): Promise<boolean> {
    if (
      world.startCalls.length > 0 &&
      world.generation === 0 &&
      world.holds['start-precheck'] !== undefined
    ) {
      return world.holdThen('start-precheck', () => false);
    }
    return original.call(this);
  });
}

const CANCEL_CASES: readonly CancelCase[] = [
  {
    label: 'サーバーを起こす前の確かめの間',
    arrange: (world) => {
      world.holds['start-precheck'] = { answerAfterMs: 1_000, pressAtMs: [500] };
      holdStartPrecheck(world);
    },
    withinMs: 2_000,
    stopCount: 0,
    press: { place: 'start-precheck', spawned: 0, identityChecks: 0 },
    saidSuccess: false,
    startResult: { ok: false, exitCode: 3 },
  },
  {
    label: '起こす直前の、口が空いているかの確かめの間',
    arrange: (world) => {
      world.scene = SCENE_SPECS['stays-alive'];
      world.holds['port-check'] = { answerAfterMs: 1_000, pressAtMs: [500] };
    },
    // The port check itself has 500 ms left; waiting one more second after it is too long.
    withinMs: 900,
    stopCount: 1,
    press: { place: 'port-check', spawned: 0, identityChecks: 0 },
    saidSuccess: false,
    startResult: CANCELLED_AFTER_SPAWN,
  },
  {
    label: '開くのを待つ間（押した 0.1 秒後に開く）',
    arrange: (world) => {
      world.scene = { listenAfterMs: 20_000, exitAfterMs: null };
      world.afterSpawn.push({ ms: 19_900, run: () => world.pressCtrlC() });
    },
    withinMs: 2_000,
    stopCount: 1,
    press: { place: 'start-wait', spawned: 1, identityChecks: 0 },
    saidSuccess: false,
    startResult: CANCELLED_AFTER_SPAWN,
  },
  {
    label: '開いた後の、待ち受けの確かめの間',
    arrange: (world) => {
      world.holds['server-probe'] = { answerAfterMs: 30_000, pressAtMs: [5_000] };
    },
    withinMs: 2_000,
    stopCount: 1,
    press: { place: 'server-probe', spawned: 1, identityChecks: 0 },
    saidSuccess: true,
    startResult: LISTENING_RESULT,
  },
  {
    label: '遠隔の口の確かめの間',
    arrange: (world) => {
      world.holds['remote-probe'] = { answerAfterMs: 30_000, pressAtMs: [5_000] };
    },
    options: { provider: 'tailscale', yes: true, auth: 'remote-only' },
    withinMs: 2_000,
    stopCount: 1,
    press: { place: 'remote-probe', spawned: 1, identityChecks: 0 },
    saidSuccess: true,
    startResult: LISTENING_RESULT,
  },
  {
    label: '身元の確かめの間',
    arrange: (world) => {
      world.holds['identity-check'] = { answerAfterMs: 30_000, pressAtMs: [5_000] };
    },
    withinMs: 2_000,
    stopCount: 1,
    press: { place: 'identity-check', spawned: 1, identityChecks: 1 },
    saidSuccess: true,
    startResult: LISTENING_RESULT,
  },
  {
    label: '身元の確かめが済んだ直後',
    arrange: (world) => {
      world.holds['identity-check'] = { answerAfterMs: 5_000, pressOnAnswer: true };
    },
    withinMs: 2_000,
    stopCount: 1,
    press: { place: 'identity-check-answered', spawned: 1, identityChecks: 1 },
    saidSuccess: true,
    startResult: LISTENING_RESULT,
  },
];

describe('remote: Issue #5002', () => {
  const remoteControlNames = new Set([`entry=remote, scene=${SCENE_LABEL['opens-now']}`]);

  defineTableTest<StartOutcomeObservation>(
    {
      name: 'remote × 場面（Issue #5002）',
      axes: {
        entry: {
          values: ['remote'],
          neutral: 'remote',
          label: () => 'remote',
        },
        scene: {
          values: START_SCENES,
          neutral: 'opens-now',
          label: (value: unknown) => SCENE_LABEL[value as StartScene],
        },
      },
      oracle: remoteOutcomeOracle,
      run: (row: TableRow) => runTableRow('remote', row.scene as StartScene),
    },
    createRegister(remoteControlNames)
  );

  it('口が使用中で起こす前に失敗した時は runStart の番号のまま、stop を呼ばず、合言葉のファイルを消して環境を戻す（対照）', async () => {
    const world = freshWorld('opens-now');
    world.existingListener = true;
    const beforeEnv = pickRemoteEnv();
    const { exitCode } = await runRemoteUnderModel();
    const call = world.startCalls[0];
    expect(call?.result).toBeDefined();
    expect(call?.result?.ok).toBe(false);
    expect(exitCode).toBe(call?.result?.exitCode);
    expect(exitCode).toBe(ExitCode.START_FAILED);
    expect(world.stopCalls).toBe(0);
    expect(world.spawnEvents).toHaveLength(0);
    expect(world.publishCount).toBe(0);
    expect(existsSync(world.pairingPath)).toBe(false);
    expect(pickRemoteEnv()).toStrictEqual(beforeEnv);
  });

  it('起こす直前に既に動いていた時も runStart の番号のまま、stop を呼ばず、合言葉のファイルを消して環境を戻す（対照）', async () => {
    const world = freshWorld('opens-now');
    world.startOldServer({ listening: false, auth: false, port: FAKE_PORT, running: false });
    world.onStartEntered = (): void => {
      world.oldRunning = true;
    };
    const beforeEnv = pickRemoteEnv();
    const { exitCode } = await runRemoteUnderModel();
    const result = world.startCalls[0]?.result;
    expect(result).toBeDefined();
    expect(result?.ok).toBe(false);
    expect(exitCode).toBe(result?.exitCode);
    expect(exitCode).toBe(ExitCode.START_FAILED);
    expect(world.stopCalls).toBe(0);
    expect(world.spawnEvents).toHaveLength(0);
    expect(world.publishCount).toBe(0);
    expect(existsSync(world.pairingPath)).toBe(false);
    expect(pickRemoteEnv()).toStrictEqual(beforeEnv);
  });

  it('--auth remote-only で遠隔の口が開かない時は 3・公開 0・stop 1（対照）', async () => {
    const world = freshWorld('opens-now');
    world.ingressListening = false;
    const { exitCode } = await runRemoteUnderModel({
      provider: 'tailscale',
      yes: true,
      auth: 'remote-only',
    });
    expect(exitCode).toBe(ExitCode.START_FAILED);
    expect(world.publishCount).toBe(0);
    expect(world.stopCalls).toBe(1);
    expect(existsSync(world.pairingPath)).toBe(false);
  });

  it('すぐ開く時に出る行の全体と順（対照）', async () => {
    const world = freshWorld('opens-now');
    const end = await observeRemote(world);
    const shown = (stream: ConsoleEvent['stream']): string[] =>
      linesFromEvents(
        world.consoleEvents.filter((event) => event.stream === stream),
        world
      ).map((line) =>
        line
          .replace(/#code=[0-9A-Z]{26}$/, '#code=<CODE>')
          .replace(/^(\[INFO\] Pairing expires: )\d{2}:\d{2} /, '$1<HH:MM> ')
      );
    expect({
      exitCode: end.exitCode,
      stdout: shown('stdout'),
      stderr: shown('stderr'),
    }).toStrictEqual({
      exitCode: 0,
      stdout: [
        '[✓] Provider: tailscale-serve',
        '[INFO] Starting the CommandMate server...',
        '[INFO] Starting Main server in background...',
        '[INFO] Starting server at http://127.0.0.1:39471',
        '[INFO] Server log: /fake-commandmate/logs/server.log',
        '[✓] Main server started in background (PID: 42001)',
        '[INFO] URL: http://127.0.0.1:39471',
        '[INFO] Waiting for the server to become ready...',
        '[✓] Server: http://127.0.0.1:39471 (pid 42001)',
        '[✓] URL: https://stub-5002.example-tailnet.ts.net',
        '',
        '[WARN] This terminal is too narrow for a scannable QR code. Open this URL instead:',
        '[INFO]   https://stub-5002.example-tailnet.ts.net/login#code=<CODE>',
        '',
        '[INFO] Pairing expires: <HH:MM> (in 10m), works once (2026-12-27T00:10:00.000Z)',
      ],
      stderr: [],
    });
  });

  it('ずっと開かない時は 5 分待ってから止め、使えるかのような行を出さない', async () => {
    const world = freshWorld('stays-alive');
    const end = await observeRemote(world);
    const stopStartedAt = world.stopCallTimes[0];
    const waitedMs = stopStartedAt === undefined ? -1 : stopStartedAt - world.spawnTime;
    expect({
      end,
      waitedFiveMinutes: waitedMs >= 300_000 && waitedMs <= 302_000,
      didNotStartLines: countContaining(world, 'did not start listening in time'),
      notConfirmedLines: countContaining(world, 'NOT been confirmed'),
      keepsRunningLines: countContaining(world, 'keeps running'),
      statusCommandLines: countContaining(world, 'commandmate status'),
    }).toStrictEqual({
      end: unpublishedEnd(3, 1),
      waitedFiveMinutes: true,
      didNotStartLines: 1,
      notConfirmedLines: 0,
      keepsRunningLines: 0,
      statusCommandLines: 0,
    });
  });

  it('40 秒後に開く時の知らせは約 10 秒で 1 回だけで、取り消せばサーバーを止めると言う', async () => {
    const world = freshWorld('opens-after-40s');
    const end = await observeRemote(world);
    const notices = world.consoleEvents.filter((event) => /still starting/i.test(event.text));
    expect({
      exitCode: end.exitCode,
      noticeLines: linesFromEvents(notices, world),
      aroundTenSeconds: notices.map((event) => {
        const offsetMs = event.time - world.spawnTime;
        return offsetMs >= 10_000 && offsetMs <= 12_000;
      }),
      keepsRunningLines: countContaining(world, 'keeps running'),
    }).toStrictEqual({
      exitCode: 0,
      noticeLines: [
        '[INFO] Main server is still starting (PID: 42001). Server log: /fake-commandmate/logs/server.log. ' +
          'Press Ctrl+C to cancel; the server will be stopped and nothing will be published.',
      ],
      aroundTenSeconds: [true],
      keepsRunningLines: 0,
    });
  });

  it('runStart の 1 つ目の引数の欄は daemon・port だけで、返る値に outcome が在る（すぐ開く・開く前に終わる）', async () => {
    const seen: Record<string, unknown> = {};
    for (const scene of ['opens-now', 'exits-before-open'] as const) {
      const world = freshWorld(scene);
      await observeRemote(world);
      seen[scene] = world.startCalls.map((call) => ({
        optionKeys: Object.keys(call.options as object).sort(),
        resultKeys: Object.keys(call.result ?? {}).sort(),
        outcome: call.result?.outcome ?? null,
      }));
    }
    const resultKeys = ['exitCode', 'ok', 'outcome', 'pid', 'url'];
    expect(seen).toStrictEqual({
      'opens-now': [{ optionKeys: ['daemon', 'port'], resultKeys, outcome: 'listening' }],
      'exits-before-open': [{ optionKeys: ['daemon', 'port'], resultKeys, outcome: 'exited' }],
    });
  });

  it('起こした後の生存の確かめが例外を投げた時は、公開せず、サーバーを 1 回止めて 99', async () => {
    const world = freshWorld('opens-now');
    const originalIsRunning = DaemonManager.prototype.isRunning;
    let thrown = false;
    vi.spyOn(DaemonManager.prototype, 'isRunning').mockImplementation(function (
      this: DaemonManager
    ): Promise<boolean> {
      if (world.generation > 0 && !thrown) {
        thrown = true;
        return Promise.reject(new Error('LIVENESS_CHECK_FAILED_5002'));
      }
      return originalIsRunning.call(this);
    });
    expect(await observeRemote(world)).toStrictEqual(unpublishedEnd(99, 1));
  });

  it('stop() が false を返した時は、止まった事を確かめられないと 1 行出し、番号は 3 のまま', async () => {
    const world = freshWorld('exits-before-open');
    world.stopAnswer = false;
    const end = await observeRemote(world);
    expect({
      end,
      couldNotConfirmLines: countExact(
        world,
        '[WARN] Could not confirm that the server that was just started has stopped. Check with "commandmate status".'
      ),
    }).toStrictEqual({ end: unpublishedEnd(3, 1), couldNotConfirmLines: 1 });
  });

  for (const cancel of CANCEL_CASES) {
    it(`公開の前の Ctrl+C（${cancel.label}）は、公開せず、起こした物だけを止めて 3`, async () => {
      const world = freshWorld('opens-now');
      cancel.arrange(world);
      const end = await observeRemote(world, cancel.options);
      const pressedAt = world.pressTimes[0];
      const settledAt = world.stopCallTimes[0] ?? world.finishTime;
      expect({
        end,
        presses: world.presses,
        spawned: world.generation,
        cancelLines: countExact(world, CANCEL_LINE),
        settledInTime: pressedAt !== undefined && settledAt - pressedAt <= cancel.withinMs,
        saidSuccess: countContaining(world, 'started in background') > 0,
        startResult: world.startCalls[0]?.result ?? null,
        processExits: world.exitCalls.length,
      }).toStrictEqual({
        end: unpublishedEnd(3, cancel.stopCount),
        presses: [{ ...cancel.press, handler: 'called' }],
        // Whatever was spawned is stopped, and nothing else.
        spawned: cancel.stopCount,
        cancelLines: 1,
        settledInTime: true,
        saidSuccess: cancel.saidSuccess,
        startResult: cancel.startResult,
        processExits: 0,
      });
    });
  }

  it('取り消しの片付けの間にもう 2 回押しても、片付けは最後まで進み、行は増えない', async () => {
    const world = freshWorld('stays-alive');
    world.afterSpawn.push({ ms: 5_500, run: () => world.pressCtrlC() });
    world.holds.stop = { answerAfterMs: 9_000, pressAtMs: [3_000, 6_000] };
    const end = await observeRemote(world);
    expect({
      end,
      stopsFinished: world.stopsFinished,
      cancelLines: countExact(world, CANCEL_LINE),
      presses: world.presses.map(({ place, handler }) => ({ place, handler })),
      processExits: world.exitCalls.length,
    }).toStrictEqual({
      end: unpublishedEnd(3, 1),
      stopsFinished: 1,
      cancelLines: 1,
      presses: [
        { place: 'start-wait', handler: 'called' },
        { place: 'stop', handler: 'called' },
        { place: 'stop', handler: 'called' },
      ],
      processExits: 0,
    });
  });

  it('開く前に終わった時の片付けの間に押しても、片付けは最後まで進む', async () => {
    const world = freshWorld('exits-before-open');
    world.holds.stop = { answerAfterMs: 9_000, pressAtMs: [3_000] };
    const end = await observeRemote(world);
    expect({
      end,
      stopsFinished: world.stopsFinished,
      presses: world.presses.map(({ place, handler }) => ({ place, handler })),
      processExits: world.exitCalls.length,
    }).toStrictEqual({
      end: unpublishedEnd(3, 1),
      stopsFinished: 1,
      presses: [{ place: 'stop', handler: 'called' }],
      processExits: 0,
    });
  });

  it('足した SIGINT の受け手は、Provider を起こす時は 1 つ、終わった後は 0（対照）', async () => {
    const world = freshWorld('opens-now');
    const end = await observeRemote(world);
    expect({
      exitCode: end.exitCode,
      addedAtProviderStart: world.providerStarts.map((start) => start.sigintAdded),
      sigintLeft: end.sigintLeft,
    }).toStrictEqual({ exitCode: 0, addedAtProviderStart: [1], sigintLeft: 0 });
  });

  it('Provider の起動が失敗した時は、サーバーを 1 回止めて 3（対照）', async () => {
    const world = freshWorld('opens-now');
    world.providerFailure = 'PROVIDER_START_FAILED_5002';
    const end = await observeRemote(world);
    expect(end).toStrictEqual({
      ...unpublishedEnd(3, 1),
      // The fake counts the attempt; it threw, so nothing was published.
      publishCount: 1,
    });
  });

  it('40 秒待っても、--pairing-expires 1m の期限は Provider を起こす時から 60 秒で、3 か所とも同じ', async () => {
    const world = freshWorld('opens-after-40s');
    const end = await observeRemote(world, {
      provider: 'tailscale',
      yes: true,
      json: true,
      pairingExpires: '1m',
    });
    const providerStart = world.providerStarts[0];
    const remainingMs = (expiresAt: unknown): number | null =>
      providerStart !== undefined && typeof expiresAt === 'number'
        ? expiresAt - providerStart.time
        : null;
    const statePath = join(world.configDir, 'remote.json');
    const state = parseJsonOrNull(
      existsSync(statePath) ? readFileSync(statePath, 'utf8') : undefined
    );
    const printed = dig(
      parseJsonOrNull(world.stdout[world.stdout.length - 1]),
      'pairing',
      'expiresAt'
    );
    expect({
      exitCode: end.exitCode,
      file: remainingMs(dig(providerStart?.pairing?.body, 'expiresAt')),
      state: remainingMs(dig(state, 'pairing', 'expiresAt')),
      json: remainingMs(typeof printed === 'string' ? Date.parse(printed) : null),
    }).toStrictEqual({ exitCode: 0, file: 60_000, state: 60_000, json: 60_000 });
  });

  it('合言葉のファイルは待つ間は無く、Provider を起こす時に、サーバーへ渡した道に 0600 で在る', async () => {
    const world = freshWorld('opens-after-40s');
    const whileWaiting: boolean[] = [];
    world.afterSpawn.push({
      ms: 20_000,
      run: () => whileWaiting.push(existsSync(world.pairingPath)),
    });
    const end = await observeRemote(world);
    const file = world.providerStarts[0]?.pairing ?? null;
    const shownCode = /\/login#code=([0-9A-Z]+)/.exec(world.allOutput())?.[1];
    const sessionToken = dig(file?.body, 'sessionToken');
    expect({
      exitCode: end.exitCode,
      whileWaiting,
      atProviderStart:
        file === null
          ? null
          : {
              defaultPath: file.path === world.pairingPath,
              mode: file.mode,
              hashOfShownCode:
                shownCode !== undefined &&
                dig(file.body, 'pairingHash') === sha256(shownCode),
              tokenOfStartedServer:
                typeof sessionToken === 'string' &&
                world.spawnEvents[0]?.env.CM_AUTH_TOKEN_HASH === sha256(sessionToken),
            },
    }).toStrictEqual({
      exitCode: 0,
      whileWaiting: [false],
      atProviderStart: {
        defaultPath: true,
        mode: 0o600,
        hashOfShownCode: true,
        tokenOfStartedServer: true,
      },
    });
  });

  const STALE_PAIRING = 'STALE_PAIRING_FILE_5002';

  it('前の remote の古い合言葉のファイルは子を起こす時に無く、すぐ開けば新しい物に替わる', async () => {
    const world = freshWorld('opens-now');
    writeFileSync(world.pairingPath, STALE_PAIRING, { mode: 0o600 });
    const end = await observeRemote(world);
    const left = existsSync(world.pairingPath) ? readFileSync(world.pairingPath, 'utf8') : null;
    expect({
      exitCode: end.exitCode,
      presentAtSpawn: world.spawnEvents.map((spawn) => spawn.pairingFilePresent),
      replaced: left !== null && left !== STALE_PAIRING,
    }).toStrictEqual({ exitCode: 0, presentAtSpawn: [false], replaced: true });
  });

  it('前の remote の古い合言葉のファイルは子を起こす時に無く、開く前に終わった後も無い', async () => {
    const world = freshWorld('exits-before-open');
    writeFileSync(world.pairingPath, STALE_PAIRING, { mode: 0o600 });
    const end = await observeRemote(world);
    expect({
      end,
      presentAtSpawn: world.spawnEvents.map((spawn) => spawn.pairingFilePresent),
    }).toStrictEqual({ end: unpublishedEnd(3, 1), presentAtSpawn: [false] });
  });

  it('remote-only で遠隔の口を探せない時は、起こさずに 3 で、前の remote の古い合言葉のファイルも残らない（対照）', async () => {
    const world = freshWorld('opens-now');
    writeFileSync(world.pairingPath, STALE_PAIRING, { mode: 0o600 });
    world.ingressPortFailure = 'NO_FREE_PORT_5002';
    const end = await observeRemote(world, {
      provider: 'tailscale',
      yes: true,
      auth: 'remote-only',
    });
    expect({ end, spawned: world.generation }).toStrictEqual({
      end: unpublishedEnd(3, 0),
      spawned: 0,
    });
  });

  it('合言葉のファイルを作れない時は、例外を出さず、公開せず、サーバーを 1 回止めて 3', async () => {
    const world = freshWorld('opens-now');
    mkdirSync(world.pairingPath);
    const end = await observeRemote(world);
    expect(end).toStrictEqual({
      ...unpublishedEnd(3, 1),
      // The folder this test put at the path is what is still there.
      pairingFileLeft: true,
    });
  });

  it('平文の合言葉は、出力（QR の代わりの URL の行を除く）・安全の記録・子の環境に出ない（対照）', async () => {
    const cases: ReadonlyArray<readonly [string, StartScene, boolean]> = [
      ['成功', 'opens-now', false],
      ['終わった', 'exits-before-open', false],
      ['開かない', 'stays-alive', false],
      ['中止', 'stays-alive', true],
    ];
    const seen: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [label, scene, cancelled] of cases) {
      const world = freshWorld(scene);
      if (cancelled) world.afterSpawn.push({ ms: 5_500, run: () => world.pressCtrlC() });
      await observeRemote(world);
      const count = (text: string): number =>
        world.secrets.filter((secret) => text.includes(secret)).length;
      seen[label] = {
        secretsMade: world.secrets.length > 0,
        spawned: world.spawnEvents.length,
        inOutput: count(
          outputLines(world)
            .filter((line) => !/^\[INFO\] {3}https:\/\/\S+\/login#code=[0-9A-Z]{26}$/.test(line))
            .join('\n')
        ),
        inSecurityLog: count(JSON.stringify(world.securityEvents)),
        inChildEnv: count(JSON.stringify(world.spawnEvents.map((spawn) => spawn.env))),
      };
      expected[label] = {
        secretsMade: true,
        spawned: 1,
        inOutput: 0,
        inSecurityLog: 0,
        inChildEnv: 0,
      };
    }
    expect(seen).toStrictEqual(expected);
  });

  it('start の安全の記録は、中止と終わったが failure、まだ起動中が warning で、1 つずつ', async () => {
    const cases: ReadonlyArray<readonly [string, StartScene, boolean]> = [
      ['中止', 'stays-alive', true],
      ['終わった', 'exits-before-open', false],
      ['まだ起動中', 'stays-alive', false],
    ];
    const seen: Record<string, unknown> = {};
    for (const [label, scene, cancelled] of cases) {
      const world = freshWorld(scene);
      if (cancelled) world.afterSpawn.push({ ms: 5_500, run: () => world.pressCtrlC() });
      await observeRemote(world);
      seen[label] = world.securityEvents
        .filter((event) => event.command === 'start')
        .map(({ action, details }) => ({ action, details }));
    }
    expect(seen).toStrictEqual({
      中止: [{ action: 'failure', details: 'Daemon start cancelled (PID: 42001)' }],
      終わった: [{ action: 'failure', details: 'Daemon exited before listening (PID: 42001)' }],
      まだ起動中: [{ action: 'warning', details: 'Daemon still starting (PID: 42001)' }],
    });
  });

  it('待つ間に別の端末がサーバーを起こし直していたら、公開せず、そのサーバーを止めない', async () => {
    const world = freshWorld('stays-alive');
    world.afterSpawn.push({ ms: 20_000, run: () => world.replaceWithOtherServer() });
    const end = await observeRemote(world);
    expect({
      end,
      otherStillRunning: world.otherRunning,
      leftAloneLines: countExact(
        world,
        '[WARN] Another CommandMate server (PID: 43001) is running now, so it was left alone.'
      ),
    }).toStrictEqual({
      end: unpublishedEnd(3, 0),
      otherStillRunning: true,
      leftAloneLines: 1,
    });
  });

  const UNKNOWN_STATUS_CASES: ReadonlyArray<{
    label: string;
    answer: () => ReturnType<DaemonManager['getStatus']>;
  }> = [
    {
      label: '例外を投げた',
      answer: () => Promise.reject(new Error('STATUS_CHECK_FAILED_5002')),
    },
    {
      label: '動いていると言うが pid が無い',
      answer: () => Promise.resolve({ running: true }),
    },
  ];

  for (const status of UNKNOWN_STATUS_CASES) {
    it(`片付けの前の getStatus() が${status.label}時は、自分の物と言えないので止めない`, async () => {
      const world = freshWorld('opens-now');
      world.identityOk = false;
      const originalGetStatus = DaemonManager.prototype.getStatus;
      vi.spyOn(DaemonManager.prototype, 'getStatus').mockImplementation(function (
        this: DaemonManager
      ) {
        return world.generation > 0 ? status.answer() : originalGetStatus.call(this);
      });
      const end = await observeRemote(world);
      expect({
        end,
        leftAloneLines: countExact(
          world,
          '[WARN] Could not confirm which server is running, so it was left alone. Check with "commandmate status".'
        ),
      }).toStrictEqual({ end: unpublishedEnd(3, 0), leftAloneLines: 1 });
    });
  }

  it('開いて生きていても身元が合わなければ、公開せず、サーバーを 1 回止めて 3（対照）', async () => {
    const world = freshWorld('opens-now');
    world.identityOk = false;
    const end = await observeRemote(world);
    expect({
      end,
      refusingLines: countContaining(world, 'Refusing to publish'),
    }).toStrictEqual({ end: unpublishedEnd(3, 1), refusingLines: 1 });
  });

  /** Every line of one stream, in order. Nothing in these scenes varies from run to run. */
  const shownLines = (world: TestWorld, stream: ConsoleEvent['stream']): string[] =>
    linesFromEvents(
      world.consoleEvents.filter((event) => event.stream === stream),
      world
    );

  it('開く前に終わった時に出る行の全体と順', async () => {
    const world = freshWorld('exits-before-open');
    const end = await observeRemote(world);
    expect({
      exitCode: end.exitCode,
      stdout: shownLines(world, 'stdout'),
      stderr: shownLines(world, 'stderr'),
    }).toStrictEqual({
      exitCode: 3,
      stdout: [
        '[✓] Provider: tailscale-serve',
        '[INFO] Starting the CommandMate server...',
        '[INFO] Starting Main server in background...',
        '[INFO] Starting server at http://127.0.0.1:39471',
        '[INFO] Server log: /fake-commandmate/logs/server.log',
        '[INFO] Last lines of /fake-commandmate/logs/server.log:',
        '[INFO] FAKE_LOG_REASON: server exited during startup (Issue #5002)',
      ],
      stderr: ['[ERROR] Main server failed to start (PID: 42001).'],
    });
  });

  it('ずっと開かない時に出る行の全体と順', async () => {
    const world = freshWorld('stays-alive');
    const end = await observeRemote(world);
    const notice =
      '[INFO] Main server is still starting (PID: 42001). Server log: /fake-commandmate/logs/server.log. ' +
      'Press Ctrl+C to cancel; the server will be stopped and nothing will be published.';
    expect({
      exitCode: end.exitCode,
      stdout: shownLines(world, 'stdout'),
      stderr: shownLines(world, 'stderr'),
    }).toStrictEqual({
      exitCode: 3,
      stdout: [
        '[✓] Provider: tailscale-serve',
        '[INFO] Starting the CommandMate server...',
        '[INFO] Starting Main server in background...',
        '[INFO] Starting server at http://127.0.0.1:39471',
        '[INFO] Server log: /fake-commandmate/logs/server.log',
        // At 10, 70, 130, 190 and 250 seconds; the wait ends at 300.
        notice,
        notice,
        notice,
        notice,
        notice,
      ],
      stderr: ['[ERROR] The server did not start listening in time.'],
    });
  });

  const REFUSED_CASES: ReadonlyArray<{
    label: string;
    auth: boolean;
    options: Parameters<typeof runRemoteUp>[0];
  }> = [
    {
      label: '認証つきのサーバーが稼働中',
      auth: true,
      options: { provider: 'tailscale', yes: true },
    },
    {
      label: '認証なしのサーバーが稼働中で、非対話で --yes が無い',
      auth: false,
      options: { provider: 'tailscale' },
    },
  ];

  for (const refused of REFUSED_CASES) {
    it(`${refused.label}時は 2 で断り、そのサーバーにも前の remote の合言葉のファイルにも触らない`, async () => {
      const world = freshWorld('opens-now');
      world.interactive = false;
      world.startOldServer({ listening: true, auth: refused.auth });
      writeFileSync(world.pairingPath, STALE_PAIRING, { mode: 0o600 });
      const end = await observeRemote(world, refused.options);
      expect({
        end,
        spawned: world.generation,
        fileBody: existsSync(world.pairingPath) ? readFileSync(world.pairingPath, 'utf8') : null,
        oldServerRunning: world.oldRunning,
        recordedPid: world.recordedPid(),
      }).toStrictEqual({
        end: { ...unpublishedEnd(2, 0), pairingFileLeft: true },
        spawned: 0,
        fileBody: STALE_PAIRING,
        oldServerRunning: true,
        recordedPid: OLD_PID,
      });
    });
  }

  const AFTER_RESTART_CASES: ReadonlyArray<{
    label: string;
    scene: StartScene;
    cancelled: boolean;
  }> = [
    { label: '待つ間に Ctrl+C を押した', scene: 'stays-alive', cancelled: true },
    { label: '開く前に終わった', scene: 'exits-before-open', cancelled: false },
  ];

  for (const restart of AFTER_RESTART_CASES) {
    it(`認証なしのサーバーを止めて起こし直した後に${restart.label}時は、自分の物も片付け、前のサーバーは戻らない`, async () => {
      const world = freshWorld(restart.scene);
      world.startOldServer({ listening: true, auth: false });
      if (restart.cancelled) {
        world.afterSpawn.push({ ms: 5_500, run: () => world.pressCtrlC() });
      }
      const end = await observeRemote(world);
      expect({
        end,
        spawned: world.generation,
        stopTargets: world.stopTargets,
        oldServerRunning: world.oldRunning,
        startedServerRunning: world.childAliveAt(world.finishTime),
        recordedPid: world.recordedPid(),
        cancelLines: countExact(world, CANCEL_LINE),
      }).toStrictEqual({
        end: unpublishedEnd(3, 2),
        spawned: 1,
        stopTargets: [OLD_PID, FAKE_PID],
        oldServerRunning: false,
        startedServerRunning: false,
        recordedPid: null,
        cancelLines: restart.cancelled ? 1 : 0,
      });
    });
  }

  it('Ctrl+C の後に、起こした後の生存の確かめが例外を投げた時も、公開せず、サーバーを 1 回止めて 99', async () => {
    const world = freshWorld('opens-now');
    const originalIsRunning = DaemonManager.prototype.isRunning;
    const order: string[] = [];
    vi.spyOn(DaemonManager.prototype, 'isRunning').mockImplementation(function (
      this: DaemonManager
    ): Promise<boolean> {
      if (world.generation > 0 && order.length === 0) {
        world.pressCtrlC();
        order.push(`Ctrl+C: ${world.presses[0]?.handler}`);
        order.push('例外');
        return Promise.reject(new Error('LIVENESS_CHECK_FAILED_5002'));
      }
      return originalIsRunning.call(this);
    });
    const end = await observeRemote(world);
    expect({
      end,
      order,
      presses: world.presses.length,
      startResult: world.startCalls[0]?.result ?? null,
      cancelLines: countExact(world, CANCEL_LINE),
    }).toStrictEqual({
      end: unpublishedEnd(99, 1),
      order: ['Ctrl+C: called', '例外'],
      presses: 1,
      startResult: { ok: false, exitCode: 99, pid: FAKE_PID },
      cancelLines: 1,
    });
  });

  const FAILURE_LOG_CASES: ReadonlyArray<{
    label: string;
    arrange: (world: TestWorld) => void;
    details: string;
  }> = [
    {
      label: '身元が合わない',
      arrange: (world) => {
        world.identityOk = false;
      },
      details: 'up: listener identity not verified, nothing published (tailscale-serve)',
    },
    {
      label: 'Provider の起動が失敗した',
      arrange: (world) => {
        world.providerFailure = 'PROVIDER_START_FAILED_5002';
      },
      details: 'up: provider start failed (tailscale-serve)',
    },
  ];

  for (const failure of FAILURE_LOG_CASES) {
    it(`${failure.label}時の remote の安全の記録は failure が 1 つだけで、平文の合言葉が無い`, async () => {
      const world = freshWorld('opens-now');
      failure.arrange(world);
      const end = await observeRemote(world);
      const logged = JSON.stringify(world.securityEvents);
      expect({
        exitCode: end.exitCode,
        remoteEvents: world.securityEvents
          .filter((event) => event.command === 'remote')
          .map((event) => ({ ...event, timestamp: '<TIME>' })),
        secretsMade: world.secrets.length > 0,
        secretsLogged: world.secrets.filter((secret) => logged.includes(secret)).length,
      }).toStrictEqual({
        exitCode: 3,
        remoteEvents: [
          {
            timestamp: '<TIME>',
            command: 'remote',
            action: 'failure',
            details: failure.details,
          },
        ],
        secretsMade: true,
        secretsLogged: 0,
      });
    });
  }

  it('待つ間に別の端末が別の口でサーバーを起こし直していたら、公開せず、そのサーバーを止めない', async () => {
    const world = freshWorld('stays-alive');
    world.afterSpawn.push({
      ms: 20_000,
      run: () => world.replaceWithOtherServer(FAKE_PORT + 1),
    });
    const end = await observeRemote(world);
    expect({
      end,
      otherStillRunning: world.otherRunning,
      recordedPid: world.recordedPid(),
      leftAloneLines: countExact(
        world,
        '[WARN] Another CommandMate server (PID: 43001) is running now, so it was left alone.'
      ),
    }).toStrictEqual({
      end: unpublishedEnd(3, 0),
      otherStillRunning: true,
      recordedPid: OTHER_PID,
      leftAloneLines: 1,
    });
  });

  it('待つ間に別の端末がサーバーを止めていたら、公開せず、止まった事を確かめられないと 1 行出して 3', async () => {
    const world = freshWorld('stays-alive');
    world.afterSpawn.push({ ms: 20_000, run: () => world.stopFromOtherTerminal() });
    const end = await observeRemote(world);
    expect({
      end,
      stopTargets: world.stopTargets,
      couldNotConfirmLines: countExact(
        world,
        '[WARN] Could not confirm that the server that was just started has stopped. Check with "commandmate status".'
      ),
    }).toStrictEqual({
      end: unpublishedEnd(3, 1),
      stopTargets: [null],
      couldNotConfirmLines: 1,
    });
  });

  it('公開した後にセッションの記録を書けない時は、公開を閉じ、サーバーを 1 回止めて 3 で、合言葉を出さない', async () => {
    const world = freshWorld('opens-now');
    // A folder at the path makes the real write fail.
    mkdirSync(join(world.configDir, 'remote.json'));
    const end = await observeRemote(world);
    expect({
      end,
      providerStops: world.providerStops,
      stopTargets: world.stopTargets,
      failedToRecordLines: countContaining(world, 'Failed to record the remote session'),
      pairingUrlLines: countContaining(world, '/login#code='),
    }).toStrictEqual({
      // It was published once, and then closed again.
      end: { ...unpublishedEnd(3, 1), publishCount: 1 },
      providerStops: [
        {
          provider: 'tailscale-serve',
          url: 'https://stub-5002.example-tailnet.ts.net',
          owned: { pid: null, revert: null },
          preexisting: null,
        },
      ],
      stopTargets: [FAKE_PID],
      failedToRecordLines: 1,
      pairingUrlLines: 0,
    });
  });

  it('stop() が例外を投げた時は、例外を外へ出さず、止められなかったと 1 行出し、番号は 3 のまま', async () => {
    const world = freshWorld('exits-before-open');
    vi.spyOn(DaemonManager.prototype, 'stop').mockImplementation((): Promise<boolean> => {
      world.stopCalls += 1;
      return Promise.reject(new Error('STOP_THREW_5002'));
    });
    const end = await observeRemote(world);
    expect({
      end,
      couldNotStopLines: countExact(
        world,
        '[WARN] Could not stop the server that was just started: STOP_THREW_5002'
      ),
    }).toStrictEqual({ end: unpublishedEnd(3, 1), couldNotStopLines: 1 });
  });

  it('待つ間に別の端末がサーバーを起こし直し、その後に Ctrl+C を押しても、そのサーバーを止めない', async () => {
    const world = freshWorld('stays-alive');
    // On another port, so that the wait is still going on when Ctrl+C is pressed.
    world.afterSpawn.push(
      { ms: 20_000, run: () => world.replaceWithOtherServer(FAKE_PORT + 1) },
      { ms: 25_500, run: () => world.pressCtrlC() }
    );
    const end = await observeRemote(world);
    expect({
      end,
      presses: world.presses.map(({ place, handler }) => ({ place, handler })),
      startOutcome: world.startCalls[0]?.result?.outcome ?? null,
      otherStillRunning: world.otherRunning,
      recordedPid: world.recordedPid(),
      cancelLines: countExact(world, CANCEL_LINE),
      leftAloneLines: countExact(
        world,
        '[WARN] Another CommandMate server (PID: 43001) is running now, so it was left alone.'
      ),
    }).toStrictEqual({
      end: unpublishedEnd(3, 0),
      presses: [{ place: 'start-wait', handler: 'called' }],
      startOutcome: 'aborted',
      otherStillRunning: true,
      recordedPid: OTHER_PID,
      cancelLines: 1,
      leftAloneLines: 1,
    });
  });
});
