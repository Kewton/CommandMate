/**
 * One headless agy run: `agy -p <message>` in the worktree (Issue #4698, design-4698-v4
 * §2-4・§11-6・§11-7・§11-9).
 *
 * The argv is `['-p', message]` and nothing else: no flag that lifts agy's own
 * permission checks, no model, no output format (I6). The CLI refuses a message that
 * starts with `-` before anything is built. The child:
 *
 *  - runs in the worktree (`cwd`), as the leader of its own process group, so a time
 *    limit, a signal to the CLI or the CLI's exit stops agy and whatever it started;
 *  - gets the sanitized environment (no credentials, no hook receiver, no `CM_HOOK_*`),
 *    without the identity of the session that asked (`TMUX`, `CM_WORKTREE_ID` …), and
 *    `CM_RUN_ORIGIN=schedule` last: a `commandmate send` made from inside agy is judged
 *    as unattended and refused for antigravity (§11-6, the Schedule's rule of #4436);
 *  - has its stdin closed at once.
 *
 * The spawn itself is `execToolProcess`, the one shared with the Schedule's runs. This
 * file reads no files and names no credential path of agy's (I7).
 *
 * Imports node built-ins and relative paths only (the CLI build has no `@/`).
 *
 * @module lib/antigravity/headless-run
 */

import type { ChildProcess } from 'node:child_process';
import { execToolProcess } from '../session/exec-tool-process';
import { sanitizeEnvForChildProcess } from '../security/env-sanitizer';
import { stripAnsi } from '../detection/ansi';
import { RUN_ORIGIN_ENV } from '../tool-policy/policy';

/** agy's executable. */
export const AGY_COMMAND = 'agy';

/**
 * The longest message (characters): the Schedule's `MAX_MESSAGE_LENGTH`. Longer is
 * refused, never cut (§11-9). The same number is pinned by a test against the executor's.
 */
export const AGY_HEADLESS_MAX_MESSAGE_LENGTH = 10_000;

/** `execFile`'s buffer for agy's stdout / stderr: the Schedule's `MAX_OUTPUT_SIZE` (10 MB). */
export const AGY_HEADLESS_MAX_BUFFER = 10 * 1024 * 1024;

/** The most of agy's answer printed (bytes): the Schedule's `MAX_STORED_OUTPUT_SIZE` (100 KB). */
export const AGY_HEADLESS_MAX_PRINTED_OUTPUT = 100 * 1024;

/** How many of the last lines of agy's stderr the CLI passes on. */
export const AGY_HEADLESS_STDERR_TAIL_LINES = 20;

/** After a SIGTERM to the group, how long before a SIGKILL. */
const KILL_GRACE_MS = 3_000;

/**
 * The variables naming the session that asked: dropped from the child, which is not
 * that session (§11-6). `CM_RUN_ORIGIN` is written last, over whatever was there.
 */
const SESSION_IDENTITY_ENV: readonly string[] = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_CLI_TOOL'];

/** The argv of a headless run: `['-p', message]`, a new array each call. */
export function buildAgyHeadlessArgs(message: string): string[] {
  return ['-p', message];
}

/** The child's environment (§11-6). */
export function buildAgyHeadlessEnv(): NodeJS.ProcessEnv {
  const env = sanitizeEnvForChildProcess();
  for (const name of SESSION_IDENTITY_ENV) delete env[name];
  return { ...env, [RUN_ORIGIN_ENV]: 'schedule' };
}

/** How a run ended. */
export type AgyHeadlessEnd =
  /** agy exited by itself (`exitCode` 0 or not). */
  | 'exited'
  /** agy could not be started (`agy` not on PATH, …): nothing ran. */
  | 'spawn-failed'
  /** The time limit ran out; the group was stopped. */
  | 'timed-out'
  /** Stopped by a signal (the CLI's own stop, or from outside). */
  | 'signaled'
  /** agy wrote more than the buffer holds; it was stopped. */
  | 'output-limit';

/** What a run left. */
export interface AgyHeadlessResult {
  end: AgyHeadlessEnd;
  exitCode: number | null;
  signal: string | null;
  /** agy's stdout, ANSI dropped. */
  stdout: string;
  /** agy's stderr, ANSI dropped. */
  stderr: string;
  /** The error `execFile` reported, when there was one. */
  error: string | null;
}

/** A run in progress. */
export interface AgyHeadlessRun {
  /** The child's pid, or undefined when the spawn failed. */
  pid: number | undefined;
  /** Stop agy and its process group (SIGTERM, then SIGKILL after a grace). Synchronous. */
  stop: (signal?: NodeJS.Signals) => void;
  /** Settles once agy is done. */
  done: Promise<AgyHeadlessResult>;
}

/** Signal the child's process group (and the child itself, should the group be gone). */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid !== 'number') return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, signal);
    } catch {
      // gone already
    }
  }
}

/**
 * Start `agy -p <message>` in `cwd`. `timeoutMs` (> 0) stops the group and ends the run
 * as `timed-out`.
 */
export function startAgyHeadless(message: string, options: { cwd: string; timeoutMs: number }): AgyHeadlessRun {
  let timedOut = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let settle: (result: AgyHeadlessResult) => void = () => {};
  const done = new Promise<AgyHeadlessResult>((resolve) => {
    settle = resolve;
  });

  const child = execToolProcess(
    AGY_COMMAND,
    buildAgyHeadlessArgs(message),
    { cwd: options.cwd, env: buildAgyHeadlessEnv(), maxBuffer: AGY_HEADLESS_MAX_BUFFER, detached: true },
    (error, stdout, stderr) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const signal = error?.signal ?? null;
      let end: AgyHeadlessEnd = 'exited';
      if (error) {
        if (child.pid === undefined || code === 'ENOENT' || code === 'EACCES') end = 'spawn-failed';
        else if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') end = 'output-limit';
        else if (timedOut) end = 'timed-out';
        else if (signal || stopped) end = 'signaled';
      }
      settle({
        end,
        exitCode: error ? (typeof code === 'number' ? code : null) : 0,
        signal,
        stdout: stripAnsi(stdout),
        stderr: stripAnsi(stderr),
        error: error ? error.message : null,
      });
    },
  );

  const stop = (signal: NodeJS.Signals = 'SIGTERM'): void => {
    stopped = true;
    signalGroup(child, signal);
    if (signal !== 'SIGKILL' && killTimer === null && typeof child.pid === 'number') {
      killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS);
      killTimer.unref?.();
    }
  };

  if (typeof child.pid === 'number' && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      stop('SIGTERM');
    }, options.timeoutMs);
  }

  return { pid: child.pid, stop, done };
}

/** At most the last `count` non-empty lines of `text`. */
export function lastLines(text: string, count: number = AGY_HEADLESS_STDERR_TAIL_LINES): string[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.slice(-count);
}

/** agy's answer as printed: cut at {@link AGY_HEADLESS_MAX_PRINTED_OUTPUT} bytes, with a note. */
export function printableOutput(stdout: string): { output: string; truncated: boolean } {
  if (Buffer.byteLength(stdout, 'utf-8') <= AGY_HEADLESS_MAX_PRINTED_OUTPUT) return { output: stdout, truncated: false };
  const cut = Buffer.from(stdout, 'utf-8').subarray(0, AGY_HEADLESS_MAX_PRINTED_OUTPUT).toString('utf-8');
  return { output: cut, truncated: true };
}
