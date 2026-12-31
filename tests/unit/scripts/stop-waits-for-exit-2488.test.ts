/**
 * Issue #2488 — a stop returns when the PROCESS is gone, not when the port
 * goes quiet.
 *
 * ## The incident
 *
 * On 2026-09-11 `/rebuild` ran `./scripts/stop.sh && ./scripts/build-and-start.sh
 * --daemon`. stop.sh printed `✓ Application stopped`; build-and-start.sh then
 * printed `Server is already running (PID: 93368)` and exited 1 BEFORE building.
 * `.next/BUILD_ID` was unchanged, nothing listened on port 3000, and the
 * production server was down for three minutes.
 *
 * Both halves read the same window wrong. `server.ts`'s gracefulShutdown closes
 * the listening socket first and only then waits — up to 3 seconds — for the
 * connections that are still open, and a browser tab on the dashboard holds
 * keep-alive sockets that nothing closes. So for those 3 seconds there is no
 * LISTENER on the port and the server process is alive, still named by
 * `logs/server.pid`. stop.sh judged "stopped" from the absent listener (SIGTERM,
 * `sleep 2`, look the port up again); build-and-start.sh judged "running" from
 * the live PID and refused at once.
 *
 * ## What the fixture is
 *
 * `slow-exit.js` is that server reduced to its timing: on SIGTERM it closes its
 * listening socket immediately and exits `shutdownMs` later. The first test
 * proves the fixture really has the incident's shape — listener gone, process
 * alive — because every assertion below would otherwise pass for the wrong
 * reason.
 *
 * ## Why the fixtures are orphaned instead of spawned as children
 *
 * "The process is gone" is asserted with `kill -0`, and a dead CHILD of this
 * process answers `kill -0` successfully until node reaps it — which cannot
 * happen while `spawnSync` is blocking the event loop. So the processes whose
 * DEATH is asserted are launched through `launch.cjs` (node `spawn('nohup', …)`, the same
 * shape as `nohup npm start`), which reads the child's pid and start in the same synchronous
 * step, before node can collect it: the pair is certainly of a process this file started
 * (Issue #4947), never a number that may have been used again. The client, whose SURVIVAL is
 * asserted, stays a child, because `ChildProcess.exitCode` is the authoritative answer for
 * that direction.
 *
 * Skipped where lsof is absent, and where pm2 is on the minimal PATH (stop.sh
 * hands over to `pm2 stop` and never looks at the port).
 *
 * The #2473 rule this must not break — a process merely CONNECTED to the port
 * is never signalled — is asserted here too, and at length in
 * tests/unit/scripts/port-pids-listen-only-2473.test.ts.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  REAL_SHELL_TEST_TIMEOUT_MS,
  assertSubprocessCompleted,
} from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';
import { endFixtures, fenceSandbox, fixtureOf, stillThere, type Fixture } from './stop-owner-4919-helpers';

const REPO_ROOT = path.resolve(__dirname, '../../..');

const HAS_LSOF = spawnSync('sh', ['-c', 'command -v lsof'], { encoding: 'utf8' }).status === 0;

/**
 * Just enough PATH for the scripts (bash, lsof, ps, xargs, kill, sleep), and
 * deliberately not enough for pm2: with pm2 on PATH stop.sh runs
 * `pm2 stop commandmate` and never looks at the port at all.
 */
const MINIMAL_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
const PM2_ON_MINIMAL_PATH =
  spawnSync('sh', ['-c', 'command -v pm2'], {
    encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: MINIMAL_PATH },
  }).status === 0;

const SKIP = !HAS_LSOF || PM2_ON_MINIMAL_PATH;

/** How long the fixture stays alive after SIGTERM — server.ts's own force-exit. */
const SHUTDOWN_MS = 3000;

// =============================================================================
// Fixtures
// =============================================================================

/**
 * `slow-exit.js <shutdownMs> <listen|nolisten> [selfExitMs] [holdFile] [lifetimeMs]`
 *
 * server.ts's shutdown timing with nothing else in it. `shutdownMs < 0` is a
 * process that ignores SIGTERM outright — the case the SIGKILL fallback is for.
 * `selfExitMs` makes it exit on its own, with no signal at all, which is how a
 * predecessor that is already on its way out is staged for the start scripts.
 * `lifetimeMs` ends an orphan on its own within this time even when a signal
 * cannot be sent (Issue #4947): it defaults to `REAL_SHELL_TEST_TIMEOUT_MS`,
 * the it() budget. `client.js` has no such lifetime. A test shortens it with
 * the fifth argument.
 *
 * Issue #4544: on SIGTERM the fixture prints `closed` once the listening
 * socket is closed, and `exiting` right before it exits — events a test can
 * wait on instead of a wall-clock instant a loaded machine can miss. `holdFile`
 * keeps it from exiting while the file exists (never sooner than `shutdownMs`
 * after the signal), so a test reads "listener gone, process alive" while it
 * holds the file. Held or not, both go through the same close-then-wait code
 * below; without `holdFile` the wait is just `shutdownMs`, as it always was.
 */
const SLOW_EXIT_JS = [
  "const net = require('net');",
  'const shutdownMs = Number(process.argv[2]);',
  "const listening = process.argv[3] === 'listen';",
  'const selfExitMs = Number(process.argv[4] ?? 0);',
  'const holdFile = process.argv[5];',
  `const lifetimeMs = process.argv[6] ? Number(process.argv[6]) : ${REAL_SHELL_TEST_TIMEOUT_MS};`,
  "const fs = require('fs');",
  'let server = null;',
  'if (listening) {',
  "  server = net.createServer((socket) => socket.on('error', () => {}));",
  "  server.listen(0, '127.0.0.1', () => process.stdout.write('port ' + server.address().port + '\\n'));",
  '} else {',
  "  process.stdout.write('ready\\n');",
  '}',
  "process.on('SIGTERM', () => {",
  '  if (shutdownMs < 0) return;',
  '  // Exactly server.ts: the listening socket goes first, the process later.',
  '  if (server) server.close();',
  "  process.stdout.write('closed\\n');",
  '  // The same wait held or not: a held fixture also waits for holdFile to go.',
  '  const exitWhenReleased = () => {',
  '    if (holdFile && fs.existsSync(holdFile)) return setTimeout(exitWhenReleased, 20);',
  "    process.stdout.write('exiting\\n');",
  '    process.exit(0);',
  '  };',
  '  setTimeout(exitWhenReleased, shutdownMs);',
  '});',
  'if (selfExitMs > 0) setTimeout(() => process.exit(0), selfExitMs);',
  'setTimeout(() => process.exit(0), lifetimeMs);',
].join('\n');

/** Connects to argv[2] and outlives the connection, so a kill of it is visible. */
const CLIENT_JS = [
  "const net = require('net');",
  "const socket = net.connect(Number(process.argv[2]), '127.0.0.1', () => process.stdout.write('connected\\n'));",
  "socket.on('error', () => {});",
  'setInterval(() => {}, 1 << 30);',
].join('\n');

/**
 * `launch.cjs <outFile> <command...>` -> one JSON line `{pid, start}` of the orphan, on stdout.
 *
 * node does not collect its child until the event loop runs again, so the `ps` read in the same
 * synchronous step as the spawn still names the child that was just started: its number cannot
 * have been given to anyone else yet (Issue #4947).
 */
const LAUNCH_CJS = [
  "const { spawn, spawnSync } = require('child_process');",
  "const fs = require('fs');",
  'const [out, command, ...args] = process.argv.slice(2);',
  'const fd = fs.openSync(out, "a");',
  "const child = spawn('nohup', [command, ...args], { stdio: ['ignore', fd, fd] });",
  'fs.closeSync(fd);',
  "const start = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], {",
  '  encoding: "utf8",',
  "  env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },",
  "}).stdout.trim().replace(/ +/g, ' ');",
  "process.stdout.write(JSON.stringify({ pid: child.pid, start }) + '\\n');",
  'child.unref();',
  '',
].join('\n');

/**
 * A stand-in for `npm start`: it writes its own start (in the same `LC_ALL=C TZ=UTC0`
 * shape as `ps -o lstart=`) to `<this script>.<pid>` before `exec sleep 120`, so the
 * start survives the exec (same pid and start). With no file the caller does not note it.
 */
const NPM_STUB = [
  '#!/bin/sh',
  'LC_ALL=C TZ=UTC0 /bin/ps -o lstart= -p $$ > "$0.$$"',
  "node -e 'const net=require(\"net\");const p=process.ppid;net.createServer((s)=>s.end()).listen(Number(process.env.CM_PORT),\"127.0.0.1\");setInterval(()=>{if(process.ppid!==p)process.exit(0)},50)' >/dev/null 2>&1 < /dev/null &",
  'exec sleep 120',
  '',
].join('\n');

let fixtureDir: string;
/** Issue #4919: where the orphans run, the sandbox of the suite: a stop script stops no other checkout's. */
let orphanCwd: string | undefined;
let launched = 0;

/**
 * Orphans this file started, each with the start that was read right after its launch (Issue #4947): a number
 * alone may be another process's by the time it is used. Those that are still the same are killed in afterAll.
 */
const orphans: Fixture[] = [];
/** Children this file started; killed outright in afterAll. */
const children: ChildProcess[] = [];

function makeFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stop-2488-'));
  fs.writeFileSync(path.join(dir, 'slow-exit.js'), SLOW_EXIT_JS);
  fs.writeFileSync(path.join(dir, 'client.js'), CLIENT_JS);
  fs.writeFileSync(path.join(dir, 'launch.cjs'), LAUNCH_CJS);
  return dir;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A start that is not the stand-in's own: the epoch, as `ps` prints it (Issue #4947). */
const OTHER_START = 'Thu Jan 1 00:00:00 1970';

/** Where the npm stand-in writes its own start before `exec sleep`, named for its PID (Issue #4947). */
const npmStubStartOf = (pid: number): string => path.join(orphanCwd ?? '', 'bin', `npm.${pid}`);

/**
 * Notes the daemon `start.sh` started, from the start its npm stand-in wrote under the
 * number in the PID file. No file (or an empty one) is not noted: the stand-in ends on
 * its own when its 120 seconds are up.
 */
function noteOrphan(pid: number): void {
  const file = npmStubStartOf(pid);
  if (!fs.existsSync(file)) return;
  const start = fs.readFileSync(file, 'utf8').trim().replace(/ +/g, ' ');
  if (start !== '') orphans.push({ pid, start });
}

interface LaunchResult {
  pid: number;
  start: string;
}

/** The launcher answers the orphan's PID and start: launch.cjs does, and so may a test's stand-in. */
type Launcher = (args: string[], out: string) => LaunchResult;

/** Runs launch.cjs on `out` and `command`, which answers `{pid, start}` on stdout. */
function launchCommand(out: string, command: string[]): LaunchResult {
  const result = spawnSync(
    process.execPath,
    [path.join(fixtureDir, 'launch.cjs'), out, ...command],
    { encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS, cwd: orphanCwd }
  );
  assertSubprocessCompleted(result, 'launch.cjs');
  if (result.status !== 0) {
    throw new Error(`launch.cjs exited with ${String(result.status)}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout.trim()) as LaunchResult;
}

/** Runs launch.cjs on slow-exit.js, which answers `{pid, start}` on stdout. */
function launchWithCjs(args: string[], out: string): LaunchResult {
  return launchCommand(out, [process.execPath, path.join(fixtureDir, 'slow-exit.js'), ...args]);
}

/** Starts `slow-exit.js` detached, and returns its PID plus its output file. */
function launchOrphan(args: string[], launcher: Launcher = launchWithCjs): { pid: number; out: string } {
  launched += 1;
  const out = path.join(fixtureDir, `orphan-${launched}.out`);
  fs.writeFileSync(out, '');
  const launchedPair = launcher(args, out);
  const result = { stdout: JSON.stringify(launchedPair) };
  const pid = Number(launchedPair.pid);
  expect(Number.isInteger(pid) && pid > 0, `launch.sh printed "${result.stdout}"`).toBe(true);
  const start = typeof launchedPair.start === 'string' ? launchedPair.start : '';
  if (start === '') throw new Error(`no start for ${pid}: ${result.stdout}`);
  orphans.push({ pid, start });
  return { pid, out };
}

/** The clean-up of the orphans: afterAll calls it, and so does the test of what it may reach. */
function endOrphans(): void {
  endFixtures(orphans.splice(0));
}

/** SIGTERM, for an orphan that is still the process that was launched. */
function terminateOrphan(pid: number): void {
  if (!orphans.some((orphan) => orphan.pid === pid && stillThere(orphan))) {
    throw new Error(`${pid} is not an orphan of this file, or not any more`);
  }
  process.kill(pid, 'SIGTERM');
}

/**
 * Issue #4544: waits until `file` has a line that is exactly `line` — an event
 * the held fixture prints. The bound is only a bound: on a loaded machine the
 * event comes late, not never.
 */
async function lineOf(file: string, line: string, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.split('\n').some((l) => l.trim() === line)) return;
    if (Date.now() > deadline) throw new Error(`${label}: no "${line}" within ${timeoutMs}ms: ${text}`);
    await sleep(20);
  }
}

/** Issue #4544: polls `done` until it holds or the bound passes; the caller asserts. */
async function until(done: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() <= deadline) await sleep(20);
}

/**
 * Issue #4544: a held slow listener (see `holdFile` on SLOW_EXIT_JS) and the
 * handle to let it go. `release()` only removes the hold; the fixture still
 * waits out `shutdownMs` from the signal.
 */
async function startHeldSlowListener(): Promise<{
  pid: number;
  port: number;
  out: string;
  release: () => void;
}> {
  const holdFile = path.join(fixtureDir, `hold-${launched + 1}`);
  fs.writeFileSync(holdFile, '');
  const server = await startSlowListener(SHUTDOWN_MS, ['0', holdFile]);
  return { ...server, release: () => fs.rmSync(holdFile, { force: true }) };
}

/** Waits for the launched orphan to announce itself, and returns that first line. */
async function firstLineOf(file: string, label: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = fs.readFileSync(file, 'utf8');
    const newline = text.indexOf('\n');
    if (newline !== -1) return text.slice(0, newline).trim();
    if (Date.now() > deadline) throw new Error(`${label}: no output within ${timeoutMs}ms: ${text}`);
    await sleep(50);
  }
}

/** A listening orphan that exits `shutdownMs` after SIGTERM. */
async function startSlowListener(
  shutdownMs = SHUTDOWN_MS,
  extraArgs: string[] = [] // Issue #4544: `[selfExitMs, holdFile]` for startHeldSlowListener
): Promise<{ pid: number; port: number; out: string }> {
  const { pid, out } = launchOrphan([String(shutdownMs), 'listen', ...extraArgs]);
  const line = await firstLineOf(out, 'slow listener');
  const port = Number(line.replace(/^port /, ''));
  expect(port).toBeGreaterThan(0);
  return { pid, port, out };
}

/** A child process holding a connection to `port` — the browser tab of #2473. */
async function startClient(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [path.join(fixtureDir, 'client.js'), String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('client did not connect within 15s')), 15_000);
    child.stdout?.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('client exited before connecting'));
    });
  });
  return child;
}

function listenPidsOn(port: number): number[] {
  const result = spawnSync(
    'bash',
    ['-c', 'source "$1" && find_listen_pids_by_port "$2"', 'port-pids', path.join(REPO_ROOT, 'scripts/lib/port-pids.sh'), String(port)],
    { encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS }
  );
  assertSubprocessCompleted(result, 'find_listen_pids_by_port');
  return result.stdout.split('\n').filter((line) => line.trim() !== '').map(Number);
}

// =============================================================================
// Sandbox: the scripts, run from a copy with no .env and no build
// =============================================================================

const SANDBOX_SCRIPTS = ['stop.sh', 'stop-server.sh', 'start.sh', 'load-env.sh', 'lib/port-pids.sh', 'lib/live-checkout.cjs'] as const;

function makeSandbox(): string {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-stop-sandbox-2488-'));
  fs.mkdirSync(path.join(sandbox, 'scripts', 'lib'), { recursive: true });
  for (const name of SANDBOX_SCRIPTS) {
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), path.join(sandbox, 'scripts', name));
  }
  // start.sh refuses to start something that was never built.
  fs.mkdirSync(path.join(sandbox, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(sandbox, 'dist/server/server.js'), '// stub\n');
  // `npm start` stands in for the real one: it just stays up.
  fs.mkdirSync(path.join(sandbox, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(sandbox, 'bin/npm'), NPM_STUB, { mode: 0o755 });
  // Issue #4919: the stop scripts ask node whose process it is.
  fs.symlinkSync(process.execPath, path.join(sandbox, 'bin/node'));
  return sandbox;
}

type EnvOverride = Record<string, string | undefined>;

/**
 * Issue #4919: never for the port of a real server, and a signal reaches only the orphans of this file, as they
 * were noted at their launch. Their start is not read again here: it could be another process's (Issue #4947).
 */
function runScript(sandbox: string, command: string, env: EnvOverride) {
  const fence = fenceSandbox(sandbox);
  const fenced = fence.env(env.CM_PORT, orphans);
  const result = spawnSync('bash', ['-c', command], {
    cwd: sandbox,
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    env: { NODE_ENV: 'test', PATH: `${sandbox}/bin:${MINIMAL_PATH}`, ...env, ...fenced },
    // With a socket for stdin and no SHLVL, `bash -c` does not read BASH_ENV: its `kill` would be the real one.
    // The fence's trace is left by any bash of the run: do not mix a direct `kill` and a nested bash in one command.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assertSubprocessCompleted(result, command);
  fence.check();
  return result;
}

const pidFileOf = (sandbox: string): string => path.join(sandbox, 'logs/server.pid');

function writePidFile(sandbox: string, pid: number): void {
  fs.mkdirSync(path.join(sandbox, 'logs'), { recursive: true });
  fs.writeFileSync(pidFileOf(sandbox), `${pid}\n`);
}

/** A port nobody listens on: bound, read back, released. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

// =============================================================================

// File-level, because both suites below share the fixture directory and the
// reaping: nothing this file started may outlive it, whatever fails.
beforeAll(() => {
  fixtureDir = makeFixtureDir();
});

afterAll(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  endOrphans();
  await sleep(200);
  removeTempDir(fixtureDir);
});

describe.skipIf(SKIP)('Issue #2488: the stop scripts wait for the process, not for the port', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = makeSandbox();
    orphanCwd = sandbox;
  });

  afterAll(() => {
    removeTempDir(sandbox);
  });

  it('the fixture reproduces the incident: the listener is gone while the process is not', async () => {
    // The pre-condition every assertion below depends on. Without it a stop
    // script that returned instantly would look correct.
    //
    // Issue #4544: read by events, not by the wall clock. It used to sleep 2000
    // (what stop.sh used to wait before declaring success) and then 1500 more;
    // on a loaded machine the fixture's exit or the lsof below ran past those
    // instants and the test went red with nothing wrong. The fixture is held,
    // so "listener gone, process alive" is read while it cannot have exited.
    const server = await startHeldSlowListener();
    await startClient(server.port);
    expect(listenPidsOn(server.port)).toEqual([server.pid]);

    terminateOrphan(server.pid);
    await lineOf(server.out, 'closed', 'held slow listener');

    expect(listenPidsOn(server.port)).toEqual([]);
    expect(alive(server.pid), 'the process outlives its listening socket').toBe(true);

    // And it does go, on its own (no second signal), once its 3 seconds are up.
    server.release();
    await lineOf(server.out, 'exiting', 'held slow listener');
    await until(() => !alive(server.pid));
    expect(alive(server.pid)).toBe(false);
  });

  it('stop.sh returns only once the process it signalled has exited', async () => {
    const server = await startSlowListener();
    const client = await startClient(server.port);

    const started = Date.now();
    const result = runScript(sandbox, 'bash scripts/stop.sh', { CM_PORT: String(server.port) });
    const elapsed = Date.now() - started;

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^Stopping ${server.pid} \\(.*slow-exit\\.js.*\\)$`, 'm'));
    expect(result.stdout).toContain('✓ Application stopped');

    // THE assertion: at the moment `✓ Application stopped` was printed, the
    // process was already gone. `kill -0` is authoritative because the fixture
    // is nobody's child here.
    expect(alive(server.pid), 'stop.sh returned while the server was still exiting').toBe(false);
    // It got there by waiting, not by luck: the fixture takes 3s to die.
    expect(elapsed).toBeGreaterThanOrEqual(2500);

    // Issue #2473: the process that was merely CONNECTED is untouched.
    expect(result.stdout).not.toMatch(new RegExp(`\\b${client.pid}\\b`));
    await sleep(200);
    expect(client.exitCode).toBeNull();
    expect(client.signalCode).toBeNull();
  });

  it('goes red with the pre-#2488 recipe in stop.sh (mutation control)', async () => {
    // The mutation is the code this Issue replaced, verbatim: sleep two
    // seconds, then ask the PORT whether anything is left.
    const original = fs.readFileSync(path.join(REPO_ROOT, 'scripts/stop.sh'), 'utf8');
    const mutated = original.replace(
      '    REMAINING=$(wait_for_exit "$STOP_GRACE_SECONDS" $PIDS)',
      '    sleep 2\n    REMAINING=$(find_listen_pids_by_port "$PORT")'
    );
    expect(mutated, 'the mutation did not land').not.toBe(original);
    fs.writeFileSync(path.join(sandbox, 'scripts/stop.mutant.sh'), mutated);

    // Issue #4544: held, so "still running" below does not depend on the mutant
    // (two lsof runs and a sleep 2) finishing inside the fixture's 3 seconds —
    // on a loaded machine it did not, the fixture had exited, and the control
    // went red for the wrong reason. afterAll reaps it with the other orphans.
    // The hold stands in for the real 3-second window (server.ts waiting on
    // open connections): by construction `alive` is true here, so what this
    // control tells apart is the mutant's "✓ Application stopped" while the
    // process is alive, against the real stop.sh, which waits it out above.
    const server = await startHeldSlowListener();
    await startClient(server.port);

    const result = runScript(sandbox, 'bash scripts/stop.mutant.sh', { CM_PORT: String(server.port) });

    expect(result.status, result.stderr).toBe(0);
    // It reports success, exactly as it did on 2026-09-11 …
    expect(result.stdout).toContain('✓ Application stopped');
    // … while the server is still running. This is the assertion the real
    // stop.sh passes above and the mutant cannot.
    expect(alive(server.pid)).toBe(true);
  });

  it('escalates to SIGKILL, by name, when the process ignores SIGTERM', async () => {
    const server = await startSlowListener(-1); // never handles the signal
    const result = runScript(sandbox, 'bash scripts/stop.sh', {
      CM_PORT: String(server.port),
      CM_STOP_GRACE_SECONDS: '1',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^Force killing ${server.pid} \\(.*slow-exit\\.js.*\\)$`, 'm'));
    expect(result.stdout).toContain('✓ Application stopped');
    expect(alive(server.pid)).toBe(false);
  });

  it('stops the PID file’s npm process too, and removes the file', async () => {
    // The half stop.sh did not have: build-and-start.sh writes the PID of
    // `nohup npm start`, the node process's PARENT, which no port lookup can
    // find because it does not listen. It is the PID that came back as
    // `Server is already running`.
    const npmLike = launchOrphan([String(SHUTDOWN_MS), 'nolisten']);
    await firstLineOf(npmLike.out, 'npm-like parent');
    writePidFile(sandbox, npmLike.pid);
    const port = await freePort();

    const result = runScript(sandbox, 'bash scripts/stop.sh', { CM_PORT: String(port) });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^Stopping npm process ${npmLike.pid} \\(.*slow-exit\\.js.*\\)$`, 'm'));
    expect(result.stdout).toContain('✓ Application stopped');
    expect(alive(npmLike.pid)).toBe(false);
    expect(fs.existsSync(pidFileOf(sandbox)), 'a leftover PID file is the other half of the bug').toBe(false);
  });

  it('stop-server.sh makes the same two guarantees', async () => {
    // The two stop scripts disagreeing about this is what made /rebuild's
    // failure mode depend on which one the operator happened to run.
    const server = await startSlowListener();
    const npmLike = launchOrphan([String(SHUTDOWN_MS), 'nolisten']);
    await firstLineOf(npmLike.out, 'npm-like parent');
    writePidFile(sandbox, npmLike.pid);

    const result = runScript(sandbox, 'bash scripts/stop-server.sh', { CM_PORT: String(server.port) });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('✓ Server stopped successfully');
    expect(alive(server.pid)).toBe(false);
    expect(alive(npmLike.pid)).toBe(false);
    expect(fs.existsSync(pidFileOf(sandbox))).toBe(false);
  });

  it('clears a stale PID file without claiming to have stopped anything', async () => {
    // The other direction: a PID file left by a server that died on its own.
    // Nothing is signalled, the file goes, and the script does not pretend.
    const dead = launchOrphan(['0', 'nolisten', '1']);
    await firstLineOf(dead.out, 'short-lived orphan');
    for (let i = 0; i < 100 && alive(dead.pid); i += 1) await sleep(50);
    expect(alive(dead.pid)).toBe(false);
    writePidFile(sandbox, dead.pid);
    const port = await freePort();

    const result = runScript(sandbox, 'bash scripts/stop.sh', { CM_PORT: String(port) });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Application is not running on port ${port}`);
    expect(result.stdout).not.toContain('✓ Application stopped');
    expect(fs.existsSync(pidFileOf(sandbox))).toBe(false);
  });
});

// =============================================================================
// The start side
// =============================================================================

describe.skipIf(SKIP)('Issue #2488: a start waits out a predecessor that is still exiting', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = makeSandbox();
    orphanCwd = sandbox;
  });

  afterAll(() => {
    removeTempDir(sandbox);
  });

  it('start.sh --daemon proceeds when the PID file’s process exits during the wait', async () => {
    const predecessor = launchOrphan([String(SHUTDOWN_MS), 'nolisten', '1500']);
    await firstLineOf(predecessor.out, 'predecessor');
    writePidFile(sandbox, predecessor.pid);
    const port = await freePort();

    const result = runScript(sandbox, 'bash scripts/start.sh --daemon', { CM_PORT: String(port) });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Previous server (PID: ${predecessor.pid}) is still exiting`);
    expect(result.stdout).toContain(`Previous server (PID: ${predecessor.pid}) has exited.`);
    expect(result.stdout).not.toContain('Server is already running');
    expect(result.stdout).toContain('✓ Server started successfully');

    const startedPid = Number(fs.readFileSync(pidFileOf(sandbox), 'utf8').trim());
    noteOrphan(startedPid);
    expect(orphans.some((orphan) => orphan.pid === startedPid && stillThere(orphan)), 'the daemon was noted').toBe(true);
    expect(alive(startedPid)).toBe(true);
  });

  it('start.sh --daemon still refuses a predecessor that is genuinely running', async () => {
    // The behaviour this Issue must NOT change: waiting is not the same as
    // giving up. A live server outlives the grace period and is refused.
    const live = launchOrphan([String(-1), 'nolisten']);
    await firstLineOf(live.out, 'live server');
    writePidFile(sandbox, live.pid);
    const port = await freePort();

    const result = runScript(sandbox, 'bash scripts/start.sh --daemon', {
      CM_PORT: String(port),
      CM_STOP_GRACE_SECONDS: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`Server is already running (PID: ${live.pid})`);
    expect(result.stdout).toContain('Use ./scripts/stop-server.sh to stop it first');
    await sleep(200);
    expect(alive(live.pid)).toBe(true);
  });

  it('the acceptance case: stop.sh && start.sh --daemon, with a client connected', async () => {
    // Issue #2488's first acceptance criterion, end to end. build-and-start.sh
    // is not the script under the chain here because it runs `npm run db:init`
    // and a full `npm run build:all` first; its PID-file check is the same code,
    // which the static assertions below pin byte for byte.
    const server = await startSlowListener();
    const client = await startClient(server.port);
    const npmLike = launchOrphan([String(SHUTDOWN_MS), 'nolisten']);
    await firstLineOf(npmLike.out, 'npm-like parent');
    writePidFile(sandbox, npmLike.pid);

    const result = runScript(sandbox, 'bash scripts/stop.sh && bash scripts/start.sh --daemon', {
      CM_PORT: String(server.port),
    });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).not.toContain('Server is already running');
    expect(result.stdout).not.toContain('is already in use');
    expect(result.stdout).toContain('✓ Application stopped');
    expect(result.stdout).toContain('✓ Server started successfully');

    expect(alive(server.pid)).toBe(false);
    expect(alive(npmLike.pid)).toBe(false);

    const startedPid = Number(fs.readFileSync(pidFileOf(sandbox), 'utf8').trim());
    noteOrphan(startedPid);
    expect(orphans.some((orphan) => orphan.pid === startedPid && stillThere(orphan)), 'the daemon was noted').toBe(true);
    expect(alive(startedPid)).toBe(true);

    // #2473 again: the connected client went through both halves untouched.
    await sleep(200);
    expect(client.exitCode).toBeNull();
    expect(client.signalCode).toBeNull();
  });
});

describe.skipIf(SKIP)('Issue #4919: the runs of this file are fenced', () => {
  let sandbox: string;

  beforeAll(() => {
    sandbox = makeSandbox();
    orphanCwd = sandbox;
  });

  afterAll(() => {
    removeTempDir(sandbox);
  });

  it.each(['3000', '60301', undefined])('nothing runs for port %s', (port) => {
    expect(() => runScript(sandbox, 'echo ran > ran', { CM_PORT: port })).toThrow(/refusing to run/);
    expect(fs.existsSync(path.join(sandbox, 'ran'))).toBe(false);
  });

  it.each(['stop.sh', 'stop-server.sh'])('%s: a signal to a process that is not on the list is not sent, and is red', async (script) => {
    const server = await startSlowListener(0);
    const listed = orphans.splice(0);
    try {
      expect(() =>
        runScript(sandbox, `bash scripts/${script}`, { CM_PORT: String(server.port), CM_STOP_GRACE_SECONDS: '1' })
      ).toThrow(/not the test's/);
      await sleep(200);
      expect(alive(server.pid)).toBe(true);
    } finally {
      orphans.push(...listed);
    }
  });

  it('Issue #4947: a number that was used again is neither on the list nor reached by the clean-up', async () => {
    // It runs for 1.5 seconds, so what comes after it began in another second, which is all that `ps` tells.
    const ended = launchOrphan(['0', 'nolisten', '1500']);
    const entry = orphans.find(({ pid }) => pid === ended.pid);
    if (!entry) throw new Error('the orphan was not noted');
    await until(() => !stillThere(entry));
    expect(stillThere(entry)).toBe(false);

    // The process that got the number next, played by a child of this test: no number is waited for.
    const next = spawn('sleep', ['120'], { stdio: 'ignore' });
    children.push(next);
    if (next.pid === undefined) throw new Error('the stand-in has no PID');
    entry.pid = next.pid;
    try {
      const port = String(await freePort());
      expect(() => runScript(sandbox, `kill ${next.pid}`, { CM_PORT: port })).toThrow(/not the test's/);
      const allowed = fs.readFileSync(path.join(sandbox, 'fence/allowed'), 'utf8');
      expect(allowed).not.toMatch(new RegExp(`^${next.pid} `, 'm'));

      endOrphans();
      await sleep(200);
      expect(next.exitCode).toBeNull();
      expect(next.signalCode).toBeNull();
    } finally {
      // Off the list while the number is still its own: afterAll must not meet it there once it was collected.
      if (orphans.includes(entry)) orphans.splice(orphans.indexOf(entry), 1);
      next.kill('SIGKILL');
    }
  });

  it('Issue #4947: a pair answered by the launcher is noted as it is, and the stand-in it names is not signalled', async () => {
    // The launcher answers the stand-in's number with another start: the pair is not the stand-in's.
    const next = spawn('sleep', ['120'], { stdio: 'ignore' });
    children.push(next);
    if (next.pid === undefined) throw new Error('the stand-in has no PID');
    const pid = next.pid;
    try {
      const before = orphans.length;
      const launched = launchOrphan(['0', 'nolisten'], () => ({ pid, start: OTHER_START }));
      expect(launched.pid).toBe(pid);
      expect(orphans.slice(before)).toEqual([{ pid, start: OTHER_START }]);

      const port = String(await freePort());
      expect(() => runScript(sandbox, `kill ${pid}`, { CM_PORT: port })).toThrow(/not the test's/);
      const allowed = fs.readFileSync(path.join(sandbox, 'fence/allowed'), 'utf8');
      expect(allowed).not.toMatch(new RegExp(`^${pid} `, 'm'));

      endOrphans();
      await sleep(200);
      expect(alive(pid)).toBe(true);
      expect(next.exitCode).toBeNull();
      expect(next.signalCode).toBeNull();
    } finally {
      for (let i = orphans.length - 1; i >= 0; i -= 1) {
        if (orphans[i].pid === pid) orphans.splice(i, 1);
      }
      next.kill('SIGKILL');
    }
  });

  it('Issue #4947: the start the daemon stand-in wrote is noted as it is, and the stand-in it names is not signalled', async () => {
    // The daemon's stand-in: the start written for its number is used as written, not read again from the process.
    const next = spawn('sleep', ['120'], { stdio: 'ignore' });
    children.push(next);
    if (next.pid === undefined) throw new Error('the stand-in has no PID');
    const pid = next.pid;
    try {
      const before = orphans.length;
      fs.writeFileSync(npmStubStartOf(pid), `${OTHER_START}\n`);
      noteOrphan(pid);
      expect(orphans.slice(before)).toEqual([{ pid, start: OTHER_START }]);

      const port = String(await freePort());
      expect(() => runScript(sandbox, `kill ${pid}`, { CM_PORT: port })).toThrow(/not the test's/);
      const allowed = fs.readFileSync(path.join(sandbox, 'fence/allowed'), 'utf8');
      expect(allowed).not.toMatch(new RegExp(`^${pid} `, 'm'));

      endOrphans();
      await sleep(200);
      expect(alive(pid)).toBe(true);
      expect(next.exitCode).toBeNull();
      expect(next.signalCode).toBeNull();
    } finally {
      for (let i = orphans.length - 1; i >= 0; i -= 1) {
        if (orphans[i].pid === pid) orphans.splice(i, 1);
      }
      next.kill('SIGKILL');
    }
  });

  it('Issue #4947: no start means nothing is noted — the launch throws, and a missing daemon file leaves the list alone', async () => {
    const next = spawn('sleep', ['120'], { stdio: 'ignore' });
    children.push(next);
    if (next.pid === undefined) throw new Error('the stand-in has no PID');
    const pid = next.pid;
    try {
      const before = orphans.length;
      expect(() => launchOrphan(['0', 'nolisten'], () => ({ pid, start: '' }))).toThrow();
      expect(orphans.length).toBe(before);

      expect(() => launchOrphan(['0', 'nolisten'], () => ({ pid: Number.NaN, start: OTHER_START }))).toThrow();
      expect(orphans.length).toBe(before);

      fs.writeFileSync(npmStubStartOf(pid), '');
      noteOrphan(pid);
      expect(orphans.length).toBe(before);

      fs.rmSync(npmStubStartOf(pid), { force: true });
      noteOrphan(pid);
      expect(orphans.length).toBe(before);
    } finally {
      for (let i = orphans.length - 1; i >= 0; i -= 1) {
        if (orphans[i].pid === pid) orphans.splice(i, 1);
      }
      next.kill('SIGKILL');
    }
  });

  it('Issue #4947: control — the clean-up ends a SIGTERM-ignoring orphan whose noted pair is its own', async () => {
    const launched = launchOrphan([String(-1), 'nolisten']);
    const entry = orphans.find((orphan) => orphan.pid === launched.pid);
    if (!entry) throw new Error('the orphan was not noted');
    expect(entry).toEqual(fixtureOf(launched.pid));

    const groupOf = (pid: number): string =>
      spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    const orphanGroup = groupOf(launched.pid);
    expect(orphanGroup).not.toBe('');
    expect(orphanGroup).toBe(groupOf(process.pid));

    endOrphans();
    await until(() => !alive(launched.pid));
    expect(alive(launched.pid)).toBe(false);
  });

  it('Issue #4947: an orphan that ignores SIGTERM still ends by itself when its lifetime is up', async () => {
    // The fifth argument shortens the fixture's own lifetime: this test sends no signal.
    const ended = launchOrphan(['-1', 'nolisten', '0', '', '1500']);
    await firstLineOf(ended.out, 'short-lived orphan');
    await until(() => !alive(ended.pid));
    expect(alive(ended.pid)).toBe(false);
  });

  it('Issue #4947: the start is read before the number can be free, even for a command that ends at once', () => {
    const before = orphans.length;
    const launched = launchCommand(path.join(fixtureDir, 'ends-at-once.out'), ['true']);
    expect(launched.start).not.toBe('');
    expect(Number.isInteger(launched.pid) && launched.pid > 0).toBe(true);
    expect(orphans.length).toBe(before);
  });

  it('Issue #4947: what this file starts has an end of its own by default', () => {
    expect(SLOW_EXIT_JS).toContain(`: ${REAL_SHELL_TEST_TIMEOUT_MS};`);
    expect(SLOW_EXIT_JS).toContain('setTimeout(() => process.exit(0), lifetimeMs);');
    expect(NPM_STUB).toMatch(/^exec sleep 120$/m);
  });

  it('Issue #4947: SIGTERM is refused for a number whose noted start is another one', async () => {
    const next = spawn('sleep', ['120'], { stdio: 'ignore' });
    children.push(next);
    if (next.pid === undefined) throw new Error('the stand-in has no PID');
    const pid = next.pid;
    try {
      orphans.push({ pid, start: OTHER_START });
      expect(() => terminateOrphan(pid)).toThrow(/not an orphan of this file/);
      await sleep(200); // a signal that was sent shows only after this
      expect(alive(pid)).toBe(true);
      expect(next.exitCode).toBeNull();
      expect(next.signalCode).toBeNull();
    } finally {
      for (let i = orphans.length - 1; i >= 0; i -= 1) {
        if (orphans[i].pid === pid) orphans.splice(i, 1);
      }
      next.kill('SIGKILL');
    }
  });
});

// =============================================================================
// The four scripts agree, in source
// =============================================================================

describe('Issue #2488: all four scripts carry the same wait', () => {
  const SCRIPTS = [
    'scripts/stop.sh',
    'scripts/stop-server.sh',
    'scripts/start.sh',
    'scripts/build-and-start.sh',
  ] as const;

  const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

  /** The helper as stop.sh spells it — the reference every other copy is compared to. */
  function helperSource(text: string): string {
    const start = text.indexOf('still_alive() {');
    const end = text.indexOf('\n}\n', text.indexOf('wait_for_exit() {'));
    expect(start, 'still_alive() not found').toBeGreaterThan(-1);
    expect(end, 'wait_for_exit() not found').toBeGreaterThan(-1);
    return text.slice(start, end + 3);
  }

  it('spells still_alive/wait_for_exit identically in all four', () => {
    // They are copies because each script has to run on its own; the point of
    // the assertion is that a fix to one is a fix to all, or a red test.
    const reference = helperSource(read('scripts/stop.sh'));
    expect(reference).toContain('kill -0 "$pid" 2>/dev/null');
    expect(reference).toContain('sleep 0.1');
    for (const rel of SCRIPTS) {
      expect(helperSource(read(rel)), `${rel} has drifted`).toBe(reference);
    }
  });

  it('gives the grace period a floor above server.ts’s force-exit', () => {
    // server.ts gives up on a graceful close after 3 seconds; a stop that waits
    // less than that is back to reporting a process it did not wait for.
    const forceExitMs = /forcing exit\.\.\.'\);\s*process\.exit\(1\);\s*\}, (\d+)\);/.exec(read('server.ts'));
    expect(forceExitMs, 'server.ts no longer force-exits on a timer').not.toBeNull();
    const defaults = SCRIPTS.map((rel) => {
      const match = /STOP_GRACE_SECONDS=\$\{CM_STOP_GRACE_SECONDS:-(\d+)\}/.exec(read(rel));
      expect(match, `${rel} has no grace default`).not.toBeNull();
      return Number(match?.[1]);
    });
    for (const seconds of defaults) {
      expect(seconds * 1000).toBeGreaterThan(Number(forceExitMs?.[1]));
    }
    expect(new Set(defaults).size, 'the four scripts disagree about the grace period').toBe(1);
  });

  it('neither start script judges a PID file without waiting first', () => {
    for (const rel of ['scripts/start.sh', 'scripts/build-and-start.sh'] as const) {
      const code = read(rel);
      // The refusal is still there …
      expect(code).toContain('Server is already running (PID: $OLD_PID)');
      // … but only inside the branch that the wait did not clear.
      expect(code).toMatch(
        /if \[ -n "\$\(wait_for_exit "\$STOP_GRACE_SECONDS" "\$OLD_PID"\)" \]; then\n\s+echo "Server is already running/
      );
    }
  });

  it('closes idle keep-alive connections on the way out (server.ts)', () => {
    // The other half of the 3-second window: without this the close callback
    // waits for connections that nothing will ever close.
    //
    // The call sits INSIDE the loop that shutdown runs over every listener, not
    // on `server` alone. Issue #2489 opens a second listener for the provider
    // and states the invariant that whatever shutdown does to one listener it
    // does to all of them; `server.closeIdleConnections()` would leave the
    // provider's door unable to shed its idle sockets — the same 3-second
    // window this Issue is closing, on the listener nobody watches. That the
    // call reaches BOTH listeners is measured rather than read off the source
    // by tests/integration/server-shutdown-remote-ingress-2489.test.ts; this
    // pin only keeps it from drifting back out of the loop.
    const code = read('server.ts');
    expect(code).toContain('listener.closeIdleConnections();');
    expect(code).not.toContain('server.closeIdleConnections();');
    const loop = code.indexOf('for (const listener of listeners) {');
    expect(loop).toBeGreaterThan(-1);
    expect(code.indexOf('listener.closeIdleConnections();')).toBeGreaterThan(loop);
  });
});
