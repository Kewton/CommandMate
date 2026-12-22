/**
 * Issue #4939, down to the pane: which codex actually runs.
 *
 * The server's PATH has a fake codex first. The pane's login shell reads an rc that
 * puts another directory (`realbin`, standing in for the user's real install) before
 * it. `CodexTool.startSession` then runs as in production: it creates the session with
 * the real `createSession` and types its launch line. Each codex is a script that
 * records the path it was started by.
 *
 * - isolated: the pane runs the server's codex, and `realbin` is never started
 *   (positive control: red on the code before the Issue, which ran `realbin`);
 * - not isolated: the pane runs `realbin`, as it always has (negative control, and the
 *   proof that this setup can tell the two apart).
 *
 * tmux is a private server on `-S <temp dir>/s`, a child process of this test (`-D`), so its
 * pid is known before anything can fail. Production code takes no socket: the only `tmux` on
 * its PATH is a wrapper that adds the same `-S` to every call and refuses a call that brings
 * a global option (another `-S` or `-L`) of its own. The server is stopped after each test,
 * a half-made one too, only by its own child handle and socket. No real agent can run: before
 * the launch, the login shell's own answer for `codex` must be `realbin`. The account's home
 * is the sandbox's, so the real `~/.codex` is not looked at.
 *
 * @vitest-environment node
 */

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDir } from '../../helpers/temp-dir';

vi.mock('@/lib/db/db-instance', () => ({
  getDbInstance: () => {
    throw new Error('no database in this suite');
  },
}));

import { CodexTool } from '@/lib/cli-tools/codex';
import { resetCodexNoDaemonSupportCacheForTests, writeCodexHookSettings } from '@/lib/hooks/sources/codex/hooks-config';
import { resetInstanceInputLocks } from '@/lib/session/instance-input-lock';
import { resetSessionLaunchFlightsForTest } from '@/lib/session/session-launch-flight';

const LOGIN_SHELL = '/bin/bash';

function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir !== '' && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}
const TMUX_BINARY = findOnPath('tmux');
const MISSING = TMUX_BINARY === null ? 'tmux is not on PATH' : fs.existsSync(LOGIN_SHELL) ? null : `${LOGIN_SHELL} does not exist`;

/** A tmux server this test started: its own child, by handle, and when and where. */
interface OwnedServer {
  child: ChildProcess;
  startedAt: string;
  socket: string;
}

let root: string;
let socket: string;
let records: string;
let refusals: string;
/** Every private server this test started, from the moment it was. */
let owned: OwnedServer[] = [];

function privateTmux(server: OwnedServer, ...args: string[]): string {
  return execFileSync(TMUX_BINARY as string, ['-S', server.socket, ...args], { encoding: 'utf8', timeout: 5000 }).trim();
}

/** When `pid` started, or '' when there is no such process. */
function startTime(pid: number): string {
  return spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Start a server on `at` in the foreground of a child, and write it down before anything else. */
function startServer(at: string): OwnedServer {
  const child = spawn(TMUX_BINARY as string, ['-S', at, '-f', '/dev/null', '-D'], { stdio: 'ignore' });
  const server: OwnedServer = { child, startedAt: '', socket: at };
  owned.push(server);
  child.on('error', () => undefined);
  if (child.pid !== undefined) server.startedAt = startTime(child.pid);
  return server;
}

/** The pid that answers on the server's socket, or null while nobody does. */
function answeringPid(server: OwnedServer): number | null {
  const asked = spawnSync(TMUX_BINARY as string, ['-S', server.socket, 'display-message', '-p', '#{pid}'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  return asked.status === 0 ? Number(asked.stdout.trim()) : null;
}

function isOver(server: OwnedServer): boolean {
  return server.child.pid === undefined || server.child.exitCode !== null || server.child.signalCode !== null;
}

/**
 * Stop a server this test started, whatever state it was left in. The socket is told to
 * stop only when the pid and start time behind it are the child's; otherwise the child
 * itself is signalled, whose pid cannot be another process's until its exit is seen here.
 */
async function stopServer(server: OwnedServer): Promise<void> {
  if (!isOver(server)) {
    const { child, startedAt } = server;
    const pid = child.pid as number;
    if (answeringPid(server) === pid && startedAt !== '' && startTime(pid) === startedAt) {
      execFileSync(TMUX_BINARY as string, ['-S', server.socket, 'kill-server'], { timeout: 5000 });
    } else {
      child.kill('SIGTERM');
    }
    const deadline = Date.now() + 3000;
    while (!isOver(server) && Date.now() < deadline) await pause(20);
    if (!isOver(server)) child.kill('SIGKILL');
    while (!isOver(server) && Date.now() < deadline + 1000) await pause(20);
  }
  expect(isOver(server)).toBe(true);
}

/** A script that records `label`, the path it was started by and each argument, one per line. */
function writeCodex(dir: string, label: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'codex'),
    `#!/bin/sh\n{ printf '=\\n'; printf '+%s\\n' '${label}' "$0" "$@"; } >> '${records}'\necho '      --no-daemon   stay off the daemon'\n`,
    { mode: 0o755 }
  );
}

/** The `tmux` production code finds: always this test's socket, never one of the caller's. */
function writeTmuxWrapper(dir: string): void {
  fs.writeFileSync(
    path.join(dir, 'tmux'),
    `#!/bin/sh\ncase "$1" in\n-*) printf '%s\\n' "$*" >> '${refusals}'; exit 97 ;;\nesac\n` +
      `unset TMUX TMUX_PANE\nexec '${TMUX_BINARY}' -S '${socket}' "$@"\n`,
    { mode: 0o755 }
  );
}

/** Every start of either codex; null when neither ever ran. */
function recorded(): string[][] | null {
  if (!fs.existsSync(records)) return null;
  const log: string[][] = [];
  for (const line of fs.readFileSync(records, 'utf8').split('\n')) {
    if (line === '=') log.push([]);
    else if (line !== '') log[log.length - 1].push(line.slice(1));
  }
  return log;
}

/**
 * Everything that started, once the pane is through with what was typed into it: the shell
 * runs its lines in order, so this last one runs after the launch line has ended.
 */
async function recordedToTheEnd(): Promise<string[][] | null> {
  const [server] = owned;
  const over = path.join(root, 'over');
  const [session] = privateTmux(server, 'list-sessions', '-F', '#{session_name}').split('\n');
  privateTmux(server, 'send-keys', '-t', `=${session}:`, `echo over > '${over}'`, 'Enter');
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(over) && Date.now() < deadline) await pause(50);
  expect(fs.existsSync(over)).toBe(true);
  return recorded();
}

beforeEach(async () => {
  if (MISSING !== null) return;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4939p-')));
  socket = path.join(root, 's');
  records = path.join(root, 'records.log');
  refusals = path.join(root, 'refused.log');
  const home = path.join(root, 'home');
  const sys = path.join(root, 'sys');
  for (const dir of [home, sys, path.join(root, 'wt'), path.join(root, 'codex-uat')]) fs.mkdirSync(dir);
  writeTmuxWrapper(sys);
  writeCodex(path.join(root, 'fakebin'), 'fake');
  writeCodex(path.join(home, 'realbin'), 'real');
  fs.writeFileSync(path.join(home, '.bash_profile'), 'export PATH="$HOME/realbin:$PATH"\n');

  vi.stubEnv('PATH', [path.join(root, 'fakebin'), sys, '/usr/bin', '/bin'].join(path.delimiter));
  vi.stubEnv('HOME', home);
  vi.stubEnv('SHELL', LOGIN_SHELL);
  vi.stubEnv('TERM', 'xterm-256color');
  vi.stubEnv('BASH_ENV', undefined);
  vi.stubEnv('BASH_SILENCE_DEPRECATION_WARNING', '1');
  vi.stubEnv('CODEX_HOME', path.join(root, 'codex-uat'));
  vi.stubEnv('CM_PORT', '4939');
  vi.stubEnv('CM_AGENT_HOOKS_INJECT', undefined);
  vi.stubEnv('CM_UAT_ISOLATION', undefined);
  vi.stubEnv('TMUX', undefined);
  vi.stubEnv('TMUX_PANE', undefined);
  const user = os.userInfo();
  vi.spyOn(os, 'userInfo').mockImplementation(() => ({ ...user, homedir: home }) as never);

  // The rc is read, and it is what decides: a bare `codex` in the pane is `realbin`'s.
  const loginAnswer = execFileSync(LOGIN_SHELL, ['-l', '-c', 'command -v codex'], { encoding: 'utf8' }).trim();
  if (loginAnswer !== path.join(home, 'realbin', 'codex')) throw new Error(`the login shell would run ${loginAnswer}`);

  const server = startServer(socket);
  const deadline = Date.now() + 3000;
  while (answeringPid(server) === null && !isOver(server) && Date.now() < deadline) await pause(20);
  if (answeringPid(server) !== server.child.pid) throw new Error('the private tmux server did not start');
  const reached = execFileSync('tmux', ['display-message', '-p', '#{pid}'], { encoding: 'utf8' }).trim();
  if (reached !== String(server.child.pid)) throw new Error(`tmux on PATH reaches ${reached}, not the private server`);

  resetCodexNoDaemonSupportCacheForTests();
  resetInstanceInputLocks();
  resetSessionLaunchFlightsForTest();
  // The launch line is what is under test, not the TUI the scripts do not draw.
  vi.spyOn(CodexTool.prototype as unknown as { waitForReady: () => Promise<void> }, 'waitForReady').mockResolvedValue();
});

afterEach(async () => {
  try {
    const servers = owned;
    owned = [];
    for (const server of servers) await stopServer(server);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (root) removeTempDir(root);
  }
});

describe(`[#4939] the codex that runs in the pane${MISSING === null ? '' : ` (skipped: ${MISSING})`}`, () => {
  const ARGUMENTS = ['-c', 'features.daemon_auto_start=false', '--no-daemon'];

  it.skipIf(MISSING !== null)(
    'isolated: the server\'s codex, though the login shell puts another one first',
    async () => {
      writeCodexHookSettings();
      vi.stubEnv('CM_UAT_ISOLATION', '1');
      await new CodexTool().startSession('wt-4939-pane', path.join(root, 'wt'));
      const fake = path.join(root, 'fakebin', 'codex');
      expect(await recordedToTheEnd()).toEqual([
        ['fake', fake, '--help'],
        ['fake', fake, ...ARGUMENTS],
      ]);
      expect(fs.existsSync(refusals)).toBe(false);
    },
    10_000
  );

  it.skipIf(MISSING !== null)(
    'negative control, not isolated: the pane resolves the bare name itself and runs the other one',
    async () => {
      await new CodexTool().startSession('wt-4939-pane', path.join(root, 'wt'));
      expect(await recordedToTheEnd()).toEqual([
        ['fake', path.join(root, 'fakebin', 'codex'), '--help'],
        ['real', path.join(root, 'home', 'realbin', 'codex'), ...ARGUMENTS],
      ]);
      expect(fs.existsSync(refusals)).toBe(false);
    },
    10_000
  );

  it.skipIf(MISSING !== null)('the tmux on PATH refuses a socket of the caller, and reaches nothing', () => {
    for (const other of [['-L', 'other'], ['-S', path.join(root, 'other')], [`-S${path.join(root, 'other')}`]]) {
      const asked = spawnSync('tmux', [...other, 'list-sessions'], { encoding: 'utf8' });
      expect([asked.status, asked.stdout]).toEqual([97, '']);
    }
    expect(fs.existsSync(path.join(root, 'other'))).toBe(false);
  });

  it.skipIf(MISSING !== null)('a server left half-made is stopped as well', async () => {
    // Not waited for, never asked for its pid: where a failing set-up leaves it.
    const half = startServer(path.join(root, 's2'));
    await stopServer(half);
    expect(startTime(half.child.pid as number)).not.toBe(half.startedAt);
    expect(isOver(owned[0])).toBe(false);
  });
});
