/**
 * A fake `agy` and the machine-lock fixtures for the headless path (Issue #4698).
 *
 * The real `agy` is never run by a test (design-4698-v4 §3, the human decision of 12-01).
 * {@link writeFakeAgy} puts an executable named `agy` in a temporary directory; the test
 * puts that directory first on `PATH`. Each start of the fake writes one launch record
 * (argv, cwd, env, pid) to its control directory, then does what the control file says:
 * print, exit with a chosen code, start a grandchild in its own process group, or block
 * until the test writes `release`. The control directory is baked into the script, so the
 * fake does not depend on the environment the product hands it.
 *
 * The lock fixtures read `<root>/agy-headless.queue` (the tickets of #4277) and
 * `<root>/agy-headless.state` (design §11-2) directly, and start real processes that hold
 * the lock through `scripts/orchestrate/machine-lock-sync.mjs` (the same steps as the
 * product's core), alive or already gone. Every directory is under `os.tmpdir()`;
 * every process started here is recorded and killed by {@link killStarted}.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The lock's name (design §2-3). */
export const AGY_LOCK_NAME = 'agy-headless';

const LOCK_SYNC = path.resolve(__dirname, '../../scripts/orchestrate/machine-lock-sync.mjs');

// ---------------------------------------------------------------------------
// Temporary directories and processes
// ---------------------------------------------------------------------------

const madeDirs: string[] = [];
const startedPids = new Set<number>();
const startedChildren: ChildProcess[] = [];

/** A fresh directory under os.tmpdir(), removed by {@link removeMadeDirs}. */
export function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  madeDirs.push(dir);
  return dir;
}

/** Remove every directory {@link makeTempDir} made. */
export function removeMadeDirs(): void {
  for (const dir of madeDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

/** Whether `pid` names a live process (EPERM counts as alive). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Remember a pid this test file is responsible for. */
export function trackPid(pid: number | undefined): void {
  if (typeof pid === 'number' && pid > 0) startedPids.add(pid);
}

/** SIGKILL every process (and process group) recorded here; the fake's pids too. */
export function killStarted(ctrlDirs: readonly string[] = []): void {
  for (const dir of ctrlDirs) {
    for (const launch of launchesOf(dir)) {
      trackPid(launch.pid);
      trackPid(launch.grandchildPid ?? undefined);
    }
  }
  for (const child of startedChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const pid of startedPids) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch {
        // gone already, or not a group leader
      }
    }
  }
  startedPids.clear();
}

/** Poll `predicate` every 20 ms until it holds or `timeoutMs` runs out. */
export async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * A pid that is not alive any more: the one definition in tests/helpers/dead-pid.ts (#4544),
 * re-exported so the callers of this harness keep their import.
 */
export { deadPid } from './dead-pid';

/** A long-lived node process (a stand-in for a previous run's agy). */
export function spawnLiveProcess(): { pid: number } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  startedChildren.push(child);
  trackPid(child.pid);
  if (typeof child.pid !== 'number') throw new Error('could not start a live process');
  return { pid: child.pid };
}

// ---------------------------------------------------------------------------
// The fake agy
// ---------------------------------------------------------------------------

/**
 * The shape of the fake's process group (rca-4698-ab §1-4 `brood`): no grandchild, or one
 * grandchild in the fake's own group that obeys or ignores SIGTERM (and SIGHUP / SIGINT)
 * and closes or holds the fake's stdout / stderr.
 */
export type FakeBrood =
  | 'leader-only'
  | 'grandchild-obeys-TERM'
  | 'grandchild-ignores-TERM'
  | 'grandchild-closes-stdio'
  | 'grandchild-holds-stdio';

/** What the leader does once it may end (at once, or after `release` when `block`). */
export type FakeEnd =
  /** Exit with `exit` (default 0). */
  | 'exit'
  /** Close stdout and stderr, then exit with `exit` 200 ms later. */
  | 'close-then-exit'
  /** Write 11 MB to stdout, then never end. */
  | 'flood'
  /** Never end. */
  | 'hang'
  /** Never end by itself; exit 0 on SIGTERM (a run stopped by --timeout whose agy then exits 0). */
  | 'exit-0-on-TERM';

/** What the fake does on its next start (read on each start). */
export interface FakeAgyMode {
  /** Exit code (default 0). */
  exit?: number;
  /** Written to stdout before anything else. */
  stdout?: string;
  /** Written to stderr. */
  stderr?: string;
  /** Wait until the test writes `release` in the control directory. */
  block?: boolean;
  /** Start a grandchild that closes stdio and obeys SIGTERM (= brood `grandchild-closes-stdio`). */
  grandchild?: boolean;
  /** The group's shape (wins over `grandchild`). */
  brood?: FakeBrood;
  /** How the leader ends (default `exit`). */
  end?: FakeEnd;
}
/** One start of the fake, as it recorded itself. */
export interface FakeLaunch {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  pid: number;
  /** The fake's process group (equal to `pid` when it was started detached). */
  pgid: number | null;
  grandchildPid: number | null;
  /** The sid of the leader (`ps -o sess=`), as text. */
  sess: string | null;
}

/**
 * Write the fake `agy` into `binDir`, recording into `ctrlDir`. The script is a node
 * program whose shebang is this node's absolute path, so a `PATH` holding only `binDir`
 * still starts it.
 */
export function writeFakeAgy(binDir: string, ctrlDir: string): string {
  const file = path.join(binDir, 'agy');
  const script = `#!${process.execPath}
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const CTRL = ${JSON.stringify(ctrlDir)};
let mode = {};
try { mode = JSON.parse(fs.readFileSync(path.join(CTRL, 'mode.json'), 'utf8')); } catch { mode = {}; }
const brood = mode.brood || (mode.grandchild ? 'grandchild-closes-stdio' : 'leader-only');
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let grandchildPid = null;
if (brood !== 'leader-only') {
  const ignores = brood === 'grandchild-ignores-TERM' || brood === 'grandchild-holds-stdio';
  const holds = brood === 'grandchild-obeys-TERM' || brood === 'grandchild-holds-stdio';
  const ready = path.join(CTRL, 'grandchild-' + process.pid + '.ready');
  const body = (ignores ? "for (const s of ['SIGTERM','SIGHUP','SIGINT']) process.on(s, () => {});" : '')
    + 'require("fs").writeFileSync(' + JSON.stringify(ready) + ', String(process.pid)); setInterval(() => {}, 1000);';
  const g = cp.spawn(process.execPath, ['-e', body], { stdio: holds ? ['ignore', 'inherit', 'inherit'] : 'ignore' });
  grandchildPid = g.pid;
  g.unref();
  for (let i = 0; i < 250 && !fs.existsSync(ready); i++) sleepMs(20);
}
let pgid = null;
let sess = null;
try {
  const ps = cp.spawnSync('/bin/ps', ['-o', 'pgid=,sess=', '-p', String(process.pid)], { encoding: 'utf8' });
  const parts = String(ps.stdout || '').trim().split(/\\s+/);
  const n = Number(parts[0]);
  pgid = Number.isInteger(n) && n > 0 ? n : null;
  sess = parts[1] === undefined ? null : parts[1];
} catch { pgid = null; }
const record = { argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, pid: process.pid, pgid, grandchildPid, sess };
const tmp = path.join(CTRL, '.launch-' + process.pid + '.tmp');
fs.writeFileSync(tmp, JSON.stringify(record));
fs.renameSync(tmp, path.join(CTRL, 'launch-' + Date.now() + '-' + process.pid + '.json'));
if (mode.stdout) process.stdout.write(mode.stdout);
if (mode.stderr) process.stderr.write(mode.stderr);
const code = typeof mode.exit === 'number' ? mode.exit : 0;
const end = () => {
  const how = mode.end || 'exit';
  if (how === 'hang') { setInterval(() => {}, 1000); return; }
  if (how === 'exit-0-on-TERM') { process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); return; }
  if (how === 'flood') {
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 11; i++) process.stdout.write(chunk);
    setInterval(() => {}, 1000);
    return;
  }
  if (how === 'close-then-exit') {
    try { fs.closeSync(1); } catch {}
    try { fs.closeSync(2); } catch {}
    setTimeout(() => process.exit(code), 200);
    return;
  }
  process.exitCode = code;
};
if (mode.block) {
  const timer = setInterval(() => {
    if (fs.existsSync(path.join(CTRL, 'release'))) {
      clearInterval(timer);
      end();
    }
  }, 20);
} else {
  end();
}
`;
  fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

/** Set what the fake does on its next start. */
export function setFakeMode(ctrlDir: string, mode: FakeAgyMode): void {
  fs.writeFileSync(path.join(ctrlDir, 'mode.json'), JSON.stringify(mode));
}

/** Let a blocked fake exit. */
export function releaseFake(ctrlDir: string): void {
  fs.writeFileSync(path.join(ctrlDir, 'release'), '');
}

/** Every start of the fake so far, oldest first. */
export function launchesOf(ctrlDir: string): FakeLaunch[] {
  let names: string[];
  try {
    names = fs.readdirSync(ctrlDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^launch-\d+-\d+\.json$/.test(name))
    .sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))
    .map((name) => JSON.parse(fs.readFileSync(path.join(ctrlDir, name), 'utf8')) as FakeLaunch);
}

// ---------------------------------------------------------------------------
// The lock, its tickets and its state file
// ---------------------------------------------------------------------------

/** `<root>/agy-headless.queue`. */
export function queueDirOf(root: string): string {
  return path.join(root, `${AGY_LOCK_NAME}.queue`);
}

/** `<root>/agy-headless.lock`. */
export function lockDirOf(root: string): string {
  return path.join(root, `${AGY_LOCK_NAME}.lock`);
}

/** `<root>/agy-headless.state` (design §11-2: outside `.lock`, `.queue` and `.gen`). */
export function statePathOf(root: string): string {
  return path.join(root, `${AGY_LOCK_NAME}.state`);
}

/** One ticket file: its number and its record (`null` when unreadable). */
export interface TicketEntry {
  n: number;
  ticket: { pid?: number; token?: string; done?: boolean } | null;
}

/** The tickets in the queue, by number. */
export function ticketsOf(root: string): TicketEntry[] {
  let names: string[];
  try {
    names = fs.readdirSync(queueDirOf(root));
  } catch {
    return [];
  }
  return names
    .filter((name) => /^\d{12}$/.test(name))
    .map(Number)
    .sort((a, b) => a - b)
    .map((n) => {
      let ticket: TicketEntry['ticket'] = null;
      try {
        ticket = JSON.parse(fs.readFileSync(path.join(queueDirOf(root), String(n).padStart(12, '0')), 'utf8'));
      } catch {
        ticket = null;
      }
      return { n, ticket };
    });
}

/** The live tickets: not marked `done` (an unreadable one blocks like a live one, as the core reads it). */
export function liveTicketsOf(root: string): TicketEntry[] {
  return ticketsOf(root).filter((entry) => entry.ticket === null || entry.ticket.done !== true);
}

/** The lock owner's record (`<root>/agy-headless.lock/owner`), or null. */
export function ownerOf(root: string): { pid: number; token: string } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockDirOf(root), 'owner'), 'utf8'));
  } catch {
    return null;
  }
}

/** The state file's bytes, or null when there is none. */
export function stateTextOf(root: string): string | null {
  try {
    return fs.readFileSync(statePathOf(root), 'utf8');
  } catch {
    return null;
  }
}

/** The state file's record (rca-4698-ab §1: start, limit, end; `childPid` is an earlier version's). */
export interface AgyHeadlessState {
  startedAt?: number;
  limitAt?: number;
  endedAt?: number;
  childPid?: number;
  childStartedAt?: number;
}

/** Write the state file as a previous run would have left it. */
export function writeState(root: string, state: AgyHeadlessState): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(statePathOf(root), JSON.stringify(state));
}

/** The process's start in epoch ms, as the core reads it (`ps -o etime=`), or null. */
export async function processStartMsOf(pid: number): Promise<number | null> {
  const core = (await import(LOCK_SYNC)) as { processStartMs: (pid: number) => number | null };
  return core.processStartMs(pid);
}

const holderScript = (root: string, hold: boolean): string => `
const lk = await import(${JSON.stringify(LOCK_SYNC)});
const r = lk.acquireMachineLockSync(${JSON.stringify(AGY_LOCK_NAME)}, { root: ${JSON.stringify(root)}, timeoutMs: 0 });
process.stdout.write(JSON.stringify({ acquired: r.acquired, token: r.token ?? null }) + '\\n');
${hold ? 'setInterval(() => {}, 1000);' : ''}
`;

/** Another process that holds the lock and stays alive until {@link killStarted}. */
export async function spawnLiveHolder(root: string): Promise<{ pid: number; token: string }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', holderScript(root, true)], {
    env: { ...process.env, CM_VERIFY_LOCK_ROOT: root },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  startedChildren.push(child);
  trackPid(child.pid);
  const line = await new Promise<string>((resolve, reject) => {
    let text = '';
    child.stdout?.on('data', (chunk) => {
      text += String(chunk);
      if (text.includes('\n')) resolve(text.split('\n')[0]);
    });
    child.once('exit', () => reject(new Error(`the holder exited before it held the lock: ${text}`)));
  });
  const answer = JSON.parse(line) as { acquired: boolean; token: string | null };
  if (!answer.acquired || !answer.token || typeof child.pid !== 'number') {
    throw new Error(`the holder did not take the lock: ${line}`);
  }
  return { pid: child.pid, token: answer.token };
}

/** A process that took the lock and exited without releasing it (its owner is gone). */
export function makeDeadHolder(root: string): { pid: number; token: string } {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', holderScript(root, false)], {
    env: { ...process.env, CM_VERIFY_LOCK_ROOT: root },
    encoding: 'utf8',
  });
  const answer = JSON.parse(String(result.stdout).trim()) as { acquired: boolean; token: string | null };
  if (!answer.acquired || !answer.token || typeof result.pid !== 'number') {
    throw new Error(`the dead holder did not take the lock: ${result.stdout} ${result.stderr}`);
  }
  return { pid: result.pid, token: answer.token };
}

/**
 * A lock handed off (the core's D4) to `pid` and its group `pgid` by a process that then
 * exited without releasing: what a CLI killed after its hand-off leaves (rca-4698-ab §1-2).
 */
export function makeHandedOffLock(root: string, pid: number, pgid: number): { token: string } {
  const script = `
const lk = await import(${JSON.stringify(LOCK_SYNC)});
const r = lk.acquireMachineLockSync(${JSON.stringify(AGY_LOCK_NAME)}, { root: ${JSON.stringify(root)}, timeoutMs: 0 });
const h = r.acquired ? r.handOff(${pid}, ${pgid}) : { ok: false };
process.stdout.write(JSON.stringify({ acquired: r.acquired, ok: h.ok, token: h.token ?? null }) + '\\n');
`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, CM_VERIFY_LOCK_ROOT: root },
    encoding: 'utf8',
  });
  const answer = JSON.parse(String(result.stdout).trim()) as { acquired: boolean; ok: boolean; token: string | null };
  if (!answer.acquired || !answer.ok || !answer.token) throw new Error(`the hand-off was not made: ${result.stdout} ${result.stderr}`);
  return { token: answer.token };
}

/** A live process leading its own group (pid = pgid), killed by {@link killStarted}. */
export function spawnLiveGroup(): { pid: number } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
  child.unref();
  startedChildren.push(child);
  trackPid(child.pid);
  if (typeof child.pid !== 'number') throw new Error('could not start a live group');
  return { pid: child.pid };
}

/** Whether any process is left in the group `pgid` (EPERM counts as alive). */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The lock's owner record with its pgid, or null. */
export function ownerRecordOf(root: string): { pid?: number; pgid?: number; token?: string } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockDirOf(root), 'owner'), 'utf8'));
  } catch {
    return null;
  }
}

/** Whether the lock leaves a trace: its directory, a ticket in its queue, an owner. */
export function lockTracesOf(root: string): { lockDir: boolean; tickets: number; owner: boolean } {
  return { lockDir: fs.existsSync(lockDirOf(root)), tickets: ticketsOf(root).length, owner: ownerOf(root) !== null };
}
