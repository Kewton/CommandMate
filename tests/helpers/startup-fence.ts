/**
 * Fences for the tests that run `server.ts`'s startup (Issue #5002).
 *
 * The startup looks at its port with a real TCP connect, drives tmux after the
 * port opens, and lists every process of the machine to signal some of them.
 * `real-server-fence.ts` covers none of these (it wraps `fetch` only). So:
 *
 *  - connect: a connect to port 3000, to 60301, or to a port the suite was
 *    started with is refused before anything is sent;
 *  - tmux: `PATH` holds fakes only, `HOME` and the tmux socket directory are
 *    private;
 *  - process list: the listing of all processes is refused before it starts;
 *  - signals: a signal to a process this test did not start is refused unsent.
 *
 * The product swallows most of these refusals, so a refusal alone would leave a
 * test green. Each one is recorded, and {@link expectStartupFencesClean} compares
 * the records with none: call it at the start and at the end of every test.
 *
 * What it does not see: `spawnSync` / `execFileSync` / `execSync` (they do not
 * go through `ChildProcess.prototype.spawn`), and `ChildProcess#kill`, which
 * reaches only a child this process started.
 */

import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect } from 'vitest';
import { installFakeAgyPath } from './fake-agy-path';
import { installRealServerFence } from './real-server-fence';

/** Always refused, whatever the environment says. */
export const NAMED_FENCED_PORTS: readonly number[] = [3000, 60301];

/**
 * The named ports plus the ones kept from the start of this worker. The kept
 * ones are asked of `installRealServerFence`, because `tests/setup.ts` has
 * already removed `CM_PORT` from the environment by now.
 */
export function startupFencePorts(kept: readonly number[] = installRealServerFence(process.env)): number[] {
  return [...new Set([...NAMED_FENCED_PORTS, ...kept])].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// connect
// ---------------------------------------------------------------------------

export interface ConnectTarget {
  host: string;
  port: number;
}

/**
 * Where a `Socket#connect` call goes, or null for a local socket path.
 *
 * Reads the three shapes: an options object, port and host, and the single
 * `[options, callback]` array `net.connect` / `net.createConnection` hand over.
 */
export function connectTargetOf(args: readonly unknown[]): ConnectTarget | null {
  const list: readonly unknown[] = Array.isArray(args[0]) ? args[0] : args;
  const first = list[0];
  if (typeof first === 'object' && first !== null) {
    const { host, port } = first as { host?: unknown; port?: unknown };
    if (port === undefined || port === null) return null;
    return { host: typeof host === 'string' ? host : 'localhost', port: Number(port) };
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return { host: typeof list[1] === 'string' ? list[1] : 'localhost', port: Number(first) };
  }
  return null;
}

type AnyConnect = (this: net.Socket, ...args: unknown[]) => net.Socket;

/** Replace `net.Socket.prototype.connect`; returns the undo. */
export function replaceSocketConnect(build: (previous: AnyConnect) => AnyConnect): () => void {
  const prototype = net.Socket.prototype as unknown as { connect: AnyConnect };
  const previous = prototype.connect;
  prototype.connect = build(previous);
  return () => {
    prototype.connect = previous;
  };
}

/** Fail `socket` the way a closed port does, without connecting. */
export function failConnect(socket: net.Socket, code: string, target: ConnectTarget): net.Socket {
  const error = Object.assign(new Error(`connect ${code} ${target.host}:${target.port} (refused by the test)`), {
    code,
    syscall: 'connect',
    address: target.host,
    port: target.port,
  });
  process.nextTick(() => socket.destroy(error));
  return socket;
}

export interface ConnectFence {
  readonly refused: ConnectTarget[];
  restore(): void;
}

export function installConnectFence(ports: readonly number[]): ConnectFence {
  const refused: ConnectTarget[] = [];
  const restore = replaceSocketConnect(
    (previous) =>
      function fencedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
        const target = connectTargetOf(args);
        if (target !== null && ports.includes(target.port)) {
          refused.push(target);
          return failConnect(this, 'ECONNREFUSED', target);
        }
        return Reflect.apply(previous, this, args) as net.Socket;
      }
  );
  return { refused, restore };
}

// ---------------------------------------------------------------------------
// process list and signals
// ---------------------------------------------------------------------------

interface SpawnInput {
  file?: string;
  args?: readonly string[];
}
type AnySpawn = (this: ChildProcess, options: SpawnInput) => unknown;

/** Replace `ChildProcess.prototype.spawn`, which every async start goes through. */
export function replaceChildSpawn(build: (previous: AnySpawn) => AnySpawn): () => void {
  const prototype = ChildProcess.prototype as unknown as { spawn: AnySpawn };
  const previous = prototype.spawn;
  prototype.spawn = build(previous);
  return () => {
    prototype.spawn = previous;
  };
}

const ALL_PROCESSES = /(^|[/\s])ps\s.*-eo\s+pid,ppid,command(\s|$)/;

/** The command line of a start that lists every process, else null. */
function allProcessListing(options: SpawnInput): string | null {
  // `args` starts with argv[0]; the file is what is really run.
  const line = [options.file ?? '', ...(options.args ?? []).slice(1)].join(' ');
  return ALL_PROCESSES.test(line) ? line : null;
}

function refusal(what: string): Error {
  return Object.assign(new Error(`${what} (refused by the test)`), { code: 'EPERM' });
}

export interface RefusedSignal {
  pid: number;
  signal: string | number;
}

export interface CleanupFence {
  readonly processLists: string[];
  readonly signals: RefusedSignal[];
  restore(): void;
}

export function installCleanupFence(): CleanupFence {
  const processLists: string[] = [];
  const signals: RefusedSignal[] = [];
  const ownChildren = new Set<number>();

  const restoreSpawn = replaceChildSpawn(
    (previous) =>
      function fencedSpawn(this: ChildProcess, options: SpawnInput): unknown {
        const listing = allProcessListing(options);
        if (listing !== null) {
          processLists.push(listing);
          throw refusal(listing);
        }
        const result = Reflect.apply(previous, this, [options]) as unknown;
        if (typeof this.pid === 'number') ownChildren.add(this.pid);
        return result;
      }
  );

  const previousKill = process.kill;
  process.kill = ((pid: number, signal?: string | number): true => {
    // A negative pid names the process group of that child.
    if (signal !== 0 && !ownChildren.has(Math.abs(pid))) {
      signals.push({ pid, signal: signal ?? 'SIGTERM' });
      throw refusal(`kill ${pid}`);
    }
    return Reflect.apply(previousKill, process, [pid, signal]) as true;
  }) as typeof process.kill;

  return {
    processLists,
    signals,
    restore() {
      process.kill = previousKill;
      restoreSpawn();
    },
  };
}

// ---------------------------------------------------------------------------
// tmux
// ---------------------------------------------------------------------------

/** No session; knows `display-popup`; every other call succeeds silently. */
const FAKE_TMUX_BODY = [
  'case "$1" in',
  '  list-commands) [ "$2" = display-popup ] && echo "display-popup (popup) [-E]" ;;',
  'esac',
  'exit 0',
].join('\n');

const TMUX_ENV_KEYS = ['TMUX', 'TMUX_TMPDIR'] as const;

/** The file `PATH` resolves `name` to, or null. */
export function resolveOnPath(name: string, searchPath: string = process.env.PATH ?? ''): string | null {
  for (const dir of searchPath.split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

export interface TmuxFence {
  /** Sandbox root, under the OS temp directory. */
  readonly root: string;
  /** The private `HOME`. */
  readonly home: string;
  /** Whether `PATH` still resolves `tmux` to the fake this fence made. */
  isFake(): boolean;
  restore(): void;
}

export function installTmuxFence(): TmuxFence {
  const saved = TMUX_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  const fake = installFakeAgyPath({ extraBinaries: { tmux: FAKE_TMUX_BODY } });
  const socketDir = path.join(fake.root, 'tmux');
  fs.mkdirSync(socketDir);
  delete process.env.TMUX;
  process.env.TMUX_TMPDIR = socketDir;

  const fakeTmux = path.join(fake.root, 'bin', 'tmux');
  return {
    root: fake.root,
    home: path.join(fake.root, 'home'),
    isFake: () => resolveOnPath('tmux') === fakeTmux,
    restore() {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fake.restore();
    },
  };
}

// ---------------------------------------------------------------------------
// all of them
// ---------------------------------------------------------------------------

export interface FenceReport {
  connects: ConnectTarget[];
  processLists: string[];
  signals: RefusedSignal[];
  tmuxIsFake: boolean;
}

export interface StartupFences {
  readonly root: string;
  readonly home: string;
  report(): FenceReport;
  restore(): void;
}

export function installStartupFences(): StartupFences {
  const ports = startupFencePorts();
  const tmux = installTmuxFence();
  const connect = installConnectFence(ports);
  const cleanup = installCleanupFence();
  return {
    root: tmux.root,
    home: tmux.home,
    report: () => ({
      connects: [...connect.refused],
      processLists: [...cleanup.processLists],
      signals: [...cleanup.signals],
      tmuxIsFake: tmux.isFake(),
    }),
    restore() {
      cleanup.restore();
      connect.restore();
      tmux.restore();
    },
  };
}

/** Red when anything was refused, or when `tmux` is not the fake. */
export function expectStartupFencesClean(fences: StartupFences): void {
  expect(fences.report()).toEqual({ connects: [], processLists: [], signals: [], tmuxIsFake: true });
}
