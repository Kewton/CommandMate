/**
 * Issue #5021: a session that `commandmate remote` left open must not end up in
 * front of a server that does not ask for a token.
 *
 * The commands run for real, against temporary directories. The Providers, the
 * server, the installs, the ports and every signal are fakes that write what
 * happened into one column; no process is started and nothing is dialled.
 *
 * Every row compares one value as a whole. A part of the product that does not
 * exist, a run that does not end and an error that escapes are parts of that
 * value, not errors of the test.
 *
 * @vitest-environment node
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installConnectFence, type ConnectFence } from '../../helpers/startup-fence';
import { defineTableTest, type TableRow } from '../../helpers/table-test';
import {
  AUTHS,
  EARLIER_AUTHS,
  ENTRIES,
  LEFTOVERS,
  PLACES,
  PORTS,
  RECORDS,
  entryOracle,
  judgeOracle,
  type Entry,
  type EntryAnswer,
  type EntryRow,
  type JudgeAnswer,
  type JudgeRow,
} from './remote-exposure-5021.oracle';

/** What the fakes ask of the running row. Declared here so the hoisted part can name it. */
interface Stage {
  config: string;
  own: string;
  packageDir: string;
  npx: boolean;
  touch(op: string, args: readonly unknown[]): 'swallow' | 'pass';
  homedir(): string;
  note(event: string): void;
  spawned(command: string, args: readonly string[], env: NodeJS.ProcessEnv): number;
  portInUse(host: string, port: number): boolean;
  providers(): unknown[];
  security: Array<Record<string, unknown>>;
  installed(): void;
  relaunched(): void;
}

const h = vi.hoisted(() => {
  const holder: { stage: Stage | null } = { stage: null };
  const WATCHED = [
    'readFileSync',
    'writeFileSync',
    'renameSync',
    'openSync',
    'unlinkSync',
    'rmSync',
    'mkdirSync',
    'chmodSync',
    'readdirSync',
    'opendirSync',
  ];
  /** The real module, with every call that reads or changes contents announced first. */
  const watchFs = (actual: Record<string, unknown>): Record<string, unknown> => {
    const replaced: Record<string, unknown> = { ...actual };
    for (const op of WATCHED) {
      const real = actual[op] as (...args: unknown[]) => unknown;
      replaced[op] = (...args: unknown[]): unknown => {
        if (holder.stage !== null && holder.stage.touch(op, args) === 'swallow') return undefined;
        return real(...args);
      };
    }
    return { ...replaced, default: replaced };
  };
  const fakeChildren = (actual: Record<string, unknown>, emitter: () => object): Record<string, unknown> => {
    const failed = { status: 1, signal: null, stdout: '', stderr: '', pid: 0, output: [] };
    const refuse = (): never => {
      throw new Error('fake: no command is run by this test');
    };
    const replaced: Record<string, unknown> = {
      ...actual,
      spawn: (command: string, args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        const pid = holder.stage?.spawned(command, args, (options?.env ?? {}) as NodeJS.ProcessEnv) ?? 0;
        return Object.assign(emitter(), { pid, unref: () => undefined, kill: () => false });
      },
      spawnSync: () => failed,
      execSync: refuse,
      execFileSync: refuse,
      exec: refuse,
      execFile: refuse,
      fork: refuse,
    };
    return { ...replaced, default: replaced };
  };
  const fakeOs = (actual: Record<string, unknown>): Record<string, unknown> => {
    const real = actual.homedir as () => string;
    const replaced = { ...actual, homedir: () => (holder.stage ? holder.stage.homedir() : real()) };
    return { ...replaced, default: replaced };
  };
  return Object.assign(holder, { watchFs, fakeChildren, fakeOs });
});

vi.mock('fs', async (importOriginal) => h.watchFs(await importOriginal<Record<string, unknown>>()));
vi.mock('node:fs', async (importOriginal) => h.watchFs(await importOriginal<Record<string, unknown>>()));
vi.mock('os', async (importOriginal) => h.fakeOs(await importOriginal<Record<string, unknown>>()));
vi.mock('node:os', async (importOriginal) => h.fakeOs(await importOriginal<Record<string, unknown>>()));
vi.mock('child_process', async (importOriginal) => {
  const { EventEmitter: Emitter } = await import('node:events');
  return h.fakeChildren(await importOriginal<Record<string, unknown>>(), () => new Emitter());
});
vi.mock('node:child_process', async (importOriginal) => {
  const { EventEmitter: Emitter } = await import('node:events');
  return h.fakeChildren(await importOriginal<Record<string, unknown>>(), () => new Emitter());
});

vi.mock('../../../src/cli/utils/install-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/install-context')>()),
  getConfigDir: (): string => h.stage!.config,
  ensureConfigDir: (): string => h.stage!.config,
  isGlobalInstall: (): boolean => true,
  isNpxExecution: (): boolean => h.stage!.npx,
}));

vi.mock('../../../src/cli/utils/env-setup', async (importOriginal) => {
  const { join: joinPath } = await import('node:path');
  const at = (...parts: string[]): string => joinPath(h.stage!.own, ...parts);
  return {
    ...(await importOriginal<typeof import('../../../src/cli/utils/env-setup')>()),
    getEnvPath: (issue?: number): string => (issue === undefined ? at('.env') : at('envs', `${issue}.env`)),
    getPidsDir: (): string => at('pids'),
    getPidFilePath: (issue?: number): string =>
      issue === undefined ? at('.commandmate.pid') : at('pids', `${issue}.pid`),
  };
});

vi.mock('../../../src/cli/utils/paths', async (importOriginal) => {
  const { join: joinPath } = await import('node:path');
  return {
    ...(await importOriginal<typeof import('../../../src/cli/utils/paths')>()),
    getPackageRoot: (): string => h.stage!.packageDir,
    getPackageJsonPath: (): string => joinPath(h.stage!.packageDir, 'package.json'),
    getServerLogPath: (issue?: number): string =>
      joinPath(h.stage!.own, 'logs', issue === undefined ? 'server.log' : `server-${issue}.log`),
  };
});

vi.mock('../../../src/cli/utils/server-ready', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/server-ready')>()),
  waitForServer: async (): Promise<boolean> => true,
  isPortInUse: async (host: string, port: number): Promise<boolean> => h.stage!.portInUse(host, port),
}));

vi.mock('../../../src/cli/utils/process-inspect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/process-inspect')>()),
  isZombieProcess: (): boolean => false,
  listProcessGroupStates: (): null => null,
  findListeningPids: (): number[] => [],
  describeListeners: (port: number): null => {
    h.stage!.note(`調べる ${port}`);
    return null;
  },
}));

vi.mock('../../../src/cli/utils/process-inspector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/process-inspector')>()),
  getProcessStartTime: (): null => null,
}));

vi.mock('../../../src/cli/utils/server-identity', () => ({
  verifyLaunchedServer: async (): Promise<{ ok: true }> => ({ ok: true }),
}));

vi.mock('../../../src/cli/utils/security-logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/security-logger')>()),
  logSecurityEvent: (event: unknown): void => {
    h.stage?.security.push({ ...(event as Record<string, unknown>) });
  },
}));

vi.mock('../../../src/cli/utils/npm-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/npm-runner')>()),
  viewLatestVersion: () => ({ success: true, version: '1.0.1' }),
  findGlobalInstallation: (): null => null,
  installGlobalLatest: () => {
    h.stage!.note('導入');
    h.stage!.installed();
    return { success: true };
  },
}));

vi.mock('../../../src/cli/utils/npx-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/npx-runner')>()),
  warmNpxLatest: () => ({ success: true, version: '1.0.1' }),
  spawnNpxDaemon: () => {
    h.stage!.note('起動し直し');
    h.stage!.relaunched();
    return { success: true };
  },
}));

vi.mock('../../../src/cli/utils/health-check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/utils/health-check')>()),
  waitForReady: async (): Promise<'ready'> => 'ready',
}));

vi.mock('../../../src/lib/app-update/update-lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/app-update/update-lock')>()),
  releaseUpdateLock: (): void => h.stage!.note('錠を離す'),
}));

vi.mock('../../../src/lib/remote', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/remote')>()),
  createRemoteProviders: (): unknown[] => h.stage!.providers(),
  detectRemoteProviders: async (): Promise<unknown[]> =>
    h.stage!.providers().map((provider) => ({ provider, detection: { available: true, ready: true } })),
  findFreeLoopbackPort: async (): Promise<number> => INGRESS_PORT,
}));

import { runRemoteUp } from '../../../src/cli/commands/remote';
import { runStart } from '../../../src/cli/commands/start';
import { stopCommand } from '../../../src/cli/commands/stop';
import { updateCommand } from '../../../src/cli/commands/update';
import { resetDaemonManagerFactory } from '../../../src/cli/utils/daemon-factory';
import * as remoteState from '../../../src/cli/utils/remote-state';
import { isValidTokenHash } from '../../../src/config/auth-config';

const PORT = 39_601;
const INGRESS_PORT = 39_602;
const ELSEWHERE_PORT = 39_650;
const ISSUE = 5021;
const MAIN_PID = 45_021;
const ISSUE_PID = 45_022;
const STARTED_PID = 45_031;
const TUNNEL_PID = 45_041;
const DEAD_PID = 45_099;
const HASH = 'a'.repeat(64);
const NODE_NAME = 'fake-node.example-tailnet.ts.net';
const SERVE_KEY = `${NODE_NAME}:443/`;
const SERVE_URL = `https://${NODE_NAME}`;
const TUNNEL_URL = 'https://fake-words-for-tests.trycloudflare.com';
const FAR_FUTURE = 4_102_444_800_000;
const LONG_AGO = 946_684_800_000;
/** A path that cannot exist. Nothing the product does to it reaches the disk. */
const OUTSIDE = '/nonexistent-5021';
const BROKEN_MARKER = '0123456789abcdef.json';
/** A run that is still going after this long is reported as not ended. */
const RUN_CAP_MS = 15_000;
const NOT_ENDED = '終わらなかった';
const LOOK = `見る 127.0.0.1:${PORT}`;

// ---------------------------------------------------------------------------
// The parts this Issue adds, read so that a missing one is a value
// ---------------------------------------------------------------------------

type AnyFunction = (...args: never[]) => unknown;

interface Reading {
  kind: string;
  place: string;
  path: string;
  what?: string;
}

interface NewParts {
  judgeExposure: (input: {
    mainPort: number;
    tokenValid: boolean;
    scope: string | undefined;
    records: readonly unknown[];
  }) => JudgeAnswer;
  checkStartupExposure: (target: { port: number }) => Promise<
    { ok: true } | { ok: false; exitCode: number; message: string }
  >;
  inspectRemoteState: (path: string) => { kind: string; gone?: boolean };
  inspectRemoteRecords: (insideWorker?: boolean) => Reading[];
  getSharedRemoteDir: (insideWorker?: boolean) => string | null;
}

const stateParts = remoteState as unknown as Partial<NewParts>;

async function loadPart(file: string): Promise<Partial<NewParts>> {
  const path = join(process.cwd(), file);
  if (!existsSync(path)) return {};
  return (await import(/* @vite-ignore */ path)) as Partial<NewParts>;
}

const loadJudge = (): Promise<Partial<NewParts>> => loadPart('src/lib/server/remote-exposure.ts');
const loadDoorCheck = (): Promise<Partial<NewParts>> => loadPart('src/lib/server/startup-exposure.ts');

/** What the call answered, or what is there instead of the function. */
function ask<F extends AnyFunction>(
  part: F | undefined,
  call: (part: F) => unknown
): unknown {
  if (typeof part !== 'function') return `関数が無い: ${typeof part}`;
  try {
    return call(part);
  } catch (error) {
    return thrown(error);
  }
}

function thrown(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const name = (error as object | null)?.constructor?.name ?? typeof error;
  return `投げた: ${code ?? name}`;
}

// ---------------------------------------------------------------------------
// Texts, written from the agreed wording
// ---------------------------------------------------------------------------

const HEAD = 'Refusing to start without authentication: ';
const REMOTE_ONLY_HEAD = `Refusing to start: port ${PORT} would accept requests without authentication, and `;
const UPDATE_HEAD =
  'Cannot update: the restarted server would accept requests without authentication ' +
  `on port ${PORT}, and `;
const START_FAILED = 'Failed to start daemon: ';
const GUIDE = 'See "remote" in the CLI operations guide.';
const CLUE = `${SERVE_KEY} -> http://127.0.0.1:${PORT}`;
const OLD_CLOSED = 'The earlier tailscale-serve session is no longer open.';
const NOTHING_CHANGED = 'Update aborted (nothing was changed).';
const NOT_STOPPED = 'Update aborted (the server was not stopped and nothing was installed).';

const unconfirmed =
  `the earlier tailscale-serve session on port ${PORT} could not be confirmed closed; ` +
  'it may still be reachable.';
const replacedWhileClosing =
  `another "commandmate remote" recorded a session on port ${PORT} while the earlier one was being closed.`;
const portTaken =
  `port ${PORT} may still be published by tailscale-serve, and something is already listening on ` +
  `127.0.0.1:${PORT}, so the session was not closed.`;
const portTakenNext = 'Stop the server on that port first, or choose another port.';
const unrecorded =
  'It is no longer recorded, so "commandmate remote stop" cannot close it. ' +
  `Check ${CLUE} before starting a server without authentication.`;
const readNext = `Check that no session is open, then delete that file, or start with --auth. ${GUIDE}`;
const UPDATE_AGAIN = 'run "commandmate update" again.';
const readNextOfUpdate = `Check that no session is open, then delete that file and ${UPDATE_AGAIN} ${GUIDE}`;

/** A session another installation recorded, in the shared place. */
function foundElsewhere(): string {
  return (
    `port ${PORT} may still be published by tailscale-serve ` +
    `(recorded in ${join(world.shared, 'remote.json')}).`
  );
}

function stopElsewhere(next: string): string {
  return `Run "commandmate remote stop" from the installation that opened it (${world.shared}), ${next}`;
}

function wayOut(path: string): string {
  return (
    `If that keeps failing, check ${CLUE} yourself. ` +
    `Only after you know that the session is closed, delete ${path}.`
  );
}

function unconfirmedNext(path: string): string {
  return `Run "commandmate remote stop", or start with --auth. ${wayOut(path)}`;
}

// ---------------------------------------------------------------------------
// The stage of one row
// ---------------------------------------------------------------------------

interface FakeProcess {
  port: number | null;
  /** Belongs to someone else: a signal is refused with EPERM. */
  foreign?: boolean;
}

interface Outcome {
  reverted: boolean;
  skipped: string[];
  warnings: string[];
}

const CONTENT_READS = new Set(['readFileSync', 'readdirSync', 'opendirSync', 'openSync']);
const CHANGES = new Set(['writeFileSync', 'renameSync', 'mkdirSync', 'openSync', 'chmodSync', 'rmSync']);

function failure(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: fake failure, '${path}'`), { code });
}

class World implements Stage {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), 'cm-5021-')));
  readonly own = this.made('own');
  readonly shared = this.made('shared');
  readonly home = this.made('home');
  readonly packageDir = this.made('package');
  /** What `getConfigDir()` answers; the checkout unless a row moves it. */
  config = this.own;
  npx = false;

  order: string[] = [];
  prints: string[] = [];
  dotenvLines = 0;
  exitCodes: number[] = [];
  security: Array<Record<string, unknown>> = [];

  processes = new Map<number, FakeProcess>();
  busy = new Set<string>();
  stopFails = false;

  closes = 0;
  outcome: Outcome = { reverted: true, skipped: [], warnings: [] };
  onClose: () => void | Promise<void> = () => undefined;
  onStop: () => void = () => undefined;
  onInstall: () => void = () => undefined;
  listFails = false;

  homeAnswer: () => string = () => this.home;
  denied: { op: ReadonlySet<string>; path: (path: string) => boolean; code: string } | null = null;
  recordReads = 0;
  markerWrites = 0;
  outsideTouches = 0;

  private readonly written = new Map<string, string>();
  private watching = true;

  private made(name: string): string {
    const dir = join(this.root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  get recordPath(): string {
    return join(this.own, 'remote.json');
  }

  get markersDir(): string {
    return join(this.shared, 'remote-records');
  }

  homedir(): string {
    return this.homeAnswer();
  }

  touch(op: string, args: readonly unknown[]): 'swallow' | 'pass' {
    if (!this.watching) return 'pass';
    const paths = (op === 'renameSync' ? args.slice(0, 2) : args.slice(0, 1)).filter(
      (path): path is string => typeof path === 'string'
    );
    for (const path of paths) {
      if (path === OUTSIDE || path.startsWith(`${OUTSIDE}/`)) {
        this.outsideTouches += 1;
        if (CONTENT_READS.has(op)) throw failure('ENOENT', path);
        return 'swallow';
      }
      if (this.denied !== null && this.denied.op.has(op) && this.denied.path(path)) {
        throw failure(this.denied.code, path);
      }
    }
    const [first] = paths;
    if (first !== undefined && CONTENT_READS.has(op)) {
      if (basename(first) === 'remote.json' || first.includes('remote-records')) this.recordReads += 1;
    }
    const target = paths[1];
    if (op === 'renameSync' && target !== undefined && dirname(target) === this.markersDir) {
      this.markerWrites += 1;
    }
    return 'pass';
  }

  note(event: string): void {
    // Looking twice in a row at the same address says nothing new.
    if (event.startsWith('見る ') && this.order[this.order.length - 1] === event) return;
    this.order.push(event);
  }

  show(print: string): void {
    for (const raw of print.split('\n')) {
      const line = raw
        // eslint-disable-next-line no-control-regex
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/^\[(?:INFO|✓|WARN|ERROR)\] /, '')
        .trim();
      if (line === '') continue;
      if (/^\[dotenv@/.test(line)) {
        this.dotenvLines += 1;
        continue;
      }
      if (/^Waiting for the \S+ session to close\./.test(line)) this.note('待ちの行');
      this.prints.push(line);
    }
  }

  /** Everything shown, as one text. */
  said(): string {
    return this.prints.join(' ');
  }

  /** What was shown besides the progress lines every run has. */
  news(): string {
    return this.prints.filter((line) => !ROUTINE.some((pattern) => pattern.test(line))).join(' ');
  }

  portInUse(host: string, port: number): boolean {
    this.note(`見る ${host}:${port}`);
    if (this.busy.has(`${host}:${port}`)) return true;
    return host === '127.0.0.1' && [...this.processes.values()].some((entry) => entry.port === port);
  }

  spawned(command: string, args: readonly string[], env: NodeJS.ProcessEnv): number {
    const text = [command, ...args].join(' ');
    this.note(text === 'npm run start' ? '起動' : `知らない命令 ${text}`);
    this.processes.set(STARTED_PID, { port: Number(env.CM_PORT || env.MCBD_PORT || '3000') });
    return STARTED_PID;
  }

  relaunched(): void {
    this.processes.set(STARTED_PID, { port: PORT });
    this.pidFile(PORT, STARTED_PID, undefined, '1.0.1');
  }

  installed(): void {
    this.packageVersion('1.0.1');
    this.onInstall();
  }

  packageVersion(version: string): void {
    writeFileSync(join(this.packageDir, 'package.json'), JSON.stringify({ name: 'fake', version }));
  }

  providers(): unknown[] {
    if (this.listFails) throw new Error('fake list failure');
    return ['tailscale-serve', 'cloudflare-quick'].map((id) => ({
      id,
      start: async (): Promise<never> => {
        this.note('公開');
        throw new Error('fake: nothing is published');
      },
      stop: async (): Promise<Outcome> => {
        this.closes += 1;
        this.note('閉じる');
        await this.onClose();
        return this.outcome;
      },
    }));
  }

  /** The only signals of the test: they reach this list and nothing else. */
  signal(target: number, signal: string | number | undefined): true {
    const pid = Math.abs(target);
    const found = this.processes.get(pid);
    if (found === undefined || (target < 0 && found.port === null)) {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    }
    const probing = signal === 0;
    if (found.foreign === true || (!probing && this.stopFails)) {
      if (!probing) this.note('停止');
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    }
    if (probing) return true;
    this.note(signal === 'SIGTERM' ? '停止' : `停止 ${String(signal)}`);
    this.processes.delete(pid);
    this.onStop();
    return true;
  }

  serverRuns(port: number, pid = MAIN_PID, issue?: number): void {
    this.processes.set(pid, { port });
    this.pidFile(port, pid, issue);
  }

  pidFile(port: number, pid: number, issue?: number, version = '1.0.0'): void {
    const path =
      issue === undefined ? join(this.own, '.commandmate.pid') : join(this.own, 'pids', `${issue}.pid`);
    mkdirSync(dirname(path), { recursive: true });
    const state = { pid, version, port, bind: '127.0.0.1', protocol: 'http', auth: false };
    writeFileSync(path, `${pid}\n${JSON.stringify(state)}\n`);
  }

  envFile(text: string, issue?: number): void {
    const path = issue === undefined ? join(this.own, '.env') : join(this.own, 'envs', `${issue}.env`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }

  /** Put text at a path and remember it, so a later change shows. */
  put(path: string, content: Record<string, unknown> | string): string {
    // Two line ends that no writer of the product leaves: a rewrite shows too.
    const text = typeof content === 'string' ? content : `${JSON.stringify(content)}\n\n`;
    this.unwatched(() => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    });
    this.written.set(path, text);
    return path;
  }

  /** The row's own hands on the disk are neither counted nor refused. */
  private unwatched<T>(work: () => T): T {
    this.watching = false;
    try {
      return work();
    } finally {
      this.watching = true;
    }
  }

  breakMarker(): string {
    return this.put(join(this.markersDir, BROKEN_MARKER), '{ not a marker');
  }

  kept(path = this.recordPath): EntryAnswer['record'] {
    if (!existsSync(path)) return '無し';
    const text = this.unwatched(() => readFileSync(path, 'utf8'));
    return text === this.written.get(path) ? '元の字のまま' : '別の字';
  }
}

/** Progress lines that every run shows today, whether or not a session was left open. */
const ROUTINE: readonly RegExp[] = [
  /^Starting .+ in (?:background|foreground)/,
  /^Starting the CommandMate server/,
  /^Starting server at /,
  /^Starting commandmate@latest from /,
  /^Server log: /,
  /^Using database: /,
  /^.+ started in background \(PID: /,
  /^URL: /,
  /^Provider: /,
  /^A CommandMate server is already running without authentication /,
  /^Exposing it remotely requires restarting it /,
  /^(?:Force stopping|Stopping) /,
  /^(?:.+ server stopped|Server stopped)$/,
  /^.+ is not running \((?:no PID file found|stale PID file)\)$/,
  /^Status: Stopped$/,
  /^Update available: /,
  /^再起動後は \.env の設定のみで起動します。$/,
  /^--auth \/ --auth-expire /,
  /^を付けて起動していた場合は/,
  /^（--auth は再起動のたびに/,
  /^Installing commandmate@latest /,
  /^Fetching commandmate@latest /,
  /^Updated to v/,
  /^Restarting the server\.\.\.$/,
  /^Waiting for the server to become ready/,
  /^CommandMate v\S+ is ready at /,
  /^Note: 再起動後は/,
  /^commandmate status で/,
];

let world: World;
let fence: ConnectFence;
let envBefore: NodeJS.ProcessEnv;

function serveRecord(overrides: Record<string, unknown> = {}, port = PORT): Record<string, unknown> {
  return {
    schemaVersion: 1,
    provider: 'tailscale-serve',
    url: SERVE_URL,
    startedAt: '2026-12-28T00:00:00.000Z',
    expiresAt: FAR_FUTURE,
    pairing: { filePath: join(world.own, 'remote-pairing.json'), expiresAt: FAR_FUTURE },
    handle: {
      provider: 'tailscale-serve',
      url: SERVE_URL,
      owned: { pid: null, revert: { [SERVE_KEY]: `http://127.0.0.1:${port}` } },
      preexisting: null,
    },
    server: { pid: MAIN_PID, port, remoteIngressPort: null },
    authScope: 'all',
    ...overrides,
  };
}

function tunnelRecord(pid: number | null): Record<string, unknown> {
  return serveRecord({
    provider: 'cloudflare-quick',
    url: TUNNEL_URL,
    handle: {
      provider: 'cloudflare-quick',
      url: TUNNEL_URL,
      owned: { pid, revert: null },
      preexisting: null,
    },
  });
}

function asState(record: Record<string, unknown>): remoteState.RemoteState {
  return record as unknown as remoteState.RemoteState;
}

/** The exit code of the run, or how it ended instead. */
async function endOf(work: () => Promise<number | void>): Promise<number | string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(NOT_ENDED), RUN_CAP_MS);
  });
  try {
    return await Promise.race([
      work().then(
        (code) => code ?? world.exitCodes[0] ?? '終了番号が無い',
        (error: unknown) => thrown(error)
      ),
      cap,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait, without moving any clock, until the run got somewhere. `setImmediate` and
 * `performance` stay real in the rows that fake the timers, so this always ends.
 */
async function untilSeen(seen: () => boolean): Promise<void> {
  const from = performance.now();
  while (!seen() && performance.now() - from < RUN_CAP_MS) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const startDaemon = async (issue?: number): Promise<number> =>
  (await runStart({ daemon: true, ...(issue === undefined ? {} : { issue }) })).exitCode;
const startForeground = async (): Promise<number> => (await runStart({})).exitCode;
const update = (): Promise<void> => updateCommand({ yes: true });

interface Seen {
  order: string[];
  code: number | string;
  text: string;
  calls: number;
  record: EntryAnswer['record'];
}

async function see(work: () => Promise<number | void>, path?: string): Promise<Seen> {
  const code = await endOf(work);
  return { order: world.order, code, text: world.news(), calls: world.closes, record: world.kept(path) };
}

function under(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

beforeEach(() => {
  envBefore = { ...process.env };
  fence = installConnectFence([3000, 60301]);
  world = new World();
  for (const key of Object.keys(process.env)) {
    if (/^(?:MCBD_|DOTENV_|CM_(?:AUTH|REMOTE|HTTPS|PORT|BIND|ALLOW|TRUST|DB_PATH|ISSUE|LAUNCHED|SERVER_MARK))/.test(key)) {
      delete process.env[key];
    }
  }
  process.env.HOME = world.home;
  process.env.CM_REMOTE_SHARED_DIR = world.shared;
  // No such directory, so no launch record is made.
  process.env.CM_SERVER_MARK_BASE = join(world.root, 'no-marks', 'here');
  world.envFile(`CM_PORT=${PORT}\n`);
  mkdirSync(join(world.own, 'pids'), { recursive: true });
  world.packageVersion('1.0.0');
  h.stage = world;
  resetDaemonManagerFactory();

  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => world.signal(pid, signal));
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    world.exitCodes.push(code ?? 0);
    return undefined;
  }) as never);
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      world.show(parts.map(String).join(' '));
    });
  }

  // Nothing of the product runs unless every place it could reach is this row's.
  const temporary = realpathSync(tmpdir());
  expect({
    places: [world.home, world.shared, world.own, process.env.HOME, process.env.CM_REMOTE_SHARED_DIR].map(
      (path) => under(temporary, String(path))
    ),
    dialled: fence.refused,
  }).toStrictEqual({ places: [true, true, true, true, true], dialled: [] });
});

afterEach(() => {
  const dialled = [...fence.refused];
  h.stage = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  fence.restore();
  for (const key of Object.keys(process.env)) {
    if (!(key in envBefore)) delete process.env[key];
  }
  Object.assign(process.env, envBefore);
  resetDaemonManagerFactory();
  rmSync(world.root, { recursive: true, force: true });
  expect(dialled).toStrictEqual([]);
});

// ---------------------------------------------------------------------------
// Table 1
// ---------------------------------------------------------------------------

const TOKENS: Record<JudgeRow['認証'], { hash: string | undefined; scope: string | undefined }> = {
  なし: { hash: undefined, scope: undefined },
  形の壊れたハッシュ: { hash: 'not-a-hash', scope: undefined },
  all: { hash: HASH, scope: 'all' },
  'remote-only': { hash: HASH, scope: 'remote-only' },
};

const MAIN_PORT: Record<JudgeRow['ポート'], number> = {
  前の元ポート: PORT,
  前の公開用ポート: INGRESS_PORT,
  別のポート: ELSEWHERE_PORT,
};

function readingsFor(row: JudgeRow): unknown[] {
  if (row.記録 === '無し') return [];
  const place = row.置き場 === '自分' ? 'own' : 'other';
  const path = `/fake-${place}/remote.json`;
  if (row.記録 === '読めない') return [{ kind: 'unreadable', place, what: 'record', path }];
  return [
    {
      kind: 'record',
      place,
      path,
      gone: row.記録 === 'gone',
      state: {
        provider: 'tailscale-serve',
        expiresAt: row.記録 === '期限切れ' ? LONG_AGO : FAR_FUTURE,
        ...(row.記録 === '途中' ? { opening: true } : {}),
        server: { port: PORT, remoteIngressPort: row.前の認証 === 'all' ? null : INGRESS_PORT },
      },
    },
  ];
}

defineTableTest<JudgeAnswer>({
  name: '認証なしで開いてよいかの判定',
  axes: {
    認証: {
      values: AUTHS,
      neutral: 'なし',
      alike: [
        { value: '形の壊れたハッシュ', reason: '入口はこの字を合言葉として受けず、認証なしで開く' },
        { value: 'remote-only', reason: '元のポートは合言葉を求めないので、認証なしと同じ答えになる' },
      ],
    },
    記録: {
      values: RECORDS,
      neutral: '生きた口',
      alike: [
        { value: '期限切れ', reason: '期限が過ぎても口は自分では閉じない' },
        { value: '途中', reason: '開く途中で止まった公開も、外から届くかもしれない' },
      ],
    },
    前の認証: { values: EARLIER_AUTHS, neutral: 'all' },
    ポート: { values: PORTS, neutral: '前の元ポート' },
    置き場: { values: PLACES, neutral: '自分' },
  },
  exclude: [
    {
      when: (row) =>
        row.記録 === '無し' &&
        (row.前の認証 !== 'all' || row.ポート !== '前の元ポート' || row.置き場 !== '自分'),
      reason: '記録が無ければ、前の認証・ポート・置き場は判定に渡らない',
    },
    {
      when: (row) =>
        row.記録 === '読めない' && (row.前の認証 !== 'all' || row.ポート !== '前の元ポート'),
      reason: '読めない記録からは、前の認証もポートも分からない',
    },
    {
      when: (row) =>
        row.記録 !== '無し' &&
        row.記録 !== '読めない' &&
        row.前の認証 === 'all' &&
        row.ポート === '前の公開用ポート',
      reason: '前の公開が all なら、公開用のポートは開いていない',
    },
  ],
  oracle: judgeOracle,
  run: async (raw: TableRow) => {
    const row = raw as unknown as JudgeRow;
    const { judgeExposure } = await loadJudge();
    if (typeof judgeExposure !== 'function') return { kind: 'no-function', found: typeof judgeExposure };
    const { hash, scope } = TOKENS[row.認証];
    return judgeExposure({
      mainPort: MAIN_PORT[row.ポート],
      tokenValid: isValidTokenHash(hash),
      scope,
      records: readingsFor(row),
    });
  },
});

// ---------------------------------------------------------------------------
// Table 2
// ---------------------------------------------------------------------------

/** The agreed messages by the names the expectations use. */
const MESSAGES: ReadonlyArray<readonly [string, RegExp]> = [
  ['もう開いていない', /The earlier tailscale-serve session is no longer open\./],
  [
    '前の公開を閉じたと確かめられない',
    /the earlier tailscale-serve session on port 39601 could not be confirmed closed; it may still be reachable\./,
  ],
  ['記録を読めない', /the remote session record cannot be read \([^)]+\)\./],
  [
    '公開されているかもしれない',
    /port 39601 may still be published by tailscale-serve \(recorded in [^)]+\)\./,
  ],
  ['更新の中止', /Update aborted \(/],
  [
    '止めたが閉じたと確かめられない',
    /The server was stopped, but the tailscale-serve session could not be confirmed closed; it may still be reachable\./,
  ],
  [
    '記録を読めず公開が無いと確かめられない',
    /The remote session record cannot be read \([^)]+\), so it could not be confirmed that no session is open\./,
  ],
  [
    '記録を読めず何も閉じていない',
    /The remote session record cannot be read \([^)]+\), so no session was closed\./,
  ],
];

function messagesIn(text: string): string[] {
  return MESSAGES.map(([name, pattern]) => ({ name, at: text.search(pattern) }))
    .filter(({ at }) => at >= 0)
    .sort((left, right) => left.at - right.at)
    .map(({ name }) => name);
}

/** The server's own check, called the way the server calls it; opening is one more event. */
async function openServer(): Promise<number> {
  const { checkStartupExposure } = await loadDoorCheck();
  const answer =
    typeof checkStartupExposure === 'function'
      ? await checkStartupExposure({ port: PORT })
      : ({ ok: true } as const);
  if (answer.ok) {
    world.note('listen');
    return 0;
  }
  world.show(answer.message);
  return answer.exitCode;
}

const RUN_ENTRY: Record<Entry, { setUp: () => void; work: () => Promise<number | void> }> = {
  'start --daemon': { setUp: () => undefined, work: () => startDaemon() },
  '前面の start': { setUp: () => undefined, work: startForeground },
  '端末の update': { setUp: () => world.serverRuns(PORT), work: update },
  サーバー本体: { setUp: () => undefined, work: openServer },
  stop: { setUp: () => world.serverRuns(PORT), work: () => stopCommand({}) },
  'stop --issue': {
    setUp: () => world.serverRuns(PORT, ISSUE_PID, ISSUE),
    work: () => stopCommand({ issue: ISSUE }),
  },
};

defineTableTest<EntryAnswer>({
  name: '入口ごとの、残った公開の扱い（認証なし）',
  axes: {
    入口: { values: ENTRIES, neutral: 'start --daemon' },
    記録: { values: LEFTOVERS, neutral: '無し' },
  },
  oracle: entryOracle,
  run: async (raw: TableRow) => {
    const row = raw as unknown as EntryRow;
    let path = world.recordPath;
    switch (row.記録) {
      case '無し':
        break;
      case '確かめられない':
        world.outcome = { reverted: false, skipped: [], warnings: [] };
        world.put(path, serveRecord());
        break;
      case '閉じられる':
        world.put(path, serveRecord());
        break;
      case '読めない':
        world.put(path, '{ not a record');
        break;
      case '他の置き場':
        path = world.put(join(world.shared, 'remote.json'), serveRecord());
        break;
      case '違うポート':
        world.put(path, serveRecord({}, ELSEWHERE_PORT));
        break;
    }
    const { setUp, work } = RUN_ENTRY[row.入口];
    setUp();
    const code = await endOf(work);
    return {
      order: world.order,
      code,
      messages: messagesIn(world.said()),
      providerCalls: world.closes,
      record: world.kept(path),
    };
  },
});

// ---------------------------------------------------------------------------
// Reading records and markers
// ---------------------------------------------------------------------------

const inspect = (path: string): unknown => ask(stateParts.inspectRemoteState, (part) => part(path).kind);

/** Where records were found or could not be read, without their contents. */
function readings(insideWorker?: boolean): unknown {
  return ask(stateParts.inspectRemoteRecords, (part) =>
    (insideWorker === undefined ? part() : part(insideWorker)).map(({ kind, place, path, what }) => ({
      kind,
      place,
      path,
      ...(what === undefined ? {} : { what }),
    }))
  );
}

async function verdictOf(insideWorker?: boolean): Promise<unknown> {
  const { judgeExposure } = await loadJudge();
  return ask(stateParts.inspectRemoteRecords, (part) => {
    const records = insideWorker === undefined ? part() : part(insideWorker);
    return ask(judgeExposure, (judge) =>
      judge({ mainPort: PORT, tokenValid: false, scope: undefined, records })
    );
  });
}

describe('記録の読み', () => {
  const unreadable: ReadonlyArray<readonly [string, () => void]> = [
    ['字が壊れている', () => void world.put(world.recordPath, '{ not a record')],
    ['知らない版の', () => void world.put(world.recordPath, serveRecord({ schemaVersion: 99 }))],
    [
      '読む権限が無い',
      () => {
        world.put(world.recordPath, serveRecord());
        world.denied = {
          op: CONTENT_READS,
          path: (path) => path === world.recordPath,
          code: 'EACCES',
        };
      },
    ],
    ['ディレクトリになっている', () => mkdirSync(world.recordPath)],
  ];

  for (const [name, arrange] of unreadable) {
    it(`記録が、始めは無く、${name}時は「読めない」と答える`, () => {
      const before = inspect(world.recordPath);
      arrange();
      expect({ before, after: inspect(world.recordPath) }).toStrictEqual({
        before: 'none',
        after: 'unreadable',
      });
    });
  }

  it('記録が、始めは無く、道の途中がファイルの時も「無い」と答える', () => {
    const file = world.put(join(world.root, 'a-file'), 'text');
    const before = inspect(world.recordPath);
    expect({ before, after: inspect(join(file, 'remote.json')) }).toStrictEqual({
      before: 'none',
      after: 'none',
    });
  });

  const liveness: ReadonlyArray<readonly [string, () => Record<string, unknown>, boolean]> = [
    ['Tunnel のプロセスがもう居ない時は「終わった口」と読む', () => tunnelRecord(DEAD_PID), true],
    [
      'Tunnel のプロセスが他の利用者の物の時は「生きている」と読む',
      () => {
        world.processes.set(TUNNEL_PID, { port: null, foreign: true });
        return tunnelRecord(TUNNEL_PID);
      },
      false,
    ],
    ['Tunnel の番号が無い時は「生きている」と読む', () => tunnelRecord(null), false],
    ['Tunnel の番号が 1 の時は「生きている」と読む', () => tunnelRecord(1), false],
    ['Tailscale の記録は、いつも「生きている」と読む', () => serveRecord(), false],
  ];

  for (const [name, record, gone] of liveness) {
    it(`${name}`, () => {
      world.put(world.recordPath, record());
      expect(
        ask(stateParts.inspectRemoteState, (part) => {
          const { kind, gone: answered } = part(world.recordPath);
          return { kind, gone: answered };
        })
      ).toStrictEqual({ kind: 'record', gone });
    });
  }

  it('checkout で記録を書くと、道だけの印が利用者だけの権限で残り、グローバルの読みで見つかる', () => {
    remoteState.writeRemoteState(asState(serveRecord()));
    const names = existsSync(world.markersDir) ? readdirSync(world.markersDir) : [];
    const markers = names.map((name) => {
      const path = join(world.markersDir, name);
      return {
        name,
        mode: statSync(path).mode & 0o777,
        content: JSON.parse(readFileSync(path, 'utf8')) as unknown,
      };
    });
    const dirMode = names.length > 0 ? statSync(world.markersDir).mode & 0o777 : null;
    world.config = world.shared;
    expect({ markers, dirMode, found: readings() }).toStrictEqual({
      markers: [
        {
          name: `${createHash('sha256').update(world.own).digest('hex').slice(0, 16)}.json`,
          mode: 0o600,
          content: { schemaVersion: 1, recordPath: world.recordPath },
        },
      ],
      dirMode: 0o700,
      found: [{ kind: 'record', place: 'other', path: world.recordPath }],
    });
  });

  it('グローバルで記録を書くと印は残らず、checkout の読みで見つかる', () => {
    world.config = world.shared;
    remoteState.writeRemoteState(asState(serveRecord()));
    const marked = existsSync(world.markersDir);
    world.config = world.own;
    expect({ marked, found: readings() }).toStrictEqual({
      marked: false,
      found: [{ kind: 'record', place: 'other', path: join(world.shared, 'remote.json') }],
    });
  });

  it('印の先に記録が無い時は、何も無いと答える', async () => {
    const recordPath = join(world.root, 'gone-checkout', 'remote.json');
    world.put(join(world.markersDir, BROKEN_MARKER), { schemaVersion: 1, recordPath });
    expect({ found: readings(), verdict: await verdictOf() }).toStrictEqual({
      found: [],
      verdict: { kind: 'safe' },
    });
  });

  it('印の字が壊れている時は、印の道を添えて「分からない」と答える', async () => {
    const path = world.breakMarker();
    expect({ found: readings(), verdict: await verdictOf() }).toStrictEqual({
      found: [{ kind: 'unreadable', place: 'other', path, what: 'marker' }],
      verdict: { kind: 'unknown', place: 'other', what: 'marker', path },
    });
  });

  it('印の置き場に残った、印の名の形でないファイルは見ない', async () => {
    world.put(join(world.markersDir, '.DS_Store'), 'not a marker');
    world.put(join(world.markersDir, `${BROKEN_MARKER}.4242.tmp`), 'half a mark');
    expect({ found: readings(), verdict: await verdictOf() }).toStrictEqual({
      found: [],
      verdict: { kind: 'safe' },
    });
  });

  function refuseMarkers(): void {
    world.denied = {
      op: CHANGES,
      path: (path) => under(world.markersDir, path),
      code: 'EIO',
    };
  }

  function write(record: Record<string, unknown>): string {
    try {
      remoteState.writeRemoteState(asState(record));
      return '書けた';
    } catch (error) {
      return thrown(error);
    }
  }

  it('印を書けない時は、記録も書かずに投げる', () => {
    refuseMarkers();
    const result = write(serveRecord());
    expect({ result, record: existsSync(world.recordPath) }).toStrictEqual({
      result: '投げた: EIO',
      record: false,
    });
  });

  it('途中の記録と完成の記録を続けて書くと、印は 1 回だけ書かれ、2 回目は印を書けなくても記録が残る', () => {
    const first = write(serveRecord({ opening: true }));
    refuseMarkers();
    const second = write(serveRecord());
    const text = existsSync(world.recordPath) ? readFileSync(world.recordPath, 'utf8') : 'null';
    expect({
      first,
      second,
      markerWrites: world.markerWrites,
      record: JSON.parse(text) as unknown,
    }).toStrictEqual({ first: '書けた', second: '書けた', markerWrites: 1, record: serveRecord() });
  });

  for (const [name, vitest] of [
    ['差し替えだけが在る時', undefined],
    ['VITEST と差し替えの両方が在る時', 'true'],
  ] as const) {
    it(`働き手の外では、${name}も差し替えを見ずに HOME の置き場を読む`, () => {
      if (vitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = vitest;
      const dir = join(world.home, '.commandmate');
      const path = world.put(join(dir, 'remote.json'), serveRecord());
      expect({
        shared: ask(stateParts.getSharedRemoteDir, (part) => part(false)),
        found: readings(false),
      }).toStrictEqual({ shared: dir, found: [{ kind: 'record', place: 'other', path }] });
    });
  }

  it('HOME がディレクトリでない時は、共有の置き場に何も無いと数えて「安全」と答える', async () => {
    const file = world.put(join(world.root, 'home-file'), 'text');
    world.homeAnswer = () => file;
    expect({
      shared: ask(stateParts.getSharedRemoteDir, (part) => part(false)),
      found: readings(false),
      verdict: await verdictOf(false),
    }).toStrictEqual({ shared: join(file, '.commandmate'), found: [], verdict: { kind: 'safe' } });
  });

  it('HOME が決まらない時は、共有の置き場が無いと数えて「安全」と答える', async () => {
    world.homeAnswer = () => {
      throw failure('ENOENT', 'uv_os_homedir');
    };
    expect({
      shared: ask(stateParts.getSharedRemoteDir, (part) => part(false)),
      found: readings(false),
      verdict: await verdictOf(false),
    }).toStrictEqual({ shared: null, found: [], verdict: { kind: 'safe' } });
  });
});

// ---------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------

const cannotClose = (): void => {
  world.outcome = { reverted: false, skipped: [], warnings: [] };
};

describe('起動の関門', () => {
  function otherPlace(): string {
    return `${foundElsewhere()} ${stopElsewhere('or start with --auth.')}`;
  }

  it('自分の記録が閉じられても、他の置き場の公開が残る時は、どちらも閉じずに断る', async () => {
    world.put(world.recordPath, serveRecord());
    const other = world.put(join(world.shared, 'remote.json'), serveRecord());
    expect({ ...(await see(() => startDaemon())), other: world.kept(other) }).toStrictEqual({
      order: [LOOK],
      code: 3,
      text: START_FAILED + HEAD + otherPlace(),
      calls: 0,
      record: '元の字のまま',
      other: '元の字のまま',
    });
  });

  it('自分の記録が閉じられても、読めない印が在る時は、閉じずに断る', async () => {
    world.put(world.recordPath, serveRecord());
    const marker = world.breakMarker();
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [LOOK],
      code: 3,
      text: `${START_FAILED}${HEAD}a marker of a remote session record cannot be read (${marker}). ${readNext}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('閉じる間に別の記録へ替わった時は、閉じられても起動しない', async () => {
    world.put(world.recordPath, serveRecord());
    world.onClose = () => {
      world.put(world.recordPath, serveRecord({ startedAt: '2026-12-28T01:00:00.000Z' }));
    };
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [LOOK, '閉じる'],
      code: 3,
      text:
        START_FAILED +
        HEAD +
        `${replacedWhileClosing} Check it with "commandmate remote status", or start with --auth.`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('閉じる間に他の置き場へ同じポートの公開が記録された時は、閉じた事を言ったうえで、それに触れずに断る', async () => {
    const other = join(world.shared, 'remote.json');
    world.put(world.recordPath, serveRecord());
    world.onClose = () => void world.put(other, serveRecord());
    expect({ ...(await see(() => startDaemon())), other: world.kept(other) }).toStrictEqual({
      order: [LOOK, '閉じる'],
      code: 3,
      text: `${OLD_CLOSED} ${START_FAILED}${HEAD}${otherPlace()}`,
      calls: 1,
      record: '無し',
      other: '元の字のまま',
    });
  });

  it('閉じる部品が投げた時は、訳を出して起動しない', async () => {
    world.put(world.recordPath, serveRecord());
    world.onClose = () => {
      throw new Error('fake provider failure');
    };
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [LOOK, '閉じる'],
      code: 3,
      text:
        'Failed to close the tailscale-serve session: fake provider failure ' +
        `${START_FAILED}${HEAD}${unconfirmed} ${unconfirmedNext(world.recordPath)}`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('remote-only で記録を読めない時は、remote へ戻す案内で断る', async () => {
    process.env.CM_AUTH_TOKEN_HASH = HASH;
    process.env.CM_AUTH_SCOPE = 'remote-only';
    world.put(world.recordPath, '{ not a record');
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [LOOK],
      code: 3,
      text:
        `${START_FAILED}${REMOTE_ONLY_HEAD}the remote session record cannot be read (${world.recordPath}). ` +
        `Check that no session is open, then delete that file and run "commandmate remote" again. ${GUIDE}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('remote-only で他の置き場に公開の記録が在る時は、開いた所で閉じて remote へ戻す案内で断る', async () => {
    process.env.CM_AUTH_TOKEN_HASH = HASH;
    process.env.CM_AUTH_SCOPE = 'remote-only';
    const other = world.put(join(world.shared, 'remote.json'), serveRecord());
    expect(await see(() => startDaemon(), other)).toStrictEqual({
      order: [LOOK],
      code: 3,
      text:
        `${START_FAILED}${REMOTE_ONLY_HEAD}${foundElsewhere()} ` +
        stopElsewhere('then run "commandmate remote" again.'),
      calls: 0,
      record: '元の字のまま',
    });
  });

  for (const [name, daemon] of [
    ['start --daemon', true],
    ['前面の start', false],
  ] as const) {
    it(`${name} は、--port のポートを向いた公開を閉じてから起動する`, async () => {
      world.put(world.recordPath, serveRecord({}, ELSEWHERE_PORT));
      expect(
        await see(async () => (await runStart({ daemon, port: ELSEWHERE_PORT })).exitCode)
      ).toStrictEqual({
        order: [`見る 127.0.0.1:${ELSEWHERE_PORT}`, '閉じる', '起動'],
        code: 0,
        text: OLD_CLOSED,
        calls: 1,
        record: '無し',
      });
    });
  }

  it('前面の --auth つきの起動は、記録を読まず、公開に触れない', async () => {
    world.put(world.recordPath, serveRecord());
    const { order, code, calls, record } = await see(async () => (await runStart({ auth: true })).exitCode);
    expect({ order, code, calls, record, recordReads: world.recordReads }).toStrictEqual({
      order: ['起動'],
      code: 0,
      calls: 0,
      record: '元の字のまま',
      recordReads: 0,
    });
  });

  it('ポートが MCBD_PORT だけで決まる時も、そのポートの公開を閉じてから起動する', async () => {
    world.envFile(`MCBD_PORT=${PORT}\n`);
    world.put(world.recordPath, serveRecord());
    expect(await see(() => startDaemon())).toStrictEqual({
      order: ['見る 127.0.0.1:3000', LOOK, '閉じる', '起動'],
      code: 0,
      text: OLD_CLOSED,
      calls: 1,
      record: '無し',
    });
  });

  interface Refusal {
    name: string;
    arrange: () => string;
    order: string[];
    text: (path: string) => string;
    calls: number;
  }

  const refusals: readonly Refusal[] = [
    {
      name: '閉じたと確かめられない',
      arrange: () => {
        cannotClose();
        return world.put(world.recordPath, serveRecord());
      },
      order: [LOOK, '閉じる'],
      text: (path) => `${unconfirmed} ${unconfirmedNext(path)}`,
      calls: 1,
    },
    {
      name: '閉じたが記録を消せない',
      arrange: () => {
        world.denied = {
          op: new Set(['unlinkSync', 'rmSync']),
          path: (path) => path === world.recordPath,
          code: 'EACCES',
        };
        return world.put(world.recordPath, serveRecord());
      },
      order: [LOOK, '閉じる'],
      text: (path) =>
        'the earlier tailscale-serve session is no longer open, but its record could not be removed. ' +
        `Delete ${path} and start again.`,
      calls: 1,
    },
    {
      name: '記録を読めない',
      arrange: () => world.put(world.recordPath, '{ not a record'),
      order: [LOOK],
      text: (path) => `the remote session record cannot be read (${path}). ${readNext}`,
      calls: 0,
    },
    {
      name: '印を読めない',
      arrange: () => world.breakMarker(),
      order: [LOOK],
      text: (path) => `a marker of a remote session record cannot be read (${path}). ${readNext}`,
      calls: 0,
    },
    {
      name: '印の置き場を読めない',
      arrange: () => {
        const marker = world.put(join(world.markersDir, BROKEN_MARKER), {
          schemaVersion: 1,
          recordPath: join(world.root, 'gone-checkout', 'remote.json'),
        });
        world.denied = {
          op: new Set(['readdirSync', 'opendirSync']),
          path: (path) => path === world.markersDir,
          code: 'EACCES',
        };
        return marker;
      },
      order: [LOOK],
      text: () =>
        `the list of remote session records cannot be read (${world.markersDir}). ` +
        `Check the permissions of that directory, or start with --auth. ${GUIDE}`,
      calls: 0,
    },
    {
      name: '他の置き場の記録が在る',
      arrange: () => world.put(join(world.shared, 'remote.json'), serveRecord()),
      order: [LOOK],
      text: () => otherPlace(),
      calls: 0,
    },
  ];

  for (const { name, arrange, order, text, calls } of refusals) {
    it(`${name}時は、訳と次の手を出して起動しない`, async () => {
      const path = arrange();
      expect(await see(() => startDaemon(), path)).toStrictEqual({
        order,
        code: 3,
        text: START_FAILED + HEAD + text(path),
        calls,
        record: '元の字のまま',
      });
    });
  }

  it('[対照] サーバーが動いている時は、今の字で断り、公開に触れない', async () => {
    world.put(world.recordPath, serveRecord());
    world.serverRuns(PORT);
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [],
      code: 3,
      text: `Main server is already running (PID: ${MAIN_PID})`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('[対照] 開くポートが使用中の時は、今の字で断り、公開に触れない', async () => {
    world.put(world.recordPath, serveRecord());
    world.busy.add(`127.0.0.1:${PORT}`);
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [LOOK, `調べる ${PORT}`],
      code: 3,
      text:
        `${START_FAILED}Port ${PORT} on 127.0.0.1 is already in use by another process ` +
        'that is not the server recorded in the PID file (e.g. an earlier server left running). ' +
        'Stop that process or choose another port.',
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('[対照] --auth つきの起動は、記録を読まず、公開に触れない', async () => {
    world.put(world.recordPath, serveRecord());
    const { order, code, calls, record } = await see(async () =>
      (await runStart({ daemon: true, auth: true })).exitCode
    );
    expect({ order, code, calls, record, recordReads: world.recordReads }).toStrictEqual({
      order: [LOOK, '起動'],
      code: 0,
      calls: 0,
      record: '元の字のまま',
      recordReads: 0,
    });
  });

  it('前面の起動は、公開ポートが使用中なら、公開に触れず子も起こさない', async () => {
    world.put(world.recordPath, serveRecord());
    world.busy.add(`127.0.0.1:${PORT}`);
    expect(await see(startForeground)).toStrictEqual({
      order: [LOOK],
      code: 3,
      text: `${HEAD}${portTaken} ${portTakenNext}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('閉じたと確かめられないまま記録が消えた時は、読み直しが安全でも起動しない', async () => {
    cannotClose();
    world.put(world.recordPath, serveRecord());
    world.onClose = () => rmSync(world.recordPath);
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [LOOK, '閉じる'],
      code: 3,
      text: `${START_FAILED}${HEAD}${unconfirmed} ${unrecorded} Or start with --auth.`,
      calls: 1,
      record: '無し',
    });
  });

  it('MCBD_PORT だけで --issue を起動する時、公開ポートが使用中なら、公開に触れず起動しない', async () => {
    world.envFile(`MCBD_PORT=${PORT}\n`);
    world.put(world.recordPath, serveRecord());
    world.busy.add(`127.0.0.1:${PORT}`);
    expect(await see(() => startDaemon(ISSUE))).toStrictEqual({
      order: ['見る 127.0.0.1:3000', LOOK],
      code: 3,
      text: `${START_FAILED}${HEAD}${portTaken} ${portTakenNext}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('別の番地で --issue を起動する時、127.0.0.1 の公開ポートが使用中なら、公開に触れず起動しない', async () => {
    world.envFile('CM_BIND=192.0.2.10\n', ISSUE);
    world.put(world.recordPath, serveRecord());
    world.busy.add(`127.0.0.1:${PORT}`);
    expect(await see(() => startDaemon(ISSUE))).toStrictEqual({
      order: [`見る 192.0.2.10:${PORT}`, LOOK],
      code: 3,
      text: `${START_FAILED}${HEAD}${portTaken} ${portTakenNext}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('画面には手がかりを出し、安全の記録には手がかり・URL・合言葉を書かない', async () => {
    cannotClose();
    world.put(world.recordPath, serveRecord());
    world.onClose = () => rmSync(world.recordPath);
    const { text, code } = await see(() => startDaemon());
    const notice = 'start: earlier session provider=tailscale-serve reverted=false';
    const events = world.security.map((event) => JSON.stringify(event));
    const ofClosing = world.security.filter(({ details }) => details === notice);
    const others = world.security.filter(({ details }) => details !== notice);
    expect({
      text,
      code,
      closing: ofClosing.map(({ command, action }) => ({ command, action })),
      others: others.map(({ command, action }) => ({ command, action })),
      leaks: events.filter((event) =>
        [NODE_NAME, SERVE_URL, 'http://', '127.0.0.1', HASH, 'token'].some((word) => event.includes(word))
      ),
    }).toStrictEqual({
      text: `${START_FAILED}${HEAD}${unconfirmed} ${unrecorded} Or start with --auth.`,
      code: 3,
      closing: [{ command: 'start', action: 'failure' }],
      others: [{ command: 'start', action: 'failure' }],
      leaks: [],
    });
  });

  it('remote が、サーバーを止めた後に読めない印で断られた時は、起こし直していない事を終わりに 1 回言う', async () => {
    world.serverRuns(PORT);
    const marker = world.breakMarker();
    expect(
      await see(() => runRemoteUp({ auth: 'remote-only', yes: true, provider: 'cloudflare' }))
    ).toStrictEqual({
      order: ['停止', LOOK],
      code: 3,
      text:
        `${START_FAILED}${REMOTE_ONLY_HEAD}a marker of a remote session record cannot be read (${marker}). ` +
        `Check that no session is open, then delete that file and run "commandmate remote" again. ${GUIDE} ` +
        'The CommandMate server that was running was stopped and has not been started again.',
      calls: 0,
      record: '無し',
    });
  });

  it('Provider の一覧を読めない時は、訳を出して起動しない', async () => {
    world.put(world.recordPath, serveRecord());
    world.listFails = true;
    expect(await see(() => startDaemon())).toStrictEqual({
      order: [LOOK],
      code: 3,
      text:
        'Failed to close the tailscale-serve session: fake list failure ' +
        `${START_FAILED}${HEAD}${unconfirmed} ${unconfirmedNext(world.recordPath)}`,
      calls: 0,
      record: '元の字のまま',
    });
  });
});

// ---------------------------------------------------------------------------
// Updating
// ---------------------------------------------------------------------------

describe('更新の関門', () => {
  const UPDATED = ['停止', LOOK, '導入', LOOK, '起動'];

  it('.env の正しいハッシュをシェルの壊れたハッシュが隠す時は、閉じてから更新する', async () => {
    world.envFile(`CM_PORT=${PORT}\nCM_AUTH_TOKEN_HASH=${HASH}\n`);
    process.env.CM_AUTH_TOKEN_HASH = 'not-a-hash';
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    expect(await see(update)).toStrictEqual({
      order: ['閉じる', ...UPDATED],
      code: 0,
      text: OLD_CLOSED,
      calls: 1,
      record: '無し',
    });
  });

  for (const [scope, ingress] of [
    ['all', null],
    ['remote-only', INGRESS_PORT],
  ] as const) {
    it(`[対照] 画面から更新する時（${scope} で公開中）は、公開に触れずに更新する`, async () => {
      process.env.CM_AUTH_TOKEN_HASH = HASH;
      process.env.CM_AUTH_SCOPE = scope;
      world.serverRuns(PORT);
      world.put(
        world.recordPath,
        serveRecord({
          server: { pid: MAIN_PID, port: PORT, remoteIngressPort: ingress },
          authScope: scope,
        })
      );
      expect(await see(update)).toStrictEqual({
        order: UPDATED,
        code: 0,
        text: '',
        calls: 0,
        record: '元の字のまま',
      });
    });
  }

  it('npx の更新が進めない時は、止めも起こし直しもせず、錠を離して 4 で終わる', async () => {
    world.npx = true;
    world.serverRuns(PORT);
    world.put(world.recordPath, '{ not a record');
    expect(await see(() => updateCommand({ yes: true, relaunchNpx: true }))).toStrictEqual({
      order: ['錠を離す'],
      code: 4,
      text:
        `${UPDATE_HEAD}the remote session record cannot be read (${world.recordPath}). ` +
        `${NOTHING_CHANGED} ${readNextOfUpdate}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('npx の更新で、公開ポートを使っているのが止めるサーバー自身の時は、閉じてから止めて起こし直す', async () => {
    world.npx = true;
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    expect(await see(() => updateCommand({ yes: true, relaunchNpx: true }))).toStrictEqual({
      order: ['閉じる', '停止', LOOK, '起動し直し'],
      code: 0,
      text: OLD_CLOSED,
      calls: 1,
      record: '無し',
    });
  });

  it('閉じた後にサーバーを止められない時は、公開を閉じた事を言って 4 で終わる', async () => {
    world.serverRuns(PORT);
    world.stopFails = true;
    world.put(world.recordPath, serveRecord());
    expect(await see(update)).toStrictEqual({
      order: ['閉じる', '停止'],
      code: 4,
      text:
        `${OLD_CLOSED} ` +
        'Failed to stop the server. Update aborted (the remote session is already closed). ' +
        'Run "commandmate stop --force" and try again.',
      calls: 1,
      record: '無し',
    });
  });

  it('[対照] サーバーが動いていない時の更新は、公開に触れない', async () => {
    world.put(world.recordPath, serveRecord());
    expect(await see(update)).toStrictEqual({
      order: ['導入'],
      code: 0,
      text:
        'The server was not running before the update, so it was not started. ' +
        'Run "commandmate start --daemon" when you need it.',
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('[対照] 公開していない時の更新は、出る字の全体と .env を読む回数が変わらない', async () => {
    world.serverRuns(PORT);
    const { order, code, calls } = await see(update);
    expect({ order, code, calls, lines: world.prints, dotenv: world.dotenvLines }).toStrictEqual({
      order: UPDATED,
      code: 0,
      calls: 0,
      lines: [
        'Update available: v1.0.0 -> v1.0.1',
        '再起動後は .env の設定のみで起動します。',
        '--auth / --auth-expire / --cert / --key / --allow-http / --allowed-ips / --trust-proxy / --port / --dev',
        'を付けて起動していた場合は、update 後に手動で起動し直してください。',
        '（--auth は再起動のたびに新トークンが生成されるため、既存トークンは無効化されます）',
        'Stopping the main server...',
        'Server stopped',
        'Installing commandmate@latest (this may take a minute)...',
        'Updated to v1.0.1',
        'Restarting the server...',
        `Starting server at http://127.0.0.1:${PORT}`,
        `Server log: ${join(world.own, 'logs', 'server.log')}`,
        'Waiting for the server to become ready...',
        `CommandMate v1.0.1 is ready at http://127.0.0.1:${PORT}`,
        'Note: 再起動後は .env の設定のみで起動しています。',
        'commandmate status で構成を確認してください。',
      ],
      dotenv: 2,
    });
  });

  it('画面から更新する時も、remote-only で記録を読めないなら、止める前に断る', async () => {
    process.env.CM_AUTH_TOKEN_HASH = HASH;
    process.env.CM_AUTH_SCOPE = 'remote-only';
    world.serverRuns(PORT);
    world.put(world.recordPath, '{ not a record');
    expect(await see(update)).toStrictEqual({
      order: [],
      code: 4,
      text:
        `${UPDATE_HEAD}the remote session record cannot be read (${world.recordPath}). ` +
        `${NOTHING_CHANGED} ${readNextOfUpdate}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('閉じる間に別の記録へ替わった時は、何も変えていないとは言わずに更新を断る', async () => {
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.onClose = () => {
      world.put(world.recordPath, serveRecord({ startedAt: '2026-12-28T01:00:00.000Z' }));
    };
    expect(await see(update)).toStrictEqual({
      order: ['閉じる'],
      code: 4,
      text:
        `${UPDATE_HEAD}${replacedWhileClosing} ${NOT_STOPPED} ` +
        `Check it with "commandmate remote status" before you ${UPDATE_AGAIN}`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('閉じたと確かめられない時は、何も変えていないとは言わずに、止める前に更新を断る', async () => {
    cannotClose();
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    expect(await see(update)).toStrictEqual({
      order: ['閉じる'],
      code: 4,
      text:
        `${UPDATE_HEAD}${unconfirmed} ${NOT_STOPPED} ` +
        `Run "commandmate remote stop", then ${UPDATE_AGAIN} ${wayOut(world.recordPath)}`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('閉じたと確かめられないまま記録が消えた時は、手がかりを出し、もう一度の更新へ戻す', async () => {
    cannotClose();
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.onClose = () => rmSync(world.recordPath);
    expect(await see(update)).toStrictEqual({
      order: ['閉じる'],
      code: 4,
      text: `${UPDATE_HEAD}${unconfirmed} ${unrecorded} ${NOT_STOPPED} Then ${UPDATE_AGAIN}`,
      calls: 1,
      record: '無し',
    });
  });

  it('閉じたが記録を消せない時は、消す所を言い、もう一度の更新へ戻す', async () => {
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.denied = {
      op: new Set(['unlinkSync', 'rmSync']),
      path: (path) => path === world.recordPath,
      code: 'EACCES',
    };
    expect(await see(update)).toStrictEqual({
      order: ['閉じる'],
      code: 4,
      text:
        `${UPDATE_HEAD}the earlier tailscale-serve session is no longer open, ` +
        `but its record could not be removed. ${NOT_STOPPED} Delete ${world.recordPath} and ${UPDATE_AGAIN}`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('印を読めない時は、止める前に断り、もう一度の更新へ戻す', async () => {
    world.serverRuns(PORT);
    const marker = world.breakMarker();
    expect(await see(update, marker)).toStrictEqual({
      order: [],
      code: 4,
      text:
        `${UPDATE_HEAD}a marker of a remote session record cannot be read (${marker}). ` +
        `${NOTHING_CHANGED} ${readNextOfUpdate}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('印の置き場を読めない時は、権限を見る案内で、止める前に断る', async () => {
    world.serverRuns(PORT);
    const marker = world.put(join(world.markersDir, BROKEN_MARKER), {
      schemaVersion: 1,
      recordPath: join(world.root, 'gone-checkout', 'remote.json'),
    });
    world.denied = {
      op: new Set(['readdirSync', 'opendirSync']),
      path: (path) => path === world.markersDir,
      code: 'EACCES',
    };
    expect(await see(update, marker)).toStrictEqual({
      order: [],
      code: 4,
      text:
        `${UPDATE_HEAD}the list of remote session records cannot be read (${world.markersDir}). ` +
        `${NOTHING_CHANGED} Check the permissions of that directory, then ${UPDATE_AGAIN} ${GUIDE}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('他の置き場に公開の記録が在る時は、開いた所で閉じる案内で、止める前に断る', async () => {
    world.serverRuns(PORT);
    const other = world.put(join(world.shared, 'remote.json'), serveRecord());
    expect(await see(update, other)).toStrictEqual({
      order: [],
      code: 4,
      text: `${UPDATE_HEAD}${foundElsewhere()} ${NOTHING_CHANGED} ${stopElsewhere(`then ${UPDATE_AGAIN}`)}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('動いているポートと違う公開ポートが使用中の時は、公開に触れずに更新を断る', async () => {
    world.serverRuns(ELSEWHERE_PORT);
    world.busy.add(`127.0.0.1:${PORT}`);
    world.put(world.recordPath, serveRecord());
    expect(await see(update)).toStrictEqual({
      order: [LOOK],
      code: 4,
      text: `${UPDATE_HEAD}${portTaken} ${NOTHING_CHANGED} ${portTakenNext}`,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('公開ポートを使っているのが止めるサーバー自身の時は、閉じて更新する', async () => {
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    expect(await see(update)).toStrictEqual({
      order: ['閉じる', ...UPDATED],
      code: 0,
      text: OLD_CLOSED,
      calls: 1,
      record: '無し',
    });
  });

  it('導入の後に起動を断られた時は、訳・次の手・手で起こす案内の順に出す', async () => {
    cannotClose();
    world.serverRuns(PORT);
    world.onInstall = () => void world.put(world.recordPath, serveRecord());
    expect(await see(update)).toStrictEqual({
      order: ['停止', LOOK, '導入', LOOK, '閉じる'],
      code: 99,
      text:
        `Update failed: ${HEAD}${unconfirmed} ${unconfirmedNext(world.recordPath)} ` +
        'Check the server manually: commandmate status commandmate start --daemon',
      calls: 1,
      record: '元の字のまま',
    });
  });
});

// ---------------------------------------------------------------------------
// Stopping
// ---------------------------------------------------------------------------

describe('stop が閉じる公開', () => {
  const stop = (): Promise<void> => stopCommand({});
  const stopIssue = (): Promise<void> => stopCommand({ issue: ISSUE });
  const mayBeOpen =
    'The server was stopped, but the tailscale-serve session could not be confirmed closed; ' +
    'it may still be reachable.';
  const before = 'Run "commandmate remote stop" before starting a server without authentication.';
  const cannotTell = (path: string): string =>
    `The remote session record cannot be read (${path}), so it could not be confirmed that no session is open. ` +
    `Check that no session is open, then delete that file. ${GUIDE}`;
  const changedMeanwhile =
    'Another "commandmate remote" recorded a session while the server was being stopped; it was not closed. ' +
    'Check it with "commandmate remote status".';

  it('閉じる部品が投げても、サーバーは 1 回止め、4 で終わる', async () => {
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.onClose = () => {
      throw new Error('fake provider failure');
    };
    expect(await see(stop)).toStrictEqual({
      order: ['閉じる', '停止', LOOK],
      code: 4,
      text:
        'Failed to close the tailscale-serve session: fake provider failure ' +
        `${mayBeOpen} ${before} ${wayOut(world.recordPath)}`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  for (const [name, arrange] of [
    ['PID の記録が無い', () => undefined],
    ['PID の記録が古い', () => world.pidFile(PORT, DEAD_PID)],
  ] as const) {
    it(`サーバーがもう居なくても（${name}）、公開を閉じて 0 で終わる`, async () => {
      arrange();
      world.put(world.recordPath, serveRecord());
      expect(await see(stop)).toStrictEqual({
        order: ['閉じる', LOOK],
        code: 0,
        text: OLD_CLOSED,
        calls: 1,
        record: '無し',
      });
    });
  }

  it('サーバーが居ない時に閉じたと確かめられなければ、サーバーを止めたとは言わずに 4 で終わる', async () => {
    cannotClose();
    world.put(world.recordPath, serveRecord());
    expect(await see(stop)).toStrictEqual({
      order: ['閉じる', LOOK],
      code: 4,
      text:
        'The tailscale-serve session could not be confirmed closed; it may still be reachable. ' +
        `${before} ${wayOut(world.recordPath)}`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('--issue のポートを向いた公開は、主サーバーが別のポートで動いていれば、閉じてから止める', async () => {
    world.serverRuns(ELSEWHERE_PORT);
    world.serverRuns(PORT, ISSUE_PID, ISSUE);
    world.put(world.recordPath, serveRecord());
    expect(await see(stopIssue)).toStrictEqual({
      order: ['閉じる', '停止', LOOK],
      code: 0,
      text: OLD_CLOSED,
      calls: 1,
      record: '無し',
    });
  });

  it('--force の時も、公開を閉じてからサーバーを強く止める', async () => {
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    expect(await see(() => stopCommand({ force: true }))).toStrictEqual({
      order: ['閉じる', '停止 SIGKILL', LOOK],
      code: 0,
      text: OLD_CLOSED,
      calls: 1,
      record: '無し',
    });
  });

  it('公開は閉じたがサーバーを止められない時は、両方を言って 4 で終わる', async () => {
    world.serverRuns(PORT);
    world.stopFails = true;
    world.put(world.recordPath, serveRecord());
    expect(await see(stop)).toStrictEqual({
      order: ['閉じる', '停止'],
      code: 4,
      text: `${OLD_CLOSED} Failed to stop Main server`,
      calls: 1,
      record: '無し',
    });
  });

  it('サーバーが居なくても、記録を読めない時は、確かめられない事を言って 4 で終わる', async () => {
    world.put(world.recordPath, '{ not a record');
    expect(await see(stop)).toStrictEqual({
      order: [LOOK],
      code: 4,
      text: cannotTell(world.recordPath),
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('閉じる間に別の記録へ替わった時は、新しい公開を閉じずに知らせて 4 で終わる', async () => {
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.onClose = () => {
      world.put(world.recordPath, serveRecord({ startedAt: '2026-12-28T01:00:00.000Z' }));
    };
    expect(await see(stop)).toStrictEqual({
      order: ['閉じる', '停止', LOOK],
      code: 4,
      text: `${OLD_CLOSED} ${changedMeanwhile}`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('閉じたと確かめられないまま記録が消えた時は、もう開いていないとは言わず、手がかりを出して 4 で終わる', async () => {
    cannotClose();
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.onClose = () => rmSync(world.recordPath);
    expect(await see(stop)).toStrictEqual({
      order: ['閉じる', '停止', LOOK],
      code: 4,
      text: `${mayBeOpen} ${unrecorded}`,
      calls: 1,
      record: '無し',
    });
  });

  it('サーバーを止める間に別の端末が記録を書いた時は、それを閉じずに知らせて 4 で終わる', async () => {
    world.serverRuns(PORT);
    world.onStop = () => void world.put(world.recordPath, serveRecord());
    expect(await see(stop)).toStrictEqual({
      order: ['停止', LOOK],
      code: 4,
      text: changedMeanwhile,
      calls: 0,
      record: '元の字のまま',
    });
  });

  it('閉じたが記録を消せない時は、消す所を言って 4 で終わる', async () => {
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.denied = {
      op: new Set(['unlinkSync', 'rmSync']),
      path: (path) => path === world.recordPath,
      code: 'EACCES',
    };
    expect(await see(stop)).toStrictEqual({
      order: ['閉じる', '停止', LOOK],
      code: 4,
      text:
        'The tailscale-serve session is no longer open, but its record could not be removed. ' +
        `Delete ${world.recordPath}.`,
      calls: 1,
      record: '元の字のまま',
    });
  });

  it('閉じるのに 35 秒かかる時は、待つ事を 1 回言い、その後にサーバーを止めて 4 で終わる', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    cannotClose();
    world.serverRuns(PORT);
    world.put(world.recordPath, serveRecord());
    world.onClose = () => new Promise<void>((resolve) => setTimeout(resolve, 35_000));

    let end: number | string = NOT_ENDED;
    const run = stop().then(
      () => {
        end = world.exitCodes[0] ?? '終了番号が無い';
      },
      (error: unknown) => {
        end = thrown(error);
      }
    );
    await untilSeen(() => world.closes === 1);
    for (let second = 0; second < 60 && end === NOT_ENDED; second += 1) {
      for (let turn = 0; turn < 5; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    if (end !== NOT_ENDED) await run;

    expect({ order: world.order, code: end, text: world.news(), record: world.kept() }).toStrictEqual({
      order: ['閉じる', '待ちの行', '停止', LOOK],
      code: 4,
      text:
        'Waiting for the tailscale-serve session to close. This can take about half a minute. ' +
        `${mayBeOpen} ${before} ${wayOut(world.recordPath)}`,
      record: '元の字のまま',
    });
  });

  const ISSUE_LINES = [
    `Stopping Issue #${ISSUE} server (PID: ${ISSUE_PID})...`,
    `Issue #${ISSUE} server stopped`,
  ];

  it('[対照] --issue の記録のポートで主サーバーも動いている時は、公開に触れず、字も変わらない', async () => {
    // The wait for the port reads the time as well, so `Date` moves with the timers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    world.serverRuns(PORT);
    world.serverRuns(PORT, ISSUE_PID, ISSUE);
    world.put(world.recordPath, serveRecord());

    let end: number | string = NOT_ENDED;
    const run = stopIssue().then(
      () => {
        end = world.exitCodes[0] ?? '終了番号が無い';
      },
      (error: unknown) => {
        end = thrown(error);
      }
    );
    // Nothing is closed in this row, so the stop is what shows that the run got going.
    await untilSeen(() => world.order.includes('停止'));
    for (let second = 0; second < 60 && end === NOT_ENDED; second += 1) {
      for (let turn = 0; turn < 5; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    if (end !== NOT_ENDED) await run;

    expect({
      order: world.order,
      code: end,
      calls: world.closes,
      record: world.kept(),
      lines: world.prints,
    }).toStrictEqual({
      order: ['停止', LOOK],
      code: 4,
      calls: 0,
      record: '元の字のまま',
      lines: [
        `Stopping Issue #${ISSUE} server (PID: ${ISSUE_PID})...`,
        `Port ${PORT} on 127.0.0.1 is still in use after the server stopped; another process is listening on it.`,
        `Failed to stop Issue #${ISSUE} server`,
      ],
    });
  });

  it('--issue のポートが前の公開の元のポートと同じでも、公開用のポートと違う時は、触れず、何も言わない', async () => {
    world.serverRuns(PORT, ISSUE_PID, ISSUE);
    world.put(
      world.recordPath,
      serveRecord({
        server: { pid: MAIN_PID, port: PORT, remoteIngressPort: INGRESS_PORT },
        authScope: 'remote-only',
      })
    );
    const { order, code, calls, record } = await see(stopIssue);
    expect({ order, code, calls, record, lines: world.prints }).toStrictEqual({
      order: ['停止', LOOK],
      code: 0,
      calls: 0,
      record: '元の字のまま',
      lines: ISSUE_LINES,
    });
  });

  it('[対照] --issue を止める間に、違うポートの公開が記録された時は、触れず、何も言わない', async () => {
    world.serverRuns(PORT, ISSUE_PID, ISSUE);
    world.onStop = () => void world.put(world.recordPath, serveRecord({}, ELSEWHERE_PORT));
    const { order, code, calls, record } = await see(stopIssue);
    expect({ order, code, calls, record, lines: world.prints }).toStrictEqual({
      order: ['停止', LOOK],
      code: 0,
      calls: 0,
      record: '元の字のまま',
      lines: ISSUE_LINES,
    });
  });
});

// ---------------------------------------------------------------------------
// The net under the tests themselves
// ---------------------------------------------------------------------------

describe('働き手の中では、一時の置き場の外に触る前に投げる', () => {
  const CAUGHT = '投げた: RemoteTestPathError';

  /** A key file outside, in a record that is itself inside. */
  function recordWithKeyOutside(): void {
    world.put(
      world.recordPath,
      serveRecord({ pairing: { filePath: `${OUTSIDE}/remote-pairing.json`, expiresAt: FAR_FUTURE } })
    );
  }

  it('外の記録を読む前に投げる', () => {
    const result = inspect(`${OUTSIDE}/remote.json`);
    expect({ result, touches: world.outsideTouches }).toStrictEqual({ result: CAUGHT, touches: 0 });
  });

  it('外の印を読む前に投げる', () => {
    process.env.CM_REMOTE_SHARED_DIR = `${OUTSIDE}/shared`;
    const result = readings();
    expect({ result, touches: world.outsideTouches }).toStrictEqual({ result: CAUGHT, touches: 0 });
  });

  it('外へ記録を書く前に投げる', () => {
    let result = '書けた';
    try {
      remoteState.writeRemoteState(asState(serveRecord()), `${OUTSIDE}/remote.json`);
    } catch (error) {
      result = thrown(error);
    }
    expect({ result, touches: world.outsideTouches }).toStrictEqual({ result: CAUGHT, touches: 0 });
  });

  it('自分の置き場が外の時は、公開を閉じる前に投げる', async () => {
    world.serverRuns(PORT);
    world.config = `${OUTSIDE}/own`;
    const result = await endOf(() => stopCommand({}));
    expect({ result, touches: world.outsideTouches, calls: world.closes }).toStrictEqual({
      result: CAUGHT,
      touches: 0,
      calls: 0,
    });
  });

  it('閉じる記録の鍵のファイルだけが外の時も、公開を閉じる前に投げる', async () => {
    world.serverRuns(PORT);
    recordWithKeyOutside();
    const result = await endOf(() => stopCommand({}));
    expect({
      result,
      touches: world.outsideTouches,
      calls: world.closes,
      record: world.kept(),
    }).toStrictEqual({ result: CAUGHT, touches: 0, calls: 0, record: '元の字のまま' });
  });

  const passesOut: ReadonlyArray<
    readonly [string, () => void, () => Promise<number | void>, string[]]
  > = [
    ['start --daemon', () => undefined, () => startDaemon(), [LOOK]],
    ['update', () => world.serverRuns(PORT), update, []],
    ['stop（サーバーは 1 回止める）', () => world.serverRuns(PORT), () => stopCommand({}), ['停止', LOOK]],
  ];

  for (const [name, arrange, work, order] of passesOut) {
    it(`その誤りは、${name} の断りや番号に変わらずに外へ出る`, async () => {
      arrange();
      recordWithKeyOutside();
      const result = await endOf(work);
      expect({ result, order: world.order, exits: world.exitCodes }).toStrictEqual({
        result: CAUGHT,
        order,
        exits: [],
      });
    });
  }
});
