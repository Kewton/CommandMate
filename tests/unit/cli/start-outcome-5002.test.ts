/**
 * Issue #5002: startup outcomes of the CLI entries.
 *
 * The entry points and their decisions run for real. The child launch, the
 * listening probe, liveness, fetch, the browser, the publish provider and the
 * config location are fakes driven by one scene per row on a fake clock. Three
 * rows under `start --daemon` use a real child process on a free ephemeral
 * port to cover the boundaries that mocks cannot show.
 *
 * Everything lives under os.tmpdir() and is restored or removed after each
 * test, including on failure.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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

interface CounterSnapshot {
  waitForServer: number;
  isPortInUse: number;
  liveness: number;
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
  countersAfter?: CounterSnapshot;
  eventsDuring?: ConsoleEvent[];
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
  countersAtSpawn: CounterSnapshot;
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
      return Promise.resolve(world.fakeIsPortInUse(host, port));
    }) as unknown as typeof actual.isPortInUse,
  };
});

vi.mock('../../../src/cli/utils/server-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/utils/server-identity')>();
  return {
    ...actual,
    verifyLaunchedServer: async (): Promise<{ ok: true } | { ok: false; reason: string }> =>
      h.world!.identityVerdict(),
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
    createRemoteProviders: (): unknown[] => [],
    findFreeLoopbackPort: async (): Promise<number> => h.world!.ingressPort,
  };
});

vi.mock('../../../src/lib/security/pairing-code', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/security/pairing-code')>();
  return {
    ...actual,
    createPairingHandoff: (options?: Parameters<typeof actual.createPairingHandoff>[0]) => {
      const created = actual.createPairingHandoff(options);
      h.world?.onPairingCreated?.();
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
      const eventsAtEntry = world.consoleEvents.length;
      const record: StartCallRecord = {
        options,
        waitOptions,
        argsLength: args.length,
      };
      world.startCalls.push(record);
      const realRun = actual.runStart as unknown as (
        startOptions: unknown,
        waitArg?: unknown
      ) => Promise<StartResultShape>;
      const result =
        args.length > 1 ? await realRun(options, waitOptions) : await realRun(options);
      record.result = result;
      record.countersAfter = world.snapshotCounters();
      record.eventsDuring = world.consoleEvents.slice(eventsAtEntry);
      return result;
    },
  };
});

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

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  livenessChecks = 0;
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
  onPairingCreated: (() => void) | null = null;
  customFetch: ((world: TestWorld, url: string, init?: RequestInit) => Promise<Response>) | null =
    null;

  realChildMode: 'open' | 'exit' | 'npm-dies' | null = null;
  realChildScript = '';
  realChildren: Array<{ pid: number; start: string }> = [];

  npxSpawnResult: NpxSpawnResult | null = null;
  npxRelaunch = false;

  finishTime = BASE_TIME;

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

  snapshotCounters(): CounterSnapshot {
    return {
      waitForServer: this.waitForServerCalls.length,
      isPortInUse: this.portInUseCalls.length,
      liveness: this.livenessChecks,
    };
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
    this.livenessChecks += 1;
    this.livenessCheckTimes.push(Date.now());
    if (state === null) return false;
    if (state.pid === this.oldPid) return this.oldRunning;
    if (state.pid === this.currentPid) return this.childAliveAt(Date.now());
    return false;
  }

  private pidAliveAt(pid: number, now: number): boolean {
    if (pid === this.oldPid) return this.oldRunning;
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
      countersAtSpawn: this.snapshotCounters(),
    });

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
    if (world) world.stopCalls += 1;
    return ORIGINAL_DAEMON_STOP.call(this, force);
  });
  vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
    const world = h.world;
    if (!world) return Promise.reject(new Error('test world is not ready'));
    return world.handleFetch(String(input), init);
  });
});

afterEach(() => {
  vi.useRealTimers();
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

describe('remote（対照）: Issue #5002', () => {
  const remoteControlNames = new Set(
    START_SCENES.map((scene) => `entry=remote, scene=${SCENE_LABEL[scene]}`)
  );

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
    world.onPairingCreated = (): void => {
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

  it('ずっと開かない時の待ちは約 30 秒で、5 分ではない（対照）', async () => {
    const world = freshWorld('stays-alive');
    const { exitCode } = await runRemoteUnderModel();
    expect(exitCode).toBe(ExitCode.START_FAILED);
    const elapsed = world.finishTime - world.spawnTime;
    expect(elapsed).toBeGreaterThanOrEqual(29_500);
    expect(elapsed).toBeLessThanOrEqual(31_500);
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

  it('runStart から返る値の欄は ok・exitCode・url・pid の 4 つだけ（すぐ開く・開く前に終わる。対照）', async () => {
    for (const scene of ['opens-now', 'exits-before-open'] as const) {
      const world = freshWorld(scene);
      const { exitCode } = await runRemoteUnderModel();
      expect(exitCode).toBe(scene === 'opens-now' ? ExitCode.SUCCESS : ExitCode.START_FAILED);
      const result = world.startCalls[0]?.result;
      expect(result).toBeDefined();
      expect(Object.keys(result ?? {}).sort()).toEqual(['exitCode', 'ok', 'pid', 'url']);
    }
  });

  it('runStart から戻るまで、待ち受けも生存も新しく見ず、出る行の全体は 3 場面とも同じ一覧（対照）', async () => {
    const lineScenes = new Set<StartScene>(['opens-now', 'exits-before-open', 'stays-alive']);
    for (const scene of START_SCENES) {
      const world = freshWorld(scene);
      await runRemoteUnderModel();
      const call = world.startCalls[0];
      const spawn = world.spawnEvents[0];
      expect(call).toBeDefined();
      expect(spawn).toBeDefined();
      if (call === undefined || spawn === undefined || call.countersAfter === undefined) continue;
      expect(call.countersAfter.waitForServer - spawn.countersAtSpawn.waitForServer).toBe(0);
      expect(call.countersAfter.isPortInUse - spawn.countersAtSpawn.isPortInUse).toBe(0);
      expect(call.countersAfter.liveness - spawn.countersAtSpawn.liveness).toBe(0);
      if (lineScenes.has(scene)) {
        expect(linesFromEvents(call.eventsDuring ?? [], world)).toStrictEqual([
          ...SUCCESS_START_LINES,
        ]);
      }
    }
  });
});
