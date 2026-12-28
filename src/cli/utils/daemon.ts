/**
 * Daemon Process Manager
 * Issue #96: npm install CLI support
 * Issue #125: Added .env loading and security warnings
 * SF-1: SRP - Process management only (PID handling delegated to PidManager)
 */

import { spawn, spawnSync, type StdioOptions } from 'child_process';
import { randomBytes } from 'crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'fs';
import { basename, dirname, join } from 'path';
import { config as dotenvConfig } from 'dotenv';
import { DaemonStatus, StartOptions } from '../types';
import { DaemonState, PidManager } from './pid-manager';
import { getPackageRoot } from './paths';
import { getEnvPath } from './env-setup';
import { readPackageVersion } from './package-info';
import { REVERSE_PROXY_WARNING } from '../config/security-messages';
import { CLILogger } from './logger';
import { clearExposure, loadRemoteProviders } from './remote-session';
import { loadEffectiveEnv, resolveServerEndpoint, ServerEnv } from './server-url';
import { isPortInUse } from './server-ready';
import {
  describeListeners,
  isExitedState,
  isZombieProcess,
  listProcessGroupStates,
} from './process-inspect';
import {
  SERVER_MARK_BASE_ENV,
  SERVER_MARK_DEFAULT_BASE,
  SERVER_MARK_ENV,
  SERVER_MARK_LSTART_ENV,
  SERVER_MARK_MAX_BYTES,
  SERVER_MARK_RUN_ID_PATTERN,
  SERVER_MARK_SESSION_LOOKUP_FAILED,
  SERVER_MARK_SESSION_NO_TMUX,
  SERVER_MARK_VERSION,
  normalizeLstart,
  parseServerMarkRecord,
  serverMarkDirName,
  type ServerMarkLauncher,
  type ServerMarkRecord,
} from '../types/server-mark';

/** How long stop() waits for the server's process group after SIGTERM before escalating. */
export const STOP_GRACE_TIMEOUT_MS = 10000;

/**
 * Issue #3731: a server log larger than this is rotated when the next daemon starts.
 * Same threshold as scripts/build-and-start.sh (MAX_LOG_SIZE_MB=10).
 */
export const SERVER_LOG_MAX_BYTES = 10 * 1024 * 1024;

/** Issue #3731: rotated generations kept (`server.log.1` … `.3`), as in build-and-start.sh. */
export const SERVER_LOG_GENERATIONS = 3;

/** How long stop() waits for the process group after SIGKILL. */
export const STOP_KILL_TIMEOUT_MS = 3000;

/** How long stop() waits for the recorded port to be released once the group is gone. */
export const PORT_RELEASE_TIMEOUT_MS = 3000;

/**
 * Whether a signal can be delivered to `target` (a PID, or a negated PGID).
 * EPERM means it exists but belongs to someone else, which still counts as alive.
 */
function signalTargetExists(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Issue #3087: whether the process is still running code. `kill(pid, 0)` also succeeds for a
 * zombie, which without an init process (a container whose PID 1 never reaps) stays forever.
 */
function processAlive(pid: number): boolean {
  return signalTargetExists(pid) && !isZombieProcess(pid);
}

/**
 * Issue #3087: whether any process of the group the daemon was spawned into is still alive.
 *
 * `start()` spawns with `detached: true`, so the recorded PID is a process-group leader and the
 * server it launches (npm → node server.js) inherits that PGID. A PGID is not reused while any
 * member is alive, so a live group with the recorded ID is ours even after the leader exited.
 *
 * A group whose members are all zombies has exited. Only Linux can tell (via /proc); elsewhere,
 * or when /proc shows no member at all, the signal-based answer stands.
 */
function processGroupExists(pid: number): boolean {
  if (pid <= 1 || !signalTargetExists(-pid)) {
    return false;
  }
  const states = listProcessGroupStates(pid);
  return states === null || states.length === 0 || states.some((state) => !isExitedState(state));
}

/**
 * Issue #3087: signal the whole process group, not just the recorded PID.
 *
 * The recorded PID is npm's, and npm does not reliably forward signals to the server it runs
 * (observed on Linux), so `kill(pid)` alone left the server listening as an orphan. Falls back
 * to the bare PID when no such group exists (e.g. a server that is not a group leader).
 */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  // Never negate 0 or 1: kill(0) signals our own group and kill(-1) every process we may signal.
  if (pid <= 1) {
    throw new Error(`Refusing to signal invalid PID ${pid}`);
  }
  try {
    process.kill(-pid, signal);
    return;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw err;
    }
  }
  try {
    process.kill(pid, signal);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw err;
    }
  }
}

/** lstat that reports a missing path as null instead of throwing. */
function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * Issue #3731: rotate the server log the way scripts/build-and-start.sh does.
 *
 * Runs before the new server is spawned, so nothing holds the file open. When `logPath` has
 * reached `maxBytes`, the oldest generation is deleted and the rest shift up
 * (`.2` → `.3`, `.1` → `.2`, current → `.1`). Refuses (throws) on a symbolic link anywhere in
 * the chain rather than following it.
 *
 * @returns true when the log was rotated
 */
export function rotateServerLog(
  logPath: string,
  maxBytes: number = SERVER_LOG_MAX_BYTES,
  generations: number = SERVER_LOG_GENERATIONS
): boolean {
  const current = lstatOrNull(logPath);
  if (current === null) {
    return false;
  }
  if (current.isSymbolicLink()) {
    throw new Error(`${logPath} is a symbolic link; not rotating it`);
  }
  if (current.size < maxBytes) {
    return false;
  }

  const oldest = `${logPath}.${generations}`;
  const oldestStat = lstatOrNull(oldest);
  if (oldestStat?.isSymbolicLink()) {
    throw new Error(`${oldest} is a symbolic link; not rotating it`);
  }
  if (oldestStat !== null) {
    unlinkSync(oldest);
  }

  for (let i = generations - 1; i >= 1; i--) {
    const from = `${logPath}.${i}`;
    const stat = lstatOrNull(from);
    if (stat === null) {
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`${from} is a symbolic link; not rotating it`);
    }
    renameSync(from, `${logPath}.${i + 1}`);
    restrictToOwner(`${logPath}.${i + 1}`);
  }

  renameSync(logPath, `${logPath}.1`);
  restrictToOwner(`${logPath}.1`);
  return true;
}

/**
 * Issue #3731: make a rotated generation owner-only (0600), like the live log. A server.log
 * written by scripts/start.sh is 0640 and would otherwise keep that mode after rotation.
 * Goes through an O_NOFOLLOW descriptor so a link swapped in after the rename is not followed.
 */
function restrictToOwner(path: string): void {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

/**
 * Issue #3731: open the server log for appending, owner-only (0600), rotating it first.
 *
 * `O_NOFOLLOW` refuses a symbolic link planted at the path; fchmod tightens a file created
 * earlier with looser permissions. The caller hands the descriptor to the child and closes
 * its own copy.
 *
 * @throws when the directory or the file cannot be opened
 */
export function openServerLog(logPath: string): number {
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  rotateServerLog(logPath);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(logPath, flags, 0o600);
  try {
    fchmodSync(fd, 0o600);
  } catch (err: unknown) {
    closeSync(fd);
    throw err;
  }
  return fd;
}

// =============================================================================
// Launch mark (Issue #4433)
// =============================================================================

/**
 * What marking a launch reads from the machine; injected so tests never run the
 * real git, tmux or ps.
 */
export interface ServerMarkLauncherDeps {
  /** Directory the record directory is created in. */
  base(): string;
  getuid(): number;
  /** The CLI's own pid: the start of the parent chain that must reach the tmux pane. */
  pid(): number;
  /** The CLI's own cwd (the server runs in the package root, which says nothing about who launched it). */
  cwd(): string;
  /** The CLI's own environment, for TMUX / TMUX_PANE. */
  env(): Readonly<Record<string, string | undefined>>;
  /** Run a short command; `env` is added to this process's environment. Never throws. */
  run(command: string, args: string[], env?: Readonly<Record<string, string>>): { status: number | null; stdout: string };
  /** 32 hex digits. */
  randomHex(): string;
  now(): Date;
}

/** Bounded: a hung git or tmux must not hold `start` open. */
const MARK_COMMAND_TIMEOUT_MS = 3000;

export const DEFAULT_SERVER_MARK_DEPS: ServerMarkLauncherDeps = {
  base: () => process.env[SERVER_MARK_BASE_ENV] || SERVER_MARK_DEFAULT_BASE,
  getuid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
  pid: () => process.pid,
  cwd: () => process.cwd(),
  env: () => process.env,
  run: (command, args, env) => {
    try {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        timeout: MARK_COMMAND_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
      return { status: result.status, stdout: typeof result.stdout === 'string' ? result.stdout : '' };
    } catch {
      return { status: null, stdout: '' };
    }
  },
  randomHex: () => randomBytes(16).toString('hex'),
  now: () => new Date(),
};

/** A mark decided before the spawn; the record is written once the child's pid is known. */
export interface PreparedServerMark {
  path: string;
  launcherCwd: string;
  worktreeRoot: string | null;
  session: string;
}

function realpathOr(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** How many parents are followed from the launcher towards its pane's shell. */
const PANE_ANCESTOR_LIMIT = 64;

/**
 * True when `panePid` is the launcher itself or one of its ancestors (`ps -o ppid=`,
 * `LC_ALL=C`). TMUX / TMUX_PANE are only environment variables: a process outside
 * tmux inherits them from whoever started it (a server started from a pane passes
 * them to every child), so they name the launcher's session only when the
 * launcher actually runs in that pane. Anything unreadable is false.
 */
function runsInPane(panePid: number, deps: ServerMarkLauncherDeps): boolean {
  let current = deps.pid();
  for (let step = 0; step <= PANE_ANCESTOR_LIMIT; step += 1) {
    if (current === panePid) return true;
    const result = deps.run('ps', ['-o', 'ppid=', '-p', String(current)], { LC_ALL: 'C' });
    const parent = result.status === 0 ? result.stdout.trim() : '';
    if (!/^[0-9]+$/.test(parent) || Number(parent) <= 1) return false;
    current = Number(parent);
  }
  return false;
}

/**
 * The launcher's tmux session name, or the reason there is none (recorded as
 * text, never null). A name is recorded only when the pane TMUX_PANE names is the
 * one the launcher runs in; an inherited pane is `lookup-failed` (#4433 review FO P2-1).
 */
function launcherSession(deps: ServerMarkLauncherDeps): string {
  const env = deps.env();
  if (!env.TMUX) return SERVER_MARK_SESSION_NO_TMUX;
  const socket = env.TMUX.split(',')[0];
  const pane = env.TMUX_PANE;
  if (!socket || !pane) return SERVER_MARK_SESSION_LOOKUP_FAILED;
  const result = deps.run('tmux', ['-S', socket, 'display-message', '-p', '-t', pane, '#{pane_pid} #S']);
  const answer = result.status === 0 ? /^([0-9]+) (\S+)$/.exec(result.stdout.trim()) : null;
  if (!answer || !runsInPane(Number(answer[1]), deps)) return SERVER_MARK_SESSION_LOOKUP_FAILED;
  return answer[2];
}

/** What a record's name is: 32 hex digits (as the verifier requires). */
const RECORD_FILE_NAME = /^[0-9a-f]{32}\.json$/;

/**
 * The private record directory of this user under `deps.base()`, made (0700) when
 * it is not there; null when it cannot be made or is not a directory of this
 * user's with no access for anyone else.
 */
function serverMarkDir(deps: ServerMarkLauncherDeps): string | null {
  const uid = deps.getuid();
  if (uid < 0) return null;
  const dir = join(deps.base(), serverMarkDirName(uid));
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) return null;
  return dir;
}

/**
 * Decide where this launch's record goes (Issue #4433): make (or check) the
 * private record directory and name a new file in it. Nothing is written there.
 * Null when the directory is not one to use or anything else goes wrong. Never
 * throws.
 */
export function prepareServerMarkPath(deps: ServerMarkLauncherDeps): string | null {
  try {
    const dir = serverMarkDir(deps);
    if (dir === null) return null;
    const hex = deps.randomHex();
    if (!/^[0-9a-f]{32}$/.test(hex)) return null;
    const path = join(dir, `${hex}.json`);
    if (/\s/.test(path)) return null;
    return path;
  } catch {
    return null;
  }
}

/**
 * True when `path` has the shape of a record path {@link prepareServerMarkPath}
 * would name, by its text alone (Issue #4814 PR-C r2): an absolute
 * `<32 hex>.json` directly in `<deps.base()>/commandmate-server-marks-<uid>`.
 * Nothing is read or made. Never throws.
 */
export function isServerMarkRecordPathShape(path: string, deps: ServerMarkLauncherDeps): boolean {
  try {
    if (!path.startsWith('/') || /\s|\0/.test(path) || !RECORD_FILE_NAME.test(basename(path))) return false;
    const uid = deps.getuid();
    return uid >= 0 && dirname(path) === join(deps.base(), serverMarkDirName(uid));
  } catch {
    return false;
  }
}

/**
 * True when `path` is a record path {@link prepareServerMarkPath} would name: an
 * absolute `<32 hex>.json` directly in this user's private record directory under
 * `deps.base()` (which is made when it is not there). Never throws.
 */
export function isServerMarkRecordPath(path: string, deps: ServerMarkLauncherDeps): boolean {
  try {
    if (!isServerMarkRecordPathShape(path, deps)) return false;
    const dir = serverMarkDir(deps);
    return dir !== null && dirname(path) === dir;
  } catch {
    return false;
  }
}

/** Where a launch comes from, read from the launcher's own cwd, git root and tmux pane. */
function readLaunchOrigin(deps: ServerMarkLauncherDeps): Omit<PreparedServerMark, 'path'> {
  const cwd = deps.cwd();
  const top = deps.run('git', ['-C', cwd, 'rev-parse', '--show-toplevel']);
  const topPath = top.status === 0 ? top.stdout.trim() : '';
  return {
    launcherCwd: realpathOr(cwd),
    worktreeRoot: topPath.startsWith('/') ? realpathOr(topPath) : null,
    session: launcherSession(deps),
  };
}

/**
 * Decide this launch's mark before the spawn (Issue #4433): make (or check) the
 * private record directory and read where the launch comes from. Null — the
 * server then starts unmarked — when the directory is not a directory of this
 * user's with no access for anyone else, or anything else goes wrong. Never
 * throws: a mark is never a reason not to start.
 */
export function prepareServerMark(deps: ServerMarkLauncherDeps): PreparedServerMark | null {
  try {
    const path = prepareServerMarkPath(deps);
    if (path === null) return null;
    return { path, ...readLaunchOrigin(deps) };
  } catch {
    return null;
  }
}

/**
 * A launch named by run-server.sh (Issue #4814 PR-C): the record path it was
 * given at `prepare`, with where the launch comes from read now, from `deps.cwd()`
 * (the caller's cwd before run-server.sh moved into its checkout). Null when the
 * path is not one {@link prepareServerMarkPath} would name. Never throws.
 */
export function preparedServerMarkAt(path: string, deps: ServerMarkLauncherDeps): PreparedServerMark | null {
  try {
    if (!isServerMarkRecordPath(path, deps)) return null;
    return { path, ...readLaunchOrigin(deps) };
  } catch {
    return null;
  }
}

/**
 * Who writes a record and for which run (Issue #4814 PR-C, H2: one writer for both
 * launchers). The daemon's is {@link DAEMON_SERVER_MARK_ORIGIN}.
 */
export interface ServerMarkOrigin {
  launcher: ServerMarkLauncher;
  /** realpath of run-server.sh's checkout; null for the daemon. */
  repoRoot: string | null;
  /** run-server.sh's run id; absent for the daemon. */
  runId?: string;
  /**
   * The leader's start time the launcher fixed when it forked (run-server.sh's
   * `server_lstart`; Issue #4814 PR-C r2). When given, the record is written only
   * if the start time read now is that one; absent for the daemon.
   */
  expectedLeaderStartTime?: string;
}

export const DAEMON_SERVER_MARK_ORIGIN: Readonly<ServerMarkOrigin> = { launcher: 'daemon', repoRoot: null };

/**
 * Write the record of a launch whose detached child is `pid` (its own process
 * group, so pgid = pid). The leader's start time is read the way the verifier
 * reads it (`LC_ALL=C TZ=UTC0 ps -o lstart=`). Exclusive create, no symlink
 * follow, mode 0600. False — the server then carries a mark nobody can verify,
 * which is judged like no mark — when any of that fails. Never throws.
 * `origin` is the daemon's unless run-server.sh's entry names its own. With
 * `origin.expectedLeaderStartTime` the start time is read once, compared with it
 * and, when equal, that same value is the one recorded; a start time that differs
 * (the pid is another process's now) or cannot be read writes nothing.
 */
export function writeServerMarkRecord(
  mark: PreparedServerMark,
  pid: number,
  deps: ServerMarkLauncherDeps,
  origin: Readonly<ServerMarkOrigin> = DAEMON_SERVER_MARK_ORIGIN
): boolean {
  try {
    const lstart = deps.run('ps', ['-o', 'lstart=', '-p', String(pid)], SERVER_MARK_LSTART_ENV);
    const leaderStartTime = lstart.status === 0 ? normalizeLstart(lstart.stdout) : '';
    if (leaderStartTime === '') return false;
    if (origin.expectedLeaderStartTime !== undefined && normalizeLstart(origin.expectedLeaderStartTime) !== leaderStartTime) {
      return false;
    }
    if (origin.runId !== undefined && !SERVER_MARK_RUN_ID_PATTERN.test(origin.runId)) return false;
    const record: ServerMarkRecord = {
      v: SERVER_MARK_VERSION,
      launcher: origin.launcher,
      pgid: pid,
      leaderStartTime,
      launcherCwd: mark.launcherCwd,
      worktreeRoot: mark.worktreeRoot,
      repoRoot: origin.repoRoot,
      session: mark.session,
      launchedAt: deps.now().toISOString(),
      ...(origin.runId !== undefined ? { runId: origin.runId } : {}),
    };
    // Between the directory check and this open, a process of the same user that swaps the directory on
    // purpose can have the record written where it now leads (O_EXCL|O_NOFOLLOW refuses a link as the last
    // component only). A deliberate swap by the same user is out of scope (decided in #4814 PR-C; tracked in #4908).
    const fd = openSync(
      mark.path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

/** The record a remover may take away: its own launch's, as the launcher fixed it in memory. */
export interface ServerMarkRemoval {
  launcher: ServerMarkLauncher;
  pgid: number;
  /** As the launcher read it (`LC_ALL=C TZ=UTC0 ps -o lstart=`); compared with whitespace collapsed. */
  leaderStartTime: string;
  runId: string;
}

/**
 * Remove the record at `path` only when it is the launch `expected` names
 * (Issue #4814 PR-C, M4): `path` one {@link prepareServerMarkPath} would name, a
 * regular file of this user's (not a symlink, one link, at most 4 KiB) holding a
 * complete v1 record of the same launcher, pgid, leader start time and runId.
 * The file read is the file removed (its device and inode looked at again just
 * before the unlink). False when anything differs or cannot be read — the record
 * is then kept, which judges nothing more leniently (M6). Never throws.
 */
export function removeServerMarkRecord(path: string, expected: ServerMarkRemoval, deps: ServerMarkLauncherDeps): boolean {
  try {
    if (!isServerMarkRecordPath(path, deps)) return false;
    if (!SERVER_MARK_RUN_ID_PATTERN.test(expected.runId) || normalizeLstart(expected.leaderStartTime) === '') return false;
    const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    let read: Stats;
    let text: string;
    try {
      read = fstatSync(fd);
      if (!read.isFile() || read.uid !== deps.getuid() || read.nlink !== 1 || read.size > SERVER_MARK_MAX_BYTES) {
        return false;
      }
      const buffer = Buffer.alloc(SERVER_MARK_MAX_BYTES + 1);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      if (length > SERVER_MARK_MAX_BYTES) return false;
      text = buffer.subarray(0, length).toString('utf8');
    } finally {
      closeSync(fd);
    }
    const record = parseServerMarkRecord(text);
    if (
      record === null ||
      record.launcher !== expected.launcher ||
      record.pgid !== expected.pgid ||
      record.leaderStartTime !== normalizeLstart(expected.leaderStartTime) ||
      record.runId !== expected.runId
    ) {
      return false;
    }
    const now = lstatSync(path);
    if (now.dev !== read.dev || now.ino !== read.ino) return false;
    // Between that second look and this unlink, a process of the same user that swaps what the name leads
    // to on purpose can have the swapped-in file removed. A deliberate swap by the same user is out of
    // scope (decided in #4814 PR-C; tracked in #4908).
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The environment a daemon is started with.
 *
 * Also what `update` judges the restarted server by (Issue #5021): the same
 * function, so the two cannot disagree. It reads no file itself, because dotenv
 * prints a line each time it does.
 *
 * @param base - Environment of the CLI process, after `.env` was loaded into it
 * @param dotenvValues - What `.env` holds; undefined when it could not be read
 * @param options - The start options that end up in the environment
 */
export function buildDaemonEnv(
  base: Readonly<NodeJS.ProcessEnv>,
  dotenvValues: Readonly<Record<string, string>> | undefined,
  options: Pick<StartOptions, 'port' | 'dbPath'>
): NodeJS.ProcessEnv {
  // Build environment by merging process.env with .env values
  const env: NodeJS.ProcessEnv = {
    ...base,
    ...(dotenvValues || {}),
  };

  // SF-003: Remove CLAUDECODE from env object to prevent nested session detection
  // Uses env object (not process.env) to avoid global side effects (DIP)
  delete env.CLAUDECODE;

  // Command line options override .env values
  if (options.port) {
    env.CM_PORT = String(options.port);
  }

  // Issue #136: Set DB path for worktree servers
  if (options.dbPath) {
    env.CM_DB_PATH = options.dbPath;
  }

  // Issue #331: Forward auth and HTTPS environment variables from parent process to daemon.
  // These are set by startCommand before calling daemon.start().
  // Issue #332: Added CM_ALLOWED_IPS, CM_TRUST_PROXY for IP restriction in daemon mode
  const authEnvKeys = ['CM_AUTH_TOKEN_HASH', 'CM_AUTH_EXPIRE', 'CM_HTTPS_CERT', 'CM_HTTPS_KEY', 'CM_ALLOW_HTTP', 'CM_ALLOWED_IPS', 'CM_TRUST_PROXY'] as const;
  for (const key of authEnvKeys) {
    if (base[key]) {
      env[key] = base[key];
    }
  }
  return env;
}

/**
 * Daemon manager for background server process
 */
export class DaemonManager {
  private pidManager: PidManager;
  private logger: CLILogger;
  private envPath?: string;
  private effectiveEnv?: ServerEnv;
  private resolveServerLogPath?: () => string;
  private serverMarkDeps: ServerMarkLauncherDeps;

  /**
   * @param pidFilePath - PID file for this server
   * @param envPath - Issue #1266: the worktree .env this server runs with, so getStatus()
   *   reports the port it actually listens on; omit for the main server
   * @param resolveServerLogPath - Issue #3731: where start() appends the server's
   *   stdout/stderr (see getServerLogPath()). Resolved at start(), so a config directory that
   *   cannot be resolved only costs the log. Omit to discard the output as before.
   * @param serverMarkDeps - Issue #4433: overrides for marking the launch (tests)
   */
  constructor(
    pidFilePath: string,
    envPath?: string,
    resolveServerLogPath?: () => string,
    serverMarkDeps: Partial<ServerMarkLauncherDeps> = {}
  ) {
    this.pidManager = new PidManager(pidFilePath);
    this.logger = new CLILogger();
    this.envPath = envPath;
    this.resolveServerLogPath = resolveServerLogPath;
    this.serverMarkDeps = { ...DEFAULT_SERVER_MARK_DEPS, ...serverMarkDeps };
  }

  /**
   * The configuration this server runs with, with .env taking precedence over exported
   * variables exactly as start() hands it to the child process (Issue #1266).
   *
   * Read once per manager: a .env cannot change within a single CLI invocation, and reading
   * it again would emit dotenv's banner a second time.
   */
  getEffectiveEnv(): ServerEnv {
    this.effectiveEnv ??= loadEffectiveEnv(this.envPath);
    return this.effectiveEnv;
  }

  /**
   * Start daemon process
   * Issue #125: Load .env file and add security warnings
   * @returns Process ID of the started daemon
   * @throws Error if already running
   * @throws ExposureRefusedError if it would be reachable from outside without a token
   */
  async start(options: StartOptions): Promise<number> {
    this.assertNotRunning();

    // Clean up stale PID file
    this.pidManager.removePid();

    const npmScript = options.dev ? 'dev' : 'start';
    // Use package installation directory, not current working directory
    const packageRoot = getPackageRoot();

    const env = this.buildChildEnv(options);
    const { bindAddress, port, protocol } = this.resolveEndpoint(env);

    await this.assertPortFree(bindAddress, port);

    // Issue #5021: judged by the very environment the child gets. After the two
    // checks above, so that a start that is refused anyway closes nothing, and
    // with no other wait between this and the spawn.
    await clearExposure({ command: 'start', env, listProviders: loadRemoteProviders });

    // Issue #4433: mark this launch so env-clean can tell whose server it is. A
    // mark inherited from whoever ran this CLI never reaches the child: it names
    // another launch's process group and would only make this server judged.
    delete env[SERVER_MARK_ENV];
    const mark = prepareServerMark(this.serverMarkDeps);
    if (mark) env[SERVER_MARK_ENV] = mark.path;

    // Log startup with accurate settings (Stage 4 review: MF-2)
    this.logger.info(`Starting server at ${protocol}://${bindAddress}:${port}`);

    // Issue #3731: the server's stdout/stderr go to the log file, or nowhere when it cannot
    // be opened. A log is never a reason not to start the server.
    const logFd = this.openLogForChild(npmScript);
    const stdio: StdioOptions = logFd === null ? 'ignore' : ['ignore', logFd, logFd];

    // Spawn detached process
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('npm', ['run', npmScript], {
        cwd: packageRoot,
        env,
        detached: true,
        stdio,
      });
    } finally {
      // The child holds its own copy of the descriptor.
      if (logFd !== null) {
        closeSync(logFd);
      }
    }

    // Unref to allow parent to exit
    child.unref();

    const pid = child.pid!;

    this.recordState(pid, env, bindAddress, port, protocol);

    if (mark && !writeServerMarkRecord(mark, pid, this.serverMarkDeps)) {
      this.logger.warn('Could not write the launch mark record; env-clean will judge this server as unmarked.');
    }

    return pid;
  }

  /**
   * Issue #3731: open the server log for the child and mark where this start begins.
   * @returns the descriptor, or null (with a warning) when there is no log to write to
   */
  private openLogForChild(npmScript: string): number | null {
    if (!this.resolveServerLogPath) {
      return null;
    }
    let logPath: string | undefined;
    try {
      logPath = this.resolveServerLogPath();
      const fd = openServerLog(logPath);
      try {
        writeSync(fd, `\n=== ${new Date().toISOString()} commandmate start --daemon (npm run ${npmScript}) ===\n`);
      } catch {
        // The marker is a convenience; the server output matters more.
      }
      this.logger.info(`Server log: ${logPath}`);
      return fd;
    } catch (err: unknown) {
      this.logger.warn(
        `Could not open the server log${logPath ? ` at ${logPath}` : ''}: ` +
          `${(err as Error).message}. Server output will be discarded.`
      );
      return null;
    }
  }

  /** Throws when the recorded server is running, or an earlier server's group lives on. */
  private assertNotRunning(): void {
    if (this.pidManager.isProcessRunning()) {
      const pid = this.pidManager.readPid();
      throw new Error(`Server is already running (PID: ${pid})`);
    }

    // Issue #3087: a stale PID file is the only record of the PGID an orphaned server still runs
    // in. Removing it here would leave `stop` with nothing to find that server by.
    const stale = this.pidManager.readState();
    if (stale !== null && !processAlive(stale.pid) && processGroupExists(stale.pid)) {
      throw new Error(
        `Processes of an earlier server are still running (process group ${stale.pid}). ` +
          'Run "commandmate stop" to stop them first.'
      );
    }
  }

  /** Builds the child process env from process.env, .env and the start options. */
  private buildChildEnv(options: StartOptions): NodeJS.ProcessEnv {
    // Issue #125: Load .env file from correct location
    const envPath = getEnvPath();
    const envResult = dotenvConfig({ path: envPath });

    // Handle .env loading errors with fallback (Stage 2 review: MF-2)
    if (envResult.error) {
      this.logger.warn(`Failed to load .env file at ${envPath}: ${envResult.error.message}`);
      this.logger.info('Continuing with existing environment variables');
    }

    return buildDaemonEnv(process.env, envResult.parsed, options);
  }

  /** Decides bind address, port and protocol, warning when exposed without protection. */
  private resolveEndpoint(env: NodeJS.ProcessEnv): {
    bindAddress: string;
    port: string;
    protocol: 'http' | 'https';
  } {
    // Issue #179: Security warning for external access - recommend reverse proxy
    const bindAddress = env.CM_BIND || '127.0.0.1';
    const port = env.CM_PORT || '3000';
    // Issue #1266: server.ts:160 needs both cert and key to serve HTTPS; announcing https on
    // a lone cert told the user to visit a scheme the child does not speak. The bind address
    // is logged as configured, so this deliberately does not reuse resolveServerEndpoint().
    const protocol = env.CM_HTTPS_CERT && env.CM_HTTPS_KEY ? 'https' : 'http';

    // Issue #332: Suppress warning when CM_ALLOWED_IPS is set (IP restriction provides access control)
    if (bindAddress === '0.0.0.0' && !env.CM_AUTH_TOKEN_HASH && !env.CM_ALLOWED_IPS) {
      console.log(REVERSE_PROXY_WARNING);
    }
    return { bindAddress, port, protocol };
  }

  /** Throws when something else already answers on the port the server would bind. */
  private async assertPortFree(bindAddress: string, port: string): Promise<void> {
    // Issue #3087: refuse to launch onto a port something else already answers on. The new
    // server would fail to listen and exit, while every later TCP check (status, remote's
    // readiness wait) would be answered by that other process and mistake it for this server.
    const probeHost = bindAddress === '0.0.0.0' ? '127.0.0.1' : bindAddress;
    if (await isPortInUse(probeHost, parseInt(port, 10))) {
      const listeners = describeListeners(parseInt(port, 10));
      throw new Error(
        `Port ${port} on ${probeHost} is already in use by another process` +
          `${listeners ? ` (${listeners})` : ''} ` +
          'that is not the server recorded in the PID file (e.g. an earlier server left running). ' +
          'Stop that process or choose another port.'
      );
    }
  }

  /** Persists the DaemonState; kills the spawned child and throws when the write fails. */
  private recordState(
    pid: number,
    env: NodeJS.ProcessEnv,
    bindAddress: string,
    port: string,
    protocol: 'http' | 'https'
  ): void {
    // Issue #1354/#1355/#1358: persist the daemon's version, effective settings, and a
    // process-identity signature so status/stop/start can report and verify the actual server,
    // not re-derive it from a possibly-diverged .env. The port/protocol/auth recorded here are
    // exactly what start() handed the child above.
    const state: DaemonState = {
      pid,
      version: readPackageVersion(),
      port: parseInt(port, 10),
      bind: bindAddress,
      protocol,
      auth: !!env.CM_AUTH_TOKEN_HASH,
      startedAt: new Date().toISOString(),
      startTime: this.pidManager.getStartTime(pid) ?? undefined,
    };

    // Write state file atomically
    if (!this.pidManager.writeState(state)) {
      // Failed to write state - another process may have started
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Ignore kill errors
      }
      throw new Error('Failed to write PID file - server may already be running');
    }
  }

  /**
   * Stop daemon process
   *
   * Issue #3087: signals the daemon's whole process group, waits for every member to exit
   * (escalating to SIGKILL after {@link STOP_GRACE_TIMEOUT_MS}), and then requires the recorded
   * port to be free. "Stopped" is reported only when both hold. A recorded leader that already
   * exited while its group lives on (the orphaned server of #3087) is stopped the same way.
   *
   * @param force Use SIGKILL instead of SIGTERM
   * @returns true if stopped (or the PID file was stale), false if not running or not stopped
   */
  async stop(force: boolean = false): Promise<boolean> {
    const state = this.pidManager.readState();

    if (state === null) {
      return false;
    }

    const pid = state.pid;
    const signal: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM';

    if (!this.pidManager.isProcessRunning()) {
      // The leader is gone. Only when its PID is entirely unused (not reused by an unrelated
      // process) can a live group with that ID be the server it left behind.
      const orphanedGroup = !processAlive(pid) && processGroupExists(pid);
      if (!orphanedGroup) {
        // Process not running - clean up stale PID file
        this.pidManager.removePid();
        return true;
      }
      this.logger.warn(
        `The recorded process ${pid} has exited but its server processes are still running; stopping them.`
      );
    }

    try {
      const exited = await this.terminateGroup(pid, signal);
      if (!exited) {
        // Issue #3087: where zombies cannot be told apart (no /proc), a group can look alive
        // after it stopped serving. The port is what was at stake, so a released port decides.
        if (state.port !== undefined && (await this.waitForPortRelease(state))) {
          this.logger.warn(
            `Process group ${pid} did not report exit, but port ${state.port} has been released; ` +
              'treating the server as stopped.'
          );
          this.pidManager.removePid();
          return true;
        }
        this.logger.warn(`Process group ${pid} did not exit.`);
        return false;
      }

      // Clean up PID file: nothing this file describes is alive any more.
      this.pidManager.removePid();

      return await this.waitForPortRelease(state);
    } catch {
      return false;
    }
  }

  /**
   * Signal the daemon's process group and wait until no member is left.
   *
   * @returns true once the group is gone, false if it outlived SIGKILL
   */
  private async terminateGroup(pid: number, signal: NodeJS.Signals): Promise<boolean> {
    signalProcessGroup(pid, signal);
    if (await this.waitForExit(pid, signal === 'SIGKILL' ? STOP_KILL_TIMEOUT_MS : STOP_GRACE_TIMEOUT_MS)) {
      return true;
    }
    if (signal === 'SIGKILL') {
      return false;
    }
    this.logger.warn(
      `Server (process group ${pid}) did not exit within ${STOP_GRACE_TIMEOUT_MS / 1000}s; sending SIGKILL.`
    );
    signalProcessGroup(pid, 'SIGKILL');
    return this.waitForExit(pid, STOP_KILL_TIMEOUT_MS);
  }

  /**
   * Issue #3087: confirm the port the server was started on is free again.
   *
   * A state file from before #1354 records no port; re-deriving one from a .env that may have
   * changed since could blame an unrelated listener, so that legacy case is not checked.
   *
   * @returns true when the port is free (or unknown), false if something still listens on it
   */
  private async waitForPortRelease(state: DaemonState): Promise<boolean> {
    if (state.port === undefined) {
      return true;
    }
    const bind = state.bind ?? '127.0.0.1';
    const host = bind === '0.0.0.0' ? '127.0.0.1' : bind;
    const deadline = Date.now() + PORT_RELEASE_TIMEOUT_MS;

    for (;;) {
      if (!(await isPortInUse(host, state.port, 500))) {
        return true;
      }
      if (Date.now() >= deadline) {
        this.logger.warn(
          `Port ${state.port} on ${host} is still in use after the server stopped; ` +
            'another process is listening on it.'
        );
        return false;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  /**
   * Get daemon status
   * @returns Status object or null if no PID file
   */
  async getStatus(): Promise<DaemonStatus | null> {
    const state = this.pidManager.readState();

    if (state === null) {
      return null;
    }

    const running = this.pidManager.isProcessRunning();

    if (!running) {
      return { running: false };
    }

    let port: number;
    let url: string;

    if (state.port !== undefined) {
      // Issue #1355: report the effective settings the server was started with, recorded in the
      // state file, rather than re-deriving them from a .env that may have changed since.
      port = state.port;
      const protocol = state.protocol ?? 'http';
      const bind = state.bind ?? '127.0.0.1';
      const host = bind === '0.0.0.0' ? '127.0.0.1' : bind;
      url = `${protocol}://${host}:${port}`;
    } else {
      // Legacy state file (PID only, e.g. a daemon started before this change): fall back to
      // Issue #1266's .env resolution, which gives .env precedence exactly as start() does.
      const resolved = resolveServerEndpoint(this.getEffectiveEnv());
      port = resolved.port;
      url = resolved.url;
    }

    // Note: Getting accurate uptime would require storing start time
    // For now, we don't track uptime

    return {
      running: true,
      pid: state.pid,
      port,
      url,
      // Issue #1354: surface the version the daemon actually runs, so status can flag a stale
      // daemon of a different version than the installed CLI.
      version: state.version,
      protocol: state.protocol,
      auth: state.auth,
      // Issue #2113: lets status tell a record written by THIS daemon from one left by an
      // earlier daemon on the same port.
      startedAt: state.startedAt,
    };
  }

  /**
   * Check if daemon is running
   */
  async isRunning(): Promise<boolean> {
    return this.pidManager.isProcessRunning();
  }

  /**
   * Wait until neither the recorded PID nor any member of its process group is alive
   * (Issue #3087: the group, because the server outlives npm).
   *
   * @returns true if everything exited within the timeout
   */
  private async waitForExit(pid: number, timeout: number): Promise<boolean> {
    const startTime = Date.now();
    const checkInterval = 100;

    for (;;) {
      if (!processAlive(pid) && !processGroupExists(pid)) {
        return true;
      }
      if (Date.now() - startTime >= timeout) {
        return false;
      }
      await new Promise(resolve => setTimeout(resolve, checkInterval));
    }
  }
}
