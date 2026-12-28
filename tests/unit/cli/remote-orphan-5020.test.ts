/**
 * Issue #5020: `commandmate remote` must not leave a published session behind
 * when it is cancelled or fails, and must not claim to have closed one it could
 * not confirm.
 *
 * The command and both Providers run for real. The server launch, the server
 * itself, `cloudflared` and `tailscale` are fakes; no process is started and no
 * signal is sent. A press calls only the listeners the command added since the
 * test began, so nothing reaches Vitest's own.
 *
 * Every row compares one value as a whole. A press nobody hears, a listener that
 * is not there and a run that does not end are parts of that value, not errors.
 *
 * @vitest-environment node
 */

import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defineTableTest, type TableRegister, type TableRow } from '../../helpers/table-test';
import {
  CLOSED_ORDER,
  DOORS,
  MOMENTS,
  PRESSES,
  cancelledAndClosed,
  cancelledBeforeOpening,
  cancelledWithRecord,
  publishedEnd,
  remoteOrphanOracle,
  type Door,
  type Moment,
  type Press,
  type RecordKind,
  type RemoteEnd,
} from './remote-orphan-5020.oracle';

const h = vi.hoisted(() => ({
  world: null as World | null,
  /** While true, every write or rename of the session record fails. */
  recordWritesFail: false,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const refuse = (...paths: unknown[]): void => {
    if (!h.recordWritesFail) return;
    if (paths.some((path) => typeof path === 'string' && basename(path).startsWith('remote.json'))) {
      throw Object.assign(new Error('EIO: fake write failure'), { code: 'EIO' });
    }
  };
  /** Only the record itself: its temporary files can still be removed. */
  const refuseRemoval = (path: unknown): void => {
    if (h.world?.recordRemovalFails !== true) return;
    if (typeof path === 'string' && basename(path) === 'remote.json') {
      throw Object.assign(new Error('EACCES: fake removal failure'), { code: 'EACCES' });
    }
  };
  /** Thrown rather than set by a mode, which would not stop root. */
  const refuseRead = (path: unknown): void => {
    if (h.world?.recordReadsFail !== true) return;
    if (typeof path === 'string' && basename(path) === 'remote.json') {
      throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
        code: 'EACCES',
      });
    }
  };
  const replaced = {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      refuseRead(args[0]);
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      refuse(args[0]);
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      refuse(args[0], args[1]);
      return actual.renameSync(...args);
    }) as typeof actual.renameSync,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const flags = args[1];
      if (flags !== undefined && flags !== 'r' && flags !== 0) refuse(args[0]);
      return actual.openSync(...args);
    }) as typeof actual.openSync,
    unlinkSync: ((...args: Parameters<typeof actual.unlinkSync>) => {
      refuseRemoval(args[0]);
      return actual.unlinkSync(...args);
    }) as typeof actual.unlinkSync,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      refuseRemoval(args[0]);
      return actual.rmSync(...args);
    }) as typeof actual.rmSync,
  };
  return { ...replaced, default: replaced };
});

vi.mock('../../../src/cli/utils/install-context', () => ({
  getConfigDir: (): string => h.world!.dir,
  ensureConfigDir: (): string => h.world!.dir,
  isGlobalInstall: (): boolean => true,
  isNpxExecution: (): boolean => false,
}));

vi.mock('../../../src/cli/utils/env-setup', () => ({
  getEnvPath: (): string => join(h.world!.dir, '.env'),
  getPidFilePath: (): string => join(h.world!.dir, '.commandmate.pid'),
}));

vi.mock('../../../src/cli/utils/daemon', () => ({
  DaemonManager: class {
    async isRunning(): Promise<boolean> {
      return h.world!.serverUp;
    }
    async getStatus(): Promise<unknown> {
      if (!h.world!.serverUp) return { running: false };
      const { serverPid, serverAuth } = h.world!;
      return { running: true, pid: serverPid, port: PORT, url: SERVER_URL, auth: serverAuth };
    }
    async stop(): Promise<boolean> {
      const world = h.world!;
      world.serverStops += 1;
      world.steps.push(
        world.serverStarts === 0 ? '動作中のサーバーを止める' : '起こしたサーバーを止める'
      );
      world.note('サーバーを止める');
      world.fire('サーバーを止める間');
      await turns(4);
      world.serverUp = false;
      return true;
    }
  },
}));

vi.mock('../../../src/cli/commands/start', () => ({
  runStart: async (): Promise<unknown> => {
    const world = h.world!;
    world.serverStarts += 1;
    world.steps.push('サーバーを起こす');
    world.onServerStart();
    world.serverPid = SERVER_PID;
    world.serverAuth = true;
    world.serverUp = true;
    world.envApplied = process.env.CM_AUTH_TOKEN_HASH !== undefined;
    return { ok: true, exitCode: 0, url: SERVER_URL, pid: SERVER_PID, outcome: 'listening' };
  },
}));

vi.mock('../../../src/cli/utils/server-ready', () => ({
  waitForServer: async (): Promise<boolean> => true,
}));

vi.mock('../../../src/cli/utils/server-identity', () => ({
  verifyLaunchedServer: async (): Promise<{ ok: true }> => ({ ok: true }),
}));

vi.mock('../../../src/cli/utils/security-logger', () => ({
  logSecurityEvent: (event: Record<string, unknown>): void => {
    h.world?.security.push(event);
    if (h.world?.noticesThrow) throw new Error('EIO: fake security log failure');
  },
}));

vi.mock('../../../src/cli/utils/qr-terminal', () => ({
  formatQrForTerminal: (): null => null,
}));

vi.mock('../../../src/lib/remote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/remote')>();
  return {
    ...actual,
    detectRemoteProviders: async (): Promise<unknown[]> => [
      { provider: h.world!.provider, detection: { available: true, ready: true } },
    ],
    createRemoteProviders: (): unknown[] => [h.world!.provider, ...h.world!.otherProviders],
    findFreeLoopbackPort: async (): Promise<number> => INGRESS_PORT,
  };
});

vi.mock('../../../src/lib/security/pairing-code', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/security/pairing-code')>();
  return {
    ...actual,
    consumePairingHandoff: (filePath: string): void => {
      const present = existsSync(filePath);
      actual.consumePairingHandoff(filePath);
      if (present) h.world?.note('鍵を消す');
    },
  };
});

import {
  runRemotePair,
  runRemoteStatus,
  runRemoteStop,
  runRemoteUp,
} from '../../../src/cli/commands/remote';
import {
  createCloudflareProvider,
  type CloudflareProviderDeps,
  type QuickTunnelProcess,
} from '../../../src/lib/remote/cloudflare';
import {
  createTailscaleProvider,
  type TailscaleProviderDeps,
} from '../../../src/lib/remote/tailscale';
import type { RemoteHandle, RemoteProvider } from '../../../src/lib/remote/types';

const PORT = 39480;
const INGRESS_PORT = 39481;
const SERVER_PID = 42050;
const SERVER_URL = `http://127.0.0.1:${PORT}`;
const TUNNEL_PID = 45020;
const EARLIER_PID = 45010;
const OTHER_PID = 45099;
const TUNNEL_HOST = 'fake-words-for-tests.trycloudflare.com';
const TUNNEL_URL = `https://${TUNNEL_HOST}`;
const NODE_NAME = 'fake-node.example-tailnet.ts.net';
const SERVE_URL = `https://${NODE_NAME}`;
const SERVE_KEY = `${NODE_NAME}:443/`;
const NEIGHBOUR = { '/keep': 'http://127.0.0.1:39001' };
/** A run that is still going after this long is reported as not ended. */
const RUN_CAP_MS = 4_000;
const NOT_ENDED = '終わらなかった';

const PROVIDER_ID: Record<Door, string> = {
  cloudflare: 'cloudflare-quick',
  tailscale: 'tailscale-serve',
};

const LAUNCH_ENV_KEYS = [
  'CM_AUTH_TOKEN_HASH',
  'CM_AUTH_EXPIRE',
  'CM_REMOTE_PAIRING_FILE',
  'CM_AUTH_SCOPE',
  'CM_REMOTE_INGRESS_PORT',
] as const;

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
type WatchedSignal = (typeof SIGNALS)[number];
type AnyListener = (...args: unknown[]) => void;

type PressMoment =
  | '口を開く前'
  | '口を開いた後'
  | 'URL の字'
  | '口を閉じる間'
  | 'サーバーを止める間';

interface PressPlan {
  at: PressMoment;
  signal: WatchedSignal;
  secondAt?: PressMoment;
}

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function unconfirmedLine(door: Door): string {
  return (
    `Could not confirm that the ${PROVIDER_ID[door]} session is closed; it may still be reachable. ` +
    'Run "commandmate remote stop" before starting a server without authentication.'
  );
}

const ROUTINE_LINE =
  /^(?:Provider: |Starting the CommandMate server|Waiting for the server|Server: |$)/;

function maskLine(line: string): string {
  return line
    .split(TUNNEL_URL)
    .join('<URL>')
    .split(SERVE_URL)
    .join('<URL>')
    .replace(/#code=[0-9A-Z]{26}/, '#code=<CODE>')
    .replace(/(Pairing expires: ).*$/, '$1<TIME>');
}

function stripMark(line: string): string {
  return line.replace(/^\[(?:INFO|✓|WARN|ERROR)\] /, '').trim();
}

// ---------------------------------------------------------------------------
// Listeners: only what the command added is ever called, counted or removed
// ---------------------------------------------------------------------------

const watched: ReadonlyArray<readonly [NodeJS.EventEmitter, string]> = [
  [process, 'SIGINT'],
  [process, 'SIGTERM'],
  [process, 'SIGHUP'],
  [process.stdout, 'error'],
  [process.stderr, 'error'],
];
let listenersBefore: unknown[][] = [];

function rawListenersOf(emitter: NodeJS.EventEmitter, event: string): AnyListener[] {
  return emitter.rawListeners(event) as unknown as AnyListener[];
}

function addedListeners(index: number): AnyListener[] {
  const [emitter, event] = watched[index];
  const before = listenersBefore[index] ?? [];
  return rawListenersOf(emitter, event).filter((listener) => !before.includes(listener));
}

function countAddedListeners(): number {
  return watched.reduce((sum, _entry, index) => sum + addedListeners(index).length, 0);
}

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

class World {
  readonly dir = mkdtempSync(join(tmpdir(), 'cm-5020-'));
  readonly recordPath = join(this.dir, 'remote.json');
  readonly keyPath = join(this.dir, 'remote-pairing.json');

  provider: RemoteProvider | null = null;
  /** Known to the command, but not the one it detects for a new session. */
  otherProviders: RemoteProvider[] = [];
  isOpen: () => boolean = () => false;
  closes = 0;

  serverUp = false;
  serverPid = SERVER_PID;
  serverAuth = true;
  serverStops = 0;
  serverStarts = 0;
  onServerStart: () => void = () => undefined;
  /** Servers and doors, opened and closed, in the order it happened. */
  steps: string[] = [];
  security: Array<Record<string, unknown>> = [];
  /** While true, removing the session record fails. */
  recordRemovalFails = false;
  /** While true, reading the session record is refused. */
  recordReadsFail = false;
  envApplied = false;
  private envNoted = false;

  order: string[] = [];
  /** Every shown line, with its level mark. */
  lines: string[] = [];
  /** Every print as it was made (a JSON answer is one print of many lines). */
  prints: string[] = [];

  plan: PressPlan | null = null;
  recordAtPress: RecordKind | null = null;
  pressProblems: string[] = [];
  private firstMade = false;
  private secondMade = false;

  /** From the first press on, showing a line and the security log throw. */
  throwAfterPress = false;
  noticesThrow = false;
  /** Right after the first press, stdout and stderr report an error. */
  streamsFailAfterPress = false;

  recordKind(): RecordKind {
    if (!existsSync(this.recordPath)) return '無し';
    try {
      const parsed = JSON.parse(readFileSync(this.recordPath, 'utf8')) as { opening?: unknown };
      return parsed.opening === true ? '途中' : '完成';
    } catch {
      return '読めない';
    }
  }

  recordText(): string | null {
    return existsSync(this.recordPath) ? readFileSync(this.recordPath, 'utf8') : null;
  }

  note(event: string): void {
    this.noteEnv();
    this.order.push(event);
  }

  /** The environment has no call to watch, so its state is read at every other event. */
  private noteEnv(): void {
    if (!this.envApplied || this.envNoted) return;
    if (process.env.CM_AUTH_TOKEN_HASH !== undefined) return;
    this.envNoted = true;
    this.order.push('環境を戻す');
  }

  show(print: string): void {
    this.prints.push(print);
    for (const line of print.split('\n')) {
      this.lines.push(line);
      const text = stripMark(line);
      if (text.startsWith('URL: ')) this.fire('URL の字');
      if (text === 'The remote session was closed.' || text.startsWith('Could not confirm that the ')) {
        this.note('終わりの知らせ');
      }
    }
    if (this.noticesThrow) throw new Error('EIO: fake notice failure');
  }

  /** Reached `moment`: make the planned press from a later turn of the event loop. */
  fire(moment: PressMoment): void {
    const { plan } = this;
    if (plan === null) return;
    if (!this.firstMade) {
      if (plan.at !== moment) return;
      this.firstMade = true;
    } else {
      if (plan.secondAt !== moment || this.secondMade) return;
      this.secondMade = true;
    }
    setImmediate(() => this.press(plan.signal));
  }

  /** Press before the caller goes on, where `fire` would let it finish first. */
  pressNow(signal: WatchedSignal): void {
    this.press(signal);
  }

  private press(signal: WatchedSignal): void {
    const added = addedListeners(SIGNALS.indexOf(signal));
    const first = this.recordAtPress === null;
    if (first) this.recordAtPress = this.recordKind();
    if (added.length === 0) this.pressProblems.push(`受け手なし (${signal})`);
    if (this.throwAfterPress && added.length > 0) this.noticesThrow = true;
    for (const listener of added) {
      try {
        listener.call(process, signal);
      } catch {
        this.pressProblems.push(`受け手が例外を投げた (${signal})`);
      }
    }
    if (first && this.streamsFailAfterPress) this.failStreams();
  }

  private failStreams(): void {
    for (const [index, name] of [
      [3, 'stdout'],
      [4, 'stderr'],
    ] as const) {
      const added = addedListeners(index);
      if (added.length === 0) this.pressProblems.push(`聞き手なし (${name})`);
      const error = Object.assign(new Error('write EIO'), { code: 'EIO' });
      for (const listener of added) listener.call(watched[index][0], error);
    }
  }

  /** What was said beyond the routine progress lines. */
  said(): string[] {
    return this.lines
      .map((line) => maskLine(stripMark(line)))
      .filter((line) => !ROUTINE_LINE.test(line));
  }

  countLine(text: string): number {
    return this.said().filter((line) => line === text).length;
  }

  countContaining(fragment: string): number {
    return this.said().filter((line) => line.includes(fragment)).length;
  }

  end(exit: number | string): RemoteEnd {
    this.noteEnv();
    const problems = [...this.pressProblems];
    if (this.plan !== null && !this.firstMade) problems.push('押す機会が無かった');
    if (this.plan?.secondAt !== undefined && !this.secondMade) {
      problems.push('2 回目を押す機会が無かった');
    }
    return {
      exit,
      doorOpen: this.isOpen(),
      closes: this.closes,
      record: this.recordKind(),
      keyLeft: existsSync(this.keyPath),
      serverStops: this.serverStops,
      order: [...this.order],
      said: this.said(),
      pressProblems: problems,
      listenersLeft: countAddedListeners(),
    };
  }
}

const worlds: World[] = [];

function freshWorld(): World {
  const world = new World();
  worlds.push(world);
  h.world = world;
  return world;
}

/** Run one command function to its end, or to the cap. */
async function settle(run: () => Promise<number>): Promise<number | string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(NOT_ENDED), RUN_CAP_MS);
  });
  const ended = run().catch(
    (error: unknown) => `例外: ${error instanceof Error ? error.message : String(error)}`
  );
  try {
    return await Promise.race([ended, cap]);
  } finally {
    clearTimeout(timer);
    // Let a press that is already scheduled land inside this test.
    await turns(6);
  }
}

function runUp(door: Door, json = false): Promise<number | string> {
  return settle(() => runRemoteUp({ provider: door, yes: true, port: PORT, json }));
}

// ---------------------------------------------------------------------------
// Fake cloudflared
// ---------------------------------------------------------------------------

/** Parts the Provider takes from Issue #5020 on; carried here until its type has them. */
interface TunnelCloseDeps {
  inspectTunnel: (pid: number, pidfile: string) => 'ours' | 'other' | 'gone' | 'unknown';
  exitWait: { limitMs: number; pollMs: number };
}

/** The tunnel of an earlier session, under its own PID. */
interface EarlierTunnel {
  /** What looking at it answers while it is alive. */
  answer: 'ours' | 'unknown';
  alive: boolean;
  signals: string[];
  inspections: number;
  /** Called when it is looked at for the first time. */
  onFirstInspection: () => void;
  onSignal: () => void;
}

interface CloudflareDoor {
  earlier: EarlierTunnel | null;
  spawned: number;
  alive: boolean;
  /** Whether SIGTERM ends it. */
  exits: boolean;
  signals: Array<[number, string]>;
  queries: number;
  exitWait: { limitMs: number; pollMs: number };
  onQuery: (query: number) => void;
  onSignal: () => void;
}

interface CloudflareOptions {
  exits?: boolean;
  /** The URL is known from this query on; never when null. */
  urlFromQuery?: number | null;
  urlWaitMs?: number;
}

function openCloudflare(world: World, options: CloudflareOptions = {}): CloudflareDoor {
  const urlFromQuery = options.urlFromQuery === undefined ? 1 : options.urlFromQuery;
  const exits = options.exits ?? true;
  const door: CloudflareDoor = {
    earlier: null,
    spawned: 0,
    alive: false,
    exits,
    signals: [],
    queries: 0,
    // Generous when it ends by itself, short when the limit is what the row is about.
    exitWait: { limitMs: exits ? 2_000 : 40, pollMs: 1 },
    onQuery: () => undefined,
    onSignal: () => undefined,
  };
  const emitter = new EventEmitter();

  const signalTunnel = (pid: number, signal: string): void => {
    door.signals.push([pid, signal]);
    world.closes += 1;
    door.onSignal();
    world.fire('口を閉じる間');
    if (!door.exits) return;
    void turns(4).then(() => {
      if (!door.alive) return;
      door.alive = false;
      world.note('口を閉じる');
      world.steps.push('新しい口を閉じる');
      emitter.emit('exit', null, signal);
    });
  };

  const signalEarlier = (earlier: EarlierTunnel, signal: string): void => {
    earlier.signals.push(signal);
    earlier.onSignal();
    void turns(4).then(() => {
      if (!earlier.alive) return;
      earlier.alive = false;
      world.steps.push('前の口を閉じる');
    });
  };

  const inspectEarlier = (earlier: EarlierTunnel): 'ours' | 'unknown' | 'gone' => {
    earlier.inspections += 1;
    if (earlier.inspections === 1) earlier.onFirstInspection();
    return earlier.alive ? earlier.answer : 'gone';
  };

  const child = Object.assign(emitter, {
    pid: TUNNEL_PID,
    kill: (signal: string = 'SIGTERM'): boolean => {
      signalTunnel(TUNNEL_PID, signal);
      return true;
    },
    unref: (): void => undefined,
  }) as unknown as QuickTunnelProcess;

  const deps: Partial<CloudflareProviderDeps> & TunnelCloseDeps = {
    spawn: () => {
      door.spawned += 1;
      door.alive = true;
      world.steps.push('新しい口を開く');
      return child;
    },
    kill: (pid, signal) => {
      if (door.earlier !== null && pid === EARLIER_PID) signalEarlier(door.earlier, signal);
      else signalTunnel(pid, signal);
    },
    findFreePort: async () => {
      world.fire('口を開く前');
      await turns(3);
      return 45678;
    },
    fetchHostname: async () => {
      door.queries += 1;
      door.onQuery(door.queries);
      if (door.queries === 1) world.fire('口を開いた後');
      return urlFromQuery !== null && door.queries >= urlFromQuery ? TUNNEL_HOST : null;
    },
    resolveStateDir: () => join(world.dir, 'state'),
    timing: { urlWaitMs: options.urlWaitMs ?? 3_000, metricsPreferenceMs: 60_000, pollIntervalMs: 1 },
    inspectTunnel: (pid) => {
      if (door.earlier !== null && pid === EARLIER_PID) return inspectEarlier(door.earlier);
      return door.alive ? 'ours' : 'gone';
    },
    exitWait: door.exitWait,
  };
  world.provider = createCloudflareProvider(deps);
  world.isOpen = () => door.alive;
  return door;
}

// ---------------------------------------------------------------------------
// Fake tailscale: keeps the serve configuration; `off` without a path wipes it
// ---------------------------------------------------------------------------

type ServeReply = SpawnSyncReturns<string>;

interface TailscaleDoor {
  /** Path to upstream; null is a handler that names no upstream. */
  handlers: Record<string, string | null>;
  offs: number;
  serves: number;
  /** Replaces what `serve` does; call `apply` to put the handler in place. */
  onServe: ((apply: (upstream?: string) => void) => ServeReply) | null;
  onRead: (() => ServeReply | null) | null;
  beforeServe: () => void;
  /** While false, `status` says so and no configuration is shown, though it is still there. */
  connected: boolean;
}

function reply(overrides: Partial<ServeReply> = {}): ServeReply {
  return { pid: 1, output: [], stdout: '', stderr: '', status: 0, signal: null, ...overrides };
}

function timedOut(): ServeReply {
  const error = Object.assign(new Error('spawnSync tailscale ETIMEDOUT'), { code: 'ETIMEDOUT' });
  return reply({ error, status: null, signal: 'SIGTERM' });
}

function openTailscale(
  world: World,
  handlers: Record<string, string | null> = {}
): TailscaleDoor {
  const door: TailscaleDoor = {
    handlers: { ...handlers },
    offs: 0,
    serves: 0,
    onServe: null,
    onRead: null,
    beforeServe: () => undefined,
    connected: true,
  };

  const readConfig = (): ServeReply => {
    if (door.serves === 0) world.fire('口を開く前');
    const replaced = door.onRead?.() ?? null;
    if (replaced !== null) return replaced;
    const paths = Object.entries(door.handlers);
    if (!door.connected || paths.length === 0) return reply({ stdout: '{}\n' });
    return reply({
      stdout: JSON.stringify({
        TCP: { '443': { HTTPS: true } },
        Web: {
          [`${NODE_NAME}:443`]: {
            Handlers: Object.fromEntries(
              paths.map(([path, upstream]) => [path, upstream === null ? {} : { Proxy: upstream }])
            ),
          },
        },
      }),
    });
  };

  const turnOff = (args: readonly string[]): ServeReply => {
    world.closes += 1;
    door.offs += 1;
    world.fire('口を閉じる間');
    const had = '/' in door.handlers;
    const at = args.indexOf('--set-path');
    if (at === -1) door.handlers = {};
    else delete door.handlers[args[at + 1]];
    if (had && !('/' in door.handlers)) {
      world.note('口を閉じる');
      world.steps.push(door.serves === 0 ? '前の口を閉じる' : '新しい口を閉じる');
    }
    return reply();
  };

  const serve = (args: readonly string[]): ServeReply => {
    door.beforeServe();
    door.serves += 1;
    world.steps.push('新しい口を開く');
    const path = args[args.indexOf('--set-path') + 1];
    const apply = (upstream: string = args[args.length - 1]): void => {
      door.handlers[path] = upstream;
    };
    world.fire('口を開いた後');
    if (door.onServe !== null) return door.onServe(apply);
    apply();
    return reply({ stdout: 'Serve started and running in the background.' });
  };

  const deps: Partial<TailscaleProviderDeps> & { timeoutRecheckMs: number } = {
    spawnSync: (_command, args) => {
      if (args[0] === 'status') {
        if (!door.connected) return reply({ stdout: JSON.stringify({ BackendState: 'Stopped' }) });
        return reply({
          stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: `${NODE_NAME}.` } }),
        });
      }
      if (args[0] === 'serve' && args[1] === 'status') return readConfig();
      if (args[0] === 'serve' && args.includes('off')) return turnOff(args);
      if (args[0] === 'serve') return serve(args);
      return reply({ status: 1, stderr: 'unknown command' });
    },
    timeoutRecheckMs: 5,
  };
  world.provider = createTailscaleProvider(deps);
  world.isOpen = () => '/' in door.handlers;
  return door;
}

function openDoor(world: World, door: Door): void {
  if (door === 'cloudflare') {
    // With a press planned, the URL comes late enough for the press to land first.
    openCloudflare(world, { urlFromQuery: world.plan?.at === '口を開いた後' ? 8 : 1 });
  } else {
    openTailscale(world);
  }
}

// ---------------------------------------------------------------------------
// Session records written by the test itself
// ---------------------------------------------------------------------------

function tunnelRecord(
  world: World,
  pid: number,
  overrides: Record<string, unknown> = {},
  url = TUNNEL_URL
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    provider: 'cloudflare-quick',
    url,
    startedAt: '2026-12-28T00:00:00.000Z',
    expiresAt: Date.now() + 8 * 60 * 60 * 1000,
    pairing: { filePath: world.keyPath, expiresAt: Date.now() + 10 * 60 * 1000 },
    handle: { provider: 'cloudflare-quick', url, owned: { pid, revert: null }, preexisting: null },
    server: { pid: SERVER_PID, port: PORT, remoteIngressPort: null },
    ...overrides,
  };
}

function serveRecord(world: World, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...tunnelRecord(world, TUNNEL_PID),
    provider: 'tailscale-serve',
    url: SERVE_URL,
    handle: {
      provider: 'tailscale-serve',
      url: SERVE_URL,
      owned: { pid: null, revert: { [SERVE_KEY]: SERVER_URL } },
      preexisting: { keys: [], raw: {} },
    },
    ...overrides,
  };
}

/** Written in a shape the product never uses, so "put back verbatim" can be told apart. */
function putRecord(world: World, record: Record<string, unknown>): string {
  const text = `${JSON.stringify(record)}\n\n`;
  writeFileSync(world.recordPath, text, { mode: 0o600 });
  return text;
}

function putKey(world: World): void {
  writeFileSync(
    world.keyPath,
    JSON.stringify({
      pairingHash: 'a'.repeat(64),
      expiresAt: Date.now() + 10 * 60 * 1000,
      sessionToken: 'fake-session-token-5020',
    }),
    { mode: 0o600 }
  );
}

interface RecordView {
  schemaVersion: unknown;
  opening: unknown;
  url: unknown;
  owned: unknown;
  mode: number;
}

function viewRecord(world: World): RecordView | null {
  if (!existsSync(world.recordPath)) return null;
  const parsed = JSON.parse(readFileSync(world.recordPath, 'utf8')) as {
    schemaVersion?: unknown;
    opening?: unknown;
    url?: unknown;
    handle?: { owned?: unknown };
  };
  return {
    schemaVersion: parsed.schemaVersion,
    opening: parsed.opening ?? null,
    url: parsed.url,
    owned: parsed.handle?.owned ?? null,
    mode: statSync(world.recordPath).mode & 0o777,
  };
}

// ---------------------------------------------------------------------------

let savedEnv: Array<[string, string | undefined]> = [];

beforeEach(() => {
  savedEnv = LAUNCH_ENV_KEYS.map((key) => [key, process.env[key]]);
  for (const key of LAUNCH_ENV_KEYS) delete process.env[key];
  h.recordWritesFail = false;
  listenersBefore = watched.map(([emitter, event]) => rawListenersOf(emitter, event));

  const show = (...args: unknown[]): void => {
    // eslint-disable-next-line no-control-regex
    h.world?.show(args.map(String).join(' ').replace(/\u001b\[[0-9;]*m/g, ''));
  };
  vi.spyOn(console, 'log').mockImplementation(show);
  vi.spyOn(console, 'error').mockImplementation(show);
});

afterEach(() => {
  h.recordWritesFail = false;
  h.world = null;
  for (const [index, [emitter, event]] of watched.entries()) {
    for (const listener of addedListeners(index)) emitter.removeListener(event, listener);
  }
  vi.restoreAllMocks();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const world of worlds) rmSync(world.dir, { recursive: true, force: true });
  worlds.length = 0;
});

// ---------------------------------------------------------------------------
// The table: door x moment x way of pressing
// ---------------------------------------------------------------------------

const PRESS_SIGNAL: Record<Press, WatchedSignal> = {
  'ctrl-c': 'SIGINT',
  'ctrl-c-twice': 'SIGINT',
  sigterm: 'SIGTERM',
  sighup: 'SIGHUP',
};

const PRESS_AT: Record<Exclude<Moment, 'none'>, PressMoment> = {
  'before-owned': '口を開く前',
  'after-owned': '口を開いた後',
  'same-turn-as-record': 'URL の字',
};

function planFor(moment: Moment, press: Press): PressPlan | null {
  if (moment === 'none') return null;
  const plan: PressPlan = { at: PRESS_AT[moment], signal: PRESS_SIGNAL[press] };
  if (press !== 'ctrl-c-twice') return plan;
  // With no door to close, the second press lands while the server is being stopped.
  return { ...plan, secondAt: moment === 'before-owned' ? 'サーバーを止める間' : '口を閉じる間' };
}

async function runTableRow(row: TableRow): Promise<RemoteEnd> {
  const door = row.door as Door;
  const world = freshWorld();
  world.plan = planFor(row.moment as Moment, row.press as Press);
  openDoor(world, door);
  return world.end(await runUp(door));
}

const DOOR_LABEL: Record<Door, string> = { cloudflare: 'Tunnel', tailscale: 'Serve' };
const MOMENT_LABEL: Record<Moment, string> = {
  none: '中断なし',
  'before-owned': '口を開く前',
  'after-owned': '口を開いた後',
  'same-turn-as-record': '記録と同じ手番',
};
const PRESS_LABEL: Record<Press, string> = {
  'ctrl-c': 'Ctrl+C',
  'ctrl-c-twice': 'Ctrl+C 2 回',
  sigterm: 'SIGTERM',
  sighup: 'SIGHUP',
};

const taggedRegister: TableRegister = {
  describe: (name, body) => {
    describe(name, body);
  },
  it: (name, body) => {
    const isControl = name.includes(`=${MOMENT_LABEL.none},`) || !name.startsWith('door=');
    it(isControl ? `[対照] ${name}` : name, async (ctx) => {
      await body(ctx);
    });
  },
};

const SAME_CLEANUP = 'どの信号も同じ中断で、片付けも番号も変わらない';

defineTableTest<RemoteEnd>(
  {
    name: 'remote の中断: 口 × 時点 × 押し方（Issue #5020）',
    axes: {
      door: {
        values: DOORS,
        neutral: 'cloudflare',
        label: (value: unknown) => DOOR_LABEL[value as Door],
        alike: [
          { value: 'tailscale', reason: '閉じ方は違っても、閉じる順・残る物・字・番号は口によらない' },
        ],
      },
      moment: {
        values: MOMENTS,
        neutral: 'none',
        label: (value: unknown) => MOMENT_LABEL[value as Moment],
      },
      press: {
        values: PRESSES,
        neutral: 'ctrl-c',
        label: (value: unknown) => PRESS_LABEL[value as Press],
        alike: [
          { value: 'ctrl-c-twice', reason: '2 回目からは何もしないので、1 回の時と同じ終わりになる' },
          { value: 'sigterm', reason: SAME_CLEANUP },
          { value: 'sighup', reason: SAME_CLEANUP },
        ],
      },
    },
    exclude: [
      {
        when: (row: TableRow) => row.moment === 'none' && row.press !== 'ctrl-c',
        reason: '何も押さないので、押し方で同じ行になる',
      },
    ],
    oracle: remoteOrphanOracle,
    run: runTableRow,
  },
  taggedRegister
);

// ---------------------------------------------------------------------------
// Cancelling
// ---------------------------------------------------------------------------

describe('remote の中断の片付け（Issue #5020）', () => {
  it('Tunnel: URL を待つ間の Ctrl+C は、途中の記録を残した所から、SIGTERM 1 回で閉じて片付ける', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開いた後', signal: 'SIGINT' };
    const door = openCloudflare(world, { urlFromQuery: 8 });
    const exit = await runUp('cloudflare');
    expect({
      end: world.end(exit),
      recordAtPress: world.recordAtPress,
      signals: door.signals,
    }).toStrictEqual({
      end: cancelledAndClosed(),
      recordAtPress: '途中',
      signals: [[TUNNEL_PID, 'SIGTERM']],
    });
  });

  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    it(`Tunnel: URL を待つ間の ${signal} は、閉じる間にもう 1 回来ても片付けを最後まで進める`, async () => {
      const world = freshWorld();
      world.plan = { at: '口を開いた後', signal, secondAt: '口を閉じる間' };
      openCloudflare(world, { urlFromQuery: 8 });
      expect(world.end(await runUp('cloudflare'))).toStrictEqual(cancelledAndClosed());
    });
  }

  it('Tunnel: 子が終わらない時は途中の記録を残して知らせ、次の remote stop が閉じる', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開いた後', signal: 'SIGINT' };
    const door = openCloudflare(world, { exits: false, urlFromQuery: 8 });
    const first = world.end(await runUp('cloudflare'));

    door.exits = true;
    door.exitWait.limitMs = 2_000;
    const stopped = await settle(() => runRemoteStop({}));
    const next = world.end(stopped);

    expect({
      first,
      next: { exit: next.exit, doorOpen: next.doorOpen, record: next.record, closes: next.closes },
    }).toStrictEqual({
      first: {
        ...cancelledAndClosed(),
        doorOpen: true,
        record: '途中',
        order: ['鍵を消す', '環境を戻す', 'サーバーを止める', '終わりの知らせ'],
        said: ['Cancelling: closing the remote session.', unconfirmedLine('cloudflare')],
      },
      next: { exit: 0, doorOpen: false, record: '無し', closes: 2 },
    });
  });

  it('Tunnel: 空き口を探す間の中断は、cloudflared を起こさず、何も公開しないと言う', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開く前', signal: 'SIGINT' };
    const door = openCloudflare(world);
    const exit = await runUp('cloudflare');
    expect({ end: world.end(exit), spawned: door.spawned }).toStrictEqual({
      end: cancelledBeforeOpening(),
      spawned: 0,
    });
  });

  it('Serve: serve の間に押された時は、公開で終わらず、自分の / だけを閉じる', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開いた後', signal: 'SIGINT' };
    const door = openTailscale(world, NEIGHBOUR);
    const exit = await runUp('tailscale');
    expect({ end: world.end(exit), handlers: door.handlers }).toStrictEqual({
      end: cancelledAndClosed(),
      handlers: NEIGHBOUR,
    });
  });

  it('Serve: serve 自身も同じ Ctrl+C で終わった時は、失敗ではなく中断として閉じる', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開いた後', signal: 'SIGINT' };
    const door = openTailscale(world, NEIGHBOUR);
    door.onServe = (apply) => {
      apply();
      return reply({ status: null, signal: 'SIGINT' });
    };
    const exit = await runUp('tailscale');
    expect({ end: world.end(exit), handlers: door.handlers }).toStrictEqual({
      end: cancelledAndClosed(),
      handlers: NEIGHBOUR,
    });
  });

  for (const door of DOORS) {
    it(`${DOOR_LABEL[door]}: 完成の記録と同じ手番で押された時は、その記録も消して閉じる`, async () => {
      const world = freshWorld();
      world.plan = { at: 'URL の字', signal: 'SIGINT' };
      openDoor(world, door);
      const exit = await runUp(door);
      expect({ end: world.end(exit), recordAtPress: world.recordAtPress }).toStrictEqual({
        end: cancelledWithRecord(),
        recordAtPress: '完成',
      });
    });
  }

  it('stdout と stderr が error を出しても、片付けを最後まで進める', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開いた後', signal: 'SIGHUP' };
    world.streamsFailAfterPress = true;
    openCloudflare(world, { urlFromQuery: 8 });
    expect(world.end(await runUp('cloudflare'))).toStrictEqual(cancelledAndClosed());
  });

  it('知らせの字と安全の記録が例外を投げても、片付けを最後まで進める', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開いた後', signal: 'SIGHUP' };
    world.throwAfterPress = true;
    openCloudflare(world, { urlFromQuery: 8 });
    expect(world.end(await runUp('cloudflare'))).toStrictEqual(cancelledAndClosed());
  });

  it('Tunnel: URL を返す問い合わせの間に押された時は、URL を出さず、完成の記録も書かずに閉じる', async () => {
    const world = freshWorld();
    const door = openCloudflare(world);
    door.onQuery = (query) => {
      if (query === 1) world.pressNow('SIGINT');
    };
    const recordAtSignal: RecordKind[] = [];
    door.onSignal = () => {
      recordAtSignal.push(world.recordKind());
    };
    const exit = await runUp('cloudflare');
    expect({
      end: world.end(exit),
      queries: door.queries,
      signals: door.signals,
      recordAtSignal,
    }).toStrictEqual({
      end: cancelledAndClosed(),
      queries: 1,
      signals: [[TUNNEL_PID, 'SIGTERM']],
      recordAtSignal: ['途中'],
    });
  });
});

// ---------------------------------------------------------------------------
// Failing
// ---------------------------------------------------------------------------

function failedEnd(overrides: Partial<RemoteEnd>): RemoteEnd {
  return { ...cancelledAndClosed(), order: [...CLOSED_ORDER], said: [], ...overrides };
}

const NO_URL_LINE =
  'Provider cloudflare-quick failed to start: cloudflare-quick: no public URL after 30ms';

/** The URL never comes, so the Provider gives up on its own. */
function openWithoutUrl(world: World): CloudflareDoor {
  return openCloudflare(world, { urlFromQuery: null, urlWaitMs: 30 });
}

describe('remote の公開の失敗（Issue #5020）', () => {
  const serveFailures = [
    {
      label: '時間切れ',
      answer: timedOut,
      reason: 'tailscale serve failed: spawnSync tailscale ETIMEDOUT',
    },
    {
      label: '失敗',
      answer: () => reply({ status: 1, stderr: 'serve refused' }),
      reason: 'tailscale serve exited with 1: serve refused',
    },
  ];
  for (const failure of serveFailures) {
    it(`Serve: serve が${failure.label}でも設定が入っていれば、自分の / だけを 1 回で消す`, async () => {
      const world = freshWorld();
      const door = openTailscale(world, NEIGHBOUR);
      door.onServe = (apply) => {
        apply();
        return failure.answer();
      };
      const exit = await runUp('tailscale');
      expect({ end: world.end(exit), handlers: door.handlers }).toStrictEqual({
        end: failedEnd({
          said: [`Provider tailscale-serve failed to start: tailscale-serve: ${failure.reason}`],
        }),
        handlers: NEIGHBOUR,
      });
    });
  }

  it('Serve: serve の後に設定を読めない時は、作られなかったと言わず、途中の記録を残して知らせる', async () => {
    const world = freshWorld();
    const door = openTailscale(world);
    door.onRead = () =>
      door.serves > 0 ? reply({ status: 1, stderr: 'tailscaled did not answer' }) : null;
    const { said: _said, ...end } = world.end(await runUp('tailscale'));
    const { said: _expectedSaid, ...expected } = failedEnd({
      doorOpen: true,
      closes: 0,
      record: '途中',
      order: ['鍵を消す', '環境を戻す', 'サーバーを止める', '終わりの知らせ'],
    });
    expect({
      end,
      saidNotCreated: world.countContaining('was not created'),
      saidUnconfirmed: world.countLine(unconfirmedLine('tailscale')),
    }).toStrictEqual({ end: expected, saidNotCreated: 0, saidUnconfirmed: 1 });
  });

  it('Serve: 入った / のポートが違う時は、公開とせず、触らずに途中の記録を残す', async () => {
    const world = freshWorld();
    const door = openTailscale(world);
    door.onServe = (apply) => {
      apply('http://127.0.0.1:39002');
      return reply();
    };
    const exit = await runUp('tailscale');
    const end = world.end(exit);
    expect({
      exit: end.exit,
      closes: end.closes,
      record: end.record,
      handlers: door.handlers,
      saidUnconfirmed: world.countLine(unconfirmedLine('tailscale')),
    }).toStrictEqual({
      exit: 3,
      closes: 0,
      record: '途中',
      handlers: { '/': 'http://127.0.0.1:39002' },
      saidUnconfirmed: 1,
    });
  });

  it('Serve: 入った / の向き先を読めない時は、触らずに記録を残し、remote stop の後も残る', async () => {
    const world = freshWorld();
    const door = openTailscale(world);
    door.onServe = (apply) => {
      apply(`127.0.0.1:${PORT}`);
      return reply();
    };
    const first = world.end(await runUp('tailscale'));
    const saidUnconfirmed = world.countLine(unconfirmedLine('tailscale'));
    const next = world.end(await settle(() => runRemoteStop({})));
    expect({
      first: { exit: first.exit, closes: first.closes, record: first.record },
      saidUnconfirmed,
      next: { exit: next.exit, closes: next.closes, record: next.record },
      handlers: door.handlers,
    }).toStrictEqual({
      first: { exit: 3, closes: 0, record: '途中' },
      saidUnconfirmed: 1,
      next: { exit: 4, closes: 0, record: '途中' },
      handlers: { '/': `127.0.0.1:${PORT}` },
    });
  });
});

// ---------------------------------------------------------------------------
// The record, written before the door can outlive the command
// ---------------------------------------------------------------------------

describe('remote の途中の記録（Issue #5020）', () => {
  it('Tunnel: URL を問い合わせる前に、番号の入った途中の記録が在る', async () => {
    const world = freshWorld();
    const door = openCloudflare(world);
    let during: RecordView | null = null;
    door.onQuery = (query) => {
      if (query === 1) during = viewRecord(world);
    };
    const end = world.end(await runUp('cloudflare'));
    expect({ during, exit: end.exit, record: end.record }).toStrictEqual({
      during: {
        schemaVersion: 1,
        opening: true,
        url: '',
        owned: { pid: TUNNEL_PID, revert: null },
        mode: 0o600,
      },
      exit: 0,
      record: '完成',
    });
  });

  it('Serve: serve を打つ前に、キーの入った途中の記録が在る', async () => {
    const world = freshWorld();
    const door = openTailscale(world);
    let during: RecordView | null = null;
    door.beforeServe = () => {
      during = viewRecord(world);
    };
    const end = world.end(await runUp('tailscale'));
    expect({ during, exit: end.exit, record: end.record }).toStrictEqual({
      during: {
        schemaVersion: 1,
        opening: true,
        url: SERVE_URL,
        owned: { pid: null, revert: { [SERVE_KEY]: SERVER_URL } },
        mode: 0o600,
      },
      exit: 0,
      record: '完成',
    });
  });

  const WRITE_FAILED_LINE = 'Failed to record the remote session: EIO: fake write failure';

  it('Tunnel: 途中の記録を書けない時は、URL を問い合わせずに子を閉じる', async () => {
    const world = freshWorld();
    const door = openCloudflare(world);
    h.recordWritesFail = true;
    const exit = await runUp('cloudflare');
    expect({ end: world.end(exit), queries: door.queries }).toStrictEqual({
      end: failedEnd({ said: [WRITE_FAILED_LINE] }),
      queries: 0,
    });
  });

  it('Serve: 途中の記録を書けない時は、serve を打たない', async () => {
    const world = freshWorld();
    const door = openTailscale(world);
    h.recordWritesFail = true;
    const exit = await runUp('tailscale');
    expect({ end: world.end(exit), serves: door.serves }).toStrictEqual({
      end: failedEnd({
        closes: 0,
        order: ['鍵を消す', '環境を戻す', 'サーバーを止める'],
        said: [WRITE_FAILED_LINE],
      }),
      serves: 0,
    });
  });

  it('Tunnel: 途中の記録を書けず子も終わらない時は、記録が無い事と番号を知らせる', async () => {
    const world = freshWorld();
    openCloudflare(world, { exits: false });
    h.recordWritesFail = true;
    expect(world.end(await runUp('cloudflare'))).toStrictEqual(
      failedEnd({
        doorOpen: true,
        order: ['鍵を消す', '環境を戻す', 'サーバーを止める', '終わりの知らせ'],
        said: [
          WRITE_FAILED_LINE,
          'Could not confirm that the cloudflare-quick session is closed; it may still be reachable. ' +
            'It is not recorded, so "commandmate remote stop" cannot close it. ' +
            `Check process ${TUNNEL_PID} before starting a server without authentication.`,
        ],
      })
    );
  });
});

// ---------------------------------------------------------------------------
// The record of an earlier session, and one another command wrote meanwhile
// ---------------------------------------------------------------------------

describe('remote の前の記録と、替わった記録（Issue #5020）', () => {
  // A readable record at the start would be closed first, so another command writes it
  // while this one is starting the server.
  const earlierTexts: Array<{ label: string; atStart: boolean; put: (world: World) => string }> = [
    {
      label: '読める',
      atStart: false,
      put: (world) => putRecord(world, tunnelRecord(world, EARLIER_PID)),
    },
    {
      label: '読めない',
      atStart: true,
      put: (world) => {
        const text = '{ "schemaVersion": 1, this is not a record\n';
        writeFileSync(world.recordPath, text);
        return text;
      },
    },
  ];

  for (const earlier of earlierTexts) {
    it(`新しい公開が失敗して閉じた時は、${earlier.label}前の記録を元の字のまま戻す`, async () => {
      const world = freshWorld();
      let text = '';
      const putEarlier = (): void => {
        text = earlier.put(world);
      };
      if (earlier.atStart) putEarlier();
      else world.onServerStart = putEarlier;
      const door = openWithoutUrl(world);
      let during: RecordKind | null = null;
      door.onQuery = (query) => {
        if (query === 1) during = world.recordKind();
      };
      const end = world.end(await runUp('cloudflare'));
      expect({
        exit: end.exit,
        doorOpen: end.doorOpen,
        during,
        text: world.recordText(),
        said: end.said,
      }).toStrictEqual({ exit: 3, doorOpen: false, during: '途中', text, said: [NO_URL_LINE] });
    });
  }

  it('前の記録を戻せない時は、自分の記録を消し、前の口の手がかりを知らせて 3', async () => {
    const world = freshWorld();
    world.onServerStart = () => {
      putRecord(world, tunnelRecord(world, EARLIER_PID));
    };
    const door = openWithoutUrl(world);
    door.onQuery = () => {
      h.recordWritesFail = true;
    };
    const end = world.end(await runUp('cloudflare'));
    expect({
      exit: end.exit,
      doorOpen: end.doorOpen,
      record: end.record,
      said: [...end.said].sort(),
    }).toStrictEqual({
      exit: 3,
      doorOpen: false,
      record: '無し',
      said: [
        'Could not put back the record of the earlier cloudflare-quick session ' +
          `(process ${EARLIER_PID}): EIO: fake write failure`,
        NO_URL_LINE,
      ],
    });
  });

  it('待つ間に自分の途中の記録が消えても、失敗の後に前の記録を元の字のまま戻す', async () => {
    const world = freshWorld();
    let text = '';
    world.onServerStart = () => {
      text = putRecord(world, tunnelRecord(world, EARLIER_PID));
    };
    const door = openWithoutUrl(world);
    let during: RecordKind | null = null;
    door.onQuery = (query) => {
      if (query !== 1) return;
      during = world.recordKind();
      unlinkSync(world.recordPath);
    };
    const end = world.end(await runUp('cloudflare'));
    expect({
      exit: end.exit,
      doorOpen: end.doorOpen,
      during,
      text: world.recordText(),
    }).toStrictEqual({ exit: 3, doorOpen: false, during: '途中', text });
  });

  it('待つ間に別の記録に替わった後の失敗は、別の記録に触らず、自分の口だけを閉じる', async () => {
    const world = freshWorld();
    const door = openWithoutUrl(world);
    let during: RecordKind | null = null;
    let otherText = '';
    door.onQuery = (query) => {
      if (query !== 1) return;
      during = world.recordKind();
      otherText = putRecord(world, tunnelRecord(world, OTHER_PID));
    };
    const end = world.end(await runUp('cloudflare'));
    expect({
      exit: end.exit,
      doorOpen: end.doorOpen,
      signals: door.signals,
      during,
      textKept: world.recordText() === otherText,
    }).toStrictEqual({
      exit: 3,
      doorOpen: false,
      signals: [[TUNNEL_PID, 'SIGTERM']],
      during: '途中',
      textKept: true,
    });
  });

  it('前の記録が在っても、待つ間に別の記録に替わった後の失敗は、前の記録に戻さず、別の記録を残す', async () => {
    const world = freshWorld();
    world.onServerStart = () => {
      putRecord(world, tunnelRecord(world, EARLIER_PID));
    };
    const door = openWithoutUrl(world);
    let during: RecordKind | null = null;
    let otherText = '替わらなかった';
    door.onQuery = (query) => {
      if (query !== 1) return;
      during = world.recordKind();
      otherText = putRecord(world, tunnelRecord(world, OTHER_PID));
    };
    const end = world.end(await runUp('cloudflare'));
    expect({
      exit: end.exit,
      doorOpen: end.doorOpen,
      signals: door.signals,
      during,
      text: world.recordText(),
    }).toStrictEqual({
      exit: 3,
      doorOpen: false,
      signals: [[TUNNEL_PID, 'SIGTERM']],
      during: '途中',
      text: otherText,
    });
  });

  const CHANGED_LINE =
    'The session record was changed by another command, so this session was closed.';
  for (const change of ['別の記録に替わった', '記録が無くなった'] as const) {
    it(`待つ間に${change}後に URL が出ても、完成の記録を書かず、自分の口を閉じて 3`, async () => {
      const world = freshWorld();
      const door = openCloudflare(world, { urlFromQuery: 2 });
      let textAfterChange: string | null = null;
      door.onQuery = (query) => {
        if (query !== 1) return;
        if (change === '別の記録に替わった') {
          textAfterChange = putRecord(world, tunnelRecord(world, OTHER_PID));
        } else if (existsSync(world.recordPath)) {
          unlinkSync(world.recordPath);
        }
      };
      const end = world.end(await runUp('cloudflare'));
      expect({
        exit: end.exit,
        doorOpen: end.doorOpen,
        closes: end.closes,
        keyLeft: end.keyLeft,
        serverStops: end.serverStops,
        cleanup: end.order.filter((event) => event !== '終わりの知らせ'),
        saidChanged: world.countLine(CHANGED_LINE),
        showedPairing: world.countContaining('/login#code='),
        textKept: world.recordText() === textAfterChange,
      }).toStrictEqual({
        exit: 3,
        doorOpen: false,
        closes: 1,
        keyLeft: false,
        serverStops: 1,
        cleanup: [...CLOSED_ORDER],
        saidChanged: 1,
        showedPairing: 0,
        textKept: true,
      });
    });
  }

  it('remote stop が閉じるのを待つ間に替わった別の記録は、そのまま残る', async () => {
    const world = freshWorld();
    const door = openCloudflare(world);
    door.alive = true;
    putRecord(world, tunnelRecord(world, TUNNEL_PID));
    let otherText = '';
    door.onSignal = () => {
      otherText = putRecord(world, tunnelRecord(world, OTHER_PID));
    };
    const end = world.end(await settle(() => runRemoteStop({})));
    expect({
      exit: end.exit,
      signals: door.signals,
      textKept: otherText !== '' && world.recordText() === otherText,
    }).toStrictEqual({ exit: 0, signals: [[TUNNEL_PID, 'SIGTERM']], textKept: true });
  });
});

// ---------------------------------------------------------------------------
// status / pair / stop on a record that was still being opened
// ---------------------------------------------------------------------------

describe('途中の記録の status・pair・stop（Issue #5020）', () => {
  const openingTunnel = (world: World): Record<string, unknown> =>
    tunnelRecord(world, TUNNEL_PID, { opening: true }, '');

  it('status は、まだ公開していない事と閉じ方を示し、QR の案内を出さない', async () => {
    const world = freshWorld();
    openCloudflare(world);
    putRecord(world, openingTunnel(world));
    putKey(world);
    const exit = await settle(() => runRemoteStatus({}));
    expect({
      exit,
      url: world.said().filter((line) => line.startsWith('URL:')).map((line) => line.replace(/\s+/g, ' ')),
      opening: world.countLine(
        'This session was still being opened when it was recorded. If no "commandmate remote" ' +
          'is running, close it with "commandmate remote stop".'
      ),
      qrHints: world.countContaining('QR code'),
      record: world.recordKind(),
    }).toStrictEqual({
      exit: 0,
      url: ['URL: (not published yet)'],
      opening: 1,
      qrHints: 0,
      record: '途中',
    });
  });

  it('status --json は、opening: true と url: null を返す', async () => {
    const world = freshWorld();
    openCloudflare(world);
    putRecord(world, openingTunnel(world));
    const exit = await settle(() => runRemoteStatus({ json: true }));
    const answer = JSON.parse(world.prints[world.prints.length - 1] ?? 'null') as {
      remote?: { opening?: unknown; url?: unknown } | null;
    } | null;
    const remote = answer?.remote ?? null;
    expect({
      exit,
      remote: remote === null ? '記録なし' : { opening: remote.opening ?? '欄なし', url: remote.url },
    }).toStrictEqual({ exit: 0, remote: { opening: true, url: null } });
  });

  it('pair は、URL の決まった途中の記録でも断り、合言葉を出さない', async () => {
    const world = freshWorld();
    openTailscale(world, { '/': SERVER_URL });
    putRecord(world, serveRecord(world, { opening: true }));
    putKey(world);
    const exit = await settle(() => runRemotePair({}));
    expect({
      exit,
      refused: world.countLine(
        'The remote session was not fully opened, so there is no pairing to show.'
      ),
      showedPairing: world.countContaining('/login#code='),
    }).toStrictEqual({ exit: 2, refused: 1, showedPairing: 0 });
  });

  it('stop は、途中の記録の口を閉じて記録を消し 0', async () => {
    const world = freshWorld();
    const door = openCloudflare(world);
    door.alive = true;
    putRecord(world, openingTunnel(world));
    const end = world.end(await settle(() => runRemoteStop({})));
    expect({
      exit: end.exit,
      doorOpen: end.doorOpen,
      signals: door.signals,
      record: end.record,
    }).toStrictEqual({
      exit: 0,
      doorOpen: false,
      signals: [[TUNNEL_PID, 'SIGTERM']],
      record: '無し',
    });
  });

  it('stop は、途中の記録の口が閉じない時に記録を残して 4', async () => {
    const world = freshWorld();
    const door = openCloudflare(world, { exits: false });
    door.alive = true;
    putRecord(world, openingTunnel(world));
    const end = world.end(await settle(() => runRemoteStop({})));
    expect({ exit: end.exit, closes: end.closes, record: end.record }).toStrictEqual({
      exit: 4,
      closes: 1,
      record: '途中',
    });
  });
});

// ---------------------------------------------------------------------------
// What must stay as it is
// ---------------------------------------------------------------------------

describe('remote の今のままの動き（Issue #5020）', () => {
  const handleOf: Record<Door, Record<string, unknown>> = {
    cloudflare: {
      provider: 'cloudflare-quick',
      url: TUNNEL_URL,
      owned: { pid: TUNNEL_PID, revert: null },
      preexisting: null,
    },
    tailscale: {
      provider: 'tailscale-serve',
      url: SERVE_URL,
      owned: { pid: null, revert: { [SERVE_KEY]: SERVER_URL } },
      preexisting: { keys: [], raw: {} },
    },
  };

  for (const door of DOORS) {
    it(`[対照] ${DOOR_LABEL[door]}: 公開できた時の字の全体・記録の中身・受け手の数`, async () => {
      const world = freshWorld();
      openDoor(world, door);
      const exit = await runUp(door);
      const record = JSON.parse(world.recordText() ?? 'null') as Record<string, unknown> | null;
      const pairing = record?.pairing as { filePath?: unknown; expiresAt?: unknown } | undefined;
      expect({
        exit,
        lines: world.lines.map(maskLine),
        listenersLeft: countAddedListeners(),
        record: {
          ...record,
          startedAt: typeof record?.startedAt,
          expiresAt: typeof record?.expiresAt,
          pairing: { filePath: pairing?.filePath, expiresAt: typeof pairing?.expiresAt },
        },
      }).toStrictEqual({
        exit: 0,
        lines: [
          `[✓] Provider: ${PROVIDER_ID[door]}`,
          '[INFO] Starting the CommandMate server...',
          '[INFO] Waiting for the server to become ready...',
          '[✓] Server: http://127.0.0.1:39480 (pid 42050)',
          '[✓] URL: <URL>',
          '',
          '[WARN] This terminal is too narrow for a scannable QR code. Open this URL instead:',
          '[INFO]   <URL>/login#code=<CODE>',
          '',
          '[INFO] Pairing expires: <TIME>',
        ],
        listenersLeft: 0,
        record: {
          schemaVersion: 1,
          provider: PROVIDER_ID[door],
          url: door === 'cloudflare' ? TUNNEL_URL : SERVE_URL,
          startedAt: 'string',
          expiresAt: 'number',
          pairing: { filePath: world.keyPath, expiresAt: 'number' },
          handle: handleOf[door],
          server: { pid: 42050, port: 39480, remoteIngressPort: null },
          authScope: 'all',
        },
      });
    });
  }

  it('[対照] 公開できた時の --json の最後の行の欄', async () => {
    const world = freshWorld();
    openCloudflare(world);
    const exit = await runUp('cloudflare', true);
    const answer = JSON.parse(world.prints[world.prints.length - 1] ?? 'null') as Record<
      string,
      unknown
    > | null;
    expect({ exit, keys: Object.keys(answer ?? {}), url: answer?.url }).toStrictEqual({
      exit: 0,
      keys: ['action', 'provider', 'authScope', 'url', 'pairingUrl', 'expiresAt', 'pairing', 'server'],
      url: TUNNEL_URL,
    });
  });

  for (const door of DOORS) {
    it(`[対照] ${DOOR_LABEL[door]}: 途中の印の無い古い記録を、remote stop が読んで閉じる`, async () => {
      const world = freshWorld();
      if (door === 'cloudflare') {
        openCloudflare(world).alive = true;
        putRecord(world, tunnelRecord(world, TUNNEL_PID));
      } else {
        openTailscale(world, { ...NEIGHBOUR, '/': SERVER_URL });
        putRecord(world, serveRecord(world));
      }
      const end = world.end(await settle(() => runRemoteStop({})));
      expect({
        exit: end.exit,
        doorOpen: end.doorOpen,
        closes: end.closes,
        record: end.record,
        said: end.said,
      }).toStrictEqual({
        exit: 0,
        doorOpen: false,
        closes: 1,
        record: '無し',
        said: [`Closed the ${PROVIDER_ID[door]} session. The CommandMate server is still running.`],
      });
    });
  }

  /** A Provider that never says what it is about to open. */
  function openPlainProvider(world: World, failure: string | null): void {
    let open = false;
    world.isOpen = () => open;
    world.provider = {
      id: 'cloudflare-quick',
      detect: async () => ({ available: true, ready: true }),
      start: async (): Promise<RemoteHandle> => {
        if (failure !== null) throw new Error(failure);
        open = true;
        return {
          provider: 'cloudflare-quick',
          url: TUNNEL_URL,
          owned: { pid: TUNNEL_PID, revert: null },
          preexisting: null,
        };
      },
      stop: async () => {
        world.closes += 1;
        open = false;
        return { reverted: true, skipped: [], warnings: [] };
      },
    };
  }

  it('[対照] 手がかりを渡さない Provider でも、今と同じに公開する', async () => {
    const world = freshWorld();
    openPlainProvider(world, null);
    expect(world.end(await runUp('cloudflare'))).toStrictEqual(publishedEnd());
  });

  it('[対照] 手がかりを渡さない Provider の失敗は、今と同じに片付け、前の記録に触らない', async () => {
    const world = freshWorld();
    let text = '';
    world.onServerStart = () => {
      text = putRecord(world, tunnelRecord(world, EARLIER_PID));
    };
    openPlainProvider(world, 'fake start failure');
    const end = world.end(await runUp('cloudflare'));
    expect({ end, text: world.recordText() }).toStrictEqual({
      end: failedEnd({
        closes: 0,
        record: '完成',
        order: ['鍵を消す', '環境を戻す', 'サーバーを止める'],
        said: ['Provider cloudflare-quick failed to start: fake start failure'],
      }),
      text,
    });
  });
});

// ---------------------------------------------------------------------------
// An earlier session is closed before a new one is opened
// ---------------------------------------------------------------------------

describe('remote をもう一度実行した時の前の公開（Issue #5020）', () => {
  /** What the test's own records say; the command never writes this moment. */
  const PUT_STARTED_AT = '2026-12-28T00:00:00.000Z';
  const RUNNING_PID = 42040;
  const EARLIER_URL = 'https://earlier-words-for-tests.trycloudflare.com';
  /** Not the upstream of the new session, so a line naming the wrong one shows. */
  const EARLIER_UPSTREAM = 'http://127.0.0.1:39470';
  const EARLIER_CLUE: Record<Door, string> = {
    cloudflare: `process ${EARLIER_PID}`,
    tailscale: `${SERVE_KEY} -> ${EARLIER_UPSTREAM}`,
  };
  const STARTING_LINE = 'Starting the CommandMate server...';
  const SERVER_LEFT_STOPPED =
    'The CommandMate server that was running was stopped and has not been started again.';

  /** Lines the command already had around these; whatever else is shown is compared. */
  const KNOWN_LINE = new RegExp(
    '^(?:$|Waiting for the server|Server: |Remote listener: |URL: |This terminal is too narrow|' +
      '<URL>/login#code=|Pairing expires: |A CommandMate server is already running |' +
      'Exposing it remotely |Its token was fixed at startup |Stop it with "commandmate stop")'
  );

  interface ReopenEnd {
    exit: number | string;
    steps: string[];
    /** Signals sent to the tunnel of the earlier session. */
    earlierSignals: string[];
    offs: number;
    serverStarts: number;
    opened: number;
    /** The text when the test wrote it, the fields when the command did. */
    record: unknown;
    keyLeft: boolean;
    said: string[];
    security: unknown[];
  }

  function recordValue(world: World): unknown {
    const text = world.recordText();
    if (text === null) return '無し';
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return text;
    }
    if (parsed.startedAt === PUT_STARTED_AT) return text;
    const pairing = parsed.pairing as Record<string, unknown> | undefined;
    return {
      ...parsed,
      startedAt: typeof parsed.startedAt,
      expiresAt: typeof parsed.expiresAt,
      pairing: { ...pairing, expiresAt: typeof pairing?.expiresAt },
    };
  }

  /** The wording of a Provider's warning is its own; here it counts, with the PID it names. */
  function saidAfterProvider(world: World): string[] {
    const from = world.lines.findIndex((line) => stripMark(line).startsWith('Provider: '));
    return world.lines
      .slice(from + 1)
      .map((line) => {
        if (!line.startsWith('[WARN]   ')) return maskLine(stripMark(line));
        return line.includes(String(EARLIER_PID)) ? `<警告 ${EARLIER_PID}>` : '<警告>';
      })
      .filter((line) => !KNOWN_LINE.test(line));
  }

  function reopenEnd(
    world: World,
    exit: number | string,
    doors: { tunnel?: CloudflareDoor; serve?: TailscaleDoor }
  ): ReopenEnd {
    return {
      exit,
      steps: [...world.steps],
      earlierSignals: [...(doors.tunnel?.earlier?.signals ?? [])],
      offs: doors.serve?.offs ?? 0,
      serverStarts: world.serverStarts,
      opened: (doors.tunnel?.spawned ?? 0) + (doors.serve?.serves ?? 0),
      record: recordValue(world),
      keyLeft: existsSync(world.keyPath),
      said: saidAfterProvider(world),
      security: world.security
        .filter((event) => String(event.details).startsWith('up: earlier session'))
        .map((event) => ({ ...event, timestamp: typeof event.timestamp })),
    };
  }

  function closedEvent(door: Door, reverted: boolean): unknown {
    return {
      timestamp: 'string',
      command: 'remote',
      action: reverted ? 'success' : 'failure',
      details: `up: earlier session provider=${PROVIDER_ID[door]} reverted=${reverted}`,
    };
  }

  function closingLine(door: Door): string {
    return `Closing the earlier ${PROVIDER_ID[door]} session before opening a new one.`;
  }

  function noLongerOpenLine(door: Door): string {
    return `The earlier ${PROVIDER_ID[door]} session is no longer open.`;
  }

  /** Not closed for sure, and the record is still there. */
  function keptLines(world: World, door: Door): string[] {
    return [
      `Could not confirm that the earlier ${PROVIDER_ID[door]} session is closed; ` +
        'it may still be reachable. Nothing new was published. ' +
        'Run "commandmate remote stop" before starting a server without authentication.',
      `If that keeps failing, check ${EARLIER_CLUE[door]} yourself. ` +
        `Only after you know that the session is closed, delete ${world.recordPath}.`,
    ];
  }

  /** The record of the new session, as the command writes it. */
  function newRecord(world: World, door: Door, scope: 'all' | 'remote-only' = 'all'): unknown {
    const url = door === 'cloudflare' ? TUNNEL_URL : SERVE_URL;
    return {
      schemaVersion: 1,
      provider: PROVIDER_ID[door],
      url,
      startedAt: 'string',
      expiresAt: 'number',
      pairing: { filePath: world.keyPath, expiresAt: 'number' },
      handle:
        door === 'cloudflare'
          ? {
              provider: 'cloudflare-quick',
              url,
              owned: { pid: TUNNEL_PID, revert: null },
              preexisting: null,
            }
          : {
              provider: 'tailscale-serve',
              url,
              owned: { pid: null, revert: { [SERVE_KEY]: SERVER_URL } },
              preexisting: { keys: [], raw: {} },
            },
      server: {
        pid: SERVER_PID,
        port: PORT,
        remoteIngressPort: scope === 'remote-only' ? INGRESS_PORT : null,
      },
      authScope: scope,
    };
  }

  /** An earlier tunnel was closed, then the new one was published. */
  function reopened(world: World, overrides: Partial<ReopenEnd> = {}): ReopenEnd {
    return {
      exit: 0,
      steps: ['前の口を閉じる', 'サーバーを起こす', '新しい口を開く'],
      earlierSignals: ['SIGTERM'],
      offs: 0,
      serverStarts: 1,
      opened: 1,
      record: newRecord(world, 'cloudflare'),
      keyLeft: true,
      said: [closingLine('cloudflare'), noLongerOpenLine('cloudflare'), STARTING_LINE],
      security: [closedEvent('cloudflare', true)],
      ...overrides,
    };
  }

  /** Nothing was touched beyond looking, and nothing new was opened. */
  function refused(
    overrides: Partial<ReopenEnd> & Pick<ReopenEnd, 'record' | 'said'>
  ): ReopenEnd {
    return {
      exit: 3,
      steps: [],
      earlierSignals: [],
      offs: 0,
      serverStarts: 0,
      opened: 0,
      keyLeft: false,
      security: [closedEvent('cloudflare', false)],
      ...overrides,
    };
  }

  /** The new session is a tunnel; an earlier one is running under its own PID. */
  function openAfterTunnel(
    world: World,
    answer: EarlierTunnel['answer']
  ): { door: CloudflareDoor; earlier: EarlierTunnel } {
    const door = openCloudflare(world);
    const earlier: EarlierTunnel = {
      answer,
      alive: true,
      signals: [],
      inspections: 0,
      onFirstInspection: () => undefined,
      onSignal: () => undefined,
    };
    door.earlier = earlier;
    putKey(world);
    return { door, earlier };
  }

  function putTunnel(world: World, overrides: Record<string, unknown> = {}): string {
    return putRecord(world, tunnelRecord(world, EARLIER_PID, overrides, EARLIER_URL));
  }

  function putServe(world: World): string {
    putKey(world);
    return putRecord(
      world,
      serveRecord(world, {
        handle: {
          provider: 'tailscale-serve',
          url: SERVE_URL,
          owned: { pid: null, revert: { [SERVE_KEY]: EARLIER_UPSTREAM } },
          preexisting: { keys: [], raw: {} },
        },
      })
    );
  }

  /** The earlier session is a Serve handler, the new one a tunnel. */
  function openAfterServe(
    world: World,
    upstream: string
  ): { tunnel: CloudflareDoor; serve: TailscaleDoor } {
    const serve = openTailscale(world, { '/': upstream });
    world.otherProviders = [world.provider!];
    return { tunnel: openCloudflare(world), serve };
  }

  function runServerWithoutAuth(world: World): void {
    world.serverUp = true;
    world.serverPid = RUNNING_PID;
    world.serverAuth = false;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('Tunnel の後の Tunnel: 前へ SIGTERM を 1 回送って閉じてから、サーバーと新しい口を開く', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    putTunnel(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(reopened(world));
  });

  it('Serve の後の Serve: 前の / を off 1 回で消してから公開する', async () => {
    const world = freshWorld();
    const serve = openTailscale(world, { '/': EARLIER_UPSTREAM });
    putServe(world);
    const exit = await runUp('tailscale');
    expect(reopenEnd(world, exit, { serve })).toStrictEqual(
      reopened(world, {
        earlierSignals: [],
        offs: 1,
        record: newRecord(world, 'tailscale'),
        said: [closingLine('tailscale'), noLongerOpenLine('tailscale'), STARTING_LINE],
        security: [closedEvent('tailscale', true)],
      })
    );
  });

  it('前の記録が途中の物でも、その口を閉じてから公開する', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    putRecord(world, tunnelRecord(world, EARLIER_PID, { opening: true }, ''));
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(reopened(world));
  });

  it('前の Tunnel が自分の物か分からない時は、環境も受け手も置かないうちに、信号を送らず 3', async () => {
    const world = freshWorld();
    const { door, earlier } = openAfterTunnel(world, 'unknown');
    let atInspection: { env: string[]; listeners: number } | string = '調べていない';
    earlier.onFirstInspection = () => {
      atInspection = {
        env: LAUNCH_ENV_KEYS.filter((key) => process.env[key] !== undefined),
        listeners: countAddedListeners(),
      };
    };
    const text = putTunnel(world);
    const exit = await runUp('cloudflare');
    expect({ end: reopenEnd(world, exit, { tunnel: door }), atInspection }).toStrictEqual({
      end: refused({
        record: text,
        said: [
          closingLine('cloudflare'),
          `<警告 ${EARLIER_PID}>`,
          ...keptLines(world, 'cloudflare'),
        ],
      }),
      atInspection: { env: [], listeners: 0 },
    });
  });

  it('前の Serve の向き先を読めない時は、off を打たず、キーと向き先を知らせて 3', async () => {
    const world = freshWorld();
    const doors = openAfterServe(world, '127.0.0.1:39470');
    const text = putServe(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, doors)).toStrictEqual(
      refused({
        record: text,
        said: [closingLine('tailscale'), '<警告>', ...keptLines(world, 'tailscale')],
        security: [closedEvent('tailscale', false)],
      })
    );
  });

  it('前の Serve の公開の後に Tailscale が切れている時は、閉じたと読まず、公開せずに 3', async () => {
    const world = freshWorld();
    const doors = openAfterServe(world, EARLIER_UPSTREAM);
    doors.serve.connected = false;
    const text = putServe(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, doors)).toStrictEqual(
      refused({
        record: text,
        said: [closingLine('tailscale'), '<警告>', ...keptLines(world, 'tailscale')],
        security: [closedEvent('tailscale', false)],
      })
    );
  });

  it('[対照] 前の口の stop が投げた時は、その理由を、閉じたと確かめられない知らせの前に出して 3', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    world.provider = {
      ...world.provider!,
      stop: async () => {
        throw new Error('fake close failure');
      },
    };
    const text = putTunnel(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      refused({
        record: text,
        said: [
          closingLine('cloudflare'),
          'Failed to close the cloudflare-quick session: fake close failure',
          ...keptLines(world, 'cloudflare'),
        ],
      })
    );
  });

  it('前の Serve の / が別の向き先になっていた時は、触らず、警告 1 つで公開する', async () => {
    const world = freshWorld();
    const doors = openAfterServe(world, 'http://127.0.0.1:39002');
    putServe(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, doors)).toStrictEqual(
      reopened(world, {
        steps: ['サーバーを起こす', '新しい口を開く'],
        earlierSignals: [],
        said: [
          closingLine('tailscale'),
          '<警告>',
          noLongerOpenLine('tailscale'),
          STARTING_LINE,
        ],
        security: [closedEvent('tailscale', true)],
      })
    );
  });

  it('前の口を閉じる間に別の記録に替わった時は、公開せず、その記録を残して remote status を案内する', async () => {
    const world = freshWorld();
    const { door, earlier } = openAfterTunnel(world, 'ours');
    putTunnel(world);
    let otherText = '替わらなかった';
    earlier.onSignal = () => {
      otherText = putRecord(world, tunnelRecord(world, OTHER_PID));
    };
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      refused({
        steps: ['前の口を閉じる'],
        earlierSignals: ['SIGTERM'],
        record: otherText,
        said: [
          closingLine('cloudflare'),
          'Another "commandmate remote" recorded a session while the earlier one was being closed, ' +
            'so nothing new was published. Check it with "commandmate remote status".',
        ],
        security: [closedEvent('cloudflare', true)],
      })
    );
  });

  it('[対照] 前の記録が無い時は、前の公開について何も言わず、記録もせずに公開する', async () => {
    const world = freshWorld();
    const door = openCloudflare(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      reopened(world, {
        steps: ['サーバーを起こす', '新しい口を開く'],
        earlierSignals: [],
        said: [STARTING_LINE],
        security: [],
      })
    );
  });

  it('[対照] 前の記録を読めない時は、口を閉じにいかずに公開する', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    writeFileSync(world.recordPath, '{ "schemaVersion": 1, this is not a record\n');
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      reopened(world, {
        steps: ['サーバーを起こす', '新しい口を開く'],
        earlierSignals: [],
        said: [STARTING_LINE],
        security: [],
      })
    );
  });

  it('前の記録を権限で読めない時は、新しい口を閉じ、記録の道と理由を知らせ、前の記録に触らずに 3', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    const text = putTunnel(world);
    world.recordReadsFail = true;
    const exit = await runUp('cloudflare');
    world.recordReadsFail = false;
    expect({
      end: reopenEnd(world, exit, { tunnel: door }),
      signals: door.signals,
      queries: door.queries,
    }).toStrictEqual({
      end: refused({
        steps: [
          'サーバーを起こす',
          '新しい口を開く',
          '新しい口を閉じる',
          '起こしたサーバーを止める',
        ],
        serverStarts: 1,
        opened: 1,
        record: text,
        said: [
          STARTING_LINE,
          'Failed to record the remote session: ' +
            `EACCES: permission denied, open '${world.recordPath}'`,
        ],
        security: [],
      }),
      signals: [[TUNNEL_PID, 'SIGTERM']],
      queries: 0,
    });
  });

  it('記録の道がディレクトリの時は、新しい口を閉じ、記録の道と理由を知らせ、ディレクトリを残して 3', async () => {
    const world = freshWorld();
    const door = openCloudflare(world);
    mkdirSync(world.recordPath);
    const exit = await runUp('cloudflare');
    expect({
      end: world.end(exit),
      signals: door.signals,
      queries: door.queries,
      directoryKept: statSync(world.recordPath).isDirectory(),
    }).toStrictEqual({
      end: failedEnd({
        record: '読めない',
        said: [
          'Failed to record the remote session: ' +
            `EISDIR: illegal operation on a directory, read '${world.recordPath}'`,
        ],
      }),
      signals: [[TUNNEL_PID, 'SIGTERM']],
      queries: 0,
      directoryKept: true,
    });
  });

  it('[対照] 認証ありのサーバーが動作中の時は、前の口に触らずに 2', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    world.serverUp = true;
    world.serverPid = RUNNING_PID;
    const text = putTunnel(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      refused({ exit: 2, record: text, keyLeft: true, said: [], security: [] })
    );
  });

  for (const change of ['消えた', '別の物に替わった'] as const) {
    it(`閉じたと確かめられず、調べる間に記録が${change}時は、公開せず、番号を知らせて 3`, async () => {
      const world = freshWorld();
      const { door, earlier } = openAfterTunnel(world, 'unknown');
      putTunnel(world);
      let left = '変わらなかった';
      earlier.onFirstInspection = () => {
        if (change === '消えた') {
          unlinkSync(world.recordPath);
          left = '無し';
        } else {
          left = putRecord(world, tunnelRecord(world, OTHER_PID));
        }
      };
      const exit = await runUp('cloudflare');
      expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
        refused({
          record: left,
          said: [
            closingLine('cloudflare'),
            `<警告 ${EARLIER_PID}>`,
            'Could not confirm that the earlier cloudflare-quick session is closed; ' +
              'it may still be reachable. Nothing new was published. It is no longer recorded, ' +
              'so "commandmate remote stop" cannot close it. ' +
              `Check process ${EARLIER_PID} before starting a server without authentication.`,
          ],
        })
      );
    });
  }

  it('認証なしのサーバーが動作中の時は、サーバーを止め、前の口を閉じてから、新しく起こして公開する', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    runServerWithoutAuth(world);
    putTunnel(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      reopened(world, {
        steps: [
          '動作中のサーバーを止める',
          '前の口を閉じる',
          'サーバーを起こす',
          '新しい口を開く',
        ],
      })
    );
  });

  it('動作中のサーバーを止めた後に前の口を閉じられない時は、止まったままだとも知らせて 3', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'unknown');
    runServerWithoutAuth(world);
    const text = putTunnel(world);
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      refused({
        steps: ['動作中のサーバーを止める'],
        record: text,
        said: [
          closingLine('cloudflare'),
          `<警告 ${EARLIER_PID}>`,
          ...keptLines(world, 'cloudflare'),
          SERVER_LEFT_STOPPED,
        ],
      })
    );
  });

  it('前の口を閉じたのに記録を消せない時は、公開せず、記録の消し方を知らせて 3', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    const text = putTunnel(world);
    world.recordRemovalFails = true;
    const exit = await runUp('cloudflare');
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      refused({
        steps: ['前の口を閉じる'],
        earlierSignals: ['SIGTERM'],
        record: text,
        said: [
          closingLine('cloudflare'),
          'The earlier cloudflare-quick session is no longer open, but its record could not be ' +
            `removed, so nothing new was published. Delete ${world.recordPath} and run ` +
            '"commandmate remote" again.',
        ],
        security: [closedEvent('cloudflare', true)],
      })
    );
  });

  // The new server drops authentication on its own port, so an earlier door left
  // open there would be reachable without a token (Issue #5021).
  it('--auth all の後の --auth remote-only も、前の口を閉じてからサーバーを起こす', async () => {
    vi.stubEnv('CM_BIND', '127.0.0.1');
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    putTunnel(world, { authScope: 'all' });
    const exit = await settle(() =>
      runRemoteUp({ provider: 'cloudflare', yes: true, port: PORT, auth: 'remote-only' })
    );
    expect(reopenEnd(world, exit, { tunnel: door })).toStrictEqual(
      reopened(world, { record: newRecord(world, 'cloudflare', 'remote-only') })
    );
  });

  it('--json でも前の口を閉じた事を途中に出し、最後の出力の JSON は前の公開が無い時と同じ', async () => {
    const world = freshWorld();
    const { door } = openAfterTunnel(world, 'ours');
    putTunnel(world);
    const exit = await runUp('cloudflare', true);

    // The last print is the answer; only what came before it is judged as lines.
    const answer = world.prints[world.prints.length - 1] ?? '';
    world.lines = world.lines.slice(0, -answer.split('\n').length);

    expect({
      end: reopenEnd(world, exit, { tunnel: door }),
      // Compared as text, so the order of the fields counts too.
      answer: answer
        .replace(/#code=[0-9A-Z]{26}(?=")/g, '#code=<CODE>')
        .replace(/"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/g, '"<ISO>"'),
    }).toStrictEqual({
      end: reopened(world),
      answer: JSON.stringify(
        {
          action: 'up',
          provider: 'cloudflare-quick',
          authScope: 'all',
          url: TUNNEL_URL,
          pairingUrl: `${TUNNEL_URL}/login#code=<CODE>`,
          expiresAt: '<ISO>',
          pairing: { expiresAt: '<ISO>' },
          server: { pid: SERVER_PID, port: PORT, url: SERVER_URL, remoteIngressPort: null },
        },
        null,
        2
      ),
    });
  });
});

describe('remote の失敗と同時の中断（Issue #5020）', () => {
  it('手がかりを渡さない Provider が、Ctrl+C の届く直前に失敗しても、失敗ではなく中断として片付ける', async () => {
    const world = freshWorld();
    world.plan = { at: '口を開いた後', signal: 'SIGINT' };
    world.provider = {
      id: 'cloudflare-quick',
      detect: async () => ({ available: true, ready: true }),
      start: async (): Promise<RemoteHandle> => {
        // Books the press for a later turn; the failure leaves in this one.
        world.fire('口を開いた後');
        throw new Error('fake start failure');
      },
      stop: async () => {
        world.closes += 1;
        return { reverted: true, skipped: [], warnings: [] };
      },
    };
    expect(world.end(await runUp('cloudflare'))).toStrictEqual(cancelledBeforeOpening());
  });
});

// ---------------------------------------------------------------------------
// What the user is told when a session is closed, or could not be
// ---------------------------------------------------------------------------

describe('remote が閉じた時・閉じられない時の知らせ（Issue #5020）', () => {
  const CLUE: Record<Door, string> = {
    cloudflare: `process ${TUNNEL_PID}`,
    tailscale: `${SERVE_KEY} -> ${SERVER_URL}`,
  };
  const KEPT_LINE = 'The state file was kept so "commandmate remote stop" can be retried.';
  const OPENING_LINE =
    'This session was still being opened when it was recorded. If no "commandmate remote" ' +
    'is running, close it with "commandmate remote stop".';
  const NOT_OPENED_LINE = 'The remote session was not fully opened, so there is no pairing to show.';

  const wayOutLine = (world: World, door: Door): string =>
    `If that keeps failing, check ${CLUE[door]} yourself. ` +
    `Only after you know that the session is closed, delete ${world.recordPath}.`;

  /** A door that is open, with its record. */
  function openRecorded(world: World, door: Door, overrides: Record<string, unknown> = {}): void {
    if (door === 'cloudflare') {
      openCloudflare(world).alive = true;
      const url = overrides.opening === true ? '' : TUNNEL_URL;
      putRecord(world, tunnelRecord(world, TUNNEL_PID, overrides, url));
    } else {
      openTailscale(world, { ...NEIGHBOUR, '/': SERVER_URL });
      putRecord(world, serveRecord(world, overrides));
    }
  }

  // --- a node that is not connected ----------------------------------------------

  it('Tailscale が切れている間の remote stop は、記録を残して 4、つなぎ直した後の stop は閉じて 0', async () => {
    const world = freshWorld();
    const door = openTailscale(world, { ...NEIGHBOUR, '/': SERVER_URL });
    const text = putRecord(world, serveRecord(world));
    door.connected = false;
    const firstExit = await settle(() => runRemoteStop({}));
    const first = {
      exit: firstExit,
      offs: door.offs,
      textKept: world.recordText() === text,
      saidClosed: world.countContaining('Closed'),
      wayOut: world.countLine(wayOutLine(world, 'tailscale')),
    };

    door.connected = true;
    const nextExit = await settle(() => runRemoteStop({}));
    expect({
      first,
      next: { exit: nextExit, record: world.recordKind(), handlers: door.handlers },
    }).toStrictEqual({
      first: { exit: 4, offs: 0, textKept: true, saidClosed: 0, wayOut: 1 },
      next: { exit: 0, record: '無し', handlers: NEIGHBOUR },
    });
  });

  // --- a close that takes long ---------------------------------------------------

  const WAITING_LINE =
    'Waiting for the cloudflare-quick session to close. This can take about half a minute.';

  /** A Provider whose `stop()` answers only when the test lets it. */
  function holdStop(world: World): { called: () => number; release: () => void } {
    let calls = 0;
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.provider = {
      id: 'cloudflare-quick',
      detect: async () => ({ available: true, ready: true }),
      start: async (): Promise<RemoteHandle> => ({
        provider: 'cloudflare-quick',
        url: TUNNEL_URL,
        owned: { pid: TUNNEL_PID, revert: null },
        preexisting: null,
      }),
      stop: async () => {
        calls += 1;
        await released;
        return { reverted: true, skipped: [], warnings: [] };
      },
    };
    return { called: () => calls, release };
  }

  /** Only what waits by the clock; a turn of the event loop stays real. */
  function useFakeClock(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  }

  const closingCommands: Array<{ name: string; run: () => Promise<number> }> = [
    { name: 'remote stop', run: () => runRemoteStop({}) },
    {
      name: 'もう一度の remote',
      run: () => runRemoteUp({ provider: 'cloudflare', yes: true, port: PORT, json: false }),
    },
  ];

  for (const command of closingCommands) {
    it(`${command.name}: 口が 3 秒で閉じない時は、待っている事を 1 回だけ知らせる`, async () => {
      const world = freshWorld();
      const held = holdStop(world);
      putRecord(world, tunnelRecord(world, EARLIER_PID));
      useFakeClock();
      try {
        const running = command.run();
        await turns(6);
        const called = held.called();
        await vi.advanceTimersByTimeAsync(2_900);
        const before = world.countLine(WAITING_LINE);
        await vi.advanceTimersByTimeAsync(200);
        const after = world.countLine(WAITING_LINE);
        await vi.advanceTimersByTimeAsync(30_000);
        const muchLater = world.countLine(WAITING_LINE);
        held.release();
        const exit = await running;
        expect({
          called,
          before,
          after,
          muchLater,
          exit,
          timersLeft: vi.getTimerCount(),
        }).toStrictEqual({
          called: 1,
          before: 0,
          after: 1,
          muchLater: 1,
          exit: 0,
          timersLeft: 0,
        });
      } finally {
        held.release();
        vi.useRealTimers();
      }
    });

    it(`[対照] ${command.name}: 口がすぐ閉じた時は、待っている事を言わず、時計も残さない`, async () => {
      const world = freshWorld();
      const held = holdStop(world);
      held.release();
      putRecord(world, tunnelRecord(world, EARLIER_PID));
      useFakeClock();
      try {
        const exit = await command.run();
        const timersLeft = vi.getTimerCount();
        await vi.advanceTimersByTimeAsync(30_000);
        expect({
          called: held.called(),
          exit,
          timersLeft,
          waiting: world.countLine(WAITING_LINE),
        }).toStrictEqual({ called: 1, exit: 0, timersLeft: 0, waiting: 0 });
      } finally {
        vi.useRealTimers();
      }
    });
  }

  for (const command of [
    { name: 'stop --json', action: 'stop', expired: false, run: () => runRemoteStop({ json: true }) },
    {
      name: '期限切れの status --json',
      action: 'status',
      expired: true,
      run: () => runRemoteStatus({ json: true }),
    },
  ]) {
    it(`[対照] ${command.name}: 口が 3 秒で閉じなくても、出力の全部が JSON 1 つのまま`, async () => {
      const world = freshWorld();
      const held = holdStop(world);
      putRecord(
        world,
        tunnelRecord(world, EARLIER_PID, command.expired ? { expiresAt: Date.now() - 1_000 } : {})
      );
      useFakeClock();
      try {
        const running = command.run();
        await turns(6);
        const called = held.called();
        await vi.advanceTimersByTimeAsync(33_000);
        const printedWhileWaiting = world.prints.length;
        held.release();
        const exit = await running;
        // The whole output, not its last print: a caller pipes all of it into a parser.
        const answer = JSON.parse(world.prints.join('\n')) as { action?: unknown };
        expect({
          called,
          printedWhileWaiting,
          exit,
          prints: world.prints.length,
          action: answer.action,
          timersLeft: vi.getTimerCount(),
        }).toStrictEqual({
          called: 1,
          printedWhileWaiting: 0,
          exit: 0,
          prints: 1,
          action: command.action,
          timersLeft: 0,
        });
      } finally {
        held.release();
        vi.useRealTimers();
      }
    });
  }

  // --- a session that was still being opened ---------------------------------------

  for (const door of DOORS) {
    it(`${DOOR_LABEL[door]}: 途中の記録の remote stop は、閉じたとだけ言い、サーバーが動いているとは言わない`, async () => {
      const world = freshWorld();
      openRecorded(world, door, { opening: true });
      const end = world.end(await settle(() => runRemoteStop({})));
      expect({
        exit: end.exit,
        doorOpen: end.doorOpen,
        record: end.record,
        said: end.said,
      }).toStrictEqual({
        exit: 0,
        doorOpen: false,
        record: '無し',
        said: [`Closed the ${PROVIDER_ID[door]} session.`],
      });
    });
  }

  it('途中の記録の期限切れの status は、閉じたとだけ言い、サーバーが動いているとは言わない', async () => {
    const world = freshWorld();
    openRecorded(world, 'cloudflare', { opening: true, expiresAt: Date.now() - 1_000 });
    const end = world.end(await settle(() => runRemoteStatus({})));
    expect({
      exit: end.exit,
      doorOpen: end.doorOpen,
      record: end.record,
      closed: world.countLine('The remote session expired and its provider was closed.'),
      stillRunning: world.countContaining('The server is still running.'),
    }).toStrictEqual({ exit: 0, doorOpen: false, record: '無し', closed: 1, stillRunning: 0 });
  });

  it('途中の記録の pair は、status と同じ案内を出し、もう一度の remote を勧めない', async () => {
    const world = freshWorld();
    openRecorded(world, 'tailscale', { opening: true });
    putKey(world);
    const exit = await settle(() => runRemotePair({}));
    expect({ exit, said: world.said() }).toStrictEqual({
      exit: 2,
      said: [NOT_OPENED_LINE, OPENING_LINE],
    });
  });

  it('途中の記録の pair --json も、hint に status と同じ案内を入れる', async () => {
    const world = freshWorld();
    openRecorded(world, 'tailscale', { opening: true });
    putKey(world);
    const exit = await settle(() => runRemotePair({ json: true }));
    expect({ exit, answer: JSON.parse(world.prints.join('\n')) as unknown }).toStrictEqual({
      exit: 2,
      answer: {
        action: 'pair',
        pairingUrl: null,
        pairing: { state: 'unavailable' },
        error: NOT_OPENED_LINE,
        hint: OPENING_LINE,
      },
    });
  });

  // --- `remote stop` that could not close -------------------------------------------

  for (const door of DOORS) {
    it(`${DOOR_LABEL[door]}: remote stop で閉じられない時は、調べる物と、消してよい記録の道も知らせて 4`, async () => {
      const world = freshWorld();
      if (door === 'cloudflare') {
        openCloudflare(world, { exits: false }).alive = true;
        putRecord(world, tunnelRecord(world, TUNNEL_PID));
      } else {
        // An upstream that cannot be read as ours or as somebody else's.
        openTailscale(world, { '/': `127.0.0.1:${PORT}` });
        putRecord(world, serveRecord(world));
      }
      const end = world.end(await settle(() => runRemoteStop({})));
      expect({
        exit: end.exit,
        record: end.record,
        // The Provider's own warning comes first and is not what this row is about.
        warnings: end.said.length - 3,
        said: end.said.slice(-3),
      }).toStrictEqual({
        exit: 4,
        record: '完成',
        warnings: 1,
        said: [
          `Failed to close the ${PROVIDER_ID[door]} session.`,
          KEPT_LINE,
          wayOutLine(world, door),
        ],
      });
    });
  }

  it('remote stop で閉じられず、その間に別の記録に替わった時は、その記録を消せとは言わずに 4', async () => {
    const world = freshWorld();
    const door = openCloudflare(world, { exits: false });
    door.alive = true;
    putRecord(world, tunnelRecord(world, TUNNEL_PID));
    let otherText = '替わらなかった';
    door.onSignal = () => {
      otherText = putRecord(world, tunnelRecord(world, OTHER_PID));
    };
    const end = world.end(await settle(() => runRemoteStop({})));
    expect({
      exit: end.exit,
      warnings: end.said.length - 2,
      said: end.said.slice(-2),
      saidKept: world.countContaining('The state file was kept'),
      saidDelete: world.countContaining('delete'),
      text: world.recordText(),
    }).toStrictEqual({
      exit: 4,
      warnings: 1,
      said: [
        'Failed to close the cloudflare-quick session.',
        'It is no longer recorded, so "commandmate remote stop" cannot close it. ' +
          `Check process ${TUNNEL_PID} before starting a server without authentication.`,
      ],
      saidKept: 0,
      saidDelete: 0,
      text: otherText,
    });
  });

  // --- an expired session that `status` could not close ------------------------------

  const TRY_AGAIN_LINE = 'Run "commandmate remote stop" to try closing it again.';
  const NO_LONGER_RECORDED = 'It is no longer recorded';
  const EXPIRED_NOT_CLOSED = [
    '[WARN] The remote session expired but could not be closed: see below',
    `[WARN]   cloudflare-quick: pid ${TUNNEL_PID} was sent SIGTERM but is not known to have exited`,
  ];

  /** An expired session whose tunnel does not end. */
  function openExpiredStuck(world: World): { door: CloudflareDoor; text: string } {
    const door = openCloudflare(world, { exits: false });
    door.alive = true;
    const text = putRecord(
      world,
      tunnelRecord(world, TUNNEL_PID, { expiresAt: Date.now() - 1_000 })
    );
    return { door, text };
  }

  it('[先に赤] 期限切れの status で閉じられない時は、警告の後ろに、もう一度閉じる手を知らせる', async () => {
    const world = freshWorld();
    const { text } = openExpiredStuck(world);
    const exit = await settle(() => runRemoteStatus({}));
    expect({
      exit,
      textKept: world.recordText() === text,
      lastLines: world.lines.slice(-3),
      tryAgain: world.countLine(TRY_AGAIN_LINE),
      noLongerRecorded: world.countContaining(NO_LONGER_RECORDED),
    }).toStrictEqual({
      exit: 0,
      textKept: true,
      lastLines: [...EXPIRED_NOT_CLOSED, `[INFO] ${TRY_AGAIN_LINE}`],
      tryAgain: 1,
      noLongerRecorded: 0,
    });
  });

  it('[先に赤] 期限切れの status で閉じられず、その間に別の記録に替わった時は、remote stop を勧めず、調べる物を知らせる', async () => {
    const world = freshWorld();
    const { door } = openExpiredStuck(world);
    let otherText = '替わらなかった';
    door.onSignal = () => {
      otherText = putRecord(world, tunnelRecord(world, OTHER_PID));
    };
    const exit = await settle(() => runRemoteStatus({}));
    expect({
      exit,
      text: world.recordText(),
      lastLines: world.lines.slice(-3),
      tryAgain: world.countLine(TRY_AGAIN_LINE),
      noLongerRecorded: world.countContaining(NO_LONGER_RECORDED),
    }).toStrictEqual({
      exit: 0,
      text: otherText,
      lastLines: [
        ...EXPIRED_NOT_CLOSED,
        '[WARN] It is no longer recorded, so "commandmate remote stop" cannot close it. ' +
          `Check process ${TUNNEL_PID} before starting a server without authentication.`,
      ],
      tryAgain: 0,
      noLongerRecorded: 1,
    });
  });

  it('[対照] 期限切れの status --json で閉じられない時は、出力の全部が JSON 1 つのまま', async () => {
    const world = freshWorld();
    const { text } = openExpiredStuck(world);
    const exit = await settle(() => runRemoteStatus({ json: true }));
    // stdout and stderr both land in `prints`, so one print is all there was.
    const answer = JSON.parse(world.prints[0] ?? 'null') as {
      remote?: { closed?: unknown } | null;
    } | null;
    expect({
      exit,
      textKept: world.recordText() === text,
      prints: world.prints.length,
      closed: answer?.remote?.closed,
      tryAgain: world.countContaining(TRY_AGAIN_LINE),
      noLongerRecorded: world.countContaining(NO_LONGER_RECORDED),
    }).toStrictEqual({
      exit: 0,
      textKept: true,
      prints: 1,
      closed: false,
      tryAgain: 0,
      noLongerRecorded: 0,
    });
  });

  // --- `remote` that could not close its own session ----------------------------------

  /** A Provider that says what it opened, then answers or fails as told. */
  function openTalkingProvider(
    world: World,
    options: { startFailure?: string; stop: RemoteProvider['stop'] }
  ): void {
    const handle: RemoteHandle = {
      provider: 'cloudflare-quick',
      url: TUNNEL_URL,
      owned: { pid: TUNNEL_PID, revert: null },
      preexisting: null,
    };
    world.provider = {
      id: 'cloudflare-quick',
      detect: async () => ({ available: true, ready: true }),
      start: async ({ onOwned }): Promise<RemoteHandle> => {
        onOwned?.(handle);
        if (options.startFailure !== undefined) throw new Error(options.startFailure);
        return handle;
      },
      stop: async (given) => {
        world.closes += 1;
        return options.stop(given);
      },
    };
  }

  const closeFailures: Array<{ label: string; stop: RemoteProvider['stop']; shown: string }> = [
    {
      label: '警告つきで閉じられない',
      stop: async () => ({ reverted: false, skipped: [], warnings: ['fake close warning'] }),
      shown: '[WARN]   fake close warning',
    },
    {
      label: '閉じる時に投げた',
      stop: async () => {
        throw new Error('fake close failure');
      },
      shown: '[ERROR] Failed to close the cloudflare-quick session: fake close failure',
    },
  ];
  for (const failure of closeFailures) {
    it(`公開が返った後の中断で、${failure.label}時は、その理由を終わりの知らせの前に出す`, async () => {
      const world = freshWorld();
      world.plan = { at: 'URL の字', signal: 'SIGINT' };
      openTalkingProvider(world, { stop: failure.stop });
      const end = world.end(await runUp('cloudflare'));
      expect({
        exit: end.exit,
        closes: end.closes,
        record: end.record,
        said: end.said,
        shown: world.lines.filter((line) => line === failure.shown).length,
        pressProblems: end.pressProblems,
      }).toStrictEqual({
        exit: 3,
        closes: 1,
        record: '完成',
        said: [
          'URL: <URL>',
          'Cancelling: closing the remote session.',
          stripMark(failure.shown),
          unconfirmedLine('cloudflare'),
        ],
        shown: 1,
        pressProblems: [],
      });
    });
  }

  it('[対照] 手がかりを渡した後に、閉じたかを言わずに失敗した Provider の口は、remote が 1 回で閉じる', async () => {
    const world = freshWorld();
    openTalkingProvider(world, {
      startFailure: 'fake start failure',
      stop: async () => {
        world.note('口を閉じる');
        return { reverted: true, skipped: [], warnings: [] };
      },
    });
    expect(world.end(await runUp('cloudflare'))).toStrictEqual(
      failedEnd({ said: ['Provider cloudflare-quick failed to start: fake start failure'] })
    );
  });
});
