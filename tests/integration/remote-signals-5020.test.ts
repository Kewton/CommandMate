/**
 * Issue #5020: real signals to a real `commandmate remote` process.
 *
 * The CLI runs from source as ONE process (the TypeScript loader is given to
 * `node` directly, so the pid that is signalled is the CLI's own). What it
 * starts are stand-ins: its PATH holds only `tests/fixtures/remote/fake-bin-5020.cjs`
 * under the names `npm`, `cloudflared` and `tailscale`, plus links to `node` and
 * `ps`. HOME, the working directory and TMPDIR are a fresh directory per row.
 *
 * Signals go only to processes a row started: the CLI through its own
 * `ChildProcess`, and a stand-in only after `ps` showed that its command names
 * this row's directory. Never to a group, and never to a pid taken on trust.
 *
 * Not visible here: a terminal's Ctrl+C also reaches a synchronous `tailscale`
 * child, while these signals go to the CLI alone. The rows with fakes cover that.
 *
 * @vitest-environment node
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  chmodSync,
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
import { describe, expect, it } from 'vitest';

const WORKTREE = resolve(__dirname, '../..');
const CLI_ENTRY = join(WORKTREE, 'src/cli/index.ts');
const LOADER = join(WORKTREE, 'node_modules/tsx/dist/loader.mjs');
const FAKE_BIN = join(WORKTREE, 'tests/fixtures/remote/fake-bin-5020.cjs');
const FAKE_NAMES = ['npm', 'cloudflared', 'tailscale'] as const;
/** Ports of servers that people use; never handed to the CLI. */
const AVOIDED_PORTS: readonly number[] = [3000, 60301];

const ROW_TIMEOUT_MS = 170_000;
const TUNNEL_CAP_MS = 40_000;
const CLI_EXIT_CAP_MS = 45_000;
const NOT_ENDED = '終わらなかった';

interface FakeCall {
  name: string;
  pid: number;
  args: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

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

/** One row's own directory, and everything it started. */
class Scene {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), 'cm-5020-x-')));
  readonly cwd = join(this.dir, 'cwd');
  readonly recordPath = join(this.cwd, 'remote.json');
  private readonly calls = join(this.dir, 'calls');
  private readonly path = [join(this.dir, 'bin'), join(this.dir, 'tools')].join(delimiter);
  private readonly ps = findOnPath('ps', process.env.PATH ?? '');
  private readonly clis: ChildProcess[] = [];

  constructor() {
    for (const name of ['cwd', 'home', 'tmp', 'marks', 'logs', 'calls', 'bin', 'tools']) {
      mkdirSync(join(this.dir, name), { mode: 0o700 });
    }
    for (const name of FAKE_NAMES) {
      const target = join(this.dir, 'bin', name);
      copyFileSync(FAKE_BIN, target);
      chmodSync(target, 0o755);
    }
    symlinkSync(process.execPath, join(this.dir, 'tools', 'node'));
    if (this.ps !== null) symlinkSync(this.ps, join(this.dir, 'tools', 'ps'));
    // `start` refuses to run without this file; the port comes from `--port`.
    writeFileSync(join(this.cwd, '.env'), 'CM_BIND=127.0.0.1\n', { mode: 0o600 });
  }

  /** What has to hold before anything is started. */
  preflight(): Record<string, unknown> {
    return {
      ...Object.fromEntries(FAKE_NAMES.map((name) => [name, findOnPath(name, this.path)])),
      ps: findOnPath('ps', this.path) !== null,
      node: findOnPath('node', this.path) !== null,
      loader: existsSync(LOADER),
    };
  }

  expectedPreflight(): Record<string, unknown> {
    return {
      ...Object.fromEntries(FAKE_NAMES.map((name) => [name, join(this.dir, 'bin', name)])),
      ps: true,
      node: true,
      loader: true,
    };
  }

  launch(args: readonly string[]): ChildProcess {
    // Built from nothing: no variable of this process reaches the CLI.
    const env = {
      PATH: this.path,
      HOME: join(this.dir, 'home'),
      TMPDIR: join(this.dir, 'tmp'),
      CM_LOG_DIR: join(this.dir, 'logs'),
      CM_SERVER_MARK_BASE: join(this.dir, 'marks'),
    } as unknown as NodeJS.ProcessEnv;
    const cli = spawn(
      process.execPath,
      ['--import', pathToFileURL(LOADER).href, CLI_ENTRY, ...args],
      { cwd: this.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    // Drained, so that a full pipe never holds the CLI.
    cli.stdout?.on('data', () => undefined);
    cli.stderr?.on('data', () => undefined);
    cli.stdout?.on('error', () => undefined);
    cli.stderr?.on('error', () => undefined);
    this.clis.push(cli);
    return cli;
  }

  callsSoFar(): FakeCall[] {
    return readdirSync(this.calls)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(this.calls, name), 'utf8')) as FakeCall);
  }

  tunnelPid(): number | null {
    const call = this.callsSoFar().find(
      (entry) => entry.name === 'cloudflared' && entry.args[0] === 'tunnel'
    );
    return call?.pid ?? null;
  }

  serverPid(): number | null {
    return this.callsSoFar().find((entry) => entry.name === 'npm')?.pid ?? null;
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

  record(): '無し' | '途中' | '完成' | '読めない' {
    if (!existsSync(this.recordPath)) return '無し';
    try {
      const parsed = JSON.parse(readFileSync(this.recordPath, 'utf8')) as { opening?: unknown };
      return parsed.opening === true ? '途中' : '完成';
    } catch {
      return '読めない';
    }
  }

  state(): Record<string, unknown> {
    return {
      tunnelAlive: this.isOurs(this.tunnelPid()),
      serverAlive: this.isOurs(this.serverPid()),
      record: this.record(),
      keyLeft: existsSync(join(this.cwd, 'remote-pairing.json')),
    };
  }

  /** Stop what this row started and report the pids that would not go. */
  async cleanUp(): Promise<number[]> {
    for (const cli of this.clis) {
      if (cli.exitCode === null && cli.signalCode === null) {
        cli.kill('SIGKILL');
        await until(() => cli.exitCode !== null || cli.signalCode !== null, 5_000);
      }
    }
    // A stand-in the CLI had just started may not have left its note yet.
    await sleep(300);
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      for (const { pid } of this.callsSoFar()) {
        if (!this.isOurs(pid)) continue;
        try {
          process.kill(pid, signal);
        } catch {
          // Ended between the look and the signal.
        }
      }
      await until(() => this.callsSoFar().every(({ pid }) => !this.isOurs(pid)), 3_000);
    }
    const left = this.callsSoFar()
      .map(({ pid }) => pid)
      .filter((pid) => this.isOurs(pid));
    rmSync(this.dir, { recursive: true, force: true });
    return left;
  }
}

async function endOf(cli: ChildProcess): Promise<number | string> {
  const ended = await until(
    () => cli.exitCode !== null || cli.signalCode !== null,
    CLI_EXIT_CAP_MS
  );
  if (!ended) return NOT_ENDED;
  return cli.exitCode ?? String(cli.signalCode);
}

/**
 * Run a row in its own directory. Whatever happens, everything it started is
 * stopped before the answer is compared.
 */
async function inScene(
  body: (scene: Scene) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const scene = new Scene();
  let seen: Record<string, unknown> = {};
  let leftAfterCleanup: number[] = [];
  try {
    const found = scene.preflight();
    const expected = scene.expectedPreflight();
    // Nothing is started unless all three names lead to the stand-ins.
    seen =
      JSON.stringify(found) === JSON.stringify(expected)
        ? await body(scene)
        : { notStarted: found };
  } finally {
    leftAfterCleanup = await scene.cleanUp();
  }
  return { ...seen, leftAfterCleanup };
}

/** Start `remote` and wait until its tunnel runs and is waiting for a URL. */
async function openTunnel(scene: Scene): Promise<{ cli: ChildProcess; recordBefore: string }> {
  const port = await pickPort();
  const cli = scene.launch([
    'remote',
    '--provider',
    'cloudflare',
    '--yes',
    '--port',
    String(port),
  ]);
  const running = await until(
    () => scene.tunnelPid() !== null || cli.exitCode !== null || cli.signalCode !== null,
    TUNNEL_CAP_MS
  );
  if (!running || scene.tunnelPid() === null) return { cli, recordBefore: '口が開かなかった' };
  // The record is written as soon as the tunnel has a pid; give it a moment, not forever.
  await until(() => scene.record() !== '無し', 1_500);
  return { cli, recordBefore: scene.record() };
}

describe('remote へ本物の信号（Issue #5020）', () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const terminal = signal === 'SIGHUP' ? '（端末はもう無い）' : '';
    it(
      `[先に赤] URL を待つ間の ${signal}${terminal} は、口とサーバーを閉じ、記録も鍵も残さず 3`,
      async () => {
        const seen = await inScene(async (scene) => {
          const { cli, recordBefore } = await openTunnel(scene);
          if (signal === 'SIGHUP') {
            cli.stdout?.destroy();
            cli.stderr?.destroy();
          }
          cli.kill(signal);
          const end = await endOf(cli);
          return { recordBefore, end, ...scene.state() };
        });
        expect(seen).toStrictEqual({
          recordBefore: '途中',
          end: 3,
          tunnelAlive: false,
          serverAlive: false,
          record: '無し',
          keyLeft: false,
          leftAfterCleanup: [],
        });
      },
      ROW_TIMEOUT_MS
    );
  }

  it(
    '[先に赤] URL を待つ間に SIGKILL で止められても、残った記録から remote stop が口を閉じて 0',
    async () => {
      const seen = await inScene(async (scene) => {
        const { cli, recordBefore } = await openTunnel(scene);
        cli.kill('SIGKILL');
        const end = await endOf(cli);
        const aliveAfterKill = scene.isOurs(scene.tunnelPid());
        const recordAfterKill = scene.record();
        const stopEnd = await endOf(scene.launch(['remote', 'stop']));
        return {
          recordBefore,
          end,
          aliveAfterKill,
          recordAfterKill,
          stopEnd,
          aliveAfterStop: scene.isOurs(scene.tunnelPid()),
          recordAfterStop: scene.record(),
        };
      });
      expect(seen).toStrictEqual({
        recordBefore: '途中',
        end: 'SIGKILL',
        aliveAfterKill: true,
        recordAfterKill: '途中',
        stopEnd: 0,
        aliveAfterStop: false,
        recordAfterStop: '無し',
        leftAfterCleanup: [],
      });
    },
    ROW_TIMEOUT_MS
  );
});
