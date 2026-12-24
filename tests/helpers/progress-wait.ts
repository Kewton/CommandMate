/**
 * Issue #4949 — wait for a long job by its PROGRESS, not by one wall clock over the whole job.
 *
 * A supervisor run or 25 acquisitions of a lock start dozens to hundreds of child processes. One 60 s clock over
 * all of them cannot tell "it stopped" from "it is slow but moving", and it went red when the machine was slow to
 * start processes. REAL_SHELL_SUBPROCESS_TIMEOUT_MS was measured for ONE guarded subprocess call (real-shell-budget.ts),
 * so here it bounds the silence between two signs of progress. A wait ends in one of three ways:
 *
 *   - the awaited event happened (looked at first, so an event and an exit seen together pass);
 *   - the peer ended before it: fails at once, with how it ended and the tail of its stderr;
 *   - no mark moved for `stallMs`: fails, with the stage and the last value of every mark.
 *
 * Several jobs at once are waited for by `waitForAllProgress`: each has its own silence, counted from the start, so one
 * that stopped is named while the others still move. A mark is compared by value: writing the same value again is not
 * progress, a change that adds nothing is. A job that keeps moving forever is stopped by the budget of its `it`:
 * state REAL_SHELL_TEST_TIMEOUT_MS there, since a file that only uses this helper may be outside the real-shell family,
 * and vitest's default would then end the test before a stall is told.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { onTestFinished } from 'vitest';

import { REAL_SHELL_SUBPROCESS_TIMEOUT_MS } from './real-shell-budget';

/** How often the event and the marks are looked at. Not a limit: no verdict depends on it. */
const POLL_MS = 100;
const TAIL_CHARS = 2_000;
const MARK_CHARS = 300;

/** Signs of progress by name. A change of any value is progress; the values are only compared and printed. */
export type Marks = Record<string, string>;

/** The process that is expected to make the event happen. */
export interface Peer {
  label: string;
  pid: number | undefined;
  /** How it ended (`exit 1`, `signal SIGKILL`), or null while it runs. */
  ended: () => string | null;
  stderr: () => string;
}

/** One job that is waited for. */
export interface ProgressJob {
  /** The awaited event, as it reads after "waiting for". */
  what: string;
  reached: () => boolean;
  marks?: () => Marks;
  /** The step the job is in, for the message. */
  stage?: () => string;
  /** Left out when the event IS the end of the process. */
  peer?: Peer;
}

export interface ProgressLimits {
  stallMs?: number;
  /** Monotonic by default: a change of the machine's date is not a stall. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const tail = (text: string, chars: number): string => (text.length > chars ? `…${text.slice(-chars)}` : text);

/** Answers whether the event of `job` happened; throws when its peer ended before it, or when its marks stopped. */
function watch(job: ProgressJob, stallMs: number, now: () => number): () => boolean {
  const { what, reached, peer } = job;
  const readMarks = job.marks ?? ((): Marks => ({}));
  let marks = readMarks();
  let movedAt = now();
  let lastMoved = 'none since the wait began';
  let peerEnded = false;

  const describeState = (): string => {
    const lines = Object.entries(marks).map(([name, value]) => `  ${name}: ${tail(value, MARK_CHARS) || '(empty)'}`);
    return [
      `stage: ${job.stage?.() || '(unknown)'}`,
      `last mark that moved: ${lastMoved}`,
      ...(lines.length > 0 ? ['marks:', ...lines] : []),
      ...(peer ? [`stderr of ${peer.label}:`, tail(peer.stderr(), TAIL_CHARS) || '(empty)'] : []),
    ].join('\n');
  };

  return () => {
    if (reached()) return true;
    if (peerEnded) {
      marks = readMarks();
      throw new Error(`${peer?.label} ended (${peer?.ended()}) before ${what}\n${describeState()}`);
    }
    if (peer?.ended()) {
      // One more turn: the event may have happened between the two looks, and the last stderr is still arriving.
      peerEnded = true;
      return false;
    }
    const next = readMarks();
    const moved = [...new Set([...Object.keys(marks), ...Object.keys(next)])].filter((name) => marks[name] !== next[name]);
    if (moved.length > 0) {
      marks = next;
      movedAt = now();
      lastMoved = moved.join(', ');
    } else if (now() - movedAt >= stallMs) {
      throw new Error(`stopped while waiting for ${what}: no mark moved for ${stallMs}ms\n${describeState()}`);
    }
    return false;
  };
}

/** Waits for every job; the first one that stops, or whose peer ends early, fails the wait by its own name. */
export async function waitForAllProgress(jobs: ProgressJob[], limits: ProgressLimits = {}): Promise<void> {
  const { stallMs = REAL_SHELL_SUBPROCESS_TIMEOUT_MS, now = () => performance.now(), sleep = realSleep } = limits;
  let pending = jobs.map((job) => watch(job, stallMs, now));
  for (;;) {
    pending = pending.filter((happened) => !happened());
    if (pending.length === 0) return;
    await sleep(POLL_MS);
  }
}

export async function waitForProgress(options: ProgressJob & ProgressLimits): Promise<void> {
  await waitForAllProgress([options], options);
}

/** Follows a child this test spawned. Its stderr must be a pipe to be in the message. */
export function followChild(label: string, child: ChildProcess): Peer {
  let stderr = '';
  let startError: Error | null = null;
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => (stderr += chunk));
  child.on('error', (error) => (startError = error));
  return {
    label,
    pid: child.pid,
    ended: () => {
      if (startError) return `could not be started: ${startError.message}`;
      if (child.exitCode !== null) return `exit ${child.exitCode}`;
      return child.signalCode !== null ? `signal ${child.signalCode}` : null;
    },
    stderr: () => stderr,
  };
}

export interface ProgressRunOptions {
  label: string;
  cwd?: string;
  env: NodeJS.ProcessEnv;
  /** Marks beside the run's own stdout and stderr, which are always marks. Given the run, for `descendantsMark`. */
  marks?: (run: Peer) => Marks;
  stage?: () => string;
  stallMs?: number;
  now?: () => number;
}

export interface ProgressRunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * `spawnSync(command, args, { encoding: 'utf8', timeout })` with the timeout on the silence instead of the whole run.
 * Like spawnSync it returns when the process has ended and its pipes are closed, whatever the exit code. Only the
 * process started here is ever signalled: on a stall, or when the test ends first.
 */
export async function runWithProgress(command: string, args: string[], options: ProgressRunOptions): Promise<ProgressRunResult> {
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const peer = followChild(options.label, child);
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => (stdout += chunk));

  let closed = false;
  const close = new Promise<void>((resolve) => {
    child.on('close', () => {
      closed = true;
      resolve();
    });
  });
  const stop = (): void => {
    if (closed) return;
    child.kill('SIGKILL');
    // A grandchild may keep the pipes open.
    child.stdout.destroy();
    child.stderr.destroy();
  };
  onTestFinished(stop);

  try {
    await waitForProgress({
      what: `${options.label} to finish`,
      reached: () => closed,
      marks: () => ({ ...options.marks?.(peer), stdout, stderr: peer.stderr() }),
      stage: options.stage,
      stallMs: options.stallMs,
      now: options.now,
      // Wakes at the end of the run, so a short run is not rounded up to a poll.
      sleep: (ms) => Promise.race([realSleep(ms), close]),
    });
  } catch (error) {
    stop();
    throw error;
  }
  if (child.pid === undefined) throw new Error(`${options.label} ${peer.ended() ?? 'could not be started'}`);
  return { status: child.exitCode, signal: child.signalCode, stdout, stderr: peer.stderr() };
}

/** By path, never by PATH: a test may put its own process tools there. macOS and Linux (procps) have the first. */
const PGREP_PATHS = ['/usr/bin/pgrep', '/bin/pgrep'];

/**
 * The pids of every descendant of `peer`, parents first, as a mark: a job that starts one child after another moves it
 * even while it writes nothing (supervisor.sh's isolation checks). '' once the peer has ended, since its pid may then be
 * anyone's. Only what is below the peer is read, so the pgrep started here is never in it. A job that waits in a loop
 * of short `sleep`s moves it too, with nothing going on, so add it only where the job has no such loop. Without a working
 * pgrep this throws: an empty mark would read as "nothing moved".
 */
export function descendantsMark(peer: Pick<Peer, 'pid' | 'ended'>, pgrepPaths: readonly string[] = PGREP_PATHS): string {
  if (peer.pid === undefined || peer.ended() !== null) return '';
  const pgrep = pgrepPaths.find((file) => fs.existsSync(file));
  if (pgrep === undefined) throw new Error(`descendantsMark: no pgrep at ${pgrepPaths.join(' or ')}`);
  const seen = new Set<string>();
  let parents = [String(peer.pid)];
  while (parents.length > 0) {
    const res = spawnSync(pgrep, ['-P', parents.join(',')], { encoding: 'utf8', timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS });
    // 0: some, 1: none; anything else is not an answer.
    if (res.error || (res.status !== 0 && res.status !== 1)) {
      throw new Error(`descendantsMark: ${pgrep} -P failed (${res.error?.message ?? `exit ${res.status}`}): ${res.stderr ?? ''}`);
    }
    // A pid reused between two looks could come back as its own descendant.
    parents = res.stdout.split('\n').filter((pid) => pid !== '' && !seen.has(pid));
    for (const pid of parents) seen.add(pid);
  }
  return [...seen].join(' ');
}

/** The content of a file as a mark; '' while it is not there. */
export function fileMark(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Every entry under `dir` with the content of its files, as a mark: a job that makes, changes or removes a file moves
 * it. Not the mtime: a loop that writes the same content again, or touches a file, is not moving.
 */
export function treeMark(dir: string): string {
  const lines: string[] = [];
  const content = (file: string, entry: fs.Dirent): string => {
    if (entry.isSymbolicLink()) return `-> ${fs.readlinkSync(file)}`;
    // Only regular files are read: a read of a fifo would wait for its writer.
    return entry.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '';
  };
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return; // removed while it was read
    }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      try {
        lines.push(`${path.relative(dir, file)} ${content(file, entry)}`.trimEnd());
      } catch {
        lines.push(path.relative(dir, file)); // removed while it was read, or not readable
      }
      if (entry.isDirectory()) walk(file);
    }
  };
  walk(dir);
  return lines.sort().join('\n');
}
