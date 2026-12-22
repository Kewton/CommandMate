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
 * tmux is a private server on `-S <temp dir>/s`. Production code takes no socket, so it is
 * pointed there through `TMUX`, and the redirect is checked before anything is created. The
 * server is stopped after each test, only after its pid and start time are seen to be the
 * ones this test started. No real agent can run: before the launch, the login shell's own
 * answer for `codex` must be `realbin`.
 *
 * @vitest-environment node
 */

import { execFileSync, spawnSync } from 'node:child_process';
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

let root: string;
let socket: string;
let records: string;
/** The private server this test started. */
let server: { pid: number; startedAt: string } | null = null;

function privateTmux(...args: string[]): string {
  return execFileSync(TMUX_BINARY as string, ['-S', socket, ...args], { encoding: 'utf8', timeout: 5000 }).trim();
}

/** When `pid` started, or '' when there is no such process. */
function startTime(pid: number): string {
  return spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
}

/** `<label>|<path it was started by>|<arguments>`, one line per start. */
function writeCodex(dir: string, label: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'codex'),
    `#!/bin/sh\necho "${label}|$0|$*" >> '${records}'\necho '      --no-daemon   stay off the daemon'\n`,
    { mode: 0o755 }
  );
}

function recorded(): string[] {
  if (!fs.existsSync(records)) return [];
  return fs.readFileSync(records, 'utf8').split('\n').filter((line) => line !== '');
}

async function waitForRecords(count: number): Promise<string[]> {
  const deadline = Date.now() + 4000;
  while (recorded().length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return recorded();
}

beforeEach(() => {
  if (MISSING !== null) return;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4939p-')));
  socket = path.join(root, 's');
  records = path.join(root, 'records.log');
  const home = path.join(root, 'home');
  const sys = path.join(root, 'sys');
  for (const dir of [home, sys, path.join(root, 'wt'), path.join(root, 'codex-uat')]) fs.mkdirSync(dir);
  fs.symlinkSync(TMUX_BINARY as string, path.join(sys, 'tmux'));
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

  // The rc is read, and it is what decides: a bare `codex` in the pane is `realbin`'s.
  const loginAnswer = execFileSync(LOGIN_SHELL, ['-l', '-c', 'command -v codex'], { encoding: 'utf8' }).trim();
  if (loginAnswer !== path.join(home, 'realbin', 'codex')) throw new Error(`the login shell would run ${loginAnswer}`);

  privateTmux('-f', '/dev/null', 'new-session', '-d', '-s', 'keepalive', 'sleep', '600');
  const pid = Number(privateTmux('display-message', '-p', '#{pid}'));
  server = { pid, startedAt: startTime(pid) };
  vi.stubEnv('TMUX', `${socket},${pid},0`);
  const reached = execFileSync('tmux', ['display-message', '-p', '#{pid}'], { encoding: 'utf8' }).trim();
  if (reached !== String(pid)) throw new Error(`TMUX does not redirect to the private server (reached ${reached})`);

  resetCodexNoDaemonSupportCacheForTests();
  resetInstanceInputLocks();
  resetSessionLaunchFlightsForTest();
  // The launch line is what is under test, not the TUI the scripts do not draw.
  vi.spyOn(CodexTool.prototype as unknown as { waitForReady: () => Promise<void> }, 'waitForReady').mockResolvedValue();
});

afterEach(async () => {
  try {
    if (server !== null) {
      const { pid, startedAt } = server;
      server = null;
      if (startedAt !== '' && startTime(pid) === startedAt) {
        try {
          execFileSync(TMUX_BINARY as string, ['-S', socket, 'kill-server'], { timeout: 5000 });
        } catch {
          process.kill(pid, 'SIGTERM');
        }
        const deadline = Date.now() + 3000;
        while (startTime(pid) === startedAt && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(startTime(pid)).not.toBe(startedAt);
      }
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (root) removeTempDir(root);
  }
});

describe(`[#4939] the codex that runs in the pane${MISSING === null ? '' : ` (skipped: ${MISSING})`}`, () => {
  const ARGUMENTS = '-c features.daemon_auto_start=false --no-daemon';

  it.skipIf(MISSING !== null)(
    'isolated: the server\'s codex, though the login shell puts another one first',
    async () => {
      writeCodexHookSettings();
      vi.stubEnv('CM_UAT_ISOLATION', '1');
      await new CodexTool().startSession('wt-4939-pane', path.join(root, 'wt'));
      const fake = path.join(root, 'fakebin', 'codex');
      expect(await waitForRecords(2)).toEqual([`fake|${fake}|--help`, `fake|${fake}|${ARGUMENTS}`]);
    },
    10_000
  );

  it.skipIf(MISSING !== null)(
    'negative control, not isolated: the pane resolves the bare name itself and runs the other one',
    async () => {
      await new CodexTool().startSession('wt-4939-pane', path.join(root, 'wt'));
      expect(await waitForRecords(2)).toEqual([
        `fake|${path.join(root, 'fakebin', 'codex')}|--help`,
        `real|${path.join(root, 'home', 'realbin', 'codex')}|${ARGUMENTS}`,
      ]);
    },
    10_000
  );
});
