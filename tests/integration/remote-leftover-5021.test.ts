/**
 * Issue #5021: real `commandmate start` and `commandmate stop` processes, with a
 * session that an earlier `commandmate remote` left behind.
 *
 * The CLI runs from source as one process. Its PATH holds only stand-ins for
 * `npm`, `cloudflared` and `tailscale`, plus links to `node` and `ps`; HOME, the
 * working directory and TMPDIR are a fresh directory per row. `remote` itself is
 * never run: the earlier session's record is written by the row. The port is
 * written into `.env`, because `stop` has no other way to learn it.
 *
 * Signals go only to processes a row started, and to a stand-in only after `ps`
 * showed that its command names this row's directory. Never to a group.
 *
 * @vitest-environment node
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installConnectFence, type ConnectFence } from '../helpers/startup-fence';

const WORKTREE = resolve(__dirname, '../..');
const CLI_ENTRY = join(WORKTREE, 'src/cli/index.ts');
const LOADER = join(WORKTREE, 'node_modules/tsx/dist/loader.mjs');
const FIXTURES = join(WORKTREE, 'tests/fixtures/remote');
const STAND_INS = {
  npm: join(FIXTURES, 'fake-bin-5020.cjs'),
  cloudflared: join(FIXTURES, 'fake-bin-5020.cjs'),
  tailscale: join(FIXTURES, 'fake-tailscale-5021.cjs'),
} as const;
const NAMES = Object.keys(STAND_INS) as Array<keyof typeof STAND_INS>;
/** Ports of servers that people use; never handed to the CLI. */
const AVOIDED_PORTS = [3000, 60301];

const ROW_TIMEOUT_MS = 170_000;
const COMMAND_CAP_MS = 60_000;
const NOT_ENDED = '終わらなかった';
const FAR_FUTURE = 4_102_444_800_000;
const NODE_NAME = 'fake-node.example-tailnet.ts.net';
const SERVE_KEY = `${NODE_NAME}:443/`;
const KEEP_UPSTREAM = 'http://127.0.0.1:39001';
const OFF = ['serve', '--https=443', '--set-path', '/', '--yes', 'off'];
const DISCONNECTED =
  `tailscale-serve: ${SERVE_KEY}: could not confirm that it is closed: ` +
  'tailscale is not connected (BackendState=Stopped); log in with the Tailscale app or CLI first. ' +
  `Connect Tailscale as ${NODE_NAME} again, then try once more`;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function until(check: () => boolean, capMs: number): Promise<boolean> {
  const deadline = Date.now() + capMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
  return true;
}

function findOnPath(name: string, path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

async function pickPort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((done, fail) => {
      const server = createServer();
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        server.close(() => done(typeof address === 'object' && address !== null ? address.port : 0));
      });
    });
    if (port !== 0 && !AVOIDED_PORTS.includes(port)) return port;
  }
}

const ended = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

interface Finished {
  end: number | string;
  output: string;
}

/** One row's own directory, and everything it started. */
class Scene {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), 'cm-5021-x-')));
  readonly recordPath = join(this.dir, 'cwd', 'remote.json');
  private readonly home = join(this.dir, 'home');
  private readonly calls = join(this.dir, 'calls');
  private readonly path = [join(this.dir, 'bin'), join(this.dir, 'tools')].join(delimiter);
  private readonly ps = findOnPath('ps', process.env.PATH ?? '');
  private readonly children: ChildProcess[] = [];
  private recordText: string | null = null;

  constructor(readonly port: number) {
    for (const name of ['cwd', 'home', 'tmp', 'marks', 'logs', 'calls', 'bin', 'tools']) {
      mkdirSync(join(this.dir, name), { mode: 0o700 });
    }
    mkdirSync(join(this.home, '.commandmate'), { mode: 0o700 });
    for (const name of NAMES) {
      const target = join(this.dir, 'bin', name);
      copyFileSync(STAND_INS[name], target);
      chmodSync(target, 0o755);
    }
    symlinkSync(process.execPath, join(this.dir, 'tools', 'node'));
    if (this.ps !== null) symlinkSync(this.ps, join(this.dir, 'tools', 'ps'));
    writeFileSync(join(this.dir, 'cwd', '.env'), `CM_BIND=127.0.0.1\nCM_PORT=${port}\n`, { mode: 0o600 });
    this.tailscale('Running', {});
  }

  /** What has to hold before anything is started. */
  readiness(): { found: unknown; wanted: unknown } {
    const temporary = `${realpathSync(tmpdir())}/`;
    return {
      found: {
        commands: NAMES.map((name) => findOnPath(name, this.path)),
        tools: ['ps', 'node'].map((name) => findOnPath(name, this.path) !== null),
        loader: existsSync(LOADER),
        temporary: [this.home, join(this.dir, 'cwd')].map((dir) => realpathSync(dir).startsWith(temporary)),
      },
      wanted: {
        commands: NAMES.map((name) => join(this.dir, 'bin', name)),
        tools: [true, true],
        loader: true,
        temporary: [true, true],
      },
    };
  }

  /** Built from nothing: no variable of this process reaches a child. */
  private environment(): NodeJS.ProcessEnv {
    return {
      PATH: this.path,
      HOME: this.home,
      TMPDIR: join(this.dir, 'tmp'),
      CM_LOG_DIR: join(this.dir, 'logs'),
      CM_SERVER_MARK_BASE: join(this.dir, 'marks'),
    } as unknown as NodeJS.ProcessEnv;
  }

  /** Run one command of the CLI to its end, or to the cap. */
  async run(...args: string[]): Promise<Finished> {
    const cli = spawn(process.execPath, ['--import', pathToFileURL(LOADER).href, CLI_ENTRY, ...args], {
      cwd: join(this.dir, 'cwd'),
      env: this.environment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.children.push(cli);
    let output = '';
    let open = 2;
    for (const stream of [cli.stdout, cli.stderr]) {
      stream.on('data', (chunk) => {
        output += String(chunk);
      });
      stream.on('error', () => undefined);
      stream.on('close', () => {
        open -= 1;
      });
    }
    if (!(await until(() => ended(cli), COMMAND_CAP_MS))) return { end: NOT_ENDED, output };
    // What was printed last can arrive after the exit.
    await until(() => open === 0, 2_000);
    return { end: cli.exitCode ?? String(cli.signalCode), output };
  }

  /** A stand-in tunnel with the arguments that tell whose it is. */
  async openTunnel(): Promise<number | null> {
    const pidFile = join(this.home, '.commandmate', 'cloudflared.pid');
    const tunnel = spawn(join(this.dir, 'bin', 'cloudflared'), ['tunnel', '--pidfile', pidFile], {
      cwd: this.dir,
      env: this.environment(),
      stdio: 'ignore',
    });
    tunnel.on('error', () => undefined);
    this.children.push(tunnel);
    const { pid } = tunnel;
    if (pid === undefined) return null;
    await until(() => this.callPids('cloudflared').includes(pid), 10_000);
    return pid;
  }

  tailscale(backendState: 'Running' | 'Stopped', handlers: Record<string, string>): void {
    writeFileSync(
      join(this.dir, 'tailscale.json'),
      JSON.stringify({ backendState, name: NODE_NAME, handlers })
    );
  }

  servedPaths(): string[] {
    const state = JSON.parse(readFileSync(join(this.dir, 'tailscale.json'), 'utf8')) as {
      handlers: Record<string, string>;
    };
    return Object.keys(state.handlers).sort();
  }

  /** Every call that closes something, with all of its arguments. */
  offCalls(): string[][] {
    const file = join(this.dir, 'tailscale-calls.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string[])
      .filter((args) => args.includes('off'));
  }

  leaveRecord(provider: string, owned: Record<string, unknown>, preexisting: unknown): void {
    const url = 'https://fake-session.example.invalid';
    const record = {
      schemaVersion: 1,
      provider,
      url,
      startedAt: '2026-12-28T00:00:00.000Z',
      expiresAt: FAR_FUTURE,
      pairing: { filePath: join(this.dir, 'cwd', 'remote-pairing.json'), expiresAt: FAR_FUTURE },
      handle: { provider, url, owned, preexisting },
      server: { pid: null, port: this.port, remoteIngressPort: null },
      authScope: 'all',
    };
    this.recordText = `${JSON.stringify(record)}\n\n`;
    writeFileSync(this.recordPath, this.recordText, { mode: 0o600 });
  }

  leaveServeRecord(): void {
    this.leaveRecord(
      'tailscale-serve',
      { pid: null, revert: { [SERVE_KEY]: `http://127.0.0.1:${this.port}` } },
      { keys: [`${SERVE_KEY}keep`], raw: null }
    );
  }

  record(): '無し' | '元の字のまま' | '別の字' {
    if (!existsSync(this.recordPath)) return '無し';
    return readFileSync(this.recordPath, 'utf8') === this.recordText ? '元の字のまま' : '別の字';
  }

  private callPids(name?: string): number[] {
    return readdirSync(this.calls)
      .filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(readFileSync(join(this.calls, file), 'utf8')) as { name: string; pid: number })
      .filter((call) => name === undefined || call.name === name)
      .map((call) => call.pid);
  }

  /** How many stand-in servers are running now. */
  serversAlive(): number {
    return this.callPids('npm').filter((pid) => this.isOurs(pid)).length;
  }

  /** Alive AND ours: the command `ps` shows names this row's directory. */
  isOurs(pid: number | null): boolean {
    if (pid === null || !Number.isInteger(pid) || pid <= 1 || this.ps === null) return false;
    const result = spawnSync(this.ps, ['-ww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    return result.status === 0 && result.stdout.includes(this.dir);
  }

  /** Stop what this row started and report the pids that would not go. */
  async cleanUp(): Promise<number[]> {
    for (const child of this.children) {
      if (ended(child) || child.pid === undefined) continue;
      child.kill('SIGKILL');
      await until(() => ended(child), 5_000);
    }
    // A stand-in the CLI had just started may not have left its note yet.
    await sleep(300);
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      for (const pid of this.callPids()) {
        if (!this.isOurs(pid)) continue;
        try {
          process.kill(pid, signal);
        } catch {
          // Ended between the look and the signal.
        }
      }
      await until(() => this.callPids().every((pid) => !this.isOurs(pid)), 3_000);
    }
    const left = this.callPids().filter((pid) => this.isOurs(pid));
    rmSync(this.dir, { recursive: true, force: true });
    return left;
  }
}

/** Lines about Tailscale being disconnected, without their level mark. */
function disconnectedLines(output: string): string[] {
  return output
    .split('\n')
    .map((line) =>
      line
        // eslint-disable-next-line no-control-regex
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/^\[(?:INFO|✓|WARN|ERROR)\] /, '')
        .trim()
    )
    .filter((line) => line.startsWith('tailscale-serve: '));
}

/** Whatever happens, everything the row started is stopped before the comparison. */
async function inScene(
  body: (scene: Scene) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const scene = new Scene(await pickPort());
  let seen: Record<string, unknown> = {};
  let leftAfterCleanup: number[] = [];
  try {
    const { found, wanted } = scene.readiness();
    // Nothing is started unless every command leads to its stand-in.
    seen = JSON.stringify(found) === JSON.stringify(wanted) ? await body(scene) : { notStarted: found };
  } finally {
    leftAfterCleanup = await scene.cleanUp();
  }
  return { ...seen, leftAfterCleanup };
}

describe('残った公開と、本物の start・stop (Issue #5021)', () => {
  let fence: ConnectFence;

  beforeEach(() => {
    fence = installConnectFence(AVOIDED_PORTS);
    expect(fence.refused).toStrictEqual([]);
  });

  afterEach(() => {
    const dialled = [...fence.refused];
    fence.restore();
    expect(dialled).toStrictEqual([]);
  });

  it(
    '[先に赤] 認証なしの start --daemon は、残った Tunnel を終わらせてからサーバーを開く',
    async () => {
      const seen = await inScene(async (scene) => {
        const tunnel = await scene.openTunnel();
        const aliveBefore = scene.isOurs(tunnel);
        scene.leaveRecord('cloudflare-quick', { pid: tunnel, revert: null }, null);
        const { end } = await scene.run('start', '--daemon');
        return {
          aliveBefore,
          end,
          tunnelAlive: scene.isOurs(tunnel),
          servers: scene.serversAlive(),
          record: scene.record(),
        };
      });
      expect(seen).toStrictEqual({
        aliveBefore: true,
        end: 0,
        tunnelAlive: false,
        servers: 1,
        record: '無し',
        leftAfterCleanup: [],
      });
    },
    ROW_TIMEOUT_MS
  );

  it(
    '[先に赤] stop で公開を閉じ、認証なしで start しても、前から在った Serve の設定は残る',
    async () => {
      const seen = await inScene(async (scene) => {
        const first = await scene.run('start', '--daemon');
        scene.tailscale('Running', { '/': `http://127.0.0.1:${scene.port}`, '/keep': KEEP_UPSTREAM });
        scene.leaveServeRecord();
        const stop = await scene.run('stop');
        const servedAfterStop = scene.servedPaths();
        const again = await scene.run('start', '--daemon');
        return {
          ends: [first.end, stop.end, again.end],
          servedAfterStop,
          served: scene.servedPaths(),
          offs: scene.offCalls(),
          servers: scene.serversAlive(),
          record: scene.record(),
        };
      });
      expect(seen).toStrictEqual({
        ends: [0, 0, 0],
        servedAfterStop: ['/keep'],
        served: ['/keep'],
        offs: [OFF],
        servers: 1,
        record: '無し',
        leftAfterCleanup: [],
      });
    },
    ROW_TIMEOUT_MS
  );

  it(
    '[先に赤] Tailscale が切れていて閉じたと確かめられない時、認証なしの start --daemon は開かずに 3 で終わる',
    async () => {
      const seen = await inScene(async (scene) => {
        scene.tailscale('Stopped', {});
        scene.leaveServeRecord();
        const { end, output } = await scene.run('start', '--daemon');
        return {
          end,
          warned: disconnectedLines(output),
          offs: scene.offCalls(),
          servers: scene.serversAlive(),
          record: scene.record(),
        };
      });
      expect(seen).toStrictEqual({
        end: 3,
        warned: [DISCONNECTED],
        offs: [],
        servers: 0,
        record: '元の字のまま',
        leftAfterCleanup: [],
      });
    },
    ROW_TIMEOUT_MS
  );

  it(
    '[先に赤] Tailscale が切れていて閉じたと確かめられない時も、stop はサーバーを止めて 4 で終わる',
    async () => {
      const seen = await inScene(async (scene) => {
        const first = await scene.run('start', '--daemon');
        const serversBefore = scene.serversAlive();
        scene.tailscale('Stopped', {});
        scene.leaveServeRecord();
        const { end, output } = await scene.run('stop');
        return {
          ends: [first.end, end],
          serversBefore,
          warned: disconnectedLines(output),
          offs: scene.offCalls(),
          servers: scene.serversAlive(),
          record: scene.record(),
        };
      });
      expect(seen).toStrictEqual({
        ends: [0, 4],
        serversBefore: 1,
        warned: [DISCONNECTED],
        offs: [],
        servers: 0,
        record: '元の字のまま',
        leftAfterCleanup: [],
      });
    },
    ROW_TIMEOUT_MS
  );
});
